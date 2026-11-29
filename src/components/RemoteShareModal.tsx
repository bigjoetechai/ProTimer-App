/**
 * Global Remote Live Share Modal.
 * Lets the operator sign in with Google, generate a worldwide shareable link (`/?live=<roomId>`),
 * broadcast the live timer + schedule/cue list in real time via Firestore, pause/resume, or delete links.
 */

import React, { useEffect, useState, useCallback } from 'react';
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
  LogOut,
  ListChecks,
  Settings2,
  AlertCircle,
  Loader2,
} from 'lucide-react';
import { useTheme } from '../hooks';
import {
  buildLiveViewerUrl,
  cloudLiveService,
  getPublicViewerBaseUrl,
  LiveBroadcastInput,
  LiveRoomDoc,
  setPublicViewerBaseUrl,
  setSavedActiveRoomId,
} from '../services/cloudLiveService';

interface RemoteShareModalProps {
  isOpen: boolean;
  onClose: () => void;
  activeRoom: LiveRoomDoc | null;
  onActiveRoomChange: (room: LiveRoomDoc | null) => void;
  broadcastInput: LiveBroadcastInput;
}

export const RemoteShareModal: React.FC<RemoteShareModalProps> = ({
  isOpen,
  onClose,
  activeRoom,
  onActiveRoomChange,
  broadcastInput,
}) => {
  const { isDark } = useTheme();
  const [user, setUser] = useState<User | null>(() => cloudLiveService.getCurrentUser());
  const [authLoading, setAuthLoading] = useState(false);
  const [rooms, setRooms] = useState<LiveRoomDoc[]>([]);
  const [loadingRooms, setLoadingRooms] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [titleInput, setTitleInput] = useState(
    activeRoom?.title || broadcastInput.listName || 'ProTimer Live'
  );
  const [showSchedule, setShowSchedule] = useState<boolean>(activeRoom?.showSchedule ?? true);
  const [showHostSettings, setShowHostSettings] = useState(false);
  const [viewerBaseUrl, setViewerBaseUrl] = useState<string>(() => getPublicViewerBaseUrl());

  useEffect(() => {
    return cloudLiveService.subscribeAuth((nextUser) => {
      setUser(nextUser);
    });
  }, []);

  useEffect(() => {
    if (activeRoom) {
      setTitleInput(activeRoom.title || broadcastInput.listName || 'ProTimer Live');
      setShowSchedule(activeRoom.showSchedule);
    } else if (broadcastInput.listName) {
      setTitleInput(broadcastInput.listName);
    }
  }, [activeRoom?.roomId, broadcastInput.listName]);

  const refreshRooms = useCallback(async () => {
    if (!user) {
      setRooms([]);
      return;
    }
    setLoadingRooms(true);
    setErrorMsg(null);
    try {
      const list = await cloudLiveService.listMyRooms();
      setRooms(list);
      if (activeRoom) {
        const updated = list.find((r) => r.roomId === activeRoom.roomId);
        if (updated) {
          onActiveRoomChange(updated);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to load live links.';
      setErrorMsg(extractFriendlyError(msg));
    } finally {
      setLoadingRooms(false);
    }
  }, [user, activeRoom?.roomId, onActiveRoomChange]);

  useEffect(() => {
    if (isOpen && user) {
      void refreshRooms();
    }
  }, [isOpen, user, refreshRooms]);

  if (!isOpen) return null;

  const liveUrl = activeRoom ? buildLiveViewerUrl(activeRoom.roomId, viewerBaseUrl) : '';

  const handleSignIn = async () => {
    setAuthLoading(true);
    setErrorMsg(null);
    try {
      await cloudLiveService.signInWithGoogle();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google sign-in was cancelled.';
      setErrorMsg(extractFriendlyError(msg));
    } finally {
      setAuthLoading(false);
    }
  };

  const handleSignOut = async () => {
    setBusyAction('signout');
    setErrorMsg(null);
    try {
      await cloudLiveService.signOutGoogle();
      setRooms([]);
      onActiveRoomChange(null);
      setSavedActiveRoomId(null);
    } catch (err) {
      setErrorMsg(extractFriendlyError(err instanceof Error ? err.message : 'Sign-out failed.'));
    } finally {
      setBusyAction(null);
    }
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
      setErrorMsg(extractFriendlyError(err instanceof Error ? err.message : 'Failed to create live link.'));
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
      await cloudLiveService.updateRoomSettings(
        activeRoom.roomId,
        { isLive: nextIsLive, title: titleInput.trim() || activeRoom.title },
        activeRoom
      );
      const updated: LiveRoomDoc = { ...activeRoom, isLive: nextIsLive };
      onActiveRoomChange(updated);
      setRooms((prev) => prev.map((r) => (r.roomId === updated.roomId ? updated : r)));
      if (nextIsLive) {
        await cloudLiveService.syncLiveState(activeRoom.roomId, broadcastInput, {
          isLive: true,
          showSchedule: updated.showSchedule,
          force: true,
        });
      }
    } catch (err) {
      setErrorMsg(extractFriendlyError(err instanceof Error ? err.message : 'Failed to update broadcast status.'));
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
      await cloudLiveService.updateRoomSettings(
        activeRoom.roomId,
        { showSchedule: nextShow },
        activeRoom
      );
      const updated: LiveRoomDoc = { ...activeRoom, showSchedule: nextShow };
      onActiveRoomChange(updated);
      setRooms((prev) => prev.map((r) => (r.roomId === updated.roomId ? updated : r)));
      if (updated.isLive && nextShow) {
        await cloudLiveService.syncLiveState(activeRoom.roomId, broadcastInput, {
          isLive: true,
          showSchedule: true,
          force: true,
        });
      }
    } catch (err) {
      setShowSchedule(!nextShow);
      setErrorMsg(extractFriendlyError(err instanceof Error ? err.message : 'Failed to update schedule visibility.'));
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
      await cloudLiveService.updateRoomSettings(activeRoom.roomId, { title: trimmed }, activeRoom);
      const updated: LiveRoomDoc = { ...activeRoom, title: trimmed };
      onActiveRoomChange(updated);
      setRooms((prev) => prev.map((r) => (r.roomId === updated.roomId ? updated : r)));
    } catch (err) {
      setErrorMsg(extractFriendlyError(err instanceof Error ? err.message : 'Failed to rename link.'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSelectRoom = async (room: LiveRoomDoc) => {
    setBusyAction(`select:${room.roomId}`);
    setErrorMsg(null);
    try {
      await cloudLiveService.attachExistingRoom(room.roomId);
      setSavedActiveRoomId(room.roomId);
      onActiveRoomChange(room);
      if (room.isLive) {
        await cloudLiveService.syncLiveState(room.roomId, broadcastInput, {
          isLive: true,
          showSchedule: room.showSchedule,
          force: true,
        });
      }
    } catch (err) {
      setErrorMsg(extractFriendlyError(err instanceof Error ? err.message : 'Failed to switch link.'));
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
      setErrorMsg(extractFriendlyError(err instanceof Error ? err.message : 'Failed to delete live link.'));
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

  const handleSaveHostUrl = () => {
    const normalized = setPublicViewerBaseUrl(viewerBaseUrl);
    setViewerBaseUrl(normalized);
    setShowHostSettings(false);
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
            <Globe className="w-4 h-4 text-cyan-400 shrink-0" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold truncate">Global Live Link</h2>
              <p className={`text-[11px] truncate ${mutedText}`}>
                Share live timer &amp; cue schedule with viewers anywhere in the world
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
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <span className="leading-relaxed break-words">{errorMsg}</span>
            </div>
          )}

          {!user ? (
            <div className="py-6 px-4 text-center space-y-4">
              <div className="w-12 h-12 rounded-2xl bg-cyan-500/15 border border-cyan-500/30 text-cyan-400 flex items-center justify-center mx-auto">
                <Globe className="w-6 h-6" />
              </div>
              <div className="space-y-1.5 max-w-md mx-auto">
                <h3 className="text-base font-semibold">Broadcast Live Over the Internet</h3>
                <p className={`text-xs leading-relaxed ${mutedText}`}>
                  Sign in with your Google account to create secure, real-time cloud links for your active
                  cue list. Remote viewers anywhere in the world can watch the live countdown and full
                  schedule in any browser without signing in.
                </p>
              </div>
              <button
                type="button"
                disabled={authLoading}
                onClick={handleSignIn}
                className="glass-btn glass-btn-cyan-active px-5 py-2.5 rounded-full text-xs font-semibold inline-flex items-center gap-2 cursor-pointer disabled:opacity-60"
              >
                {authLoading ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Globe className="w-4 h-4" />
                )}
                <span>{authLoading ? 'Signing in...' : 'Sign in with Google'}</span>
              </button>
            </div>
          ) : (
            <>
              {/* Account Row */}
              <div className={`flex items-center justify-between gap-3 pb-3 border-b ${panelBorder}`}>
                <div className={`flex items-center gap-2 min-w-0 text-[11px] ${mutedText}`}>
                  <span className={isDark ? 'text-neutral-200 font-medium truncate' : 'text-slate-800 font-medium truncate'}>
                    {user.displayName || user.email}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="truncate">{user.email}</span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setShowHostSettings((v) => !v)}
                    className="glass-btn glass-btn-subtle px-2.5 py-1 rounded-full text-[11px] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                  >
                    <Settings2 className="w-3 h-3" />
                    <span>Viewer URL</span>
                  </button>
                  <button
                    type="button"
                    disabled={busyAction === 'signout'}
                    onClick={handleSignOut}
                    className="glass-btn glass-btn-subtle px-2.5 py-1 rounded-full text-[11px] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                  >
                    <LogOut className="w-3 h-3" />
                    <span>Sign Out</span>
                  </button>
                </div>
              </div>

              {/* Optional Public Viewer Host URL Setting */}
              {showHostSettings && (
                <div className={`p-3.5 rounded-xl border space-y-2 ${panelBorder} ${isDark ? 'bg-black/25' : 'bg-white/50'}`}>
                  <label className="block text-[11px] font-medium">
                    Public Viewer Host URL
                  </label>
                  <p className={`text-[11px] ${mutedText}`}>
                    Used as the domain for generated links when broadcasting from desktop or localhost.
                  </p>
                  <div className="flex items-center gap-2">
                    <input
                      type="url"
                      value={viewerBaseUrl}
                      onChange={(e) => setViewerBaseUrl(e.target.value)}
                      placeholder="https://your-protimer-url.app"
                      className="glass-input flex-1 px-3 py-1.5 rounded-lg text-xs font-mono focus:outline-hidden focus:border-cyan-400"
                    />
                    <button
                      type="button"
                      onClick={handleSaveHostUrl}
                      className="glass-btn glass-btn-cyan-active px-3.5 py-1.5 rounded-lg text-xs font-medium cursor-pointer whitespace-nowrap"
                    >
                      Save Host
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
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      maxLength={140}
                      value={titleInput}
                      onChange={(e) => setTitleInput(e.target.value)}
                      onBlur={handleSaveTitle}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleSaveTitle();
                      }}
                      placeholder="e.g. Sunday Service — Main Hall"
                      className="glass-input flex-1 px-3 py-2 rounded-xl text-xs focus:outline-hidden focus:border-cyan-400"
                    />
                  </div>
                </div>

                <button
                  type="button"
                  disabled={busyAction === 'toggle-schedule'}
                  onClick={handleToggleSchedule}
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
                <div className={`p-4 rounded-xl border space-y-4 ${panelBorder} ${isDark ? 'bg-black/25' : 'bg-white/55'}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs font-semibold">
                      <Radio className={`w-4 h-4 ${activeRoom.isLive ? 'text-emerald-400' : 'text-amber-400'}`} />
                      <span>
                        {activeRoom.isLive
                          ? `Broadcasting "${broadcastInput.listName}" Live Worldwide`
                          : 'Broadcast Paused (Viewers Cannot Access Link)'}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={busyAction === 'toggle-live'}
                        onClick={handleToggleLive}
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
                        onClick={handleCreateLiveLink}
                        title="Generate a fresh new private link"
                        className="glass-btn glass-btn-subtle px-3 py-1.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${busyAction === 'create' ? 'animate-spin' : ''}`} />
                        <span>New Link</span>
                      </button>
                    </div>
                  </div>

                  {/* Link + QR Layout */}
                  <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-4 items-center">
                    <div className="space-y-2.5 min-w-0">
                      <div className={`text-[11px] ${mutedText}`}>
                        Anyone with this link can watch the live timer{showSchedule ? ' and schedule' : ''} in real time from any phone or computer:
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
                          className="inline-flex items-center gap-1.5 text-xs font-medium text-cyan-400 hover:text-cyan-300 underline-offset-2 hover:underline"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          <span>Open Remote Viewer Preview</span>
                        </a>
                        <span aria-hidden="true" className={mutedText}>·</span>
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
                <div className={`p-5 rounded-xl border text-center space-y-3 ${panelBorder} ${isDark ? 'bg-black/20' : 'bg-white/50'}`}>
                  <p className={`text-xs ${mutedText}`}>
                    Ready to share <strong className={isDark ? 'text-white' : 'text-slate-900'}>{broadcastInput.listName}</strong> ({broadcastInput.timers.length} cues) with remote viewers worldwide.
                  </p>
                  <button
                    type="button"
                    disabled={busyAction === 'create'}
                    onClick={handleCreateLiveLink}
                    className="glass-btn glass-btn-cyan-active px-5 py-2.5 rounded-full text-xs font-semibold inline-flex items-center gap-2 cursor-pointer disabled:opacity-60"
                  >
                    {busyAction === 'create' ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Radio className="w-4 h-4" />
                    )}
                    <span>{busyAction === 'create' ? 'Generating Live Link...' : 'Generate Global Live Link'}</span>
                  </button>
                </div>
              )}

              {/* Saved Rooms History */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className={`text-[11px] font-semibold ${mutedText}`}>
                    Your Live Links ({rooms.length})
                  </span>
                  <button
                    type="button"
                    disabled={loadingRooms}
                    onClick={() => void refreshRooms()}
                    className={`text-[11px] inline-flex items-center gap-1 cursor-pointer ${mutedText} hover:text-cyan-400`}
                  >
                    <RefreshCw className={`w-3 h-3 ${loadingRooms ? 'animate-spin' : ''}`} />
                    <span>Refresh</span>
                  </button>
                </div>

                {loadingRooms && rooms.length === 0 ? (
                  <div className={`py-4 text-center text-xs ${mutedText}`}>Loading your live links...</div>
                ) : rooms.length === 0 ? (
                  <div className={`py-3 text-xs ${mutedText}`}>
                    No saved global links yet. Generate a link above to start broadcasting.
                  </div>
                ) : (
                  <div className={`divide-y border rounded-xl overflow-hidden ${panelBorder} ${isDark ? 'divide-white/[0.06]' : 'divide-slate-200'}`}>
                    {rooms.map((room) => {
                      const isSelected = activeRoom?.roomId === room.roomId;
                      const url = buildLiveViewerUrl(room.roomId, viewerBaseUrl);
                      return (
                        <div
                          key={room.roomId}
                          className={`px-3.5 py-2.5 flex items-center justify-between gap-3 ${
                            isSelected
                              ? isDark
                                ? 'bg-cyan-500/10'
                                : 'bg-cyan-50/80'
                              : ''
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="font-medium truncate">{room.title}</span>
                              <span className={`text-[11px] ${room.isLive ? 'text-emerald-400' : mutedText}`}>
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
                                <Check className="w-3.5 h-3.5 text-emerald-400" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                            </button>
                            <button
                              type="button"
                              disabled={busyAction === `delete:${room.roomId}`}
                              onClick={() => void handleDeleteRoom(room.roomId)}
                              title="Delete link permanently"
                              className="glass-btn glass-btn-subtle p-1.5 rounded-full text-red-400 hover:text-red-300 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

function extractFriendlyError(raw: string): string {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.error === 'string') {
      return parsed.error;
    }
  } catch {
    // Plain message
  }
  return raw;
}
