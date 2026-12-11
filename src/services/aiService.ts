/**
 * Client AI Service — typed wrapper around server-side `/api/ai/*` endpoints.
 * All Gemini API calls run exclusively on the backend server.
 */

import { EndAction, TimerRunLogEntry, TimerType } from '../types';
import { resolveApiUrl } from '../utils/apiUrl';

export interface GeneratedCueDraft {
  name: string;
  durationSeconds: number;
  type: TimerType;
  endAction: EndAction;
  warningSeconds: number;
  dangerSeconds: number;
  scheduledStartTime?: string;
  colorTag?: string;
  notes?: string;
}

export interface GeneratedRundownResult {
  listName: string;
  summary: string;
  cues: GeneratedCueDraft[];
}

export interface RecoveryCueInput {
  id: string;
  name: string;
  currentDurationSeconds: number;
  remainingSeconds: number;
  elapsedSeconds: number;
  isActiveOrRunning: boolean;
  isEssential: boolean;
}

export interface RecoveryAdjustmentItem {
  timerId: string;
  timerName: string;
  currentDurationSeconds: number;
  suggestedDurationSeconds: number;
  deltaSeconds: number;
  reason: string;
}

export interface ScheduleRecoveryResult {
  summary: string;
  totalSavingsSeconds: number;
  adjustments: RecoveryAdjustmentItem[];
}

export interface MessageAssistResult {
  text: string;
  urgent: boolean;
  flash: boolean;
  note?: string;
}

export type VoiceActionType =
  | 'START'
  | 'PAUSE'
  | 'STOP'
  | 'RESTART'
  | 'NEXT_CUE'
  | 'PREV_CUE'
  | 'ADJUST_TIME'
  | 'SET_MESSAGE'
  | 'CLEAR_MESSAGE'
  | 'TOGGLE_BLACKOUT'
  | 'TOGGLE_CLOCK'
  | 'UNKNOWN';

export interface VoiceCommandResult {
  transcript: string;
  action: VoiceActionType;
  deltaSeconds: number;
  messageText: string;
  urgent: boolean;
  confirmation: string;
}

export interface GeneratedBackdropResult {
  title: string;
  fileName: string;
  dataUrl: string;
}

export interface DebriefCueStat {
  timerName: string;
  plannedSeconds: number;
  actualSeconds: number;
  varianceSeconds: number;
  note: string;
}

export interface ShowDebriefResult {
  totalPlannedSeconds: number;
  totalActualSeconds: number;
  netVarianceSeconds: number;
  runCount: number;
  headline: string;
  overview: string;
  highlights: string[];
  recommendations: string[];
  cueStats: DebriefCueStat[];
}

async function postAiJson<T>(endpoint: string, body: unknown): Promise<T> {
  const res = await fetch(resolveApiUrl(`/api/ai/${endpoint}`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg =
      (data && (data.error || data.message)) ||
      `AI request failed (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

export const aiService = {
  generateRundown(prompt: string, eventStartTime?: string): Promise<GeneratedRundownResult> {
    return postAiJson<GeneratedRundownResult>('generate-rundown', {
      prompt,
      eventStartTime,
    });
  },

  recoverSchedule(params: {
    targetHardStopTime: string;
    currentWallTime: string;
    remainingWindowSeconds: number;
    cues: RecoveryCueInput[];
  }): Promise<ScheduleRecoveryResult> {
    return postAiJson<ScheduleRecoveryResult>('recover-schedule', params);
  },

  assistMessage(params: {
    text: string;
    mode: 'polish' | 'translate';
    targetLanguage?: string;
  }): Promise<MessageAssistResult> {
    return postAiJson<MessageAssistResult>('message-assist', params);
  },

  parseVoiceCommand(params: {
    audioBase64: string;
    mimeType: string;
    activeTimerName?: string;
    cuedTimerName?: string;
    timerStatus?: string;
  }): Promise<VoiceCommandResult> {
    return postAiJson<VoiceCommandResult>('voice-command', params);
  },

  generateBackdrop(prompt: string, listName?: string): Promise<GeneratedBackdropResult> {
    return postAiJson<GeneratedBackdropResult>('generate-backdrop', {
      prompt,
      listName,
    });
  },

  analyzeShowDebrief(logs: TimerRunLogEntry[]): Promise<ShowDebriefResult> {
    return postAiJson<ShowDebriefResult>('debrief', { logs });
  },
};
