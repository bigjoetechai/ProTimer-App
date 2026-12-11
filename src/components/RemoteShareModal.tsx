/**
 * Global Remote Live Share Modal (Google Cloud Run Free-Tier Relay).
 *
 * Works immediately in compiled Electron desktop apps (Windows, macOS, Linux) and browsers
 * with zero login popups:
 * - One click generates a worldwide shareable HTTPS link (`https://<cloud-run-url>/?live=<roomId>`)
 *   plus a scannable QR code so anyone on Earth can monitor the active timer and full cue list live.
 * - Includes Cloud Run server configuration, connection testing, and a 1-command self-host deploy helper.
 */

import React, { useEffect, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  Globe,
  X,
  Copy,
  Check,
  ExternalLink,
  Radio,
  PauseCircle,
  PlayCircle,
  Trash2,
  RefreshCw,
  ListChecks,
  Settings2,
  AlertCircle,
  Loader2,
  Cloud,
  Users,
  CheckCircle2,
  KeyRound,
  Terminal,
} from 'lucide-react';
import { useTheme } from '../hooks';
import {
  buildLiveViewerUrl,
  CloudHealthResult,
  cloudLiveService,
  getDefaultCloudServerUrl,
  getPublicViewerBaseUrl,
  LiveBroadcastInput,
  LiveRoomDoc,
  setPublicViewerBaseUrl,
} from '../services/cloudLiveService';

interface RemoteShareModalProps {
  isOpen: boolean;
  onClose: () => void;
  activeRoom: LiveRoomDoc | null;
  onActiveRoomChange: (room: LiveRoomDoc | null) => void;
  broadcastInput: LiveBroadcastInput;
}

const GCLOUD_DEPLOY_SNIPPET = `gcloud run deploy protimer-live \\
  --source . \\
  --region us-central1 \\
  --allow-unauthenticated \\
  --max-instances 1 \\
  --min-instances 0 \\
  --memory 256Mi \\
  --cpu 1 \\
  --timeout 3600`;

