/**
 * Compatibility shims for iOS 10.3.4+ Safari & legacy browsers.
 */
if (typeof globalThis === 'undefined') {
  (window as any).globalThis = window;
}

if (!(Promise as any).allSettled) {
  (Promise as any).allSettled = function (promises: Iterable<any>) {
    return Promise.all(
      Array.from(promises).map((p) =>
        Promise.resolve(p).then(
          (value) => ({ status: 'fulfilled', value }),
          (reason) => ({ status: 'rejected', reason }),
        ),
      ),
    );
  };
}

if (!(Promise.prototype as any).finally) {
  (Promise.prototype as any).finally = function (callback: () => void) {
    const P = this.constructor || Promise;
    return this.then(
      (value: any) => P.resolve(callback()).then(() => value),
      (reason: any) => P.resolve(callback()).then(() => { throw reason; }),
    );
  };
}

if (!(Object as any).fromEntries) {
  (Object as any).fromEntries = function (entries: any) {
    if (!entries) return {};
    const obj: any = {};
    for (const [key, val] of entries) {
      obj[key] = val;
    }
    return obj;
  };
}

if (!String.prototype.padStart) {
  String.prototype.padStart = function (targetLength: number, padString?: string): string {
    targetLength = targetLength >> 0;
    padString = String(typeof padString !== 'undefined' ? padString : ' ');
    if (this.length >= targetLength) return String(this);
    targetLength = targetLength - this.length;
    if (targetLength > padString.length) {
      padString += padString.repeat(targetLength / padString.length);
    }
    return padString.slice(0, targetLength) + String(this);
  };
}

if (typeof window !== 'undefined' && typeof window.crypto !== 'undefined' && !window.crypto.randomUUID) {
  window.crypto.randomUUID = function (): `${string}-${string}-${string}-${string}-${string}` {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    }) as `${string}-${string}-${string}-${string}-${string}`;
  };
}

if (typeof window !== 'undefined' && typeof (window as any).ResizeObserver === 'undefined') {
  (window as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const checkFlexGapSupport = () => {
    try {
      const flex = document.createElement('div');
      flex.style.display = 'flex';
      flex.style.flexDirection = 'column';
      flex.style.rowGap = '1px';
      flex.appendChild(document.createElement('div'));
      flex.appendChild(document.createElement('div'));
      document.body.appendChild(flex);
      const supported = flex.scrollHeight === 1;
      document.body.removeChild(flex);
      if (!supported) document.documentElement.classList.add('no-flex-gap');
    } catch {
      document.documentElement.classList.add('no-flex-gap');
    }
  };

  const setViewportHeight = () => {
    try {
      document.documentElement.style.setProperty('--vh', `${window.innerHeight * 0.01}px`);
    } catch {}
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      checkFlexGapSupport();
      setViewportHeight();
    });
  } else {
    checkFlexGapSupport();
    setViewportHeight();
  }
  window.addEventListener('resize', setViewportHeight);
  window.addEventListener('orientationchange', setViewportHeight);
}

export {};
