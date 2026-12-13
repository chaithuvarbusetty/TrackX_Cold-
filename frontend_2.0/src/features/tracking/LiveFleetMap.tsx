import React, { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import { ZoomIn, ZoomOut, Maximize2, Compass, Globe, Navigation } from 'lucide-react';
import type {
  FleetTableRow,
  GeofenceRecord,
  TelemetryPoint,
  TripHalt,
  TripWaypoint,
  DailyTripLeg,
} from '../../shared/types';
import { getVehicleCargoProfile, type VehicleBodyType } from '../../utils/vehicleCargo';
import { useMapsConfig } from '../../context/MapsConfigContext';
import { GoogleFleetMap } from './GoogleFleetMap';
import type { StreetViewSyncContext } from '../../utils/mapHelpers';

interface LiveFleetMapProps {
  mode: 'overview' | 'live' | 'trip';
  fleetRows?: FleetTableRow[];
  selectedDeviceId?: string;
  onSelectDevice?: (deviceId: string) => void;
  liveHistory?: TelemetryPoint[];
  geofences?: GeofenceRecord[];
  tripWaypoints?: TripWaypoint[];
  tripHalts?: TripHalt[];
  dailyLegs?: DailyTripLeg[];
  replayIndex?: number;
  isPlaying?: boolean;
  heightClass?: string;
  focusedVehicleName?: string;
  focusedCargoType?: string;
  focusedLabel?: string;
  focusedConnectivity?: string;
  focusedTargetMin?: number;
  focusedTargetMax?: number;
  preferStreetView?: boolean;
  onOpen3DView?: () => void;
  onStreetViewChange?: (ctx: StreetViewSyncContext) => void;
}

type MapStyleMode = 'street' | 'satellite' | 'osm';

// Defensive Leaflet DomUtil & MapPane patch to guard against unmount race conditions
if (typeof L !== 'undefined') {
  if (L.DomUtil) {
    const origGetPosition = L.DomUtil.getPosition;
    L.DomUtil.getPosition = function (el: HTMLElement) {
      if (!el) return new L.Point(0, 0);
      try {
        return origGetPosition.call(this, el);
      } catch {
        return (el as any)?._leaflet_pos || new L.Point(0, 0);
      }
    };
  }

  if (L.Map && L.Map.prototype) {
    const proto = L.Map.prototype as any;
    if (proto._getMapPanePos) {
      const origGetMapPanePos = proto._getMapPanePos;
      proto._getMapPanePos = function () {
        if (!this._mapPane) return new L.Point(0, 0);
        try {
          return origGetMapPanePos.call(this);
        } catch {
          return new L.Point(0, 0);
        }
      };
    }
  }
}

class FallbackGridLayer extends L.GridLayer {
  createTile(): HTMLElement {
    const tile = document.createElement('canvas');
    const size = this.getTileSize();
    tile.width = size.x;
    tile.height = size.y;
    const ctx = tile.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#e8edf3';
      ctx.fillRect(0, 0, size.x, size.y);
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
      ctx.lineWidth = 1;
      ctx.strokeRect(0, 0, size.x, size.y);
    }
    return tile;
  }
}

function buildTopDownVehicleSvg(
  bodyType: VehicleBodyType,
  accentHex: string,
  statusColor: string,
  headingDeg: number
): string {
  if (bodyType === 'semi-reefer') {
    return `
      <svg width="26" height="26" viewBox="0 0 32 32" style="transform:rotate(${headingDeg}deg);transition:transform 250ms ease;" aria-hidden="true">
        <rect x="8.5" y="10.5" width="15" height="18" rx="2.2" fill="${accentHex}" stroke="#ffffff" stroke-width="1"/>
        <line x1="12" y1="13" x2="12" y2="26" stroke="#ffffff" stroke-width="1" stroke-opacity="0.5"/>
        <line x1="16" y1="13" x2="16" y2="26" stroke="#ffffff" stroke-width="1" stroke-opacity="0.5"/>
        <line x1="20" y1="13" x2="20" y2="26" stroke="#ffffff" stroke-width="1" stroke-opacity="0.5"/>
        <path d="M10 10.5 L11 4.5 C11.3 3.4 12.2 2.8 13.5 2.8 L18.5 2.8 C19.8 2.8 20.7 3.4 21 4.5 L22 10.5 Z" fill="#0f172a"/>
        <path d="M11.8 8.2 L12.4 5.2 L19.6 5.2 L20.2 8.2 Z" fill="#bfdbfe"/>
        <circle cx="12.5" cy="3.5" r="1" fill="#fef08a"/>
        <circle cx="19.5" cy="3.5" r="1" fill="#fef08a"/>
      </svg>
    `;
  }

  if (bodyType === 'sprinter-van') {
    return `
      <svg width="24" height="24" viewBox="0 0 32 32" style="transform:rotate(${headingDeg}deg);transition:transform 250ms ease;" aria-hidden="true">
        <path d="M10 9 C10 5 12 3 16 3 C20 3 22 5 22 9 L22 25 C22 26.8 20.8 28 19 28 L13 28 C11.2 28 10 26.8 10 25 Z" fill="${accentHex}" stroke="#ffffff" stroke-width="1"/>
        <path d="M11.6 9.5 C12 6.8 13.5 5.6 16 5.6 C18.5 5.6 20 6.8 20.4 9.5 Z" fill="#e0f2fe"/>
        <rect x="13" y="13.5" width="6" height="9" rx="1.5" fill="#ffffff" fill-opacity="0.3"/>
        <circle cx="12.2" cy="4.2" r="0.9" fill="#fef08a"/>
        <circle cx="19.8" cy="4.2" r="0.9" fill="#fef08a"/>
      </svg>
    `;
  }

  if (bodyType === 'cryo-carrier') {
    return `
      <svg width="25" height="25" viewBox="0 0 32 32" style="transform:rotate(${headingDeg}deg);transition:transform 250ms ease;" aria-hidden="true">
        <rect x="8.5" y="10" width="15" height="17" rx="3" fill="${accentHex}" stroke="#ffffff" stroke-width="1"/>
        <circle cx="16" cy="18.5" r="4.2" fill="#ffffff" fill-opacity="0.32" stroke="#ffffff" stroke-width="1"/>
        <path d="M10.5 10 L11.4 4.8 C11.7 3.8 12.6 3.2 13.8 3.2 L18.2 3.2 C19.4 3.2 20.3 3.8 20.6 4.8 L21.5 10 Z" fill="${statusColor}"/>
        <path d="M12.2 8.2 L12.7 5.5 L19.3 5.5 L19.8 8.2 Z" fill="#e0f2fe"/>
      </svg>
    `;
  }

  // box-truck
  return `
    <svg width="25" height="25" viewBox="0 0 32 32" style="transform:rotate(${headingDeg}deg);transition:transform 250ms ease;" aria-hidden="true">
      <rect x="9" y="10.5" width="14" height="16.5" rx="1.8" fill="${accentHex}" stroke="#ffffff" stroke-width="1"/>
      <rect x="11.5" y="13" width="9" height="11" rx="1" fill="#ffffff" fill-opacity="0.25"/>
      <path d="M10.2 10.5 L11.2 4.8 C11.5 3.8 12.4 3.2 13.6 3.2 L18.4 3.2 C19.6 3.2 20.5 3.8 20.8 4.8 L21.8 10.5 Z" fill="#1e293b"/>
      <path d="M12 8.4 L12.5 5.4 L19.5 5.4 L20 8.4 Z" fill="#e0f2fe"/>
    </svg>
  `;
}

