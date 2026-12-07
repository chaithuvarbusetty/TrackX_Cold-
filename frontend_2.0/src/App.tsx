import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Eye, EyeOff, Lock, X } from 'lucide-react';
import type {
  AlertItem,
  AlertStatus,
  DbDiagnosticsPayload,
  DeviceRecord,
  FleetOverviewPayload,
  GeofenceRecord,
  ModuleId,
  TelemetryPoint,
  TemperatureForecast,
  WsTelemetryMessage,
} from './shared/types';
import type { SimulationActionType } from './server/telemetryEngine';
import { TopNavbar } from './components/TopNavbar';
import { OperationsDrawer } from './components/CargoShell';
import { LiveTrackingPage } from './components/LiveTrackingPage';
import { ThermalStatusPage } from './components/ThermalStatusPage';
import { VehicleReadingsPage } from './components/VehicleReadingsPage';
import { TripsPage } from './components/TripsPage';
import { HelpPage } from './components/HelpPage';
import { ErrorBoundary } from './components/ErrorBoundary';
import {
  PrivacyPolicyModal,
  TermsOfServiceModal,
  OperationsFooter,
} from './components/LegalModals';
import { MapsConfigContext } from './context/MapsConfigContext';

function computeClientForecast(
  samples: Array<{ recorded_at_ms: number; cargo_temp_c: number }>,
  targetMinC = 2,
  targetMaxC = 8
): TemperatureForecast {
  const valid = (samples || []).filter(
    (s): s is TelemetryPoint & { cargo_temp_c: number } =>
      s.cargo_temp_c !== null && s.cargo_temp_c !== undefined && !isNaN(s.cargo_temp_c)
  );

  if (valid.length === 0) {
    return {
      current_temp_c: null,
      predicted_15m_c: null,
      predicted_30m_c: null,
      predicted_60m_c: null,
      rate_c_per_min: 0,
      excursion_risk_pct: 0,
      risk_level: 'LOW',
      baseline_ready: false,
      recommendation: 'Probe standby: Gateway active, awaiting digital sensor probe telemetry.',
    };
  }
  const ordered = [...valid].sort((a, b) => a.recorded_at_ms - b.recorded_at_ms);
  const current = ordered[ordered.length - 1].cargo_temp_c;
  if (ordered.length < 3) {
    return {
      current_temp_c: current,
      predicted_15m_c: null,
      predicted_30m_c: null,
      predicted_60m_c: null,
      rate_c_per_min: 0,
      excursion_risk_pct: 0,
      risk_level: 'LOW',
      baseline_ready: false,
      recommendation: `Acquiring thermal baseline (${ordered.length}/3 packets).`,
    };
  }

  const t0 = ordered[0].recorded_at_ms;
  const xs = ordered.map((s) => (s.recorded_at_ms - t0) / 60000);
  const ys = ordered.map((s) => s.cargo_temp_c);
  const meanX = xs.reduce((a, b) => a + b, 0) / xs.length;
  const meanY = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    const dx = xs[i] - meanX;
    num += dx * (ys[i] - meanY);
    den += dx * dx;
  }
  const spanMin = Math.max(0.05, xs[xs.length - 1] - xs[0]);
  const rawSlope = den > 1e-6 ? num / den : 0;
  const totalDelta = Math.abs(ys[ys.length - 1] - ys[0]);
  const dampedSlope = spanMin < 1.0 && totalDelta < 0.35 ? rawSlope * 0.12 : rawSlope;
  const slope = Math.max(-0.45, Math.min(0.45, dampedSlope));
  const pred15 = Number((current + slope * 15 * 0.85).toFixed(2));
  const pred30 = Number((current + slope * 30 * 0.7).toFixed(2));
  const pred60 = Number((current + slope * 60 * 0.52).toFixed(2));

  let riskPct = 8;
  if (current > targetMaxC || current < targetMinC) riskPct = 92;
  else if (pred30 > targetMaxC || pred30 < targetMinC) riskPct = 78;
  else if (pred60 > targetMaxC || pred60 < targetMinC) riskPct = 56;
  else if (targetMaxC - current < 1.2 || current - targetMinC < 0.8) riskPct = 36;
  else riskPct = Math.max(4, Math.round(Math.abs(slope) * 180));

  const riskLevel = riskPct >= 70 ? 'HIGH' : riskPct >= 35 ? 'MODERATE' : 'LOW';
  const recommendation =
    current > targetMaxC
      ? 'CRITICAL: Cargo temperature above threshold. Inspect refrigeration compressor and door seal immediately.'
      : riskLevel === 'HIGH'
        ? `Thermal drift (+${slope.toFixed(2)}°C/min) projected to breach ${targetMaxC}°C within 30m.`
        : riskLevel === 'MODERATE'
          ? 'Mild thermal warming trend observed. Monitor door dwell intervals.'
          : 'Operating within GDP pharmaceutical cold-chain band (2.0-8.0°C).';

  return {
    current_temp_c: Number(current.toFixed(2)),
    predicted_15m_c: pred15,
    predicted_30m_c: pred30,
    predicted_60m_c: pred60,
    rate_c_per_min: Number(slope.toFixed(3)),
    excursion_risk_pct: riskPct,
    risk_level: riskLevel,
    baseline_ready: true,
    recommendation,
  };
}

