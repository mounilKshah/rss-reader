export const BUILD_RETENTION_MS: number;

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
  platform: string;
  latestBuildNumber: number;
  updatedAt?: number;
  builds: BuildManifestEntry[];
}

export function readJsonIfExists(filePath: string): BuildManifest | null;
export function writeFileAtomic(filePath: string, content: string): void;
export function copyFileAtomic(sourcePath: string, destPath: string): void;
export function computeFileSha256(filePath: string): { sha256: string; sizeBytes: number };
export function resolveNextBuildNumber(
  manifests: Array<{ latestBuildNumber?: number; builds?: Array<{ buildNumber?: number }> } | null | undefined>
): number;
export function updateManifestWithBuild(
  existingManifest: Partial<BuildManifest> | null | undefined,
  platform: string,
  newEntry: BuildManifestEntry,
  options?: { now?: number; retentionMs?: number }
): { manifest: BuildManifest; prunedEntries: BuildManifestEntry[] };
export function publishArtifactToSyncDir(params: {
  syncRoot: string;
  platform: string;
  sourceFilePath: string;
  fileName: string;
  version: string;
  buildNumber: number;
  commitSha?: string;
  now?: number;
  retentionMs?: number;
}): {
  platformDir: string;
  manifestPath: string;
  destFilePath: string;
  entry: BuildManifestEntry;
  manifest: BuildManifest;
  deletedFiles: string[];
};
