import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import {
  BUILD_RETENTION_MS,
  checkForUpdates,
  parseBuildManifest,
  pruneExpiredBuilds,
  resetBuildMaintenanceStateForTests,
} from '../services/appUpdater';

describe('appUpdater service', () => {
  beforeEach(() => {
    localStorage.clear();
    resetBuildMaintenanceStateForTests();
  });

  it('rejects malformed manifests, path traversal, and temp artifact names', () => {
    expect(parseBuildManifest('not-json', 'android')).toBeNull();
    expect(parseBuildManifest(null, 'android')).toBeNull();

    const parsed = parseBuildManifest(
      JSON.stringify({
        platform: 'android',
        latestBuildNumber: 2,
        builds: [
          {
            version: '0.1.0',
            buildNumber: 2,
            fileName: 'rss-reader-0.1.0-b2.apk',
            sha256: 'abc',
            sizeBytes: 100,
            createdAt: 2000,
          },
          {
            version: '0.1.0',
            buildNumber: 3,
            fileName: '../evil.apk',
            sha256: 'def',
            sizeBytes: 100,
            createdAt: 3000,
          },
          {
            version: '0.1.0',
            buildNumber: 4,
            fileName: 'partial.apk.tmp',
            sha256: 'ghi',
            sizeBytes: 100,
            createdAt: 4000,
          },
        ],
      }),
      'android'
    );

    expect(parsed?.builds.map((b) => b.fileName)).toEqual(['rss-reader-0.1.0-b2.apk']);
  });

  it('detects newer builds only when artifact files are completely synced on disk', async () => {
    const adapter = new BrowserFallbackAdapter('android');

    await adapter.writeTextFile(
      'updates/android/manifest.json',
      JSON.stringify({
        platform: 'android',
        latestBuildNumber: 3,
        builds: [
          {
            version: '0.1.0',
            buildNumber: 3,
            fileName: 'rss-reader-0.1.0-b3.apk',
            sha256: 'sha3',
            sizeBytes: 300,
            createdAt: 3000,
          },
          {
            version: '0.1.0',
            buildNumber: 2,
            fileName: 'rss-reader-0.1.0-b2.apk',
            sha256: 'sha2',
            sizeBytes: 200,
            createdAt: 2000,
          },
        ],
      })
    );
    // Simulate build #3 still syncing as .syncthing.*.tmp, while build #2 is ready
    await adapter.writeTextFile('updates/android/.syncthing.rss-reader-0.1.0-b3.apk.tmp', 'partial');
    await adapter.writeTextFile('updates/android/rss-reader-0.1.0-b2.apk', 'ready');

    const result = await checkForUpdates(adapter, {
      platform: 'android',
      version: '0.1.0',
      buildNumber: 1,
    });

    expect(result.hasUpdate).toBe(true);
    expect(result.latest?.buildNumber).toBe(2);
    expect(result.availableBuilds.map((b) => b.buildNumber)).toEqual([2]);

    const upToDate = await checkForUpdates(adapter, {
      platform: 'android',
      version: '0.1.0',
      buildNumber: 2,
    });
    expect(upToDate.hasUpdate).toBe(false);
  });

  it('enforces macOS-only single-writer 7-day purge while preserving latestBuildNumber', async () => {
    const android = new BrowserFallbackAdapter('android');
    const mac = new BrowserFallbackAdapter('mac');
    const renameSpy = vi.spyOn(mac, 'renameFile');

    const t0 = 1_700_000_000_000;
    const now = t0 + BUILD_RETENTION_MS + 60_000;

    await mac.writeTextFile('updates/android/rss-reader-0.1.0-b1.apk', 'old-apk');
    await mac.writeTextFile('updates/android/rss-reader-0.1.0-b2.apk', 'recent-apk');
    await mac.writeTextFile('updates/android/rss-reader-0.1.0-b3.apk', 'latest-apk');
    await mac.writeTextFile(
      'updates/android/manifest.json',
      JSON.stringify({
        platform: 'android',
        latestBuildNumber: 3,
        builds: [
          {
            version: '0.1.0',
            buildNumber: 3,
            fileName: 'rss-reader-0.1.0-b3.apk',
            sha256: 'sha3',
            sizeBytes: 30,
            createdAt: t0, // even if >7d old, latest must be kept
          },
          {
            version: '0.1.0',
            buildNumber: 2,
            fileName: 'rss-reader-0.1.0-b2.apk',
            sha256: 'sha2',
            sizeBytes: 20,
            createdAt: now - 1000, // within 7d
          },
          {
            version: '0.1.0',
            buildNumber: 1,
            fileName: 'rss-reader-0.1.0-b1.apk',
            sha256: 'sha1',
            sizeBytes: 10,
            createdAt: t0, // expired non-latest
          },
        ],
      })
    );

    const skippedAndroid = await pruneExpiredBuilds(android, { now, force: true });
    expect(skippedAndroid.skippedReason).toBe('not_mac');
    expect(skippedAndroid.prunedCount).toBe(0);

    const macResult = await pruneExpiredBuilds(mac, { now });
    expect(macResult.prunedCount).toBe(1);
    expect(macResult.deletedFiles).toEqual(['updates/android/rss-reader-0.1.0-b1.apk']);
    expect(renameSpy).toHaveBeenCalledWith(
      'updates/android/manifest.json.tmp',
      'updates/android/manifest.json'
    );
    expect(await mac.readTextFile('updates/android/rss-reader-0.1.0-b1.apk')).toBeNull();
    expect(await mac.readTextFile('updates/android/rss-reader-0.1.0-b2.apk')).toBe('recent-apk');
    expect(await mac.readTextFile('updates/android/rss-reader-0.1.0-b3.apk')).toBe('latest-apk');

    const updatedManifest = parseBuildManifest(
      await mac.readTextFile('updates/android/manifest.json'),
      'android'
    );
    expect(updatedManifest?.builds.map((b) => b.buildNumber)).toEqual([3, 2]);

    // Second run inside 24h interval is skipped
    const throttled = await pruneExpiredBuilds(mac, { now: now + 60_000 });
    expect(throttled.skippedReason).toBe('interval');
  });
});
