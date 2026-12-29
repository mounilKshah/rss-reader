import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import {
  PARTIAL_SHA256_CHUNK_SIZE,
  computePartialSha256FromChunks,
} from '../utils/hash';
import type { BlogContent, BlogIndexEntry, WeeklyBlogPost } from '../types/blogs';
import type { RecommendationsManifest } from '../types/recommendations';
import {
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

export const ANDROID_SYNC_FOLDER_KEY = 'rss_android_sync_folder';
const DEFAULT_SYNC_FOLDER = 'rss-sync';
const NATIVE_PDF_RANGE_MAX_BYTES = 1024 * 1024;

function decodeBase64ToBytes(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const sliceSize = 0x8000;
  for (let i = 0; i < bytes.length; i += sliceSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + sliceSize));
  }
  return btoa(binary);
}

export interface StoragePermissionStatus {
  granted: boolean;
  requiresAllFilesAccess: boolean;
  sdkInt?: number;
}

interface StoragePermissionPlugin {
  checkAllFilesAccess(): Promise<StoragePermissionStatus>;
  requestAllFilesAccess(): Promise<StoragePermissionStatus>;
}

interface PdfBridgePlugin {
  computePartialSha256(options: { uri: string }): Promise<{ hash: string }>;
  readPdfRange(options: {
    uri: string;
    offset: number;
    length: number;
  }): Promise<{ data: string }>;
  importPdfToFolder(options: { destDir?: string; syncFolder?: string }): Promise<{
    cancelled?: boolean;
    fileName?: string;
    absoluteUri?: string;
    fileSize?: number;
    mtimeMs?: number;
  }>;
  shareFile(options: { uri: string; mimeType: string; title?: string }): Promise<{ shared?: boolean }>;
  pickTextFile(options: { extensions?: string[] }): Promise<{
    cancelled?: boolean;
    name?: string;
    content?: string;
  }>;
}

let cachedStoragePermissionPlugin: StoragePermissionPlugin | null | undefined;
let cachedPdfBridgePlugin: PdfBridgePlugin | null | undefined;

function getStoragePermissionPlugin(): StoragePermissionPlugin | null {
  if (cachedStoragePermissionPlugin !== undefined) {
    return cachedStoragePermissionPlugin;
  }
  if (typeof registerPlugin === 'function') {
    cachedStoragePermissionPlugin = registerPlugin<StoragePermissionPlugin>('StoragePermission');
  } else {
    cachedStoragePermissionPlugin = null;
  }
  return cachedStoragePermissionPlugin;
}

function getPdfBridgePlugin(): PdfBridgePlugin | null {
  if (cachedPdfBridgePlugin !== undefined) {
    return cachedPdfBridgePlugin;
  }
  if (typeof registerPlugin === 'function') {
    cachedPdfBridgePlugin = registerPlugin<PdfBridgePlugin>('PdfBridge');
  } else {
    cachedPdfBridgePlugin = null;
  }
  return cachedPdfBridgePlugin;
}

export function resetStoragePermissionPluginCacheForTests(): void {
  cachedStoragePermissionPlugin = undefined;
  cachedPdfBridgePlugin = undefined;
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : typeof err === 'string' ? err : JSON.stringify(err);
}

function isNotFoundError(err: unknown): boolean {
  return /does not exist|not found|enoent|no such file/i.test(getErrorMessage(err));
}

function isAlreadyExistsError(err: unknown): boolean {
  return /already exists|directory exists/i.test(getErrorMessage(err));
}

function isFileNotCreatedError(err: unknown): boolean {
  return /FILE_NOTCREATED|EACCES|permission denied/i.test(getErrorMessage(err));
}

function isUnimplementedPluginError(err: unknown): boolean {
  return /not implemented|unimplemented/i.test(getErrorMessage(err));
}

export class CapacitorPlatformAdapter implements PlatformAdapter {
  readonly deviceId = 'android' as const;
  readonly isDesktop = false;
  private syncFolder: string;
  private permissionEnsured = false;

