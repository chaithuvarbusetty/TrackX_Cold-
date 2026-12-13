import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  ChevronLeft,
  ChevronRight,
  Cpu,
  Download,
} from 'lucide-react';
import type {
  FleetOverviewPayload,
  FleetTableRow,
  ModuleId,
  Phase2AiPayload,
  TemperatureForecast,
  TempTrendPoint,
} from '../../shared/types';
import { apiFetchJson } from '../../api/client';
import { Phase2AiBento } from './Phase2AiBento';
import { evaluateVehicleThermalFlow } from '../../utils/thermalFlow';
import { formatDurationCompact } from '../../utils/formatters';
import { CargoHeroBanner, VehicleCargoBadge } from '../../components/layout/CargoShell';
import { AiForecastChart, Temp24hChart } from '../../components/charts/RealtimeCharts';
import { Viewport3D } from '../../components/three/LazyViewport3D';

interface ThermalStatusPageProps {
  overview: FleetOverviewPayload;
  selectedDeviceId: string;
  onSelectDevice: (deviceId: string) => void;
  onNavigateModule: (mod: ModuleId, openDetail?: boolean) => void;
  onExportCsv: (deviceId: string) => void;
  onOpenMlops?: () => void;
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
  onOpenMlops,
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

  const [twinHorizon, setTwinHorizon] = useState<'now' | '30m' | '60m'>('now');

  const thermalTelemetry = useMemo(() => {
    if (!currentRow || !evalResult) return null;
    const rawTemp = currentRow.current_temp_c;
    const baseTemp =
      rawTemp !== null && rawTemp !== undefined && !isNaN(Number(rawTemp))
        ? Number(rawTemp)
        : null;
    const temp =
      twinHorizon === '30m' && forecast.predicted_30m_c != null
        ? Number(forecast.predicted_30m_c)
        : twinHorizon === '60m' && forecast.predicted_60m_c != null
          ? Number(forecast.predicted_60m_c)
          : baseTemp;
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
      (twinHorizon === 'now' && stage === 'CRITICAL') ||
      (temp !== null && (temp > maxT || temp < minT)) ||
      currentRow.security === 'OPEN';
    return {
      callsign: currentRow.device_id,
      temperatureC: temp,
      tempBand: tempBand as 'optimal' | 'above_critical' | 'below_critical',
      doorState: (currentRow.security === 'OPEN' ? 'open' : 'closed') as 'open' | 'closed',
      compressorActive: currentRow.connectivity !== 'OFFLINE' && (currentRow.compressor_active ?? true),
      speedKmh: currentRow.speed_kmh != null ? Number(currentRow.speed_kmh) : 0,
      vehicleMoving: currentRow.connectivity !== 'OFFLINE' && (currentRow.speed_kmh ?? 0) > 1.0,
      isAlertActive: isAlert,
      isDoorTampered: currentRow.security === 'OPEN',
      accentHex: 0x0d9488,
      cutawayEnabled: true,
      cameraPreset: 'node' as const,
    };
  }, [currentRow, evalResult, stage, twinHorizon, forecast.predicted_30m_c, forecast.predicted_60m_c]);

