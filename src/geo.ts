import { z } from 'zod';

export const pointSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});
export type Point = z.infer<typeof pointSchema>;

const EARTH_RADIUS_KM = 6371;
const KM_PER_DEGREE = 111.32;
const radians = (degrees: number) => (degrees * Math.PI) / 180;

/** Straight-line distance over the earth's surface (haversine formula). */
export function distanceKm(a: Point, b: Point): number {
  const dLat = radians(b.lat - a.lat);
  const dLng = radians(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(h));
}

/** The point `km` away from `from`. Angle 0 is north. */
export function pointAtDistance(from: Point, km: number, angle: number): Point {
  const lat = from.lat + (km * Math.cos(angle)) / KM_PER_DEGREE;
  // A degree of longitude gets shorter towards the poles.
  const kmPerLngDegree = KM_PER_DEGREE * Math.max(Math.cos(radians(from.lat)), 0.01);
  const lng = from.lng + (km * Math.sin(angle)) / kmPerLngDegree;
  return { lat: Math.min(90, Math.max(-90, lat)), lng: ((lng + 540) % 360) - 180 };
}

export function randomPointNear(center: Point, minKm: number, maxKm: number): Point {
  const km = minKm + Math.random() * (maxKm - minKm);
  return pointAtDistance(center, km, Math.random() * 2 * Math.PI);
}
