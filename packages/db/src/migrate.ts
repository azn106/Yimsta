import { assertPreviewModeSafety, loadConfig } from '@yimsta/config';
import { createPgDbHandle, runMigrations } from './pg-client.js';

async function main(): Promise<void> {
  const config = loadConfig();
  assertPreviewModeSafety(config);
  const handle = createPgDbHandle(config.databaseUrl);
  try {
    await runMigrations(handle.pool);
    console.log('Yimsta PostgreSQL migrations applied cleanly.');
  } finally {
    await handle.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('Migration failed:', err);
    process.exit(1);
  });
}