/**
 * Renders distinct vehicle silhouettes and cargo item identification pills on the map.
 */
function escapeHtml(raw: string | null | undefined): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function createVehicleMarkerIcon(
  deviceId: string,
  vehicleName: string,
  cargoType: string,
  tempC: number | null,
  status: string,
  connectivity: string,
  headingDeg: number,
  selected: boolean
): L.DivIcon {
  const profile = getVehicleCargoProfile(vehicleName, cargoType);
  const statusColor =
    connectivity === 'OFFLINE'
      ? '#64748b'
      : status === 'EXCURSION'
        ? '#e11d48'
        : status === 'WARNING'
          ? '#d97706'
          : '#059669';

  const halo = selected
    ? 'box-shadow: 0 0 0 5px rgba(37, 99, 235, 0.28), 0 4px 12px rgba(15, 23, 42, 0.28);'
    : 'box-shadow: 0 2px 8px rgba(15, 23, 42, 0.22);';

  const tempLabel =
    tempC !== null && tempC !== undefined && !isNaN(tempC)
      ? ` · ${tempC.toFixed(1)}°C`
      : '';
  const svgHtml = buildTopDownVehicleSvg(
    profile.bodyType,
    profile.accentHex,
    statusColor,
    headingDeg
  );

  const isReal = !deviceId.startsWith('SIM-');
  const realTag = isReal && connectivity === 'ONLINE' ? '<span style="background:#0284c7;color:#fff;padding:0.5px 3.5px;border-radius:2px;font-size:8px;font-weight:bold;margin-right:2px;">LIVE</span>' : '';

  return L.divIcon({
    className: 'custom-vehicle-marker',
    iconSize: [120, 56],
    iconAnchor: [60, 22],
    html: `
      <div style="display:flex;flex-direction:column;align-items:center;pointer-events:auto;">
        <div style="width:38px;height:38px;border-radius:9999px;background:#ffffff;border:3px solid ${statusColor};display:flex;align-items:center;justify-content:center;${halo}">
          ${svgHtml}
        </div>
        <span style="margin-top:2px;display:inline-flex;align-items:center;gap:4px;padding:1.5px 6px;border-radius:4px;background:rgba(255,255,255,0.96);border:1px solid ${statusColor};color:#0f172a;font-family:IBM Plex Mono,monospace;font-size:9px;font-weight:700;white-space:nowrap;box-shadow:0 2px 6px rgba(15,23,42,0.18);">
          <span style="width:6px;height:6px;border-radius:9999px;background:${profile.accentHex};display:inline-block;"></span>
          ${realTag}${escapeHtml(deviceId)} · ${escapeHtml(profile.cargoShortLabel)}${tempLabel}
        </span>
      </div>
    `,
  });
}

function computeBearingDeg(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = Math.PI / 180;
  const phi1 = lat1 * toRad;
  const phi2 = lat2 * toRad;
  const dLam = (lng2 - lng1) * toRad;
  const y = Math.sin(dLam) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLam);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function approxMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = (lat2 - lat1) * 111139;
  const dLng = (lng2 - lng1) * 111139 * Math.cos(((lat1 + lat2) / 2) * (Math.PI / 180));
  return Math.hypot(dLat, dLng);
}

