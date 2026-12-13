/// <reference types="google.maps" />
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  APIProvider,
  APILoadingStatus,
  AdvancedMarker,
  InfoWindow,
  Map as GoogleMap,
  useAdvancedMarkerRef,
  useApiLoadingStatus,
  useMap,
  useMapsLibrary,
} from '@vis.gl/react-google-maps';
import {
  Compass,
  Eye,
  Layers,
  Maximize2,
  Navigation,
  RotateCw,
  TrafficCone,
  ZoomIn,
  ZoomOut,
  X,
} from 'lucide-react';
import type {
  DailyTripLeg,
  FleetTableRow,
  GeofenceRecord,
  TelemetryPoint,
  TripHalt,
  TripWaypoint,
} from '../../shared/types';
import { getVehicleCargoProfile, type VehicleBodyType } from '../../utils/vehicleCargo';
import {
  computeCorridorCenter,
  formatCompassDirection,
  HYDERABAD_DEFAULT_CENTER,
  isMapsQuotaError,
  normalizeHeadingDeg,
  resolveStreetViewPosition,
  type StreetViewSyncContext,
} from '../../utils/mapHelpers';

export interface GoogleFleetMapProps {
  apiKey: string;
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
  heightClass?: string;
  focusedVehicleName?: string;
  focusedCargoType?: string;
  focusedLabel?: string;
  focusedConnectivity?: string;
  initialStreetView?: boolean;
  onUnavailable?: () => void;
  onSwitchEngine?: () => void;
  onOpen3DView?: () => void;
  onStreetViewChange?: (ctx: StreetViewSyncContext) => void;
}

type GoogleMapType = 'roadmap' | 'satellite' | 'hybrid' | 'terrain';

function TopDownVehicleIcon({
  bodyType,
  accentHex,
  statusColor,
  headingDeg,
}: {
  bodyType: VehicleBodyType;
  accentHex: string;
  statusColor: string;
  headingDeg: number;
}) {
  const style: React.CSSProperties = {
    transform: `rotate(${headingDeg}deg)`,
    transition: 'transform 250ms ease',
  };

  if (bodyType === 'semi-reefer') {
    return (
      <svg width="24" height="24" viewBox="0 0 32 32" style={style} aria-hidden="true">
        <rect x="8.5" y="10.5" width="15" height="18" rx="2.2" fill={accentHex} stroke="#ffffff" strokeWidth="1" />
        <line x1="12" y1="13" x2="12" y2="26" stroke="#ffffff" strokeWidth="1" strokeOpacity="0.5" />
        <line x1="16" y1="13" x2="16" y2="26" stroke="#ffffff" strokeWidth="1" strokeOpacity="0.5" />
        <line x1="20" y1="13" x2="20" y2="26" stroke="#ffffff" strokeWidth="1" strokeOpacity="0.5" />
        <path d="M10 10.5 L11 4.5 C11.3 3.4 12.2 2.8 13.5 2.8 L18.5 2.8 C19.8 2.8 20.7 3.4 21 4.5 L22 10.5 Z" fill="#0f172a" />
        <path d="M11.8 8.2 L12.4 5.2 L19.6 5.2 L20.2 8.2 Z" fill="#bfdbfe" />
      </svg>
    );
  }

  if (bodyType === 'sprinter-van') {
    return (
      <svg width="22" height="22" viewBox="0 0 32 32" style={style} aria-hidden="true">
        <path d="M10 9 C10 5 12 3 16 3 C20 3 22 5 22 9 L22 25 C22 26.8 20.8 28 19 28 L13 28 C11.2 28 10 26.8 10 25 Z" fill={accentHex} stroke="#ffffff" strokeWidth="1" />
        <path d="M11.6 9.5 C12 6.8 13.5 5.6 16 5.6 C18.5 5.6 20 6.8 20.4 9.5 Z" fill="#e0f2fe" />
      </svg>
    );
  }

  if (bodyType === 'cryo-carrier') {
    return (
      <svg width="23" height="23" viewBox="0 0 32 32" style={style} aria-hidden="true">
        <rect x="8.5" y="10" width="15" height="17" rx="3" fill={accentHex} stroke="#ffffff" strokeWidth="1" />
        <circle cx="16" cy="18.5" r="4.2" fill="#ffffff" fillOpacity="0.32" stroke="#ffffff" strokeWidth="1" />
        <path d="M10.5 10 L11.4 4.8 C11.7 3.8 12.6 3.2 13.8 3.2 L18.2 3.2 C19.4 3.2 20.3 3.8 20.6 4.8 L21.5 10 Z" fill={statusColor} />
      </svg>
    );
  }

  return (
    <svg width="23" height="23" viewBox="0 0 32 32" style={style} aria-hidden="true">
      <rect x="9" y="10.5" width="14" height="16.5" rx="1.8" fill={accentHex} stroke="#ffffff" strokeWidth="1" />
      <rect x="11.5" y="13" width="9" height="11" rx="1" fill="#ffffff" fillOpacity="0.25" />
      <path d="M10.2 10.5 L11.2 4.8 C11.5 3.8 12.4 3.2 13.6 3.2 L18.4 3.2 C19.6 3.2 20.5 3.8 20.8 4.8 L21.8 10.5 Z" fill="#1e293b" />
    </svg>
  );
}

