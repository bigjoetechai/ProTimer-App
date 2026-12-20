/**
 * Global Real-Time Cloud Live Link Service (Firebase Firestore + Google Auth).
 *
 * - Operators sign in with Google (Firebase Auth) to create, manage, and broadcast
 *   live timer rooms directly to Cloud Firestore (`/liveRooms/{roomId}` + `/cues/{cueId}`).
 * - Remote viewers anywhere in the world open `https://<viewer-host>/?live=<roomId>`
 *   with ZERO login required and receive instant real-time Firestore `onSnapshot` updates
 *   with drift-free local ticking via `syncEpochMs`.
 */

import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  DocumentData,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  auth,
  db,
  googleProvider,
  handleFirestoreError,
  OperationType,
} from '../firebase';
import {
  EndAction,
  ListActiveCueSummary,
  StageMessage,
  TimerItem,
  TimerSnapshot,
  TimerStatus,
  TimerType,
} from '../types';

export interface LiveRoomDoc {
  roomId: string;
  ownerId: string;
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

export interface LiveTimerAnchorLike {
  status: TimerStatus;
  activeTimerType: TimerType;
  activeEndAction: EndAction;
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
}

export interface LiveCueDoc {
  cueId: string;
  roomId: string;
  listId: string;
  ownerId: string;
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
  createdAtMs?: number;
  updatedAtMs?: number;
}

export interface LiveListDoc extends LiveTimerAnchorLike {
  listId: string;
  roomId: string;
  ownerId: string;
  order: number;
  listName: string;
  listColor: string;
  activeTimerId: string;
  activeTimerName: string;
  cuedTimerId: string;
  cuedTimerName: string;
  totalCuesCount: number;
  isPublicViewable: boolean;
  createdAtMs?: number;
  updatedAtMs?: number;
}

export interface LiveListBroadcastItem {
  listId: string;
  listName: string;
  listColor?: string;
  order: number;
  timers: TimerItem[];
  activeCue?: ListActiveCueSummary | null;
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
  allLists?: LiveListBroadcastItem[];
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

const ROOM_ID_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;
const STORAGE_KEY_PUBLIC_BASE_URL = 'protimer_cloud_public_base_url_v2';
const DEFAULT_HOSTED_VIEWER_URL =
  (typeof import.meta !== 'undefined' &&
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env
      ?.VITE_CLOUD_LIVE_URL?.trim()) ||
  'https://ais-pre-ol3tgmhqxp2buakyw7drd6-239683423739.europe-west3.run.app';

const MAX_CUES_PER_ROOM = 200;
const MAX_LISTS_PER_ROOM = 50;
const BATCH_CHUNK_SIZE = 400;

function clampString(val: unknown, maxLen: number, fallback = ''): string {
  const s = typeof val === 'string' ? val.trim() : fallback;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function clampRequiredString(val: unknown, maxLen: number, fallback: string): string {
  const s = typeof val === 'string' ? val.trim() : '';
  const chosen = s.length > 0 ? s : fallback;
  return chosen.length > maxLen ? chosen.slice(0, maxLen) : chosen;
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

function generateSecureRoomId(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const length = 20;
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let token = '';
  for (let i = 0; i < length; i += 1) {
    token += alphabet[bytes[i] % alphabet.length];
  }
  return `pt_${token}`;
}

function getOrCreateViewerSessionId(roomId: string): { id: string; reused: boolean } {
  const storageKey = `protimer_live_viewer_id_${roomId}`;
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      const existing = window.sessionStorage.getItem(storageKey);
      if (existing && ROOM_ID_PATTERN.test(existing)) {
        return { id: existing, reused: true };
      }
    }
  } catch {
    // Ignore sessionStorage restrictions
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const length = 20;
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let token = '';
  for (let i = 0; i < length; i += 1) {
    token += alphabet[bytes[i] % alphabet.length];
  }
  const id = `vw_${token}`;
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.setItem(storageKey, id);
    }
  } catch {
    // Ignore sessionStorage restrictions
  }
  return { id, reused: false };
}

const VIEWER_HEARTBEAT_INTERVAL_MS = 90 * 1000;
const VIEWER_STALE_WINDOW_MS = 210 * 1000;

function timestampToMs(val: unknown): number | undefined {
  if (val instanceof Timestamp) {
    return val.toMillis();
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val;
  }
  if (
    val &&
    typeof val === 'object' &&
    'toMillis' in val &&
    typeof (val as { toMillis?: unknown }).toMillis === 'function'
  ) {
    return (val as { toMillis: () => number }).toMillis();
  }
  return undefined;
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

export function getDefaultPublicViewerUrl(): string {
  return DEFAULT_HOSTED_VIEWER_URL.replace(/\/+$/, '');
}

export function buildLiveViewerUrl(roomId: string, customBaseUrl?: string): string {
  const base =
    (customBaseUrl ? normalizeHttpUrl(customBaseUrl) : null) || getPublicViewerBaseUrl();
  return `${base}/?live=${encodeURIComponent(roomId)}`;
}

/**
 * Pure drift-free real-time clock calculation for remote viewers.
 */
export function computeLiveDisplaySeconds(
  room: LiveTimerAnchorLike,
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

  const rawActiveId = active?.id || snap.activeTimerId || '';
  const rawCuedId = cued?.id || snap.cuedTimerId || '';

  return {
    listId: sanitizeId(input.listId || 'default', 'default'),
    listName: clampRequiredString(input.listName, 120, 'Main List'),
    status: sanitizeStatus(snap.status),
    activeTimerId: rawActiveId ? sanitizeId(rawActiveId, 'timer') : '',
    activeTimerName: clampString(active?.name || '', 160, ''),
    activeTimerType: timerType,
    activeEndAction: sanitizeEndAction(active?.endAction || 'stop'),
    cuedTimerId: rawCuedId ? sanitizeId(rawCuedId, 'timer') : '',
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

function buildLiveListsPayload(
  roomId: string,
  ownerId: string,
  input: LiveBroadcastInput,
  isPublicViewable: boolean,
  activeStateFields?: ReturnType<typeof buildStateSyncFields>
): LiveListDoc[] {
  const activeState = activeStateFields || buildStateSyncFields(input);
  const now = activeState.syncEpochMs || Date.now();
  const activeListCleanId = sanitizeId(input.listId || 'default', 'default');

  if (!input.allLists || input.allLists.length === 0) {
    return [
      {
        listId: activeListCleanId,
        roomId,
        ownerId,
        order: 0,
        listName: activeState.listName,
        listColor: '',
        status: activeState.status,
        activeTimerId: activeState.activeTimerId,
        activeTimerName: activeState.activeTimerName,
        activeTimerType: activeState.activeTimerType,
        activeEndAction: activeState.activeEndAction,
        cuedTimerId: activeState.cuedTimerId,
        cuedTimerName: activeState.cuedTimerName,
        durationSeconds: activeState.durationSeconds,
        baseRemainingSeconds: activeState.baseRemainingSeconds,
        baseElapsedSeconds: activeState.baseElapsedSeconds,
        syncEpochMs: now,
        speed: activeState.speed,
        alert1Seconds: activeState.alert1Seconds,
        alert1Color: activeState.alert1Color,
        alert1Flash: activeState.alert1Flash,
        alert2Seconds: activeState.alert2Seconds,
        alert2Color: activeState.alert2Color,
        alert2Flash: activeState.alert2Flash,
        totalCuesCount: clampNumber(input.timers.length, 0, 1000, 0),
        isPublicViewable: Boolean(isPublicViewable),
      },
    ];
  }

  const usedListIds = new Set<string>();
  const result: LiveListDoc[] = [];

  for (let i = 0; i < Math.min(input.allLists.length, MAX_LISTS_PER_ROOM); i += 1) {
    const entry = input.allLists[i];
    let cleanListId = sanitizeId(entry.listId, `list_${i}`);
    if (usedListIds.has(cleanListId)) {
      cleanListId = sanitizeId(`${cleanListId}_${i}`, `list_${i}`);
    }
    usedListIds.add(cleanListId);

    const isCurrentList = cleanListId === activeListCleanId;
    const listColor = clampString(entry.listColor || entry.activeCue?.listColor || '', 24, '');
    const listName = clampRequiredString(
      entry.listName || entry.activeCue?.listName,
      120,
      `List ${i + 1}`
    );
    const totalCuesCount = clampNumber(
      entry.timers.length || entry.activeCue?.totalCuesCount || 0,
      0,
      1000,
      0
    );

    if (isCurrentList) {
      result.push({
        listId: cleanListId,
        roomId,
        ownerId,
        order: clampNumber(entry.order ?? i, 0, 500, i),
        listName,
        listColor,
        status: activeState.status,
        activeTimerId: activeState.activeTimerId,
        activeTimerName: activeState.activeTimerName,
        activeTimerType: activeState.activeTimerType,
        activeEndAction: activeState.activeEndAction,
        cuedTimerId: activeState.cuedTimerId,
        cuedTimerName: activeState.cuedTimerName,
        durationSeconds: activeState.durationSeconds,
        baseRemainingSeconds: activeState.baseRemainingSeconds,
        baseElapsedSeconds: activeState.baseElapsedSeconds,
        syncEpochMs: now,
        speed: activeState.speed,
        alert1Seconds: activeState.alert1Seconds,
        alert1Color: activeState.alert1Color,
        alert1Flash: activeState.alert1Flash,
        alert2Seconds: activeState.alert2Seconds,
        alert2Color: activeState.alert2Color,
        alert2Flash: activeState.alert2Flash,
        totalCuesCount,
        isPublicViewable: Boolean(isPublicViewable),
      });
      continue;
    }

    const summary = entry.activeCue || null;
    const active =
      summary?.activeTimer ||
      (summary?.activeTimerId
        ? entry.timers.find((t) => t.id === summary.activeTimerId)
        : null) ||
      entry.timers.find((t) => t.status === 'running' || t.status === 'overtime') ||
      entry.timers.find((t) => t.status === 'paused' || t.status === 'cued') ||
      entry.timers[0] ||
      null;
    const cued =
      summary?.nextTimer ||
      (summary?.cuedTimerId ? entry.timers.find((t) => t.id === summary.cuedTimerId) : null) ||
      null;

    const status = sanitizeStatus(summary?.status || active?.status || 'idle');
    const durationSeconds = clampNumber(
      summary?.totalDurationSeconds ?? active?.durationSeconds ?? 0,
      0,
      864000,
      0
    );
    const timerType = sanitizeTimerType(active?.type || 'countdown');
    const isCountUp = timerType === 'count_up' || timerType === 'stopwatch';

    let baseRemaining = durationSeconds;
    let baseElapsed = 0;
    if (isCountUp) {
      baseElapsed = clampNumber(
        active?.elapsedSeconds ??
          Math.max(0, durationSeconds - (summary?.secondsRemaining ?? durationSeconds)),
        0,
        864000,
        0
      );
      baseRemaining = clampNumber(durationSeconds - baseElapsed, -864000, 864000, 0);
    } else if (summary?.isOvertime || status === 'overtime') {
      const ot = clampNumber(
        summary?.secondsRemaining !== undefined
          ? Math.abs(summary.secondsRemaining)
          : Math.max(0, (active?.elapsedSeconds ?? 0) - durationSeconds),
        0,
        864000,
        0
      );
      baseRemaining = -ot;
      baseElapsed = clampNumber(durationSeconds + ot, 0, 864000, durationSeconds);
    } else {
      baseRemaining = clampNumber(
        summary?.secondsRemaining ?? active?.remainingSeconds ?? durationSeconds,
        -864000,
        864000,
        durationSeconds
      );
      baseElapsed = clampNumber(Math.max(0, durationSeconds - baseRemaining), 0, 864000, 0);
    }

    const rawActiveId = active?.id || summary?.activeTimerId || '';
    const rawCuedId = cued?.id || summary?.cuedTimerId || '';

    result.push({
      listId: cleanListId,
      roomId,
      ownerId,
      order: clampNumber(entry.order ?? i, 0, 500, i),
      listName,
      listColor,
      status,
      activeTimerId: rawActiveId ? sanitizeId(rawActiveId, 'timer') : '',
      activeTimerName: clampString(active?.name || '', 160, ''),
      activeTimerType: timerType,
      activeEndAction: sanitizeEndAction(active?.endAction || 'stop'),
      cuedTimerId: rawCuedId ? sanitizeId(rawCuedId, 'timer') : '',
      cuedTimerName: clampString(cued?.name || '', 160, ''),
      durationSeconds,
      baseRemainingSeconds: baseRemaining,
      baseElapsedSeconds: baseElapsed,
      syncEpochMs: now,
      speed: clampNumber(active?.speed ?? 100, 1, 200, 100),
      alert1Seconds: active?.alert1 ? clampNumber(active.alert1.timeSeconds, 0, 864000, -1) : -1,
      alert1Color: clampString(active?.alert1?.color || '#eab308', 24, '#eab308'),
      alert1Flash: Boolean(active?.alert1?.flash),
      alert2Seconds: active?.alert2 ? clampNumber(active.alert2.timeSeconds, 0, 864000, -1) : -1,
      alert2Color: clampString(active?.alert2?.color || '#ef4444', 24, '#ef4444'),
      alert2Flash: Boolean(active?.alert2?.flash),
      totalCuesCount,
      isPublicViewable: Boolean(isPublicViewable),
    });
  }

  return result;
}

function serializeListStateSignature(list: LiveListDoc): string {
  const isRunning = list.status === 'running' || list.status === 'overtime';
  const anchorKey = isRunning
    ? Math.round(list.durationSeconds)
    : `${Math.round(list.baseRemainingSeconds * 10) / 10}|${Math.round(list.baseElapsedSeconds * 10) / 10}`;

  return JSON.stringify([
    list.order,
    list.listName,
    list.listColor,
    list.status,
    list.activeTimerId,
    list.activeTimerName,
    list.activeTimerType,
    list.activeEndAction,
    list.cuedTimerId,
    list.cuedTimerName,
    list.durationSeconds,
    anchorKey,
    list.speed,
    list.alert1Seconds,
    list.alert1Color,
    list.alert1Flash,
    list.alert2Seconds,
    list.alert2Color,
    list.alert2Flash,
    list.totalCuesCount,
    list.isPublicViewable,
  ]);
}

function buildCueListPayload(
  roomId: string,
  ownerId: string,
  input: LiveBroadcastInput,
  isPublicViewable: boolean
): LiveCueDoc[] {
  const activeListCleanId = sanitizeId(input.listId || 'default', 'default');
  const activeIdGlobal = input.activeTimer?.id || input.snapshot.activeTimerId || '';
  const cuedIdGlobal = input.cuedTimer?.id || input.snapshot.cuedTimerId || '';
  const globalStatus = sanitizeStatus(input.snapshot.status);
  const usedIds = new Set<string>();
  const result: LiveCueDoc[] = [];

  const appendListTimers = (
    listId: string,
    timers: TimerItem[],
    activeId: string,
    cuedId: string,
    listStatus: TimerStatus
  ) => {
    for (let idx = 0; idx < timers.length; idx += 1) {
      if (result.length >= MAX_CUES_PER_ROOM) return;
      const timer = timers[idx];
      let cueStatus: TimerStatus = sanitizeStatus(timer.status || 'idle');
      if (activeId && timer.id === activeId) {
        cueStatus = listStatus;
      } else if (cuedId && timer.id === cuedId && cueStatus === 'idle') {
        cueStatus = 'cued';
      }

      let cueId = sanitizeId(timer.id, `cue_${idx}`);
      if (usedIds.has(cueId)) {
        cueId = sanitizeId(`${listId}_${cueId}_${idx}`, `cue_${idx}`);
      }
      usedIds.add(cueId);

      result.push({
        cueId,
        roomId,
        listId,
        ownerId,
        order: idx,
        name: clampRequiredString(timer.name, 160, `Cue ${idx + 1}`),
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
      });
    }
  };

  if (input.allLists && input.allLists.length > 0) {
    const usedListIds = new Set<string>();
    for (let i = 0; i < Math.min(input.allLists.length, MAX_LISTS_PER_ROOM); i += 1) {
      if (result.length >= MAX_CUES_PER_ROOM) break;
      const entry = input.allLists[i];
      let cleanListId = sanitizeId(entry.listId, `list_${i}`);
      if (usedListIds.has(cleanListId)) {
        cleanListId = sanitizeId(`${cleanListId}_${i}`, `list_${i}`);
      }
      usedListIds.add(cleanListId);

      const isCurrent = cleanListId === activeListCleanId;
      const listActiveId = isCurrent
        ? activeIdGlobal
        : entry.activeCue?.activeTimer?.id || entry.activeCue?.activeTimerId || '';
      const listCuedId = isCurrent
        ? cuedIdGlobal
        : entry.activeCue?.nextTimer?.id || entry.activeCue?.cuedTimerId || '';
      const listStatus = isCurrent
        ? globalStatus
        : sanitizeStatus(entry.activeCue?.status || 'idle');

      appendListTimers(cleanListId, entry.timers, listActiveId, listCuedId, listStatus);
    }
    return result;
  }

  appendListTimers(activeListCleanId, input.timers, activeIdGlobal, cuedIdGlobal, globalStatus);
  return result;
}

function serializeCueFields(cue: LiveCueDoc): string {
  return JSON.stringify([
    cue.listId,
    cue.order,
    cue.name,
    cue.durationSeconds,
    cue.type,
    cue.endAction,
    cue.status,
    cue.startTime,
    cue.endTime,
    cue.scheduledStartTime,
    cue.notes,
    cue.colorTag,
    cue.isPublicViewable,
  ]);
}

function mapFirestoreRoom(id: string, data: DocumentData): LiveRoomDoc {
  return {
    roomId: typeof data.roomId === 'string' ? data.roomId : id,
    ownerId: typeof data.ownerId === 'string' ? data.ownerId : '',
    listId: typeof data.listId === 'string' ? data.listId : 'default',
    listName: typeof data.listName === 'string' ? data.listName : 'Main List',
    title: typeof data.title === 'string' ? data.title : 'ProTimer Live',
    isLive: Boolean(data.isLive),
    showSchedule: Boolean(data.showSchedule),
    status: sanitizeStatus(data.status),
    activeTimerId: typeof data.activeTimerId === 'string' ? data.activeTimerId : '',
    activeTimerName: typeof data.activeTimerName === 'string' ? data.activeTimerName : '',
    activeTimerType: sanitizeTimerType(data.activeTimerType),
    activeEndAction: sanitizeEndAction(data.activeEndAction),
    cuedTimerId: typeof data.cuedTimerId === 'string' ? data.cuedTimerId : '',
    cuedTimerName: typeof data.cuedTimerName === 'string' ? data.cuedTimerName : '',
    durationSeconds: clampNumber(data.durationSeconds, 0, 864000, 0),
    baseRemainingSeconds: clampNumber(data.baseRemainingSeconds, -864000, 864000, 0),
    baseElapsedSeconds: clampNumber(data.baseElapsedSeconds, 0, 864000, 0),
    syncEpochMs: clampNumber(data.syncEpochMs, 0, Number.MAX_SAFE_INTEGER, Date.now()),
    speed: clampNumber(data.speed, 1, 200, 100),
    alert1Seconds: clampNumber(data.alert1Seconds, -1, 864000, -1),
    alert1Color: typeof data.alert1Color === 'string' ? data.alert1Color : '#eab308',
    alert1Flash: Boolean(data.alert1Flash),
    alert2Seconds: clampNumber(data.alert2Seconds, -1, 864000, -1),
    alert2Color: typeof data.alert2Color === 'string' ? data.alert2Color : '#ef4444',
    alert2Flash: Boolean(data.alert2Flash),
    isBlackout: Boolean(data.isBlackout),
    isClockMode: Boolean(data.isClockMode),
    messageText: typeof data.messageText === 'string' ? data.messageText : '',
    messageVisible: Boolean(data.messageVisible),
    messageColor: typeof data.messageColor === 'string' ? data.messageColor : '#ffffff',
    messageFlash: Boolean(data.messageFlash),
    createdAtMs: timestampToMs(data.createdAt),
    updatedAtMs: timestampToMs(data.updatedAt),
  };
}

function mapFirestoreCue(id: string, roomId: string, data: DocumentData): LiveCueDoc {
  return {
    cueId: typeof data.cueId === 'string' ? data.cueId : id,
    roomId: typeof data.roomId === 'string' ? data.roomId : roomId,
    listId: typeof data.listId === 'string' ? data.listId : '',
    ownerId: typeof data.ownerId === 'string' ? data.ownerId : '',
    order: clampNumber(data.order, 0, 10000, 0),
    name: typeof data.name === 'string' ? data.name : 'Cue',
    durationSeconds: clampNumber(data.durationSeconds, 0, 864000, 0),
    type: sanitizeTimerType(data.type),
    endAction: sanitizeEndAction(data.endAction),
    status: sanitizeStatus(data.status),
    startTime: typeof data.startTime === 'string' ? data.startTime : '',
    endTime: typeof data.endTime === 'string' ? data.endTime : '',
    scheduledStartTime: typeof data.scheduledStartTime === 'string' ? data.scheduledStartTime : '',
    notes: typeof data.notes === 'string' ? data.notes : '',
    colorTag: typeof data.colorTag === 'string' ? data.colorTag : '',
    isPublicViewable: Boolean(data.isPublicViewable),
    createdAtMs: timestampToMs(data.createdAt),
    updatedAtMs: timestampToMs(data.updatedAt),
  };
}

function mapFirestoreList(id: string, roomId: string, data: DocumentData): LiveListDoc {
  return {
    listId: typeof data.listId === 'string' ? data.listId : id,
    roomId: typeof data.roomId === 'string' ? data.roomId : roomId,
    ownerId: typeof data.ownerId === 'string' ? data.ownerId : '',
    order: clampNumber(data.order, 0, 500, 0),
    listName: typeof data.listName === 'string' ? data.listName : 'List',
    listColor: typeof data.listColor === 'string' ? data.listColor : '',
    status: sanitizeStatus(data.status),
    activeTimerId: typeof data.activeTimerId === 'string' ? data.activeTimerId : '',
    activeTimerName: typeof data.activeTimerName === 'string' ? data.activeTimerName : '',
    activeTimerType: sanitizeTimerType(data.activeTimerType),
    activeEndAction: sanitizeEndAction(data.activeEndAction),
    cuedTimerId: typeof data.cuedTimerId === 'string' ? data.cuedTimerId : '',
    cuedTimerName: typeof data.cuedTimerName === 'string' ? data.cuedTimerName : '',
    durationSeconds: clampNumber(data.durationSeconds, 0, 864000, 0),
    baseRemainingSeconds: clampNumber(data.baseRemainingSeconds, -864000, 864000, 0),
    baseElapsedSeconds: clampNumber(data.baseElapsedSeconds, 0, 864000, 0),
    syncEpochMs: clampNumber(data.syncEpochMs, 0, Number.MAX_SAFE_INTEGER, Date.now()),
    speed: clampNumber(data.speed, 1, 200, 100),
    alert1Seconds: clampNumber(data.alert1Seconds, -1, 864000, -1),
    alert1Color: typeof data.alert1Color === 'string' ? data.alert1Color : '#eab308',
    alert1Flash: Boolean(data.alert1Flash),
    alert2Seconds: clampNumber(data.alert2Seconds, -1, 864000, -1),
    alert2Color: typeof data.alert2Color === 'string' ? data.alert2Color : '#ef4444',
    alert2Flash: Boolean(data.alert2Flash),
    totalCuesCount: clampNumber(data.totalCuesCount, 0, 1000, 0),
    isPublicViewable: Boolean(data.isPublicViewable),
    createdAtMs: timestampToMs(data.createdAt),
    updatedAtMs: timestampToMs(data.updatedAt),
  };
}

function getFirebaseErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return '';
}

function formatReadableAuthError(err: unknown): string {
  const code = getFirebaseErrorCode(err);
  switch (code) {
    case 'auth/popup-closed-by-user':
      return 'Google sign-in popup was closed before finishing.';
    case 'auth/popup-blocked':
      return 'Sign-in popup was blocked by the browser. Allow popups for this site and try again.';
    case 'auth/cancelled-popup-request':
      return 'Sign-in request was cancelled. Please try again.';
    case 'auth/unauthorized-domain': {
      const host =
        typeof window !== 'undefined' && window.location?.hostname
          ? window.location.hostname
          : 'this domain';
      const projectId = auth.app?.options?.projectId;
      const projectHint = projectId ? ` (project: ${projectId})` : '';
      return `The domain "${host}" is not authorized for Firebase Google Sign-In. Add "${host}" in Firebase Console${projectHint} -> Authentication -> Settings -> Authorized domains.`;
    }
    case 'auth/network-request-failed':
      return 'Network error while signing in with Google. Check your internet connection.';
    default:
      return err instanceof Error ? err.message : 'Unable to sign in with Google.';
  }
}

function formatReadableFirestoreError(err: unknown, fallback: string): string {
  const code = getFirebaseErrorCode(err);
  if (code === 'resource-exhausted') {
    return 'Firebase Firestore free-tier quota has been reached for today. Please try again later.';
  }
  if (code === 'permission-denied') {
    return 'Permission denied by Firestore security rules. Make sure you are signed in with a verified Google account.';
  }
  if (code === 'unavailable') {
    return 'Unable to reach Firebase Firestore. Check your internet connection.';
  }
  return err instanceof Error ? err.message : fallback;
}

class CloudLiveService {
  private lastStateSignatureByRoom = new Map<string, string>();
  private lastCuesSignatureByRoom = new Map<string, string>();
  private lastCueHashMapByRoom = new Map<string, Map<string, string>>();
  private knownCueIdsLoadedForRoom = new Set<string>();
  private lastListHashMapByRoom = new Map<string, Map<string, string>>();
  private knownListIdsLoadedForRoom = new Set<string>();
  private lastListAnchorByRoom = new Map<
    string,
    Map<
      string,
      {
        baseRemaining: number;
        baseElapsed: number;
        speed: number;
        type: TimerType;
        epochMs: number;
      }
    >
  >();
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
  private pendingSyncByRoom = new Map<
    string,
    {
      input: LiveBroadcastInput;
      options: { isLive: boolean; showSchedule: boolean; title?: string; force?: boolean };
    }
  >();

  // =========================================================================
  // FIREBASE AUTHENTICATION (Google Sign-In)
  // =========================================================================

  public getCurrentUser(): User | null {
    return auth.currentUser;
  }

  public subscribeAuth(listener: (user: User | null) => void): () => void {
    return onAuthStateChanged(auth, listener);
  }

  public async signInWithGoogle(): Promise<User> {
    try {
      const credential = await signInWithPopup(auth, googleProvider);
      if (!credential.user.emailVerified) {
        throw new Error('Your Google account email must be verified to publish Global Live links.');
      }
      return credential.user;
    } catch (err) {
      throw new Error(formatReadableAuthError(err));
    }
  }

  public async signOutGoogle(): Promise<void> {
    this.clearSyncCaches();
    await signOut(auth);
  }

  private requireVerifiedUser(): User {
    const user = auth.currentUser;
    if (!user) {
      throw new Error('Please sign in with Google first to publish or manage Global Live links.');
    }
    if (!user.emailVerified) {
      throw new Error('A verified Google account email is required to publish Global Live links.');
    }
    return user;
  }

  private clearSyncCaches(roomId?: string): void {
    if (roomId) {
      this.lastStateSignatureByRoom.delete(roomId);
      this.lastCuesSignatureByRoom.delete(roomId);
      this.lastCueHashMapByRoom.delete(roomId);
      this.knownCueIdsLoadedForRoom.delete(roomId);
      this.lastListHashMapByRoom.delete(roomId);
      this.knownListIdsLoadedForRoom.delete(roomId);
      this.lastListAnchorByRoom.delete(roomId);
      this.lastAnchorByRoom.delete(roomId);
      this.syncInFlightByRoom.delete(roomId);
      this.pendingSyncByRoom.delete(roomId);
      return;
    }
    this.lastStateSignatureByRoom.clear();
    this.lastCuesSignatureByRoom.clear();
    this.lastCueHashMapByRoom.clear();
    this.knownCueIdsLoadedForRoom.clear();
    this.lastListHashMapByRoom.clear();
    this.knownListIdsLoadedForRoom.clear();
    this.lastListAnchorByRoom.clear();
    this.lastAnchorByRoom.clear();
    this.syncInFlightByRoom.clear();
    this.pendingSyncByRoom.clear();
  }

  // =========================================================================
  // OWNER ROOM MANAGEMENT (Firestore `/liveRooms/{roomId}`)
  // =========================================================================

  public async listOwnerRooms(uid?: string): Promise<LiveRoomDoc[]> {
    const ownerUid = uid || auth.currentUser?.uid;
    if (!ownerUid) return [];

    const roomsQuery = query(
      collection(db, 'liveRooms'),
      where('ownerId', '==', ownerUid),
      limit(25)
    );
    try {
      const snap = await getDocs(roomsQuery);
      const rooms = snap.docs.map((d) => mapFirestoreRoom(d.id, d.data()));
      return rooms.sort(
        (a, b) => (b.updatedAtMs ?? b.syncEpochMs ?? 0) - (a.updatedAtMs ?? a.syncEpochMs ?? 0)
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'liveRooms', { rethrow: false });
      throw new Error(formatReadableFirestoreError(err, 'Failed to load your saved live links.'));
    }
  }

  public async createLiveRoom(params: {
    title: string;
    showSchedule: boolean;
    input: LiveBroadcastInput;
  }): Promise<LiveRoomDoc> {
    const user = this.requireVerifiedUser();
    const roomId = generateSecureRoomId();
    const stateFields = buildStateSyncFields(params.input);
    const title = clampRequiredString(
      params.title || params.input.listName,
      140,
      'ProTimer Live'
    );
    const isLive = true;
    const showSchedule = Boolean(params.showSchedule);

    const roomPath = `liveRooms/${roomId}`;
    const roomRef = doc(db, 'liveRooms', roomId);

    // Exact 33 required fields matching firestore.rules `isValidLiveRoom`
    const roomPayload = {
      roomId,
      ownerId: user.uid,
      ...stateFields,
      title,
      isLive,
      showSchedule,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    try {
      // Create parent room FIRST so `isParentRoomOwner(roomId)` passes when writing cues
      await setDoc(roomRef, roomPayload);
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, roomPath, { rethrow: false });
      throw new Error(formatReadableFirestoreError(err, 'Could not create Global Live link.'));
    }

    const cues = buildCueListPayload(roomId, user.uid, params.input, isLive && showSchedule);
    const liveLists = buildLiveListsPayload(roomId, user.uid, params.input, isLive, stateFields);
    await Promise.all([
      this.writeInitialCues(roomId, cues),
      this.writeInitialLists(roomId, liveLists),
    ]);

    const now = Date.now();
    const cueHashMap = new Map<string, string>();
    cues.forEach((cue) => cueHashMap.set(cue.cueId, serializeCueFields(cue)));

    const listHashMap = new Map<string, string>();
    const listAnchorMap = new Map<
      string,
      {
        baseRemaining: number;
        baseElapsed: number;
        speed: number;
        type: TimerType;
        epochMs: number;
      }
    >();
    liveLists.forEach((list) => {
      listHashMap.set(list.listId, serializeListStateSignature(list));
      listAnchorMap.set(list.listId, {
        baseRemaining: list.baseRemainingSeconds,
        baseElapsed: list.baseElapsedSeconds,
        speed: list.speed,
        type: list.activeTimerType,
        epochMs: now,
      });
    });

    this.lastStateSignatureByRoom.set(roomId, this.computeRoomStateSignature(stateFields));
    this.lastCuesSignatureByRoom.set(roomId, JSON.stringify(cues));
    this.lastCueHashMapByRoom.set(roomId, cueHashMap);
    this.knownCueIdsLoadedForRoom.add(roomId);
    this.lastListHashMapByRoom.set(roomId, listHashMap);
    this.lastListAnchorByRoom.set(roomId, listAnchorMap);
    this.knownListIdsLoadedForRoom.add(roomId);
    this.lastAnchorByRoom.set(roomId, {
      baseRemaining: stateFields.baseRemainingSeconds,
      baseElapsed: stateFields.baseElapsedSeconds,
      speed: stateFields.speed,
      type: stateFields.activeTimerType,
      epochMs: now,
    });

    return {
      roomId,
      ownerId: user.uid,
      ...stateFields,
      title,
      isLive,
      showSchedule,
      createdAtMs: now,
      updatedAtMs: now,
    };
  }

  private async writeInitialCues(roomId: string, cues: LiveCueDoc[]): Promise<void> {
    if (cues.length === 0) return;

    for (let i = 0; i < cues.length; i += BATCH_CHUNK_SIZE) {
      const slice = cues.slice(i, i + BATCH_CHUNK_SIZE);
      const batch = writeBatch(db);
      for (const cue of slice) {
        const cueRef = doc(db, 'liveRooms', roomId, 'cues', cue.cueId);
        // Exact 18 required fields matching firestore.rules `isValidLiveCue`
        batch.set(cueRef, {
          cueId: cue.cueId,
          roomId: cue.roomId,
          listId: cue.listId,
          ownerId: cue.ownerId,
          order: cue.order,
          name: cue.name,
          durationSeconds: cue.durationSeconds,
          type: cue.type,
          endAction: cue.endAction,
          status: cue.status,
          startTime: cue.startTime,
          endTime: cue.endTime,
          scheduledStartTime: cue.scheduledStartTime,
          notes: cue.notes,
          colorTag: cue.colorTag,
          isPublicViewable: cue.isPublicViewable,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      try {
        await batch.commit();
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `liveRooms/${roomId}/cues`, {
          rethrow: false,
        });
        throw new Error(formatReadableFirestoreError(err, 'Failed to sync schedule cues.'));
      }
    }
  }

  private async writeInitialLists(roomId: string, lists: LiveListDoc[]): Promise<void> {
    if (lists.length === 0) return;

    for (let i = 0; i < lists.length; i += BATCH_CHUNK_SIZE) {
      const slice = lists.slice(i, i + BATCH_CHUNK_SIZE);
      const batch = writeBatch(db);
      for (const list of slice) {
        const listRef = doc(db, 'liveRooms', roomId, 'lists', list.listId);
        // Exact 28 required fields matching firestore.rules `isValidLiveList`
        batch.set(listRef, {
          listId: list.listId,
          roomId: list.roomId,
          ownerId: list.ownerId,
          order: list.order,
          listName: list.listName,
          listColor: list.listColor,
          status: list.status,
          activeTimerId: list.activeTimerId,
          activeTimerName: list.activeTimerName,
          activeTimerType: list.activeTimerType,
          activeEndAction: list.activeEndAction,
          cuedTimerId: list.cuedTimerId,
          cuedTimerName: list.cuedTimerName,
          durationSeconds: list.durationSeconds,
          baseRemainingSeconds: list.baseRemainingSeconds,
          baseElapsedSeconds: list.baseElapsedSeconds,
          syncEpochMs: list.syncEpochMs,
          speed: list.speed,
          alert1Seconds: list.alert1Seconds,
          alert1Color: list.alert1Color,
          alert1Flash: list.alert1Flash,
          alert2Seconds: list.alert2Seconds,
          alert2Color: list.alert2Color,
          alert2Flash: list.alert2Flash,
          totalCuesCount: list.totalCuesCount,
          isPublicViewable: list.isPublicViewable,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      try {
        await batch.commit();
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `liveRooms/${roomId}/lists`, {
          rethrow: false,
        });
        throw new Error(formatReadableFirestoreError(err, 'Failed to sync timer lists.'));
      }
    }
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
    const user = this.requireVerifiedUser();

    // Action 2 allowlist ONLY: ['title', 'listId', 'listName', 'isLive', 'showSchedule', 'updatedAt']
    const patch: Record<string, unknown> = {
      updatedAt: serverTimestamp(),
    };
    if (typeof updates.title === 'string') {
      patch.title = clampRequiredString(updates.title, 140, currentRoom?.title || 'ProTimer Live');
    }
    if (typeof updates.listId === 'string') {
      patch.listId = clampRequiredString(updates.listId, 128, currentRoom?.listId || 'default');
    }
    if (typeof updates.listName === 'string') {
      patch.listName = clampRequiredString(
        updates.listName,
        120,
        currentRoom?.listName || 'Main List'
      );
    }
    if (typeof updates.isLive === 'boolean') {
      patch.isLive = updates.isLive;
    }
    if (typeof updates.showSchedule === 'boolean') {
      patch.showSchedule = updates.showSchedule;
    }

    const roomPath = `liveRooms/${roomId}`;
    try {
      await updateDoc(doc(db, 'liveRooms', roomId), patch);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, roomPath, { rethrow: false });
      throw new Error(formatReadableFirestoreError(err, 'Failed to update broadcast settings.'));
    }

    const nextIsLive =
      typeof updates.isLive === 'boolean' ? updates.isLive : Boolean(currentRoom?.isLive);
    const nextShowSchedule =
      typeof updates.showSchedule === 'boolean'
        ? updates.showSchedule
        : Boolean(currentRoom?.showSchedule);

    // Keep subcollection cues' `isPublicViewable` strictly in sync with `isLive && showSchedule`
    if (typeof updates.isLive === 'boolean' || typeof updates.showSchedule === 'boolean') {
      const nextPublic = nextIsLive && nextShowSchedule;
      await this.updateAllCuesPublicVisibility(roomId, user.uid, nextPublic);
    }

    // Keep subcollection lists' `isPublicViewable` strictly in sync with `isLive`
    if (typeof updates.isLive === 'boolean') {
      await this.updateAllListsPublicVisibility(roomId, user.uid, nextIsLive);
    }

    const now = Date.now();
    const updated: LiveRoomDoc = {
      ...(currentRoom || {
        roomId,
        ownerId: user.uid,
        listId: 'default',
        listName: 'Main List',
        title: 'ProTimer Live',
        isLive: nextIsLive,
        showSchedule: nextShowSchedule,
        status: 'idle',
        activeTimerId: '',
        activeTimerName: '',
        activeTimerType: 'countdown',
        activeEndAction: 'stop',
        cuedTimerId: '',
        cuedTimerName: '',
        durationSeconds: 0,
        baseRemainingSeconds: 0,
        baseElapsedSeconds: 0,
        syncEpochMs: now,
        speed: 100,
        alert1Seconds: -1,
        alert1Color: '#eab308',
        alert1Flash: false,
        alert2Seconds: -1,
        alert2Color: '#ef4444',
        alert2Flash: false,
        isBlackout: false,
        isClockMode: false,
        messageText: '',
        messageVisible: false,
        messageColor: '#ffffff',
        messageFlash: false,
      }),
      ...(typeof patch.title === 'string' ? { title: patch.title } : {}),
      ...(typeof patch.listId === 'string' ? { listId: patch.listId } : {}),
      ...(typeof patch.listName === 'string' ? { listName: patch.listName } : {}),
      isLive: nextIsLive,
      showSchedule: nextShowSchedule,
      updatedAtMs: now,
    };

    return updated;
  }

  private async updateAllCuesPublicVisibility(
    roomId: string,
    ownerId: string,
    isPublicViewable: boolean
  ): Promise<void> {
    const cuesPath = `liveRooms/${roomId}/cues`;
    let docsToUpdate: Array<{ id: string; currentPublic: boolean }> = [];
    try {
      const q = query(
        collection(db, 'liveRooms', roomId, 'cues'),
        where('ownerId', '==', ownerId),
        limit(250)
      );
      const snap = await getDocs(q);
      docsToUpdate = snap.docs
        .map((d) => ({
          id: d.id,
          currentPublic: Boolean(d.data().isPublicViewable),
        }))
        .filter((item) => item.currentPublic !== isPublicViewable);
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, cuesPath, { rethrow: false });
      return;
    }

    if (docsToUpdate.length === 0) return;

    for (let i = 0; i < docsToUpdate.length; i += BATCH_CHUNK_SIZE) {
      const chunk = docsToUpdate.slice(i, i + BATCH_CHUNK_SIZE);
      const batch = writeBatch(db);
      for (const item of chunk) {
        // Action 2 on cues: ONLY `['isPublicViewable', 'updatedAt']`
        batch.update(doc(db, 'liveRooms', roomId, 'cues', item.id), {
          isPublicViewable,
          updatedAt: serverTimestamp(),
        });
      }
      try {
        await batch.commit();
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, cuesPath, { rethrow: false });
      }
    }

    // Force cue signature refresh on next sync so local hash map stays accurate
    this.lastCuesSignatureByRoom.delete(roomId);
    this.knownCueIdsLoadedForRoom.delete(roomId);
  }

  private async updateAllListsPublicVisibility(
    roomId: string,
    ownerId: string,
    isPublicViewable: boolean
  ): Promise<void> {
    const listsPath = `liveRooms/${roomId}/lists`;
    let docsToUpdate: Array<{ id: string; currentPublic: boolean }> = [];
    try {
      const q = query(
        collection(db, 'liveRooms', roomId, 'lists'),
        where('ownerId', '==', ownerId),
        limit(MAX_LISTS_PER_ROOM)
      );
      const snap = await getDocs(q);
      docsToUpdate = snap.docs
        .map((d) => ({
          id: d.id,
          currentPublic: Boolean(d.data().isPublicViewable),
        }))
        .filter((item) => item.currentPublic !== isPublicViewable);
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, listsPath, { rethrow: false });
      return;
    }

    if (docsToUpdate.length === 0) return;

    for (let i = 0; i < docsToUpdate.length; i += BATCH_CHUNK_SIZE) {
      const chunk = docsToUpdate.slice(i, i + BATCH_CHUNK_SIZE);
      const batch = writeBatch(db);
      for (const item of chunk) {
        // Action 2 on lists: ONLY `['isPublicViewable', 'updatedAt']`
        batch.update(doc(db, 'liveRooms', roomId, 'lists', item.id), {
          isPublicViewable,
          updatedAt: serverTimestamp(),
        });
      }
      try {
        await batch.commit();
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, listsPath, { rethrow: false });
      }
    }

    this.knownListIdsLoadedForRoom.delete(roomId);
  }

  private hasListChanges(roomId: string, lists: LiveListDoc[], now: number): boolean {
    if (!this.knownListIdsLoadedForRoom.has(roomId)) return true;
    const existingMap = this.lastListHashMapByRoom.get(roomId);
    if (!existingMap) return true;
    if (existingMap.size !== lists.length) return true;

    const anchorMap = this.lastListAnchorByRoom.get(roomId);
    for (const list of lists) {
      const hash = serializeListStateSignature(list);
      if (existingMap.get(list.listId) !== hash) return true;

      if (list.status === 'running' || list.status === 'overtime') {
        const prevAnchor = anchorMap?.get(list.listId);
        if (prevAnchor) {
          const dtSec =
            Math.max(0, (now - prevAnchor.epochMs) / 1000) * ((prevAnchor.speed || 100) / 100);
          const isUp =
            list.activeTimerType === 'count_up' || list.activeTimerType === 'stopwatch';
          const predicted = isUp
            ? prevAnchor.baseElapsed + dtSec
            : prevAnchor.baseRemaining - dtSec;
          const actual = isUp ? list.baseElapsedSeconds : list.baseRemainingSeconds;
          if (Math.abs(predicted - actual) > 1.5) {
            return true;
          }
        }
      }
    }
    return false;
  }

  /**
   * Event-driven live state, all-lists, & schedule cue diff sync.
   * Writes ONLY when playback state, messages, cue list, or anchor (>1.5s jump) changes —
   * never on per-second ticks.
   */
  public async syncLiveState(
    roomId: string,
    input: LiveBroadcastInput,
    options: { isLive: boolean; showSchedule: boolean; title?: string; force?: boolean }
  ): Promise<void> {
    if (!options.isLive) {
      this.pendingSyncByRoom.delete(roomId);
      return;
    }
    const user = auth.currentUser;
    if (!user || !user.emailVerified) return;
    if (this.syncInFlightByRoom.get(roomId)) {
      const prevPending = this.pendingSyncByRoom.get(roomId);
      this.pendingSyncByRoom.set(roomId, {
        input,
        options: {
          ...options,
          force: Boolean(prevPending?.options.force || options.force),
        },
      });
      return;
    }

    const stateFields = buildStateSyncFields(input);
    const cues = buildCueListPayload(
      roomId,
      user.uid,
      input,
      Boolean(options.isLive && options.showSchedule)
    );
    const liveLists = buildLiveListsPayload(
      roomId,
      user.uid,
      input,
      Boolean(options.isLive),
      stateFields
    );
    const stateSig = this.computeRoomStateSignature(stateFields);
    const cuesSig = JSON.stringify(cues);

    const prevStateSig = this.lastStateSignatureByRoom.get(roomId);
    const prevCuesSig = this.lastCuesSignatureByRoom.get(roomId);
    const now = Date.now();
    const isRunning = stateFields.status === 'running' || stateFields.status === 'overtime';

    let anchorJumped = false;
    if (isRunning) {
      const prevAnchor = this.lastAnchorByRoom.get(roomId);
      if (prevAnchor) {
        const dtSec =
          Math.max(0, (now - prevAnchor.epochMs) / 1000) * ((prevAnchor.speed || 100) / 100);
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
    const listsChanged = this.hasListChanges(roomId, liveLists, now);

    if (!options.force && !stateChanged && !cuesChanged && !anchorJumped && !listsChanged) {
      return;
    }

    this.syncInFlightByRoom.set(roomId, true);
    try {
      if (options.force || stateChanged || anchorJumped) {
        // Action 1 allowlist ONLY — never include title/isLive/showSchedule here
        await updateDoc(doc(db, 'liveRooms', roomId), {
          ...stateFields,
          updatedAt: serverTimestamp(),
        });
        this.lastStateSignatureByRoom.set(roomId, stateSig);
        this.lastAnchorByRoom.set(roomId, {
          baseRemaining: stateFields.baseRemainingSeconds,
          baseElapsed: stateFields.baseElapsedSeconds,
          speed: stateFields.speed,
          type: stateFields.activeTimerType,
          epochMs: now,
        });
      }

      if (options.force || listsChanged) {
        await this.syncListDiff(roomId, user.uid, liveLists, now, Boolean(options.force));
      }

      if (options.force || cuesChanged) {
        await this.syncCueDiff(roomId, user.uid, cues);
        this.lastCuesSignatureByRoom.set(roomId, cuesSig);
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `liveRooms/${roomId}`, {
        rethrow: false,
      });
    } finally {
      this.syncInFlightByRoom.set(roomId, false);
      const nextPending = this.pendingSyncByRoom.get(roomId);
      if (nextPending) {
        this.pendingSyncByRoom.delete(roomId);
        void this.syncLiveState(roomId, nextPending.input, nextPending.options);
      }
    }
  }

  private async ensureExistingListsLoaded(
    roomId: string,
    ownerId: string
  ): Promise<Map<string, string>> {
    if (this.knownListIdsLoadedForRoom.has(roomId) && this.lastListHashMapByRoom.has(roomId)) {
      return this.lastListHashMapByRoom.get(roomId)!;
    }

    const existingMap = new Map<string, string>();
    const anchorMap = new Map<
      string,
      {
        baseRemaining: number;
        baseElapsed: number;
        speed: number;
        type: TimerType;
        epochMs: number;
      }
    >();
    try {
      const q = query(
        collection(db, 'liveRooms', roomId, 'lists'),
        where('ownerId', '==', ownerId),
        limit(MAX_LISTS_PER_ROOM)
      );
      const snap = await getDocs(q);
      snap.docs.forEach((d) => {
        const mapped = mapFirestoreList(d.id, roomId, d.data());
        existingMap.set(d.id, serializeListStateSignature(mapped));
        anchorMap.set(d.id, {
          baseRemaining: mapped.baseRemainingSeconds,
          baseElapsed: mapped.baseElapsedSeconds,
          speed: mapped.speed,
          type: mapped.activeTimerType,
          epochMs: mapped.syncEpochMs,
        });
      });
      this.lastListHashMapByRoom.set(roomId, existingMap);
      this.lastListAnchorByRoom.set(roomId, anchorMap);
      this.knownListIdsLoadedForRoom.add(roomId);
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, `liveRooms/${roomId}/lists`, {
        rethrow: false,
      });
    }
    return existingMap;
  }

  private async syncListDiff(
    roomId: string,
    ownerId: string,
    lists: LiveListDoc[],
    now: number,
    force: boolean
  ): Promise<void> {
    const existingMap = await this.ensureExistingListsLoaded(roomId, ownerId);
    const existingAnchorMap =
      this.lastListAnchorByRoom.get(roomId) ||
      new Map<
        string,
        {
          baseRemaining: number;
          baseElapsed: number;
          speed: number;
          type: TimerType;
          epochMs: number;
        }
      >();
    const nextIds = new Set<string>();

    type ListOp =
      | { kind: 'set'; list: LiveListDoc }
      | { kind: 'update'; list: LiveListDoc }
      | { kind: 'delete'; listId: string };

    const ops: ListOp[] = [];
    const nextHashMap = new Map<string, string>();
    const nextAnchorMap = new Map(existingAnchorMap);

    for (const list of lists) {
      nextIds.add(list.listId);
      const hash = serializeListStateSignature(list);
      nextHashMap.set(list.listId, hash);

      let listAnchorJumped = false;
      if (list.status === 'running' || list.status === 'overtime') {
        const prevAnchor = existingAnchorMap.get(list.listId);
        if (prevAnchor) {
          const dtSec =
            Math.max(0, (now - prevAnchor.epochMs) / 1000) * ((prevAnchor.speed || 100) / 100);
          const isUp =
            list.activeTimerType === 'count_up' || list.activeTimerType === 'stopwatch';
          const predicted = isUp
            ? prevAnchor.baseElapsed + dtSec
            : prevAnchor.baseRemaining - dtSec;
          const actual = isUp ? list.baseElapsedSeconds : list.baseRemainingSeconds;
          if (Math.abs(predicted - actual) > 1.5) {
            listAnchorJumped = true;
          }
        }
      }

      if (!existingMap.has(list.listId)) {
        ops.push({ kind: 'set', list });
        nextAnchorMap.set(list.listId, {
          baseRemaining: list.baseRemainingSeconds,
          baseElapsed: list.baseElapsedSeconds,
          speed: list.speed,
          type: list.activeTimerType,
          epochMs: now,
        });
      } else if (force || existingMap.get(list.listId) !== hash || listAnchorJumped) {
        ops.push({ kind: 'update', list });
        nextAnchorMap.set(list.listId, {
          baseRemaining: list.baseRemainingSeconds,
          baseElapsed: list.baseElapsedSeconds,
          speed: list.speed,
          type: list.activeTimerType,
          epochMs: now,
        });
      }
    }

    for (const oldListId of existingMap.keys()) {
      if (!nextIds.has(oldListId)) {
        ops.push({ kind: 'delete', listId: oldListId });
        nextAnchorMap.delete(oldListId);
      }
    }

    if (ops.length === 0) return;

    for (let i = 0; i < ops.length; i += BATCH_CHUNK_SIZE) {
      const chunk = ops.slice(i, i + BATCH_CHUNK_SIZE);
      const batch = writeBatch(db);
      for (const op of chunk) {
        if (op.kind === 'set') {
          const list = op.list;
          batch.set(doc(db, 'liveRooms', roomId, 'lists', list.listId), {
            listId: list.listId,
            roomId: list.roomId,
            ownerId: list.ownerId,
            order: list.order,
            listName: list.listName,
            listColor: list.listColor,
            status: list.status,
            activeTimerId: list.activeTimerId,
            activeTimerName: list.activeTimerName,
            activeTimerType: list.activeTimerType,
            activeEndAction: list.activeEndAction,
            cuedTimerId: list.cuedTimerId,
            cuedTimerName: list.cuedTimerName,
            durationSeconds: list.durationSeconds,
            baseRemainingSeconds: list.baseRemainingSeconds,
            baseElapsedSeconds: list.baseElapsedSeconds,
            syncEpochMs: list.syncEpochMs,
            speed: list.speed,
            alert1Seconds: list.alert1Seconds,
            alert1Color: list.alert1Color,
            alert1Flash: list.alert1Flash,
            alert2Seconds: list.alert2Seconds,
            alert2Color: list.alert2Color,
            alert2Flash: list.alert2Flash,
            totalCuesCount: list.totalCuesCount,
            isPublicViewable: list.isPublicViewable,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else if (op.kind === 'update') {
          const list = op.list;
          // Action 1 allowlist on lists — preserves immutable listId/roomId/ownerId/createdAt
          batch.update(doc(db, 'liveRooms', roomId, 'lists', list.listId), {
            order: list.order,
            listName: list.listName,
            listColor: list.listColor,
            status: list.status,
            activeTimerId: list.activeTimerId,
            activeTimerName: list.activeTimerName,
            activeTimerType: list.activeTimerType,
            activeEndAction: list.activeEndAction,
            cuedTimerId: list.cuedTimerId,
            cuedTimerName: list.cuedTimerName,
            durationSeconds: list.durationSeconds,
            baseRemainingSeconds: list.baseRemainingSeconds,
            baseElapsedSeconds: list.baseElapsedSeconds,
            syncEpochMs: list.syncEpochMs,
            speed: list.speed,
            alert1Seconds: list.alert1Seconds,
            alert1Color: list.alert1Color,
            alert1Flash: list.alert1Flash,
            alert2Seconds: list.alert2Seconds,
            alert2Color: list.alert2Color,
            alert2Flash: list.alert2Flash,
            totalCuesCount: list.totalCuesCount,
            isPublicViewable: list.isPublicViewable,
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.delete(doc(db, 'liveRooms', roomId, 'lists', op.listId));
        }
      }

      try {
        await batch.commit();
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `liveRooms/${roomId}/lists`, {
          rethrow: false,
        });
        throw err;
      }
    }

    this.lastListHashMapByRoom.set(roomId, nextHashMap);
    this.lastListAnchorByRoom.set(roomId, nextAnchorMap);
  }

  private async ensureExistingCuesLoaded(roomId: string, ownerId: string): Promise<Map<string, string>> {
    if (this.knownCueIdsLoadedForRoom.has(roomId) && this.lastCueHashMapByRoom.has(roomId)) {
      return this.lastCueHashMapByRoom.get(roomId)!;
    }

    const existingMap = new Map<string, string>();
    try {
      const q = query(
        collection(db, 'liveRooms', roomId, 'cues'),
        where('ownerId', '==', ownerId),
        limit(250)
      );
      const snap = await getDocs(q);
      snap.docs.forEach((d) => {
        const mapped = mapFirestoreCue(d.id, roomId, d.data());
        existingMap.set(d.id, serializeCueFields(mapped));
      });
      this.lastCueHashMapByRoom.set(roomId, existingMap);
      this.knownCueIdsLoadedForRoom.add(roomId);
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, `liveRooms/${roomId}/cues`, {
        rethrow: false,
      });
    }
    return existingMap;
  }

  private async syncCueDiff(roomId: string, ownerId: string, cues: LiveCueDoc[]): Promise<void> {
    const existingMap = await this.ensureExistingCuesLoaded(roomId, ownerId);
    const nextIds = new Set<string>();

    type CueOp =
      | { kind: 'set'; cue: LiveCueDoc }
      | { kind: 'update'; cue: LiveCueDoc }
      | { kind: 'delete'; cueId: string };

    const ops: CueOp[] = [];
    const nextHashMap = new Map<string, string>();

    for (const cue of cues) {
      nextIds.add(cue.cueId);
      const hash = serializeCueFields(cue);
      nextHashMap.set(cue.cueId, hash);

      if (!existingMap.has(cue.cueId)) {
        ops.push({ kind: 'set', cue });
      } else if (existingMap.get(cue.cueId) !== hash) {
        ops.push({ kind: 'update', cue });
      }
    }

    for (const oldCueId of existingMap.keys()) {
      if (!nextIds.has(oldCueId)) {
        ops.push({ kind: 'delete', cueId: oldCueId });
      }
    }

    if (ops.length === 0) return;

    for (let i = 0; i < ops.length; i += BATCH_CHUNK_SIZE) {
      const chunk = ops.slice(i, i + BATCH_CHUNK_SIZE);
      const batch = writeBatch(db);
      for (const op of chunk) {
        if (op.kind === 'set') {
          const cue = op.cue;
          batch.set(doc(db, 'liveRooms', roomId, 'cues', cue.cueId), {
            cueId: cue.cueId,
            roomId: cue.roomId,
            listId: cue.listId,
            ownerId: cue.ownerId,
            order: cue.order,
            name: cue.name,
            durationSeconds: cue.durationSeconds,
            type: cue.type,
            endAction: cue.endAction,
            status: cue.status,
            startTime: cue.startTime,
            endTime: cue.endTime,
            scheduledStartTime: cue.scheduledStartTime,
            notes: cue.notes,
            colorTag: cue.colorTag,
            isPublicViewable: cue.isPublicViewable,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else if (op.kind === 'update') {
          const cue = op.cue;
          // Action 1 allowlist on cues — preserves immutable cueId/roomId/ownerId/createdAt
          batch.update(doc(db, 'liveRooms', roomId, 'cues', cue.cueId), {
            listId: cue.listId,
            order: cue.order,
            name: cue.name,
            durationSeconds: cue.durationSeconds,
            type: cue.type,
            endAction: cue.endAction,
            status: cue.status,
            startTime: cue.startTime,
            endTime: cue.endTime,
            scheduledStartTime: cue.scheduledStartTime,
            notes: cue.notes,
            colorTag: cue.colorTag,
            isPublicViewable: cue.isPublicViewable,
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.delete(doc(db, 'liveRooms', roomId, 'cues', op.cueId));
        }
      }

      try {
        await batch.commit();
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `liveRooms/${roomId}/cues`, {
          rethrow: false,
        });
        throw err;
      }
    }

    this.lastCueHashMapByRoom.set(roomId, nextHashMap);
  }

  public async deleteLiveRoom(roomId: string): Promise<void> {
    const user = this.requireVerifiedUser();
    const cuesPath = `liveRooms/${roomId}/cues`;

    // Delete all child cues FIRST while parent room still exists (satisfies `isParentRoomOwner`)
    try {
      const q = query(
        collection(db, 'liveRooms', roomId, 'cues'),
        where('ownerId', '==', user.uid),
        limit(250)
      );
      const snap = await getDocs(q);
      for (let i = 0; i < snap.docs.length; i += BATCH_CHUNK_SIZE) {
        const chunk = snap.docs.slice(i, i + BATCH_CHUNK_SIZE);
        const batch = writeBatch(db);
        for (const d of chunk) {
          batch.delete(d.ref);
        }
        await batch.commit();
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, cuesPath, { rethrow: false });
      throw new Error(formatReadableFirestoreError(err, 'Failed to clean up room schedule cues.'));
    }

    // Delete all child lists while parent room still exists (satisfies `isParentRoomOwner`)
    try {
      const listsSnap = await getDocs(
        query(
          collection(db, 'liveRooms', roomId, 'lists'),
          where('ownerId', '==', user.uid),
          limit(MAX_LISTS_PER_ROOM)
        )
      );
      for (let i = 0; i < listsSnap.docs.length; i += BATCH_CHUNK_SIZE) {
        const chunk = listsSnap.docs.slice(i, i + BATCH_CHUNK_SIZE);
        const batch = writeBatch(db);
        for (const d of chunk) {
          batch.delete(d.ref);
        }
        await batch.commit();
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `liveRooms/${roomId}/lists`, {
        rethrow: false,
      });
    }

    // Clean up any remaining viewer presence documents while parent room still exists
    try {
      const viewersSnap = await getDocs(
        query(collection(db, 'liveRooms', roomId, 'viewers'), limit(250))
      );
      for (let i = 0; i < viewersSnap.docs.length; i += BATCH_CHUNK_SIZE) {
        const chunk = viewersSnap.docs.slice(i, i + BATCH_CHUNK_SIZE);
        const batch = writeBatch(db);
        for (const d of chunk) {
          batch.delete(d.ref);
        }
        await batch.commit();
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `liveRooms/${roomId}/viewers`, {
        rethrow: false,
      });
    }

    const roomPath = `liveRooms/${roomId}`;
    try {
      await deleteDoc(doc(db, 'liveRooms', roomId));
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, roomPath, { rethrow: false });
      throw new Error(formatReadableFirestoreError(err, 'Failed to delete Global Live link.'));
    }

    this.clearSyncCaches(roomId);
  }

  /**
   * Real-time live viewer count subscription for the signed-in operator console.
   * Watches `/liveRooms/{roomId}/viewers` and counts active eyes seen within the last 3.5 minutes.
   */
  public subscribeToViewerCount(
    roomId: string,
    onCount: (count: number) => void
  ): () => void {
    const cleanRoomId = String(roomId || '').trim();
    const user = auth.currentUser;
    if (!ROOM_ID_PATTERN.test(cleanRoomId) || !user || !user.emailVerified) {
      onCount(0);
      return () => {};
    }

    let closed = false;
    const viewerLastSeen = new Map<string, number>();
    const viewersPath = `liveRooms/${cleanRoomId}/viewers`;

    const emitActiveCount = () => {
      if (closed) return;
      const cutoff = Date.now() - VIEWER_STALE_WINDOW_MS;
      let active = 0;
      for (const seenMs of viewerLastSeen.values()) {
        if (seenMs >= cutoff) {
          active += 1;
        }
      }
      onCount(active);
    };

    const viewersQuery = query(
      collection(db, 'liveRooms', cleanRoomId, 'viewers'),
      limit(200)
    );

    const unsub = onSnapshot(
      viewersQuery,
      (snap) => {
        if (closed) return;
        const now = Date.now();
        viewerLastSeen.clear();
        snap.docs.forEach((d) => {
          const data = d.data();
          const seenMs = timestampToMs(data.lastSeenAt) ?? timestampToMs(data.createdAt) ?? now;
          viewerLastSeen.set(d.id, seenMs);
        });
        emitActiveCount();
      },
      (err) => {
        handleFirestoreError(err, OperationType.LIST, viewersPath, { rethrow: false });
        if (!closed) {
          onCount(0);
        }
      }
    );

    // Local periodic pruning so crashed/offline viewer tabs drop off automatically without extra reads
    const pruneTimer =
      typeof window !== 'undefined'
        ? window.setInterval(emitActiveCount, 20000)
        : null;

    return () => {
      closed = true;
      if (pruneTimer !== null) {
        window.clearInterval(pruneTimer);
      }
      viewerLastSeen.clear();
      unsub();
    };
  }

  // =========================================================================
  // PUBLIC REMOTE VIEWER REAL-TIME SUBSCRIPTION (`/?live=<roomId>`)
  // =========================================================================

  /**
   * Real-time Firestore listener for anyone opening `/?live=<roomId>` on any phone, tablet, or computer.
   * No sign-in required — reads `/liveRooms/{roomId}` while `isLive == true` and
   * `/liveRooms/{roomId}/cues` filtered by `where('isPublicViewable', '==', true)`.
   */
  public subscribeToLiveRoom(
    roomId: string,
    callbacks: {
      onRoom: (room: LiveRoomDoc | null, meta?: { clockOffsetMs: number }) => void;
      onCues: (cues: LiveCueDoc[]) => void;
      onLists?: (lists: LiveListDoc[]) => void;
      onError: (code: 'not-found-or-ended' | 'network' | 'unknown', message: string) => void;
    }
  ): () => void {
    const cleanRoomId = String(roomId || '').trim();
    if (!ROOM_ID_PATTERN.test(cleanRoomId)) {
      callbacks.onRoom(null);
      callbacks.onCues([]);
      callbacks.onLists?.([]);
      callbacks.onError('not-found-or-ended', 'This live timer link is invalid or malformed.');
      return () => {};
    }

    let closed = false;
    let unsubCues: (() => void) | null = null;
    let unsubLists: (() => void) | null = null;
    const roomPath = `liveRooms/${cleanRoomId}`;
    const cuesPath = `liveRooms/${cleanRoomId}/cues`;
    const listsPath = `liveRooms/${cleanRoomId}/lists`;

    // Anonymous live viewer presence tracking (zero PII, quota-friendly 90s heartbeat)
    const viewerSession = getOrCreateViewerSessionId(cleanRoomId);
    const viewerId = viewerSession.id;
    const viewerRef = doc(db, 'liveRooms', cleanRoomId, 'viewers', viewerId);
    let presenceActive = false;
    let presenceRegistered = viewerSession.reused;
    let presenceHeartbeatTimer: number | null = null;
    let lastHeartbeatSentAt = 0;

    const createPresenceDoc = async () => {
      await setDoc(viewerRef, {
        viewerId,
        roomId: cleanRoomId,
        createdAt: serverTimestamp(),
        lastSeenAt: serverTimestamp(),
      });
      presenceRegistered = true;
      lastHeartbeatSentAt = Date.now();
    };

    const heartbeatPresenceDoc = async () => {
      await updateDoc(viewerRef, {
        lastSeenAt: serverTimestamp(),
      });
      presenceRegistered = true;
      lastHeartbeatSentAt = Date.now();
    };

    const registerOrHeartbeatPresence = async (isInitial: boolean) => {
      if (closed || !presenceActive) return;
      try {
        if (!presenceRegistered) {
          await createPresenceDoc();
        } else {
          await heartbeatPresenceDoc();
        }
      } catch (err) {
        const code = getFirebaseErrorCode(err);
        if (!presenceActive || closed) return;
        if (code === 'not-found') {
          // Reused session ID had no doc (or doc expired/pruned): create fresh doc
          presenceRegistered = false;
          try {
            await createPresenceDoc();
          } catch {
            // Ignore transient presence write error
          }
        } else if (isInitial && code === 'permission-denied') {
          // Doc already exists (createdAt is immutable on update): refresh lastSeenAt via updateDoc
          try {
            await heartbeatPresenceDoc();
          } catch {
            // Ignore transient presence write error
          }
        }
      }
    };

    const stopPresence = (removeDoc: boolean) => {
      presenceActive = false;
      if (presenceHeartbeatTimer !== null) {
        window.clearInterval(presenceHeartbeatTimer);
        presenceHeartbeatTimer = null;
      }
      if (removeDoc && presenceRegistered) {
        presenceRegistered = false;
        void deleteDoc(viewerRef).catch(() => {});
      }
    };

    const startPresence = () => {
      if (closed || presenceActive) return;
      presenceActive = true;
      void registerOrHeartbeatPresence(true);
      if (typeof window !== 'undefined') {
        presenceHeartbeatTimer = window.setInterval(() => {
          if (!closed && presenceActive) {
            void registerOrHeartbeatPresence(false);
          }
        }, VIEWER_HEARTBEAT_INTERVAL_MS);
      }
    };

    const handleVisibilityChange = () => {
      if (
        !closed &&
        presenceActive &&
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible' &&
        Date.now() - lastHeartbeatSentAt >= 30000
      ) {
        void registerOrHeartbeatPresence(false);
      }
    };

    const handlePageExit = () => {
      stopPresence(true);
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', handlePageExit);
      window.addEventListener('beforeunload', handlePageExit);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    const detachCues = () => {
      if (unsubCues) {
        unsubCues();
        unsubCues = null;
      }
    };

    const detachLists = () => {
      if (unsubLists) {
        unsubLists();
        unsubLists = null;
      }
    };

    const attachLists = () => {
      if (closed || unsubLists || !callbacks.onLists) return;
      const listsQuery = query(
        collection(db, 'liveRooms', cleanRoomId, 'lists'),
        where('isPublicViewable', '==', true),
        limit(MAX_LISTS_PER_ROOM)
      );
      unsubLists = onSnapshot(
        listsQuery,
        (snap) => {
          if (closed) return;
          const items = snap.docs
            .map((d) => mapFirestoreList(d.id, cleanRoomId, d.data()))
            .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
          callbacks.onLists?.(items);
        },
        (err) => {
          handleFirestoreError(err, OperationType.LIST, listsPath, { rethrow: false });
          if (closed) return;
          const code = getFirebaseErrorCode(err);
          if (code === 'permission-denied') {
            callbacks.onLists?.([]);
          }
        }
      );
    };

    const attachCues = () => {
      if (closed || unsubCues) return;
      const cuesQuery = query(
        collection(db, 'liveRooms', cleanRoomId, 'cues'),
        where('isPublicViewable', '==', true),
        limit(MAX_CUES_PER_ROOM)
      );
      unsubCues = onSnapshot(
        cuesQuery,
        (snap) => {
          if (closed) return;
          const list = snap.docs
            .map((d) => mapFirestoreCue(d.id, cleanRoomId, d.data()))
            .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
          callbacks.onCues(list);
        },
        (err) => {
          handleFirestoreError(err, OperationType.LIST, cuesPath, { rethrow: false });
          if (closed) return;
          const code = getFirebaseErrorCode(err);
          if (code === 'permission-denied') {
            callbacks.onCues([]);
          }
        }
      );
    };

    const unsubRoom = onSnapshot(
      doc(db, 'liveRooms', cleanRoomId),
      (snap) => {
        if (closed) return;
        if (!snap.exists()) {
          detachCues();
          detachLists();
          stopPresence(false);
          callbacks.onRoom(null);
          callbacks.onCues([]);
          callbacks.onLists?.([]);
          callbacks.onError(
            'not-found-or-ended',
            'This live timer link does not exist or has ended.'
          );
          return;
        }

        const room = mapFirestoreRoom(snap.id, snap.data());
        callbacks.onRoom(room, { clockOffsetMs: 0 });

        if (room.isLive) {
          startPresence();
          attachLists();
        } else {
          stopPresence(false);
          detachLists();
          callbacks.onLists?.([]);
        }

        if (room.isLive && room.showSchedule) {
          attachCues();
        } else {
          detachCues();
          callbacks.onCues([]);
        }
      },
      (err) => {
        handleFirestoreError(err, OperationType.GET, roomPath, { rethrow: false });
        if (closed) return;
        detachCues();
        detachLists();
        stopPresence(false);
        const code = getFirebaseErrorCode(err);
        if (code === 'permission-denied' || code === 'not-found') {
          callbacks.onRoom(null);
          callbacks.onCues([]);
          callbacks.onLists?.([]);
          callbacks.onError(
            'not-found-or-ended',
            'This live broadcast is currently paused or has ended.'
          );
        } else if (code === 'resource-exhausted') {
          callbacks.onError(
            'network',
            'Live sync quota temporarily reached. Please try again shortly.'
          );
        } else {
          callbacks.onError(
            'network',
            'Unable to connect to the live broadcast. Check your internet connection.'
          );
        }
      }
    );

    return () => {
      closed = true;
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', handlePageExit);
        window.removeEventListener('beforeunload', handlePageExit);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      stopPresence(true);
      detachCues();
      detachLists();
      unsubRoom();
    };
  }

  private computeRoomStateSignature(fields: ReturnType<typeof buildStateSyncFields>): string {
    const isRunning = fields.status === 'running' || fields.status === 'overtime';
    const anchorKey = isRunning
      ? Math.round(fields.durationSeconds)
      : `${Math.round(fields.baseRemainingSeconds * 10) / 10}|${Math.round(fields.baseElapsedSeconds * 10) / 10}`;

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
