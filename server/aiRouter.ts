/**
 * Server-side Gemini AI Router (`/api/ai/*`) for ProTimer.
 *
 * Uses @google/genai strictly on the server with process.env.GEMINI_API_KEY:
 * - POST /api/ai/generate-rundown   -> Agenda / prompt to structured Cue List (gemini-4-hydrogen)
 * - POST /api/ai/recover-schedule   -> Hit Hard-Stop schedule recovery adjustments (gemini-4-hydrogen)
 * - POST /api/ai/message-assist     -> Stage monitor message polish & translation (gemini-4-hydrogen)
 * - POST /api/ai/voice-command      -> Audio transcription (gemini-3.5-transcribe) + live intent parser (gemini-4-hydrogen)
 * - POST /api/ai/generate-backdrop  -> Broadcast-safe 16:9 dark stage vector SVG backdrop (gemini-4-hydrogen)
 * - POST /api/ai/debrief            -> Post-show run-log pacing & variance debrief (gemini-4-hydrogen)
 */

import express, { type Request, type Response, type Router } from 'express';
import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';

class AiRouteError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 500, code = 'AI_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

let cachedAi: GoogleGenAI | null = null;
let cachedApiKey = '';

function getAiClient(): GoogleGenAI {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    throw new AiRouteError(
      'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
      503,
      'MISSING_API_KEY'
    );
  }
  if (!cachedAi || cachedApiKey !== apiKey) {
    cachedApiKey = apiKey;
    cachedAi = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedAi;
}

async function withRetry<T>(fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastErr = err;
      const status = Number(err?.status || err?.code || 0);
      const msg = String(err?.message || '');
      const isTransient =
        status === 429 ||
        status === 503 ||
        status === 502 ||
        /RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded|try again/i.test(msg);
      if (!isTransient || attempt >= maxAttempts) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
  throw lastErr;
}

function formatUpstreamError(err: unknown): { status: number; code: string; error: string } {
  if (err instanceof AiRouteError) {
    return { status: err.status, code: err.code, error: err.message };
  }
  const anyErr = err as any;
  const rawMessage = String(anyErr?.message || 'AI request failed');
  const status = Number(anyErr?.status || 0);

  if (status === 403 || /PERMISSION_DENIED/i.test(rawMessage)) {
    return {
      status: 403,
      code: 'PERMISSION_DENIED',
      error: 'Gemini API permission denied. Please verify GEMINI_API_KEY in Settings > Secrets.',
    };
  }
  if (status === 400 && /API_KEY_INVALID|API key not valid/i.test(rawMessage)) {
    return {
      status: 400,
      code: 'API_KEY_INVALID',
      error: 'Invalid Gemini API key. Please check GEMINI_API_KEY in Settings > Secrets.',
    };
  }
  if (status === 429 || /RESOURCE_EXHAUSTED|quota/i.test(rawMessage)) {
    return {
      status: 429,
      code: 'RESOURCE_EXHAUSTED',
      error: 'Gemini API rate limit or quota reached. Wait a moment and try again.',
    };
  }
  return {
    status: status >= 400 && status < 600 ? status : 500,
    code: 'AI_UPSTREAM_ERROR',
    error: rawMessage,
  };
}

function parseJsonSafe<T>(raw: string | undefined, fallbackMsg: string): T {
  const text = (raw || '').trim();
  if (!text) {
    throw new AiRouteError(fallbackMsg, 502, 'EMPTY_AI_RESPONSE');
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced?.[1]) {
      return JSON.parse(fenced[1].trim()) as T;
    }
    throw new AiRouteError(fallbackMsg, 502, 'INVALID_JSON_RESPONSE');
  }
}

