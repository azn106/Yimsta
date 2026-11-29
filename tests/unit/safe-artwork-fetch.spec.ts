import { describe, expect, it, vi } from 'vitest';
import {
  createPinnedArtworkLookup,
  fetchArtworkSafely,
  isPublicArtworkAddress,
  selectPublicArtworkAddress,
} from '../../apps/worker/src/safe-artwork-fetch.js';

const imageBody = Buffer.from([0xff, 0xd8, 0xff, 0x00]);

describe('safe artwork fetch SSRF guards', () => {
  it('accepts globally routable IPv4 and IPv6 addresses', () => {
    expect(isPublicArtworkAddress('8.8.8.8')).toBe(true);
    expect(isPublicArtworkAddress('1.1.1.1')).toBe(true);
    expect(isPublicArtworkAddress('2606:4700:4700::1111')).toBe(true);
  });

  it('rejects DNS answers containing even one non-public address', () => {
    expect(() => selectPublicArtworkAddress([
      { address: '8.8.8.8', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ])).toThrow(/blocked address/);
    expect(selectPublicArtworkAddress([{ address: '1.1.1.1', family: 4 }])).toEqual({
      address: '1.1.1.1',
      family: 4,
    });
  });

  it.each([
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.0.0.8',
    '192.0.2.1',
    '192.88.99.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    'fc00::1',
    'fe80::1',
    '2001:db8::1',
    '2001:0db8::1',
    '2001:2::1',
    '2001:20::1',
    '2001:100::1',
    'ff02::1',
    '2002::1',
    '3fff::1',
  ])('rejects non-public address %s', (address) => {
    expect(isPublicArtworkAddress(address)).toBe(false);
  });

  it('fails closed for loopback and credential-bearing artwork URLs', async () => {
    await expect(fetchArtworkSafely('http://127.0.0.1/image.png')).resolves.toBeNull();
    await expect(fetchArtworkSafely('http://user:pass@example.com/image.png')).resolves.toBeNull();
  });

  it('rejects unsupported URL schemes without making a request', async () => {
    await expect(fetchArtworkSafely('file:///etc/passwd')).resolves.toBeNull();
    await expect(fetchArtworkSafely('data:image/png;base64,AAAA')).resolves.toBeNull();
  });

  it('pins the socket lookup callback to the exact validated address', () => {
    const lookup = createPinnedArtworkLookup({ address: '93.184.216.34', family: 4 }) as (
      hostname: string,
      options: unknown,
      callback: (error: NodeJS.ErrnoException | null, address: string, family: number) => void,
    ) => void;
    const callback = vi.fn();
    lookup('attacker-controlled.example', {}, callback);
    expect(callback).toHaveBeenCalledWith(null, '93.184.216.34', 4);
  });

  it('re-resolves and validates every redirect destination before requesting it', async () => {
    const resolved: string[] = [];
    const requested: string[] = [];
    const result = await fetchArtworkSafely('https://art.example/image.jpg', {
      resolveAddress: async (hostname) => {
        resolved.push(hostname);
        if (hostname === 'private.example') return { address: '10.0.0.5', family: 4 };
        return { address: '93.184.216.34', family: 4 };
      },
      request: async (url) => {
        requested.push(url.hostname);
        if (url.hostname === 'art.example') {
          return { status: 302, headers: { location: 'https://cdn.example/image.jpg' }, body: Buffer.alloc(0) };
        }
        return { status: 200, headers: { 'content-type': 'image/jpeg' }, body: imageBody };
      },
    });
    expect(result?.buffer).toEqual(imageBody);
    expect(resolved).toEqual(['art.example', 'cdn.example']);
    expect(requested).toEqual(['art.example', 'cdn.example']);

    const blockedRequests: string[] = [];
    const blocked = await fetchArtworkSafely('https://art.example/image.jpg', {
      resolveAddress: async (hostname) => ({
        address: hostname === 'private.example' ? '169.254.169.254' : '93.184.216.34',
        family: 4,
      }),
      request: async (url) => {
        blockedRequests.push(url.hostname);
        return { status: 302, headers: { location: 'https://private.example/latest' }, body: Buffer.alloc(0) };
      },
    });
    expect(blocked).toBeNull();
    expect(blockedRequests).toEqual(['art.example']);
  });

  it('rejects redirects beyond the configured maximum', async () => {
    let calls = 0;
    const result = await fetchArtworkSafely('https://art.example/0', {
      resolveAddress: async () => ({ address: '93.184.216.34', family: 4 }),
      request: async (url) => {
        calls++;
        return {
          status: 302,
          headers: { location: `https://art.example/${Number(url.pathname.slice(1)) + 1}` },
          body: Buffer.alloc(0),
        };
      },
    });
    expect(result).toBeNull();
    expect(calls).toBe(4);
  });

  it('rejects image content types when the response bytes are not a supported image', async () => {
    const result = await fetchArtworkSafely('https://art.example/image.jpg', {
      resolveAddress: async () => ({ address: '93.184.216.34', family: 4 }),
      request: async () => ({
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
        body: Buffer.from('<html>not an image</html>'),
      }),
    });
    expect(result).toBeNull();
  });

  it('rejects a content type that conflicts with the detected image format', async () => {
    const result = await fetchArtworkSafely('https://art.example/image.jpg', {
      resolveAddress: async () => ({ address: '93.184.216.34', family: 4 }),
      request: async () => ({
        status: 200,
        headers: { 'content-type': 'image/png' },
        body: imageBody,
      }),
    });
    expect(result).toBeNull();
  });

  it('aborts a request when the overall timeout expires', async () => {
    const result = fetchArtworkSafely('https://art.example/image.jpg', {
      timeoutMs: 5,
      resolveAddress: async () => ({ address: '93.184.216.34', family: 4 }),
      request: (_url, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
    });
    await expect(result).resolves.toBeNull();
  });

  it('bounds DNS resolution with the overall request timeout', async () => {
    const result = fetchArtworkSafely('https://art.example/image.jpg', {
      timeoutMs: 5,
      resolveAddress: () => new Promise(() => undefined),
    });
    await expect(result).resolves.toBeNull();
  });

  it('rejects oversized payloads and non-image responses', async () => {
    const oversized = await fetchArtworkSafely('https://art.example/image.jpg', {
      resolveAddress: async () => ({ address: '93.184.216.34', family: 4 }),
      request: async () => ({
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
        body: Buffer.alloc(10 * 1024 * 1024 + 1),
      }),
    });
    expect(oversized).toBeNull();

    const invalid = await fetchArtworkSafely('https://art.example/image.jpg', {
      resolveAddress: async () => ({ address: '93.184.216.34', family: 4 }),
      request: async () => ({
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: Buffer.from('<html>not an image</html>'),
      }),
    });
    expect(invalid).toBeNull();
  });
});
