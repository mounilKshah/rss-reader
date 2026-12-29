import type { BlogContent, BlogIndexEntry, WeeklyBlogPost } from '../types/blogs';
import type { RecommendationsManifest } from '../types/recommendations';
import { computePartialSha256FromBuffer } from '../utils/hash';
import {
  DeviceId,
  ExportTextFileResult,
  HttpResponse,
  PdfFileEntry,
  PickedPdfBytes,
  PickedTextFile,
  PlatformAdapter,
  isIgnoredPdfEntry,
  isValidPdfFile,
  normalizeRelativePath,
  pickPdfBytesViaDom,
  pickPdfFileViaDom,
  pickTextFileViaDom,
  sanitizeExportFileName,
  sanitizePdfFileName,
} from './adapter';

const STORAGE_PREFIX = 'rss_sync_vfs:';
const LOCAL_APPDATA_PREFIX = 'rss_local_appdata:';
const BROWSER_VFS_URI_PREFIX = 'browser://vfs/';

export class BrowserFallbackAdapter implements PlatformAdapter {
  readonly deviceId: DeviceId;
  readonly isDesktop: boolean;
  private memoryStore = new Map<string, string>();
  private localAppDataMemory = new Map<string, string>();
  private binaryStore = new Map<string, Uint8Array>();
  private pdfMetaStore = new Map<string, { fileSize: number; mtimeMs: number }>();
  private streamUrlCache = new Map<string, string>();

  constructor(deviceId: DeviceId = 'mac', isDesktop = false) {
    this.deviceId = deviceId;
    this.isDesktop = isDesktop;
  }

  async getSyncRoot(): Promise<string> {
    return 'browser://localStorage/rss-sync';
  }

  private getKey(relativePath: string): string {
    return `${STORAGE_PREFIX}${normalizeRelativePath(relativePath)}`;
  }

