import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { appDataDir, dirname, homeDir, join } from '@tauri-apps/api/path';
import { open as openFileDialog, save as saveFileDialog } from '@tauri-apps/plugin-dialog';
import {
  exists,
  readDir,
  readFile,
  readTextFile,
  remove,
  rename,
  stat,
  mkdir,
  writeFile,
  writeTextFile,
} from '@tauri-apps/plugin-fs';
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import type { BlogContent, BlogIndexEntry, WeeklyBlogPost } from '../types/blogs';
import type { RecommendationsManifest } from '../types/recommendations';
import {
  ExportTextFileResult,
  HttpResponse,
  MAX_PAPER_PDF_BYTES,
  PdfFileEntry,
  PickedPdfBytes,
  PickedTextFile,
  PlatformAdapter,
  isIgnoredPdfEntry,
  isValidPdfFile,
  normalizeRelativePath,
  sanitizeExportFileName,
} from './adapter';

export const SYNC_ROOT_STORAGE_KEY = 'rss_sync_root';

export class TauriPlatformAdapter implements PlatformAdapter {
  readonly deviceId = 'mac' as const;
  readonly isDesktop = true;
  private customRoot: string | null = null;

  constructor(customRoot?: string) {
    if (customRoot) {
      this.customRoot = customRoot;
    }
  }

