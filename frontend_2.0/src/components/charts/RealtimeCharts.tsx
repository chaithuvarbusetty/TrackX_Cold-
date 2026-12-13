import React, { useState } from 'react';
import type { TempTrendPoint, TemperatureForecast, TelemetryPoint } from '../../shared/types';

/* 1. Inline Micro Sparkline */
export const MiniSparkline: React.FC<{
  values: (number | null)[];
  color?: string;
  height?: number;
}> = ({ values, color = '#2563eb', height = 22 }) => {
  const cleanValues = (values || []).filter((v): v is number => v !== null && v !== undefined && !isNaN(v));
  if (cleanValues.length < 2) {
    return <div style={{ height }} className="w-16 font-mono text-[9px] text-slate-400 flex items-center">Standby</div>;
  }
  const w = 72;
  const min = Math.min(...cleanValues, 2);
  const max = Math.max(...cleanValues, 8);
  const span = Math.max(0.5, max - min);
  const pts = cleanValues
    .map((v, idx) => {
      const x = (idx / (cleanValues.length - 1)) * w;
      const y = height - 2 - ((v - min) / span) * (height - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  return (
    <svg width={w} height={height} className="overflow-visible shrink-0" aria-hidden="true">
      <polyline
        fill="none"
        stroke={color}
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={pts}
      />
    </svg>
  );
};

function buildNiceTicks(minVal: number, maxVal: number, count = 5): number[] {
  const span = Math.max(1, maxVal - minVal);
  const step = span / (count - 1);
  return Array.from({ length: count }, (_, i) => Number((minVal + i * step).toFixed(1)));
}

/* 2. 24-Hour Fleet Thermal Overview (Zero-Flicker Interactive SVG) */
export const Temp24hChart: React.FC<{
  data: TempTrendPoint[];
  targetMinC?: number;
  targetMaxC?: number;
}> = ({ data, targetMinC = 2.0, targetMaxC = 8.0 }) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (!data || data.length === 0) {
    return (
      <div className="flex h-52 items-center justify-center text-xs text-slate-500">
        Aggregating 24h temperature rollup...
      </div>
    );
  }

  const width = 620;
  const height = 210;
  const padL = 40;
  const padR = 14;
  const padT = 16;
  const padB = 26;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;

  const dataMin = Math.min(...data.map((d) => d.min_temp_c), targetMinC);
  const dataMax = Math.max(...data.map((d) => d.max_temp_c), targetMaxC);
  const yMin = Math.floor((dataMin - 1.0) * 2) / 2;
  const yMax = Math.ceil((dataMax + 1.0) * 2) / 2;
  const yTicks = buildNiceTicks(yMin, yMax, 5);

  const xPos = (i: number) =>
    padL + (data.length === 1 ? innerW / 2 : (i / (data.length - 1)) * innerW);
  const yPos = (val: number) =>
    padT + innerH - ((val - yMin) / Math.max(0.5, yMax - yMin)) * innerH;

  const avgLine = data
    .map((d, i) => `${xPos(i).toFixed(1)},${yPos(d.avg_temp_c).toFixed(1)}`)
    .join(' ');

  const bandPolygon = [
    ...data.map((d, i) => `${xPos(i).toFixed(1)},${yPos(d.max_temp_c).toFixed(1)}`),
    ...data
      .slice()
      .reverse()
      .map((d, revIdx) => {
        const i = data.length - 1 - revIdx;
        return `${xPos(i).toFixed(1)},${yPos(d.min_temp_c).toFixed(1)}`;
      }),
  ].join(' ');

  const safeTop = yPos(targetMaxC);
  const safeBot = yPos(targetMinC);
  const activePoint = hoverIdx !== null ? data[hoverIdx] : null;

  return (
    <div className="relative w-full">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-52 w-full select-none"
        onMouseLeave={() => setHoverIdx(null)}
      >
        {/* Safe Band 2°C - 8°C */}
        <rect
          x={padL}
          y={safeTop}
          width={innerW}
          height={Math.max(0, safeBot - safeTop)}
          fill="rgba(16, 185, 129, 0.08)"
        />
        <line
          x1={padL}
          y1={safeTop}
          x2={width - padR}
          y2={safeTop}
          stroke="rgba(225, 29, 72, 0.5)"
          strokeDasharray="4 4"
          strokeWidth="1"
        />
        <line
          x1={padL}
          y1={safeBot}
          x2={width - padR}
          y2={safeBot}
          stroke="rgba(37, 99, 235, 0.4)"
          strokeDasharray="4 4"
          strokeWidth="1"
        />

        {/* Y Grid */}
        {yTicks.map((tick) => {
          const y = yPos(tick);
          return (
            <g key={tick}>
              <line
                x1={padL}
                y1={y}
                x2={width - padR}
                y2={y}
                stroke="rgba(148, 163, 184, 0.25)"
              />
              <text
                x={padL - 6}
                y={y + 3}
                textAnchor="end"
                className="fill-slate-600 text-[10px] font-mono"
              >
                {tick.toFixed(0)}°
              </text>
            </g>
          );
        })}

        {/* Min-Max Envelope */}
        <polygon points={bandPolygon} fill="rgba(37, 99, 235, 0.14)" />

        {/* Avg Polyline */}
        <polyline
          fill="none"
          stroke="#2563eb"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          points={avgLine}
        />

        {/* X Labels */}
        {data.map((d, i) => {
          const step = Math.max(1, Math.floor(data.length / 6));
          if (i % step !== 0 && i !== data.length - 1) return null;
          return (
            <text
              key={`${d.label}-${i}`}
              x={xPos(i)}
              y={height - 6}
              textAnchor="middle"
              className="fill-slate-600 text-[10px] font-mono"
            >
              {d.label}
            </text>
          );
        })}

        {/* Hover targets */}
        {data.map((d, i) => (
          <rect
            key={`hit-${i}`}
            x={xPos(i) - innerW / Math.max(2, data.length * 2)}
            y={padT}
            width={innerW / Math.max(1, data.length)}
            height={innerH}
            fill="transparent"
            onMouseEnter={() => setHoverIdx(i)}
          />
        ))}

        {hoverIdx !== null && activePoint && (
          <g>
            <line
              x1={xPos(hoverIdx)}
              y1={padT}
              x2={xPos(hoverIdx)}
              y2={padT + innerH}
              stroke="rgba(37, 99, 235, 0.55)"
              strokeDasharray="3 3"
            />
            <circle
              cx={xPos(hoverIdx)}
              cy={yPos(activePoint.avg_temp_c)}
              r="4"
              fill="#2563eb"
              stroke="#ffffff"
              strokeWidth="2"
            />
          </g>
        )}
      </svg>

      {activePoint && (
        <div className="pointer-events-none absolute right-3 top-2 rounded-lg border border-slate-200 bg-white/95 px-2.5 py-1.5 text-[11px] font-mono shadow-md">
          <div className="font-semibold text-slate-900">{activePoint.label} Bucket</div>
          <div className="text-blue-600">Avg: {activePoint.avg_temp_c.toFixed(2)}°C</div>
          <div className="text-slate-600">
            Range: {activePoint.min_temp_c.toFixed(1)}° – {activePoint.max_temp_c.toFixed(1)}°C
          </div>
          <div className="text-slate-500">{activePoint.readings_count} packets rolled up</div>
        </div>
      )}

      {/* Synchronized 24h Event Timeline Strip */}
      <div className="mt-2 border-t border-slate-200/70 pt-2">
        <div className="mb-1 flex items-center justify-between text-[11px] text-slate-500">
          <span className="font-medium text-slate-700">24-Hour Band Timeline</span>
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-emerald-400" />
              In-Band
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-amber-400" />
              Near Limit
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-rose-500" />
              Excursion
            </span>
          </div>
        </div>
        <div className="flex h-2.5 gap-[2px] overflow-hidden rounded-full bg-slate-100 p-[1px]">
          {data.map((d, idx) => {
            const isOut = d.max_temp_c > targetMaxC || d.min_temp_c < targetMinC;
            const isNear =
              !isOut && (d.max_temp_c >= targetMaxC - 0.8 || d.min_temp_c <= targetMinC + 0.6);
            const segColor = isOut
              ? 'bg-rose-500'
              : isNear
                ? 'bg-amber-400'
                : 'bg-emerald-400/85';
            return (
              <div
                key={`seg-${d.label}-${idx}`}
                onMouseEnter={() => setHoverIdx(idx)}
                title={`${d.label}: ${d.min_temp_c.toFixed(1)}°–${d.max_temp_c.toFixed(1)}°C (${d.readings_count} pkts)`}
                className={`h-full flex-1 cursor-pointer transition-opacity hover:opacity-75 ${segColor}`}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
};

/* 3. AI Predictive Thermal Curve (+15m / +30m / +60m) */
export const AiForecastChart: React.FC<{
  recentTemps: number[];
  productCoreSeries?: number[];
  forecast: TemperatureForecast;
  targetMaxC: number;
  targetMinC?: number;
}> = ({ recentTemps, productCoreSeries = [], forecast, targetMaxC, targetMinC = 2.0 }) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const fallbackTemp = forecast.current_temp_c != null ? forecast.current_temp_c : targetMinC;
  const actual: number[] = recentTemps.length > 0 ? recentTemps.slice(-10) : [fallbackTemp];
  const projected: number[] = (forecast.baseline_ready
    ? [
        actual[actual.length - 1],
        forecast.predicted_15m_c ?? fallbackTemp,
        forecast.predicted_30m_c ?? fallbackTemp,
        forecast.predicted_60m_c ?? fallbackTemp,
      ]
    : [actual[actual.length - 1]]
  ).filter((v): v is number => v !== null && v !== undefined && !isNaN(Number(v)));

  const horizonSpreads = [0, 0.35, 0.65, 1.05];
  const coneUpper = projected.map((v, i) => v + (horizonSpreads[i] ?? 1.05));
  const coneLower = projected.map((v, i) => v - (horizonSpreads[i] ?? 1.05));

  const coreActual: number[] =
    productCoreSeries.length > 0 ? productCoreSeries.slice(-actual.length) : [];
  const allVals = [...actual, ...coreActual, ...coneUpper, ...coneLower, targetMaxC, targetMinC];
  const minVal = Math.floor((Math.min(...allVals) - 0.8) * 2) / 2;
  const maxVal = Math.ceil((Math.max(...allVals) + 0.8) * 2) / 2;
  const yTicks = buildNiceTicks(minVal, maxVal, 4);

  const width = 500;
  const height = 175;
  const padL = 40;
  const padR = 18;
  const padT = 16;
  const padB = 24;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;

  const totalSteps = Math.max(2, actual.length - 1 + Math.max(1, projected.length - 1));
  const xAt = (idx: number) => padL + (idx / totalSteps) * innerW;
  const yAt = (val: number) =>
    padT + innerH - ((val - minVal) / Math.max(1, maxVal - minVal)) * innerH;

  const actualPoints = actual
    .map((v, i) => `${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`)
    .join(' ');
  const corePoints =
    coreActual.length > 1
      ? coreActual
          .map((v, i) => {
            const alignedIdx = Math.max(0, actual.length - coreActual.length + i);
            return `${xAt(alignedIdx).toFixed(1)},${yAt(v).toFixed(1)}`;
          })
          .join(' ')
      : '';

  const projOffset = actual.length - 1;
  const projPoints = projected
    .map((v, i) => `${xAt(projOffset + i).toFixed(1)},${yAt(v).toFixed(1)}`)
    .join(' ');

  const conePolygon =
    projected.length > 1
      ? [
          ...coneUpper.map((v, i) => `${xAt(projOffset + i).toFixed(1)},${yAt(v).toFixed(1)}`),
          ...coneLower
            .slice()
            .reverse()
            .map((v, revIdx) => {
              const i = coneLower.length - 1 - revIdx;
              return `${xAt(projOffset + i).toFixed(1)},${yAt(v).toFixed(1)}`;
            }),
        ].join(' ')
      : '';

  const projColor =
    forecast.risk_level === 'HIGH'
      ? '#e11d48'
      : forecast.risk_level === 'MODERATE'
        ? '#d97706'
        : '#059669';

  const coneFill =
    forecast.risk_level === 'HIGH'
      ? 'rgba(225, 29, 72, 0.14)'
      : forecast.risk_level === 'MODERATE'
        ? 'rgba(217, 119, 6, 0.14)'
        : 'rgba(5, 150, 105, 0.14)';

  const thresholdY = yAt(targetMaxC);
  const lowThresholdY = yAt(targetMinC);
  const nowX = xAt(projOffset);
  const combinedSeries = [
    ...actual.map((v, i) => ({
      idx: i,
      val: v,
      isFuture: false,
      label: i === actual.length - 1 ? 'NOW' : `-${(actual.length - 1 - i) * 5}m`,
      spread: 0,
    })),
    ...projected.slice(1).map((v, i) => ({
      idx: projOffset + 1 + i,
      val: v,
      isFuture: true,
      label: i === 0 ? '+15m ML' : i === 1 ? '+30m ML' : '+60m ML',
      spread: horizonSpreads[i + 1] ?? 1.05,
    })),
  ];
  const hoveredPt = hoverIdx !== null ? combinedSeries[hoverIdx] : null;

  return (
    <div className="relative w-full" onMouseLeave={() => setHoverIdx(null)}>
      {hoveredPt && (
        <div className="pointer-events-none absolute right-3 top-2 z-20 rounded-lg border border-slate-700 bg-slate-900/95 px-2.5 py-1.5 font-mono text-[11px] text-slate-100 shadow-lg">
          <div className="font-bold text-sky-300">{hoveredPt.label}</div>
          <div>
            {hoveredPt.isFuture ? 'Projected: ' : 'Observed: '}
            <b>{hoveredPt.val.toFixed(2)}°C</b>
          </div>
          {hoveredPt.isFuture && (
            <div className="text-[10px] text-slate-300">
              Band: {(hoveredPt.val - hoveredPt.spread).toFixed(1)}° – {(hoveredPt.val + hoveredPt.spread).toFixed(1)}°C
            </div>
          )}
        </div>
      )}
      <svg viewBox={`0 0 ${width} ${height}`} className="h-44 w-full select-none">
      {/* Safe Target Band Shading */}
      <rect
        x={padL}
        y={thresholdY}
        width={innerW}
        height={Math.max(0, lowThresholdY - thresholdY)}
        fill="rgba(16, 185, 129, 0.08)"
      />

      {/* Upper & Lower Target Limits */}
      <line
        x1={padL}
        y1={thresholdY}
        x2={width - padR}
        y2={thresholdY}
        stroke="rgba(225, 29, 72, 0.55)"
        strokeDasharray="4 4"
        strokeWidth="1.2"
      />
      <text
        x={width - padR}
        y={thresholdY - 4}
        textAnchor="end"
        className="fill-rose-600 text-[9px] font-mono font-semibold"
      >
        {targetMaxC.toFixed(1)}°C MAX
      </text>

      <line
        x1={padL}
        y1={lowThresholdY}
        x2={width - padR}
        y2={lowThresholdY}
        stroke="rgba(37, 99, 235, 0.45)"
        strokeDasharray="4 4"
        strokeWidth="1"
      />
      <text
        x={width - padR}
        y={lowThresholdY - 4}
        textAnchor="end"
        className="fill-blue-700 text-[9px] font-mono font-semibold"
      >
        {targetMinC.toFixed(1)}°C MIN
      </text>

      {/* Dynamic Y Axis Ticks */}
      {yTicks.map((t) => {
        const y = yAt(t);
        return (
          <g key={t}>
            <line
              x1={padL}
              y1={y}
              x2={width - padR}
              y2={y}
              stroke="rgba(148, 163, 184, 0.22)"
            />
            <text
              x={padL - 6}
              y={y + 3}
              textAnchor="end"
              className="fill-slate-600 text-[10px] font-mono"
            >
              {t.toFixed(1)}°
            </text>
          </g>
        );
      })}

      {/* NOW Vertical Divider */}
      <line
        x1={nowX}
        y1={padT}
        x2={nowX}
        y2={height - padB}
        stroke="rgba(37, 99, 235, 0.45)"
        strokeDasharray="3 3"
        strokeWidth="1.2"
      />

      {/* Confidence Cone */}
      {conePolygon && <polygon points={conePolygon} fill={coneFill} />}

      {/* Actual Air Line */}
      <polyline
        fill="none"
        stroke="#2563eb"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={actualPoints}
      />

      {/* Est. Product Core Line */}
      {corePoints && (
        <polyline
          fill="none"
          stroke="#7c3aed"
          strokeWidth="2"
          strokeDasharray="3 2"
          strokeLinecap="round"
          strokeLinejoin="round"
          points={corePoints}
        />
      )}

      {/* Forecast Dashed Line */}
      {projected.length > 1 && (
        <polyline
          fill="none"
          stroke={projColor}
          strokeWidth="2.2"
          strokeDasharray="5 4"
          strokeLinecap="round"
          strokeLinejoin="round"
          points={projPoints}
        />
      )}

      {/* Horizon dots */}
      {projected.map((v, i) => (
        <circle
          key={i}
          cx={xAt(projOffset + i)}
          cy={yAt(v)}
          r={i === 0 ? 3.5 : 3}
          fill={i === 0 ? '#2563eb' : projColor}
          stroke="#ffffff"
          strokeWidth="1.5"
        />
      ))}

      {/* X Labels */}
      <text x={padL} y={height - 6} className="fill-slate-500 text-[10px] font-mono">
        History
      </text>
      <text
        x={nowX}
        y={height - 6}
        textAnchor="middle"
        className="fill-blue-600 text-[10px] font-mono font-semibold"
      >
        NOW
      </text>
      {projected.length > 1 && (
        <>
          <text
            x={xAt(projOffset + 1)}
            y={height - 6}
            textAnchor="middle"
            className="fill-slate-600 text-[10px] font-mono"
          >
            +15m
          </text>
          <text
            x={xAt(projOffset + 2)}
            y={height - 6}
            textAnchor="middle"
            className="fill-slate-600 text-[10px] font-mono"
          >
            +30m
          </text>
          <text
            x={xAt(projOffset + 3)}
            y={height - 6}
            textAnchor="end"
            className="fill-slate-600 text-[10px] font-mono"
          >
            +60m
          </text>
        </>
      )}

      {/* Hover Crosshair & Hit Targets */}
      {hoveredPt && (
        <g>
          <line
            x1={xAt(hoveredPt.idx)}
            y1={padT}
            x2={xAt(hoveredPt.idx)}
            y2={height - padB}
            stroke="rgba(15, 23, 42, 0.5)"
            strokeDasharray="3 3"
            strokeWidth="1"
          />
          <circle
            cx={xAt(hoveredPt.idx)}
            cy={yAt(hoveredPt.val)}
            r="4.5"
            fill={hoveredPt.isFuture ? projColor : '#2563eb'}
            stroke="#ffffff"
            strokeWidth="1.5"
          />
        </g>
      )}
      {combinedSeries.map((pt, i) => (
        <rect
          key={`fhit-${i}`}
          x={xAt(pt.idx) - innerW / Math.max(4, combinedSeries.length * 2)}
          y={padT}
          width={innerW / Math.max(2, combinedSeries.length)}
          height={innerH}
          fill="transparent"
          onMouseEnter={() => setHoverIdx(i)}
        />
      ))}
    </svg>
    </div>
  );
};

/* 4. Live Multi-Channel Oscilloscope (Zero-Flicker 1Hz Stream) */
export const LiveOscilloscopeChart: React.FC<{
  history: TelemetryPoint[];
  targetMaxC?: number;
}> = ({ history, targetMaxC = 8.0 }) => {
  const slice = history.slice(-45);
  if (slice.length < 2) {
    return (
      <div className="flex h-48 items-center justify-center text-xs text-slate-500">
        Buffering real-time WebSocket frames...
      </div>
    );
  }

  const width = 680;
  const height = 210;
  const padL = 40;
  const padR = 40;
  const padT = 16;
  const padB = 26;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;

  const validTemps = slice.map((p) => p.cargo_temp_c).filter((t): t is number => t !== null && t !== undefined && !isNaN(t));
  const hasValidTemps = validTemps.length > 0;
  const tempMin = 0;
  const tempMax = Math.max(12, ...(hasValidTemps ? validTemps.map((t) => t + 1) : [10]));
  const speedMax = Math.max(85, ...slice.map((p) => p.speed_kmh + 10));

  const xPos = (i: number) => padL + (i / (slice.length - 1)) * innerW;
  const yTemp = (t: number) =>
    padT + innerH - ((t - tempMin) / (tempMax - tempMin)) * innerH;
  const ySpeed = (s: number) => padT + innerH - (s / speedMax) * innerH;

  const tempPoints = slice
    .map((p, i) => (p.cargo_temp_c !== null && p.cargo_temp_c !== undefined ? `${xPos(i).toFixed(1)},${yTemp(p.cargo_temp_c).toFixed(1)}` : ''))
    .filter(Boolean)
    .join(' ');
  const speedPoints = slice
    .map((p, i) => `${xPos(i).toFixed(1)},${ySpeed(p.speed_kmh).toFixed(1)}`)
    .join(' ');

  const latest = slice[slice.length - 1];
  const limitY = yTemp(targetMaxC);

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="h-52 w-full select-none">
      <line
        x1={padL}
        y1={limitY}
        x2={width - padR}
        y2={limitY}
        stroke="rgba(225, 29, 72, 0.55)"
        strokeDasharray="4 4"
        strokeWidth="1.2"
      />
      <text
        x={padL + 6}
        y={limitY - 4}
        className="fill-rose-600 text-[9px] font-mono font-semibold"
      >
        {targetMaxC.toFixed(1)}°C LIMIT
      </text>

      {[0, 4, 8, 12].map((t) => {
        if (t > tempMax) return null;
        const y = yTemp(t);
        return (
          <g key={t}>
            <line
              x1={padL}
              y1={y}
              x2={width - padR}
              y2={y}
              stroke="rgba(148, 163, 184, 0.25)"
            />
            <text
              x={padL - 6}
              y={y + 3}
              textAnchor="end"
              className="fill-blue-700 text-[10px] font-mono"
            >
              {t}°C
            </text>
          </g>
        );
      })}

      {[0, 40, 80].map((s) => (
        <text
          key={s}
          x={width - padR + 6}
          y={ySpeed(s) + 3}
          textAnchor="start"
          className="fill-emerald-700 text-[10px] font-mono"
        >
          {s}km/h
        </text>
      ))}

      {/* Speed trace */}
      <polyline
        fill="none"
        stroke="rgba(5, 150, 105, 0.65)"
        strokeWidth="1.6"
        points={speedPoints}
      />

      {/* Temperature trace */}
      <polyline
        fill="none"
        stroke="#2563eb"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={tempPoints}
      />

      {/* Latest live markers */}
      {latest.cargo_temp_c !== null && latest.cargo_temp_c !== undefined && (
        <circle
          cx={xPos(slice.length - 1)}
          cy={yTemp(latest.cargo_temp_c)}
          r="4.5"
          fill={latest.cargo_temp_c > targetMaxC ? '#e11d48' : '#2563eb'}
          stroke="#ffffff"
          strokeWidth="2"
        />
      )}
      <circle
        cx={xPos(slice.length - 1)}
        cy={ySpeed(latest.speed_kmh)}
        r="3.5"
        fill="#059669"
        stroke="#ffffff"
        strokeWidth="1.5"
      />

      {/* Timestamps */}
      <text x={padL} y={height - 6} className="fill-slate-500 text-[10px] font-mono">
        {new Date(slice[0].recorded_at_ms).toLocaleTimeString([], { hour12: false })}
      </text>
      <text
        x={width - padR}
        y={height - 6}
        textAnchor="end"
        className="fill-blue-700 text-[10px] font-mono font-medium"
      >
        {new Date(latest.recorded_at_ms).toLocaleTimeString([], { hour12: false })}
      </text>
    </svg>
  );
};

/* 5. Fleet Health SVG Donut */
export const HealthDonutChart: React.FC<{
  good: number;
  fair: number;
  poor: number;
  critical: number;
  score: number;
}> = ({ good, fair, poor, critical, score }) => {
  const total = Math.max(1, good + fair + poor + critical);
  const r = 42;
  const c = 2 * Math.PI * r;

  const segments = [
    { label: 'Good', count: good, color: '#059669' },
    { label: 'Fair', count: fair, color: '#2563eb' },
    { label: 'Poor', count: poor, color: '#d97706' },
    { label: 'Critical', count: critical, color: '#e11d48' },
  ];

  let offset = 0;

  return (
    <div className="flex items-center gap-5">
      <div className="relative h-28 w-28 shrink-0">
        <svg viewBox="0 0 110 110" className="h-full w-full -rotate-90">
          <circle
            cx="55"
            cy="55"
            r={r}
            fill="none"
            stroke="rgba(148, 163, 184, 0.2)"
            strokeWidth="12"
          />
          {segments.map((seg) => {
            if (seg.count === 0) return null;
            const len = (seg.count / total) * c;
            const el = (
              <circle
                key={seg.label}
                cx="55"
                cy="55"
                r={r}
                fill="none"
                stroke={seg.color}
                strokeWidth="12"
                strokeDasharray={`${len} ${c - len}`}
                strokeDashoffset={-offset}
              />
            );
            offset += len;
            return el;
          })}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <span className="text-xl font-bold font-mono text-slate-900 tabular-nums">
            {score}
          </span>
          <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            Index
          </span>
        </div>
      </div>

      <div className="grid flex-1 grid-cols-2 gap-x-4 gap-y-2 text-xs">
        {segments.map((seg) => (
          <div key={seg.label} className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-slate-700">
              <span
                className="h-2 w-2 rounded-full"
                style={{ backgroundColor: seg.color }}
              />
              {seg.label}
            </span>
            <span className="font-mono font-semibold text-slate-900 tabular-nums">
              {seg.count}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
};
