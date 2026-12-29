#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeFileSha256,
  publishArtifactToSyncDir,
  readJsonIfExists,
} from './local-builds-lib.mjs';

function parseArgs(argv) {
  const options = {
    syncRoot: process.env.RSS_SYNC_ROOT || '',
    repo: process.env.GITHUB_REPO || '',
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--sync-root' && argv[i + 1]) {
      options.syncRoot = path.resolve(argv[++i]);
    } else if (arg === '--repo' && argv[i + 1]) {
      options.repo = argv[++i];
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!options.syncRoot) {
    throw new Error(
      'Missing sync root. Pass --sync-root <path> or set RSS_SYNC_ROOT env var.'
    );
  }

  return options;
}

function ghJson(args) {
  const output = execFileSync('gh', args, { encoding: 'utf8' });
  return JSON.parse(output);
}

function verifyChecksum(filePath, expectedSha256) {
  const { sha256 } = computeFileSha256(filePath);
  if (sha256.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new Error(
      `SHA-256 mismatch for ${path.basename(filePath)}: expected ${expectedSha256}, got ${sha256}`
    );
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const repoArgs = options.repo ? ['--repo', options.repo] : [];

  const apiRepoPath = options.repo ? `repos/${options.repo}` : 'repos/{owner}/{repo}';
  const rawReleases = ghJson(['api', `${apiRepoPath}/releases?per_page=10`]);
  const releases = rawReleases.map((rel) => ({
    tagName: rel.tag_name,
    createdAt: rel.created_at,
    isDraft: Boolean(rel.draft),
    isPrerelease: Boolean(rel.prerelease),
  }));

  const buildReleases = releases
    .filter((rel) => !rel.isDraft && /^build-\d+$/.test(rel.tagName))
    .sort((a, b) => {
      const numA = Number.parseInt(a.tagName.replace('build-', ''), 10);
      const numB = Number.parseInt(b.tagName.replace('build-', ''), 10);
      return numA - numB;
    });

  if (buildReleases.length === 0) {
    console.log('No build-* releases found.');
    return;
  }

  const knownByPlatform = {
    android: new Set(
      (
        readJsonIfExists(path.join(options.syncRoot, 'updates', 'android', 'manifest.json'))
          ?.builds ?? []
      ).map((b) => b.buildNumber)
    ),
    macos: new Set(
      (
        readJsonIfExists(path.join(options.syncRoot, 'updates', 'macos', 'manifest.json'))
          ?.builds ?? []
      ).map((b) => b.buildNumber)
    ),
  };

  for (const rel of buildReleases) {
    const buildNumber = Number.parseInt(rel.tagName.replace('build-', ''), 10);
    const needsAndroid = !knownByPlatform.android.has(buildNumber);
    const needsMacos = !knownByPlatform.macos.has(buildNumber);
    if (!needsAndroid && !needsMacos) continue;

    console.log(`\n==> Processing release ${rel.tagName}`);
    if (options.dryRun) {
      console.log(`  [dry-run] Would download/verify/publish ${rel.tagName}`);
      continue;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `rss-sync-${rel.tagName}-`));
    try {
      execFileSync('gh', ['release', 'download', rel.tagName, ...repoArgs, '-D', tmpDir], {
        stdio: 'inherit',
      });

      const metaPath = path.join(tmpDir, 'build-metadata.json');
      const metadata = readJsonIfExists(metaPath);
      const files = fs.readdirSync(tmpDir);

      if (needsAndroid) {
        const apkFile = files.find((f) => f.endsWith('.apk'));
        if (apkFile) {
          const apkPath = path.join(tmpDir, apkFile);
          if (metadata?.android?.sha256) {
            verifyChecksum(apkPath, metadata.android.sha256);
          }
          const version = metadata?.version || '0.1.0';
          publishArtifactToSyncDir({
            syncRoot: options.syncRoot,
            platform: 'android',
            sourceFilePath: apkPath,
            fileName: apkFile,
            version,
            buildNumber,
            commitSha: metadata?.commitSha || rel.tagName,
          });
          console.log(`  ✓ Published android: ${apkFile}`);
        }
      }

      if (needsMacos) {
        const macFile = files.find((f) => f.endsWith('.app.tar.gz'));
        if (macFile) {
          const macPath = path.join(tmpDir, macFile);
          if (metadata?.macos?.sha256) {
            verifyChecksum(macPath, metadata.macos.sha256);
          }
          const version = metadata?.version || '0.1.0';
          publishArtifactToSyncDir({
            syncRoot: options.syncRoot,
            platform: 'macos',
            sourceFilePath: macPath,
            fileName: macFile,
            version,
            buildNumber,
            commitSha: metadata?.commitSha || rel.tagName,
          });
          console.log(`  ✓ Published macos: ${macFile}`);
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

try {
  main();
} catch (err) {
  console.error(`\nSync failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
