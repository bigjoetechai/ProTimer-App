/**
 * Display Synchronization & LAN Service.
 * Coordinates real-time state synchronization between the Main Console
 * and secondary displays (Presenter, Preview, Stage, Fullscreen, NDI, LAN).
 * Operates across:
 * 1. Same-device windows via CrossWindowBus (BroadcastChannel)
 * 2. Cross-device LAN networks via /api/lan (SSE & HTTP API)
 */

import {
  DisplaySyncPayload,
  DisplayTarget,
  StageMessage,
  TimerItem,
  TimerStatus,
  formatListNdiSourceName,
  resolveBackgroundImageForList,
  resolveLogoImageForList,
} from '../types';
import { CrossWindowBus } from '../utilities/broadcast';
import { formatSeconds, formatClock, formatDate } from '../utilities/timeFormatters';
import { timerManagerService, computeActiveAlert } from './timerManager';
import { storageService } from './storageService';
import { generateId } from '../utilities/idGenerator';
import { resolveApiUrl } from '../utils/apiUrl';
import { loadPopoutWindowBounds } from '../utilities/windowBoundsStorage';

export type DisplaySyncListener = (payload: DisplaySyncPayload) => void;

export interface OutputDisplayStatus {
  isFullscreenActive: boolean;
  activeFullscreenByList: Record<string, boolean>;
  isMultiFullscreenActive: boolean;
  isNdiActive: boolean;
  isNdiMultiActive: boolean;
  activeNdiByList: Record<string, boolean>;
  ndiSourceNamesByList: Record<string, string>;
  ndiSourceName: string;
}

class DisplaySyncService {
  private bus: CrossWindowBus;
  private isMaster: boolean = true;
  private isBlackout: boolean = false;
  private isClockMode: boolean = false;
  private activeMessage: StageMessage | null = null;
  private listeners: Set<DisplaySyncListener> = new Set();
  private lastPayload: DisplaySyncPayload | null = null;
  private masterPollInterval: any = null;
  private masterEventSource: EventSource | null = null;
  private clientEventSource: EventSource | null = null;
  private clientPollInterval: any = null;
  private executedCommandIds: Set<string> = new Set();
  private outputCommandHandler: ((command: string, payload?: unknown) => void) | null = null;
  private outputStatus: OutputDisplayStatus = {
    isFullscreenActive: false,
    activeFullscreenByList: {},
    isMultiFullscreenActive: false,
    isNdiActive: false,
    isNdiMultiActive: false,
    activeNdiByList: {},
    ndiSourceNamesByList: {},
    ndiSourceName: 'ProTimer (List 1)',
  };
  private lastPushedBgUrl: string | undefined = undefined;
  private lastPushedLogoUrl: string | undefined = undefined;
  private lastPushedCueImages: Map<string, { bg?: string; logo?: string }> = new Map();
  private lastBusBgUrl: string | undefined = undefined;
  private lastBusLogoUrl: string | undefined = undefined;
  private lastBusCueImages: Map<string, { bg?: string; logo?: string }> = new Map();
  private isPushingLanState: boolean = false;
  private pendingLanPush: { state: DisplaySyncPayload; timers?: TimerItem[] } | null = null;
  private trailingLanPushTimeout: any = null;
  private lastLanPushAt: number = 0;
  private lastFullLanSyncAt: number = 0;
  private lastPushedListId: string | undefined = undefined;
  private lastPushedStatus: string | undefined = undefined;
  private lastPushedTimerId: string | null | undefined = undefined;
  private lastPushedCuedTimerId: string | null | undefined = undefined;
  private lastRealtimeFrameAt: number = 0;
  private lastBusFrameAt: number = 0;
  private optimisticLockUntil: number = 0;
  private hasReceivedMasterSync: boolean = false;
  private masterSseOpen: boolean = false;
  private isPollingMasterCommands: boolean = false;
  private isFetchingClientState: boolean = false;

  constructor() {
    this.bus = new CrossWindowBus('protimer_sync_v1');
    const isClientDisplay =
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).has('display');
    this.isMaster = !isClientDisplay;

