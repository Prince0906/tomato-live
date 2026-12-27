import { Queue } from 'bullmq';
import { config } from '../config.js';
import { queueConnection } from '../redis.js';

export const QUEUE_NAME = 'dispatch';
export type DispatchJob = { orderId?: string; offerId?: string };

export const queue = new Queue<DispatchJob>(QUEUE_NAME, {
  connection: queueConnection,
  defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
});

const logFailure = (error: Error) => console.error('could not queue a job:', error.message);

/**
 * Callers do not wait for these. The order is already saved, and the sweeper finds any
 * order or offer whose job was lost, so a Redis problem must not fail the request.
 * The job id stops the same order from being queued twice at once.
 */
export function queueDispatch(orderId: string): void {
  queue.add('dispatch', { orderId }, { jobId: `dispatch-${orderId}` }).catch(logFailure);
}

/**
 * A slot just became free, so try this waiting order again. No job id here: if a job for the
 * order is already running, BullMQ would drop one with the same id, and that job may have
 * looked before the slot was free. A second job is harmless, because dispatch locks the order.
 */
export function queueWakeUp(orderId: string): void {
  queue.add('dispatch', { orderId }).catch(logFailure);
}

export function queueExpiry(offerId: string): void {
  const delay = config.offerSeconds * 1000 + 100;
  queue.add('expire', { offerId }, { jobId: `expire-${offerId}`, delay }).catch(logFailure);
}
