import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Download,
  Pause,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  Unlock,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import type {
  DeviceRecord,
  FleetTableRow,
  SimulationActionType,
  TelemetryPoint,
} from '../../shared/types';
import { formatRelativeAge } from '../../utils/formatters';
import { evaluateVehicleThermalFlow } from '../../utils/thermalFlow';
import {
  CargoHeroBanner,
  SignalStrengthDisplay,
  VehicleCargoBadge,
} from '../../components/layout/CargoShell';
import { LiveOscilloscopeChart, MiniSparkline } from '../../components/charts/RealtimeCharts';
import { Viewport3D } from '../../components/three/LazyViewport3D';
import { EditDeviceModal, RegisterDeviceModal } from './DeviceModals';

interface VehicleReadingsPageProps {
  fleetRows: FleetTableRow[];
  devices: DeviceRecord[];
  selectedDeviceId: string;
  onSelectDevice: (deviceId: string) => void;
  detailOpen: boolean;
  onDetailOpenChange: (open: boolean) => void;
  liveHistory: TelemetryPoint[];
  streamPaused: boolean;
  onAction: (action: SimulationActionType) => Promise<void>;
  onExportCsv: (deviceId: string, fromMs?: number, toMs?: number) => void;
  onRegisterDevice: (payload: {
    device_id: string;
    imei: string;
    vehicle_name: string;
    cargo_type: string;
    target_min_c: number;
    target_max_c: number;
    sampling_interval_sec: number;
    reefer_class?: string;
  }) => Promise<void>;
  onUpdateDevice?: (
    deviceId: string,
    payload: {
      vehicle_name?: string;
      cargo_type?: string;
      target_min_c?: number;
      target_max_c?: number;
      sampling_interval_sec?: number;
      imei?: string;
      reefer_class?: string;
      shelf_life_days?: number | null;
      cargo_loaded_at_ms?: number | null;
    }
  ) => Promise<void>;
  onDeleteDevice?: (deviceId: string) => Promise<void>;
  nowMs: number;
}

function toDatetimeLocalValue(ms: number): string {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000);
  return d.toISOString().slice(0, 16);
}

type PresetWindow = 'live' | '1h' | '6h' | '24h' | 'all' | 'custom';