    // Seed initial payload immediately from timerManagerService if Master
    if (this.isMaster) {
      const initialSnap = timerManagerService.getSnapshot();
      this.lastPayload = this.buildPayload(initialSnap.status, initialSnap.currentSeconds);
    }
    this.setupListeners();
    if (typeof window !== 'undefined') {
      window.addEventListener('beforeunload', () => this.cleanupConnections());
    }
    if (this.isMaster) {
      this.startMasterPolling();
      // Push initial state immediately so LAN remote clients have state ready
      setTimeout(() => {
        if (this.isMaster) {
          const snap = timerManagerService.getSnapshot();
          this.broadcastCurrentState(snap.status, snap.currentSeconds, true);
        }
      }, 50);
    }
  }

  private cleanupConnections(): void {
    if (this.masterPollInterval) {
      clearInterval(this.masterPollInterval);
      this.masterPollInterval = null;
    }
    if (this.clientPollInterval) {
      clearInterval(this.clientPollInterval);
      this.clientPollInterval = null;
    }
    if (this.trailingLanPushTimeout) {
      clearTimeout(this.trailingLanPushTimeout);
      this.trailingLanPushTimeout = null;
    }
    if (this.masterEventSource) {
      try {
        this.masterEventSource.close();
      } catch {
        // ignore
      }
      this.masterEventSource = null;
      this.masterSseOpen = false;
    }
    if (this.clientEventSource) {
      try {
        this.clientEventSource.close();
      } catch {
        // ignore
      }
      this.clientEventSource = null;
    }
  }

  public initAsClient(): void {
    this.isMaster = false;
    if (this.masterPollInterval) {
      clearInterval(this.masterPollInterval);
      this.masterPollInterval = null;
    }
    if (this.masterEventSource) {
      this.masterEventSource.close();
      this.masterEventSource = null;
    }
    if (typeof window !== 'undefined') {
      const displayRole = new URLSearchParams(window.location.search).get('display');
      if (displayRole === 'lan_desktop') {
        timerManagerService.setRemoteCommandForwarder((cmd, payload) => {
          this.sendRemoteCommand(cmd, payload);
        });
      }
    }
    // Seed initial state from local storage if available on the same machine so Fullscreen never flashes a spinner
    if (!this.lastPayload) {
      const snap = timerManagerService.getSnapshot();
      this.lastPayload = this.buildPayload(snap.status, snap.currentSeconds);
    }
    // Request fresh sync frame from Master window and connect to LAN stream
    this.bus.post('REQUEST_SYNC', { timestamp: Date.now() });
    this.setupClientLanSync();
  }

  private resolveCachedImages(incoming: DisplaySyncPayload): DisplaySyncPayload {
    const prev = this.lastPayload;
    const localPrefs = storageService.getPreferences();
    const activeListId = incoming.activeListId || prev?.activeListId || 'list_1';

    let resolvedBg = incoming.backgroundImageUrl;
    if (resolvedBg === '__CACHED__') {
      resolvedBg =
        (prev?.backgroundImageUrl && prev.backgroundImageUrl !== '__CACHED__'
          ? prev.backgroundImageUrl
          : '') || resolveBackgroundImageForList(localPrefs, activeListId);
    }

    let resolvedLogo = incoming.logoImageUrl;
    if (resolvedLogo === '__CACHED__') {
      resolvedLogo =
        (prev?.logoImageUrl && prev.logoImageUrl !== '__CACHED__'
          ? prev.logoImageUrl
          : '') || resolveLogoImageForList(localPrefs, activeListId);
    }

    let resolvedListCues = incoming.listActiveCues;
    if (Array.isArray(incoming.listActiveCues)) {
      const prevCueMap = new Map(
        (prev?.listActiveCues || []).map((c) => [c.listId, c])
      );
      resolvedListCues = incoming.listActiveCues.map((cue) => {
        const oldCue = prevCueMap.get(cue.listId);
        const cueBg =
          cue.backgroundImageUrl === '__CACHED__'
            ? (oldCue?.backgroundImageUrl && oldCue.backgroundImageUrl !== '__CACHED__'
                ? oldCue.backgroundImageUrl
                : '') || resolveBackgroundImageForList(localPrefs, cue.listId)
            : cue.backgroundImageUrl;
        const cueLogo =
          cue.logoImageUrl === '__CACHED__'
            ? (oldCue?.logoImageUrl && oldCue.logoImageUrl !== '__CACHED__'
                ? oldCue.logoImageUrl
                : '') || resolveLogoImageForList(localPrefs, cue.listId)
            : cue.logoImageUrl;
        return {
          ...cue,
          backgroundImageUrl: cueBg,
          logoImageUrl: cueLogo,
        };
      });
    }

    let resolvedPrefs = incoming.preferences;
    if (resolvedPrefs) {
      const hasIncomingListBg =
        resolvedPrefs.listBackgroundImages &&
        Object.keys(resolvedPrefs.listBackgroundImages).length > 0;
      const hasIncomingListLogo =
        resolvedPrefs.listLogoImages &&
        Object.keys(resolvedPrefs.listLogoImages).length > 0;

      resolvedPrefs = {
        ...resolvedPrefs,
        backgroundImageDataUrl:
          resolvedPrefs.backgroundImageDataUrl ||
          prev?.preferences?.backgroundImageDataUrl ||
          localPrefs.backgroundImageDataUrl ||
          '',
        logoImageDataUrl:
          resolvedPrefs.logoImageDataUrl ||
          prev?.preferences?.logoImageDataUrl ||
          localPrefs.logoImageDataUrl ||
          '',
        listBackgroundImages: hasIncomingListBg
          ? resolvedPrefs.listBackgroundImages
          : prev?.preferences?.listBackgroundImages &&
            Object.keys(prev.preferences.listBackgroundImages).length > 0
          ? prev.preferences.listBackgroundImages
          : localPrefs.listBackgroundImages || {},
        listLogoImages: hasIncomingListLogo
          ? resolvedPrefs.listLogoImages
          : prev?.preferences?.listLogoImages &&
            Object.keys(prev.preferences.listLogoImages).length > 0
          ? prev.preferences.listLogoImages
          : localPrefs.listLogoImages || {},
      };
    }

    return {
      ...incoming,
      backgroundImageUrl: resolvedBg,
      logoImageUrl: resolvedLogo,
      listActiveCues: resolvedListCues,
      preferences: resolvedPrefs,
      fullLists: incoming.fullLists ?? prev?.fullLists,
      allTimers: incoming.allTimers ?? prev?.allTimers,
      runLogs: incoming.runLogs ?? prev?.runLogs,
    };
  }

  private acceptClientPayload(incoming: DisplaySyncPayload, source: 'bus' | 'sse' | 'poll'): void {
    if (!incoming) return;
    const now = Date.now();

    if (source === 'bus') {
      this.lastBusFrameAt = now;
      this.lastRealtimeFrameAt = now;
    } else if (source === 'sse') {
      // If same-machine BroadcastChannel is actively delivering frames, ignore SSE frames
      // so stripped network payloads never overwrite or compete with local BroadcastChannel state
      if (this.hasReceivedMasterSync && now - this.lastBusFrameAt < 2500) {
        return;
      }
      this.lastRealtimeFrameAt = now;
    } else if (source === 'poll') {
      // If real-time BroadcastChannel or SSE is actively streaming, ignore background poll responses
      if (this.hasReceivedMasterSync && now - this.lastRealtimeFrameAt < 2000) {
        return;
      }
    }

    // Reject stale frames with an older timestamp than what we already rendered
    if (
      this.hasReceivedMasterSync &&
      this.lastPayload?.timestamp &&
      incoming.timestamp &&
      incoming.timestamp < this.lastPayload.timestamp &&
      this.lastPayload.timestamp - incoming.timestamp < 8000
    ) {
      return;
    }

    // If user just tapped a button (< 180ms ago), ignore pre-command routine ticks
    if (now < this.optimisticLockUntil && incoming.timestamp && incoming.timestamp < this.optimisticLockUntil - 180) {
      return;
    }

    const hydrated = this.resolveCachedImages(incoming);
    this.hasReceivedMasterSync = true;
    this.lastPayload = hydrated;
    this.isBlackout = Boolean(hydrated.isBlackout);
    this.isClockMode = Boolean(hydrated.isClockMode);
    this.activeMessage = hydrated.activeMessage || null;
    if (
      !this.isMaster &&
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('display') === 'lan_desktop'
    ) {
      timerManagerService.applyRemoteMasterState(hydrated);
    }
    this.notifyListeners(hydrated);
  }

  public registerOutputController(handler: (command: string, payload?: unknown) => void): () => void {
    this.outputCommandHandler = handler;
    return () => {
      if (this.outputCommandHandler === handler) {
        this.outputCommandHandler = null;
      }
    };
  }

  public updateOutputStatus(partial: Partial<OutputDisplayStatus>): void {
    const next: OutputDisplayStatus = {
      ...this.outputStatus,
      ...partial,
      activeFullscreenByList: partial.activeFullscreenByList
        ? { ...partial.activeFullscreenByList }
        : this.outputStatus.activeFullscreenByList,
      activeNdiByList: partial.activeNdiByList
        ? { ...partial.activeNdiByList }
        : this.outputStatus.activeNdiByList,
      ndiSourceNamesByList: partial.ndiSourceNamesByList
        ? { ...partial.ndiSourceNamesByList }
        : this.outputStatus.ndiSourceNamesByList,
    };
    const changed =
      next.isFullscreenActive !== this.outputStatus.isFullscreenActive ||
      next.isMultiFullscreenActive !== this.outputStatus.isMultiFullscreenActive ||
      next.isNdiActive !== this.outputStatus.isNdiActive ||
      next.isNdiMultiActive !== this.outputStatus.isNdiMultiActive ||
      next.ndiSourceName !== this.outputStatus.ndiSourceName ||
      JSON.stringify(next.activeFullscreenByList) !==
        JSON.stringify(this.outputStatus.activeFullscreenByList) ||
      JSON.stringify(next.activeNdiByList) !== JSON.stringify(this.outputStatus.activeNdiByList) ||
      JSON.stringify(next.ndiSourceNamesByList) !==
        JSON.stringify(this.outputStatus.ndiSourceNamesByList);
    this.outputStatus = next;
    if (changed && this.isMaster) {
      const snap = timerManagerService.getSnapshot();
      this.broadcastCurrentState(snap.status, snap.currentSeconds, true);
    }
  }

  private markCommandExecuted(id?: string): boolean {
    if (!id) return true;
    if (this.executedCommandIds.has(id)) return false;
    this.executedCommandIds.add(id);
    if (this.executedCommandIds.size > 200) {
      const first = this.executedCommandIds.values().next().value;
      if (first) this.executedCommandIds.delete(first);
    }
    return true;
  }

  private setupListeners() {
    // Listen for broadcast frames from Master (same-device windowing)
    this.bus.subscribe<DisplaySyncPayload>('SYNC_FRAME', (envelope) => {
      if (!this.isMaster) {
        this.acceptClientPayload(envelope.payload, 'bus');
      }
    });

    // Listen for preferences updated broadcast across windows
    this.bus.subscribe('PREFS_UPDATED', () => {
      if (!this.isMaster && typeof window !== 'undefined') {
        window.dispatchEvent(new Event('protimer-prefs-updated'));
      }
    });

    // Listen for sync requests from newly opened Preview / Secondary windows
    this.bus.subscribe('REQUEST_SYNC', () => {
      if (this.isMaster) {
        this.lastBusBgUrl = undefined;
        this.lastBusLogoUrl = undefined;
        this.lastBusCueImages.clear();
        const snap = timerManagerService.getSnapshot();
        this.broadcastCurrentState(snap.status, snap.currentSeconds, true);
      }
    });

    // Listen for remote control commands (same-device)
    this.bus.subscribe<{ id?: string; command: string; payload?: unknown }>('COMMAND', (envelope) => {
      if (this.isMaster) {
        if (this.markCommandExecuted(envelope.payload.id)) {
          this.handleRemoteCommand(envelope.payload.command, envelope.payload.payload);
        }
      }
    });

    // Master ticks and publishes state
    timerManagerService.subscribe((snapshot) => {
      if (this.isMaster) {
        this.broadcastCurrentState(snapshot.status, snapshot.currentSeconds);
      }
    });

    // Auto-blackout end action listener
    timerManagerService.onBlackout((blackout) => {
      if (this.isMaster) {
        this.setBlackout(blackout);
      }
    });

    // Immediately broadcast updated background images / style preferences when saved
    if (typeof window !== 'undefined') {
      window.addEventListener('protimer-prefs-updated', () => {
        if (this.isMaster) {
          this.lastPushedBgUrl = undefined;
          this.lastPushedLogoUrl = undefined;
          this.lastPushedCueImages.clear();
          this.lastBusBgUrl = undefined;
          this.lastBusLogoUrl = undefined;
          this.lastBusCueImages.clear();
          this.bus.post('PREFS_UPDATED', { timestamp: Date.now() });
          this.notifyPreferencesUpdated();
        } else if (this.lastPayload) {
          const prefs = storageService.getPreferences();
          const activeListId = this.lastPayload.activeListId || timerManagerService.getSnapshot().activeListId;
          const updatedPayload: DisplaySyncPayload = {
            ...this.lastPayload,
            formattedTime: formatSeconds(
              this.lastPayload.secondsRemaining,
              true,
              this.lastPayload.isOvertime,
              prefs
            ),
            clockTimeFormatted: formatClock(new Date(), undefined, prefs),
            dateFormatted: formatDate(new Date(), prefs),
            backgroundImageUrl: resolveBackgroundImageForList(prefs, activeListId),
            backgroundFit: prefs.backgroundFit || 'cover',
            backgroundImageOpacity: prefs.backgroundImageOpacity ?? 100,
            logoImageUrl: resolveLogoImageForList(prefs, activeListId),
            preferences: prefs,
            listActiveCues: this.lastPayload.listActiveCues?.map((item) => ({
              ...item,
              formattedTime: formatSeconds(item.secondsRemaining, true, item.isOvertime, prefs),
              backgroundImageUrl: resolveBackgroundImageForList(prefs, item.listId),
              logoImageUrl: resolveLogoImageForList(prefs, item.listId),
            })),
          };
          this.lastPayload = updatedPayload;
          this.notifyListeners(updatedPayload);
        }
      });
    }
  }

  /**
   * Listen via real-time SSE + resilient fallback polling (only when SSE is disconnected)
   * for incoming LAN commands sent by remote tablets/phones.
   */
  private startMasterPolling() {
    if (typeof window === 'undefined' || !this.isMaster) return;

    const drainPendingCommands = async () => {
      if (!this.isMaster || this.isPollingMasterCommands) return;
      this.isPollingMasterCommands = true;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timeoutId = controller ? setTimeout(() => controller.abort(), 3000) : null;
      try {
        const res = await fetch(resolveApiUrl('/api/lan/commands'), {
          signal: controller?.signal,
        });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.commands) && data.commands.length > 0) {
            for (const cmd of data.commands) {
              if (this.markCommandExecuted(cmd.id)) {
                this.handleRemoteCommand(cmd.command, cmd.payload);
              }
            }
          }
        }
      } catch {
        // Silently ignore if offline or timed out
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
        this.isPollingMasterCommands = false;
      }
    };

    // 1. Instant real-time SSE listener for COMMAND_DISPATCHED (~1ms latency)
    try {
      if (this.masterEventSource) {
        this.masterEventSource.close();
      }
      this.masterSseOpen = false;
      this.masterEventSource = new EventSource(resolveApiUrl('/api/lan/stream?role=master'));
      this.masterEventSource.onopen = () => {
        this.masterSseOpen = true;
        // Drain any commands queued while disconnected
        void drainPendingCommands();
      };
      this.masterEventSource.onerror = () => {
        this.masterSseOpen = false;
      };
      this.masterEventSource.onmessage = (event) => {
        if (!this.isMaster) return;
        try {
          const data = JSON.parse(event.data);
          if (data.type === 'COMMAND_DISPATCHED' && data.command) {
            const cmd = data.command;
            if (this.markCommandExecuted(cmd.id)) {
              this.handleRemoteCommand(cmd.command, cmd.payload);
            }
          }
        } catch {
          // Ignore malformed frame
        }
      };
    } catch {
      this.masterSseOpen = false;
    }

    // 2. Fallback polling ONLY when SSE is not connected (1000ms with in-flight guard)
    if (this.masterPollInterval) {
      clearInterval(this.masterPollInterval);
    }
    this.masterPollInterval = setInterval(() => {
      if (!this.isMaster || this.masterSseOpen) return;
      void drainPendingCommands();
    }, 1000);
  }

  /**
   * Client-side LAN synchronization for devices on the local network.
   */
  private setupClientLanSync() {
    if (typeof window === 'undefined') return;

    const searchParams = new URLSearchParams(window.location.search);
    const displayRole = searchParams.get('display') || 'client';
    const pinnedListId = searchParams.get('listId') || '';

    // 1. Server-Sent Events (SSE) for low latency
    const connectSse = () => {
      try {
        if (this.clientEventSource) {
          this.clientEventSource.close();
        }
        const streamQuery = new URLSearchParams();
        streamQuery.set('role', displayRole);
        if (pinnedListId) {
          streamQuery.set('listId', pinnedListId);
        }
        this.clientEventSource = new EventSource(
          resolveApiUrl(`/api/lan/stream?${streamQuery.toString()}`)
        );

        this.clientEventSource.onmessage = (event) => {
          try {
            const data = JSON.parse(event.data);
            if (data.state) {
              this.acceptClientPayload(data.state, 'sse');
            }
          } catch (e) {
            console.error('SSE parse error:', e);
          }
        };

        this.clientEventSource.onerror = () => {
          // SSE failed or reconnecting, fallback polling will take over if frames stall
        };
      } catch {
        // SSE not supported or blocked
      }
    };

    connectSse();

    // 2. Initial fetch + fallback polling (ONLY fires when BroadcastChannel AND SSE have been silent > 2.5s)
    const fetchState = async (isInitial = false) => {
      if (this.isFetchingClientState) return;
      if (!isInitial && this.hasReceivedMasterSync && Date.now() - this.lastRealtimeFrameAt < 2500) {
        return;
      }
      this.isFetchingClientState = true;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timeoutId = controller ? setTimeout(() => controller.abort(), 4000) : null;
      try {
        const res = await fetch(resolveApiUrl('/api/lan/state'), {
          signal: controller?.signal,
        });
        if (res.ok) {
          const data = await res.json();
          if (data.state) {
            this.acceptClientPayload(data.state, isInitial ? 'sse' : 'poll');
          }
        }
      } catch {
        // Ignore network drops / timeouts
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
        this.isFetchingClientState = false;
      }
    };

    void fetchState(true);
    if (this.clientPollInterval) {
      clearInterval(this.clientPollInterval);
    }
    this.clientPollInterval = setInterval(() => {
      void fetchState(false);
    }, 1500);
  }

  private handleRemoteCommand(command: string, payload?: unknown) {
    const cmdUpper = String(command).toUpperCase();
    const p = payload as any;
    const targetListId = typeof p?.listId === 'string' && p.listId ? p.listId : undefined;

    switch (cmdUpper) {
      case 'START':
        timerManagerService.start(p?.timerId, targetListId);
        break;
      case 'PAUSE':
        timerManagerService.pause(p?.timerId, targetListId);
        break;
      case 'STOP':
        timerManagerService.stop(p?.timerId, targetListId);
        break;
      case 'RESTART':
        timerManagerService.restart(p?.timerId, targetListId);
        break;
      case 'SELECT_TIMER':
        if (p?.timerId) {
          timerManagerService.cue(p.timerId, targetListId);
        }
        break;
      case 'SWITCH_LIST':
        if (p?.listId) {
          timerManagerService.switchList(p.listId);
        }
        break;
      case 'ADJUST_DURATION':
        if (typeof p?.secondsDelta === 'number') {
          timerManagerService.adjustDuration(p.secondsDelta, p?.timerId, targetListId);
        } else if (typeof p === 'number') {
          timerManagerService.adjustDuration(p, undefined, targetListId);
        }
        break;
      case 'MOVE_NEXT':
      case 'CUE_NEXT':
        timerManagerService.moveNextCue(targetListId);
        break;
      case 'MOVE_PREV':
      case 'CUE_PREV':
        timerManagerService.movePrevCue(targetListId);
        break;
      case 'SET_TIMER_DURATION':
        if (p?.timerId && typeof p?.durationSeconds === 'number') {
          timerManagerService.setTimerDuration(p.timerId, p.durationSeconds);
        }
        break;
      case 'SET_SPEED':
        if (typeof p?.speed === 'number') {
          timerManagerService.setSpeed(p.speed, p?.timerId);
        }
        break;
      case 'RECORD_LAP':
        timerManagerService.recordLap(p?.timerId);
        break;
      case 'RESET_LAPS':
        timerManagerService.resetLaps(p?.timerId);
        break;
      case 'ADD_TIMER':
        timerManagerService.addTimer(p?.timer || p || {}, targetListId);
        break;
      case 'UPDATE_TIMER':
        if (p?.timerId && p?.updates) {
          timerManagerService.updateTimer(p.timerId, p.updates);
        }
        break;
      case 'DELETE_TIMER':
        if (p?.timerId) {
          timerManagerService.deleteTimer(p.timerId);
        }
        break;
      case 'DUPLICATE_TIMER':
        if (p?.timerId) {
          timerManagerService.duplicateTimer(p.timerId, p?.newTimerId);
        }
        break;
      case 'REORDER_TIMERS':
        if (typeof p?.sourceIndex === 'number' && typeof p?.destinationIndex === 'number') {
          timerManagerService.reorderTimers(p.sourceIndex, p.destinationIndex, targetListId);
        }
        break;
      case 'RENAME_TIMER':
        if (p?.timerId && typeof p?.newName === 'string') {
          timerManagerService.renameTimer(p.timerId, p.newName);
        }
        break;
      case 'SET_TIMER_COLOR':
        if (p?.timerId) {
          timerManagerService.setTimerColor(p.timerId, p?.colorTag);
        }
        break;
      case 'COPY_TIMER_TO_LIST':
        if (p?.timerId && p?.targetListId) {
          timerManagerService.copyTimerToList(p.timerId, p.targetListId, p?.newTimerId);
        }
        break;
      case 'ADD_LIST':
        timerManagerService.addList(p?.name, p?.description, p?.listId);
        break;
      case 'RENAME_LIST':
        if (p?.listId && typeof p?.newName === 'string') {
          timerManagerService.renameList(p.listId, p.newName);
        }
        break;
      case 'SET_LIST_COLOR':
        if (p?.listId) {
          timerManagerService.setListColor(p.listId, p?.color);
        }
        break;
      case 'COPY_LIST_CUES_TO_LIST':
        if (p?.sourceListId && p?.targetListId) {
          timerManagerService.copyListCuesToList(
            p.sourceListId,
            p.targetListId,
            p?.mode === 'replace' ? 'replace' : 'append'
          );
        }
        break;
      case 'DELETE_LIST':
        if (p?.listId) {
          timerManagerService.deleteList(p.listId);
        }
        break;
      case 'DUPLICATE_LIST':
        if (p?.listId) {
          timerManagerService.duplicateList(p.listId);
        }
        break;
      case 'REORDER_LISTS':
        if (typeof p?.sourceIndex === 'number' && typeof p?.destinationIndex === 'number') {
          timerManagerService.reorderLists(p.sourceIndex, p.destinationIndex);
        }
        break;
      case 'RESET_COMPLETED_TIMERS':
        timerManagerService.resetCompletedTimers(targetListId);
        break;
      case 'UNDO':
        timerManagerService.undo();
        break;
      case 'REDO':
        timerManagerService.redo();
        break;
      case 'DELETE_RUN_LOG':
        if (p?.logId) {
          timerManagerService.deleteRunLog(p.logId);
        }
        break;
      case 'CLEAR_RUN_LOGS':
        timerManagerService.clearRunLogs();
        break;
      case 'TOGGLE_BLACKOUT':
        this.toggleBlackout();
        return;
      case 'SET_BLACKOUT':
        this.setBlackout(Boolean(p?.blackout));
        return;
      case 'TOGGLE_CLOCK':
        this.toggleClockMode();
        return;
      case 'SET_MESSAGE':
        if (p) {
          this.setMessage(typeof p === 'string' ? { text: p } : (p as StageMessage));
        }
        return;
      case 'TOGGLE_MESSAGE_VISIBILITY':
        this.toggleMessageVisibility();
        return;
      case 'CLEAR_MESSAGE':
        this.clearMessage();
        return;
      case 'TOGGLE_FULLSCREEN':
      case 'OPEN_FULLSCREEN':
      case 'CLOSE_FULLSCREEN':
      case 'TOGGLE_MULTI_FULLSCREEN':
      case 'TOGGLE_NDI':
      case 'TOGGLE_NDI_MULTI':
        if (this.outputCommandHandler) {
          this.outputCommandHandler(cmdUpper, p);
        }
        break;
    }

    // Immediately broadcast updated state back to all LAN clients and displays
    if (this.isMaster) {
      const snap = timerManagerService.getSnapshot();
      this.broadcastCurrentState(snap.status, snap.currentSeconds, true);
    }
  }

  private buildPayload(
    status: TimerStatus,
    currentSeconds: number,
    includeHeavyCollections: boolean = true
  ): DisplaySyncPayload {
    const snap = timerManagerService.getSnapshot();
    const activeListId = snap.activeListId;
    const allLists = timerManagerService.getAllLists();
    const currentListObj = allLists.find((l) => l.id === activeListId) || allLists[0];
    const activeListName = currentListObj?.name || 'Cue List';
    const activeListColor = currentListObj?.color;
    const listsSummary = allLists.map((l) => ({
      id: l.id,
      name: l.name,
      color: l.color,
      runningCount: timerManagerService.getRunningTimerCount(l.id),
    }));

    const runningOrActiveTimer = timerManagerService.getActiveTimer();
    const cuedTimer = timerManagerService.getCuedTimer();
    const displayTarget = runningOrActiveTimer || cuedTimer;
    const nextTimer = timerManagerService.getNextTimer();
    const isOvertime = status === 'overtime' || currentSeconds < 0;

    const alertInfo = computeActiveAlert(displayTarget, currentSeconds, status);
    const activeAlertLevel: 'none' | 'warning' | 'danger' = 
      alertInfo.level === 'alert2' || alertInfo.level === 'overtime'
        ? 'danger'
        : (alertInfo.level === 'alert1' ? 'warning' : 'none');
    const alertColor = alertInfo.color;
    const alertFlash = alertInfo.flash;
    const alertOnOff = alertInfo.onOff;

    const totalDur = displayTarget?.durationSeconds || 1;
    const progressPercent = runningOrActiveTimer
      ? Math.min(100, Math.max(0, ((totalDur - currentSeconds) / totalDur) * 100))
      : 0;

    // Get active rundown timers for remote selection
    const allActiveTimers = timerManagerService.getActiveListTimers();
    const timerList = allActiveTimers.map((t) => ({
      id: t.id,
      name: t.name,
      durationFormatted: formatSeconds(t.durationSeconds, true),
      status: t.status || 'idle',
      isCued: t.id === snap.cuedTimerId,
      colorTag: t.colorTag,
    }));

    // Get active cues across all Cue List tabs for independent Multi FS display
    const listActiveCues = timerManagerService.getAllListsActiveCues();

    // Resolve background and logo image for the active list
    const prefs = storageService.getPreferences();
    const backgroundImageUrl = resolveBackgroundImageForList(prefs, activeListId);
    const logoImageUrl = resolveLogoImageForList(prefs, activeListId);

    const ndiSourceNamesByList: Record<string, string> = {};
    for (const l of allLists) {
      ndiSourceNamesByList[l.id] = formatListNdiSourceName(l.name, prefs.ndiSourceName);
    }
    const resolvedNdiSourceName =
      ndiSourceNamesByList[activeListId] ||
      formatListNdiSourceName(activeListName, prefs.ndiSourceName);
    const isListNdiActive = Boolean(this.outputStatus.activeNdiByList[activeListId]);

    return {
      activeListId,
      activeListName,
      activeListColor,
      activeTimerId: snap.activeTimerId,
      cuedTimerId: snap.cuedTimerId,
      lists: listsSummary,
      activeTimer: displayTarget,
      nextTimer,
      status,
      formattedTime: formatSeconds(currentSeconds, true, isOvertime, prefs),
      secondsRemaining: currentSeconds,
      totalDurationSeconds: totalDur,
      progressPercent,
      isOvertime,
      overtimeFormatted: isOvertime ? formatSeconds(Math.abs(currentSeconds), true, true, prefs) : '00:00:00',
      activeAlertLevel,
      alertColor,
      alertFlash,
      alertOnOff,
      activeMessage: this.activeMessage ? { ...this.activeMessage } : null,
      clockTimeFormatted: formatClock(new Date(), undefined, prefs),
      dateFormatted: formatDate(new Date(), prefs),
      isBlackout: this.isBlackout,
      isClockMode: this.isClockMode,
      speed: snap.speed,
      timestamp: Date.now(),
      backgroundImageUrl,
      backgroundFit: prefs.backgroundFit || 'cover',
      backgroundImageOpacity: prefs.backgroundImageOpacity ?? 100,
      logoImageUrl,
      preferences: prefs,
      timerList,
      listActiveCues,
      ...(includeHeavyCollections
        ? {
            fullLists: allLists,
            allTimers: timerManagerService.getAllTimers(),
            runLogs: timerManagerService.getRunLogs(),
          }
        : {}),
      isFullscreenActive: this.outputStatus.isFullscreenActive,
      activeFullscreenByList: { ...this.outputStatus.activeFullscreenByList },
      isMultiFullscreenActive: this.outputStatus.isMultiFullscreenActive,
      isNdiActive: isListNdiActive || this.outputStatus.isNdiMultiActive,
      isNdiMultiActive: this.outputStatus.isNdiMultiActive,
      activeNdiByList: { ...this.outputStatus.activeNdiByList },
      ndiSourceNamesByList,
      ndiSourceName: resolvedNdiSourceName,
    };
  }

  public notifyPreferencesUpdated(): void {
    const snap = timerManagerService.getSnapshot();
    this.broadcastCurrentState(snap.status, snap.currentSeconds, true);
  }

  private flushLanPushQueue(): void {
    if (this.isPushingLanState || !this.pendingLanPush) return;
    const nextToPush = this.pendingLanPush;
    this.pendingLanPush = null;
    this.isPushingLanState = true;
    this.lastLanPushAt = Date.now();

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 8000) : null;

    fetch(resolveApiUrl('/api/lan/state'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller?.signal,
      body: JSON.stringify(nextToPush),
    })
      .catch(() => {})
      .finally(() => {
        if (timeoutId) clearTimeout(timeoutId);
        this.isPushingLanState = false;
        if (this.pendingLanPush) {
          this.flushLanPushQueue();
        }
      });
  }

  public broadcastCurrentState(status: TimerStatus, currentSeconds: number, immediate: boolean = false) {
    const now = Date.now();
    const snap = timerManagerService.getSnapshot();
    const structuralChange =
      immediate ||
      snap.activeListId !== this.lastPushedListId ||
      status !== this.lastPushedStatus ||
      snap.activeTimerId !== this.lastPushedTimerId ||
      snap.cuedTimerId !== this.lastPushedCuedTimerId;
    const shouldIncludeHeavy =
      structuralChange || now - this.lastFullLanSyncAt >= 45000;

    const payload = this.buildPayload(status, currentSeconds, shouldIncludeHeavy);

    this.lastPayload = payload;
    this.notifyListeners(payload);

    // Prune image cache entries for deleted lists so Maps stay strictly bounded over 24h+ runs
    if (payload.listActiveCues && this.lastBusCueImages.size > payload.listActiveCues.length + 4) {
      const validIds = new Set(payload.listActiveCues.map((c) => c.listId));
      for (const k of this.lastBusCueImages.keys()) {
        if (!validIds.has(k)) this.lastBusCueImages.delete(k);
      }
      for (const k of this.lastPushedCueImages.keys()) {
        if (!validIds.has(k)) this.lastPushedCueImages.delete(k);
      }
    }

    // Optimize BroadcastChannel payload so ticks don't structured-clone megabytes of unchanged base64 strings
    const busPrefs = payload.preferences
      ? {
          ...payload.preferences,
          backgroundImageDataUrl: '',
          logoImageDataUrl: '',
          listBackgroundImages: {},
          listLogoImages: {},
        }
      : undefined;
    const busBgToSend =
      !immediate && payload.backgroundImageUrl === this.lastBusBgUrl
        ? '__CACHED__'
        : payload.backgroundImageUrl;
    const busLogoToSend =
      !immediate && payload.logoImageUrl === this.lastBusLogoUrl
        ? '__CACHED__'
        : payload.logoImageUrl;
    this.lastBusBgUrl = payload.backgroundImageUrl;
    this.lastBusLogoUrl = payload.logoImageUrl;

    const busListCues = payload.listActiveCues?.map((cue) => {
      const prevCue = this.lastBusCueImages.get(cue.listId);
      const cueBg =
        !immediate && prevCue && prevCue.bg === cue.backgroundImageUrl
          ? '__CACHED__'
          : cue.backgroundImageUrl;
      const cueLogo =
        !immediate && prevCue && prevCue.logo === cue.logoImageUrl
          ? '__CACHED__'
          : cue.logoImageUrl;
      this.lastBusCueImages.set(cue.listId, {
        bg: cue.backgroundImageUrl,
        logo: cue.logoImageUrl,
      });
      return {
        ...cue,
        backgroundImageUrl: cueBg,
        logoImageUrl: cueLogo,
      };
    });

    // On routine running ticks, omit heavy desktop-only history/all-timers clones from same-device BroadcastChannel
    const busFrame: DisplaySyncPayload = {
      ...payload,
      backgroundImageUrl: busBgToSend,
      logoImageUrl: busLogoToSend,
      listActiveCues: busListCues,
      preferences: busPrefs,
      ...(immediate ? {} : { fullLists: undefined, allTimers: undefined, runLogs: undefined }),
    };

    this.bus.post('SYNC_FRAME', busFrame);

    // Push state to LAN/NDI API for remote network capture & mobile/desktop controllers
    if (this.isMaster && typeof window !== 'undefined') {
      const lanPrefs = shouldIncludeHeavy && payload.preferences
        ? {
            ...payload.preferences,
            backgroundImageDataUrl: '',
            logoImageDataUrl: '',
            listBackgroundImages: {},
            listLogoImages: {},
          }
        : undefined;

      const bgToSend =
        payload.backgroundImageUrl === this.lastPushedBgUrl
          ? '__CACHED__'
          : payload.backgroundImageUrl;
      const logoToSend =
        payload.logoImageUrl === this.lastPushedLogoUrl
          ? '__CACHED__'
          : payload.logoImageUrl;

      this.lastPushedBgUrl = payload.backgroundImageUrl;
      this.lastPushedLogoUrl = payload.logoImageUrl;

      const optimizedListCues = payload.listActiveCues?.map((cue) => {
        const prevCueImg = this.lastPushedCueImages.get(cue.listId);
        const cueBg =
          prevCueImg && prevCueImg.bg === cue.backgroundImageUrl
            ? '__CACHED__'
            : cue.backgroundImageUrl;
        const cueLogo =
          prevCueImg && prevCueImg.logo === cue.logoImageUrl
            ? '__CACHED__'
            : cue.logoImageUrl;
        this.lastPushedCueImages.set(cue.listId, {
          bg: cue.backgroundImageUrl,
          logo: cue.logoImageUrl,
        });
        return {
          ...cue,
          backgroundImageUrl: cueBg,
          logoImageUrl: cueLogo,
        };
      });

      const lanPayload: DisplaySyncPayload = {
        ...payload,
        backgroundImageUrl: bgToSend,
        logoImageUrl: logoToSend,
        listActiveCues: optimizedListCues,
        preferences: lanPrefs,
      };

      const allActiveTimers = shouldIncludeHeavy
        ? timerManagerService.getActiveListTimers()
        : undefined;

      this.pendingLanPush = allActiveTimers
        ? { state: lanPayload, timers: allActiveTimers }
        : { state: lanPayload };

      // 350ms throttle for routine running ticks; 0ms immediate for structural/button actions
      const ROUTINE_PUSH_INTERVAL_MS = 350;
      if (!structuralChange && now - this.lastLanPushAt < ROUTINE_PUSH_INTERVAL_MS) {
        if (!this.trailingLanPushTimeout) {
          const remainingMs = Math.max(20, ROUTINE_PUSH_INTERVAL_MS - (now - this.lastLanPushAt));
          this.trailingLanPushTimeout = setTimeout(() => {
            this.trailingLanPushTimeout = null;
            this.flushLanPushQueue();
          }, remainingMs);
        }
        return;
      }

      if (this.trailingLanPushTimeout) {
        clearTimeout(this.trailingLanPushTimeout);
        this.trailingLanPushTimeout = null;
      }

      if (shouldIncludeHeavy) {
        this.lastFullLanSyncAt = now;
      }
      this.lastPushedListId = payload.activeListId;
      this.lastPushedStatus = payload.status;
      this.lastPushedTimerId = payload.activeTimerId;
      this.lastPushedCuedTimerId = payload.cuedTimerId;

      this.flushLanPushQueue();
    }
  }

  // --- DISPLAY TOGGLES ---

  public toggleBlackout(): void {
    if (!this.isMaster) {
      this.sendRemoteCommand('TOGGLE_BLACKOUT');
      return;
    }
    this.isBlackout = !this.isBlackout;
    const snap = timerManagerService.getSnapshot();
    this.broadcastCurrentState(snap.status, snap.currentSeconds, true);
  }

  public setBlackout(blackout: boolean): void {
    if (!this.isMaster) {
      this.sendRemoteCommand('SET_BLACKOUT', { blackout });
      return;
    }
    this.isBlackout = blackout;
    const snap = timerManagerService.getSnapshot();
    this.broadcastCurrentState(snap.status, snap.currentSeconds, true);
  }

  public toggleClockMode(): void {
    if (!this.isMaster) {
      this.sendRemoteCommand('TOGGLE_CLOCK');
      return;
    }
    this.isClockMode = !this.isClockMode;
    const snap = timerManagerService.getSnapshot();
    this.broadcastCurrentState(snap.status, snap.currentSeconds, true);
  }

  public setMessage(msg: Partial<StageMessage>): void {
    if (!this.isMaster) {
      this.sendRemoteCommand('SET_MESSAGE', msg);
      return;
    }
    this.activeMessage = {
      id: generateId('msg'),
      text: msg.text || '',
      visible: true,
      flash: msg.flash ?? false,
      urgent: msg.urgent ?? false,
      color: msg.color || '#f97316',
      createdAt: Date.now(),
      ...msg,
    };
    const snap = timerManagerService.getSnapshot();
    this.broadcastCurrentState(snap.status, snap.currentSeconds, true);
  }

  public toggleMessageVisibility(): void {
    if (!this.isMaster) {
      this.sendRemoteCommand('TOGGLE_MESSAGE_VISIBILITY');
      return;
    }
    if (!this.activeMessage) {
      this.setMessage({ text: 'STANDBY', visible: true });
      return;
    }
    this.activeMessage.visible = !this.activeMessage.visible;
    const snap = timerManagerService.getSnapshot();
    this.broadcastCurrentState(snap.status, snap.currentSeconds, true);
  }

  public clearMessage(): void {
    if (!this.isMaster) {
      this.sendRemoteCommand('CLEAR_MESSAGE');
      return;
    }
    this.activeMessage = null;
    const snap = timerManagerService.getSnapshot();
    this.broadcastCurrentState(snap.status, snap.currentSeconds, true);
  }

  public getActiveMessage(): StageMessage | null {
    return this.activeMessage;
  }

  public isDisplayBlackout(): boolean {
    return this.isBlackout;
  }

  public isDisplayClock(): boolean {
    return this.isClockMode;
  }

  // --- REMOTE DISPATCH (WITH 0ms OPTIMISTIC FEEDBACK) ---

  private applyOptimisticClientUpdate(command: string, payload?: unknown): void {
    if (!this.lastPayload) return;
    const cmdUpper = String(command).toUpperCase();
    const p = payload as any;
    const now = Date.now();
    this.optimisticLockUntil = now + 220;
    const next: DisplaySyncPayload = { ...this.lastPayload, timestamp: now };

    switch (cmdUpper) {
      case 'START':
        next.status = 'running';
        break;
      case 'PAUSE':
        next.status = next.status === 'paused' ? 'running' : 'paused';
        break;
      case 'STOP':
        next.status = 'idle';
        break;
      case 'RESTART':
        next.secondsRemaining = next.totalDurationSeconds;
        next.formattedTime = formatSeconds(next.totalDurationSeconds, true, false, next.preferences);
        next.isOvertime = false;
        next.progressPercent = 0;
        next.status = 'running';
        break;
      case 'SELECT_TIMER':
        if (p?.timerId) {
          next.cuedTimerId = p.timerId;
          if (next.timerList) {
            next.timerList = next.timerList.map((item) => ({
              ...item,
              isCued: item.id === p.timerId,
            }));
          }
        }
        break;
      case 'MOVE_NEXT':
      case 'CUE_NEXT': {
        if (next.timerList && next.timerList.length > 0) {
          const curIdx = next.timerList.findIndex((item) => item.isCued);
          const nextIdx = curIdx >= 0 ? (curIdx + 1) % next.timerList.length : 0;
          const nextId = next.timerList[nextIdx]?.id;
          if (nextId) {
            next.cuedTimerId = nextId;
            next.timerList = next.timerList.map((item, idx) => ({
              ...item,
              isCued: idx === nextIdx,
            }));
          }
        }
        break;
      }
      case 'MOVE_PREV':
      case 'CUE_PREV': {
        if (next.timerList && next.timerList.length > 0) {
          const curIdx = next.timerList.findIndex((item) => item.isCued);
          const prevIdx =
            curIdx >= 0
              ? (curIdx - 1 + next.timerList.length) % next.timerList.length
              : 0;
          const prevId = next.timerList[prevIdx]?.id;
          if (prevId) {
            next.cuedTimerId = prevId;
            next.timerList = next.timerList.map((item, idx) => ({
              ...item,
              isCued: idx === prevIdx,
            }));
          }
        }
        break;
      }
      case 'SWITCH_LIST':
        if (p?.listId) {
          next.activeListId = p.listId;
          const foundList = next.lists?.find((l) => l.id === p.listId);
          if (foundList) {
            next.activeListName = foundList.name;
          }
          const cueSummary = next.listActiveCues?.find((c) => c.listId === p.listId);
          if (cueSummary) {
            next.activeTimer = cueSummary.activeTimer;
            next.activeTimerId = cueSummary.activeTimerId ?? null;
            next.cuedTimerId = cueSummary.cuedTimerId ?? null;
            next.nextTimer = cueSummary.nextTimer;
            next.status = cueSummary.status;
            next.formattedTime = cueSummary.formattedTime;
            next.secondsRemaining = cueSummary.secondsRemaining;
            next.totalDurationSeconds = cueSummary.totalDurationSeconds;
            next.progressPercent = cueSummary.progressPercent;
            next.isOvertime = cueSummary.isOvertime;
          }
        }
        break;
      case 'ADJUST_DURATION': {
        const delta = typeof p?.secondsDelta === 'number' ? p.secondsDelta : typeof p === 'number' ? p : 0;
        if (delta !== 0) {
          next.secondsRemaining += delta;
          next.totalDurationSeconds = Math.max(1, next.totalDurationSeconds + delta);
          next.isOvertime = next.secondsRemaining < 0;
          next.formattedTime = formatSeconds(next.secondsRemaining, true, next.isOvertime, next.preferences);
        }
        break;
      }
      case 'TOGGLE_BLACKOUT':
        next.isBlackout = !next.isBlackout;
        break;
      case 'TOGGLE_CLOCK':
        next.isClockMode = !next.isClockMode;
        break;
      case 'TOGGLE_FULLSCREEN':
        next.isFullscreenActive = !next.isFullscreenActive;
        break;
      case 'OPEN_FULLSCREEN':
        next.isFullscreenActive = true;
        break;
      case 'CLOSE_FULLSCREEN':
        next.isFullscreenActive = false;
        break;
      case 'TOGGLE_MULTI_FULLSCREEN':
        next.isMultiFullscreenActive = !next.isMultiFullscreenActive;
        break;
      case 'TOGGLE_NDI': {
        const lid = (typeof p?.listId === 'string' && p.listId) || next.activeListId || 'list_1';
        const nextMap = { ...(next.activeNdiByList || {}) };
        if (nextMap[lid]) {
          delete nextMap[lid];
        } else {
          nextMap[lid] = true;
        }
        next.activeNdiByList = nextMap;
        next.isNdiActive = Boolean(nextMap[lid]) || Boolean(next.isNdiMultiActive);
        break;
      }
      case 'TOGGLE_NDI_MULTI':
        next.isNdiMultiActive = !next.isNdiMultiActive;
        next.isNdiActive =
          Boolean(next.activeNdiByList?.[next.activeListId || 'list_1']) ||
          Boolean(next.isNdiMultiActive);
        break;
      case 'SET_MESSAGE':
        if (p) {
          const text = typeof p === 'string' ? p : p.text || '';
          next.activeMessage = {
            id: 'optimistic_msg',
            text,
            visible: typeof p === 'object' && p.visible !== undefined ? Boolean(p.visible) : true,
            flash: typeof p === 'object' ? Boolean(p.flash) : false,
            urgent: typeof p === 'object' ? Boolean(p.urgent) : false,
            color: (typeof p === 'object' && p.color) || '#f97316',
            createdAt: Date.now(),
          };
        }
        break;
      case 'TOGGLE_MESSAGE_VISIBILITY':
        if (next.activeMessage) {
          next.activeMessage = {
            ...next.activeMessage,
            visible: !next.activeMessage.visible,
          };
        } else {
          next.activeMessage = {
            id: 'optimistic_msg',
            text: 'STANDBY',
            visible: true,
            flash: false,
            urgent: false,
            color: '#f97316',
            createdAt: Date.now(),
          };
        }
        break;
      case 'CLEAR_MESSAGE':
        next.activeMessage = null;
        break;
    }

    this.lastPayload = next;
    this.notifyListeners(next);
  }

  public async sendRemoteCommand(command: string, payload?: unknown, pin?: string): Promise<{ success: boolean; error?: string }> {
    const cmdId = `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const p = payload as any;
    const listIdFromPayload = typeof p?.listId === 'string' ? p.listId : '';
    const listIdFromUrl =
      typeof window !== 'undefined'
        ? new URLSearchParams(window.location.search).get('listId') || ''
        : '';
    const effectiveListId = listIdFromPayload || listIdFromUrl;
    const enrichedPayload =
      effectiveListId && p && typeof p === 'object' && !p.listId
        ? { ...p, listId: effectiveListId }
        : effectiveListId && p === undefined
        ? { listId: effectiveListId }
        : payload;

    // 0. If called on Master directly (e.g. from LAN Hub modal), execute immediately in 0ms
    if (this.isMaster) {
      this.markCommandExecuted(cmdId);
      this.handleRemoteCommand(command, enrichedPayload);
      return { success: true };
    }

    // 1. Instant 0ms optimistic update on the remote client UI
    this.applyOptimisticClientUpdate(command, enrichedPayload);

    // 2. Same-device broadcast (instant across browser tabs on the same machine)
    this.bus.post('COMMAND', { id: cmdId, command, payload: enrichedPayload });

    // 3. LAN network dispatch (for smartphones, tablets, and other computers)
    if (typeof window !== 'undefined') {
      try {
        const storedPin =
          pin ||
          (effectiveListId ? sessionStorage.getItem(`protimer_lan_pin_${effectiveListId}`) : '') ||
          (listIdFromUrl ? sessionStorage.getItem(`protimer_lan_pin_${listIdFromUrl}`) : '') ||
          sessionStorage.getItem('protimer_lan_pin') ||
          '';
        const res = await fetch(resolveApiUrl('/api/lan/command'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            command,
            payload: enrichedPayload,
            pin: storedPin,
            listId: effectiveListId || undefined,
            authListId: listIdFromUrl || undefined,
          }),
        });
        const result = await res.json();
        return result;
      } catch (e: any) {
        return { success: false, error: e.message };
      }
    }
    return { success: true };
  }

  // --- SUBSCRIPTIONS ---

  public subscribe(listener: DisplaySyncListener): () => void {
    this.listeners.add(listener);
    if (this.lastPayload) {
      listener(this.lastPayload);
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners(payload: DisplaySyncPayload) {
    this.listeners.forEach((cb) => {
      try {
        cb(payload);
      } catch (e) {
        console.error('Display sync listener error:', e);
      }
    });
  }

  // --- WINDOW LAUNCHER ---

  public openDisplayWindow(
    target: DisplayTarget,
    bounds?: { x: number; y: number; width: number; height: number },
    listId?: string
  ): Window | null {
    const listQuery = listId ? `&listId=${encodeURIComponent(listId)}` : '';
    const url = `${window.location.origin}${window.location.pathname}?display=${target}${listQuery}`;
    const windowName = listId ? `ProTimer_${target}_${listId}_Window` : `ProTimer_${target}_Window`;
    const isCompactPopout = target === 'preview' || target === 'presenter';
    const defaultWidth = isCompactPopout ? 360 : 1280;
    const defaultHeight = isCompactPopout ? 240 : 720;
    const defaultLeft =
      target === 'preview' ? Math.max(20, window.screen.availWidth - 390) : isCompactPopout ? 28 : 0;
    const defaultTop = isCompactPopout ? 60 : 0;

    const resolvedBounds =
      bounds ||
      (target === 'preview' || target === 'presenter'
        ? loadPopoutWindowBounds(
            target,
            { x: defaultLeft, y: defaultTop, width: defaultWidth, height: defaultHeight },
            150,
            90
          )
        : { x: defaultLeft, y: defaultTop, width: defaultWidth, height: defaultHeight });

    const width = resolvedBounds.width;
    const height = resolvedBounds.height;
    const left = resolvedBounds.x;
    const top = resolvedBounds.y;
    const features = `width=${width},height=${height},left=${left},top=${top},resizable=yes,menubar=no,toolbar=no,location=no,status=no`;
    const win = window.open(url, windowName, features);
    // Broadcast current state multiple times as the child window boots so it never misses initial sync
    for (const delay of [100, 300, 700]) {
      setTimeout(() => {
        const snap = timerManagerService.getSnapshot();
        this.broadcastCurrentState(snap.status, snap.currentSeconds);
      }, delay);
    }
    return win;
  }
}

export const displaySyncService = new DisplaySyncService();
