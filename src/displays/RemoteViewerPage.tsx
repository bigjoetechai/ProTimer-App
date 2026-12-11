/**
 * Worldwide Real-Time Remote Timer & Schedule Viewer (`/?live=<roomId>`).
 *
 * Anyone anywhere in the world can open a generated ProTimer live link on desktop,
 * tablet, or mobile (no login required) to watch:
 * - Drift-free real-time countdown / count-up / stopwatch / clock display
 * - Live alerts (Alert 1 warning, Alert 2 danger/flash), overtime, blackout, and stage messages
 * - Complete synchronized schedule / cue list with live active cue highlighting, search, and projected finish time
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Maximize2,
  Minimize2,
  Search,
  RefreshCw,
  Sun,
  Moon,
  Clock,
  WifiOff,
  Radio,
  MessageSquare,
} from 'lucide-react';
import {
  cloudLiveService,
  computeLiveDisplaySeconds,
  LiveCueDoc,
  LiveRoomDoc,
} from '../services/cloudLiveService';
import { formatSeconds } from '../utilities/timeFormatters';

interface RemoteViewerPageProps {
  roomId: string;
}

type ViewerLayout = 'split' | 'timer' | 'schedule';

function formatWallClock(date: Date): string {
  const h = String(date.getHours()).padStart(2, '0');
  const m = String(date.getMinutes()).padStart(2, '0');
  const s = String(date.getSeconds()).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function formatProjectedTime(remainingTotalSec: number, now: Date): string {
  const target = new Date(now.getTime() + Math.max(0, remainingTotalSec) * 1000);
  return formatWallClock(target).slice(0, 5);
}

function formatCueType(type: string): string {
  switch (type) {
    case 'count_up':
      return 'Count Up';
    case 'stopwatch':
      return 'Stopwatch';
    case 'digital_clock':
      return 'Clock';
    case 'meeting_timer':
      return 'Meeting';
    case 'empty':
      return 'Section';
    case 'spacer':
      return 'Break';
    default:
      return 'Countdown';
  }
}

export const RemoteViewerPage: React.FC<RemoteViewerPageProps> = ({ roomId }) => {
  const [room, setRoom] = useState<LiveRoomDoc | null>(null);
  const [cues, setCues] = useState<LiveCueDoc[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorState, setErrorState] = useState<{
    code: 'not-found-or-ended' | 'network' | 'unknown';
    message: string;
  } | null>(null);
  const [retryCounter, setRetryCounter] = useState(0);

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [clockOffsetMs, setClockOffsetMs] = useState<number>(0);
  const [layout, setLayout] = useState<ViewerLayout>('split');
  const [searchQuery, setSearchQuery] = useState('');
  const [isDark, setIsDark] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const activeCueRowRef = useRef<HTMLTableRowElement | null>(null);

  // Subscribe to real-time Cloud Run SSE updates for this room & its schedule cues
  useEffect(() => {
    setLoading(true);
    setErrorState(null);

    const unsubscribe = cloudLiveService.subscribeToLiveRoom(roomId, {
      onRoom: (nextRoom, meta) => {
        setRoom(nextRoom);
        setLoading(false);
        if (meta && typeof meta.clockOffsetMs === 'number') {
          setClockOffsetMs(meta.clockOffsetMs);
        }
        if (nextRoom && nextRoom.isLive) {
          setErrorState(null);
        }
      },
      onCues: (nextCues) => {
        setCues(nextCues);
      },
      onError: (code, message) => {
        setLoading(false);
        setErrorState({ code, message });
      },
    });

    return () => unsubscribe();
  }, [roomId, retryCounter]);

  // Smooth 10Hz local clock tick for drift-free remote countdown & wall clock
  useEffect(() => {
    const interval = window.setInterval(() => {
      setNowMs(Date.now());
    }, 100);
    return () => window.clearInterval(interval);
  }, []);

  // Track browser fullscreen state
  useEffect(() => {
    const handleFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, []);

  // Auto-scroll active cue into view when operator advances to a new cue
  useEffect(() => {
    if (activeCueRowRef.current) {
      activeCueRowRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [room?.activeTimerId]);

  const toggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // Browser blocked fullscreen request
    }
  };

  const computed = useMemo(() => {
    if (!room) return null;
    return computeLiveDisplaySeconds(room, nowMs + clockOffsetMs);
  }, [room, nowMs, clockOffsetMs]);

  const nowDate = useMemo(() => new Date(nowMs), [nowMs]);
  const wallClockStr = formatWallClock(nowDate);

  const scheduleStats = useMemo(() => {
    if (cues.length === 0) {
      return { totalCues: 0, completedCount: 0, remainingTotalSeconds: 0 };
    }
    const activeIndex = room?.activeTimerId
      ? cues.findIndex((c) => c.cueId === room.activeTimerId)
      : -1;

    let completedCount = 0;
    let remainingTotalSeconds = 0;

    cues.forEach((cue, idx) => {
      if (cue.status === 'completed' || (activeIndex >= 0 && idx < activeIndex)) {
        completedCount += 1;
      } else if (idx === activeIndex && computed) {
        remainingTotalSeconds += Math.max(0, computed.remainingSeconds);
      } else {
        remainingTotalSeconds += Math.max(0, cue.durationSeconds || 0);
      }
    });

    return { totalCues: cues.length, completedCount, remainingTotalSeconds };
  }, [cues, room?.activeTimerId, computed]);

  const filteredCues = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return cues;
    return cues.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        (c.notes && c.notes.toLowerCase().includes(q)) ||
        formatCueType(c.type).toLowerCase().includes(q)
    );
  }, [cues, searchQuery]);

  const showSchedulePanel = Boolean(room?.showSchedule);
  const effectiveLayout: ViewerLayout = showSchedulePanel ? layout : 'timer';

  // Visual theme tokens (60-30-10 neutral canvas + crisp semantic broadcast states)
  const bgCanvas = isDark ? 'bg-[#0b0d12] text-slate-100' : 'bg-[#f4f6f9] text-slate-900';
  const surfaceBg = isDark ? 'bg-[#121620] border-white/[0.08]' : 'bg-white border-slate-200';
  const mutedText = isDark ? 'text-slate-400' : 'text-slate-500';
  const hairline = isDark ? 'border-white/[0.08]' : 'border-slate-200';

  // Determine timer color based on real semantic broadcast state
  const timerDigitColor = (() => {
    if (!room || !computed) return isDark ? '#f8fafc' : '#0f172a';
    if (computed.isOvertime || computed.alertLevel === 'alert2') {
      return computed.alertColor || '#ef4444';
    }
    if (computed.alertLevel === 'alert1') {
      return computed.alertColor || '#f59e0b';
    }
    if (room.status === 'paused') {
      return '#f59e0b';
    }
    return isDark ? '#f8fafc' : '#0f172a';
  })();

  const formattedMainDisplay = (() => {
    if (!room || !computed) return '00:00:00';
    if (room.isClockMode || room.activeTimerType === 'digital_clock') {
      return wallClockStr;
    }
    return formatSeconds(computed.displaySeconds, true, computed.isOvertime);
  })();

  const statusText = (() => {
    if (!room) return 'Connecting';
    if (!room.isLive) return 'Paused by Operator';
    if (room.isBlackout) return 'Blackout';
    if (computed?.isOvertime) return 'Overtime';
    switch (room.status) {
      case 'running':
        return 'Running';
      case 'paused':
        return 'Paused';
      case 'cued':
        return 'Cued';
      case 'completed':
        return 'Completed';
      default:
        return 'Ready';
    }
  })();

  // Loading Skeleton
  if (loading) {
    return (
      <div className={`min-h-screen w-full flex flex-col ${bgCanvas}`}>
        <header className={`h-14 px-6 border-b flex items-center justify-between gap-8 ${surfaceBg}`}>
          <div className="h-5 w-36 rounded bg-white/10 animate-pulse" />
          <div className="h-5 w-44 rounded bg-white/10 animate-pulse" />
        </header>
        <main className="flex-1 max-w-[1440px] w-full mx-auto p-6 grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
          <div className={`lg:col-span-7 rounded-2xl border p-8 flex flex-col items-center justify-center gap-4 ${surfaceBg}`}>
            <div className="h-6 w-48 rounded bg-white/10 animate-pulse" />
            <div className="h-24 w-80 max-w-full rounded-xl bg-white/10 animate-pulse" />
            <div className="h-2 w-full max-w-md rounded bg-white/10 animate-pulse" />
          </div>
          <div className={`lg:col-span-5 rounded-2xl border p-5 space-y-3 ${surfaceBg}`}>
            <div className="h-5 w-32 rounded bg-white/10 animate-pulse" />
            {[1, 2, 3, 4, 5].map((n) => (
              <div key={n} className="h-10 w-full rounded bg-white/[0.06] animate-pulse" />
            ))}
          </div>
        </main>
      </div>
    );
  }

  // Unavailable / Ended State
  if (errorState || !room || !room.isLive) {
    return (
      <div className={`min-h-screen w-full flex flex-col ${bgCanvas}`}>
        <header className={`h-14 px-6 border-b flex items-center justify-between gap-8 ${surfaceBg}`}>
          <span className="text-base font-bold tracking-tight whitespace-nowrap shrink-0">
            ProTimer
          </span>
          <div className="flex items-center gap-3 shrink-0">
            <span className={`text-xs font-mono tabular-nums ${mutedText}`}>{wallClockStr}</span>
          </div>
        </header>
        <main className="flex-1 flex items-center justify-center p-6">
          <div className={`max-w-md w-full rounded-2xl border p-8 text-center space-y-4 ${surfaceBg}`}>
            <div className="w-12 h-12 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-amber-400 flex items-center justify-center mx-auto">
              <WifiOff className="w-6 h-6" />
            </div>
            <h1 className="text-lg font-semibold">
              {errorState?.code === 'network' ? 'Connection Interrupted' : 'Live Broadcast Offline'}
            </h1>
            <p className={`text-sm leading-relaxed ${mutedText}`}>
              {errorState?.message ||
                'The operator has paused or ended this live timer link. Keep this page open or refresh once the broadcast resumes.'}
            </p>
            <button
              type="button"
              onClick={() => setRetryCounter((c) => c + 1)}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold transition-colors cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Reconnect</span>
            </button>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className={`min-h-screen w-full flex flex-col ${bgCanvas} transition-colors duration-150`}>
      {/* Single-row 3-zone Top Bar */}
      <header className={`h-14 px-4 sm:px-6 border-b flex items-center justify-between gap-4 sm:gap-8 shrink-0 ${surfaceBg}`}>
        {/* Zone 1: Brand Wordmark */}
        <div className="flex items-center gap-3 min-w-0">
          <span className="text-base font-bold tracking-tight whitespace-nowrap shrink-0">
            ProTimer
          </span>
          <span aria-hidden="true" className={`hidden sm:inline ${mutedText}`}>/</span>
          <span className={`hidden sm:inline text-sm font-medium truncate ${mutedText}`}>
            {room.title}
          </span>
        </div>

        {/* Zone 2: View Switcher (when schedule is enabled) */}
        {showSchedulePanel && (
          <nav
            aria-label="Viewer layout"
            className={`flex items-center gap-1 p-1 rounded-lg border ${hairline} ${
              isDark ? 'bg-black/30' : 'bg-slate-100'
            }`}
          >
            {(['split', 'timer', 'schedule'] as ViewerLayout[]).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => setLayout(mode)}
                className={`px-3 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                  effectiveLayout === mode
                    ? isDark
                      ? 'bg-slate-800 text-white'
                      : 'bg-white text-slate-900 shadow-xs'
                    : isDark
                    ? 'text-slate-400 hover:text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {mode === 'split' ? 'Split' : mode === 'timer' ? 'Timer' : 'Schedule'}
              </button>
            ))}
          </nav>
        )}

        {/* Zone 3: Clock & Display Controls */}
        <div className="flex items-center gap-2 sm:gap-3 shrink-0">
          <span className={`hidden md:inline-flex items-center gap-1.5 text-xs font-mono tabular-nums ${mutedText}`}>
            <Clock className="w-3.5 h-3.5" />
            <span>{wallClockStr}</span>
          </span>
          <button
            type="button"
            onClick={() => setIsDark((d) => !d)}
            title={isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
            className={`p-2 rounded-lg border transition-colors cursor-pointer ${hairline} ${
              isDark ? 'hover:bg-white/[0.06]' : 'hover:bg-slate-100'
            }`}
          >
            {isDark ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4 text-slate-600" />}
          </button>
          <button
            type="button"
            onClick={() => void toggleFullscreen()}
            title={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
            className={`px-3 py-1.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${hairline} ${
              isDark ? 'hover:bg-white/[0.06]' : 'hover:bg-slate-100'
            }`}
          >
            {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
            <span className="hidden sm:inline">{isFullscreen ? 'Exit' : 'Fullscreen'}</span>
          </button>
        </div>
      </header>

      {/* Main Content Area */}
      <main className="flex-1 max-w-[1440px] w-full mx-auto p-4 sm:p-6 flex flex-col gap-5 min-h-0">
        <div
          className={`flex-1 grid gap-5 min-h-0 items-stretch ${
            effectiveLayout === 'split'
              ? 'grid-cols-1 lg:grid-cols-12'
              : 'grid-cols-1'
          }`}
        >
          {/* LIVE TIMER PANEL */}
          {effectiveLayout !== 'schedule' && (
            <section
              aria-label="Live Timer"
              className={`${
                effectiveLayout === 'split' ? 'lg:col-span-7' : 'col-span-1'
              } rounded-2xl border flex flex-col justify-between overflow-hidden relative ${
                room.isBlackout
                  ? 'bg-black border-white/10 text-white'
                  : surfaceBg
              }`}
            >
              {/* Top Metadata Bar (Unboxed Typography) */}
              <div className={`px-6 py-4 border-b flex flex-wrap items-center justify-between gap-3 ${hairline}`}>
                <div className="flex items-center gap-2 text-xs">
                  <Radio className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  <span className="font-semibold text-emerald-400">Live</span>
                  <span aria-hidden="true" className={mutedText}>·</span>
                  <span className={mutedText}>{room.listName}</span>
                  <span aria-hidden="true" className={mutedText}>·</span>
                  <span className="font-medium">{statusText}</span>
                </div>
                {room.speed !== 100 && (
                  <span className={`text-xs font-mono tabular-nums ${mutedText}`}>
                    Speed {room.speed}%
                  </span>
                )}
              </div>

              {/* Center Stage Timer Readout */}
              <div className="flex-1 px-6 py-10 sm:py-14 flex flex-col items-center justify-center text-center gap-5">
                {room.isBlackout ? (
                  <div className="space-y-2">
                    <div className="text-sm font-medium text-neutral-500">Stage Display Blacked Out</div>
                  </div>
                ) : (
                  <>
                    <div className="space-y-1 max-w-2xl">
                      <h1
                        className="text-xl sm:text-2xl font-semibold tracking-tight"
                        style={{ textWrap: 'balance' }}
                      >
                        {room.isClockMode
                          ? 'Local Time'
                          : room.activeTimerName || room.cuedTimerName || room.title}
                      </h1>
                      <div className={`text-xs ${mutedText}`}>
                        {room.isClockMode
                          ? 'Wall Clock Mode'
                          : `${formatCueType(room.activeTimerType)} · Planned ${formatSeconds(room.durationSeconds, true)}`}
                      </div>
                    </div>

                    <div
                      className={`font-mono font-bold tabular-nums leading-none tracking-tight select-none ${
                        effectiveLayout === 'timer'
                          ? 'text-[clamp(4rem,16vw,13rem)]'
                          : 'text-[clamp(3.25rem,9vw,7.5rem)]'
                      } ${computed?.isFlash ? 'animate-pulse' : ''}`}
                      style={{ color: timerDigitColor }}
                    >
                      {formattedMainDisplay}
                    </div>

                    {/* Progress Bar */}
                    {!room.isClockMode && room.durationSeconds > 0 && (
                      <div className="w-full max-w-xl space-y-1.5">
                        <div className={`h-2 w-full rounded-full overflow-hidden ${isDark ? 'bg-white/[0.08]' : 'bg-slate-200'}`}>
                          <div
                            className="h-full rounded-full transition-[width] duration-150"
                            style={{
                              width: `${computed?.progressPercent ?? 0}%`,
                              backgroundColor:
                                computed?.isOvertime || computed?.alertLevel === 'alert2'
                                  ? '#ef4444'
                                  : computed?.alertLevel === 'alert1'
                                  ? '#f59e0b'
                                  : '#06b6d4',
                            }}
                          />
                        </div>
                        <div className={`flex items-center justify-between text-[11px] font-mono tabular-nums ${mutedText}`}>
                          <span>Elapsed {formatSeconds(computed?.elapsedSeconds ?? 0, true)}</span>
                          <span>{Math.round(computed?.progressPercent ?? 0)}%</span>
                        </div>
                      </div>
                    )}
                  </>
                )}

                {/* Live Stage Message Banner */}
                {room.messageVisible && room.messageText && (
                  <div
                    className={`w-full max-w-2xl mt-2 px-5 py-3.5 rounded-xl border text-center ${
                      room.messageFlash ? 'animate-pulse' : ''
                    } ${isDark ? 'bg-white/[0.05] border-white/15' : 'bg-slate-900 text-white border-slate-800'}`}
                  >
                    <div className="flex items-center justify-center gap-2 text-[11px] font-medium opacity-70 mb-1">
                      <MessageSquare className="w-3.5 h-3.5" />
                      <span>Stage Message</span>
                    </div>
                    <p
                      className="text-lg sm:text-xl font-semibold leading-snug break-words"
                      style={{ color: room.messageColor || undefined }}
                    >
                      {room.messageText}
                    </p>
                  </div>
                )}
              </div>

              {/* Footer: Up Next Readout */}
              <div className={`px-6 py-3.5 border-t flex flex-wrap items-center justify-between gap-3 text-xs ${hairline}`}>
                <div className="flex items-center gap-2 min-w-0">
                  <span className={mutedText}>Up Next</span>
                  <span aria-hidden="true" className={mutedText}>·</span>
                  <span className="font-medium truncate">
                    {room.cuedTimerName && room.cuedTimerId !== room.activeTimerId
                      ? room.cuedTimerName
                      : 'End of cue list'}
                  </span>
                </div>
                {showSchedulePanel && scheduleStats.totalCues > 0 && (
                  <div className={`font-mono tabular-nums ${mutedText}`}>
                    Est. Finish {formatProjectedTime(scheduleStats.remainingTotalSeconds, nowDate)}
                  </div>
                )}
              </div>
            </section>
          )}

          {/* LIVE SCHEDULE / CUE LIST PANEL */}
          {showSchedulePanel && effectiveLayout !== 'timer' && (
            <section
              aria-label="Live Schedule"
              className={`${
                effectiveLayout === 'split' ? 'lg:col-span-5' : 'col-span-1'
              } rounded-2xl border flex flex-col overflow-hidden min-h-[360px] ${surfaceBg}`}
            >
              {/* Schedule Header + Search */}
              <div className={`px-5 py-4 border-b space-y-3 ${hairline}`}>
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-semibold">Live Schedule</h2>
                    <div className={`text-xs font-mono tabular-nums ${mutedText}`}>
                      {scheduleStats.completedCount} / {scheduleStats.totalCues} completed ·{' '}
                      {formatSeconds(scheduleStats.remainingTotalSeconds, true)} remaining
                    </div>
                  </div>
                  <div className={`text-xs font-mono tabular-nums text-right ${mutedText}`}>
                    <div>Est. End</div>
                    <div className={isDark ? 'text-slate-200 font-semibold' : 'text-slate-900 font-semibold'}>
                      {formatProjectedTime(scheduleStats.remainingTotalSeconds, nowDate)}
                    </div>
                  </div>
                </div>

                {cues.length > 5 && (
                  <div className="relative">
                    <Search className={`w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 ${mutedText}`} />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Filter cues or notes..."
                      className={`w-full pl-8 pr-3 py-1.5 rounded-lg border text-xs focus:outline-hidden focus:border-cyan-500 ${
                        isDark
                          ? 'bg-black/30 border-white/10 text-slate-100 placeholder:text-slate-500'
                          : 'bg-slate-50 border-slate-200 text-slate-900 placeholder:text-slate-400'
                      }`}
                    />
                  </div>
                )}
              </div>

              {/* Cues Table */}
              <div className="flex-1 overflow-y-auto">
                {filteredCues.length === 0 ? (
                  <div className={`p-8 text-center text-xs ${mutedText}`}>
                    {cues.length === 0
                      ? 'No cues in this schedule yet.'
                      : 'No cues match your search filter.'}
                  </div>
                ) : (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className={`border-b text-[11px] font-medium ${hairline} ${mutedText}`}>
                        <th className="py-2.5 pl-4 pr-2 w-10">#</th>
                        <th className="py-2.5 px-2">Cue</th>
                        <th className="py-2.5 px-2 text-right whitespace-nowrap">Duration</th>
                        <th className="py-2.5 pl-2 pr-4 text-right whitespace-nowrap">Status</th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${isDark ? 'divide-white/[0.06]' : 'divide-slate-100'}`}>
                      {filteredCues.map((cue) => {
                        const isActiveCue = cue.cueId === room.activeTimerId;
                        const isNextCue = !isActiveCue && cue.cueId === room.cuedTimerId;
                        const isCompleted = cue.status === 'completed';

                        const rowStatusLabel = isActiveCue
                          ? computed?.isOvertime
                            ? 'Overtime'
                            : room.status === 'paused'
                            ? 'Paused'
                            : room.status === 'running'
                            ? 'Live'
                            : 'Active'
                          : isNextCue
                          ? 'Up Next'
                          : isCompleted
                          ? 'Done'
                          : 'Scheduled';

                        const statusClass = isActiveCue
                          ? computed?.isOvertime
                            ? 'text-red-400 font-semibold'
                            : room.status === 'paused'
                            ? 'text-amber-400 font-semibold'
                            : 'text-emerald-400 font-semibold'
                          : isNextCue
                          ? 'text-cyan-400 font-medium'
                          : mutedText;

                        return (
                          <tr
                            key={cue.cueId}
                            ref={isActiveCue ? activeCueRowRef : null}
                            className={`transition-colors ${
                              isActiveCue
                                ? isDark
                                  ? 'bg-cyan-500/12'
                                  : 'bg-cyan-50'
                                : isDark
                                ? 'hover:bg-white/[0.03]'
                                : 'hover:bg-slate-50'
                            } ${isCompleted ? 'opacity-55' : ''}`}
                          >
                            <td className={`py-3 pl-4 pr-2 font-mono tabular-nums align-top ${mutedText}`}>
                              {cue.order + 1}
                            </td>
                            <td className="py-3 px-2 align-top min-w-0">
                              <div className="font-medium leading-snug break-words">{cue.name}</div>
                              <div className={`text-[11px] mt-0.5 flex flex-wrap items-center gap-1.5 ${mutedText}`}>
                                <span>{formatCueType(cue.type)}</span>
                                {cue.startTime && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="font-mono tabular-nums">{cue.startTime}</span>
                                  </>
                                )}
                                {cue.notes && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="truncate max-w-[220px]">{cue.notes}</span>
                                  </>
                                )}
                              </div>
                            </td>
                            <td className="py-3 px-2 text-right font-mono tabular-nums align-top whitespace-nowrap">
                              {formatSeconds(cue.durationSeconds, true)}
                            </td>
                            <td className={`py-3 pl-2 pr-4 text-right align-top whitespace-nowrap ${statusClass}`}>
                              {rowStatusLabel}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </section>
          )}
        </div>
      </main>
    </div>
  );
};
