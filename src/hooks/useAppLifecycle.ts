import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { useEffect, useRef } from 'react';
import { getPlatformAdapter } from '../platform';
import { reloadStateAndMetadataFromDisk } from '../services/stateManager';

export interface UseAppLifecycleOptions {
  /** Return true if back navigation was handled inside the app, false to exit on Android. */
  onBackButton?: () => boolean;
}

/**
 * Reloads Syncthing state/articles/feeds when the window regains focus or the app returns
 * to the foreground, and wires Android's hardware back button via @capacitor/app.
 */
export function useAppLifecycle(options: UseAppLifecycleOptions = {}): void {
  const onBackButtonRef = useRef(options.onBackButton);
  onBackButtonRef.current = options.onBackButton;

  useEffect(() => {
    let active = true;

    const reload = () => {
      const adapter = getPlatformAdapter();
      void reloadStateAndMetadataFromDisk(adapter).catch(() => {
        // Non-fatal background sync reload
      });
    };

    const handleFocus = () => reload();
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        reload();
      }
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    let appStateHandle: { remove: () => Promise<void> } | null = null;
    let backButtonHandle: { remove: () => Promise<void> } | null = null;

    if (Capacitor.isNativePlatform()) {
      void CapacitorApp.addListener('appStateChange', ({ isActive }) => {
        if (isActive) {
          reload();
        }
      })
        .then((handle) => {
          if (!active) {
            void handle.remove();
          } else {
            appStateHandle = handle;
          }
        })
        .catch(() => {});

      void CapacitorApp.addListener('backButton', () => {
        const handled = onBackButtonRef.current?.() ?? false;
        if (!handled) {
          void CapacitorApp.exitApp();
        }
      })
        .then((handle) => {
          if (!active) {
            void handle.remove();
          } else {
            backButtonHandle = handle;
          }
        })
        .catch(() => {});
    }

    return () => {
      active = false;
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (appStateHandle) void appStateHandle.remove();
      if (backButtonHandle) void backButtonHandle.remove();
    };
  }, []);
}
