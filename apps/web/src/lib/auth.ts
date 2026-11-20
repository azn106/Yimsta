const memoryGuestTokens = new Map<string, string>();

// Purge user JWTs and persistent guest JWTs written by older builds. User
// authentication now uses the server-set HttpOnly cookie; guestJwt is scoped
// to a room and kept only for the lifetime of the browser tab.
if (typeof window !== 'undefined') {
  try {
    localStorage.removeItem('yimsta_token');
    for (let index = localStorage.length - 1; index >= 0; index--) {
      const key = localStorage.key(index);
      if (key?.startsWith('yimsta_guest_')) localStorage.removeItem(key);
    }
  } catch {}
  try {
    sessionStorage.removeItem('yimsta_token');
  } catch {}
  delete (window as any).__yimsta_token;
}

export function getGuestToken(sessionId: string): string | null {
  const mem = memoryGuestTokens.get(sessionId);
  if (mem) return mem;
  try {
    const stored = sessionStorage.getItem(`yimsta_guest_${sessionId}`);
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
  } catch {}
}

export function clearGuestToken(sessionId: string): void {
  memoryGuestTokens.delete(sessionId);
  try {
    sessionStorage.removeItem(`yimsta_guest_${sessionId}`);
  } catch {}
}
