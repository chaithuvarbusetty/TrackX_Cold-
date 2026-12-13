import React, { useState } from 'react';
import { Activity, CheckCircle2, Clock, ShieldAlert, Sun, Thermometer, Wind, XCircle, Zap } from 'lucide-react';
import { apiFetchJson } from '../../api/client';
import type { Phase2AiPayload } from '../../shared/types';

interface Phase2AiBentoProps {
  phase2: Phase2AiPayload | null;
  loading?: boolean;
}

function severityBadge(level: string): string {
  const u = level.toUpperCase();
  if (u === 'CRITICAL' || u === 'HIGH' || u === 'POOR_SEAL' || u === 'WEAK') {
    return 'bg-rose-100 text-rose-700 border-rose-200';
  }
  if (u === 'MODERATE' || u === 'MEDIUM' || u === 'FAIR') {
    return 'bg-amber-100 text-amber-800 border-amber-200';
  }
  if (u === 'NONE' || u === 'LOW' || u === 'GOOD' || u === 'STRONG' || u === 'NORMAL') {
    return 'bg-emerald-100 text-emerald-800 border-emerald-200';
  }
  return 'bg-slate-100 text-slate-600 border-slate-200';
}

const ENUM_META: Record<string, { label: string; hint: string }> = {
  NO_COOLING_WINDOW: {
    label: 'No Cooling Window',
    hint: 'Needs an active compressor cooling segment (>= 2 packets) to measure pull-down rate.',
  },
  INSUFFICIENT_DATA: {
    label: 'Awaiting Gradient',
    hint: 'Requires at least 3 packets with ambient and chamber readings to compute insulation seal.',
  },
  SENSOR_UNAVAILABLE: {
    label: 'RH Sensor Optional',
    hint: 'Connect a humidity (RH) probe to compute dew point and condensation risk.',
  },
  NOT_EQUIPPED: {
    label: 'Air Probe Not Equipped',
    hint: 'Requires CO2/VOC container air sensors to score air quality.',
  },
  NO_DATA: {
    label: 'No Data',
    hint: 'Waiting for telemetry packets in the selected window.',
  },
  POOR_SEAL: { label: 'Poor Seal', hint: 'Rapid passive warming indicates seal or door heat leak.' },
  GOOD: { label: 'Good Seal', hint: 'Passive warming slope is within healthy insulation limits.' },
  FAIR: { label: 'Fair Seal', hint: 'Moderate passive warming; inspect door gasket if trending up.' },
  STRONG: { label: 'Strong', hint: 'Compressor is pulling down chamber temperature efficiently.' },
  WEAK: { label: 'Weak', hint: 'Slow pull-down rate; check refrigerant or evaporator airflow.' },
};

function formatEnumLabel(raw?: string | null): { label: string; hint?: string } {
  if (!raw) return ENUM_META.NO_DATA;
  const key = raw.toUpperCase();
  if (ENUM_META[key]) return ENUM_META[key];
  return {
    label: key
      .replace(/_/g, ' ')
      .toLowerCase()
      .replace(/\b\w/g, (c) => c.toUpperCase()),
  };
}

function getSealScore100(status?: string | null, leakIdx?: number | null): number | null {
  if (leakIdx != null && Number.isFinite(leakIdx)) {
    return Math.max(15, Math.min(98, Math.round(100 - leakIdx * 35)));
  }
  const u = (status || '').toUpperCase();
  if (u === 'GOOD') return 92;
  if (u === 'FAIR') return 74;
  if (u === 'POOR_SEAL') return 42;
  return null;
}

const PullDownMiniCurve: React.FC<{ rate: number | null | undefined; status: string }> = ({
  rate,
  status,
}) => {
  if (rate == null) {
    return (
      <div className="h-9 flex items-center text-[10px] font-mono text-slate-400">
        {formatEnumLabel(status).label}
      </div>
    );
  }
  const isWeak = status.toUpperCase() === 'WEAK' || rate > -0.05;
  const stroke = isWeak ? '#d97706' : '#2563eb';
  const endY = isWeak ? 22 : 30;
  return (
    <svg viewBox="0 0 110 36" className="w-full h-9 overflow-visible" aria-hidden="true">
      <path
        d="M 2 6 Q 45 22 106 30"
        fill="none"
        stroke="#94a3b8"
        strokeWidth="1.3"
        strokeDasharray="3 3"
      />
      <path
        d={`M 2 6 Q 45 ${isWeak ? 15 : 21} 106 ${endY}`}
        fill="none"
        stroke={stroke}
        strokeWidth="2"
        strokeLinecap="round"
      />
      <circle cx="106" cy={endY} r="3" fill={stroke} />
    </svg>
  );
};

