/**
 * Central Timer Management Engine.
 *
 * Implements high-precision, drift-free real-time timer calculations
 * using wall-clock timestamp deltas (immune to setInterval drift and background tab throttling).
 *
 * Supports:
 * - START: Start selected timer
 * - STOP: Stop selected timer
 * - PAUSE: Pause selected timer while preserving current value
 * - RESTART: Reset timer to original duration and start again immediately
 * - CUE: Return timer to configured starting value without auto-starting
 * - Duration Controls: Increase, decrease, manual editing, and configurable increments
 * - Speed Control: 1% to 200% (50% = half speed, 200% = twice as fast)
 * - Timer Types: Countdown, Count Up, Stopwatch (with Laps), Digital Clock, Meeting Timer
 * - Multiple independently running timers
 */

import { 
  TimerItem, 
  TimerList, 
  TimerStatus, 
  TimerSnapshot, 
  StopwatchLap,
  TimerAlert,
  ListExportData,
  AllListsBackupData,
  ListActiveCueSummary,
  TimerRunLogEntry,
  resolveBackgroundImageForList,
  resolveLogoImageForList
} from '../types';
import { generateId } from '../utilities/idGenerator';
import { formatSeconds } from '../utilities/timeFormatters';
import { storageService } from './storageService';
import { APP_VERSION } from '../constants/appVersion';
import { audioController } from '../audio/AudioController';
import { formatClock, calculateEndTime } from '../utilities/timeFormatters';
import {
  listTemplatesService,
  ListTemplate,
  ListTemplateCategory,
  TemplateLoadMode,
} from './listTemplatesService';
import { parseTimersCsv } from '../utils/csvTimerParser';

export type TimerManagerSubscriber = (snapshot: TimerSnapshot, timers: TimerItem[]) => void;

export interface ActiveAlertInfo {
  color?: string;
  flash: boolean;
  onOff: boolean;
  level: 'none' | 'alert1' | 'alert2' | 'overtime';
  name?: string;
}

/**
 * Universal evaluator for Alert 1 and Alert 2 thresholds across count down and count up timers.
 * Accurately determines when timer reaches Alert 1 threshold (applying Alert 1 color)
 * and when timer reaches Alert 2 threshold (applying Alert 2 color).
 */
export function computeActiveAlert(
  timer: TimerItem | null | undefined,
  currentSeconds: number,
  status?: TimerStatus
): ActiveAlertInfo {
  if (!timer || timer.type === 'spacer' || timer.type === 'empty') {
    return { flash: false, onOff: false, level: 'none' };
  }

  const isCountUp = timer.type === 'count_up' || timer.type === 'stopwatch';
  const isOvertime = status === 'overtime' || (!isCountUp && currentSeconds <= 0 && (status === 'running' || status === 'paused'));

  // If timer is in overtime (completed countdown or past zero)
  if (isOvertime) {
    const color = timer.alert2?.color || timer.alert1?.color || '#ef4444';
    const onOff = timer.alert2?.onOff ?? timer.alert1?.onOff ?? true;
    const flash = onOff ? false : (timer.alert2?.flash ?? timer.alert1?.flash ?? false);
    return { color, flash, onOff, level: 'overtime', name: 'Overtime' };
  }

  // Only apply alert colors when the timer is active/running/paused
  if (status !== 'running' && status !== 'paused') {
    return { flash: false, onOff: false, level: 'none' };
  }

  const a1 = timer.alert1;
  const a2 = timer.alert2;

  if (isCountUp) {
    // For Count Up: alert triggers when elapsed time reaches or exceeds the threshold
    const a1Due = a1 ? currentSeconds >= a1.timeSeconds : false;
    const a2Due = a2 ? currentSeconds >= a2.timeSeconds : false;

    if (a1Due && a2Due && a1 && a2) {
      // Both thresholds reached: whichever threshold was reached second (higher threshold) takes priority
      if (a2.timeSeconds >= a1.timeSeconds) {
        return { color: a2.color, flash: a2.flash, onOff: !!a2.onOff, level: 'alert2', name: a2.label || 'Alert 2' };
      } else {
        return { color: a1.color, flash: a1.flash, onOff: !!a1.onOff, level: 'alert1', name: a1.label || 'Alert 1' };
      }
    } else if (a2Due && a2) {
      return { color: a2.color, flash: a2.flash, onOff: !!a2.onOff, level: 'alert2', name: a2.label || 'Alert 2' };
    } else if (a1Due && a1) {
      return { color: a1.color, flash: a1.flash, onOff: !!a1.onOff, level: 'alert1', name: a1.label || 'Alert 1' };
    }
  } else {
    // For Countdown: alert triggers when remaining time drops to or below the threshold
    const a1Due = a1 ? currentSeconds <= a1.timeSeconds && currentSeconds > 0 : false;
    const a2Due = a2 ? currentSeconds <= a2.timeSeconds && currentSeconds > 0 : false;

    if (a1Due && a2Due && a1 && a2) {
      // Both thresholds met: whichever threshold is closer to zero (lower threshold / reached second) takes priority
      if (a2.timeSeconds <= a1.timeSeconds) {
        return { color: a2.color, flash: a2.flash, onOff: !!a2.onOff, level: 'alert2', name: a2.label || 'Alert 2' };
      } else {
        return { color: a1.color, flash: a1.flash, onOff: !!a1.onOff, level: 'alert1', name: a1.label || 'Alert 1' };
      }
    } else if (a2Due && a2) {
      return { color: a2.color, flash: a2.flash, onOff: !!a2.onOff, level: 'alert2', name: a2.label || 'Alert 2' };
    } else if (a1Due && a1) {
      return { color: a1.color, flash: a1.flash, onOff: !!a1.onOff, level: 'alert1', name: a1.label || 'Alert 1' };
    }
  }

  return { flash: false, onOff: false, level: 'none' };
}

class TimerManagerService {
  private timers: Map<string, TimerItem> = new Map();
  private lists: Map<string, TimerList> = new Map();
  private activeListId: string = 'list_1';

  private activeTimerId: string | null = null;
  private cuedTimerId: string | null = null;
  private activeTimerIdByList: Map<string, string | null> = new Map();
  private cuedTimerIdByList: Map<string, string | null> = new Map();

  // Set of IDs of timers currently running concurrently
  private runningTimerIds: Set<string> = new Set();

  // Timer execution history logs (Start & Stop timestamps)
  private runLogs: TimerRunLogEntry[] = [];
  private activeLogIdByTimerId: Map<string, string> = new Map();

  // Central drift-free wall-clock tick interval (10Hz internal precision, smart UI notification throttling)
  private intervalHandle: number | null = null;
  private readonly TICK_RATE_MS = 100;
  private lastTickRenderKey: string = '';
  private lastTickNotifyAt: number = 0;

  // Configurable duration adjustment increment (default: 60s / 1 min)
  private durationIncrementSeconds: number = 60;
  private autoAdvanceRundown: boolean = false;
  private wallClockCheckerInterval: any = null;

  private subscribers: Set<TimerManagerSubscriber> = new Set();
  private blackoutListeners: Set<(blackout: boolean) => void> = new Set();
  private isInitialized: boolean = false;
  private remoteCommandForwarder: ((command: string, payload?: unknown) => void) | null = null;
  private isApplyingRemoteState: boolean = false;
  private hasAppliedInitialRemoteList: boolean = false;

  private isRemoteClientMode(): boolean {
    return (
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('display') === 'lan_desktop'
    );
  }

  public setRemoteCommandForwarder(
    forwarder: ((command: string, payload?: unknown) => void) | null
  ): void {
    this.remoteCommandForwarder = forwarder;
  }

  private forwardRemote(command: string, payload?: unknown): void {
    if (this.remoteCommandForwarder && !this.isApplyingRemoteState) {
      this.remoteCommandForwarder(command, payload);
    }
  }

  public applyRemoteMasterState(payload: {
    fullLists?: TimerList[];
    allTimers?: TimerItem[];
    runLogs?: TimerRunLogEntry[];
    activeListId?: string;
    activeTimerId?: string | null;
    cuedTimerId?: string | null;
    listActiveCues?: ListActiveCueSummary[];
  }): void {
    if (!payload) return;
    this.isApplyingRemoteState = true;
    try {
      if (Array.isArray(payload.fullLists) && payload.fullLists.length > 0) {
        this.lists.clear();
        payload.fullLists.forEach((l) => {
          this.lists.set(l.id, { ...l, timerIds: Array.isArray(l.timerIds) ? [...l.timerIds] : [] });
        });
      }

      if (Array.isArray(payload.allTimers)) {
        const now = Date.now();
        this.timers.clear();
        this.runningTimerIds.clear();
        payload.allTimers.forEach((t) => {
          const clone: TimerItem = { ...t };
          (clone as unknown as { lastWallClockTime: number }).lastWallClockTime = now;
          this.timers.set(clone.id, clone);
          if (clone.status === 'running' || clone.status === 'overtime') {
            this.runningTimerIds.add(clone.id);
          }
        });
        if (this.runningTimerIds.size > 0) {
          this.ensureTickerRunning();
        } else {
          this.checkStopTicker();
        }
      }

      if (Array.isArray(payload.runLogs)) {
        this.runLogs = payload.runLogs.map((entry) => ({ ...entry }));
      }

      if (payload.activeListId && this.lists.has(payload.activeListId)) {
        this.activeListId = payload.activeListId;
        this.hasAppliedInitialRemoteList = true;
      } else if (!this.hasAppliedInitialRemoteList) {
        const urlListId =
          typeof window !== 'undefined'
            ? new URLSearchParams(window.location.search).get('listId') || ''
            : '';
        if (urlListId && this.lists.has(urlListId)) {
          this.activeListId = urlListId;
          this.hasAppliedInitialRemoteList = true;
        }
      } else if (!this.lists.has(this.activeListId)) {
        const firstList = this.getAllLists()[0];
        this.activeListId = firstList?.id || 'list_1';
      }

      if (Array.isArray(payload.listActiveCues)) {
        payload.listActiveCues.forEach((cueSummary) => {
          const realActiveId =
            cueSummary.activeTimerId !== undefined
              ? cueSummary.activeTimerId
              : cueSummary.activeTimer &&
                (cueSummary.activeTimer.status === 'running' ||
                  cueSummary.activeTimer.status === 'overtime' ||
                  cueSummary.activeTimer.status === 'paused')
              ? cueSummary.activeTimer.id
              : null;
          this.activeTimerIdByList.set(cueSummary.listId, realActiveId);
          this.cuedTimerIdByList.set(
            cueSummary.listId,
            cueSummary.cuedTimerId ?? realActiveId ?? null
          );
        });
      }

      if (payload.activeTimerId !== undefined) {
        this.activeTimerId = payload.activeTimerId;
        this.activeTimerIdByList.set(this.activeListId, payload.activeTimerId);
      } else {
        this.activeTimerId = this.activeTimerIdByList.get(this.activeListId) || null;
      }

      if (payload.cuedTimerId !== undefined) {
        this.cuedTimerId = payload.cuedTimerId;
        this.cuedTimerIdByList.set(this.activeListId, payload.cuedTimerId);
      } else {
        this.cuedTimerId = this.cuedTimerIdByList.get(this.activeListId) || null;
      }

      this.notifySubscribers();
    } finally {
      this.isApplyingRemoteState = false;
    }
  }

  public onBlackout(listener: (blackout: boolean) => void): () => void {
    this.blackoutListeners.add(listener);
    return () => {
      this.blackoutListeners.delete(listener);
    };
  }

  private triggerBlackout(blackout: boolean): void {
    this.blackoutListeners.forEach((fn) => {
      try {
        fn(blackout);
      } catch {}
    });
  }

