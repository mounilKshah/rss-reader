import { beforeEach, describe, expect, it, vi } from 'vitest';

const capFsMocks = vi.hoisted(() => ({
  checkPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  getUri: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  appendFile: vi.fn(),
  mkdir: vi.fn(),
  readdir: vi.fn(),
  deleteFile: vi.fn(),
  rename: vi.fn(),
}));

const capHttpMocks = vi.hoisted(() => ({
  get: vi.fn(),
}));

const storagePermMocks = vi.hoisted(() => ({
  checkAllFilesAccess: vi.fn(),
  requestAllFilesAccess: vi.fn(),
}));

const pdfBridgeMocks = vi.hoisted(() => ({
  computePartialSha256: vi.fn(),
  readPdfRange: vi.fn(),
  importPdfToFolder: vi.fn(),
  shareFile: vi.fn(),
  pickTextFile: vi.fn(),
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Documents: 'DOCUMENTS', Cache: 'CACHE' },
  Encoding: { UTF8: 'utf8' },
  Filesystem: capFsMocks,
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => false,
    convertFileSrc: (uri: string) => `http://localhost/_capacitor_file_${uri.replace(/^file:\/\//, '')}`,
  },
  CapacitorHttp: capHttpMocks,
  registerPlugin: (name: string) =>
    name === 'PdfBridge' ? pdfBridgeMocks : storagePermMocks,
}));

import {
  CapacitorPlatformAdapter,
  resetStoragePermissionPluginCacheForTests,
} from '../platform/capacitorAdapter';

