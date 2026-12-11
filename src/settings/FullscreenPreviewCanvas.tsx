/**
 * Very Tiny Live 16:9 Window Preview for Preferences -> Sizes & Positions.
 * Renders directly from staged (unapplied) preferences on a virtual 1280x720 HD canvas scaled
 * proportionally into a compact ~188px miniature frame so operators can keep it visible while
 * adjusting fonts, styles, size %, positions, shadow, crop & scale BEFORE clicking Apply.
 */

import React, { useMemo, useState } from 'react';
import { Monitor } from 'lucide-react';
import {
  AppPreferences,
  DEFAULT_TARGET_ELEMENTS_CONFIG,
  resolveBackgroundMediaForList,
  resolveLogoImageForList,
  SizesPositionElementConfig,
  SizesPositionElementId,
  SizesPositionTargetExtras,
  SizesPositionTargetTab,
} from '../types';
import {
  BackgroundMedia,
  getElementOffsetTransform,
  getLogoLocationClasses,
  getTargetCanvasStyles,
  getTargetShadowCss,
  renderTimeWithColonOffset,
  resolveDisplayDigitColor,
  resolveFontFamily,
  resolveFontStyleCss,
  sanitizeImageUrl,
} from '../utilities/displayStyleHelper';
import { formatClock, formatDate } from '../utilities/timeFormatters';

interface FullscreenPreviewCanvasProps {
  targetTab: SizesPositionTargetTab;
  prefs: AppPreferences;
  elements: Record<SizesPositionElementId, SizesPositionElementConfig>;
  extras: SizesPositionTargetExtras;
  activeListId?: string;
  hasUnappliedChanges: boolean;
  isDark: boolean;
}

type PreviewSampleMode = 'normal' | 'warning' | 'overtime';

const VIRTUAL_WIDTH = 1280;
const VIRTUAL_HEIGHT = 720;
const TINY_PREVIEW_WIDTH = 188;
const TINY_PREVIEW_HEIGHT = Math.round((TINY_PREVIEW_WIDTH * VIRTUAL_HEIGHT) / VIRTUAL_WIDTH); // ~106px
const TINY_SCALE = TINY_PREVIEW_WIDTH / VIRTUAL_WIDTH;

const TARGET_LABELS: Record<SizesPositionTargetTab, string> = {
  fullscreen_ndi_preview: 'Fullscreen / NDI / Preview',
  presenter_window: 'Presenter Window',
  multitimer: 'MultiTimer Grid',
  web_display_lan: 'Web Display / LAN',
};

const SAMPLE_MODES: Array<{
  id: PreviewSampleMode;
  label: string;
  timeText: string;
  progressPercent: number;
  alertLevel: 'none' | 'warning' | 'danger';
  isOvertime: boolean;
}> = [
  {
    id: 'normal',
    label: '09:45',
    timeText: '00:09:45',
    progressPercent: 62,
    alertLevel: 'none',
    isOvertime: false,
  },
  {
    id: 'warning',
    label: '01:15',
    timeText: '00:01:15',
    progressPercent: 88,
    alertLevel: 'warning',
    isOvertime: false,
  },
  {
    id: 'overtime',
    label: '+02:15',
    timeText: '+00:02:15',
    progressPercent: 100,
    alertLevel: 'danger',
    isOvertime: true,
  },
];

