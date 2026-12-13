import React, { useEffect, useState } from 'react';
import { Cpu, RefreshCw, X } from 'lucide-react';
import { apiFetchJson } from '../../api/client';

interface MlopsHealthModalProps {
  open: boolean;
  onClose: () => void;
  isAdmin: boolean;
}

interface MlopsHealthData {
  live_accuracy?: {
    window_days?: number;
    total_predictions?: number;
    false_alarm_rate_pct?: number | null;
    horizons?: Record<string, { samples: number; ml_mae: number; persistence_mae: number }>;
  };
  loaded_bundles?: Record<string, boolean>;
}

interface ModelStatusData {
  loaded?: boolean;
  trained_at?: string;
  real_rows?: number;
  real_buckets?: number;
  sim_rows?: number;
  metrics?: Record<string, { baseline_mae: number; gbm_mae: number; ridge_mae: number; selected: string }>;
}

export const MlopsHealthModal: React.FC<MlopsHealthModalProps> = ({
  open,
  onClose,
  isAdmin,
}) => {
  const [health, setHealth] = useState<MlopsHealthData | null>(null);
  const [status, setStatus] = useState<ModelStatusData | null>(null);
  const [loading, setLoading] = useState(false);
  const [retraining, setRetraining] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const loadData = async () => {
    setLoading(true);
    setMsg(null);
    try {
      const [h, s] = await Promise.all([
        apiFetchJson<MlopsHealthData>('/api/v1/ai/mlops/health?days=7'),
        apiFetchJson<ModelStatusData>('/api/v1/ai/model/status'),
      ]);
      setHealth(h);
      setStatus(s);
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Unable to fetch MLOps metrics');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      loadData();
    }
  }, [open]);

  const handleRetrain = async () => {
    setRetraining(true);
    setMsg(null);
    try {
      const updated = await apiFetchJson<ModelStatusData>('/api/v1/ai/model/retrain', {
        method: 'POST',
        timeoutMs: 60000,
      });
      setStatus(updated);
      setMsg('Temperature predictor retrained and activated.');
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Retraining failed');
    } finally {
      setRetraining(false);
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="AI and MLOps Health"
    >
      <div className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl space-y-4">
        <div className="flex items-center justify-between border-b border-slate-200 pb-3">
          <div className="flex items-center gap-2">
            <Cpu className="h-5 w-5 text-blue-600" />
            <div>
              <h3 className="font-display text-base font-bold text-slate-900">
                AI &amp; MLOps Model Health
              </h3>
              <p className="text-[11px] text-slate-500">
                Live prediction logging, bundle status &amp; MAE metrics
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close AI MLOps modal"
            className="text-slate-400 hover:text-slate-900 cursor-pointer p-1"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {msg && (
          <div className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-800">
            {msg}
          </div>
        )}

        {loading ? (
          <div className="py-8 text-center text-xs text-slate-500 animate-pulse">
            Loading MLOps diagnostics...
          </div>
        ) : (
          <div className="space-y-4 text-xs">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 font-mono">
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
                <div className="text-[10px] text-slate-500">Logged Predictions (7d)</div>
                <div className="mt-0.5 text-base font-bold text-slate-900">
                  {health?.live_accuracy?.total_predictions ?? 0}
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
                <div className="text-[10px] text-slate-500">Real Training Rows</div>
                <div className="mt-0.5 text-base font-bold text-slate-900">
                  {status?.real_rows?.toLocaleString() ?? '--'}
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 col-span-2 sm:col-span-1">
                <div className="text-[10px] text-slate-500">Incident Bundle</div>
                <div className="mt-0.5 text-sm font-bold text-emerald-700">
                  {health?.loaded_bundles?.incident_bundle ? 'ACTIVE' : 'OFFLINE'}
                </div>
              </div>
            </div>

            {status?.metrics && (
              <div className="rounded-lg border border-slate-200 divide-y divide-slate-200">
                <div className="bg-slate-50 px-3 py-2 font-semibold text-slate-700">
                  Multi-Horizon Temperature MAE (Holdout)
                </div>
                {Object.entries(status.metrics).map(([horizon, m]) => (
                  <div
                    key={horizon}
                    className="flex items-center justify-between px-3 py-2 font-mono text-[11px]"
                  >
                    <span className="font-bold text-blue-700">{horizon}</span>
                    <span className="text-slate-600">{m.selected}</span>
                    <span className="font-semibold text-slate-900">
                      MAE {m.gbm_mae.toFixed(3)}°C{' '}
                      <span className="text-slate-400 font-normal">
                        (base {m.baseline_mae.toFixed(3)}°C)
                      </span>
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="flex items-center justify-between border-t border-slate-200 pt-3">
          <span className="font-mono text-[10px] text-slate-400">
            {status?.trained_at ? `Trained: ${status.trained_at}` : ''}
          </span>
          <div className="flex items-center gap-2">
            {isAdmin && (
              <button
                type="button"
                disabled={retraining}
                onClick={handleRetrain}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${retraining ? 'animate-spin' : ''}`} />
                {retraining ? 'Retraining...' : 'Retrain Model'}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
