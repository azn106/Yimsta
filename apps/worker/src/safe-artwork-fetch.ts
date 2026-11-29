import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const MAX_ARTWORK_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const REQUEST_TIMEOUT_MS = 10_000;

function isPublicIpv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99))) return false;
  if (a === 192 && b === 0 && c === 2) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a === 255 && b === 255 && c === 255) return false;
  return true;
}

export function isPublicArtworkAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return isPublicIpv4(address);
  if (family !== 6) return false;

  const normalized = address.toLowerCase().split('%')[0];
  // Only globally routable unicast IPv6 (2000::/3) is accepted. This
  // deliberately rejects mapped, transition, local, multicast and reserved ranges.
  if (!/^[23][0-9a-f]{3}:/.test(normalized)) return false;
  const secondHextet = normalized.split(':')[1] || '0';
  if ((normalized.startsWith('2001:') && Number.parseInt(secondHextet, 16) <= 0x01ff) ||
      normalized.startsWith('2001:db8:') || normalized.startsWith('2002:') ||
      normalized.startsWith('3fff:')) return false;
  return true;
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

function requestOnce(url: URL, signal: AbortSignal): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}> {
  return new Promise(async (resolve, reject) => {
    let address: { address: string; family: number };
    try {
      address = await resolvePublicAddress(url.hostname);
    } catch (error) {
      reject(error);
      return;
    }

    const transport = url.protocol === 'https:' ? https : http;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const pinnedLookup = ((_hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, address: string, family: number) => void) => {
      callback(null, address.address, address.family);
    }) as never;
    const req = transport.request(url, {
      method: 'GET',
      headers: { accept: 'image/*' },
      lookup: pinnedLookup,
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

export async function fetchArtworkSafely(input: string): Promise<{ buffer: Buffer; mime?: string } | null> {
  let current: URL;
  try {
    current = new URL(input);
  } catch {
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      if (current.protocol !== 'http:' && current.protocol !== 'https:') return null;
      if (current.username || current.password || current.port && current.port !== '80' && current.port !== '443') return null;
      const response = await requestOnce(current, controller.signal);
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.location;
        if (!location || redirects === MAX_REDIRECTS) return null;
        current = new URL(location, current);
        continue;
      }
      if (response.status < 200 || response.status >= 300 || response.body.length === 0) return null;
      const mime = String(response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      const body = response.body;
      const isImageMagic =
        (body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) ||
        (body.length >= 4 && body[0] === 0x89 && body[1] === 0x50 && body[2] === 0x4e && body[3] === 0x47) ||
        (body.length >= 12 && body.subarray(0, 4).toString('ascii') === 'RIFF' && body.subarray(8, 12).toString('ascii') === 'WEBP');
      if (!mime.startsWith('image/') && !isImageMagic) return null;
      return { buffer: body, mime: mime || undefined };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
