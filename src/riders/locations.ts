import { config } from '../config.js';
import type { Point } from '../geo.js';
import { redis } from '../redis.js';

const POSITIONS = 'riders:positions'; // Redis GEO: rider id -> position
const LAST_SEEN = 'riders:last_seen'; // sorted set: rider id -> time of last ping in ms

export type RiderPosition = Point & { last_seen: string; online: boolean };

export const riderChannel = (riderId: string) => `rider:${riderId}`;

/** Stores one ping. The three commands share one network round trip. */
export async function saveLocation(riderId: string, point: Point): Promise<void> {
  const replies = await redis
    .pipeline()
    .geoadd(POSITIONS, point.lng, point.lat, riderId)
    .zadd(LAST_SEEN, Date.now(), riderId)
    .publish(riderChannel(riderId), JSON.stringify(point))
    .exec();
  // A pipeline does not throw when one command fails, so look for errors.
  const failed = replies?.find(([error]) => error);
  if (failed) throw failed[0];
}

const isFresh = (lastSeen: string | null | undefined) =>
  lastSeen != null && Date.now() - Number(lastSeen) <= config.offlineSeconds * 1000;

export async function getPosition(riderId: string): Promise<RiderPosition | null> {
  const [positions, lastSeen] = await Promise.all([
    redis.geopos(POSITIONS, riderId),
    redis.zscore(LAST_SEEN, riderId),
  ]);
  const position = positions[0];
  if (!position || lastSeen == null) return null;
  return {
    lng: Number(position[0]),
    lat: Number(position[1]),
    last_seen: new Date(Number(lastSeen)).toISOString(),
    online: isFresh(lastSeen),
  };
}

/** Online riders within `radiusKm`, nearest first. Load is not known here. */
export async function findOnlineRiders(center: Point, radiusKm: number) {
  const found = (await redis.geosearch(
    POSITIONS, 'FROMLONLAT', center.lng, center.lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'WITHDIST',
  )) as unknown as [string, string][];
  if (found.length === 0) return [];
  const lastSeen = await redis.zmscore(LAST_SEEN, ...found.map(([id]) => id));
  return found
    .filter((_, index) => isFresh(lastSeen[index]))
    .map(([id, km]) => ({ id, distance_km: Number(km) }));
}

/**
 * Which of these riders have been offline for over 5 minutes. A rider goes offline after
 * 60 silent seconds, so that is 6 minutes after the last ping.
 */
export async function findLongOfflineRiders(riderIds: string[]): Promise<string[]> {
  if (riderIds.length === 0) return [];
  const now = Date.now();
  const cutoff = now - (config.offlineSeconds + config.takeBackSeconds) * 1000;
  const lastSeen = await redis.zmscore(LAST_SEEN, ...riderIds);
  // No time saved means Redis lost its data, not that the rider left. Start counting from now.
  const unknown = riderIds.filter((_, index) => lastSeen[index] == null);
  // NX: never overwrite a ping that arrives at this moment.
  if (unknown.length > 0) await redis.zadd(LAST_SEEN, 'NX', ...unknown.flatMap((id) => [now, id]));
  return riderIds.filter((_, index) => lastSeen[index] != null && Number(lastSeen[index]) < cutoff);
}

/** Housekeeping only. Searches check last-seen themselves, so running late is harmless. */
export async function removeOfflineRiders(): Promise<void> {
  const cutoff = Date.now() - config.offlineSeconds * 1000;
  // A ping that lands between these two commands is dropped from the map until the next
  // ping, at most 5 seconds later.
  // Take them out of the map but keep last-seen for a day, so we can still say when they left.
  const silent = await redis.zrangebyscore(LAST_SEEN, cutoff - 60_000, `(${cutoff}`);
  for (const riderId of silent) {
    // Only the first removal returns 1, so trackers are told once that the position is unknown.
    if (await redis.zrem(POSITIONS, riderId)) await redis.publish(riderChannel(riderId), 'null');
  }
  await redis.zremrangebyscore(LAST_SEEN, 0, Date.now() - 86_400_000);
}
