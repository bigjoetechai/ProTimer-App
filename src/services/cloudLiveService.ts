/**
 * Global Real-Time Cloud Live Link Service (Google Cloud Run Free-Tier Relay).
 *
 * Works identically in compiled Electron desktop apps (Windows, macOS, Linux) and
 * web browsers with ZERO Google/Firebase Auth popup errors:
 * - Operator clicks "Generate Global Live Link" -> creates a room on the Cloud Run relay
 *   and receives a per-room secret `ownerToken` held strictly in JS memory.
 * - Remote viewers anywhere in the world open `https://<cloud-run-url>/?live=<roomId>`
 *   on any phone, tablet, or computer and receive real-time Server-Sent Events (SSE)
 *   updates (with automatic fallback polling & server-clock offset correction).
 */

import { EndAction, StageMessage, TimerItem, TimerSnapshot, TimerStatus, TimerType } from '../types';

export interface LiveRoomDoc {
  roomId: string;
  listId: string;
  listName: string;
  title: string;
  isLive: boolean;
  showSchedule: boolean;
  status: TimerStatus;
  activeTimerId: string;
  activeTimerName: string;
  activeTimerType: TimerType;
  activeEndAction: EndAction;
  cuedTimerId: string;
  cuedTimerName: string;
  durationSeconds: number;
  baseRemainingSeconds: number;
  baseElapsedSeconds: number;
  syncEpochMs: number;
  speed: number;
  alert1Seconds: number;
  alert1Color: string;
  alert1Flash: boolean;
  alert2Seconds: number;
  alert2Color: string;
  alert2Flash: boolean;
  isBlackout: boolean;
  isClockMode: boolean;
  messageText: string;
  messageVisible: boolean;
  messageColor: string;
  messageFlash: boolean;
  createdAtMs?: number;
  updatedAtMs?: number;
}

export interface LiveCueDoc {
  cueId: string;
  roomId: string;
  order: number;
  name: string;
  durationSeconds: number;
  type: TimerType;
  endAction: EndAction;
  status: TimerStatus;
  startTime: string;
  endTime: string;
  scheduledStartTime: string;
  notes: string;
  colorTag: string;
  isPublicViewable: boolean;
}

export interface LiveBroadcastInput {
  listId: string;
  listName: string;
  snapshot: TimerSnapshot;
  timers: TimerItem[];
  activeTimer?: TimerItem | null;
  cuedTimer?: TimerItem | null;
  activeMessage?: StageMessage | null;
  isBlackout: boolean;
  isClockMode: boolean;
}

export interface LiveViewerComputedState {
  displaySeconds: number;
  remainingSeconds: number;
  elapsedSeconds: number;
  isOvertime: boolean;
  overtimeSeconds: number;
  progressPercent: number;
  alertLevel: 'none' | 'alert1' | 'alert2';
  alertColor: string | null;
  isFlash: boolean;
}

export interface CloudHealthResult {
  ok: boolean;
  url: string;
  activeRooms?: number;
  requiresRelayKey?: boolean;
  latencyMs?: number;
  error?: string;
}

const VALID_STATUSES: TimerStatus[] = [
  'idle',
  'cued',
  'running',
  'paused',
  'completed',
  'overtime',
];
const VALID_TYPES: TimerType[] = [
  'countdown',
  'count_up',
  'stopwatch',
  'digital_clock',
  'meeting_timer',
  'empty',
  'spacer',
  'count_down',
];
const VALID_END_ACTIONS: EndAction[] = [
  'stop',
  'count_up',
  'next_timer',
  'loop',
  'blackout',
  'none',
];

const STORAGE_KEY_PUBLIC_BASE_URL = 'protimer_cloud_public_base_url_v2';
const DEFAULT_HOSTED_VIEWER_URL =
  (typeof import.meta !== 'undefined' &&
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env
      ?.VITE_CLOUD_LIVE_URL?.trim()) ||
  'https://ais-pre-ol3tgmhqxp2buakyw7drd6-239683423739.europe-west3.run.app';

