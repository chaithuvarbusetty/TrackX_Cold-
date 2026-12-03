export interface LatLngPoint {
  lat: number;
  lng: number;
}

export const HYDERABAD_DEFAULT_CENTER: LatLngPoint = {
  lat: 17.4435,
  lng: 78.3772,
};

export function normalizeHeadingDeg(heading: number | null | undefined): number {
  if (typeof heading !== 'number' || !Number.isFinite(heading)) return 0;
  const mod = heading % 360;
  return mod < 0 ? mod + 360 : mod;
}

export function formatCompassDirection(headingDeg: number): string {
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const norm = normalizeHeadingDeg(headingDeg);
  const idx = Math.round(norm / 45) % 8;
  return `${Math.round(norm)}° ${dirs[idx]}`;
}

export function resolveStreetViewPosition(
  lat: number | null | undefined,
  lng: number | null | undefined,
  fallback: LatLngPoint = HYDERABAD_DEFAULT_CENTER
): LatLngPoint {
  if (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    (Math.abs(lat) > 0.01 || Math.abs(lng) > 0.01)
  ) {
    return { lat, lng };
  }
  return fallback;
}

export function computeCorridorCenter(points: LatLngPoint[]): LatLngPoint {
  const valid = points.filter(
    (p) =>
      Number.isFinite(p.lat) &&
      Number.isFinite(p.lng) &&
      (Math.abs(p.lat) > 0.01 || Math.abs(p.lng) > 0.01)
  );
  if (valid.length === 0) return HYDERABAD_DEFAULT_CENTER;
  const sumLat = valid.reduce((acc, p) => acc + p.lat, 0);
  const sumLng = valid.reduce((acc, p) => acc + p.lng, 0);
  return {
    lat: Number((sumLat / valid.length).toFixed(6)),
    lng: Number((sumLng / valid.length).toFixed(6)),
  };
}

export function isMapsQuotaError(err: unknown): boolean {
  if (!err) return false;
  const msg = String(
    typeof err === 'object' && err !== null && 'message' in err
      ? (err as { message?: unknown }).message
      : err
  );
  return (
    msg.includes('OVER_QUERY_LIMIT') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('OverQuotaMapError') ||
    msg.includes('QuotaExceededError')
  );
}

export interface StreetViewSyncContext {
  streetName: string;
  lat: number;
  lng: number;
  headingDeg: number;
  pitchDeg: number;
  panoFound: boolean;
}

export function normalizeCameraAzimuthDeg(radY: number): number {
  const deg = (radY * 180) / Math.PI;
  return normalizeHeadingDeg(deg);
}