export const VehicleReadingsPage: React.FC<VehicleReadingsPageProps> = ({
  fleetRows,
  devices,
  selectedDeviceId,
  onSelectDevice,
  detailOpen,
  onDetailOpenChange,
  liveHistory,
  streamPaused,
  onAction,
  onExportCsv,
  onRegisterDevice,
  onUpdateDevice,
  onDeleteDevice,
  nowMs,
}) => {
  const [search, setSearch] = useState('');
  const [preset, setPreset] = useState<PresetWindow>('live');
  const [fromInput, setFromInput] = useState(() =>
    toDatetimeLocalValue(Date.now() - 3600 * 1000)
  );
  const [toInput, setToInput] = useState(() => toDatetimeLocalValue(Date.now()));
  const [queriedHistory, setQueriedHistory] = useState<TelemetryPoint[] | null>(null);
  const [loadingWindow, setLoadingWindow] = useState(false);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [pageIdx, setPageIdx] = useState(0);
  const [busyAction, setBusyAction] = useState<SimulationActionType | null>(null);

  // Register device modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [newId, setNewId] = useState('');
  const [newImei, setNewImei] = useState('');
  const [newName, setNewName] = useState('');
  const [newCargo, setNewCargo] = useState('');
  const [newMin, setNewMin] = useState('');
  const [newMax, setNewMax] = useState('');
  const [newReeferClass, setNewReeferClass] = useState('HEAVY_TRAILER');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const openRegisterModal = () => {
    setNewId('');
    setNewImei('');
    setNewName('');
    setNewCargo('');
    setNewMin('');
    setNewMax('');
    setFormError(null);
    setModalOpen(true);
  };

  // Edit / Delete vehicle modal state
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editTargetId, setEditTargetId] = useState('');
  const [editName, setEditName] = useState('');
  const [editCargo, setEditCargo] = useState('');
  const [editMin, setEditMin] = useState('2.0');
  const [editMax, setEditMax] = useState('8.0');
  const [editImei, setEditImei] = useState('');
  const [editReeferClass, setEditReeferClass] = useState('HEAVY_TRAILER');
  const [editShelfLifeDays, setEditShelfLifeDays] = useState('');
  const [resetLoadClock, setResetLoadClock] = useState(false);
  const [editSubmitting, setEditSubmitting] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  const selectedRow =
    fleetRows.find((r) => r.device_id === selectedDeviceId) ?? fleetRows[0];
  const selectedDevice =
    devices.find((d) => d.device_id === selectedDeviceId) ?? null;

  const openEditModalFor = (devId: string) => {
    const row = fleetRows.find((r) => r.device_id === devId) || selectedRow;
    const dev = devices.find((d) => d.device_id === devId) || selectedDevice;
    setEditTargetId(devId);
    setEditName(row?.vehicle_name || dev?.vehicle_name || devId);
    setEditCargo(row?.cargo_type || dev?.cargo_type || 'mRNA Vaccines (2–8°C)');
    setEditMin(String(row?.target_min_c ?? dev?.target_min_c ?? 2.0));
    setEditMax(String(row?.target_max_c ?? dev?.target_max_c ?? 8.0));
    setEditImei(dev?.imei || '');
    setEditReeferClass(dev?.reefer_class || 'HEAVY_TRAILER');
    setEditShelfLifeDays(dev?.shelf_life_days != null ? String(dev.shelf_life_days) : '');
    setResetLoadClock(false);
    setConfirmDelete(false);
    setIsDeleting(false);
    setEditError(null);
    setEditModalOpen(true);
  };

  async function handleSubmitEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!onUpdateDevice) return;
    setEditSubmitting(true);
    setEditError(null);
    try {
      await onUpdateDevice(editTargetId, {
        vehicle_name: editName.trim(),
        cargo_type: editCargo.trim(),
        target_min_c: Number(editMin),
        target_max_c: Number(editMax),
        imei: editImei.trim(),
        reefer_class: editReeferClass,
        shelf_life_days: editShelfLifeDays.trim() ? Number(editShelfLifeDays) : null,
        ...(resetLoadClock ? { cargo_loaded_at_ms: Date.now() } : {}),
      });
      setEditModalOpen(false);
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Failed to update vehicle');
    } finally {
      setEditSubmitting(false);
    }
  }

  async function handleDelete(deviceId: string) {
    if (!onDeleteDevice) return;
    setIsDeleting(true);
    setEditError(null);
    try {
      await onDeleteDevice(deviceId);
      setEditModalOpen(false);
      if (detailOpen && selectedDeviceId === deviceId) {
        onDetailOpenChange(false);
      }
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Failed to delete vehicle');
    } finally {
      setIsDeleting(false);
    }
  }

  const [statusFilter, setStatusFilter] = useState<'ALL' | 'CRITICAL' | 'WARNING' | 'OPTIMAL' | 'OFFLINE'>('ALL');
  const [cargoFilter, setCargoFilter] = useState<string>('ALL');
  const [auditTab, setAuditTab] = useState<'all' | 'anomalies' | 'events'>('all');

  const fleetStats = useMemo(() => {
    const counts = { ALL: fleetRows.length, CRITICAL: 0, WARNING: 0, OPTIMAL: 0, OFFLINE: 0 };
    const cargos = new Set<string>();
    let onlineCount = 0;
    let rssiSum = 0;
    let rssiN = 0;
    let doorOpenCount = 0;

    for (const row of fleetRows) {
      const stage = evaluateVehicleThermalFlow(row).stage;
      counts[stage] = (counts[stage] ?? 0) + 1;
      if (row.cargo_type) cargos.add(row.cargo_type);
      if (row.connectivity !== 'OFFLINE') {
        onlineCount += 1;
        if (Number.isFinite(row.network_rssi_dbm) && row.network_rssi_dbm < 0) {
          rssiSum += row.network_rssi_dbm;
          rssiN += 1;
        }
      }
      if (row.security === 'OPEN') doorOpenCount += 1;
    }

    return {
      counts,
      cargos: Array.from(cargos),
      onlineCount,
      avgRssi: rssiN > 0 ? Math.round(rssiSum / rssiN) : null,
      breachCount: counts.CRITICAL + counts.WARNING,
      doorOpenCount,
    };
  }, [fleetRows]);

  const filteredFleet = useMemo(() => {
    const q = search.trim().toLowerCase();
    return fleetRows.filter((r) => {
      if (statusFilter !== 'ALL' && evaluateVehicleThermalFlow(r).stage !== statusFilter) {
        return false;
      }
      if (cargoFilter !== 'ALL' && r.cargo_type !== cargoFilter) {
        return false;
      }
      if (!q) return true;
      return (
        r.device_id.toLowerCase().includes(q) ||
        r.vehicle_name.toLowerCase().includes(q) ||
        r.cargo_type.toLowerCase().includes(q) ||
        r.address.toLowerCase().includes(q)
      );
    });
  }, [fleetRows, search, statusFilter, cargoFilter]);

  const fetchWindowData = useCallback(
    async (devId: string, mode: PresetWindow, customFrom?: string, customTo?: string) => {
      if (mode === 'live') {
        setQueriedHistory(null);
        setQueryError(null);
        setPageIdx(0);
        return;
      }

      setLoadingWindow(true);
      setQueryError(null);
      try {
        const params = new URLSearchParams({ limit: '1500' });
        const now = Date.now();
        if (mode === '1h') params.set('from_ms', String(now - 3600 * 1000));
        else if (mode === '6h') params.set('from_ms', String(now - 6 * 3600 * 1000));
        else if (mode === '24h') params.set('from_ms', String(now - 24 * 3600 * 1000));
        else if (mode === 'custom') {
          if (customFrom) params.set('from_ms', String(new Date(customFrom).getTime()));
          if (customTo) params.set('to_ms', String(new Date(customTo).getTime()));
        }

        const res = await fetch(
          `/api/v1/telemetry/${encodeURIComponent(devId)}/history?${params.toString()}`
        );
        if (!res.ok) throw new Error('Unable to load historical telemetry window');
        const body = (await res.json()) as { history: TelemetryPoint[] };
        setQueriedHistory(body.history ?? []);
        setPageIdx(0);
      } catch (err) {
        setQueryError(err instanceof Error ? err.message : 'Query failed');
      } finally {
        setLoadingWindow(false);
      }
    },
    []
  );

  useEffect(() => {
    if (!detailOpen) return;
    fetchWindowData(selectedDeviceId, preset, fromInput, toInput).catch(() => {});
  }, [detailOpen, selectedDeviceId, preset, fetchWindowData]);

  const activeRecords = useMemo(() => {
    if (preset === 'live') {
      const cutoff = nowMs - 15 * 60 * 1000;
      return [...liveHistory.filter((p) => p.recorded_at_ms >= cutoff)].reverse();
    }
    const src = queriedHistory ?? [];
    return [...src].reverse();
  }, [preset, liveHistory, queriedHistory, nowMs]);

  const windowStats = useMemo(() => {
    const minBand = selectedRow?.target_min_c ?? 2;
    const maxBand = selectedRow?.target_max_c ?? 8;
    const validTemps = activeRecords
      .map((p) => p.cargo_temp_c)
      .filter((t): t is number => t !== null && t !== undefined && !isNaN(t));
    const inBandCount = validTemps.filter((t) => t >= minBand && t <= maxBand).length;
    const minT = validTemps.length > 0 ? Math.min(...validTemps) : null;
    const maxT = validTemps.length > 0 ? Math.max(...validTemps) : null;
    const avgT =
      validTemps.length > 0
        ? validTemps.reduce((a, b) => a + b, 0) / validTemps.length
        : null;
    const doorOpens = activeRecords.filter((p) => p.door_status === 'OPEN').length;
    const compOff = activeRecords.filter((p) => !p.compressor_active).length;

    return {
      total: activeRecords.length,
      inBandPct: validTemps.length > 0 ? (inBandCount / validTemps.length) * 100 : null,
      minT,
      maxT,
      avgT,
      doorOpens,
      compOff,
    };
  }, [activeRecords, selectedRow]);

  const filteredRecords = useMemo(() => {
    if (auditTab === 'all') return activeRecords;
    const minBand = selectedRow?.target_min_c ?? 2;
    const maxBand = selectedRow?.target_max_c ?? 8;
    return activeRecords.filter((p) => {
      const hasT = p.cargo_temp_c !== null && p.cargo_temp_c !== undefined && !isNaN(p.cargo_temp_c);
      const outOfBand = hasT && (p.cargo_temp_c! > maxBand || p.cargo_temp_c! < minBand);
      if (auditTab === 'anomalies') {
        return outOfBand || p.door_status === 'OPEN' || !p.compressor_active;
      }
      return p.door_status === 'OPEN' || !p.compressor_active;
    });
  }, [activeRecords, auditTab, selectedRow]);

  const pageSize = 15;
  const totalPages = Math.max(1, Math.ceil(filteredRecords.length / pageSize));
  const safePage = Math.min(pageIdx, totalPages - 1);
  const pagedRecords = filteredRecords.slice(
    safePage * pageSize,
    safePage * pageSize + pageSize
  );

  const activeRangeMs = useMemo(() => {
    const now = Date.now();
    if (preset === 'live') return { fromMs: now - 15 * 60 * 1000, toMs: undefined };
    if (preset === '1h') return { fromMs: now - 3600 * 1000, toMs: undefined };
    if (preset === '6h') return { fromMs: now - 6 * 3600 * 1000, toMs: undefined };
    if (preset === '24h') return { fromMs: now - 24 * 3600 * 1000, toMs: undefined };
    if (preset === 'custom') {
      return {
        fromMs: fromInput ? new Date(fromInput).getTime() : undefined,
        toMs: toInput ? new Date(toInput).getTime() : undefined,
      };
    }
    return { fromMs: undefined, toMs: undefined };
  }, [preset, fromInput, toInput]);

  const handleSim = async (action: SimulationActionType) => {
    setBusyAction(action);
    try {
      await onAction(action);
    } finally {
      setBusyAction(null);
    }
  };

  async function handleSubmitRegister(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setFormError(null);
    try {
      await onRegisterDevice({
        device_id: newId.trim(),
        imei: newImei.trim(),
        vehicle_name: newName.trim(),
        cargo_type: newCargo.trim(),
        target_min_c: Number(newMin),
        target_max_c: Number(newMax),
        sampling_interval_sec: 20,
        reefer_class: newReeferClass,
      });
      setModalOpen(false);
      setNewId('');
      setNewImei('');
      setNewName('');
      setNewCargo('');
      setNewMin('');
      setNewMax('');
      setNewReeferClass('HEAVY_TRAILER');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to register hardware');
    } finally {
      setSubmitting(false);
    }
  }

  const selectedStage = selectedRow
    ? evaluateVehicleThermalFlow(selectedRow).stage
    : 'OPTIMAL';

  const diagnosticTelemetry = useMemo(() => {
    if (!selectedRow) return undefined;
    const rawTemp = selectedRow.current_temp_c;
    const temp =
      rawTemp !== null && rawTemp !== undefined && !isNaN(Number(rawTemp))
        ? Number(rawTemp)
        : null;
    const minT = selectedRow.target_min_c ?? 2.0;
    const maxT = selectedRow.target_max_c ?? 8.0;
    const tempBand =
      temp === null
        ? 'optimal'
        : temp > maxT
          ? 'above_critical'
          : temp < minT
            ? 'below_critical'
            : 'optimal';
    const isAlert =
      selectedRow.status === 'EXCURSION' ||
      (temp !== null && (temp > maxT || temp < minT)) ||
      selectedRow.security === 'OPEN';
    return {
      callsign: selectedRow.device_id,
      temperatureC: temp,
      tempBand: tempBand as 'optimal' | 'above_critical' | 'below_critical',
      doorState: (selectedRow.security === 'OPEN' ? 'open' : 'closed') as 'open' | 'closed',
      compressorActive: selectedRow.compressor_active ?? true,
      speedKmh: selectedRow.speed_kmh != null ? Number(selectedRow.speed_kmh) : 0,
      vehicleMoving: (selectedRow.speed_kmh ?? 0) > 1.0,
      isAlertActive: isAlert,
      isDoorTampered: selectedRow.security === 'OPEN',
      accentHex: 0x2563eb,
      cutawayEnabled: false,
      cameraPreset: 'doors' as const,
    };
  }, [selectedRow]);

  return (
    <div className="space-y-5">
      {/* Page Header: Renamed cleanly to Vehicle Monitoring */}
      <CargoHeroBanner moduleId="vehicle-readings">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="font-display text-xl font-bold tracking-tight text-slate-900 sm:text-2xl">
              {detailOpen && selectedRow
                ? `${selectedRow.device_id} Status`
                : 'Vehicle Monitoring'}
            </h1>
            <p className="mt-0.5 text-xs sm:text-sm text-slate-600">
              {detailOpen && selectedRow
                ? `Live telemetry stream, hardware controls, and anytime historical archive for ${selectedRow.vehicle_name}.`
                : 'Color-coded fleet status rows, transported cargo items, and cellular signal strength. Click any vehicle to inspect its full Status & Anytime Archive.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {detailOpen ? (
              <button
                type="button"
                onClick={() => onDetailOpenChange(false)}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 cursor-pointer whitespace-nowrap shrink-0"
              >
                <ArrowLeft className="h-3.5 w-3.5" /> Back to Vehicle Monitoring
              </button>
            ) : (
              <>
                <div className="relative min-w-[220px]">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Filter vehicle, cargo, location..."
                    className="h-9 w-full rounded-lg border border-slate-200 bg-white pl-9 pr-3 text-xs text-slate-900 placeholder:text-slate-400 outline-none focus:border-blue-600"
                  />
                </div>

                <button
                  type="button"
                  onClick={openRegisterModal}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 text-xs font-semibold text-white hover:bg-blue-700 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Plus className="h-4 w-4" /> Register Device
                </button>
              </>
            )}
          </div>
        </div>
      </CargoHeroBanner>

      {/* VIEW 1: Fleet KPI Summary + Filterable Vehicle Status Table */}
      {!detailOpen && (
        <div className="space-y-4">
          {/* 4-Card Fleet KPI Summary Ribbon */}
          <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="surface-panel rounded-xl p-4">
              <div className="text-[11px] font-semibold text-slate-500">Fleet Connectivity</div>
              <div className="mt-1 font-mono text-xl font-bold text-slate-900 tabular-nums">
                {fleetStats.onlineCount} / {fleetRows.length}{' '}
                <span className="text-xs font-semibold text-emerald-700">Online</span>
              </div>
              <div className="mt-1 font-mono text-[11px] text-slate-500 tabular-nums">
                Avg Signal: {fleetStats.avgRssi != null ? `${fleetStats.avgRssi} dBm` : 'Standby'}
              </div>
            </div>

            <div className="surface-panel rounded-xl p-4">
              <div className="text-[11px] font-semibold text-slate-500">Thermal Watch &amp; Breaches</div>
              <div className="mt-1 font-mono text-xl font-bold text-slate-900 tabular-nums">
                {fleetStats.breachCount}{' '}
                <span className={`text-xs font-semibold ${fleetStats.breachCount > 0 ? 'text-amber-700' : 'text-emerald-700'}`}>
                  {fleetStats.breachCount > 0 ? 'Active Watch' : 'All Clear'}
                </span>
              </div>
              <div className="mt-1 font-mono text-[11px] text-slate-500 tabular-nums">
                {fleetStats.counts.CRITICAL} Critical · {fleetStats.counts.WARNING} Warning
              </div>
            </div>

            <div className="surface-panel rounded-xl p-4">
              <div className="text-[11px] font-semibold text-slate-500">Security &amp; Door Seals</div>
              <div className="mt-1 font-mono text-xl font-bold text-slate-900 tabular-nums">
                {fleetStats.doorOpenCount}{' '}
                <span className={`text-xs font-semibold ${fleetStats.doorOpenCount > 0 ? 'text-rose-600' : 'text-emerald-700'}`}>
                  {fleetStats.doorOpenCount > 0 ? 'Door Open' : 'All Sealed'}
                </span>
              </div>
              <div className="mt-1 font-mono text-[11px] text-slate-500 tabular-nums">
                {fleetStats.counts.OPTIMAL} Optimal · {fleetStats.counts.OFFLINE} Offline
              </div>
            </div>

            <div className="surface-panel rounded-xl p-4">
              <div className="text-[11px] font-semibold text-slate-500">Fleet Movement &amp; Profiles</div>
              <div className="mt-1 font-mono text-xl font-bold text-blue-700 tabular-nums">
                {fleetRows.filter((r) => (r.speed_kmh ?? 0) > 1).length}{' '}
                <span className="text-xs font-semibold text-slate-600">In Transit</span>
              </div>
              <div className="mt-1 font-mono text-[11px] text-slate-500 tabular-nums">
                {fleetStats.cargos.length} Cargo Profiles · {fleetRows.length} Units
              </div>
            </div>
          </section>

          <section className="surface-panel rounded-xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-900">
                  All Fleet Vehicles ({filteredFleet.length})
                </h2>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-[11px] font-semibold">
                <span className="inline-flex items-center gap-1.5 text-rose-700">
                  <span className="h-2.5 w-2.5 rounded-xs bg-rose-600" /> Critical
                </span>
                <span className="inline-flex items-center gap-1.5 text-amber-700">
                  <span className="h-2.5 w-2.5 rounded-xs bg-amber-500" /> Warning
                </span>
                <span className="inline-flex items-center gap-1.5 text-emerald-700">
                  <span className="h-2.5 w-2.5 rounded-xs bg-emerald-600" /> Optimal
                </span>
                <span className="inline-flex items-center gap-1.5 text-slate-600">
                  <span className="h-2.5 w-2.5 rounded-xs bg-slate-400" /> Offline
                </span>
              </div>
            </div>

            {/* Status Filter Pills & Cargo Filter */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-slate-200/80 pt-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    ['ALL', 'All'],
                    ['CRITICAL', 'Critical'],
                    ['WARNING', 'Warning'],
                    ['OPTIMAL', 'Optimal'],
                    ['OFFLINE', 'Offline'],
                  ] as const
                ).map(([st, label]) => {
                  const active = statusFilter === st;
                  return (
                    <button
                      key={st}
                      type="button"
                      onClick={() => setStatusFilter(st)}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold transition-colors cursor-pointer ${
                        active
                          ? 'border-blue-600 bg-blue-600 text-white'
                          : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      <span>{label}</span>
                      <span
                        className={`rounded-full px-1.5 font-mono text-[10px] tabular-nums ${
                          active ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        {fleetStats.counts[st]}
                      </span>
                    </button>
                  );
                })}
              </div>

              <select
                aria-label="Filter by cargo profile"
                value={cargoFilter}
                onChange={(e) => setCargoFilter(e.target.value)}
                className="h-8 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 outline-none focus:border-blue-600 cursor-pointer"
              >
                <option value="ALL">All Cargo Profiles</option>
                {fleetStats.cargos.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>

          {/* Mobile Card List (< 768px) */}
          <div className="space-y-2.5 border-t border-slate-200 pt-3 md:hidden">
            {filteredFleet.length === 0 ? (
              <div className="py-10 text-center">
                <p className="text-sm font-semibold text-slate-700">No devices are found</p>
                <p className="mt-1 text-xs text-slate-500">
                  {fleetRows.length === 0
                    ? 'Click "Register Device" above to provision your first cold-chain tracker.'
                    : 'Try clearing your search filter.'}
                </p>
              </div>
            ) : (
              filteredFleet.map((row) => {
                const flowEval = evaluateVehicleThermalFlow(row);
                const stage = flowEval.stage;
                const hasTemp =
                  row.current_temp_c !== null &&
                  row.current_temp_c !== undefined &&
                  !isNaN(row.current_temp_c);
                const badgeCls =
                  stage === 'CRITICAL'
                    ? 'bg-rose-600 text-white'
                    : stage === 'WARNING'
                      ? 'bg-amber-500 text-slate-950'
                      : stage === 'OFFLINE'
                        ? 'bg-slate-200 text-slate-700'
                        : 'bg-emerald-600 text-white';
                return (
                  <div
                    key={row.device_id}
                    onClick={() => {
                      onSelectDevice(row.device_id);
                      onDetailOpenChange(true);
                    }}
                    className="surface-row rounded-xl border border-slate-200 p-3.5 text-xs space-y-2 cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <span className="font-mono font-bold text-blue-700">{row.device_id}</span>
                        <div className="font-semibold text-slate-900">{row.vehicle_name}</div>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className={`rounded px-2 py-0.5 font-mono text-[10px] font-bold ${badgeCls}`}>
                          {stage}
                        </span>
                        {onUpdateDevice && (
                          <button
                            type="button"
                            aria-label={`Edit ${row.device_id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              openEditModalFor(row.device_id);
                            }}
                            className="rounded-md border border-slate-200 bg-white p-2 text-slate-600 hover:text-blue-700 cursor-pointer"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center justify-between font-mono text-[11px] text-slate-600">
                      <span className="font-bold text-slate-900 text-sm">
                        {hasTemp ? `${row.current_temp_c!.toFixed(2)}°C` : '--.-°C'}
                      </span>
                      <span>Door: {row.security} · {row.speed_kmh.toFixed(0)} km/h</span>
                      <span>{formatRelativeAge(row.last_seen_ms, nowMs)}</span>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="hidden md:block overflow-x-auto border-t border-slate-200 pt-3">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-[11px] font-semibold text-slate-500">
                  <th className="py-2.5 pl-3 pr-3">Vehicle</th>
                  <th className="py-2.5 px-3">Vehicle Status</th>
                  <th className="py-2.5 px-3">Transporting</th>
                  <th className="py-2.5 px-3">Live Temp</th>
                  <th className="py-2.5 px-3">Trend</th>
                  <th className="py-2.5 px-3">Signal Strength</th>
                  <th className="py-2.5 px-3">Door / Cooling</th>
                  <th className="py-2.5 px-3">Location &amp; Speed</th>
                  <th className="py-2.5 pl-3 pr-3 text-right">Last Reading</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {filteredFleet.length === 0 && (
                  <tr>
                    <td colSpan={9} className="py-10 text-center">
                      <p className="text-sm font-semibold text-slate-700">No devices are found</p>
                      <p className="mt-1 text-xs text-slate-500">
                        {fleetRows.length === 0
                          ? 'Click "Register Device" above to provision your first cold-chain tracker.'
                          : 'Try clearing your search filter.'}
                      </p>
                    </td>
                  </tr>
                )}
                {filteredFleet.map((row) => {
                  const flowEval = evaluateVehicleThermalFlow(row);
                  const stage = flowEval.stage;

                  // Distinct translucent row coloration based on vehicle thermal/operational status
                  const rowTint =
                    stage === 'CRITICAL'
                      ? 'bg-rose-500/20 hover:bg-rose-500/30 border-l-4 border-l-rose-600'
                      : stage === 'WARNING'
                        ? 'bg-amber-400/20 hover:bg-amber-400/30 border-l-4 border-l-amber-500'
                        : stage === 'OFFLINE'
                          ? 'bg-slate-400/20 hover:bg-slate-400/30 border-l-4 border-l-slate-500'
                          : 'bg-emerald-500/10 hover:bg-emerald-500/20 border-l-4 border-l-emerald-600';

                  const statusBadgeCls =
                    stage === 'CRITICAL'
                      ? 'bg-rose-600 text-white'
                      : stage === 'WARNING'
                        ? 'bg-amber-500 text-white'
                        : stage === 'OFFLINE'
                          ? 'bg-slate-500 text-white'
                          : 'bg-emerald-600 text-white';

                  const tempCls =
                    stage === 'CRITICAL'
                      ? 'text-rose-700'
                      : stage === 'WARNING'
                        ? 'text-amber-700'
                        : stage === 'OFFLINE'
                          ? 'text-slate-600'
                          : 'text-emerald-700';

                  return (
                    <tr
                      key={row.device_id}
                      data-status={stage}
                      onClick={() => {
                        onSelectDevice(row.device_id);
                        onDetailOpenChange(true);
                      }}
                      className={`cursor-pointer transition-colors ${rowTint}`}
                    >
                      <td className="py-3 pl-3 pr-3">
                        <div className="flex items-center gap-1.5 font-mono font-bold text-blue-700">
                          <span>{row.device_id}</span>
                          {!row.device_id.startsWith('SIM-') && row.connectivity === 'ONLINE' && (
                            <span className="rounded bg-cyan-100 px-1.5 py-0.5 text-[9px] font-bold text-cyan-800 border border-cyan-300">
                              LIVE IOT
                            </span>
                          )}
                        </div>
                        <div className="text-slate-900 font-semibold">{row.vehicle_name}</div>
                        {(() => {
                          const imei = devices.find((d) => d.device_id === row.device_id)?.imei;
                          return imei ? (
                            <div className="text-[10px] font-mono text-slate-400">IMEI: {imei}</div>
                          ) : null;
                        })()}
                      </td>
                      <td className="py-3 px-3">
                        <span
                          className={`inline-block rounded px-2 py-0.5 font-mono text-[10px] font-bold tracking-wide ${statusBadgeCls}`}
                        >
                          {stage}
                        </span>
                        <div className="mt-1 font-mono text-[10px] text-slate-600">
                          {row.operational_state.replace('_', ' ')}
                        </div>
                      </td>
                      <td className="py-3 px-3">
                        <VehicleCargoBadge
                          vehicleName={row.vehicle_name}
                          cargoType={row.cargo_type}
                        />
                        <div className="mt-1 font-mono text-[11px] text-slate-500 tabular-nums">
                          Band {row.target_min_c.toFixed(1)}–{row.target_max_c.toFixed(1)}°C
                        </div>
                      </td>
                      <td className="py-3 px-3 font-mono tabular-nums">
                        <div className={`text-sm font-bold ${row.current_temp_c !== null && row.current_temp_c !== undefined ? tempCls : 'text-amber-700'}`}>
                          {row.current_temp_c !== null && row.current_temp_c !== undefined
                            ? `${row.current_temp_c.toFixed(2)}°C`
                            : '--.-°C (Standby)'}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          Amb {row.ambient_temp_c != null ? `${row.ambient_temp_c.toFixed(1)}°C` : '--.-°C'}
                        </div>
                      </td>
                      <td className="py-3 px-3">
                        <MiniSparkline
                          values={row.history_temps}
                          color={
                            stage === 'CRITICAL'
                              ? '#e11d48'
                              : stage === 'WARNING'
                                ? '#d97706'
                                : '#059669'
                          }
                        />
                      </td>
                      <td className="py-3 px-3">
                        <SignalStrengthDisplay
                          rssiDbm={row.network_rssi_dbm}
                          offline={row.connectivity === 'OFFLINE'}
                        />
                        <div className="mt-0.5 text-[10px] font-mono">
                          {row.node_connected ? (
                            <span className="text-emerald-700 font-medium">● Probe Linked</span>
                          ) : (
                            <span className="text-slate-500 font-medium">○ Probe Standby</span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-3 font-mono text-[11px]">
                        <div className={row.security === 'OPEN' ? 'text-rose-700 font-bold' : 'text-emerald-700 font-semibold'}>
                          {row.security}
                        </div>
                        <div className="text-slate-600">
                          {row.compressor_active ? 'Cooling ON' : 'Standby'}
                        </div>
                      </td>
                      <td className="py-3 px-3">
                        <div className="font-medium text-slate-900">{row.address}</div>
                        <div className="font-mono text-[11px] text-slate-500 tabular-nums">
                          {row.speed_kmh.toFixed(1)} km/h
                        </div>
                      </td>
                      <td className="py-3 pl-3 pr-3 text-right font-mono text-[11px] text-slate-600 tabular-nums">
                        <div className="flex items-center justify-end gap-2">
                          <div>
                            <div>{formatRelativeAge(row.last_seen_ms, nowMs)}</div>
                          </div>
                          {onUpdateDevice && (
                            <button
                              type="button"
                              aria-label={`Edit ${row.device_id}`}
                              title={`Edit / Delete ${row.device_id}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                openEditModalFor(row.device_id);
                              }}
                              className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-100 hover:text-blue-700 cursor-pointer"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
        </div>
      )}

      {/* VIEW 2: New Page When Clicking a Vehicle -> "<DEVICE_ID> Status" + Anytime Archive */}
      {detailOpen && selectedRow && (
        <>
          <section className="surface-panel rounded-xl p-6 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-3">
                  <h2 className="font-display text-lg font-bold text-slate-900">
                    {selectedRow.device_id} Status
                  </h2>
                  <span
                    className={`rounded px-2 py-0.5 font-mono text-[11px] font-bold ${
                      selectedStage === 'CRITICAL'
                        ? 'bg-rose-600 text-white'
                        : selectedStage === 'WARNING'
                          ? 'bg-amber-500 text-white'
                          : selectedStage === 'OFFLINE'
                            ? 'bg-slate-500 text-white'
                            : 'bg-emerald-600 text-white'
                    }`}
                  >
                    {selectedStage}
                  </span>
                  <VehicleCargoBadge
                    vehicleName={selectedRow.vehicle_name}
                    cargoType={selectedRow.cargo_type}
                  />
                </div>
                <p className="text-xs text-slate-500">
                  {selectedRow.vehicle_name} · IMEI {selectedDevice?.imei ?? '860738070471994'} · {selectedRow.address}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {onUpdateDevice && (
                  <button
                    type="button"
                    onClick={() => openEditModalFor(selectedRow.device_id)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <Pencil className="h-3.5 w-3.5" /> Edit / Delete
                  </button>
                )}
                {!selectedRow.device_id.startsWith('SIM-') && selectedRow.connectivity === 'ONLINE' ? (
                  <div className={`flex items-center gap-2 rounded-lg border px-3.5 py-1.5 text-xs font-semibold ${
                    selectedRow.connectivity === 'ONLINE'
                      ? 'bg-cyan-50 border-cyan-200 text-cyan-800'
                      : 'bg-slate-100 border-slate-300 text-slate-700'
                  }`}>
                    <span className={`h-2 w-2 rounded-full ${selectedRow.connectivity === 'ONLINE' ? 'bg-cyan-500 animate-pulse' : 'bg-slate-400'}`}></span>
                    {selectedRow.connectivity === 'ONLINE'
                      ? 'Live Physical Hardware Unit: Active Telemetry Stream'
                      : 'Physical Hardware Unit: Standby / Offline'}
                  </div>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => handleSim('DOOR_BREACH')}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-rose-300 bg-rose-50 px-2.5 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100 cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <Unlock className="h-3.5 w-3.5" /> Door Breach
                    </button>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => handleSim('COMPRESSOR_FAULT')}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100 cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <Zap className="h-3.5 w-3.5" /> Compressor Fault
                    </button>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => handleSim('SIGNAL_DROP')}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <WifiOff className="h-3.5 w-3.5" /> Drop Signal
                    </button>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => handleSim('RESTORE_NORMAL')}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-1.5 text-xs font-medium text-emerald-800 hover:bg-emerald-100 cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <RotateCcw className="h-3.5 w-3.5" /> Restore Normal
                    </button>
                  </>
                )}
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    handleSim(streamPaused ? 'RESUME_STREAM' : 'PAUSE_STREAM')
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 cursor-pointer whitespace-nowrap shrink-0"
                >
                  {streamPaused ? (
                    <>
                      <Play className="h-3.5 w-3.5" /> Resume
                    </>
                  ) : (
                    <>
                      <Pause className="h-3.5 w-3.5" /> Pause
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* Hardware Diagnostic & Action Twin */}
            <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/60 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="font-display text-sm font-bold text-slate-900">
                    Hardware Diagnostic &amp; Action Twin ({selectedRow.device_id})
                  </h3>
                  <p className="text-xs text-slate-500">
                    Real-time physical telemetry twin responding to compressor, door breach, and sensor simulation controls
                  </p>
                </div>
                <span className="font-mono text-xs font-semibold text-blue-700">
                  Diagnostic Mode · Rear Doors Preset
                </span>
              </div>

              <Viewport3D
                mode="diagnostic"
                telemetry={diagnosticTelemetry}
                heightClass="h-[260px] sm:h-[320px] lg:h-[360px]"
                onHardwareAction={(act) => handleSim(act as SimulationActionType)}
                onDoorClick={() => handleSim('DOOR_BREACH')}
              />
            </div>

            {/* 3-Card Live Vehicle Diagnostics Row */}
            {(() => {
              const isOnline = selectedRow.connectivity !== 'OFFLINE';
              const rssiOk = isOnline && selectedRow.network_rssi_dbm >= -90;
              const healthScore = Math.max(
                20,
                Math.min(
                  100,
                  (isOnline ? 45 : 15) +
                    (rssiOk ? 20 : isOnline ? 10 : 0) +
                    (selectedRow.node_connected ? 20 : 0) +
                    (selectedRow.security === 'SEALED' ? 15 : 0)
                )
              );
              const r = 19;
              const circ = 2 * Math.PI * r;
              const ringColor =
                healthScore >= 80 ? '#10b981' : healthScore >= 55 ? '#f59e0b' : '#ef4444';
              const hasLiveTemp =
                selectedRow.current_temp_c !== null && selectedRow.current_temp_c !== undefined;

              return (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-3 items-stretch">
                  {/* Card A: Device Health & Signal */}
                  <div className="surface-row rounded-xl p-4 flex flex-col justify-between gap-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-3">
                        <svg width="46" height="46" viewBox="0 0 46 46" className="shrink-0" aria-hidden="true">
                          <circle cx="23" cy="23" r={r} fill="none" stroke="#e2e8f0" strokeWidth="5" />
                          <circle
                            cx="23"
                            cy="23"
                            r={r}
                            fill="none"
                            stroke={ringColor}
                            strokeWidth="5"
                            strokeLinecap="round"
                            strokeDasharray={circ.toFixed(1)}
                            strokeDashoffset={(circ * (1 - healthScore / 100)).toFixed(1)}
                            transform="rotate(-90 23 23)"
                          />
                          <text
                            x="50%"
                            y="54%"
                            textAnchor="middle"
                            className="fill-slate-900 font-mono text-[11px] font-bold"
                          >
                            {healthScore}
                          </text>
                        </svg>
                        <div>
                          <h4 className="font-display text-sm font-bold text-slate-900">
                            Device Health &amp; Signal
                          </h4>
                          <span
                            className={`inline-block rounded-full px-2 py-0.5 font-mono text-[10px] font-bold ${
                              healthScore >= 80
                                ? 'bg-emerald-100 text-emerald-800'
                                : healthScore >= 55
                                  ? 'bg-amber-100 text-amber-800'
                                  : 'bg-rose-100 text-rose-700'
                            }`}
                          >
                            {healthScore >= 80 ? 'HEALTHY' : healthScore >= 55 ? 'DEGRADED' : 'CRITICAL'}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="space-y-1.5 text-xs">
                      <div className="flex items-center justify-between border-b border-slate-200/70 py-1">
                        <span className="text-slate-600">LTE Cellular</span>
                        <span className="font-mono font-semibold text-slate-800">
                          {isOnline ? `${selectedRow.network_rssi_dbm} dBm` : 'Offline'}
                        </span>
                      </div>
                      <div className="flex items-center justify-between border-b border-slate-200/70 py-1">
                        <span className="text-slate-600">Temp Probe</span>
                        <span className="font-mono font-semibold text-slate-800">
                          {selectedRow.node_connected ? 'Linked' : 'Standby / Unlinked'}
                        </span>
                      </div>
                      <div className="flex items-center justify-between py-1">
                        <span className="text-slate-600">Door Reed Switch</span>
                        <span
                          className={`font-mono font-bold ${
                            selectedRow.security === 'OPEN' ? 'text-rose-600' : 'text-emerald-700'
                          }`}
                        >
                          {selectedRow.security}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Card B: GPS & Movement */}
                  <div className="surface-row rounded-xl p-4 flex flex-col justify-between gap-3">
                    <div className="flex items-center justify-between gap-2">
                      <h4 className="font-display text-sm font-bold text-slate-900">
                        GPS &amp; Movement
                      </h4>
                      <span className="rounded-full bg-slate-100 border border-slate-200 px-2.5 py-0.5 font-mono text-[10px] font-bold text-slate-700">
                        {selectedRow.operational_state.replace('_', ' ')}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2.5 font-mono text-xs">
                      <div className="rounded-lg border border-slate-200 bg-white/80 p-2.5">
                        <div className="text-[10px] font-sans text-slate-500">Live Speed</div>
                        <div className="mt-0.5 text-base font-bold text-slate-900 tabular-nums">
                          {selectedRow.speed_kmh.toFixed(1)} km/h
                        </div>
                      </div>
                      <div className="rounded-lg border border-slate-200 bg-white/80 p-2.5">
                        <div className="text-[10px] font-sans text-slate-500">Coordinates</div>
                        <div className="mt-0.5 text-[11px] font-bold text-slate-800 tabular-nums">
                          {selectedRow.lat != null && selectedRow.lng != null
                            ? `${selectedRow.lat.toFixed(3)}, ${selectedRow.lng.toFixed(3)}`
                            : 'Awaiting Fix'}
                        </div>
                      </div>
                    </div>

                    <div className="rounded-lg border border-slate-200 bg-white/80 px-3 py-2 text-xs">
                      <div className="text-[10px] text-slate-500">Current Corridor / Location</div>
                      <div className="mt-0.5 font-medium text-slate-800 truncate" title={selectedRow.address}>
                        {selectedRow.address || 'Awaiting GPS Fix'}
                      </div>
                    </div>
                  </div>

                  {/* Card C: Live Chamber & Cooling */}
                  <div className="surface-row rounded-xl p-4 flex flex-col justify-between gap-3">
                    <div className="flex items-center justify-between gap-2">
                      <h4 className="font-display text-sm font-bold text-slate-900">
                        Live Chamber &amp; Cooling
                      </h4>
                      <span className="rounded-full bg-blue-50 border border-blue-200 px-2.5 py-0.5 font-mono text-[10px] font-bold text-blue-700">
                        {selectedRow.target_min_c.toFixed(1)}–{selectedRow.target_max_c.toFixed(1)}°C
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2.5 font-mono text-xs">
                      <div className="rounded-lg border border-slate-200 bg-white/80 p-2.5">
                        <div className="text-[10px] font-sans text-slate-500">Chamber Temp</div>
                        <div
                          className={`mt-0.5 text-base font-bold tabular-nums ${
                            !hasLiveTemp
                              ? 'text-amber-700'
                              : selectedStage === 'CRITICAL'
                                ? 'text-rose-600'
                                : selectedStage === 'WARNING'
                                  ? 'text-amber-600'
                                  : 'text-emerald-700'
                          }`}
                        >
                          {hasLiveTemp ? `${selectedRow.current_temp_c!.toFixed(2)}°C` : '--.-°C'}
                        </div>
                      </div>
                      <div className="rounded-lg border border-slate-200 bg-white/80 p-2.5">
                        <div className="text-[10px] font-sans text-slate-500">Ambient Temp</div>
                        <div className="mt-0.5 text-base font-bold text-slate-800 tabular-nums">
                          {selectedRow.ambient_temp_c != null
                            ? `${selectedRow.ambient_temp_c.toFixed(1)}°C`
                            : '--.-°C'}
                        </div>
                      </div>
                      <div className="rounded-lg border border-slate-200 bg-white/80 p-2.5">
                        <div className="text-[10px] font-sans text-slate-500">Compressor</div>
                        <div
                          className={`mt-0.5 text-sm font-bold ${
                            selectedRow.compressor_active && isOnline ? 'text-blue-700' : 'text-slate-600'
                          }`}
                        >
                          {!isOnline ? 'Offline' : selectedRow.compressor_active ? 'Cooling ON' : 'Standby'}
                        </div>
                      </div>
                      <div className="rounded-lg border border-slate-200 bg-white/80 p-2.5">
                        <div className="text-[10px] font-sans text-slate-500">Last Updated</div>
                        <div className="mt-0.5 text-sm font-bold text-slate-800 tabular-nums">
                          {formatRelativeAge(selectedRow.last_seen_ms, nowMs)}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })()}

            <LiveOscilloscopeChart
              history={liveHistory}
              targetMaxC={selectedRow.target_max_c}
            />

            {/* Synchronized Event Timeline Strip */}
            {liveHistory.length > 0 && (
              <div className="border-t border-slate-200/80 pt-2.5">
                <div className="mb-1 flex items-center justify-between text-[11px] text-slate-500">
                  <span className="font-semibold text-slate-700">Live Stream Event Timeline</span>
                  <div className="flex items-center gap-3">
                    <span className="inline-flex items-center gap-1">
                      <span className="h-2 w-2 rounded-full bg-emerald-400" />
                      Normal
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="h-2 w-2 rounded-full bg-amber-400" />
                      Door Open
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="h-2 w-2 rounded-full bg-rose-500" />
                      Excursion / Fault
                    </span>
                  </div>
                </div>
                <div className="flex h-2.5 gap-[2px] overflow-hidden rounded-full bg-slate-100 p-[1px]">
                  {liveHistory.slice(-45).map((pt, i) => {
                    const out =
                      pt.cargo_temp_c != null &&
                      (pt.cargo_temp_c > selectedRow.target_max_c ||
                        pt.cargo_temp_c < selectedRow.target_min_c);
                    const cls =
                      out || !pt.compressor_active
                        ? 'bg-rose-500'
                        : pt.door_status === 'OPEN'
                          ? 'bg-amber-400'
                          : 'bg-emerald-400/85';
                    return (
                      <div
                        key={`tl-${pt.seq}-${i}`}
                        title={`${new Date(pt.recorded_at_ms).toLocaleTimeString()} · ${
                          pt.cargo_temp_c != null ? `${pt.cargo_temp_c.toFixed(2)}°C` : '--'
                        } · Door ${pt.door_status}`}
                        className={`h-full flex-1 ${cls}`}
                      />
                    );
                  })}
                </div>
              </div>
            )}
          </section>

          {/* Anytime Historical Archive */}
          <section className="surface-panel rounded-xl p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
              <div>
                <h2 className="font-display text-lg font-semibold text-slate-900">
                  Anytime Historical Data Explorer ({selectedDeviceId})
                </h2>
                <p className="text-xs text-slate-500">
                  Query SQLite WAL telemetry history for any time window and export offline audit CSVs
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {(
                  [
                    ['live', 'Live 15m'],
                    ['1h', 'Last 1h'],
                    ['6h', 'Last 6h'],
                    ['24h', 'Last 24h'],
                    ['all', 'All History'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setPreset(id)}
                    className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      preset === id
                        ? 'bg-blue-600 text-white'
                        : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {label}
                  </button>
                ))}

                <button
                  type="button"
                  onClick={() =>
                    onExportCsv(
                      selectedDeviceId,
                      activeRangeMs.fromMs,
                      activeRangeMs.toMs
                    )
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Download className="h-3.5 w-3.5" /> Export Window CSV
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-end gap-3 text-xs">
              <div>
                <label htmlFor="anytime-from" className="mb-1 block text-slate-600 font-medium">
                  From Date &amp; Time
                </label>
                <input
                  id="anytime-from"
                  type="datetime-local"
                  value={fromInput}
                  onChange={(e) => setFromInput(e.target.value)}
                  className="h-9 rounded-lg border border-slate-200 bg-white px-3 font-mono text-xs text-slate-900"
                />
              </div>
              <div>
                <label htmlFor="anytime-to" className="mb-1 block text-slate-600 font-medium">
                  To Date &amp; Time
                </label>
                <input
                  id="anytime-to"
                  type="datetime-local"
                  value={toInput}
                  onChange={(e) => setToInput(e.target.value)}
                  className="h-9 rounded-lg border border-slate-200 bg-white px-3 font-mono text-xs text-slate-900"
                />
              </div>
              <button
                type="button"
                onClick={() => {
                  setPreset('custom');
                  fetchWindowData(selectedDeviceId, 'custom', fromInput, toInput);
                }}
                className="h-9 rounded-lg bg-blue-600 px-4 font-semibold text-white hover:bg-blue-700 cursor-pointer whitespace-nowrap shrink-0"
              >
                Query Anytime Data
              </button>

              <span className="ml-auto font-mono text-xs text-slate-500 tabular-nums">
                {loadingWindow
                  ? 'Loading indexed telemetry...'
                  : `${filteredRecords.length} of ${activeRecords.length} packets`}
              </span>
            </div>

            {/* 6-KPI Window Summary Strip */}
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6 text-xs">
              <div className="surface-row rounded-lg p-2.5">
                <div className="text-[10px] text-slate-500">Packets Loaded</div>
                <div className="mt-0.5 font-mono text-sm font-bold text-slate-900 tabular-nums">
                  {windowStats.total}
                </div>
              </div>
              <div className="surface-row rounded-lg p-2.5">
                <div className="text-[10px] text-slate-500">In-Band Compliance</div>
                <div className="mt-0.5 font-mono text-sm font-bold text-emerald-700 tabular-nums">
                  {windowStats.inBandPct != null ? `${windowStats.inBandPct.toFixed(1)}%` : '--'}
                </div>
              </div>
              <div className="surface-row rounded-lg p-2.5">
                <div className="text-[10px] text-slate-500">Min / Avg / Max</div>
                <div className="mt-0.5 font-mono text-[11px] font-bold text-slate-900 tabular-nums">
                  {windowStats.minT != null
                    ? `${windowStats.minT.toFixed(1)}° / ${windowStats.avgT!.toFixed(1)}° / ${windowStats.maxT!.toFixed(1)}°`
                    : '--'}
                </div>
              </div>
              <div className="surface-row rounded-lg p-2.5">
                <div className="text-[10px] text-slate-500">Window Avg</div>
                <div className="mt-0.5 font-mono text-sm font-bold text-blue-700 tabular-nums">
                  {windowStats.avgT != null ? `${windowStats.avgT.toFixed(2)}°C` : '--'}
                </div>
              </div>
              <div className="surface-row rounded-lg p-2.5">
                <div className="text-[10px] text-slate-500">Door Opens</div>
                <div
                  className={`mt-0.5 font-mono text-sm font-bold tabular-nums ${
                    windowStats.doorOpens > 0 ? 'text-amber-700' : 'text-slate-900'
                  }`}
                >
                  {windowStats.doorOpens}
                </div>
              </div>
              <div className="surface-row rounded-lg p-2.5">
                <div className="text-[10px] text-slate-500">Compressor Off</div>
                <div
                  className={`mt-0.5 font-mono text-sm font-bold tabular-nums ${
                    windowStats.compOff > 0 ? 'text-rose-600' : 'text-slate-900'
                  }`}
                >
                  {windowStats.compOff}
                </div>
              </div>
            </div>

            {/* Packet Audit Filter Tabs */}
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  ['all', 'All Packets'],
                  ['anomalies', 'Anomalies Only'],
                  ['events', 'Door & Fault Events'],
                ] as const
              ).map(([tabKey, label]) => (
                <button
                  key={tabKey}
                  type="button"
                  onClick={() => {
                    setAuditTab(tabKey);
                    setPageIdx(0);
                  }}
                  className={`rounded-lg border px-3 py-1 text-xs font-semibold transition-colors cursor-pointer ${
                    auditTab === tabKey
                      ? 'border-slate-900 bg-slate-900 text-white'
                      : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {queryError && (
              <div className="rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                {queryError}
              </div>
            )}

            {/* Mobile Card List (< 768px) */}
          <div className="space-y-2.5 border-t border-slate-200 pt-3 md:hidden">
            {filteredFleet.length === 0 ? (
              <div className="py-10 text-center">
                <p className="text-sm font-semibold text-slate-700">No devices are found</p>
                <p className="mt-1 text-xs text-slate-500">
                  {fleetRows.length === 0
                    ? 'Click "Register Device" above to provision your first cold-chain tracker.'
                    : 'Try clearing your search filter.'}
                </p>
              </div>
            ) : (
              filteredFleet.map((row) => {
                const flowEval = evaluateVehicleThermalFlow(row);
                const stage = flowEval.stage;
                const hasTemp =
                  row.current_temp_c !== null &&
                  row.current_temp_c !== undefined &&
                  !isNaN(row.current_temp_c);
                const badgeCls =
                  stage === 'CRITICAL'
                    ? 'bg-rose-600 text-white'
                    : stage === 'WARNING'
                      ? 'bg-amber-500 text-slate-950'
                      : stage === 'OFFLINE'
                        ? 'bg-slate-200 text-slate-700'
                        : 'bg-emerald-600 text-white';
                return (
                  <div
                    key={row.device_id}
                    onClick={() => {
                      onSelectDevice(row.device_id);
                      onDetailOpenChange(true);
                    }}
                    className="surface-row rounded-xl border border-slate-200 p-3.5 text-xs space-y-2 cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <span className="font-mono font-bold text-blue-700">{row.device_id}</span>
                        <div className="font-semibold text-slate-900">{row.vehicle_name}</div>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className={`rounded px-2 py-0.5 font-mono text-[10px] font-bold ${badgeCls}`}>
                          {stage}
                        </span>
                        {onUpdateDevice && (
                          <button
                            type="button"
                            aria-label={`Edit ${row.device_id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              openEditModalFor(row.device_id);
                            }}
                            className="rounded-md border border-slate-200 bg-white p-2 text-slate-600 hover:text-blue-700 cursor-pointer"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center justify-between font-mono text-[11px] text-slate-600">
                      <span className="font-bold text-slate-900 text-sm">
                        {hasTemp ? `${row.current_temp_c!.toFixed(2)}°C` : '--.-°C'}
                      </span>
                      <span>Door: {row.security} · {row.speed_kmh.toFixed(0)} km/h</span>
                      <span>{formatRelativeAge(row.last_seen_ms, nowMs)}</span>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="hidden md:block overflow-x-auto border-t border-slate-200 pt-3">
              {pagedRecords.length === 0 ? (
                <div className="py-10 text-center text-sm text-slate-500">
                  No telemetry packets recorded in the selected time range. Try selecting &ldquo;Last 24h&rdquo; or &ldquo;All History&rdquo;.
                </div>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-[11px] font-semibold text-slate-500">
                      <th className="py-2 pr-3">Timestamp</th>
                      <th className="py-2 px-3">SEQ</th>
                      <th className="py-2 px-3">Chamber Temp</th>
                      <th className="py-2 px-3">Ambient / RH</th>
                      <th className="py-2 px-3">Signal Strength</th>
                      <th className="py-2 px-3">Speed</th>
                      <th className="py-2 px-3">Location</th>
                      <th className="py-2 pl-3 text-right">Door / Reefer</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 font-mono tabular-nums">
                    {pagedRecords.map((p) => {
                      const hasTemp = p.cargo_temp_c !== null && p.cargo_temp_c !== undefined && !isNaN(p.cargo_temp_c);
                      const isRowCritical =
                        hasTemp
                          ? (p.cargo_temp_c! > (selectedRow?.target_max_c ?? 8) ||
                             p.cargo_temp_c! < (selectedRow?.target_min_c ?? 2) ||
                             p.door_status === 'OPEN')
                          : p.door_status === 'OPEN';
                      return (
                        <tr
                          key={`${p.seq}-${p.recorded_at_ms}`}
                          className={
                            isRowCritical
                              ? 'bg-rose-50/90 hover:bg-rose-100/70'
                              : 'hover:bg-slate-50'
                          }
                        >
                          <td className="py-2.5 pr-3 text-slate-700">
                            {new Date(p.recorded_at_ms).toLocaleString()}
                          </td>
                          <td className="py-2.5 px-3 text-slate-500">#{p.seq}</td>
                          <td
                            className={`py-2.5 px-3 font-bold ${
                              !hasTemp
                                ? 'text-slate-400 font-mono'
                                : isRowCritical
                                  ? 'text-rose-600'
                                  : p.cargo_temp_c! >= (selectedRow?.target_max_c ?? 8) - 1.0
                                    ? 'text-amber-600'
                                    : 'text-emerald-700'
                            }`}
                          >
                            {hasTemp ? `${p.cargo_temp_c!.toFixed(2)}°C` : '--.-°C'}
                          </td>
                          <td className="py-2.5 px-3 text-slate-700">
                            {p.ambient_temp_c != null ? `${p.ambient_temp_c.toFixed(1)}°C` : '--.-°C'} · {p.humidity_pct != null ? `${p.humidity_pct.toFixed(0)}%` : '--%'}
                          </td>
                          <td className="py-2.5 px-3">
                            <SignalStrengthDisplay
                              rssiDbm={p.network_rssi_dbm}
                              csq={p.lte_csq}
                              offline={false}
                            />
                            <div className="text-[10px] font-mono mt-0.5">
                              {p.node_connected ? (
                                <span className="text-emerald-700 font-medium">● Probe Linked</span>
                              ) : (
                                <span className="text-slate-400 font-medium">○ Probe Null</span>
                              )}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-slate-700">
                            {p.speed_kmh.toFixed(1)} km/h
                          </td>
                          <td className="py-2.5 px-3 font-sans text-slate-700 max-w-[210px] truncate">
                            {p.address}
                          </td>
                          <td className="py-2.5 pl-3 text-right text-slate-700">
                            {p.door_status} · {p.compressor_active ? 'ON' : 'OFF'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>

            <div className="flex items-center justify-between border-t border-slate-200 pt-3 text-xs text-slate-500">
              <span className="font-mono tabular-nums">
                Page {safePage + 1} of {totalPages}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={safePage === 0}
                  onClick={() => setPageIdx((p) => Math.max(0, p - 1))}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-slate-700 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
                >
                  <ChevronLeft className="h-3.5 w-3.5" /> Prev
                </button>
                <button
                  type="button"
                  disabled={safePage >= totalPages - 1}
                  onClick={() => setPageIdx((p) => Math.min(totalPages - 1, p + 1))}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-slate-700 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
                >
                  Next <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </section>
        </>
      )}

      {/* Register Hardware Modal */}
      <RegisterDeviceModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        onSubmit={handleSubmitRegister}
        submitting={submitting}
        formError={formError}
        newId={newId}
        setNewId={setNewId}
        newImei={newImei}
        setNewImei={setNewImei}
        newName={newName}
        setNewName={setNewName}
        newCargo={newCargo}
        setNewCargo={setNewCargo}
        newMin={newMin}
        setNewMin={setNewMin}
        newMax={newMax}
        setNewMax={setNewMax}
        newReeferClass={newReeferClass}
        setNewReeferClass={setNewReeferClass}
      />

      {/* Edit / Delete Vehicle Modal */}
      <EditDeviceModal
        open={editModalOpen}
        targetId={editTargetId}
        onClose={() => setEditModalOpen(false)}
        onSubmit={handleSubmitEdit}
        submitting={editSubmitting}
        editError={editError}
        editName={editName}
        setEditName={setEditName}
        editCargo={editCargo}
        setEditCargo={setEditCargo}
        editMin={editMin}
        setEditMin={setEditMin}
        editMax={editMax}
        setEditMax={setEditMax}
        editImei={editImei}
        setEditImei={setEditImei}
        editReeferClass={editReeferClass}
        setEditReeferClass={setEditReeferClass}
        editShelfLifeDays={editShelfLifeDays}
        setEditShelfLifeDays={setEditShelfLifeDays}
        resetLoadClock={resetLoadClock}
        setResetLoadClock={setResetLoadClock}
        canDelete={Boolean(onDeleteDevice)}
        confirmDelete={confirmDelete}
        setConfirmDelete={setConfirmDelete}
        isDeleting={isDeleting}
        onDelete={handleDelete}
      />
    </div>
  );
};
