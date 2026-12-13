import React, { useEffect, useRef, useState } from 'react';
import { Cpu, HelpCircle, LogOut, Menu, Terminal, User } from 'lucide-react';
import type { ConnectionStatus } from '../../api/client';
import type { ModuleId } from '../../shared/types';

interface TopNavbarProps {
  activeModule: ModuleId;
  onSelectModule: (mod: ModuleId) => void;
  activeAlertCount: number;
  onOpenAlertsDrawer: () => void;
  onOpenMlops?: () => void;
  onLogout?: () => void;
  connectionStatus?: ConnectionStatus;
  currentUser?: {
    username: string;
    email?: string;
    role: string;
  } | null;
}

const NAV_ITEMS: Array<{ id: ModuleId; label: string }> = [
  { id: 'live-tracking', label: 'Live Tracking' },
  { id: 'thermal-status', label: 'Thermal Status' },
  { id: 'vehicle-readings', label: 'Vehicle Monitoring' },
  { id: 'trips', label: 'Trips' },
  { id: 'analytics', label: 'Analytics' },
];

export const TopNavbar: React.FC<TopNavbarProps> = ({
  activeModule,
  onSelectModule,
  activeAlertCount,
  onOpenAlertsDrawer,
  onOpenMlops,
  onLogout,
  connectionStatus = 'live',
  currentUser,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const userInitial = (currentUser?.email || currentUser?.username || 'A')
    .trim()
    .charAt(0)
    .toUpperCase();
  return (
    <header className="sticky top-0 z-50 border-b border-sky-400/20 bg-[#07182f]/95 text-slate-100 shadow-lg">
      <div className="mx-auto flex h-14 md:h-15 max-w-[1680px] items-center justify-between gap-4 md:gap-8 px-4 sm:px-6 lg:px-8">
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
          <span
            title={`Stream status: ${connectionStatus}`}
            className={`hidden sm:inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px] font-semibold uppercase ${
              connectionStatus === 'live'
                ? 'border-emerald-400/30 bg-emerald-500/15 text-emerald-300'
                : connectionStatus === 'reconnecting'
                  ? 'border-amber-400/30 bg-amber-500/15 text-amber-300'
                  : 'border-rose-400/30 bg-rose-500/15 text-rose-300'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                connectionStatus === 'live'
                  ? 'bg-emerald-400 animate-pulse'
                  : connectionStatus === 'reconnecting'
                    ? 'bg-amber-400 animate-pulse'
                    : 'bg-rose-400'
              }`}
            />
            {connectionStatus}
          </span>
          <button
            type="button"
            onClick={onOpenAlertsDrawer}
            className="rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 transition-colors duration-150 hover:bg-sky-400 whitespace-nowrap shrink-0 cursor-pointer tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-300"
          >
            {activeAlertCount > 0 ? `Alerts (${activeAlertCount})` : 'Alerts'}
          </button>
          <div ref={menuRef} className="relative">
            <button
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label="Open user and console menu"
              className="inline-flex items-center gap-2 rounded-lg border border-sky-400/30 bg-white/5 px-2.5 py-1.5 text-xs font-medium text-slate-100 transition-colors hover:bg-white/15 cursor-pointer"
            >
              <span className="flex h-6 w-6 items-center justify-center rounded-full bg-sky-500/25 font-mono text-[11px] font-bold text-sky-300">
                {userInitial}
              </span>
              <Menu className="h-4 w-4 text-slate-200" />
            </button>

            {menuOpen && (
              <div
                role="menu"
                className="absolute right-0 mt-2 w-64 rounded-xl border border-slate-200 bg-white p-2 text-slate-800 shadow-2xl z-50"
              >
                <div className="rounded-lg bg-slate-50 px-3 py-2.5 border border-slate-200/80">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <User className="h-4 w-4 text-sky-600 shrink-0" />
                      <span className="truncate font-semibold text-xs text-slate-900">
                        {currentUser?.username || 'Operator'}
                      </span>
                    </div>
                    <span className="rounded bg-sky-100 px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase text-sky-800 shrink-0">
                      {currentUser?.role || 'operator'}
                    </span>
                  </div>
                  {currentUser?.email && (
                    <div className="mt-1 truncate font-mono text-[11px] text-slate-500">
                      {currentUser.email}
                    </div>
                  )}
                </div>

                <div className="my-1.5 space-y-0.5 text-xs">
                  <a
                    href="/logs"
                    target="_blank"
                    rel="noopener noreferrer"
                    role="menuitem"
                    onClick={() => setMenuOpen(false)}
                    className="flex items-center gap-2.5 rounded-lg px-3 py-2 font-medium text-slate-700 hover:bg-slate-100 hover:text-slate-900 transition-colors"
                  >
                    <Terminal className="h-4 w-4 text-emerald-600" />
                    <div>
                      <div>Hardware Console</div>
                      <div className="text-[10px] text-slate-400">Live packets &amp; ingestion logs</div>
                    </div>
                  </a>

                  {onOpenMlops && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        onOpenMlops();
                      }}
                      className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left font-medium text-slate-700 hover:bg-slate-100 hover:text-slate-900 transition-colors cursor-pointer"
                    >
                      <Cpu className="h-4 w-4 text-blue-600" />
                      <div>
                        <div>AI &amp; MLOps Health</div>
                        <div className="text-[10px] text-slate-400">Model MAE, drift &amp; retrain</div>
                      </div>
                    </button>
                  )}

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      onSelectModule('help');
                    }}
                    className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left font-medium text-slate-700 hover:bg-slate-100 hover:text-slate-900 transition-colors cursor-pointer"
                  >
                    <HelpCircle className="h-4 w-4 text-sky-600" />
                    <span>Help &amp; Hardware Docs</span>
                  </button>
                </div>

                {onLogout && (
                  <div className="border-t border-slate-200 pt-1.5">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        onLogout();
                      }}
                      className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs font-semibold text-rose-600 hover:bg-rose-50 transition-colors cursor-pointer"
                    >
                      <LogOut className="h-4 w-4" />
                      <span>Sign Out</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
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