export default function App() {
  const [activeModule, setActiveModule] = useState<ModuleId>('live-tracking');
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('GW-001');
  const [overview, setOverview] = useState<FleetOverviewPayload | null>(null);
  const [devices, setDevices] = useState<DeviceRecord[]>([]);
  const [geofences, setGeofences] = useState<GeofenceRecord[]>([]);
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [diagnostics, setDiagnostics] = useState<DbDiagnosticsPayload | null>(null);

  const [selectedHistory, setSelectedHistory] = useState<TelemetryPoint[]>([]);
  const [backendForecast, setBackendForecast] = useState<TemperatureForecast | null>(null);
  const [streamPaused, setStreamPaused] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [monitoringDetailOpen, setMonitoringDetailOpen] = useState(false);
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [termsOpen, setTermsOpen] = useState(false);
  const [tripsResetKey, setTripsResetKey] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [alertToasts, setAlertToasts] = useState<AlertItem[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [currentUser, setCurrentUser] = useState<{
    username: string;
    email?: string;
    role: string;
  } | null>(null);
  const [loginUsername, setLoginUsername] = useState('');
  const [registerEmail, setRegisterEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [authTab, setAuthTab] = useState<'login' | 'register'>('login');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginSubmitting, setLoginSubmitting] = useState(false);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);

  const dismissToast = useCallback((alertId: string) => {
    setAlertToasts((prev) => prev.filter((t) => t.alert_id !== alertId));
  }, []);
  const [googleMapsApiKey, setGoogleMapsApiKey] = useState<string>(
    () => import.meta.env.VITE_GOOGLE_MAPS_API_KEY || ''
  );
  const [quotaExceeded, setQuotaExceeded] = useState(false);
  const [authFailed, setAuthFailed] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const selectedDeviceRef = useRef(selectedDeviceId);
  selectedDeviceRef.current = selectedDeviceId;
  const seenToastIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    fetch('/api/v1/auth/me')
      .then(async (r) => {
        if (!r.ok) {
          setAuthenticated(false);
          setCurrentUser(null);
          return;
        }
        const data = await r.json().catch(() => null);
        setAuthenticated(true);
        if (data?.username) {
          setCurrentUser({
            username: String(data.username),
            email: data.email ? String(data.email) : undefined,
            role: String(data.role || 'operator'),
          });
        }
      })
      .catch(() => {
        setAuthenticated(false);
        setCurrentUser(null);
      })
      .finally(() => setAuthChecking(false));
  }, []);

  useEffect(() => {
    const onQuota = () => setQuotaExceeded(true);
    const onAuth = () => setAuthFailed(true);
    window.addEventListener('gmp-quota-exceeded', onQuota);
    window.addEventListener('gmp-auth-failure', onAuth);
    if (authenticated) {
      fetch('/api/v1/config')
        .then((r) => (r.ok ? r.json() : null))
        .then((cfg: { googleMapsApiKey?: string } | null) => {
          if (cfg?.googleMapsApiKey) {
            setGoogleMapsApiKey(cfg.googleMapsApiKey);
          }
        })
        .catch(() => {});
    }
    return () => {
      window.removeEventListener('gmp-quota-exceeded', onQuota);
      window.removeEventListener('gmp-auth-failure', onAuth);
    };
  }, [authenticated]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const loadInitialData = useCallback(async () => {
    const [ovResp, devResp, geoResp, alertResp, diagResp] = await Promise.all([
      fetch('/api/v1/fleet/overview'),
      fetch('/api/v1/devices'),
      fetch('/api/v1/geofences'),
      fetch('/api/v1/alerts'),
      fetch('/api/v1/db/diagnostics'),
    ]);
    if (ovResp.ok) {
      const ovData = (await ovResp.json()) as FleetOverviewPayload;
      setOverview(ovData);
      const ids = new Set((ovData.fleet_table ?? []).map((r) => r.device_id));
      if (!ids.has(selectedDeviceRef.current)) {
        setSelectedDeviceId(ovData.fleet_table?.[0]?.device_id ?? '');
      }
    }
    if (devResp.ok) {
      const devData = await devResp.json();
      setDevices(devData.devices ?? []);
    }
    if (geoResp.ok) {
      const geoData = await geoResp.json();
      setGeofences(geoData.geofences ?? []);
    }
    if (alertResp.ok) {
      const alertData = await alertResp.json();
      const initialAlerts: AlertItem[] = alertData.alerts ?? [];
      setAlerts(initialAlerts);
      initialAlerts.forEach((a) => seenToastIdsRef.current.add(a.alert_id));
    }
    if (diagResp.ok) {
      setDiagnostics(await diagResp.json());
    }
  }, []);

  const loadDeviceHistory = useCallback(async (devId: string) => {
    setSelectedHistory([]);
    setBackendForecast(null);
    if (!devId) return;
    const res = await fetch(`/api/v1/telemetry/${encodeURIComponent(devId)}/latest`);
    if (!res.ok) {
      setSelectedHistory([]);
      setBackendForecast(null);
      return;
    }
    const data = await res.json();
    setSelectedHistory(data.history ?? []);
    setBackendForecast(data.forecast ?? null);
  }, []);

  useEffect(() => {
    if (!authenticated) return;
    loadInitialData()
      .then(() => setLoadError(null))
      .catch((err) => {
        setLoadError(err instanceof Error ? err.message : 'Unable to reach telemetry server');
      });
    if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  }, [authenticated, loadInitialData]);

  useEffect(() => {
    if (!authenticated) return;
    loadDeviceHistory(selectedDeviceId).catch(() => {});
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({ type: 'SELECT_DEVICE', device_id: selectedDeviceId })
      );
    }
  }, [authenticated, selectedDeviceId, loadDeviceHistory]);

  useEffect(() => {
    if (!authenticated) return;
    let closed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/ws/telemetry`);
      wsRef.current = ws;

      ws.onopen = () => {
        if (closed) return;
        ws.send(
          JSON.stringify({
            type: 'SELECT_DEVICE',
            device_id: selectedDeviceRef.current,
          })
        );
      };

      ws.onmessage = (ev) => {
        if (closed) return;
        try {
          const msg = JSON.parse(ev.data) as WsTelemetryMessage;
          if (msg.type === 'INITIAL_FLEET_STATE' && msg.fleet) {
            setOverview((prev) =>
              prev
                ? {
                    ...prev,
                    fleet_table: msg.fleet!,
                    query_latency_ms: msg.query_latency_ms ?? prev.query_latency_ms,
                  }
                : prev
            );
          } else if (msg.type === 'TELEMETRY_TICK' && msg.tick) {
            const tick = msg.tick;
            setNowMs(msg.server_ts_ms);
            setOverview((prev) => {
              if (!prev) return prev;
              const updatedTrend = [...prev.temperature_trend_24h];
              if (tick.trend_latest && updatedTrend.length > 0) {
                const last = updatedTrend[updatedTrend.length - 1];
                if (last.label === tick.trend_latest.label) {
                  updatedTrend[updatedTrend.length - 1] = tick.trend_latest;
                } else {
                  updatedTrend.push(tick.trend_latest);
                  if (updatedTrend.length > 24) updatedTrend.shift();
                }
              }
              return {
                ...prev,
                kpis: tick.kpis,
                fleet_health: tick.fleet_health,
                fleet_table: tick.updates,
                temperature_trend_24h: updatedTrend,
                query_latency_ms: msg.query_latency_ms ?? prev.query_latency_ms,
              };
            });

            if (
              tick.selected_packet &&
              tick.selected_packet.device_id === selectedDeviceRef.current
            ) {
              const pkt = tick.selected_packet;
              setSelectedHistory((prev) => {
                const last = prev[prev.length - 1];
                if (last && last.seq === pkt.seq) return prev;
                return [...prev.slice(-59), pkt];
              });
            }
            if (tick.selected_forecast) {
              setBackendForecast(tick.selected_forecast);
            }
          } else if (msg.type === 'ALERT_NEW' && msg.alert) {
            const incoming = msg.alert;
            setAlerts((prev) => {
              const filtered = prev.filter((a) => a.alert_id !== incoming.alert_id);
              return [incoming, ...filtered].slice(0, 100);
            });
            if (!seenToastIdsRef.current.has(incoming.alert_id)) {
              seenToastIdsRef.current.add(incoming.alert_id);
              setAlertToasts([incoming]);
              setTimeout(() => {
                setAlertToasts((prev) => prev.filter((t) => t.alert_id !== incoming.alert_id));
              }, 5000);
            }
            if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
              try {
                new Notification(`ColdChain [${incoming.device_id}]: ${incoming.alert_type}`, {
                  body: incoming.message,
                  icon: '/favicon.ico',
                  tag: incoming.alert_id,
                });
              } catch {
                // ignore
              }
            }
          } else if (msg.type === 'ALERT_UPDATED' && msg.alert) {
            const upd = msg.alert;
            setAlerts((prev) =>
              prev.map((a) => (a.alert_id === upd.alert_id ? upd : a))
            );
          }
        } catch {
          // Ignore malformed WS frame
        }
      };

      ws.onclose = () => {
        if (closed) return;
        reconnectTimer = setTimeout(connect, 1500);
      };
    };

    connect();
    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, [authenticated]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginSubmitting(true);
    setLoginError(null);
    try {
      if (authTab === 'register') {
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(registerEmail.trim())) {
          throw new Error('Please enter a valid email address');
        }
        if (loginPassword.length < 8) {
          throw new Error('Password must be at least 8 characters');
        }
        if (!/[A-Z]/.test(loginPassword) || !/[a-z]/.test(loginPassword) || !/[0-9]/.test(loginPassword)) {
          throw new Error('Password must include uppercase, lowercase, and a number');
        }
        if (loginPassword !== confirmPassword) {
          throw new Error('Passwords do not match');
        }
      }
      const endpoint = authTab === 'register' ? '/api/v1/auth/register' : '/api/v1/auth/login';
      const payload = authTab === 'register'
        ? {
            username: loginUsername.trim(),
            email: registerEmail.trim().toLowerCase(),
            password: loginPassword,
          }
        : {
            username: loginUsername.trim(),
            password: loginPassword,
          };
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = typeof body.detail === 'string'
          ? body.detail
          : Array.isArray(body.detail)
            ? body.detail.map((d: any) => d.msg || 'Invalid input').join(', ')
            : 'Authentication failed';
        throw new Error(msg);
      }
      setLoginUsername('');
      setRegisterEmail('');
      setLoginPassword('');
      setConfirmPassword('');
      setShowPassword(false);
      setShowConfirmPassword(false);
      if (body?.username) {
        setCurrentUser({
          username: String(body.username),
          email: body.email ? String(body.email) : undefined,
          role: String(body.role || 'operator'),
        });
      }
      setAuthenticated(true);
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'Authentication failed');
    } finally {
      setLoginSubmitting(false);
    }
  };

  const handleLogout = async () => {
    await fetch('/api/v1/auth/logout', { method: 'POST' }).catch(() => {});
    wsRef.current?.close();
    setAuthenticated(false);
    setCurrentUser(null);
    setOverview(null);
    setDevices([]);
    setAlerts([]);
    setSelectedHistory([]);
  };

  const handleRegisterDevice = async (payload: {
    device_id: string;
    imei: string;
    vehicle_name: string;
    cargo_type: string;
    target_min_c: number;
    target_max_c: number;
    sampling_interval_sec: number;
  }) => {
    const res = await fetch('/api/v1/devices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = typeof body.detail === 'string'
        ? body.detail
        : Array.isArray(body.detail) && body.detail[0]?.msg
          ? String(body.detail[0].msg)
          : body.error || 'Failed to register hardware';
      throw new Error(msg);
    }
    if (body.overview) setOverview(body.overview);
    if (body.device) {
      setDevices((prev) => [...prev, body.device]);
      setSelectedDeviceId(body.device.device_id);
    }
  };

  const handleUpdateDevice = async (
    deviceId: string,
    payload: {
      vehicle_name?: string;
      cargo_type?: string;
      target_min_c?: number;
      target_max_c?: number;
      sampling_interval_sec?: number;
      imei?: string;
    }
  ) => {
    setOverview((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        fleet_table: prev.fleet_table.map((r) =>
          r.device_id === deviceId
            ? {
                ...r,
                vehicle_name: payload.vehicle_name?.trim() || r.vehicle_name,
                cargo_type: payload.cargo_type?.trim() || r.cargo_type,
                target_min_c: payload.target_min_c ?? r.target_min_c,
                target_max_c: payload.target_max_c ?? r.target_max_c,
              }
            : r
        ),
      };
    });
    setDevices((prev) =>
      prev.map((d) =>
        d.device_id === deviceId
          ? {
              ...d,
              vehicle_name: payload.vehicle_name?.trim() || d.vehicle_name,
              cargo_type: payload.cargo_type?.trim() || d.cargo_type,
              target_min_c: payload.target_min_c ?? d.target_min_c,
              target_max_c: payload.target_max_c ?? d.target_max_c,
              imei: payload.imei?.trim() || d.imei,
            }
          : d
      )
    );

    const res = await fetch(`/api/v1/devices/${encodeURIComponent(deviceId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = typeof body.detail === 'string'
        ? body.detail
        : body.error || 'Failed to update vehicle';
      throw new Error(msg);
    }
    if (body.overview) setOverview(body.overview);
    if (body.device) {
      setDevices((prev) =>
        prev.map((d) => (d.device_id === deviceId ? { ...d, ...body.device } : d))
      );
    }
  };

  const handleDeleteDevice = async (deviceId: string) => {
    const res = await fetch(`/api/v1/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE',
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = typeof body.detail === 'string'
        ? body.detail
        : body.error || 'Failed to delete vehicle';
      throw new Error(msg);
    }
    if (body.overview) {
      setOverview(body.overview);
    } else {
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              fleet_table: prev.fleet_table.filter((r) => r.device_id !== deviceId),
            }
          : prev
      );
    }
    setDevices((prev) => {
      const next = prev.filter((d) => d.device_id !== deviceId);
      if (selectedDeviceId === deviceId) {
        setSelectedDeviceId(next[0]?.device_id ?? 'GW-001');
      }
      return next;
    });
  };

  const handleSimulationAction = async (action: SimulationActionType) => {
    const res = await fetch('/api/v1/simulate/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_id: selectedDeviceId, action }),
    });
    if (!res.ok) return;
    const data = await res.json();
    setStreamPaused(Boolean(data.paused));
    if (data.overview) setOverview(data.overview);
    if (data.packet && data.packet.device_id === selectedDeviceId) {
      setSelectedHistory((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.seq === data.packet.seq) return prev;
        return [...prev.slice(-59), data.packet];
      });
    }
  };

  const handleUpdateAlertStatus = async (alertId: string, status: AlertStatus) => {
    const res = await fetch(`/api/v1/alerts/${encodeURIComponent(alertId)}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    if (!res.ok) return;
    const data = await res.json();
    if (data.alert) {
      const updated = data.alert as AlertItem;
      setAlerts((prev) =>
        prev.map((a) => (a.alert_id === updated.alert_id ? updated : a))
      );
      const ovResp = await fetch('/api/v1/fleet/overview');
      if (ovResp.ok) {
        setOverview(await ovResp.json());
      }
    }
  };

  const handleRefreshGeofences = async () => {
    const resp = await fetch('/api/v1/geofences');
    if (resp.ok) {
      const res = await resp.json();
      setGeofences(res.geofences ?? []);
    }
  };

  const handleRunBenchmark = async () => {
    const res = await fetch('/api/v1/db/benchmark', { method: 'POST' });
    if (res.ok) {
      const diag = (await res.json()) as DbDiagnosticsPayload;
      setDiagnostics(diag);
    }
  };

  const handleExportCsv = useCallback(
    async (deviceId: string, fromMs?: number, toMs?: number) => {
      const params = new URLSearchParams({ limit: '1500' });
      if (typeof fromMs === 'number' && !Number.isNaN(fromMs)) {
        params.set('from_ms', String(fromMs));
      }
      if (typeof toMs === 'number' && !Number.isNaN(toMs)) {
        params.set('to_ms', String(toMs));
      }
      const res = await fetch(
        `/api/v1/telemetry/${encodeURIComponent(deviceId)}/export.csv?${params.toString()}`
      );
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        window.alert(errBody.detail || `Unable to export CSV for ${deviceId}`);
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      a.download = `coldchain-${deviceId}-telemetry-${stamp}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    []
  );

  const handleNavigateModule = useCallback((mod: ModuleId, openDetail = false) => {
    setActiveModule(mod);
    if (mod === 'vehicle-readings') {
      setMonitoringDetailOpen(openDetail);
    }
    if (mod === 'trips') {
      setTripsResetKey((k) => k + 1);
    }
  }, []);

  const selectedDevice = useMemo(
    () => devices.find((d) => d.device_id === selectedDeviceId) ?? null,
    [devices, selectedDeviceId]
  );

  const activeForecast = useMemo(() => {
    const selectedRow = overview?.fleet_table.find((r) => r.device_id === selectedDeviceId);
    if (selectedRow?.connectivity === 'OFFLINE') {
      return computeClientForecast(
        [],
        selectedDevice?.target_min_c ?? 2,
        selectedDevice?.target_max_c ?? 8
      );
    }
    const samples = selectedHistory
      .slice(-12)
      .filter((h): h is typeof h & { cargo_temp_c: number } => h.cargo_temp_c != null && !isNaN(Number(h.cargo_temp_c)))
      .map((h) => ({
        recorded_at_ms: h.recorded_at_ms,
        cargo_temp_c: Number(h.cargo_temp_c),
      }));
    const computed = computeClientForecast(
      samples,
      selectedDevice?.target_min_c ?? 2,
      selectedDevice?.target_max_c ?? 8
    );
    if (backendForecast && selectedHistory.length <= 12) {
      return backendForecast;
    }
    return computed;
  }, [overview, selectedDeviceId, selectedHistory, selectedDevice, backendForecast]);

  const mapsConfigValue = useMemo(
    () => ({ googleMapsApiKey, quotaExceeded, authFailed }),
    [googleMapsApiKey, quotaExceeded, authFailed]
  );

  if (authChecking) {
    return (
      <div className="min-h-screen bg-[#07182f] flex items-center justify-center p-6 text-slate-200 text-sm">
        Verifying ColdChain security session...
      </div>
    );
  }

  if (!authenticated) {
    return (
      <div
        className="relative min-h-screen bg-[#07182f] bg-cover bg-center flex items-center justify-center p-4 overflow-hidden"
        style={{ backgroundImage: "url('/assets/login-bg.jpg')" }}
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-gradient-to-b from-[#041022]/75 via-[#07182f]/60 to-[#041022]/85"
        />
        <div className="relative z-10 w-full max-w-sm space-y-6">
          <div className="text-center space-y-1.5">
            <h1 className="font-display text-3xl font-bold tracking-tight text-white">
              Cold<span className="text-sky-400">Chain</span> CMS
            </h1>
            <p className="text-xs text-slate-300">
              Fleet Telemetry &amp; Route Intelligence
            </p>
          </div>

          <div className="rounded-2xl border border-white/15 bg-white/95 p-7 shadow-2xl backdrop-blur-md">
            <div className="flex items-center justify-between border-b border-slate-200/80 pb-4">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-sky-500/15 text-sky-600 shrink-0">
                  <Lock className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="font-display text-base font-bold text-slate-900">
                    {authTab === 'login' ? 'Sign In' : 'Create Account'}
                  </h2>
                  <p className="text-xs text-slate-500">
                    {authTab === 'login' ? 'Access live fleet telemetry' : 'Register a new operator account'}
                  </p>
                </div>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-2 rounded-lg bg-slate-100 p-1 text-xs font-semibold">
              <button
                type="button"
                onClick={() => {
                  setAuthTab('login');
                  setLoginError(null);
                  setLoginUsername('');
                  setRegisterEmail('');
                  setLoginPassword('');
                  setConfirmPassword('');
                  setShowPassword(false);
                  setShowConfirmPassword(false);
                }}
                className={`rounded-md py-1.5 transition-colors cursor-pointer ${
                  authTab === 'login'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => {
                  setAuthTab('register');
                  setLoginError(null);
                  setLoginUsername('');
                  setRegisterEmail('');
                  setLoginPassword('');
                  setConfirmPassword('');
                  setShowPassword(false);
                  setShowConfirmPassword(false);
                }}
                className={`rounded-md py-1.5 transition-colors cursor-pointer ${
                  authTab === 'register'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Register
              </button>
            </div>

            <form onSubmit={handleLogin} className="mt-4 space-y-4 text-xs">
              {loginError && (
                <div className="rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-rose-700 font-medium">
                  {loginError}
                </div>
              )}
              {authTab === 'register' ? (
                <>
                  <div>
                    <label className="mb-1.5 block font-semibold text-slate-700">Username</label>
                    <input
                      type="text"
                      required
                      minLength={3}
                      autoComplete="username"
                      placeholder="Choose a username (3+ chars)"
                      value={loginUsername}
                      onChange={(e) => setLoginUsername(e.target.value)}
                      className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-sky-500 focus:outline-hidden"
                    />
                  </div>
                  <div>
                    <label className="mb-1.5 block font-semibold text-slate-700">Email</label>
                    <input
                      type="email"
                      required
                      autoComplete="email"
                      placeholder="you@company.com"
                      value={registerEmail}
                      onChange={(e) => setRegisterEmail(e.target.value)}
                      className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-sky-500 focus:outline-hidden"
                    />
                  </div>
                </>
              ) : (
                <div>
                  <label className="mb-1.5 block font-semibold text-slate-700">Email</label>
                  <input
                    type="email"
                    required
                    autoComplete="email"
                    placeholder="you@company.com"
                    value={loginUsername}
                    onChange={(e) => setLoginUsername(e.target.value)}
                    className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-sky-500 focus:outline-hidden"
                  />
                </div>
              )}
              <div>
                <label className="mb-1.5 block font-semibold text-slate-700">Password</label>
                <div className="relative">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
                    minLength={authTab === 'register' ? 8 : 1}
                    autoComplete={authTab === 'register' ? 'new-password' : 'current-password'}
                    placeholder={authTab === 'register' ? 'Min 8 chars, A-Z, a-z, 0-9' : 'Enter password'}
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    className="h-10 w-full rounded-lg border border-slate-300 bg-white pl-3 pr-10 text-sm text-slate-900 focus:border-sky-500 focus:outline-hidden"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute inset-y-0 right-0 flex items-center px-3 text-slate-400 hover:text-slate-700 cursor-pointer"
                  >
                    {showPassword ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
                  </button>
                </div>
              </div>
              {authTab === 'register' && (
                <>
                  <div>
                    <label className="mb-1.5 block font-semibold text-slate-700">Confirm Password</label>
                    <div className="relative">
                      <input
                        type={showConfirmPassword ? 'text' : 'password'}
                        required
                        minLength={8}
                        autoComplete="new-password"
                        placeholder="Re-enter password"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        className="h-10 w-full rounded-lg border border-slate-300 bg-white pl-3 pr-10 text-sm text-slate-900 focus:border-sky-500 focus:outline-hidden"
                      />
                      <button
                        type="button"
                        onClick={() => setShowConfirmPassword((v) => !v)}
                        aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                        className="absolute inset-y-0 right-0 flex items-center px-3 text-slate-400 hover:text-slate-700 cursor-pointer"
                      >
                        {showConfirmPassword ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5 rounded-lg bg-slate-50 border border-slate-200 p-2.5 text-[11px]">
                    <span className={loginPassword.length >= 8 ? 'text-emerald-700 font-semibold' : 'text-slate-500'}>
                      {loginPassword.length >= 8 ? '✓' : '○'} 8+ characters
                    </span>
                    <span className={/[A-Z]/.test(loginPassword) && /[a-z]/.test(loginPassword) ? 'text-emerald-700 font-semibold' : 'text-slate-500'}>
                      {/[A-Z]/.test(loginPassword) && /[a-z]/.test(loginPassword) ? '✓' : '○'} Upper &amp; lower case
                    </span>
                    <span className={/[0-9]/.test(loginPassword) ? 'text-emerald-700 font-semibold' : 'text-slate-500'}>
                      {/[0-9]/.test(loginPassword) ? '✓' : '○'} At least 1 number
                    </span>
                    <span className={confirmPassword.length > 0 && loginPassword === confirmPassword ? 'text-emerald-700 font-semibold' : 'text-slate-500'}>
                      {confirmPassword.length > 0 && loginPassword === confirmPassword ? '✓' : '○'} Passwords match
                    </span>
                  </div>
                </>
              )}
              <button
                type="submit"
                disabled={loginSubmitting}
                className="w-full rounded-lg bg-sky-600 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-sky-700 disabled:opacity-50 cursor-pointer transition-colors"
              >
                {loginSubmitting
                  ? (authTab === 'register' ? 'Creating Account...' : 'Signing In...')
                  : (authTab === 'register' ? 'Create Account' : 'Sign In')}
              </button>
            </form>
          </div>
        </div>
      </div>
    );
  }

  return (
    <MapsConfigContext.Provider value={mapsConfigValue}>
      <div className="relative min-h-screen app-backdrop-canvas text-slate-900">
        {quotaExceeded && (
          <div className="bg-amber-50 border-b border-amber-200 text-amber-900 px-4 py-2.5 text-xs md:text-sm text-center sticky top-0 z-50 shadow-sm">
            <span>
              Google Maps Platform quota reached. If you are the app owner, visit{' '}
              <a
                href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
                target="_blank"
                rel="noopener noreferrer"
                className="underline font-semibold text-amber-950 hover:text-amber-800"
              >
                maps developer site
              </a>{' '}
              for instructions to update your account.
            </span>
          </div>
        )}
        <div className="relative z-10 flex min-h-screen flex-col">
          <TopNavbar
            activeModule={activeModule}
            onSelectModule={(mod) => handleNavigateModule(mod, false)}
            activeAlertCount={overview?.kpis.active_alerts ?? 0}
            onOpenAlertsDrawer={() => setDrawerOpen(true)}
            onLogout={() => setLogoutConfirmOpen(true)}
            currentUser={currentUser}
          />

        <main className="mx-auto w-full max-w-[1440px] flex-1 px-6 py-6">
          {!overview ? (
            <div className="surface-panel rounded-xl p-12 text-center text-sm text-slate-600 space-y-3">
              {loadError ? (
                <>
                  <div className="font-semibold text-rose-700">Failed to connect to TracX Telemetry Server</div>
                  <div className="text-xs text-slate-500">{loadError}</div>
                  <button
                    type="button"
                    onClick={() => {
                      setLoadError(null);
                      loadInitialData().catch((err) =>
                        setLoadError(err instanceof Error ? err.message : 'Unable to reach telemetry server')
                      );
                    }}
                    className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 cursor-pointer"
                  >
                    Retry Connection
                  </button>
                </>
              ) : (
                'Loading fleet telemetry stream...'
              )}
            </div>
          ) : (
            <>
              {activeModule === 'live-tracking' && (
                <LiveTrackingPage
                  overview={overview}
                  selectedDeviceId={selectedDeviceId}
                  onSelectDevice={setSelectedDeviceId}
                  onNavigateModule={handleNavigateModule}
                  onExportCsv={handleExportCsv}
                  geofences={geofences}
                  liveHistory={selectedHistory}
                  nowMs={nowMs}
                />
              )}

              {activeModule === 'thermal-status' && (
                <ThermalStatusPage
                  overview={overview}
                  selectedDeviceId={selectedDeviceId}
                  onSelectDevice={setSelectedDeviceId}
                  onNavigateModule={handleNavigateModule}
                  onExportCsv={handleExportCsv}
                  forecast={activeForecast}
                  nowMs={nowMs}
                />
              )}

              {activeModule === 'vehicle-readings' && (
                <VehicleReadingsPage
                  fleetRows={overview.fleet_table}
                  devices={devices}
                  selectedDeviceId={selectedDeviceId}
                  onSelectDevice={setSelectedDeviceId}
                  detailOpen={monitoringDetailOpen}
                  onDetailOpenChange={setMonitoringDetailOpen}
                  liveHistory={selectedHistory}
                  streamPaused={streamPaused}
                  onAction={handleSimulationAction}
                  onExportCsv={handleExportCsv}
                  onRegisterDevice={handleRegisterDevice}
                  onUpdateDevice={handleUpdateDevice}
                  onDeleteDevice={handleDeleteDevice}
                  nowMs={nowMs}
                />
              )}

              {activeModule === 'trips' && (
                <ErrorBoundary fallbackTitle="Trips & Journey Manifest View">
                  <TripsPage
                    key={tripsResetKey}
                    trips={overview.trips_overview.routes}
                    fleetRows={overview.fleet_table}
                    geofences={geofences}
                    onRefreshGeofences={handleRefreshGeofences}
                    onSelectDevice={setSelectedDeviceId}
                    onNavigateModule={handleNavigateModule}
                    onExportCsv={handleExportCsv}
                  />
                </ErrorBoundary>
              )}

              {activeModule === 'help' && (
                <HelpPage
                  fleetRows={overview.fleet_table}
                  onInspectVehicleThermal={(deviceId) => {
                    setSelectedDeviceId(deviceId);
                    setActiveModule('thermal-status');
                  }}
                  onNavigateModule={handleNavigateModule}
                />
              )}
            </>
          )}
        </main>

        <OperationsFooter
          onOpenPrivacy={() => setPrivacyOpen(true)}
          onOpenTerms={() => setTermsOpen(true)}
        />
      </div>

      <OperationsDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        alerts={alerts}
        fleetRows={overview?.fleet_table ?? []}
        diagnostics={diagnostics}
        onUpdateAlertStatus={handleUpdateAlertStatus}
        onFocusVehicle={(id) => {
          setSelectedDeviceId(id);
          setActiveModule('vehicle-readings');
          setMonitoringDetailOpen(true);
        }}
        onRunBenchmark={handleRunBenchmark}
      />

      <PrivacyPolicyModal
        open={privacyOpen}
        onClose={() => setPrivacyOpen(false)}
      />

      <TermsOfServiceModal
        open={termsOpen}
        onClose={() => setTermsOpen(false)}
      />

      {logoutConfirmOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Sign Out"
        >
          <div className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl">
            <h3 className="font-display text-base font-bold text-slate-900">
              Sign Out?
            </h3>
            <p className="mt-1.5 text-xs text-slate-600">
              Are you sure you want to sign out of your account?
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setLogoutConfirmOpen(false)}
                className="rounded-lg border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setLogoutConfirmOpen(false);
                  handleLogout();
                }}
                className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-700 cursor-pointer"
              >
                Yes, Sign Out
              </button>
            </div>
          </div>
        </div>
      )}

      {alertToasts.length > 0 && (
        <div
          aria-live="polite"
          className="fixed bottom-5 right-5 z-50 flex w-full max-w-sm flex-col gap-2.5 pointer-events-none px-4 sm:px-0"
        >
          {alertToasts.map((toast) => {
            const isCritical = toast.severity === 'CRITICAL';
            const isHigh = toast.severity === 'HIGH';
            return (
              <div
                key={toast.alert_id}
                onClick={() => {
                  setSelectedDeviceId(toast.device_id);
                  setDrawerOpen(true);
                  dismissToast(toast.alert_id);
                }}
                className={`pointer-events-auto flex items-start gap-3 rounded-xl border bg-white/95 p-3.5 shadow-xl backdrop-blur-md cursor-pointer transition-all hover:scale-[1.01] ${
                  isCritical
                    ? 'border-rose-300 border-l-4 border-l-rose-600'
                    : isHigh
                      ? 'border-amber-300 border-l-4 border-l-amber-500'
                      : 'border-blue-200 border-l-4 border-l-blue-600'
                }`}
              >
                <div
                  className={`mt-0.5 rounded-lg p-1.5 shrink-0 ${
                    isCritical
                      ? 'bg-rose-100 text-rose-700'
                      : isHigh
                        ? 'bg-amber-100 text-amber-700'
                        : 'bg-blue-100 text-blue-700'
                  }`}
                >
                  <AlertTriangle className="h-4 w-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-bold text-slate-900">
                      {toast.device_id} · {toast.alert_type}
                    </span>
                    <span className="font-mono text-[10px] text-slate-400 shrink-0">
                      {toast.time_str}
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-slate-600 line-clamp-2">
                    {toast.message}
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="Dismiss alert notification"
                  onClick={(e) => {
                    e.stopPropagation();
                    dismissToast(toast.alert_id);
                  }}
                  className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer shrink-0"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
    </MapsConfigContext.Provider>
  );
}
