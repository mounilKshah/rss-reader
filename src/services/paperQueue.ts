import {
  MAX_PAPER_PDF_BYTES,
  type DeviceId,
  type PlatformAdapter,
  sanitizePdfFileName,
} from '../platform/adapter';
import { computePartialSha256FromBytes, sha256Hex16 } from '../utils/hash';

export type PaperExtractionTier = 'flash' | 'basic' | 'standard';

export const PAPER_INBOX_DIR = 'paper_inbox';
export const MINERU_DAEMON_BASE_URL = 'http://127.0.0.1:8765';

export interface PaperMetaSidecar {
  originalName: string;
  tier: PaperExtractionTier;
  uploadedAt: number;
  sourceDevice: DeviceId;
}

export interface QueuedPaperResult {
  partialHash: string;
  articleId: string;
  originalName: string;
  tier: PaperExtractionTier;
  uploadedAt: number;
  pdfPath: string;
  metaPath: string;
}

export interface MinerUHealthStatus {
  status: string;
  concurrency: number;
  syncRoot: string;
  startedAt: number;
  queueDepth: number;
  activeJob: {
    fileName: string;
    partialHash: string;
    startedAt: number;
  } | null;
  processedCount: number;
  failedCount: number;
  lastCompleted: {
    articleId: string;
    title: string;
    tier: string;
    completedAt: number;
  } | null;
  lastError: {
    fileName: string;
    partialHash: string;
    reason: string;
    error: string;
    failedAt: number;
  } | null;
}

export interface MinerUFailedJob {
  partialHash: string;
  fileName: string;
  originalName: string;
  tier: string;
  reason: string;
  error: string;
  failedAt: number;
}

/**
 * Stages a PDF and metadata sidecar into `<syncRoot>/paper_inbox/` using atomic `.tmp` renames
 * so Syncthing and the Mac MinerU watcher never observe half-written files.
 */
export async function queueResearchPaperBytes(
  adapter: PlatformAdapter,
  bytes: Uint8Array,
  filename: string,
  tier: PaperExtractionTier = 'flash'
): Promise<QueuedPaperResult> {
  if (!bytes || bytes.byteLength === 0) {
    throw new Error('Selected PDF file is empty.');
  }
  if (bytes.byteLength > MAX_PAPER_PDF_BYTES) {
    throw new Error(
      `PDF exceeds the ${Math.round(MAX_PAPER_PDF_BYTES / (1024 * 1024))} MiB limit for text extraction.`
    );
  }

  const originalName = sanitizePdfFileName(filename || 'paper.pdf');
  const partialHash = await computePartialSha256FromBytes(bytes);
  const articleId = await sha256Hex16(`paper:${partialHash}`);
  const uploadedAt = Date.now();

  const pdfTmpPath = `${PAPER_INBOX_DIR}/${partialHash}.pdf.tmp`;
  const pdfPath = `${PAPER_INBOX_DIR}/${partialHash}.pdf`;
  const metaTmpPath = `${PAPER_INBOX_DIR}/${partialHash}.meta.json.tmp`;
  const metaPath = `${PAPER_INBOX_DIR}/${partialHash}.meta.json`;

  await adapter.writeBinaryFile(pdfTmpPath, bytes);
  await adapter.renameFile(pdfTmpPath, pdfPath);

  const sidecar: PaperMetaSidecar = {
    originalName,
    tier,
    uploadedAt,
    sourceDevice: adapter.deviceId,
  };
  await adapter.writeTextFile(metaTmpPath, JSON.stringify(sidecar, null, 2));
  await adapter.renameFile(metaTmpPath, metaPath);

  return {
    partialHash,
    articleId,
    originalName,
    tier,
    uploadedAt,
    pdfPath,
    metaPath,
  };
}

async function fetchJsonWithTimeout<T>(
  url: string,
  init: RequestInit = {},
  timeoutMs = 1500
): Promise<T | null> {
  if (typeof globalThis.fetch !== 'function') {
    return null;
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await globalThis.fetch(url, {
      ...init,
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response.ok) {
      return null;
    }
    return (await response.json()) as T;
  } catch {
    return null;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

export async function fetchMinerUHealth(
  adapter: PlatformAdapter,
  baseUrl = MINERU_DAEMON_BASE_URL
): Promise<MinerUHealthStatus | null> {
  if (adapter.deviceId !== 'mac') {
    return null;
  }
  return fetchJsonWithTimeout<MinerUHealthStatus>(`${baseUrl}/health`);
}

export async function fetchMinerUFailed(
  adapter: PlatformAdapter,
  baseUrl = MINERU_DAEMON_BASE_URL
): Promise<MinerUFailedJob[]> {
  if (adapter.deviceId !== 'mac') {
    return [];
  }
  const data = await fetchJsonWithTimeout<{ failed?: MinerUFailedJob[] }>(`${baseUrl}/failed`);
  return Array.isArray(data?.failed) ? data.failed : [];
}

export async function retryMinerUJob(
  partialHash: string,
  tier?: PaperExtractionTier,
  baseUrl = MINERU_DAEMON_BASE_URL
): Promise<{ status: string; partialHash: string; tier: string } | null> {
  return fetchJsonWithTimeout<{ status: string; partialHash: string; tier: string }>(
    `${baseUrl}/retry/${encodeURIComponent(partialHash)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(tier ? { tier } : {}),
    },
    3000
  );
}
