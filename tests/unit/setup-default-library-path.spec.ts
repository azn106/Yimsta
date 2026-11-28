import { describe, expect, it } from 'vitest';
import { SetupRequestSchema } from '@yimsta/contracts';

describe('initial library path default', () => {
  it('uses the preferred mounted artist-folder media root when omitted', () => {
    const parsed = SetupRequestSchema.parse({
      username: 'admin',
      password: 'test-password',
    });
    expect(parsed.libraryPath).toBe('/library-media/songs');
  });

  it('preserves an explicitly supplied library path', () => {
    const parsed = SetupRequestSchema.parse({
      username: 'admin',
      password: 'test-password',
      libraryPath: '/custom/library',
    });
    expect(parsed.libraryPath).toBe('/custom/library');
  });
});