interface VehicleAdvancedPinProps {
  row: FleetTableRow;
  selected: boolean;
  onSelect: (deviceId: string) => void;
  onInspectStreetView: (lat: number, lng: number, headingDeg: number, label: string) => void;
}

const VehicleAdvancedPin: React.FC<VehicleAdvancedPinProps> = ({
  row,
  selected,
  onSelect,
  onInspectStreetView,
}) => {
  const [markerRef, marker] = useAdvancedMarkerRef();
  const [infoOpen, setInfoOpen] = useState(false);

  const profile = getVehicleCargoProfile(row.vehicle_name, row.cargo_type);
  const statusColor =
    row.connectivity === 'OFFLINE'
      ? '#64748b'
      : row.status === 'EXCURSION'
        ? '#e11d48'
        : row.status === 'WARNING'
          ? '#d97706'
          : '#059669';

  const tempLabel =
    row.current_temp_c !== null && row.current_temp_c !== undefined && !isNaN(row.current_temp_c)
      ? ` · ${row.current_temp_c.toFixed(1)}°C`
      : '';

  const isReal = !row.device_id.startsWith('SIM-');
  if (row.lat == null || row.lng == null) return null;
  const latNum = Number(row.lat);
  const lngNum = Number(row.lng);

  return (
    <>
      <AdvancedMarker
        ref={markerRef}
        position={{ lat: latNum, lng: lngNum }}
        zIndex={selected ? 90 : 40}
        onClick={() => {
          onSelect(row.device_id);
          setInfoOpen(true);
        }}
        title={`${row.device_id} · ${row.vehicle_name}`}
      >
        <div className="flex flex-col items-center cursor-pointer select-none">
          <div
            className="flex h-9 w-9 items-center justify-center rounded-full bg-white transition-transform hover:scale-105"
            style={{
              border: `3px solid ${statusColor}`,
              boxShadow: selected
                ? '0 0 0 5px rgba(37, 99, 235, 0.28), 0 4px 12px rgba(15, 23, 42, 0.28)'
                : '0 2px 8px rgba(15, 23, 42, 0.24)',
            }}
          >
            <TopDownVehicleIcon
              bodyType={profile.bodyType}
              accentHex={profile.accentHex}
              statusColor={statusColor}
              headingDeg={row.heading_deg}
            />
          </div>
          <span
            className="mt-0.5 inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[9px] font-bold text-slate-900 whitespace-nowrap"
            style={{
              background: 'rgba(255,255,255,0.96)',
              border: `1px solid ${statusColor}`,
              boxShadow: '0 2px 6px rgba(15,23,42,0.18)',
            }}
          >
            <span
              className="inline-block h-1.5 w-1.5 rounded-full"
              style={{ backgroundColor: profile.accentHex }}
            />
            {isReal && row.connectivity === 'ONLINE' && (
              <span className="rounded bg-sky-600 px-1 py-0 text-[8px] font-bold text-white">
                LIVE
              </span>
            )}
            {row.device_id} · {profile.cargoShortLabel}
            {tempLabel}
          </span>
        </div>
      </AdvancedMarker>

      {infoOpen && marker && (
        <InfoWindow
          anchor={marker}
          maxWidth={270}
          onCloseClick={() => setInfoOpen(false)}
        >
          <div className="font-sans text-xs text-slate-800 space-y-1.5 p-0.5">
            <div className="flex items-center justify-between gap-2 font-bold text-slate-900">
              <span>
                {row.device_id} · {row.vehicle_name}
              </span>
              {isReal && row.connectivity === 'ONLINE' && (
                <span className="rounded bg-sky-600 px-1.5 py-0.5 text-[9px] font-bold text-white">
                  LIVE
                </span>
              )}
            </div>
            <div className="text-[11px] font-semibold" style={{ color: profile.accentHex }}>
              {profile.vehicleClassLabel} · {row.cargo_type}
            </div>
            <div className="text-[11px] text-slate-600">
              {row.address || 'Financial District / Gachibowli, Hyderabad'}
            </div>
            <div className="flex items-center justify-between font-mono text-[11px] pt-0.5">
              <span>
                Temp:{' '}
                <strong className={row.status === 'EXCURSION' ? 'text-rose-600' : 'text-blue-700'}>
                  {row.current_temp_c != null ? `${row.current_temp_c.toFixed(2)}°C` : '--.-°C'}
                </strong>
              </span>
              <span>{(row.speed_kmh ?? 0).toFixed(0)} km/h</span>
            </div>
            <div className="font-mono text-[10px] text-slate-500">
              Heading {Math.round(row.heading_deg)}° · Door {row.security} · 4G: {row.network_rssi_dbm} dBm
            </div>
            <button
              type="button"
              onClick={() => {
                setInfoOpen(false);
                onInspectStreetView(latNum, lngNum, row.heading_deg, `${row.device_id} · ${row.address || 'Corridor'}`);
              }}
              className="mt-1 inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-blue-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-blue-700 cursor-pointer"
            >
              <Eye className="h-3.5 w-3.5" />
              Open 360° Street View Here
            </button>
          </div>
        </InfoWindow>
      )}
    </>
  );
};

