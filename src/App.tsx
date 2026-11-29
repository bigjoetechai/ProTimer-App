/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState, useCallback } from 'react';
import { MainConsolePage, DisplayPage } from './pages';
import { DisplayTarget } from './types';
import { ThemeProvider } from './context';
import { LaunchSplash } from './components/LaunchSplash';
import { ErrorBoundary } from './components/ErrorBoundary';
import { RemoteViewerPage } from './displays/RemoteViewerPage';

export default function App() {
  // Parse worldwide remote live room link (`/?live=<roomId>` or `/live/<roomId>`)
  const liveRoomId = useMemo(() => {
    if (typeof window === 'undefined') return null;
    const params = new URLSearchParams(window.location.search);
    const queryRoom = params.get('live')?.trim();
    if (queryRoom) return queryRoom;
    const pathMatch = window.location.pathname.match(/^\/live\/([a-zA-Z0-9_-]+)/);
    return pathMatch ? pathMatch[1] : null;
  }, []);

  // Parse display query param for multi-window / multi-monitor secondary screens
  const displayTarget = useMemo(() => {
    if (typeof window === 'undefined') return null;
    const params = new URLSearchParams(window.location.search);
    const target = params.get('display') as DisplayTarget | null;
    return target;
  }, []);

  const [showLaunchSplash, setShowLaunchSplash] = useState<boolean>(
    () => !displayTarget && !liveRoomId
  );

  const handleSplashComplete = useCallback(() => {
    setShowLaunchSplash(false);
  }, []);

  return (
    <ErrorBoundary>
      <ThemeProvider>
        {liveRoomId ? (
          <RemoteViewerPage roomId={liveRoomId} />
        ) : displayTarget ? (
          <DisplayPage target={displayTarget} />
        ) : (
          <>
            <MainConsolePage />
            {showLaunchSplash && <LaunchSplash onComplete={handleSplashComplete} />}
          </>
        )}
      </ThemeProvider>
    </ErrorBoundary>
  );
}

