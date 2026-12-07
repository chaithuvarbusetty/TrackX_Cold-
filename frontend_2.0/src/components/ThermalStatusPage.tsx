import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  ShieldAlert,
  WifiOff,
} from 'lucide-react';
import type {
  FleetOverviewPayload,
  FleetTableRow,
  ModuleId,
  TemperatureForecast,
  TempTrendPoint,
} from '../shared/types';
import { evaluateVehicleThermalFlow } from '../utils/thermalFlow';
import { CargoHeroBanner, VehicleCargoBadge } from './CargoShell';
import { AiForecastChart, Temp24hChart } from './RealtimeCharts';
import { Viewport3D } from './LazyViewport3D';

interface ThermalStatusPageProps {
  overview: FleetOverviewPayload;
  selectedDeviceId: string;
  onSelectDevice: (deviceId: string) => void;
  onNavigateModule: (mod: ModuleId, openDetail?: boolean) => void;
  onExportCsv: (deviceId: string) => void;
  forecast: TemperatureForecast;
  nowMs?: number;
}

function formatLiveAge(lastSeenMs?: number, nowMs?: number): { label: string; fresh: boolean } {
  if (!lastSeenMs || lastSeenMs <= 0) return { label: 'No packets yet', fresh: false };
  const refNow = nowMs && nowMs > 0 ? nowMs : Date.now();
  const sec = Math.max(0, Math.floor((refNow - lastSeenMs) / 1000));
  if (sec < 60) return { label: `Updated ${sec}s ago`, fresh: sec <= 15 };
  const min = Math.floor(sec / 60);
  if (min < 60) return { label: `Updated ${min}m ${sec % 60}s ago`, fresh: false };
  return { label: `Updated ${Math.floor(min / 60)}h ago`, fresh: false };
}

