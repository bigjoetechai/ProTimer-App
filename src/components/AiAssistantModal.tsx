/**
 * AI Assistant Modal:
 * 1. Run-of-Show Generator — converts pasted event schedules / notes into structured Cue Lists.
 * 2. Live Schedule Recovery — calculates per-cue trims to hit a hard-stop clock time.
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  X,
  CalendarClock,
  ListPlus,
  Check,
  Loader2,
  Trash2,
  ArrowRight,
  Lock,
  Unlock,
  RotateCcw,
} from 'lucide-react';
import { TimerItem, TimerList } from '../types';
import { TemplateLoadMode } from '../services/listTemplatesService';
import {
  aiService,
  GeneratedCueDraft,
  GeneratedRundownResult,
  RecoveryAdjustmentItem,
  ScheduleRecoveryResult,
} from '../services/aiService';
import { formatSeconds } from '../utilities/timeFormatters';
import { useTheme } from '../hooks';

export type AiAssistantTab = 'rundown' | 'recovery';

interface AiAssistantModalProps {
  isOpen: boolean;
  initialTab?: AiAssistantTab;
  activeList: TimerList;
  timers: TimerItem[];
  activeTimerId: string | null;
  cuedTimerId: string | null;
  onClose: () => void;
  onImportRundown: (
    cues: GeneratedCueDraft[],
    options: { listName: string; mode: TemplateLoadMode }
  ) => void;
  onApplyRecovery: (
    adjustments: Array<{ timerId: string; suggestedDurationSeconds: number }>
  ) => void;
}

function getDefaultHardStopInput(totalRemainingSeconds: number): string {
  const now = new Date();
  const offsetSec = Math.max(900, Math.round(totalRemainingSeconds * 0.85));
  const target = new Date(now.getTime() + offsetSec * 1000);
  const hh = String(target.getHours()).padStart(2, '0');
  const mm = String(target.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function computeWindowUntilClockTime(timeHm: string): number {
  const parts = timeHm.split(':').map((n) => parseInt(n, 10));
  if (parts.length < 2 || isNaN(parts[0]) || isNaN(parts[1])) return 0;
  const now = new Date();
  const target = new Date(now);
  target.setHours(parts[0], parts[1], 0, 0);
  if (target.getTime() <= now.getTime()) {
    target.setDate(target.getDate() + 1);
  }
  return Math.max(0, Math.round((target.getTime() - now.getTime()) / 1000));
}

function formatClockTarget(secondsFromNow: number): string {
  const target = new Date(Date.now() + Math.max(0, secondsFromNow) * 1000);
  return `${String(target.getHours()).padStart(2, '0')}:${String(target.getMinutes()).padStart(2, '0')}`;
}

export const AiAssistantModal: React.FC<AiAssistantModalProps> = ({
  isOpen,
  initialTab = 'rundown',
  activeList,
  timers,
  activeTimerId,
  cuedTimerId,
  onClose,
  onImportRundown,
  onApplyRecovery,
}) => {
  const { isDark } = useTheme();
  const [activeTab, setActiveTab] = useState<AiAssistantTab>(initialTab);

  // Tab 1: Run-of-Show Generator state
  const [agendaPrompt, setAgendaPrompt] = useState('');
  const [eventStartTime, setEventStartTime] = useState('09:00');
  const [generatedRundown, setGeneratedRundown] = useState<GeneratedRundownResult | null>(null);
  const [customListName, setCustomListName] = useState('');
  const [isGeneratingRundown, setIsGeneratingRundown] = useState(false);
  const [rundownError, setRundownError] = useState<string | null>(null);

  // Tab 2: Schedule Recovery state
  const [lockedIds, setLockedIds] = useState<Set<string>>(new Set());
  const [hardStopTime, setHardStopTime] = useState('12:00');
  const [recoveryResult, setRecoveryResult] = useState<ScheduleRecoveryResult | null>(null);
  const [selectedAdjustments, setSelectedAdjustments] = useState<Set<string>>(new Set());
  const [isRecovering, setIsRecovering] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);

  const remainingCues = useMemo(() => {
    const playable = timers.filter(
      (t) => t.type !== 'spacer' && t.type !== 'empty' && t.type !== 'digital_clock'
    );
    const startRefId = activeTimerId || cuedTimerId;
    if (!startRefId) return playable;
    const idx = playable.findIndex((t) => t.id === startRefId);
    return idx >= 0 ? playable.slice(idx) : playable;
  }, [timers, activeTimerId, cuedTimerId]);

  const totalRemainingSeconds = useMemo(() => {
    return remainingCues.reduce((sum, cue) => {
      const rem =
        cue.status === 'running' || cue.status === 'paused'
          ? Math.max(0, Math.round(cue.remainingSeconds))
          : cue.status === 'overtime'
          ? 0
          : Math.max(0, Math.round(cue.durationSeconds));
      return sum + rem;
    }, 0);
  }, [remainingCues]);

  useEffect(() => {
    if (!isOpen) return;
    setActiveTab(initialTab);
    setRundownError(null);
    setRecoveryError(null);
    setRecoveryResult(null);
    setHardStopTime(getDefaultHardStopInput(totalRemainingSeconds));
  }, [isOpen, initialTab]);

  if (!isOpen) return null;

  const windowSeconds = computeWindowUntilClockTime(hardStopTime);
  const varianceSeconds = totalRemainingSeconds - windowSeconds;
  const projectedFinishClock = formatClockTarget(totalRemainingSeconds);

  const handleGenerateRundown = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!agendaPrompt.trim()) {
      setRundownError('Paste an event schedule or describe the cues first.');
      return;
    }
    setIsGeneratingRundown(true);
    setRundownError(null);
    try {
      const res = await aiService.generateRundown(agendaPrompt, eventStartTime);
      setGeneratedRundown(res);
      setCustomListName(res.listName || 'AI Rundown');
    } catch (err) {
      setRundownError(err instanceof Error ? err.message : 'Could not generate cue list.');
    } finally {
      setIsGeneratingRundown(false);
    }
  };

  const handleUpdateDraftCueDuration = (index: number, minutesDelta: number) => {
    if (!generatedRundown) return;
    const next = [...generatedRundown.cues];
    const cue = next[index];
    if (!cue) return;
    next[index] = {
      ...cue,
      durationSeconds: Math.max(15, cue.durationSeconds + minutesDelta * 60),
    };
    setGeneratedRundown({ ...generatedRundown, cues: next });
  };

  const handleRemoveDraftCue = (index: number) => {
    if (!generatedRundown) return;
    const next = generatedRundown.cues.filter((_, i) => i !== index);
    setGeneratedRundown({ ...generatedRundown, cues: next });
  };

  const handleImportDraft = (mode: TemplateLoadMode) => {
    if (!generatedRundown || generatedRundown.cues.length === 0) return;
    onImportRundown(generatedRundown.cues, {
      listName: customListName.trim() || generatedRundown.listName || 'AI Rundown',
      mode,
    });
    onClose();
  };

  const handleAnalyzeRecovery = async () => {
    if (remainingCues.length === 0) {
      setRecoveryError('Add at least one countdown cue to the active list first.');
      return;
    }
    if (windowSeconds <= 0) {
      setRecoveryError('Pick a valid hard-stop clock time.');
      return;
    }
    setIsRecovering(true);
    setRecoveryError(null);
    try {
      const now = new Date();
      const currentWallTime = `${String(now.getHours()).padStart(2, '0')}:${String(
        now.getMinutes()
      ).padStart(2, '0')}`;
      const res = await aiService.recoverSchedule({
        targetHardStopTime: hardStopTime,
        currentWallTime,
        remainingWindowSeconds: windowSeconds,
        cues: remainingCues.map((c) => ({
          id: c.id,
          name: c.name,
          currentDurationSeconds: Math.round(c.durationSeconds),
          remainingSeconds:
            c.status === 'running' || c.status === 'paused'
              ? Math.max(0, Math.round(c.remainingSeconds))
              : Math.round(c.durationSeconds),
          elapsedSeconds: Math.max(0, Math.round(c.elapsedSeconds || 0)),
          isActiveOrRunning: c.id === activeTimerId,
          isEssential: lockedIds.has(c.id),
        })),
      });
      setRecoveryResult(res);
      const changedIds = new Set(
        res.adjustments
          .filter((a) => a.suggestedDurationSeconds !== a.currentDurationSeconds)
          .map((a) => a.timerId)
      );
      setSelectedAdjustments(changedIds);
    } catch (err) {
      setRecoveryError(err instanceof Error ? err.message : 'Schedule recovery failed.');
    } finally {
      setIsRecovering(false);
    }
  };

  const handleApplyRecovery = () => {
    if (!recoveryResult) return;
    const toApply = recoveryResult.adjustments
      .filter((a) => selectedAdjustments.has(a.timerId))
      .map((a) => ({
        timerId: a.timerId,
        suggestedDurationSeconds: a.suggestedDurationSeconds,
      }));
    if (toApply.length === 0) return;
    onApplyRecovery(toApply);
    onClose();
  };

  const toggleLockCue = (id: string) => {
    setLockedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAdjustmentCheck = (id: string) => {
    setSelectedAdjustments((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const draftTotalSec = generatedRundown
    ? generatedRundown.cues.reduce((sum, c) => sum + (c.durationSeconds || 0), 0)
    : 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4 select-none"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`glass-card w-full max-w-3xl max-h-[88vh] rounded-[28px] overflow-hidden flex flex-col animate-in fade-in zoom-in-95 duration-150 ${
          isDark ? 'text-neutral-100' : 'text-slate-800'
        }`}
      >
        {/* Header */}
        <div
          className={`flex items-center justify-between px-6 py-4 border-b shrink-0 ${
            isDark ? 'border-white/[0.08] bg-white/[0.03]' : 'border-slate-200 bg-white/50'
          }`}
        >
          <div className="flex items-center gap-3">
            <h3 className="text-base font-semibold tracking-tight">
              Showrunner Planning Tools
            </h3>
            <span className={`text-xs ${isDark ? 'text-neutral-400' : 'text-slate-500'}`}>
              {activeList.name}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <div
              className={`flex items-center gap-1 p-1 rounded-lg ${
                isDark ? 'bg-black/35' : 'bg-slate-200/70'
              }`}
            >
              <button
                type="button"
                onClick={() => setActiveTab('rundown')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer flex items-center gap-1.5 ${
                  activeTab === 'rundown'
                    ? isDark
                      ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-400/35'
                      : 'bg-white text-slate-900 shadow-xs'
                    : isDark
                    ? 'text-neutral-400 hover:text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <ListPlus className="w-3.5 h-3.5" />
                <span>Run-of-Show Generator</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('recovery')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer flex items-center gap-1.5 ${
                  activeTab === 'recovery'
                    ? isDark
                      ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-400/35'
                      : 'bg-white text-slate-900 shadow-xs'
                    : isDark
                    ? 'text-neutral-400 hover:text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <CalendarClock className="w-3.5 h-3.5" />
                <span>Schedule Recovery</span>
              </button>
            </div>

            <button
              type="button"
              onClick={onClose}
              className="glass-btn glass-btn-subtle w-8 h-8 rounded-full flex items-center justify-center cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {activeTab === 'rundown' && (
            <>
              <form onSubmit={handleGenerateRundown} className="space-y-4">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <div>
                    <label className="block text-sm font-medium">
                      Event Agenda or Production Notes
                    </label>
                    <p className={`text-xs mt-0.5 ${isDark ? 'text-neutral-400' : 'text-slate-500'}`}>
                      Paste an agenda, conference schedule, or rough timing notes to build ready-to-run countdown cues.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      setAgendaPrompt(
                        '09:00 Doors & Walk-In Music (15m)\n09:15 Opening Welcome (5m)\n09:20 Keynote: Future of Live Broadcast (35m)\n09:55 Fireside Chat + Q&A (25m)\n10:20 Coffee Break (15m)\n10:35 Product Demo & Panel (30m)\n11:05 Closing Remarks (5m)'
                      )
                    }
                    className="glass-btn glass-btn-subtle px-3 py-1.5 rounded-lg text-xs cursor-pointer whitespace-nowrap shrink-0"
                  >
                    Fill Sample Agenda
                  </button>
                </div>

                <textarea
                  value={agendaPrompt}
                  onChange={(e) => setAgendaPrompt(e.target.value)}
                  rows={5}
                  placeholder="Example: 10:00 Welcome 5m, 10:05 Worship Set 20m, 10:25 Keynote Speaker 35m (5m & 1m alerts), 11:00 Q&A 15m..."
                  className="glass-input w-full px-3.5 py-2.5 rounded-xl text-xs leading-relaxed focus:outline-hidden resize-y"
                />

                <div className="flex items-end justify-between gap-3 flex-wrap">
                  <div className="flex items-center gap-3">
                    <div>
                      <label className={`block text-xs mb-1 ${isDark ? 'text-neutral-400' : 'text-slate-600'}`}>
                        Event Start Time
                      </label>
                      <input
                        type="time"
                        value={eventStartTime}
                        onChange={(e) => setEventStartTime(e.target.value)}
                        className="glass-input px-3 py-1.5 rounded-lg text-xs font-mono tabular-nums"
                      />
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={isGeneratingRundown}
                    className="glass-btn glass-btn-cyan-active px-4 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    {isGeneratingRundown ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>Building Cue List...</span>
                      </>
                    ) : (
                      <span>Generate Cue List</span>
                    )}
                  </button>
                </div>
              </form>

              {rundownError && (
                <div className="text-xs text-red-400 bg-red-950/30 border border-red-800/40 rounded-xl px-4 py-2.5">
                  {rundownError}
                </div>
              )}

              {generatedRundown && (
                <div
                  className={`border-t pt-5 space-y-4 ${
                    isDark ? 'border-white/[0.08]' : 'border-slate-200'
                  }`}
                >
                  <div className="flex items-center justify-between gap-4 flex-wrap">
                    <div className="flex-1 min-w-[200px]">
                      <label className={`block text-xs mb-1 ${isDark ? 'text-neutral-400' : 'text-slate-600'}`}>
                        Cue List Title
                      </label>
                      <input
                        type="text"
                        value={customListName}
                        onChange={(e) => setCustomListName(e.target.value)}
                        className="glass-input w-full max-w-xs px-3 py-1.5 rounded-lg text-xs font-medium"
                      />
                    </div>
                    <div className={`text-xs font-mono tabular-nums ${isDark ? 'text-neutral-400' : 'text-slate-500'}`}>
                      {generatedRundown.cues.length} cues · Total {formatSeconds(draftTotalSec, true)}
                    </div>
                  </div>

                  {generatedRundown.summary && (
                    <p className={`text-xs ${isDark ? 'text-neutral-300' : 'text-slate-600'}`}>
                      {generatedRundown.summary}
                    </p>
                  )}

                  <div
                    className={`rounded-xl border overflow-hidden ${
                      isDark ? 'border-white/[0.08]' : 'border-slate-200'
                    }`}
                  >
                    <table className="w-full text-left border-collapse text-xs">
                      <thead
                        className={`text-[11px] font-medium border-b ${
                          isDark
                            ? 'bg-white/[0.03] text-neutral-400 border-white/[0.08]'
                            : 'bg-slate-100 text-slate-600 border-slate-200'
                        }`}
                      >
                        <tr>
                          <th className="py-2 px-3 w-8">#</th>
                          <th className="py-2 px-3">Cue Name</th>
                          <th className="py-2 px-3 w-28">Duration</th>
                          <th className="py-2 px-3 w-24">Start</th>
                          <th className="py-2 px-3 w-24">End Action</th>
                          <th className="py-2 px-3 w-24">Alerts</th>
                          <th className="py-2 px-2 w-10 text-right"></th>
                        </tr>
                      </thead>
                      <tbody className={`divide-y ${isDark ? 'divide-white/[0.06]' : 'divide-slate-200'}`}>
                        {generatedRundown.cues.map((cue, idx) => (
                          <tr
                            key={`${cue.name}-${idx}`}
                            className={isDark ? 'hover:bg-white/[0.02]' : 'hover:bg-slate-50'}
                          >
                            <td className="py-2 px-3 font-mono tabular-nums opacity-60">{idx + 1}</td>
                            <td className="py-2 px-3">
                              <div className="font-medium">{cue.name}</div>
                              {cue.notes && (
                                <div className={`text-[11px] truncate max-w-xs ${isDark ? 'text-neutral-500' : 'text-slate-500'}`}>
                                  {cue.notes}
                                </div>
                              )}
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums">
                              <div className="flex items-center gap-1.5">
                                <span>{formatSeconds(cue.durationSeconds, true)}</span>
                                <button
                                  type="button"
                                  onClick={() => handleUpdateDraftCueDuration(idx, -1)}
                                  className="opacity-60 hover:opacity-100 px-1 cursor-pointer"
                                  title="Subtract 1 minute"
                                >
                                  -
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleUpdateDraftCueDuration(idx, 1)}
                                  className="opacity-60 hover:opacity-100 px-1 cursor-pointer"
                                  title="Add 1 minute"
                                >
                                  +
                                </button>
                              </div>
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums text-[11px] opacity-80">
                              {cue.scheduledStartTime || '--:--'}
                            </td>
                            <td className="py-2 px-3 capitalize text-[11px]">
                              {cue.endAction.replace('_', ' ')}
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums text-[11px] opacity-80">
                              {cue.warningSeconds > 0
                                ? `${Math.round(cue.warningSeconds / 60)}m / ${cue.dangerSeconds}s`
                                : 'None'}
                            </td>
                            <td className="py-2 px-2 text-right">
                              <button
                                type="button"
                                onClick={() => handleRemoveDraftCue(idx)}
                                className="p-1 opacity-55 hover:opacity-100 hover:text-red-400 cursor-pointer"
                                title="Remove cue"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <div className="flex items-center justify-end gap-2 pt-1 flex-wrap">
                    <button
                      type="button"
                      onClick={() => handleImportDraft('append')}
                      className="glass-btn glass-btn-subtle px-3.5 py-2 rounded-lg text-xs font-medium cursor-pointer whitespace-nowrap shrink-0"
                    >
                      Append to {activeList.name}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleImportDraft('replace')}
                      className="glass-btn glass-btn-subtle px-3.5 py-2 rounded-lg text-xs font-medium cursor-pointer whitespace-nowrap shrink-0"
                    >
                      Replace {activeList.name}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleImportDraft('new_tab')}
                      className="glass-btn glass-btn-emerald-active px-4 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>Create New Cue List Tab</span>
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {activeTab === 'recovery' && (
            <>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="glass-subcard p-3.5 rounded-xl">
                  <div className={`text-xs ${isDark ? 'text-neutral-400' : 'text-slate-500'}`}>
                    Remaining Show Runtime
                  </div>
                  <div className="text-lg font-mono font-semibold tabular-nums mt-1">
                    {formatSeconds(totalRemainingSeconds, true)}
                  </div>
                  <div className={`text-[11px] mt-0.5 ${isDark ? 'text-neutral-400' : 'text-slate-500'}`}>
                    {remainingCues.length} remaining · Est. finish {projectedFinishClock}
                  </div>
                </div>

                <div className="glass-subcard p-3.5 rounded-xl">
                  <label className={`block text-xs ${isDark ? 'text-neutral-400' : 'text-slate-500'}`}>
                    Target Hard-Stop Clock
                  </label>
                  <div className="mt-1.5 flex items-center gap-2">
                    <input
                      type="time"
                      value={hardStopTime}
                      onChange={(e) => {
                        setHardStopTime(e.target.value);
                        setRecoveryResult(null);
                      }}
                      className="glass-input px-3 py-1.5 rounded-lg text-sm font-mono font-semibold tabular-nums"
                    />
                  </div>
                  <div className={`text-[11px] mt-1 font-mono tabular-nums ${isDark ? 'text-neutral-400' : 'text-slate-500'}`}>
                    Window left: {formatSeconds(windowSeconds, true)}
                  </div>
                </div>

                <div className="glass-subcard p-3.5 rounded-xl flex flex-col justify-between">
                  <div className={`text-xs ${isDark ? 'text-neutral-400' : 'text-slate-500'}`}>
                    Schedule Status
                  </div>
                  <div
                    className={`text-lg font-mono font-semibold tabular-nums mt-1 ${
                      varianceSeconds > 30
                        ? 'text-amber-400'
                        : varianceSeconds < -30
                        ? 'text-emerald-400'
                        : 'text-cyan-400'
                    }`}
                  >
                    {varianceSeconds > 0
                      ? `+${formatSeconds(varianceSeconds, true)} Over`
                      : varianceSeconds < 0
                      ? `${formatSeconds(Math.abs(varianceSeconds), true)} Buffer`
                      : 'On Schedule'}
                  </div>
                  <button
                    type="button"
                    onClick={handleAnalyzeRecovery}
                    disabled={isRecovering || remainingCues.length === 0}
                    className="glass-btn glass-btn-cyan-active mt-2 px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    {isRecovering ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>Calculating Plan...</span>
                      </>
                    ) : (
                      <span>Calculate Recovery Plan</span>
                    )}
                  </button>
                </div>
              </div>

              {recoveryError && (
                <div className="text-xs text-red-400 bg-red-950/30 border border-red-800/40 rounded-xl px-4 py-2.5">
                  {recoveryError}
                </div>
              )}

              {/* Lock cues that should be protected */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium">
                    Remaining Cues (lock cues you want to protect from trimming)
                  </span>
                </div>
                <div
                  className={`rounded-xl border divide-y max-h-48 overflow-y-auto ${
                    isDark
                      ? 'border-white/[0.08] divide-white/[0.06]'
                      : 'border-slate-200 divide-slate-200'
                  }`}
                >
                  {remainingCues.map((cue) => {
                    const isLocked = lockedIds.has(cue.id);
                    const isLive = cue.id === activeTimerId;
                    return (
                      <div
                        key={cue.id}
                        className="px-3.5 py-2 flex items-center justify-between gap-3 text-xs"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-medium truncate">{cue.name}</span>
                          {isLive && (
                            <span className="text-[11px] text-amber-400">Running now</span>
                          )}
                        </div>
                        <div className="flex items-center gap-3 shrink-0">
                          <span className="font-mono tabular-nums opacity-80">
                            {formatSeconds(cue.durationSeconds, true)}
                          </span>
                          <button
                            type="button"
                            onClick={() => toggleLockCue(cue.id)}
                            className={`glass-btn glass-btn-subtle px-2.5 py-1 rounded-md text-[11px] flex items-center gap-1 cursor-pointer ${
                              isLocked ? 'glass-btn-amber-active' : ''
                            }`}
                          >
                            {isLocked ? (
                              <>
                                <Lock className="w-3 h-3" />
                                <span>Protected</span>
                              </>
                            ) : (
                              <>
                                <Unlock className="w-3 h-3" />
                                <span>Flexible</span>
                              </>
                            )}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                  {remainingCues.length === 0 && (
                    <div className="p-4 text-center text-xs opacity-60">
                      No playable countdown cues in {activeList.name}.
                    </div>
                  )}
                </div>
              </div>

              {recoveryResult && (
                <div
                  className={`border-t pt-4 space-y-3 ${
                    isDark ? 'border-white/[0.08]' : 'border-slate-200'
                  }`}
                >
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <p className={`text-xs ${isDark ? 'text-neutral-200' : 'text-slate-700'}`}>
                      {recoveryResult.summary}
                    </p>
                    <button
                      type="button"
                      onClick={() => setRecoveryResult(null)}
                      className="text-xs opacity-65 hover:opacity-100 flex items-center gap-1 cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>Clear</span>
                    </button>
                  </div>

                  <div
                    className={`rounded-xl border divide-y ${
                      isDark
                        ? 'border-white/[0.08] divide-white/[0.06]'
                        : 'border-slate-200 divide-slate-200'
                    }`}
                  >
                    {recoveryResult.adjustments.map((adj: RecoveryAdjustmentItem) => {
                      const isChecked = selectedAdjustments.has(adj.timerId);
                      const hasDelta = adj.deltaSeconds !== 0;
                      return (
                        <label
                          key={adj.timerId}
                          className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs cursor-pointer"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <input
                              type="checkbox"
                              checked={isChecked}
                              disabled={!hasDelta}
                              onChange={() => toggleAdjustmentCheck(adj.timerId)}
                              className="rounded border-neutral-500 text-cyan-500"
                            />
                            <div className="min-w-0">
                              <div className="font-medium truncate">{adj.timerName}</div>
                              <div className={`text-[11px] truncate ${isDark ? 'text-neutral-400' : 'text-slate-500'}`}>
                                {adj.reason}
                              </div>
                            </div>
                          </div>

                          <div className="flex items-center gap-2 font-mono tabular-nums shrink-0">
                            <span className="opacity-65">
                              {formatSeconds(adj.currentDurationSeconds, true)}
                            </span>
                            <ArrowRight className="w-3 h-3 opacity-50" />
                            <span className="font-semibold">
                              {formatSeconds(adj.suggestedDurationSeconds, true)}
                            </span>
                            {hasDelta && (
                              <span
                                className={`text-[11px] font-semibold ${
                                  adj.deltaSeconds < 0 ? 'text-amber-400' : 'text-emerald-400'
                                }`}
                              >
                                ({adj.deltaSeconds > 0 ? '+' : '-'}
                                {formatSeconds(Math.abs(adj.deltaSeconds), false)})
                              </span>
                            )}
                          </div>
                        </label>
                      );
                    })}
                  </div>

                  <div className="flex justify-end pt-1">
                    <button
                      type="button"
                      onClick={handleApplyRecovery}
                      disabled={selectedAdjustments.size === 0}
                      className="glass-btn glass-btn-emerald-active px-4 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>Apply Selected Adjustments ({selectedAdjustments.size})</span>
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
