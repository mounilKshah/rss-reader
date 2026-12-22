#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function resolveJavaHome(env = process.env) {
  if (env.JAVA_HOME && fs.existsSync(env.JAVA_HOME)) {
    return env.JAVA_HOME;
  }
  const candidates = [
    '/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
    '/opt/homebrew/opt/openjdk@21',
    '/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home',
    '/opt/homebrew/opt/openjdk@17',
    '/opt/homebrew/opt/openjdk',
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function runStep(label, command, args, options = {}) {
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

export function runTestPipeline(flags = {}) {
  const skipRust = Boolean(flags.skipRust);
  const skipAndroid = Boolean(flags.skipAndroid);
  const skipPython = Boolean(flags.skipPython);

  runStep('TypeScript + Vite build', 'npm', ['run', 'build']);
  runStep('Vitest unit & integration suite', 'npm', ['test']);

  if (!skipRust) {
    runStep('Rust cargo test', 'cargo', [
      'test',
      '--manifest-path',
      path.join('src-tauri', 'Cargo.toml'),
    ]);
  }

  if (!skipAndroid) {
    const javaHome = resolveJavaHome();
    const androidEnv = {
      ...process.env,
      ...(javaHome ? { JAVA_HOME: javaHome } : {}),
    };
    runStep('Android Gradle unit tests', path.join(ROOT_DIR, 'android', 'gradlew'), [
      '-p',
      path.join(ROOT_DIR, 'android'),
      'testDebugUnitTest',
    ], { env: androidEnv });
  }

  if (!skipPython) {
    const venvCandidates = [
      path.join(ROOT_DIR, 'paper-extractor', '.venv', 'bin', 'python'),
      path.join(os.homedir(), 'paper-extractor', '.venv', 'bin', 'python'),
    ];
    const pythonWithPytest = venvCandidates.find((candidate) => {
      if (!fs.existsSync(candidate)) return false;
      const check = spawnSync(candidate, ['-m', 'pytest', '--version'], { stdio: 'ignore' });
      return check.status === 0;
    });

    if (pythonWithPytest) {
      runStep('Python paper-extractor pytest', pythonWithPytest, [
        '-m',
        'pytest',
        path.join('paper-extractor', 'tests'),
        '-q',
      ]);
    } else {
      runStep('Python paper-extractor syntax check', 'python3', [
        '-m',
        'compileall',
        '-q',
        'paper-extractor',
      ]);
    }
  }
}

const isMain = path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
if (isMain) {
  const args = new Set(process.argv.slice(2));
  try {
    runTestPipeline({
      skipRust: args.has('--skip-rust'),
      skipAndroid: args.has('--skip-android'),
      skipPython: args.has('--skip-python'),
    });
    console.log('\nAll local pipeline checks passed.');
  } catch (err) {
    console.error(`\nPipeline failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
