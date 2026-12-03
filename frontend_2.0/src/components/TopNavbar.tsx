import React from 'react';
import type { ModuleId } from '../shared/types';

interface TopNavbarProps {
  activeModule: ModuleId;
  onSelectModule: (mod: ModuleId) => void;
  activeAlertCount: number;
  onOpenAlertsDrawer: () => void;
  onLogout?: () => void;
}

const NAV_ITEMS: Array<{ id: ModuleId; label: string }> = [
  { id: 'live-tracking', label: 'Live Tracking' },
  { id: 'thermal-status', label: 'Thermal Status' },
  { id: 'vehicle-readings', label: 'Vehicle Monitoring' },
  { id: 'trips', label: 'Trips' },
  { id: 'help', label: 'Help' },
];

export const TopNavbar: React.FC<TopNavbarProps> = ({
  activeModule,
  onSelectModule,
  activeAlertCount,
  onOpenAlertsDrawer,
  onLogout,
}) => {
  return (
    <header className="sticky top-0 z-40 border-b border-sky-400/20 bg-[#07182f]/95 text-slate-100 shadow-lg">
      <div className="mx-auto flex h-14 md:h-16 max-w-[1440px] items-center justify-between gap-4 md:gap-8 px-4 sm:px-6">
        {/* Zone 1: Single-line Brand Wordmark */}
        <button
          type="button"
          onClick={() => onSelectModule('live-tracking')}
          className="font-display text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-sky-400"
        >
          Cold<span className="text-sky-400">Chain</span>
        </button>

        {/* Zone 2: 5 Clean Single-Line Navigation Links (Desktop) */}
        <nav
          aria-label="Primary pages"
          className="hidden md:flex items-center gap-6 min-w-0"
        >
          {NAV_ITEMS.map((item) => {
            const isActive = activeModule === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectModule(item.id)}
                className={`relative py-5 text-sm font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-sky-400 ${
                  isActive
                    ? 'text-sky-300 font-semibold'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                {item.label}
                {isActive && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-0 bottom-0 h-0.5 bg-sky-400"
                  />
                )}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: Primary Actions */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onOpenAlertsDrawer}
            className="rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 transition-colors duration-150 hover:bg-sky-400 whitespace-nowrap shrink-0 cursor-pointer tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-300"
          >
            {activeAlertCount > 0 ? `Alerts (${activeAlertCount})` : 'Alerts'}
          </button>
          {onLogout && (
            <button
              type="button"
              onClick={onLogout}
              className="rounded-lg border border-sky-400/30 bg-white/5 px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-white/15 hover:text-white whitespace-nowrap shrink-0 cursor-pointer"
            >
              Sign Out
            </button>
          )}
        </div>
      </div>

      {/* Mobile Primary Navigation Strip (keeps sticky header <= 12% of 844px viewport) */}
      <nav
        aria-label="Mobile primary pages"
        className="flex md:hidden items-center gap-1 overflow-x-auto border-t border-sky-400/15 bg-[#081c36] px-3 py-1.5"
      >
        {NAV_ITEMS.map((item) => {
          const isActive = activeModule === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectModule(item.id)}
              className={`px-3 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer min-h-[36px] ${
                isActive
                  ? 'bg-sky-500/20 text-sky-300 font-semibold'
                  : 'text-slate-300 hover:text-white hover:bg-white/10'
              }`}
            >
              {item.label}
            </button>
          );
        })}
      </nav>
    </header>
  );
};
