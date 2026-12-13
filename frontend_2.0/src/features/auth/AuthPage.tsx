import React, { useState } from 'react';
import { Eye, EyeOff, Lock } from 'lucide-react';
import { apiFetchJson, type AuthUser } from '../../api/client';

interface AuthPageProps {
  onAuthenticated: (user: AuthUser) => void;
}

export const AuthPage: React.FC<AuthPageProps> = ({ onAuthenticated }) => {
  const [authTab, setAuthTab] = useState<'login' | 'register'>('login');
  const [loginUsername, setLoginUsername] = useState('');
  const [registerEmail, setRegisterEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginSubmitting, setLoginSubmitting] = useState(false);

  const resetFields = (tab: 'login' | 'register') => {
    setAuthTab(tab);
    setLoginError(null);
    setLoginUsername('');
    setRegisterEmail('');
    setLoginPassword('');
    setConfirmPassword('');
    setShowPassword(false);
    setShowConfirmPassword(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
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
        if (
          !/[A-Z]/.test(loginPassword) ||
          !/[a-z]/.test(loginPassword) ||
          !/[0-9]/.test(loginPassword)
        ) {
          throw new Error('Password must include uppercase, lowercase, and a number');
        }
        if (loginPassword !== confirmPassword) {
          throw new Error('Passwords do not match');
        }
      }

      const endpoint = authTab === 'register' ? '/api/v1/auth/register' : '/api/v1/auth/login';
      const payload =
        authTab === 'register'
          ? {
              username: loginUsername.trim(),
              email: registerEmail.trim().toLowerCase(),
              password: loginPassword,
            }
          : {
              username: loginUsername.trim(),
              password: loginPassword,
            };

      const body = await apiFetchJson<{
        username?: string;
        email?: string;
        role?: string;
      }>(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      resetFields('login');
      onAuthenticated({
        username: String(body.username || loginUsername.trim()),
        email: body.email ? String(body.email) : undefined,
        role: String(body.role || 'operator'),
      });
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'Authentication failed');
    } finally {
      setLoginSubmitting(false);
    }
  };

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
                  {authTab === 'login'
                    ? 'Access live fleet telemetry'
                    : 'Register a new operator account'}
                </p>
              </div>
            </div>
          </div>

          <div className="mt-4 grid grid-cols-2 rounded-lg bg-slate-100 p-1 text-xs font-semibold">
            <button
              type="button"
              onClick={() => resetFields('login')}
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
              onClick={() => resetFields('register')}
              className={`rounded-md py-1.5 transition-colors cursor-pointer ${
                authTab === 'register'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Register
            </button>
          </div>

          <form onSubmit={handleSubmit} className="mt-4 space-y-4 text-xs">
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
                  <label className="mb-1.5 block font-semibold text-slate-700">
                    Confirm Password
                  </label>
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
                      aria-label={
                        showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'
                      }
                      className="absolute inset-y-0 right-0 flex items-center px-3 text-slate-400 hover:text-slate-700 cursor-pointer"
                    >
                      {showConfirmPassword ? (
                        <Eye className="h-4 w-4" />
                      ) : (
                        <EyeOff className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-1.5 rounded-lg bg-slate-50 border border-slate-200 p-2.5 text-[11px]">
                  <span
                    className={
                      loginPassword.length >= 8 ? 'text-emerald-700 font-semibold' : 'text-slate-500'
                    }
                  >
                    {loginPassword.length >= 8 ? '✓' : '○'} 8+ characters
                  </span>
                  <span
                    className={
                      /[A-Z]/.test(loginPassword) && /[a-z]/.test(loginPassword)
                        ? 'text-emerald-700 font-semibold'
                        : 'text-slate-500'
                    }
                  >
                    {/[A-Z]/.test(loginPassword) && /[a-z]/.test(loginPassword) ? '✓' : '○'} Upper
                    &amp; lower case
                  </span>
                  <span
                    className={
                      /[0-9]/.test(loginPassword)
                        ? 'text-emerald-700 font-semibold'
                        : 'text-slate-500'
                    }
                  >
                    {/[0-9]/.test(loginPassword) ? '✓' : '○'} At least 1 number
                  </span>
                  <span
                    className={
                      confirmPassword.length > 0 && loginPassword === confirmPassword
                        ? 'text-emerald-700 font-semibold'
                        : 'text-slate-500'
                    }
                  >
                    {confirmPassword.length > 0 && loginPassword === confirmPassword ? '✓' : '○'}{' '}
                    Passwords match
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
                ? authTab === 'register'
                  ? 'Creating Account...'
                  : 'Signing In...'
                : authTab === 'register'
                  ? 'Create Account'
                  : 'Sign In'}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
};
