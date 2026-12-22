import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILD_RETENTION_MS,
  computeFileSha256,
  publishArtifactToSyncDir,
  resolveNextBuildNumber,
  updateManifestWithBuild,
} from '../../scripts/local-builds-lib.mjs';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rss-build-pipeline-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('local build pipeline utilities', () => {
  it('computes next monotonic build number across manifests', () => {
    expect(resolveNextBuildNumber([null, undefined])).toBe(1);
    expect(
      resolveNextBuildNumber([
        { latestBuildNumber: 3, builds: [{ buildNumber: 3 }, { buildNumber: 2 }] },
        { latestBuildNumber: 5, builds: [{ buildNumber: 5 }] },
      ])
    ).toBe(6);
  });

  it('retains previous builds within 7 days, purges expired non-latest builds, and preserves latest even if >7 days old', () => {
    const t0 = 1_700_000_000_000;
    const sevenDaysLater = t0 + BUILD_RETENTION_MS + 1000;

    // Older build (#1 at t0) is expired when #3 arrives at t0 + 7d + 1s, while #2 (t0 + 2d) is kept
    const res = updateManifestWithBuild(
      {
        platform: 'android',
        latestBuildNumber: 2,
        builds: [
          {
            version: '0.1.0',
            buildNumber: 2,
            fileName: 'rss-reader-0.1.0-b2.apk',
            sha256: 'bbb',
            sizeBytes: 20,
            createdAt: t0 + 2 * 24 * 60 * 60 * 1000,
          },
          {
            version: '0.1.0',
            buildNumber: 1,
            fileName: 'rss-reader-0.1.0-b1.apk',
            sha256: 'aaa',
            sizeBytes: 10,
            createdAt: t0,
          },
        ],
      },
      'android',
      {
        version: '0.1.0',
        buildNumber: 3,
        fileName: 'rss-reader-0.1.0-b3.apk',
        sha256: 'ccc',
        sizeBytes: 30,
        createdAt: sevenDaysLater,
      },
      { now: sevenDaysLater }
    );

    expect(res.manifest.latestBuildNumber).toBe(3);
    expect(res.manifest.builds.map((b: { buildNumber: number }) => b.buildNumber)).toEqual([3, 2]);
    expect(res.prunedEntries.map((b: { buildNumber: number }) => b.buildNumber)).toEqual([1]);

    // Even if latest build itself is older than 7 days, it is never purged
    const muchLater = sevenDaysLater + BUILD_RETENTION_MS * 2;
    const staleOnly = updateManifestWithBuild(
      {
        platform: 'android',
        latestBuildNumber: 3,
        builds: [
          {
            version: '0.1.0',
            buildNumber: 3,
            fileName: 'rss-reader-0.1.0-b3.apk',
            sha256: 'ccc',
            sizeBytes: 30,
            createdAt: sevenDaysLater,
          },
        ],
      },
      'android',
      {
        version: '0.1.0',
        buildNumber: 3,
        fileName: 'rss-reader-0.1.0-b3.apk',
        sha256: 'ccc',
        sizeBytes: 30,
        createdAt: sevenDaysLater,
      },
      { now: muchLater }
    );

    expect(staleOnly.manifest.builds).toHaveLength(1);
    expect(staleOnly.prunedEntries).toHaveLength(0);
  });

  it('publishes artifacts atomically with SHA-256 and deletes expired files while ignoring Syncthing temp files', () => {
    const tmpRoot = makeTempDir();
    const syncRoot = path.join(tmpRoot, 'sync');
    const srcDir = path.join(tmpRoot, 'src');
    fs.mkdirSync(srcDir, { recursive: true });

    const apk1 = path.join(srcDir, 'b1.apk');
    const apk2 = path.join(srcDir, 'b2.apk');
    fs.writeFileSync(apk1, 'apk-binary-v1');
    fs.writeFileSync(apk2, 'apk-binary-v2');

    const t0 = 1_700_000_000_000;
    const first = publishArtifactToSyncDir({
      syncRoot,
      platform: 'android',
      sourceFilePath: apk1,
      fileName: 'rss-reader-0.1.0-b1.apk',
      version: '0.1.0',
      buildNumber: 1,
      commitSha: 'abc1234',
      now: t0,
    });

    expect(fs.existsSync(first.destFilePath)).toBe(true);
    expect(first.entry.sha256).toBe(computeFileSha256(apk1).sha256);

    // Simulate a Syncthing temp file in updates/android that must never be deleted
    const syncthingTmp = path.join(first.platformDir, '.syncthing.something.tmp');
    fs.writeFileSync(syncthingTmp, 'sync-in-progress');

    const eightDaysLater = t0 + BUILD_RETENTION_MS + 24 * 60 * 60 * 1000;
    const second = publishArtifactToSyncDir({
      syncRoot,
      platform: 'android',
      sourceFilePath: apk2,
      fileName: 'rss-reader-0.1.0-b2.apk',
      version: '0.1.0',
      buildNumber: 2,
      commitSha: 'def5678',
      now: eightDaysLater,
    });

    expect(fs.existsSync(second.destFilePath)).toBe(true);
    expect(fs.existsSync(first.destFilePath)).toBe(false);
    expect(second.deletedFiles).toContain('rss-reader-0.1.0-b1.apk');
    expect(fs.existsSync(syncthingTmp)).toBe(true);

    const manifestOnDisk = JSON.parse(fs.readFileSync(second.manifestPath, 'utf8'));
    expect(manifestOnDisk.latestBuildNumber).toBe(2);
    expect(manifestOnDisk.builds).toHaveLength(1);
    expect(manifestOnDisk.builds[0].fileName).toBe('rss-reader-0.1.0-b2.apk');
  });
});