  const [auditMode, setAuditMode] = useState<'live' | 'date' | 'csv'>('live');
  const [csvBox, setCsvBox] = useState<string>('vaccine');
  const [csvScenario, setCsvScenario] = useState<'excursion' | 'door_open' | 'power_fault' | 'latest'>('excursion');
  const [csvTargetBounds, setCsvTargetBounds] = useState<{ min: number; max: number }>({ min: 2.0, max: 8.0 });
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
    phase2?: Phase2AiPayload | null;
  } | null>(null);
  const [livePhase2, setLivePhase2] = useState<Phase2AiPayload | null>(null);
  const [livePhase2Loading, setLivePhase2Loading] = useState(false);

  const activeDeviceId = currentRow?.device_id;

  useEffect(() => {
    if (!activeDeviceId || auditMode !== 'live') return;
    let cancelled = false;
    setLivePhase2Loading(true);
    apiFetchJson<{ phase2?: Phase2AiPayload | null }>(
      `/api/v1/ai/${encodeURIComponent(activeDeviceId)}/latest`
    )
      .then((data) => {
        if (!cancelled) setLivePhase2(data.phase2 ?? null);
      })
      .catch(() => {
        if (!cancelled) setLivePhase2(null);
      })
      .finally(() => {
        if (!cancelled) setLivePhase2Loading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeDeviceId, auditMode, currentRow?.seq]);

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
          phase2: data.phase2 ?? null,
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

  useEffect(() => {
    if (auditMode !== 'csv') return;
    let cancelled = false;
    setHistLoading(true);
    apiFetchJson<{
      target_min_c?: number;
      target_max_c?: number;
      temperature_forecast: TemperatureForecast;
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
      phase2?: Phase2AiPayload | null;
    }>(`/api/v1/ai/sandbox/csv-test?box_name=${encodeURIComponent(csvBox)}&scenario=${encodeURIComponent(csvScenario)}`)
      .then((data) => {
        if (cancelled) return;
        setCsvTargetBounds({
          min: data.target_min_c ?? 2.0,
          max: data.target_max_c ?? 8.0,
        });
        setHistAi({
          forecast: data.temperature_forecast,
          recent_temps: data.recent_temps ?? [],
          hourly_trend: data.hourly_trend ?? [],
          window_summary: data.window_summary,
          phase2: data.phase2 ?? null,
        });
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setHistLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [auditMode, csvBox, csvScenario]);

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
    <div className="space-y-5">
      <CargoHeroBanner moduleId="thermal-status">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-3">
              <h1 className="font-display text-xl font-bold tracking-tight text-slate-900 sm:text-2xl">
                Vehicle Thermal Status
              </h1>
              <span className="rounded-md bg-white/80 border border-slate-200 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-600 tabular-nums">
                {activeIdx + 1} / {fleet_table.length}
              </span>
            </div>
            <p className="mt-0.5 text-xs sm:text-sm text-slate-600">
              Chamber thermal decision flow, AI excursion forecast, and cold-chain physics per vehicle.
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

        {/* Vehicle Page Selector Grid */}
        <div
          role="tablist"
          aria-label="Vehicle thermal status pages"
          className={`mt-4 grid gap-3 ${
            fleet_table.length <= 1
              ? 'grid-cols-1'
              : fleet_table.length === 2
                ? 'grid-cols-1 sm:grid-cols-2'
                : fleet_table.length === 4
                  ? 'grid-cols-1 sm:grid-cols-2 xl:grid-cols-4'
                  : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3'
          }`}
        >
          {fleet_table.map((row) => {
            const ev = evaluateVehicleThermalFlow(row);
            const isSelected = row.device_id === currentRow.device_id;
            const isReal = !row.device_id.startsWith('SIM-');
            const hasTemp =
              row.current_temp_c !== null &&
              row.current_temp_c !== undefined &&
              !isNaN(row.current_temp_c);
            const displayStage =
              row.connectivity === 'ONLINE' && !hasTemp ? 'PROBE STANDBY' : ev.stage;
            const badgeStyle =
              ev.stage === 'CRITICAL'
                ? 'bg-rose-50 text-rose-700 border-rose-200'
                : ev.stage === 'WARNING'
                  ? 'bg-amber-50 text-amber-700 border-amber-200'
                  : ev.stage === 'OFFLINE'
                    ? 'bg-slate-100 text-slate-600 border-slate-200'
                    : 'bg-emerald-50 text-emerald-700 border-emerald-200';

            return (
              <button
                key={row.device_id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                onClick={() => onSelectDevice(row.device_id)}
                className={`rounded-xl border p-3.5 text-left transition-all cursor-pointer ${
                  isSelected
                    ? 'border-blue-600 bg-sky-50/70 ring-2 ring-blue-600/15 shadow-xs'
                    : 'border-slate-200/90 bg-white/80 hover:bg-white hover:border-slate-300'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="font-mono text-sm font-bold text-slate-900">
                      {row.device_id}
                    </span>
                    {isReal && row.connectivity === 'ONLINE' && (
                      <span className="rounded bg-cyan-100 px-1.5 py-0.5 font-mono text-[9px] font-bold text-cyan-800 border border-cyan-300">
                        LIVE
                      </span>
                    )}
                  </div>
                  <span
                    className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${badgeStyle}`}
                  >
                    {displayStage}
                  </span>
                </div>

                <div className="mt-0.5 truncate text-xs text-slate-500">
                  {row.vehicle_name} · {row.cargo_type}
                </div>

                <div className="mt-2.5 flex items-baseline justify-between gap-2 border-t border-slate-200/70 pt-2">
                  <span className="font-mono text-base font-bold text-slate-900 tabular-nums">
                    {hasTemp ? `${row.current_temp_c!.toFixed(2)}°C` : '--.-°C'}
                  </span>
                  <span className="font-mono text-[11px] font-medium text-slate-500 tabular-nums">
                    {row.target_min_c.toFixed(1)}–{row.target_max_c.toFixed(1)}°C
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </CargoHeroBanner>

      {/* Main Flowchart Canvas */}
      <section className="surface-panel rounded-xl p-5 space-y-5">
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

        {/* Compact Live Telemetry & Threshold Summary Strip */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="surface-row rounded-lg p-3.5">
            <div className="text-[11px] font-semibold text-slate-500">Target Band</div>
            <div className="mt-1 font-mono text-base font-bold text-emerald-700 tabular-nums">
              {evalResult.criticalLowC.toFixed(1)}–{evalResult.criticalHighC.toFixed(1)}°C
            </div>
            <div className="mt-0.5 font-mono text-[11px] text-amber-700 tabular-nums">
              Warn ≤{evalResult.warningLowC.toFixed(1)}° or ≥{evalResult.warningHighC.toFixed(1)}°C
            </div>
          </div>

          <div className="surface-row rounded-lg p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-slate-500">Chamber Reading</span>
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
            <div className="mt-1 flex items-baseline gap-2 font-mono tabular-nums">
              <span className="text-xl font-bold text-slate-900">
                {currentRow.current_temp_c !== null && currentRow.current_temp_c !== undefined
                  ? `${currentRow.current_temp_c.toFixed(2)}°C`
                  : '--.-°C'}
              </span>
              {currentRow.current_temp_c !== null && (
                <span className="text-[11px] text-slate-500">
                  {forecast.rate_c_per_min >= 0 ? '+' : ''}
                  {forecast.rate_c_per_min.toFixed(3)}°/m
                </span>
              )}
            </div>
          </div>

          <div className="surface-row rounded-lg p-3.5">
            <div className="text-[11px] font-semibold text-slate-500">Door, Cooling &amp; +30m</div>
            {currentRow.connectivity === 'OFFLINE' ? (
              <>
                <div className="mt-1 flex items-center gap-2 font-mono text-xs font-semibold text-slate-500">
                  <span>Last known: {currentRow.security}</span>
                  <span className="text-slate-300">·</span>
                  <span>Cooling Offline</span>
                </div>
                <div className="mt-1 font-mono text-[11px] text-slate-500 tabular-nums">
                  Silent {formatDurationCompact(currentRow.packet_age_sec)} ago
                </div>
              </>
            ) : (
              <>
                <div className="mt-1 flex items-center gap-2 font-mono text-sm font-bold text-slate-900">
                  <span>Door {currentRow.security}</span>
                  <span className="text-slate-300">·</span>
                  <span className={currentRow.compressor_active ? 'text-blue-700' : 'text-amber-700'}>
                    {currentRow.compressor_active ? 'Cooling ON' : 'Standby'}
                  </span>
                </div>
                <div className="mt-0.5 font-mono text-[11px] text-blue-700 tabular-nums">
                  +30m Forecast:{' '}
                  {forecast.predicted_30m_c !== null
                    ? `${forecast.predicted_30m_c.toFixed(2)}°C`
                    : 'Calibrating'}
                </div>
              </>
            )}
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
            <div className="flex flex-wrap items-center gap-2">
              <div
                role="group"
                aria-label="Twin predictive horizon"
                className="inline-flex items-center rounded-lg border border-slate-200 bg-white p-0.5 font-mono text-[11px] font-semibold"
              >
                {(
                  [
                    ['now', 'Now'],
                    ['30m', '+30m'],
                    ['60m', '+60m'],
                  ] as const
                ).map(([h, label]) => (
                  <button
                    key={h}
                    type="button"
                    onClick={() => setTwinHorizon(h)}
                    className={`rounded-md px-2.5 py-1 transition-colors cursor-pointer ${
                      twinHorizon === h
                        ? 'bg-blue-600 text-white shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span className="font-mono text-xs font-semibold text-blue-700">
                {twinHorizon === 'now'
                  ? 'Live Cutaway'
                  : `Projected +${twinHorizon}`}
              </span>
            </div>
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
          <button
            type="button"
            onClick={() => setAuditMode('csv')}
            className={`rounded-md px-2.5 py-1 font-medium transition-colors cursor-pointer ${
              auditMode === 'csv'
                ? 'bg-emerald-600 text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}
          >
            Test CSV (cold_box_test)
          </button>
          {auditMode === 'csv' && (
            <>
              <select
                aria-label="Select CSV cargo box"
                value={csvBox}
                onChange={(e) => setCsvBox(e.target.value)}
                className="h-8 rounded-md border border-emerald-500 bg-emerald-50 px-2 font-mono text-xs text-emerald-900 cursor-pointer"
              >
                <option value="vaccine">vaccine (2–8°C)</option>
                <option value="frozen_food">frozen_food (-25 to -18°C)</option>
                <option value="fresh_meat">fresh_meat (0–4°C)</option>
                <option value="leafy_vegetables">leafy_vegetables (0–2°C)</option>
                <option value="tomato_ripe">tomato_ripe (8–10°C)</option>
                <option value="beverages">beverages (4–8°C)</option>
                <option value="antibiotic_suspension">antibiotic_suspension (2–8°C)</option>
              </select>
              <select
                aria-label="Select CSV scenario"
                value={csvScenario}
                onChange={(e) => setCsvScenario(e.target.value as 'excursion' | 'door_open' | 'power_fault' | 'latest')}
                className="h-8 rounded-md border border-emerald-500 bg-emerald-50 px-2 font-mono text-xs text-emerald-900 cursor-pointer"
              >
                <option value="excursion">Excursion Window</option>
                <option value="door_open">Door Open Event</option>
                <option value="power_fault">Power Fault Event</option>
                <option value="latest">Latest Window</option>
              </select>
            </>
          )}
          {histLoading && (
            <span className="text-slate-500 animate-pulse font-mono">
              {auditMode === 'csv' ? `Testing ${csvBox}...` : `Analyzing ${auditDate}...`}
            </span>
          )}
        </div>
        {onOpenMlops && (
          <button
            type="button"
            onClick={onOpenMlops}
            className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 font-mono text-[11px] font-semibold text-emerald-800 hover:bg-emerald-100 transition-colors cursor-pointer"
          >
            <Cpu className="h-3.5 w-3.5 text-emerald-600" />
            Model Health
          </button>
        )}

        {(auditMode === 'date' || auditMode === 'csv') && histAi?.window_summary && (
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
        const isHistOrCsv = (auditMode === 'date' || auditMode === 'csv') && Boolean(histAi);
        const activeForecast = isHistOrCsv && histAi ? histAi.forecast : forecast;
        const activeTrend = isHistOrCsv && histAi ? histAi.hourly_trend : temperature_trend_24h;
        const activeRecentTemps =
          isHistOrCsv && histAi
            ? histAi.recent_temps
            : (currentRow.history_temps || []).filter((t): t is number => t !== null && !isNaN(t));
        const activeTargetMin = auditMode === 'csv' ? csvTargetBounds.min : currentRow.target_min_c;
        const activeTargetMax = auditMode === 'csv' ? csvTargetBounds.max : currentRow.target_max_c;
        const activeLabel = auditMode === 'csv' ? `CSV-${csvBox}` : currentRow.device_id;

        return (
          <div className="space-y-6">
            <Phase2AiBento
              phase2={isHistOrCsv && histAi ? (histAi.phase2 ?? null) : livePhase2}
              loading={auditMode !== 'live' ? histLoading : livePhase2Loading}
            />
            <section className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            <div className="surface-panel rounded-xl p-5 lg:col-span-7">
              <div className="mb-3 flex items-center justify-between">
                <div>
                  <h2 className="font-display text-base font-semibold text-slate-900">
                    {auditMode === 'csv'
                      ? `CSV Sandbox Thermal Envelope (${csvBox} · ${csvScenario})`
                      : auditMode === 'date'
                        ? `${currentRow.device_id} Thermal Envelope (${auditDate})`
                        : '24-Hour Fleet Thermal Envelope'}
                  </h2>
                  <p className="text-xs text-slate-500">
                    {auditMode === 'csv'
                      ? `${histAi?.window_summary.packet_count ?? 0} rows from cold_box_test.csv`
                      : auditMode === 'date'
                        ? `${histAi?.window_summary.packet_count ?? 0} packets analyzed for ${auditDate}`
                        : `Aggregated across ${total_db_rows.toLocaleString()} stored telemetry packets`}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {activeRecentTemps.length > 0 && (
                    <>
                      <span className="rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-800 tabular-nums">
                        In-Band:{' '}
                        {(
                          (activeRecentTemps.filter(
                            (t) => t >= activeTargetMin && t <= activeTargetMax
                          ).length /
                            activeRecentTemps.length) *
                          100
                        ).toFixed(0)}
                        %
                      </span>
                      <span className="rounded-md border border-slate-200 bg-slate-100 px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-700 tabular-nums">
                        MKT{' '}
                        {(
                          activeRecentTemps.reduce((a, b) => a + b, 0) /
                          activeRecentTemps.length
                        ).toFixed(1)}
                        °C
                      </span>
                    </>
                  )}
                  <span className="rounded-md border border-sky-200 bg-sky-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-sky-700">
                    {activeTargetMin.toFixed(1)}–{activeTargetMax.toFixed(1)}°C Band
                  </span>
                </div>
              </div>
              {activeTrend.length === 0 ? (
                <div className="py-16 text-center text-xs text-slate-500">
                  No thermal readings recorded for {activeLabel}.
                </div>
              ) : (
                <Temp24hChart
                  data={activeTrend}
                  targetMinC={activeTargetMin}
                  targetMaxC={activeTargetMax}
                />
              )}
            </div>

            <div className="surface-panel rounded-xl p-5 lg:col-span-5 flex flex-col justify-between">
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <div>
                    <h2 className="font-display text-base font-semibold text-slate-900">
                      {auditMode === 'csv'
                        ? `CSV AI Evaluation (${csvBox})`
                        : auditMode === 'date'
                          ? `Historical AI Audit (${auditDate})`
                          : 'Predictive Excursion Horizon'}
                    </h2>
                    <p className="text-xs text-slate-500">
                      {auditMode === 'csv'
                        ? `cold_box_test.csv · ${csvScenario}`
                        : auditMode === 'date'
                          ? `Post-mortem for ${currentRow.device_id}`
                          : `Projection for ${currentRow.device_id}`}
                    </p>
                  </div>
                  <span
                    className={`rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-bold ${
                      activeForecast.minutes_to_breach === 0 || activeForecast.risk_level === 'HIGH'
                        ? 'border-rose-200 bg-rose-50 text-rose-700'
                        : activeForecast.minutes_to_breach != null || activeForecast.risk_level === 'MODERATE'
                          ? 'border-amber-200 bg-amber-50 text-amber-700'
                          : 'border-emerald-200 bg-emerald-50 text-emerald-700'
                    }`}
                  >
                    {activeForecast.minutes_to_breach === 0
                      ? `${activeForecast.risk_level} · Breached`
                      : activeForecast.minutes_to_breach != null
                        ? `${activeForecast.risk_level} · ~${activeForecast.minutes_to_breach.toFixed(0)}m`
                        : `${activeForecast.risk_level} · Safe > 60m`}
                  </span>
                </div>
                <AiForecastChart
                  recentTemps={activeRecentTemps}
                  productCoreSeries={
                    (isHistOrCsv && histAi ? histAi.phase2 : livePhase2)?.coldchain_metrics
                      ?.product_core_series ?? []
                  }
                  forecast={activeForecast}
                  targetMinC={activeTargetMin}
                  targetMaxC={activeTargetMax}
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
          </div>
        );
      })()}
    </div>
  );
};
