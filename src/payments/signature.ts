import { createHmac, timingSafeEqual } from 'node:crypto';
import { unauthorized } from '../http/errors.js';

const MAX_AGE_SECONDS = 300;

export function sign(secret: string, timestamp: number | string, rawBody: Buffer | string): string {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
}

/** Throws 401 unless the header is "t=<unix seconds>,v1=<hex>", correctly signed and recent. */
export function verifySignature(
  header: string | undefined,
  rawBody: Buffer,
  secret: string,
  nowSeconds = Date.now() / 1000,
): void {
  const match = /^t=(\d{1,12}),\s*v1=([0-9a-f]{64})$/i.exec(header?.trim() ?? '');
  if (!match) throw unauthorized('X-Signature header is missing or malformed', 'INVALID_SIGNATURE');
  const [, timestamp, signature] = match as unknown as [string, string, string];

  // A normal === stops at the first wrong character, and that timing can leak how much
  // of a guess was right. This comparison always takes the same time.
  const expected = Buffer.from(sign(secret, timestamp, rawBody), 'hex');
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
    throw unauthorized('Signature does not match', 'INVALID_SIGNATURE');
  }
  // The timestamp is part of what was signed, so an attacker cannot refresh an old message.
  if (Math.abs(nowSeconds - Number(timestamp)) > MAX_AGE_SECONDS) {
    throw unauthorized('Signature timestamp is outside the 5 minute window', 'STALE_SIGNATURE');
  }
}
