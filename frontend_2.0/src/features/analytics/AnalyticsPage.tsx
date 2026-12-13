import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { ModuleId } from '../../shared/types';

interface AnalyticsVehicleRow {
  id: string;
  name?: string;
  energy: 'diesel' | 'electric';
  monitoredHrs: number;
  coolingHrs: number;
  ratePerHr: number;
  tariffInr?: number;
  wastePct: number;
  inRangePct: number;
  leakIndex: number | null;
  co2Kg?: number;
}

interface AnalyticsDockRow {
  name: string;
  avgDwellMin: number;
  tempRiseC: number;
  breaches: number;
  haltCount?: number;
}

interface AnalyticsActionRow {
  target: string;
  problem: string;
  fix: string;
  priority: 'High' | 'Medium' | string;
}

interface AnalyticsRoiPayload {
  periodLabel: string;
  isSample?: boolean;
  vehicles: AnalyticsVehicleRow[];
  docks: AnalyticsDockRow[];
  actions: AnalyticsActionRow[];
}

interface AnalyticsPageProps {
  onSelectDevice?: (deviceId: string) => void;
  onNavigateModule?: (mod: ModuleId) => void;
}

const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

export const AnalyticsPage: React.FC<AnalyticsPageProps> = ({
  onSelectDevice,
  onNavigateModule,
}) => {
  const [days, setDays] = useState<7 | 30>(7);
  const [energy, setEnergy] = useState<'all' | 'diesel' | 'electric'>('all');
  const [dieselRate, setDieselRate] = useState<number>(95.0);
  const [powerRate, setPowerRate] = useState<number>(9.5);
  const [capturePct, setCapturePct] = useState<number>(40);

  const [data, setData] = useState<AnalyticsRoiPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const loadAnalytics = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/v1/analytics/roi?days=${days}`);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.detail || `Failed to load analytics (${res.status})`);
      }
      const json: AnalyticsRoiPayload = await res.json();
      setData(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load analytics');
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => {
    loadAnalytics();
  }, [loadAnalytics]);

  const computed = useMemo(() => {
    const vehicles = data?.vehicles ?? [];
    const rows = vehicles
      .filter((x) => energy === 'all' || x.energy === energy)
      .map((x) => {
        const unitPrice = x.energy === 'diesel' ? dieselRate : powerRate;
        const cost = x.coolingHrs * x.ratePerHr * unitPrice;
        const waste = (cost * x.wastePct) / 100;
        const co2Kg = x.co2Kg ?? x.coolingHrs * x.ratePerHr * (x.energy === 'diesel' ? 2.68 : 0.82);
        return { ...x, cost, waste, co2Kg };
      })
      .sort((a, b) => b.waste - a.waste);

    const totalCost = rows.reduce((s, r) => s + r.cost, 0);
    const totalWaste = rows.reduce((s, r) => s + r.waste, 0);
    const totalHours = rows.reduce((s, r) => s + r.monitoredHrs, 0);
    const totalCo2Kg = rows.reduce((s, r) => s + r.co2Kg, 0);
    const inRange =
      totalHours > 0
        ? rows.reduce((s, r) => s + r.inRangePct * r.monitoredHrs, 0) / totalHours
        : null;
    const maxCost = Math.max(1, ...rows.map((r) => r.cost));

    const sortedDocks = [...(data?.docks ?? [])]
      .sort((a, b) => b.breaches - a.breaches)
      .slice(0, 5);

    const actions = data?.actions ?? [];
    const possibleSaving = (totalWaste * Math.min(capturePct, 100)) / 100;

    return {
      rows,
      totalCost,
      totalWaste,
      totalCo2Kg,
      inRange,
      maxCost,
      sortedDocks,
      actions,
      possibleSaving,
    };
  }, [data, energy, dieselRate, powerRate, capturePct]);

  const handleInspectTarget = (targetId: string) => {
    const isVehicle = (data?.vehicles ?? []).some((v) => v.id === targetId);
    if (isVehicle && onSelectDevice && onNavigateModule) {
      onSelectDevice(targetId);
      onNavigateModule('thermal-status');
    } else if (onNavigateModule) {
      onNavigateModule('trips');
    }
  };

  return (
    <div className="space-y-4 text-sm text-slate-800">
      {/* Header Card */}
      <div className="surface-panel rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-xl font-bold text-slate-900">Analytics &amp; ROI</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            {data?.periodLabel ?? `Last ${days} days`} · Cooling only, estimated across your fleet
            {data?.isSample && (
              <strong className="ml-2 text-amber-700">Sample data</strong>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs font-semibold">
            {([7, 30] as const).map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => setDays(d)}
                className={`rounded-md px-3 py-1.5 cursor-pointer transition-colors ${
                  days === d ? 'bg-blue-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {d}d
              </button>
            ))}
          </div>

          <select
            value={energy}
            onChange={(e) => setEnergy(e.target.value as 'all' | 'diesel' | 'electric')}
            aria-label="Energy type"
            className="h-9 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 focus:border-blue-600 focus:outline-none cursor-pointer"
          >
            <option value="all">All vehicles</option>
            <option value="diesel">Diesel</option>
            <option value="electric">Electric</option>
          </select>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800 flex items-center justify-between gap-3">
          <span>{error}</span>
          <button
            type="button"
            onClick={loadAnalytics}
            className="rounded-md bg-rose-600 px-3 py-1 font-semibold text-white hover:bg-rose-700 cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {/* 4-Column KPI Grid */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="surface-panel rounded-xl p-4">
          <div className="text-xs font-medium text-slate-500">Cooling cost</div>
          <div className="font-mono text-2xl font-bold tabular-nums text-slate-900 mt-1">
            {loading ? '...' : computed.rows.length ? inr(computed.totalCost) : 'No data'}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-500 tabular-nums">
            {computed.totalCo2Kg.toFixed(1)} kg CO₂e (Scope 1/2)
          </div>
        </div>

        <div className="surface-panel rounded-xl p-4">
          <div className="text-xs font-medium text-slate-500">Estimated waste</div>
          <div className="font-mono text-2xl font-bold tabular-nums text-amber-700 mt-1">
            {loading ? '...' : computed.rows.length ? inr(computed.totalWaste) : 'No data'}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">Door open + seal drift</div>
        </div>

        <div className="surface-panel rounded-xl p-4">
          <div className="text-xs font-medium text-slate-500">Time in range</div>
          <div className="font-mono text-2xl font-bold tabular-nums text-emerald-700 mt-1">
            {loading
              ? '...'
              : computed.inRange === null
                ? 'No data'
                : `${computed.inRange.toFixed(1)}%`}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">Fleet thermal SLA</div>
        </div>

        <div className="surface-panel rounded-xl p-4">
          <div className="text-xs font-medium text-slate-500">Open actions</div>
          <div className="font-mono text-2xl font-bold tabular-nums text-slate-900 mt-1">
            {loading ? '...' : String(computed.actions.length)}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">Prioritized fixes</div>
        </div>
      </div>

      {/* Fix These First (Whole Fleet) */}
      <section className="surface-panel rounded-xl p-4">
        <h2 className="font-display text-sm font-bold text-slate-900">Fix these first (whole fleet)</h2>
        {computed.actions.length === 0 ? (
          <p className="mt-2 text-xs text-slate-500">
            {loading ? 'Analyzing fleet telemetry...' : 'No open priority actions in this window.'}
          </p>
        ) : (
          <div className="mt-1">
            {computed.actions.map((a, idx) => (
              <div
                key={`${a.target}-${idx}`}
                className="mt-2 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-2 text-xs"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <span
                    className={`w-16 shrink-0 font-semibold ${
                      a.priority === 'High' ? 'text-rose-700' : 'text-amber-700'
                    }`}
                  >
                    {a.priority}
                  </span>
                  <span className="text-slate-800">
                    <b>{a.target}:</b> {a.problem}. {a.fix}.
                  </span>
                </div>
                {onNavigateModule && (
                  <button
                    type="button"
                    onClick={() => handleInspectTarget(a.target)}
                    className="font-mono text-[11px] font-semibold text-blue-600 hover:underline cursor-pointer shrink-0"
                  >
                    Inspect →
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 2-Column Grid: Cost & Waste by Vehicle + Loading Docks */}
      <div className="grid gap-4 lg:grid-cols-2">
        <section className="surface-panel rounded-xl p-4">
          <h2 className="font-display text-sm font-bold text-slate-900">Cost and waste by vehicle</h2>
          {computed.rows.length === 0 ? (
            <p className="mt-3 text-xs text-slate-500">
              {loading ? 'Loading vehicles...' : 'No vehicle cooling logs found for this filter.'}
            </p>
          ) : (
            <div>
              {computed.rows.map((r) => {
                const barPct = (r.cost / computed.maxCost) * 100;
                const usefulPct = Math.max(0, 100 - r.wastePct);
                const checkSeal = r.leakIndex !== null && r.leakIndex >= 2.5;
                return (
                  <div key={r.id} className="mt-3 text-xs">
                    <div className="flex flex-wrap justify-between gap-2 tabular-nums">
                      <button
                        type="button"
                        onClick={() => handleInspectTarget(r.id)}
                        className="font-mono font-bold text-slate-900 hover:text-blue-600 cursor-pointer"
                      >
                        {r.id}
                        {r.name ? (
                          <span className="ml-1.5 font-sans font-normal text-slate-500">
                            · {r.name}
                          </span>
                        ) : null}
                      </button>
                      <span className="font-mono text-slate-700">
                        {inr(r.cost)}, waste {inr(r.waste)}
                        {checkSeal && <b className="ml-2 text-rose-700">Check seal</b>}
                      </span>
                    </div>
                    <div className="mt-1 h-3 rounded bg-slate-100">
                      <div
                        className="flex h-3 overflow-hidden rounded transition-all duration-200"
                        style={{ width: `${Math.max(4, barPct).toFixed(2)}%` }}
                      >
                        <div className="bg-blue-600 h-full" style={{ width: `${usefulPct.toFixed(2)}%` }} />
                        <div className="bg-amber-500 h-full" style={{ width: `${r.wastePct.toFixed(2)}%` }} />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          <p className="mt-3 text-xs text-slate-500">Blue: useful cooling. Orange: estimated waste.</p>
        </section>

        <section className="surface-panel rounded-xl p-4 overflow-x-auto">
          <h2 className="font-display text-sm font-bold text-slate-900">Loading docks (whole fleet)</h2>
          <table className="mt-2 w-full text-left border-collapse text-xs">
            <thead className="text-slate-500">
              <tr>
                <th className="py-1.5 pr-3 font-medium">Dock</th>
                <th className="py-1.5 px-3 font-medium">Wait</th>
                <th className="py-1.5 px-3 font-medium">Temp rise</th>
                <th className="py-1.5 pl-3 font-medium">Breaches</th>
              </tr>
            </thead>
            <tbody className="tabular-nums font-mono">
              {computed.sortedDocks.length === 0 ? (
                <tr className="border-t border-slate-100">
                  <td colSpan={4} className="py-4 text-center font-sans text-slate-500">
                    {loading ? 'Loading dock metrics...' : 'No dock halts recorded yet.'}
                  </td>
                </tr>
              ) : (
                computed.sortedDocks.map((d) => (
                  <tr key={d.name} className="border-t border-slate-100">
                    <td className="py-2 pr-3 font-sans font-medium text-slate-900">{d.name}</td>
                    <td className="py-2 px-3">{d.avgDwellMin} min</td>
                    <td className={`py-2 px-3 ${d.tempRiseC > 0.5 ? 'text-rose-700 font-semibold' : 'text-emerald-700'}`}>
                      {d.tempRiseC >= 0 ? `+${d.tempRiseC}` : d.tempRiseC}°C
                    </td>
                    <td className="py-2 pl-3 font-semibold text-slate-900">{d.breaches}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </section>
      </div>

      {/* Collapsible Savings Estimate & Fuel Rates */}
      <details open className="surface-panel rounded-xl p-4">
        <summary className="cursor-pointer font-display text-sm font-bold text-slate-900 select-none">
          Savings estimate and fuel rates
        </summary>
        <div className="mt-3 flex flex-wrap gap-4 text-xs">
          <label className="flex flex-col gap-1 text-slate-700">
            <span>Diesel ₹/L</span>
            <input
              type="number"
              min={0}
              step="0.01"
              value={dieselRate}
              onChange={(e) => setDieselRate(Math.max(0, Number(e.target.value) || 0))}
              className="w-40 rounded-lg border border-slate-300 bg-white p-2 font-mono tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none"
            />
          </label>
          <label className="flex flex-col gap-1 text-slate-700">
            <span>Power ₹/kWh</span>
            <input
              type="number"
              min={0}
              step="0.1"
              value={powerRate}
              onChange={(e) => setPowerRate(Math.max(0, Number(e.target.value) || 0))}
              className="w-40 rounded-lg border border-slate-300 bg-white p-2 font-mono tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none"
            />
          </label>
          <label className="flex flex-col gap-1 text-slate-700">
            <span>Waste you can recover %</span>
            <input
              type="number"
              min={0}
              max={100}
              step="1"
              value={capturePct}
              onChange={(e) => setCapturePct(Math.max(0, Math.min(100, Number(e.target.value) || 0)))}
              className="w-40 rounded-lg border border-slate-300 bg-white p-2 font-mono tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none"
            />
          </label>
        </div>
        <p className="mt-3 text-xs text-slate-700">
          Possible saving in this period:{' '}
          <b className="font-mono tabular-nums text-emerald-700 text-sm">
            {inr(computed.possibleSaving)}
          </b>
        </p>
      </details>
    </div>
  );
};
