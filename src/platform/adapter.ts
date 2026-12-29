import type { BlogContent, BlogIndexEntry, WeeklyBlogPost } from '../types/blogs';
import type { RecommendationsManifest } from '../types/recommendations';

export interface HttpResponse {
  status: number;
  body: string;
  headers: Record<string, string>;
}

export type DeviceId = 'mac' | 'android';

export interface PdfFileEntry {
  fileName: string;
  relativePath: string; // e.g., "pdfs/book.pdf"
  absoluteUri: string;  // Native path (Tauri) or file:// URI (Capacitor)
  fileSize: number;
  mtimeMs: number;
}

export interface ExportTextFileResult {
  savedPath?: string;
  shared?: boolean;
}

export interface PickedTextFile {
  name: string;
  content: string;
}

export interface PickedPdfBytes {
  cancelled: boolean;
  name?: string;
  bytes?: Uint8Array;
  fileSize?: number;
}

export const MAX_PAPER_PDF_BYTES = 50 * 1024 * 1024; // 50 MiB

export interface PlatformAdapter {
  deviceId: DeviceId;
  isDesktop: boolean;
  getSyncRoot(): Promise<string>;
  readTextFile(relativePath: string): Promise<string | null>;
  writeTextFile(relativePath: string, content: string): Promise<void>;
  writeBinaryFile(relativePath: string, bytes: Uint8Array): Promise<void>;
  appendTextFile(relativePath: string, line: string): Promise<void>;
  listDir(relativePath: string): Promise<string[]>;
  deleteFile(relativePath: string): Promise<void>;
  renameFile(fromRelativePath: string, toRelativePath: string): Promise<void>;
  httpGet(url: string, headers?: Record<string, string>): Promise<HttpResponse>;
  fetchText(url: string): Promise<string>;
  listDigestFiles(): Promise<string[]>;
  readDigestFile(filename: string): Promise<string>;
  writeDigestFileAtomic(filename: string, content: string): Promise<void>;
  deleteDigestFile(filename: string): Promise<void>;
  readBlogsIndex(): Promise<BlogIndexEntry[]>;
  readBlogItem(id: string): Promise<BlogContent | null>;
  writeBlogItemAtomic(id: string, item: BlogContent): Promise<void>;
  listWeeklyBlogFiles(): Promise<string[]>;
  readWeeklyBlogFile(name: string): Promise<WeeklyBlogPost | null>;
  writeWeeklyBlogFileAtomic(name: string, data: WeeklyBlogPost): Promise<void>;
  readRecommendations(): Promise<RecommendationsManifest | null>;
  listPdfFiles(): Promise<PdfFileEntry[]>;
  computePartialSha256(absoluteUri: string, fileSize: number): Promise<string>;
  getPdfStreamUrl(absoluteUri: string): string;
  readPdfRange?(absoluteUri: string, offset: number, length: number): Promise<Uint8Array>;
  importPdfToSyncFolder(): Promise<PdfFileEntry | null>;
  pickPdfBytes(): Promise<PickedPdfBytes>;
  exportTextFile(
    filename: string,
    content: string,
    mimeType: string,
    options?: { share?: boolean }
  ): Promise<ExportTextFileResult>;
  pickTextFile(extensions: string[]): Promise<PickedTextFile | null>;
  readLocalAppDataFile?(relativePath: string): Promise<string | null>;
  writeLocalAppDataFile?(relativePath: string, content: string): Promise<void>;
}

const SYNCTHING_TMP_PATTERN = /^\.syncthing\..*\.tmp$/i;
const SYNC_CONFLICT_PATTERN = /\.sync-conflict-/i;

export function isIgnoredPdfEntry(name: string): boolean {
  if (!name) return true;
  if (name === '.stfolder' || name === '.stignore') return true;
  if (name.startsWith('.')) return true;
  if (SYNCTHING_TMP_PATTERN.test(name)) return true;
  if (SYNC_CONFLICT_PATTERN.test(name)) return true;
  return false;
}

export function isValidPdfFile(fileName: string, fileSize: number): boolean {
  if (isIgnoredPdfEntry(fileName)) return false;
  if (!/\.pdf$/i.test(fileName)) return false;
  if (!Number.isFinite(fileSize) || fileSize <= 0) return false;
  return true;
}

export function sanitizePdfFileName(rawName: string): string {
  const base = rawName.split(/[\\/]/).pop()?.trim() ?? '';
  const cleaned = base.replace(/[\x00-\x1f]/g, '').replace(/^\.+/, '');
  if (!cleaned) {
    return `document-${Date.now()}.pdf`;
  }
  return /\.pdf$/i.test(cleaned) ? cleaned : `${cleaned}.pdf`;
}

export function sanitizeExportFileName(rawName: string, fallback = 'export.txt'): string {
  const base = rawName.split(/[\\/]/).pop()?.trim() ?? '';
  const cleaned = base.replace(/[\x00-\x1f]/g, '').replace(/^\.+/, '');
  return cleaned || fallback;
}

export function pickFileViaDom(accept: string): Promise<File | null> {
  if (typeof document === 'undefined') {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    input.style.top = '-9999px';
    input.style.opacity = '0';
    input.style.pointerEvents = 'none';

    let settled = false;
    let focusTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (focusTimer !== null) {
        clearTimeout(focusTimer);
      }
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('focus', handleWindowFocus);
      input.remove();
    };
    const finish = (file: File | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(file);
    };

    const handleWindowFocus = () => {
      focusTimer = setTimeout(() => {
        if (!settled) {
          finish(input.files?.[0] ?? null);
        }
      }, 1000);
    };

    const handleWindowBlur = () => {
      window.addEventListener('focus', handleWindowFocus, { once: true });
    };

    input.addEventListener('change', () => {
      finish(input.files?.[0] ?? null);
    });
    input.addEventListener('cancel', () => {
      finish(null);
    });
    window.addEventListener('blur', handleWindowBlur, { once: true });

    document.body.appendChild(input);
    input.click();
  });
}

export function pickPdfFileViaDom(): Promise<File | null> {
  return pickFileViaDom('.pdf,application/pdf');
}

export async function pickPdfBytesViaDom(
  maxBytes = MAX_PAPER_PDF_BYTES
): Promise<PickedPdfBytes> {
  const file = await pickPdfFileViaDom();
  if (!file) {
    return { cancelled: true };
  }
  if (file.size > maxBytes) {
    throw new Error(
      `PDF exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB limit for text extraction.`
    );
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  return {
    cancelled: false,
    name: file.name,
    bytes,
    fileSize: bytes.byteLength,
  };
}

export async function pickTextFileViaDom(
  extensions: string[],
  extraMimeTypes: string[] = []
): Promise<PickedTextFile | null> {
  const normalizedExts = extensions
    .map((ext) => ext.trim().replace(/^\./, '').toLowerCase())
    .filter(Boolean)
    .map((ext) => `.${ext}`);
  const accept = [...normalizedExts, ...extraMimeTypes].join(',') || '.opml,.xml';
  const file = await pickFileViaDom(accept);
  if (!file) return null;
  const content = await file.text();
  return {
    name: file.name,
    content,
  };
}

export function normalizeRelativePath(relativePath: string): string {
  const cleaned = relativePath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');

  const segments = cleaned.split('/').filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      throw new Error(`Invalid relative path segment "${segment}" in "${relativePath}"`);
    }
  }
  return segments.join('/');
}
