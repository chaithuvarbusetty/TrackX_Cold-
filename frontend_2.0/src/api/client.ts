export interface AuthUser {
  username: string;
  email?: string;
  role: string;
}

export type ConnectionStatus = 'live' | 'reconnecting' | 'offline';

export async function apiFetchJson<T = unknown>(
  url: string,
  init?: RequestInit & { timeoutMs?: number }
): Promise<T> {
  const { timeoutMs = 10000, signal: externalSignal, ...fetchInit } = init ?? {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', () => controller.abort(), { once: true });
    }
  }

  try {
    const res = await fetch(url, {
      ...fetchInit,
      signal: controller.signal,
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401 && typeof window !== 'undefined' && !url.includes('/api/v1/auth/')) {
      window.dispatchEvent(new CustomEvent('tracx-auth-expired'));
    }
    if (!res.ok) {
      const detail = (body as { detail?: unknown; error?: string }).detail;
      const msg =
        typeof detail === 'string'
          ? detail
          : Array.isArray(detail)
            ? detail.map((d: { msg?: string }) => d.msg || 'Invalid input').join(', ')
            : (body as { error?: string }).error || `Request failed (${res.status})`;
      throw new Error(msg);
    }
    return body as T;
  } finally {
    clearTimeout(timer);
  }
}