const RiskPolarProfile: React.FC<{
  sources: Array<{ key: string; short: string; val: number }>;
}> = ({ sources }) => {
  const cx = 130;
  const cy = 94;
  const maxR = 60;
  const pt = (i: number, ratio: number): [number, number] => {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / sources.length;
    return [cx + maxR * ratio * Math.cos(a), cy + maxR * ratio * Math.sin(a)];
  };
  const ring = (r: number) => sources.map((_, i) => pt(i, r).join(',')).join(' ');
  const dataPoly = sources
    .map((s, i) => pt(i, Math.max(0.08, s.val / 100)).join(','))
    .join(' ');

  return (
    <svg viewBox="0 0 260 188" className="w-full max-w-[260px] mx-auto select-none" aria-hidden="true">
      {[0.33, 0.66, 1].map((r) => (
        <polygon key={r} points={ring(r)} fill="none" stroke="#e2e8f0" strokeWidth="1" />
      ))}
      {sources.map((_, i) => {
        const [x, y] = pt(i, 1);
        return <line key={i} x1={cx} y1={cy} x2={x} y2={y} stroke="#e2e8f0" strokeWidth="1" />;
      })}
      <polygon points={dataPoly} fill="rgba(37, 99, 235, 0.14)" stroke="#2563eb" strokeWidth="2" />
      {sources.map((s, i) => {
        const [dx, dy] = pt(i, Math.max(0.08, s.val / 100));
        const [lx, ly] = pt(i, 1.25);
        const dotCol = s.val >= 75 ? '#ef4444' : s.val >= 35 ? '#f59e0b' : '#2563eb';
        return (
          <g key={s.key}>
            <circle cx={dx} cy={dy} r="3.5" fill={dotCol} stroke="#ffffff" strokeWidth="1.2" />
            <text
              x={lx}
              y={ly}
              textAnchor="middle"
              className="fill-slate-600 text-[9.5px] font-semibold"
            >
              {s.short}
            </text>
            <text
              x={lx}
              y={ly + 11}
              textAnchor="middle"
              className="fill-slate-900 font-mono text-[9.5px] font-bold"
            >
              {s.val.toFixed(0)}%
            </text>
          </g>
        );
      })}
    </svg>
  );
};

