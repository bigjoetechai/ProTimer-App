/**
 * Standalone Google Cloud Run Real-Time Live Relay (`/api/cloud/*`).
 *
 * Designed for Google Cloud Run's Always Free tier:
 * - Zero Firebase Auth / Google Sign-In popup required in compiled Electron desktop apps.
 * - Operators create a live room and receive a cryptographically secure `ownerToken`
 *   (stored server-side only as a SHA-256 hash and verified with `crypto.timingSafeEqual`).
 * - Remote viewers anywhere in the world open `https://<your-cloud-run-url>/?live=<roomId>`
 *   on any phone, tablet, or desktop browser and receive instant Server-Sent Events (SSE)
 *   updates for the active timer, alerts, stage messages, and full live schedule / cue list.
 * - Supports seamless Cloud Run cold-start room re-hydration so an operator's active link
 *   and QR code continue working even if the container scaled to zero between services.
 */

import crypto from 'crypto';
import express, { type Request, type Response, type Router } from 'express';

export interface CloudLiveRoom {
  roomId: string;
  listId: string;
  listName: string;
  title: string;
  isLive: boolean;
  showSchedule: boolean;
  status: 'idle' | 'cued' | 'running' | 'paused' | 'completed' | 'overtime';
  activeTimerId: string;
  activeTimerName: string;
  activeTimerType:
    | 'countdown'
    | 'count_up'
    | 'stopwatch'
    | 'digital_clock'
    | 'meeting_timer'
    | 'empty'
    | 'spacer'
    | 'count_down';
  activeEndAction: 'stop' | 'count_up' | 'next_timer' | 'loop' | 'blackout' | 'none';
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
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CloudLiveCue {
  cueId: string;
  roomId: string;
  order: number;
  name: string;
  durationSeconds: number;
  type: CloudLiveRoom['activeTimerType'];
  endAction: CloudLiveRoom['activeEndAction'];
  status: CloudLiveRoom['status'];
  startTime: string;
  endTime: string;
  scheduledStartTime: string;
  notes: string;
  colorTag: string;
  isPublicViewable: boolean;
}

interface StoredRoomRecord {
  ownerTokenHash: Buffer;
  room: CloudLiveRoom;
  cues: CloudLiveCue[];
  viewers: Set<Response>;
  lastActivityMs: number;
}

const VALID_STATUSES = new Set<CloudLiveRoom['status']>([
  'idle',
  'cued',
  'running',
  'paused',
  'completed',
  'overtime',
]);
const VALID_TYPES = new Set<CloudLiveRoom['activeTimerType']>([
  'countdown',
  'count_up',
  'stopwatch',
  'digital_clock',
  'meeting_timer',
  'empty',
  'spacer',
  'count_down',
]);
const VALID_END_ACTIONS = new Set<CloudLiveRoom['activeEndAction']>([
  'stop',
  'count_up',
  'next_timer',
  'loop',
  'blackout',
  'none',
]);

const ROOM_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;
const MAX_ROOMS = 500;
const MAX_VIEWERS_PER_ROOM = 250;
const MAX_TOTAL_VIEWERS = 1500;
const MAX_CUES_PER_ROOM = 200;
const ROOM_IDLE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours idle cleanup
const SSE_SOFT_BACKPRESSURE_BYTES = 512 * 1024;
const SSE_HARD_EVICT_BYTES = 2 * 1024 * 1024;

const rooms = new Map<string, StoredRoomRecord>();
const createRateLimitByIp = new Map<string, number[]>();

function sha256Buffer(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = sha256Buffer(a);
  const bufB = sha256Buffer(b);
  return crypto.timingSafeEqual(bufA, bufB);
}

function generateSecureRoomId(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(14);
  let token = '';
  for (let i = 0; i < bytes.length; i++) {
    token += alphabet[bytes[i] % alphabet.length];
  }
  return `pt_${token}`;
}

function generateOwnerToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function clampString(val: unknown, maxLen: number, fallback = ''): string {
  if (typeof val !== 'string') return fallback;
  const trimmed = val.trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function clampNumber(val: unknown, min: number, max: number, fallback = 0): number {
  const n = typeof val === 'number' && Number.isFinite(val) ? val : fallback;
  return Math.max(min, Math.min(max, n));
}

function sanitizeId(raw: unknown, fallback: string): string {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 128);
  return cleaned.length > 0 ? cleaned : fallback;
}

function sanitizeStatus(raw: unknown): CloudLiveRoom['status'] {
  return VALID_STATUSES.has(raw as CloudLiveRoom['status'])
    ? (raw as CloudLiveRoom['status'])
    : 'idle';
}

function sanitizeTimerType(raw: unknown): CloudLiveRoom['activeTimerType'] {
  return VALID_TYPES.has(raw as CloudLiveRoom['activeTimerType'])
    ? (raw as CloudLiveRoom['activeTimerType'])
    : 'countdown';
}

function sanitizeEndAction(raw: unknown): CloudLiveRoom['activeEndAction'] {
  return VALID_END_ACTIONS.has(raw as CloudLiveRoom['activeEndAction'])
    ? (raw as CloudLiveRoom['activeEndAction'])
    : 'stop';
}

function sanitizeRoomState(
  roomId: string,
  body: Record<string, unknown>,
  prev?: CloudLiveRoom
): CloudLiveRoom {
  const now = Date.now();
  const src =
    body && typeof body.state === 'object' && body.state !== null
      ? (body.state as Record<string, unknown>)
      : body;

  const title =
    body.title !== undefined
      ? clampString(body.title, 140, prev?.title || 'ProTimer Live')
      : src.title !== undefined
      ? clampString(src.title, 140, prev?.title || 'ProTimer Live')
      : prev?.title || 'ProTimer Live';

  const isLive =
    body.isLive !== undefined
      ? Boolean(body.isLive)
      : src.isLive !== undefined
      ? Boolean(src.isLive)
      : prev?.isLive ?? true;

  const showSchedule =
    body.showSchedule !== undefined
      ? Boolean(body.showSchedule)
      : src.showSchedule !== undefined
      ? Boolean(src.showSchedule)
      : prev?.showSchedule ?? true;

  return {
    roomId,
    listId: clampString(src.listId ?? prev?.listId ?? 'default', 128, 'default'),
    listName: clampString(src.listName ?? prev?.listName ?? 'Main List', 120, 'Main List'),
    title: title || 'ProTimer Live',
    isLive,
    showSchedule,
    status:
      src.status !== undefined ? sanitizeStatus(src.status) : prev?.status ?? 'idle',
    activeTimerId: clampString(src.activeTimerId ?? prev?.activeTimerId ?? '', 128, ''),
    activeTimerName: clampString(src.activeTimerName ?? prev?.activeTimerName ?? '', 160, ''),
    activeTimerType:
      src.activeTimerType !== undefined
        ? sanitizeTimerType(src.activeTimerType)
        : prev?.activeTimerType ?? 'countdown',
    activeEndAction:
      src.activeEndAction !== undefined
        ? sanitizeEndAction(src.activeEndAction)
        : prev?.activeEndAction ?? 'stop',
    cuedTimerId: clampString(src.cuedTimerId ?? prev?.cuedTimerId ?? '', 128, ''),
    cuedTimerName: clampString(src.cuedTimerName ?? prev?.cuedTimerName ?? '', 160, ''),
    durationSeconds: clampNumber(
      src.durationSeconds ?? prev?.durationSeconds ?? 0,
      0,
      864000,
      0
    ),
    baseRemainingSeconds: clampNumber(
      src.baseRemainingSeconds ?? prev?.baseRemainingSeconds ?? 0,
      -864000,
      864000,
      0
    ),
    baseElapsedSeconds: clampNumber(
      src.baseElapsedSeconds ?? prev?.baseElapsedSeconds ?? 0,
      0,
      864000,
      0
    ),
    syncEpochMs:
      body && typeof body.state === 'object' && body.state !== null
        ? now
        : prev?.syncEpochMs ?? now,
    speed: clampNumber(src.speed ?? prev?.speed ?? 100, 1, 200, 100),
    alert1Seconds: clampNumber(
      src.alert1Seconds ?? prev?.alert1Seconds ?? -1,
      -1,
      864000,
      -1
    ),
    alert1Color: clampString(src.alert1Color ?? prev?.alert1Color ?? '#eab308', 24, '#eab308'),
    alert1Flash:
      src.alert1Flash !== undefined ? Boolean(src.alert1Flash) : prev?.alert1Flash ?? false,
    alert2Seconds: clampNumber(
      src.alert2Seconds ?? prev?.alert2Seconds ?? -1,
      -1,
      864000,
      -1
    ),
    alert2Color: clampString(src.alert2Color ?? prev?.alert2Color ?? '#ef4444', 24, '#ef4444'),
    alert2Flash:
      src.alert2Flash !== undefined ? Boolean(src.alert2Flash) : prev?.alert2Flash ?? false,
    isBlackout:
      src.isBlackout !== undefined ? Boolean(src.isBlackout) : prev?.isBlackout ?? false,
    isClockMode:
      src.isClockMode !== undefined ? Boolean(src.isClockMode) : prev?.isClockMode ?? false,
    messageText: clampString(src.messageText ?? prev?.messageText ?? '', 400, ''),
    messageVisible:
      src.messageVisible !== undefined
        ? Boolean(src.messageVisible)
        : prev?.messageVisible ?? false,
    messageColor: clampString(src.messageColor ?? prev?.messageColor ?? '#ffffff', 24, '#ffffff'),
    messageFlash:
      src.messageFlash !== undefined ? Boolean(src.messageFlash) : prev?.messageFlash ?? false,
    createdAtMs: prev?.createdAtMs ?? now,
    updatedAtMs: now,
  };
}

function sanitizeCues(
  roomId: string,
  rawCues: unknown,
  isPublicViewable: boolean
): CloudLiveCue[] {
  if (!Array.isArray(rawCues)) return [];
  return rawCues.slice(0, MAX_CUES_PER_ROOM).map((item, idx) => {
    const c = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    return {
      cueId: sanitizeId(c.cueId ?? c.id, `cue_${idx}`),
      roomId,
      order: clampNumber(c.order ?? idx, 0, 10000, idx),
      name: clampString(c.name, 160, `Cue ${idx + 1}`) || `Cue ${idx + 1}`,
      durationSeconds: clampNumber(c.durationSeconds, 0, 864000, 0),
      type: sanitizeTimerType(c.type),
      endAction: sanitizeEndAction(c.endAction),
      status: sanitizeStatus(c.status),
      startTime: clampString(c.startTime, 32, ''),
      endTime: clampString(c.endTime, 32, ''),
      scheduledStartTime: clampString(c.scheduledStartTime, 32, ''),
      notes: clampString(c.notes, 500, ''),
      colorTag: clampString(c.colorTag, 24, ''),
      isPublicViewable,
    };
  });
}

function getTotalViewerCount(): number {
  let total = 0;
  for (const record of rooms.values()) {
    total += record.viewers.size;
  }
  return total;
}

function isResponseStale(res: Response): boolean {
  const sock = res.socket;
  if (res.writableEnded || res.destroyed || !sock || sock.destroyed) {
    return true;
  }
  const buffered =
    (typeof res.writableLength === 'number' ? res.writableLength : 0) +
    (typeof sock.writableLength === 'number' ? sock.writableLength : 0);
  return buffered > SSE_HARD_EVICT_BYTES;
}

function isResponseBackpressured(res: Response): boolean {
  const sock = res.socket;
  const buffered =
    (typeof res.writableLength === 'number' ? res.writableLength : 0) +
    (sock && typeof sock.writableLength === 'number' ? sock.writableLength : 0);
  return buffered > SSE_SOFT_BACKPRESSURE_BYTES;
}

function buildPublicPayload(record: StoredRoomRecord) {
  const visible = record.room.isLive;
  return {
    type: 'ROOM_SYNC',
    room: visible
      ? record.room
      : {
          ...record.room,
          activeTimerName: '',
          cuedTimerName: '',
          messageText: '',
          messageVisible: false,
        },
    cues: visible && record.room.showSchedule ? record.cues : [],
    viewerCount: record.viewers.size,
    serverTimeMs: Date.now(),
  };
}

function broadcastToRoomViewers(record: StoredRoomRecord, payload?: Record<string, unknown>): void {
  if (record.viewers.size === 0) return;
  const frame = `data: ${JSON.stringify(payload || buildPublicPayload(record))}\n\n`;

  for (const client of Array.from(record.viewers)) {
    if (isResponseStale(client)) {
      record.viewers.delete(client);
      try {
        client.end();
      } catch {
        // Ignore
      }
      continue;
    }
    if (isResponseBackpressured(client)) {
      continue;
    }
    try {
      client.write(frame);
    } catch {
      record.viewers.delete(client);
    }
  }
}

function pruneStaleRooms(): void {
  const now = Date.now();
  for (const [roomId, record] of rooms.entries()) {
    if (record.viewers.size === 0 && now - record.lastActivityMs > ROOM_IDLE_TTL_MS) {
      rooms.delete(roomId);
    }
  }
  if (rooms.size > MAX_ROOMS) {
    const sorted = Array.from(rooms.entries()).sort(
      (a, b) => a[1].lastActivityMs - b[1].lastActivityMs
    );
    const toRemove = rooms.size - MAX_ROOMS;
    for (let i = 0; i < toRemove; i++) {
      const [id, rec] = sorted[i];
      for (const viewer of rec.viewers) {
        try {
          viewer.end();
        } catch {
          // Ignore
        }
      }
      rooms.delete(id);
    }
  }
}

// Keepalive SSE heartbeat + stale room cleanup (unref so it never blocks process shutdown)
const cloudHeartbeatTimer = setInterval(() => {
  pruneStaleRooms();
  for (const record of rooms.values()) {
    for (const client of Array.from(record.viewers)) {
      if (isResponseStale(client)) {
        record.viewers.delete(client);
        try {
          client.end();
        } catch {
          // Ignore
        }
        continue;
      }
      try {
        client.write(': keepalive\n\n');
      } catch {
        record.viewers.delete(client);
      }
    }
  }
}, 25000);
if (typeof cloudHeartbeatTimer.unref === 'function') {
  cloudHeartbeatTimer.unref();
}

function extractBearerToken(req: Request): string {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') return '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function verifyOptionalRelayKey(req: Request): boolean {
  const configured = (process.env.PROTIMER_CLOUD_KEY || '').trim();
  if (!configured) return true;
  const provided = String(req.headers['x-protimer-relay-key'] || '').trim();
  if (!provided) return false;
  return safeEqualStrings(provided, configured);
}

function checkCreateRateLimit(req: Request): boolean {
  const ip =
    String(req.headers['x-forwarded-for'] || '')
      .split(',')[0]
      .trim() ||
    req.socket?.remoteAddress ||
    'unknown';
  const now = Date.now();
  const windowMs = 60_000;
  const recent = (createRateLimitByIp.get(ip) || []).filter((ts) => now - ts < windowMs);
  if (recent.length >= 25) {
    createRateLimitByIp.set(ip, recent);
    return false;
  }
  recent.push(now);
  createRateLimitByIp.set(ip, recent);
  // Keep rate-limit map bounded
  if (createRateLimitByIp.size > 1000) {
    for (const [key, list] of createRateLimitByIp.entries()) {
      if (list.every((ts) => now - ts >= windowMs)) {
        createRateLimitByIp.delete(key);
      }
    }
  }
  return true;
}

/**
 * Validated CORS origin checker for `/api/cloud/*` (never uses wildcard `*` on authenticated routes).
 * Permits:
 * - Same-origin host (`Host` / `X-Forwarded-Host`)
 * - Desktop Electron / local dev origins (`http://localhost:*`, `http://127.0.0.1:*`, `file://`, `app://`)
 * - Google Cloud Run / Firebase Hosting / GitHub Pages / Cloudflare Pages / Netlify / Vercel HTTPS origins
 * - Any additional origins listed in `PROTIMER_ALLOWED_ORIGINS` (comma-separated)
 */
function resolveAllowedOrigin(req: Request): string | null {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || !origin.trim()) return null;
  const trimmed = origin.trim();

  if (trimmed === 'null') return null;

  const customAllowed = (process.env.PROTIMER_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (customAllowed.includes(trimmed.replace(/\/+$/, ''))) {
    return trimmed;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (hostHeader && parsed.host.toLowerCase() === hostHeader) {
    return trimmed;
  }

  // Electron desktop apps & local ProTimer console origins
  if (
    parsed.protocol === 'file:' ||
    parsed.protocol === 'app:' ||
    ((parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '[::1]'))
  ) {
    return trimmed;
  }

  // Local LAN private IPs for desktop/tablet operators on church Wi-Fi
  if (
    parsed.protocol === 'http:' &&
    (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(parsed.hostname) ||
      parsed.hostname.endsWith('.local'))
  ) {
    return trimmed;
  }

  // Standard HTTPS cloud hosting providers
  if (
    parsed.protocol === 'https:' &&
    (parsed.hostname.endsWith('.run.app') ||
      parsed.hostname.endsWith('.web.app') ||
      parsed.hostname.endsWith('.firebaseapp.com') ||
      parsed.hostname.endsWith('.github.io') ||
      parsed.hostname.endsWith('.pages.dev') ||
      parsed.hostname.endsWith('.vercel.app') ||
      parsed.hostname.endsWith('.netlify.app'))
  ) {
    return trimmed;
  }

  return null;
}

export function createCloudLiveRouter(): Router {
  const router = express.Router();

  // Origin-validated CORS for Cloud Live endpoints (never wildcard `*` on authenticated routes)
  router.use((req, res, next) => {
    const allowedOrigin = resolveAllowedOrigin(req);
    res.setHeader('Vary', 'Origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    if (allowedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-ProTimer-Relay-Key'
      );
      res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') {
      res.status(allowedOrigin ? 204 : 403).end();
      return;
    }
    next();
  });

  router.use(express.json({ limit: '256kb' }));

  // 1. Health check (used by desktop "Test Connection" & Cloud Run readiness probe)
  router.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'protimer-cloud-live',
      activeRooms: rooms.size,
      requiresRelayKey: Boolean((process.env.PROTIMER_CLOUD_KEY || '').trim()),
      serverTimeMs: Date.now(),
    });
  });

  // 2. Create a new live broadcast room
  router.post('/rooms', (req, res) => {
    if (!verifyOptionalRelayKey(req)) {
      res.status(401).json({
        error: 'Relay access key is required by this Cloud Run server.',
        code: 'relay-key-required',
      });
      return;
    }
    if (!checkCreateRateLimit(req)) {
      res.status(429).json({
        error: 'Too many live links created recently. Please wait a moment and try again.',
        code: 'rate-limited',
      });
      return;
    }

    pruneStaleRooms();

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;

    const roomId = generateSecureRoomId();
    const ownerToken = generateOwnerToken();
    const room = sanitizeRoomState(roomId, body);
    const cues = sanitizeCues(roomId, body.cues, room.isLive && room.showSchedule);

    const record: StoredRoomRecord = {
      ownerTokenHash: sha256Buffer(ownerToken),
      room,
      cues,
      viewers: new Set(),
      lastActivityMs: Date.now(),
    };

    rooms.set(roomId, record);

    res.status(201).json({
      room,
      ownerToken,
      viewerCount: 0,
      serverTimeMs: Date.now(),
    });
  });

  // 3. Update live room timer state, settings, or cues (authenticated by ownerToken)
  router.put('/rooms/:roomId', (req, res) => {
    const roomId = String(req.params.roomId || '').trim();
    if (!ROOM_ID_REGEX.test(roomId)) {
      res.status(400).json({ error: 'Invalid room ID format.' });
      return;
    }

    const token = extractBearerToken(req);
    if (!token || token.length < 24) {
      res.status(401).json({ error: 'Missing or invalid room owner token.' });
      return;
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;
    let record = rooms.get(roomId);

    if (!record) {
      // Seamless Cloud Run cold-start recovery: if container scaled to zero between cues,
      // re-hydrate the operator's room with their existing roomId + ownerToken so viewers stay connected.
      if (body.allowRecreate === true && verifyOptionalRelayKey(req)) {
        if (!checkCreateRateLimit(req)) {
          res.status(429).json({
            error: 'Too many room requests recently. Please wait a moment and try again.',
          });
          return;
        }
        pruneStaleRooms();
        const nextRoom = sanitizeRoomState(roomId, body);
        const nextCues = sanitizeCues(
          roomId,
          body.cues,
          nextRoom.isLive && nextRoom.showSchedule
        );
        record = {
          ownerTokenHash: sha256Buffer(token),
          room: nextRoom,
          cues: nextCues,
          viewers: new Set(),
          lastActivityMs: Date.now(),
        };
        rooms.set(roomId, record);
        res.json({
          room: record.room,
          viewerCount: record.viewers.size,
          rehydrated: true,
          serverTimeMs: Date.now(),
        });
        return;
      }

      res.status(404).json({ error: 'Live room not found or expired.' });
      return;
    }

    const providedHash = sha256Buffer(token);
    if (!crypto.timingSafeEqual(providedHash, record.ownerTokenHash)) {
      res.status(403).json({ error: 'Unauthorized to update this live room.' });
      return;
    }

    const nextRoom = sanitizeRoomState(roomId, body, record.room);
    record.room = nextRoom;
    if (Array.isArray(body.cues)) {
      record.cues = sanitizeCues(roomId, body.cues, nextRoom.isLive && nextRoom.showSchedule);
    } else if (body.isLive !== undefined || body.showSchedule !== undefined) {
      const pub = nextRoom.isLive && nextRoom.showSchedule;
      record.cues = record.cues.map((c) => ({ ...c, isPublicViewable: pub }));
    }
    record.lastActivityMs = Date.now();

    broadcastToRoomViewers(record);

    res.json({
      room: record.room,
      viewerCount: record.viewers.size,
      serverTimeMs: Date.now(),
    });
  });

  // 4. Delete a live room permanently (authenticated by ownerToken)
  router.delete('/rooms/:roomId', (req, res) => {
    const roomId = String(req.params.roomId || '').trim();
    if (!ROOM_ID_REGEX.test(roomId)) {
      res.status(400).json({ error: 'Invalid room ID format.' });
      return;
    }

    const token = extractBearerToken(req);
    if (!token || token.length < 24) {
      res.status(401).json({ error: 'Missing or invalid room owner token.' });
      return;
    }

    const record = rooms.get(roomId);
    if (!record) {
      res.json({ ok: true, deleted: true });
      return;
    }

    const providedHash = sha256Buffer(token);
    if (!crypto.timingSafeEqual(providedHash, record.ownerTokenHash)) {
      res.status(403).json({ error: 'Unauthorized to delete this live room.' });
      return;
    }

    broadcastToRoomViewers(record, { type: 'ROOM_DELETED', roomId, serverTimeMs: Date.now() });
    for (const viewer of record.viewers) {
      try {
        viewer.end();
      } catch {
        // Ignore
      }
    }
    record.viewers.clear();
    rooms.delete(roomId);

    res.json({ ok: true, deleted: true });
  });

  // 5. Public single-room fetch for remote phone viewers (`GET /api/cloud/rooms/:roomId`)
  router.get('/rooms/:roomId', (req, res) => {
    const roomId = String(req.params.roomId || '').trim();
    if (!ROOM_ID_REGEX.test(roomId)) {
      res.status(400).json({ error: 'Invalid room ID.' });
      return;
    }

    const record = rooms.get(roomId);
    if (!record) {
      res.status(404).json({ error: 'This live timer link does not exist or has ended.' });
      return;
    }

    res.json(buildPublicPayload(record));
  });

  // 6. Public real-time Server-Sent Events stream for remote phone viewers
  router.get('/rooms/:roomId/stream', (req, res) => {
    const roomId = String(req.params.roomId || '').trim();
    if (!ROOM_ID_REGEX.test(roomId)) {
      res.status(400).json({ error: 'Invalid room ID.' });
      return;
    }

    const record = rooms.get(roomId);
    if (!record) {
      res.status(404).json({ error: 'This live timer link does not exist or has ended.' });
      return;
    }

    if (
      record.viewers.size >= MAX_VIEWERS_PER_ROOM ||
      getTotalViewerCount() >= MAX_TOTAL_VIEWERS
    ) {
      res.status(503).json({ error: 'Viewer capacity reached for this broadcast.' });
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    record.viewers.add(res);
    record.lastActivityMs = Date.now();

    const cleanup = () => {
      record.viewers.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    try {
      res.write(`retry: 3000\ndata: ${JSON.stringify(buildPublicPayload(record))}\n\n`);
    } catch {
      cleanup();
    }
  });

  return router;
}