interface MapOverlaysControllerProps {
  mode: 'overview' | 'live' | 'trip';
  fleetRows: FleetTableRow[];
  selectedDeviceId?: string;
  liveHistory: TelemetryPoint[];
  geofences: GeofenceRecord[];
  tripWaypoints: TripWaypoint[];
  tripHalts: TripHalt[];
  dailyLegs: DailyTripLeg[];
  replayIndex: number;
  showTraffic: boolean;
  onFitRef: React.MutableRefObject<(() => void) | null>;
  onZoomInRef: React.MutableRefObject<(() => void) | null>;
  onZoomOutRef: React.MutableRefObject<(() => void) | null>;
  onRegionalRef: React.MutableRefObject<(() => void) | null>;
}

const MapOverlaysController: React.FC<MapOverlaysControllerProps> = ({
  mode,
  fleetRows,
  selectedDeviceId,
  liveHistory,
  geofences,
  tripWaypoints,
  tripHalts,
  dailyLegs,
  replayIndex,
  showTraffic,
  onFitRef,
  onZoomInRef,
  onZoomOutRef,
  onRegionalRef,
}) => {
  const map = useMap();
  const hasCenteredRef = useRef(false);
  const hasFittedTripRef = useRef('');

  // Bind control callbacks
  useEffect(() => {
    if (!map) return;
    onZoomInRef.current = () => map.setZoom((map.getZoom() ?? 12) + 1);
    onZoomOutRef.current = () => map.setZoom((map.getZoom() ?? 12) - 1);
    onRegionalRef.current = () => {
      map.setCenter({ lat: 17.52, lng: 78.26 });
      map.setZoom(11);
    };
    onFitRef.current = () => {
      if (mode === 'trip' && tripWaypoints.length > 0) {
        const bounds = new google.maps.LatLngBounds();
        tripWaypoints.forEach((w) => bounds.extend({ lat: w.lat, lng: w.lng }));
        map.fitBounds(bounds, 50);
      } else if (fleetRows.length > 0) {
        const valid = fleetRows.filter((r) => r.lat != null && r.lng != null);
        if (valid.length > 0) {
          const bounds = new google.maps.LatLngBounds();
          valid.forEach((r) => bounds.extend({ lat: Number(r.lat), lng: Number(r.lng) }));
          map.fitBounds(bounds, 55);
        }
      }
    };
  }, [map, mode, fleetRows, tripWaypoints, onFitRef, onZoomInRef, onZoomOutRef, onRegionalRef]);

  // TrafficLayer lifecycle
  useEffect(() => {
    if (!map || typeof google === 'undefined' || !google.maps?.TrafficLayer) return;
    if (!showTraffic) return;
    const layer = new google.maps.TrafficLayer();
    layer.setMap(map);
    return () => {
      layer.setMap(null);
    };
  }, [map, showTraffic]);

  // Initial bounds fit
  useEffect(() => {
    if (!map || typeof google === 'undefined') return;
    if (mode === 'live' && selectedDeviceId) {
      const sel = fleetRows.find((r) => r.device_id === selectedDeviceId);
      if (sel && sel.lat != null && sel.lng != null && Number.isFinite(Number(sel.lat)) && Number.isFinite(Number(sel.lng))) {
        map.panTo({ lat: Number(sel.lat), lng: Number(sel.lng) });
      }
    } else if (!hasCenteredRef.current && fleetRows.length > 0 && mode !== 'trip') {
      const valid = fleetRows.filter((r) => r.lat != null && r.lng != null);
      if (valid.length > 0) {
        const bounds = new google.maps.LatLngBounds();
        valid.forEach((r) => bounds.extend({ lat: Number(r.lat), lng: Number(r.lng) }));
        map.fitBounds(bounds, 55);
      }
      hasCenteredRef.current = true;
    }
  }, [map, fleetRows, mode, selectedDeviceId]);

  // Geofences, polylines, daily legs, trip routes
  useEffect(() => {
    if (!map || typeof google === 'undefined') return;
    const shapes: Array<{ setMap: (m: google.maps.Map | null) => void }> = [];

    for (const gf of geofences) {
      if (!gf.enabled) continue;
      if (gf.geometry.type === 'CIRCLE' && gf.geometry.center && gf.geometry.radius_m) {
        shapes.push(
          new google.maps.Circle({
            map,
            center: { lat: gf.geometry.center.lat, lng: gf.geometry.center.lng },
            radius: gf.geometry.radius_m,
            strokeColor: '#0284c7',
            strokeOpacity: 0.85,
            strokeWeight: 2,
            fillColor: '#0284c7',
            fillOpacity: 0.1,
          })
        );
      } else if (gf.geometry.type === 'POLYGON' && gf.geometry.coordinates) {
        shapes.push(
          new google.maps.Polygon({
            map,
            paths: gf.geometry.coordinates.map(([lat, lng]) => ({ lat, lng })),
            strokeColor: '#7c3aed',
            strokeOpacity: 0.85,
            strokeWeight: 2,
            fillColor: '#7c3aed',
            fillOpacity: 0.12,
          })
        );
      }
    }

    if (mode !== 'trip' && liveHistory.length > 1) {
      const tailPath = liveHistory
        .slice(-25)
        .filter((p) => p.lat != null && p.lng != null)
        .map((p) => ({ lat: Number(p.lat), lng: Number(p.lng) }));
      if (tailPath.length > 1) {
        shapes.push(
          new google.maps.Polyline({
            map,
            path: tailPath,
            strokeColor: '#2563eb',
            strokeOpacity: 0.9,
            strokeWeight: 4,
          })
        );
      }
    }

    if (mode !== 'trip' && dailyLegs.length > 0) {
      const LEG_COLORS = ['#1d4ed8', '#059669', '#7c3aed', '#d97706', '#0891b2'];
      for (let i = 0; i < dailyLegs.length; i++) {
        const leg = dailyLegs[i];
        if (!leg.waypoints || leg.waypoints.length === 0) continue;
        const path = leg.waypoints.map((w) => ({ lat: w.lat, lng: w.lng }));
        const legColor = LEG_COLORS[i % LEG_COLORS.length];

        shapes.push(
          new google.maps.Polyline({
            map,
            path,
            strokeColor: '#ffffff',
            strokeOpacity: 0.95,
            strokeWeight: 7,
          })
        );
        shapes.push(
          new google.maps.Polyline({
            map,
            path,
            strokeColor: legColor,
            strokeOpacity: 0.95,
            strokeWeight: 4.5,
          })
        );

        if (i < dailyLegs.length - 1) {
          const nextLeg = dailyLegs[i + 1];
          if (nextLeg.waypoints && nextLeg.waypoints.length > 0) {
            const legEnd = leg.waypoints[leg.waypoints.length - 1];
            const nextStart = nextLeg.waypoints[0];
            const distM = Math.hypot(nextStart.lat - legEnd.lat, nextStart.lng - legEnd.lng) * 111000;
            if (distM > 60) {
              shapes.push(
                new google.maps.Polyline({
                  map,
                  path: [
                    { lat: legEnd.lat, lng: legEnd.lng },
                    { lat: nextStart.lat, lng: nextStart.lng },
                  ],
                  strokeOpacity: 0,
                  icons: [
                    {
                      icon: { path: 'M 0,-1 0,1', strokeOpacity: 0.85, strokeColor: '#64748b', scale: 3 },
                      offset: '0',
                      repeat: '12px',
                    },
                  ],
                })
              );
            }
          }
        }
      }
    }

    if (mode === 'trip' && tripWaypoints.length > 0) {
      const allPath = tripWaypoints.map((w) => ({ lat: w.lat, lng: w.lng }));
      shapes.push(
        new google.maps.Polyline({
          map,
          path: allPath,
          strokeColor: '#1e3a8a',
          strokeOpacity: 0.92,
          strokeWeight: 4.5,
        })
      );

      const safeIdx = Math.min(tripWaypoints.length - 1, Math.max(0, replayIndex));
      const traveled = allPath.slice(0, safeIdx + 1);
      if (traveled.length > 1) {
        shapes.push(
          new google.maps.Polyline({
            map,
            path: traveled,
            strokeColor: '#ffffff',
            strokeOpacity: 0.95,
            strokeWeight: 7,
          })
        );
        shapes.push(
          new google.maps.Polyline({
            map,
            path: traveled,
            strokeColor: '#1d4ed8',
            strokeOpacity: 1.0,
            strokeWeight: 5,
          })
        );
      }

      for (const h of tripHalts) {
        shapes.push(
          new google.maps.Circle({
            map,
            center: { lat: h.lat, lng: h.lng },
            radius: 160,
            strokeColor: '#ffffff',
            strokeWeight: 2,
            fillColor: '#f59e0b',
            fillOpacity: 0.9,
          })
        );
      }

      const tripKey = `${tripWaypoints.length}_${tripWaypoints[0]?.lat}_${tripWaypoints[tripWaypoints.length - 1]?.lat}`;
      if (hasFittedTripRef.current !== tripKey) {
        const bounds = new google.maps.LatLngBounds();
        allPath.forEach((pt) => bounds.extend(pt));
        map.fitBounds(bounds, 55);
        hasFittedTripRef.current = tripKey;
      }
    }

    return () => {
      for (const s of shapes) {
        s.setMap(null);
      }
    };
  }, [map, mode, geofences, liveHistory, dailyLegs, tripWaypoints, tripHalts, replayIndex]);

  return null;
};