export const FullscreenPreviewCanvas: React.FC<FullscreenPreviewCanvasProps> = ({
  targetTab,
  prefs,
  elements,
  extras,
  activeListId,
  hasUnappliedChanges,
  isDark,
}) => {
  const [sampleMode, setSampleMode] = useState<PreviewSampleMode>('normal');
  const [showSampleMessage, setShowSampleMessage] = useState<boolean>(false);

  const targetListId = activeListId || 'list_1';
  const activeBackgroundMedia = useMemo(
    () => resolveBackgroundMediaForList(prefs, targetListId),
    [prefs, targetListId]
  );
  const activeBackgroundImageUrl = sanitizeImageUrl(activeBackgroundMedia.url);
  const activeLogoUrl = useMemo(
    () => sanitizeImageUrl(resolveLogoImageForList(prefs, targetListId)),
    [prefs, targetListId]
  );

  const backgroundFit = prefs.backgroundFit || 'cover';
  const backgroundOpacity = prefs.backgroundImageOpacity ?? 100;

  const sample = SAMPLE_MODES.find((m) => m.id === sampleMode) || SAMPLE_MODES[0];

  const countdownCfg = {
    ...DEFAULT_TARGET_ELEMENTS_CONFIG.countdown,
    ...(elements.countdown || {}),
  };
  const colonCfg = {
    ...DEFAULT_TARGET_ELEMENTS_CONFIG.colon,
    ...(elements.colon || {}),
  };
  const nameCfg = { ...DEFAULT_TARGET_ELEMENTS_CONFIG.name, ...(elements.name || {}) };
  const clockCfg = { ...DEFAULT_TARGET_ELEMENTS_CONFIG.clock, ...(elements.clock || {}) };
  const dateCfg = { ...DEFAULT_TARGET_ELEMENTS_CONFIG.date, ...(elements.date || {}) };
  const messageCfg = { ...DEFAULT_TARGET_ELEMENTS_CONFIG.message, ...(elements.message || {}) };
  const timerListCfg = {
    ...DEFAULT_TARGET_ELEMENTS_CONFIG.timer_list,
    ...(elements.timer_list || {}),
  };
  const progressBarCfg = {
    ...DEFAULT_TARGET_ELEMENTS_CONFIG.progress_bar,
    ...(elements.progress_bar || {}),
  };
  const borderCfg = { ...DEFAULT_TARGET_ELEMENTS_CONFIG.border, ...(elements.border || {}) };
  const logoCfg = { ...DEFAULT_TARGET_ELEMENTS_CONFIG.logo, ...(elements.logo || {}) };

  const digitSpacing = countdownCfg.spacing ?? prefs.countdownSpacing ?? 0;
  const colonHoriz = colonCfg.horiz ?? prefs.countdownColonSpacing ?? 0;
  const colonVert = colonCfg.vert ?? 0;

  const countdownSizePercent = countdownCfg.sizePercent ?? 113;
  const countdownScale = Math.max(0.15, countdownSizePercent / 113);
  const nameScale = Math.max(0.15, (nameCfg.sizePercent ?? 33) / 33);
  const clockScale = Math.max(0.15, (clockCfg.sizePercent ?? 33) / 33);
  const dateScale = Math.max(0.15, (dateCfg.sizePercent ?? 33) / 33);
  const messageScale = Math.max(0.15, (messageCfg.sizePercent ?? 33) / 33);
  const logoScale = Math.max(0.15, (logoCfg.sizePercent ?? 20) / 20);

  const showProgressBar = Boolean(prefs.showProgressBar || progressBarCfg.visible);
  const progressBarLocation =
    progressBarCfg.location || (prefs.progressBarPosition === 'top' ? 'Top' : 'Bottom');
  const progressBarHeightPx = prefs.progressBarHeightPx ?? 12;
  const progressBarWidthPct = Math.min(100, Math.max(10, progressBarCfg.sizePercent ?? 100));

  const textShadowStyle = getTargetShadowCss(extras);
  const { outerStyle, innerTransformStyle } = getTargetCanvasStyles(
    extras,
    Boolean(activeBackgroundImageUrl)
  );

  const digitColor = resolveDisplayDigitColor({
    isOvertime: sample.isOvertime,
    activeAlertLevel: sample.alertLevel,
    prefs,
  });

  const formattedClock = useMemo(() => formatClock(new Date(), undefined, prefs), [prefs]);
  const formattedDate = useMemo(() => formatDate(new Date(), prefs), [prefs]);

  const getZoneForLocation = (
    loc?: string,
    defaultZone: 'Top' | 'Middle' | 'Bottom' = 'Top'
  ): 'Top' | 'Middle' | 'Bottom' => {
    if (!loc) return defaultZone;
    if (loc === 'Top' || loc === 'High' || loc === 'Left') return 'Top';
    if (loc === 'Middle') return 'Middle';
    if (loc === 'Bottom' || loc === 'Low' || loc === 'Right') return 'Bottom';
    return defaultZone;
  };

  const renderElementNode = (id: string): React.ReactNode => {
    switch (id) {
      case 'countdown': {
        if (countdownCfg.visible === false) return null;
        return (
          <div
            key="countdown"
            className={`tracking-tighter tabular-nums leading-none text-center whitespace-nowrap ${
              activeBackgroundImageUrl && !textShadowStyle
                ? 'drop-shadow-[0_6px_28px_rgba(0,0,0,0.9)]'
                : ''
            }`}
            style={{
              color: digitColor,
              fontFamily: resolveFontFamily(countdownCfg.font),
              ...resolveFontStyleCss(countdownCfg.fontStyle),
              fontSize: `${Math.round(230.4 * countdownScale)}px`,
              textShadow: textShadowStyle,
              transform: getElementOffsetTransform(countdownCfg, 4),
            }}
          >
            {renderTimeWithColonOffset(sample.timeText, colonVert, digitSpacing, colonHoriz)}
          </div>
        );
      }

      case 'name': {
        if (nameCfg.visible === false) return null;
        return (
          <div
            key="name"
            className="flex flex-col items-center text-center max-w-[90%]"
            style={{
              fontFamily: resolveFontFamily(nameCfg.font),
              ...resolveFontStyleCss(nameCfg.fontStyle),
              textShadow: textShadowStyle,
              transform: getElementOffsetTransform(nameCfg, 3.5),
            }}
          >
            <span
              className="text-white truncate max-w-full leading-tight"
              style={{ fontSize: `${Math.round(43.5 * nameScale)}px` }}
            >
              Sunday Message
            </span>
          </div>
        );
      }

      case 'message': {
        if (!showSampleMessage || messageCfg.visible === false) return null;
        return (
          <div
            key="message"
            className="px-6 py-2 rounded-xl bg-amber-500/20 border-2 border-amber-400 text-amber-200 text-center max-w-[85%]"
            style={{
              fontFamily: resolveFontFamily(messageCfg.font),
              ...resolveFontStyleCss(messageCfg.fontStyle),
              fontSize: `${Math.round(42 * messageScale)}px`,
              textShadow: textShadowStyle,
              transform: getElementOffsetTransform(messageCfg, 3.5),
            }}
          >
            Stage Message Preview
          </div>
        );
      }

      case 'clock': {
        if (!clockCfg.visible) return null;
        return (
          <div
            key="clock"
            className="tabular-nums text-neutral-100 leading-tight"
            style={{
              fontFamily: resolveFontFamily(clockCfg.font),
              ...resolveFontStyleCss(clockCfg.fontStyle),
              fontSize: `${Math.round(38.4 * clockScale)}px`,
              textShadow: textShadowStyle,
              transform: getElementOffsetTransform(clockCfg, 3.5),
            }}
          >
            {formattedClock}
          </div>
        );
      }

      case 'date': {
        if (!dateCfg.visible) return null;
        return (
          <div
            key="date"
            className="text-neutral-200 leading-tight"
            style={{
              fontFamily: resolveFontFamily(dateCfg.font),
              ...resolveFontStyleCss(dateCfg.fontStyle),
              fontSize: `${Math.round(32 * dateScale)}px`,
              textShadow: textShadowStyle,
              transform: getElementOffsetTransform(dateCfg, 3.5),
            }}
          >
            {formattedDate}
          </div>
        );
      }

      case 'progress_bar': {
        if (!showProgressBar) return null;
        return (
          <div
            key="progress_bar"
            className="bg-neutral-900/85 rounded-full overflow-hidden border border-white/10 mx-auto"
            style={{
              width: `${progressBarWidthPct}%`,
              height: `${progressBarHeightPx}px`,
              transform: getElementOffsetTransform(progressBarCfg, 3),
            }}
          >
            <div
              className={`h-full ${
                sample.isOvertime || sample.alertLevel === 'danger'
                  ? 'bg-red-500'
                  : sample.alertLevel === 'warning'
                  ? 'bg-amber-500'
                  : 'bg-emerald-500'
              }`}
              style={{ width: `${sample.progressPercent}%` }}
            />
          </div>
        );
      }

      case 'timer_list': {
        if (!timerListCfg.visible) return null;
        const listScale = Math.max(0.3, (timerListCfg.sizePercent ?? 33) / 33);
        return (
          <div
            key="timer_list"
            className="px-5 py-2 rounded-lg bg-black/75 border border-white/15 flex items-center gap-6 text-neutral-200"
            style={{
              fontFamily: resolveFontFamily(timerListCfg.font),
              ...resolveFontStyleCss(timerListCfg.fontStyle),
              fontSize: `${Math.round(24 * listScale)}px`,
              transform: getElementOffsetTransform(timerListCfg, 3),
            }}
          >
            <span className="text-cyan-300 font-semibold">1. Opening · 05:00</span>
            <span>2. Message · 25:00</span>
          </div>
        );
      }

      default:
        return null;
    }
  };

  const elementZones: Array<{ id: string; zone: 'Top' | 'Middle' | 'Bottom' }> = [
    { id: 'message', zone: getZoneForLocation(messageCfg.location, 'Top') },
    { id: 'clock', zone: getZoneForLocation(clockCfg.location, 'Top') },
    { id: 'date', zone: getZoneForLocation(dateCfg.location, 'Top') },
    { id: 'countdown', zone: getZoneForLocation(countdownCfg.location, 'Middle') },
    { id: 'name', zone: getZoneForLocation(nameCfg.location, 'Bottom') },
    { id: 'progress_bar', zone: getZoneForLocation(progressBarLocation, 'Bottom') },
    { id: 'timer_list', zone: getZoneForLocation(timerListCfg.location, 'Bottom') },
  ];

  const topNodes = elementZones
    .filter((e) => e.zone === 'Top')
    .map((e) => renderElementNode(e.id))
    .filter(Boolean);
  const middleNodes = elementZones
    .filter((e) => e.zone === 'Middle')
    .map((e) => renderElementNode(e.id))
    .filter(Boolean);
  const bottomNodes = elementZones
    .filter((e) => e.zone === 'Bottom')
    .map((e) => renderElementNode(e.id))
    .filter(Boolean);

  const sampleTiles = [
    { name: 'Main Stage', time: sample.timeText, pct: sample.progressPercent, active: true },
    { name: 'Worship', time: '00:14:20', pct: 45, active: false },
    { name: 'Announcements', time: '00:04:00', pct: 20, active: false },
    { name: 'Closing', time: '00:05:00', pct: 0, active: false },
  ];

  return (
    <div
      className={`rounded-xl border px-3 py-2 flex items-center gap-3.5 ${
        isDark
          ? 'bg-[#0b1019]/95 border-[#243147]'
          : 'bg-slate-100/95 border-slate-300 shadow-xs'
      }`}
    >
      {/* Very Tiny 16:9 Live Preview Window (~188x106 px) */}
      <div
        className={`relative shrink-0 rounded-lg overflow-hidden border shadow-md select-none ${
          isDark ? 'border-[#2c3a54] bg-black' : 'border-slate-400 bg-black'
        }`}
        style={{
          width: `${TINY_PREVIEW_WIDTH}px`,
          height: `${TINY_PREVIEW_HEIGHT}px`,
        }}
        title={`Live Preview — ${TARGET_LABELS[targetTab]}`}
      >
        <div
          style={{
            width: `${VIRTUAL_WIDTH}px`,
            height: `${VIRTUAL_HEIGHT}px`,
            transform: `scale(${TINY_SCALE})`,
            transformOrigin: 'top left',
          }}
        >
          <div
            className={`w-full h-full bg-black text-white flex flex-col justify-between p-12 select-none relative overflow-hidden ${
              borderCfg.visible ? 'border-4 border-cyan-500/80' : ''
            }`}
            style={outerStyle}
          >
            {activeBackgroundImageUrl && (
              <BackgroundMedia
                src={activeBackgroundImageUrl}
                mediaType={activeBackgroundMedia.mediaType}
                fileName={activeBackgroundMedia.fileName}
                fit={backgroundFit}
                opacity={backgroundOpacity}
                gpuLayer={false}
              />
            )}

            {activeLogoUrl && (
              <img
                src={activeLogoUrl}
                alt="Logo"
                draggable={false}
                className={`absolute z-20 object-contain pointer-events-none select-none ${getLogoLocationClasses(
                  logoCfg.location
                )}`}
                style={{
                  height: `${Math.round(56 * logoScale)}px`,
                  maxWidth: `${Math.round(220 * logoScale)}px`,
                  transform: getElementOffsetTransform(logoCfg, 3),
                }}
              />
            )}

            <div
              className="relative z-10 flex-1 flex flex-col justify-between w-full h-full min-h-0"
              style={innerTransformStyle}
            >
              {targetTab === 'multitimer' ? (
                <div className="flex-1 flex flex-col justify-between gap-5">
                  <div className="flex items-center justify-between px-2">
                    {clockCfg.visible && (
                      <div
                        className="tabular-nums text-neutral-100"
                        style={{
                          fontFamily: resolveFontFamily(clockCfg.font),
                          ...resolveFontStyleCss(clockCfg.fontStyle),
                          fontSize: `${Math.round(32 * clockScale)}px`,
                          textShadow: textShadowStyle,
                        }}
                      >
                        {formattedClock}
                      </div>
                    )}
                    {dateCfg.visible && (
                      <div
                        className="text-neutral-200 ml-auto"
                        style={{
                          fontFamily: resolveFontFamily(dateCfg.font),
                          ...resolveFontStyleCss(dateCfg.fontStyle),
                          fontSize: `${Math.round(26 * dateScale)}px`,
                          textShadow: textShadowStyle,
                        }}
                      >
                        {formattedDate}
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-6 flex-1 min-h-0">
                    {sampleTiles.map((tile) => (
                      <div
                        key={tile.name}
                        className={`rounded-2xl border-2 px-6 py-4 flex flex-col justify-between bg-black/65 ${
                          tile.active ? 'border-cyan-400/70' : 'border-white/15'
                        }`}
                      >
                        {nameCfg.visible !== false && (
                          <div
                            className="text-white truncate"
                            style={{
                              fontFamily: resolveFontFamily(nameCfg.font),
                              ...resolveFontStyleCss(nameCfg.fontStyle),
                              fontSize: `${Math.round(34 * nameScale)}px`,
                              textShadow: textShadowStyle,
                            }}
                          >
                            {tile.name}
                          </div>
                        )}
                        {countdownCfg.visible !== false && (
                          <div
                            className="tabular-nums leading-none text-center"
                            style={{
                              color: tile.active ? digitColor : '#ffffff',
                              fontFamily: resolveFontFamily(countdownCfg.font),
                              ...resolveFontStyleCss(countdownCfg.fontStyle),
                              fontSize: `${Math.round(115 * countdownScale)}px`,
                              textShadow: textShadowStyle,
                            }}
                          >
                            {renderTimeWithColonOffset(
                              tile.time,
                              colonVert,
                              digitSpacing,
                              colonHoriz
                            )}
                          </div>
                        )}
                        {showProgressBar && (
                          <div className="w-full h-3 bg-neutral-900 rounded-full overflow-hidden">
                            <div
                              className="h-full bg-emerald-500"
                              style={{ width: `${tile.pct}%` }}
                            />
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex flex-col items-center justify-center gap-3 w-full min-h-[40px]">
                    {topNodes}
                  </div>
                  <div className="flex-1 flex flex-col items-center justify-center gap-4 my-2 w-full">
                    {middleNodes}
                  </div>
                  <div className="flex flex-col items-center justify-center gap-3 w-full min-h-[40px]">
                    {bottomNodes}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Compact Live Preview Info & Quick Sample Controls */}
      <div className="flex-1 min-w-0 flex flex-col justify-between gap-2">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5 min-w-0">
            <Monitor className={`w-3.5 h-3.5 shrink-0 ${isDark ? 'text-cyan-400' : 'text-cyan-700'}`} />
            <span
              className={`text-[11.5px] font-semibold truncate ${
                isDark ? 'text-neutral-100' : 'text-slate-900'
              }`}
            >
              Tiny Live Preview
            </span>
            <span
              className={`text-[10.5px] font-medium truncate ${
                isDark ? 'text-neutral-400' : 'text-slate-600'
              }`}
            >
              · {TARGET_LABELS[targetTab]}
            </span>
          </div>

          {hasUnappliedChanges && (
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border shrink-0 ${
                isDark
                  ? 'bg-amber-950/50 border-amber-500/40 text-amber-300'
                  : 'bg-amber-50 border-amber-400 text-amber-800'
              }`}
            >
              Staged (click Apply to save)
            </span>
          )}
        </div>

        <div
          className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] ${
            isDark ? 'text-neutral-300' : 'text-slate-700'
          }`}
        >
          <span>
            Countdown:{' '}
            <strong className={isDark ? 'text-cyan-300' : 'text-cyan-800'}>
              {countdownSizePercent}%
            </strong>
          </span>
          <span>
            Font:{' '}
            <strong className={isDark ? 'text-neutral-100' : 'text-slate-900'}>
              {countdownCfg.font || 'Bebas Neue'}
            </strong>
          </span>
          <span>
            Offset:{' '}
            <strong className="font-mono">
              V{countdownCfg.vert ?? 0} / H{countdownCfg.horiz ?? 0}
            </strong>
          </span>
          <span>
            Spacing:{' '}
            <strong className="font-mono">
              {digitSpacing}
              {colonHoriz !== 0 ? ` (:${colonHoriz})` : ''}
            </strong>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {SAMPLE_MODES.map((m) => {
            const active = sampleMode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => setSampleMode(m.id)}
                className={`px-2 py-0.5 rounded text-[10px] font-mono tabular-nums border transition-colors cursor-pointer ${
                  active
                    ? isDark
                      ? 'bg-cyan-500/20 border-cyan-500/60 text-cyan-200 font-semibold'
                      : 'bg-cyan-700 border-cyan-700 text-white font-semibold'
                    : isDark
                    ? 'bg-[#121722] border-[#253145] text-neutral-300 hover:text-white'
                    : 'bg-white border-slate-300 text-slate-700 hover:text-slate-900'
                }`}
              >
                {m.label}
              </button>
            );
          })}

          {targetTab !== 'multitimer' && (
            <button
              type="button"
              onClick={() => setShowSampleMessage((v) => !v)}
              className={`ml-1 px-2 py-0.5 rounded text-[10px] border transition-colors cursor-pointer ${
                showSampleMessage
                  ? isDark
                    ? 'bg-amber-500/20 border-amber-500/60 text-amber-200 font-semibold'
                    : 'bg-amber-600 border-amber-600 text-white font-semibold'
                  : isDark
                  ? 'bg-[#121722] border-[#253145] text-neutral-300 hover:text-white'
                  : 'bg-white border-slate-300 text-slate-700 hover:text-slate-900'
              }`}
              title="Toggle sample Stage Message in tiny preview"
            >
              {showSampleMessage ? 'Hide Msg' : 'Test Msg'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
