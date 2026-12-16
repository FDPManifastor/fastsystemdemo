/**
 * Bezoekersanalyse voor het Klantenportaal en FD Werkplaats.
 *
 * De browser (src/utils/analytics.ts) stuurt kleine bundels gebeurtenissen naar POST /api/track:
 * welke pagina, waarop geklikt, bestand gekozen, bestelling verstuurd, status gezet, fouten.
 * Opslag: tabel portal_events in een aparte database (Neon) via ANALYTICS_DATABASE_URL.
 * Zonder die variabele staat de analyse uit. Geen IP-adressen, geen bestandsnamen of ingetypte tekst.
 *
 * Uitlezen: GET /api/analytics/summary?uren=24 met header x-analytics-key: ANALYTICS_API_KEY.
 */
import crypto from "crypto";
import pg from "pg";
import type express from "express";

type SessionLike = { role: "admin" | "branch"; branch: string } | null;

const EVENTS = new Set([
  "view", "click", "file_selected", "order_submitted", "order_failed", "status_set",
  "order_opened", "login", "login_failed", "api_error", "js_error", "leave",
]);
const AREAS = new Set(["landing", "klantportaal", "werkplaats", "tshirt", "upload", "overig"]);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS portal_events (
  id          BIGSERIAL PRIMARY KEY,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  session_id  TEXT NOT NULL,
  area        TEXT NOT NULL,          -- klantportaal, werkplaats, tshirt, upload, landing
  event       TEXT NOT NULL,          -- view, click, file_selected, order_submitted, status_set, ...
  path        TEXT,
  label       TEXT,                   -- knoptekst, gekozen status, bestandstype, foutmelding
  data        JSONB,
  device      TEXT,                   -- mobiel of desktop
  role        TEXT,                   -- klant, filiaal of beheerder
  branch      TEXT
);
CREATE INDEX IF NOT EXISTS portal_events_created_idx ON portal_events (created_at);
CREATE INDEX IF NOT EXISTS portal_events_area_idx ON portal_events (area, event, created_at);`;

const SUMMARY_SQL = `
WITH e AS (SELECT * FROM portal_events WHERE created_at >= now() - make_interval(hours => $1::int)),
v AS (SELECT * FROM portal_events WHERE created_at >= now() - make_interval(hours => $1::int * 2) AND created_at < now() - make_interval(hours => $1::int)),
k AS (SELECT * FROM e WHERE area IN ('klantportaal', 'tshirt', 'upload', 'landing')),
w AS (SELECT * FROM e WHERE area = 'werkplaats')
SELECT json_build_object(
  'uren', $1::int,
  'klantenportaal', json_build_object(
    'bezoekers', (SELECT count(DISTINCT session_id) FROM k),
    'bezoekers_vorige_periode', (SELECT count(DISTINCT session_id) FROM v WHERE area IN ('klantportaal', 'tshirt', 'upload', 'landing')),
    'mobiel', (SELECT count(DISTINCT session_id) FROM k WHERE device = 'mobiel'),
    'route', json_build_object(
      'startpagina', (SELECT count(DISTINCT session_id) FROM k WHERE event = 'view' AND area = 'landing'),
      'portaal_geopend', (SELECT count(DISTINCT session_id) FROM k WHERE event = 'view' AND area IN ('klantportaal', 'tshirt')),
      'bestand_gekozen', (SELECT count(DISTINCT session_id) FROM k WHERE event = 'file_selected'),
      'besteld', (SELECT count(DISTINCT session_id) FROM k WHERE event = 'order_submitted'),
      'bestellen_mislukt', (SELECT count(*) FROM k WHERE event = 'order_failed')
    ),
    'statuspagina_bekeken', (SELECT count(DISTINCT session_id) FROM k WHERE event = 'view' AND path LIKE '%token%'),
    'gem_minuten', (SELECT round(avg((data->>'ms')::numeric) / 60000, 1) FROM k WHERE event = 'leave'),
    'top_klikken', (SELECT json_agg(t) FROM (SELECT area, label, count(*) AS n FROM k WHERE event = 'click' GROUP BY 1, 2 ORDER BY n DESC LIMIT 10) t),
    'bestandstypes', (SELECT json_agg(t) FROM (SELECT label, count(*) AS n FROM k WHERE event = 'file_selected' GROUP BY label ORDER BY n DESC LIMIT 6) t),
    'fouten', (SELECT json_agg(t) FROM (SELECT event, label, count(*) AS n FROM k WHERE event IN ('api_error', 'js_error', 'order_failed') GROUP BY 1, 2 ORDER BY n DESC LIMIT 6) t)
  ),
  'werkplaats', json_build_object(
    'sessies', (SELECT count(DISTINCT session_id) FROM w),
    'per_filiaal', (SELECT json_agg(t) FROM (SELECT coalesce(branch, role, '?') AS filiaal, count(DISTINCT session_id) AS sessies, count(*) FILTER (WHERE event = 'status_set') AS statuswijzigingen FROM w GROUP BY 1 ORDER BY 2 DESC) t),
    'statuswijzigingen', (SELECT json_agg(t) FROM (SELECT label AS status, count(*) AS n FROM w WHERE event = 'status_set' GROUP BY label ORDER BY n DESC LIMIT 10) t),
    'orders_geopend', (SELECT count(*) FROM w WHERE event = 'order_opened'),
    'inlog_mislukt', (SELECT count(*) FROM e WHERE event = 'login_failed'),
    'gem_minuten', (SELECT round(avg((data->>'ms')::numeric) / 60000, 1) FROM w WHERE event = 'leave'),
    'top_klikken', (SELECT json_agg(t) FROM (SELECT label, count(*) AS n FROM w WHERE event = 'click' GROUP BY label ORDER BY n DESC LIMIT 12) t),
    'fouten', (SELECT json_agg(t) FROM (SELECT event, label, count(*) AS n FROM w WHERE event IN ('api_error', 'js_error') GROUP BY 1, 2 ORDER BY n DESC LIMIT 6) t)
  )
) AS summary`;

const clip = (value: unknown, max: number) =>
  typeof value === "string" && value.trim() ? value.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max) : null;

function cleanData(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: Record<string, string | number | boolean> = {};
  let n = 0;
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (n >= 8 || !/^[a-zA-Z][a-zA-Z0-9_]{0,30}$/.test(key)) continue;
    if (typeof v === "boolean") out[key] = v;
    else if (typeof v === "number" && Number.isFinite(v)) out[key] = Math.round(v);
    else if (typeof v === "string") out[key] = v.slice(0, 80);
    else continue;
    n += 1;
  }
  return n ? out : null;
}

function sameKey(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

const BOT = /bot|crawl|spider|slurp|preview|headless|lighthouse/i;

export function setupPortalAnalytics(app: express.Express, getSession: (req: express.Request) => Promise<SessionLike>) {
  const url = process.env.ANALYTICS_DATABASE_URL?.trim();
  const apiKey = process.env.ANALYTICS_API_KEY?.trim() || "";
  const pool = url ? new pg.Pool({ connectionString: url, max: 3, idleTimeoutMillis: 10000, ssl: { rejectUnauthorized: false } }) : null;
  if (!pool) console.log("[analyse] ANALYTICS_DATABASE_URL niet ingesteld: bezoekersanalyse staat uit.");
  pool?.on("error", (error) => console.warn("[analyse] Databasefout:", error.message));

  let schemaReady: Promise<void> | null = null;
  const ensureSchema = () => {
    if (!pool) return Promise.resolve();
    schemaReady ??= pool.query(SCHEMA).then(() => undefined).catch((error) => { schemaReady = null; throw error; });
    return schemaReady;
  };

  // Wie is ingelogd (rol/filiaal) een paar minuten onthouden, zodat niet elke bundel de sessie opzoekt.
  const roleCache = new Map<string, { at: number; role: string; branch: string | null }>();
  async function whoIs(req: express.Request) {
    const cookie = /(?:^|;\s*)fd_admin_session=([a-f0-9]{64})/.exec(req.headers.cookie || "")?.[1];
    if (!cookie) return { role: "klant", branch: null };
    const cached = roleCache.get(cookie);
    if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached;
    const info = await getSession(req).catch(() => null);
    const entry = { at: Date.now(), role: info ? (info.role === "admin" ? "beheerder" : "filiaal") : "klant", branch: info?.branch || null };
    if (roleCache.size > 500) roleCache.clear();
    roleCache.set(cookie, entry);
    return entry;
  }

  // Eigen, lichte limiet: tracking mag niet meetellen voor de gewone API-limiet.
  const hits = new Map<string, { n: number; reset: number }>();
  function tooMany(req: express.Request) {
    const key = req.ip || "?";
    const now = Date.now();
    const hit = hits.get(key);
    if (!hit || now > hit.reset) {
      if (hits.size > 5000) hits.clear();
      hits.set(key, { n: 1, reset: now + 60000 });
      return false;
    }
    hit.n += 1;
    return hit.n > 60;
  }

  // Let op: deze route staat vóór de algemene /api-limiet in server.ts.
  app.post("/api/track", async (req, res) => {
    res.status(204);
    if (!pool) return res.end();
    const origin = req.get("origin");
    if (origin && origin !== "null") {
      try {
        if (new URL(origin).host !== req.get("host")) return res.end();
      } catch {
        return res.end();
      }
    }
    const ua = req.get("user-agent") || "";
    if (BOT.test(ua) || tooMany(req)) return res.end();

    let body = req.body;
    if (typeof body === "string") {
      try { body = JSON.parse(body); } catch { return res.end(); }
    }
    const session = clip(body?.session, 40);
    if (!session || !/^[a-z0-9]+$/i.test(session) || !Array.isArray(body?.events)) return res.end();
    const device = /mobile|android|iphone|ipad/i.test(ua) ? "mobiel" : "desktop";
    const who = await whoIs(req);

    const rows = body.events.slice(0, 50).flatMap((raw: any) => {
      if (!raw || typeof raw !== "object" || !EVENTS.has(raw.event)) return [];
      const area = AREAS.has(raw.area) ? raw.area : "overig";
      const data = cleanData(raw.data);
      return [[session, area, raw.event, clip(raw.path, 200), clip(raw.label, 120), data ? JSON.stringify(data) : null, device, who.role, who.branch]];
    });
    if (!rows.length) return res.end();
    res.end();

    const params: unknown[] = [];
    const values = rows.map((row: unknown[]) => `(${row.map((v) => { params.push(v); return `$${params.length}`; }).join(",")})`);
    try {
      await ensureSchema();
      await pool.query(
        `INSERT INTO portal_events (session_id, area, event, path, label, data, device, role, branch) VALUES ${values.join(",")}`,
        params,
      );
    } catch (error) {
      console.warn("[analyse] Niet opgeslagen:", (error as Error).message);
    }
  });

  // Samenvatting voor het dagelijkse Telegram-bericht (n8n).
  app.get("/api/analytics/summary", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (apiKey.length < 24 || !sameKey(String(req.get("x-analytics-key") || ""), apiKey)) return res.status(401).json({ error: "Niet toegestaan" });
    if (!pool) return res.status(503).json({ error: "Analyse staat uit (ANALYTICS_DATABASE_URL ontbreekt)" });
    const hours = Math.min(Math.max(Number(req.query.uren) || 24, 1), 24 * 31);
    try {
      await ensureSchema();
      const { rows } = await pool.query(SUMMARY_SQL, [hours]);
      return res.json(rows[0]?.summary ?? {});
    } catch (error) {
      console.warn("[analyse] Samenvatting mislukt:", (error as Error).message);
      return res.status(500).json({ error: "Database niet bereikbaar" });
    }
  });
}
