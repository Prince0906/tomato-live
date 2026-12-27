import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { config } from './config.js';

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });
// An idle connection can drop. Without a listener, that error would stop the process.
pool.on('error', (error) => console.error('postgres idle connection error:', error.message));

export type Db = pg.Pool | pg.PoolClient;

/** Runs `work` in one transaction: every write commits together or none do. */
export async function transaction<T>(work: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    const result = await work(tx);
    await tx.query('COMMIT');
    return result;
  } catch (error) {
    await tx.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    tx.release();
  }
}

/** Applies each file in /migrations once, in name order. */
export async function migrate(): Promise<void> {
  const files = (await readdir('migrations')).filter((name) => name.endsWith('.sql')).sort();
  await transaction(async (tx) => {
    // Two instances may start together during a deploy. The lock makes one wait.
    await tx.query('SELECT pg_advisory_xact_lock(727001)');
    await tx.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
    const applied = await tx.query<{ name: string }>('SELECT name FROM schema_migrations');
    const done = new Set(applied.rows.map((row) => row.name));
    for (const name of files) {
      if (done.has(name)) continue;
      await tx.query(await readFile(`migrations/${name}`, 'utf8'));
      await tx.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
    }
  });
}
