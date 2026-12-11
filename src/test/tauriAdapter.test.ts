import { beforeEach, describe, expect, it, vi } from 'vitest';

const fsMocks = vi.hoisted(() => ({
  exists: vi.fn(),
  mkdir: vi.fn(),
  readDir: vi.fn(),
  readFile: vi.fn(),
  readTextFile: vi.fn(),
  remove: vi.fn(),
  rename: vi.fn(),
  stat: vi.fn(),
  writeFile: vi.fn(),
  writeTextFile: vi.fn(),
}));

const coreMocks = vi.hoisted(() => ({
  convertFileSrc: vi.fn((p: string) => `asset://localhost/${encodeURIComponent(p)}`),
  invoke: vi.fn(),
}));

const dialogMocks = vi.hoisted(() => ({
  open: vi.fn(),
  save: vi.fn(),
}));

const pathMocks = vi.hoisted(() => ({
  homeDir: vi.fn(),
  join: vi.fn(),
  dirname: vi.fn(),
}));

const httpMocks = vi.hoisted(() => ({
  fetch: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => coreMocks);
vi.mock('@tauri-apps/plugin-dialog', () => dialogMocks);
vi.mock('@tauri-apps/plugin-fs', () => fsMocks);
vi.mock('@tauri-apps/api/path', () => pathMocks);
vi.mock('@tauri-apps/plugin-http', () => httpMocks);

import { SYNC_ROOT_STORAGE_KEY, TauriPlatformAdapter } from '../platform/tauriAdapter';

describe('TauriPlatformAdapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    pathMocks.homeDir.mockResolvedValue('/Users/tester');
    pathMocks.join.mockImplementation(async (...parts: string[]) => parts.join('/'));
    pathMocks.dirname.mockImplementation(async (p: string) =>
      p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''
    );
  });

  it('defaults sync root to ~/Sync/rss-sync and supports custom root overrides', async () => {
    const adapter = new TauriPlatformAdapter();
    expect(adapter.deviceId).toBe('mac');
    expect(adapter.isDesktop).toBe(true);
    expect(await adapter.getSyncRoot()).toBe('/Users/tester/Sync/rss-sync');

    adapter.setCustomSyncRoot('/Volumes/External/rss-sync');
    expect(await adapter.getSyncRoot()).toBe('/Volumes/External/rss-sync');
    expect(localStorage.getItem(SYNC_ROOT_STORAGE_KEY)).toBe('/Volumes/External/rss-sync');
  });

  it('returns null when reading a non-existent file and text when present', async () => {
    const adapter = new TauriPlatformAdapter('/Users/tester/Sync/rss-sync');
    fsMocks.exists.mockResolvedValueOnce(false);
    expect(await adapter.readTextFile('articles/missing.json')).toBeNull();
    expect(fsMocks.readTextFile).not.toHaveBeenCalled();

    fsMocks.exists.mockResolvedValueOnce(true);
    fsMocks.readTextFile.mockResolvedValueOnce('{"id":"abc"}');
    expect(await adapter.readTextFile('articles/abc.json')).toBe('{"id":"abc"}');
    expect(fsMocks.readTextFile).toHaveBeenCalledWith('/Users/tester/Sync/rss-sync/articles/abc.json');
  });

  it('creates missing parent directories on writeTextFile and appendTextFile', async () => {
    const adapter = new TauriPlatformAdapter('/Users/tester/Sync/rss-sync');
    fsMocks.exists.mockResolvedValue(false);

    await adapter.writeTextFile('feeds.json', '[]');
    expect(fsMocks.mkdir).toHaveBeenCalledWith('/Users/tester/Sync/rss-sync', { recursive: true });
    expect(fsMocks.writeTextFile).toHaveBeenCalledWith(
      '/Users/tester/Sync/rss-sync/feeds.json',
      '[]'
    );

    await adapter.appendTextFile('state/mac.ndjson', '{"ts":1}');
    expect(fsMocks.mkdir).toHaveBeenCalledWith('/Users/tester/Sync/rss-sync/state', {
      recursive: true,
    });
    expect(fsMocks.writeTextFile).toHaveBeenCalledWith(
      '/Users/tester/Sync/rss-sync/state/mac.ndjson',
      '{"ts":1}\n',
      { append: true, create: true }
    );
  });

  it('lists directory entries and deletes existing files safely', async () => {
    const adapter = new TauriPlatformAdapter('/Users/tester/Sync/rss-sync');
    fsMocks.exists.mockResolvedValueOnce(false);
    expect(await adapter.listDir('articles')).toEqual([]);

    fsMocks.exists.mockResolvedValueOnce(true);
    fsMocks.readDir.mockResolvedValueOnce([
      { name: 'a.json', isFile: true, isDirectory: false, isSymlink: false },
      { name: 'b.json', isFile: true, isDirectory: false, isSymlink: false },
    ]);
    expect(await adapter.listDir('articles')).toEqual(['a.json', 'b.json']);

    fsMocks.exists.mockResolvedValueOnce(true);
    await adapter.deleteFile('articles/a.json');
    expect(fsMocks.remove).toHaveBeenCalledWith('/Users/tester/Sync/rss-sync/articles/a.json');

    fsMocks.exists.mockResolvedValueOnce(true);
    await adapter.renameFile('state/mac.ndjson.tmp', 'state/mac.ndjson');
    expect(fsMocks.rename).toHaveBeenCalledWith(
      '/Users/tester/Sync/rss-sync/state/mac.ndjson.tmp',
      '/Users/tester/Sync/rss-sync/state/mac.ndjson'
    );
  });

  it('rejects path traversal attempts', async () => {
    const adapter = new TauriPlatformAdapter('/Users/tester/Sync/rss-sync');
    await expect(adapter.readTextFile('../secret.txt')).rejects.toThrow(/Invalid relative path/);
  });

  it('performs httpGet via @tauri-apps/plugin-http', async () => {
    const adapter = new TauriPlatformAdapter('/Users/tester/Sync/rss-sync');
    httpMocks.fetch.mockResolvedValueOnce(
      new Response('<rss />', {
        status: 200,
        headers: { 'Content-Type': 'application/xml', ETag: '"123"' },
      })
    );

    const res = await adapter.httpGet('https://example.com/rss.xml', {
      'If-None-Match': '"000"',
    });

    expect(httpMocks.fetch).toHaveBeenCalledWith('https://example.com/rss.xml', {
      method: 'GET',
      headers: { 'If-None-Match': '"000"' },
    });
    expect(res.status).toBe(200);
    expect(res.body).toBe('<rss />');
    expect(res.headers.etag).toBe('"123"');
  });

  it('lists valid PDFs while ignoring Syncthing temp/conflict files, hashes via Rust, and converts stream URLs', async () => {
    const adapter = new TauriPlatformAdapter('/Users/tester/Sync/rss-sync');
    coreMocks.invoke.mockResolvedValueOnce(undefined); // allow_pdf_directory
    fsMocks.exists.mockResolvedValueOnce(true);
    fsMocks.readDir.mockResolvedValueOnce([
      { name: '.syncthing.book.pdf.tmp', isFile: true, isDirectory: false, isSymlink: false },
      { name: 'book.sync-conflict-20261205-ABC.pdf', isFile: true, isDirectory: false, isSymlink: false },
      { name: '.stfolder', isFile: false, isDirectory: true, isSymlink: false },
      { name: 'empty.pdf', isFile: true, isDirectory: false, isSymlink: false },
      { name: 'notes.txt', isFile: true, isDirectory: false, isSymlink: false },
      { name: 'ddia.pdf', isFile: true, isDirectory: false, isSymlink: false },
    ]);
    fsMocks.stat
      .mockResolvedValueOnce({ size: 0, mtime: new Date(1000) })
      .mockResolvedValueOnce({ size: 2048, mtime: new Date(5000) });

    const pdfs = await adapter.listPdfFiles();
    expect(coreMocks.invoke).toHaveBeenCalledWith('allow_pdf_directory', {
      dir: '/Users/tester/Sync/rss-sync/pdfs',
    });
    expect(pdfs).toEqual([
      {
        fileName: 'ddia.pdf',
        relativePath: 'pdfs/ddia.pdf',
        absoluteUri: '/Users/tester/Sync/rss-sync/pdfs/ddia.pdf',
        fileSize: 2048,
        mtimeMs: 5000,
      },
    ]);

    coreMocks.invoke.mockResolvedValueOnce('0123456789abcdef');
    expect(await adapter.computePartialSha256(pdfs[0].absoluteUri, pdfs[0].fileSize)).toBe(
      '0123456789abcdef'
    );
    expect(coreMocks.invoke).toHaveBeenCalledWith('compute_partial_sha256', {
      path: '/Users/tester/Sync/rss-sync/pdfs/ddia.pdf',
    });

    expect(adapter.getPdfStreamUrl(pdfs[0].absoluteUri)).toContain('asset://localhost/');

    dialogMocks.open.mockResolvedValueOnce('/Users/tester/Downloads/book.pdf');
    coreMocks.invoke.mockResolvedValueOnce({
      fileName: 'book.pdf',
      relativePath: 'pdfs/book.pdf',
      absoluteUri: '/Users/tester/Sync/rss-sync/pdfs/book.pdf',
      fileSize: 4096,
      mtimeMs: 9000,
    });
    const imported = await adapter.importPdfToSyncFolder();
    expect(dialogMocks.open).toHaveBeenCalledWith(
      expect.objectContaining({
        multiple: false,
        directory: false,
      })
    );
    expect(coreMocks.invoke).toHaveBeenCalledWith('import_pdf_file', {
      srcPath: '/Users/tester/Downloads/book.pdf',
      destDir: '/Users/tester/Sync/rss-sync/pdfs',
    });
    expect(imported?.relativePath).toBe('pdfs/book.pdf');
  });

  it('exports and picks OPML text files via native Tauri dialogs', async () => {
    const adapter = new TauriPlatformAdapter('/Users/tester/Sync/rss-sync');

    dialogMocks.save.mockResolvedValueOnce('/Users/tester/Desktop/subscriptions.opml');
    const exported = await adapter.exportTextFile(
      'subscriptions-2026-12-06.opml',
      '<opml version="2.0"><body /></opml>',
      'text/xml'
    );
    expect(dialogMocks.save).toHaveBeenCalledWith({
      defaultPath: 'subscriptions-2026-12-06.opml',
      filters: [{ name: 'OPML', extensions: ['opml', 'xml'] }],
    });
    expect(fsMocks.writeTextFile).toHaveBeenCalledWith(
      '/Users/tester/Desktop/subscriptions.opml',
      '<opml version="2.0"><body /></opml>'
    );
    expect(exported).toEqual({ savedPath: '/Users/tester/Desktop/subscriptions.opml' });

    dialogMocks.open.mockResolvedValueOnce('/Users/tester/Downloads/feedly.opml');
    fsMocks.readTextFile.mockResolvedValueOnce('<opml version="2.0"><body /></opml>');
    const picked = await adapter.pickTextFile(['opml', 'xml']);
    expect(dialogMocks.open).toHaveBeenCalledWith({
      multiple: false,
      directory: false,
      filters: [{ name: 'OPML', extensions: ['opml', 'xml'] }],
    });
    expect(picked).toEqual({
      name: 'feedly.opml',
      content: '<opml version="2.0"><body /></opml>',
    });
  });

  it('picks PDF bytes via dialog + readFile and enforces 50 MiB limit', async () => {
    const adapter = new TauriPlatformAdapter('/Users/tester/Sync/rss-sync');

    dialogMocks.open.mockResolvedValueOnce(null);
    expect(await adapter.pickPdfBytes()).toEqual({ cancelled: true });

    dialogMocks.open.mockResolvedValueOnce('/Users/tester/Downloads/huge.pdf');
    fsMocks.stat.mockResolvedValueOnce({ size: 51 * 1024 * 1024 });
    await expect(adapter.pickPdfBytes()).rejects.toThrow(/50 MiB/);
    expect(fsMocks.readFile).not.toHaveBeenCalled();

    const bytes = new Uint8Array([37, 80, 68, 70]);
    dialogMocks.open.mockResolvedValueOnce('/Users/tester/Downloads/paper.pdf');
    fsMocks.stat.mockResolvedValueOnce({ size: bytes.byteLength });
    fsMocks.readFile.mockResolvedValueOnce(bytes);
    const picked = await adapter.pickPdfBytes();
    expect(picked).toEqual({
      cancelled: false,
      name: 'paper.pdf',
      bytes,
      fileSize: 4,
    });
    expect(fsMocks.readFile).toHaveBeenCalledWith('/Users/tester/Downloads/paper.pdf');
  });

  it('writes binary files to sync root and creates missing parent directories', async () => {
    const adapter = new TauriPlatformAdapter('/Users/tester/Sync/rss-sync');
    fsMocks.exists.mockResolvedValueOnce(false);
    const bytes = new Uint8Array([37, 80, 68, 70]);

    await adapter.writeBinaryFile('paper_inbox/abc.pdf.tmp', bytes);
    expect(fsMocks.mkdir).toHaveBeenCalledWith('/Users/tester/Sync/rss-sync/paper_inbox', {
      recursive: true,
    });
    expect(fsMocks.writeFile).toHaveBeenCalledWith(
      '/Users/tester/Sync/rss-sync/paper_inbox/abc.pdf.tmp',
      bytes
    );
  });
});
