/**
 * Global Remote Live Share Modal (Firebase Firestore + Google Sign-In).
 *
 * - Operators sign in with Google to create, resume, pause, or delete persistent
 *   live timer broadcast rooms stored directly in Cloud Firestore.
 * - Remote viewers anywhere in the world open the generated link or scan the QR code
 *   on any phone, tablet, or computer — no sign-in required.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { User } from 'firebase/auth';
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
  LogIn,
  LogOut,
  Flame,
  UserCheck,
  Eye,
} from 'lucide-react';
import { useTheme } from '../hooks';
import {
  buildLiveViewerUrl,
  cloudLiveService,
  getDefaultPublicViewerUrl,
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
  viewerCount?: number;
}

export const RemoteShareModal: React.FC<RemoteShareModalProps> = ({
  isOpen,
  onClose,
  activeRoom,
  onActiveRoomChange,
  broadcastInput,
  viewerCount = 0,
}) => {
  const { isDark } = useTheme();
  const [user, setUser] = useState<User | null>(() => cloudLiveService.getCurrentUser());
  const [authReady, setAuthReady] = useState<boolean>(false);
  const [rooms, setRooms] = useState<LiveRoomDoc[]>([]);
  const [loadingRooms, setLoadingRooms] = useState<boolean>(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [titleInput, setTitleInput] = useState(
    activeRoom?.title || broadcastInput.listName || 'ProTimer Live'
  );
  const [showSchedule, setShowSchedule] = useState<boolean>(activeRoom?.showSchedule ?? true);
  const [showHostSettings, setShowHostSettings] = useState(false);
  const [viewerBaseUrl, setViewerBaseUrl] = useState<string>(() => getPublicViewerBaseUrl());
  const [hostSaved, setHostSaved] = useState(false);

  // Subscribe to Firebase Auth state changes
  useEffect(() => {
    const unsub = cloudLiveService.subscribeAuth((nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
      if (!nextUser) {
        setRooms([]);
      }
    });
    return () => unsub();
  }, []);

  const loadOwnerRooms = useCallback(async (uid: string) => {
    setLoadingRooms(true);
    try {
      const fetched = await cloudLiveService.listOwnerRooms(uid);
      setRooms(fetched);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load your saved live links.');
    } finally {
      setLoadingRooms(false);
    }
  }, []);

  // Load operator's saved Firestore rooms when modal opens and user is signed in
  useEffect(() => {
    if (!isOpen || !user) return;
    void loadOwnerRooms(user.uid);
  }, [isOpen, user, loadOwnerRooms]);

  useEffect(() => {
    if (activeRoom) {
      setTitleInput(activeRoom.title || 'ProTimer Live');
      setShowSchedule(activeRoom.showSchedule);
    } else if (broadcastInput.listName) {
      setTitleInput(broadcastInput.listName);
    }
  }, [activeRoom?.roomId, activeRoom?.title, activeRoom?.showSchedule, activeRoom ? '' : broadcastInput.listName]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const liveUrl = activeRoom ? buildLiveViewerUrl(activeRoom.roomId, viewerBaseUrl) : '';
  const syncedListsCount =
    broadcastInput.allLists && broadcastInput.allLists.length > 0
      ? broadcastInput.allLists.length
      : 1;
  const syncedCuesCount =
    broadcastInput.allLists && broadcastInput.allLists.length > 0
      ? broadcastInput.allLists.reduce((sum, item) => sum + item.timers.length, 0)
      : broadcastInput.timers.length;

  const handleSignIn = async () => {
    setBusyAction('auth');
    setErrorMsg(null);
    try {
      const signedIn = await cloudLiveService.signInWithGoogle();
      setUser(signedIn);
      await loadOwnerRooms(signedIn.uid);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to sign in with Google.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSignOut = async () => {
    setBusyAction('signout');
    setErrorMsg(null);
    try {
      await cloudLiveService.signOutGoogle();
      setUser(null);
      setRooms([]);
      if (activeRoom) {
        onActiveRoomChange(null);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to sign out.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveHostUrl = () => {
    const normalized = setPublicViewerBaseUrl(viewerBaseUrl);
    setViewerBaseUrl(normalized);
    setHostSaved(true);
    setErrorMsg(null);
    window.setTimeout(() => setHostSaved(false), 2000);
  };

  const handleResetDefaultHost = () => {
    const def = getDefaultPublicViewerUrl();
    const normalized = setPublicViewerBaseUrl(def);
    setViewerBaseUrl(normalized);
    setHostSaved(true);
    setErrorMsg(null);
    window.setTimeout(() => setHostSaved(false), 2000);
  };

  const handleCreateLiveLink = async () => {
    setBusyAction('create');
    setErrorMsg(null);
    try {
      const created = await cloudLiveService.createLiveRoom({
        title: titleInput.trim() || broadcastInput.listName || 'ProTimer Live',
        showSchedule,
        input: broadcastInput,
      });
      onActiveRoomChange(created);
      setRooms((prev) => [created, ...prev.filter((r) => r.roomId !== created.roomId)]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create Global Live link.');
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
      setRooms((prev) => prev.map((r) => (r.roomId === updated.roomId ? updated : r)));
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
      setRooms((prev) => prev.map((r) => (r.roomId === updated.roomId ? updated : r)));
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
      setRooms((prev) => prev.map((r) => (r.roomId === updated.roomId ? updated : r)));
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
      setRooms((prev) => prev.filter((r) => r.roomId !== roomId));
      if (activeRoom?.roomId === roomId) {
        onActiveRoomChange(null);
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
              <h2 className="text-sm font-semibold truncate">Global Live Link (Firebase)</h2>
              <p className={`text-[11px] truncate ${mutedText}`}>
                Real-time worldwide timer &amp; schedule synced via Firestore — viewers need no login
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
              <AlertCircle
                className={`w-4 h-4 shrink-0 mt-0.5 ${isDark ? 'text-red-400' : 'text-red-600'}`}
              />
              <span className="leading-relaxed break-words">{errorMsg}</span>
            </div>
          )}

          {/* Operator Auth Gate */}
          {!authReady ? (
            <div className={`py-8 text-center text-xs flex items-center justify-center gap-2 ${mutedText}`}>
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Checking Firebase session...</span>
            </div>
          ) : !user ? (
            <div
              className={`p-6 rounded-xl border text-center space-y-4 ${panelBorder} ${
                isDark ? 'bg-black/25' : 'bg-white/55'
              }`}
            >
              <div className="w-11 h-11 rounded-2xl bg-amber-500/15 border border-amber-500/30 text-amber-400 flex items-center justify-center mx-auto">
                <Flame className="w-5 h-5" />
              </div>
              <div className="space-y-1.5 max-w-md mx-auto">
                <h3 className="text-sm font-semibold">Sign in with Google to Broadcast</h3>
                <p className={`text-xs leading-relaxed ${mutedText}`}>
                  Your Firebase account secures your Global Live rooms so only you can control the
                  timer and schedule. Anyone with your share link can watch live with zero sign-in.
                </p>
              </div>
              <button
                type="button"
                disabled={busyAction === 'auth'}
                onClick={() => void handleSignIn()}
                className="glass-btn glass-btn-cyan-active px-5 py-2.5 rounded-full text-xs font-semibold inline-flex items-center gap-2 cursor-pointer disabled:opacity-60"
              >
                {busyAction === 'auth' ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <LogIn className="w-4 h-4" />
                )}
                <span>{busyAction === 'auth' ? 'Signing in...' : 'Sign in with Google'}</span>
              </button>
            </div>
          ) : (
            <>
              {/* Signed-In Operator Bar */}
              <div
                className={`flex flex-wrap items-center justify-between gap-3 pb-3 border-b ${panelBorder}`}
              >
                <div className={`flex items-center gap-2 min-w-0 text-[11px] ${mutedText}`}>
                  <UserCheck
                    className={`w-3.5 h-3.5 shrink-0 ${
                      isDark ? 'text-emerald-400' : 'text-emerald-700'
                    }`}
                  />
                  <span className="truncate font-medium">
                    {user.displayName ? `${user.displayName} (${user.email})` : user.email}
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setShowHostSettings((v) => !v)}
                    className={`glass-btn px-2.5 py-1 rounded-full text-[11px] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
                      showHostSettings ? 'glass-btn-cyan-active' : 'glass-btn-subtle'
                    }`}
                  >
                    <Settings2 className="w-3 h-3" />
                    <span>Viewer Host</span>
                  </button>
                  <button
                    type="button"
                    disabled={busyAction === 'signout'}
                    onClick={() => void handleSignOut()}
                    className="glass-btn glass-btn-subtle px-2.5 py-1 rounded-full text-[11px] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                  >
                    <LogOut className="w-3 h-3" />
                    <span>Sign Out</span>
                  </button>
                </div>
              </div>

              {/* Optional Public Viewer Host URL Drawer (useful for desktop Electron links) */}
              {showHostSettings && (
                <div
                  className={`p-3.5 rounded-xl border space-y-2.5 ${panelBorder} ${
                    isDark ? 'bg-black/25' : 'bg-white/55'
                  }`}
                >
                  <label className="block text-[11px] font-medium">
                    Public Viewer Web Host URL
                  </label>
                  <p className={`text-[11px] ${mutedText}`}>
                    Base HTTPS address used when generating shareable QR links from desktop or local
                    builds. All live data streams directly from Firebase Firestore.
                  </p>
                  <div className="flex items-center gap-2">
                    <input
                      type="url"
                      value={viewerBaseUrl}
                      onChange={(e) => setViewerBaseUrl(e.target.value)}
                      placeholder="https://your-protimer-host.app"
                      className="glass-input flex-1 px-3 py-1.5 rounded-lg text-xs font-mono focus:outline-hidden focus:border-cyan-400"
                    />
                    <button
                      type="button"
                      onClick={handleResetDefaultHost}
                      className="glass-btn glass-btn-subtle px-2.5 py-1.5 rounded-lg text-[11px] cursor-pointer whitespace-nowrap"
                    >
                      Default
                    </button>
                    <button
                      type="button"
                      onClick={handleSaveHostUrl}
                      className="glass-btn glass-btn-cyan-active px-3 py-1.5 rounded-lg text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                    >
                      {hostSaved ? (
                        <>
                          <Check className="w-3 h-3" />
                          <span>Saved</span>
                        </>
                      ) : (
                        <span>Save</span>
                      )}
                    </button>
                  </div>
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
                            ? isDark
                              ? 'text-emerald-400'
                              : 'text-emerald-600'
                            : isDark
                            ? 'text-amber-400'
                            : 'text-amber-600'
                        }`}
                      />
                      <span>
                        {activeRoom.isLive
                          ? syncedListsCount > 1
                            ? `Broadcasting all ${syncedListsCount} lists live via Firebase`
                            : `Broadcasting "${broadcastInput.listName}" Live via Firebase`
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
                            isDark
                              ? 'text-cyan-400 hover:text-cyan-300'
                              : 'text-cyan-700 hover:text-cyan-800'
                          }`}
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          <span>Open Remote Viewer Preview</span>
                        </a>
                        <span aria-hidden="true" className={mutedText}>
                          ·
                        </span>
                        <span
                          className={`inline-flex items-center gap-1.5 text-[11px] font-mono tabular-nums font-semibold ${
                            activeRoom.isLive
                              ? isDark
                                ? 'text-emerald-400'
                                : 'text-emerald-700'
                              : mutedText
                          }`}
                        >
                          <Eye className="w-3.5 h-3.5 shrink-0" />
                          <span>
                            {viewerCount} {viewerCount === 1 ? 'eye' : 'eyes'} watching
                          </span>
                        </span>
                        <span aria-hidden="true" className={mutedText}>
                          ·
                        </span>
                        <span className={`text-[11px] font-mono tabular-nums ${mutedText}`}>
                          {syncedListsCount} {syncedListsCount === 1 ? 'list' : 'lists'} ·{' '}
                          {syncedCuesCount} {syncedCuesCount === 1 ? 'cue' : 'cues'} synced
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
                      {syncedListsCount > 1
                        ? `all ${syncedListsCount} timer lists`
                        : broadcastInput.listName}
                    </strong>{' '}
                    ({syncedCuesCount} {syncedCuesCount === 1 ? 'cue' : 'cues'}) live worldwide via
                    Firebase Firestore.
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
                      {busyAction === 'create'
                        ? 'Generating Live Link...'
                        : 'Generate Global Live Link'}
                    </span>
                  </button>
                </div>
              )}

              {/* Saved Firestore Links History */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className={`text-[11px] font-semibold ${mutedText}`}>
                    Your Saved Live Links ({rooms.length})
                  </span>
                  <button
                    type="button"
                    disabled={loadingRooms}
                    onClick={() => void loadOwnerRooms(user.uid)}
                    className={`text-[11px] inline-flex items-center gap-1 cursor-pointer hover:underline ${mutedText}`}
                  >
                    <RefreshCw className={`w-3 h-3 ${loadingRooms ? 'animate-spin' : ''}`} />
                    <span>Refresh</span>
                  </button>
                </div>

                {rooms.length > 0 ? (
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
                                  room.isLive
                                    ? isDark
                                      ? 'text-emerald-400'
                                      : 'text-emerald-700'
                                    : mutedText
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
                                <Check
                                  className={`w-3.5 h-3.5 ${
                                    isDark ? 'text-emerald-400' : 'text-emerald-600'
                                  }`}
                                />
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
                                isDark
                                  ? 'text-red-400 hover:text-red-300'
                                  : 'text-red-600 hover:text-red-700'
                              }`}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  !loadingRooms && (
                    <div
                      className={`px-3.5 py-3 rounded-xl border text-[11px] text-center ${panelBorder} ${mutedText}`}
                    >
                      No saved live links yet. Click &ldquo;Generate Global Live Link&rdquo; above
                      to create one.
                    </div>
                  )
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