interface StreetViewControllerProps {
  active: boolean;
  targetPosition: { lat: number; lng: number };
  targetHeading: number;
  autoPan: boolean;
  panoRef: React.RefObject<HTMLDivElement | null>;
  onPanoStatus: (status: { found: boolean; description: string; heading: number; position: { lat: number; lng: number } }) => void;
  onStreetViewChange?: (ctx: StreetViewSyncContext) => void;
}

const StreetViewController: React.FC<StreetViewControllerProps> = ({
  active,
  targetPosition,
  targetHeading,
  autoPan,
  panoRef,
  onPanoStatus,
  onStreetViewChange,
}) => {
  const map = useMap();
  const streetViewLib = useMapsLibrary('streetView');
  const panoramaInstanceRef = useRef<google.maps.StreetViewPanorama | null>(null);
  const lastSearchKeyRef = useRef<string>('');
  const onStreetViewChangeRef = useRef(onStreetViewChange);
  onStreetViewChangeRef.current = onStreetViewChange;

  const emitStreetSync = useCallback(
    (
      found: boolean,
      description: string,
      headingDeg: number,
      pitchDeg: number,
      pos: { lat: number; lng: number }
    ) => {
      onPanoStatus({
        found,
        description,
        heading: headingDeg,
        position: pos,
      });
      onStreetViewChangeRef.current?.({
        streetName: description,
        lat: pos.lat,
        lng: pos.lng,
        headingDeg,
        pitchDeg,
        panoFound: found,
      });
    },
    [onPanoStatus]
  );

  // Instantiate StreetViewPanorama and link to Map (Pegman sync)
  useEffect(() => {
    if (!active || !streetViewLib || !panoRef.current) return;

    const pano = new streetViewLib.StreetViewPanorama(panoRef.current, {
      position: targetPosition,
      pov: { heading: normalizeHeadingDeg(targetHeading), pitch: 2 },
      zoom: 1,
      visible: true,
      addressControl: false,
      linksControl: true,
      panControl: true,
      zoomControl: true,
      fullscreenControl: true,
      enableCloseButton: false,
      motionTracking: false,
      motionTrackingControl: true,
    });

    panoramaInstanceRef.current = pano;

    if (map) {
      map.setStreetView(pano);
    }

    const resizeTimer = window.setTimeout(() => {
      if (typeof google !== 'undefined' && google.maps?.event) {
        google.maps.event.trigger(pano, 'resize');
      }
    }, 120);

    const syncFromPano = () => {
      const pov = pano.getPov();
      const pos = pano.getPosition();
      const loc = pano.getLocation();
      const desc = loc?.description || loc?.shortDescription || 'Hyderabad Corridor Street View';
      emitStreetSync(
        true,
        desc,
        normalizeHeadingDeg(pov.heading),
        typeof pov.pitch === 'number' && Number.isFinite(pov.pitch) ? pov.pitch : 0,
        pos ? { lat: pos.lat(), lng: pos.lng() } : targetPosition
      );
    };

    const povListener = pano.addListener('pov_changed', syncFromPano);
    const posListener = pano.addListener('position_changed', syncFromPano);
    const panoListener = pano.addListener('pano_changed', syncFromPano);

    return () => {
      window.clearTimeout(resizeTimer);
      povListener.remove();
      posListener.remove();
      panoListener.remove();
      if (map) {
        try {
          map.setStreetView(null as unknown as google.maps.StreetViewPanorama);
        } catch {}
      }
      pano.setVisible(false);
      panoramaInstanceRef.current = null;
      lastSearchKeyRef.current = '';
    };
    // Intentionally initialize once per activation
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, streetViewLib, map]);

  // Query StreetViewService when target coordinate changes
  useEffect(() => {
    if (!active || !streetViewLib || !panoramaInstanceRef.current) return;
    const key = `${targetPosition.lat.toFixed(4)},${targetPosition.lng.toFixed(4)}`;
    if (lastSearchKeyRef.current === key) return;
    lastSearchKeyRef.current = key;

    const sv = new streetViewLib.StreetViewService();
    const pano = panoramaInstanceRef.current;

    const applyResponse = (resp: google.maps.StreetViewResponse) => {
      const loc = resp.data?.location;
      if (!loc?.pano) return;
      const heading = normalizeHeadingDeg(targetHeading);
      pano.setPano(loc.pano);
      pano.setPov({ heading, pitch: 2 });
      pano.setVisible(true);
      if (typeof google !== 'undefined' && google.maps?.event) {
        google.maps.event.trigger(pano, 'resize');
      }
      const desc = loc.description || loc.shortDescription || 'Hyderabad Express Corridor';
      const pos = loc.latLng
        ? { lat: loc.latLng.lat(), lng: loc.latLng.lng() }
        : targetPosition;
      emitStreetSync(true, desc, heading, 2, pos);
    };

    sv.getPanorama({
      location: targetPosition,
      radius: 450,
      preference: streetViewLib.StreetViewPreference.BEST,
      source: streetViewLib.StreetViewSource.DEFAULT,
    })
      .then(applyResponse)
      .catch((err: unknown) => {
        if (isMapsQuotaError(err)) {
          window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
          return;
        }
        // Try Hyderabad HITEC City / ORR landmark panorama fallback
        sv.getPanorama({
          location: HYDERABAD_DEFAULT_CENTER,
          radius: 1500,
          preference: streetViewLib.StreetViewPreference.NEAREST,
        })
          .then(applyResponse)
          .catch((err2: unknown) => {
            if (isMapsQuotaError(err2)) {
              window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
            }
            emitStreetSync(
              false,
              'Street-level panorama unavailable for exact GPS fix',
              normalizeHeadingDeg(targetHeading),
              0,
              targetPosition
            );
          });
      });
  }, [active, streetViewLib, targetPosition, targetHeading, emitStreetSync]);

  // Smooth 360 auto-rotation option
  useEffect(() => {
    if (!active || !autoPan || !panoramaInstanceRef.current) return;
    const pano = panoramaInstanceRef.current;
    const timer = window.setInterval(() => {
      const current = pano.getPov();
      pano.setPov({
        heading: (current.heading + 1.2) % 360,
        pitch: current.pitch,
      });
    }, 60);
    return () => window.clearInterval(timer);
  }, [active, autoPan]);

  return null;
};

