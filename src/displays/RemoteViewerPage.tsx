/**
 * Worldwide Real-Time Remote Timer & Schedule Viewer (`/?live=<roomId>`).
 *
 * Anyone anywhere in the world can open a generated ProTimer live link on desktop,
 * tablet, mobile, or stage TV (no login required) to watch:
 * - Inter Bold typography with ResizeObserver-driven auto-scaling to fit every screen cleanly
 * - Simultaneous All Lists multi-timer grid + instant List Switcher (Follow Live / All Lists / Individual List)
 * - Drift-free real-time countdown / count-up / stopwatch / clock display across every list
 * - Live alerts (Alert 1 warning, Alert 2 danger/flash), overtime, blackout, and stage messages
 * - Synchronized per-list schedule / cue list with live active cue highlighting, search, and projected finish time
 * - Graceful Screen Wake Lock & low-overhead ticks for 24+ hour continuous viewing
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
  LayoutGrid,
  ChevronRight,
} from 'lucide-react';
import {
  cloudLiveService,
  computeLiveDisplaySeconds,
  LiveCueDoc,
  LiveListDoc,
  LiveRoomDoc,
  LiveTimerAnchorLike,
} from '../services/cloudLiveService';
import { formatSeconds } from '../utilities/timeFormatters';

interface RemoteViewerPageProps {
  roomId: string;
}

type ViewerLayout = 'split' | 'timer' | 'schedule' | 'all_lists';

interface WakeLockSentinelLike {
  released?: boolean;
  release: () => Promise<void>;
}

const INTER_FONT_STACK = "'Inter', system-ui, -apple-system, BlinkMacSystemFont, sans-serif";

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

function getStatusLabel(status: string, isOvertime: boolean, isBlackout = false): string {
  if (isBlackout) return 'Blackout';
  if (isOvertime) return 'Overtime';
  switch (status) {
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
}

interface AutoScaledListCardProps {
  list: LiveListDoc;
  isOperatorActiveList: boolean;
  isClockMode: boolean;
  nowMs: number;
  clockOffsetMs: number;
  wallClockStr: string;
  isDark: boolean;
  onSelect: (listId: string) => void;
}

const AutoScaledListCard: React.FC<AutoScaledListCardProps> = ({
  list,
  isOperatorActiveList,
  isClockMode,
  nowMs,
  clockOffsetMs,
  wallClockStr,
  isDark,
  onSelect,
}) => {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [boxSize, setBoxSize] = useState<{ width: number; height: number }>({
    width: 360,
    height: 180,
  });

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;

    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setBoxSize((prev) =>
          Math.abs(prev.width - rect.width) > 1 || Math.abs(prev.height - rect.height) > 1
            ? { width: rect.width, height: rect.height }
            : prev
        );
      }
    };

    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => measure());
      observer.observe(el);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  const computed = useMemo(
    () => computeLiveDisplaySeconds(list, nowMs + clockOffsetMs),
    [list, nowMs, clockOffsetMs]
  );

  const showClock = isClockMode || list.activeTimerType === 'digital_clock';
  const displayStr = showClock
    ? wallClockStr
    : formatSeconds(computed.displaySeconds, true, computed.isOvertime);

  const digitColor = (() => {
    if (computed.isOvertime || computed.alertLevel === 'alert2') {
      return computed.alertColor || '#ef4444';
    }
    if (computed.alertLevel === 'alert1') {
      return computed.alertColor || '#f59e0b';
    }
    if (list.status === 'paused') {
      return '#f59e0b';
    }
    return isDark ? '#f8fafc' : '#0f172a';
  })();

  const isRunning = list.status === 'running' || list.status === 'overtime';
  const statusLabel = getStatusLabel(list.status, computed.isOvertime);
  const accentColor =
    computed.isOvertime || computed.alertLevel === 'alert2'
      ? '#ef4444'
      : computed.alertLevel === 'alert1'
      ? '#f59e0b'
      : list.listColor || (isRunning ? '#10b981' : '#06b6d4');

  const scale = useMemo(() => {
    const w = Math.max(160, boxSize.width);
    const h = Math.max(90, boxSize.height);
    const chars = Math.max(5, displayStr.length);
    const maxByWidth = (w * 0.9) / (chars * 0.62);
    const maxByHeight = h * (list.durationSeconds > 0 ? 0.5 : 0.62);
    const timerPx = Math.round(Math.max(24, Math.min(maxByWidth, maxByHeight, 180)));
    const titlePx = Math.round(Math.max(12, Math.min(timerPx * 0.28, w * 0.06, h * 0.16, 26)));
    return { timerPx, titlePx, compact: h < 140 };
  }, [boxSize.width, boxSize.height, displayStr.length, list.durationSeconds]);

  const surfaceBg = isDark
    ? 'bg-[#121620] border-white/[0.08] hover:border-cyan-400/40'
    : 'bg-white border-slate-200 hover:border-cyan-500/60';
  const hairline = isDark ? 'border-white/[0.08]' : 'border-slate-200';
  const mutedText = isDark ? 'text-slate-400' : 'text-slate-500';

  return (
    <button
      type="button"
      onClick={() => onSelect(list.listId)}
      className={`group rounded-2xl border flex flex-col overflow-hidden text-left transition-colors cursor-pointer min-h-0 min-w-0 relative ${surfaceBg}`}
      style={{ fontFamily: INTER_FONT_STACK }}
    >
      {/* Top Color Bar */}
      <div className="h-1 w-full shrink-0" style={{ backgroundColor: accentColor }} />

      {/* Card Header */}
      <div className={`px-3.5 py-2 border-b flex items-center justify-between gap-2 shrink-0 ${hairline}`}>
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${isRunning ? 'animate-pulse' : ''}`}
            style={{ backgroundColor: accentColor }}
          />
          <span className="text-xs sm:text-sm font-extrabold truncate">{list.listName}</span>
          {isOperatorActiveList && (
            <span className="text-[10px] font-extrabold text-cyan-400 shrink-0">Active</span>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span
            className={`text-[11px] font-extrabold whitespace-nowrap ${
              computed.isOvertime
                ? 'text-red-400'
                : list.status === 'running'
                ? 'text-emerald-400'
                : list.status === 'paused'
                ? 'text-amber-400'
                : mutedText
            }`}
          >
            {statusLabel}
          </span>
          <ChevronRight
            className={`w-3.5 h-3.5 transition-transform group-hover:translate-x-0.5 ${mutedText}`}
          />
        </div>
      </div>

      {/* Auto-Scaled Center Digits */}
      <div
        ref={stageRef}
        className="flex-1 min-h-0 min-w-0 px-3.5 py-2.5 flex flex-col items-center justify-center text-center gap-1.5 overflow-hidden"
      >
        <div
          className="w-full font-extrabold tracking-tight leading-tight truncate"
          style={{ fontSize: `${scale.titlePx}px` }}
        >
          {showClock ? 'Local Time' : list.activeTimerName || list.cuedTimerName || 'Ready'}
        </div>

        <div
          className={`font-extrabold tabular-nums leading-none tracking-tight select-none whitespace-nowrap ${
            computed.isFlash ? 'animate-pulse' : ''
          }`}
          style={{
            fontFamily: INTER_FONT_STACK,
            fontSize: `${scale.timerPx}px`,
            color: digitColor,
          }}
        >
          {displayStr}
        </div>

        {!showClock && list.durationSeconds > 0 && (
          <div className="w-full max-w-[90%] mt-0.5">
            <div
              className={`h-1.5 w-full rounded-full overflow-hidden ${
                isDark ? 'bg-white/[0.08]' : 'bg-slate-200'
              }`}
            >
              <div
                className="h-full rounded-full transition-[width] duration-150"
                style={{
                  width: `${computed.progressPercent}%`,
                  backgroundColor:
                    computed.isOvertime || computed.alertLevel === 'alert2'
                      ? '#ef4444'
                      : computed.alertLevel === 'alert1'
                      ? '#f59e0b'
                      : list.listColor || '#06b6d4',
                }}
              />
            </div>
          </div>
        )}
      </div>

      {/* Card Footer */}
      {!scale.compact && (
        <div
          className={`px-3.5 py-1.5 border-t flex items-center justify-between gap-2 text-[11px] shrink-0 ${hairline}`}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <span className={`shrink-0 ${mutedText}`}>Next</span>
            <span aria-hidden="true" className={mutedText}>·</span>
            <span className="font-bold truncate">
              {list.cuedTimerName && list.cuedTimerId !== list.activeTimerId
                ? list.cuedTimerName
                : 'End of list'}
            </span>
          </div>
          <span className={`font-bold tabular-nums whitespace-nowrap shrink-0 ${mutedText}`}>
            {list.totalCuesCount} {list.totalCuesCount === 1 ? 'cue' : 'cues'}
          </span>
        </div>
      )}
    </button>
  );
};

export const RemoteViewerPage: React.FC<RemoteViewerPageProps> = ({ roomId }) => {
  const [room, setRoom] = useState<LiveRoomDoc | null>(null);
  const [cues, setCues] = useState<LiveCueDoc[]>([]);
  const [lists, setLists] = useState<LiveListDoc[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorState, setErrorState] = useState<{
    code: 'not-found-or-ended' | 'network' | 'unknown';
    message: string;
  } | null>(null);
  const [retryCounter, setRetryCounter] = useState(0);

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [clockOffsetMs, setClockOffsetMs] = useState<number>(0);
  const [layout, setLayout] = useState<ViewerLayout>('split');
  const [selectedListId, setSelectedListId] = useState<'follow' | string>('follow');
  const [searchQuery, setSearchQuery] = useState('');
  const [isDark, setIsDark] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const activeCueRowRef = useRef<HTMLTableRowElement | null>(null);
  const timerStageRef = useRef<HTMLDivElement | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? Math.max(300, window.innerHeight - 160) : 640,
  });

  // Subscribe to real-time Firebase Firestore updates for this room, all lists, & schedule cues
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
      onLists: (nextLists) => {
        setLists(nextLists);
      },
      onError: (code, message) => {
        setLoading(false);
        setErrorState({ code, message });
      },
    });

    return () => unsubscribe();
  }, [roomId, retryCounter]);

  // If a viewer-pinned list is removed by the operator, cleanly return to Follow Live
  useEffect(() => {
    if (selectedListId !== 'follow' && lists.length > 0) {
      const stillExists = lists.some((l) => l.listId === selectedListId);
      if (!stillExists) {
        setSelectedListId('follow');
      }
    }
  }, [lists, selectedListId]);

  const hasMultipleLists = lists.length > 1;
  const pinnedList = useMemo(() => {
    if (selectedListId === 'follow') return null;
    return lists.find((l) => l.listId === selectedListId) || null;
  }, [lists, selectedListId]);

  // Adaptive drift-free local clock tick (5Hz whenever ANY list or active room is running, else 1Hz)
  const isAnyTimerRunning = useMemo(() => {
    if (!room?.isLive) return false;
    if (room.status === 'running' || room.status === 'overtime') return true;
    return lists.some((l) => l.status === 'running' || l.status === 'overtime');
  }, [room?.isLive, room?.status, lists]);

  useEffect(() => {
    const tickMs = isAnyTimerRunning ? 200 : 1000;
    const interval = window.setInterval(() => {
      setNowMs(Date.now());
    }, tickMs);
    return () => window.clearInterval(interval);
  }, [isAnyTimerRunning]);

  // Keep viewer phone/tablet/TV screen awake during multi-hour live events when supported
  useEffect(() => {
    if (!room?.isLive || typeof navigator === 'undefined') return;
    const navWithWakeLock = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
    };
    if (!navWithWakeLock.wakeLock) return;

    let cancelled = false;
    let sentinel: WakeLockSentinelLike | null = null;

    const acquireWakeLock = async () => {
      if (cancelled || document.visibilityState !== 'visible') return;
      try {
        sentinel = await navWithWakeLock.wakeLock!.request('screen');
      } catch {
        // Wake Lock blocked or unsupported on this device
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void acquireWakeLock();
      }
    };

    void acquireWakeLock();
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibility);
      if (sentinel && !sentinel.released) {
        void sentinel.release().catch(() => {});
      }
    };
  }, [room?.isLive]);

  // Track browser fullscreen state
  useEffect(() => {
    const handleFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, []);

  const showSchedulePanel = Boolean(room?.showSchedule);
  const effectiveLayout: ViewerLayout = (() => {
    if (layout === 'all_lists' && hasMultipleLists) return 'all_lists';
    if (!showSchedulePanel) return 'timer';
    if (layout === 'all_lists') return 'split';
    return layout;
  })();

  // Effective single-list target (either pinned list or operator's live room state)
  const targetListId = pinnedList ? pinnedList.listId : room?.listId || 'default';
  const targetListName = pinnedList ? pinnedList.listName : room?.listName || 'Main List';
  const targetActiveTimerId = pinnedList ? pinnedList.activeTimerId : room?.activeTimerId || '';
  const targetActiveTimerName = pinnedList
    ? pinnedList.activeTimerName
    : room?.activeTimerName || '';
  const targetActiveTimerType = pinnedList
    ? pinnedList.activeTimerType
    : room?.activeTimerType || 'countdown';
  const targetCuedTimerId = pinnedList ? pinnedList.cuedTimerId : room?.cuedTimerId || '';
  const targetCuedTimerName = pinnedList ? pinnedList.cuedTimerName : room?.cuedTimerName || '';
  const targetDurationSeconds = pinnedList
    ? pinnedList.durationSeconds
    : room?.durationSeconds ?? 0;
  const targetStatus = pinnedList ? pinnedList.status : room?.status || 'idle';
  const targetSpeed = pinnedList ? pinnedList.speed : room?.speed ?? 100;
  const targetAnchor: LiveTimerAnchorLike | null = pinnedList || room;

  // Auto-scroll active cue into view when active cue changes
  useEffect(() => {
    if (activeCueRowRef.current) {
      activeCueRowRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [targetActiveTimerId, targetListId]);

  // ResizeObserver for exact container-aware auto-scaling across phones, tablets, laptops, monitors & 4K TVs
  useEffect(() => {
    const el = timerStageRef.current;
    if (!el) return;

    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize((prev) =>
          Math.abs(prev.width - rect.width) > 1 || Math.abs(prev.height - rect.height) > 1
            ? { width: rect.width, height: rect.height }
            : prev
        );
      }
    };

    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => measure());
      observer.observe(el);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [effectiveLayout, loading, Boolean(errorState), Boolean(room?.isLive), targetListId]);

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
    if (!targetAnchor) return null;
    return computeLiveDisplaySeconds(targetAnchor, nowMs + clockOffsetMs);
  }, [targetAnchor, nowMs, clockOffsetMs]);

  const nowDate = useMemo(() => new Date(nowMs), [nowMs]);
  const wallClockStr = formatWallClock(nowDate);

  // Filter cues to the currently displayed list (with legacy fallback for single-list cues without listId)
  const listCues = useMemo(() => {
    if (cues.length === 0) return [];
    const hasListTag = cues.some((c) => Boolean(c.listId));
    if (!hasListTag) {
      return !pinnedList || pinnedList.listId === room?.listId ? cues : [];
    }
    return cues
      .filter((c) => c.listId === targetListId || (!c.listId && targetListId === room?.listId))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }, [cues, pinnedList, room?.listId, targetListId]);

  const scheduleStats = useMemo(() => {
    if (listCues.length === 0) {
      return { totalCues: 0, completedCount: 0, remainingTotalSeconds: 0 };
    }
    const activeIndex = targetActiveTimerId
      ? listCues.findIndex((c) => c.cueId === targetActiveTimerId)
      : -1;

    let completedCount = 0;
    let remainingTotalSeconds = 0;

    listCues.forEach((cue, idx) => {
      if (cue.status === 'completed' || (activeIndex >= 0 && idx < activeIndex)) {
        completedCount += 1;
      } else if (idx === activeIndex && computed) {
        remainingTotalSeconds += Math.max(0, computed.remainingSeconds);
      } else {
        remainingTotalSeconds += Math.max(0, cue.durationSeconds || 0);
      }
    });

    return { totalCues: listCues.length, completedCount, remainingTotalSeconds };
  }, [listCues, targetActiveTimerId, computed]);

  const filteredCues = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return listCues;
    return listCues.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        (c.notes && c.notes.toLowerCase().includes(q)) ||
        formatCueType(c.type).toLowerCase().includes(q)
    );
  }, [listCues, searchQuery]);

  // Visual theme tokens (60-30-10 neutral canvas + crisp semantic broadcast states)
  const bgCanvas = isDark ? 'bg-[#0b0d12] text-slate-100' : 'bg-[#f4f6f9] text-slate-900';
  const surfaceBg = isDark ? 'bg-[#121620] border-white/[0.08]' : 'bg-white border-slate-200';
  const mutedText = isDark ? 'text-slate-400' : 'text-slate-500';
  const hairline = isDark ? 'border-white/[0.08]' : 'border-slate-200';

  const timerDigitColor = (() => {
    if (!room || !computed) return isDark ? '#f8fafc' : '#0f172a';
    if (computed.isOvertime || computed.alertLevel === 'alert2') {
      return computed.alertColor || '#ef4444';
    }
    if (computed.alertLevel === 'alert1') {
      return computed.alertColor || '#f59e0b';
    }
    if (targetStatus === 'paused') {
      return '#f59e0b';
    }
    return isDark ? '#f8fafc' : '#0f172a';
  })();

  const formattedMainDisplay = (() => {
    if (!room || !computed) return '00:00:00';
    if (room.isClockMode || targetActiveTimerType === 'digital_clock') {
      return wallClockStr;
    }
    return formatSeconds(computed.displaySeconds, true, computed.isOvertime);
  })();

  const statusText = (() => {
    if (!room) return 'Connecting';
    if (!room.isLive) return 'Paused by Operator';
    return getStatusLabel(targetStatus, Boolean(computed?.isOvertime), room.isBlackout);
  })();

  // Auto-fit typography metrics computed from live measured container dimensions
  const hasVisibleMessage = Boolean(room?.messageVisible && room?.messageText);
  const hasProgressBar = Boolean(room && !room.isClockMode && targetDurationSeconds > 0);
  const autoScale = useMemo(() => {
    const w = Math.max(220, stageSize.width);
    const h = Math.max(140, stageSize.height);
    const charCount = Math.max(5, formattedMainDisplay.length);

    // Inter Bold tabular-nums glyph width factor ~0.62em with safe horizontal padding
    const maxByWidth = (w * 0.9) / (charCount * 0.62);
    const heightRatio = hasVisibleMessage
      ? hasProgressBar
        ? 0.34
        : 0.42
      : hasProgressBar
      ? 0.48
      : 0.62;
    const maxByHeight = h * heightRatio;

    const timerPx = Math.round(Math.max(28, Math.min(maxByWidth, maxByHeight, 420)));
    const titlePx = Math.round(Math.max(14, Math.min(timerPx * 0.24, w * 0.055, h * 0.11, 52)));
    const subPx = Math.round(Math.max(11, Math.min(titlePx * 0.56, 20)));
    const messagePx = Math.round(Math.max(14, Math.min(timerPx * 0.24, h * 0.1, 40)));
    const gapPx = Math.round(Math.max(8, Math.min(h * 0.045, 28)));
    const progressMaxW = Math.round(Math.min(w * 0.86, 780));
    const compactStage = h < 270;

    return {
      timerPx,
      titlePx,
      subPx,
      messagePx,
      gapPx,
      progressMaxW,
      compactStage,
    };
  }, [stageSize.width, stageSize.height, formattedMainDisplay.length, hasVisibleMessage, hasProgressBar]);

  const handleOpenListFromGrid = (listId: string) => {
    setSelectedListId(listId);
    setLayout(showSchedulePanel ? 'split' : 'timer');
  };

  const handleSelectListTab = (listId: 'follow' | string) => {
    setSelectedListId(listId);
    if (effectiveLayout === 'all_lists') {
      setLayout(showSchedulePanel ? 'split' : 'timer');
    }
  };

  const layoutNavItems: ViewerLayout[] = (() => {
    const items: ViewerLayout[] = [];
    if (showSchedulePanel) {
      items.push('split', 'timer', 'schedule');
    } else if (hasMultipleLists) {
      items.push('timer');
    }
    if (hasMultipleLists) {
      items.push('all_lists');
    }
    return items;
  })();

  const allListsGridClass = (() => {
    const count = lists.length;
    if (count <= 1) return 'grid-cols-1 grid-rows-1';
    if (count === 2) return 'grid-cols-1 sm:grid-cols-2 grid-rows-2 sm:grid-rows-1';
    if (count <= 4) return 'grid-cols-1 sm:grid-cols-2 sm:grid-rows-2 auto-rows-[minmax(190px,1fr)]';
    if (count <= 6)
      return 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 lg:grid-rows-2 auto-rows-[minmax(185px,1fr)]';
    return 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 auto-rows-[minmax(175px,1fr)]';
  })();

  // Loading Skeleton
  if (loading) {
    return (
      <div
        className={`h-[100dvh] w-full overflow-hidden flex flex-col font-bold ${bgCanvas}`}
        style={{ fontFamily: INTER_FONT_STACK }}
      >
        <header className={`h-12 sm:h-14 px-4 sm:px-6 border-b flex items-center justify-between gap-4 shrink-0 ${surfaceBg}`}>
          <div className="h-5 w-32 rounded bg-white/10 animate-pulse" />
          <div className="h-5 w-36 rounded bg-white/10 animate-pulse" />
        </header>
        <main className="flex-1 w-full mx-auto p-3 sm:p-5 grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch min-h-0">
          <div className={`lg:col-span-7 rounded-2xl border p-6 flex flex-col items-center justify-center gap-4 ${surfaceBg}`}>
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
      <div
        className={`h-[100dvh] w-full overflow-hidden flex flex-col font-bold ${bgCanvas}`}
        style={{ fontFamily: INTER_FONT_STACK }}
      >
        <header className={`h-12 sm:h-14 px-4 sm:px-6 border-b flex items-center justify-between gap-4 shrink-0 ${surfaceBg}`}>
          <span className="text-base font-extrabold tracking-tight whitespace-nowrap shrink-0">
            ProTimer
          </span>
          <div className="flex items-center gap-3 shrink-0">
            <span className={`text-xs font-bold tabular-nums ${mutedText}`}>{wallClockStr}</span>
          </div>
        </header>
        <main className="flex-1 flex items-center justify-center p-4 sm:p-6">
          <div className={`max-w-md w-full rounded-2xl border p-6 sm:p-8 text-center space-y-4 ${surfaceBg}`}>
            <div className="w-12 h-12 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-amber-400 flex items-center justify-center mx-auto">
              <WifiOff className="w-6 h-6" />
            </div>
            <h1 className="text-lg font-bold">
              {errorState?.code === 'network' ? 'Connection Interrupted' : 'Live Broadcast Offline'}
            </h1>
            <p className={`text-sm font-semibold leading-relaxed ${mutedText}`}>
              {errorState?.message ||
                'The operator has paused or ended this live timer link. Keep this page open or refresh once the broadcast resumes.'}
            </p>
            <button
              type="button"
              onClick={() => setRetryCounter((c) => c + 1)}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-bold transition-colors cursor-pointer"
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
    <div
      className={`h-[100dvh] w-full overflow-hidden flex flex-col font-bold ${bgCanvas} transition-colors duration-150`}
      style={{ fontFamily: INTER_FONT_STACK }}
    >
      {/* Single-row 3-zone Top Bar */}
      <header className={`h-12 sm:h-14 px-3 sm:px-6 border-b flex items-center justify-between gap-2 sm:gap-6 shrink-0 ${surfaceBg}`}>
        {/* Zone 1: Brand Wordmark */}
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          <span className="text-sm sm:text-base font-extrabold tracking-tight whitespace-nowrap shrink-0">
            ProTimer
          </span>
          <span aria-hidden="true" className={`hidden sm:inline ${mutedText}`}>/</span>
          <span className={`hidden sm:inline text-sm font-bold truncate ${mutedText}`}>
            {room.title}
          </span>
        </div>

        {/* Zone 2: View Switcher */}
        {layoutNavItems.length > 1 && (
          <nav
            aria-label="Viewer layout"
            className={`flex items-center gap-0.5 sm:gap-1 p-1 rounded-lg border shrink-0 ${hairline} ${
              isDark ? 'bg-black/30' : 'bg-slate-100'
            }`}
          >
            {layoutNavItems.map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => setLayout(mode)}
                className={`px-2 sm:px-3 py-1 rounded-md text-[11px] sm:text-xs font-bold transition-colors cursor-pointer whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 ${
                  effectiveLayout === mode
                    ? isDark
                      ? 'bg-slate-800 text-white'
                      : 'bg-white text-slate-900 shadow-xs'
                    : isDark
                    ? 'text-slate-400 hover:text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {mode === 'all_lists' && <LayoutGrid className="w-3 h-3 shrink-0" />}
                <span>
                  {mode === 'split'
                    ? 'Split'
                    : mode === 'timer'
                    ? 'Timer'
                    : mode === 'schedule'
                    ? 'Schedule'
                    : 'All Lists'}
                </span>
              </button>
            ))}
          </nav>
        )}

        {/* Zone 3: Clock & Display Controls */}
        <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
          <span className={`hidden md:inline-flex items-center gap-1.5 text-xs font-bold tabular-nums ${mutedText}`}>
            <Clock className="w-3.5 h-3.5" />
            <span>{wallClockStr}</span>
          </span>
          <button
            type="button"
            onClick={() => setIsDark((d) => !d)}
            title={isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
            className={`p-1.5 sm:p-2 rounded-lg border transition-colors cursor-pointer ${hairline} ${
              isDark ? 'hover:bg-white/[0.06]' : 'hover:bg-slate-100'
            }`}
          >
            {isDark ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4 text-slate-600" />}
          </button>
          <button
            type="button"
            onClick={() => void toggleFullscreen()}
            title={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
            className={`px-2.5 sm:px-3 py-1.5 rounded-lg border text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${hairline} ${
              isDark ? 'hover:bg-white/[0.06]' : 'hover:bg-slate-100'
            }`}
          >
            {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
            <span className="hidden sm:inline">{isFullscreen ? 'Exit' : 'Fullscreen'}</span>
          </button>
        </div>
      </header>

      {/* Multi-List Switcher Strip (shown whenever 2+ lists are synced to this Global Live link) */}
      {hasMultipleLists && (
        <div
          aria-label="List switcher"
          className={`px-3 sm:px-6 py-1.5 border-b flex items-center gap-1.5 overflow-x-auto shrink-0 ${surfaceBg}`}
        >
          <button
            type="button"
            onClick={() => handleSelectListTab('follow')}
            className={`px-2.5 py-1 rounded-lg border text-[11px] sm:text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              effectiveLayout !== 'all_lists' && selectedListId === 'follow'
                ? isDark
                  ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300'
                  : 'bg-cyan-50 border-cyan-500 text-cyan-800'
                : `${hairline} ${isDark ? 'text-slate-400 hover:text-white hover:bg-white/[0.04]' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'}`
            }`}
          >
            <Radio className="w-3 h-3 shrink-0" />
            <span>Follow Live</span>
          </button>

          <button
            type="button"
            onClick={() => setLayout('all_lists')}
            className={`px-2.5 py-1 rounded-lg border text-[11px] sm:text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              effectiveLayout === 'all_lists'
                ? isDark
                  ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300'
                  : 'bg-cyan-50 border-cyan-500 text-cyan-800'
                : `${hairline} ${isDark ? 'text-slate-400 hover:text-white hover:bg-white/[0.04]' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'}`
            }`}
          >
            <LayoutGrid className="w-3 h-3 shrink-0" />
            <span>All Lists ({lists.length})</span>
          </button>

          <span aria-hidden="true" className={`mx-0.5 h-4 w-px shrink-0 ${isDark ? 'bg-white/10' : 'bg-slate-200'}`} />

          {lists.map((item) => {
            const isSelectedTab =
              effectiveLayout !== 'all_lists' && selectedListId === item.listId;
            const isItemRunning = item.status === 'running' || item.status === 'overtime';
            const dotColor =
              item.status === 'overtime'
                ? '#ef4444'
                : isItemRunning
                ? '#10b981'
                : item.listColor || (isDark ? '#64748b' : '#94a3b8');

            return (
              <button
                key={item.listId}
                type="button"
                onClick={() => handleSelectListTab(item.listId)}
                className={`px-2.5 py-1 rounded-lg border text-[11px] sm:text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                  isSelectedTab
                    ? isDark
                      ? 'bg-slate-800 border-white/20 text-white'
                      : 'bg-slate-900 border-slate-900 text-white'
                    : `${hairline} ${isDark ? 'text-slate-300 hover:text-white hover:bg-white/[0.04]' : 'text-slate-700 hover:text-slate-900 hover:bg-slate-100'}`
                }`}
              >
                <span
                  className={`w-2 h-2 rounded-full shrink-0 ${isItemRunning ? 'animate-pulse' : ''}`}
                  style={{ backgroundColor: dotColor }}
                />
                <span className="max-w-[160px] truncate">{item.listName}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Viewport-Locked Auto-Scaling Main Content Area */}
      <main className="flex-1 w-full max-w-[1920px] mx-auto p-2.5 sm:p-4 lg:p-5 flex flex-col min-h-0 overflow-hidden gap-2.5 sm:gap-3.5">
        {effectiveLayout === 'all_lists' ? (
          <>
            {/* Live Stage Message Banner across All Lists view */}
            {hasVisibleMessage && (
              <div
                className={`w-full px-4 py-2 rounded-xl border text-center shrink-0 flex items-center justify-center gap-3 ${
                  room.messageFlash ? 'animate-pulse' : ''
                } ${
                  isDark
                    ? 'bg-white/[0.05] border-white/15'
                    : 'bg-slate-900 text-white border-slate-800'
                }`}
              >
                <MessageSquare className="w-4 h-4 shrink-0 opacity-75" />
                <p
                  className="text-sm sm:text-base font-extrabold leading-snug truncate"
                  style={{ color: room.messageColor || undefined }}
                >
                  {room.messageText}
                </p>
              </div>
            )}

            {room.isBlackout ? (
              <div className="flex-1 rounded-2xl border border-white/10 bg-black text-white flex items-center justify-center">
                <div className="text-sm sm:text-base font-bold text-neutral-500">
                  Stage Display Blacked Out
                </div>
              </div>
            ) : (
              <div
                className={`flex-1 min-h-0 grid gap-2.5 sm:gap-4 ${allListsGridClass} ${
                  lists.length > 6 ? 'overflow-y-auto pr-0.5' : 'overflow-y-auto sm:overflow-hidden'
                }`}
              >
                {lists.map((listItem) => (
                  <AutoScaledListCard
                    key={listItem.listId}
                    list={listItem}
                    isOperatorActiveList={listItem.listId === room.listId}
                    isClockMode={room.isClockMode}
                    nowMs={nowMs}
                    clockOffsetMs={clockOffsetMs}
                    wallClockStr={wallClockStr}
                    isDark={isDark}
                    onSelect={handleOpenListFromGrid}
                  />
                ))}
              </div>
            )}
          </>
        ) : (
          <div
            className={`flex-1 grid gap-2.5 sm:gap-4 lg:gap-5 min-h-0 items-stretch ${
              effectiveLayout === 'split'
                ? 'grid-cols-1 grid-rows-[minmax(0,1.08fr)_minmax(0,0.92fr)] lg:grid-cols-12 lg:grid-rows-1'
                : 'grid-cols-1 grid-rows-1'
            }`}
          >
            {/* LIVE TIMER PANEL */}
            {effectiveLayout !== 'schedule' && (
              <section
                aria-label="Live Timer"
                className={`${
                  effectiveLayout === 'split' ? 'lg:col-span-7' : 'col-span-1'
                } rounded-2xl border flex flex-col justify-between overflow-hidden relative min-h-0 min-w-0 ${
                  room.isBlackout
                    ? 'bg-black border-white/10 text-white'
                    : surfaceBg
                }`}
              >
                {/* Top Metadata Bar */}
                <div className={`px-3.5 sm:px-5 py-2.5 sm:py-3 border-b flex items-center justify-between gap-2 shrink-0 ${hairline}`}>
                  <div className="flex items-center gap-2 text-[11px] sm:text-xs min-w-0">
                    <Radio className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <span className="font-extrabold text-emerald-400 shrink-0">
                      {pinnedList ? 'Pinned' : 'Live'}
                    </span>
                    <span aria-hidden="true" className={mutedText}>·</span>
                    <span className={`truncate font-bold ${mutedText}`}>{targetListName}</span>
                    <span aria-hidden="true" className={mutedText}>·</span>
                    <span className="font-bold whitespace-nowrap shrink-0">{statusText}</span>
                  </div>
                  <div className="flex items-center gap-2.5 shrink-0">
                    {pinnedList && (
                      <button
                        type="button"
                        onClick={() => setSelectedListId('follow')}
                        className="text-[11px] font-bold text-cyan-400 hover:underline cursor-pointer whitespace-nowrap"
                      >
                        Follow Live
                      </button>
                    )}
                    {targetSpeed !== 100 && (
                      <span className={`text-[11px] sm:text-xs font-bold tabular-nums whitespace-nowrap shrink-0 ${mutedText}`}>
                        Speed {targetSpeed}%
                      </span>
                    )}
                  </div>
                </div>

                {/* Center Stage Auto-Scaled Timer Readout */}
                <div
                  ref={timerStageRef}
                  className="flex-1 min-h-0 min-w-0 px-3 sm:px-6 py-3 sm:py-5 flex flex-col items-center justify-center text-center overflow-hidden"
                  style={{ gap: `${autoScale.gapPx}px` }}
                >
                  {room.isBlackout ? (
                    <div className="space-y-1">
                      <div className="text-sm sm:text-base font-bold text-neutral-500">
                        Stage Display Blacked Out
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="w-full max-w-4xl px-1 shrink-0">
                        <h1
                          className="font-extrabold tracking-tight leading-tight truncate"
                          style={{
                            fontSize: `${autoScale.titlePx}px`,
                            textWrap: 'balance',
                          }}
                        >
                          {room.isClockMode
                            ? 'Local Time'
                            : targetActiveTimerName || targetCuedTimerName || targetListName || room.title}
                        </h1>
                        {!autoScale.compactStage && (
                          <div
                            className={`font-bold mt-0.5 tabular-nums truncate ${mutedText}`}
                            style={{ fontSize: `${autoScale.subPx}px` }}
                          >
                            {room.isClockMode
                              ? 'Wall Clock Mode'
                              : `${formatCueType(targetActiveTimerType)} · Planned ${formatSeconds(targetDurationSeconds, true)}`}
                          </div>
                        )}
                      </div>

                      <div
                        className={`font-extrabold tabular-nums leading-none tracking-tight select-none whitespace-nowrap shrink-0 ${
                          computed?.isFlash ? 'animate-pulse' : ''
                        }`}
                        style={{
                          fontFamily: INTER_FONT_STACK,
                          fontSize: `${autoScale.timerPx}px`,
                          color: timerDigitColor,
                        }}
                      >
                        {formattedMainDisplay}
                      </div>

                      {/* Progress Bar */}
                      {hasProgressBar && (
                        <div
                          className="w-full shrink-0 space-y-1"
                          style={{ maxWidth: `${autoScale.progressMaxW}px` }}
                        >
                          <div
                            className={`h-2 sm:h-2.5 w-full rounded-full overflow-hidden ${
                              isDark ? 'bg-white/[0.08]' : 'bg-slate-200'
                            }`}
                          >
                            <div
                              className="h-full rounded-full transition-[width] duration-150"
                              style={{
                                width: `${computed?.progressPercent ?? 0}%`,
                                backgroundColor:
                                  computed?.isOvertime || computed?.alertLevel === 'alert2'
                                    ? '#ef4444'
                                    : computed?.alertLevel === 'alert1'
                                    ? '#f59e0b'
                                    : pinnedList?.listColor || '#06b6d4',
                              }}
                            />
                          </div>
                          {!autoScale.compactStage && (
                            <div className={`flex items-center justify-between text-[11px] sm:text-xs font-bold tabular-nums ${mutedText}`}>
                              <span>Elapsed {formatSeconds(computed?.elapsedSeconds ?? 0, true)}</span>
                              <span>{Math.round(computed?.progressPercent ?? 0)}%</span>
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  )}

                  {/* Live Stage Message Banner */}
                  {hasVisibleMessage && (
                    <div
                      className={`w-full max-w-3xl px-4 py-2.5 sm:px-5 sm:py-3 rounded-xl border text-center shrink-0 ${
                        room.messageFlash ? 'animate-pulse' : ''
                      } ${
                        isDark
                          ? 'bg-white/[0.05] border-white/15'
                          : 'bg-slate-900 text-white border-slate-800'
                      }`}
                    >
                      <div className="flex items-center justify-center gap-1.5 text-[10px] sm:text-[11px] font-bold opacity-75 mb-0.5">
                        <MessageSquare className="w-3 h-3" />
                        <span>Stage Message</span>
                      </div>
                      <p
                        className="font-extrabold leading-snug break-words line-clamp-3"
                        style={{
                          fontSize: `${autoScale.messagePx}px`,
                          color: room.messageColor || undefined,
                        }}
                      >
                        {room.messageText}
                      </p>
                    </div>
                  )}
                </div>

                {/* Footer: Up Next Readout */}
                <div className={`px-3.5 sm:px-5 py-2.5 sm:py-3 border-t flex items-center justify-between gap-3 text-[11px] sm:text-xs shrink-0 ${hairline}`}>
                  <div className="flex items-center gap-2 min-w-0">
                    <span className={`shrink-0 ${mutedText}`}>Up Next</span>
                    <span aria-hidden="true" className={mutedText}>·</span>
                    <span className="font-bold truncate">
                      {targetCuedTimerName && targetCuedTimerId !== targetActiveTimerId
                        ? targetCuedTimerName
                        : 'End of cue list'}
                    </span>
                  </div>
                  {showSchedulePanel && scheduleStats.totalCues > 0 && (
                    <div className={`font-bold tabular-nums whitespace-nowrap shrink-0 ${mutedText}`}>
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
                } rounded-2xl border flex flex-col overflow-hidden min-h-0 min-w-0 ${surfaceBg}`}
              >
                {/* Schedule Header + Search */}
                <div className={`px-4 sm:px-5 py-3 sm:py-3.5 border-b space-y-2.5 shrink-0 ${hairline}`}>
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <h2 className="text-xs sm:text-sm font-extrabold truncate">
                        {hasMultipleLists ? `${targetListName} · Schedule` : 'Live Schedule'}
                      </h2>
                      <div className={`text-[11px] sm:text-xs font-bold tabular-nums truncate ${mutedText}`}>
                        {scheduleStats.completedCount} / {scheduleStats.totalCues} completed ·{' '}
                        {formatSeconds(scheduleStats.remainingTotalSeconds, true)} remaining
                      </div>
                    </div>
                    <div className={`text-[11px] sm:text-xs font-bold tabular-nums text-right shrink-0 ${mutedText}`}>
                      <div>Est. End</div>
                      <div className={isDark ? 'text-slate-100 font-extrabold' : 'text-slate-900 font-extrabold'}>
                        {formatProjectedTime(scheduleStats.remainingTotalSeconds, nowDate)}
                      </div>
                    </div>
                  </div>

                  {listCues.length > 5 && (
                    <div className="relative">
                      <Search className={`w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 ${mutedText}`} />
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Filter cues or notes..."
                        className={`w-full pl-8 pr-3 py-1.5 rounded-lg border text-xs font-bold focus:outline-hidden focus:border-cyan-500 ${
                          isDark
                            ? 'bg-black/30 border-white/10 text-slate-100 placeholder:text-slate-500'
                            : 'bg-slate-50 border-slate-200 text-slate-900 placeholder:text-slate-400'
                        }`}
                      />
                    </div>
                  )}
                </div>

                {/* Scrollable Cues Table */}
                <div className="flex-1 overflow-y-auto min-h-0">
                  {filteredCues.length === 0 ? (
                    <div className={`p-6 sm:p-8 text-center text-xs font-bold ${mutedText}`}>
                      {listCues.length === 0
                        ? 'No cues in this schedule yet.'
                        : 'No cues match your search filter.'}
                    </div>
                  ) : (
                    <table className="w-full text-left border-collapse text-xs">
                      <thead className={`sticky top-0 z-10 ${isDark ? 'bg-[#121620]' : 'bg-white'}`}>
                        <tr className={`border-b text-[11px] font-bold ${hairline} ${mutedText}`}>
                          <th className="py-2 pl-4 pr-2 w-9">#</th>
                          <th className="py-2 px-2">Cue</th>
                          <th className="py-2 px-2 text-right whitespace-nowrap">Duration</th>
                          <th className="py-2 pl-2 pr-4 text-right whitespace-nowrap">Status</th>
                        </tr>
                      </thead>
                      <tbody className={`divide-y ${isDark ? 'divide-white/[0.06]' : 'divide-slate-100'}`}>
                        {filteredCues.map((cue) => {
                          const isActiveCue = cue.cueId === targetActiveTimerId;
                          const isNextCue = !isActiveCue && cue.cueId === targetCuedTimerId;
                          const isCompleted = cue.status === 'completed';

                          const rowStatusLabel = isActiveCue
                            ? computed?.isOvertime
                              ? 'Overtime'
                              : targetStatus === 'paused'
                              ? 'Paused'
                              : targetStatus === 'running'
                              ? 'Live'
                              : 'Active'
                            : isNextCue
                            ? 'Up Next'
                            : isCompleted
                            ? 'Done'
                            : 'Scheduled';

                          const statusClass = isActiveCue
                            ? computed?.isOvertime
                              ? 'text-red-400 font-extrabold'
                              : targetStatus === 'paused'
                              ? 'text-amber-400 font-extrabold'
                              : 'text-emerald-400 font-extrabold'
                            : isNextCue
                            ? 'text-cyan-400 font-bold'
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
                              <td className={`py-2.5 pl-4 pr-2 font-bold tabular-nums align-top ${mutedText}`}>
                                {cue.order + 1}
                              </td>
                              <td className="py-2.5 px-2 align-top min-w-0">
                                <div className="font-bold leading-snug break-words">{cue.name}</div>
                                <div className={`text-[11px] font-semibold mt-0.5 flex flex-wrap items-center gap-1.5 ${mutedText}`}>
                                  <span>{formatCueType(cue.type)}</span>
                                  {cue.startTime && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span className="tabular-nums font-bold">{cue.startTime}</span>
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
                              <td className="py-2.5 px-2 text-right font-bold tabular-nums align-top whitespace-nowrap">
                                {formatSeconds(cue.durationSeconds, true)}
                              </td>
                              <td className={`py-2.5 pl-2 pr-4 text-right align-top whitespace-nowrap ${statusClass}`}>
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
        )}
      </main>
    </div>
  );
};