  constructor(syncFolder?: string) {
    this.syncFolder = this.sanitizeFolderName(syncFolder);
  }

  private sanitizeFolderName(folder?: string): string {
    const fromStorage =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem(ANDROID_SYNC_FOLDER_KEY)?.trim()
        : undefined;
    const raw = (folder ?? fromStorage ?? DEFAULT_SYNC_FOLDER)
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/^Documents\/+/i, '')
      .replace(/\/+$/, '');
    return raw || DEFAULT_SYNC_FOLDER;
  }

  setSyncFolder(folder: string): void {
    const sanitized = this.sanitizeFolderName(folder);
    this.syncFolder = sanitized;
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(ANDROID_SYNC_FOLDER_KEY, sanitized);
    }
  }

  private resolveRelativeToDocuments(relativePath: string): string {
    const clean = normalizeRelativePath(relativePath);
    return clean ? `${this.syncFolder}/${clean}` : this.syncFolder;
  }

  async hasAllFilesAccess(): Promise<boolean> {
    const plugin = getStoragePermissionPlugin();
    if (!plugin) return true;
    try {
      const status = await plugin.checkAllFilesAccess();
      return status.granted;
    } catch (err) {
      if (isUnimplementedPluginError(err)) {
        return true;
      }
      return false;
    }
  }

  async requestAllFilesAccess(): Promise<boolean> {
    const plugin = getStoragePermissionPlugin();
    if (!plugin) return true;
    try {
      const status = await plugin.requestAllFilesAccess();
      if (status.granted) {
        this.permissionEnsured = false;
      }
      return status.granted;
    } catch (err) {
      if (isUnimplementedPluginError(err)) {
        return true;
      }
      throw err;
    }
  }

  private async ensurePermissions(): Promise<void> {
    if (this.permissionEnsured) return;
    const status = await Filesystem.checkPermissions();
    if (status.publicStorage !== 'granted') {
      const requested = await Filesystem.requestPermissions();
      if (requested.publicStorage !== 'granted') {
        throw new Error(
          'Storage permission denied. Grant Documents storage access for rss-sync synchronization.'
        );
      }
    }
    const allFilesGranted = await this.hasAllFilesAccess();
    if (!allFilesGranted) {
      throw new Error(
        `Android "All files access" permission is required for Documents/${this.syncFolder}. Tap "Grant Storage Access" to enable it.`
      );
    }
    this.permissionEnsured = true;
  }

  private async wrapWriteError(relativePath: string, err: unknown): Promise<never> {
    if (isFileNotCreatedError(err)) {
      this.permissionEnsured = false;
      const allFilesGranted = await this.hasAllFilesAccess();
      if (!allFilesGranted) {
        throw new Error(
          `Cannot write "${relativePath}" in Documents/${this.syncFolder} (FILE_NOTCREATED). Enable Android "All files access" for Personal RSS Reader via "Grant Storage Access".`
        );
      }
      throw new Error(
        `Cannot write "${relativePath}" in Documents/${this.syncFolder} (FILE_NOTCREATED): ${getErrorMessage(err)}`
      );
    }
    throw err;
  }

  private async ensureDir(dirPath: string): Promise<void> {
    try {
      await Filesystem.mkdir({
        path: dirPath,
        directory: Directory.Documents,
        recursive: true,
      });
    } catch (err) {
      if (!isAlreadyExistsError(err)) {
        throw err;
      }
    }
  }

  async getSyncRoot(): Promise<string> {
    try {
      const { uri } = await Filesystem.getUri({
        path: this.syncFolder,
        directory: Directory.Documents,
      });
      return uri;
    } catch {
      return `Documents/${this.syncFolder}`;
    }
  }

  async readTextFile(relativePath: string): Promise<string | null> {
    await this.ensurePermissions();
    const path = this.resolveRelativeToDocuments(relativePath);
    try {
      const result = await Filesystem.readFile({
        path,
        directory: Directory.Documents,
        encoding: Encoding.UTF8,
      });
      if (typeof result.data === 'string') {
        return result.data;
      }
      return await result.data.text();
    } catch (err) {
      if (isNotFoundError(err)) {
        return null;
      }
      throw err;
    }
  }

  async writeTextFile(relativePath: string, content: string): Promise<void> {
    await this.ensurePermissions();
    const path = this.resolveRelativeToDocuments(relativePath);
    try {
      await Filesystem.writeFile({
        path,
        data: content,
        directory: Directory.Documents,
        encoding: Encoding.UTF8,
        recursive: true,
      });
    } catch (err) {
      await this.wrapWriteError(relativePath, err);
    }
  }

  async writeBinaryFile(relativePath: string, bytes: Uint8Array): Promise<void> {
    await this.ensurePermissions();
    const path = this.resolveRelativeToDocuments(relativePath);
    const base64 = uint8ArrayToBase64(bytes);
    try {
      await Filesystem.writeFile({
        path,
        data: base64,
        directory: Directory.Documents,
        recursive: true,
      });
    } catch (err) {
      await this.wrapWriteError(relativePath, err);
    }
  }

  async appendTextFile(relativePath: string, line: string): Promise<void> {
    await this.ensurePermissions();
    const path = this.resolveRelativeToDocuments(relativePath);
    const normalizedLine = line.endsWith('\n') ? line : `${line}\n`;
    try {
      const lastSlash = path.lastIndexOf('/');
      if (lastSlash > 0) {
        await this.ensureDir(path.slice(0, lastSlash));
      }
      await Filesystem.appendFile({
        path,
        data: normalizedLine,
        directory: Directory.Documents,
        encoding: Encoding.UTF8,
      });
    } catch (err) {
      await this.wrapWriteError(relativePath, err);
    }
  }

  async listDir(relativePath: string): Promise<string[]> {
    await this.ensurePermissions();
    const path = this.resolveRelativeToDocuments(relativePath);
    try {
      const result = await Filesystem.readdir({
        path,
        directory: Directory.Documents,
      });
      return result.files.map((entry) => entry.name);
    } catch (err) {
      if (isNotFoundError(err)) {
        return [];
      }
      throw err;
    }
  }

  async deleteFile(relativePath: string): Promise<void> {
    await this.ensurePermissions();
    const path = this.resolveRelativeToDocuments(relativePath);
    try {
      await Filesystem.deleteFile({
        path,
        directory: Directory.Documents,
      });
    } catch (err) {
      if (!isNotFoundError(err)) {
        throw err;
      }
    }
  }

  async renameFile(fromRelativePath: string, toRelativePath: string): Promise<void> {
    await this.ensurePermissions();
    const from = this.resolveRelativeToDocuments(fromRelativePath);
    const to = this.resolveRelativeToDocuments(toRelativePath);
    try {
      const lastSlash = to.lastIndexOf('/');
      if (lastSlash > 0) {
        await this.ensureDir(to.slice(0, lastSlash));
      }
      await Filesystem.rename({
        from,
        to,
        directory: Directory.Documents,
        toDirectory: Directory.Documents,
      });
    } catch (err) {
      await this.wrapWriteError(toRelativePath, err);
    }
  }

  async httpGet(url: string, headers?: Record<string, string>): Promise<HttpResponse> {
    const response = await CapacitorHttp.get({
      url,
      headers,
      responseType: 'text',
    });

    const normalizedHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(response.headers ?? {})) {
      normalizedHeaders[key.toLowerCase()] = String(value);
    }

    const body =
      typeof response.data === 'string'
        ? response.data
        : response.data == null
        ? ''
        : JSON.stringify(response.data);

    return {
      status: response.status,
      body,
      headers: normalizedHeaders,
    };
  }

  async fetchText(url: string): Promise<string> {
    const response = await this.httpGet(url, {
      'User-Agent': 'PersonalRSSReader/1.0',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status} fetching ${url}`);
    }
    return response.body;
  }

  async listDigestFiles(): Promise<string[]> {
    await this.ensurePermissions();
    const path = this.resolveRelativeToDocuments('digests');
    try {
      const result = await Filesystem.readdir({
        path,
        directory: Directory.Documents,
      });
      return result.files
        .map((file) => (typeof file === 'string' ? file : file.name))
        .filter((name) => !isIgnoredPdfEntry(name));
    } catch (err) {
      if (isNotFoundError(err)) {
        await this.ensureDir(path).catch(() => {});
        return [];
      }
      throw err;
    }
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
    await this.ensurePermissions();
    const path = this.resolveRelativeToDocuments('blogs/weekly');
    try {
      const result = await Filesystem.readdir({
        path,
        directory: Directory.Documents,
      });
      return result.files
        .map((file) => (typeof file === 'string' ? file : file.name))
        .filter((name) => !isIgnoredPdfEntry(name) && name.endsWith('.json'));
    } catch (err) {
      if (isNotFoundError(err)) {
        await this.ensureDir(path).catch(() => {});
        return [];
      }
      throw err;
    }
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

  private async collectPdfEntries(
    docsDirPath: string,
    relativePrefix: string,
    out: PdfFileEntry[]
  ): Promise<void> {
    let entries;
    try {
      const result = await Filesystem.readdir({
        path: docsDirPath,
        directory: Directory.Documents,
      });
      entries = result.files;
    } catch (err) {
      if (isNotFoundError(err)) {
        return;
      }
      throw err;
    }

    for (const entry of entries) {
      if (isIgnoredPdfEntry(entry.name)) continue;
      const childDocsPath = `${docsDirPath}/${entry.name}`;
      const childRelative = `${relativePrefix}/${entry.name}`;

      if (entry.type === 'directory') {
        await this.collectPdfEntries(childDocsPath, childRelative, out);
        continue;
      }

      let fileSize = Number(entry.size);
      if (!Number.isFinite(fileSize)) {
        try {
          const statRes = await Filesystem.stat({
            path: childDocsPath,
            directory: Directory.Documents,
          });
          fileSize = Number(statRes.size) || 0;
        } catch {
          fileSize = 0;
        }
      }
      if (!isValidPdfFile(entry.name, fileSize)) continue;

      let absoluteUri = entry.uri;
      if (!absoluteUri) {
        const uriRes = await Filesystem.getUri({
          path: childDocsPath,
          directory: Directory.Documents,
        });
        absoluteUri = uriRes.uri;
      }

      const mtimeNum = Number(entry.mtime);
      out.push({
        fileName: entry.name,
        relativePath: childRelative,
        absoluteUri,
        fileSize,
        mtimeMs: Number.isFinite(mtimeNum) ? mtimeNum : 0,
      });
    }
  }

  async listPdfFiles(): Promise<PdfFileEntry[]> {
    await this.ensurePermissions();
    const pdfsDocsPath = this.resolveRelativeToDocuments('pdfs');
    const entries: PdfFileEntry[] = [];
    await this.collectPdfEntries(pdfsDocsPath, 'pdfs', entries);
    entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    return entries;
  }

  async computePartialSha256(absoluteUri: string, fileSize: number): Promise<string> {
    const plugin = getPdfBridgePlugin();
    if (plugin && typeof plugin.computePartialSha256 === 'function') {
      try {
        const res = await plugin.computePartialSha256({ uri: absoluteUri });
        if (res && typeof res.hash === 'string' && res.hash.length > 0) {
          return res.hash;
        }
      } catch (err) {
        if (!isUnimplementedPluginError(err)) {
          // Fall back to Range fetch if native helper is unavailable or fails on URI format
        }
      }
    }

    // Zero-Java / Web fallback: HTTP Range fetches against Capacitor local file server
    const streamUrl = this.getPdfStreamUrl(absoluteUri);
    const safeSize = Math.max(0, Math.floor(fileSize));
    const chunk = Math.min(PARTIAL_SHA256_CHUNK_SIZE, safeSize);
    if (chunk === 0) {
      return computePartialSha256FromChunks(new Uint8Array(0), null, 0);
    }

    const headResp = await fetch(streamUrl, {
      headers: { Range: `bytes=0-${chunk - 1}` },
    });
    if (!headResp.ok) {
      throw new Error(`Failed to read PDF header bytes (status ${headResp.status})`);
    }
    const headBuf = new Uint8Array(await headResp.arrayBuffer());

    // If server ignored Range and returned the full file (200), compute directly without a second fetch
    if (headResp.status === 200 && headBuf.byteLength >= safeSize && safeSize > 0) {
      const head = headBuf.subarray(0, chunk);
      const tail =
        safeSize > PARTIAL_SHA256_CHUNK_SIZE
          ? headBuf.subarray(safeSize - chunk, safeSize)
          : null;
      return computePartialSha256FromChunks(head, tail, safeSize);
    }

    const head = headBuf.subarray(0, chunk);
    let tail: Uint8Array | null = null;
    if (safeSize > PARTIAL_SHA256_CHUNK_SIZE) {
      const tailStart = safeSize - chunk;
      const tailResp = await fetch(streamUrl, {
        headers: { Range: `bytes=${tailStart}-${safeSize - 1}` },
      });
      if (!tailResp.ok) {
        throw new Error(`Failed to read PDF trailer bytes (status ${tailResp.status})`);
      }
      const tailBuf = new Uint8Array(await tailResp.arrayBuffer());
      tail = tailBuf.subarray(0, chunk);
    }

    return computePartialSha256FromChunks(head, tail, safeSize);
  }

  getPdfStreamUrl(absoluteUri: string): string {
    return Capacitor.convertFileSrc(absoluteUri);
  }

  async readPdfRange(
    absoluteUri: string,
    offset: number,
    length: number
  ): Promise<Uint8Array> {
    const safeOffset = Math.max(0, Math.floor(offset));
    const safeLen = Math.max(0, Math.floor(length));
    if (safeLen === 0) return new Uint8Array(0);

    const plugin = getPdfBridgePlugin();
    if (plugin && typeof plugin.readPdfRange === 'function') {
      try {
        const chunks: Uint8Array[] = [];
        let cursor = safeOffset;
        let remaining = safeLen;
        let totalBytes = 0;

        while (remaining > 0) {
          const reqLen = Math.min(remaining, NATIVE_PDF_RANGE_MAX_BYTES);
          const res = await plugin.readPdfRange({
            uri: absoluteUri,
            offset: cursor,
            length: reqLen,
          });
          const slice = decodeBase64ToBytes(res?.data ?? '');
          if (slice.byteLength === 0) {
            break;
          }
          chunks.push(slice);
          totalBytes += slice.byteLength;
          cursor += slice.byteLength;
          remaining -= slice.byteLength;
          if (slice.byteLength < reqLen) {
            break;
          }
        }

        if (chunks.length === 0) return new Uint8Array(0);
        if (chunks.length === 1) return chunks[0];
        const combined = new Uint8Array(totalBytes);
        let writePos = 0;
        for (const chunk of chunks) {
          combined.set(chunk, writePos);
          writePos += chunk.byteLength;
        }
        return combined;
      } catch (err) {
        if (!isUnimplementedPluginError(err)) {
          throw err;
        }
      }
    }

    const streamUrl = this.getPdfStreamUrl(absoluteUri);
    const resp = await fetch(streamUrl, {
      headers: { Range: `bytes=${safeOffset}-${safeOffset + safeLen - 1}` },
    });
    if (!resp.ok) {
      throw new Error(`Failed to read PDF range (status ${resp.status})`);
    }
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (resp.status === 200 && buf.byteLength > safeOffset) {
      return buf.subarray(safeOffset, safeOffset + safeLen);
    }
    return buf.subarray(0, safeLen);
  }

  async importPdfToSyncFolder(): Promise<PdfFileEntry | null> {
    await this.ensurePermissions();
    const pdfsDocsPath = this.resolveRelativeToDocuments('pdfs');

    let destDir: string | undefined;
    try {
      const uriRes = await Filesystem.getUri({
        path: pdfsDocsPath,
        directory: Directory.Documents,
      });
      destDir = uriRes.uri;
    } catch {
      destDir = undefined;
    }

    const plugin = getPdfBridgePlugin();
    if (plugin && typeof plugin.importPdfToFolder === 'function') {
      try {
        const res = await plugin.importPdfToFolder({
          ...(destDir ? { destDir } : {}),
          syncFolder: this.syncFolder,
        });
        if (res.cancelled || !res.fileName || !res.absoluteUri) {
          return null;
        }
        return {
          fileName: res.fileName,
          relativePath: `pdfs/${res.fileName}`,
          absoluteUri: res.absoluteUri,
          fileSize: res.fileSize ?? 0,
          mtimeMs: res.mtimeMs ?? Date.now(),
        };
      } catch (err) {
        if (!isUnimplementedPluginError(err)) {
          throw err;
        }
      }
    }

    const file = await pickPdfFileViaDom();
    if (!file) return null;

    const safeName = sanitizePdfFileName(file.name);
    const existing = new Set(await this.listDir('pdfs'));
    const stem = safeName.replace(/\.pdf$/i, '') || 'document';
    let candidateName = `${stem}.pdf`;
    let counter = 1;
    while (existing.has(candidateName)) {
      candidateName = `${stem}-${counter}.pdf`;
      counter++;
    }

    const relPath = `pdfs/${candidateName}`;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const base64 = uint8ArrayToBase64(bytes);
    const writeRes = await Filesystem.writeFile({
      path: this.resolveRelativeToDocuments(relPath),
      data: base64,
      directory: Directory.Documents,
      recursive: true,
    });

    return {
      fileName: candidateName,
      relativePath: relPath,
      absoluteUri: writeRes.uri,
      fileSize: file.size,
      mtimeMs: file.lastModified || Date.now(),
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

    if (options?.share) {
      const writeRes = await Filesystem.writeFile({
        path: safeName,
        data: content,
        directory: Directory.Cache,
        encoding: Encoding.UTF8,
        recursive: true,
      });
      let fileUri = writeRes.uri;
      if (!fileUri) {
        const uriRes = await Filesystem.getUri({
          path: safeName,
          directory: Directory.Cache,
        });
        fileUri = uriRes.uri;
      }

      const plugin = getPdfBridgePlugin();
      if (plugin && typeof plugin.shareFile === 'function') {
        try {
          const shareRes = await plugin.shareFile({
            uri: fileUri,
            mimeType,
            title: safeName,
          });
          return {
            savedPath: fileUri,
            shared: shareRes?.shared ?? true,
          };
        } catch (err) {
          if (!isUnimplementedPluginError(err)) {
            throw err;
          }
        }
      }

      if (
        typeof navigator !== 'undefined' &&
        typeof navigator.share === 'function' &&
        typeof File !== 'undefined'
      ) {
        const file = new File([content], safeName, { type: mimeType });
        if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: safeName });
          return { savedPath: fileUri, shared: true };
        }
      }

      return { savedPath: fileUri, shared: false };
    }

    await this.ensurePermissions();
    const writeRes = await Filesystem.writeFile({
      path: safeName,
      data: content,
      directory: Directory.Documents,
      encoding: Encoding.UTF8,
      recursive: true,
    });
    return { savedPath: writeRes.uri };
  }

  async pickTextFile(extensions: string[]): Promise<PickedTextFile | null> {
    const plugin = getPdfBridgePlugin();
    if (plugin && typeof plugin.pickTextFile === 'function') {
      try {
        const res = await plugin.pickTextFile({ extensions });
        if (res?.cancelled) {
          return null;
        }
        if (typeof res?.content === 'string') {
          return {
            name: res.name || 'subscriptions.opml',
            content: res.content,
          };
        }
      } catch (err) {
        if (!isUnimplementedPluginError(err)) {
          throw err;
        }
      }
    }

    return pickTextFileViaDom(extensions, ['text/xml', 'application/xml']);
  }
}