function clampString(val: unknown, maxLen: number, fallback = ''): string {
  const s = typeof val === 'string' ? val.trim() : fallback;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function clampNumber(val: unknown, min: number, max: number, fallback = 0): number {
  const n = typeof val === 'number' && Number.isFinite(val) ? val : fallback;
  return Math.max(min, Math.min(max, n));
}

function sanitizeId(raw: string, fallbackPrefix = 'id'): string {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 128);
  return cleaned.length > 0 ? cleaned : `${fallbackPrefix}_${Date.now()}`;
}

function sanitizeStatus(raw: unknown): TimerStatus {
  return VALID_STATUSES.includes(raw as TimerStatus) ? (raw as TimerStatus) : 'idle';
}

function sanitizeTimerType(raw: unknown): TimerType {
  return VALID_TYPES.includes(raw as TimerType) ? (raw as TimerType) : 'countdown';
}

function sanitizeEndAction(raw: unknown): EndAction {
  return VALID_END_ACTIONS.includes(raw as EndAction) ? (raw as EndAction) : 'stop';
}

function normalizeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function getPublicViewerBaseUrl(): string {
  if (typeof window !== 'undefined') {
    const saved = window.localStorage.getItem(STORAGE_KEY_PUBLIC_BASE_URL);
    const normalizedSaved = saved ? normalizeHttpUrl(saved) : null;
    if (normalizedSaved) {
      return normalizedSaved;
    }
    const { protocol, hostname, origin } = window.location;
    const isLocalHost =
      protocol === 'file:' ||
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '0.0.0.0' ||
      hostname.endsWith('.local') ||
      /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(hostname);
    if (!isLocalHost && (protocol === 'https:' || protocol === 'http:')) {
      return origin.replace(/\/+$/, '');
    }
  }
  return DEFAULT_HOSTED_VIEWER_URL.replace(/\/+$/, '');
}

export function setPublicViewerBaseUrl(url: string): string {
  const normalized = normalizeHttpUrl(url);
  if (typeof window !== 'undefined') {
    if (normalized) {
      window.localStorage.setItem(STORAGE_KEY_PUBLIC_BASE_URL, normalized);
    } else {
      window.localStorage.removeItem(STORAGE_KEY_PUBLIC_BASE_URL);
    }
  }
  return getPublicViewerBaseUrl();
}

export function getDefaultCloudServerUrl(): string {
  return DEFAULT_HOSTED_VIEWER_URL.replace(/\/+$/, '');
}

export function buildLiveViewerUrl(roomId: string, customBaseUrl?: string): string {
  const base = (customBaseUrl ? normalizeHttpUrl(customBaseUrl) : null) || getPublicViewerBaseUrl();
  return `${base}/?live=${encodeURIComponent(roomId)}`;
}

/**
 * Pure drift-free real-time clock calculation for remote viewers.
 */
