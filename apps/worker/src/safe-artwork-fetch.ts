import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const MAX_ARTWORK_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const REQUEST_TIMEOUT_MS = 10_000;

function isInIpv4Cidr(address: string, network: string, prefix: number): boolean {
  const toNumber = (value: string) => value.split('.').reduce((result, part) => (result * 256) + Number(part), 0);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (toNumber(address) & mask) === (toNumber(network) & mask);
}

const BLOCKED_IPV4_RANGES: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

function isPublicIpv4(address: string): boolean {
  if (net.isIP(address) !== 4) return false;
  return !BLOCKED_IPV4_RANGES.some(([network, prefix]) => isInIpv4Cidr(address, network, prefix));
}

function isPublicIpv6(address: string): boolean {
  const normalized = address.toLowerCase().split('%')[0];
  // Accept only the global-unicast 2000::/3 allocation. Exclude IETF special
  // purpose 2001::/23, documentation, 6to4 and the reserved 3fff::/20 block.
  if (!/^[23][0-9a-f]{3}:/.test(normalized)) return false;
  const first = Number.parseInt(normalized.slice(0, 4), 16);
  const second = Number.parseInt(normalized.split(':')[1] || '0', 16);
  if (first === 0x2001 && (second <= 0x01ff || second === 0x0db8)) return false;
  if (normalized.startsWith('2002:') || normalized.startsWith('3fff:')) return false;
  return true;
}

export function isPublicArtworkAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return isPublicIpv4(address);
  if (family === 6) return isPublicIpv6(address);
  return false;
}

export function selectPublicArtworkAddress(
  records: Array<{ address: string; family: number }>,
): { address: string; family: number } {
  if (records.length === 0 || records.some((record) => !isPublicArtworkAddress(record.address))) {
    throw new Error('Artwork host resolves to a blocked address');
  }
  return records[0];
}

async function resolvePublicAddress(rawHostname: string): Promise<{ address: string; family: number }> {
  const hostname = rawHostname.replace(/^\[|\]$/g, '');
  if (net.isIP(hostname)) {
    return selectPublicArtworkAddress([{ address: hostname, family: net.isIP(hostname) }]);
  }
  return selectPublicArtworkAddress(await dns.lookup(hostname, { all: true, verbatim: true }));
}

export function createPinnedArtworkLookup(address: { address: string; family: number }) {
  return ((_hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, address: string, family: number) => void) => {
    callback(null, address.address, address.family);
  }) as never;
}

function detectArtworkMime(body: Buffer): string | null {
  if (body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return 'image/jpeg';
  if (body.length >= 8 &&
      body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (body.length >= 12 && body.subarray(0, 4).toString('ascii') === 'RIFF' &&
      body.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('Artwork request timed out or was aborted'));
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => {
      cleanup();
      reject(new Error('Artwork request timed out or was aborted'));
    };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => { cleanup(); resolve(value); },
      (error: unknown) => { cleanup(); reject(error); },
    );
  });
}

function requestOnce(url: URL, signal: AbortSignal, address: { address: string; family: number }): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const req = transport.request(url, {
      method: 'GET',
      headers: { accept: 'image/*' },
      lookup: createPinnedArtworkLookup(address),
      servername: net.isIP(hostname) ? undefined : hostname,
    }, (res) => {
      const declaredLength = Number(res.headers['content-length']);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_ARTWORK_BYTES) {
        req.destroy(new Error('Artwork response exceeds 10 MB'));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer | string) => {
        const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += part.length;
        if (total > MAX_ARTWORK_BYTES) {
          req.destroy(new Error('Artwork response exceeds 10 MB'));
          return;
        }
        chunks.push(part);
      });
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks, total),
      }));
      res.on('error', reject);
    });

    const abort = () => req.destroy(new Error('Artwork request timed out or was aborted'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    req.setTimeout(REQUEST_TIMEOUT_MS, abort);
    req.on('error', reject);
    req.on('close', () => signal.removeEventListener('abort', abort));
    req.end();
  });
}

type ArtworkFetchResponse = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
};

export interface ArtworkFetchTestDependencies {
  resolveAddress?: (hostname: string) => Promise<{ address: string; family: number }>;
  request?: (url: URL, signal: AbortSignal, address: { address: string; family: number }) => Promise<ArtworkFetchResponse>;
  timeoutMs?: number;
}

export async function fetchArtworkSafely(
  input: string,
  dependencies: ArtworkFetchTestDependencies = {},
): Promise<{ buffer: Buffer; mime?: string } | null> {
  let current: URL;
  try {
    current = new URL(input);
  } catch {
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), dependencies.timeoutMs ?? REQUEST_TIMEOUT_MS);
  const resolveAddress = dependencies.resolveAddress ?? resolvePublicAddress;
  const request = dependencies.request ?? requestOnce;

  try {
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      if (current.protocol !== 'http:' && current.protocol !== 'https:') return null;
      if (current.username || current.password || current.port && current.port !== '80' && current.port !== '443') return null;
      const address = await awaitWithAbort(resolveAddress(current.hostname), controller.signal);
      if (!isPublicArtworkAddress(address.address)) return null;
      const response = await awaitWithAbort(request(current, controller.signal, address), controller.signal);
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.location;
        if (!location || redirects === MAX_REDIRECTS) return null;
        current = new URL(location, current);
        continue;
      }
      if (response.status < 200 || response.status >= 300 || response.body.length === 0 || response.body.length > MAX_ARTWORK_BYTES) return null;
      const mime = String(response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      const body = response.body;
      const detectedMime = detectArtworkMime(body);
      if (!detectedMime) return null;
      if (mime && mime !== detectedMime && mime !== 'application/octet-stream' &&
          !(detectedMime === 'image/jpeg' && mime === 'image/jpg')) return null;
      return { buffer: body, mime: detectedMime };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
