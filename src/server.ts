import { buildApp } from './app.js';
import { seedAdmin } from './auth/routes.js';
import { config } from './config.js';
import { migrate, pool } from './db.js';
import { startDispatch } from './dispatch/worker.js';
import { redis } from './redis.js';
import { closeSubscriber } from './tracking/events.js';

/** The database may start after us, so retry instead of crashing. */
async function migrateWithRetry(): Promise<void> {
  for (;;) {
    try {
      return await migrate();
    } catch (error) {
      console.error('migration failed, retrying in 3s:', (error as Error).message);
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}

const app = await buildApp();
// Listen before migrating, so /health can say what is wrong if the database is down.
await app.listen({ port: config.port, host: '::' });
console.log(`listening on ${config.port}`);
await migrateWithRetry();
await seedAdmin();
const stopDispatch = startDispatch();
console.log('database ready, dispatch started');

async function shutdown(): Promise<void> {
  // Open SSE streams would keep the server alive, so do not wait forever.
  setTimeout(() => process.exit(0), 5000).unref();
  await Promise.allSettled([app.close(), stopDispatch()]);
  await Promise.allSettled([pool.end(), redis.quit(), closeSubscriber()]);
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