export function computeLiveDisplaySeconds(
  room: LiveRoomDoc,
  nowMs: number = Date.now()
): LiveViewerComputedState {
  const duration = Math.max(0, room.durationSeconds || 0);
  const speedMultiplier = Math.max(0.01, Math.min(2, (room.speed || 100) / 100));
  const deltaSec =
    room.status === 'running' || room.status === 'overtime'
      ? Math.max(0, (nowMs - (room.syncEpochMs || nowMs)) / 1000) * speedMultiplier
      : 0;

  const timerType = room.activeTimerType || 'countdown';
  const isCountUpMode = timerType === 'count_up' || timerType === 'stopwatch';

  let remainingSeconds = room.baseRemainingSeconds;
  let elapsedSeconds = room.baseElapsedSeconds;
  let isOvertime = room.status === 'overtime';
  let overtimeSeconds = 0;

  if (isCountUpMode) {
    elapsedSeconds = Math.max(0, (room.baseElapsedSeconds || 0) + deltaSec);
    remainingSeconds = Math.max(0, duration - elapsedSeconds);
  } else {
    const rawRemaining = (room.baseRemainingSeconds ?? duration) - deltaSec;
    elapsedSeconds = Math.max(0, (room.baseElapsedSeconds || 0) + deltaSec);

    if (rawRemaining < 0) {
      if (room.activeEndAction === 'count_up' || room.status === 'overtime') {
        isOvertime = true;
        overtimeSeconds = Math.abs(rawRemaining);
        remainingSeconds = rawRemaining;
      } else {
        remainingSeconds = 0;
      }
    } else {
      remainingSeconds = rawRemaining;
    }
  }

  const displaySeconds = isCountUpMode
    ? elapsedSeconds
    : isOvertime
    ? overtimeSeconds
    : Math.max(0, remainingSeconds);

  const progressPercent =
    duration > 0
      ? Math.max(
          0,
          Math.min(
            100,
            isCountUpMode
              ? (elapsedSeconds / duration) * 100
              : ((duration - Math.max(0, remainingSeconds)) / duration) * 100
          )
        )
      : 0;

  let alertLevel: 'none' | 'alert1' | 'alert2' = 'none';
  let alertColor: string | null = null;
  let isFlash = false;

  if (
    !isCountUpMode &&
    (room.status === 'running' || room.status === 'overtime' || room.status === 'paused')
  ) {
    if (isOvertime) {
      alertLevel = 'alert2';
      alertColor = '#ef4444';
      isFlash = true;
    } else if (room.alert2Seconds >= 0 && remainingSeconds <= room.alert2Seconds) {
      alertLevel = 'alert2';
      alertColor = room.alert2Color || '#ef4444';
      isFlash = Boolean(room.alert2Flash);
    } else if (room.alert1Seconds >= 0 && remainingSeconds <= room.alert1Seconds) {
      alertLevel = 'alert1';
      alertColor = room.alert1Color || '#eab308';
      isFlash = Boolean(room.alert1Flash);
    }
  }

  return {
    displaySeconds,
    remainingSeconds,
    elapsedSeconds,
    isOvertime,
    overtimeSeconds,
    progressPercent,
    alertLevel,
    alertColor,
    isFlash,
  };
}

function buildStateSyncFields(input: LiveBroadcastInput) {
  const active = input.activeTimer || null;
  const cued = input.cuedTimer || null;
  const msg = input.activeMessage || null;
  const snap = input.snapshot;
  const durationSeconds = clampNumber(
    active?.durationSeconds ?? snap.durationSeconds ?? 0,
    0,
    864000,
    0
  );
  const timerType = sanitizeTimerType(active?.type || 'countdown');
  const isCountUp = timerType === 'count_up' || timerType === 'stopwatch';

  let baseRemaining = durationSeconds;
  let baseElapsed = 0;
  if (isCountUp) {
    baseElapsed = clampNumber(snap.currentSeconds ?? active?.elapsedSeconds ?? 0, 0, 864000, 0);
    baseRemaining = clampNumber(durationSeconds - baseElapsed, -864000, 864000, 0);
  } else if (snap.isOvertime) {
    const ot = clampNumber(
      snap.overtimeSeconds ?? Math.abs(snap.currentSeconds || 0),
      0,
      864000,
      0
    );
    baseRemaining = -ot;
    baseElapsed = clampNumber(durationSeconds + ot, 0, 864000, durationSeconds);
  } else {
    baseRemaining = clampNumber(
      snap.currentSeconds ?? active?.remainingSeconds ?? durationSeconds,
      -864000,
      864000,
      durationSeconds
    );
    baseElapsed = clampNumber(Math.max(0, durationSeconds - baseRemaining), 0, 864000, 0);
  }

  return {
    listId: clampString(input.listId || 'default', 128, 'default'),
    listName: clampString(input.listName || 'Main List', 120, 'Main List'),
    status: sanitizeStatus(snap.status),
    activeTimerId: clampString(active?.id || snap.activeTimerId || '', 128, ''),
    activeTimerName: clampString(active?.name || '', 160, ''),
    activeTimerType: timerType,
    activeEndAction: sanitizeEndAction(active?.endAction || 'stop'),
    cuedTimerId: clampString(cued?.id || snap.cuedTimerId || '', 128, ''),
    cuedTimerName: clampString(cued?.name || '', 160, ''),
    durationSeconds,
    baseRemainingSeconds: baseRemaining,
    baseElapsedSeconds: baseElapsed,
    syncEpochMs: Date.now(),
    speed: clampNumber(snap.speed ?? active?.speed ?? 100, 1, 200, 100),
    alert1Seconds: active?.alert1 ? clampNumber(active.alert1.timeSeconds, 0, 864000, -1) : -1,
    alert1Color: clampString(active?.alert1?.color || '#eab308', 24, '#eab308'),
    alert1Flash: Boolean(active?.alert1?.flash),
    alert2Seconds: active?.alert2 ? clampNumber(active.alert2.timeSeconds, 0, 864000, -1) : -1,
    alert2Color: clampString(active?.alert2?.color || '#ef4444', 24, '#ef4444'),
    alert2Flash: Boolean(active?.alert2?.flash),
    isBlackout: Boolean(input.isBlackout),
    isClockMode: Boolean(input.isClockMode),
    messageText: clampString(msg?.text || '', 400, ''),
    messageVisible: Boolean(msg?.visible && msg?.text?.trim()),
    messageColor: clampString(msg?.color || '#ffffff', 24, '#ffffff'),
    messageFlash: Boolean(msg?.flash),
  };
}

