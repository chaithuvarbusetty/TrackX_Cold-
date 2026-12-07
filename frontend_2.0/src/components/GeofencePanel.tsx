import React from 'react';
import { Plus, Shield, Trash2 } from 'lucide-react';
import type { FleetTableRow, GeofenceRecord } from '../shared/types';

export interface GeofencePanelProps {
  geofences: GeofenceRecord[];
  fleetRows: FleetTableRow[];
  gfName: string;
  setGfName: (v: string) => void;
  gfDevice: string;
  setGfDevice: (v: string) => void;
  gfLat: string;
  setGfLat: (v: string) => void;
  gfLng: string;
  setGfLng: (v: string) => void;
  gfRadius: string;
  setGfRadius: (v: string) => void;
  creatingGf: boolean;
  onCreateGeofence: (e: React.FormEvent) => void;
  onDeleteGeofence: (id: number) => void;
}

export const GeofencePanel: React.FC<GeofencePanelProps> = ({
  geofences,
  fleetRows,
  gfName,
  setGfName,
  gfDevice,
  setGfDevice,
  gfLat,
  setGfLat,
  gfLng,
  setGfLng,
  gfRadius,
  setGfRadius,
  creatingGf,
  onCreateGeofence,
  onDeleteGeofence,
}) => {
  return (
    <div className="space-y-4">
      <form
        onSubmit={onCreateGeofence}
        className="surface-row grid grid-cols-1 gap-3 rounded-lg p-4 text-xs sm:grid-cols-5"
      >
        <input
          required
          value={gfName}
          onChange={(e) => setGfName(e.target.value)}
          placeholder="Zone Name"
          className="h-9 rounded-lg border border-slate-200 bg-white px-3 text-slate-900 sm:col-span-2"
        />
        <input
          required
          value={gfLat}
          onChange={(e) => setGfLat(e.target.value)}
          placeholder="Lat"
          className="h-9 rounded-lg border border-slate-200 bg-white px-3 font-mono text-slate-900"
        />
        <input
          required
          value={gfLng}
          onChange={(e) => setGfLng(e.target.value)}
          placeholder="Lng"
          className="h-9 rounded-lg border border-slate-200 bg-white px-3 font-mono text-slate-900"
        />
        <button
          type="submit"
          disabled={creatingGf}
          className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg bg-blue-600 px-3 font-semibold text-white hover:bg-blue-700 cursor-pointer"
        >
          <Plus className="h-3.5 w-3.5" /> Add Zone
        </button>
        <div className="sm:col-span-5 flex flex-wrap items-center gap-4 text-slate-600">
          <label htmlFor="gf-device-select" className="font-medium">Device Scope:</label>
          <select
            id="gf-device-select"
            value={gfDevice}
            onChange={(e) => setGfDevice(e.target.value)}
            className="h-8 rounded border border-slate-200 bg-white px-2.5 font-mono text-xs text-slate-900 cursor-pointer"
          >
            <option value="ALL">ALL Vehicles</option>
            {fleetRows.map((r) => (
              <option key={r.device_id} value={r.device_id}>
                {r.device_id} · {r.vehicle_name}
              </option>
            ))}
          </select>
          <span>Radius (m):</span>
          <input
            type="number"
            value={gfRadius}
            onChange={(e) => setGfRadius(e.target.value)}
            className="h-8 w-24 rounded border border-slate-200 bg-white px-2 font-mono text-slate-900"
          />
        </div>
      </form>

      <div className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white">
        {geofences.map((gf) => (
          <div
            key={gf.id}
            className="flex items-center justify-between px-4 py-3 text-xs"
          >
            <div className="flex items-center gap-3">
              <Shield className="h-4 w-4 text-blue-600" />
              <div>
                <div className="font-medium text-slate-900">{gf.name}</div>
                <div className="font-mono text-[11px] text-slate-500">
                  {gf.geometry.type} · Scope: {gf.device_id}
                  {gf.geometry.radius_m ? ` · ${gf.geometry.radius_m}m` : ''}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onDeleteGeofence(gf.id)}
              aria-label={`Delete geofence ${gf.name}`}
              className="rounded p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 cursor-pointer"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
};
