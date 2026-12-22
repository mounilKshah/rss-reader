import type { DeviceId, PlatformAdapter } from '../platform/adapter';
import { isIgnoredPdfEntry } from '../platform/adapter';

export type BuildPlatform = 'android' | 'macos';

export const UPDATES_DIR = 'updates';
export const BUILD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const BUILD_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

const LAST_BUILD_PRUNED_STORAGE_PREFIX = 'rss_last_build_pruned_';
const memoryMeta = new Map<string, number>();

export interface BuildManifestEntry {
  version: string;
  buildNumber: number;
  fileName: string;
  sha256: string;
  sizeBytes: number;
  createdAt: number;
  commitSha?: string;
}

export interface BuildManifest {
  platform: BuildPlatform;
  latestBuildNumber: number;
  updatedAt?: number;
  builds: BuildManifestEntry[];
}

export interface InstalledBuildInfo {
  platform: BuildPlatform;
  version: string;
  buildNumber: number;
}

export interface UpdateCheckResult {
  installed: InstalledBuildInfo;
  manifestPath: string;
  hasUpdate: boolean;
  latest: BuildManifestEntry | null;
  availableBuilds: BuildManifestEntry[];
}

export interface BuildPruneResult {
  prunedCount: number;
  deletedFiles: string[];
  skippedReason?: 'not_mac' | 'interval';
}

function readMetaTimestamp(key: string): number | null {
  if (typeof localStorage !== 'undefined') {
    const raw = localStorage.getItem(key);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return memoryMeta.get(key) ?? null;
}

function writeMetaTimestamp(key: string, ts: number): void {
  memoryMeta.set(key, ts);
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(key, String(ts));
  }
}

export function resetBuildMaintenanceStateForTests(): void {
  memoryMeta.clear();
}

export function resolveBuildPlatform(deviceId: DeviceId): BuildPlatform {
  return deviceId === 'android' ? 'android' : 'macos';
}

export function getInstalledBuildInfo(deviceId: DeviceId): InstalledBuildInfo {
  const rawVersion = import.meta.env.VITE_APP_VERSION;
  const rawBuildNumber = import.meta.env.VITE_BUILD_NUMBER;
  const parsedBuild = Number.parseInt(String(rawBuildNumber ?? '1'), 10);

  return {
    platform: resolveBuildPlatform(deviceId),
    version: typeof rawVersion === 'string' && rawVersion.trim() ? rawVersion.trim() : '0.1.0',
    buildNumber: Number.isFinite(parsedBuild) && parsedBuild > 0 ? parsedBuild : 1,
  };
}

function isSafeArtifactFileName(name: string): boolean {
  if (!name || name === 'manifest.json') return false;
  if (name.includes('/') || name.includes('\\') || name.includes('..')) return false;
  if (isIgnoredPdfEntry(name)) return false;
  if (name.endsWith('.tmp')) return false;
  return true;
}

export function parseBuildManifest(
  raw: string | null,
  expectedPlatform: BuildPlatform
): BuildManifest | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj.builds)) return null;

    const builds: BuildManifestEntry[] = [];
    for (const item of obj.builds) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      if (
        typeof entry.version !== 'string' ||
        typeof entry.buildNumber !== 'number' ||
        !Number.isFinite(entry.buildNumber) ||
        typeof entry.fileName !== 'string' ||
        !isSafeArtifactFileName(entry.fileName) ||
        typeof entry.sha256 !== 'string' ||
        typeof entry.sizeBytes !== 'number' ||
        typeof entry.createdAt !== 'number'
      ) {
        continue;
      }
      builds.push({
        version: entry.version,
        buildNumber: Math.trunc(entry.buildNumber),
        fileName: entry.fileName,
        sha256: entry.sha256,
        sizeBytes: entry.sizeBytes,
        createdAt: entry.createdAt,
        ...(typeof entry.commitSha === 'string' ? { commitSha: entry.commitSha } : {}),
      });
    }

    builds.sort((a, b) => b.buildNumber - a.buildNumber);
    const maxBuild = builds.length > 0 ? builds[0].buildNumber : 0;
    const latestBuildNumber =
      typeof obj.latestBuildNumber === 'number' && Number.isFinite(obj.latestBuildNumber)
        ? Math.max(Math.trunc(obj.latestBuildNumber), maxBuild)
        : maxBuild;

    return {
      platform: expectedPlatform,
      latestBuildNumber,
      ...(typeof obj.updatedAt === 'number' ? { updatedAt: obj.updatedAt } : {}),
      builds,
    };
  } catch {
    return null;
  }
}