export const ThermalStatusPage: React.FC<ThermalStatusPageProps> = ({
  overview,
  selectedDeviceId,
  onSelectDevice,
  onNavigateModule,
  onExportCsv,
  forecast,
  nowMs,
}) => {
  const { fleet_table, temperature_trend_24h, total_db_rows } = overview;
  const activeIdx = Math.max(
    0,
    fleet_table.findIndex((r) => r.device_id === selectedDeviceId)
  );
  const currentRow: FleetTableRow | undefined =
    fleet_table[activeIdx] ?? fleet_table[0];

  const evalResult = currentRow ? evaluateVehicleThermalFlow(currentRow) : null;
  const stage = evalResult?.stage ?? 'OPTIMAL';

  const thermalTelemetry = useMemo(() => {
    if (!currentRow || !evalResult) return null;
    const rawTemp = currentRow.current_temp_c;
    const temp =
      rawTemp !== null && rawTemp !== undefined && !isNaN(Number(rawTemp))
        ? Number(rawTemp)
        : null;
    const minT = evalResult.criticalLowC ?? 2.0;
    const maxT = evalResult.criticalHighC ?? 8.0;
    const tempBand =
      temp === null
        ? 'optimal'
        : temp > maxT
          ? 'above_critical'
          : temp < minT
            ? 'below_critical'
            : 'optimal';
    const isAlert =
      stage === 'CRITICAL' ||
      (temp !== null && (temp > maxT || temp < minT)) ||
      currentRow.security === 'OPEN';
    return {
      callsign: currentRow.device_id,
      temperatureC: temp,
      tempBand: tempBand as 'optimal' | 'above_critical' | 'below_critical',
      doorState: (currentRow.security === 'OPEN' ? 'open' : 'closed') as 'open' | 'closed',
      compressorActive: currentRow.compressor_active ?? true,
      speedKmh: currentRow.speed_kmh != null ? Number(currentRow.speed_kmh) : 0,
      vehicleMoving: (currentRow.speed_kmh ?? 0) > 1.0,
      isAlertActive: isAlert,
      isDoorTampered: currentRow.security === 'OPEN',
      accentHex: 0x0d9488,
      cutawayEnabled: true,
      cameraPreset: 'node' as const,
    };
  }, [currentRow, evalResult, stage]);

  const [auditMode, setAuditMode] = useState<'live' | 'date'>('live');
  const [auditDate, setAuditDate] = useState<string>(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  });
  const [histLoading, setHistLoading] = useState(false);
  const [histAi, setHistAi] = useState<{
    forecast: TemperatureForecast;
    recent_temps: number[];
    hourly_trend: TempTrendPoint[];
    window_summary: {
      packet_count: number;
      min_temp_c: number | null;
      max_temp_c: number | null;
      avg_temp_c: number | null;
      door_open_events: number;
      excursion_packets: number;
    };
  } | null>(null);

  const activeDeviceId = currentRow?.device_id;

  useEffect(() => {
    if (auditMode !== 'date' || !auditDate || !activeDeviceId) return;
    const [y, m, d] = auditDate.split('-').map(Number);
    if (!y || !m || !d) return;
    const fromMs = new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
    const toMs = new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
    let cancelled = false;
    setHistLoading(true);
    fetch(
      `/api/v1/ai/${encodeURIComponent(activeDeviceId)}/latest?from_ms=${fromMs}&to_ms=${toMs}`
    )
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        setHistAi({
          forecast: data.temperature_forecast,
          recent_temps: data.recent_temps ?? [],
          hourly_trend: data.hourly_trend ?? [],
          window_summary: data.window_summary,
        });
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setHistLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [auditMode, auditDate, activeDeviceId]);

  if (!currentRow || !evalResult || !thermalTelemetry) {
    return (
      <div className="surface-panel rounded-xl p-8 text-center text-sm text-slate-600">
        No fleet units available for thermal evaluation.
      </div>
    );
  }

  const warningOrCriticalUnits = fleet_table.filter((r) => {
    const ev = evaluateVehicleThermalFlow(r);
    return ev.stage === 'WARNING' || ev.stage === 'CRITICAL';
  });

  const handlePrev = () => {
    const nextIdx = (activeIdx - 1 + fleet_table.length) % fleet_table.length;
    onSelectDevice(fleet_table[nextIdx].device_id);
  };

  const handleNext = () => {
    const nextIdx = (activeIdx + 1) % fleet_table.length;
    onSelectDevice(fleet_table[nextIdx].device_id);
  };

  return (
    <div className="space-y-6">
      <CargoHeroBanner moduleId="thermal-status">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-3">
              <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
                Vehicle Thermal Status
              </h1>
              <span className="font-mono text-xs font-medium text-slate-500 tabular-nums">
                Page {activeIdx + 1} of {fleet_table.length}
              </span>
            </div>
            <p className="mt-1 text-sm text-slate-600">
              Individual thermal decision flowchart per vehicle to isolate chamber warnings, critical excursions, and compressor performance.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {warningOrCriticalUnits.length > 0 && (
              <button
                type="button"
                onClick={() => onSelectDevice(warningOrCriticalUnits[0].device_id)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-semibold text-amber-800 hover:bg-amber-100 cursor-pointer whitespace-nowrap shrink-0"
              >
                <AlertTriangle className="h-3.5 w-3.5" />
                Focus Warning ({warningOrCriticalUnits.length})
              </button>
            )}
            <button
              type="button"
              onClick={handlePrev}
              aria-label="Previous vehicle page"
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer whitespace-nowrap shrink-0"
            >
              <ChevronLeft className="h-3.5 w-3.5" /> Prev
            </button>
            <button
              type="button"
              onClick={handleNext}
              aria-label="Next vehicle page"
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer whitespace-nowrap shrink-0"
            >
              Next <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Vehicle Page Selector Strip */}
        <div
          role="tablist"
          aria-label="Vehicle thermal status pages"
          className={`mt-5 grid grid-cols-1 gap-3 ${fleet_table.length === 1 ? 'sm:grid-cols-1 max-w-sm' : fleet_table.length === 2 ? 'sm:grid-cols-2 max-w-2xl' : 'sm:grid-cols-3'}`}
        >
          {fleet_table.map((row, idx) => {
            const ev = evaluateVehicleThermalFlow(row);
            const isSelected = row.device_id === currentRow.device_id;
            const isReal = row.device_id === 'GW-001';
            const hasTemp = row.current_temp_c !== null && row.current_temp_c !== undefined && !isNaN(row.current_temp_c);
            const stageColor =
              ev.stage === 'CRITICAL'
                ? 'text-rose-600'
                : ev.stage === 'WARNING'
                  ? 'text-amber-600'
                  : ev.stage === 'OFFLINE'
                    ? 'text-slate-500'
                    : 'text-emerald-700';

            return (
              <button
                key={row.device_id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                onClick={() => onSelectDevice(row.device_id)}
                className={`rounded-lg border px-3.5 py-3 text-left transition-colors cursor-pointer ${
                  isSelected
                    ? 'border-blue-600 bg-blue-50/90 shadow-xs'
                    : 'border-slate-200 bg-white hover:border-slate-300'
                }`}
              >
                <div className="flex items-center justify-between font-mono text-[11px]">
                  <div className="flex items-center gap-1.5">
                    <span className="font-bold text-slate-900">{row.device_id}</span>
                    {isReal && row.connectivity === 'ONLINE' && (
                      <span className="rounded bg-cyan-100 px-1 py-0.2 text-[9px] font-bold text-cyan-800 border border-cyan-300">
                        LIVE IOT
                      </span>
                    )}
                  </div>
                  <span className="text-slate-400">Unit {idx + 1} of {fleet_table.length}</span>
                </div>
                <div className="mt-1 font-mono text-base font-bold text-slate-900 tabular-nums">
                  {hasTemp ? `${row.current_temp_c!.toFixed(2)}°C` : '--.-°C (Standby)'}
                </div>
                <div className={`mt-1 font-mono text-[11px] font-semibold ${stageColor}`}>
                  {isReal && !hasTemp ? 'PROBE STANDBY (NULL)' : ev.stage}
                </div>
              </button>
            );
          })}
        </div>
      </CargoHeroBanner>

      {/* Main Flowchart Canvas */}
      <section className="surface-panel rounded-xl p-6 space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-3">
              <span className="font-mono text-lg font-bold text-blue-700">
                {currentRow.device_id}
              </span>
              <span className="font-display text-lg font-semibold text-slate-900">
                {currentRow.vehicle_name}
              </span>
              <VehicleCargoBadge
                vehicleName={currentRow.vehicle_name}
                cargoType={currentRow.cargo_type}
                compact
              />
              <span
                className={`font-mono text-xs font-bold ${
                  stage === 'CRITICAL'
                    ? 'text-rose-600'
                    : stage === 'WARNING'
                      ? 'text-amber-600'
                      : stage === 'OFFLINE'
                        ? 'text-slate-500'
                        : 'text-emerald-700'
                }`}
              >
                Status: {stage}
              </span>
            </div>
            <p className="text-xs text-slate-600">{evalResult.reason}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onExportCsv(currentRow.device_id)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Download className="h-3.5 w-3.5" /> Export {currentRow.device_id} CSV
            </button>
            <button
              type="button"
              onClick={() => onNavigateModule('help')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer whitespace-nowrap shrink-0"
            >
              Material Temp Standards
            </button>
            <button
              type="button"
              onClick={() => onNavigateModule('vehicle-readings', true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-700 cursor-pointer whitespace-nowrap shrink-0"
            >
              Open {currentRow.device_id} Status
            </button>
          </div>
        </div>

        {/* 3-Step Horizontal Input Pipeline */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-11 items-center">
          <div className="surface-row rounded-lg p-4 lg:col-span-3">
            <div className="text-xs font-semibold text-blue-700">
              1. Cargo Transport Target
            </div>
            <div className="mt-1.5">
              <VehicleCargoBadge
                vehicleName={currentRow.vehicle_name}
                cargoType={currentRow.cargo_type}
              />
            </div>
            <div className="mt-3 flex items-center justify-between font-mono text-xs tabular-nums border-t border-slate-200 pt-2.5">
              <div>
                <div className="text-[11px] text-slate-500">Maintain</div>
                <div className="font-semibold text-emerald-700">
                  {evalResult.criticalLowC.toFixed(1)}–{evalResult.criticalHighC.toFixed(1)}°C
                </div>
              </div>
              <div className="text-right">
                <div className="text-[11px] text-slate-500">Warn At</div>
                <div className="font-semibold text-amber-600">
                  ≥{evalResult.warningHighC.toFixed(1)}°C
                </div>
              </div>
            </div>
          </div>

          <div className="hidden lg:flex justify-center lg:col-span-1">
            <svg width="44" height="24" viewBox="0 0 44 24" aria-hidden="true">
              <line x1="2" y1="12" x2="36" y2="12" stroke="#2563eb" strokeWidth="2" />
              <polygon points="35,7 43,12 35,17" fill="#2563eb" />
            </svg>
          </div>

          <div className="surface-row rounded-lg p-4 lg:col-span-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-blue-700">
                2. Live Chamber Reading
              </span>
              {(() => {
                const age = formatLiveAge(currentRow.last_seen_ms, nowMs);
                return (
                  <span className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${age.fresh ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-slate-100 text-slate-600 border border-slate-200'}`}>
                    <span className={`h-1.5 w-1.5 rounded-full ${age.fresh ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400'}`} />
                    {age.label}
                  </span>
                );
              })()}
            </div>
            <div className="mt-1 flex items-baseline gap-2.5 font-mono tabular-nums">
              <span className="text-2xl font-bold text-slate-900">
                {currentRow.current_temp_c !== null && currentRow.current_temp_c !== undefined
                  ? `${currentRow.current_temp_c.toFixed(2)}°C`
                  : '--.-°C'}
              </span>
              {currentRow.current_temp_c === null ? (
                <span className="text-xs font-semibold text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded">
                  Probe Standby / Unlinked
                </span>
              ) : (
                <span className="text-xs text-slate-500">
                  {forecast.rate_c_per_min >= 0 ? '+' : ''}
                  {forecast.rate_c_per_min.toFixed(3)}°/min
                </span>
              )}
            </div>
            <div className="mt-3 flex items-center justify-between font-mono text-xs text-slate-600 border-t border-slate-200 pt-2.5">
              <span>Door: {currentRow.security}</span>
              <span>Cooling: {currentRow.compressor_active ? 'Active' : 'Standby'}</span>
            </div>
          </div>

          <div className="hidden lg:flex justify-center lg:col-span-1">
            <svg width="44" height="24" viewBox="0 0 44 24" aria-hidden="true">
              <line x1="2" y1="12" x2="36" y2="12" stroke="#2563eb" strokeWidth="2" />
              <polygon points="35,7 43,12 35,17" fill="#2563eb" />
            </svg>
          </div>

          <div className="surface-row rounded-lg p-4 lg:col-span-3">
            <div className="text-xs font-semibold text-blue-700">
              3. Threshold Decision Gate
            </div>
            <div className="mt-1 text-sm font-semibold text-slate-900">
              Limits, Drift &amp; Seal Check
            </div>
            <div className="mt-3 space-y-1 font-mono text-xs tabular-nums border-t border-slate-200 pt-2.5">
              <div className="flex justify-between">
                <span className="text-slate-500">Critical Limits</span>
                <span className="font-semibold text-rose-600">
                  &lt;{evalResult.criticalLowC.toFixed(1)}° or &gt;{evalResult.criticalHighC.toFixed(1)}°
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">+30m Forecast</span>
                <span className="font-semibold text-blue-700">
                  {forecast.predicted_30m_c !== null
                    ? `${forecast.predicted_30m_c.toFixed(2)}°C`
                    : 'Calibrating'}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Flowchart Branch Lines */}
        <div className="hidden lg:block px-12">
          <svg viewBox="0 0 900 44" className="h-11 w-full" aria-hidden="true">
            <line x1="450" y1="0" x2="450" y2="16" stroke="#94a3b8" strokeWidth="2" />
            <line x1="150" y1="16" x2="750" y2="16" stroke="#cbd5e1" strokeWidth="2" />

            <line
              x1="150"
              y1="16"
              x2="150"
              y2="40"
              stroke={stage === 'OPTIMAL' ? '#059669' : '#cbd5e1'}
              strokeWidth={stage === 'OPTIMAL' ? '3' : '1.5'}
            />
            <polygon
              points="145,35 150,43 155,35"
              fill={stage === 'OPTIMAL' ? '#059669' : '#cbd5e1'}
            />

            <line
              x1="450"
              y1="16"
              x2="450"
              y2="40"
              stroke={stage === 'WARNING' ? '#d97706' : '#cbd5e1'}
              strokeWidth={stage === 'WARNING' ? '3' : '1.5'}
            />
            <polygon
              points="445,35 450,43 455,35"
              fill={stage === 'WARNING' ? '#d97706' : '#cbd5e1'}
            />

            <line
              x1="750"
              y1="16"
              x2="750"
              y2="40"
              stroke={stage === 'CRITICAL' || stage === 'OFFLINE' ? '#e11d48' : '#cbd5e1'}
              strokeWidth={stage === 'CRITICAL' || stage === 'OFFLINE' ? '3' : '1.5'}
            />
            <polygon
              points="745,35 750,43 755,35"
              fill={stage === 'CRITICAL' || stage === 'OFFLINE' ? '#e11d48' : '#cbd5e1'}
            />
          </svg>
        </div>

        {/* 3 Outcome Path Cards */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <div
            className={`rounded-lg border p-4 transition-opacity ${
              stage === 'OPTIMAL'
                ? 'border-emerald-400 bg-emerald-50/90'
                : 'border-slate-200 bg-slate-50 opacity-55'
            }`}
          >
            <div className="flex items-center justify-between text-xs font-bold text-emerald-700">
              <span className="inline-flex items-center gap-1.5">
                <CheckCircle2 className="h-4 w-4" /> Optimal Transport
              </span>
              {stage === 'OPTIMAL' && <span>ACTIVE</span>}
            </div>
            <div className="mt-2 font-mono text-xs text-slate-800 tabular-nums">
              {evalResult.warningLowC.toFixed(1)}°C – {evalResult.warningHighC.toFixed(1)}°C · Door Sealed
            </div>
            <p className="mt-1.5 text-xs text-slate-600">
              {stage === 'OPTIMAL'
                ? evalResult.mitigation
                : 'Chamber remains well inside GDP temperature band.'}
            </p>
          </div>

          <div
            className={`rounded-lg border p-4 transition-opacity ${
              stage === 'WARNING'
                ? 'border-amber-400 bg-amber-50/95'
                : 'border-slate-200 bg-slate-50 opacity-55'
            }`}
          >
            <div className="flex items-center justify-between text-xs font-bold text-amber-700">
              <span className="inline-flex items-center gap-1.5">
                <AlertTriangle className="h-4 w-4" /> Thermal Warning
              </span>
              {stage === 'WARNING' && <span>ACTIVE</span>}
            </div>
            <div className="mt-2 font-mono text-xs text-slate-800 tabular-nums">
              ≤{evalResult.warningLowC.toFixed(1)}°C or ≥{evalResult.warningHighC.toFixed(1)}°C · Drift Alert
            </div>
            <p className="mt-1.5 text-xs text-slate-600">
              {stage === 'WARNING'
                ? evalResult.mitigation
                : 'Pre-breach drift detected prior to critical threshold.'}
            </p>
          </div>

          <div
            className={`rounded-lg border p-4 transition-opacity ${
              stage === 'CRITICAL' || stage === 'OFFLINE'
                ? 'border-rose-400 bg-rose-50/95'
                : 'border-slate-200 bg-slate-50 opacity-55'
            }`}
          >
            <div className="flex items-center justify-between text-xs font-bold text-rose-700">
              <span className="inline-flex items-center gap-1.5">
                {stage === 'OFFLINE' ? (
                  <WifiOff className="h-4 w-4" />
                ) : (
                  <ShieldAlert className="h-4 w-4" />
                )}
                {stage === 'OFFLINE' ? 'Signal Offline' : 'Critical Excursion'}
              </span>
              {(stage === 'CRITICAL' || stage === 'OFFLINE') && <span>ACTIVE</span>}
            </div>
            <div className="mt-2 font-mono text-xs text-slate-800 tabular-nums">
              &lt;{evalResult.criticalLowC.toFixed(1)}°C or &gt;{evalResult.criticalHighC.toFixed(1)}°C · Door Open
            </div>
            <p className="mt-1.5 text-xs text-slate-600">
              {stage === 'CRITICAL' || stage === 'OFFLINE'
                ? evalResult.mitigation
                : 'Immediate alert escalation and CSV audit preservation.'}
            </p>
          </div>
        </div>

        {/* 3D Cutaway Chamber & Sensor Probe Node Twin */}
        <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/60 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-display text-sm font-bold text-slate-900">
                Chamber Internal Cutaway &amp; Telemetry Node Twin ({currentRow.device_id})
              </h3>
              <p className="text-xs text-slate-500">
                Direct view into refrigerated hold with real-time temperature illumination and wireless node beacon
              </p>
            </div>
            <span className="font-mono text-xs font-semibold text-blue-700">
              Cutaway Mode Active · Node Preset
            </span>
          </div>

          <Viewport3D
            mode="thermal"
            telemetry={thermalTelemetry}
            heightClass="h-[360px]"
            showCutawayToggle={true}
          />
        </div>
      </section>

      {/* Bottom Row: Thermal AI Window Selector + 24h Envelope + AI Forecast */}
      <div className="surface-panel rounded-xl px-5 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <Calendar className="h-4 w-4 text-blue-600" />
          <span className="font-semibold text-slate-700">Thermal AI Window:</span>
          <button
            type="button"
            onClick={() => setAuditMode('live')}
            className={`rounded-md px-2.5 py-1 font-medium transition-colors cursor-pointer ${
              auditMode === 'live'
                ? 'bg-blue-600 text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}
          >
            Live Stream
          </button>
          <input
            type="date"
            aria-label="Select past date for AI thermal audit"
            value={auditDate}
            onChange={(e) => {
              if (e.target.value) {
                setAuditDate(e.target.value);
                setAuditMode('date');
              }
            }}
            className={`h-8 rounded-md border px-2 font-mono text-xs cursor-pointer ${
              auditMode === 'date'
                ? 'border-blue-600 bg-blue-50 text-blue-900 font-semibold'
                : 'border-slate-300 bg-white text-slate-700'
            }`}
          />
          {histLoading && (
            <span className="text-slate-500 animate-pulse font-mono">Analyzing {auditDate}...</span>
          )}
        </div>

        {auditMode === 'date' && histAi?.window_summary && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-slate-600 tabular-nums">
            <span>
              Packets: <strong className="text-slate-900">{histAi.window_summary.packet_count}</strong>
            </span>
            <span>
              Range:{' '}
              <strong className="text-slate-900">
                {histAi.window_summary.min_temp_c != null ? `${histAi.window_summary.min_temp_c.toFixed(1)}°C` : '--'}
                {' – '}
                {histAi.window_summary.max_temp_c != null ? `${histAi.window_summary.max_temp_c.toFixed(1)}°C` : '--'}
              </strong>
            </span>
            <span>
              Door Opens:{' '}
              <strong className={histAi.window_summary.door_open_events > 0 ? 'text-amber-700' : 'text-slate-900'}>
                {histAi.window_summary.door_open_events}
              </strong>
            </span>
            <span>
              Excursions:{' '}
              <strong className={histAi.window_summary.excursion_packets > 0 ? 'text-rose-600' : 'text-emerald-700'}>
                {histAi.window_summary.excursion_packets}
              </strong>
            </span>
          </div>
        )}
      </div>

      {(() => {
        const activeForecast = auditMode === 'date' && histAi ? histAi.forecast : forecast;
        const activeTrend = auditMode === 'date' && histAi ? histAi.hourly_trend : temperature_trend_24h;
        const activeRecentTemps =
          auditMode === 'date' && histAi
            ? histAi.recent_temps
            : (currentRow.history_temps || []).filter((t): t is number => t !== null && !isNaN(t));

        return (
          <section className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            <div className="surface-panel rounded-xl p-5 lg:col-span-7">
              <div className="mb-3 flex items-center justify-between">
                <div>
                  <h2 className="font-display text-base font-semibold text-slate-900">
                    {auditMode === 'date'
                      ? `${currentRow.device_id} Thermal Envelope (${auditDate})`
                      : '24-Hour Fleet Thermal Envelope'}
                  </h2>
                  <p className="text-xs text-slate-500">
                    {auditMode === 'date'
                      ? `${histAi?.window_summary.packet_count ?? 0} packets analyzed for ${auditDate}`
                      : `Aggregated across ${total_db_rows.toLocaleString()} stored telemetry packets`}
                  </p>
                </div>
                <span className="font-mono text-xs font-semibold text-emerald-700">
                  {currentRow.target_min_c.toFixed(1)}–{currentRow.target_max_c.toFixed(1)}°C Band
                </span>
              </div>
              {activeTrend.length === 0 ? (
                <div className="py-16 text-center text-xs text-slate-500">
                  No thermal readings recorded for {currentRow.device_id} on {auditDate}.
                </div>
              ) : (
                <Temp24hChart data={activeTrend} />
              )}
            </div>

            <div className="surface-panel rounded-xl p-5 lg:col-span-5 flex flex-col justify-between">
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <div>
                    <h2 className="font-display text-base font-semibold text-slate-900">
                      {auditMode === 'date' ? `Historical AI Audit (${auditDate})` : 'Predictive Excursion Horizon'}
                    </h2>
                    <p className="text-xs text-slate-500">
                      {auditMode === 'date' ? `Post-mortem for ${currentRow.device_id}` : `Projection for ${currentRow.device_id}`}
                    </p>
                  </div>
                  <span
                    className={`font-mono text-xs font-bold ${
                      activeForecast.risk_level === 'HIGH'
                        ? 'text-rose-600'
                        : activeForecast.risk_level === 'MODERATE'
                          ? 'text-amber-600'
                          : 'text-emerald-700'
                    }`}
                  >
                    {activeForecast.risk_level} ({activeForecast.excursion_risk_pct}%)
                  </span>
                </div>
                <AiForecastChart
                  recentTemps={activeRecentTemps}
                  forecast={activeForecast}
                  targetMaxC={currentRow.target_max_c}
                />
              </div>

              <div className="mt-3 grid grid-cols-3 gap-4 border-t border-slate-200 pt-3 font-mono text-xs tabular-nums">
                <div>
                  <div className="text-[11px] text-slate-500">+15 min</div>
                  <div className="font-bold text-slate-900">
                    {activeForecast.predicted_15m_c !== null ? `${activeForecast.predicted_15m_c.toFixed(2)}°C` : '--'}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">+30 min</div>
                  <div className="font-bold text-blue-700">
                    {activeForecast.predicted_30m_c !== null ? `${activeForecast.predicted_30m_c.toFixed(2)}°C` : '--'}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">Slope</div>
                  <div className="font-bold text-slate-900">
                    {activeForecast.rate_c_per_min >= 0 ? '+' : ''}
                    {activeForecast.rate_c_per_min.toFixed(3)}°/m
                  </div>
                </div>
              </div>

              <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50/80 p-3 text-xs space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-slate-700">
                    Root Cause:{' '}
                    <span className="text-slate-900">{activeForecast.root_cause || 'Nominal Cooling'}</span>
                  </span>
                  <span
                    className={`rounded px-2 py-0.5 font-mono text-[11px] font-bold ${
                      activeForecast.minutes_to_breach === 0
                        ? 'bg-rose-100 text-rose-700'
                        : activeForecast.minutes_to_breach != null
                          ? 'bg-amber-100 text-amber-800'
                          : 'bg-emerald-100 text-emerald-800'
                    }`}
                  >
                    {activeForecast.minutes_to_breach === 0
                      ? 'Threshold Breached'
                      : activeForecast.minutes_to_breach != null
                        ? `Breach in ~${activeForecast.minutes_to_breach.toFixed(1)}m`
                        : 'Stable Window'}
                  </span>
                </div>
                {activeForecast.contributing_factors && activeForecast.contributing_factors.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {activeForecast.contributing_factors.map((f, i) => (
                      <span
                        key={i}
                        className="rounded border border-slate-200 bg-white px-2 py-0.5 font-mono text-[10px] text-slate-600"
                      >
                        {f}
                      </span>
                    ))}
                  </div>
                )}
                <p className="text-[11px] text-slate-600 leading-relaxed">{activeForecast.recommendation}</p>
              </div>
            </div>
          </section>
        );
      })()}
    </div>
  );
};