export const RemoteShareModal: React.FC<RemoteShareModalProps> = ({
  isOpen,
  onClose,
  activeRoom,
  onActiveRoomChange,
  broadcastInput,
}) => {
  const { isDark } = useTheme();
  const [rooms, setRooms] = useState<LiveRoomDoc[]>(() => cloudLiveService.listSessionRooms());
  const [viewerCount, setViewerCount] = useState<number>(() =>
    activeRoom ? cloudLiveService.getViewerCount(activeRoom.roomId) : 0
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [titleInput, setTitleInput] = useState(
    activeRoom?.title || broadcastInput.listName || 'ProTimer Live'
  );
  const [showSchedule, setShowSchedule] = useState<boolean>(activeRoom?.showSchedule ?? true);
  const [showHostSettings, setShowHostSettings] = useState(false);
  const [showDeployHelp, setShowDeployHelp] = useState(false);

  const [viewerBaseUrl, setViewerBaseUrl] = useState<string>(() => getPublicViewerBaseUrl());
  const [relayKeyInput, setRelayKeyInput] = useState<string>(() =>
    cloudLiveService.getRelayAccessKey()
  );
  const [healthStatus, setHealthStatus] = useState<CloudHealthResult | null>(null);
  const [testingServer, setTestingServer] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setRooms(cloudLiveService.listSessionRooms());
    if (activeRoom) {
      setViewerCount(cloudLiveService.getViewerCount(activeRoom.roomId));
    }
  }, [isOpen, activeRoom?.roomId]);

  useEffect(() => {
    return cloudLiveService.subscribeViewerCount((roomId, count) => {
      if (activeRoom && roomId === activeRoom.roomId) {
        setViewerCount(count);
      }
    });
  }, [activeRoom?.roomId]);

  useEffect(() => {
    if (activeRoom) {
      setTitleInput(activeRoom.title || broadcastInput.listName || 'ProTimer Live');
      setShowSchedule(activeRoom.showSchedule);
    } else if (broadcastInput.listName) {
      setTitleInput(broadcastInput.listName);
    }
  }, [activeRoom?.roomId, broadcastInput.listName]);

  if (!isOpen) return null;

  const liveUrl = activeRoom ? buildLiveViewerUrl(activeRoom.roomId, viewerBaseUrl) : '';

  const handleTestAndSaveHost = async () => {
    setTestingServer(true);
    setErrorMsg(null);
    cloudLiveService.setRelayAccessKey(relayKeyInput);
    const normalized = setPublicViewerBaseUrl(viewerBaseUrl);
    setViewerBaseUrl(normalized);

    const result = await cloudLiveService.testCloudServerConnection(normalized);
    setHealthStatus(result);
    setTestingServer(false);
    if (!result.ok && result.error) {
      setErrorMsg(result.error);
    }
  };

  const handleResetDefaultServer = () => {
    const def = getDefaultCloudServerUrl();
    const normalized = setPublicViewerBaseUrl(def);
    setViewerBaseUrl(normalized);
    setHealthStatus(null);
    setErrorMsg(null);
  };

  const handleCreateLiveLink = async () => {
    setBusyAction('create');
    setErrorMsg(null);
    try {
      cloudLiveService.setRelayAccessKey(relayKeyInput);
      const created = await cloudLiveService.createLiveRoom({
        title: titleInput.trim() || broadcastInput.listName || 'ProTimer Live',
        showSchedule,
        input: broadcastInput,
      });
      onActiveRoomChange(created);
      setViewerCount(0);
      setRooms(cloudLiveService.listSessionRooms());
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create Global Live link.';
      setErrorMsg(msg);
      if (msg.toLowerCase().includes('relay access key')) {
        setShowHostSettings(true);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleLive = async () => {
    if (!activeRoom) return;
    setBusyAction('toggle-live');
    setErrorMsg(null);
    try {
      const nextIsLive = !activeRoom.isLive;
      const updated = await cloudLiveService.updateRoomSettings(
        activeRoom.roomId,
        { isLive: nextIsLive, title: titleInput.trim() || activeRoom.title },
        activeRoom
      );
      onActiveRoomChange(updated);
      setRooms(cloudLiveService.listSessionRooms());
      if (nextIsLive) {
        await cloudLiveService.syncLiveState(activeRoom.roomId, broadcastInput, {
          isLive: true,
          showSchedule: updated.showSchedule,
          title: updated.title,
          force: true,
        });
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update broadcast status.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleSchedule = async () => {
    const nextShow = !showSchedule;
    setShowSchedule(nextShow);
    if (!activeRoom) return;
    setBusyAction('toggle-schedule');
    setErrorMsg(null);
    try {
      const updated = await cloudLiveService.updateRoomSettings(
        activeRoom.roomId,
        { showSchedule: nextShow },
        activeRoom
      );
      onActiveRoomChange(updated);
      setRooms(cloudLiveService.listSessionRooms());
      if (updated.isLive && nextShow) {
        await cloudLiveService.syncLiveState(activeRoom.roomId, broadcastInput, {
          isLive: true,
          showSchedule: true,
          title: updated.title,
          force: true,
        });
      }
    } catch (err) {
      setShowSchedule(!nextShow);
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update schedule visibility.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveTitle = async () => {
    if (!activeRoom) return;
    const trimmed = titleInput.trim();
    if (!trimmed || trimmed === activeRoom.title) return;
    setBusyAction('title');
    setErrorMsg(null);
    try {
      const updated = await cloudLiveService.updateRoomSettings(
        activeRoom.roomId,
        { title: trimmed },
        activeRoom
      );
      onActiveRoomChange(updated);
      setRooms(cloudLiveService.listSessionRooms());
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to rename link.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSelectRoom = async (room: LiveRoomDoc) => {
    setBusyAction(`select:${room.roomId}`);
    setErrorMsg(null);
    try {
      onActiveRoomChange(room);
      setViewerCount(cloudLiveService.getViewerCount(room.roomId));
      if (room.isLive) {
        await cloudLiveService.syncLiveState(room.roomId, broadcastInput, {
          isLive: true,
          showSchedule: room.showSchedule,
          title: room.title,
          force: true,
        });
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to switch link.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteRoom = async (roomId: string) => {
    setBusyAction(`delete:${roomId}`);
    setErrorMsg(null);
    try {
      await cloudLiveService.deleteLiveRoom(roomId);
      setRooms(cloudLiveService.listSessionRooms());
      if (activeRoom?.roomId === roomId) {
        onActiveRoomChange(null);
        setViewerCount(0);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete live link.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopy = async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2000);
    } catch {
      setErrorMsg('Clipboard access blocked. Please select and copy the URL manually.');
    }
  };

  const panelBorder = isDark ? 'border-white/[0.09]' : 'border-slate-300/80';
  const mutedText = isDark ? 'text-neutral-400' : 'text-slate-600';

  return (
    <div
      className="fixed inset-0 z-[210] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`glass-card w-full max-w-2xl max-h-[90vh] flex flex-col rounded-2xl overflow-hidden text-xs ${
          isDark ? 'text-neutral-100' : 'text-slate-900'
        }`}
      >
        {/* Header */}
        <div className={`px-5 py-3.5 border-b flex items-center justify-between gap-4 ${panelBorder}`}>
          <div className="flex items-center gap-2.5 min-w-0">
            <Globe className={`w-4 h-4 shrink-0 ${isDark ? 'text-cyan-400' : 'text-cyan-700'}`} />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold truncate">Global Live Link (Cloud Run)</h2>
              <p className={`text-[11px] truncate ${mutedText}`}>
                Real-time worldwide timer &amp; cue list for phones — no login required
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Global Live Link dialog"
            className="glass-btn glass-btn-subtle w-7 h-7 rounded-full flex items-center justify-center cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-5">
          {errorMsg && (
            <div
              className={`px-3.5 py-2.5 rounded-xl border flex items-start gap-2.5 text-xs ${
                isDark
                  ? 'bg-red-950/50 border-red-500/40 text-red-200'
                  : 'bg-red-50 border-red-300 text-red-800'
              }`}
            >
              <AlertCircle className={`w-4 h-4 shrink-0 mt-0.5 ${isDark ? 'text-red-400' : 'text-red-600'}`} />
              <span className="leading-relaxed break-words">{errorMsg}</span>
            </div>
          )}

          {/* Cloud Run Server Bar */}
          <div className={`flex flex-wrap items-center justify-between gap-3 pb-3 border-b ${panelBorder}`}>
            <div className={`flex items-center gap-2 min-w-0 text-[11px] ${mutedText}`}>
              <Cloud className={`w-3.5 h-3.5 shrink-0 ${isDark ? 'text-cyan-400' : 'text-cyan-700'}`} />
              <span className="truncate font-mono">{viewerBaseUrl}</span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setShowHostSettings((v) => !v);
                  if (!showHostSettings) setShowDeployHelp(false);
                }}
                className={`glass-btn px-2.5 py-1 rounded-full text-[11px] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
                  showHostSettings ? 'glass-btn-cyan-active' : 'glass-btn-subtle'
                }`}
              >
                <Settings2 className="w-3 h-3" />
                <span>Cloud Server</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowDeployHelp((v) => !v);
                  if (!showDeployHelp) setShowHostSettings(false);
                }}
                className={`glass-btn px-2.5 py-1 rounded-full text-[11px] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
                  showDeployHelp ? 'glass-btn-cyan-active' : 'glass-btn-subtle'
                }`}
              >
                <Terminal className="w-3 h-3" />
                <span>Self-Host Free</span>
              </button>
            </div>
          </div>

          {/* Cloud Run Server Settings Drawer */}
          {showHostSettings && (
            <div
              className={`p-3.5 rounded-xl border space-y-3 ${panelBorder} ${
                isDark ? 'bg-black/25' : 'bg-white/55'
              }`}
            >
              <div className="space-y-1">
                <label className="block text-[11px] font-medium">
                  Google Cloud Run Server URL
                </label>
                <p className={`text-[11px] ${mutedText}`}>
                  Point ProTimer to your own free Google Cloud Run URL (or keep the default hosted server).
                </p>
                <div className="flex items-center gap-2">
                  <input
                    type="url"
                    value={viewerBaseUrl}
                    onChange={(e) => setViewerBaseUrl(e.target.value)}
                    placeholder="https://protimer-live-xxxxx-uc.a.run.app"
                    className="glass-input flex-1 px-3 py-1.5 rounded-lg text-xs font-mono focus:outline-hidden focus:border-cyan-400"
                  />
                  <button
                    type="button"
                    onClick={handleResetDefaultServer}
                    className="glass-btn glass-btn-subtle px-2.5 py-1.5 rounded-lg text-[11px] cursor-pointer whitespace-nowrap"
                  >
                    Default
                  </button>
                </div>
              </div>

              <div className="space-y-1">
                <label className="flex items-center gap-1.5 text-[11px] font-medium">
                  <KeyRound className={`w-3 h-3 ${isDark ? 'text-cyan-400' : 'text-cyan-700'}`} />
                  <span>Optional Relay Access Key</span>
                </label>
                <input
                  type="password"
                  value={relayKeyInput}
                  onChange={(e) => setRelayKeyInput(e.target.value)}
                  placeholder="Leave blank unless you set PROTIMER_CLOUD_KEY on Cloud Run"
                  className="glass-input w-full px-3 py-1.5 rounded-lg text-xs focus:outline-hidden focus:border-cyan-400"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="text-[11px]">
                  {healthStatus?.ok ? (
                    <span className={`inline-flex items-center gap-1.5 font-medium ${isDark ? 'text-emerald-400' : 'text-emerald-700'}`}>
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>
                        Connected ({healthStatus.latencyMs}ms)
                        {healthStatus.requiresRelayKey ? ' · Relay key active' : ''}
                      </span>
                    </span>
                  ) : healthStatus && !healthStatus.ok ? (
                    <span className={isDark ? 'text-red-400' : 'text-red-700 font-medium'}>Connection check failed</span>
                  ) : (
                    <span className={mutedText}>Click Test &amp; Save to verify your server</span>
                  )}
                </div>
                <button
                  type="button"
                  disabled={testingServer}
                  onClick={() => void handleTestAndSaveHost()}
                  className="glass-btn glass-btn-cyan-active px-3.5 py-1.5 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap disabled:opacity-60"
                >
                  {testingServer && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{testingServer ? 'Testing...' : 'Test & Save'}</span>
                </button>
              </div>
            </div>
          )}

          {/* Free Self-Host on Google Cloud Run Quick Guide */}
          {showDeployHelp && (
            <div
              className={`p-3.5 rounded-xl border space-y-2.5 ${panelBorder} ${
                isDark ? 'bg-black/25' : 'bg-white/55'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold">
                  Host Your Own Permanent Free Cloud Run Server ($0/mo Always Free Tier)
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopy(GCLOUD_DEPLOY_SNIPPET, 'gcloud')}
                  className="glass-btn glass-btn-subtle px-2.5 py-1 rounded-lg text-[11px] inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                >
                  {copiedId === 'gcloud' ? (
                    <>
                      <Check className={`w-3 h-3 ${isDark ? 'text-emerald-400' : 'text-emerald-600'}`} />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3" />
                      <span>Copy Command</span>
                    </>
                  )}
                </button>
              </div>
              <p className={`text-[11px] leading-relaxed ${mutedText}`}>
                Run this once inside Google Cloud Shell in your ProTimer repository, then paste the
                resulting <span className="font-mono">https://...run.app</span> URL under{' '}
                <strong>Cloud Server</strong> above:
              </p>
              <pre
                className={`p-2.5 rounded-lg text-[11px] font-mono overflow-x-auto leading-relaxed ${
                  isDark ? 'bg-black/50 text-cyan-200' : 'bg-slate-900 text-cyan-200'
                }`}
              >
                {GCLOUD_DEPLOY_SNIPPET}
              </pre>
            </div>
          )}

          {/* Broadcast Title & Schedule Visibility Controls */}
          <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-3 items-end">
            <div className="space-y-1.5">
              <label className={`block text-[11px] font-medium ${mutedText}`}>
                Broadcast Event Title (shown to remote viewers)
              </label>
              <input
                type="text"
                maxLength={140}
                value={titleInput}
                onChange={(e) => setTitleInput(e.target.value)}
                onBlur={() => void handleSaveTitle()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleSaveTitle();
                }}
                placeholder="e.g. Sunday Service — Main Hall"
                className="glass-input w-full px-3 py-2 rounded-xl text-xs focus:outline-hidden focus:border-cyan-400"
              />
            </div>

            <button
              type="button"
              disabled={busyAction === 'toggle-schedule'}
              onClick={() => void handleToggleSchedule()}
              className={`px-3.5 py-2 rounded-xl border text-xs font-medium inline-flex items-center gap-2 cursor-pointer transition-colors whitespace-nowrap ${
                showSchedule
                  ? isDark
                    ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-200'
                    : 'bg-cyan-50 border-cyan-400 text-cyan-900'
                  : isDark
                  ? 'bg-white/[0.04] border-white/10 text-neutral-400'
                  : 'bg-slate-100 border-slate-300 text-slate-600'
              }`}
            >
              <ListChecks className="w-3.5 h-3.5" />
              <span>{showSchedule ? 'Schedule Visible' : 'Timer Only'}</span>
            </button>
          </div>

          {/* Active Link Panel OR Create New Link CTA */}
          {activeRoom ? (
            <div
              className={`p-4 rounded-xl border space-y-4 ${panelBorder} ${
                isDark ? 'bg-black/25' : 'bg-white/55'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold">
                  <Radio
                    className={`w-4 h-4 ${
                      activeRoom.isLive
                        ? isDark ? 'text-emerald-400' : 'text-emerald-600'
                        : isDark ? 'text-amber-400' : 'text-amber-600'
                    }`}
                  />
                  <span>
                    {activeRoom.isLive
                      ? `Broadcasting "${broadcastInput.listName}" Live Worldwide`
                      : 'Broadcast Paused (Viewers See Offline)'}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busyAction === 'toggle-live'}
                    onClick={() => void handleToggleLive()}
                    className={`glass-btn px-3 py-1.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
                      activeRoom.isLive ? 'glass-btn-amber' : 'glass-btn-emerald-active'
                    }`}
                  >
                    {activeRoom.isLive ? (
                      <>
                        <PauseCircle className="w-3.5 h-3.5" />
                        <span>Pause Broadcast</span>
                      </>
                    ) : (
                      <>
                        <PlayCircle className="w-3.5 h-3.5" />
                        <span>Resume Live</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    disabled={busyAction === 'create'}
                    onClick={() => void handleCreateLiveLink()}
                    title="Generate a fresh new private link"
                    className="glass-btn glass-btn-subtle px-3 py-1.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${busyAction === 'create' ? 'animate-spin' : ''}`}
                    />
                    <span>New Link</span>
                  </button>
                </div>
              </div>

              {/* Link + QR Layout */}
              <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-4 items-center">
                <div className="space-y-2.5 min-w-0">
                  <div className={`text-[11px] ${mutedText}`}>
                    Share this link or QR code so anyone on Earth can watch the live timer
                    {showSchedule ? ' and schedule' : ''} on their phone:
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      readOnly
                      value={liveUrl}
                      onFocus={(e) => e.currentTarget.select()}
                      className="glass-input flex-1 min-w-0 px-3 py-2 rounded-xl text-xs font-mono select-all"
                    />
                    <button
                      type="button"
                      onClick={() => void handleCopy(liveUrl, 'active')}
                      className="glass-btn glass-btn-cyan-active px-3.5 py-2 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap"
                    >
                      {copiedId === 'active' ? (
                        <>
                          <Check className="w-3.5 h-3.5" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          <span>Copy Link</span>
                        </>
                      )}
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-3 pt-1">
                    <a
                      href={liveUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={`inline-flex items-center gap-1.5 text-xs font-medium underline-offset-2 hover:underline ${
                        isDark ? 'text-cyan-400 hover:text-cyan-300' : 'text-cyan-700 hover:text-cyan-800'
                      }`}
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>Open Remote Viewer Preview</span>
                    </a>
                    <span aria-hidden="true" className={mutedText}>
                      ·
                    </span>
                    <span className={`inline-flex items-center gap-1 text-[11px] font-mono tabular-nums ${mutedText}`}>
                      <Users className="w-3 h-3" />
                      <span>{viewerCount} watching</span>
                    </span>
                    <span aria-hidden="true" className={mutedText}>
                      ·
                    </span>
                    <span className={`text-[11px] font-mono tabular-nums ${mutedText}`}>
                      {broadcastInput.timers.length} cue{broadcastInput.timers.length === 1 ? '' : 's'} synced
                    </span>
                  </div>
                </div>

                <div className="p-2.5 rounded-xl bg-white shadow-sm self-center justify-self-center shrink-0">
                  <QRCodeSVG value={liveUrl} size={108} level="M" />
                </div>
              </div>
            </div>
          ) : (
            <div
              className={`p-5 rounded-xl border text-center space-y-3 ${panelBorder} ${
                isDark ? 'bg-black/20' : 'bg-white/50'
              }`}
            >
              <p className={`text-xs ${mutedText}`}>
                Ready to share{' '}
                <strong className={isDark ? 'text-white' : 'text-slate-900'}>
                  {broadcastInput.listName}
                </strong>{' '}
                ({broadcastInput.timers.length} cues) live worldwide over Google Cloud Run.
              </p>
              <button
                type="button"
                disabled={busyAction === 'create'}
                onClick={() => void handleCreateLiveLink()}
                className="glass-btn glass-btn-cyan-active px-5 py-2.5 rounded-full text-xs font-semibold inline-flex items-center gap-2 cursor-pointer disabled:opacity-60"
              >
                {busyAction === 'create' ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Radio className="w-4 h-4" />
                )}
                <span>
                  {busyAction === 'create' ? 'Generating Live Link...' : 'Generate Global Live Link'}
                </span>
              </button>
            </div>
          )}

          {/* Session Links History */}
          {rooms.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className={`text-[11px] font-semibold ${mutedText}`}>
                  Active Session Links ({rooms.length})
                </span>
              </div>

              <div
                className={`divide-y border rounded-xl overflow-hidden ${panelBorder} ${
                  isDark ? 'divide-white/[0.06]' : 'divide-slate-200'
                }`}
              >
                {rooms.map((room) => {
                  const isSelected = activeRoom?.roomId === room.roomId;
                  const url = buildLiveViewerUrl(room.roomId, viewerBaseUrl);
                  return (
                    <div
                      key={room.roomId}
                      className={`px-3.5 py-2.5 flex items-center justify-between gap-3 ${
                        isSelected ? (isDark ? 'bg-cyan-500/10' : 'bg-cyan-50/80') : ''
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-medium truncate">{room.title}</span>
                          <span
                            className={`text-[11px] font-medium ${
                              room.isLive ? (isDark ? 'text-emerald-400' : 'text-emerald-700') : mutedText
                            }`}
                          >
                            {room.isLive ? 'Live' : 'Paused'}
                          </span>
                        </div>
                        <div className={`text-[11px] font-mono truncate ${mutedText}`}>
                          {room.listName} · {room.roomId}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {!isSelected && (
                          <button
                            type="button"
                            disabled={busyAction === `select:${room.roomId}`}
                            onClick={() => void handleSelectRoom(room)}
                            className="glass-btn glass-btn-subtle px-2.5 py-1 rounded-full text-[11px] cursor-pointer whitespace-nowrap"
                          >
                            Use Link
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleCopy(url, room.roomId)}
                          title="Copy viewer link"
                          className="glass-btn glass-btn-subtle p-1.5 rounded-full cursor-pointer"
                        >
                          {copiedId === room.roomId ? (
                            <Check className={`w-3.5 h-3.5 ${isDark ? 'text-emerald-400' : 'text-emerald-600'}`} />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={busyAction === `delete:${room.roomId}`}
                          onClick={() => void handleDeleteRoom(room.roomId)}
                          title="End & delete link"
                          className={`glass-btn glass-btn-subtle p-1.5 rounded-full cursor-pointer ${
                            isDark ? 'text-red-400 hover:text-red-300' : 'text-red-600 hover:text-red-700'
                          }`}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
