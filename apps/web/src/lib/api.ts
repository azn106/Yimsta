import { QueryClient } from '@tanstack/react-query';
import { getAuthToken, getGuestToken } from './auth.js';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

export class ApiRequestError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

export async function apiRequest<T>(
  url: string,
  options: RequestInit & { sessionId?: string } = {},
): Promise<T> {
  const { sessionId, headers, ...rest } = options;
  const reqHeaders = new Headers(headers);

  if (!reqHeaders.has('Content-Type') && rest.body && !(rest.body instanceof FormData)) {
    reqHeaders.set('Content-Type', 'application/json');
  }

  const userToken = getAuthToken();
  if (userToken && !reqHeaders.has('Authorization')) {
    reqHeaders.set('Authorization', `Bearer ${userToken}`);
  }
  if (sessionId) {
    const guestJwt = getGuestToken(sessionId);
    if (guestJwt && !reqHeaders.has('x-guest-token')) {
      reqHeaders.set('x-guest-token', guestJwt);
    }
  }

  const res = await fetch(url, {
    ...rest,
    headers: reqHeaders,
    credentials: 'same-origin',
  });

  const isJson = res.headers.get('content-type')?.includes('application/json');
  const payload = isJson ? await res.json() : await res.text();

  if (!res.ok) {
    const msg =
      typeof payload === 'object' && payload && 'error' in payload
        ? String((payload as any).error)
        : `Request failed with status ${res.status}`;
    const code =
      typeof payload === 'object' && payload && 'code' in payload
        ? String((payload as any).code)
        : 'HTTP_ERROR';
    throw new ApiRequestError(res.status, code, msg);
  }

  return payload as T;
}