describe('CapacitorPlatformAdapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    resetStoragePermissionPluginCacheForTests();
    capFsMocks.checkPermissions.mockResolvedValue({ publicStorage: 'granted' });
    capFsMocks.requestPermissions.mockResolvedValue({ publicStorage: 'granted' });
    storagePermMocks.checkAllFilesAccess.mockResolvedValue({
      granted: true,
      requiresAllFilesAccess: true,
      sdkInt: 34,
    });
    storagePermMocks.requestAllFilesAccess.mockResolvedValue({
      granted: true,
      requiresAllFilesAccess: true,
      sdkInt: 34,
    });
    capFsMocks.getUri.mockResolvedValue({
      uri: 'file:///storage/emulated/0/Documents/rss-sync',
    });
  });

  it('uses android deviceId and Documents/rss-sync root', async () => {
    const adapter = new CapacitorPlatformAdapter();
    expect(adapter.deviceId).toBe('android');
    expect(adapter.isDesktop).toBe(false);
    expect(await adapter.getSyncRoot()).toBe('file:///storage/emulated/0/Documents/rss-sync');
  });

  it('requests storage permission when not yet granted', async () => {
    capFsMocks.checkPermissions.mockResolvedValueOnce({ publicStorage: 'prompt' });
    capFsMocks.requestPermissions.mockResolvedValueOnce({ publicStorage: 'denied' });
    const adapter = new CapacitorPlatformAdapter();

    await expect(adapter.readTextFile('feeds.json')).rejects.toThrow(/Storage permission denied/);
  });

  it('returns null when file does not exist and reads string data when present', async () => {
    const adapter = new CapacitorPlatformAdapter();
    capFsMocks.readFile.mockRejectedValueOnce(new Error('File does not exist'));
    expect(await adapter.readTextFile('missing.json')).toBeNull();

    capFsMocks.readFile.mockResolvedValueOnce({ data: '{"ok":true}' });
    expect(await adapter.readTextFile('feeds.json')).toBe('{"ok":true}');
    expect(capFsMocks.readFile).toHaveBeenCalledWith({
      path: 'rss-sync/feeds.json',
      directory: 'DOCUMENTS',
      encoding: 'utf8',
    });
  });

  it('writes files recursively and ensures parent directory before appendFile', async () => {
    const adapter = new CapacitorPlatformAdapter();
    capFsMocks.writeFile.mockResolvedValueOnce({ uri: 'file:///...' });
    await adapter.writeTextFile('articles/1.json', '{"id":"1"}');
    expect(capFsMocks.writeFile).toHaveBeenCalledWith({
      path: 'rss-sync/articles/1.json',
      data: '{"id":"1"}',
      directory: 'DOCUMENTS',
      encoding: 'utf8',
      recursive: true,
    });

    capFsMocks.mkdir.mockResolvedValueOnce(undefined);
    capFsMocks.appendFile.mockResolvedValueOnce(undefined);
    await adapter.appendTextFile('state/android.ndjson', '{"ts":2}');
    expect(capFsMocks.mkdir).toHaveBeenCalledWith({
      path: 'rss-sync/state',
      directory: 'DOCUMENTS',
      recursive: true,
    });
    expect(capFsMocks.appendFile).toHaveBeenCalledWith({
      path: 'rss-sync/state/android.ndjson',
      data: '{"ts":2}\n',
      directory: 'DOCUMENTS',
      encoding: 'utf8',
    });
  });

  it('lists directory entries and ignores missing directory/file on list/delete', async () => {
    const adapter = new CapacitorPlatformAdapter();
    capFsMocks.readdir.mockRejectedValueOnce(new Error('Directory does not exist'));
    expect(await adapter.listDir('state')).toEqual([]);

    capFsMocks.readdir.mockResolvedValueOnce({
      files: [
        { name: 'mac.ndjson', type: 'file', size: 10, mtime: 1, uri: '' },
        { name: 'android.ndjson', type: 'file', size: 12, mtime: 2, uri: '' },
      ],
    });
    expect(await adapter.listDir('state')).toEqual(['mac.ndjson', 'android.ndjson']);

    capFsMocks.deleteFile.mockRejectedValueOnce(new Error('File does not exist'));
    await expect(adapter.deleteFile('state/old.ndjson')).resolves.toBeUndefined();

    capFsMocks.mkdir.mockResolvedValueOnce(undefined);
    capFsMocks.rename.mockResolvedValueOnce(undefined);
    await adapter.renameFile('state/android.ndjson.tmp', 'state/android.ndjson');
    expect(capFsMocks.rename).toHaveBeenCalledWith({
      from: 'rss-sync/state/android.ndjson.tmp',
      to: 'rss-sync/state/android.ndjson',
      directory: 'DOCUMENTS',
      toDirectory: 'DOCUMENTS',
    });
  });

  it('normalizes CapacitorHttp.get responses (string and parsed JSON)', async () => {
    const adapter = new CapacitorPlatformAdapter();
    capHttpMocks.get.mockResolvedValueOnce({
      status: 200,
      data: '<feed />',
      headers: { 'Content-Type': 'application/atom+xml' },
      url: 'https://example.com/atom.xml',
    });

    const xmlRes = await adapter.httpGet('https://example.com/atom.xml');
    expect(xmlRes.status).toBe(200);
    expect(xmlRes.body).toBe('<feed />');
    expect(xmlRes.headers['content-type']).toBe('application/atom+xml');

    capHttpMocks.get.mockResolvedValueOnce({
      status: 200,
      data: { hello: 'world' },
      headers: {},
      url: 'https://example.com/feed.json',
    });
    const jsonRes = await adapter.httpGet('https://example.com/feed.json');
    expect(jsonRes.body).toBe('{"hello":"world"}');
  });

  it('checks and requests Android All files access and surfaces actionable error on FILE_NOTCREATED', async () => {
    storagePermMocks.checkAllFilesAccess.mockResolvedValue({
      granted: false,
      requiresAllFilesAccess: true,
      sdkInt: 34,
    });

    const adapter = new CapacitorPlatformAdapter();
    expect(await adapter.hasAllFilesAccess()).toBe(false);
    await expect(adapter.writeTextFile('feeds.json', '[]')).rejects.toThrow(
      /All files access/i
    );

    // Grant via native plugin and verify FILE_NOTCREATED error wrapping
    storagePermMocks.requestAllFilesAccess.mockResolvedValueOnce({
      granted: true,
      requiresAllFilesAccess: true,
      sdkInt: 34,
    });
    expect(await adapter.requestAllFilesAccess()).toBe(true);

    storagePermMocks.checkAllFilesAccess.mockResolvedValueOnce({
      granted: true,
      requiresAllFilesAccess: true,
      sdkInt: 34,
    });
    capFsMocks.writeFile.mockRejectedValueOnce(new Error('FILE_NOTCREATED'));
    await expect(adapter.writeTextFile('feeds.json', '[]')).rejects.toThrow(
      /FILE_NOTCREATED/
    );
  });

  it('lists PDFs filtering Syncthing artifacts, converts stream URL, and hashes via PdfBridge or Range fallback', async () => {
    const adapter = new CapacitorPlatformAdapter();
    capFsMocks.readdir.mockResolvedValueOnce({
      files: [
        { name: '.syncthing.book.pdf.tmp', type: 'file', size: 500, mtime: 1000, uri: 'file:///a' },
        { name: 'book.sync-conflict-20261205.pdf', type: 'file', size: 500, mtime: 1000, uri: 'file:///b' },
        { name: 'empty.pdf', type: 'file', size: 0, mtime: 1000, uri: 'file:///c' },
        {
          name: 'book.pdf',
          type: 'file',
          size: 29,
          mtime: 4200,
          uri: 'file:///storage/emulated/0/Documents/rss-sync/pdfs/book.pdf',
        },
      ],
    });

    const pdfs = await adapter.listPdfFiles();
    expect(pdfs).toHaveLength(1);
    expect(pdfs[0].relativePath).toBe('pdfs/book.pdf');
    expect(adapter.getPdfStreamUrl(pdfs[0].absoluteUri)).toBe(
      'http://localhost/_capacitor_file_/storage/emulated/0/Documents/rss-sync/pdfs/book.pdf'
    );

    // Native PdfBridge path
    pdfBridgeMocks.computePartialSha256.mockResolvedValueOnce({ hash: 'fedcba9876543210' });
    expect(await adapter.computePartialSha256(pdfs[0].absoluteUri, pdfs[0].fileSize)).toBe(
      'fedcba9876543210'
    );

    // Zero-Java Range fetch fallback when PdfBridge is unimplemented
    pdfBridgeMocks.computePartialSha256.mockRejectedValueOnce(new Error('not implemented'));
    const bytes = new TextEncoder().encode('%PDF-1.4 small sample content');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(bytes, { status: 206 }));

    const fallbackHash = await adapter.computePartialSha256(pdfs[0].absoluteUri, bytes.byteLength);
    expect(fallbackHash).toMatch(/^[0-9a-f]{16}$/);
    expect(fetchSpy).toHaveBeenCalledWith(
      'http://localhost/_capacitor_file_/storage/emulated/0/Documents/rss-sync/pdfs/book.pdf',
      { headers: { Range: `bytes=0-${bytes.byteLength - 1}` } }
    );
    fetchSpy.mockRestore();

    // Native readPdfRange decodes Base64 chunk without WebViewLocalServer Range bug
    pdfBridgeMocks.readPdfRange.mockResolvedValueOnce({ data: btoa('%PDF-1.4') });
    const slice = await adapter.readPdfRange(pdfs[0].absoluteUri, 0, 8);
    expect(new TextDecoder().decode(slice)).toBe('%PDF-1.4');

    // Native readPdfRange loops when requested range exceeds 1MB native bridge cap
    const oneMb = 1024 * 1024;
    const partA = new Uint8Array(oneMb).fill(65);
    const partB = new Uint8Array(16).fill(66);
    const toB64 = (arr: Uint8Array) => {
      let bin = '';
      for (let i = 0; i < arr.length; i += 0x8000) {
        bin += String.fromCharCode(...arr.subarray(i, i + 0x8000));
      }
      return btoa(bin);
    };
    pdfBridgeMocks.readPdfRange
      .mockResolvedValueOnce({ data: toB64(partA) })
      .mockResolvedValueOnce({ data: toB64(partB) });
    const largeSlice = await adapter.readPdfRange(pdfs[0].absoluteUri, 65536, oneMb + 16);
    expect(largeSlice.byteLength).toBe(oneMb + 16);
    expect(largeSlice[0]).toBe(65);
    expect(largeSlice[oneMb]).toBe(66);
    expect(pdfBridgeMocks.readPdfRange).toHaveBeenNthCalledWith(2, {
      uri: pdfs[0].absoluteUri,
      offset: 65536,
      length: oneMb,
    });
    expect(pdfBridgeMocks.readPdfRange).toHaveBeenNthCalledWith(3, {
      uri: pdfs[0].absoluteUri,
      offset: 65536 + oneMb,
      length: 16,
    });

    // Native importPdfToFolder succeeds without failing on Filesystem.mkdir
    pdfBridgeMocks.importPdfToFolder.mockResolvedValueOnce({
      cancelled: false,
      fileName: 'imported.pdf',
      absoluteUri: 'file:///storage/emulated/0/Documents/rss-sync/pdfs/imported.pdf',
      fileSize: 2048,
      mtimeMs: 9999,
    });
    const imported = await adapter.importPdfToSyncFolder();
    expect(capFsMocks.mkdir).not.toHaveBeenCalled();
    expect(imported?.relativePath).toBe('pdfs/imported.pdf');
  });

  it('exports OPML to Documents or shares via Cache + PdfBridge.shareFile and picks OPML via PdfBridge.pickTextFile', async () => {
    const adapter = new CapacitorPlatformAdapter();

    capFsMocks.writeFile.mockResolvedValueOnce({
      uri: 'file:///data/user/0/com.rssreader.app/cache/subscriptions.opml',
    });
    pdfBridgeMocks.shareFile.mockResolvedValueOnce({ shared: true });
    const sharedRes = await adapter.exportTextFile(
      'subscriptions.opml',
      '<opml version="2.0"><body /></opml>',
      'text/xml',
      { share: true }
    );
    expect(capFsMocks.writeFile).toHaveBeenCalledWith({
      path: 'subscriptions.opml',
      data: '<opml version="2.0"><body /></opml>',
      directory: 'CACHE',
      encoding: 'utf8',
      recursive: true,
    });
    expect(pdfBridgeMocks.shareFile).toHaveBeenCalledWith({
      uri: 'file:///data/user/0/com.rssreader.app/cache/subscriptions.opml',
      mimeType: 'text/xml',
      title: 'subscriptions.opml',
    });
    expect(sharedRes).toEqual({
      savedPath: 'file:///data/user/0/com.rssreader.app/cache/subscriptions.opml',
      shared: true,
    });

    capFsMocks.writeFile.mockResolvedValueOnce({
      uri: 'file:///storage/emulated/0/Documents/subscriptions.opml',
    });
    const savedRes = await adapter.exportTextFile(
      'subscriptions.opml',
      '<opml version="2.0"><body /></opml>',
      'text/xml'
    );
    expect(capFsMocks.writeFile).toHaveBeenLastCalledWith({
      path: 'subscriptions.opml',
      data: '<opml version="2.0"><body /></opml>',
      directory: 'DOCUMENTS',
      encoding: 'utf8',
      recursive: true,
    });
    expect(savedRes).toEqual({
      savedPath: 'file:///storage/emulated/0/Documents/subscriptions.opml',
    });

    pdfBridgeMocks.pickTextFile.mockResolvedValueOnce({
      cancelled: false,
      name: 'subs.opml',
      content: '<opml version="2.0"><body /></opml>',
    });
    const picked = await adapter.pickTextFile(['opml', 'xml']);
    expect(picked).toEqual({
      name: 'subs.opml',
      content: '<opml version="2.0"><body /></opml>',
    });
  });

  it('writes binary files as base64 into Documents/<syncFolder>', async () => {
    const adapter = new CapacitorPlatformAdapter();
    const bytes = new Uint8Array([37, 80, 68, 70]); // "%PDF"
    capFsMocks.writeFile.mockResolvedValueOnce({ uri: 'file:///...' });

    await adapter.writeBinaryFile('paper_inbox/abc.pdf.tmp', bytes);

    expect(capFsMocks.writeFile).toHaveBeenCalledWith({
      path: 'rss-sync/paper_inbox/abc.pdf.tmp',
      data: btoa('%PDF'),
      directory: 'DOCUMENTS',
      recursive: true,
    });
  });
});
