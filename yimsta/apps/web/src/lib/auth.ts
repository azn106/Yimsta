let memoryToken: string | null = null;
const memoryGuestTokens = new Map<string, string>();

export function getAuthToken(): string | null {
  if (memoryToken) return memoryToken;
  if (typeof window !== 'undefined' && (window as any).__yimsta_token) {
    memoryToken = (window as any).__yimsta_token;
    return memoryToken;
  }
  try {
    const stored = localStorage.getItem('yimsta_token');
    if (stored) {
      memoryToken = stored;
      return stored;
    }
  } catch {}
  try {
    const stored = sessionStorage.getItem('yimsta_token');
    if (stored) {
      memoryToken = stored;
      return stored;
    }
  } catch {}
  return null;
}

export function setAuthToken(token: string): void {
  if (!token) return;
  memoryToken = token;
  if (typeof window !== 'undefined') {
    (window as any).__yimsta_token = token;
  }
  try {
    localStorage.setItem('yimsta_token', token);
  } catch {}
  try {
    sessionStorage.setItem('yimsta_token', token);
  } catch {}
}

export function clearAuthToken(): void {
  memoryToken = null;
  if (typeof window !== 'undefined') {
    delete (window as any).__yimsta_token;
  }
  try {
    localStorage.removeItem('yimsta_token');
  } catch {}
  try {
    sessionStorage.removeItem('yimsta_token');
  } catch {}
}

export function getGuestToken(sessionId: string): string | null {
  const mem = memoryGuestTokens.get(sessionId);
  if (mem) return mem;
  try {
    const stored = sessionStorage.getItem(`yimsta_guest_${sessionId}`) ?? localStorage.getItem(`yimsta_guest_${sessionId}`);
    if (stored) {
      memoryGuestTokens.set(sessionId, stored);
      return stored;
    }
  } catch {}
  return null;
}

export function setGuestToken(sessionId: string, token: string): void {
  if (!sessionId || !token) return;
  memoryGuestTokens.set(sessionId, token);
  try {
    sessionStorage.setItem(`yimsta_guest_${sessionId}`, token);
    localStorage.setItem(`yimsta_guest_${sessionId}`, token);
  } catch {}
}

export function clearGuestToken(sessionId: string): void {
  memoryGuestTokens.delete(sessionId);
  try {
    sessionStorage.removeItem(`yimsta_guest_${sessionId}`);
    localStorage.removeItem(`yimsta_guest_${sessionId}`);
  } catch {}
}

let isFetchPatched = false;

export function initAuthFetchInterceptor(): void {
  if (isFetchPatched || typeof window === 'undefined' || typeof window.fetch !== 'function') {
    return;
  }
  isFetchPatched = true;
  const originalFetch = window.fetch;

  const authFetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    let urlString = '';
    if (typeof input === 'string') urlString = input;
    else if (input instanceof URL) urlString = input.toString();
    else if (input && typeof input === 'object' && 'url' in input) urlString = (input as Request).url;

    const origin = window.location?.origin ?? '';
    const isApiCall =
      urlString.startsWith('/api/') ||
      urlString.includes('/api/') ||
      (Boolean(origin) && urlString.startsWith(origin + '/api/'));

    if (isApiCall) {
      init = init ? { ...init } : {};
      if (!init.credentials) {
        init.credentials = 'same-origin';
      }
      const token = getAuthToken();
      if (token) {
        if (!init.headers) {
          init.headers = { Authorization: `Bearer ${token}` };
        } else if (init.headers instanceof Headers) {
          if (!init.headers.has('Authorization')) init.headers.set('Authorization', `Bearer ${token}`);
        } else if (Array.isArray(init.headers)) {
          if (!init.headers.some(([k]) => k.toLowerCase() === 'authorization')) {
            init.headers.push(['Authorization', `Bearer ${token}`]);
          }
        } else if (typeof init.headers === 'object') {
          const rec = init.headers as Record<string, string>;
          if (!Object.keys(rec).some((k) => k.toLowerCase() === 'authorization')) {
            init.headers = { ...rec, Authorization: `Bearer ${token}` };
          }
        }
      }
    }

    return originalFetch.call(this, input, init).then((response) => {
      if (response.status === 401 && !urlString.includes('/api/karaoke/sessions/')) {
        clearAuthToken();
      }
      return response;
    });
  };

  try {
    (window as any).fetch = authFetch;
  } catch {}
}

initAuthFetchInterceptor();