  async getSyncRoot(): Promise<string> {
    if (this.customRoot) {
      return this.customRoot;
    }
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem(SYNC_ROOT_STORAGE_KEY)?.trim();
      if (saved) {
        return saved;
      }
    }
    const home = await homeDir();
    return join(home, 'Sync', 'rss-sync');
  }

  setCustomSyncRoot(rootPath: string): void {
    const trimmed = rootPath.trim();
    this.customRoot = trimmed || null;
    if (typeof localStorage !== 'undefined') {
      if (trimmed) {
        localStorage.setItem(SYNC_ROOT_STORAGE_KEY, trimmed);
      } else {
        localStorage.removeItem(SYNC_ROOT_STORAGE_KEY);
      }
    }
  }

  private async resolvePath(relativePath: string): Promise<string> {
    const root = await this.getSyncRoot();
    const clean = normalizeRelativePath(relativePath);
    if (!clean) {
      return root;
    }
    return join(root, clean);
  }

  private async ensureParentDir(filePath: string): Promise<void> {
    const parent = await dirname(filePath);
    if (parent && !(await exists(parent))) {
      await mkdir(parent, { recursive: true });
    }
  }

  async readTextFile(relativePath: string): Promise<string | null> {
    const fullPath = await this.resolvePath(relativePath);
    if (!(await exists(fullPath))) {
      return null;
    }
    return readTextFile(fullPath);
  }

  async writeTextFile(relativePath: string, content: string): Promise<void> {
    const fullPath = await this.resolvePath(relativePath);
    await this.ensureParentDir(fullPath);
    await writeTextFile(fullPath, content);
  }

  async writeBinaryFile(relativePath: string, bytes: Uint8Array): Promise<void> {
    const fullPath = await this.resolvePath(relativePath);
    await this.ensureParentDir(fullPath);
    await writeFile(fullPath, bytes);
  }

  async appendTextFile(relativePath: string, line: string): Promise<void> {
    const fullPath = await this.resolvePath(relativePath);
    await this.ensureParentDir(fullPath);
    const normalizedLine = line.endsWith('\n') ? line : `${line}\n`;
    await writeTextFile(fullPath, normalizedLine, {
      append: true,
      create: true,
    });
  }

  async listDir(relativePath: string): Promise<string[]> {
    const fullPath = await this.resolvePath(relativePath);
    if (!(await exists(fullPath))) {
      return [];
    }
    const entries = await readDir(fullPath);
    return entries.map((entry) => entry.name);
  }

  async deleteFile(relativePath: string): Promise<void> {
    const fullPath = await this.resolvePath(relativePath);
    if (await exists(fullPath)) {
      await remove(fullPath);
    }
  }

  async renameFile(fromRelativePath: string, toRelativePath: string): Promise<void> {
    const fromPath = await this.resolvePath(fromRelativePath);
    const toPath = await this.resolvePath(toRelativePath);
    await this.ensureParentDir(toPath);
    await rename(fromPath, toPath);
  }

  async httpGet(url: string, headers?: Record<string, string>): Promise<HttpResponse> {
    const response = await tauriFetch(url, {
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
      'User-Agent': 'PersonalRSSReader/1.0',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status} fetching ${url}`);
    }
    return response.body;
  }

  async listDigestFiles(): Promise<string[]> {
    const dirPath = await this.resolvePath('digests');
    if (!(await exists(dirPath))) {
      await mkdir(dirPath, { recursive: true });
      return [];
    }
    const entries = await readDir(dirPath);
    return entries.map((entry) => entry.name).filter((name) => !isIgnoredPdfEntry(name));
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
    const dirPath = await this.resolvePath('blogs/weekly');
    if (!(await exists(dirPath))) {
      await mkdir(dirPath, { recursive: true });
      return [];
    }
    const entries = await readDir(dirPath);
    return entries
      .map((entry) => entry.name)
      .filter((name) => !isIgnoredPdfEntry(name) && name.endsWith('.json'));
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

  private async ensureAssetScopeForPdfs(pdfsDir: string): Promise<void> {
    try {
      await invoke('allow_pdf_directory', { dir: pdfsDir });
    } catch {
      // Non-fatal in test environments or when custom scope isn't registered
    }
  }

  private async collectPdfEntries(
    dirPath: string,
    relativePrefix: string,
    out: PdfFileEntry[]
  ): Promise<void> {
    const entries = await readDir(dirPath);
    for (const entry of entries) {
      if (isIgnoredPdfEntry(entry.name)) continue;
      const childPath = await join(dirPath, entry.name);
      const childRelative = `${relativePrefix}/${entry.name}`;

      if (entry.isDirectory) {
        await this.collectPdfEntries(childPath, childRelative, out);
        continue;
      }

      if (!/\.pdf$/i.test(entry.name)) continue;
      const info = await stat(childPath);
      if (!isValidPdfFile(entry.name, info.size)) continue;

      const mtimeMs =
        info.mtime instanceof Date
          ? info.mtime.getTime()
          : typeof info.mtime === 'number'
            ? info.mtime
            : 0;

      out.push({
        fileName: entry.name,
        relativePath: childRelative,
        absoluteUri: childPath,
        fileSize: info.size,
        mtimeMs,
      });
    }
  }

  async listPdfFiles(): Promise<PdfFileEntry[]> {
    const pdfsDir = await this.resolvePath('pdfs');
    await this.ensureAssetScopeForPdfs(pdfsDir);
    if (!(await exists(pdfsDir))) {
      return [];
    }

    const entries: PdfFileEntry[] = [];
    await this.collectPdfEntries(pdfsDir, 'pdfs', entries);
    entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    return entries;
  }

  async computePartialSha256(absoluteUri: string, _fileSize: number): Promise<string> {
    return invoke<string>('compute_partial_sha256', { path: absoluteUri });
  }

  getPdfStreamUrl(absoluteUri: string): string {
    return convertFileSrc(absoluteUri);
  }

  async importPdfToSyncFolder(): Promise<PdfFileEntry | null> {
    const selected = await openFileDialog({
      title: 'Import PDF to Library',
      multiple: false,
      directory: false,
      filters: [{ name: 'PDF Documents', extensions: ['pdf'] }],
    });
    if (!selected) return null;

    const srcPath = Array.isArray(selected) ? selected[0] : selected;
    if (!srcPath) return null;

    const pdfsDir = await this.resolvePath('pdfs');
    return invoke<PdfFileEntry>('import_pdf_file', {
      srcPath,
      destDir: pdfsDir,
    });
  }

  async pickPdfBytes(): Promise<PickedPdfBytes> {
    const selected = await openFileDialog({
      title: 'Select Research Paper PDF',
      multiple: false,
      directory: false,
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (!selected) {
      return { cancelled: true };
    }

    const srcPath = Array.isArray(selected) ? selected[0] : selected;
    if (!srcPath) {
      return { cancelled: true };
    }

    const info = await stat(srcPath);
    if (info.size > MAX_PAPER_PDF_BYTES) {
      throw new Error(
        `PDF exceeds the ${Math.round(MAX_PAPER_PDF_BYTES / (1024 * 1024))} MiB limit for text extraction.`
      );
    }

    const raw = await readFile(srcPath);
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const name = srcPath.split(/[\\/]/).pop() || 'paper.pdf';
    return {
      cancelled: false,
      name,
      bytes,
      fileSize: bytes.byteLength,
    };
  }

  async exportTextFile(
    filename: string,
    content: string,
    _mimeType: string,
    _options?: { share?: boolean }
  ): Promise<ExportTextFileResult> {
    const safeName = sanitizeExportFileName(filename, 'subscriptions.opml');
    const ext = safeName.includes('.') ? safeName.split('.').pop()?.toLowerCase() : undefined;
    const filterExtensions = ext && ext !== 'opml' && ext !== 'xml' ? [ext] : ['opml', 'xml'];
    const destPath = await saveFileDialog({
      defaultPath: safeName,
      filters: [{ name: 'OPML', extensions: filterExtensions }],
    });
    if (!destPath) {
      return {};
    }
    await writeTextFile(destPath, content);
    return { savedPath: destPath };
  }

  async pickTextFile(extensions: string[]): Promise<PickedTextFile | null> {
    const cleanExts = extensions
      .map((ext) => ext.trim().replace(/^\./, '').toLowerCase())
      .filter(Boolean);
    const selected = await openFileDialog({
      multiple: false,
      directory: false,
      filters: [{ name: 'OPML', extensions: cleanExts.length > 0 ? cleanExts : ['opml', 'xml'] }],
    });
    if (!selected) return null;

    const srcPath = Array.isArray(selected) ? selected[0] : selected;
    if (!srcPath) return null;

    const content = await readTextFile(srcPath);
    const name = srcPath.split(/[\\/]/).pop() || 'subscriptions.opml';
    return { name, content };
  }

  async readLocalAppDataFile(relativePath: string): Promise<string | null> {
    const clean = normalizeRelativePath(relativePath);
    const base = await appDataDir();
    const fullPath = clean ? await join(base, clean) : base;
    if (!(await exists(fullPath))) {
      return null;
    }
    return readTextFile(fullPath);
  }

  async writeLocalAppDataFile(relativePath: string, content: string): Promise<void> {
    const clean = normalizeRelativePath(relativePath);
    const base = await appDataDir();
    const fullPath = clean ? await join(base, clean) : base;
    await this.ensureParentDir(fullPath);
    await writeTextFile(fullPath, content);
  }
}