export async function checkForUpdates(
  adapter: PlatformAdapter,
  installedOverride?: InstalledBuildInfo
): Promise<UpdateCheckResult> {
  const installed = installedOverride ?? getInstalledBuildInfo(adapter.deviceId);
  const platformDir = `${UPDATES_DIR}/${installed.platform}`;
  const manifestPath = `${platformDir}/manifest.json`;

  const [rawManifest, dirEntries] = await Promise.all([
    adapter.readTextFile(manifestPath),
    adapter.listDir(platformDir),
  ]);

  const manifest = parseBuildManifest(rawManifest, installed.platform);
  if (!manifest) {
    return {
      installed,
      manifestPath,
      hasUpdate: false,
      latest: null,
      availableBuilds: [],
    };
  }

  const readyFiles = new Set(dirEntries.filter(isSafeArtifactFileName));
  const availableBuilds = manifest.builds.filter((entry) => readyFiles.has(entry.fileName));
  const latest = availableBuilds[0] ?? null;
  const hasUpdate = Boolean(latest && latest.buildNumber > installed.buildNumber);

  return {
    installed,
    manifestPath,
    hasUpdate,
    latest,
    availableBuilds,
  };
}

/**
 * macOS-only single-writer retention purge for synced build artifacts.
 * Removes non-latest builds older than 7 days from `updates/{android,macos}/manifest.json`
 * and deletes their artifact files so Syncthing propagates deletions cleanly to the phone.
 */
export async function pruneExpiredBuilds(
  adapter: PlatformAdapter,
  options: {
    force?: boolean;
    now?: number;
    retentionMs?: number;
    pruneIntervalMs?: number;
    lastPrunedAt?: number | null;
  } = {}
): Promise<BuildPruneResult> {
  if (adapter.deviceId !== 'mac') {
    return {
      prunedCount: 0,
      deletedFiles: [],
      skippedReason: 'not_mac',
    };
  }

  const {
    force = false,
    now = Date.now(),
    retentionMs = BUILD_RETENTION_MS,
    pruneIntervalMs = BUILD_PRUNE_INTERVAL_MS,
  } = options;
  const metaKey = `${LAST_BUILD_PRUNED_STORAGE_PREFIX}${adapter.deviceId}`;
  const lastPrunedAt =
    options.lastPrunedAt !== undefined ? options.lastPrunedAt : readMetaTimestamp(metaKey);

  if (!force && lastPrunedAt !== null && now - lastPrunedAt < pruneIntervalMs) {
    return {
      prunedCount: 0,
      deletedFiles: [],
      skippedReason: 'interval',
    };
  }

  const platforms: BuildPlatform[] = ['android', 'macos'];
  let prunedCount = 0;
  const deletedFiles: string[] = [];

  for (const platform of platforms) {
    const platformDir = `${UPDATES_DIR}/${platform}`;
    const manifestPath = `${platformDir}/manifest.json`;
    const raw = await adapter.readTextFile(manifestPath);
    const manifest = parseBuildManifest(raw, platform);
    if (!manifest) continue;

    const kept = [];
    const expired = [];

    for (const entry of manifest.builds) {
      const isLatest = entry.buildNumber === manifest.latestBuildNumber;
      const ageMs = now - entry.createdAt;
      if (!isLatest && ageMs >= retentionMs) {
        expired.push(entry);
      } else {
        kept.push(entry);
      }
    }

    if (expired.length === 0) continue;

    const nextManifest: BuildManifest = {
      platform,
      latestBuildNumber: manifest.latestBuildNumber,
      updatedAt: now,
      builds: kept,
    };
    const tmpPath = `${manifestPath}.tmp`;
    await adapter.writeTextFile(tmpPath, `${JSON.stringify(nextManifest, null, 2)}\n`);
    await adapter.renameFile(tmpPath, manifestPath);

    const keptNames = new Set(kept.map((entry) => entry.fileName));
    for (const entry of expired) {
      if (keptNames.has(entry.fileName)) continue;
      const relPath = `${platformDir}/${entry.fileName}`;
      await adapter.deleteFile(relPath).catch(() => undefined);
      deletedFiles.push(relPath);
      prunedCount++;
    }
  }

  writeMetaTimestamp(metaKey, now);

  return {
    prunedCount,
    deletedFiles,
  };
}
