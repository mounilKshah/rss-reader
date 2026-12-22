#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  publishArtifactToSyncDir,
  readJsonIfExists,
  resolveNextBuildNumber,
} from './local-builds-lib.mjs';
import { resolveJavaHome, runTestPipeline } from './test-pipeline.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const options = {
    skipTests: false,
    androidOnly: false,
    macosOnly: false,
    syncRoot: process.env.RSS_SYNC_ROOT || path.join(os.homedir(), 'Sync', 'rss-sync'),
    buildNumber: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--skip-tests') {
      options.skipTests = true;
    } else if (arg === '--android-only') {
      options.androidOnly = true;
    } else if (arg === '--macos-only') {
      options.macosOnly = true;
    } else if (arg === '--sync-root' && argv[i + 1]) {
      options.syncRoot = path.resolve(argv[++i]);
    } else if (arg === '--build-number' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error(`Invalid --build-number value: ${argv[i]}`);
      }
      options.buildNumber = parsed;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (options.androidOnly && options.macosOnly) {
    throw new Error('Cannot combine --android-only and --macos-only');
  }

  return options;
}

function runCommand(label, command, args, options = {}) {
  const start = Date.now();
  console.log(`\n==> ${label}`);
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? ROOT_DIR,
    env: options.env ?? process.env,
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    throw new Error(`${label} failed with exit code ${result.status ?? 1}`);
  }
  const elapsedSec = ((Date.now() - start) / 1000).toFixed(1);
  console.log(`✓ ${label} (${elapsedSec}s)`);
}

function getCommitSha() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
    }).trim();
  } catch {
    return 'local';
  }
}

function ensureAndroidSigningConfig(javaHome) {
  if (
    process.env.ANDROID_KEYSTORE_PATH &&
    process.env.ANDROID_KEYSTORE_PASSWORD &&
    process.env.ANDROID_KEY_ALIAS
  ) {
    return {
      storeFile: process.env.ANDROID_KEYSTORE_PATH,
      storePassword: process.env.ANDROID_KEYSTORE_PASSWORD,
      keyAlias: process.env.ANDROID_KEY_ALIAS,
      keyPassword:
        process.env.ANDROID_KEY_PASSWORD || process.env.ANDROID_KEYSTORE_PASSWORD,
    };
  }

  const androidDir = path.join(os.homedir(), '.android');
  const signingJsonPath = path.join(androidDir, 'rss-reader-signing.json');
  const defaultKeystorePath = path.join(androidDir, 'rss-reader-release.jks');

  if (fs.existsSync(signingJsonPath) && fs.existsSync(defaultKeystorePath)) {
    const saved = readJsonIfExists(signingJsonPath);
    if (saved?.storePassword && saved?.keyAlias) {
      return {
        storeFile: defaultKeystorePath,
        storePassword: saved.storePassword,
        keyAlias: saved.keyAlias,
        keyPassword: saved.keyPassword || saved.storePassword,
      };
    }
  }

  fs.mkdirSync(androidDir, { recursive: true });
  const password = randomBytes(18).toString('base64url');
  const keyAlias = 'rssreader';
  const keytoolBin = javaHome ? path.join(javaHome, 'bin', 'keytool') : 'keytool';

  if (fs.existsSync(defaultKeystorePath)) {
    throw new Error(
      `Found ${defaultKeystorePath} without ${signingJsonPath}. Provide ANDROID_KEYSTORE_PATH/ANDROID_KEYSTORE_PASSWORD/ANDROID_KEY_ALIAS env vars.`
    );
  }

  console.log(`\n==> Generating persistent local Android release keystore at ${defaultKeystorePath}`);
  const gen = spawnSync(
    keytoolBin,
    [
      '-genkeypair',
      '-v',
      '-keystore',
      defaultKeystorePath,
      '-alias',
      keyAlias,
      '-keyalg',
      'RSA',
      '-keysize',
      '2048',
      '-validity',
      '10000',
      '-storepass',
      password,
      '-keypass',
      password,
      '-dname',
      'CN=Personal RSS Reader Local, OU=Local, O=RSSReader, L=Local, ST=Local, C=US',
    ],
    { stdio: 'inherit' }
  );
  if (gen.status !== 0) {
    throw new Error('Failed to generate local Android release keystore with keytool');
  }

  fs.writeFileSync(
    signingJsonPath,
    `${JSON.stringify({ storeFile: defaultKeystorePath, keyAlias, storePassword: password, keyPassword: password }, null, 2)}\n`,
    { mode: 0o600 }
  );

  return {
    storeFile: defaultKeystorePath,
    storePassword: password,
    keyAlias,
    keyPassword: password,
  };
}