function buildCueListPayload(
  roomId: string,
  input: LiveBroadcastInput,
  isPublicViewable: boolean
): LiveCueDoc[] {
  const activeId = input.activeTimer?.id || input.snapshot.activeTimerId || '';
  const cuedId = input.cuedTimer?.id || input.snapshot.cuedTimerId || '';
  const globalStatus = sanitizeStatus(input.snapshot.status);

  return input.timers.slice(0, 200).map((timer, idx) => {
    let cueStatus: TimerStatus = sanitizeStatus(timer.status || 'idle');
    if (timer.id === activeId) {
      cueStatus = globalStatus;
    } else if (timer.id === cuedId && cueStatus === 'idle') {
      cueStatus = 'cued';
    }

    return {
      cueId: sanitizeId(timer.id, `cue_${idx}`),
      roomId,
      order: idx,
      name: clampString(timer.name || `Cue ${idx + 1}`, 160, `Cue ${idx + 1}`),
      durationSeconds: clampNumber(timer.durationSeconds, 0, 864000, 0),
      type: sanitizeTimerType(timer.type),
      endAction: sanitizeEndAction(timer.endAction),
      status: cueStatus,
      startTime: clampString(timer.startTime || '', 32, ''),
      endTime: clampString(timer.endTime || '', 32, ''),
      scheduledStartTime: clampString(timer.scheduledStartTime || '', 32, ''),
      notes: clampString(timer.notes || '', 500, ''),
      colorTag: clampString(timer.colorTag || '', 24, ''),
      isPublicViewable: Boolean(isPublicViewable),
    };
  });
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 8000
): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

class CloudLiveService {
  // Per-room owner tokens & optional relay key held strictly in JS memory (never localStorage)
  private ownerTokensByRoom = new Map<string, string>();
  private sessionRooms = new Map<string, LiveRoomDoc>();
  private viewerCountByRoom = new Map<string, number>();
  private relayAccessKey = '';

  private lastStateSignatureByRoom = new Map<string, string>();
  private lastCuesSignatureByRoom = new Map<string, string>();
  private lastSyncEpochByRoom = new Map<string, number>();
  private lastAnchorByRoom = new Map<
    string,
    {
      baseRemaining: number;
      baseElapsed: number;
      speed: number;
      type: TimerType;
      epochMs: number;
    }
  >();
  private syncInFlightByRoom = new Map<string, boolean>();
  private viewerListeners = new Set<(roomId: string, count: number) => void>();

  public getRelayAccessKey(): string {
    return this.relayAccessKey;
  }

  public setRelayAccessKey(key: string): void {
    this.relayAccessKey = key.trim();
  }

  public getViewerCount(roomId: string): number {
    return this.viewerCountByRoom.get(roomId) ?? 0;
  }

  public subscribeViewerCount(listener: (roomId: string, count: number) => void): () => void {
    this.viewerListeners.add(listener);
    return () => {
      this.viewerListeners.delete(listener);
    };
  }

