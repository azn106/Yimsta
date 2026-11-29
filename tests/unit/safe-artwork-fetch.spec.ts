import { describe, expect, it } from 'vitest';
import { fetchArtworkSafely, isPublicArtworkAddress, selectPublicArtworkAddress } from '../../apps/worker/src/safe-artwork-fetch.js';

describe('safe artwork fetch SSRF guards', () => {
  it('accepts globally routable IPv4 and IPv6 addresses', () => {
    expect(isPublicArtworkAddress('8.8.8.8')).toBe(true);
    expect(isPublicArtworkAddress('1.1.1.1')).toBe(true);
    expect(isPublicArtworkAddress('2606:4700:4700::1111')).toBe(true);
  });

  it('rejects DNS answers containing even one non-public address', () => {\n    expect(() => selectPublicArtworkAddress([{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }])).toThrow(/blocked address/);\n    expect(selectPublicArtworkAddress([{ address: '1.1.1.1', family: 4 }])).toEqual({ address: '1.1.1.1', family: 4 });\n  });\n\n  it.each([
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.168.1.1',
    '192.0.2.1',
    '192.88.99.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    'fc00::1',
    'fe80::1',
    '2001:db8::1',
    '2001:2::1',
    'ff02::1',
    '2002::1',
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
});