export const Phase2AiBento: React.FC<Phase2AiBentoProps> = ({ phase2, loading }) => {
  const [feedbackStatus, setFeedbackStatus] = useState<string | null>(null);
  const [sendingFeedback, setSendingFeedback] = useState(false);
  const [riskViewMode, setRiskViewMode] = useState<'bars' | 'profile'>('bars');

  const physics = phase2?.coldchain_metrics;
  const fusion = phase2?.risk_fusion;
  const incident = phase2?.incident_classification;
  const air = phase2?.air_quality_intelligence;
  const predId = phase2?.prediction_id;

  const submitFeedback = async (label: 'TRUE_ALERT' | 'FALSE_ALARM') => {
    if (!predId || sendingFeedback || !incident?.available) return;
    setSendingFeedback(true);
    setFeedbackStatus(null);
    try {
      await apiFetchJson('/api/v1/ai/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prediction_id: predId,
          label,
          notes: `Submitted from Thermal Status (${label})`,
        }),
      });
      setFeedbackStatus(label === 'TRUE_ALERT' ? 'Confirmed alert logged (+10×)' : 'Marked as false alarm');
    } catch (err) {
      setFeedbackStatus(err instanceof Error ? err.message : 'Unable to save feedback');
    } finally {
      setSendingFeedback(false);
    }
  };

  const riskSources = [
    { key: 'temperature', label: 'Temperature', short: 'Temp', color: '#2563eb' },
    { key: 'air_quality', label: 'Air / Spoilage', short: 'Air', color: '#0ea5e9' },
    { key: 'tamper', label: 'Door / Tamper', short: 'Tamper', color: '#8b5cf6' },
    { key: 'gps', label: 'GPS Kinematics', short: 'GPS', color: '#10b981' },
    { key: 'health', label: 'Device Health', short: 'Health', color: '#f59e0b' },
  ].map((s) => ({
    ...s,
    val: Number(fusion?.risk_sources?.[s.key] ?? 0),
  }));

  const totalShare = riskSources.reduce((acc, s) => acc + s.val, 0);
  const probs = incident?.event_probabilities ?? {};
  const doorProb = Number(probs.DOOR_OPEN ?? 0);
  const powerProb = Number(probs.POWER_FAULT ?? 0);
  const exc30Prob = incident?.excursion_prob_30m_pct;

  const maxDoseBudget = 12.0;
  const doseVal = physics?.excursion_dose_c_min ?? 0;
  const dosePct = Math.min(100, (doseVal / maxDoseBudget) * 100);
  const budgetIntactPct = Math.max(0, Math.round(100 - dosePct));
  const sealScore = getSealScore100(physics?.insulation_status, physics?.insulation_leak_index);

  const fusionLevel = (fusion?.risk_level || 'LOW').toUpperCase();
  const actionBorder =
    fusionLevel === 'CRITICAL'
      ? 'border-l-rose-500 bg-rose-50/70 text-rose-900'
      : fusionLevel === 'HIGH' || fusionLevel === 'MODERATE' || fusionLevel === 'MEDIUM'
        ? 'border-l-amber-500 bg-amber-50/75 text-amber-900'
        : 'border-l-emerald-500 bg-emerald-50/70 text-emerald-900';

  const verdictStyle = !incident?.available
    ? 'border-slate-200 bg-slate-50 text-slate-700'
    : incident.predicted_event === 'NORMAL'
      ? 'border-emerald-200 bg-emerald-50/80 text-emerald-900'
      : incident.predicted_event === 'DOOR_OPEN'
        ? 'border-amber-200 bg-amber-50/90 text-amber-900'
        : 'border-rose-200 bg-rose-50/90 text-rose-900';

  return (
    <section className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3 items-stretch">
      {/* Card 1: Cold-Chain Physics Metrics */}
      <div className="surface-panel rounded-xl p-5 flex flex-col justify-between gap-3.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Thermometer className="h-4 w-4 text-blue-600 shrink-0" />
            <h3 className="font-display text-sm font-bold text-slate-900">
              Cold-Chain Physics
            </h3>
          </div>
          <span
            className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-bold ${severityBadge(
              physics?.dose_severity || 'NONE'
            )}`}
          >
            DOSE: {physics?.dose_severity || 'NONE'}
          </span>
        </div>

        {/* Excursion Thermal Budget Bar */}
        <div className="rounded-lg border border-slate-200 bg-slate-50/80 p-3">
          <div className="flex items-baseline justify-between gap-2 mb-1.5">
            <span className="text-[11px] font-semibold text-slate-700">
              Excursion Thermal Budget
            </span>
            <span className="font-mono text-xs font-bold text-slate-900 tabular-nums">
              {physics ? `${doseVal.toFixed(1)} / ${maxDoseBudget.toFixed(1)} °C·m` : '--'}
            </span>
          </div>
          <div className="relative h-2 w-full overflow-hidden rounded-full bg-slate-200">
            <div
              className={`h-full rounded-full transition-all duration-300 ${
                dosePct >= 70 ? 'bg-rose-500' : dosePct > 0 ? 'bg-amber-500' : 'bg-emerald-500'
              }`}
              style={{ width: `${doseVal === 0 ? 0 : Math.max(6, dosePct)}%` }}
            />
          </div>
          <div className="mt-1.5 flex items-center justify-between text-[10px] font-mono">
            <span className="text-slate-500">
              {physics ? `${physics.excursion_minutes.toFixed(1)} min out of band` : 'No window'}
            </span>
            <span className={budgetIntactPct >= 85 ? 'font-semibold text-emerald-700' : 'font-semibold text-amber-700'}>
              {budgetIntactPct}% budget intact
            </span>
          </div>
        </div>

        {/* Middle 2-Column Split: Pull-Down & Insulation Seal */}
        <div className="grid grid-cols-2 gap-3 text-xs">
          <div
            className="rounded-lg border border-slate-200 bg-slate-50/75 p-2.5 flex flex-col justify-between"
            title={formatEnumLabel(physics?.pulldown_status).hint}
          >
            <div className="text-[11px] text-slate-500">Pull-Down Rate</div>
            <div className="mt-0.5 font-mono text-base font-bold text-slate-900 tabular-nums">
              {physics?.pulldown_rate_c_per_min != null
                ? `${physics.pulldown_rate_c_per_min.toFixed(2)}°/m`
                : '--'}
            </div>
            <PullDownMiniCurve
              rate={physics?.pulldown_rate_c_per_min}
              status={physics?.pulldown_status || 'NO_DATA'}
            />
          </div>

          <div
            className="rounded-lg border border-slate-200 bg-slate-50/75 p-2.5 flex flex-col justify-between"
            title={formatEnumLabel(physics?.insulation_status).hint}
          >
            <div className="text-[11px] text-slate-500">Insulation Seal</div>
            <div className="mt-0.5 font-mono text-sm font-bold text-slate-900">
              {sealScore != null ? (
                <>
                  {sealScore} <span className="text-[11px] font-normal text-slate-400">/ 100</span>
                </>
              ) : (
                formatEnumLabel(physics?.insulation_status).label
              )}
            </div>
            <div className="flex gap-1 my-2">
              {Array.from({ length: 10 }, (_, i) => {
                const filled = sealScore != null && (i + 1) * 10 <= sealScore;
                const segCol = !filled
                  ? 'bg-slate-200'
                  : sealScore >= 85
                    ? 'bg-emerald-500'
                    : sealScore >= 65
                      ? 'bg-sky-500'
                      : 'bg-amber-500';
                return <span key={i} className={`flex-1 h-2 rounded-[2px] ${segCol}`} />;
              })}
            </div>
            <div className="text-[10px] font-mono text-slate-500 truncate">
              {physics?.insulation_leak_index != null
                ? `Leak idx ${physics.insulation_leak_index}`
                : formatEnumLabel(physics?.insulation_status).label}
            </div>
          </div>
        </div>

        {/* Virtual Product Core Temperature (Newton's Law of Cooling) */}
        {physics?.product_core_temp_c != null && (() => {
          const cst = physics.product_core_status || 'SAFE';
          const coreBadge =
            cst === 'CORE_BREACH'
              ? 'bg-rose-100 text-rose-700 border-rose-200'
              : cst === 'BUFFER_ACTIVE'
                ? 'bg-sky-100 text-sky-800 border-sky-200'
                : cst === 'WARMING'
                  ? 'bg-amber-100 text-amber-800 border-amber-200'
                  : 'bg-emerald-100 text-emerald-800 border-emerald-200';
          const coreLabel =
            cst === 'CORE_BREACH'
              ? 'Core Breach'
              : cst === 'BUFFER_ACTIVE'
                ? 'Air Spike · Core Safe'
                : cst === 'WARMING'
                  ? 'Warming'
                  : 'Core Safe';
          const delta = physics.air_vs_core_delta_c ?? 0;

          return (
            <div
              className="rounded-lg border border-violet-200/80 bg-violet-50/55 px-3 py-2 flex items-center justify-between gap-2 text-[11px]"
              title="1st-order thermal lag model estimating actual product core temperature vs. chamber air"
            >
              <div>
                <div className="font-semibold text-slate-800">
                  Est. Product Core{' '}
                  <span className="font-mono font-bold text-violet-800 tabular-nums">
                    {physics.product_core_temp_c.toFixed(2)}°C
                  </span>
                </div>
                <div className="font-mono text-[10px] text-slate-600">
                  {physics.cargo_thermal_mass || 'Cargo'} · τ={physics.thermal_lag_tau_min ?? 40}m ·{' '}
                  {physics.kalman_temp_c != null ? `Kalman ${physics.kalman_temp_c.toFixed(2)}°C` : ''}{' '}
                  {physics.sensor_glitch_filtered
                    ? '· Glitch Damped'
                    : Math.abs(delta) >= 0.15
                      ? `· Air ${delta > 0 ? `+${delta.toFixed(1)}` : delta.toFixed(1)}°C`
                      : '· Equilibrium'}
                </div>
              </div>
              <span className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-bold ${coreBadge}`}>
                {coreLabel}
              </span>
            </div>
          );
        })()}

        {/* Condensation / Dew Margin Strip */}
        {physics?.dew_point_c != null ? (
          <div
            className="rounded-lg border border-slate-200 bg-slate-50/75 px-3 py-2 flex items-center justify-between gap-2 text-[11px]"
            title={formatEnumLabel(physics?.condensation_risk).hint}
          >
            <div>
              <div className="font-semibold text-slate-700">Condensation / Dew</div>
              <div className="font-mono text-slate-600">
                Dew {physics.dew_point_c}°C · {formatEnumLabel(physics.condensation_risk).label}
              </div>
            </div>
            <span
              className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-bold ${severityBadge(
                physics.condensation_risk
              )}`}
            >
              {formatEnumLabel(physics.condensation_risk).label}
            </span>
          </div>
        ) : (
          <div
            className="rounded-lg border border-dashed border-slate-300 bg-slate-50/70 px-3 py-2 flex items-center justify-between gap-2 text-[11px]"
            title={formatEnumLabel(physics?.condensation_risk).hint}
          >
            <span className="font-medium text-slate-500">Condensation / Dew</span>
            <span className="text-slate-500">Temp-Only · Optional RH probe</span>
          </div>
        )}
      </div>

      {/* Card 2: 5-Source AI Risk Fusion */}
      <div className="surface-panel rounded-xl p-5 flex flex-col justify-between gap-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-sky-600 shrink-0" />
            <h3 className="font-display text-sm font-bold text-slate-900">
              5-Source AI Risk Fusion
            </h3>
          </div>
          <div className="flex items-center gap-1.5">
            <span
              className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-bold ${severityBadge(
                fusionLevel
              )}`}
            >
              {fusion ? `${fusion.overall_risk_score.toFixed(0)}/100 · ${fusionLevel}` : loading ? 'LOADING' : 'STANDBY'}
            </span>
            <div className="inline-flex rounded-md border border-slate-200 bg-slate-100 p-0.5 text-[10px] font-semibold">
              <button
                type="button"
                onClick={() => setRiskViewMode('bars')}
                className={`rounded px-1.5 py-0.5 cursor-pointer transition-colors ${
                  riskViewMode === 'bars' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-500'
                }`}
              >
                Bars
              </button>
              <button
                type="button"
                onClick={() => setRiskViewMode('profile')}
                className={`rounded px-1.5 py-0.5 cursor-pointer transition-colors ${
                  riskViewMode === 'profile' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-500'
                }`}
              >
                Profile
              </button>
            </div>
          </div>
        </div>

        {/* Stacked Composition Strip */}
        <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100 flex gap-[2px]">
          {totalShare > 0 ? (
            riskSources
              .filter((s) => s.val > 0)
              .map((s) => (
                <div
                  key={s.key}
                  title={`${s.label}: ${s.val.toFixed(0)}%`}
                  style={{ width: `${(s.val / totalShare) * 100}%`, backgroundColor: s.color }}
                  className="h-full transition-all duration-300"
                />
              ))
          ) : (
            <div className="h-full w-full bg-emerald-200" />
          )}
        </div>

        {riskViewMode === 'bars' ? (
          <div className="space-y-2 text-xs flex-1 flex flex-col justify-center">
            {riskSources.map((src) => {
              const barColor =
                src.val >= 70 ? 'bg-rose-500' : src.val >= 35 ? 'bg-amber-500' : 'bg-blue-600';
              return (
                <div key={src.key} className="space-y-0.5">
                  <div className="flex justify-between font-mono text-[11px] text-slate-600">
                    <span>{src.label}</span>
                    <span className="font-semibold text-slate-900 tabular-nums">
                      {src.val.toFixed(0)}%
                    </span>
                  </div>
                  <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
                    <div
                      className={`h-full rounded-full transition-all ${barColor}`}
                      style={{ width: `${Math.min(100, Math.max(0, src.val))}%` }}
                    />
                    <div className="absolute inset-y-0 w-px bg-slate-300/80" style={{ left: '35%' }} />
                    <div className="absolute inset-y-0 w-px bg-slate-300/80" style={{ left: '70%' }} />
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="flex-1 flex items-center justify-center">
            <RiskPolarProfile sources={riskSources} />
          </div>
        )}

        <div className={`rounded-r-lg border-l-[3px] px-3 py-2 text-[11px] leading-snug ${actionBorder}`}>
          <span className="font-semibold">Action: </span>
          {fusion?.recommended_action || 'Awaiting sufficient telemetry for fused risk scoring.'}
        </div>
      </div>

      {/* Card 3: Incident Classifier, Env AI & Operator Feedback */}
      <div className="surface-panel rounded-xl p-5 md:col-span-2 lg:col-span-1 flex flex-col justify-between gap-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Activity className="h-4 w-4 text-emerald-600 shrink-0" />
            <h3 className="font-display text-sm font-bold text-slate-900">
              Incident &amp; Env AI
            </h3>
          </div>
        </div>

        {/* Verdict Banner */}
        <div className={`rounded-lg border px-3 py-2.5 flex items-center justify-between gap-2 text-xs ${verdictStyle}`}>
          <span className="font-bold">
            {incident?.available ? incident.predicted_event.replace(/_/g, ' ') : 'Collecting Baseline'}
          </span>
          <span className="font-mono font-bold tabular-nums">
            {incident?.available ? `${incident.event_confidence_pct.toFixed(1)}%` : 'COLLECTING'}
          </span>
        </div>

        {/* Probability Bars OR Collecting Baseline */}
        {!incident?.available ? (
          <div className="rounded-lg border border-slate-200 bg-slate-50/80 p-3 text-xs space-y-1.5">
            <div className="flex items-center justify-between font-semibold text-slate-700">
              <span>Baseline Window</span>
              <span className="font-mono text-[11px] text-slate-500">Awaiting 13 packets</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
              <div className="h-full w-1/4 rounded-full bg-slate-400" />
            </div>
            <p className="text-[11px] text-slate-500">
              Supervised classifier activates automatically once sufficient telemetry packets arrive.
            </p>
          </div>
        ) : (
          <div className="space-y-2 text-xs">
            {[
              { label: 'Door Open', val: doorProb },
              { label: 'Power Fault', val: powerProb },
              { label: '30m Excursion Risk', val: Number(exc30Prob ?? 0) },
            ].map((item) => {
              const barCol =
                item.val >= 70 ? 'bg-rose-500' : item.val >= 35 ? 'bg-amber-500' : 'bg-blue-600';
              return (
                <div key={item.label} className="space-y-0.5">
                  <div className="flex justify-between font-mono text-[11px] text-slate-600">
                    <span>{item.label}</span>
                    <span className="font-semibold text-slate-900 tabular-nums">
                      {item.val.toFixed(0)}%
                    </span>
                  </div>
                  <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
                    <div
                      className={`h-full rounded-full transition-all ${barCol}`}
                      style={{ width: `${Math.min(100, Math.max(0, item.val))}%` }}
                    />
                    <div className="absolute inset-y-0 w-px bg-slate-300" style={{ left: '50%' }} />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Multi-Sensor Air Quality Strip */}
        {air?.available ? (
          <div className="rounded-lg border border-slate-200 bg-slate-50/75 p-2.5 text-[11px] space-y-1.5">
            <div className="flex items-center justify-between font-semibold text-slate-700">
              <span className="inline-flex items-center gap-1">
                <Wind className="h-3.5 w-3.5 text-sky-600" /> Container Air AI
              </span>
              <span className="font-mono text-slate-900">
                {air.env_health_score_100 != null
                  ? `Health ${air.env_health_score_100.toFixed(0)}/100`
                  : formatEnumLabel(air.event_type).label}
              </span>
            </div>
            <div className="grid grid-cols-4 gap-1.5 text-center font-mono text-[10px]">
              <div className="rounded border border-slate-200 bg-white py-1">
                <div className="text-slate-400">RH</div>
                <div className="font-bold text-slate-900">
                  {air.readings?.humidity != null ? `${air.readings.humidity}%` : '--'}
                </div>
              </div>
              <div className="rounded border border-slate-200 bg-white py-1">
                <div className="text-slate-400">CO₂</div>
                <div className="font-bold text-slate-900">
                  {air.readings?.co2_ppm != null ? air.readings.co2_ppm : '--'}
                </div>
              </div>
              <div className="rounded border border-slate-200 bg-white py-1">
                <div className="text-slate-400">VOC</div>
                <div className="font-bold text-slate-900">
                  {air.readings?.voc_alcohol != null ? air.readings.voc_alcohol : '--'}
                </div>
              </div>
              <div className="rounded border border-slate-200 bg-white py-1">
                <div className="text-slate-400">PM2.5</div>
                <div className="font-bold text-slate-900">
                  {air.readings?.pm25 != null ? air.readings.pm25 : '--'}
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div
            className="rounded-lg border border-dashed border-slate-300 bg-slate-50/70 px-3 py-2 flex items-center justify-between gap-2 text-[11px]"
            title={formatEnumLabel(air?.event_type).hint}
          >
            <span className="inline-flex items-center gap-1 font-semibold text-slate-600">
              <Wind className="h-3.5 w-3.5 text-sky-600" /> Container Air AI
            </span>
            <span className="text-slate-500">Temp-Only · Optional CO₂ / VOC</span>
          </div>
        )}

        {/* Driver-First In-Cab Loop & Compressor Sense */}
        {(phase2?.driver_alert || incident?.suppressed_false_power_fault || incident?.hardware_confirmed) && (
          <div className="rounded-lg border border-slate-200 bg-slate-50/75 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div className="flex items-center gap-1.5">
              <span
                className={`h-2 w-2 rounded-full ${
                  phase2?.driver_alert?.buzzer_active ? 'bg-rose-500 animate-pulse' : 'bg-emerald-500'
                }`}
              />
              <span className="font-semibold text-slate-700">
                In-Cab Buzzer: {phase2?.driver_alert?.buzzer_active ? 'ACTIVE' : 'STANDBY'}
              </span>
              {phase2?.driver_alert && phase2.driver_alert.door_open_duration_sec > 0 && (
                <span className="font-mono text-amber-700">
                  · Door {Math.floor(phase2.driver_alert.door_open_duration_sec / 60)}m{' '}
                  {phase2.driver_alert.door_open_duration_sec % 60}s
                </span>
              )}
              {phase2?.driver_alert?.escalation_tier && phase2.driver_alert.escalation_tier !== 'NONE' && (
                <span className="rounded bg-amber-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-800 border border-amber-200">
                  {phase2.driver_alert.escalation_label}
                </span>
              )}
            </div>
            {(incident?.suppressed_false_power_fault || incident?.hardware_confirmed) && (
              <span
                className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                  incident.suppressed_false_power_fault
                    ? 'bg-sky-50 text-sky-800 border-sky-200'
                    : 'bg-rose-50 text-rose-700 border-rose-200'
                }`}
              >
                {incident.suppressed_false_power_fault ? 'False Fault Suppressed' : 'Hardware Verified'}
              </span>
            )}
          </div>
        )}

        {/* Operator Closed-Loop Feedback */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-2 text-xs">
          <span className="text-[11px] text-slate-500">
            {feedbackStatus ||
              (predId && incident?.available
                ? 'Verify AI diagnosis:'
                : 'Awaiting samples for diagnosis')}
          </span>
          {predId && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={sendingFeedback || !incident?.available}
                title={!incident?.available ? 'Feedback unlocks once diagnosis is ready' : 'Confirm AI diagnosis'}
                onClick={() => submitFeedback('TRUE_ALERT')}
                className="inline-flex items-center gap-1 rounded-md border border-emerald-300 bg-emerald-50 px-2 py-1 text-[11px] font-semibold text-emerald-800 hover:bg-emerald-100 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                <CheckCircle2 className="h-3 w-3" /> Confirm
              </button>
              <button
                type="button"
                disabled={sendingFeedback || !incident?.available}
                title={!incident?.available ? 'Feedback unlocks once diagnosis is ready' : 'Mark as false alarm'}
                onClick={() => submitFeedback('FALSE_ALARM')}
                className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                <XCircle className="h-3 w-3" /> False
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Full-Width Row: Ambient Route Forecast & Pre-Cool Advisor */}
      {phase2?.ambient_advisor?.available && (() => {
        const adv = phase2.ambient_advisor!;
        const sev = adv.severity || 'OPTIMAL';
        const sevBadge =
          sev === 'PRE_COOL_RECOMMENDED'
            ? 'bg-amber-100 text-amber-800 border-amber-200'
            : sev === 'HIGH_COOLING_LOAD'
              ? 'bg-rose-100 text-rose-700 border-rose-200'
              : 'bg-emerald-100 text-emerald-800 border-emerald-200';
        const sevLabel =
          sev === 'PRE_COOL_RECOMMENDED'
            ? 'Pre-Cool Recommended'
            : sev === 'HIGH_COOLING_LOAD'
              ? 'High Cooling Load'
              : 'Optimal Capacity';

        return (
          <div className="surface-panel rounded-xl p-5 md:col-span-2 lg:col-span-3 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sun className="h-4 w-4 text-amber-500 shrink-0" />
                <h3 className="font-display text-sm font-bold text-slate-900">
                  Ambient Weather &amp; Pre-Cool Advisor
                </h3>
                <span className="rounded border border-slate-200 bg-slate-100 px-2 py-0.5 font-mono text-[10px] font-medium text-slate-600">
                  {adv.source === 'open-meteo' ? 'Live Route Forecast' : 'Diurnal Model'}
                </span>
              </div>
              <span className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${sevBadge}`}>
                {sevLabel}
              </span>
            </div>

            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
                <div className="text-[11px] font-medium text-slate-500">Outside Ambient Peak</div>
                <div className="mt-1 font-mono text-base font-bold text-slate-900 tabular-nums">
                  {adv.ambient_now_c?.toFixed(1)}°C → {adv.ambient_peak_c?.toFixed(1)}°C
                </div>
                <div className="mt-0.5 text-[11px] text-slate-500">
                  Peak in {adv.peak_in_label} ({adv.peak_clock_time})
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
                <div className="text-[11px] font-medium text-slate-500">Ambient Heat-Load Surge</div>
                <div className="mt-1 font-mono text-base font-bold text-amber-700 tabular-nums">
                  {adv.heat_load_surge_pct !== undefined && adv.heat_load_surge_pct >= 0 ? '+' : ''}
                  {adv.heat_load_surge_pct?.toFixed(1)}%
                </div>
                <div className="mt-0.5 text-[11px] text-slate-500">
                  +{adv.projected_chamber_rise_c?.toFixed(2)}°C 3h drift if unadjusted
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
                <div className="text-[11px] font-medium text-slate-500">Required Reefer Duty / Runway</div>
                <div className="mt-1 font-mono text-base font-bold text-slate-900 tabular-nums">
                  {adv.duty_now_pct}% → {adv.duty_peak_pct}%
                </div>
                <div className="mt-0.5 text-[11px] text-slate-500">
                  If off: {adv.runway_now_min}m → {adv.runway_peak_min}m safe
                </div>
              </div>

              <div className="rounded-lg border border-sky-200 bg-sky-50/70 p-3">
                <div className="text-[11px] font-medium text-sky-800">Recommended Pre-Cool Target</div>
                <div className="mt-1 font-mono text-base font-bold text-sky-900 tabular-nums">
                  {adv.recommended_setpoint_c?.toFixed(1)}°C
                </div>
                <div className="mt-0.5 text-[11px] text-sky-700">
                  {adv.setpoint_adjust_c !== undefined && adv.setpoint_adjust_c < 0
                    ? `Lower by ${Math.abs(adv.setpoint_adjust_c).toFixed(1)}°C vs current`
                    : 'Hold current setpoint'}
                </div>
              </div>
            </div>

            {adv.hourly_forecast && adv.hourly_forecast.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50/60 px-3.5 py-2.5">
                <p className="text-xs font-medium text-slate-700">
                  {adv.advisor_action}
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  {adv.hourly_forecast.map((pt) => (
                    <div
                      key={pt.hour_offset}
                      className="rounded-md border border-slate-200 bg-white px-2 py-1 text-center font-mono text-[10px] tabular-nums"
                      title={`Outside forecast at ${pt.clock_time}`}
                    >
                      <div className="text-slate-400">{pt.label}</div>
                      <div className="font-bold text-slate-800">{pt.ambient_temp_c.toFixed(1)}°</div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {/* Full-Width Row: Dynamic Remaining Shelf-Life (FEFO) */}
      {phase2?.fefo_shelf_life?.available && (() => {
        const fefo = phase2.fefo_shelf_life!;
        const pri = fefo.fefo_priority;
        const priBadge =
          pri === 'QUARANTINE'
            ? 'bg-rose-100 text-rose-700 border-rose-200'
            : pri === 'EXPEDITE_NOW'
              ? 'bg-amber-100 text-amber-800 border-amber-200'
              : pri === 'PRIORITIZE_FEFO'
                ? 'bg-sky-100 text-sky-800 border-sky-200'
                : 'bg-emerald-100 text-emerald-800 border-emerald-200';
        const barCol =
          fefo.remaining_pct <= 45
            ? 'bg-rose-500'
            : fefo.remaining_pct <= 70
              ? 'bg-amber-500'
              : fefo.remaining_pct <= 90
                ? 'bg-sky-500'
                : 'bg-emerald-500';

        return (
          <div className="surface-panel rounded-xl p-5 md:col-span-2 lg:col-span-3 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Clock className="h-4 w-4 text-emerald-600 shrink-0" />
                <h3 className="font-display text-sm font-bold text-slate-900">
                  {fefo.cargo_category === 'PHARMA_GDP'
                    ? 'Cargo Shelf-Life & Dispatch Priority'
                    : 'Dynamic Remaining Shelf-Life (FEFO)'}
                </h3>
                <span className="rounded border border-slate-200 bg-slate-100 px-2 py-0.5 font-mono text-[10px] font-medium text-slate-600">
                  {fefo.profile_label}
                </span>
                <span className="rounded border border-slate-200 bg-white px-2 py-0.5 font-mono text-[10px] font-medium text-slate-600">
                  {fefo.gas_factor_active ? 'Temp + CO₂/VOC' : 'Temp-Only Physics'}
                </span>
              </div>
              <span className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${priBadge}`}>
                {fefo.fefo_label}
              </span>
            </div>

            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
                <div className="text-[11px] font-medium text-slate-500">Remaining Shelf-Life</div>
                <div className="mt-1 font-mono text-base font-bold text-slate-900 tabular-nums">
                  {fefo.remaining_days.toFixed(1)}d ({fefo.remaining_hours.toFixed(0)}h)
                </div>
                <div className="mt-0.5 text-[11px] text-slate-500">
                  of {(fefo.nominal_hours / 24).toFixed(0)}d baseline
                  {fefo.elapsed_hours != null ? ` · Elapsed ${fefo.elapsed_hours.toFixed(1)}h` : ''}
                  {fefo.q10_aging_factor != null ? ` · Q₁₀ ${fefo.q10_aging_factor.toFixed(2)}×` : ''}
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
                <div className="text-[11px] font-medium text-slate-500">Quality / Potency Retained</div>
                <div className="mt-1 font-mono text-base font-bold text-emerald-700 tabular-nums">
                  {fefo.remaining_pct.toFixed(1)}%
                </div>
                <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${barCol}`}
                    style={{ width: `${Math.max(4, Math.min(100, fefo.remaining_pct))}%` }}
                  />
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
                <div className="text-[11px] font-medium text-slate-500">Accelerated Loss</div>
                <div className="mt-1 font-mono text-base font-bold text-amber-700 tabular-nums">
                  -{fefo.accelerated_loss_hours.toFixed(1)} hrs
                </div>
                <div className="mt-0.5 text-[11px] text-slate-500">
                  Thermal excursion + gas impact
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
                <div className="text-[11px] font-medium text-slate-500">
                  {fefo.cargo_category === 'PHARMA_GDP' ? 'Recommended Action' : 'FEFO Routing Action'}
                </div>
                <div className="mt-1 font-mono text-sm font-bold text-slate-900">
                  {fefo.fefo_label}
                </div>
                <div className="mt-0.5 text-[11px] leading-snug text-slate-500">
                  {fefo.summary}
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Full-Width Row: Energy & Compressor Efficiency (Module 1 Phase A) */}
      {phase2?.energy_efficiency?.available && (() => {
        const ee = phase2.energy_efficiency!;
        const duty = ee.duty_cycle_pct ?? 0;
        const dutyBadge =
          duty >= 80
            ? 'bg-rose-100 text-rose-700 border-rose-200'
            : duty >= 60
              ? 'bg-amber-100 text-amber-800 border-amber-200'
              : 'bg-emerald-100 text-emerald-800 border-emerald-200';
        return (
          <div className="surface-panel rounded-xl p-4 md:col-span-2 lg:col-span-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Zap className="h-4 w-4 text-amber-500 shrink-0" />
                <h3 className="font-display text-sm font-bold text-slate-900">
                  Energy &amp; Compressor Efficiency
                </h3>
                <span className="rounded border border-slate-200 bg-slate-100 px-2 py-0.5 font-mono text-[10px] font-medium text-slate-600">
                  {ee.inference_mode === 'HARDWARE_SENSE' ? 'Hardware Relay Sense' : 'Software Slope Model'}
                </span>
                {ee.rate_basis && (
                  <span className="rounded border border-slate-200 bg-white px-2 py-0.5 font-mono text-[10px] font-medium text-slate-500">
                    {ee.rate_basis}
                  </span>
                )}
              </div>
              <span className={`rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-semibold ${dutyBadge}`}>
                Duty Cycle: {duty.toFixed(1)}%
              </span>
            </div>

            <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
              <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2">
                <div className="text-[11px] font-medium text-slate-500">Compressor Duty Cycle</div>
                <div className="mt-0.5 font-mono text-sm font-bold text-slate-900 tabular-nums">
                  {duty.toFixed(1)}%
                </div>
                <div className="text-[10px] text-slate-500">
                  {ee.active_cooling_minutes?.toFixed(0)}m active / {ee.monitored_minutes?.toFixed(0)}m window
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2">
                <div className="text-[11px] font-medium text-slate-500">Seal-Drift Energy Penalty</div>
                <div className="mt-0.5 font-mono text-sm font-bold text-amber-700 tabular-nums">
                  +{ee.seal_drift_penalty_pct?.toFixed(1)}%
                </div>
                <div className="text-[10px] text-slate-500">
                  +{ee.excess_cooling_minutes?.toFixed(1)}m extra vs 0.02°/m
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2">
                <div className="text-[11px] font-medium text-slate-500">Estimated Window Cost</div>
                <div className="mt-0.5 font-mono text-sm font-bold text-slate-900 tabular-nums">
                  ₹{ee.total_energy_cost_inr?.toFixed(2)}
                </div>
                <div className="text-[10px] text-slate-500">
                  {ee.usage_label || `${ee.total_energy_kwh?.toFixed(2)} kWh`}
                </div>
              </div>

              <div className="rounded-lg border border-amber-200 bg-amber-50/60 px-3 py-2">
                <div className="text-[11px] font-medium text-amber-900">Door &amp; Seal Waste</div>
                <div className="mt-0.5 font-mono text-sm font-bold text-rose-700 tabular-nums">
                  ₹{ee.estimated_waste_inr?.toFixed(2)}
                </div>
                <div className="text-[10px] text-amber-800">
                  Door open {ee.door_open_minutes?.toFixed(1)}m in window
                </div>
              </div>
            </div>
          </div>
        );
      })()}
    </section>
  );
};