  private emitViewerCount(roomId: string, count: number): void {
    if (this.viewerCountByRoom.get(roomId) === count) return;
    this.viewerCountByRoom.set(roomId, count);
    this.viewerListeners.forEach((fn) => {
      try {
        fn(roomId, count);
      } catch {
        // Ignore listener error
      }
    });
  }

  public listSessionRooms(): LiveRoomDoc[] {
    return Array.from(this.sessionRooms.values()).sort(
      (a, b) => (b.updatedAtMs ?? b.syncEpochMs ?? 0) - (a.updatedAtMs ?? a.syncEpochMs ?? 0)
    );
  }

  private buildHeaders(ownerToken?: string): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (ownerToken) {
      headers.Authorization = `Bearer ${ownerToken}`;
    }
    if (this.relayAccessKey) {
      headers['X-ProTimer-Relay-Key'] = this.relayAccessKey;
    }
    return headers;
  }

  public async testCloudServerConnection(customBaseUrl?: string): Promise<CloudHealthResult> {
    const base =
      (customBaseUrl ? normalizeHttpUrl(customBaseUrl) : null) || getPublicViewerBaseUrl();
    const start = performance.now();
    try {
      const res = await fetchWithTimeout(`${base}/api/cloud/health`, { method: 'GET' }, 7000);
      const latencyMs = Math.round(performance.now() - start);
      if (!res.ok) {
        return {
          ok: false,
          url: base,
          latencyMs,
          error: `Server responded with HTTP ${res.status}. Make sure this URL hosts ProTimer Cloud Live.`,
        };
      }
      const data = (await res.json()) as {
        ok?: boolean;
        service?: string;
        activeRooms?: number;
        requiresRelayKey?: boolean;
      };
      if (!data?.ok || data.service !== 'protimer-cloud-live') {
        return {
          ok: false,
          url: base,
          latencyMs,
          error: 'Endpoint responded, but it is not running the ProTimer Cloud Live relay.',
        };
      }
      return {
        ok: true,
        url: base,
        activeRooms: data.activeRooms ?? 0,
        requiresRelayKey: Boolean(data.requiresRelayKey),
        latencyMs,
      };
    } catch (err) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      return {
        ok: false,
        url: base,
        error: isAbort
          ? 'Connection timed out. Check your internet connection or Cloud Run URL.'
          : err instanceof Error
          ? err.message
          : 'Unable to reach Cloud Live server.',
      };
    }
  }

  public async createLiveRoom(params: {
    title: string;
    showSchedule: boolean;
    input: LiveBroadcastInput;
  }): Promise<LiveRoomDoc> {
    const base = getPublicViewerBaseUrl();
    const stateFields = buildStateSyncFields(params.input);
    const cues = buildCueListPayload('pending', params.input, Boolean(params.showSchedule));

    const res = await fetchWithTimeout(
      `${base}/api/cloud/rooms`,
      {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify({
          title: clampString(params.title || params.input.listName || 'ProTimer Live', 140, 'ProTimer Live'),
          isLive: true,
          showSchedule: Boolean(params.showSchedule),
          state: stateFields,
          cues,
        }),
      },
      10000
    );

    const payload = (await res.json().catch(() => ({}))) as {
      room?: LiveRoomDoc;
      ownerToken?: string;
      viewerCount?: number;
      error?: string;
    };

    if (!res.ok || !payload.room || !payload.ownerToken) {
      throw new Error(
        payload.error ||
          `Could not create Global Live link (HTTP ${res.status}). Check your Cloud Server URL.`
      );
    }

    const room = payload.room;
    this.ownerTokensByRoom.set(room.roomId, payload.ownerToken);
    this.sessionRooms.set(room.roomId, room);
    this.emitViewerCount(room.roomId, payload.viewerCount ?? 0);

    const now = Date.now();
    const syncedCues = buildCueListPayload(room.roomId, params.input, Boolean(params.showSchedule));
    this.lastStateSignatureByRoom.set(room.roomId, this.computeRoomStateSignature(stateFields));
    this.lastCuesSignatureByRoom.set(room.roomId, JSON.stringify(syncedCues));
    this.lastSyncEpochByRoom.set(room.roomId, now);
    this.lastAnchorByRoom.set(room.roomId, {
      baseRemaining: stateFields.baseRemainingSeconds,
      baseElapsed: stateFields.baseElapsedSeconds,
      speed: stateFields.speed,
      type: stateFields.activeTimerType,
      epochMs: now,
    });

    return room;
  }

  public async updateRoomSettings(
    roomId: string,
    updates: {
      title?: string;
      isLive?: boolean;
      showSchedule?: boolean;
      listId?: string;
      listName?: string;
    },
    currentRoom?: LiveRoomDoc
  ): Promise<LiveRoomDoc> {
    const token = this.ownerTokensByRoom.get(roomId);
    if (!token) {
      throw new Error('Room session expired. Generate a new Global Live link to continue.');
    }
    const base = getPublicViewerBaseUrl();
    const res = await fetchWithTimeout(
      `${base}/api/cloud/rooms/${encodeURIComponent(roomId)}`,
      {
        method: 'PUT',
        headers: this.buildHeaders(token),
        body: JSON.stringify({
          ...updates,
          allowRecreate: true,
        }),
      },
      8000
    );

    const payload = (await res.json().catch(() => ({}))) as {
      room?: LiveRoomDoc;
      viewerCount?: number;
      error?: string;
    };
    if (!res.ok || !payload.room) {
      throw new Error(payload.error || `Failed to update broadcast settings (HTTP ${res.status}).`);
    }

    const updated: LiveRoomDoc = { ...(currentRoom || {}), ...payload.room };
    this.sessionRooms.set(roomId, updated);
    if (typeof payload.viewerCount === 'number') {
      this.emitViewerCount(roomId, payload.viewerCount);
    }
    return updated;
  }

  public async syncLiveState(
    roomId: string,
    input: LiveBroadcastInput,
    options: { isLive: boolean; showSchedule: boolean; title?: string; force?: boolean }
  ): Promise<void> {
    if (!options.isLive) return;
    const token = this.ownerTokensByRoom.get(roomId);
    if (!token) return;
    if (this.syncInFlightByRoom.get(roomId)) return;

    const stateFields = buildStateSyncFields(input);
    const cues = buildCueListPayload(roomId, input, Boolean(options.isLive && options.showSchedule));
    const stateSig = this.computeRoomStateSignature(stateFields);
    const cuesSig = JSON.stringify(cues);

    const prevStateSig = this.lastStateSignatureByRoom.get(roomId);
    const prevCuesSig = this.lastCuesSignatureByRoom.get(roomId);
    const lastSyncMs = this.lastSyncEpochByRoom.get(roomId) || 0;
    const now = Date.now();
    const isRunning = stateFields.status === 'running' || stateFields.status === 'overtime';
    const heartbeatDue = isRunning && now - lastSyncMs >= 25000;

    let anchorJumped = false;
    if (isRunning) {
      const prevAnchor = this.lastAnchorByRoom.get(roomId);
      if (prevAnchor) {
        const dtSec = Math.max(0, (now - prevAnchor.epochMs) / 1000) * ((prevAnchor.speed || 100) / 100);
        const isUp =
          stateFields.activeTimerType === 'count_up' ||
          stateFields.activeTimerType === 'stopwatch';
        const predicted = isUp
          ? prevAnchor.baseElapsed + dtSec
          : prevAnchor.baseRemaining - dtSec;
        const actual = isUp ? stateFields.baseElapsedSeconds : stateFields.baseRemainingSeconds;
        if (Math.abs(predicted - actual) > 1.5) {
          anchorJumped = true;
        }
      }
    }

    const cuesChanged = cuesSig !== prevCuesSig;
    const stateChanged = stateSig !== prevStateSig;

    if (!options.force && !stateChanged && !cuesChanged && !heartbeatDue && !anchorJumped) {
      return;
    }

    this.syncInFlightByRoom.set(roomId, true);
    try {
      const base = getPublicViewerBaseUrl();
      const bodyPayload: Record<string, unknown> = {
        isLive: options.isLive,
        showSchedule: options.showSchedule,
        state: stateFields,
        allowRecreate: true,
      };
      if (options.title) {
        bodyPayload.title = options.title;
      }
      if (options.force || cuesChanged || heartbeatDue) {
        bodyPayload.cues = cues;
      }

      const res = await fetchWithTimeout(
        `${base}/api/cloud/rooms/${encodeURIComponent(roomId)}`,
        {
          method: 'PUT',
          headers: this.buildHeaders(token),
          body: JSON.stringify(bodyPayload),
        },
        8000
      );

      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as {
          room?: LiveRoomDoc;
          viewerCount?: number;
        };
        if (data.room) {
          this.sessionRooms.set(roomId, data.room);
        }
        if (typeof data.viewerCount === 'number') {
          this.emitViewerCount(roomId, data.viewerCount);
        }
        this.lastStateSignatureByRoom.set(roomId, stateSig);
        if (bodyPayload.cues) {
          this.lastCuesSignatureByRoom.set(roomId, cuesSig);
        }
        this.lastSyncEpochByRoom.set(roomId, now);
        this.lastAnchorByRoom.set(roomId, {
          baseRemaining: stateFields.baseRemainingSeconds,
          baseElapsed: stateFields.baseElapsedSeconds,
          speed: stateFields.speed,
          type: stateFields.activeTimerType,
          epochMs: now,
        });
      }
    } catch {
      // Transient network drop: next state change or 25s heartbeat automatically recovers
    } finally {
      this.syncInFlightByRoom.set(roomId, false);
    }
  }

  public async deleteLiveRoom(roomId: string): Promise<void> {
    const token = this.ownerTokensByRoom.get(roomId);
    if (token) {
      const base = getPublicViewerBaseUrl();
      try {
        await fetchWithTimeout(
          `${base}/api/cloud/rooms/${encodeURIComponent(roomId)}`,
          {
            method: 'DELETE',
            headers: this.buildHeaders(token),
          },
          6000
        );
      } catch {
        // Proceed with local cleanup even if server already scaled down
      }
    }
    this.ownerTokensByRoom.delete(roomId);
    this.sessionRooms.delete(roomId);
    this.viewerCountByRoom.delete(roomId);
    this.lastStateSignatureByRoom.delete(roomId);
    this.lastCuesSignatureByRoom.delete(roomId);
    this.lastSyncEpochByRoom.delete(roomId);
    this.lastAnchorByRoom.delete(roomId);
  }

  /**
   * Real-time viewer subscription for anyone opening `/?live=<roomId>` on any phone or computer.
   * Uses SSE from the hosting Cloud Run origin with automatic fallback polling and clock-skew correction.
   */
  public subscribeToLiveRoom(
    roomId: string,
    callbacks: {
      onRoom: (room: LiveRoomDoc | null, meta?: { viewerCount: number; clockOffsetMs: number }) => void;
      onCues: (cues: LiveCueDoc[]) => void;
      onError: (code: 'not-found-or-ended' | 'network' | 'unknown', message: string) => void;
    }
  ): () => void {
    const cleanRoomId = sanitizeId(roomId, 'room');
    // Remote viewer always talks to its own origin when served from Cloud Run,
    // falling back to configured Cloud URL only on file://
    const originBase =
      typeof window !== 'undefined' &&
      (window.location.protocol === 'https:' || window.location.protocol === 'http:')
        ? window.location.origin.replace(/\/+$/, '')
        : getPublicViewerBaseUrl();

    let closed = false;
    let eventSource: EventSource | null = null;
    let pollTimer: number | null = null;
    let lastMessageMs = 0;
    let receivedInitial = false;
    let pollInFlight = false;

    const applyPayload = (data: {
      type?: string;
      room?: LiveRoomDoc | null;
      cues?: LiveCueDoc[];
      viewerCount?: number;
      serverTimeMs?: number;
    }) => {
      if (closed) return;
      lastMessageMs = Date.now();
      receivedInitial = true;

      if (data.type === 'ROOM_DELETED') {
        callbacks.onRoom(null);
        callbacks.onCues([]);
        callbacks.onError('not-found-or-ended', 'This live timer broadcast has ended.');
        return;
      }

      const clockOffsetMs =
        typeof data.serverTimeMs === 'number' && Number.isFinite(data.serverTimeMs)
          ? data.serverTimeMs - Date.now()
          : 0;
      const room = data.room ?? null;
      callbacks.onRoom(room, {
        viewerCount: typeof data.viewerCount === 'number' ? data.viewerCount : 1,
        clockOffsetMs,
      });
      if (room && room.isLive && room.showSchedule && Array.isArray(data.cues)) {
        callbacks.onCues([...data.cues].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)));
      } else {
        callbacks.onCues([]);
      }
    };

    const fetchSnapshot = async () => {
      if (closed || pollInFlight) return;
      pollInFlight = true;
      try {
        const res = await fetchWithTimeout(
          `${originBase}/api/cloud/rooms/${encodeURIComponent(cleanRoomId)}`,
          { method: 'GET', cache: 'no-store' },
          7000
        );
        if (closed) return;
        if (res.status === 404) {
          callbacks.onRoom(null);
          callbacks.onCues([]);
          callbacks.onError(
            'not-found-or-ended',
            'This live timer link does not exist or has ended.'
          );
          return;
        }
        if (!res.ok) {
          if (!receivedInitial) {
            callbacks.onError('network', 'Unable to connect to the live timer server.');
          }
          return;
        }
        const json = await res.json();
        applyPayload(json);
      } catch {
        if (!closed && !receivedInitial) {
          callbacks.onError(
            'network',
            'Unable to reach the live broadcast server. Check your internet connection.'
          );
        }
      } finally {
        pollInFlight = false;
      }
    };

    const connectSse = () => {
      if (closed || typeof EventSource === 'undefined') return;
      try {
        const es = new EventSource(
          `${originBase}/api/cloud/rooms/${encodeURIComponent(cleanRoomId)}/stream`
        );
        eventSource = es;
        es.onmessage = (evt) => {
          try {
            const parsed = JSON.parse(evt.data);
            applyPayload(parsed);
          } catch {
            // Ignore malformed frame
          }
        };
        es.onerror = () => {
          // Let EventSource auto-retry; immediately trigger a snapshot check if we never loaded
          if (!receivedInitial) {
            void fetchSnapshot();
          }
        };
      } catch {
        void fetchSnapshot();
      }
    };

    // Fetch snapshot immediately for instant first paint + open SSE stream for push updates
    void fetchSnapshot();
    connectSse();

    // Gentle fallback poll ONLY if SSE has been silent > 8s (e.g. corporate mobile firewall)
    pollTimer = window.setInterval(() => {
      if (closed) return;
      const sseOpen = eventSource?.readyState === EventSource.OPEN;
      if (!sseOpen || Date.now() - lastMessageMs > 28000) {
        void fetchSnapshot();
      }
    }, 5000);

    const handleBeforeUnload = () => {
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      closed = true;
      window.removeEventListener('beforeunload', handleBeforeUnload);
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
    };
  }

  private computeRoomStateSignature(fields: ReturnType<typeof buildStateSyncFields>): string {
    const isRunning = fields.status === 'running' || fields.status === 'overtime';
    const anchorKey = isRunning
      ? Math.round(fields.durationSeconds)
      : Math.round(fields.baseRemainingSeconds * 10) / 10;

    return JSON.stringify([
      fields.listId,
      fields.listName,
      fields.status,
      fields.activeTimerId,
      fields.activeTimerName,
      fields.activeTimerType,
      fields.activeEndAction,
      fields.cuedTimerId,
      fields.cuedTimerName,
      fields.durationSeconds,
      anchorKey,
      fields.speed,
      fields.alert1Seconds,
      fields.alert1Color,
      fields.alert1Flash,
      fields.alert2Seconds,
      fields.alert2Color,
      fields.alert2Flash,
      fields.isBlackout,
      fields.isClockMode,
      fields.messageText,
      fields.messageVisible,
      fields.messageColor,
      fields.messageFlash,
    ]);
  }
}

export const cloudLiveService = new CloudLiveService();