interface InnerGoogleFleetMapProps extends Omit<GoogleFleetMapProps, 'apiKey'> {}

const InnerGoogleFleetMap: React.FC<InnerGoogleFleetMapProps> = ({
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
  heightClass = 'h-[395px]',
  focusedVehicleName = 'Refrigerated Carrier',
  focusedCargoType = 'Cold Cargo',
  focusedLabel = 'UNIT',
  focusedConnectivity,
  initialStreetView = false,
  onUnavailable,
  onSwitchEngine,
  onOpen3DView,
  onStreetViewChange,
}) => {
  const status = useApiLoadingStatus();
  const [mapType, setMapType] = useState<GoogleMapType>('roadmap');
  const [showTraffic, setShowTraffic] = useState(true);
  const [streetViewOpen, setStreetViewOpen] = useState(initialStreetView);
  const [autoPan360, setAutoPan360] = useState(false);

  const panoContainerRef = useRef<HTMLDivElement | null>(null);
  const onFitRef = useRef<(() => void) | null>(null);
  const onZoomInRef = useRef<(() => void) | null>(null);
  const onZoomOutRef = useRef<(() => void) | null>(null);
  const onRegionalRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    setStreetViewOpen(initialStreetView);
  }, [initialStreetView]);

  useEffect(() => {
    if (status === APILoadingStatus.AUTH_FAILURE || status === APILoadingStatus.FAILED) {
      onUnavailable?.();
    }
  }, [status, onUnavailable]);

  const activeRows = useMemo(
    () =>
      mode === 'trip'
        ? []
        : mode === 'live' && selectedDeviceId
          ? fleetRows.filter((r) => r.device_id === selectedDeviceId)
          : fleetRows,
    [mode, fleetRows, selectedDeviceId]
  );

  const selectedVehicle = useMemo(
    () => fleetRows.find((r) => r.device_id === selectedDeviceId) ?? fleetRows[0],
    [fleetRows, selectedDeviceId]
  );

  const defaultCenter = useMemo(
    () =>
      computeCorridorCenter(
        mode === 'trip' && tripWaypoints.length > 0
          ? tripWaypoints.map((w) => ({ lat: w.lat, lng: w.lng }))
          : fleetRows
              .filter((r) => r.lat != null && r.lng != null)
              .map((r) => ({ lat: Number(r.lat), lng: Number(r.lng) }))
      ),
    [mode, tripWaypoints, fleetRows]
  );

  const currentTripWp =
    mode === 'trip' && tripWaypoints.length > 0
      ? tripWaypoints[Math.min(tripWaypoints.length - 1, Math.max(0, replayIndex))]
      : null;

  const [svTarget, setSvTarget] = useState<{
    lat: number;
    lng: number;
    heading: number;
    label: string;
  }>(() => ({
    ...resolveStreetViewPosition(selectedVehicle?.lat, selectedVehicle?.lng),
    heading: normalizeHeadingDeg(selectedVehicle?.heading_deg),
    label: selectedVehicle ? `${selectedVehicle.device_id} · ${selectedVehicle.address || 'Corridor'}` : 'Hyderabad Corridor',
  }));

  const [panoStatus, setPanoStatus] = useState<{
    found: boolean;
    description: string;
    heading: number;
    position: { lat: number; lng: number };
  }>({
    found: true,
    description: 'Loading Google Street View 360°...',
    heading: 0,
    position: HYDERABAD_DEFAULT_CENTER,
  });

  // Keep Street View synced when selected vehicle switches
  useEffect(() => {
    if (!selectedVehicle) return;
    setSvTarget({
      ...resolveStreetViewPosition(selectedVehicle.lat, selectedVehicle.lng),
      heading: normalizeHeadingDeg(selectedVehicle.heading_deg),
      label: `${selectedVehicle.device_id} · ${selectedVehicle.address || 'Hyderabad Corridor'}`,
    });
  }, [selectedVehicle?.device_id]);

  const handleInspectStreetView = useCallback(
    (lat: number, lng: number, headingDeg: number, label: string) => {
      setSvTarget({
        ...resolveStreetViewPosition(lat, lng),
        heading: normalizeHeadingDeg(headingDeg),
        label,
      });
      setStreetViewOpen(true);
    },
    []
  );

  const handleMapClick = useCallback((ev: { detail: { latLng?: { lat: number; lng: number } | null } }) => {
    if (!streetViewOpen || !ev.detail.latLng) return;
    setSvTarget((prev) => ({
      lat: ev.detail.latLng!.lat,
      lng: ev.detail.latLng!.lng,
      heading: prev.heading,
      label: 'Pinned Street Coordinate',
    }));
  }, [streetViewOpen]);

  const isLoaded = status === APILoadingStatus.LOADED;

  return (
    <div className={`relative w-full overflow-hidden rounded-xl border border-slate-300 bg-slate-100 ${heightClass}`}>
      {!isLoaded && (
        <div className="flex h-full w-full items-center justify-center text-xs font-medium text-slate-600">
          Initializing Google Maps &amp; 360° Street View...
        </div>
      )}

      {isLoaded && (
        <div className={`h-full w-full ${streetViewOpen ? 'grid grid-cols-1 md:grid-cols-12' : ''}`}>
          {/* Google Street View 360° Panorama Pane */}
          {streetViewOpen && (
            <div className="relative h-[220px] md:h-full md:col-span-7 border-b md:border-b-0 md:border-r border-slate-300 bg-slate-900">
              <div ref={panoContainerRef} className="h-full w-full" />

              {/* Top-left Google Street View Dark Location Pill */}
              <div className="pointer-events-none absolute left-2.5 top-2.5 z-10 flex flex-wrap items-center gap-1.5">
                <span className="pointer-events-auto inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#202124]/92 px-2.5 py-1 text-[11px] font-semibold text-white shadow-md">
                  <Compass className="h-3.5 w-3.5 text-sky-400" />
                  <span>Street View 360°</span>
                  <span className="font-mono text-sky-300">{formatCompassDirection(panoStatus.heading)}</span>
                </span>
                <span className="rounded-lg border border-white/15 bg-[#202124]/88 px-2.5 py-1 text-[10px] font-medium text-slate-200 max-w-[230px] truncate shadow-md">
                  {panoStatus.description}
                </span>
              </div>

              {/* Street View Auto-Orbit & Synced 3D Street View Launch */}
              <div className="absolute right-2.5 bottom-3 z-10 flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setAutoPan360((v) => !v)}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-semibold shadow-md cursor-pointer ${
                    autoPan360
                      ? 'border-sky-400 bg-[#1a73e8] text-white'
                      : 'border-white/15 bg-[#202124]/92 text-slate-100 hover:bg-[#2d2f34]'
                  }`}
                >
                  <RotateCw className={`h-3 w-3 ${autoPan360 ? 'animate-spin' : ''}`} />
                  {autoPan360 ? '360° Panning' : 'Auto 360°'}
                </button>
                {onOpen3DView && (
                  <button
                    type="button"
                    onClick={onOpen3DView}
                    className="inline-flex items-center gap-1 rounded-lg border border-sky-400/50 bg-[#1a73e8] px-2.5 py-1 text-[11px] font-semibold text-white shadow-md hover:bg-[#1557b0] cursor-pointer"
                  >
                    3D Street View
                  </button>
                )}
                {!initialStreetView && (
                  <button
                    type="button"
                    onClick={() => setStreetViewOpen(false)}
                    aria-label="Close Street View pane"
                    className="inline-flex items-center justify-center rounded-lg border border-white/15 bg-[#202124]/92 p-1 text-white hover:bg-[#2d2f34] cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              {!panoStatus.found && (
                <div className="absolute inset-x-4 bottom-12 z-10 rounded-lg border border-amber-300 bg-amber-50/95 px-3 py-2 text-xs text-amber-900 shadow-lg flex items-center justify-between gap-2">
                  <span>Exact GPS corridor spot has no outdoor Street View coverage nearby.</span>
                  {onOpen3DView && (
                    <button
                      type="button"
                      onClick={onOpen3DView}
                      className="shrink-0 rounded bg-blue-600 px-2 py-1 text-[11px] font-semibold text-white cursor-pointer"
                    >
                      Open 3D Corridor 360°
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Google Map Pane */}
          <div className={`relative ${streetViewOpen ? 'h-[175px] md:h-full md:col-span-5' : 'h-full w-full'}`}>
            <GoogleMap
              mapId="DEMO_MAP_ID"
              defaultCenter={defaultCenter}
              defaultZoom={12}
              mapTypeId={mapType}
              gestureHandling="greedy"
              streetViewControl={true}
              fullscreenControl={!streetViewOpen}
              mapTypeControl={false}
              zoomControl={false}
              internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
              onClick={handleMapClick}
              style={{ width: '100%', height: '100%' }}
            >
              <MapOverlaysController
                mode={mode}
                fleetRows={fleetRows}
                selectedDeviceId={selectedDeviceId}
                liveHistory={liveHistory}
                geofences={geofences}
                tripWaypoints={tripWaypoints}
                tripHalts={tripHalts}
                dailyLegs={dailyLegs}
                replayIndex={replayIndex}
                showTraffic={showTraffic}
                onFitRef={onFitRef}
                onZoomInRef={onZoomInRef}
                onZoomOutRef={onZoomOutRef}
                onRegionalRef={onRegionalRef}
              />

              <StreetViewController
                active={streetViewOpen}
                targetPosition={{ lat: svTarget.lat, lng: svTarget.lng }}
                targetHeading={svTarget.heading}
                autoPan={autoPan360}
                panoRef={panoContainerRef}
                onPanoStatus={setPanoStatus}
                onStreetViewChange={onStreetViewChange}
              />

              {activeRows.map((row) => (
                <VehicleAdvancedPin
                  key={row.device_id}
                  row={row}
                  selected={row.device_id === selectedDeviceId}
                  onSelect={(id) => onSelectDevice?.(id)}
                  onInspectStreetView={handleInspectStreetView}
                />
              ))}

              {mode === 'trip' && tripWaypoints.length > 0 && (
                <>
                  <AdvancedMarker
                    position={{ lat: tripWaypoints[0].lat, lng: tripWaypoints[0].lng }}
                    title="Trip Origin (Point A)"
                  >
                    <div className="flex h-6 w-6 items-center justify-center rounded-full border-2 border-white bg-emerald-700 text-[11px] font-bold text-white shadow">
                      A
                    </div>
                  </AdvancedMarker>
                  <AdvancedMarker
                    position={{
                      lat: tripWaypoints[tripWaypoints.length - 1].lat,
                      lng: tripWaypoints[tripWaypoints.length - 1].lng,
                    }}
                    title="Destination (Point B)"
                  >
                    <div className="flex h-6 w-6 items-center justify-center rounded-full border-2 border-white bg-rose-600 text-[11px] font-bold text-white shadow">
                      B
                    </div>
                  </AdvancedMarker>
                  {currentTripWp && (
                    <AdvancedMarker
                      position={{ lat: currentTripWp.lat, lng: currentTripWp.lng }}
                      title={focusedLabel}
                    >
                      <div className="flex flex-col items-center">
                        <div className="flex h-9 w-9 items-center justify-center rounded-full border-3 border-blue-600 bg-white shadow-md">
                          <TopDownVehicleIcon
                            bodyType={getVehicleCargoProfile(focusedVehicleName, focusedCargoType).bodyType}
                            accentHex={getVehicleCargoProfile(focusedVehicleName, focusedCargoType).accentHex}
                            statusColor={focusedConnectivity === 'ONLINE' ? '#059669' : '#64748b'}
                            headingDeg={currentTripWp.heading_deg}
                          />
                        </div>
                        <span className="mt-0.5 rounded border border-blue-600 bg-white/95 px-1.5 py-0.5 font-mono text-[9px] font-bold text-slate-900 shadow">
                          {focusedLabel}
                        </span>
                      </div>
                    </AdvancedMarker>
                  )}
                </>
              )}
            </GoogleMap>

            {/* Floating Google Map & Street View Controls */}
            <div className="absolute right-2.5 top-2.5 z-10 flex flex-wrap items-center justify-end gap-1.5 max-w-[92%]">
              <button
                type="button"
                onClick={() => setStreetViewOpen((v) => !v)}
                className={`flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-semibold shadow-md cursor-pointer ${
                  streetViewOpen
                    ? 'border-blue-600 bg-blue-600 text-white'
                    : 'border-slate-300 bg-white/95 text-slate-800 hover:bg-slate-50'
                }`}
              >
                <Eye className="h-3.5 w-3.5" />
                <span>{streetViewOpen ? 'Street View ON' : 'Street View 360°'}</span>
              </button>

              <button
                type="button"
                onClick={() => setShowTraffic((v) => !v)}
                title="Toggle Live Google Maps Traffic"
                className={`flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-semibold shadow-md cursor-pointer ${
                  showTraffic
                    ? 'border-emerald-600 bg-emerald-600 text-white'
                    : 'border-slate-300 bg-white/95 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <TrafficCone className="h-3 w-3" />
                <span className="hidden sm:inline">Traffic</span>
              </button>

              {!streetViewOpen && (
                <div className="flex items-center rounded-lg border border-slate-300 bg-white/95 p-0.5 text-[11px] font-semibold text-slate-700 shadow-md">
                  <button
                    type="button"
                    onClick={() => onZoomInRef.current?.()}
                    title="Zoom In"
                    className="flex items-center gap-0.5 rounded-md px-2 py-1 text-slate-700 hover:bg-slate-100 cursor-pointer"
                  >
                    <ZoomIn className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onZoomOutRef.current?.()}
                    title="Zoom Out"
                    className="flex items-center gap-0.5 rounded-md px-2 py-1 text-slate-700 hover:bg-slate-100 cursor-pointer"
                  >
                    <ZoomOut className="h-3 w-3" />
                  </button>
                  <div className="mx-0.5 h-3.5 w-[1px] bg-slate-200" />
                  <button
                    type="button"
                    onClick={() => onRegionalRef.current?.()}
                    title="Regional Corridor Overview"
                    className="flex items-center gap-1 rounded-md px-2 py-1 text-blue-700 hover:bg-blue-50 font-bold cursor-pointer whitespace-nowrap"
                  >
                    <Maximize2 className="h-3 w-3" />
                    <span className="hidden sm:inline">Regional</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onFitRef.current?.()}
                    title="Fit Fleet / Route"
                    className="rounded-md px-2 py-1 text-slate-600 hover:bg-slate-100 cursor-pointer whitespace-nowrap"
                  >
                    Fit
                  </button>
                </div>
              )}

              <div
                role="group"
                aria-label="Google Map layer style"
                className="flex items-center rounded-lg border border-slate-300 bg-white/95 p-0.5 text-[11px] font-semibold text-slate-700 shadow-md"
              >
                {(
                  [
                    ['roadmap', 'Map'],
                    ['satellite', 'Satellite'],
                    ['hybrid', 'Hybrid'],
                    ['terrain', 'Terrain'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setMapType(id)}
                    className={`rounded-md px-2 py-1 transition-colors cursor-pointer ${
                      mapType === id
                        ? 'bg-blue-600 text-white font-bold'
                        : 'text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {onSwitchEngine && (
                <button
                  type="button"
                  onClick={onSwitchEngine}
                  title="Switch to OpenStreetMap / Leaflet View"
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white/95 px-2 py-1 text-[10px] font-semibold text-slate-600 shadow-md hover:bg-slate-50 cursor-pointer"
                >
                  <Layers className="h-3 w-3" />
                  <span className="hidden md:inline">OSM</span>
                </button>
              )}
            </div>

            {streetViewOpen && (
              <div className="pointer-events-none absolute top-2.5 left-2.5 z-10 rounded-md bg-white/95 px-2 py-1 text-[10px] font-medium text-slate-700 shadow border border-slate-200 hidden sm:flex items-center gap-1">
                <Navigation className="h-3 w-3 text-blue-600" />
                Click map or drag Pegman
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export const GoogleFleetMap: React.FC<GoogleFleetMapProps> = ({ apiKey, ...rest }) => {
  return (
    <APIProvider
      apiKey={apiKey}
      libraries={['marker', 'streetView']}
      language="en"
      region="IN"
    >
      <InnerGoogleFleetMap {...rest} />
    </APIProvider>
  );
};
