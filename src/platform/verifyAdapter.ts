import type { PlatformAdapter } from './adapter';

export interface AdapterVerificationResult {
  ok: boolean;
  deviceId: string;
  syncRoot: string;
  testFilePath: string;
  steps: Array<{
    name: string;
    passed: boolean;
    detail: string;
  }>;
  error?: string;
}

export async function verifyPlatformFileRoundtrip(
  adapter: PlatformAdapter,
  testFilePath = `state/verify-${adapter.deviceId}.txt`
): Promise<AdapterVerificationResult> {
  const steps: AdapterVerificationResult['steps'] = [];
  let syncRoot = '';

  try {
    syncRoot = await adapter.getSyncRoot();
    steps.push({
      name: 'getSyncRoot',
      passed: syncRoot.length > 0,
      detail: syncRoot,
    });

    const initialPayload = `syncthing-verify:${adapter.deviceId}:${Date.now()}\n`;
    await adapter.writeTextFile(testFilePath, initialPayload);
    steps.push({
      name: 'writeTextFile',
      passed: true,
      detail: `Wrote ${testFilePath}`,
    });

    const appendedLine = '{"verify":true}';
    await adapter.appendTextFile(testFilePath, appendedLine);
    steps.push({
      name: 'appendTextFile',
      passed: true,
      detail: `Appended NDJSON line to ${testFilePath}`,
    });

    const readBack = await adapter.readTextFile(testFilePath);
    const expected = `${initialPayload}${appendedLine}\n`;
    const readPassed = readBack === expected;
    steps.push({
      name: 'readTextFile',
      passed: readPassed,
      detail: readPassed
        ? 'Read back exact written + appended content'
        : `Mismatch: got ${JSON.stringify(readBack)}`,
    });

    const parentDir = testFilePath.includes('/')
      ? testFilePath.slice(0, testFilePath.lastIndexOf('/'))
      : '';
    const fileName = testFilePath.includes('/')
      ? testFilePath.slice(testFilePath.lastIndexOf('/') + 1)
      : testFilePath;
    const entries = await adapter.listDir(parentDir);
    const listed = entries.includes(fileName);
    steps.push({
      name: 'listDir',
      passed: listed,
      detail: listed ? `Found ${fileName} in "${parentDir || '.'}"` : `Entries: ${entries.join(', ')}`,
    });

    const tmpPath = `${testFilePath}.tmp`;
    await adapter.writeTextFile(tmpPath, expected);
    await adapter.renameFile(tmpPath, testFilePath);
    const afterRename = await adapter.readTextFile(testFilePath);
    const renamedOk = afterRename === expected && (await adapter.readTextFile(tmpPath)) === null;
    steps.push({
      name: 'renameFile',
      passed: renamedOk,
      detail: renamedOk
        ? `Atomically renamed ${tmpPath} -> ${testFilePath}`
        : `Rename verification failed`,
    });

    await adapter.deleteFile(testFilePath);
    const afterDelete = await adapter.readTextFile(testFilePath);
    const deletedOk = afterDelete === null;
    steps.push({
      name: 'deleteFile',
      passed: deletedOk,
      detail: deletedOk ? `Deleted ${testFilePath}` : 'File still exists after delete',
    });

    const ok = steps.every((s) => s.passed);
    return {
      ok,
      deviceId: adapter.deviceId,
      syncRoot,
      testFilePath,
      steps,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      deviceId: adapter.deviceId,
      syncRoot,
      testFilePath,
      steps,
      error: message,
    };
  }
}
