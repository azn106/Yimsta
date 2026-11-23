import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { runMigrations } from './pg-client.js';

function createFakePool(applied = new Map<string, string>()) {
  const statements: string[] = [];
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const normalized = sql.trim();
      if (normalized.startsWith('SELECT checksum FROM schema_migrations')) {
        const version = String(params?.[0]);
        const checksum = applied.get(version);
        return { rowCount: checksum ? 1 : 0, rows: checksum ? [{ checksum }] : [] };
      }
      if (normalized.startsWith('INSERT INTO schema_migrations')) {
        applied.set(String(params?.[0]), String(params?.[1]));
        return { rowCount: 1, rows: [] };
      }
      statements.push(normalized);
      return { rowCount: 0, rows: [] };
    }),
    release: vi.fn(),
  };
  const pool = {
    connect: vi.fn(async () => client),
  };
  return { pool: pool as unknown as Pool, client, statements, applied };
}

describe('runMigrations', () => {
  afterEach(() => vi.restoreAllMocks());

  it('applies all numbered migrations in order and records checksums', async () => {
    const fake = createFakePool();

    await runMigrations(fake.pool);

    expect([...fake.applied.keys()]).toEqual([
      '0000_initial.sql',
      '0001_complete_karaoke_schema.sql',
      '0002_auth_sessions_and_playback_epochs.sql',
      '0003_additive_public_uuid_identifiers.sql',
    ]);
    const migrationSql = fake.statements.filter((sql) =>
      sql.startsWith('-- Yimsta Architecture V1.0 Initial PostgreSQL Migration') ||
      sql.startsWith('-- Complete karaoke feature-parity') ||
      sql.startsWith('-- Persist revocable user JWT sessions') ||
      sql.startsWith('-- Add stable public UUIDs'),
    );
    expect(migrationSql).toHaveLength(3);
    expect(fake.client.release).toHaveBeenCalledOnce();
    expect(fake.client.query).toHaveBeenCalledWith('SELECT pg_advisory_lock($1, $2)', [190352, 1]);
    expect(fake.client.query).toHaveBeenCalledWith('SELECT pg_advisory_unlock($1, $2)', [190352, 1]);
  });

  it('skips migrations already applied with matching checksums', async () => {
    const fake = createFakePool();

    await runMigrations(fake.pool);
    fake.statements.length = 0;
    await runMigrations(fake.pool);

    expect(fake.statements.some((sql) =>
      sql.startsWith('-- Yimsta Architecture V1.0 Initial PostgreSQL Migration') ||
      sql.startsWith('-- Complete karaoke feature-parity') ||
      sql.startsWith('-- Persist revocable user JWT sessions') ||
      sql.startsWith('-- Add stable public UUIDs'),
    )).toBe(false);
  });

  it('refuses to run when an applied migration checksum has changed', async () => {
    const fake = createFakePool(new Map([['0000_initial.sql', 'incorrect-checksum']]));

    await expect(runMigrations(fake.pool)).rejects.toThrow(
      'Applied migration 0000_initial.sql has changed',
    );
    expect(fake.client.release).toHaveBeenCalledOnce();
  });
});
