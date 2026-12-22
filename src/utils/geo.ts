import { LatLng } from '../types/domain';

const EARTH_RADIUS_KM = 6371;

export function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineDistanceKm(a: LatLng, b: LatLng): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);

  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  return EARTH_RADIUS_KM * c;
}

export function computeEta(
  distanceKm: number,
  speedKmh: number,
  extraPrepOrPickupSeconds = 0
): { etaSeconds: number; etaMinutes: number } {
  const effectiveSpeed = Math.max(speedKmh || 25, 10);
  // Road factor 1.25x over straight-line Haversine distance
  const roadDistanceKm = distanceKm * 1.25;
  const travelSeconds = Math.round((roadDistanceKm / effectiveSpeed) * 3600);
  const etaSeconds = Math.max(60, travelSeconds + extraPrepOrPickupSeconds);
  const etaMinutes = Math.max(1, Math.ceil(etaSeconds / 60));
  return { etaSeconds, etaMinutes };
}

/**
 * Computes unit vector direction similarity (-1 to +1) for route batching.
 * Values near +1 mean both dropoffs lie in a similar direction from the restaurant.
 */
export function directionCosineSimilarity(origin: LatLng, destA: LatLng, destB: LatLng): number {
  const ax = destA.lng - origin.lng;
  const ay = destA.lat - origin.lat;
  const bx = destB.lng - origin.lng;
  const by = destB.lat - origin.lat;
  const magA = Math.hypot(ax, ay);
  const magB = Math.hypot(bx, by);
  if (magA < 1e-6 || magB < 1e-6) return 1;
  return (ax * bx + ay * by) / (magA * magB);
}
