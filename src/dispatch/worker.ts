import { Worker } from 'bullmq';
import { queueConnection } from '../redis.js';
import { dispatchOrder } from './assign.js';
import { expireOffer } from './offers.js';
import { type DispatchJob, QUEUE_NAME } from './queue.js';
import { startSweeper } from './sweeper.js';

/** Starts the background side of dispatch. Returns a function that stops it. */
export function startDispatch(): () => Promise<void> {
  const worker = new Worker<DispatchJob>(
    QUEUE_NAME,
    async (job) => {
      if (job.data.orderId) await dispatchOrder(job.data.orderId);
      if (job.data.offerId) await expireOffer(job.data.offerId);
    },
    { connection: queueConnection, concurrency: 10 },
  );
  worker.on('failed', (job, error) => console.error(`job ${job?.id} failed:`, error.message));
  worker.on('error', (error) => console.error('worker error:', error.message));
  const stopSweeper = startSweeper();
  return async () => {
    stopSweeper();
    await worker.close();
  };
}
