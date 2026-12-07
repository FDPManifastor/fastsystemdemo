/**
 * Anonieme bezoekersanalyse voor het Klantenportaal en FD Werkplaats.
 *
 * Meet automatisch, zonder dat de rest van de app iets hoeft te doen:
 *  - welke pagina's bekeken worden (/, /klantportal, /tshirt, /backoffice, ...)
 *  - waarop geklikt wordt (knopteksten, ingekort en zonder e-mailadressen of nummers)
 *  - gekozen bestanden (alleen soort en aantal, nooit de naam)
 *  - bestellingen verstuurd / mislukt, orders geopend, statussen gezet, inloggen
 *  - fouten op de pagina en mislukte serververzoeken
 *  - hoe lang iemand op de pagina blijft
 * Geen cookies, geen ingetypte tekst, geen bestandsnamen, geen trackingcodes.
 * Wordt verstuurd naar /api/track (server: portalAnalytics.ts).
 */

type Area = 'landing' | 'klantportaal' | 'werkplaats' | 'tshirt' | 'upload' | 'overig';
type Ev = { event: string; area: Area; path: string; label?: string; data?: Record<string, string | number | boolean> };

const ENDPOINT = '/api/track';
const queue: Ev[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
const loadedAt = Date.now();
let installed = false;
const nativeFetch: typeof fetch = window.fetch.bind(window);

function sessionId() {
  try {
    let id = sessionStorage.getItem('fd_sid');
    if (!id) {
      id = Math.random().toString(36).slice(2) + Date.now().toString(36);
      sessionStorage.setItem('fd_sid', id);
    }
    return id;
  } catch {
    return 'anon' + loadedAt.toString(36);
  }
}

function currentPath() {
  return window.location.pathname.replace(/\/+$/, '') || '/';
}

function areaOf(path = currentPath()): Area {
  if (path === '/') return 'landing';
  if (path === '/klantportal') return 'klantportaal';
  if (path === '/tshirt') return 'tshirt';
  if (path === '/upload') return 'upload';
  if (path === '/backoffice' || path === '/orders' || path === '/opdrachtbon') return 'werkplaats';
  return 'overig';
}

/** Pad zonder trackingcode: alleen of er een code in de link stond. */
function safePath() {
  const path = currentPath();
  return new URLSearchParams(window.location.search).has('token') ? path + '?token' : path;
}

function scrub(text: string, max = 40) {
  return text
    .replace(/\s+/g, ' ')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[e-mail]')
    .replace(/FD-[A-F0-9]{6,}/gi, 'FD-#')
    .replace(/\d{4,}/g, '#')
    .trim()
    .slice(0, max);
}

function flush() {
  timer = null;
  if (!queue.length) return;
  const body = JSON.stringify({ session: sessionId(), events: queue.splice(0, 50) });
  try {
    nativeFetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: body.length < 60000,
      credentials: 'same-origin',
    }).catch(() => {});
  } catch {
    /* analyse mag de app nooit hinderen */
  }
  if (queue.length) timer = setTimeout(flush, 1000);
}

export function track(event: string, fields: Omit<Ev, 'event' | 'area' | 'path'> & { area?: Area } = {}) {
  if (areaOf() === 'overig' && !fields.area) return; // bijv. /map
  queue.push({ area: areaOf(), path: safePath(), ...fields, event });
  if (queue.length > 200) queue.splice(0, queue.length - 200);
  if (!timer) timer = setTimeout(flush, 10000);
}

// ---------------------------------------------------------------- serververzoeken volgen
function routeOf(url: string) {
  try {
    const u = new URL(url, window.location.href);
    if (u.origin !== window.location.origin) return null;
    return u.pathname
      .replace(/\/[a-f0-9]{20,}/gi, '/:token')
      .replace(/\/FD-[A-F0-9]+/gi, '/:id');
  } catch {
    return null;
  }
}

function watchFetch() {
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await nativeFetch(input as any, init);
    try {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method || (typeof input === 'object' && 'method' in input ? input.method : 'GET') || 'GET').toUpperCase();
      const route = routeOf(url);
      if (route && route.startsWith('/api/') && route !== ENDPOINT) {
        const ok = response.ok;
        if (route === '/api/orders' && method === 'POST') {
          track(ok ? 'order_submitted' : 'order_failed', { label: ok ? (areaOf() === 'tshirt' ? 'tshirt' : 'portaal') : String(response.status) });
        } else if (route === '/api/admin/orders' && method === 'POST' && ok) {
          track('order_submitted', { label: 'opdrachtbon' });
        } else if (route === '/api/orders/:id' && method === 'PUT' && ok && typeof init?.body === 'string') {
          const status = JSON.parse(init.body)?.status;
          if (typeof status === 'string' && status) track('status_set', { label: status.slice(0, 60) });
        } else if (route === '/api/orders/:id' && method === 'GET' && ok) {
          track('order_opened');
        } else if (route === '/api/auth/login' && method === 'POST') {
          track(ok ? 'login' : 'login_failed');
        }
        // Mislukte verzoeken (niet: "niet ingelogd" bij het controleren van de sessie)
        if (!ok && !(response.status === 401 && route === '/api/auth/session')) {
          track('api_error', { label: `${method} ${route} ${response.status}`.slice(0, 120) });
        }
      }
    } catch {
      /* nooit de app hinderen */
    }
    return response;
  };
}

// ---------------------------------------------------------------- installeren
export function installAnalytics() {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  let lastPath = '';
  const onView = () => {
    const path = safePath();
    if (path === lastPath) return;
    lastPath = path;
    track('view');
  };
  for (const name of ['pushState', 'replaceState'] as const) {
    const original = history[name].bind(history);
    history[name] = ((...args: Parameters<History['pushState']>) => {
      const result = original(...args);
      setTimeout(onView, 0);
      return result;
    }) as History['pushState'];
  }
  window.addEventListener('popstate', onView);
  onView();

  document.addEventListener('click', (e) => {
    const el = (e.target as Element | null)?.closest?.('button, a, [role="button"], [data-track], summary, select');
    if (!el || el.closest('[data-no-track]')) return;
    const raw = el.getAttribute('data-track') || el.getAttribute('aria-label') || el.getAttribute('title') || (el as HTMLElement).innerText || '';
    const label = scrub(raw);
    if (label) track('click', { label });
  }, { capture: true, passive: true });

  document.addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement | null;
    if (!input || input.type !== 'file' || !input.files?.length) return;
    const kinds: Record<string, number> = {};
    Array.from(input.files).forEach((file) => {
      const ext = (file.name.split('.').pop() || '?').toLowerCase().slice(0, 6);
      kinds[ext] = (kinds[ext] || 0) + 1;
    });
    for (const [ext, count] of Object.entries(kinds)) track('file_selected', { label: ext, data: { count } });
  }, true);

  window.addEventListener('error', (e) => {
    track('js_error', { label: scrub(String(e.message || 'fout'), 120) });
  });

  let left = false;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (!left) {
        left = true;
        track('leave', { data: { ms: Date.now() - loadedAt } });
      }
      flush();
    }
  });

  watchFetch();
}
