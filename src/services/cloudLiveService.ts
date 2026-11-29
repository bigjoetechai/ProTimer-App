/**
 * Global Real-Time Cloud Live Link Service (Firebase Firestore + Auth).
 *
 * Enables operators to generate a shareable worldwide link (`/?live=<roomId>`)
 * so remote viewers anywhere on Earth can watch the active timer, stage messages,
 * and full live schedule / cue list in real time with zero login required to view.
 *
 * Bandwidth & Quota Optimization:
 * - Never writes every second while a timer ticks.
 * - Publishes anchor state (`baseRemainingSeconds`, `baseElapsedSeconds`, `syncEpochMs`, `speed`)
 *   only when playback state, alerts, messages, or cue list items actually change,
 *   plus a gentle 30-second heartbeat while running.
 * - Remote viewers interpolate smoothly at 10Hz locally with zero drift.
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
  getDocs,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  Unsubscribe,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { auth, db, googleProvider, handleFirestoreError, OperationType } from '../firebase';
import { EndAction, StageMessage, TimerItem, TimerSnapshot, TimerStatus, TimerType } from '../types';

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
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface LiveCueDoc {
  cueId: string;
  roomId: string;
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
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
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

const VALID_STATUSES: TimerStatus[] = ['idle', 'cued', 'running', 'paused', 'completed', 'overtime'];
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
const VALID_END_ACTIONS: EndAction[] = ['stop', 'count_up', 'next_timer', 'loop', 'blackout', 'none'];

const STORAGE_KEY_PUBLIC_BASE_URL = 'protimer_cloud_public_base_url_v1';
const STORAGE_KEY_LAST_ROOM_ID = 'protimer_cloud_active_room_id_v1';
const DEFAULT_HOSTED_VIEWER_URL = 'https://ais-pre-ol3tgmhqxp2buakyw7drd6-239683423739.europe-west3.run.app';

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

function generateSecureRoomId(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(14);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let token = '';
  for (let i = 0; i < bytes.length; i++) {
    token += alphabet[bytes[i] % alphabet.length];
  }
  return `pt_${token}`;
}

export function getPublicViewerBaseUrl(): string {
  if (typeof window !== 'undefined') {
    const saved = window.localStorage.getItem(STORAGE_KEY_PUBLIC_BASE_URL);
    if (saved && /^https?:\/\//i.test(saved.trim())) {
      return saved.trim().replace(/\/+$/, '');
    }
    const { protocol, hostname, origin } = window.location;
    const isLocalHost =
      protocol === 'file:' ||
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '0.0.0.0' ||
      hostname.endsWith('.local');
    if (!isLocalHost && /^https?:$/i.test(protocol)) {
      return origin.replace(/\/+$/, '');
    }
  }
  return DEFAULT_HOSTED_VIEWER_URL;
}

export function setPublicViewerBaseUrl(url: string): string {
  const cleaned = url.trim().replace(/\/+$/, '');
  if (typeof window !== 'undefined') {
    if (cleaned && /^https?:\/\//i.test(cleaned)) {
      window.localStorage.setItem(STORAGE_KEY_PUBLIC_BASE_URL, cleaned);
    } else {
      window.localStorage.removeItem(STORAGE_KEY_PUBLIC_BASE_URL);
    }
  }
  return getPublicViewerBaseUrl();
}

export function buildLiveViewerUrl(roomId: string, customBaseUrl?: string): string {
  const base = (customBaseUrl || getPublicViewerBaseUrl()).replace(/\/+$/, '');
  return `${base}/?live=${encodeURIComponent(roomId)}`;
}

export function getSavedActiveRoomId(): string | null {
  if (typeof window === 'undefined') return null;
  return window.localStorage.getItem(STORAGE_KEY_LAST_ROOM_ID);
}

export function setSavedActiveRoomId(roomId: string | null): void {
  if (typeof window === 'undefined') return;
  if (roomId) {
    window.localStorage.setItem(STORAGE_KEY_LAST_ROOM_ID, roomId);
  } else {
    window.localStorage.removeItem(STORAGE_KEY_LAST_ROOM_ID);
  }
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

  if (!isCountUpMode && (room.status === 'running' || room.status === 'overtime' || room.status === 'paused')) {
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
  const durationSeconds = clampNumber(active?.durationSeconds ?? snap.durationSeconds ?? 0, 0, 864000, 0);
  const timerType = sanitizeTimerType(active?.type || 'countdown');
  const isCountUp = timerType === 'count_up' || timerType === 'stopwatch';

  let baseRemaining = durationSeconds;
  let baseElapsed = 0;
  if (isCountUp) {
    baseElapsed = clampNumber(snap.currentSeconds ?? active?.elapsedSeconds ?? 0, 0, 864000, 0);
    baseRemaining = clampNumber(durationSeconds - baseElapsed, -864000, 864000, 0);
  } else if (snap.isOvertime) {
    const ot = clampNumber(snap.overtimeSeconds ?? Math.abs(snap.currentSeconds || 0), 0, 864000, 0);
    baseRemaining = -ot;
    baseElapsed = clampNumber(durationSeconds + ot, 0, 864000, durationSeconds);
  } else {
    baseRemaining = clampNumber(snap.currentSeconds ?? active?.remainingSeconds ?? durationSeconds, -864000, 864000, durationSeconds);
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

function buildCueMutableFields(
  timer: TimerItem,
  order: number,
  activeTimerId: string,
  cuedTimerId: string,
  globalStatus: TimerStatus,
  isPublicViewable: boolean
) {
  let cueStatus: TimerStatus = sanitizeStatus(timer.status || 'idle');
  if (timer.id === activeTimerId) {
    cueStatus = sanitizeStatus(globalStatus);
  } else if (timer.id === cuedTimerId && cueStatus === 'idle') {
    cueStatus = 'cued';
  }

  return {
    order: clampNumber(order, 0, 10000, 0),
    name: clampString(timer.name || `Cue ${order + 1}`, 160, `Cue ${order + 1}`),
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
}

class CloudLiveService {
  private lastStateSignatureByRoom = new Map<string, string>();
  private lastSyncEpochByRoom = new Map<string, number>();
  private lastAnchorByRoom = new Map<string, { baseRemaining: number; baseElapsed: number; speed: number; type: TimerType; epochMs: number }>();
  private syncedCueSnapshotsByRoom = new Map<string, Map<string, string>>();
  private syncInFlightByRoom = new Map<string, boolean>();

  public getCurrentUser(): User | null {
    return auth.currentUser;
  }

  public subscribeAuth(callback: (user: User | null) => void): Unsubscribe {
    return onAuthStateChanged(auth, callback);
  }

  public async signInWithGoogle(): Promise<User> {
    const result = await signInWithPopup(auth, googleProvider);
    return result.user;
  }

  public async signOutGoogle(): Promise<void> {
    this.clearCaches();
    await signOut(auth);
  }

  private clearCaches(): void {
    this.lastStateSignatureByRoom.clear();
    this.lastSyncEpochByRoom.clear();
    this.lastAnchorByRoom.clear();
    this.syncedCueSnapshotsByRoom.clear();
    this.syncInFlightByRoom.clear();
  }

  private requireVerifiedUser(): User {
    const user = auth.currentUser;
    if (!user) {
      throw new Error('Please sign in with Google to create or broadcast a global live link.');
    }
    if (!user.emailVerified) {
      throw new Error('Your Google account email must be verified to publish live broadcast links.');
    }
    return user;
  }

  public async listMyRooms(): Promise<LiveRoomDoc[]> {
    const user = this.requireVerifiedUser();
    const path = 'liveRooms';
    try {
      const q = query(collection(db, 'liveRooms'), where('ownerId', '==', user.uid));
      const snap = await getDocs(q);
      const rooms = snap.docs.map((d) => d.data() as LiveRoomDoc);
      rooms.sort((a, b) => {
        const ta = a.updatedAt?.toMillis?.() ?? a.syncEpochMs ?? 0;
        const tb = b.updatedAt?.toMillis?.() ?? b.syncEpochMs ?? 0;
        return tb - ta;
      });
      return rooms;
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, path);
      return [];
    }
  }

  public async createLiveRoom(params: {
    title: string;
    showSchedule: boolean;
    input: LiveBroadcastInput;
  }): Promise<LiveRoomDoc> {
    const user = this.requireVerifiedUser();
    const roomId = generateSecureRoomId();
    const roomPath = `liveRooms/${roomId}`;
    const stateFields = buildStateSyncFields(params.input);

    const payload = {
      roomId,
      ownerId: user.uid,
      title: clampString(params.title || params.input.listName || 'ProTimer Live', 140, 'ProTimer Live'),
      isLive: true,
      showSchedule: Boolean(params.showSchedule),
      ...stateFields,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    try {
      await setDoc(doc(db, 'liveRooms', roomId), payload);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, roomPath);
    }

    const cueMap = new Map<string, string>();
    this.syncedCueSnapshotsByRoom.set(roomId, cueMap);
    await this.syncCues(roomId, user.uid, params.input, true && Boolean(params.showSchedule));

    const createdAtEpoch = Date.now();
    this.lastStateSignatureByRoom.set(roomId, this.computeRoomStateSignature(stateFields));
    this.lastSyncEpochByRoom.set(roomId, createdAtEpoch);
    this.lastAnchorByRoom.set(roomId, {
      baseRemaining: stateFields.baseRemainingSeconds,
      baseElapsed: stateFields.baseElapsedSeconds,
      speed: stateFields.speed,
      type: stateFields.activeTimerType,
      epochMs: createdAtEpoch,
    });
    setSavedActiveRoomId(roomId);

    return {
      ...payload,
      createdAt: null,
      updatedAt: null,
    } as LiveRoomDoc;
  }

  /**
   * Hydrates local cue ID cache for an existing room before syncing updates,
   * ensuring existing cues use updateDoc (preserving immutable createdAt)
   * and new cues use setDoc.
   */
  public async attachExistingRoom(roomId: string): Promise<void> {
    const user = this.requireVerifiedUser();
    if (this.syncedCueSnapshotsByRoom.has(roomId)) return;

    const cuesPath = `liveRooms/${roomId}/cues`;
    try {
      const q = query(collection(db, 'liveRooms', roomId, 'cues'), where('ownerId', '==', user.uid));
      const snap = await getDocs(q);
      const map = new Map<string, string>();
      snap.forEach((docSnap) => {
        const data = docSnap.data() as LiveCueDoc;
        map.set(docSnap.id, this.computeCueSignature(data));
      });
      this.syncedCueSnapshotsByRoom.set(roomId, map);
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, cuesPath);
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
    currentRoom?: Pick<LiveRoomDoc, 'isLive' | 'showSchedule'>
  ): Promise<void> {
    const user = this.requireVerifiedUser();
    const roomPath = `liveRooms/${roomId}`;

    const patch: Record<string, unknown> = {
      updatedAt: serverTimestamp(),
    };
    if (updates.title !== undefined) {
      patch.title = clampString(updates.title || 'ProTimer Live', 140, 'ProTimer Live');
    }
    if (updates.listId !== undefined) {
      patch.listId = clampString(updates.listId || 'default', 128, 'default');
    }
    if (updates.listName !== undefined) {
      patch.listName = clampString(updates.listName || 'Main List', 120, 'Main List');
    }
    if (updates.isLive !== undefined) {
      patch.isLive = Boolean(updates.isLive);
    }
    if (updates.showSchedule !== undefined) {
      patch.showSchedule = Boolean(updates.showSchedule);
    }

    try {
      await updateDoc(doc(db, 'liveRooms', roomId), patch);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, roomPath);
    }

    // Sync cue visibility immediately when isLive or showSchedule changes
    if (updates.isLive !== undefined || updates.showSchedule !== undefined) {
      const nextIsLive = updates.isLive ?? currentRoom?.isLive ?? true;
      const nextShowSchedule = updates.showSchedule ?? currentRoom?.showSchedule ?? true;
      const nextPublic = Boolean(nextIsLive && nextShowSchedule);

      const cuesPath = `liveRooms/${roomId}/cues`;
      try {
        const q = query(collection(db, 'liveRooms', roomId, 'cues'), where('ownerId', '==', user.uid));
        const snap = await getDocs(q);
        const docs = snap.docs;
        for (let i = 0; i < docs.length; i += 400) {
          const batch = writeBatch(db);
          docs.slice(i, i + 400).forEach((d) => {
            batch.update(d.ref, {
              isPublicViewable: nextPublic,
              updatedAt: serverTimestamp(),
            });
          });
          await batch.commit();
        }
        // Reset cue signature cache so next sync reflects updated visibility
        this.syncedCueSnapshotsByRoom.delete(roomId);
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, cuesPath);
      }
    }
  }

  public async syncLiveState(
    roomId: string,
    input: LiveBroadcastInput,
    options: { isLive: boolean; showSchedule: boolean; force?: boolean }
  ): Promise<void> {
    const user = auth.currentUser;
    if (!user || !user.emailVerified || !options.isLive) return;
    if (this.syncInFlightByRoom.get(roomId)) return;

    const stateFields = buildStateSyncFields(input);
    const sig = this.computeRoomStateSignature(stateFields);
    const prevSig = this.lastStateSignatureByRoom.get(roomId);
    const lastSyncMs = this.lastSyncEpochByRoom.get(roomId) || 0;
    const now = Date.now();
    const isRunning = stateFields.status === 'running' || stateFields.status === 'overtime';
    const heartbeatDue = isRunning && now - lastSyncMs >= 30000;

    // Detect operator Restart / seek / manual time jump while running (> 1.5s drift from predicted anchor)
    let anchorJumped = false;
    if (isRunning) {
      const prevAnchor = this.lastAnchorByRoom.get(roomId);
      if (prevAnchor) {
        const dtSec = Math.max(0, (now - prevAnchor.epochMs) / 1000) * (prevAnchor.speed || 1);
        const isUp =
          stateFields.activeTimerType === 'count_up' || stateFields.activeTimerType === 'stopwatch';
        const predicted = isUp
          ? prevAnchor.baseElapsed + dtSec
          : prevAnchor.baseRemaining - dtSec;
        const actual = isUp ? stateFields.baseElapsedSeconds : stateFields.baseRemainingSeconds;
        if (Math.abs(predicted - actual) > 1.5) {
          anchorJumped = true;
        }
      }
    }

    // Also check if cue list changed even if active timer state didn't
    const cuesNeedSync = this.hasCueDiff(roomId, input, options.isLive && options.showSchedule);

    if (!options.force && sig === prevSig && !heartbeatDue && !anchorJumped && !cuesNeedSync) {
      return;
    }

    this.syncInFlightByRoom.set(roomId, true);
    try {
      if (!this.syncedCueSnapshotsByRoom.has(roomId)) {
        await this.attachExistingRoom(roomId);
      }

      if (options.force || sig !== prevSig || heartbeatDue || anchorJumped) {
        const roomPath = `liveRooms/${roomId}`;
        try {
          await updateDoc(doc(db, 'liveRooms', roomId), {
            ...stateFields,
            updatedAt: serverTimestamp(),
          });
          this.lastStateSignatureByRoom.set(roomId, sig);
          this.lastSyncEpochByRoom.set(roomId, now);
          this.lastAnchorByRoom.set(roomId, {
            baseRemaining: stateFields.baseRemainingSeconds,
            baseElapsed: stateFields.baseElapsedSeconds,
            speed: stateFields.speed,
            type: stateFields.activeTimerType,
            epochMs: now,
          });
        } catch (error) {
          handleFirestoreError(error, OperationType.UPDATE, roomPath, { rethrow: false });
          return;
        }
      }

      await this.syncCues(roomId, user.uid, input, options.isLive && options.showSchedule);
    } finally {
      this.syncInFlightByRoom.set(roomId, false);
    }
  }

  public async deleteLiveRoom(roomId: string): Promise<void> {
    const user = this.requireVerifiedUser();
    const cuesPath = `liveRooms/${roomId}/cues`;
    try {
      const q = query(collection(db, 'liveRooms', roomId, 'cues'), where('ownerId', '==', user.uid));
      const snap = await getDocs(q);
      const docs = snap.docs;
      for (let i = 0; i < docs.length; i += 400) {
        const batch = writeBatch(db);
        docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
        await batch.commit();
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, cuesPath);
    }

    const roomPath = `liveRooms/${roomId}`;
    try {
      await deleteDoc(doc(db, 'liveRooms', roomId));
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, roomPath);
    }

    this.lastStateSignatureByRoom.delete(roomId);
    this.lastSyncEpochByRoom.delete(roomId);
    this.lastAnchorByRoom.delete(roomId);
    this.syncedCueSnapshotsByRoom.delete(roomId);
    if (getSavedActiveRoomId() === roomId) {
      setSavedActiveRoomId(null);
    }
  }

  /**
   * Real-time viewer subscription for anyone opening `/?live=<roomId>` anywhere in the world.
   */
  public subscribeToLiveRoom(
    roomId: string,
    callbacks: {
      onRoom: (room: LiveRoomDoc | null) => void;
      onCues: (cues: LiveCueDoc[]) => void;
      onError: (code: 'not-found-or-ended' | 'network' | 'unknown', message: string) => void;
    }
  ): () => void {
    const cleanRoomId = sanitizeId(roomId, 'room');
    const roomPath = `liveRooms/${cleanRoomId}`;
    const cuesPath = `liveRooms/${cleanRoomId}/cues`;

    let unsubCues: Unsubscribe | null = null;
    let cuesAttached = false;

    const attachCues = () => {
      if (cuesAttached) return;
      cuesAttached = true;
      const q = query(
        collection(db, 'liveRooms', cleanRoomId, 'cues'),
        where('isPublicViewable', '==', true)
      );
      unsubCues = onSnapshot(
        q,
        (snapshot) => {
          const cues = snapshot.docs
            .map((d) => d.data() as LiveCueDoc)
            .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
          callbacks.onCues(cues);
        },
        (error) => {
          handleFirestoreError(error, OperationType.LIST, cuesPath, { rethrow: false });
          callbacks.onCues([]);
        }
      );
    };

    const detachCues = () => {
      if (unsubCues) {
        unsubCues();
        unsubCues = null;
      }
      cuesAttached = false;
    };

    const unsubRoom = onSnapshot(
      doc(db, 'liveRooms', cleanRoomId),
      (snap) => {
        if (!snap.exists()) {
          detachCues();
          callbacks.onRoom(null);
          callbacks.onError('not-found-or-ended', 'This live timer link does not exist or has ended.');
          return;
        }
        const room = snap.data() as LiveRoomDoc;
        callbacks.onRoom(room);
        if (room.isLive && room.showSchedule) {
          attachCues();
        } else {
          detachCues();
          callbacks.onCues([]);
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, roomPath, { rethrow: false });
        detachCues();
        const msg = error instanceof Error ? error.message : String(error);
        if (msg.toLowerCase().includes('permission') || msg.toLowerCase().includes('insufficient')) {
          callbacks.onError(
            'not-found-or-ended',
            'This broadcast is currently offline or paused by the operator.'
          );
        } else if (msg.toLowerCase().includes('offline') || msg.toLowerCase().includes('network')) {
          callbacks.onError('network', 'Unable to reach live sync servers. Check your internet connection.');
        } else {
          callbacks.onError('unknown', msg);
        }
      }
    );

    return () => {
      unsubRoom();
      detachCues();
    };
  }

  private computeRoomStateSignature(fields: ReturnType<typeof buildStateSyncFields>): string {
    // Exclude syncEpochMs and ignore trivial 1-second ticking drift while running so we don't spam Firestore
    const isRunning = fields.status === 'running' || fields.status === 'overtime';
    const anchorKey = isRunning
      ? // Only treat baseRemainingSeconds as changed during running if operator jumped/adjusted duration (> 1.5s drift)
        Math.round(fields.durationSeconds)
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

  private computeCueSignature(cue: Omit<LiveCueDoc, 'cueId' | 'roomId' | 'ownerId' | 'createdAt' | 'updatedAt'>): string {
    return JSON.stringify([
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

  private hasCueDiff(roomId: string, input: LiveBroadcastInput, isPublicViewable: boolean): boolean {
    const existingMap = this.syncedCueSnapshotsByRoom.get(roomId);
    if (!existingMap) return true;
    const activeId = input.activeTimer?.id || input.snapshot.activeTimerId || '';
    const cuedId = input.cuedTimer?.id || input.snapshot.cuedTimerId || '';
    const timers = input.timers.slice(0, 200);
    if (existingMap.size !== timers.length) return true;
    for (let idx = 0; idx < timers.length; idx++) {
      const t = timers[idx];
      const cueId = sanitizeId(t.id, `cue_${idx}`);
      const fields = buildCueMutableFields(t, idx, activeId, cuedId, input.snapshot.status, isPublicViewable);
      if (existingMap.get(cueId) !== this.computeCueSignature(fields)) {
        return true;
      }
    }
    return false;
  }

  private async syncCues(
    roomId: string,
    ownerId: string,
    input: LiveBroadcastInput,
    isPublicViewable: boolean
  ): Promise<void> {
    const existingMap = this.syncedCueSnapshotsByRoom.get(roomId) || new Map<string, string>();
    const activeId = input.activeTimer?.id || input.snapshot.activeTimerId || '';
    const cuedId = input.cuedTimer?.id || input.snapshot.cuedTimerId || '';
    const timers = input.timers.slice(0, 200);

    const nextIds = new Set<string>();
    const ops: Array<() => void> = [];
    const nextMap = new Map<string, string>(existingMap);

    type BatchOp =
      | { kind: 'create'; cueId: string; data: Record<string, unknown>; sig: string }
      | { kind: 'update'; cueId: string; data: Record<string, unknown>; sig: string }
      | { kind: 'delete'; cueId: string };

    const batchOps: BatchOp[] = [];

    timers.forEach((timer, idx) => {
      const cueId = sanitizeId(timer.id, `cue_${idx}`);
      nextIds.add(cueId);
      const mutable = buildCueMutableFields(
        timer,
        idx,
        activeId,
        cuedId,
        input.snapshot.status,
        isPublicViewable
      );
      const sig = this.computeCueSignature(mutable);

      if (!existingMap.has(cueId)) {
        batchOps.push({
          kind: 'create',
          cueId,
          sig,
          data: {
            cueId,
            roomId,
            ownerId,
            ...mutable,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          },
        });
      } else if (existingMap.get(cueId) !== sig) {
        batchOps.push({
          kind: 'update',
          cueId,
          sig,
          data: {
            ...mutable,
            updatedAt: serverTimestamp(),
          },
        });
      }
    });

    for (const oldCueId of existingMap.keys()) {
      if (!nextIds.has(oldCueId)) {
        batchOps.push({ kind: 'delete', cueId: oldCueId });
      }
    }

    if (batchOps.length === 0) return;

    const cuesPath = `liveRooms/${roomId}/cues`;
    try {
      for (let i = 0; i < batchOps.length; i += 350) {
        const chunk = batchOps.slice(i, i + 350);
        const batch = writeBatch(db);
        for (const op of chunk) {
          const ref = doc(db, 'liveRooms', roomId, 'cues', op.cueId);
          if (op.kind === 'create') {
            batch.set(ref, op.data);
          } else if (op.kind === 'update') {
            batch.update(ref, op.data);
          } else {
            batch.delete(ref);
          }
        }
        await batch.commit();

        for (const op of chunk) {
          if (op.kind === 'delete') {
            nextMap.delete(op.cueId);
          } else {
            nextMap.set(op.cueId, op.sig);
          }
        }
      }
      this.syncedCueSnapshotsByRoom.set(roomId, nextMap);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, cuesPath, { rethrow: false });
    }
    void ops;
  }
}

export const cloudLiveService = new CloudLiveService();