  constructor() {
    // Listen for tab focus / visibility restoration to immediately catch up any background time
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden && this.runningTimerIds.size > 0) {
          this.tickAllRunning();
        }
      });
      window.addEventListener('focus', () => {
        if (this.runningTimerIds.size > 0) {
          this.tickAllRunning();
        }
      });
    }
  }

  public async initialize(): Promise<void> {
    if (this.isInitialized) return;

    // If running as a remote LAN Desktop Console client, state is synchronized live from Master.
    // Do not overwrite Master state, do not auto-cue or emit remote commands, and do not start duplicate wall-clock schedulers.
    if (this.isRemoteClientMode()) {
      if (!this.hasAppliedInitialRemoteList && this.lists.size === 0) {
        const savedLists = await storageService.getAllLists();
        const savedTimers = await storageService.getAllTimers();
        if (!this.hasAppliedInitialRemoteList && this.lists.size === 0) {
          if (savedLists.length > 0) {
            savedLists.forEach((l, idx) => {
              if (l.order === undefined) l.order = idx;
              this.lists.set(l.id, l);
            });
            this.activeListId = savedLists[0].id;
          } else {
            const defaultList: TimerList = {
              id: 'list_1',
              name: 'List 1',
              order: 0,
              isDefault: true,
              timerIds: [],
            };
            this.lists.set(defaultList.id, defaultList);
            this.activeListId = 'list_1';
          }
          savedTimers.forEach((t) => {
            this.timers.set(t.id, { ...t });
          });
        }
      }
      this.isInitialized = true;
      this.notifySubscribers();
      return;
    }

    const CLEAN_DEFAULTS_KEY = 'protimer_clean_defaults_v2';
    const hasCleanedLegacyDefaults =
      typeof window !== 'undefined' && localStorage.getItem(CLEAN_DEFAULTS_KEY) === 'true';

    // Load lists & timers from IndexedDB
    let savedLists = await storageService.getAllLists();
    let savedTimers = await storageService.getAllTimers();

    // One-time cleanup of previously seeded default tabs & sample cues
    if (!hasCleanedLegacyDefaults) {
      const legacySampleNames = new Set([
        'Prelude & Welcome',
        'Worship & Praise',
        'Sermon: Living with Purpose',
        'Benediction & Dismissal',
        'Keynote Presentation',
        'Expert Panel Discussion',
        'Morning Coffee Break',
        'Guest Speaker 1',
        'Lightning Talks',
        'Closing Remarks',
      ]);

      const cleanList1: TimerList = {
        id: 'list_1',
        name: 'List 1',
        order: 0,
        isDefault: true,
        timerIds: [],
      };

      // Keep only user-created timers that were not part of the seeded sample set
      const userTimers = savedTimers.filter((t) => !legacySampleNames.has(t.name));
      cleanList1.timerIds = userTimers.map((t) => t.id);

      await storageService.replaceAllListsAndTimers([cleanList1], userTimers);
      if (typeof window !== 'undefined') {
        try {
          localStorage.setItem(CLEAN_DEFAULTS_KEY, 'true');
        } catch {
          // Ignore storage error
        }
      }
      savedLists = [cleanList1];
      savedTimers = userTimers;
    }

    if (savedLists.length > 0) {
      savedLists.forEach((l, idx) => {
        if (l.order === undefined) l.order = idx;
        if (l.name === 'List 1: Sunday Service') {
          l.name = 'List 1';
          storageService.saveList(l);
        }
        this.lists.set(l.id, l);
      });
      this.activeListId = savedLists[0].id;
    } else {
      const defaultList: TimerList = {
        id: 'list_1',
        name: 'List 1',
        order: 0,
        isDefault: true,
        timerIds: [],
      };
      this.lists.set(defaultList.id, defaultList);
      storageService.saveList(defaultList);
      this.activeListId = 'list_1';
    }

    if (savedTimers.length > 0) {
      const normalizedTimers: TimerItem[] = [];
      savedTimers.forEach((t) => {
        t.status = t.status === 'running' ? 'paused' : (t.status || 'idle');
        if (t.status !== 'paused' && t.status !== 'overtime') {
          if (this.resetTimerToConfiguredDuration(t, 'idle')) {
            normalizedTimers.push(t);
          }
        }
        this.timers.set(t.id, t);
      });
      if (normalizedTimers.length > 0) {
        await storageService.saveTimersBatch(normalizedTimers);
      }
    }

    // Load persisted timer run history logs
    const savedLogs = storageService.getRunLogs();
    if (Array.isArray(savedLogs)) {
      let modified = false;
      this.runLogs = savedLogs.map((entry) => {
        if (entry.status === 'running' || entry.status === 'paused') {
          modified = true;
          return {
            ...entry,
            status: 'stopped' as const,
            stopTimestamp: entry.stopTimestamp || Date.now(),
          };
        }
        return entry;
      });
      if (modified) {
        storageService.saveRunLogs(this.runLogs);
      }
    }

    // Auto-cue first timer in active list if any exist
    const activeList = this.lists.get(this.activeListId);
    if (activeList && activeList.timerIds.length > 0) {
      const firstId = activeList.timerIds[0];
      this.cue(firstId);
    }

    if (typeof window !== 'undefined' && !this.wallClockCheckerInterval) {
      this.wallClockCheckerInterval = setInterval(() => {
        this.checkScheduledAutoStarts();
      }, 1000);
    }

    this.isInitialized = true;
    this.notifySubscribers();
  }

  // ===========================================================================
  // TIMER RUN HISTORY LOGGING (START & STOP TIMESTAMPS)
  // ===========================================================================

  private findParentListForTimer(timerId: string): TimerList | undefined {
    for (const list of this.lists.values()) {
      if (list.timerIds.includes(timerId)) {
        return list;
      }
    }
    return this.lists.get(this.activeListId);
  }

  private recordTimerStart(timer: TimerItem, isResumingFromPause: boolean = false): void {
    const existingLogId = this.activeLogIdByTimerId.get(timer.id);
    if (isResumingFromPause && existingLogId) {
      const entry = this.runLogs.find((l) => l.id === existingLogId);
      if (entry) {
        entry.status = 'running';
        entry.stopTimestamp = null;
        storageService.saveRunLogs(this.runLogs);
        return;
      }
    }

    if (existingLogId) {
      this.recordTimerStop(timer, 'stopped');
    }

    const parentList = this.findParentListForTimer(timer.id);
    const now = Date.now();
    const newEntry: TimerRunLogEntry = {
      id: generateId('log'),
      timerId: timer.id,
      timerName: timer.name || 'Untitled Timer',
      timerType: timer.type,
      listId: parentList?.id || this.activeListId,
      listName: parentList?.name || 'Cue List',
      plannedDurationSeconds: timer.durationSeconds || 0,
      startTimestamp: now,
      stopTimestamp: null,
      elapsedSeconds: Math.max(0, Math.round(timer.elapsedSeconds || 0)),
      status: 'running',
    };

    this.runLogs.unshift(newEntry);
    if (this.runLogs.length > 500) {
      this.runLogs = this.runLogs.slice(0, 500);
    }
    this.activeLogIdByTimerId.set(timer.id, newEntry.id);
    storageService.saveRunLogs(this.runLogs);
  }

  private recordTimerPause(timer: TimerItem): void {
    const activeLogId = this.activeLogIdByTimerId.get(timer.id);
    if (!activeLogId) return;
    const entry = this.runLogs.find((l) => l.id === activeLogId);
    if (entry) {
      entry.status = 'paused';
      entry.elapsedSeconds = Math.max(0, Math.round(timer.elapsedSeconds || 0));
      storageService.saveRunLogs(this.runLogs);
    }
  }

  private recordTimerStop(timer: TimerItem, finalStatus: 'stopped' | 'completed' = 'stopped'): void {
    const activeLogId = this.activeLogIdByTimerId.get(timer.id);
    if (!activeLogId) return;
    const entry = this.runLogs.find((l) => l.id === activeLogId);
    if (entry) {
      entry.stopTimestamp = Date.now();
      entry.elapsedSeconds = Math.max(0, Math.round(timer.elapsedSeconds || 0));
      entry.status = finalStatus;
    }
    this.activeLogIdByTimerId.delete(timer.id);
    storageService.saveRunLogs(this.runLogs);
  }

  public getRunLogs(): TimerRunLogEntry[] {
    return this.runLogs;
  }

  public deleteRunLog(logId: string): void {
    this.forwardRemote('DELETE_RUN_LOG', { logId, listId: this.activeListId });
    this.runLogs = this.runLogs.filter((l) => l.id !== logId);
    for (const [timerId, activeLogId] of this.activeLogIdByTimerId.entries()) {
      if (activeLogId === logId) {
        this.activeLogIdByTimerId.delete(timerId);
      }
    }
    storageService.saveRunLogs(this.runLogs);
    this.notifySubscribers();
  }

  public clearRunLogs(): void {
    this.forwardRemote('CLEAR_RUN_LOGS', { listId: this.activeListId });
    this.runLogs = [];
    this.activeLogIdByTimerId.clear();
    storageService.saveRunLogs(this.runLogs);
    this.notifySubscribers();
  }

  public exportRunLogsCsv(): void {
    const escapeCsv = (str: string) => `"${(str || '').replace(/"/g, '""')}"`;
    let csvContent =
      'Timer Name,Cue List,Timer Type,Planned Duration,Actual Elapsed,Start Timestamp,Stop Timestamp,Status\r\n';

    this.runLogs.forEach((entry) => {
      const startDateStr = new Date(entry.startTimestamp).toLocaleString();
      const stopDateStr = entry.stopTimestamp
        ? new Date(entry.stopTimestamp).toLocaleString()
        : entry.status === 'running'
        ? 'RUNNING'
        : 'PAUSED';
      const plannedStr = formatSeconds(entry.plannedDurationSeconds, true);
      const elapsedStr = formatSeconds(entry.elapsedSeconds, true);

      csvContent +=
        [
          escapeCsv(entry.timerName),
          escapeCsv(entry.listName),
          escapeCsv(entry.timerType),
          escapeCsv(plannedStr),
          escapeCsv(elapsedStr),
          escapeCsv(startDateStr),
          escapeCsv(stopDateStr),
          escapeCsv(entry.status.toUpperCase()),
        ].join(',') + '\r\n';
    });

    const dateStr = new Date().toISOString().slice(0, 10);
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `protimer-history-logs-${dateStr}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  private seedInitialTimers() {
    const list1 = this.lists.get('list_1') || Array.from(this.lists.values())[0];
    const list2 = this.lists.get('list_2');
    const list3 = this.lists.get('list_3');

    const allNewTimers: TimerItem[] = [];

    // --- List 1: Sunday Service Timers ---
    if (list1 && list1.timerIds.length === 0) {
      const l1Timers: TimerItem[] = [
        {
          id: generateId('t'),
          name: 'Prelude & Welcome',
          order: 0,
          durationSeconds: 300, // 5 min
          elapsedSeconds: 0,
          remainingSeconds: 300,
          type: 'countdown',
          status: 'idle',
          speed: 100,
          alert1: { id: 'a1', timeSeconds: 60, color: '#eab308', label: '1m Warning', flash: true, soundEnabled: true },
          endAction: 'next_timer',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        {
          id: generateId('t'),
          name: 'Worship & Praise',
          order: 1,
          durationSeconds: 1200, // 20 min
          elapsedSeconds: 0,
          remainingSeconds: 1200,
          type: 'countdown',
          status: 'idle',
          speed: 100,
          alert1: { id: 'a1', timeSeconds: 180, color: '#eab308', label: '3m Wrap Up', flash: false, soundEnabled: true },
          alert2: { id: 'a2', timeSeconds: 60, color: '#ef4444', label: 'Final Song', flash: true, soundEnabled: true },
          endAction: 'next_timer',
          createdAt: Date.now() + 1,
          updatedAt: Date.now() + 1,
        },
        {
          id: generateId('t'),
          name: 'Sermon: Living with Purpose',
          order: 2,
          durationSeconds: 2100, // 35 min
          elapsedSeconds: 0,
          remainingSeconds: 2100,
          type: 'countdown',
          status: 'idle',
          speed: 100,
          alert1: { id: 'a1', timeSeconds: 300, color: '#eab308', label: '5m Remaining', flash: true, soundEnabled: true },
          alert2: { id: 'a2', timeSeconds: 60, color: '#ef4444', label: 'Conclude', flash: true, soundEnabled: true },
          endAction: 'count_up',
          createdAt: Date.now() + 2,
          updatedAt: Date.now() + 2,
        },
        {
          id: generateId('t'),
          name: 'Benediction & Dismissal',
          order: 3,
          durationSeconds: 300, // 5 min
          elapsedSeconds: 0,
          remainingSeconds: 300,
          type: 'countdown',
          status: 'idle',
          speed: 100,
          alert1: { id: 'a1', timeSeconds: 60, color: '#eab308', label: '1m Warning', flash: false, soundEnabled: true },
          alert2: { id: 'a2', timeSeconds: 30, color: '#ef4444', label: '30s Final', flash: true, soundEnabled: true },
          endAction: 'count_up',
          createdAt: Date.now() + 3,
          updatedAt: Date.now() + 3,
        },
      ];
      l1Timers.forEach(t => {
        this.timers.set(t.id, t);
        list1.timerIds.push(t.id);
        allNewTimers.push(t);
      });
      storageService.saveList(list1);
    }

    // --- List 2: Conference Timers ---
    if (list2 && list2.timerIds.length === 0) {
      const l2Timers: TimerItem[] = [
        {
          id: generateId('t'),
          name: 'Keynote Presentation',
          order: 0,
          durationSeconds: 2700, // 45 min
          elapsedSeconds: 0,
          remainingSeconds: 2700,
          type: 'countdown',
          status: 'idle',
          speed: 100,
          alert1: { id: 'alt_10', timeSeconds: 600, color: '#eab308', label: '10m Warning', flash: false, soundEnabled: true, soundType: 'chime' },
          alert2: { id: 'alt_1', timeSeconds: 60, color: '#ef4444', label: '1m Urgent', flash: true, soundEnabled: true, soundType: 'alarm' },
          endAction: 'count_up',
          createdAt: Date.now() + 10,
          updatedAt: Date.now() + 10,
        },
        {
          id: generateId('t'),
          name: 'Expert Panel Discussion',
          order: 1,
          durationSeconds: 1800, // 30 min
          elapsedSeconds: 0,
          remainingSeconds: 1800,
          type: 'countdown',
          status: 'idle',
          speed: 100,
          endAction: 'stop',
          createdAt: Date.now() + 11,
          updatedAt: Date.now() + 11,
        },
        {
          id: generateId('t'),
          name: 'Morning Coffee Break',
          order: 2,
          durationSeconds: 900, // 15 min
          elapsedSeconds: 0,
          remainingSeconds: 900,
          type: 'countdown',
          status: 'idle',
          speed: 100,
          endAction: 'stop',
          createdAt: Date.now() + 12,
          updatedAt: Date.now() + 12,
        },
      ];
      l2Timers.forEach(t => {
        this.timers.set(t.id, t);
        list2.timerIds.push(t.id);
        allNewTimers.push(t);
      });
      storageService.saveList(list2);
    }

    // --- List 3: Speakers Timers ---
    if (list3 && list3.timerIds.length === 0) {
      const l3Timers: TimerItem[] = [
        {
          id: generateId('t'),
          name: 'Guest Speaker 1',
          order: 0,
          durationSeconds: 1500, // 25 min
          elapsedSeconds: 0,
          remainingSeconds: 1500,
          type: 'countdown',
          status: 'idle',
          speed: 100,
          alert1: { id: 'a1', timeSeconds: 120, color: '#eab308', label: 'Wrap Up', flash: true, soundEnabled: true },
          endAction: 'count_up',
          createdAt: Date.now() + 20,
          updatedAt: Date.now() + 20,
        },
        {
          id: generateId('t'),
          name: 'Lightning Talks',
          order: 1,
          durationSeconds: 600, // 10 min
          elapsedSeconds: 0,
          remainingSeconds: 600,
          type: 'countdown',
          status: 'idle',
          speed: 100,
          endAction: 'next_timer',
          createdAt: Date.now() + 21,
          updatedAt: Date.now() + 21,
        },
        {
          id: generateId('t'),
          name: 'Closing Remarks',
          order: 2,
          durationSeconds: 300, // 5 min
          elapsedSeconds: 0,
          remainingSeconds: 300,
          type: 'countdown',
          status: 'idle',
          speed: 100,
          endAction: 'stop',
          createdAt: Date.now() + 22,
          updatedAt: Date.now() + 22,
        },
      ];
      l3Timers.forEach(t => {
        this.timers.set(t.id, t);
        list3.timerIds.push(t.id);
        allNewTimers.push(t);
      });
      storageService.saveList(list3);
    }

    if (allNewTimers.length > 0) {
      storageService.saveTimersBatch(allNewTimers);
    }

    if (typeof window !== 'undefined' && !this.wallClockCheckerInterval) {
      this.wallClockCheckerInterval = setInterval(() => {
        this.checkScheduledAutoStarts();
      }, 1000);
    }
  }

  // ===========================================================================
  // TIMER AUTOMATION & SCHEDULED STARTS
  // ===========================================================================

  public setAutoAdvance(enabled: boolean): void {
    this.autoAdvanceRundown = enabled;
    this.notifySubscribers();
  }

  public isAutoAdvanceEnabled(): boolean {
    return this.autoAdvanceRundown;
  }

  private checkScheduledAutoStarts(): void {
    const list = this.lists.get(this.activeListId);
    if (!list) return;

    const now = new Date();
    const currentHms = formatClock(now, true);
    const currentHm = currentHms.slice(0, 5);

    for (const id of list.timerIds) {
      const timer = this.timers.get(id);
      if (timer && timer.autoStart && timer.scheduledStartTime && timer.status !== 'running' && timer.status !== 'completed') {
        const scheduled = timer.scheduledStartTime.trim();
        if (scheduled === currentHms || scheduled === currentHm) {
          timer.autoStart = false;
          this.saveTimerToStorage(timer);
          this.start(timer.id);
          break;
        }
      }
    }
  }

  // ===========================================================================
  // CONTROL BUTTON IMPLEMENTATIONS
  // ===========================================================================

  /**
   * START: Starts the next cue (or specified timer ID).
   * - Uses system time + duration to determine the END time.
   * - At the click of start button it starts the next cue in sequence and advances the cue pointer.
   * - The active running cue becomes highlighted in red.
   */
  private findListForTimer(timerId: string): TimerList | undefined {
    for (const list of this.lists.values()) {
      if (list.timerIds.includes(timerId)) {
        return list;
      }
    }
    return undefined;
  }

  private getConfiguredResetSeconds(timer: TimerItem): number {
    if (timer.type === 'count_up') {
      return timer.startingValueSeconds || 0;
    }
    if (timer.type === 'stopwatch' || timer.type === 'empty' || timer.type === 'spacer') {
      return 0;
    }
    if (timer.type === 'digital_clock') {
      const now = new Date();
      return now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
    }
    return timer.durationSeconds;
  }

  private resetTimerToConfiguredDuration(
    timer: TimerItem,
    nextStatus: TimerStatus = 'idle'
  ): boolean {
    let changed = false;

    if (
      typeof timer.baseDurationSeconds === 'number' &&
      timer.baseDurationSeconds >= 1 &&
      timer.durationSeconds !== timer.baseDurationSeconds
    ) {
      timer.durationSeconds = timer.baseDurationSeconds;
      changed = true;
    }
    if (timer.baseDurationSeconds !== undefined) {
      timer.baseDurationSeconds = undefined;
      changed = true;
    }

    const expectedRemaining = this.getConfiguredResetSeconds(timer);

    if (timer.elapsedSeconds !== 0) {
      timer.elapsedSeconds = 0;
      changed = true;
    }
    if (timer.remainingSeconds !== expectedRemaining) {
      timer.remainingSeconds = expectedRemaining;
      changed = true;
    }
    if (timer.status !== nextStatus) {
      timer.status = nextStatus;
      changed = true;
    }
    if (timer.triggeredAlertIds && timer.triggeredAlertIds.length > 0) {
      timer.triggeredAlertIds = [];
      changed = true;
    }
    const timerMeta = timer as unknown as { endActionTriggered?: boolean };
    if (timerMeta.endActionTriggered) {
      timerMeta.endActionTriggered = false;
      changed = true;
    }
    if (timer.endTime !== undefined && nextStatus === 'idle') {
      timer.endTime = undefined;
      changed = true;
    }

    return changed;
  }

  private resetInactiveTimersInList(listId: string, excludeTimerId?: string): void {
    const list = this.lists.get(listId);
    if (!list) return;

    list.timerIds.forEach((tid) => {
      if (excludeTimerId && tid === excludeTimerId) return;
      const t = this.timers.get(tid);
      if (!t) return;
      const isActive =
        this.runningTimerIds.has(tid) ||
        t.status === 'running' ||
        t.status === 'overtime' ||
        t.status === 'paused';
      if (isActive) return;

      const targetStatus: TimerStatus = t.status === 'cued' ? 'cued' : 'idle';
      if (this.resetTimerToConfiguredDuration(t, targetStatus)) {
        this.saveTimerToStorage(t);
      }
    });
  }

  private getActiveTimerInList(listId: string): TimerItem | null {
    const list = this.lists.get(listId);
    if (!list) return null;
    const trackedActiveId =
      listId === this.activeListId
        ? this.activeTimerId
        : this.activeTimerIdByList.get(listId) || null;
    if (trackedActiveId && list.timerIds.includes(trackedActiveId)) {
      const t = this.timers.get(trackedActiveId);
      if (t && (t.status === 'running' || t.status === 'overtime' || t.status === 'paused')) {
        return t;
      }
    }
    const runningId = list.timerIds.find((tid) => this.runningTimerIds.has(tid));
    if (runningId) return this.timers.get(runningId) || null;
    const pausedId = list.timerIds.find((tid) => this.timers.get(tid)?.status === 'paused');
    if (pausedId) return this.timers.get(pausedId) || null;
    return null;
  }

  private getCuedTimerInList(listId: string): TimerItem | null {
    const list = this.lists.get(listId);
    if (!list) return null;
    const trackedCuedId =
      listId === this.activeListId
        ? this.cuedTimerId
        : this.cuedTimerIdByList.get(listId) || null;
    if (trackedCuedId && list.timerIds.includes(trackedCuedId)) {
      return this.timers.get(trackedCuedId) || null;
    }
    const activeInList = this.getActiveTimerInList(listId);
    if (activeInList) {
      const activeIdx = list.timerIds.indexOf(activeInList.id);
      for (let step = 1; step < list.timerIds.length; step++) {
        const candidateId = list.timerIds[(activeIdx + step) % list.timerIds.length];
        const candidate = this.timers.get(candidateId);
        if (candidate && candidate.type !== 'spacer' && candidateId !== activeInList.id) {
          return candidate;
        }
      }
      return null;
    }
    if (list.timerIds.length > 0) {
      const cuedId =
        list.timerIds.find((tid) => this.timers.get(tid)?.status === 'cued') ||
        list.timerIds.find((tid) => this.timers.get(tid)?.type !== 'spacer') ||
        list.timerIds[0];
      return cuedId ? this.timers.get(cuedId) || null : null;
    }
    return null;
  }

  public start(targetId?: string, listId?: string): void {
    this.forwardRemote('START', { timerId: targetId, listId: listId || this.activeListId });
    const activeList = this.lists.get(listId || this.activeListId) || this.lists.get(this.activeListId);
    const targetList = targetId
      ? this.findListForTimer(targetId) || activeList
      : activeList;
    if (!targetList || targetList.timerIds.length === 0) return;

    const isTargetListActive = targetList.id === this.activeListId;

    const findNextPlayableId = (fromIndex: number): string | null => {
      for (let step = 1; step <= targetList.timerIds.length; step++) {
        const candidateId = targetList.timerIds[(fromIndex + step) % targetList.timerIds.length];
        const candidate = this.timers.get(candidateId);
        if (candidate && candidate.type !== 'spacer') {
          return candidateId;
        }
      }
      return null;
    };

    const currentActiveInList = this.getActiveTimerInList(targetList.id)?.id || null;
    const currentCuedInList = this.getCuedTimerInList(targetList.id)?.id || null;

    let idToStart: string | null = null;

    if (targetId && targetList.timerIds.includes(targetId)) {
      idToStart = targetId;
    } else if (
      currentActiveInList &&
      this.timers.get(currentActiveInList)?.status === 'paused' &&
      (!currentCuedInList || currentCuedInList === currentActiveInList)
    ) {
      // Resume currently paused timer in this list
      idToStart = currentActiveInList;
    } else if (currentCuedInList && currentCuedInList !== currentActiveInList) {
      idToStart = currentCuedInList;
    } else if (currentActiveInList && this.runningTimerIds.has(currentActiveInList)) {
      const currentIndex = targetList.timerIds.indexOf(currentActiveInList);
      idToStart = findNextPlayableId(currentIndex);
    } else if (currentCuedInList) {
      idToStart = currentCuedInList;
    } else {
      idToStart = findNextPlayableId(-1);
    }

    if (!idToStart) return;

    const timer = this.timers.get(idToStart);
    if (!timer || timer.type === 'spacer') return;

    // Transition any other running/overtime/paused timer in THIS SAME LIST back to idle & reset to configured duration
    targetList.timerIds.forEach((tid) => {
      if (tid !== idToStart) {
        const prevTimer = this.timers.get(tid);
        if (
          prevTimer &&
          (prevTimer.status === 'running' ||
            prevTimer.status === 'overtime' ||
            prevTimer.status === 'paused')
        ) {
          this.recordTimerStop(prevTimer, 'stopped');
          this.runningTimerIds.delete(tid);
          this.resetTimerToConfiguredDuration(prevTimer, 'idle');
          this.saveTimerToStorage(prevTimer);
        }
      }
    });
    this.resetInactiveTimersInList(targetList.id, idToStart);

    const wasPaused = timer.status === 'paused';

    // START uses the system time + duration to determine the END time
    const now = new Date();
    if (!wasPaused) {
      timer.startTime = formatClock(now, true);
    }

    // If starting fresh (idle, cued, or completed), reset elapsed and remaining
    if (timer.status === 'idle' || timer.status === 'cued' || timer.status === 'completed') {
      timer.elapsedSeconds = 0;
      timer.remainingSeconds = timer.durationSeconds;
    }

    const durationForEnd = timer.remainingSeconds > 0 ? timer.remainingSeconds : timer.durationSeconds;
    timer.endTime = calculateEndTime(durationForEnd, now);

    // Transition to running state
    timer.status = 'running';
    if (!wasPaused) {
      timer.triggeredAlertIds = [];
      (timer as unknown as { endActionTriggered?: boolean }).endActionTriggered = false;
    }
    (timer as unknown as { lastWallClockTime: number }).lastWallClockTime = now.getTime();

    this.runningTimerIds.add(idToStart);
    this.activeTimerIdByList.set(targetList.id, idToStart);

    // Advance the next-cue pointer (cuedTimerId) to the next playable cue in sequence
    const startedIndex = targetList.timerIds.indexOf(idToStart);
    const nextCueId = findNextPlayableId(startedIndex);
    const nextCuedTarget = nextCueId && nextCueId !== idToStart ? nextCueId : null;

    this.cuedTimerIdByList.set(targetList.id, nextCuedTarget);
    if (isTargetListActive) {
      this.activeTimerId = idToStart;
      this.cuedTimerId = nextCuedTarget;
    }
    if (nextCuedTarget) {
      this.primeCuedTimerInList(nextCuedTarget, targetList);
    }

    this.ensureTickerRunning();
    this.recordTimerStart(timer, wasPaused);
    this.saveTimerToStorage(timer);

    this.notifySubscribers();
  }

  public resume(targetId?: string, listId?: string): void {
    this.start(targetId, listId);
  }

  /**
   * STOP: Stop the selected timer in the target list (or specified targetId).
   */
  public stop(targetId?: string, listId?: string): void {
    this.forwardRemote('STOP', { timerId: targetId, listId: listId || this.activeListId });
    const resolvedListId = listId || (targetId ? this.findListForTimer(targetId)?.id : undefined) || this.activeListId;
    const resolvedActive =
      this.getActiveTimerInList(resolvedListId)?.id ||
      this.getCuedTimerInList(resolvedListId)?.id ||
      null;
    const idToStop = targetId || resolvedActive;
    if (!idToStop) return;

    const timer = this.timers.get(idToStop);
    if (!timer) return;

    const parentList = this.findListForTimer(idToStop) || this.lists.get(resolvedListId);

    // Record stop timestamp before resetting elapsed time
    if (
      this.activeLogIdByTimerId.has(idToStop) ||
      timer.status === 'running' ||
      timer.status === 'paused' ||
      timer.status === 'overtime'
    ) {
      this.recordTimerStop(timer, 'stopped');
    }

    this.runningTimerIds.delete(idToStop);
    this.checkStopTicker();

    // Reset elapsed, remaining, and live +/- adjustments back to configured values
    this.resetTimerToConfiguredDuration(timer, 'idle');

    if (parentList) {
      this.cuedTimerIdByList.set(parentList.id, idToStop);
      if (this.activeTimerIdByList.get(parentList.id) === idToStop) {
        this.activeTimerIdByList.set(parentList.id, null);
      }
      if (parentList.id === this.activeListId) {
        this.cuedTimerId = idToStop;
        if (this.activeTimerId === idToStop) {
          this.activeTimerId = null;
        }
      }
      this.primeCuedTimerInList(idToStop, parentList);
      this.resetInactiveTimersInList(parentList.id, idToStop);
    }

    this.saveTimerToStorage(timer);
    this.notifySubscribers();
  }

  /**
   * PAUSE: Pause the selected timer while preserving its current value.
   * Clicking Pause again while paused resumes the timer from where it left off.
   */
  public pause(targetId?: string, listId?: string): void {
    this.forwardRemote('PAUSE', { timerId: targetId, listId: listId || this.activeListId });
    const resolvedListId = listId || (targetId ? this.findListForTimer(targetId)?.id : undefined) || this.activeListId;
    const idToPause = targetId || this.getActiveTimerInList(resolvedListId)?.id || null;
    if (!idToPause) return;

    const timer = this.timers.get(idToPause);
    if (!timer) return;

    const parentList = this.findListForTimer(idToPause) || this.lists.get(resolvedListId);

    // If already paused, resume the timer
    if (timer.status === 'paused') {
      const now = new Date();
      (timer as unknown as { lastWallClockTime: number }).lastWallClockTime = now.getTime();

      if (timer.remainingSeconds > 0) {
        timer.endTime = calculateEndTime(timer.remainingSeconds, now);
      }

      const isCountUp = timer.type === 'count_up' || timer.type === 'stopwatch' || timer.type === 'digital_clock';
      timer.status = !isCountUp && timer.remainingSeconds <= 0 ? 'overtime' : 'running';

      if (parentList) {
        this.activeTimerIdByList.set(parentList.id, idToPause);
        if (parentList.id === this.activeListId) {
          this.activeTimerId = idToPause;
        }
      }
      this.runningTimerIds.add(idToPause);
      this.ensureTickerRunning();
      this.recordTimerStart(timer, true);

      this.saveTimerToStorage(timer);
      this.notifySubscribers();
      return;
    }

    if (timer.status !== 'running' && timer.status !== 'overtime') return;

    // Advance up to the exact moment of pause to ensure zero lost time
    const now = Date.now();
    const lastWall = (timer as unknown as { lastWallClockTime?: number }).lastWallClockTime || now;
    const deltaMs = now - lastWall;
    const virtualDeltaSec = (deltaMs / 1000) * ((timer.speed || 100) / 100);

    timer.elapsedSeconds += virtualDeltaSec;
    this.updateComputedSeconds(timer);

    timer.status = 'paused';
    (timer as unknown as { lastWallClockTime: number }).lastWallClockTime = now;

    this.runningTimerIds.delete(idToPause);
    this.checkStopTicker();
    this.recordTimerPause(timer);

    this.saveTimerToStorage(timer);
    this.notifySubscribers();
  }

  /**
   * RESTART: Reset the timer to its original configured duration and start it again immediately.
   * Ensures alerts can trigger again after restarting.
   */
  public restart(targetId?: string, listId?: string): void {
    this.forwardRemote('RESTART', { timerId: targetId, listId: listId || this.activeListId });
    const resolvedListId = listId || (targetId ? this.findListForTimer(targetId)?.id : undefined) || this.activeListId;
    const idToRestart =
      targetId ||
      this.getActiveTimerInList(resolvedListId)?.id ||
      this.getCuedTimerInList(resolvedListId)?.id ||
      null;
    if (!idToRestart) return;

    const timer = this.timers.get(idToRestart);
    if (!timer) return;

    const parentList = this.findListForTimer(idToRestart) || this.lists.get(resolvedListId);

    if (parentList) {
      parentList.timerIds.forEach((tid) => {
        if (tid !== idToRestart) {
          const prevTimer = this.timers.get(tid);
          if (
            prevTimer &&
            (prevTimer.status === 'running' ||
              prevTimer.status === 'overtime' ||
              prevTimer.status === 'paused')
          ) {
            this.recordTimerStop(prevTimer, 'stopped');
            this.runningTimerIds.delete(tid);
            this.resetTimerToConfiguredDuration(prevTimer, 'idle');
            this.saveTimerToStorage(prevTimer);
          }
        }
      });
      this.resetInactiveTimersInList(parentList.id, idToRestart);
    }

    if (
      this.activeLogIdByTimerId.has(idToRestart) ||
      timer.status === 'running' ||
      timer.status === 'paused' ||
      timer.status === 'overtime'
    ) {
      this.recordTimerStop(timer, 'stopped');
    }

    // Reset to original configured duration, starting values, and clear triggered alert states
    this.resetTimerToConfiguredDuration(timer, 'running');

    const now = new Date();
    timer.startTime = formatClock(now, true);
    timer.endTime = calculateEndTime(timer.durationSeconds, now);
    (timer as unknown as { lastWallClockTime: number }).lastWallClockTime = now.getTime();

    if (parentList) {
      const findNextPlayableId = (fromIndex: number): string | null => {
        for (let step = 1; step <= parentList.timerIds.length; step++) {
          const candidateId = parentList.timerIds[(fromIndex + step) % parentList.timerIds.length];
          const candidate = this.timers.get(candidateId);
          if (candidate && candidate.type !== 'spacer') {
            return candidateId;
          }
        }
        return null;
      };
      const startedIndex = parentList.timerIds.indexOf(idToRestart);
      const nextCueId = findNextPlayableId(startedIndex);
      const nextCuedTarget = nextCueId && nextCueId !== idToRestart ? nextCueId : null;

      this.activeTimerIdByList.set(parentList.id, idToRestart);
      this.cuedTimerIdByList.set(parentList.id, nextCuedTarget);
      if (parentList.id === this.activeListId) {
        this.activeTimerId = idToRestart;
        this.cuedTimerId = nextCuedTarget;
      }
      if (nextCuedTarget) {
        this.primeCuedTimerInList(nextCuedTarget, parentList);
      }
    }
    this.runningTimerIds.add(idToRestart);
    this.ensureTickerRunning();
    this.recordTimerStart(timer, false);

    this.saveTimerToStorage(timer);
    this.notifySubscribers();
  }

  private primeCuedTimerInList(targetId: string, parentList?: TimerList): void {
    if (parentList) {
      parentList.timerIds.forEach((tid) => {
        if (tid !== targetId) {
          const other = this.timers.get(tid);
          if (other && other.status === 'cued') {
            this.resetTimerToConfiguredDuration(other, 'idle');
            this.saveTimerToStorage(other);
          }
        }
      });
    }

    const timer = this.timers.get(targetId);
    if (!timer || timer.type === 'spacer') return;

    // If this timer is not actively running/overtime/paused, prime its cued display values without starting
    if (timer.status !== 'running' && timer.status !== 'overtime' && timer.status !== 'paused') {
      timer.elapsedSeconds = 0;
      timer.status = 'cued';
      timer.triggeredAlertIds = [];
      (timer as unknown as { endActionTriggered?: boolean }).endActionTriggered = false;

      if (timer.type !== 'empty') {
        const now = new Date();
        timer.endTime = calculateEndTime(timer.durationSeconds, now);

        if (timer.type === 'count_up') {
          timer.remainingSeconds = timer.startingValueSeconds || 0;
        } else if (timer.type === 'stopwatch') {
          timer.remainingSeconds = 0;
        } else if (timer.type === 'digital_clock') {
          timer.remainingSeconds = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
        } else {
          timer.remainingSeconds = timer.durationSeconds;
        }
      }

      this.saveTimerToStorage(timer);
    }
  }

  /**
   * CUE / SELECT: Select a cue by clicking it without starting the countup or countdown
   * to be an active cue. The only way to make a cue active is when the user hits the start button.
   */
  public cue(targetId: string, listId?: string): void {
    this.forwardRemote('SELECT_TIMER', { timerId: targetId, listId: listId || this.activeListId });
    const timer = this.timers.get(targetId);
    if (!timer || timer.type === 'spacer') return;

    const parentList = this.findListForTimer(targetId) || this.lists.get(listId || this.activeListId);

    if (parentList) {
      this.cuedTimerIdByList.set(parentList.id, targetId);
      if (parentList.id === this.activeListId) {
        this.cuedTimerId = targetId;
      }
    } else {
      this.cuedTimerId = targetId;
    }

    // Do NOT set activeTimerId. The only way to make a cue active is when the user hits the start button.
    this.primeCuedTimerInList(targetId, parentList);
    this.notifySubscribers();
  }

  /**
   * MOVE CUE NEXT:
   * Moves the cued highlight in order through the timer list,
   * without moving or interrupting the active selected view or running timer.
   */
  public moveNextCue(listId?: string): void {
    this.forwardRemote('MOVE_NEXT', { listId: listId || this.activeListId });
    const resolvedListId = listId || this.activeListId;
    const list = this.lists.get(resolvedListId);
    if (!list || list.timerIds.length === 0) return;

    const currentCued = this.getCuedTimerInList(resolvedListId)?.id;
    const currentActive = this.getActiveTimerInList(resolvedListId)?.id;
    const baseId = currentCued || currentActive || list.timerIds[0];
    const currentIndex = list.timerIds.indexOf(baseId);
    let nextId: string | null = null;
    for (let step = 1; step <= list.timerIds.length; step++) {
      const candidateId = list.timerIds[(currentIndex + step) % list.timerIds.length];
      const candidate = this.timers.get(candidateId);
      if (candidate && candidate.type !== 'spacer') {
        nextId = candidateId;
        break;
      }
    }
    if (!nextId) return;

    this.cuedTimerIdByList.set(resolvedListId, nextId);
    if (resolvedListId === this.activeListId) {
      this.cuedTimerId = nextId;
    }

    this.primeCuedTimerInList(nextId, list);
    this.notifySubscribers();
  }

  /**
   * MOVE CUE PREV:
   * Moves the cued highlight backwards in order through the timer list,
   * without moving or interrupting the active selected view or running timer.
   */
  public movePrevCue(listId?: string): void {
    this.forwardRemote('MOVE_PREV', { listId: listId || this.activeListId });
    const resolvedListId = listId || this.activeListId;
    const list = this.lists.get(resolvedListId);
    if (!list || list.timerIds.length === 0) return;

    const currentCued = this.getCuedTimerInList(resolvedListId)?.id;
    const currentActive = this.getActiveTimerInList(resolvedListId)?.id;
    const baseId = currentCued || currentActive || list.timerIds[0];
    const currentIndex = list.timerIds.indexOf(baseId);
    let prevId: string | null = null;
    for (let step = 1; step <= list.timerIds.length; step++) {
      const candidateId = list.timerIds[(currentIndex - step + list.timerIds.length) % list.timerIds.length];
      const candidate = this.timers.get(candidateId);
      if (candidate && candidate.type !== 'spacer') {
        prevId = candidateId;
        break;
      }
    }
    if (!prevId) return;

    this.cuedTimerIdByList.set(resolvedListId, prevId);
    if (resolvedListId === this.activeListId) {
      this.cuedTimerId = prevId;
    }

    this.primeCuedTimerInList(prevId, list);
    this.notifySubscribers();
  }

  public skipEvent(): void {
    this.moveNextCue();
  }

  public moveToPrevEvent(): void {
    this.movePrevCue();
  }

  public cueNext(): void {
    this.moveNextCue();
  }

  public cuePrev(): void {
    this.movePrevCue();
  }

  public togglePlayPause(targetId?: string, listId?: string): void {
    const resolvedListId = listId || this.activeListId;
    const id = targetId || this.getActiveTimerInList(resolvedListId)?.id;
    if (!id) {
      this.start(undefined, resolvedListId);
      return;
    }

    const timer = this.timers.get(id);
    if (timer?.status === 'running' || timer?.status === 'overtime') {
      this.pause(id, resolvedListId);
    } else {
      this.start(id, resolvedListId);
    }
  }

  // ===========================================================================
  // DURATION CONTROLS
  // ===========================================================================

  /**
   * Increase or decrease duration by specified delta (default 60s / 1 min).
   */
  public adjustDuration(secondsDelta: number, targetId?: string, listId?: string): void {
    this.forwardRemote('ADJUST_DURATION', {
      secondsDelta,
      timerId: targetId,
      listId: listId || this.activeListId,
    });
    const resolvedListId = listId || this.activeListId;
    const id =
      targetId ||
      this.getActiveTimerInList(resolvedListId)?.id ||
      this.getCuedTimerInList(resolvedListId)?.id;
    if (!id) return;

    const timer = this.timers.get(id);
    if (!timer) return;

    const isActivelyRunningOrPaused =
      timer.status === 'running' || timer.status === 'overtime' || timer.status === 'paused';
    if (isActivelyRunningOrPaused) {
      if (timer.baseDurationSeconds === undefined) {
        timer.baseDurationSeconds = timer.durationSeconds;
      }
    } else {
      timer.baseDurationSeconds = undefined;
    }

    timer.durationSeconds = Math.max(5, timer.durationSeconds + secondsDelta);
    if (!isActivelyRunningOrPaused) {
      timer.baseDurationSeconds = undefined;
    }

    if (timer.type === 'countdown' || timer.type === 'count_down' || timer.type === 'meeting_timer') {
      if (timer.status === 'idle' || timer.status === 'cued') {
        timer.remainingSeconds = timer.durationSeconds;
      } else {
        timer.remainingSeconds = timer.durationSeconds - timer.elapsedSeconds;
      }

      if (timer.remainingSeconds > 0) {
        timer.endTime = calculateEndTime(timer.remainingSeconds, new Date());

        // If the added time passes overtime, return the timer to normal running time
        if (timer.status === 'overtime') {
          timer.status = 'running';
          (timer as unknown as { lastWallClockTime: number }).lastWallClockTime = Date.now();
          this.runningTimerIds.add(timer.id);
          this.ensureTickerRunning();
        }

        // Reset triggered alerts whose threshold is now below current remaining time
        if (timer.triggeredAlertIds && timer.triggeredAlertIds.length > 0) {
          timer.triggeredAlertIds = timer.triggeredAlertIds.filter((alertId) => {
            if (alertId === 'alert1' && timer.alert1 && timer.remainingSeconds > timer.alert1.timeSeconds) {
              return false;
            }
            if (alertId === 'alert2' && timer.alert2 && timer.remainingSeconds > timer.alert2.timeSeconds) {
              return false;
            }
            return true;
          });
        }
      } else if (timer.status === 'running') {
        this.handleTimerCompletion(timer);
      }
    }

    this.saveTimerToStorage(timer);
    this.notifySubscribers();
  }

  /**
   * Manual duration editing (e.g. user types new duration HH:MM:SS directly).
   */
  public setTimerDuration(targetId: string, newDurationSec: number): void {
    const owningList = this.findListForTimer(targetId);
    const resolvedListId = owningList ? owningList.id : this.activeListId;
    this.forwardRemote('SET_TIMER_DURATION', {
      timerId: targetId,
      durationSeconds: newDurationSec,
      listId: resolvedListId,
    });
    const timer = this.timers.get(targetId);
    if (!timer) return;

    const clampedSec = Math.max(1, Math.round(newDurationSec));
    timer.durationSeconds = clampedSec;
    timer.baseDurationSeconds = clampedSec;

    // If timer has not run or is idle/cued, update remaining and projected endTime to match
    if (timer.elapsedSeconds === 0 || timer.status === 'idle' || timer.status === 'cued') {
      timer.remainingSeconds = clampedSec;
      timer.endTime = calculateEndTime(clampedSec, new Date());
    } else if (timer.type === 'countdown' || timer.type === 'count_down' || timer.type === 'meeting_timer') {
      timer.remainingSeconds = timer.durationSeconds - timer.elapsedSeconds;
      if (timer.remainingSeconds > 0) {
        timer.endTime = calculateEndTime(timer.remainingSeconds, new Date());

        if (timer.status === 'overtime') {
          timer.status = 'running';
          (timer as unknown as { lastWallClockTime: number }).lastWallClockTime = Date.now();
          this.runningTimerIds.add(timer.id);
          this.ensureTickerRunning();
        }

        if (timer.triggeredAlertIds && timer.triggeredAlertIds.length > 0) {
          timer.triggeredAlertIds = timer.triggeredAlertIds.filter((alertId) => {
            if (alertId === 'alert1' && timer.alert1 && timer.remainingSeconds > timer.alert1.timeSeconds) {
              return false;
            }
            if (alertId === 'alert2' && timer.alert2 && timer.remainingSeconds > timer.alert2.timeSeconds) {
              return false;
            }
            return true;
          });
        }
      } else if (timer.status === 'running') {
        this.handleTimerCompletion(timer);
      }
    }

    this.saveTimerToStorage(timer);
    this.notifySubscribers();
  }

  /**
   * Configurable adjustment increment (e.g. 15s, 30s, 60s, 300s).
   */
  public setAdjustmentIncrement(incrementSeconds: number): void {
    this.durationIncrementSeconds = Math.max(1, incrementSeconds);
  }

  public getAdjustmentIncrement(): number {
    return this.durationIncrementSeconds;
  }

  // ===========================================================================
  // SPEED CONTROL (1% to 200%)
  // ===========================================================================

  /**
   * Adjust timer playback speed between 1% and 200%.
   * 100% = normal speed (1.0x).
   * 50% = half speed (0.5x).
   * 200% = twice as fast (2.0x).
   */
  public setSpeed(speedPercent: number, targetId?: string): void {
    this.forwardRemote('SET_SPEED', {
      speed: speedPercent,
      timerId: targetId,
      listId: this.activeListId,
    });
    const clampedSpeed = Math.max(1, Math.min(200, Math.round(speedPercent)));
    const id = targetId || this.activeTimerId || this.cuedTimerId;

    if (id) {
      const timer = this.timers.get(id);
      if (timer) {
        timer.speed = clampedSpeed;
        this.saveTimerToStorage(timer);
      }
    }

    this.notifySubscribers();
  }

  // ===========================================================================
  // STOPWATCH LAP FUNCTIONALITY
  // ===========================================================================

  /**
   * Record a lap split for a stopwatch timer.
   */
  public recordLap(targetId?: string): StopwatchLap | null {
    this.forwardRemote('RECORD_LAP', { timerId: targetId, listId: this.activeListId });
    const id = targetId || this.activeTimerId;
    if (!id) return null;

    const timer = this.timers.get(id);
    if (!timer) return null;

    if (!timer.laps) {
      timer.laps = [];
    }

    const lapNumber = timer.laps.length + 1;
    const overallTimeSeconds = timer.elapsedSeconds;
    const lastLapOverall = timer.laps.length > 0 ? timer.laps[timer.laps.length - 1].overallTimeSeconds : 0;
    const lapTimeSeconds = Math.max(0, overallTimeSeconds - lastLapOverall);

    const newLap: StopwatchLap = {
      lapNumber,
      lapTimeSeconds,
      overallTimeSeconds,
      timestamp: Date.now(),
    };

    timer.laps.push(newLap);
    this.saveTimerToStorage(timer);
    this.notifySubscribers();
    return newLap;
  }

  public resetLaps(targetId?: string): void {
    this.forwardRemote('RESET_LAPS', { timerId: targetId, listId: this.activeListId });
    const id = targetId || this.activeTimerId;
    if (!id) return;
    const timer = this.timers.get(id);
    if (!timer) return;
    timer.laps = [];
    this.saveTimerToStorage(timer);
    this.notifySubscribers();
  }

  // ===========================================================================
  // DRIFT-FREE MULTI-TIMER TICK ENGINE
  // ===========================================================================

  private ensureTickerRunning(): void {
    if (this.intervalHandle === null) {
      this.intervalHandle = window.setInterval(() => {
        this.tickAllRunning();
      }, this.TICK_RATE_MS);
    }
  }

  private checkStopTicker(): void {
    if (this.runningTimerIds.size === 0 && this.intervalHandle !== null) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }

  /**
   * Advances all currently running timers using wall-clock timestamp delta calculation.
   * Completely immune to setInterval delay variations and browser tab throttling.
   */
  private tickAllRunning(): void {
    if (this.runningTimerIds.size === 0) return;

    try {
      const now = Date.now();
      const completedTimers: TimerItem[] = [];

      this.runningTimerIds.forEach((id) => {
        const timer = this.timers.get(id);
        if (!timer || (timer.status !== 'running' && timer.status !== 'overtime')) {
          this.runningTimerIds.delete(id);
          return;
        }

      const timerObj = timer as unknown as { lastWallClockTime?: number };
      const lastWall = timerObj.lastWallClockTime || now;
      timerObj.lastWallClockTime = now;

      const deltaMs = now - lastWall;
      const speedMultiplier = (timer.speed || 100) / 100;
      const virtualDeltaSec = (deltaMs / 1000) * speedMultiplier;

      timer.elapsedSeconds += virtualDeltaSec;
      const isComplete = this.updateComputedSeconds(timer);

      // Update live elapsed seconds in active run log entry
      const activeLogId = this.activeLogIdByTimerId.get(timer.id);
      if (activeLogId) {
        const logEntry = this.runLogs.find((l) => l.id === activeLogId);
        if (logEntry) {
          logEntry.elapsedSeconds = Math.max(0, Math.round(timer.elapsedSeconds));
        }
      }

      if (!isComplete && timer.status === 'overtime') {
        timer.status = 'running';
      }

      // Check all alerts for this timer (only triggers once per run)
      this.checkTimerAlerts(timer);

      if (isComplete && timer.status !== 'overtime') {
        completedTimers.push(timer);
      }
    });

    completedTimers.forEach((t) => this.handleTimerCompletion(t));

    // Only notify React UI & displays when a displayed second/status/alert changed (or 10Hz for stopwatches / 250ms heartbeat)
    let hasStopwatch = false;
    let renderKey = '';
    this.runningTimerIds.forEach((id) => {
      const t = this.timers.get(id);
      if (!t) return;
      if (t.type === 'stopwatch') {
        hasStopwatch = true;
      }
      const secBucket = Math.floor(t.remainingSeconds);
      const alertCount = t.triggeredAlertIds ? t.triggeredAlertIds.length : 0;
      renderKey += `${t.id}:${t.status}:${secBucket}:${alertCount}|`;
    });

      // Only notify React UI & displays when a displayed second/status/alert changed (or 10Hz for stopwatches / 1s heartbeat)
      if (
        completedTimers.length > 0 ||
        hasStopwatch ||
        renderKey !== this.lastTickRenderKey ||
        now - this.lastTickNotifyAt >= 1000
      ) {
        this.lastTickRenderKey = renderKey;
        this.lastTickNotifyAt = now;
        this.notifySubscribers();
      }
    } catch (err) {
      console.error('[TimerManager] Tick error:', err);
    }
  }

  /**
   * Updates remaining and display seconds based on timer type.
   * Returns true if timer has hit its target completion point.
   */
  private updateComputedSeconds(timer: TimerItem): boolean {
    const tType = timer.type;

    if (tType === 'count_up') {
      // Counts upwards towards duration
      const startingVal = timer.startingValueSeconds || 0;
      const currentVal = startingVal + timer.elapsedSeconds;
      timer.remainingSeconds = currentVal;
      return timer.durationSeconds > 0 && currentVal >= timer.durationSeconds;
    } else if (tType === 'stopwatch') {
      // Free-running elapsed count
      timer.remainingSeconds = timer.elapsedSeconds;
      return false;
    } else if (tType === 'digital_clock') {
      // Real-time clock of the day
      const d = new Date();
      timer.remainingSeconds = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
      return false;
    } else {
      // Countdown / meeting_timer
      const currentRemaining = timer.durationSeconds - timer.elapsedSeconds;
      timer.remainingSeconds = currentRemaining;
      return currentRemaining <= 0;
    }
  }

  private checkTimerAlerts(timer: TimerItem): void {
    if (timer.status !== 'running') return;
    if (timer.type !== 'countdown' && timer.type !== 'count_down' && timer.type !== 'meeting_timer') return;

    if (!timer.triggeredAlertIds) {
      timer.triggeredAlertIds = [];
    }

    const remaining = timer.remainingSeconds;

    // Alert 1
    if (timer.alert1 && !timer.triggeredAlertIds.includes('alert1')) {
      if (remaining <= timer.alert1.timeSeconds && remaining > 0) {
        timer.triggeredAlertIds.push('alert1');
      }
    }

    // Alert 2
    if (timer.alert2 && !timer.triggeredAlertIds.includes('alert2')) {
      if (remaining <= timer.alert2.timeSeconds && remaining > 0) {
        timer.triggeredAlertIds.push('alert2');
      }
    }
  }

  private clearActiveTimerPointers(timerId: string, ownerList?: TimerList): void {
    if (ownerList) {
      if (this.activeTimerIdByList.get(ownerList.id) === timerId) {
        this.activeTimerIdByList.set(ownerList.id, null);
      }
      if (ownerList.id === this.activeListId && this.activeTimerId === timerId) {
        this.activeTimerId = null;
      }
    } else if (this.activeTimerId === timerId) {
      this.activeTimerId = null;
    }
  }

  private handleTimerCompletion(timer: TimerItem): void {
    // Remote LAN client tabs must let Master handle timer completion & end actions authoritatively
    if (this.isRemoteClientMode()) {
      return;
    }
    const ownerList = this.findListForTimer(timer.id);

    // Process standard end action
    switch (timer.endAction) {
      case 'blackout':
        this.recordTimerStop(timer, 'completed');
        this.runningTimerIds.delete(timer.id);
        this.resetTimerToConfiguredDuration(timer, 'idle');
        this.clearActiveTimerPointers(timer.id, ownerList);
        this.checkStopTicker();
        if (!ownerList || ownerList.id === this.activeListId) {
          this.triggerBlackout(true);
        }
        break;
      case 'next_timer': {
        this.recordTimerStop(timer, 'completed');
        this.runningTimerIds.delete(timer.id);
        this.resetTimerToConfiguredDuration(timer, 'idle');
        if (ownerList && ownerList.timerIds.length > 0) {
          const currentIdx = ownerList.timerIds.indexOf(timer.id);
          let nextId: string | null = null;
          for (let step = 1; step <= ownerList.timerIds.length; step++) {
            const candidateId = ownerList.timerIds[(currentIdx + step) % ownerList.timerIds.length];
            const candidate = this.timers.get(candidateId);
            if (candidate && candidate.type !== 'spacer' && candidateId !== timer.id) {
              nextId = candidateId;
              break;
            }
          }
          if (nextId) {
            this.start(nextId, ownerList.id);
          } else {
            this.clearActiveTimerPointers(timer.id, ownerList);
            this.checkStopTicker();
          }
        } else {
          this.clearActiveTimerPointers(timer.id, ownerList);
          this.checkStopTicker();
        }
        break;
      }
      case 'loop':
        this.recordTimerStop(timer, 'completed');
        this.restart(timer.id, ownerList?.id);
        break;
      case 'stop':
        // Reset back to configured duration and stop ticker
        this.recordTimerStop(timer, 'completed');
        this.runningTimerIds.delete(timer.id);
        this.resetTimerToConfiguredDuration(timer, 'idle');
        this.clearActiveTimerPointers(timer.id, ownerList);
        this.checkStopTicker();
        break;
      case 'count_up':
      case 'none':
      default:
        // Overtime mode: continues ticking upward in overtime elapsed time
        timer.status = 'overtime';
        break;
    }

    this.saveTimerToStorage(timer);
  }

  private saveTimerToStorage(timer: TimerItem): void {
    timer.updatedAt = Date.now();
    if (this.isRemoteClientMode() || this.isApplyingRemoteState) {
      return;
    }
    storageService.saveTimer(timer);
  }

  // ===========================================================================
  // UNDO / REDO HISTORY ENGINE (Cue Lists & Cues)
  // ===========================================================================

  private undoStack: Array<{
    actionLabel: string;
    lists: TimerList[];
    timers: TimerItem[];
    activeListId: string;
    activeTimerId: string | null;
    cuedTimerId: string | null;
  }> = [];

  private redoStack: Array<{
    actionLabel: string;
    lists: TimerList[];
    timers: TimerItem[];
    activeListId: string;
    activeTimerId: string | null;
    cuedTimerId: string | null;
  }> = [];

  private readonly MAX_HISTORY = 50;

  private captureHistoryState(actionLabel: string) {
    const clonedLists: TimerList[] = Array.from(this.lists.values()).map((l) => ({
      ...l,
      timerIds: [...l.timerIds],
    }));

    const clonedTimers: TimerItem[] = Array.from(this.timers.values()).map((t) => ({
      ...t,
      alert1: t.alert1 ? { ...t.alert1 } : undefined,
      alert2: t.alert2 ? { ...t.alert2 } : undefined,
      laps: t.laps ? t.laps.map((lap) => ({ ...lap })) : [],
      triggeredAlertIds: t.triggeredAlertIds ? [...t.triggeredAlertIds] : undefined,
    }));

    return {
      actionLabel,
      lists: clonedLists,
      timers: clonedTimers,
      activeListId: this.activeListId,
      activeTimerId: this.activeTimerId,
      cuedTimerId: this.cuedTimerId,
    };
  }

  private pushHistory(actionLabel: string): void {
    if (!this.isInitialized) return;
    this.undoStack.push(this.captureHistoryState(actionLabel));
    if (this.undoStack.length > this.MAX_HISTORY) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  private applyHistoryState(entry: {
    actionLabel: string;
    lists: TimerList[];
    timers: TimerItem[];
    activeListId: string;
    activeTimerId: string | null;
    cuedTimerId: string | null;
  }): void {
    const previousRunningTimers = new Map<string, TimerItem>();
    this.runningTimerIds.forEach((tid) => {
      const t = this.timers.get(tid);
      if (t) previousRunningTimers.set(tid, t);
    });

    this.lists.clear();
    entry.lists.forEach((l) => {
      this.lists.set(l.id, { ...l, timerIds: [...l.timerIds] });
    });

    this.timers.clear();
    entry.timers.forEach((t) => {
      const liveTimer = previousRunningTimers.get(t.id);
      if (liveTimer && (liveTimer.status === 'running' || liveTimer.status === 'overtime')) {
        // Preserve live ticking progress for timers that remained running across the undo/redo
        this.timers.set(t.id, {
          ...t,
          status: liveTimer.status,
          elapsedSeconds: liveTimer.elapsedSeconds,
          remainingSeconds: liveTimer.remainingSeconds,
        });
      } else {
        this.timers.set(t.id, {
          ...t,
          status: t.status === 'running' || t.status === 'overtime' ? 'paused' : t.status,
          alert1: t.alert1 ? { ...t.alert1 } : undefined,
          alert2: t.alert2 ? { ...t.alert2 } : undefined,
          laps: t.laps ? t.laps.map((lap) => ({ ...lap })) : [],
        });
      }
    });

    // Clean up runningTimerIds for any timer that no longer exists
    Array.from(this.runningTimerIds).forEach((tid) => {
      if (!this.timers.has(tid)) {
        this.runningTimerIds.delete(tid);
      }
    });
    this.checkStopTicker();

    if (this.lists.has(entry.activeListId)) {
      this.activeListId = entry.activeListId;
    } else {
      const firstList = this.getAllLists()[0];
      this.activeListId = firstList ? firstList.id : 'list_1';
    }

    const activeList = this.lists.get(this.activeListId);
    this.activeTimerId =
      entry.activeTimerId && this.timers.has(entry.activeTimerId) ? entry.activeTimerId : null;
    this.cuedTimerId =
      entry.cuedTimerId && this.timers.has(entry.cuedTimerId)
        ? entry.cuedTimerId
        : activeList?.timerIds[0] || null;

    storageService.replaceAllListsAndTimers(
      this.getAllLists(),
      Array.from(this.timers.values())
    );

    this.notifySubscribers();
  }

  public undo(): boolean {
    this.forwardRemote('UNDO', { listId: this.activeListId });
    if (this.undoStack.length === 0) return false;
    const entry = this.undoStack.pop()!;
    this.redoStack.push(this.captureHistoryState(entry.actionLabel));
    this.applyHistoryState(entry);
    return true;
  }

  public redo(): boolean {
    this.forwardRemote('REDO', { listId: this.activeListId });
    if (this.redoStack.length === 0) return false;
    const entry = this.redoStack.pop()!;
    this.undoStack.push(this.captureHistoryState(entry.actionLabel));
    this.applyHistoryState(entry);
    return true;
  }

  public canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  public canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  public getUndoLabel(): string | null {
    return this.undoStack.length > 0
      ? this.undoStack[this.undoStack.length - 1].actionLabel
      : null;
  }

  public getRedoLabel(): string | null {
    return this.redoStack.length > 0
      ? this.redoStack[this.redoStack.length - 1].actionLabel
      : null;
  }

  // ===========================================================================
  // CRUD & LIST MANAGEMENT
  // ===========================================================================

  public addTimer(timerData: Partial<TimerItem>, targetListId?: string): TimerItem {
    this.pushHistory(`Add Cue "${timerData.name || timerData.type || 'Timer'}"`);
    const prefs = storageService.getPreferences();
    const resolvedListId = targetListId || this.activeListId;
    const list = this.lists.get(resolvedListId) || this.lists.get(this.activeListId);
    const order = list ? list.timerIds.length : 0;

    const resolvedType =
      timerData.type ||
      (prefs.defaultNewTimerType === 'end_time'
        ? 'countdown'
        : prefs.defaultNewTimerType) ||
      'countdown';

    const isSpecialRow = resolvedType === 'empty' || resolvedType === 'spacer';
    const prefDefaultDur =
      prefs.defaultDurationEnabled !== false ? (prefs.defaultDurationSeconds ?? 600) : 0;
    const durSec = timerData.durationSeconds ?? (isSpecialRow ? 0 : prefDefaultDur);

    const defaultAlert1: TimerAlert | undefined = isSpecialRow
      ? undefined
      : timerData.alert1 !== undefined
      ? timerData.alert1
      : prefs.defaultAlert1Enabled !== false
      ? {
          id: generateId('alt'),
          timeSeconds: prefs.defaultWarningSeconds ?? 90,
          color: '#eab308',
          flash: false,
          soundEnabled: false,
          label: 'Alert 1 (Warning)',
        }
      : undefined;

    const defaultAlert2: TimerAlert | undefined = isSpecialRow
      ? undefined
      : timerData.alert2 !== undefined
      ? timerData.alert2
      : prefs.defaultAlert2Enabled
      ? {
          id: generateId('alt'),
          timeSeconds: prefs.defaultDangerSeconds ?? 30,
          color: '#ef4444',
          flash: true,
          soundEnabled: false,
          label: 'Alert 2 (Danger)',
        }
      : undefined;

    const newTimer: TimerItem = {
      id: generateId('t'),
      name: timerData.name !== undefined ? timerData.name : `Timer ${order + 1}`,
      order,
      durationSeconds: durSec,
      elapsedSeconds: 0,
      remainingSeconds: durSec,
      type: resolvedType,
      status: 'idle',
      speed: isSpecialRow ? (timerData.speed ?? 0) : Math.max(1, Math.min(200, timerData.speed || 100)),
      alert1: defaultAlert1,
      alert2: defaultAlert2,
      endAction:
        timerData.endAction ||
        (isSpecialRow ? 'none' : prefs.defaultNewTimerEndAction || 'count_up'),
      laps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...timerData,
    };

    this.timers.set(newTimer.id, newTimer);

    if (list && !list.timerIds.includes(newTimer.id)) {
      list.timerIds.push(newTimer.id);
      storageService.saveList(list);
    }

    storageService.saveTimer(newTimer);
    this.forwardRemote('ADD_TIMER', {
      timer: newTimer,
      listId: list?.id || this.activeListId,
    });

    if (!this.cuedTimerId && newTimer.type !== 'spacer') {
      this.cue(newTimer.id);
    }

    this.notifySubscribers();
    return newTimer;
  }

  public updateTimer(id: string, updates: Partial<TimerItem>): void {
    this.forwardRemote('UPDATE_TIMER', {
      timerId: id,
      updates,
      listId: this.findListForTimer(id)?.id || this.activeListId,
    });
    const existing = this.timers.get(id);
    if (!existing) return;
    this.pushHistory(`Edit Cue "${existing.name || 'Cue'}"`);

    const updated: TimerItem = {
      ...existing,
      ...updates,
      speed: updates.speed !== undefined
        ? Math.max(1, Math.min(200, updates.speed))
        : (existing.speed || (updates.type && updates.type !== 'empty' && updates.type !== 'spacer' ? 100 : existing.speed)),
      updatedAt: Date.now(),
    };

    // If duration was explicitly edited, sync baseDurationSeconds and remaining when idle
    if (updates.durationSeconds !== undefined) {
      updated.baseDurationSeconds = updates.durationSeconds;
      if (existing.elapsedSeconds === 0 || existing.status === 'idle' || existing.status === 'cued') {
        updated.remainingSeconds = updates.durationSeconds;
      }
    }

    // If timer type was changed while not running, prime its initial counter display
    if (updates.type !== undefined && existing.status !== 'running' && existing.status !== 'overtime') {
      updated.elapsedSeconds = 0;
      if (existing.type === 'empty' && updates.type !== 'empty' && updates.type !== 'spacer') {
        if (!updated.speed) updated.speed = 100;
        if (updated.endAction === 'none' && updates.endAction === undefined) {
          updated.endAction = 'count_up';
        }
      }
      if (updated.type === 'count_up' || updated.type === 'stopwatch') {
        updated.remainingSeconds = updated.startingValueSeconds || 0;
      } else if (updated.type === 'digital_clock') {
        const now = new Date();
        updated.remainingSeconds = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
      } else if (updated.type === 'empty' || updated.type === 'spacer') {
        updated.remainingSeconds = 0;
      } else {
        if (updated.durationSeconds <= 0) {
          updated.durationSeconds = 300;
        }
        updated.remainingSeconds = updated.durationSeconds;
      }
    }

    this.timers.set(id, updated);
    this.saveTimerToStorage(updated);
    this.notifySubscribers();
  }

  public deleteTimer(id: string): void {
    const parentList = this.findListForTimer(id) || this.lists.get(this.activeListId);
    this.forwardRemote('DELETE_TIMER', {
      timerId: id,
      listId: parentList?.id || this.activeListId,
    });
    const existing = this.timers.get(id);
    if (!existing) return;
    this.pushHistory(`Delete Cue "${existing.name || 'Cue'}"`);

    this.runningTimerIds.delete(id);
    this.checkStopTicker();

    this.timers.delete(id);
    if (parentList) {
      parentList.timerIds = parentList.timerIds.filter(tid => tid !== id);
      storageService.saveList(parentList);
    }

    storageService.deleteTimer(id);

    if (this.activeTimerId === id) {
      this.activeTimerId = parentList?.timerIds[0] || null;
    }
    if (this.cuedTimerId === id) {
      this.cuedTimerId = parentList?.timerIds[0] || null;
    }

    this.notifySubscribers();
  }

  public duplicateTimer(id: string, forcedNewId?: string): TimerItem | null {
    const original = this.timers.get(id);
    if (!original) return null;

    const list = this.findListForTimer(id) || this.lists.get(this.activeListId);
    if (!list) return null;

    this.pushHistory(`Duplicate Cue "${original.name || 'Cue'}"`);

    const originalIdx = list.timerIds.indexOf(id);
    const insertIdx = originalIdx >= 0 ? originalIdx + 1 : list.timerIds.length;

    const newTimer: TimerItem = {
      ...original,
      id: forcedNewId || generateId('t'),
      name: `${original.name} (Copy)`,
      order: insertIdx,
      status: 'idle',
      elapsedSeconds: 0,
      remainingSeconds: original.durationSeconds,
      laps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    this.timers.set(newTimer.id, newTimer);
    list.timerIds.splice(insertIdx, 0, newTimer.id);

    // Update order values for all timers in the list
    list.timerIds.forEach((tid, idx) => {
      const t = this.timers.get(tid);
      if (t) {
        t.order = idx;
        storageService.saveTimer(t);
      }
    });

    storageService.saveList(list);
    this.forwardRemote('DUPLICATE_TIMER', {
      timerId: id,
      newTimerId: newTimer.id,
      listId: list.id,
    });
    this.cue(newTimer.id);
    this.notifySubscribers();
    return newTimer;
  }

  private clipboardTimer: TimerItem | null = null;

  public copySelectedTimer(id?: string): TimerItem | null {
    const targetId = id || this.cuedTimerId || this.activeTimerId;
    if (!targetId) return null;
    const timer = this.timers.get(targetId);
    if (!timer) return null;
    this.clipboardTimer = { ...timer };
    this.notifySubscribers();
    return this.clipboardTimer;
  }

  public cutSelectedTimer(id?: string): TimerItem | null {
    const targetId = id || this.cuedTimerId || this.activeTimerId;
    if (!targetId) return null;
    const copied = this.copySelectedTimer(targetId);
    if (copied) {
      this.deleteTimer(targetId);
    }
    return copied;
  }

  public pasteTimer(targetListId?: string): TimerItem | null {
    if (!this.clipboardTimer) return null;
    const destListId = targetListId || this.activeListId;
    const sourceList = this.findListForTimer(this.clipboardTimer.id);
    if (sourceList && sourceList.id !== destListId) {
      return this.copyTimerToList(this.clipboardTimer.id, destListId);
    }
    if (this.timers.has(this.clipboardTimer.id)) {
      return this.duplicateTimer(this.clipboardTimer.id);
    }
    return this.addTimer(
      {
        ...this.clipboardTimer,
        id: undefined,
        name: `${this.clipboardTimer.name || 'Cue'} (Copy)`,
      },
      destListId
    );
  }

  public setTimerColor(id: string, colorTag?: string): void {
    const parentList = this.findListForTimer(id);
    this.forwardRemote('SET_TIMER_COLOR', {
      timerId: id,
      colorTag,
      listId: parentList?.id || this.activeListId,
    });
    const timer = this.timers.get(id);
    if (!timer) return;
    if (timer.colorTag === colorTag) return;
    this.pushHistory(`Change Cue Color "${timer.name || 'Cue'}"`);
    timer.colorTag = colorTag;
    timer.updatedAt = Date.now();
    storageService.saveTimer(timer);
    this.notifySubscribers();
  }

  public copyTimerToList(timerId: string, targetListId: string, forcedNewId?: string): TimerItem | null {
    const original = this.timers.get(timerId);
    const targetList = this.lists.get(targetListId);
    if (!original || !targetList) return null;

    this.pushHistory(`Copy Cue "${original.name || 'Cue'}" to "${targetList.name}"`);

    const insertIdx = targetList.timerIds.length;
    const newTimer: TimerItem = {
      ...original,
      id: forcedNewId || generateId('t'),
      name: original.name,
      order: insertIdx,
      status: 'idle',
      elapsedSeconds: 0,
      remainingSeconds: original.durationSeconds,
      laps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    this.timers.set(newTimer.id, newTimer);
    targetList.timerIds.push(newTimer.id);
    targetList.updatedAt = Date.now();

    storageService.saveTimer(newTimer);
    storageService.saveList(targetList);

    if (!this.cuedTimerIdByList.get(targetListId) && newTimer.type !== 'spacer') {
      this.cuedTimerIdByList.set(targetListId, newTimer.id);
    }

    this.forwardRemote('COPY_TIMER_TO_LIST', {
      timerId,
      targetListId,
      newTimerId: newTimer.id,
    });
    this.notifySubscribers();
    return newTimer;
  }

  public deleteSelectedTimer(id?: string): void {
    const targetId = id || this.cuedTimerId || this.activeTimerId;
    if (!targetId) return;
    this.deleteTimer(targetId);
  }

  public hasClipboardTimer(): boolean {
    return !!this.clipboardTimer;
  }

  public reorderTimers(sourceIndex: number, destinationIndex: number, targetListId?: string): void {
    const resolvedListId = targetListId || this.activeListId;
    const list = this.lists.get(resolvedListId);
    if (!list) return;

    if (
      sourceIndex < 0 || 
      sourceIndex >= list.timerIds.length || 
      destinationIndex < 0 || 
      destinationIndex >= list.timerIds.length ||
      sourceIndex === destinationIndex
    ) {
      return;
    }

    this.forwardRemote('REORDER_TIMERS', {
      sourceIndex,
      destinationIndex,
      listId: resolvedListId,
    });
    this.pushHistory('Reorder Cues');
    const [movedId] = list.timerIds.splice(sourceIndex, 1);
    list.timerIds.splice(destinationIndex, 0, movedId);

    // Update order field and persist
    list.timerIds.forEach((tid, idx) => {
      const t = this.timers.get(tid);
      if (t) {
        t.order = idx;
        storageService.saveTimer(t);
      }
    });

    storageService.saveList(list);
    this.notifySubscribers();
  }

  public renameTimer(id: string, newName: string): void {
    this.forwardRemote('RENAME_TIMER', {
      timerId: id,
      newName,
      listId: this.findListForTimer(id)?.id || this.activeListId,
    });
    const timer = this.timers.get(id);
    if (!timer) return;
    if (timer.name === newName.trim()) return;
    this.pushHistory(`Rename Cue "${timer.name}"`);
    timer.name = newName.trim();
    timer.updatedAt = Date.now();
    storageService.saveTimer(timer);
    this.notifySubscribers();
  }

  /**
   * Switch between lists WITHOUT stopping any running timers.
   * Timers in all other lists continue to tick independently.
   */
  public switchList(listId: string): void {
    if (!this.lists.has(listId)) return;
    this.forwardRemote('SWITCH_LIST', { listId });
    this.activeListId = listId;

    const list = this.lists.get(listId)!;
    const trackedCuedInList = this.cuedTimerIdByList.get(listId);
    const validTrackedCued =
      trackedCuedInList && list.timerIds.includes(trackedCuedInList) ? trackedCuedInList : null;

    // Check if any timer in the newly selected list is currently running or paused
    const runningTimerInList = list.timerIds.find((tid) => this.runningTimerIds.has(tid));
    const pausedTimerInList = list.timerIds.find((tid) => this.timers.get(tid)?.status === 'paused');
    const cuedTimerInList =
      validTrackedCued || list.timerIds.find((tid) => this.timers.get(tid)?.status === 'cued');

    if (runningTimerInList) {
      this.activeTimerId = runningTimerInList;
      this.cuedTimerId =
        cuedTimerInList && cuedTimerInList !== runningTimerInList
          ? cuedTimerInList
          : this.getCuedTimerInList(listId)?.id || null;
    } else if (pausedTimerInList) {
      this.activeTimerId = pausedTimerInList;
      this.cuedTimerId =
        cuedTimerInList && cuedTimerInList !== pausedTimerInList
          ? cuedTimerInList
          : this.getCuedTimerInList(listId)?.id || null;
    } else if (list.timerIds.length > 0) {
      this.activeTimerId = null;
      this.cuedTimerId =
        cuedTimerInList ||
        list.timerIds.find((tid) => this.timers.get(tid)?.type !== 'spacer') ||
        list.timerIds[0];
    } else {
      this.activeTimerId = null;
      this.cuedTimerId = null;
    }

    this.activeTimerIdByList.set(listId, this.activeTimerId);
    this.cuedTimerIdByList.set(listId, this.cuedTimerId);

    // Ensure inactive cues across all cue lists remain reset to their configured durations
    this.lists.forEach((_, lid) => {
      this.resetInactiveTimersInList(lid);
    });

    // Crucial: All timers in this.runningTimerIds remain active and continue ticking uninterrupted
    this.notifySubscribers();
  }

  /**
   * 1. Create a new list.
   */
  public addList(name?: string, description?: string, forcedId?: string): TimerList {
    const sortedLists = this.getAllLists();
    const listNumber = sortedLists.length + 1;
    const finalName = (name && name.trim()) ? name.trim() : `List ${listNumber}`;
    this.pushHistory(`Add Cue List "${finalName}"`);
    const id = forcedId || generateId('list');
    
    const maxOrder = sortedLists.reduce((max, l) => Math.max(max, l.order ?? 0), -1);

    const newList: TimerList = {
      id,
      name: finalName,
      description: description || '',
      order: maxOrder + 1,
      timerIds: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    this.lists.set(id, newList);
    storageService.saveList(newList);
    this.forwardRemote('ADD_LIST', {
      listId: id,
      name: finalName,
      description: description || '',
    });
    this.switchList(id);
    return newList;
  }

  /**
   * 2. Rename list.
   */
  public renameList(listId: string, newName: string): void {
    this.forwardRemote('RENAME_LIST', { listId, newName });
    const list = this.lists.get(listId);
    if (!list) return;
    const trimmed = newName.trim();
    if (!trimmed || list.name === trimmed) return;

    this.pushHistory(`Rename Cue List "${list.name}"`);
    list.name = trimmed;
    list.updatedAt = Date.now();
    storageService.saveList(list);
    this.notifySubscribers();
  }

  /**
   * Change color of a cue list and list tab.
   */
  public setListColor(listId: string, color?: string): void {
    this.forwardRemote('SET_LIST_COLOR', { listId, color });
    const list = this.lists.get(listId);
    if (!list) return;
    if (list.color === color) return;

    this.pushHistory(`Change List Color "${list.name}"`);
    list.color = color;
    list.updatedAt = Date.now();
    storageService.saveList(list);
    this.notifySubscribers();
  }

  /**
   * Copy all cues from one list tab into another list tab ('append' or 'replace').
   */
  public copyListCuesToList(
    sourceListId: string,
    targetListId: string,
    mode: 'append' | 'replace' = 'append'
  ): number {
    if (sourceListId === targetListId) return 0;
    const sourceList = this.lists.get(sourceListId);
    const targetList = this.lists.get(targetListId);
    if (!sourceList || !targetList) return 0;

    this.forwardRemote('COPY_LIST_CUES_TO_LIST', {
      sourceListId,
      targetListId,
      mode,
    });

    this.pushHistory(
      `Copy Cue List "${sourceList.name}" to "${targetList.name}" (${mode})`
    );

    if (mode === 'replace') {
      targetList.timerIds.forEach((tid) => {
        this.runningTimerIds.delete(tid);
        this.timers.delete(tid);
        storageService.deleteTimer(tid);
      });
      targetList.timerIds = [];
      this.activeTimerIdByList.set(targetListId, null);
      this.cuedTimerIdByList.set(targetListId, null);
      if (this.activeListId === targetListId) {
        this.activeTimerId = null;
        this.cuedTimerId = null;
      }
      this.checkStopTicker();
    }

    const baseOrder = targetList.timerIds.length;
    const clonedTimers: TimerItem[] = [];
    const clonedTimerIds: string[] = [];

    sourceList.timerIds.forEach((sourceTimerId, idx) => {
      const srcTimer = this.timers.get(sourceTimerId);
      if (!srcTimer) return;
      const newTimerId = generateId('t');
      const cloned: TimerItem = {
        ...srcTimer,
        id: newTimerId,
        order: baseOrder + idx,
        status: 'idle',
        elapsedSeconds: 0,
        remainingSeconds: srcTimer.durationSeconds,
        laps: [],
        createdAt: Date.now() + idx,
        updatedAt: Date.now() + idx,
      };
      this.timers.set(newTimerId, cloned);
      clonedTimers.push(cloned);
      clonedTimerIds.push(newTimerId);
    });

    if (clonedTimers.length > 0) {
      targetList.timerIds.push(...clonedTimerIds);
      targetList.updatedAt = Date.now();
      storageService.saveTimersBatch(clonedTimers);
      storageService.saveList(targetList);

      const currentCuedForTarget = this.cuedTimerIdByList.get(targetListId);
      if (!currentCuedForTarget || !targetList.timerIds.includes(currentCuedForTarget)) {
        const firstPlayable =
          clonedTimers.find((t) => t.type !== 'spacer')?.id || clonedTimers[0]?.id || null;
        this.cuedTimerIdByList.set(targetListId, firstPlayable);
        if (this.activeListId === targetListId && !this.activeTimerId) {
          this.cuedTimerId = firstPlayable;
        }
      }
    } else if (mode === 'replace') {
      targetList.updatedAt = Date.now();
      storageService.saveList(targetList);
    }

    this.notifySubscribers();
    return clonedTimers.length;
  }

  /**
   * Return the ordered TimerItem array for any list ID.
   */
  public getListTimers(listId: string): TimerItem[] {
    const list = this.lists.get(listId);
    if (!list) return [];
    const items: TimerItem[] = [];
    for (const tid of list.timerIds) {
      const timer = this.timers.get(tid);
      if (timer) items.push(timer);
    }
    return items;
  }

  /**
   * Save any existing tab list and all its cues as a reusable template.
   */
  public saveListAsTemplate(
    listId: string,
    options?: {
      name?: string;
      description?: string;
      category?: ListTemplateCategory;
    }
  ): ListTemplate | null {
    const list = this.lists.get(listId);
    if (!list) return null;
    const listTimers = this.getListTimers(listId);
    return listTemplatesService.saveListAsTemplate(list, listTimers, options);
  }

  /**
   * Load a list template at a go:
   * - 'new_tab': creates a new tab list named after the template, populates all cues, and switches to it.
   * - 'append': appends all template cues to the currently active list.
   * - 'replace': replaces all cues in the currently active list with the template's cues.
   */
  public loadTemplate(
    template: ListTemplate,
    mode: TemplateLoadMode = 'new_tab'
  ): { listId: string; listName: string; cueCount: number } {
    this.pushHistory(`Load Template "${template.name}"`);
    const now = Date.now();
    let targetList: TimerList;

    if (mode === 'new_tab') {
      const sortedLists = this.getAllLists();
      const existingNames = new Set(sortedLists.map((l) => l.name.toLowerCase()));
      let candidateName = template.name.trim() || 'Template List';
      if (existingNames.has(candidateName.toLowerCase())) {
        let suffix = 2;
        while (existingNames.has(`${candidateName} (${suffix})`.toLowerCase())) {
          suffix += 1;
        }
        candidateName = `${candidateName} (${suffix})`;
      }

      const maxOrder = sortedLists.reduce((max, l) => Math.max(max, l.order ?? 0), -1);
      const newListId = generateId('list');
      targetList = {
        id: newListId,
        name: candidateName,
        description: template.description || '',
        color: template.color,
        order: maxOrder + 1,
        timerIds: [],
        createdAt: now,
        updatedAt: now,
      };
      this.lists.set(newListId, targetList);
    } else {
      const active = this.lists.get(this.activeListId) || this.getAllLists()[0];
      if (!active) {
        return this.loadTemplate(template, 'new_tab');
      }
      targetList = active;

      if (mode === 'replace') {
        targetList.timerIds.forEach((tid) => {
          this.runningTimerIds.delete(tid);
          this.timers.delete(tid);
          storageService.deleteTimer(tid);
        });
        targetList.timerIds = [];
        this.activeTimerIdByList.set(targetList.id, null);
        this.cuedTimerIdByList.set(targetList.id, null);
        if (this.activeListId === targetList.id) {
          this.activeTimerId = null;
          this.cuedTimerId = null;
        }
        this.checkStopTicker();
      }
    }

    const baseOrder = targetList.timerIds.length;
    const createdTimers: TimerItem[] = [];
    const createdIds: string[] = [];

    template.cues.forEach((cueDef, idx) => {
      const timerId = generateId('t');
      const duration = Math.max(0, cueDef.durationSeconds || 0);
      const newTimer: TimerItem = {
        id: timerId,
        name: cueDef.name || `Cue ${idx + 1}`,
        order: baseOrder + idx,
        durationSeconds: duration,
        elapsedSeconds: 0,
        remainingSeconds: duration,
        type: cueDef.type || 'countdown',
        status: 'idle',
        speed: cueDef.speed || 100,
        endAction: cueDef.endAction || 'count_up',
        colorTag: cueDef.colorTag,
        notes: cueDef.notes,
        alert1: cueDef.alert1 ? { ...cueDef.alert1 } : undefined,
        alert2: cueDef.alert2 ? { ...cueDef.alert2 } : undefined,
        laps: [],
        createdAt: now + idx,
        updatedAt: now + idx,
      };
      this.timers.set(timerId, newTimer);
      createdTimers.push(newTimer);
      createdIds.push(timerId);
    });

    targetList.timerIds.push(...createdIds);
    targetList.updatedAt = Date.now();
    if (createdTimers.length > 0) {
      storageService.saveTimersBatch(createdTimers);
    }
    storageService.saveList(targetList);

    const firstPlayable =
      createdTimers.find((t) => t.type !== 'spacer')?.id || createdTimers[0]?.id || null;

    if (mode === 'new_tab') {
      this.cuedTimerIdByList.set(targetList.id, firstPlayable);
      this.activeTimerIdByList.set(targetList.id, null);
      this.switchList(targetList.id);
    } else {
      const currentCued = this.cuedTimerIdByList.get(targetList.id);
      if (!currentCued || !targetList.timerIds.includes(currentCued)) {
        this.cuedTimerIdByList.set(targetList.id, firstPlayable);
        if (this.activeListId === targetList.id && !this.activeTimerId) {
          this.cuedTimerId = firstPlayable;
        }
      }
      this.notifySubscribers();
    }

    return {
      listId: targetList.id,
      listName: targetList.name,
      cueCount: createdTimers.length,
    };
  }

  /**
   * Atomically imports an AI-generated cue list into a new list tab, appends to the active list,
   * or replaces cues in the active list (fully undoable via Ctrl+Z).
   */
  public importGeneratedRundown(
    cues: Array<{
      name: string;
      durationSeconds: number;
      type: TimerItem['type'];
      endAction: TimerItem['endAction'];
      warningSeconds?: number;
      dangerSeconds?: number;
      scheduledStartTime?: string;
      colorTag?: string;
      notes?: string;
    }>,
    options: { listName: string; mode: TemplateLoadMode }
  ): { listId: string; listName: string; cueCount: number } {
    const templateLike: ListTemplate = {
      id: generateId('ai'),
      name: options.listName.trim() || 'AI Rundown',
      description: 'Generated from Run-of-Show schedule',
      category: 'custom',
      isBuiltIn: false,
      createdAt: Date.now(),
      cues: cues.map((c) => {
        const dur = Math.max(0, Math.round(c.durationSeconds || 0));
        const warn =
          c.warningSeconds && c.warningSeconds > 0 && c.warningSeconds < dur
            ? {
                id: 'a1',
                timeSeconds: c.warningSeconds,
                color: '#eab308',
                flash: false,
                soundEnabled: false,
                label: 'Warning',
              }
            : undefined;
        const danger =
          c.dangerSeconds && c.dangerSeconds > 0 && c.dangerSeconds < dur
            ? {
                id: 'a2',
                timeSeconds: c.dangerSeconds,
                color: '#ef4444',
                flash: true,
                soundEnabled: false,
                label: 'Danger',
              }
            : undefined;
        return {
          name: c.name,
          durationSeconds: dur,
          type: c.type || 'countdown',
          endAction: c.endAction || 'count_up',
          speed: 100,
          colorTag: c.colorTag || undefined,
          notes: c.notes || undefined,
          alert1: warn,
          alert2: danger,
        };
      }),
    };

    const result = this.loadTemplate(templateLike, options.mode);

    // Copy scheduledStartTime onto created timers if provided
    const targetList = this.lists.get(result.listId);
    if (targetList) {
      const startIndex = Math.max(0, targetList.timerIds.length - cues.length);
      const updatedTimers: TimerItem[] = [];
      cues.forEach((cue, i) => {
        if (!cue.scheduledStartTime) return;
        const tid = targetList.timerIds[startIndex + i];
        const timer = tid ? this.timers.get(tid) : undefined;
        if (timer) {
          timer.scheduledStartTime = cue.scheduledStartTime;
          updatedTimers.push(timer);
        }
      });
      if (updatedTimers.length > 0) {
        storageService.saveTimersBatch(updatedTimers);
        this.notifySubscribers();
      }
    }

    return result;
  }

  /**
   * Atomically applies multiple duration adjustments proposed by Live Schedule Recovery
   * in a single undoable step.
   */
  public applyScheduleAdjustments(
    adjustments: Array<{ timerId: string; suggestedDurationSeconds: number }>
  ): number {
    if (!adjustments.length) return 0;
    this.pushHistory('Apply AI Schedule Recovery');
    let applied = 0;

    for (const adj of adjustments) {
      const timer = this.timers.get(adj.timerId);
      if (!timer) continue;
      const clampedSec = Math.max(15, Math.round(adj.suggestedDurationSeconds));
      if (timer.durationSeconds === clampedSec) continue;

      timer.durationSeconds = clampedSec;
      timer.baseDurationSeconds = clampedSec;

      if (timer.elapsedSeconds === 0 || timer.status === 'idle' || timer.status === 'cued') {
        timer.remainingSeconds = clampedSec;
        timer.endTime = calculateEndTime(clampedSec, new Date());
      } else if (timer.type === 'countdown' || timer.type === 'count_down' || timer.type === 'meeting_timer') {
        timer.remainingSeconds = timer.durationSeconds - timer.elapsedSeconds;
        if (timer.remainingSeconds > 0) {
          timer.endTime = calculateEndTime(timer.remainingSeconds, new Date());
          if (timer.status === 'overtime') {
            timer.status = 'running';
            (timer as unknown as { lastWallClockTime: number }).lastWallClockTime = Date.now();
            this.runningTimerIds.add(timer.id);
            this.ensureTickerRunning();
          }
        }
      }
      this.saveTimerToStorage(timer);
      applied++;
    }

    if (applied > 0) {
      this.notifySubscribers();
    }
    return applied;
  }

  /**
   * 3. Delete list (maintains at least 1 list at all times).
   */
  public deleteList(listId: string): boolean {
    if (this.lists.size <= 1) {
      return false; // Cannot delete the sole remaining list
    }

    const listToDelete = this.lists.get(listId);
    if (!listToDelete) return false;

    this.forwardRemote('DELETE_LIST', { listId });
    this.pushHistory(`Delete Cue List "${listToDelete.name}"`);

    // If deleting the active list, switch to an adjacent list first
    if (this.activeListId === listId) {
      const allLists = this.getAllLists();
      const currentIndex = allLists.findIndex(l => l.id === listId);
      const nextIndex = currentIndex > 0 ? currentIndex - 1 : 1;
      const targetList = allLists[nextIndex];
      if (targetList) {
        this.switchList(targetList.id);
      }
    }

    // Remove all timers belonging to this list
    listToDelete.timerIds.forEach(tid => {
      this.runningTimerIds.delete(tid);
      this.timers.delete(tid);
      storageService.deleteTimer(tid);
    });

    this.lists.delete(listId);
    storageService.deleteList(listId);

    // Normalize remaining list orders
    const remainingLists = this.getAllLists();
    remainingLists.forEach((l, idx) => {
      l.order = idx;
    });
    storageService.saveListsBatch(remainingLists);

    this.checkStopTicker();
    this.notifySubscribers();
    return true;
  }

  /**
   * 4. Duplicate list (deep clones list and all timers with new unique IDs).
   */
  public duplicateList(listId: string): TimerList | null {
    this.forwardRemote('DUPLICATE_LIST', { listId });
    const original = this.lists.get(listId);
    if (!original) return null;

    this.pushHistory(`Duplicate Cue List "${original.name}"`);
    const sortedLists = this.getAllLists();
    const originalIndex = sortedLists.findIndex(l => l.id === listId);

    const newId = generateId('list');
    const newTimerIds: string[] = [];
    const newTimers: TimerItem[] = [];

    // Clone all timers in the original list
    original.timerIds.forEach((oldTimerId, idx) => {
      const oldTimer = this.timers.get(oldTimerId);
      if (oldTimer) {
        const clonedTimerId = generateId('t');
        const clonedTimer: TimerItem = {
          ...oldTimer,
          id: clonedTimerId,
          order: idx,
          status: 'idle',
          elapsedSeconds: 0,
          remainingSeconds: oldTimer.durationSeconds,
          laps: [],
          createdAt: Date.now() + idx,
          updatedAt: Date.now() + idx,
        };
        this.timers.set(clonedTimerId, clonedTimer);
        newTimers.push(clonedTimer);
        newTimerIds.push(clonedTimerId);
      }
    });

    if (newTimers.length > 0) {
      storageService.saveTimersBatch(newTimers);
    }

    const duplicatedList: TimerList = {
      id: newId,
      name: `${original.name} (Copy)`,
      description: original.description || '',
      color: original.color,
      order: (original.order ?? originalIndex) + 1,
      timerIds: newTimerIds,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    // Insert duplicated list right after original in list array
    sortedLists.splice(originalIndex + 1, 0, duplicatedList);
    sortedLists.forEach((l, idx) => {
      l.order = idx;
      this.lists.set(l.id, l);
    });

    storageService.saveListsBatch(sortedLists);
    this.switchList(newId);
    return duplicatedList;
  }

  /**
   * 5. Rearrange lists (reorder list tabs).
   */
  public reorderLists(sourceIndex: number, destinationIndex: number): void {
    const sorted = this.getAllLists();
    if (
      sourceIndex < 0 || 
      sourceIndex >= sorted.length || 
      destinationIndex < 0 || 
      destinationIndex >= sorted.length ||
      sourceIndex === destinationIndex
    ) {
      return;
    }

    this.forwardRemote('REORDER_LISTS', { sourceIndex, destinationIndex });
    this.pushHistory('Reorder Cue Lists');
    const [moved] = sorted.splice(sourceIndex, 1);
    sorted.splice(destinationIndex, 0, moved);

    sorted.forEach((l, idx) => {
      l.order = idx;
      this.lists.set(l.id, l);
    });

    storageService.saveListsBatch(sorted);
    this.notifySubscribers();
  }

  /**
   * Move list left or right.
   */
  public moveList(listId: string, direction: 'left' | 'right'): void {
    const sorted = this.getAllLists();
    const currentIndex = sorted.findIndex(l => l.id === listId);
    if (currentIndex === -1) return;

    const targetIndex = direction === 'left' ? currentIndex - 1 : currentIndex + 1;
    if (targetIndex >= 0 && targetIndex < sorted.length) {
      this.reorderLists(currentIndex, targetIndex);
    }
  }

  /**
   * 7. Save / Export individual list to structured JSON.
   */
  public exportList(listId: string): ListExportData | null {
    const list = this.lists.get(listId);
    if (!list) return null;

    const listTimers = list.timerIds
      .map(tid => this.timers.get(tid))
      .filter((t): t is TimerItem => Boolean(t));

    return {
      version: APP_VERSION,
      exportedAt: Date.now(),
      type: 'single_list',
      list,
      timers: listTimers,
    };
  }

  /**
   * Download individual list JSON file.
   */
  public downloadListJson(listId: string): void {
    const exportData = this.exportList(listId);
    if (!exportData) return;

    const safeName = exportData.list.name
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'timer-list';
    
    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `protimer-${safeName}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  /**
   * Export active list to standard RFC-4180 CSV file with UTF-8 BOM for Excel compatibility.
   */
  public downloadListCsv(targetListId?: string): void {
    const listId = targetListId || this.activeListId;
    const list = this.lists.get(listId);
    if (!list) return;

    const timers = list.timerIds
      .map((id) => this.timers.get(id))
      .filter((t): t is TimerItem => !!t);

    const escapeCsv = (str: string) => `"${(str || '').replace(/"/g, '""')}"`;

    const formatTypeLabel = (type: TimerItem['type']): string => {
      switch (type) {
        case 'count_up':
          return 'Count Up';
        case 'stopwatch':
          return 'Stopwatch';
        case 'digital_clock':
          return 'Digital Clock';
        case 'meeting_timer':
          return 'Meeting Timer';
        case 'empty':
          return 'Empty';
        case 'spacer':
          return 'Spacer';
        case 'countdown':
        case 'count_down':
        default:
          return 'Countdown';
      }
    };

    const formatEndActionLabel = (action: TimerItem['endAction']): string => {
      switch (action) {
        case 'count_up':
          return 'Overtime';
        case 'next_timer':
          return 'Next Timer';
        case 'blackout':
          return 'Blackout';
        case 'loop':
          return 'Loop';
        case 'none':
          return 'None';
        case 'stop':
        default:
          return 'Stop';
      }
    };

    let csvContent =
      '\uFEFFName,Start,Duration,End,Timer Type,Alert 1,Alert 2,End Action,Speed,Scheduled Start,Notes\r\n';

    timers.forEach((t) => {
      const durFormatted = formatSeconds(t.durationSeconds, true);
      const a1Formatted = t.alert1 ? formatSeconds(t.alert1.timeSeconds, true) : '';
      const a2Formatted = t.alert2 ? formatSeconds(t.alert2.timeSeconds, true) : '';
      const start = t.startTime || '';
      const end = t.endTime || '';
      const sched = t.scheduledStartTime || '';
      const speed = `${t.speed || 100}%`;
      const notes = t.notes || '';

      csvContent += [
        escapeCsv(t.name),
        escapeCsv(start),
        escapeCsv(durFormatted),
        escapeCsv(end),
        escapeCsv(formatTypeLabel(t.type)),
        escapeCsv(a1Formatted),
        escapeCsv(a2Formatted),
        escapeCsv(formatEndActionLabel(t.endAction)),
        escapeCsv(speed),
        escapeCsv(sched),
        escapeCsv(notes),
      ].join(',') + '\r\n';
    });

    const safeName = list.name.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `protimer-${safeName}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  /**
   * Import cues from CSV/TSV text into a list with automatic delimiter detection,
   * header-based column mapping, and per-column typo correction.
   */
  public async importCsv(
    csvText: string,
    targetListId?: string
  ): Promise<{ success: boolean; count: number; message: string }> {
    try {
      const listId = targetListId || this.activeListId;
      const list = this.lists.get(listId);
      if (!list) return { success: false, count: 0, message: 'Target list not found.' };

      const parsed = parseTimersCsv(csvText);
      if (parsed.rows.length === 0) {
        return { success: false, count: 0, message: 'No valid timer rows found in CSV file.' };
      }

      this.pushHistory(`Import CSV into "${list.name}"`);

      let count = 0;
      const now = Date.now();
      for (const row of parsed.rows) {
        const newTimer: TimerItem = {
          id: generateId('t'),
          name: row.name,
          order: list.timerIds.length,
          durationSeconds: row.durationSeconds,
          elapsedSeconds: 0,
          remainingSeconds: row.durationSeconds,
          type: row.type,
          status: 'idle',
          startTime: row.startTime,
          endTime: row.endTime,
          speed: row.speed,
          endAction: row.endAction,
          scheduledStartTime: row.scheduledStartTime,
          autoStart: row.autoStart,
          notes: row.notes,
          colorTag: row.colorTag,
          alert1:
            row.alert1Seconds !== undefined
              ? {
                  id: generateId('alt'),
                  timeSeconds: row.alert1Seconds,
                  color: '#eab308',
                  flash: false,
                  soundEnabled: true,
                  label: 'Warning',
                }
              : undefined,
          alert2:
            row.alert2Seconds !== undefined
              ? {
                  id: generateId('alt'),
                  timeSeconds: row.alert2Seconds,
                  color: '#ef4444',
                  flash: true,
                  soundEnabled: true,
                  label: 'Danger',
                }
              : undefined,
          createdAt: now + count,
          updatedAt: now + count,
        };

        this.timers.set(newTimer.id, newTimer);
        list.timerIds.push(newTimer.id);
        await storageService.saveTimer(newTimer);
        count++;
      }

      await storageService.saveList(list);
      this.notifySubscribers();

      return {
        success: true,
        count,
        message: `Successfully imported ${count} cue${count === 1 ? '' : 's'}.`,
      };
    } catch (e: any) {
      return { success: false, count: 0, message: e.message || 'CSV import failed.' };
    }
  }

  /**
   * 9. Export all lists & timers (full system backup).
   */
  public exportAllLists(): AllListsBackupData {
    const allLists = this.getAllLists();
    const allTimers = Array.from(this.timers.values());

    return {
      version: APP_VERSION,
      exportedAt: Date.now(),
      type: 'all_lists',
      activeListId: this.activeListId,
      lists: allLists,
      timers: allTimers,
    };
  }

  /**
   * Download full system backup JSON file.
   */
  public downloadAllListsBackup(): void {
    const backupData = this.exportAllLists();
    const dateStr = new Date().toISOString().slice(0, 10);
    const blob = new Blob([JSON.stringify(backupData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `protimer-all-lists-${dateStr}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  /**
   * 8. Import list from JSON string or object.
   * Supports single list export or full backup file.
   */
  public async importList(
    jsonData: string | object, 
    mode: 'add' | 'replace' = 'add'
  ): Promise<{ success: boolean; message: string; listId?: string }> {
    try {
      const data = typeof jsonData === 'string' ? JSON.parse(jsonData) : jsonData;
      if (!data || typeof data !== 'object') {
        return { success: false, message: 'Invalid JSON data provided.' };
      }

      this.pushHistory('Import Cue List');

      // Check if this is an all-lists backup
      if (data.type === 'all_lists' && Array.isArray(data.lists)) {
        if (mode === 'replace') {
          // Clear current lists (except running timers are stopped safely)
          this.runningTimerIds.clear();
          this.checkStopTicker();
          this.timers.clear();
          this.lists.clear();
        }

        const importedLists: TimerList[] = [];
        const importedTimers: TimerItem[] = [];

        for (const rawList of data.lists) {
          const listId = mode === 'replace' ? rawList.id : generateId('list');
          const listTimerIds: string[] = [];

          // Map and clone associated timers
          if (Array.isArray(data.timers)) {
            const listOldTimers = data.timers.filter((t: TimerItem) => rawList.timerIds?.includes(t.id));
            listOldTimers.forEach((oldTimer: TimerItem, idx: number) => {
              const newTid = mode === 'replace' ? oldTimer.id : generateId('t');
              const newTimer: TimerItem = {
                ...oldTimer,
                id: newTid,
                order: idx,
                status: 'idle',
                elapsedSeconds: 0,
                remainingSeconds: oldTimer.durationSeconds,
                updatedAt: Date.now(),
              };
              this.timers.set(newTid, newTimer);
              importedTimers.push(newTimer);
              listTimerIds.push(newTid);
            });
          }

          const newList: TimerList = {
            ...rawList,
            id: listId,
            name: mode === 'replace' ? rawList.name : `${rawList.name} (Imported)`,
            order: importedLists.length,
            timerIds: listTimerIds,
            updatedAt: Date.now(),
          };

          this.lists.set(listId, newList);
          importedLists.push(newList);
        }

        await storageService.saveTimersBatch(importedTimers);
        await storageService.saveListsBatch(importedLists);

        if (importedLists.length > 0) {
          this.switchList(importedLists[0].id);
        }

        return { 
          success: true, 
          message: `Successfully imported ${importedLists.length} lists with ${importedTimers.length} timers.`,
          listId: importedLists[0]?.id
        };
      }

      // Single list import
      const listObj = data.list || (data.name && data.timerIds ? data : null);
      if (!listObj || !listObj.name) {
        return { success: false, message: 'Invalid list format: missing list name.' };
      }

      const sortedLists = this.getAllLists();
      const newListId = generateId('list');
      const importedTimers: TimerItem[] = [];
      const newTimerIds: string[] = [];

      const rawTimers: TimerItem[] = Array.isArray(data.timers) ? data.timers : [];

      rawTimers.forEach((rawTimer, idx) => {
        const newTid = generateId('t');
        const duration = Number(rawTimer.durationSeconds) || 300;
        const newTimer: TimerItem = {
          ...rawTimer,
          id: newTid,
          order: idx,
          durationSeconds: duration,
          elapsedSeconds: 0,
          remainingSeconds: duration,
          status: 'idle',
          speed: Math.max(1, Math.min(200, Number(rawTimer.speed) || 100)),
          createdAt: Date.now() + idx,
          updatedAt: Date.now() + idx,
        };
        this.timers.set(newTid, newTimer);
        importedTimers.push(newTimer);
        newTimerIds.push(newTid);
      });

      if (importedTimers.length > 0) {
        await storageService.saveTimersBatch(importedTimers);
      }

      const newList: TimerList = {
        id: newListId,
        name: `${listObj.name} (Imported)`,
        description: listObj.description || '',
        order: sortedLists.length,
        timerIds: newTimerIds,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      this.lists.set(newListId, newList);
      await storageService.saveList(newList);

      this.switchList(newListId);
      return {
        success: true,
        message: `Imported list "${newList.name}" with ${newTimerIds.length} timers.`,
        listId: newListId,
      };
    } catch (err) {
      console.error('Failed to import list:', err);
      return { success: false, message: `Import error: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  /**
   * Get the number of timers currently running in a specific list.
   */
  public getRunningTimerCount(listId: string): number {
    const list = this.lists.get(listId);
    if (!list) return 0;
    return list.timerIds.filter(tid => this.runningTimerIds.has(tid)).length;
  }

  /**
   * Return all currently running timers across all lists with their parent list.
   */
  public getAllRunningTimers(): { timer: TimerItem; list: TimerList }[] {
    const results: { timer: TimerItem; list: TimerList }[] = [];
    this.runningTimerIds.forEach(tid => {
      const timer = this.timers.get(tid);
      if (timer && timer.status === 'running') {
        const parentList = Array.from(this.lists.values()).find(l => l.timerIds.includes(tid));
        if (parentList) {
          results.push({ timer, list: parentList });
        }
      }
    });
    return results;
  }

  /**
   * Automated verification test proving that:
   * 1. Timers in List 1 and List 2 run simultaneously.
   * 2. Switching between lists does NOT stop running timers.
   */
  public async runMultiListIndependenceTest(): Promise<{ success: boolean; message: string; logs: string[] }> {
    const logs: string[] = [];
    logs.push('[Test Start] Initiating Multi-List Independence and Concurrent Running Test...');

    const sortedLists = this.getAllLists();
    if (sortedLists.length < 2) {
      this.addList('Test List 2');
    }

    const list1 = this.getAllLists()[0];
    const list2 = this.getAllLists()[1];
    logs.push(`[List Setup] List 1: "${list1.name}", List 2: "${list2.name}"`);

    // Ensure both lists have at least one timer
    if (list1.timerIds.length === 0) {
      this.activeListId = list1.id;
      this.addTimer({ name: 'List 1 Test Timer', durationSeconds: 600 });
    }
    if (list2.timerIds.length === 0) {
      this.activeListId = list2.id;
      this.addTimer({ name: 'List 2 Test Timer', durationSeconds: 600 });
    }

    const timer1Id = list1.timerIds[0];
    const timer2Id = list2.timerIds[0];

    // Step 1: Switch to List 1 and start its timer
    this.switchList(list1.id);
    this.start(timer1Id);
    logs.push(`[Step 1] Started timer in List 1 (${timer1Id}). Status: ${this.timers.get(timer1Id)?.status}`);

    // Step 2: Switch to List 2 and verify timer 1 is STILL running in the background!
    this.switchList(list2.id);
    const timer1StillRunning = this.runningTimerIds.has(timer1Id);
    logs.push(`[Step 2] Switched to List 2. Is List 1 timer still running in background? ${timer1StillRunning ? 'YES (PASS)' : 'NO (FAIL)'}`);

    // Step 3: Start timer in List 2 simultaneously
    this.start(timer2Id);
    logs.push(`[Step 3] Started timer in List 2 (${timer2Id}). Status: ${this.timers.get(timer2Id)?.status}`);

    // Step 4: Verify both timers are concurrently in running set
    const bothRunning = this.runningTimerIds.has(timer1Id) && this.runningTimerIds.has(timer2Id);
    logs.push(`[Step 4] Are both timers running concurrently in different lists? ${bothRunning ? 'YES (PASS)' : 'NO (FAIL)'}`);

    // Step 5: Wait 350ms to allow tick updates
    const initialElapsed1 = this.timers.get(timer1Id)?.elapsedSeconds || 0;
    const initialElapsed2 = this.timers.get(timer2Id)?.elapsedSeconds || 0;

    await new Promise(r => setTimeout(r, 350));

    const finalElapsed1 = this.timers.get(timer1Id)?.elapsedSeconds || 0;
    const finalElapsed2 = this.timers.get(timer2Id)?.elapsedSeconds || 0;

    const timer1Advanced = finalElapsed1 > initialElapsed1;
    const timer2Advanced = finalElapsed2 > initialElapsed2;

    logs.push(`[Step 5] Wall-clock advancement verification:`);
    logs.push(`   List 1 Timer: ${initialElapsed1.toFixed(2)}s -> ${finalElapsed1.toFixed(2)}s (Advanced: ${timer1Advanced})`);
    logs.push(`   List 2 Timer: ${initialElapsed2.toFixed(2)}s -> ${finalElapsed2.toFixed(2)}s (Advanced: ${timer2Advanced})`);

    const passed = bothRunning && timer1StillRunning && timer1Advanced && timer2Advanced;

    logs.push(passed 
      ? '[Test Result] SUCCESS: Timers in separate lists run simultaneously with independent drift-free wall-clock tickers.' 
      : '[Test Result] FAILURE: Timers did not run independently.'
    );

    return {
      success: passed,
      message: passed 
        ? 'Multi-list independence verified: All timers in background and foreground lists run simultaneously and drift-free.' 
        : 'Multi-list test failed.',
      logs,
    };
  }

  public resetCompletedTimers(targetListId?: string): void {
    const resolvedListId = targetListId || this.activeListId;
    this.forwardRemote('RESET_COMPLETED_TIMERS', { listId: resolvedListId });
    const list = this.lists.get(resolvedListId);
    if (!list) return;
    list.timerIds.forEach(id => {
      const t = this.timers.get(id);
      if (t) {
        if (this.activeLogIdByTimerId.has(id)) {
          this.recordTimerStop(t, 'stopped');
        }
        this.runningTimerIds.delete(id);
        this.resetTimerToConfiguredDuration(t, 'idle');
        storageService.saveTimer(t);
      }
    });
    this.checkStopTicker();
    this.notifySubscribers();
  }

  // ===========================================================================
  // OBSERVER & SNAPSHOT
  // ===========================================================================

  public subscribe(cb: TimerManagerSubscriber): () => void {
    this.subscribers.add(cb);
    cb(this.getSnapshot(), this.getActiveListTimers());

    return () => {
      this.subscribers.delete(cb);
    };
  }

  private notifySubscribers(): void {
    const snapshot = this.getSnapshot();
    const timers = this.getActiveListTimers();
    this.subscribers.forEach(cb => {
      try {
        cb(snapshot, timers);
      } catch (err) {
        console.error('Error notifying timer subscriber:', err);
      }
    });
  }

  public getSnapshot(): TimerSnapshot {
    const active = this.getActiveTimer();
    const cued = this.getCuedTimer();
    const displayTarget = active || cued;

    const dur = displayTarget?.durationSeconds || 1;
    const currentRemaining = active ? active.remainingSeconds : (cued ? cued.remainingSeconds : 0);
    const isOvertime = active ? (active.status === 'overtime' || currentRemaining < 0) : false;
    const progressPercent = active?.durationSeconds 
      ? Math.min(100, Math.max(0, (active.elapsedSeconds / active.durationSeconds) * 100))
      : 0;

    // Compute alert colors based on active timer status and threshold
    const alertInfo = computeActiveAlert(active || cued, currentRemaining, active?.status || 'idle');
    const alertColor = alertInfo.color;
    const isFlash = alertInfo.flash;
    const isOnOff = alertInfo.onOff;

    return {
      activeTimerId: active?.id || null,
      cuedTimerId: cued?.id || null,
      activeListId: this.activeListId,
      status: active?.status || 'idle',
      currentSeconds: currentRemaining,
      durationSeconds: dur,
      progressPercent,
      isOvertime,
      overtimeSeconds: isOvertime ? Math.abs(currentRemaining) : 0,
      speed: displayTarget?.speed || 100,
      alertColor,
      isFlash,
      isOnOff,
      timestamp: Date.now(),
    };
  }

  public getActiveTimer(): TimerItem | null {
    const list = this.lists.get(this.activeListId);
    if (this.activeTimerId && (!list || list.timerIds.includes(this.activeTimerId))) {
      const t = this.timers.get(this.activeTimerId);
      if (t && (t.status === 'running' || t.status === 'overtime' || t.status === 'paused')) {
        return t;
      }
    }
    if (list) {
      const runningId = list.timerIds.find((tid) => this.runningTimerIds.has(tid));
      if (runningId) return this.timers.get(runningId) || null;
      const pausedId = list.timerIds.find((tid) => this.timers.get(tid)?.status === 'paused');
      if (pausedId) return this.timers.get(pausedId) || null;
    }
    return null;
  }

  public getCuedTimer(): TimerItem | null {
    return this.getCuedTimerInList(this.activeListId);
  }

  public getNextTimer(): TimerItem | null {
    const list = this.lists.get(this.activeListId);
    if (!list) return null;
    const active = this.getActiveTimer();
    const cued = this.getCuedTimer();
    if (cued && (!active || cued.id !== active.id)) {
      return cued;
    }
    const refId = active?.id || cued?.id;
    if (refId) {
      const idx = list.timerIds.indexOf(refId);
      if (idx !== -1) {
        for (let i = idx + 1; i < list.timerIds.length; i++) {
          const next = this.timers.get(list.timerIds[i]);
          if (next && next.type !== 'spacer') {
            return next;
          }
        }
      }
    }
    return null;
  }

  public getActiveListTimers(): TimerItem[] {
    const list = this.lists.get(this.activeListId);
    if (!list) return [];
    return list.timerIds.map(id => this.timers.get(id)!).filter(Boolean);
  }

  public getAllLists(): TimerList[] {
    return Array.from(this.lists.values()).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }

  public getAllTimers(): TimerItem[] {
    return Array.from(this.timers.values());
  }

  public getTimerById(id: string): TimerItem | null {
    return this.timers.get(id) || null;
  }

  /**
   * Returns the active (or cued) cue summary for every Cue List tab for Multi FS display and LAN sync.
   */
  public getAllListsActiveCues(): ListActiveCueSummary[] {
    const allLists = this.getAllLists();
    const prefs = storageService.getPreferences();
    return allLists.map((list) => {
      const listTimers = list.timerIds
        .map((id) => this.timers.get(id))
        .filter((t): t is TimerItem => Boolean(t));

      const nonSpacerTimers = listTimers.filter((t) => t.type !== 'spacer');

      // 1. Strictly active (running / overtime / paused) timer in this list
      const realActiveTimer = this.getActiveTimerInList(list.id);

      // 2. Cued timer in this list
      const cuedTimer = this.getCuedTimerInList(list.id);

      // 3. Display target (active timer if running/paused, otherwise cued timer or first non-spacer timer)
      const displayTimer: TimerItem | null =
        realActiveTimer || cuedTimer || nonSpacerTimers[0] || null;

      // Determine next cue in this list
      let nextTimer: TimerItem | null = null;
      if (cuedTimer && realActiveTimer && cuedTimer.id !== realActiveTimer.id) {
        nextTimer = cuedTimer;
      } else if (displayTimer) {
        const idx = nonSpacerTimers.findIndex((t) => t.id === displayTimer.id);
        if (idx !== -1 && idx + 1 < nonSpacerTimers.length) {
          nextTimer = nonSpacerTimers[idx + 1];
        }
      }

      const status: TimerStatus = realActiveTimer?.status
        ? realActiveTimer.status
        : cuedTimer
        ? 'cued'
        : 'idle';
      const isCountUp =
        displayTimer?.type === 'count_up' || displayTimer?.type === 'stopwatch';
      const currentSeconds = displayTimer
        ? isCountUp
          ? displayTimer.elapsedSeconds
          : displayTimer.remainingSeconds
        : 0;
      const totalDurationSeconds = displayTimer?.durationSeconds || 0;
      const isOvertime =
        status === 'overtime' ||
        (!isCountUp && currentSeconds < 0 && (status === 'running' || status === 'paused'));

      let formattedTime = '00:00:00';
      if (displayTimer?.type === 'digital_clock') {
        formattedTime = formatClock(new Date());
      } else if (displayTimer?.type === 'empty') {
        formattedTime = '--:--:--';
      } else {
        formattedTime = formatSeconds(currentSeconds, true, isOvertime);
      }

      const progressPercent =
        realActiveTimer && totalDurationSeconds > 0
          ? Math.min(100, Math.max(0, (realActiveTimer.elapsedSeconds / totalDurationSeconds) * 100))
          : 0;

      const alertInfo = computeActiveAlert(
        displayTimer,
        currentSeconds,
        realActiveTimer?.status || 'idle'
      );
      const activeAlertLevel: 'none' | 'warning' | 'danger' =
        alertInfo.level === 'alert2' || alertInfo.level === 'overtime'
          ? 'danger'
          : alertInfo.level === 'alert1'
          ? 'warning'
          : 'none';

      const runningCuesCount = list.timerIds.filter((tid) => this.runningTimerIds.has(tid)).length;
      const backgroundImageUrl = resolveBackgroundImageForList(prefs, list.id);
      const logoImageUrl = resolveLogoImageForList(prefs, list.id);
      const cuedInList = cuedTimer?.id || realActiveTimer?.id || null;
      const timerList = listTimers.map((t) => ({
        id: t.id,
        name: t.name,
        durationFormatted: formatSeconds(t.durationSeconds, true),
        status: t.status || 'idle',
        isCued: t.id === cuedInList,
        colorTag: t.colorTag,
      }));

      return {
        listId: list.id,
        listName: list.name,
        listColor: list.color,
        isCurrentOperatorList: list.id === this.activeListId,
        activeTimer: displayTimer,
        activeTimerId: realActiveTimer?.id || null,
        nextTimer,
        status,
        formattedTime,
        secondsRemaining: currentSeconds,
        totalDurationSeconds,
        progressPercent,
        isOvertime,
        activeAlertLevel,
        alertColor: alertInfo.color,
        alertFlash: alertInfo.flash,
        alertOnOff: alertInfo.onOff,
        totalCuesCount: nonSpacerTimers.length,
        runningCuesCount,
        backgroundImageUrl,
        logoImageUrl,
        cuedTimerId: cuedInList,
        timerList,
      };
    });
  }
}

export const timerManagerService = new TimerManagerService();