function sanitizeBroadcastSvg(rawSvg: string): string {
  let svg = (rawSvg || '').trim();
  const match = svg.match(/<svg[\s\S]*<\/svg>/i);
  if (match) {
    svg = match[0];
  }
  if (!svg.toLowerCase().startsWith('<svg')) {
    throw new AiRouteError('Generated backdrop was not valid SVG markup.', 502, 'INVALID_SVG');
  }
  svg = svg
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(['"])[\s\S]*?\1/gi, '')
    .replace(/javascript:/gi, '')
    .replace(/xlink:href\s*=\s*(['"])https?:[\s\S]*?\1/gi, '');

  if (!/viewBox\s*=/i.test(svg)) {
    svg = svg.replace(/<svg/i, '<svg viewBox="0 0 1920 1080"');
  }
  if (!/xmlns\s*=/i.test(svg)) {
    svg = svg.replace(/<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  if (!/preserveAspectRatio\s*=/i.test(svg)) {
    svg = svg.replace(/<svg/i, '<svg preserveAspectRatio="xMidYMid slice"');
  }
  return svg;
}

function clampDurationSec(sec: unknown, fallback = 300): number {
  const n = Math.round(Number(sec));
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(86400, n);
}

export function createAiRouter(): Router {
  const router = express.Router();
  router.use(express.json({ limit: '15mb' }));

  // 1. Run-of-Show / Agenda -> Structured Cue List
  router.post('/generate-rundown', async (req: Request, res: Response) => {
    try {
      const prompt = String(req.body?.prompt || '').trim();
      const eventStartTime = String(req.body?.eventStartTime || '').trim();
      if (!prompt || prompt.length < 4) {
        res.status(400).json({ error: 'Please paste an event agenda or describe the rundown.' });
        return;
      }

      const ai = getAiClient();
      const response = await withRetry(() =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: [
            `Convert the following event schedule, agenda, or production notes into a structured ProTimer cue list.`,
            eventStartTime
              ? `Event start clock time (24h HH:MM): ${eventStartTime}. Compute sequential scheduledStartTime (HH:MM:SS) when helpful.`
              : `No fixed start clock time required unless explicitly listed in the agenda.`,
            ``,
            `Agenda / Prompt:`,
            prompt.slice(0, 12000),
          ].join('\n'),
          config: {
            systemInstruction: [
              'You are a senior live event showcaller and stage timing director.',
              'Extract or design a crisp, realistic sequence of cues for ProTimer.',
              'Each cue must have:',
              '- name: concise stage cue title (2 to 6 words)',
              '- durationSeconds: positive integer in seconds (for count_up/stopwatch/digital_clock/spacer use 0 unless capped)',
              '- type: one of "countdown", "count_up", "stopwatch", "digital_clock", "meeting_timer", "spacer"',
              '- endAction: one of "count_up", "next_timer", "stop", "blackout", "loop", "none" (prefer "next_timer" for tight walk-ins/transitions and "count_up" for speakers)',
              '- warningSeconds: integer seconds before zero for yellow warning (typically 10-20% of duration, e.g. 60 or 120; 0 if spacer/very short)',
              '- dangerSeconds: integer seconds before zero for red final alert (typically 15-60s, less than warningSeconds)',
              '- scheduledStartTime: optional HH:MM:SS string if event start time or clock times are given, else empty string',
              '- colorTag: optional subtle hex tag from ["#00d2ff","#9333ea","#2563eb","#00c853","#ffb300","#ef4444"] or empty string',
              '- notes: brief showcaller note (max 120 chars) or empty string',
            ].join('\n'),
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                listName: { type: Type.STRING },
                summary: { type: Type.STRING },
                cues: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      name: { type: Type.STRING },
                      durationSeconds: { type: Type.INTEGER },
                      type: { type: Type.STRING },
                      endAction: { type: Type.STRING },
                      warningSeconds: { type: Type.INTEGER },
                      dangerSeconds: { type: Type.INTEGER },
                      scheduledStartTime: { type: Type.STRING },
                      colorTag: { type: Type.STRING },
                      notes: { type: Type.STRING },
                    },
                    required: ['name', 'durationSeconds', 'type', 'endAction'],
                  },
                },
              },
              required: ['listName', 'cues'],
            },
          },
        })
      );

      const parsed = parseJsonSafe<{
        listName: string;
        summary?: string;
        cues: Array<{
          name: string;
          durationSeconds: number;
          type: string;
          endAction: string;
          warningSeconds?: number;
          dangerSeconds?: number;
          scheduledStartTime?: string;
          colorTag?: string;
          notes?: string;
        }>;
      }>(response.text, 'Failed to parse generated cue list.');

      const validTypes = new Set([
        'countdown',
        'count_up',
        'stopwatch',
        'digital_clock',
        'meeting_timer',
        'spacer',
      ]);
      const validActions = new Set(['stop', 'count_up', 'next_timer', 'loop', 'blackout', 'none']);

      const sanitizedCues = (parsed.cues || []).slice(0, 60).map((c, idx) => {
        const type = validTypes.has(c.type) ? c.type : 'countdown';
        const durationSeconds =
          type === 'spacer' || type === 'digital_clock' || type === 'stopwatch'
            ? 0
            : Math.max(15, clampDurationSec(c.durationSeconds, 300));
        const endAction = validActions.has(c.endAction) ? c.endAction : 'count_up';
        const warningSeconds =
          type === 'countdown' || type === 'meeting_timer'
            ? Math.min(Math.max(0, Math.round(Number(c.warningSeconds || 0))), Math.max(0, durationSeconds - 5))
            : 0;
        const dangerSeconds =
          type === 'countdown' || type === 'meeting_timer'
            ? Math.min(Math.max(0, Math.round(Number(c.dangerSeconds || 0))), Math.max(0, warningSeconds > 0 ? warningSeconds - 1 : durationSeconds - 1))
            : 0;
        return {
          name: String(c.name || `Cue ${idx + 1}`).trim().slice(0, 80),
          durationSeconds,
          type,
          endAction,
          warningSeconds,
          dangerSeconds,
          scheduledStartTime: String(c.scheduledStartTime || '').trim().slice(0, 16),
          colorTag: /^#[0-9a-fA-F]{6}$/.test(String(c.colorTag || '').trim())
            ? String(c.colorTag).trim()
            : '',
          notes: String(c.notes || '').trim().slice(0, 160),
        };
      });

      res.json({
        listName: String(parsed.listName || 'AI Rundown').trim().slice(0, 60),
        summary: String(parsed.summary || '').trim(),
        cues: sanitizedCues,
      });
    } catch (err) {
      const formatted = formatUpstreamError(err);
      res.status(formatted.status).json(formatted);
    }
  });

  // 2. Live Schedule Recovery ("Hit Hard-Stop") Assistant
  router.post('/recover-schedule', async (req: Request, res: Response) => {
    try {
      const targetHardStopTime = String(req.body?.targetHardStopTime || '').trim();
      const currentWallTime = String(req.body?.currentWallTime || '').trim();
      const remainingWindowSeconds = Number(req.body?.remainingWindowSeconds);
      const cues = Array.isArray(req.body?.cues) ? req.body.cues : [];

      if (cues.length === 0) {
        res.status(400).json({ error: 'No playable cues remaining in this list to adjust.' });
        return;
      }
      if (!Number.isFinite(remainingWindowSeconds) || remainingWindowSeconds <= 0) {
        res.status(400).json({ error: 'Enter a valid future hard-stop time or target duration.' });
        return;
      }

      const ai = getAiClient();
      const response = await withRetry(() =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: JSON.stringify({
            currentWallTime,
            targetHardStopTime,
            remainingWindowSeconds: Math.round(remainingWindowSeconds),
            cues: cues.slice(0, 40),
          }),
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            systemInstruction: [
              'You are a live event producer helping the stage manager recover or rebalance a show schedule to finish on time at the hard-stop.',
              'You receive remainingWindowSeconds (the exact total seconds left from now until targetHardStopTime) and ordered cues starting with the active/cued cue.',
              'Each cue has: id, name, currentDurationSeconds, remainingSeconds, isActiveOrRunning, isEssential.',
              'If the current total remaining seconds exceeds remainingWindowSeconds, trim non-essential or flexible cues proportionally (keeping human-friendly increments like multiples of 30s or 60s when possible) so the new total fits within remainingWindowSeconds.',
              'For any cue currently running, suggestedDurationSeconds must stay at least as large as elapsedSeconds + 15 if possible, or adjust gracefully.',
              'If the show is actually under time (surplus), you may keep durations unchanged or add a brief buffer.',
              'Return an adjustment entry for every cue that changes (or all cues so the operator sees the full plan).',
            ].join('\n'),
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                summary: { type: Type.STRING },
                totalSavingsSeconds: { type: Type.INTEGER },
                adjustments: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      timerId: { type: Type.STRING },
                      timerName: { type: Type.STRING },
                      currentDurationSeconds: { type: Type.INTEGER },
                      suggestedDurationSeconds: { type: Type.INTEGER },
                      deltaSeconds: { type: Type.INTEGER },
                      reason: { type: Type.STRING },
                    },
                    required: [
                      'timerId',
                      'timerName',
                      'currentDurationSeconds',
                      'suggestedDurationSeconds',
                      'deltaSeconds',
                      'reason',
                    ],
                  },
                },
              },
              required: ['summary', 'totalSavingsSeconds', 'adjustments'],
            },
          },
        })
      );

      const parsed = parseJsonSafe<{
        summary: string;
        totalSavingsSeconds: number;
        adjustments: Array<{
          timerId: string;
          timerName: string;
          currentDurationSeconds: number;
          suggestedDurationSeconds: number;
          deltaSeconds: number;
          reason: string;
        }>;
      }>(response.text, 'Failed to generate recovery plan.');

      const cueMap = new Map<string, any>(cues.map((c: any) => [String(c.id), c]));
      const validAdjustments = (parsed.adjustments || [])
        .filter((a) => cueMap.has(String(a.timerId)))
        .map((a) => {
          const orig = cueMap.get(String(a.timerId));
          const currDur = Math.max(0, Math.round(Number(orig.currentDurationSeconds || a.currentDurationSeconds || 0)));
          const minAllowed = Math.max(30, Math.round(Number(orig.elapsedSeconds || 0)) + 15);
          const suggested = Math.max(
            minAllowed,
            clampDurationSec(a.suggestedDurationSeconds, currDur)
          );
          return {
            timerId: String(a.timerId),
            timerName: String(orig.name || a.timerName),
            currentDurationSeconds: currDur,
            suggestedDurationSeconds: suggested,
            deltaSeconds: suggested - currDur,
            reason: String(a.reason || '').trim().slice(0, 140),
          };
        });

      res.json({
        summary: String(parsed.summary || '').trim(),
        totalSavingsSeconds: Math.round(Number(parsed.totalSavingsSeconds || 0)),
        adjustments: validAdjustments,
      });
    } catch (err) {
      const formatted = formatUpstreamError(err);
      res.status(formatted.status).json(formatted);
    }
  });

  // 3. Smart Stage Message Polisher & Translator
  router.post('/message-assist', async (req: Request, res: Response) => {
    try {
      const text = String(req.body?.text || '').trim();
      const mode = req.body?.mode === 'translate' ? 'translate' : 'polish';
      const targetLanguage = String(req.body?.targetLanguage || 'Spanish').trim();
      if (!text) {
        res.status(400).json({ error: 'Enter a message first to polish or translate.' });
        return;
      }

      const ai = getAiClient();
      const response = await withRetry(() =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents:
            mode === 'translate'
              ? `Translate and format this stage monitor message into ${targetLanguage} (max 7 words, readable from 15 meters on a stage confidence monitor): "${text.slice(0, 400)}"`
              : `Rewrite this operator note into a short, ultra-readable stage confidence monitor cue (max 6-7 words, direct & polite for a speaker on stage): "${text.slice(0, 400)}"`,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            systemInstruction: [
              'You format live stage confidence monitor messages visible to presenters from across a room.',
              'Keep text concise (ideally 2-7 words, never over 48 characters unless translation requires slightly more).',
              'Return uppercase stage-ready text.',
              'Suggest urgent=true only for time-critical/emergency cues (stop, audio dead, overtime, wrap immediately).',
              'Suggest flash=true only when immediate speaker attention is required.',
            ].join('\n'),
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                text: { type: Type.STRING },
                urgent: { type: Type.BOOLEAN },
                flash: { type: Type.BOOLEAN },
                note: { type: Type.STRING },
              },
              required: ['text', 'urgent', 'flash'],
            },
          },
        })
      );

      const parsed = parseJsonSafe<{
        text: string;
        urgent: boolean;
        flash: boolean;
        note?: string;
      }>(response.text, 'Failed to format stage message.');

      res.json({
        text: String(parsed.text || text).trim().toUpperCase(),
        urgent: Boolean(parsed.urgent),
        flash: Boolean(parsed.flash),
        note: String(parsed.note || '').trim(),
      });
    } catch (err) {
      const formatted = formatUpstreamError(err);
      res.status(formatted.status).json(formatted);
    }
  });

  // 4. Hands-Free Voice Control (gemini-3.5-transcribe -> gemini-4-hydrogen intent parser)
  router.post('/voice-command', async (req: Request, res: Response) => {
    try {
      const audioBase64 = String(req.body?.audioBase64 || '').trim();
      const mimeType = String(req.body?.mimeType || 'audio/webm').split(';')[0].trim() || 'audio/webm';
      const activeTimerName = String(req.body?.activeTimerName || '').trim();
      const cuedTimerName = String(req.body?.cuedTimerName || '').trim();
      const timerStatus = String(req.body?.timerStatus || 'idle').trim();

      if (!audioBase64 || audioBase64.length < 32) {
        res.status(400).json({ error: 'No voice audio captured. Hold or click Voice and speak a command.' });
        return;
      }

      const ai = getAiClient();

      // Step 1: Transcribe live operator speech using gemini-3.5-transcribe
      const transcribeResp = await withRetry(() =>
        ai.models.generateContent({
          model: 'gemini-3.5-transcribe',
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType,
                  data: audioBase64,
                },
              },
              {
                text: 'Transcribe this brief live event timer operator voice command accurately. Return only the spoken words.',
              },
            ],
          },
        })
      );

      const transcript = String(transcribeResp.text || '').trim();
      if (!transcript) {
        res.json({
          transcript: '',
          action: 'UNKNOWN',
          deltaSeconds: 0,
          messageText: '',
          urgent: false,
          confirmation: 'Did not hear any speech. Try speaking closer to the microphone.',
        });
        return;
      }

      // Step 2: Parse strict timer action via gemini-4-hydrogen
      const intentResp = await withRetry(() =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: JSON.stringify({
            transcript,
            context: {
              activeTimerName,
              cuedTimerName,
              timerStatus,
            },
          }),
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            systemInstruction: [
              'You are a voice-command parser for ProTimer, a live event countdown console.',
              'Map the operator transcript strictly to ONE action:',
              '- START: start, go, play, resume, roll cue',
              '- PAUSE: pause, hold timer, freeze',
              '- STOP: stop, reset timer, kill timer',
              '- RESTART: restart, reset and start again',
              '- NEXT_CUE: next cue, skip event, move down, advance cue',
              '- PREV_CUE: previous cue, go back, move up',
              '- ADJUST_TIME: add or subtract time (e.g. "add 2 minutes" -> deltaSeconds=120; "cut 30 seconds" -> deltaSeconds=-30)',
              '- SET_MESSAGE: show/flash/send a stage message to speaker (put concise uppercase text in messageText, e.g. "WRAP UP PLEASE")',
              '- CLEAR_MESSAGE: hide/clear stage message',
              '- TOGGLE_BLACKOUT: blackout screen, hide screen, restore screen, unhide display',
              '- TOGGLE_CLOCK: show clock, switch to wall clock, exit clock',
              '- UNKNOWN: unclear or unrelated speech',
              'Provide a brief plain-English confirmation (max 10 words).',
            ].join('\n'),
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                action: { type: Type.STRING },
                deltaSeconds: { type: Type.INTEGER },
                messageText: { type: Type.STRING },
                urgent: { type: Type.BOOLEAN },
                confirmation: { type: Type.STRING },
              },
              required: ['action', 'confirmation'],
            },
          },
        })
      );

      const intent = parseJsonSafe<{
        action: string;
        deltaSeconds?: number;
        messageText?: string;
        urgent?: boolean;
        confirmation: string;
      }>(intentResp.text, 'Failed to interpret voice command.');

      const validActions = new Set([
        'START',
        'PAUSE',
        'STOP',
        'RESTART',
        'NEXT_CUE',
        'PREV_CUE',
        'ADJUST_TIME',
        'SET_MESSAGE',
        'CLEAR_MESSAGE',
        'TOGGLE_BLACKOUT',
        'TOGGLE_CLOCK',
        'UNKNOWN',
      ]);

      const action = validActions.has(intent.action) ? intent.action : 'UNKNOWN';
      const rawDelta = Math.round(Number(intent.deltaSeconds || 0));
      const clampedDelta = Math.max(-7200, Math.min(7200, rawDelta));

      res.json({
        transcript,
        action,
        deltaSeconds: action === 'ADJUST_TIME' ? clampedDelta : 0,
        messageText: String(intent.messageText || '').trim().toUpperCase().slice(0, 80),
        urgent: Boolean(intent.urgent),
        confirmation: String(intent.confirmation || action).trim(),
      });
    } catch (err) {
      const formatted = formatUpstreamError(err);
      res.status(formatted.status).json(formatted);
    }
  });

  // 5. Custom Stage Backdrop Generator (Standard-tier broadcast-safe 16:9 SVG artwork via gemini-4-hydrogen)
  router.post('/generate-backdrop', async (req: Request, res: Response) => {
    try {
      const prompt = String(req.body?.prompt || '').trim();
      const listName = String(req.body?.listName || 'Main Stage').trim();
      if (!prompt || prompt.length < 3) {
        res.status(400).json({ error: 'Describe the event mood or stage style for the backdrop.' });
        return;
      }

      const ai = getAiClient();
      const response = await withRetry(() =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: `Create a dark, broadcast-safe 16:9 (1920x1080) vector SVG stage backdrop for cue list "${listName}". Style prompt: ${prompt.slice(0, 500)}`,
          config: {
            systemInstruction: [
              'You are a broadcast motion-graphics designer creating stage timer backgrounds.',
              'Generate a single valid standalone <svg viewBox="0 0 1920 1080" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice"> document.',
              'CRITICAL READABILITY RULE: Large white/amber countdown digits will be overlaid in the center of the screen.',
              'Keep the center 65% of the frame dark, low-luminance (deep charcoal, obsidian, midnight navy, or subtle dark slate below #1f2937 luminance) with soft perimeter lighting, atmospheric stage beams, radial vignettes, architectural curves, or abstract geometry toward the edges.',
              'Use rich <defs> radialGradient / linearGradient / blur filters (<feGaussianBlur>) and crisp geometric layers.',
              'NEVER include <text>, words, numbers, watermarks, scripts, foreignObject, or external URLs.',
            ].join('\n'),
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                title: { type: Type.STRING },
                svg: { type: Type.STRING },
              },
              required: ['title', 'svg'],
            },
          },
        })
      );

      const parsed = parseJsonSafe<{ title: string; svg: string }>(
        response.text,
        'Failed to generate stage backdrop.'
      );
      const cleanSvg = sanitizeBroadcastSvg(parsed.svg);
      const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(cleanSvg)}`;
      const safeTitle = String(parsed.title || prompt)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 32) || 'stage-backdrop';

      res.json({
        title: String(parsed.title || 'Stage Backdrop').trim().slice(0, 60),
        fileName: `${safeTitle}.svg`,
        dataUrl,
      });
    } catch (err) {
      const formatted = formatUpstreamError(err);
      res.status(formatted.status).json(formatted);
    }
  });

  // 6. Post-Show Timing Debrief
  router.post('/debrief', async (req: Request, res: Response) => {
    try {
      const rawLogs = Array.isArray(req.body?.logs) ? req.body.logs : [];
      if (rawLogs.length === 0) {
        res.status(400).json({ error: 'No recorded timer runs available to analyze yet.' });
        return;
      }

      const compactLogs = rawLogs.slice(0, 120).map((l: any) => ({
        timerName: String(l.timerName || 'Untitled'),
        listName: String(l.listName || 'Cue List'),
        timerType: String(l.timerType || 'countdown'),
        plannedSeconds: Math.max(0, Math.round(Number(l.plannedDurationSeconds || 0))),
        elapsedSeconds: Math.max(0, Math.round(Number(l.elapsedSeconds || 0))),
        varianceSeconds:
          Math.round(Number(l.elapsedSeconds || 0)) -
          Math.round(Number(l.plannedDurationSeconds || 0)),
        status: String(l.status || 'stopped'),
      }));

      const totalPlannedSeconds = compactLogs.reduce((acc: number, l: any) => acc + l.plannedSeconds, 0);
      const totalActualSeconds = compactLogs.reduce((acc: number, l: any) => acc + l.elapsedSeconds, 0);

      const ai = getAiClient();
      const response = await withRetry(() =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: JSON.stringify({
            runCount: compactLogs.length,
            totalPlannedSeconds,
            totalActualSeconds,
            netVarianceSeconds: totalActualSeconds - totalPlannedSeconds,
            runs: compactLogs,
          }),
          config: {
            systemInstruction: [
              'You are a veteran broadcast show producer writing a concise post-show timing debrief from ProTimer run logs.',
              'Be factual, quantitative, and grounded strictly in the provided run logs.',
              'Highlight which cues ran over or under time, summarize overall pacing, and provide 2-4 practical adjustments for the next rehearsal or broadcast.',
              'For cueStats, select up to 8 notable cues with biggest absolute variance or longest duration.',
            ].join('\n'),
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                headline: { type: Type.STRING },
                overview: { type: Type.STRING },
                highlights: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                },
                recommendations: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                },
                cueStats: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      timerName: { type: Type.STRING },
                      plannedSeconds: { type: Type.INTEGER },
                      actualSeconds: { type: Type.INTEGER },
                      varianceSeconds: { type: Type.INTEGER },
                      note: { type: Type.STRING },
                    },
                    required: ['timerName', 'plannedSeconds', 'actualSeconds', 'varianceSeconds', 'note'],
                  },
                },
              },
              required: ['headline', 'overview', 'highlights', 'recommendations', 'cueStats'],
            },
          },
        })
      );

      const parsed = parseJsonSafe<{
        headline: string;
        overview: string;
        highlights: string[];
        recommendations: string[];
        cueStats: Array<{
          timerName: string;
          plannedSeconds: number;
          actualSeconds: number;
          varianceSeconds: number;
          note: string;
        }>;
      }>(response.text, 'Failed to generate show timing debrief.');

      res.json({
        totalPlannedSeconds,
        totalActualSeconds,
        netVarianceSeconds: totalActualSeconds - totalPlannedSeconds,
        runCount: compactLogs.length,
        headline: String(parsed.headline || 'Show Timing Debrief').trim(),
        overview: String(parsed.overview || '').trim(),
        highlights: (parsed.highlights || []).slice(0, 6).map((s) => String(s).trim()),
        recommendations: (parsed.recommendations || []).slice(0, 6).map((s) => String(s).trim()),
        cueStats: (parsed.cueStats || []).slice(0, 8),
      });
    } catch (err) {
      const formatted = formatUpstreamError(err);
      res.status(formatted.status).json(formatted);
    }
  });

  return router;
}
