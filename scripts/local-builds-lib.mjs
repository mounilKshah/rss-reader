import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const BUILD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

export function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, content);
  fs.renameSync(tmpPath, filePath);
}

export function copyFileAtomic(sourcePath, destPath) {
  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${destPath}.${process.pid}.tmp`;
  fs.copyFileSync(sourcePath, tmpPath);
  fs.renameSync(tmpPath, destPath);
}

export function computeFileSha256(filePath) {
  const hash = createHash('sha256');
  const data = fs.readFileSync(filePath);
  hash.update(data);
  return {
    sha256: hash.digest('hex'),
    sizeBytes: data.byteLength,
  };
}

export function resolveNextBuildNumber(manifests) {
  let maxBuild = 0;
  for (const manifest of manifests) {
    if (!manifest || typeof manifest !== 'object') continue;
    if (typeof manifest.latestBuildNumber === 'number' && Number.isFinite(manifest.latestBuildNumber)) {
      maxBuild = Math.max(maxBuild, Math.trunc(manifest.latestBuildNumber));
    }
    if (Array.isArray(manifest.builds)) {
      for (const entry of manifest.builds) {
        if (entry && typeof entry.buildNumber === 'number' && Number.isFinite(entry.buildNumber)) {
          maxBuild = Math.max(maxBuild, Math.trunc(entry.buildNumber));
        }
      }
    }
  }
  return maxBuild + 1;
}

export function updateManifestWithBuild(
  existingManifest,
  platform,
  newEntry,
  options = {}
) {
  const now = options.now ?? Date.now();
  const retentionMs = options.retentionMs ?? BUILD_RETENTION_MS;

  const existingBuilds = Array.isArray(existingManifest?.builds)
    ? existingManifest.builds.filter(
        (entry) =>
          entry &&
          typeof entry.buildNumber === 'number' &&
          typeof entry.fileName === 'string' &&
          entry.buildNumber !== newEntry.buildNumber
      )
    : [];

  const combined = [newEntry, ...existingBuilds].sort((a, b) => b.buildNumber - a.buildNumber);
  const latestBuildNumber = Math.max(
    typeof existingManifest?.latestBuildNumber === 'number'
      ? existingManifest.latestBuildNumber
      : 0,
    ...combined.map((entry) => entry.buildNumber)
  );

  const kept = [];
  const prunedEntries = [];

  for (const entry of combined) {
    const isLatest = entry.buildNumber === latestBuildNumber;
    const ageMs = now - (typeof entry.createdAt === 'number' ? entry.createdAt : now);
    if (!isLatest && ageMs >= retentionMs) {
      prunedEntries.push(entry);
    } else {
      kept.push(entry);
    }
  }

  return {
    manifest: {
      platform,
      latestBuildNumber,
      updatedAt: now,
      builds: kept,
    },
    prunedEntries,
  };
}

function isTempOrSyncFile(name) {
  return (
    name === 'manifest.json' ||
    name.endsWith('.tmp') ||
    /^\.syncthing\..*\.tmp$/i.test(name) ||
    /\.sync-conflict-/i.test(name) ||
    name.startsWith('.')
  );
}

export function publishArtifactToSyncDir({
  syncRoot,
  platform,
  sourceFilePath,
  fileName,
  version,
  buildNumber,
  commitSha = 'local',
  now = Date.now(),
  retentionMs = BUILD_RETENTION_MS,
}) {
  const platformDir = path.join(syncRoot, 'updates', platform);
  const manifestPath = path.join(platformDir, 'manifest.json');
  const destFilePath = path.join(platformDir, fileName);

  copyFileAtomic(sourceFilePath, destFilePath);
  const { sha256, sizeBytes } = computeFileSha256(destFilePath);

  const existingManifest = readJsonIfExists(manifestPath);
  const newEntry = {
    version,
    buildNumber,
    fileName,
    sha256,
    sizeBytes,
    createdAt: now,
    commitSha,
  };

  const { manifest, prunedEntries } = updateManifestWithBuild(
    existingManifest,
    platform,
    newEntry,
    { now, retentionMs }
  );

  writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const retainedNames = new Set(manifest.builds.map((entry) => entry.fileName));
  const deletedFiles = [];

  for (const pruned of prunedEntries) {
    if (retainedNames.has(pruned.fileName)) continue;
    const target = path.join(platformDir, pruned.fileName);
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
      deletedFiles.push(pruned.fileName);
    }
  }

  // Also remove unreferenced artifact files older than retentionMs
  if (fs.existsSync(platformDir)) {
    for (const entry of fs.readdirSync(platformDir)) {
      if (isTempOrSyncFile(entry) || retainedNames.has(entry)) continue;
      const fullPath = path.join(platformDir, entry);
      const stat = fs.statSync(fullPath);
      if (stat.isFile() && now - stat.mtimeMs >= retentionMs) {
        fs.unlinkSync(fullPath);
        deletedFiles.push(entry);
      }
    }
  }

  return {
    platformDir,
    manifestPath,
    destFilePath,
    entry: newEntry,
    manifest,
    deletedFiles,
  };
}