const roadSegCache = new Map<string, [number, number][]>();

async function fetchRoadCurveSegment(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): Promise<[number, number][]> {
  const key = `${lat1.toFixed(4)},${lng1.toFixed(4)}->${lat2.toFixed(4)},${lng2.toFixed(4)}`;
  const cached = roadSegCache.get(key);
  if (cached) return cached;
  const fallback: [number, number][] = [
    [lat1, lng1],
    [lat2, lng2],
  ];
  if (approxMeters(lat1, lng1, lat2, lng2) < 25) return fallback;
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), 2200);
  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${lng1.toFixed(6)},${lat1.toFixed(6)};${lng2.toFixed(6)},${lat2.toFixed(6)}?overview=full&geometries=geojson`;
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return fallback;
    const data = await res.json();
    const coords = data?.routes?.[0]?.geometry?.coordinates;
    if (Array.isArray(coords) && coords.length >= 2) {
      const pts: [number, number][] = coords.map((c: [number, number]) => [Number(c[1]), Number(c[0])]);
      if (roadSegCache.size > 200) roadSegCache.clear();
      roadSegCache.set(key, pts);
      return pts;
    }
  } catch {
    // Offline fallback
  } finally {
    window.clearTimeout(timer);
  }
  return fallback;
}

export const LiveFleetMap: React.FC<LiveFleetMapProps> = (props) => {
  const { googleMapsApiKey, authFailed } = useMapsConfig();
  const [preferLeaflet, setPreferLeaflet] = useState(false);
  const [googleUnavailable, setGoogleUnavailable] = useState(false);

  const useGoogleEngine =
    Boolean(googleMapsApiKey) && !authFailed && !googleUnavailable && !preferLeaflet;

  if (useGoogleEngine) {
    return (
      <GoogleFleetMap
        apiKey={googleMapsApiKey}
        mode={props.mode}
        fleetRows={props.fleetRows}
        selectedDeviceId={props.selectedDeviceId}
        onSelectDevice={props.onSelectDevice}
        liveHistory={props.liveHistory}
        geofences={props.geofences}
        tripWaypoints={props.tripWaypoints}
        tripHalts={props.tripHalts}
        dailyLegs={props.dailyLegs}
        replayIndex={props.replayIndex}
        heightClass={props.heightClass}
        focusedVehicleName={props.focusedVehicleName}
        focusedCargoType={props.focusedCargoType}
        focusedLabel={props.focusedLabel}
        focusedConnectivity={props.focusedConnectivity}
        initialStreetView={props.preferStreetView}
        onUnavailable={() => setGoogleUnavailable(true)}
        onSwitchEngine={() => setPreferLeaflet(true)}
        onOpen3DView={props.onOpen3DView}
        onStreetViewChange={props.onStreetViewChange}
      />
    );
  }

  return (
    <LeafletFleetMapInner
      {...props}
      canUseGoogle={Boolean(googleMapsApiKey) && !authFailed && !googleUnavailable}
      onSwitchToGoogle={() => setPreferLeaflet(false)}
    />
  );
};

interface LeafletFleetMapInnerProps extends LiveFleetMapProps {
  canUseGoogle: boolean;
  onSwitchToGoogle: () => void;
}

const LeafletFleetMapInner: React.FC<LeafletFleetMapInnerProps> = ({
  mode,
  fleetRows = [],
  selectedDeviceId,
  onSelectDevice,
  liveHistory = [],
  geofences = [],
  tripWaypoints = [],
  tripHalts = [],
  dailyLegs = [],
  replayIndex = 0,
  isPlaying = false,
  heightClass = 'h-[360px]',
  focusedVehicleName = 'Refrigerated Carrier',
  focusedCargoType = 'Cold Cargo',
  focusedLabel = 'UNIT',
  focusedConnectivity,
  focusedTargetMin = 2.0,
  focusedTargetMax = 8.0,
  preferStreetView = false,
  onOpen3DView,
  canUseGoogle,
  onSwitchToGoogle,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const tileLayerRef = useRef<L.TileLayer | null>(null);
  const markersRef = useRef<Map<string, L.Marker>>(new Map());
  const markerAnimRef = useRef<Map<string, number>>(new Map());
  const lastPosRef = useRef<Map<string, [number, number]>>(new Map());
  const overlayLayerRef = useRef<L.LayerGroup | null>(null);
  const hasCenteredRef = useRef(false);
  const hasFittedTripRef = useRef<string>('');
  const tripPrevPosRef = useRef<[number, number] | null>(null);
  const tripAnimRafRef = useRef<number | null>(null);
  const [mapStyle, setMapStyle] = useState<MapStyleMode>('street');
  const [followTrip, setFollowTrip] = useState(false);

  useEffect(() => {
    if (mode === 'trip' && isPlaying) {
      setFollowTrip(true);
    }
  }, [mode, isPlaying]);

  const handleZoomIn = () => {
    mapRef.current?.zoomIn();
  };

  const handleZoomOut = () => {
    mapRef.current?.zoomOut();
  };

  const handleRegionalZoomOut = () => {
    setFollowTrip(false);
    const map = mapRef.current;
    if (!map) return;
    // Set regional corridor zoom (zoom 10) centered on Sangareddy & Hyderabad Western Logistics Corridor
    map.setView([17.58, 78.18], 10, { animate: true });
  };

  const handleFitRoute = () => {
    setFollowTrip(false);
    const map = mapRef.current;
    if (!map) return;
    if (mode === 'trip' && tripWaypoints.length > 0) {
      const allCoords = tripWaypoints.map((w) => [w.lat, w.lng] as [number, number]);
      const bounds = L.latLngBounds(allCoords);
      map.fitBounds(bounds, { padding: [55, 55], maxZoom: 14 });
    } else if (fleetRows.length > 0) {
      const validCoords = fleetRows
        .filter((r) => r.lat != null && r.lng != null && !isNaN(Number(r.lat)) && !isNaN(Number(r.lng)))
        .map((r) => [Number(r.lat), Number(r.lng)] as [number, number]);
      if (validCoords.length > 0) {
        const bounds = L.latLngBounds(validCoords);
        map.fitBounds(bounds, { padding: [55, 55], maxZoom: 11 });
      }
    }
  };

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: [17.4483, 78.415],
      zoom: 12,
      zoomControl: false,
      attributionControl: true,
    });

    new FallbackGridLayer({ zIndex: 1 }).addTo(map);

    const tile = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
      {
        maxZoom: 19,
        attribution: 'Tiles &copy; Esri - Street Map',
        zIndex: 2,
      }
    ).addTo(map);
    tileLayerRef.current = tile;

    const overlayGroup = L.layerGroup().addTo(map);
    overlayLayerRef.current = overlayGroup;
    mapRef.current = map;

    const ro = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          try {
            map.invalidateSize({ animate: false });
          } catch {}
        })
      : null;
    if (ro && containerRef.current) ro.observe(containerRef.current);

    return () => {
      ro?.disconnect();
      if (tripAnimRafRef.current) window.cancelAnimationFrame(tripAnimRafRef.current);
      try {
        map.stop();
        map.off();
        markersRef.current.forEach((marker) => {
          marker.off();
          try {
            map.removeLayer(marker);
          } catch {}
        });
        markersRef.current.clear();
        overlayLayerRef.current?.clearLayers();
        map.remove();
      } catch {}
      mapRef.current = null;
      tileLayerRef.current = null;
      overlayLayerRef.current = null;
      hasCenteredRef.current = false;
      hasFittedTripRef.current = '';
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (tileLayerRef.current) {
      map.removeLayer(tileLayerRef.current);
      tileLayerRef.current = null;
    }

    let url =
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}';
    let attribution = 'Tiles &copy; Esri - Street Map';

    if (mapStyle === 'satellite') {
      url =
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
      attribution = 'Imagery &copy; Esri';
    } else if (mapStyle === 'osm') {
      url = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
      attribution = '&copy; OpenStreetMap contributors';
    }

    tileLayerRef.current = L.tileLayer(url, {
      maxZoom: 19,
      attribution,
      zIndex: 2,
    }).addTo(map);
  }, [mapStyle]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (mode === 'trip') {
      for (const m of markersRef.current.values()) {
        map.removeLayer(m);
      }
      markersRef.current.clear();
      return;
    }

    const activeRows =
      mode === 'live' && selectedDeviceId
        ? fleetRows.filter((r) => r.device_id === selectedDeviceId)
        : fleetRows;

    const seenIds = new Set<string>();
    for (const row of activeRows) {
      if (row.lat == null || row.lng == null) continue;
      const latNum = Number(row.lat);
      const lngNum = Number(row.lng);
      if (!Number.isFinite(latNum) || !Number.isFinite(lngNum)) continue;
      seenIds.add(row.device_id);
      const isSelected = row.device_id === selectedDeviceId;
      const existing = markersRef.current.get(row.device_id);
      const profile = getVehicleCargoProfile(row.vehicle_name, row.cargo_type);
      const icon = createVehicleMarkerIcon(
        row.device_id,
        row.vehicle_name,
        row.cargo_type,
        row.current_temp_c,
        row.status,
        row.connectivity,
        row.heading_deg,
        isSelected
      );

      const imeiLabel = row.imei ? `IMEI: ${escapeHtml(row.imei)}` : '';
      const accLabel =
        row.location_accuracy_m != null
          ? `GPS Acc: ±${Number(row.location_accuracy_m).toFixed(1)}m`
          : '';
      const hwMetaLine = [imeiLabel, accLabel].filter(Boolean).join(' · ');
      const isLiveHw = !row.device_id.startsWith('SIM-') && row.connectivity === 'ONLINE';
      const popupHtml = `
        <div style="font-family:DM Sans,sans-serif;min-width:215px;font-size:12px;">
          <div style="font-weight:700;color:#0f172a;display:flex;align-items:center;justify-content:space-between;">
            <span>${escapeHtml(row.device_id)} · ${escapeHtml(row.vehicle_name)}</span>
            ${isLiveHw ? '<span style="background:#0284c7;color:#fff;padding:2px 5px;border-radius:3px;font-size:9px;font-weight:700;">LIVE HARDWARE</span>' : ''}
          </div>
          <div style="margin-top:3px;font-size:11px;font-weight:600;color:${profile.accentHex};">
            ${escapeHtml(profile.vehicleClassLabel)} · ${escapeHtml(row.cargo_type)}
          </div>
          <div style="margin-top:4px;color:#475569;font-size:11px;">${escapeHtml(row.address || 'Awaiting GPS Fix')}</div>
          ${hwMetaLine ? `<div style="margin-top:3px;color:#0284c7;font-size:10px;font-family:IBM Plex Mono,monospace;">${hwMetaLine}</div>` : ''}
          <div style="margin-top:6px;display:flex;justify-content:space-between;font-family:IBM Plex Mono,monospace;">
            <span>Temp: ${row.current_temp_c !== null && row.current_temp_c !== undefined ? `<strong style="color:${row.status === 'EXCURSION' ? '#e11d48' : '#1d4ed8'}">${row.current_temp_c.toFixed(2)}°C</strong>` : '<strong style="color:#d97706">--.-°C (Probe Standby)</strong>'}</span>
            <span>${(row.speed_kmh ?? 0).toFixed(0)} km/h</span>
          </div>
          <div style="margin-top:4px;font-size:10px;color:#64748b;font-family:IBM Plex Mono,monospace;">
            Heading ${row.heading_deg}° · Door ${row.security} · 4G: ${row.network_rssi_dbm} dBm
          </div>
        </div>
      `;

      if (existing) {
        existing.setIcon(icon);
        existing.setPopupContent(popupHtml);
        const prevPos = lastPosRef.current.get(row.device_id);
        const distM = prevPos ? approxMeters(prevPos[0], prevPos[1], latNum, lngNum) : 0;
        if (prevPos && distM > 5 && distM < 15000) {
          const prevRaf = markerAnimRef.current.get(row.device_id);
          if (prevRaf) window.cancelAnimationFrame(prevRaf);
          const startLat = prevPos[0];
          const startLng = prevPos[1];
          lastPosRef.current.set(row.device_id, [latNum, lngNum]);

          fetchRoadCurveSegment(startLat, startLng, latNum, lngNum).then((pathPts) => {
            if (markersRef.current.get(row.device_id) !== existing) return;
            const durationMs = 2400;
            const tStart = performance.now();
            const segCount = Math.max(1, pathPts.length - 1);

            const stepAnim = (now: number) => {
              const p = Math.min(1, (now - tStart) / durationMs);
              const scaled = p * segCount;
              const idx = Math.min(segCount - 1, Math.floor(scaled));
              const localT = scaled - idx;
              const a = pathPts[idx];
              const b = pathPts[idx + 1];
              const curLat = a[0] + (b[0] - a[0]) * localT;
              const curLng = a[1] + (b[1] - a[1]) * localT;
              existing.setLatLng([curLat, curLng]);
              const el = existing.getElement();
              const svgEl = el?.querySelector('svg');
              if (svgEl && approxMeters(a[0], a[1], b[0], b[1]) > 0.5) {
                const brg = computeBearingDeg(a[0], a[1], b[0], b[1]);
                svgEl.style.transform = `rotate(${brg}deg)`;
              }
              if (p < 1) {
                markerAnimRef.current.set(row.device_id, window.requestAnimationFrame(stepAnim));
              } else {
                markerAnimRef.current.delete(row.device_id);
              }
            };
            markerAnimRef.current.set(row.device_id, window.requestAnimationFrame(stepAnim));
          });
        } else {
          lastPosRef.current.set(row.device_id, [latNum, lngNum]);
          existing.setLatLng([latNum, lngNum]);
        }
      } else {
        lastPosRef.current.set(row.device_id, [latNum, lngNum]);
        const marker = L.marker([latNum, lngNum], { icon })
          .addTo(map)
          .bindPopup(popupHtml);
        marker.on('click', () => {
          onSelectDevice?.(row.device_id);
        });
        markersRef.current.set(row.device_id, marker);
      }
    }

    for (const [id, marker] of markersRef.current.entries()) {
      if (!seenIds.has(id)) {
        map.removeLayer(marker);
        markersRef.current.delete(id);
      }
    }

    if (mode === 'live' && activeRows.length === 1 && activeRows[0].lat != null && activeRows[0].lng != null) {
      if ((map as any)._loaded) {
        map.panTo([activeRows[0].lat, activeRows[0].lng], { animate: false });
      }
    } else if (!hasCenteredRef.current && activeRows.length > 0) {
      const validCoords = activeRows
        .filter((r) => r.lat != null && r.lng != null && !isNaN(Number(r.lat)) && !isNaN(Number(r.lng)))
        .map((r) => [Number(r.lat), Number(r.lng)] as [number, number]);
      if (validCoords.length > 0) {
        const bounds = L.latLngBounds(validCoords);
        map.fitBounds(bounds, { padding: [55, 55], maxZoom: 11 });
      }
      hasCenteredRef.current = true;
    }
  }, [fleetRows, mode, selectedDeviceId, onSelectDevice]);

  useEffect(() => {
    const map = mapRef.current;
    const group = overlayLayerRef.current;
    if (!map || !group) return;
    group.clearLayers();

    for (const gf of geofences) {
      if (!gf.enabled) continue;
      if (gf.geometry.type === 'CIRCLE' && gf.geometry.center && gf.geometry.radius_m) {
        L.circle([gf.geometry.center.lat, gf.geometry.center.lng], {
          radius: gf.geometry.radius_m,
          color: '#0284c7',
          weight: 2,
          fillColor: '#0284c7',
          fillOpacity: 0.1,
          dashArray: '5 5',
        })
          .bindTooltip(gf.name)
          .addTo(group);
      } else if (gf.geometry.type === 'POLYGON' && gf.geometry.coordinates) {
        L.polygon(gf.geometry.coordinates, {
          color: '#7c3aed',
          weight: 2,
          fillColor: '#7c3aed',
          fillOpacity: 0.12,
        })
          .bindTooltip(gf.name)
          .addTo(group);
      }
    }

    if (mode !== 'trip' && liveHistory.length > 1) {
      const coords = liveHistory
        .slice(-25)
        .filter((p) => p.lat != null && p.lng != null && !isNaN(Number(p.lat)) && !isNaN(Number(p.lng)))
        .map((p) => [Number(p.lat), Number(p.lng)] as [number, number]);
      if (coords.length > 1) {
        L.polyline(coords, {
          color: '#2563eb',
          weight: 4,
          opacity: 0.85,
        }).addTo(group);
      }
    }

    // Daily Cumulative Multi-Trip Route with Gap Connectors (for Live Tracking)
    if (mode !== 'trip' && dailyLegs && dailyLegs.length > 0) {
      const LEG_COLORS = ['#1d4ed8', '#059669', '#7c3aed', '#d97706', '#0891b2'];
      for (let i = 0; i < dailyLegs.length; i++) {
        const leg = dailyLegs[i];
        if (!leg.waypoints || leg.waypoints.length === 0) continue;
        const coords = leg.waypoints.map((w) => [w.lat, w.lng] as [number, number]);
        const legColor = LEG_COLORS[i % LEG_COLORS.length];

        // Layer 1: White casing
        L.polyline(coords, {
          color: '#ffffff',
          weight: 7,
          opacity: 0.95,
          lineCap: 'round',
          lineJoin: 'round',
        }).addTo(group);

        // Layer 2: Colored leg route
        L.polyline(coords, {
          color: legColor,
          weight: 4.5,
          opacity: 0.95,
          lineCap: 'round',
          lineJoin: 'round',
        })
          .bindTooltip(`Leg ${i + 1}: ${leg.origin} → ${leg.destination} (${leg.total_distance_km} km)`)
          .addTo(group);

        // Leg Start and End dots
        const legStart = leg.waypoints[0];
        const legEnd = leg.waypoints[leg.waypoints.length - 1];
        L.circleMarker([legStart.lat, legStart.lng], {
          radius: 5,
          color: '#ffffff',
          fillColor: legColor,
          fillOpacity: 1,
          weight: 2,
        })
          .bindTooltip(`Leg ${i + 1} Start: ${leg.origin}`)
          .addTo(group);

        L.circleMarker([legEnd.lat, legEnd.lng], {
          radius: 5,
          color: '#ffffff',
          fillColor: '#dc2626',
          fillOpacity: 1,
          weight: 2,
        })
          .bindTooltip(`Leg ${i + 1} End: ${leg.destination}`)
          .addTo(group);

        // If gap between this leg and next leg exists (> 60 meters), draw dashed connector line
        if (i < dailyLegs.length - 1) {
          const nextLeg = dailyLegs[i + 1];
          if (nextLeg.waypoints && nextLeg.waypoints.length > 0) {
            const nextStart = nextLeg.waypoints[0];
            const distM = Math.hypot(nextStart.lat - legEnd.lat, nextStart.lng - legEnd.lng) * 111000;
            if (distM > 60) {
              L.polyline([[legEnd.lat, legEnd.lng], [nextStart.lat, nextStart.lng]], {
                color: '#64748b',
                weight: 3,
                dashArray: '6, 8',
                opacity: 0.85,
              })
                .bindTooltip(`Transit Gap: ${leg.destination} → ${nextLeg.origin}`)
                .addTo(group);
            }
          }
        }
      }

      // Check gap between last leg end and current vehicle location:
      const lastLeg = dailyLegs[dailyLegs.length - 1];
      if (lastLeg.waypoints && lastLeg.waypoints.length > 0 && selectedDeviceId) {
        const selRow = fleetRows.find((r) => r.device_id === selectedDeviceId);
        if (selRow && selRow.lat != null && selRow.lng != null) {
          const lastPoint = lastLeg.waypoints[lastLeg.waypoints.length - 1];
          const distM = Math.hypot(selRow.lat - lastPoint.lat, selRow.lng - lastPoint.lng) * 111000;
          if (distM > 80) {
            L.polyline([[lastPoint.lat, lastPoint.lng], [selRow.lat, selRow.lng]], {
              color: '#94a3b8',
              weight: 2.5,
              dashArray: '4, 6',
              opacity: 0.75,
            })
              .bindTooltip(`Transit Gap to Current Location: ${selRow.address}`)
              .addTo(group);
          }
        }
      }
    }

    if (mode === 'trip' && tripWaypoints.length > 0) {
      const allCoords = tripWaypoints.map((w) => [w.lat, w.lng] as [number, number]);
      // Base / Planned full route: White casing + Dark Blue line
      L.polyline(allCoords, {
        color: '#ffffff',
        weight: 6.5,
        opacity: 0.9,
        lineCap: 'round',
        lineJoin: 'round',
      }).addTo(group);
      L.polyline(allCoords, {
        color: '#1e3a8a',
        weight: 4,
        opacity: 0.92,
        lineCap: 'round',
        lineJoin: 'round',
      }).addTo(group);

      const safeIdx = Math.min(tripWaypoints.length - 1, Math.max(0, replayIndex));
      const traveled = allCoords.slice(0, safeIdx + 1);
      if (traveled.length > 1) {
        // Layer 1: Underlay white casing border (7px) for high-contrast on any terrain
        L.polyline(traveled, {
          color: '#ffffff',
          weight: 7,
          opacity: 0.95,
          lineCap: 'round',
          lineJoin: 'round',
        }).addTo(group);

        // Layer 2: Traveled / Replay path in High-visibility Deep Royal Blue (#1d4ed8, 5px, solid)
        L.polyline(traveled, {
          color: '#1d4ed8',
          weight: 5,
          opacity: 1.0,
          lineCap: 'round',
          lineJoin: 'round',
        }).addTo(group);
      }

      const origin = tripWaypoints[0];
      const dest = tripWaypoints[tripWaypoints.length - 1];

      // Origin Pin (Point A - Green circle with white "A")
      L.marker([origin.lat, origin.lng], {
        icon: L.divIcon({
          className: 'trip-pin-marker',
          html: `<div style="background:#15803d;color:#ffffff;font-size:11px;font-weight:bold;width:22px;height:22px;border-radius:50%;display:flex;align-items:center;justify-content:center;border:2px solid #ffffff;box-shadow:0 2px 5px rgba(0,0,0,0.3);">A</div>`,
          iconSize: [22, 22],
          iconAnchor: [11, 11],
        }),
      })
        .bindTooltip(`Trip Origin (Start Point A)`)
        .addTo(group);

      // Destination Pin (Point B - Red circle with white "B")
      L.marker([dest.lat, dest.lng], {
        icon: L.divIcon({
          className: 'trip-pin-marker',
          html: `<div style="background:#dc2626;color:#ffffff;font-size:11px;font-weight:bold;width:22px;height:22px;border-radius:50%;display:flex;align-items:center;justify-content:center;border:2px solid #ffffff;box-shadow:0 2px 5px rgba(0,0,0,0.3);">B</div>`,
          iconSize: [22, 22],
          iconAnchor: [11, 11],
        }),
      })
        .bindTooltip(`Destination (Arrival Point B)`)
        .addTo(group);

      const currentWp = tripWaypoints[safeIdx];
      const wpTemp =
        currentWp.cargo_temp_c !== null &&
        currentWp.cargo_temp_c !== undefined &&
        !isNaN(Number(currentWp.cargo_temp_c))
          ? Number(currentWp.cargo_temp_c)
          : null;
      const margin = Math.max(0.5, (focusedTargetMax - focusedTargetMin) * 0.15);
      const wpStatus =
        wpTemp !== null
          ? wpTemp < focusedTargetMin || wpTemp > focusedTargetMax
            ? 'EXCURSION'
            : wpTemp <= focusedTargetMin + margin || wpTemp >= focusedTargetMax - margin
              ? 'WARNING'
              : 'OPTIMAL'
          : 'OPTIMAL';

      const tripConnectivity = focusedConnectivity === 'ONLINE' ? 'ONLINE' : 'OFFLINE';
      const prevTripWp = safeIdx > 0 ? tripWaypoints[safeIdx - 1] : null;
      const tripHeading =
        prevTripWp && approxMeters(prevTripWp.lat, prevTripWp.lng, currentWp.lat, currentWp.lng) > 2
          ? computeBearingDeg(prevTripWp.lat, prevTripWp.lng, currentWp.lat, currentWp.lng)
          : currentWp.heading_deg;
      const startPos = tripPrevPosRef.current ?? [currentWp.lat, currentWp.lng];
      const tripMarker = L.marker(startPos, {
        icon: createVehicleMarkerIcon(
          focusedLabel,
          focusedVehicleName,
          focusedCargoType,
          wpTemp,
          wpStatus,
          tripConnectivity,
          tripHeading,
          true
        ),
      }).addTo(group);

      if (tripAnimRafRef.current) window.cancelAnimationFrame(tripAnimRafRef.current);
      const hopDist = approxMeters(startPos[0], startPos[1], currentWp.lat, currentWp.lng);
      if (hopDist > 1 && hopDist < 3000) {
        const t0 = performance.now();
        const dur = isPlaying ? 180 : 280;
        const animStep = (now: number) => {
          const p = Math.min(1, (now - t0) / dur);
          const curLat = startPos[0] + (currentWp.lat - startPos[0]) * p;
          const curLng = startPos[1] + (currentWp.lng - startPos[1]) * p;
          tripMarker.setLatLng([curLat, curLng]);
          tripPrevPosRef.current = [curLat, curLng];
          if (p < 1) {
            tripAnimRafRef.current = window.requestAnimationFrame(animStep);
          } else {
            tripAnimRafRef.current = null;
          }
        };
        tripAnimRafRef.current = window.requestAnimationFrame(animStep);
      } else {
        tripPrevPosRef.current = [currentWp.lat, currentWp.lng];
      }

      if (followTrip && (map as any)._loaded) {
        if (map.getZoom() < 15) {
          map.setView([currentWp.lat, currentWp.lng], 16, { animate: true });
        } else {
          map.panTo([currentWp.lat, currentWp.lng], { animate: true, duration: 0.35 });
        }
      }

      for (const h of tripHalts) {
        L.circleMarker([h.lat, h.lng], {
          radius: 7,
          color: '#ffffff',
          fillColor: '#f59e0b',
          fillOpacity: 0.95,
          weight: 2,
        })
          .bindTooltip(`Halt: ${h.location_name} (${h.duration_minutes}m)`)
          .addTo(group);
      }

      const tripKey = `${tripWaypoints.length}_${tripWaypoints[0]?.lat}_${tripWaypoints[tripWaypoints.length - 1]?.lat}`;
      if (hasFittedTripRef.current !== tripKey) {
        const bounds = L.latLngBounds(allCoords);
        map.fitBounds(bounds, { padding: [55, 55], maxZoom: 11 });
        hasFittedTripRef.current = tripKey;
      }
    }
  }, [
    mode,
    geofences,
    liveHistory,
    tripWaypoints,
    tripHalts,
    dailyLegs,
    replayIndex,
    focusedLabel,
    focusedVehicleName,
    focusedCargoType,
    focusedConnectivity,
    followTrip,
    isPlaying,
  ]);

  return (
    <div className={`relative isolate z-0 w-full overflow-hidden rounded-xl border border-slate-300 ${heightClass}`}>
      <div ref={containerRef} className="h-full w-full" />

      <div className="absolute left-2.5 right-2.5 top-2.5 z-[500] flex flex-wrap items-center justify-end gap-1.5">
        {mode === 'trip' && (
          <button
            type="button"
            onClick={() => setFollowTrip((v) => !v)}
            title="Auto-zoom & follow vehicle while travelling"
            className={`flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-semibold shadow-md backdrop-blur cursor-pointer ${
              followTrip
                ? 'border-blue-600 bg-blue-600 text-white'
                : 'border-slate-300 bg-white/95 text-slate-700 hover:bg-slate-100'
            }`}
          >
            <Navigation className="h-3 w-3" />
            <span>{followTrip ? 'Following' : 'Follow'}</span>
          </button>
        )}
        {/* Quick Zoom & Corridor Controls */}
        <div className="flex items-center rounded-lg border border-slate-300 bg-white/95 p-0.5 text-[11px] font-semibold text-slate-700 shadow-md backdrop-blur">
          <button
            type="button"
            onClick={handleZoomIn}
            title="Zoom In (+)"
            className="flex items-center gap-0.5 rounded-md px-2 py-1 text-slate-700 hover:bg-slate-100 cursor-pointer"
          >
            <ZoomIn className="h-3 w-3" />
            <span>In</span>
          </button>
          <button
            type="button"
            onClick={handleZoomOut}
            title="Zoom Out (-)"
            className="flex items-center gap-0.5 rounded-md px-2 py-1 text-slate-700 hover:bg-slate-100 cursor-pointer"
          >
            <ZoomOut className="h-3 w-3" />
            <span>Out</span>
          </button>
          <div className="mx-1 h-3.5 w-[1px] bg-slate-200" />
          <button
            type="button"
            onClick={handleRegionalZoomOut}
            title="Regional Corridor Overview (Zoom Out to show Sangareddy to Hyderabad)"
            className="flex items-center gap-1 rounded-md px-2 py-1 text-blue-700 hover:bg-blue-50 font-bold cursor-pointer whitespace-nowrap"
          >
            <Maximize2 className="h-3 w-3" />
            <span>Regional View</span>
          </button>
          <button
            type="button"
            onClick={handleFitRoute}
            title="Fit Route Waypoints"
            className="rounded-md px-2 py-1 text-slate-600 hover:bg-slate-100 cursor-pointer whitespace-nowrap"
          >
            Fit Route
          </button>
        </div>

        {/* Map Layer Style */}
        <div
          role="group"
          aria-label="Map layer style"
          className="flex items-center rounded-lg border border-slate-300 bg-white/95 p-0.5 text-[11px] font-semibold text-slate-700 shadow-md backdrop-blur"
        >
          {(
            [
              ['street', 'Map'],
              ['satellite', 'Satellite'],
              ['osm', 'Street OSM'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setMapStyle(id)}
              className={`rounded-md px-2 py-1 transition-colors cursor-pointer ${
                mapStyle === id
                  ? 'bg-blue-600 text-white font-bold'
                  : 'text-slate-700 hover:bg-slate-100'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {canUseGoogle && (
          <button
            type="button"
            onClick={onSwitchToGoogle}
            className="flex items-center gap-1 rounded-lg border border-blue-500 bg-blue-600 px-2.5 py-1 text-[11px] font-semibold text-white shadow-md hover:bg-blue-700 cursor-pointer"
          >
            <Globe className="h-3 w-3" />
            <span>Google Maps</span>
          </button>
        )}

        {onOpen3DView && (
          <button
            type="button"
            onClick={onOpen3DView}
            className="flex items-center gap-1 rounded-lg border border-slate-300 bg-white/95 px-2.5 py-1 text-[11px] font-semibold text-blue-700 shadow-md hover:bg-blue-50 cursor-pointer"
          >
            <Compass className="h-3.5 w-3.5" />
            <span>360° Corridor</span>
          </button>
        )}
      </div>

      {preferStreetView && (
        <div className="pointer-events-auto absolute bottom-3 left-3 right-3 z-[500] flex flex-wrap items-center justify-between gap-2 rounded-lg border border-blue-200 bg-white/95 px-3 py-2 text-xs text-slate-800 shadow-lg">
          <span>
            Interactive 360° Street View requires an active Google Maps API key in this browser session. Launch the interactive 3D Street-Level 360° Corridor view directly:
          </span>
          {onOpen3DView && (
            <button
              type="button"
              onClick={onOpen3DView}
              className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 cursor-pointer shrink-0"
            >
              Launch 3D 360° Street View
            </button>
          )}
        </div>
      )}
    </div>
  );
};
