import type { PdfFileEntry, PlatformAdapter } from '../platform/adapter';
import { useRssStore } from '../store/useRssStore';
import type { PdfDocument } from '../types/reading';

export const PDF_INDEX_CACHE_KEY = 'pdf_index_cache_v1';

export interface PdfIndexCacheEntry {
  id: string;
  title: string;
  addedAt?: number;
  totalPages?: number;
}

type PdfIndexCacheMap = Record<string, PdfIndexCacheEntry>;

let memoryCache: PdfIndexCacheMap = {};

function isValidCacheEntry(value: unknown): value is PdfIndexCacheEntry {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === 'string' &&
    candidate.id.length > 0 &&
    typeof candidate.title === 'string' &&
    candidate.title.length > 0 &&
    (candidate.addedAt === undefined ||
      (typeof candidate.addedAt === 'number' && Number.isFinite(candidate.addedAt))) &&
    (candidate.totalPages === undefined ||
      (typeof candidate.totalPages === 'number' &&
        Number.isFinite(candidate.totalPages) &&
        candidate.totalPages >= 1))
  );
}

export function readPdfIndexCache(): PdfIndexCacheMap {
  if (typeof localStorage !== 'undefined') {
    const raw = localStorage.getItem(PDF_INDEX_CACHE_KEY);
    if (!raw) return {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {};
      }
      const clean: PdfIndexCacheMap = {};
      for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
        if (isValidCacheEntry(entry)) {
          clean[key] = entry;
        }
      }
      return clean;
    } catch {
      return {};
    }
  }
  return { ...memoryCache };
}

export function writePdfIndexCache(cache: PdfIndexCacheMap): void {
  memoryCache = { ...cache };
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(PDF_INDEX_CACHE_KEY, JSON.stringify(cache));
  }
}

export function resetPdfIndexCacheForTests(): void {
  memoryCache = {};
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem(PDF_INDEX_CACHE_KEY);
  }
}

export function buildPdfCacheKey(
  entry: Pick<PdfFileEntry, 'relativePath' | 'fileSize' | 'mtimeMs'>
): string {
  return `${entry.relativePath}|${entry.fileSize}|${entry.mtimeMs}`;
}

export function derivePdfTitle(fileName: string): string {
  const withoutExt = fileName.replace(/\.pdf$/i, '');
  const cleaned = withoutExt.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || fileName;
}

export function updatePdfCacheMetadata(
  entry: Pick<PdfFileEntry, 'relativePath' | 'fileSize' | 'mtimeMs'>,
  patch: { title?: string; totalPages?: number }
): void {
  const key = buildPdfCacheKey(entry);
  const cache = readPdfIndexCache();
  const existing = cache[key];
  if (!existing) return;

  cache[key] = {
    ...existing,
    ...(patch.title && patch.title.trim() ? { title: patch.title.trim() } : {}),
    ...(typeof patch.totalPages === 'number' &&
    Number.isFinite(patch.totalPages) &&
    patch.totalPages >= 1
      ? { totalPages: Math.trunc(patch.totalPages) }
      : {}),
  };
  writePdfIndexCache(cache);
}

/**
 * Scans `<syncRoot>/pdfs/` via `adapter.listPdfFiles()`, reuses cached partial SHA-256 IDs
 * from device-local `localStorage` (`pdf_index_cache_v1`), hashes only new/modified files,
 * updates the cache, and exposes `PdfDocument[]` in the Zustand store.
 */
export async function indexPdfFiles(
  adapter: PlatformAdapter,
  options: { updateStore?: boolean; importedRelativePath?: string } = {}
): Promise<PdfDocument[]> {
  const { updateStore = true, importedRelativePath } = options;
  const entries = await adapter.listPdfFiles();
  const prevCache = readPdfIndexCache();
  const addedAtById = new Map<string, number>();
  for (const cachedEntry of Object.values(prevCache)) {
    if (typeof cachedEntry.addedAt === 'number' && Number.isFinite(cachedEntry.addedAt)) {
      const existing = addedAtById.get(cachedEntry.id);
      if (existing === undefined || cachedEntry.addedAt > existing) {
        addedAtById.set(cachedEntry.id, cachedEntry.addedAt);
      }
    }
  }

  const nextCache: PdfIndexCacheMap = {};
  const docs: PdfDocument[] = [];
  const discoveryNow = Date.now();

  for (const entry of entries) {
    const key = buildPdfCacheKey(entry);
    const cached = prevCache[key];

    let id: string;
    let title: string;
    let addedAt: number;
    let totalPages: number | undefined;

    if (cached && importedRelativePath !== entry.relativePath) {
      id = cached.id;
      title = cached.title;
      addedAt = cached.addedAt ?? entry.mtimeMs;
      totalPages = cached.totalPages;
      nextCache[key] = { ...cached, addedAt };
    } else {
      id = await adapter.computePartialSha256(entry.absoluteUri, entry.fileSize);
      title = derivePdfTitle(entry.fileName);
      addedAt =
        importedRelativePath === entry.relativePath
          ? discoveryNow
          : (addedAtById.get(id) ?? discoveryNow);
      totalPages = cached?.totalPages;
      nextCache[key] = {
        id,
        title,
        addedAt,
        ...(totalPages !== undefined ? { totalPages } : {}),
      };
    }

    docs.push({
      id,
      fileName: entry.fileName,
      title,
      filePath: entry.relativePath,
      absoluteUri: entry.absoluteUri,
      fileSize: entry.fileSize,
      mtimeMs: entry.mtimeMs,
      addedAt,
      ...(totalPages !== undefined ? { totalPages } : {}),
    });
  }

  writePdfIndexCache(nextCache);
  docs.sort((a, b) => {
    const diff = (b.addedAt ?? b.mtimeMs) - (a.addedAt ?? a.mtimeMs);
    return diff !== 0 ? diff : b.mtimeMs - a.mtimeMs;
  });

  if (updateStore) {
    useRssStore.getState().setPdfs(docs);
  }

  return docs;
}
