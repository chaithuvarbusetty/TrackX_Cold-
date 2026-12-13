import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Calendar,
  Download,
  MapPin,
  Pause,
  Play,
  Search,
  Truck,
} from 'lucide-react';
import type {
  FleetTableRow,
  GeofenceRecord,
  ModuleId,
  TripDetails,
  TripSummary,
} from '../../shared/types';
import { LiveFleetMap } from '../tracking/LiveFleetMap';
import { Viewport3D } from '../../components/three/LazyViewport3D';
import { GeofencePanel } from './GeofencePanel';
import { VehicleCargoBadge } from '../../components/layout/CargoShell';

function formatTripTime(isoStr?: string | null): string {
  if (!isoStr) return '--:--';
  try {
    const normalized =
      isoStr.includes('T') && !isoStr.endsWith('Z') && !/[+-]\d{2}:?\d{2}$/.test(isoStr)
        ? `${isoStr}Z`
        : isoStr;
    const d = new Date(normalized);
    if (isNaN(d.getTime())) {
      const match = isoStr.match(/(\d{2}):(\d{2})/);
      return match ? `${match[1]}:${match[2]}` : isoStr.substring(11, 16);
    }
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
  } catch {
    return isoStr.substring(11, 16);
  }
}

function toLocalDateInput(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86400000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

interface TripsPageProps {
  trips: TripSummary[];
  fleetRows: FleetTableRow[];
  geofences: GeofenceRecord[];
  onRefreshGeofences: () => Promise<void>;
  onSelectDevice: (deviceId: string) => void;
  onNavigateModule: (mod: ModuleId, openDetail?: boolean) => void;
  onExportCsv: (deviceId: string) => void;
}

export const TripsPage: React.FC<TripsPageProps> = ({
  trips,
  fleetRows,
  geofences,
  onRefreshGeofences,
  onSelectDevice,
  onNavigateModule,
  onExportCsv,
}) => {
  const [clickedDeviceId, setClickedDeviceId] = useState<string | null>(null);
  const [deviceTrips, setDeviceTrips] = useState<TripSummary[]>([]);
  const [selectedTripId, setSelectedTripId] = useState<string | null>(null);
  const [loadingDeviceTrips, setLoadingDeviceTrips] = useState(false);
  const [dateFilterMode, setDateFilterMode] = useState<'all' | 'custom'>('all');
  const [customDate, setCustomDate] = useState<string>(() => toLocalDateInput(0));
  const [reportFromDate, setReportFromDate] = useState<string>(() => toLocalDateInput(-7));
  const [reportToDate, setReportToDate] = useState<string>(() => toLocalDateInput(0));
  const [exportingPdf, setExportingPdf] = useState(false);

  const [tripDetails, setTripDetails] = useState<TripDetails | null>(null);
  const [loadingTrip, setLoadingTrip] = useState(false);
  const [subtab, setSubtab] = useState<'telemetry' | 'geofences' | 'events' | 'optimizer'>('telemetry');
  const [tripViewMode, setTripViewMode] = useState<'map' | '3d' | 'split'>('map');
  const [useSmoothedPath, setUseSmoothedPath] = useState(false);
  const [smoothedPathData, setSmoothedPathData] = useState<{
    trip_id: string;
    smoothed_waypoints: TripDetails['waypoints'];
    raw_count: number;
    smoothed_count: number;
    outliers_removed: number;
    compression_pct: number;
  } | null>(null);
  const [routeOptData, setRouteOptData] = useState<{
    origin: { name: string; lat: number; lng: number };
    baseline_stops: Array<{ name: string; lat: number; lng: number; urgency_score?: number }>;
    optimized_stops: Array<{ name: string; lat: number; lng: number; urgency_score?: number }>;
    baseline_distance_km: number;
    optimized_distance_km: number;
    distance_saved_km: number;
    distance_saved_pct: number;
    time_saved_min: number;
    estimated_cost_saved_inr: number;
  } | null>(null);
  const [loadingRouteOpt, setLoadingRouteOpt] = useState(false);
  const [previewOptOnMap, setPreviewOptOnMap] = useState(false);
  const [hidePhantomLegs, setHidePhantomLegs] = useState(true);
  const [ledgerSearch, setLedgerSearch] = useState('');
  const [ledgerStatus, setLedgerStatus] = useState<'ALL' | 'IN_PROGRESS' | 'COMPLETED' | 'EXCURSION'>('ALL');
  const [ledgerDate, setLedgerDate] = useState<string>('');
  const [chartHoverIdx, setChartHoverIdx] = useState<number | null>(null);
  const requestedTripIdRef = useRef<string | null>(null);

  const [replayIdx, setReplayIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speedMult, setSpeedMult] = useState<1 | 2 | 5 | 10>(2);
  const [benchOpen, setBenchOpen] = useState(true);
  const [dockBenchmark, setDockBenchmark] = useState<{
    worst_docks: Array<{
      location_name: string;
      halt_count: number;
      total_dwell_minutes: number;
      avg_temp_rise_c: number;
    }>;
    worst_sealed_units: Array<{
      device_id: string;
      vehicle_name: string;
      insulation_leak_index: number | null;
      insulation_status: string | null;
      duty_cycle_pct: number | null;
      estimated_waste_inr: number;
    }>;
  } | null>(null);

  useEffect(() => {
    if (clickedDeviceId) return;
    let cancelled = false;
    fetch('/api/v1/analytics/dock-seal-benchmark')
      .then((r) => (r.ok ? r.json() : null))
      .then((res) => {
        if (!cancelled && res) setDockBenchmark(res);
      })
      .catch(() => {
        if (!cancelled) setDockBenchmark(null);
      });
    return () => {
      cancelled = true;
    };
  }, [clickedDeviceId]);

  useEffect(() => {
    setPreviewOptOnMap(false);
    if (!useSmoothedPath || !selectedTripId) {
      setSmoothedPathData(null);
      return;
    }
    let cancelled = false;
    fetch(`/api/v1/trips/details/${encodeURIComponent(selectedTripId)}/smoothed?tolerance_m=25`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled && d && Array.isArray(d.smoothed_waypoints)) {
          setSmoothedPathData(d);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [useSmoothedPath, selectedTripId]);

  const handleExportPdf = async (deviceId: string) => {
    setExportingPdf(true);
    try {
      const qs = new URLSearchParams({ device_id: deviceId });
      if (reportFromDate) qs.set('from_date', reportFromDate);
      if (reportToDate) qs.set('to_date', reportToDate);
      const res = await fetch(`/api/v1/trips/report-pdf?${qs.toString()}`);
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        window.alert(errBody.detail || `Unable to export PDF (${res.status})`);
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `ColdChain_Report_${deviceId}_${reportFromDate || 'all'}_to_${reportToDate || 'today'}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    } catch (err) {
      window.alert(err instanceof Error ? err.message : 'Unable to export PDF report.');
    } finally {
      setExportingPdf(false);
    }
  };

  const handleRunRouteOptimizer = async () => {
    setLoadingRouteOpt(true);
    try {
      const res = await fetch('/api/v1/routes/optimize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_id: selectedVehicle?.device_id }),
      });
      if (res.ok) {
        const data = await res.json();
        setRouteOptData(data);
      }
    } catch {
      // ignore network error
    } finally {
      setLoadingRouteOpt(false);
    }
  };

  // Geofence Form State
  const [gfName, setGfName] = useState('Balanagar Cold Waypoint');
  const [gfDevice, setGfDevice] = useState('ALL');
  const [gfLat, setGfLat] = useState('17.4980');
  const [gfLng, setGfLng] = useState('78.4310');
  const [gfRadius, setGfRadius] = useState('850');
  const [creatingGf, setCreatingGf] = useState(false);
  const [gfError, setGfError] = useState<string | null>(null);

  const selectedVehicle = clickedDeviceId
    ? fleetRows.find((r) => r.device_id === clickedDeviceId) ?? (fleetRows.length > 0 ? fleetRows[0] : null)
    : null;

  // 1. Fetch all trips for clicked vehicle
  useEffect(() => {
    if (!clickedDeviceId) {
      setDeviceTrips([]);
      setSelectedTripId(null);
      setTripDetails(null);
      return;
    }

    setTripDetails(null);
    setSelectedTripId(null);
    setDeviceTrips([]);

    let cancelled = false;
    setLoadingDeviceTrips(true);
    const params = new URLSearchParams({ device_id: clickedDeviceId });
    if (dateFilterMode === 'custom' && customDate) {
      params.set('date', customDate);
    }

    fetch(`/api/v1/trips?${params.toString()}`, {
      headers: { 'ngrok-skip-browser-warning': 'true' },
    })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((data) => {
        if (cancelled) return;
        const fetchedTrips: TripSummary[] = data.trips || [];
        setDeviceTrips(fetchedTrips);
        if (fetchedTrips.length > 0) {
          const wanted = requestedTripIdRef.current
            ? fetchedTrips.find((t) => t.trip_id === requestedTripIdRef.current)
            : null;
          requestedTripIdRef.current = null;
          const active = wanted || fetchedTrips.find((t) => t.status === 'IN_PROGRESS') || fetchedTrips[0];
          setSelectedTripId(active.trip_id);
        } else if (dateFilterMode === 'all') {
          const fallback = trips.find((t) => t.device_id === clickedDeviceId);
          if (fallback) {
            setDeviceTrips([fallback]);
            setSelectedTripId(fallback.trip_id);
          } else {
            setSelectedTripId(null);
            setTripDetails(null);
          }
        } else {
          setSelectedTripId(null);
          setTripDetails(null);
        }
      })
      .catch(() => {
        if (!cancelled && dateFilterMode === 'all') {
          const fallback = trips.find((t) => t.device_id === clickedDeviceId);
          if (fallback) {
            setDeviceTrips([fallback]);
            setSelectedTripId(fallback.trip_id);
          }
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingDeviceTrips(false);
      });

    return () => {
      cancelled = true;
    };
  }, [clickedDeviceId, dateFilterMode, customDate, trips]);

  // 2. Fetch specific trip details (waypoints, halts, compliance) on selectedTripId change
  useEffect(() => {
    if (!selectedTripId) {
      setTripDetails(null);
      return;
    }

    let cancelled = false;
    setLoadingTrip(true);
    fetch(`/api/v1/trips/details/${encodeURIComponent(selectedTripId)}`, {
      headers: { 'ngrok-skip-browser-warning': 'true' },
    })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((data: TripDetails) => {
        if (!cancelled && data && Array.isArray(data.waypoints)) {
          setTripDetails(data);
          const isLive = data.status === 'IN_PROGRESS';
          setReplayIdx(isLive && data.waypoints.length > 0 ? data.waypoints.length - 1 : 0);
          setPlaying(false);
        } else if (!cancelled) {
          setTripDetails(null);
        }
      })
      .catch(() => {
        if (!cancelled) setTripDetails(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingTrip(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedTripId]);

  // Auto-refresh live IN_PROGRESS trip waypoints every 5s when not scrubbing/replaying
  useEffect(() => {
    if (!selectedTripId || tripDetails?.status !== 'IN_PROGRESS' || playing) return;
    let cancelled = false;
    const poll = () => {
      fetch(`/api/v1/trips/details/${encodeURIComponent(selectedTripId)}`, {
        headers: { 'ngrok-skip-browser-warning': 'true' },
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((data: TripDetails | null) => {
          if (cancelled || !data || !Array.isArray(data.waypoints)) return;
          setTripDetails((prev) => {
            const wasAtEnd = prev && prev.waypoints.length > 0 && replayIdx >= prev.waypoints.length - 1;
            if (wasAtEnd && data.waypoints.length > 0 && !useSmoothedPath) {
              setReplayIdx(data.waypoints.length - 1);
            }
            return data;
          });
        })
        .catch(() => {});
    };
    const id = window.setInterval(poll, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [selectedTripId, tripDetails?.status, playing, replayIdx, useSmoothedPath]);

  const selectedTrip = selectedTripId
    ? deviceTrips.find((t) => t.trip_id === selectedTripId) || tripDetails || null
    : null;

  const activeWaypoints = useMemo(() => {
    const rawWps = tripDetails?.waypoints ?? [];
    if (previewOptOnMap && routeOptData) {
      return [
        {
          lat: routeOptData.origin.lat,
          lng: routeOptData.origin.lng,
          speed_kmh: 0,
          heading_deg: 0,
          cargo_temp_c: rawWps[0]?.cargo_temp_c ?? 4.0,
          timestamp: new Date().toISOString(),
        },
        ...routeOptData.optimized_stops.map((st, idx) => ({
          lat: st.lat,
          lng: st.lng,
          speed_kmh: 35,
          heading_deg: 0,
          cargo_temp_c: rawWps[0]?.cargo_temp_c ?? 4.0,
          timestamp: new Date(Date.now() + (idx + 1) * 900000).toISOString(),
        })),
      ];
    }
    if (
      useSmoothedPath &&
      smoothedPathData &&
      smoothedPathData.trip_id === selectedTripId &&
      smoothedPathData.smoothed_waypoints.length > 0
    ) {
      return smoothedPathData.smoothed_waypoints;
    }
    return rawWps;
  }, [tripDetails?.waypoints, previewOptOnMap, routeOptData, useSmoothedPath, smoothedPathData, selectedTripId]);

  useEffect(() => {
    setReplayIdx((prev) =>
      activeWaypoints.length > 0 ? Math.min(prev, activeWaypoints.length - 1) : 0
    );
  }, [activeWaypoints.length]);

  useEffect(() => {
    if (!playing || activeWaypoints.length === 0) return;
    const ms = activeWaypoints.length > 200
      ? Math.max(40, Math.round(120 / speedMult))
      : Math.max(80, Math.round(600 / speedMult));
    const step = activeWaypoints.length > 400 ? Math.max(1, Math.floor(activeWaypoints.length / 220)) : 1;
    const t = setInterval(() => {
      setReplayIdx((prev) => {
        if (prev >= activeWaypoints.length - 1) {
          setPlaying(false);
          return prev;
        }
        return Math.min(activeWaypoints.length - 1, prev + step);
      });
    }, ms);
    return () => clearInterval(t);
  }, [playing, speedMult, activeWaypoints.length]);

  const currentWp =
    activeWaypoints[
      Math.min(Math.max(0, activeWaypoints.length - 1), replayIdx)
    ] ?? null;

  const isHaltedAtWp = useMemo(() => {
    if (!currentWp || !tripDetails?.halts) return false;
    const wpIso = currentWp.timestamp;
    if (!wpIso) return false;
    const wpMs = new Date(wpIso).getTime();
    if (isNaN(wpMs)) return false;
    return tripDetails.halts.some((h) => {
      const startMs = h.start_time ? new Date(h.start_time).getTime() : 0;
      const endMs = h.end_time ? new Date(h.end_time).getTime() : Infinity;
      return wpMs >= startMs && wpMs <= endMs;
    });
  }, [currentWp, tripDetails?.halts]);

  const replayTelemetry = useMemo(() => {
    if (!selectedVehicle) return undefined;
    const rawTemp = currentWp?.cargo_temp_c;
    const temp =
      rawTemp !== null && rawTemp !== undefined && !isNaN(Number(rawTemp))
        ? Number(rawTemp)
        : selectedVehicle.current_temp_c != null
          ? Number(selectedVehicle.current_temp_c)
          : 29.0;
    const minT = selectedVehicle.target_min_c ?? 2.0;
    const maxT = selectedVehicle.target_max_c ?? 8.0;
    const tempBand =
      temp > maxT ? 'above_critical' : temp < minT ? 'below_critical' : 'optimal';
    const doorState: 'open' | 'closed' = isHaltedAtWp ? 'open' : 'closed';
    const speed = isHaltedAtWp
      ? 0
      : currentWp?.speed_kmh != null
        ? Number(currentWp.speed_kmh)
        : 0;
    const isAlert = temp > maxT || isHaltedAtWp;

    return {
      callsign: selectedVehicle.device_id,
      temperatureC: temp,
      tempBand: tempBand as 'optimal' | 'above_critical' | 'below_critical',
      doorState,
      compressorActive: true,
      speedKmh: speed,
      vehicleMoving: speed > 1.0,
      isAlertActive: isAlert,
      isDoorTampered: isHaltedAtWp,
      accentHex: 0x2563eb,
      cutawayEnabled: false,
      cameraPreset: 'overview' as const,
    };
  }, [selectedVehicle, currentWp, isHaltedAtWp]);

  async function handleCreateGeofence(e: React.FormEvent) {
    e.preventDefault();
    setCreatingGf(true);
    try {
      await fetch('/api/v1/geofences', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: gfName.trim(),
          device_id: gfDevice,
          geometry: {
            type: 'CIRCLE',
            center: { lat: Number(gfLat), lng: Number(gfLng) },
            radius_m: Number(gfRadius),
          },
          rules: {
            enter: true,
            exit: true,
            dwell: true,
            dwell_seconds: 300,
            max_speed_kmh: 45,
            temp_min_c: 2,
            temp_max_c: 8,
          },
          enabled: true,
        }),
      });
      await onRefreshGeofences();
    } finally {
      setCreatingGf(false);
    }
  }

  async function handleDeleteGeofence(id: number) {
    setGfError(null);
    try {
      const res = await fetch(`/api/v1/geofences/${id}`, { method: 'DELETE' });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.detail || `Failed to delete geofence (${res.status})`);
      }
      await onRefreshGeofences();
    } catch (err) {
      setGfError(err instanceof Error ? err.message : 'Failed to delete geofence');
      throw err;
    }
  }

  const handleOpenTrip = (deviceId: string, tripId?: string) => {
    requestedTripIdRef.current = tripId ?? null;
    onSelectDevice(deviceId);
    setClickedDeviceId(deviceId);
    setSubtab('telemetry');
  };

  const ledgerRows = useMemo(() => {
    const q = ledgerSearch.trim().toLowerCase();
    return trips.filter((t) => {
      const distKm = Number(t.total_distance_km ?? 0);
      if (hidePhantomLegs && t.status === 'COMPLETED' && distKm < 0.3) return false;
      if (ledgerStatus === 'IN_PROGRESS' && t.status !== 'IN_PROGRESS') return false;
      if (ledgerStatus === 'COMPLETED' && t.status !== 'COMPLETED') return false;
      if (ledgerStatus === 'EXCURSION' && !t.excursion_flag) return false;
      if (ledgerDate && !(t.start_time || '').startsWith(ledgerDate)) return false;
      if (!q) return true;
      const veh = fleetRows.find((r) => r.device_id === t.device_id);
      const hay = `${t.trip_id} ${t.device_id} ${veh?.vehicle_name ?? ''} ${veh?.cargo_type ?? ''} ${t.origin} ${t.destination}`.toLowerCase();
      return hay.includes(q);
    });
  }, [trips, fleetRows, hidePhantomLegs, ledgerStatus, ledgerDate, ledgerSearch]);

  const phantomCount = useMemo(
    () =>
      trips.filter(
        (t) => t.status === 'COMPLETED' && Number(t.total_distance_km ?? 0) < 0.3
      ).length,
    [trips]
  );

  const visibleDeviceTrips = useMemo(() => {
    if (!hidePhantomLegs) return deviceTrips;
    const filtered = deviceTrips.filter(
      (t) => !(t.status === 'COMPLETED' && Number(t.total_distance_km ?? 0) < 0.3)
    );
    return filtered.length > 0 ? filtered : deviceTrips;
  }, [deviceTrips, hidePhantomLegs]);

  return (
    <div className="surface-panel rounded-xl overflow-hidden">
      {/* VIEW 1: Trips & Cold-Chain Custody Ledger */}
      {!selectedVehicle && (
        <div>
          <div className="min-h-[52px] px-5 py-3 border-b border-slate-200 bg-white/90 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <h1 className="font-display text-base font-bold text-slate-900 tracking-tight">
                Trips &amp; Cold-Chain Custody Ledger
              </h1>
              <span className="rounded-full bg-slate-100 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-slate-600 tabular-nums">
                {ledgerRows.length} manifests
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={ledgerSearch}
                  onChange={(e) => setLedgerSearch(e.target.value)}
                  placeholder="Filter trip ID, vehicle, corridor..."
                  className="h-8 w-52 sm:w-60 rounded-lg border border-slate-200 bg-slate-50 pl-8 pr-3 text-xs text-slate-900 outline-none focus:border-blue-600 focus:bg-white"
                />
              </div>

              <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-[11px] font-semibold">
                {(
                  [
                    ['ALL', 'All'],
                    ['IN_PROGRESS', 'In Transit'],
                    ['COMPLETED', 'Completed'],
                    ['EXCURSION', 'Excursion'],
                  ] as const
                ).map(([st, label]) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setLedgerStatus(st)}
                    className={`rounded-md px-2.5 py-1 transition-colors cursor-pointer ${
                      ledgerStatus === st
                        ? 'bg-blue-600 text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1">
                <input
                  type="date"
                  aria-label="Filter trips by date"
                  value={ledgerDate}
                  onChange={(e) => setLedgerDate(e.target.value)}
                  className={`h-8 rounded-lg border px-2 font-mono text-xs cursor-pointer ${
                    ledgerDate
                      ? 'border-blue-600 bg-blue-50 text-blue-900 font-semibold'
                      : 'border-slate-200 bg-slate-50 text-slate-700'
                  }`}
                />
                {ledgerDate && (
                  <button
                    type="button"
                    onClick={() => setLedgerDate('')}
                    className="h-8 rounded-lg border border-slate-200 bg-white px-2 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 cursor-pointer"
                  >
                    All
                  </button>
                )}
              </div>

              <label className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-slate-700 cursor-pointer hover:bg-slate-100">
                <input
                  type="checkbox"
                  checked={hidePhantomLegs}
                  onChange={(e) => setHidePhantomLegs(e.target.checked)}
                  className="rounded text-blue-600"
                />
                <span>Hide Idle Drift (&lt;0.3 km)</span>
                {phantomCount > 0 && (
                  <span className="rounded bg-blue-50 px-1.5 font-mono text-[10px] text-blue-700">
                    {hidePhantomLegs ? `${phantomCount} hidden` : `${phantomCount} drift`}
                  </span>
                )}
              </label>
            </div>
          </div>

          {/* Mobile Ledger Cards (< 768px) */}
          <div className="divide-y divide-slate-200 md:hidden">
            {ledgerRows.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-500">
                No trip manifests match your filters.
              </div>
            ) : (
              ledgerRows.map((t) => {
                const veh = fleetRows.find((r) => r.device_id === t.device_id);
                return (
                  <div
                    key={t.trip_id}
                    onClick={() => handleOpenTrip(t.device_id, t.trip_id)}
                    className="p-4 text-xs space-y-1.5 bg-white hover:bg-slate-50 cursor-pointer"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-mono font-bold text-blue-700">{t.trip_id}</span>
                      <span className="font-mono text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">
                        {t.status === 'IN_PROGRESS' ? 'In Transit' : t.status}
                      </span>
                    </div>
                    <div className="font-semibold text-slate-900">
                      {t.origin} → {t.destination}
                    </div>
                    <div className="flex items-center justify-between font-mono text-[11px] text-slate-500">
                      <span>{t.device_id} · {veh?.cargo_type ?? 'Cargo'}</span>
                      <span>{Number(t.total_distance_km ?? 0).toFixed(1)} km · MKT {Number(t.mkt_temp_c ?? 0).toFixed(1)}°C</span>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Desktop Ledger Table */}
          <div className="hidden md:block overflow-x-auto bg-white">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-[11px] uppercase tracking-wider text-slate-500">
                <tr>
                  <th className="py-3 pl-5 pr-3 font-semibold">Trip &amp; Vehicle</th>
                  <th className="py-3 px-3 font-semibold">Corridor (Origin → Destination)</th>
                  <th className="py-3 px-3 font-semibold">Window &amp; Duration</th>
                  <th className="py-3 px-3 font-semibold">Distance &amp; Speed</th>
                  <th className="py-3 px-3 font-semibold">Cold-Chain Custody</th>
                  <th className="py-3 pl-3 pr-5 font-semibold text-right">Status &amp; Audit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/80">
                {ledgerRows.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-12 text-center text-slate-500">
                      {trips.length === 0
                        ? 'No trips recorded yet. Select a vehicle below or await active telemetry.'
                        : 'No trips match your current filters.'}
                    </td>
                  </tr>
                ) : (
                  ledgerRows.map((t) => {
                    const veh = fleetRows.find((r) => r.device_id === t.device_id);
                    const distKm = Number(t.total_distance_km ?? 0);
                    const isLive = t.status === 'IN_PROGRESS';
                    const isDrift = t.status === 'COMPLETED' && distKm < 0.3;
                    return (
                      <tr
                        key={t.trip_id}
                        onClick={() => handleOpenTrip(t.device_id, t.trip_id)}
                        className={`cursor-pointer transition-colors ${
                          isDrift ? 'bg-amber-50/30 hover:bg-amber-50/60' : 'bg-white hover:bg-slate-50'
                        }`}
                      >
                        <td className="py-3.5 pl-5 pr-3">
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-bold text-blue-700">{t.trip_id}</span>
                            {veh && (
                              <VehicleCargoBadge
                                vehicleName={veh.vehicle_name}
                                cargoType={veh.cargo_type}
                                compact
                              />
                            )}
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-500">
                            <span className="font-mono font-semibold text-slate-700">{t.device_id}</span>
                            {veh ? ` · ${veh.vehicle_name}` : ''}
                          </div>
                        </td>
                        <td className="py-3.5 px-3">
                          <div className="font-semibold text-slate-900">
                            {t.origin} <span className="text-slate-400">→</span> {t.destination}
                          </div>
                          {veh && (
                            <div className="mt-0.5 font-mono text-[10px] text-slate-500">
                              Band {veh.target_min_c.toFixed(1)}–{veh.target_max_c.toFixed(1)}°C
                            </div>
                          )}
                        </td>
                        <td className="py-3.5 px-3 font-mono tabular-nums">
                          <div className="font-semibold text-slate-900">
                            {formatTripTime(t.start_time)} – {t.end_time ? formatTripTime(t.end_time) : 'Live'}
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-500">
                            {t.duration_minutes} mins
                          </div>
                        </td>
                        <td className="py-3.5 px-3 font-mono tabular-nums">
                          <div className="font-bold text-slate-900">{distKm.toFixed(1)} km</div>
                          <div className="mt-0.5 text-[11px] text-slate-500">
                            Avg {Number(t.avg_speed_kmh ?? 0).toFixed(1)} km/h
                          </div>
                        </td>
                        <td className="py-3.5 px-3 font-mono tabular-nums">
                          <div className="font-bold text-slate-900">
                            MKT {t.mkt_temp_c != null ? `${Number(t.mkt_temp_c).toFixed(2)}°C` : '--'}
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-500">
                            {t.min_temp_c != null && t.max_temp_c != null
                              ? `${Number(t.min_temp_c).toFixed(1)}° – ${Number(t.max_temp_c).toFixed(1)}°C`
                              : 'Awaiting'}
                          </div>
                        </td>
                        <td className="py-3.5 pl-3 pr-5 text-right">
                          <span
                            className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-bold ${
                              isLive
                                ? 'border-blue-200 bg-blue-50 text-blue-700'
                                : t.excursion_flag
                                  ? 'border-rose-200 bg-rose-50 text-rose-700'
                                  : isDrift
                                    ? 'border-amber-200 bg-amber-50 text-amber-700'
                                    : 'border-emerald-200 bg-emerald-50 text-emerald-700'
                            }`}
                          >
                            {isLive ? 'IN TRANSIT' : isDrift ? 'IDLE DRIFT' : t.excursion_flag ? 'EXCURSION' : 'COMPLETED'}
                          </span>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {fleetRows.length > 0 && (
            <div className="border-t border-slate-200 bg-slate-50 px-5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium text-slate-500">Jump directly to vehicle corridor:</span>
              <div className="flex flex-wrap items-center gap-1.5">
                {fleetRows.map((r) => (
                  <button
                    key={r.device_id}
                    type="button"
                    onClick={() => handleOpenTrip(r.device_id)}
                    className="rounded-md border border-slate-200 bg-white px-2.5 py-1 font-mono text-[11px] font-semibold text-blue-700 hover:bg-blue-50 cursor-pointer"
                  >
                    {r.device_id} · {r.vehicle_name}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Collapsible Top Loading Docks & Worst-Sealed Units Benchmark */}
          {dockBenchmark && (dockBenchmark.worst_docks.length > 0 || dockBenchmark.worst_sealed_units.length > 0) && (
            <div className="border-t border-slate-200 bg-white">
              <button
                type="button"
                onClick={() => setBenchOpen((o) => !o)}
                className="w-full px-5 py-2.5 flex items-center justify-between text-xs font-semibold text-slate-800 hover:bg-slate-50 cursor-pointer"
              >
                <span>Top Loading Docks &amp; Fleet Seal Benchmarking</span>
                <span className="font-mono text-[11px] text-blue-600">
                  {benchOpen ? 'Hide' : 'Show'}
                </span>
              </button>
              {benchOpen && (
                <div className="grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 border-t border-slate-200 text-xs">
                  <div className="p-4 space-y-2">
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      Highest-Dwell Checkpoints / Docks
                    </div>
                    {dockBenchmark.worst_docks.length === 0 ? (
                      <div className="text-slate-400">No dock halts recorded yet.</div>
                    ) : (
                      <div className="space-y-1.5">
                        {dockBenchmark.worst_docks.map((d) => (
                          <div
                            key={d.location_name}
                            className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-1.5"
                          >
                            <span className="font-medium text-slate-800 truncate">{d.location_name}</span>
                            <div className="flex items-center gap-3 font-mono text-[11px] shrink-0 tabular-nums">
                              <span className="text-slate-600">{d.total_dwell_minutes}m ({d.halt_count}×)</span>
                              <span className={d.avg_temp_rise_c > 0.3 ? 'font-bold text-rose-600' : 'text-emerald-700'}>
                                {d.avg_temp_rise_c >= 0 ? `+${d.avg_temp_rise_c.toFixed(2)}` : d.avg_temp_rise_c.toFixed(2)}°C
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="p-4 space-y-2">
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      Fleet Seal &amp; Energy Efficiency Ranking
                    </div>
                    <div className="space-y-1.5">
                      {dockBenchmark.worst_sealed_units.map((u) => (
                        <button
                          key={u.device_id}
                          type="button"
                          onClick={() => handleOpenTrip(u.device_id)}
                          className="w-full flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50/70 hover:bg-blue-50/60 px-3 py-1.5 text-left cursor-pointer"
                        >
                          <span className="font-mono font-semibold text-blue-700 truncate">
                            {u.device_id} <span className="font-sans font-normal text-slate-600">· {u.vehicle_name}</span>
                          </span>
                          <div className="flex items-center gap-3 font-mono text-[11px] shrink-0 tabular-nums">
                            <span className="text-slate-600">
                              Leak {u.insulation_leak_index != null ? u.insulation_leak_index.toFixed(2) : '--'}
                            </span>
                            <span className="text-slate-600">
                              Duty {u.duty_cycle_pct != null ? `${u.duty_cycle_pct.toFixed(0)}%` : '--'}
                            </span>
                            <span className="font-bold text-rose-700">₹{u.estimated_waste_inr.toFixed(2)}</span>
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* VIEW 2: Balanced 58% / 42% Trip Audit & Replay */}
      {selectedVehicle && (
        <div className="bg-white">
          {/* Top Context Bar */}
          <div className="min-h-[52px] px-4 py-2 border-b border-slate-200 bg-white flex flex-wrap xl:flex-nowrap items-center justify-between gap-2">
            <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 min-w-0">
              <button
                type="button"
                onClick={() => {
                  setPlaying(false);
                  setClickedDeviceId(null);
                }}
                className="h-8 shrink-0 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 whitespace-nowrap cursor-pointer transition-colors"
              >
                <ArrowLeft className="h-3.5 w-3.5" /> All Trips
              </button>

              <div className="h-8 shrink-0 flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs">
                <Truck className="h-3.5 w-3.5 text-blue-600 shrink-0" />
                <select
                  aria-label="Select vehicle"
                  value={clickedDeviceId || ''}
                  onChange={(e) => {
                    setPlaying(false);
                    setClickedDeviceId(e.target.value);
                  }}
                  className="h-full max-w-[210px] font-mono font-bold text-blue-700 bg-transparent outline-none cursor-pointer truncate"
                >
                  {fleetRows.map((v) => (
                    <option key={v.device_id} value={v.device_id}>
                      {v.device_id} · {v.vehicle_name}
                    </option>
                  ))}
                </select>
              </div>

              {!loadingDeviceTrips && visibleDeviceTrips.length > 0 && (
                <select
                  aria-label="Select trip leg"
                  value={selectedTripId ?? ''}
                  onChange={(e) => {
                    setPlaying(false);
                    setSelectedTripId(e.target.value);
                  }}
                  className="h-8 min-w-0 max-w-full sm:max-w-[360px] rounded-lg border border-slate-200 bg-slate-50 px-2.5 font-mono text-xs font-semibold text-slate-900 outline-none focus:border-blue-600 cursor-pointer"
                >
                  {visibleDeviceTrips.map((t, idx) => {
                    const mins = Number(t.duration_minutes ?? 0);
                    const durLabel = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
                    return (
                      <option key={t.trip_id} value={t.trip_id}>
                        Leg {idx + 1} · {t.trip_id} ({Number(t.total_distance_km ?? 0).toFixed(1)} km · {durLabel})
                      </option>
                    );
                  })}
                </select>
              )}
            </div>

            <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 text-xs shrink-0">
              <div className="h-8 inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 p-1">
                <Calendar className="h-3.5 w-3.5 text-blue-600 ml-1 shrink-0" />
                <button
                  type="button"
                  onClick={() => {
                    setPlaying(false);
                    setDateFilterMode('all');
                  }}
                  className={`h-6 rounded-md px-2.5 text-[11px] font-semibold whitespace-nowrap cursor-pointer transition-colors ${
                    dateFilterMode === 'all'
                      ? 'bg-blue-600 text-white shadow-xs'
                      : 'text-slate-700 hover:bg-slate-200/70'
                  }`}
                >
                  All Dates
                </button>
                <input
                  id="trip-date-picker-v2"
                  aria-label="Custom trip date"
                  type="date"
                  value={customDate}
                  onChange={(e) => {
                    if (e.target.value) {
                      setPlaying(false);
                      setCustomDate(e.target.value);
                      setDateFilterMode('custom');
                    }
                  }}
                  className={`h-6 rounded-md border px-2 font-mono text-[11px] cursor-pointer outline-none ${
                    dateFilterMode === 'custom'
                      ? 'border-blue-600 bg-blue-50 text-blue-900 font-semibold'
                      : 'border-slate-200 bg-white text-slate-700'
                  }`}
                />
              </div>

              <button
                type="button"
                title={`Open ${selectedVehicle.device_id} Status`}
                onClick={() => onNavigateModule('vehicle-readings', true)}
                className="h-8 inline-flex items-center rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer transition-colors"
              >
                Vehicle Status
              </button>

              <div className="h-8 inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-1.5 text-[11px]">
                <span className="text-slate-500 font-medium">From</span>
                <input
                  aria-label="PDF report from date"
                  type="date"
                  value={reportFromDate}
                  onChange={(e) => setReportFromDate(e.target.value)}
                  className="h-6 rounded border border-slate-200 bg-white px-1.5 font-mono text-[11px] text-slate-800 outline-none cursor-pointer"
                />
                <span className="text-slate-400">→</span>
                <input
                  aria-label="PDF report to date"
                  type="date"
                  value={reportToDate}
                  onChange={(e) => setReportToDate(e.target.value)}
                  className="h-6 rounded border border-slate-200 bg-white px-1.5 font-mono text-[11px] text-slate-800 outline-none cursor-pointer"
                />
              </div>

              <button
                type="button"
                disabled={exportingPdf}
                onClick={() => handleExportPdf(selectedVehicle.device_id)}
                className="h-8 inline-flex items-center gap-1.5 rounded-lg bg-[#071A2F] px-3 text-xs font-semibold text-white hover:bg-slate-800 whitespace-nowrap cursor-pointer transition-colors disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5" /> {exportingPdf ? 'Generating...' : 'Export PDF'}
              </button>
            </div>
          </div>

          {/* Slim 4-Column Hairline Metric Bar */}
          <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 border-b border-slate-200 bg-slate-50/80 text-xs">
            <div className="px-4 py-3">
              <div className="text-[11px] font-medium text-slate-500">
                {selectedTrip && selectedTrip.status === 'COMPLETED' ? 'Mean Kinetic Temp (MKT)' : 'Live Temperature'}
              </div>
              <div className="mt-0.5 font-mono text-sm font-bold text-slate-900 tabular-nums">
                {selectedTrip && selectedTrip.status === 'COMPLETED'
                  ? tripDetails?.mkt_temp_c != null
                    ? `${Number(tripDetails.mkt_temp_c).toFixed(2)}°C`
                    : '--.-°C'
                  : selectedVehicle.current_temp_c != null
                    ? `${selectedVehicle.current_temp_c.toFixed(2)}°C`
                    : '--.-°C'}
              </div>
            </div>
            <div className="px-4 py-3">
              <div className="text-[11px] font-medium text-slate-500">Distance &amp; Duration</div>
              <div className="mt-0.5 font-mono text-sm font-bold text-slate-900 tabular-nums">
                {`${Number(tripDetails?.total_distance_km ?? selectedTrip?.total_distance_km ?? 0).toFixed(1)} km`}
                <span className="text-xs font-normal text-slate-500 ml-1.5">
                  ({tripDetails?.duration_minutes ?? selectedTrip?.duration_minutes ?? 0} mins)
                </span>
              </div>
            </div>
            <div className="px-4 py-3">
              <div className="text-[11px] font-medium text-slate-500">
                {selectedTrip && selectedTrip.status === 'COMPLETED'
                  ? playing || replayIdx > 0
                    ? `Replay Speed (Wp ${replayIdx + 1})`
                    : 'Trip Avg Speed'
                  : 'Live Speed'}
              </div>
              <div className="mt-0.5 font-mono text-sm font-bold text-slate-900 tabular-nums">
                {selectedTrip && selectedTrip.status === 'COMPLETED'
                  ? (playing || replayIdx > 0) && currentWp
                    ? `${Number(currentWp.speed_kmh ?? 0).toFixed(1)} km/h`
                    : `${Number(tripDetails?.avg_speed_kmh ?? selectedTrip.avg_speed_kmh ?? 0).toFixed(1)} km/h`
                  : `${(selectedVehicle.speed_kmh ?? 0).toFixed(1)} km/h`}
              </div>
            </div>
            <div className="px-4 py-3">
              <div className="text-[11px] font-medium text-slate-500">
                {selectedTrip && selectedTrip.status === 'COMPLETED' ? 'Trip Custody & Halts' : 'Status & Door Seal'}
              </div>
              <div className="mt-0.5 font-mono text-sm font-bold text-slate-900">
                {selectedTrip && selectedTrip.status === 'COMPLETED'
                  ? `${selectedTrip.excursion_flag ? 'EXCURSION' : 'COMPLETED'} · ${tripDetails?.halts.length ?? selectedTrip.halt_count ?? 0} Halts`
                  : `${selectedVehicle.status} · ${selectedVehicle.security}`}
              </div>
            </div>
          </div>

          {/* Balanced 58% / 42% Equal-Height Body */}
          <div className="grid grid-cols-1 lg:grid-cols-12">
            {/* Left Pane (58% -> 7 cols): Route Map + Docked Replay Bar */}
            <div className="lg:col-span-7 flex flex-col border-b lg:border-b-0 lg:border-r border-slate-200">
              {loadingTrip ? (
                <div className="py-24 text-center text-xs text-slate-500">
                  Loading route waypoints and corridor telemetry...
                </div>
              ) : !tripDetails ? (
                <div className="p-4 space-y-2.5">
                  <LiveFleetMap
                    mode="live"
                    fleetRows={fleetRows}
                    selectedDeviceId={selectedVehicle.device_id}
                    geofences={geofences}
                    heightClass="h-[380px] lg:h-[480px]"
                  />
                  <p className="text-xs text-slate-500">
                    Standby corridor monitoring — no scheduled trip manifest for this filter.
                  </p>
                </div>
              ) : (
                <>
                  <div className="px-4 py-2 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-slate-700 truncate">
                      {selectedTrip ? `${selectedTrip.origin} → ${selectedTrip.destination}` : selectedVehicle.address}
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setUseSmoothedPath((v) => !v)}
                        className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition-colors cursor-pointer ${
                          useSmoothedPath
                            ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                            : 'border-slate-200 bg-white text-slate-600 hover:text-slate-900'
                        }`}
                        title="Clean GPS outliers and smooth route breadcrumbs"
                      >
                        {useSmoothedPath && smoothedPathData && smoothedPathData.trip_id === selectedTripId
                          ? `Smoothed · -${smoothedPathData.compression_pct}% pts (${smoothedPathData.outliers_removed} outliers)`
                          : 'Smooth Path'}
                      </button>
                      <div className="flex items-center rounded-lg border border-slate-200 bg-white p-0.5 font-semibold">
                        {(
                          [
                            ['map', '2D Map'],
                            ['3d', '3D Replay'],
                            ['split', 'Split'],
                          ] as const
                        ).map(([mode, label]) => (
                          <button
                            key={mode}
                            type="button"
                            onClick={() => setTripViewMode(mode)}
                            className={`rounded-md px-2.5 py-1 text-[11px] cursor-pointer ${
                              tripViewMode === mode ? 'bg-blue-600 text-white' : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  <div className="p-3 flex-1">
                    {tripViewMode === 'map' && (
                      <LiveFleetMap
                        mode="trip"
                        tripWaypoints={activeWaypoints}
                        tripHalts={tripDetails.halts}
                        geofences={geofences}
                        replayIndex={Math.min(replayIdx, Math.max(0, activeWaypoints.length - 1))}
                        isPlaying={playing}
                        heightClass="h-[380px] lg:h-[460px]"
                        focusedLabel={selectedVehicle.device_id}
                        focusedVehicleName={selectedVehicle.vehicle_name}
                        focusedCargoType={selectedVehicle.cargo_type}
                        focusedConnectivity={selectedVehicle.connectivity}
                        focusedTargetMin={selectedVehicle.target_min_c}
                        focusedTargetMax={selectedVehicle.target_max_c}
                      />
                    )}
                    {tripViewMode === '3d' && (
                      <Viewport3D
                        mode="replay"
                        telemetry={replayTelemetry}
                        heightClass="h-[380px] lg:h-[460px]"
                      />
                    )}
                    {tripViewMode === 'split' && (
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        <LiveFleetMap
                          mode="trip"
                          tripWaypoints={activeWaypoints}
                          tripHalts={tripDetails.halts}
                          geofences={geofences}
                          replayIndex={Math.min(replayIdx, Math.max(0, activeWaypoints.length - 1))}
                          isPlaying={playing}
                          heightClass="h-[360px] lg:h-[460px]"
                          focusedLabel={selectedVehicle.device_id}
                          focusedVehicleName={selectedVehicle.vehicle_name}
                          focusedCargoType={selectedVehicle.cargo_type}
                          focusedConnectivity={selectedVehicle.connectivity}
                          focusedTargetMin={selectedVehicle.target_min_c}
                          focusedTargetMax={selectedVehicle.target_max_c}
                        />
                        <Viewport3D
                          mode="replay"
                          telemetry={replayTelemetry}
                          heightClass="h-[360px] lg:h-[460px]"
                        />
                      </div>
                    )}
                  </div>

                  {/* Docked Bottom Replay Bar */}
                  <div className="px-4 py-2.5 border-t border-slate-200 bg-slate-50/90 flex flex-wrap items-center gap-2.5 text-xs">
                    <button
                      type="button"
                      onClick={() => {
                        if (!playing && replayIdx >= activeWaypoints.length - 1) setReplayIdx(0);
                        setPlaying((p) => !p);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-3 py-1.5 font-semibold text-white hover:bg-blue-700 cursor-pointer shrink-0"
                    >
                      {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                      {playing ? 'Pause' : 'Play'}
                    </button>

                    <div className="flex items-center rounded-md border border-slate-200 bg-white p-0.5 font-mono text-[11px]">
                      {([1, 2, 5, 10] as const).map((mult) => (
                        <button
                          key={mult}
                          type="button"
                          onClick={() => setSpeedMult(mult)}
                          className={`rounded px-2 py-0.5 cursor-pointer ${
                            speedMult === mult ? 'bg-blue-600 text-white font-semibold' : 'text-slate-600'
                          }`}
                        >
                          {mult}x
                        </button>
                      ))}
                    </div>

                    <input
                      type="range"
                      min={0}
                      max={Math.max(0, activeWaypoints.length - 1)}
                      value={Math.min(replayIdx, Math.max(0, activeWaypoints.length - 1))}
                      onChange={(e) => {
                        setPlaying(false);
                        setReplayIdx(Number(e.target.value));
                      }}
                      aria-label="Trip replay timeline"
                      className="flex-1 min-w-[120px] accent-blue-600 cursor-pointer"
                    />

                    {currentWp && (
                      <span className="font-mono text-[11px] font-semibold text-slate-700 bg-white border border-slate-200 rounded-md px-2 py-1 tabular-nums">
                        {formatTripTime(currentWp.timestamp)} ·{' '}
                        {currentWp.cargo_temp_c != null ? `${Number(currentWp.cargo_temp_c).toFixed(1)}°C` : '--'} ·{' '}
                        {Number(currentWp.speed_kmh ?? 0).toFixed(0)} km/h
                      </span>
                    )}
                  </div>
                </>
              )}
            </div>

            {/* Right Pane (42% -> 5 cols): Single Tabbed Audit Panel */}
            <div className="lg:col-span-5 flex flex-col bg-white">
              <div className="flex border-b border-slate-200 bg-slate-50 px-3 pt-2 gap-1 text-xs font-semibold">
                {(
                  [
                    ['telemetry', 'Telemetry & MKT'],
                    ['geofences', 'Geofences'],
                    ['events', `Halts & Events (${tripDetails?.halts.length ?? 0})`],
                    ['optimizer', 'Route Optimizer'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setSubtab(id)}
                    className={`rounded-t-lg border-b-2 px-3 py-2 transition-colors cursor-pointer ${
                      subtab === id
                        ? 'border-blue-600 bg-white text-blue-700'
                        : 'border-transparent text-slate-500 hover:text-slate-900'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="flex-1 overflow-y-auto p-4 max-h-[560px]">
                {subtab === 'telemetry' && (
                  <div className="space-y-4">
                    {!tripDetails || tripDetails.waypoints.length === 0 ? (
                      <div className="py-12 text-center text-xs text-slate-500">
                        Select a trip leg with recorded waypoints to inspect the dual-trace chart.
                      </div>
                    ) : (
                      <>
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-bold text-slate-900">Chamber Temp (°C) &amp; Speed (km/h)</span>
                          <span className="font-mono text-[11px] text-slate-500">
                            {tripDetails.waypoints.length} waypoints
                          </span>
                        </div>
                        {(() => {
                          const wps = tripDetails.waypoints;
                          const W = 500;
                          const H = 200;
                          const padL = 36;
                          const padR = 36;
                          const padT = 16;
                          const padB = 24;
                          const plotW = W - padL - padR;
                          const plotH = H - padT - padB;
                          const validTemps = wps.map((w) => Number(w.cargo_temp_c)).filter((n) => Number.isFinite(n));
                          const bMin = selectedVehicle.target_min_c;
                          const bMax = selectedVehicle.target_max_c;
                          const yMin = Math.floor(Math.min(...validTemps, bMin) - 1);
                          const yMax = Math.ceil(Math.max(...validTemps, bMax) + 1);
                          const sMax = Math.max(60, ...wps.map((w) => Number(w.speed_kmh ?? 0)));
                          const xS = (i: number) => padL + (wps.length === 1 ? plotW / 2 : (i / (wps.length - 1)) * plotW);
                          const yT = (v: number) => padT + plotH - ((v - yMin) / Math.max(0.5, yMax - yMin)) * plotH;
                          const ySpd = (v: number) => padT + plotH - (v / sMax) * plotH;
                          const tempPts = wps.map((w, i) => `${xS(i).toFixed(1)},${yT(Number(w.cargo_temp_c ?? bMin)).toFixed(1)}`).join(' ');
                          const spdPts = wps.map((w, i) => `${xS(i).toFixed(1)},${ySpd(Number(w.speed_kmh ?? 0)).toFixed(1)}`).join(' ');
                          const curX = xS(Math.min(wps.length - 1, replayIdx));
                          const curY = yT(Number(currentWp?.cargo_temp_c ?? bMin));
                          const hoveredWp = chartHoverIdx !== null ? wps[chartHoverIdx] : null;
                          const inBandCount = validTemps.filter((t) => t >= bMin && t <= bMax).length;
                          const inBandPct = validTemps.length > 0 ? (inBandCount / validTemps.length) * 100 : null;
                          const minWpT = validTemps.length > 0 ? Math.min(...validTemps) : null;
                          const maxWpT = validTemps.length > 0 ? Math.max(...validTemps) : null;
                          const maxWpSpd = Math.max(0, ...wps.map((w) => Number(w.speed_kmh ?? 0)));

                          return (
                            <>
                              <div
                                className="relative rounded-xl border border-slate-200 bg-slate-50 p-2.5"
                                onMouseLeave={() => setChartHoverIdx(null)}
                              >
                                {hoveredWp && chartHoverIdx !== null && (
                                  <div className="pointer-events-none absolute right-3 top-2 z-20 rounded-lg border border-slate-700 bg-slate-900/95 px-2.5 py-1.5 font-mono text-[11px] text-slate-100 shadow-lg">
                                    <div className="font-bold text-sky-300">
                                      Wp {chartHoverIdx + 1} · {formatTripTime(hoveredWp.timestamp)}
                                    </div>
                                    <div>
                                      {hoveredWp.cargo_temp_c != null ? `${Number(hoveredWp.cargo_temp_c).toFixed(2)}°C` : '--'} ·{' '}
                                      {Number(hoveredWp.speed_kmh ?? 0).toFixed(1)} km/h
                                    </div>
                                  </div>
                                )}
                                <svg viewBox={`0 0 ${W} ${H}`} className="h-48 w-full select-none cursor-crosshair">
                                  <rect x={padL} y={yT(bMax)} width={plotW} height={Math.max(2, yT(bMin) - yT(bMax))} fill="#dcfce7" opacity="0.7" />
                                  <line x1={padL} y1={yT(bMax)} x2={W - padR} y2={yT(bMax)} stroke="#059669" strokeWidth="1" strokeDasharray="4 4" />
                                  <line x1={padL} y1={yT(bMin)} x2={W - padR} y2={yT(bMin)} stroke="#059669" strokeWidth="1" strokeDasharray="4 4" />
                                  <text x={padL - 5} y={yT(bMax) + 3} textAnchor="end" className="fill-blue-700 font-mono text-[9px]">{bMax}°</text>
                                  <text x={padL - 5} y={yT(bMin) + 3} textAnchor="end" className="fill-blue-700 font-mono text-[9px]">{bMin}°</text>
                                  <polyline points={spdPts} fill="none" stroke="#059669" strokeWidth="1.5" strokeDasharray="4 4" opacity="0.8" />
                                  <polyline points={tempPts} fill="none" stroke="#2563eb" strokeWidth="2.2" strokeLinejoin="round" />
                                  <line x1={curX} y1={padT} x2={curX} y2={H - padB} stroke="#2563eb" strokeWidth="1.4" strokeDasharray="3 3" />
                                  <circle cx={curX} cy={curY} r="4" fill="#2563eb" stroke="#ffffff" strokeWidth="1.5" />
                                  {chartHoverIdx !== null && hoveredWp && (
                                    <line
                                      x1={xS(chartHoverIdx)}
                                      y1={padT}
                                      x2={xS(chartHoverIdx)}
                                      y2={H - padB}
                                      stroke="rgba(15, 23, 42, 0.35)"
                                      strokeWidth="1"
                                    />
                                  )}
                                  {wps.map((_, i) => (
                                    <rect
                                      key={`whit-${i}`}
                                      x={xS(i) - plotW / Math.max(4, wps.length * 2)}
                                      y={padT}
                                      width={plotW / Math.max(2, wps.length)}
                                      height={plotH}
                                      fill="transparent"
                                      onMouseEnter={() => setChartHoverIdx(i)}
                                      onClick={() => {
                                        setPlaying(false);
                                        setReplayIdx(i);
                                      }}
                                    />
                                  ))}
                                </svg>
                                <div className="mt-1 text-center font-mono text-[10px] text-slate-500">
                                  Click any point on chart to scrub map &amp; 3D replay
                                </div>
                              </div>

                              {/* Trip Custody Summary Card */}
                              <div className="grid grid-cols-2 gap-2.5 rounded-xl border border-slate-200 bg-slate-50 p-3 font-mono text-xs">
                                <div>
                                  <div className="font-sans text-[10px] text-slate-500">In-Band Compliance</div>
                                  <div className={`mt-0.5 font-bold tabular-nums ${inBandPct != null && inBandPct >= 95 ? 'text-emerald-700' : 'text-amber-700'}`}>
                                    {inBandPct != null ? `${inBandPct.toFixed(1)}%` : '--'}
                                  </div>
                                </div>
                                <div>
                                  <div className="font-sans text-[10px] text-slate-500">Min / Max Chamber</div>
                                  <div className="mt-0.5 font-bold text-slate-900 tabular-nums">
                                    {minWpT != null && maxWpT != null ? `${minWpT.toFixed(1)}° – ${maxWpT.toFixed(1)}°C` : '--'}
                                  </div>
                                </div>
                                <div>
                                  <div className="font-sans text-[10px] text-slate-500">Mean Kinetic Temp</div>
                                  <div className="mt-0.5 font-bold text-blue-700 tabular-nums">
                                    {tripDetails.mkt_temp_c != null ? `${Number(tripDetails.mkt_temp_c).toFixed(2)}°C` : '--'}
                                  </div>
                                </div>
                                <div>
                                  <div className="font-sans text-[10px] text-slate-500">Peak Speed</div>
                                  <div className="mt-0.5 font-bold text-slate-900 tabular-nums">
                                    {maxWpSpd.toFixed(1)} km/h
                                  </div>
                                </div>
                              </div>
                            </>
                          );
                        })()}
                      </>
                    )}
                  </div>
                )}

                {subtab === 'geofences' && (
                  <GeofencePanel
                    geofences={geofences}
                    fleetRows={fleetRows}
                    gfName={gfName}
                    setGfName={setGfName}
                    gfDevice={gfDevice}
                    setGfDevice={setGfDevice}
                    gfLat={gfLat}
                    setGfLat={setGfLat}
                    gfLng={gfLng}
                    setGfLng={setGfLng}
                    gfRadius={gfRadius}
                    setGfRadius={setGfRadius}
                    creatingGf={creatingGf}
                    gfError={gfError}
                    onCreateGeofence={handleCreateGeofence}
                    onDeleteGeofence={handleDeleteGeofence}
                  />
                )}

                {subtab === 'events' && (
                  <div className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white text-xs">
                    {!tripDetails || tripDetails.halts.length === 0 ? (
                      <div className="p-5 text-slate-500">
                        No unscheduled halts detected on this corridor manifest.
                      </div>
                    ) : (
                      tripDetails.halts.map((h, i) => {
                        const jumpToHalt = () => {
                          if (!tripDetails.waypoints.length || !h.start_time) return;
                          const targetMs = new Date(h.start_time).getTime();
                          if (isNaN(targetMs)) return;
                          let bestIdx = 0;
                          let bestDiff = Infinity;
                          tripDetails.waypoints.forEach((wp, idx) => {
                            const ms = wp.timestamp ? new Date(wp.timestamp).getTime() : NaN;
                            if (!isNaN(ms)) {
                              const diff = Math.abs(ms - targetMs);
                              if (diff < bestDiff) {
                                bestDiff = diff;
                                bestIdx = idx;
                              }
                            }
                          });
                          setPlaying(false);
                          setReplayIdx(bestIdx);
                        };

                        return (
                          <button
                            key={i}
                            type="button"
                            onClick={jumpToHalt}
                            className="w-full text-left flex items-center justify-between px-4 py-3 hover:bg-blue-50/60 transition-colors cursor-pointer"
                          >
                            <div className="flex items-center gap-3">
                              <MapPin className="h-4 w-4 text-amber-600 shrink-0" />
                              <div>
                                <div className="font-medium text-slate-900">{h.location_name}</div>
                                <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-500">
                                  <span className="font-semibold text-amber-800 bg-amber-50 px-1.5 py-0.5 rounded border border-amber-200">
                                    {formatTripTime(h.start_time)} – {formatTripTime(h.end_time)}
                                  </span>
                                  <span>{h.duration_minutes} mins</span>
                                </div>
                              </div>
                            </div>
                            <div className="font-mono font-semibold text-slate-800 tabular-nums">
                              {h.start_temp_c != null && h.end_temp_c != null
                                ? `${Number(h.start_temp_c).toFixed(1)}° → ${Number(h.end_temp_c).toFixed(1)}°C`
                                : '--'}
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                )}

                {subtab === 'optimizer' && (
                  <div className="space-y-3 text-xs">
                    <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="font-semibold text-slate-900">Thermally-Aware Multi-Stop Optimizer</div>
                        <div className="text-[11px] text-slate-500">
                          Nearest-Neighbor + 2-Opt weighted by distance &amp; FEFO cargo urgency
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={handleRunRouteOptimizer}
                        disabled={loadingRouteOpt}
                        className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
                      >
                        {loadingRouteOpt ? 'Optimizing...' : routeOptData ? 'Re-Optimize' : 'Optimize Stop Order'}
                      </button>
                    </div>

                    {routeOptData ? (
                      <div className="space-y-3">
                        <div className="grid grid-cols-3 gap-2">
                          <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-2.5">
                            <div className="text-[10px] font-semibold uppercase text-emerald-700">Distance Saved</div>
                            <div className="mt-0.5 font-mono text-sm font-bold text-emerald-900 tabular-nums">
                              {routeOptData.distance_saved_km.toFixed(1)} km ({routeOptData.distance_saved_pct}%)
                            </div>
                          </div>
                          <div className="rounded-lg border border-blue-200 bg-blue-50/70 p-2.5">
                            <div className="text-[10px] font-semibold uppercase text-blue-700">Time Saved</div>
                            <div className="mt-0.5 font-mono text-sm font-bold text-blue-900 tabular-nums">
                              {routeOptData.time_saved_min.toFixed(1)} min
                            </div>
                          </div>
                          <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-2.5">
                            <div className="text-[10px] font-semibold uppercase text-amber-800">Cooling Saved</div>
                            <div className="mt-0.5 font-mono text-sm font-bold text-amber-900 tabular-nums">
                              ₹{routeOptData.estimated_cost_saved_inr.toFixed(0)}
                            </div>
                          </div>
                        </div>

                        <div className="rounded-lg border border-slate-200 bg-white p-3 space-y-2">
                          <div className="flex items-center justify-between">
                            <span className="font-semibold text-slate-800">
                              Optimized Sequence ({routeOptData.optimized_distance_km.toFixed(1)} km vs {routeOptData.baseline_distance_km.toFixed(1)} km baseline)
                            </span>
                            <button
                              type="button"
                              onClick={() => setPreviewOptOnMap((v) => !v)}
                              className={`rounded-md border px-2 py-1 text-[11px] font-semibold cursor-pointer ${
                                previewOptOnMap
                                  ? 'border-blue-300 bg-blue-50 text-blue-700'
                                  : 'border-slate-200 bg-white text-slate-600 hover:text-slate-900'
                              }`}
                            >
                              {previewOptOnMap ? 'Showing on Map' : 'Preview on Map'}
                            </button>
                          </div>
                          <ol className="space-y-1.5">
                            <li className="flex items-center gap-2 text-slate-600">
                              <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-slate-200 font-mono text-[10px] font-bold text-slate-700">
                                0
                              </span>
                              <span className="font-medium text-slate-800">{routeOptData.origin.name}</span>
                              <span className="text-[10px] text-slate-400">Origin</span>
                            </li>
                            {routeOptData.optimized_stops.map((st, idx) => (
                              <li key={`${st.name}-${idx}`} className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                  <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-blue-600 font-mono text-[10px] font-bold text-white">
                                    {idx + 1}
                                  </span>
                                  <span className="font-medium text-slate-900">{st.name}</span>
                                </div>
                                {st.urgency_score ? (
                                  <span className="rounded bg-amber-50 px-1.5 py-0.5 font-mono text-[10px] text-amber-800 border border-amber-200">
                                    Urgency {st.urgency_score.toFixed(1)}
                                  </span>
                                ) : null}
                              </li>
                            ))}
                          </ol>
                        </div>
                      </div>
                    ) : (
                      <div className="rounded-lg border border-dashed border-slate-200 p-5 text-center text-slate-500">
                        Click <strong>Optimize Stop Order</strong> to sequence your geofenced delivery stops by shortest distance and thermal urgency.
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
