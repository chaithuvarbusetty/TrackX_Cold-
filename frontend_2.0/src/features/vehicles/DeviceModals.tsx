import React from 'react';
import { Trash2, X } from 'lucide-react';

export interface RegisterDeviceModalProps {
  open: boolean;
  onClose: () => void;
  onSubmit: (e: React.FormEvent) => void;
  submitting: boolean;
  formError: string | null;
  newId: string;
  setNewId: (v: string) => void;
  newImei: string;
  setNewImei: (v: string) => void;
  newName: string;
  setNewName: (v: string) => void;
  newCargo: string;
  setNewCargo: (v: string) => void;
  newMin: string;
  setNewMin: (v: string) => void;
  newMax: string;
  setNewMax: (v: string) => void;
  newReeferClass?: string;
  setNewReeferClass?: (v: string) => void;
}

export const RegisterDeviceModal: React.FC<RegisterDeviceModalProps> = ({
  open,
  onClose,
  onSubmit,
  submitting,
  formError,
  newId,
  setNewId,
  newImei,
  setNewImei,
  newName,
  setNewName,
  newCargo,
  setNewCargo,
  newMin,
  setNewMin,
  newMax,
  setNewMax,
  newReeferClass = 'HEAVY_TRAILER',
  setNewReeferClass,
}) => {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="Register Gateway Device"
    >
      <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 pb-3">
          <h3 className="font-display text-base font-bold text-slate-900">
            Register Cold-Chain Gateway Device
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close registration modal"
            className="text-slate-400 hover:text-slate-900 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={onSubmit} className="mt-4 space-y-3 text-xs">
          {formError && (
            <div className="rounded-lg border border-rose-300 bg-rose-50 p-2.5 text-rose-700">
              {formError}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-slate-600 font-medium">Gateway ID</label>
              <input
                required
                placeholder="e.g. GW-009"
                value={newId}
                onChange={(e) => setNewId(e.target.value)}
                className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 font-mono text-slate-900"
              />
            </div>
            <div>
              <label className="mb-1 block text-slate-600 font-medium">IMEI</label>
              <input
                required
                placeholder="e.g. 860738070479901"
                value={newImei}
                onChange={(e) => setNewImei(e.target.value)}
                className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 font-mono text-slate-900"
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-slate-600 font-medium">Vehicle Name / Plate</label>
            <input
              required
              placeholder="e.g. BioCarrier TS-09-UX-5510"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 text-slate-900"
            />
          </div>

          <div>
            <label className="mb-1 block text-slate-600 font-medium">Cargo Classification</label>
            <input
              required
              placeholder="e.g. mRNA Vaccines (2-8°C)"
              value={newCargo}
              onChange={(e) => setNewCargo(e.target.value)}
              className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 text-slate-900"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-slate-600 font-medium">Min Temp (°C)</label>
              <input
                required
                type="number"
                step="0.1"
                placeholder="2.0"
                value={newMin}
                onChange={(e) => setNewMin(e.target.value)}
                className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 font-mono text-slate-900"
              />
            </div>
            <div>
              <label className="mb-1 block text-slate-600 font-medium">Max Temp (°C)</label>
              <input
                required
                type="number"
                step="0.1"
                placeholder="8.0"
                value={newMax}
                onChange={(e) => setNewMax(e.target.value)}
                className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 font-mono text-slate-900"
              />
            </div>
          </div>

          {setNewReeferClass && (
            <div>
              <label className="mb-1 block text-slate-600 font-medium">Reefer Class &amp; Fuel Rate</label>
              <select
                value={newReeferClass}
                onChange={(e) => setNewReeferClass(e.target.value)}
                className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 text-slate-900 cursor-pointer"
              >
                <option value="MINI_VAN">Mini City Van · Diesel 1.0 L/hr (₹95/L)</option>
                <option value="MEDIUM_LCV">Medium LCV Truck · Diesel 1.8 L/hr (₹95/L)</option>
                <option value="HEAVY_TRAILER">Heavy Trailer · Diesel 2.5 L/hr (₹95/L)</option>
                <option value="ELECTRIC_REEFER">EV / Cold Box · Electric 3.5 kW (₹9.5/kWh)</option>
              </select>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-200 px-3.5 py-2 font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-lg bg-blue-600 px-4 py-2 font-semibold text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
            >
              {submitting ? 'Provisioning...' : 'Provision Unit'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export interface EditDeviceModalProps {
  open: boolean;
  targetId: string;
  onClose: () => void;
  onSubmit: (e: React.FormEvent) => void;
  submitting: boolean;
  editError: string | null;
  editName: string;
  setEditName: (v: string) => void;
  editCargo: string;
  setEditCargo: (v: string) => void;
  editMin: string;
  setEditMin: (v: string) => void;
  editMax: string;
  setEditMax: (v: string) => void;
  editImei: string;
  setEditImei: (v: string) => void;
  editReeferClass?: string;
  setEditReeferClass?: (v: string) => void;
  editShelfLifeDays?: string;
  setEditShelfLifeDays?: (v: string) => void;
  resetLoadClock?: boolean;
  setResetLoadClock?: (v: boolean) => void;
  canDelete: boolean;
  confirmDelete: boolean;
  setConfirmDelete: (v: boolean) => void;
  isDeleting: boolean;
  onDelete: (id: string) => void;
}

export const EditDeviceModal: React.FC<EditDeviceModalProps> = ({
  open,
  targetId,
  onClose,
  onSubmit,
  submitting,
  editError,
  editName,
  setEditName,
  editCargo,
  setEditCargo,
  editMin,
  setEditMin,
  editMax,
  setEditMax,
  editImei,
  setEditImei,
  editReeferClass = 'HEAVY_TRAILER',
  setEditReeferClass,
  editShelfLifeDays = '',
  setEditShelfLifeDays,
  resetLoadClock = false,
  setResetLoadClock,
  canDelete,
  confirmDelete,
  setConfirmDelete,
  isDeleting,
  onDelete,
}) => {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={`Edit ${targetId} Configuration`}
    >
      <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 pb-3">
          <div>
            <h3 className="font-display text-base font-bold text-slate-900">
              Edit Vehicle Configuration
            </h3>
            <p className="text-[11px] font-mono text-blue-700">Target Callsign: {targetId}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close edit modal"
            className="text-slate-400 hover:text-slate-900 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={onSubmit} className="mt-4 space-y-3 text-xs">
          {editError && (
            <div className="rounded-lg border border-rose-300 bg-rose-50 p-2.5 text-rose-700">
              {editError}
            </div>
          )}

          <div>
            <label className="mb-1 block text-slate-600 font-medium">Vehicle Name / Carrier Plate</label>
            <input
              required
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 text-slate-900"
            />
          </div>

          <div>
            <label className="mb-1 block text-slate-600 font-medium">Cargo Classification</label>
            <input
              required
              value={editCargo}
              onChange={(e) => setEditCargo(e.target.value)}
              className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 text-slate-900"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-slate-600 font-medium">Min Temp Threshold (°C)</label>
              <input
                type="number"
                step="0.1"
                required
                value={editMin}
                onChange={(e) => setEditMin(e.target.value)}
                className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 font-mono text-slate-900"
              />
            </div>
            <div>
              <label className="mb-1 block text-slate-600 font-medium">Max Temp Threshold (°C)</label>
              <input
                type="number"
                step="0.1"
                required
                value={editMax}
                onChange={(e) => setEditMax(e.target.value)}
                className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 font-mono text-slate-900"
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-slate-600 font-medium">Hardware IMEI Serial</label>
            <input
              required
              value={editImei}
              onChange={(e) => setEditImei(e.target.value)}
              className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 font-mono text-slate-900"
            />
          </div>

          {setEditReeferClass && (
            <div>
              <label className="mb-1 block text-slate-600 font-medium">Reefer Class &amp; Fuel Rate</label>
              <select
                value={editReeferClass}
                onChange={(e) => setEditReeferClass(e.target.value)}
                className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 text-slate-900 cursor-pointer"
              >
                <option value="MINI_VAN">Mini City Van · Diesel 1.0 L/hr (₹95/L)</option>
                <option value="MEDIUM_LCV">Medium LCV Truck · Diesel 1.8 L/hr (₹95/L)</option>
                <option value="HEAVY_TRAILER">Heavy Trailer · Diesel 2.5 L/hr (₹95/L)</option>
                <option value="ELECTRIC_REEFER">EV / Cold Box · Electric 3.5 kW (₹9.5/kWh)</option>
              </select>
            </div>
          )}

          {setEditShelfLifeDays && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
              <div>
                <label className="mb-1 block text-slate-600 font-medium">
                  Shelf-Life Baseline (days)
                </label>
                <input
                  type="number"
                  min="0.5"
                  step="0.5"
                  placeholder="Auto by cargo (e.g. 30)"
                  value={editShelfLifeDays}
                  onChange={(e) => setEditShelfLifeDays(e.target.value)}
                  className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 font-mono text-slate-900"
                />
              </div>
              {setResetLoadClock && (
                <label className="flex h-9 items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-medium text-slate-700 cursor-pointer hover:bg-slate-100">
                  <input
                    type="checkbox"
                    checked={resetLoadClock}
                    onChange={(e) => setResetLoadClock(e.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-blue-600 cursor-pointer"
                  />
                  <span>Reset Load Clock (Now)</span>
                </label>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
            {canDelete ? (
              confirmDelete ? (
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-semibold text-rose-700">Delete vehicle?</span>
                  <button
                    type="button"
                    onClick={() => onDelete(targetId)}
                    disabled={isDeleting}
                    className="rounded-md bg-rose-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-rose-700 cursor-pointer disabled:opacity-50"
                  >
                    {isDeleting ? 'Deleting...' : 'Yes, Delete'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="rounded-md border border-slate-200 px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-rose-600 hover:bg-rose-50 hover:text-rose-700 cursor-pointer transition-colors"
                >
                  <Trash2 className="h-3.5 w-3.5" /> Delete Vehicle
                </button>
              )
            ) : (
              <div />
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-slate-200 px-3.5 py-2 font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="rounded-lg bg-blue-600 px-4 py-2 font-semibold text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
              >
                {submitting ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