  private readRaw(key: string): string | null {
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(key);
    }
    return this.memoryStore.get(key) ?? null;
  }

  private writeRaw(key: string, value: string): void {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, value);
    } else {
      this.memoryStore.set(key, value);
    }
  }

  private deleteRaw(key: string): void {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(key);
    } else {
      this.memoryStore.delete(key);
    }
  }

  private listKeys(): string[] {
    if (typeof localStorage !== 'undefined') {
      const keys: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith(STORAGE_PREFIX)) {
          keys.push(key);
        }
      }
      return keys;
    }
    return Array.from(this.memoryStore.keys());
  }

  async readTextFile(relativePath: string): Promise<string | null> {
    const key = this.getKey(relativePath);
    return this.readRaw(key);
  }

  async writeTextFile(relativePath: string, content: string): Promise<void> {
    const clean = normalizeRelativePath(relativePath);
    const key = this.getKey(clean);
    this.writeRaw(key, content);
    if (clean.startsWith('pdfs/')) {
      const bytes = new TextEncoder().encode(content);
      this.binaryStore.set(clean, bytes);
      this.pdfMetaStore.set(clean, {
        fileSize: bytes.byteLength,
        mtimeMs: this.pdfMetaStore.get(clean)?.mtimeMs ?? Date.now(),
      });
    }
  }

  async writeBinaryFile(
    relativePath: string,
    bytes: Uint8Array,
    mtimeMs = Date.now()
  ): Promise<void> {
    const clean = normalizeRelativePath(relativePath);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    this.binaryStore.set(clean, copy);
    this.pdfMetaStore.set(clean, {
      fileSize: copy.byteLength,
      mtimeMs,
    });
    const oldUrl = this.streamUrlCache.get(clean);
    if (oldUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(oldUrl);
    }
    this.streamUrlCache.delete(clean);
  }

  readBinaryFile(relativePath: string): Uint8Array | null {
    const clean = normalizeRelativePath(relativePath);
    return this.binaryStore.get(clean) ?? null;
  }

  async appendTextFile(relativePath: string, line: string): Promise<void> {
    const key = this.getKey(relativePath);
    const existing = this.readRaw(key) ?? '';
    const normalizedLine = line.endsWith('\n') ? line : `${line}\n`;
    this.writeRaw(key, `${existing}${normalizedLine}`);
  }

  async listDir(relativePath: string): Promise<string[]> {
    const cleanDir = normalizeRelativePath(relativePath);
    const prefix = cleanDir ? `${STORAGE_PREFIX}${cleanDir}/` : STORAGE_PREFIX;
    const binPrefix = cleanDir ? `${cleanDir}/` : '';
    const entries = new Set<string>();

    for (const key of this.listKeys()) {
      if (!key.startsWith(prefix)) continue;
      const remainder = key.slice(prefix.length);
      if (!remainder) continue;
      const firstSegment = remainder.split('/')[0];
      if (firstSegment) {
        entries.add(firstSegment);
      }
    }

    for (const relPath of this.binaryStore.keys()) {
      if (binPrefix && !relPath.startsWith(binPrefix)) continue;
      const remainder = binPrefix ? relPath.slice(binPrefix.length) : relPath;
      if (!remainder) continue;
      const firstSegment = remainder.split('/')[0];
      if (firstSegment) {
        entries.add(firstSegment);
      }
    }

    return Array.from(entries).sort();
  }

  async deleteFile(relativePath: string): Promise<void> {
    const clean = normalizeRelativePath(relativePath);
    const key = this.getKey(clean);
    this.deleteRaw(key);
    this.binaryStore.delete(clean);
    this.pdfMetaStore.delete(clean);
    const oldUrl = this.streamUrlCache.get(clean);
    if (oldUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(oldUrl);
    }
    this.streamUrlCache.delete(clean);
  }

  async renameFile(fromRelativePath: string, toRelativePath: string): Promise<void> {
    const cleanFrom = normalizeRelativePath(fromRelativePath);
    const cleanTo = normalizeRelativePath(toRelativePath);
    const fromKey = this.getKey(cleanFrom);
    const toKey = this.getKey(cleanTo);
    const content = this.readRaw(fromKey);
    const bin = this.binaryStore.get(cleanFrom);
    if (content === null && !bin) {
      throw new Error(`Cannot rename missing file: ${fromRelativePath}`);
    }
    if (content !== null) {
      this.writeRaw(toKey, content);
      this.deleteRaw(fromKey);
    }
    if (bin) {
      this.binaryStore.set(cleanTo, bin);
      this.binaryStore.delete(cleanFrom);
    }
    const meta = this.pdfMetaStore.get(cleanFrom);
    if (meta) {
      this.pdfMetaStore.set(cleanTo, meta);
      this.pdfMetaStore.delete(cleanFrom);
    }
  }

  async httpGet(url: string, headers?: Record<string, string>): Promise<HttpResponse> {
    const response = await fetch(url, {
      method: 'GET',
      headers,
    });
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key.toLowerCase()] = value;
    });
    const body = await response.text();
    return {
      status: response.status,
      body,
      headers: responseHeaders,
    };
  }

  async fetchText(url: string): Promise<string> {
    const response = await this.httpGet(url, {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status} fetching ${url}`);
    }
    return response.body;
  }

  async listDigestFiles(): Promise<string[]> {
    const entries = await this.listDir('digests');
    return entries.filter((name) => !isIgnoredPdfEntry(name));
  }

  async readDigestFile(filename: string): Promise<string> {
    const content = await this.readTextFile(`digests/${filename}`);
    if (content === null) {
      throw new Error(`Digest file not found: ${filename}`);
    }
    return content;
  }

  async writeDigestFileAtomic(filename: string, content: string): Promise<void> {
    const tmpPath = `digests/${filename}.tmp`;
    const finalPath = `digests/${filename}`;
    await this.writeTextFile(tmpPath, content);
    await this.renameFile(tmpPath, finalPath);
  }

  async deleteDigestFile(filename: string): Promise<void> {
    await this.deleteFile(`digests/${filename}`);
  }

  async readBlogsIndex(): Promise<BlogIndexEntry[]> {
    const content = await this.readTextFile('blogs/index.json');
    if (content === null) {
      return [];
    }
    try {
      const parsed = JSON.parse(content);
      return Array.isArray(parsed) ? (parsed as BlogIndexEntry[]) : [];
    } catch {
      return [];
    }
  }

  async readBlogItem(id: string): Promise<BlogContent | null> {
    const content = await this.readTextFile(`blogs/items/${id}.json`);
    if (content === null) {
      return null;
    }
    try {
      return JSON.parse(content) as BlogContent;
    } catch {
      return null;
    }
  }

  async writeBlogItemAtomic(id: string, item: BlogContent): Promise<void> {
    const tmpPath = `blogs/items/${id}.json.tmp`;
    const finalPath = `blogs/items/${id}.json`;
    await this.writeTextFile(tmpPath, JSON.stringify(item));
    await this.renameFile(tmpPath, finalPath);
  }

  async listWeeklyBlogFiles(): Promise<string[]> {
    const entries = await this.listDir('blogs/weekly');
    return entries.filter((name) => !isIgnoredPdfEntry(name) && name.endsWith('.json'));
  }

  async readWeeklyBlogFile(name: string): Promise<WeeklyBlogPost | null> {
    const content = await this.readTextFile(`blogs/weekly/${name}`);
    if (content === null) {
      return null;
    }
    try {
      return JSON.parse(content) as WeeklyBlogPost;
    } catch {
      return null;
    }
  }

  async writeWeeklyBlogFileAtomic(name: string, data: WeeklyBlogPost): Promise<void> {
    const tmpPath = `blogs/weekly/${name}.tmp`;
    const finalPath = `blogs/weekly/${name}`;
    await this.writeTextFile(tmpPath, JSON.stringify(data));
    await this.renameFile(tmpPath, finalPath);
  }

  async readRecommendations(): Promise<RecommendationsManifest | null> {
    const content = await this.readTextFile('recommendations.json');
    if (content === null) {
      return null;
    }
    try {
      return JSON.parse(content) as RecommendationsManifest;
    } catch {
      return null;
    }
  }

  private getPdfBytes(relativePath: string): Uint8Array | null {
    const clean = normalizeRelativePath(relativePath);
    const bin = this.binaryStore.get(clean);
    if (bin) return bin;
    const raw = this.readRaw(this.getKey(clean));
    if (raw === null) return null;
    return new TextEncoder().encode(raw);
  }

  private resolveRelativeFromUri(absoluteUri: string): string {
    if (absoluteUri.startsWith(BROWSER_VFS_URI_PREFIX)) {
      return normalizeRelativePath(absoluteUri.slice(BROWSER_VFS_URI_PREFIX.length));
    }
    return normalizeRelativePath(absoluteUri);
  }

  async listPdfFiles(): Promise<PdfFileEntry[]> {
    const relPaths = new Set<string>();
    const pdfPrefix = `${STORAGE_PREFIX}pdfs/`;

    for (const key of this.listKeys()) {
      if (key.startsWith(pdfPrefix)) {
        relPaths.add(key.slice(STORAGE_PREFIX.length));
      }
    }
    for (const rel of this.binaryStore.keys()) {
      if (rel.startsWith('pdfs/')) {
        relPaths.add(rel);
      }
    }

    const entries: PdfFileEntry[] = [];
    for (const relativePath of relPaths) {
      const segments = relativePath.split('/').slice(1); // strip leading "pdfs"
      if (segments.length === 0) continue;
      if (segments.slice(0, -1).some((dir) => isIgnoredPdfEntry(dir))) continue;

      const fileName = segments[segments.length - 1];
      const bytes = this.getPdfBytes(relativePath);
      const meta = this.pdfMetaStore.get(relativePath);
      const fileSize = meta?.fileSize ?? bytes?.byteLength ?? 0;
      if (!isValidPdfFile(fileName, fileSize)) continue;

      entries.push({
        fileName,
        relativePath,
        absoluteUri: `${BROWSER_VFS_URI_PREFIX}${relativePath}`,
        fileSize,
        mtimeMs: meta?.mtimeMs ?? 1,
      });
    }

    entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    return entries;
  }

  async computePartialSha256(absoluteUri: string, _fileSize: number): Promise<string> {
    const relPath = this.resolveRelativeFromUri(absoluteUri);
    const bytes = this.getPdfBytes(relPath);
    if (!bytes) {
      throw new Error(`PDF not found: ${relPath}`);
    }
    return computePartialSha256FromBuffer(bytes);
  }

  getPdfStreamUrl(absoluteUri: string): string {
    const relPath = this.resolveRelativeFromUri(absoluteUri);
    const cached = this.streamUrlCache.get(relPath);
    if (cached) return cached;

    const bytes = this.getPdfBytes(relPath);
    if (bytes && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const url = URL.createObjectURL(new Blob([copy], { type: 'application/pdf' }));
      this.streamUrlCache.set(relPath, url);
      return url;
    }
    return absoluteUri;
  }

  async importPdfToSyncFolder(): Promise<PdfFileEntry | null> {
    const file = await pickPdfFileViaDom();
    if (!file) return null;

    const safeName = sanitizePdfFileName(file.name);
    const stem = safeName.replace(/\.pdf$/i, '') || 'document';
    const existing = new Set((await this.listPdfFiles()).map((item) => item.fileName));
    let candidateName = `${stem}.pdf`;
    let counter = 1;
    while (existing.has(candidateName)) {
      candidateName = `${stem}-${counter}.pdf`;
      counter++;
    }

    const relativePath = `pdfs/${candidateName}`;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const mtimeMs = Date.now();
    await this.writeBinaryFile(relativePath, bytes, mtimeMs);

    return {
      fileName: candidateName,
      relativePath,
      absoluteUri: `${BROWSER_VFS_URI_PREFIX}${relativePath}`,
      fileSize: bytes.byteLength,
      mtimeMs,
    };
  }

  async pickPdfBytes(): Promise<PickedPdfBytes> {
    return pickPdfBytesViaDom();
  }

  async exportTextFile(
    filename: string,
    content: string,
    mimeType: string,
    options?: { share?: boolean }
  ): Promise<ExportTextFileResult> {
    const safeName = sanitizeExportFileName(filename, 'subscriptions.opml');
    if (
      options?.share &&
      typeof navigator !== 'undefined' &&
      typeof navigator.share === 'function' &&
      typeof File !== 'undefined'
    ) {
      const file = new File([content], safeName, { type: mimeType });
      if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file], title: safeName });
          return { shared: true };
        } catch (err) {
          if (err instanceof Error && err.name === 'AbortError') {
            return { shared: false };
          }
          throw err;
        }
      }
    }

    if (
      typeof document !== 'undefined' &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function'
    ) {
      const blob = new Blob([content], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = safeName;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, 0);
    }

    return { savedPath: safeName };
  }

  async pickTextFile(extensions: string[]): Promise<PickedTextFile | null> {
    return pickTextFileViaDom(extensions, ['text/xml', 'application/xml']);
  }

  async readLocalAppDataFile(relativePath: string): Promise<string | null> {
    const key = `${LOCAL_APPDATA_PREFIX}${normalizeRelativePath(relativePath)}`;
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(key);
    }
    return this.localAppDataMemory.get(key) ?? null;
  }

  async writeLocalAppDataFile(relativePath: string, content: string): Promise<void> {
    const key = `${LOCAL_APPDATA_PREFIX}${normalizeRelativePath(relativePath)}`;
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, content);
    } else {
      this.localAppDataMemory.set(key, content);
    }
  }
}
