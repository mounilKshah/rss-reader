import { Capacitor } from '@capacitor/core';
import type { PlatformAdapter } from './adapter';
import { BrowserFallbackAdapter } from './browserAdapter';
import { CapacitorPlatformAdapter } from './capacitorAdapter';
import { TauriPlatformAdapter } from './tauriAdapter';

export type RuntimeEnvironment = 'tauri' | 'capacitor' | 'browser';

let cachedAdapter: PlatformAdapter | null = null;

export function detectRuntimeEnvironment(): RuntimeEnvironment {
  if (typeof window !== 'undefined') {
    const win = window as unknown as {
      __TAURI_INTERNALS__?: unknown;
      __TAURI__?: unknown;
    };
    if (win.__TAURI_INTERNALS__ || win.__TAURI__) {
      return 'tauri';
    }
  }

  if (Capacitor.isNativePlatform()) {
    return 'capacitor';
  }

  return 'browser';
}

export function isDesktopRuntime(): boolean {
  return detectRuntimeEnvironment() === 'tauri';
}

export function createPlatformAdapter(): PlatformAdapter {
  const env = detectRuntimeEnvironment();
  if (env === 'tauri') {
    return new TauriPlatformAdapter();
  }
  if (env === 'capacitor') {
    return new CapacitorPlatformAdapter();
  }
  return new BrowserFallbackAdapter('mac');
}

export function getPlatformAdapter(): PlatformAdapter {
  if (!cachedAdapter) {
    cachedAdapter = createPlatformAdapter();
  }
  return cachedAdapter;
}

export function resetPlatformAdapterForTests(): void {
  cachedAdapter = null;
}

export type { PlatformAdapter, HttpResponse, DeviceId, PdfFileEntry, PickedPdfBytes } from './adapter';
export { TauriPlatformAdapter } from './tauriAdapter';
export { CapacitorPlatformAdapter } from './capacitorAdapter';
export { BrowserFallbackAdapter } from './browserAdapter';