function acquireBuildLock(lockPath) {
  const tryCreate = () => {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    fs.closeSync(fd);
  };

  try {
    tryCreate();
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    let existingPid = null;
    try {
      const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (typeof raw?.pid === 'number') existingPid = raw.pid;
    } catch {
      // Corrupt/stale lock file; safe to replace
    }

    let alive = false;
    if (existingPid && existingPid !== process.pid) {
      try {
        process.kill(existingPid, 0);
        alive = true;
      } catch {
        alive = false;
      }
    }

    if (alive) {
      throw new Error(
        `Another build is already running on this machine (pid=${existingPid}, lock=${lockPath}).`
      );
    }

    fs.rmSync(lockPath, { force: true });
    tryCreate();
  }

  return () => {
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // Best-effort cleanup
    }
  };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  const tauriConf = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'src-tauri', 'tauri.conf.json'), 'utf8')
  );
  const version = tauriConf.version || pkg.version || '0.1.0';
  const buildAndroid = !options.macosOnly;
  const buildMacos = !options.androidOnly;

  const existingAndroidManifest = readJsonIfExists(
    path.join(options.syncRoot, 'updates', 'android', 'manifest.json')
  );
  const existingMacosManifest = readJsonIfExists(
    path.join(options.syncRoot, 'updates', 'macos', 'manifest.json')
  );
  const buildNumber =
    options.buildNumber ??
    resolveNextBuildNumber([existingAndroidManifest, existingMacosManifest]);
  const commitSha = getCommitSha();
  const buildEnv = {
    ...process.env,
    VITE_APP_VERSION: version,
    VITE_BUILD_NUMBER: String(buildNumber),
    BUILD_NUMBER: String(buildNumber),
  };

  console.log(`Local build pipeline: v${version} (build #${buildNumber}, commit ${commitSha})`);
  console.log(`Sync root: ${options.syncRoot}`);

  if (!options.skipTests) {
    runTestPipeline({
      skipRust: !buildMacos,
      skipAndroid: !buildAndroid,
    });
  }

  const published = [];

  if (buildAndroid) {
    const javaHome = resolveJavaHome();
    const signing = ensureAndroidSigningConfig(javaHome);
    const androidEnv = {
      ...buildEnv,
      ...(javaHome ? { JAVA_HOME: javaHome } : {}),
      ANDROID_KEYSTORE_PATH: signing.storeFile,
      ANDROID_KEYSTORE_PASSWORD: signing.storePassword,
      ANDROID_KEY_ALIAS: signing.keyAlias,
      ANDROID_KEY_PASSWORD: signing.keyPassword,
    };

    runCommand('Build web assets for Android', 'npm', ['run', 'build'], { env: buildEnv });
    runCommand('Sync Capacitor Android project', 'npx', ['cap', 'sync', 'android'], {
      env: androidEnv,
    });
    runCommand(
      `Build signed Android release APK (versionCode=${buildNumber})`,
      path.join(ROOT_DIR, 'android', 'gradlew'),
      [
        '-p',
        path.join(ROOT_DIR, 'android'),
        'assembleRelease',
        `-PversionCode=${buildNumber}`,
        `-PversionName=${version}-b${buildNumber}`,
      ],
      { env: androidEnv }
    );

    const apkSource = path.join(
      ROOT_DIR,
      'android',
      'app',
      'build',
      'outputs',
      'apk',
      'release',
      'app-release.apk'
    );
    if (!fs.existsSync(apkSource)) {
      throw new Error(`Expected APK not found at ${apkSource}`);
    }

    const apkFileName = `rss-reader-${version}-b${buildNumber}.apk`;
    const result = publishArtifactToSyncDir({
      syncRoot: options.syncRoot,
      platform: 'android',
      sourceFilePath: apkSource,
      fileName: apkFileName,
      version,
      buildNumber,
      commitSha,
    });
    published.push(result);
  }

  if (buildMacos) {
    const tauriConfigOverride = JSON.stringify({
      bundle: {
        macOS: {
          bundleVersion: String(buildNumber),
        },
      },
    });
    runCommand(
      `Build macOS Tauri .app bundle (bundleVersion=${buildNumber})`,
      'npx',
      ['tauri', 'build', '--bundles', 'app', '--config', tauriConfigOverride],
      { env: buildEnv }
    );

    const productName = tauriConf.productName || 'Personal RSS Reader';
    const appBundleDir = path.join(ROOT_DIR, 'src-tauri', 'target', 'release', 'bundle', 'macos');
    const appBundlePath = path.join(appBundleDir, `${productName}.app`);
    if (!fs.existsSync(appBundlePath)) {
      throw new Error(`Expected macOS .app bundle not found at ${appBundlePath}`);
    }

    const archiveName = `${productName.replace(/\s+/g, '-')}-${version}-b${buildNumber}-${process.arch}.app.tar.gz`;
    const archiveStagingPath = path.join(os.tmpdir(), `${archiveName}.${process.pid}.tmp`);

    runCommand('Package macOS .app archive', 'tar', [
      '-czf',
      archiveStagingPath,
      '-C',
      appBundleDir,
      `${productName}.app`,
    ]);

    try {
      const result = publishArtifactToSyncDir({
        syncRoot: options.syncRoot,
        platform: 'macos',
        sourceFilePath: archiveStagingPath,
        fileName: archiveName,
        version,
        buildNumber,
        commitSha,
      });
      published.push(result);
    } finally {
      if (fs.existsSync(archiveStagingPath)) {
        fs.unlinkSync(archiveStagingPath);
      }
    }
  }

  console.log('\nPublished local builds:');
  for (const item of published) {
    console.log(
      `- ${item.manifest.platform}: ${item.destFilePath} (${item.entry.sizeBytes} bytes, sha256=${item.entry.sha256.slice(0, 12)}…)`
    );
    if (item.deletedFiles.length > 0) {
      console.log(`  Purged expired (>7d): ${item.deletedFiles.join(', ')}`);
    }
  }
}

const lockPath = path.join(os.tmpdir(), 'rss-reader-local-build.lock');
let releaseLock = null;
try {
  releaseLock = acquireBuildLock(lockPath);
  main();
} catch (err) {
  console.error(`\nLocal build failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
} finally {
  releaseLock?.();
}
