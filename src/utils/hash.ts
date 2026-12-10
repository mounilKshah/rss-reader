/**
 * Deterministic SHA-256 hashing and URL normalization helpers for conflict-free IDs.
 */

// Pure-JS SHA-256 fallback for environments lacking crypto.subtle (e.g. non-secure contexts).
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256BytesFallbackHex(bytes: Uint8Array): string {
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

export async function sha256BytesHex16(bytes: Uint8Array): Promise<string> {
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
    try {
      const digest = await globalThis.crypto.subtle.digest(
        'SHA-256',
        bytes as unknown as BufferSource
      );
      const out = new Uint8Array(digest);
      let hex = '';
      for (let i = 0; i < 8; i++) {
        hex += out[i].toString(16).padStart(2, '0');
      }
      return hex;
    } catch {
      // Fall back to pure-JS SHA-256 on realm-mismatch errors (e.g. jsdom ArrayBuffer)
    }
  }
  return sha256BytesFallbackHex(bytes).slice(0, 16);
}

export async function sha256Hex16(input: string): Promise<string> {
  return sha256BytesHex16(new TextEncoder().encode(input));
}

export const PARTIAL_SHA256_CHUNK_SIZE = 65_536;

export function encodeUint64LE(value: number): Uint8Array {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  const safe = Math.max(0, Math.floor(value));
  const low = safe >>> 0;
  const high = Math.floor(safe / 0x100000000) >>> 0;
  view.setUint32(0, low, true);
  view.setUint32(4, high, true);
  return out;
}

/**
 * Computes partial SHA-256 matching Rust/Android:
 * SHA-256(first min(64KB, size) || (if size > 64KB: last 64KB) || u64_le(size))[:16]
 */
export async function computePartialSha256FromChunks(
  head: Uint8Array,
  tail: Uint8Array | null,
  fileSize: number
): Promise<string> {
  const sizeBytes = encodeUint64LE(fileSize);
  const tailLen = tail ? tail.byteLength : 0;
  const payload = new Uint8Array(head.byteLength + tailLen + sizeBytes.byteLength);
  payload.set(head, 0);
  if (tail) {
    payload.set(tail, head.byteLength);
  }
  payload.set(sizeBytes, head.byteLength + tailLen);
  return sha256BytesHex16(payload);
}

export async function computePartialSha256FromBuffer(bytes: Uint8Array): Promise<string> {
  const size = bytes.byteLength;
  const chunk = Math.min(PARTIAL_SHA256_CHUNK_SIZE, size);
  const head = bytes.subarray(0, chunk);
  const tail = size > PARTIAL_SHA256_CHUNK_SIZE ? bytes.subarray(size - chunk, size) : null;
  return computePartialSha256FromChunks(head, tail, size);
}

export const computePartialSha256FromBytes = computePartialSha256FromBuffer;

export function normalizeHttpUrl(rawUrl: string, label = 'URL'): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error(`${label} cannot be empty.`);
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed);
  const candidate = hasScheme ? trimmed : `https://${trimmed}`;
  const parsed = new URL(candidate);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Only http:// and https:// ${label}s are supported.`);
  }
  parsed.hash = '';
  parsed.hostname = parsed.hostname.toLowerCase();
  if (parsed.pathname.length > 1) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  }
  return parsed.toString();
}

export function normalizeFeedUrl(rawUrl: string): string {
  return normalizeHttpUrl(rawUrl, 'Feed URL');
}

export function normalizeArticleUrl(rawUrl: string): string {
  return normalizeHttpUrl(rawUrl, 'Article URL');
}

export async function computeFeedId(normalizedUrl: string): Promise<string> {
  return sha256Hex16(normalizedUrl);
}

export async function computeArticleId(feedId: string, guidOrUrl: string): Promise<string> {
  return sha256Hex16(`${feedId}:${guidOrUrl}`);
}
