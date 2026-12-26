import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { createServer as createViteServer } from "vite";
import { createStorage, type NewFile, type Order } from "./storage";
import { withOrderNotifications } from "./orderNotifications";
import { setupPortalAnalytics } from "./portalAnalytics";
import { createCatalog } from "./catalog";
import { createProjectMap } from "./projectMap";
import { detectSize, parseWeborderEmail, webshopUploadUrl, type WeborderLine } from "./weborder";
import { WEBSHOP_KEY, readWebshopOrder, statusAt, webshopReady, webshopUrl, withWebshopStatus } from "./webshopOrders";
import { KNOWN_STATUSES, customerStatusText, statusLabel } from "./src/utils/statuses";
import { FINISH_CHECKLIST, FINISH_STATUSES, REPRINT_CAUSES } from "./src/utils/production";
import { calculateTshirtPrice, normalizeTshirtLineJson, parseTshirtDesigns, parseTshirtSpec, printsFromDesigns } from "./src/utils/tshirtPricing";

const PORT = Number(process.env.PORT || 3000);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const ADMIN_SESSION_TTL_MS = 1000 * 60 * 60 * 8;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 120;
const MAX_CUSTOMER_FILE_BYTES = 20 * 1024 * 1024;
const AUTH_RATE_LIMIT_MAX_REQUESTS = 20;

const storage = withWebshopStatus(withOrderNotifications(createStorage()));
const catalog = createCatalog(storage);
const projectMap = createProjectMap();
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();

function getClientIp(req: express.Request) {
  return req.ip || req.socket.remoteAddress || "unknown";
}

function parseCookies(rawCookieHeader: string | undefined) {
  const cookies: Record<string, string> = {};
  if (!rawCookieHeader) return cookies;

  rawCookieHeader.split(";").forEach((entry) => {
    const [name, ...rest] = entry.trim().split("=");
    if (!name) return;
    try {
      cookies[name] = decodeURIComponent(rest.join("=") || "");
    } catch {
      cookies[name] = "";
    }
  });

  return cookies;
}

function safeCompare(a: string, b: string) {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");

  if (left.length !== right.length) {
    return false;
  }

  return crypto.timingSafeEqual(left, right);
}

function throttled(req: express.Request, res: express.Response, next: express.NextFunction, maxRequests: number) {
  // Eigen teller per route: anders telt elk ander API-verzoek (bijv. het backoffice) mee voor de strengere limiet van een upload.
  const key = `${req.method} ${req.route?.path ?? "api"} ${getClientIp(req)}`;
  const now = Date.now();
  const existing = rateLimitMap.get(key) || { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };

  if (now > existing.resetAt) {
    existing.count = 0;
    existing.resetAt = now + RATE_LIMIT_WINDOW_MS;
  }

  existing.count += 1;
  rateLimitMap.set(key, existing);
  if (rateLimitMap.size > 10000) {
    for (const [ip, entry] of rateLimitMap) {
      if (entry.resetAt <= now) rateLimitMap.delete(ip);
    }
  }

  if (existing.count > maxRequests) {
    return res.status(429).json({ error: "Too many requests. Please try again later." });
  }

  return next();
}

function rateLimit(maxRequests: number): express.RequestHandler {
  return (req, res, next) => throttled(req, res, next, maxRequests);
}

function requireSameOrigin(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();

  const origin = req.get("origin");
  const configuredOrigin = process.env.PUBLIC_APP_ORIGIN;
  const expectedOrigin = configuredOrigin
    ? new URL(configuredOrigin).origin
    : `${req.protocol}://${req.get("host")}`;

  if (!origin || origin === "null") {
    return res.status(403).json({ error: "A valid same-origin request is required." });
  }

  try {
    if (new URL(origin).origin !== expectedOrigin) {
      return res.status(403).json({ error: "A valid same-origin request is required." });
    }
  } catch {
    return res.status(403).json({ error: "A valid same-origin request is required." });
  }

  return next();
}

function applySecurityHeaders(req: express.Request, res: express.Response, next: express.NextFunction) {
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  if (process.env.NODE_ENV === "production") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    );
  }
  next();
}

function ensureAdminPasswordConfigured() {
  if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 12) {
    console.warn("[security] ADMIN_PASSWORD is not configured or is too short. Set ADMIN_PASSWORD in your deployment environment.");
  }
}

type AsyncHandler = (req: express.Request, res: express.Response, next: express.NextFunction) => Promise<unknown>;

function asyncRoute(handler: AsyncHandler): express.RequestHandler {
  return (req, res, next) => {
    handler(req, res, next).catch(next);
  };
}

const BRANCHES = ["Amsterdam", "Utrecht", "Hoogvliet"] as const;
const DEFAULT_BRANCH = "Amsterdam";
const isBranch = (value: unknown): value is string => typeof value === "string" && (BRANCHES as readonly string[]).includes(value);

function hashPassword(password: string) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

function verifyPassword(password: string, stored: string | null) {
  if (!stored) return false;
  const [scheme, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, "hex"), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

const STAFF_PERMISSIONS = ["bon_maken", "status_wijzigen", "bon_aanpassen", "betaling", "bestanden", "prepress"] as const;
type StaffPermission = (typeof STAFF_PERMISSIONS)[number];
type SessionInfo = { sessionId: string; role: "admin" | "branch"; branch: string; staffId?: string; staffName?: string; perms: StaffPermission[] | null };
/** Beheerder en filiaal-login (zonder eigen medewerkersaccount) hebben alle rechten; een persoonlijke login alleen de aangevinkte. */
const hasPerm = (info: SessionInfo, perm: StaffPermission) => info.role === "admin" || info.perms === null || info.perms.includes(perm);
const actorName = (info: SessionInfo) => (info.role === "admin" ? "Beheerder" : info.staffName || `Filiaal ${info.branch}`);
const PRE_APPROVAL_STATUSES = ["Ingediend", "Bestanden Ontvangen", "In Controle", "Actie Vereist"];
const cleanNote = (value: unknown) => (typeof value === "string" ? value.trim().slice(0, 500) : "");
const cleanBleed = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 20 ? value : undefined);
// "Ik ben ..." in de werkplaats: de naam moet een bestaande medewerker zijn (van het eigen filiaal, of zonder filiaal).
async function resolveActor(info: SessionInfo, actingAs: unknown): Promise<string> {
  if (info.role === "branch" && typeof actingAs === "string" && actingAs.trim()) {
    const member = (await storage.listStaff()).find((item) => item.name === actingAs.trim() && (!item.branch || item.branch === info.branch));
    if (member) return member.name;
  }
  return actorName(info);
}
/* ---------- Wijzigingslog ---------- */

/** Velden waarvan elke wijziging in het wijzigingslog komt (oude en nieuwe waarde). */
const AUDIT_FIELDS: Array<[string, string]> = [
  ["clientName", "Klant"], ["contact_person", "Contactpersoon"], ["clientEmail", "E-mail"], ["clientPhone", "Telefoon"],
  ["client_address", "Adres"], ["client_postcode_city", "Postcode/plaats"], ["branch", "Filiaal"], ["assignedStaff", "Medewerker"],
  ["status", "Status"], ["order_status", "Bonstatus"], ["delivery_date", "Leverdatum"], ["rush", "Ultraspoed"],
  ["subtotal", "Subtotaal"], ["grand_total", "Totaal"], ["prepayment", "Aanbetaling"], ["remaining", "Nog te betalen"], ["payment_status", "Betaalstatus"],
];

function productSummary(order: Order) {
  try {
    const lines = JSON.parse(String(order.products_json || "[]"));
    return Array.isArray(lines) ? lines.map((line: any) => `${line.quantity}x ${line.description} à ${line.unitPrice}${line.fixedTotal != null ? ` (totaal ${line.fixedTotal})` : ""}`).join("; ") : "";
  } catch {
    return "";
  }
}

function auditDiff(before: Order, after: Order) {
  const show = (value: unknown) => (value === undefined || value === null || value === "" ? "" : typeof value === "boolean" ? (value ? "ja" : "nee") : String(value));
  const changes: Array<{ field: string; from: string; to: string }> = [];
  for (const [key, label] of AUDIT_FIELDS) {
    const label_ = (value: unknown, order: Order) => (key === "status" && value ? statusLabel(String(value), order) : show(value));
    const from = label_(before[key], before);
    const to = label_(after[key], after);
    if (from !== to) changes.push({ field: label, from, to });
  }
  const fromProducts = productSummary(before);
  const toProducts = productSummary(after);
  if (fromProducts !== toProducts) changes.push({ field: "Producten", from: fromProducts, to: toProducts });
  return changes;
}

const orderRef = (order: Order) => ({ orderNumber: order.order_number || "", client: order.clientName || "", total: Number(order.grand_total) || 0 });

async function audit(actor: string, action: string, orderId: string | undefined, details: Record<string, unknown> = {}) {
  try {
    await storage.addAudit({ actor, action, orderId, details });
  } catch (error) {
    // Het log mag een wijziging nooit tegenhouden.
    console.error("[audit] Kon niet vastleggen:", (error as Error).message);
  }
}

const denyPerm = (res: express.Response) => res.status(403).json({ error: "U heeft hier geen rechten voor. Vraag de beheerder." });
const parsePerms = (raw: string | null): StaffPermission[] => {
  // Nog niets ingesteld: standaard alle backoffice-rechten (opdrachtbon + opdrachten). De beheerder vinkt af wat niet mag.
  if (!raw) return [...STAFF_PERMISSIONS];
  try {
    const list = JSON.parse(raw || "[]");
    return Array.isArray(list) ? STAFF_PERMISSIONS.filter((perm) => list.includes(perm)) : [];
  } catch {
    return [];
  }
};
const sessionStartKey = (sessionId: string) => `sessstart:${crypto.createHash("sha256").update(sessionId).digest("hex")}`;
const sessionRoleKey = (sessionId: string) => `sessrole:${crypto.createHash("sha256").update(sessionId).digest("hex")}`;

async function createAdminSession(role: "admin" | "branch" = "admin", branch = "", staffId = "") {
  const sessionId = crypto.randomBytes(32).toString("hex");
  await storage.createSession(sessionId, Date.now() + ADMIN_SESSION_TTL_MS);
  await storage.setMeta(sessionStartKey(sessionId), String(Date.now()));
  await storage.setMeta(sessionRoleKey(sessionId), role === "admin" ? "admin" : staffId ? `staff:${staffId}` : `branch:${branch}`);
  return sessionId;
}

async function getAdminSession(req: express.Request) {
  const cookies = parseCookies(req.headers.cookie);
  const sessionId = cookies.fd_admin_session;
  if (!sessionId || !/^[a-f0-9]{64}$/.test(sessionId)) return null;

  // Een sessie duurt maximaal 8 uur na het inloggen, ook als er steeds gebruik van wordt gemaakt.
  const started = Number(await storage.getMeta(sessionStartKey(sessionId))) || Date.now();
  const endsAt = started + ADMIN_SESSION_TTL_MS;
  if (Date.now() >= endsAt) {
    await storage.deleteSession(sessionId);
    return null;
  }
  const valid = await storage.touchSession(sessionId, endsAt);
  return valid ? sessionId : null;
}

/** Wie is ingelogd? Alleen een uitdrukkelijk als beheerder aangemaakte sessie is beheerder. */
async function getSessionInfo(req: express.Request): Promise<SessionInfo | null> {
  const sessionId = await getAdminSession(req);
  if (!sessionId) return null;
  const raw = await storage.getMeta(sessionRoleKey(sessionId));
  if (raw && raw.startsWith("branch:") && isBranch(raw.slice(7))) return { sessionId, role: "branch", branch: raw.slice(7), perms: parsePerms(await storage.getMeta(`branchperm:${raw.slice(7)}`)) };
  if (raw && raw.startsWith("staff:")) {
    const staffId = raw.slice(6);
    const member = (await storage.listStaff()).find((item) => item.id === staffId);
    // Verwijderde medewerker of medewerker zonder filiaal: sessie is niet meer geldig.
    if (!member || !isBranch(member.branch)) return null;
    return { sessionId, role: "branch", branch: member.branch, staffId, staffName: member.name, perms: parsePerms(await storage.getMeta(`staffperm:${staffId}`)) };
  }
  // Alleen sessies die uitdrukkelijk als beheerder zijn aangemaakt tellen als beheerder (oude sessies zonder rol niet meer).
  if (raw === "admin") return { sessionId, role: "admin", branch: "", perms: null };
  return null;
}

const orderBranch = (order: any) => (isBranch(order?.branch) ? order.branch : DEFAULT_BRANCH);
/** Beheerder ziet alles; een filiaal ziet eigen orders en orders die met dat filiaal zijn gedeeld. */
const canSeeOrder = (order: any, info: SessionInfo) =>
  info.role === "admin" || orderBranch(order) === info.branch || (Array.isArray(order?.sharedWith) && order.sharedWith.includes(info.branch));
/** Aanpassen, delen en verplaatsen mag alleen de beheerder of het filiaal waar de order thuishoort. */
const canManageOrder = (order: any, info: SessionInfo) => info.role === "admin" || orderBranch(order) === info.branch;

const requireAdmin = asyncRoute(async (req, res, next) => {
  if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 12) {
    return res.status(503).json({ error: "Admin authentication is not configured." });
  }
  const info = await getSessionInfo(req);
  if (!info) return res.status(401).json({ error: "Not authorized." });
  if (info.role !== "admin") return res.status(403).json({ error: "Alleen de beheerder mag dit." });
  res.locals.session = info;
  return next();
});

/** Elke ingelogde medewerker (beheerder of filiaal). */
const requireStaffSession = asyncRoute(async (req, res, next) => {
  const info = await getSessionInfo(req);
  if (!info) return res.status(401).json({ error: "Not authorized." });
  res.locals.session = info;
  return next();
});

async function startServer() {
  const app = express();

  ensureAdminPasswordConfigured();
  await storage.init();
  console.log(`[storage] Opslag actief: ${storage.kind === "postgres" ? "Postgres-database (DATABASE_URL)" : "lokaal bestand local-data.json"}`);
  app.disable("x-powered-by");
  app.set("trust proxy", process.env.NODE_ENV === "production" ? 1 : false);
  app.use(applySecurityHeaders);
  // Bestandsuploads (base64 in json) mogen groter zijn dan gewone verzoeken.
  // Origineel en op maat gezette versie samen (twee bestanden van max. 20 MB).
  app.use("/api/public/orders", express.json({ limit: "64mb" }));
  app.use("/api/public/ticket-drafts", express.json({ limit: "32mb" }));
  app.use("/api/orders/:id/attachments", express.json({ limit: "32mb" }));
  // Online T-shirtbestelling: meerdere opdrukken (max 40 MB samen) in één verzoek.
  const tshirtOrderJson = express.json({ limit: "64mb" });
  app.use((req, res, next) => (req.method === "POST" && req.path === "/api/orders" ? tshirtOrderJson(req, res, next) : next()));
  app.use(express.json({ limit: "20mb" }));
  app.use(express.urlencoded({ limit: "32kb", extended: true }));
  // Bezoekersanalyse (portaal + werkplaats): vóór de algemene limiet, zodat tracking geen gewone verzoeken blokkeert.
  setupPortalAnalytics(app, getSessionInfo);
  app.use("/api", rateLimit(RATE_LIMIT_MAX_REQUESTS));

  // Webshopbestellingen uit n8n. Staat vóór de same-origin-check omdat n8n geen browser is;
  // beveiligd met de geheime sleutel WEBORDER_API_KEY (header "x-fdp-key").
  app.post("/api/integrations/weborders", asyncRoute(async (req, res) => {
    const expectedKey = (process.env.WEBORDER_API_KEY || "").trim();
    if (expectedKey.length < 24) return res.status(503).json({ error: "WEBORDER_API_KEY is niet ingesteld op de server." });
    const submittedKey = String(req.get("x-fdp-key") || "").trim();
    if (!submittedKey || !safeCompare(submittedKey, expectedKey)) return res.status(401).json({ error: "Not authorized." });

    const branch = typeof req.body?.branch === "string" ? req.body.branch.trim() : "";
    if (!isBranch(branch)) return res.status(400).json({ error: `Onbekend filiaal. Gebruik ${BRANCHES.join(", ")}.` });

    const parsed = parseWeborderEmail(String(req.body?.html || ""), String(req.body?.subject || ""));
    if (!parsed || parsed.lines.length === 0) {
      return res.status(422).json({ error: "Dit lijkt geen webshopbestelling; er is geen opdracht aangemaakt." });
    }

    // Dezelfde webshopbestelling nooit twee keer als opdracht.
    const dedupeKey = `weborder:${parsed.orderNumber}`;
    const existingId = await storage.getMeta(dedupeKey);
    if (existingId && (await storage.getOrder(existingId))) {
      return res.status(200).json({ success: true, duplicate: true, orderId: existingId, branch });
    }

    const replyTo = typeof req.body?.replyTo === "string" ? req.body.replyTo.trim().toLowerCase() : "";
    const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parsed.clientEmail) ? parsed.clientEmail
      : /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(replyTo) ? replyTo : "";
    const pickup = /ophalen|afhalen/i.test(parsed.shipping);
    // De verzendregel noemt altijd "Ultraspoed" (ook bij gewone bestellingen); het product zelf bepaalt of het spoed is.
    const urgent = parsed.lines.some((line) => /ultraspoed/i.test(line.name));
    const unknownSizes: string[] = [];
    const products = parsed.lines.slice(0, 100).map((line) => {
      const description = [line.name, line.options.join(", ")].filter(Boolean).join(" — ").slice(0, 2000);
      const size = detectSize(`${line.name} ${line.options.join(" ")}`);
      if (!size) unknownSizes.push(line.name);
      return {
        description,
        productId: "webshop",
        category: "Webshop",
        widthMm: size ? size[0] : 210,
        heightMm: size ? size[1] : 297,
        printSides: "single",
        quantity: line.quantity,
        unitPrice: Math.round((line.total / line.quantity) * 100) / 100,
        vatIncluded: true,
        fixedTotal: line.total,
        priceSource: `Webshop #${parsed.orderNumber}`,
      };
    });
    const total = parsed.total || products.reduce((sum, product) => sum + product.fixedTotal, 0);
    const vat = Math.min(parsed.vat, total);
    const internal = [
      `Webshopbestelling #${parsed.orderNumber}, automatisch aangemaakt via n8n.`,
      parsed.shipping && `Verzending: ${parsed.shipping}.`,
      parsed.paymentMethod && `Betaalmethode: ${parsed.paymentMethod}${parsed.paid ? " (betaald)" : ""}.`,
      unknownSizes.length && `Formaat niet gevonden voor ${unknownSizes.join(", ")}: A4 ingevuld, controleer dit.`,
      parsed.adminUrl && `WooCommerce: ${parsed.adminUrl}`,
    ].filter(Boolean).join(" ");

    const created = await createOrder({
      clientName: (parsed.company ? `${parsed.clientName} (${parsed.company})` : parsed.clientName).slice(0, 200),
      clientEmail: email,
      clientPhone: parsed.clientPhone.slice(0, 2000),
      order_type: "opdrachtbon",
      order_number: `WEB-${parsed.orderNumber}`,
      contact_person: parsed.clientName.slice(0, 2000),
      client_address: parsed.address.slice(0, 2000),
      client_postcode_city: parsed.postcodeCity.slice(0, 2000),
      delivery_method: pickup ? "Afhalen" : "Bezorgen",
      delivery_address: (pickup ? "" : parsed.shippingAddress || [parsed.address, parsed.postcodeCity].filter(Boolean).join(", ")).slice(0, 2000),
      assisted_by: "Webshop",
      order_status: "Nieuw",
      payment_status: parsed.paid ? "Volledig betaald" : "Niet betaald",
      products_json: JSON.stringify(products),
      subtotal: Math.round((total - vat) * 100) / 100,
      vat,
      grand_total: total,
      prepayment: parsed.paid ? total : 0,
      remaining: parsed.paid ? 0 : total,
      customer_approved: true,
      rush: urgent,
      notes: [urgent ? "ULTRASPOED" : "", parsed.customerNote].filter(Boolean).join(" · ").slice(0, 2000),
      internal_notes: internal.slice(0, 2000),
    }, undefined, true, branch, { addFiles: [], fields: { source: "webshop", webshopOrderNumber: parsed.orderNumber } });
    if (!created) return res.status(400).json({ error: "De bestelling kon niet als opdracht worden opgeslagen." });

    await storage.setMeta(dedupeKey, created.order.id);
    const fileResult = await attachWebshopFiles(created.order.id, created.productUploadLinks, parsed.lines.slice(0, 100));
    console.log(`[weborders] Webshop #${parsed.orderNumber} -> ${created.order.id} (${branch}), bestanden: ${fileResult.attached} gelukt, ${fileResult.failed} mislukt`);
    return res.status(201).json({ success: true, orderId: created.order.id, orderNumber: `WEB-${parsed.orderNumber}`, branch, files: fileResult });
  }));

  // Betaalde bestellingen uit de nieuwe webshop (webshopOrders.ts). Zelfde bestelling opnieuw = bon bijwerken.
  app.post("/api/integrations/webshop-orders", asyncRoute(async (req, res) => {
    if (!webshopReady()) return res.status(503).json({ error: "WEBSHOP_KEY of WEBSHOP_URL is niet ingesteld op de server." });
    if (!safeCompare(String(req.get("x-fdp-key") || "").trim(), WEBSHOP_KEY)) return res.status(401).json({ error: "Not authorized." });
    const incoming = readWebshopOrder(req.body);
    if (!incoming) return res.status(422).json({ error: "Ongeldige webshopbestelling." });
    if (!isBranch(incoming.branch)) return res.status(400).json({ error: `Onbekend filiaal. Gebruik ${BRANCHES.join(", ")}.` });

    const answer = (order: Order, created: boolean) =>
      res.status(created ? 201 : 200).json({ success: true, created, orderId: order.id, status: order.status, statusAt: statusAt(order) });
    /** Zet de bestanden op de bon. Geeft terug of er iets veranderd is. */
    const applyFiles = (order: any) => {
      const before: { url: string; fileName: string }[] = Array.isArray(order.webshopFiles) ? order.webshopFiles : [];
      const added = incoming.files.filter((file) => !before.some((old) => old.url === file.url));
      const removed = before.filter((old) => !incoming.files.some((file) => file.url === old.url));
      // Welke regel bij welk artikel hoort, ligt vast bij het aanmaken: het team kan de bon daarna aanpassen.
      order.webshopLines ??= JSON.parse(String(order.products_json)).map((product: any) => product.id);
      order.webshopFiles = incoming.files.map(({ line, ...file }) => ({ ...file, productLineId: String(order.webshopLines[line] || "") }));
      if (!added.length && !removed.length) return;
      if (added.length && (order.status || "Ingediend") === "Ingediend") order.status = "Bestanden Ontvangen";
      order.history = Array.isArray(order.history) ? order.history : [];
      const now = new Date().toISOString();
      if (added.length) order.history.push({ date: now, status: order.status, note: `Bestand uit de webshop ontvangen: ${added.map((file) => file.fileName).join(", ")}.` });
      const warnings = added.flatMap((file) => file.warnings.map((warning) => `${file.fileName}: ${warning}`));
      if (warnings.length) order.history.push({ date: now, status: order.status, note: `Let op bij het bestand: ${warnings.join(" | ")}`.slice(0, 1500), internal: true, by: "Webshop" });
      if (removed.length) order.history.push({ date: now, status: order.status, note: `Klant heeft een bestand verwijderd: ${removed.map((file) => file.fileName).join(", ")}.`, internal: true, by: "Webshop" });
    };

    const dedupeKey = `webshop:${incoming.ref}`;
    const existingId = await storage.getMeta(dedupeKey);
    if (existingId) {
      const updated = await storage.updateOrder(existingId, (order) => { applyFiles(order); });
      if (updated) return answer(updated, false);
    }

    const internal = [
      incoming.test && "TESTBETALING: er is geen echt geld betaald, niet uitvoeren.",
      `Bestelling ${incoming.number} uit de nieuwe webshop.`,
      incoming.paidAt && `Betaald met ${incoming.paymentMethod || "iDEAL"}.`,
      incoming.unknownSizes.length && `Formaat niet bekend voor ${incoming.unknownSizes.join(", ")}: A4 ingevuld, controleer dit.`,
      incoming.adminUrl && `Beheer webshop: ${incoming.adminUrl}`,
    ].filter(Boolean).join(" ");
    const created = await createOrder({
      clientName: `${incoming.test ? "TEST " : ""}${incoming.customer.name}`.slice(0, 200),
      clientEmail: incoming.customer.email,
      clientPhone: incoming.customer.phone,
      order_type: "opdrachtbon",
      order_number: `WEB-${incoming.number}`,
      contact_person: incoming.customer.name,
      delivery_method: "Afhalen",
      delivery_date: incoming.readyOn,
      assisted_by: "Webshop",
      order_status: "Nieuw",
      payment_status: "Volledig betaald",
      products_json: JSON.stringify(incoming.products),
      subtotal: Math.round((incoming.total - incoming.vat) * 100) / 100,
      vat: incoming.vat,
      grand_total: incoming.total,
      prepayment: incoming.total,
      remaining: 0,
      customer_approved: true,
      rush: incoming.rush,
      notes: [incoming.test ? "TEST, NIET UITVOEREN" : "", incoming.rush ? "ULTRASPOED" : ""].filter(Boolean).join(" · "),
      internal_notes: internal.slice(0, 2000),
    }, undefined, true, incoming.branch, { addFiles: [], fields: { source: "webshop", webshopRef: incoming.ref, webshopOrderNumber: incoming.number } });
    if (!created) return res.status(422).json({ error: "De bestelling kon niet als opdracht worden opgeslagen." });
    await storage.setMeta(dedupeKey, created.order.id);
    const order = await storage.updateOrder(created.order.id, (saved) => { applyFiles(saved); });
    console.log(`[webshop] ${incoming.number} -> ${created.order.id} (${incoming.branch}), bestanden: ${incoming.files.length}`);
    return answer(order || created.order, true);
  }));

  app.use("/api", requireSameOrigin);

  const publicOrderFields = [
    "id",
    "createdAt",
    "status",
    "history",
    "selectedProductName",
    "customWidth",
    "customHeight",
    "printSides",
    "frontFileName",
    "backFileName",
  ];

  /**
   * Ontwerpafbeeldingen (tot 6 MB per kant) gaan niet in de orderlijst mee: de werkplaats krijgt
   * een adres waar de afbeelding los wordt opgehaald (/api/orders/:id/design/front|back).
   */
  /** Vaste, korte naam voor een webshopbestand, zodat de geheime link niet in een webadres of log komt. */
  const webshopFileKey = (url: unknown) => crypto.createHash("sha256").update(String(url)).digest("hex").slice(0, 24);

  function serializeAdminOrder(order: any) {
    const { hasFrontImage, hasBackImage, ...result } = order;
    const front = hasFrontImage ?? Boolean(order.imageSrcUrl);
    const back = hasBackImage ?? Boolean(order.backImageSrcUrl);
    const id = encodeURIComponent(String(order.id));
    result.imageSrcUrl = front ? `/api/orders/${id}/design/front` : null;
    result.backImageSrcUrl = back ? `/api/orders/${id}/design/back` : null;
    if (Array.isArray(order.customerFiles)) {
      result.customerFiles = order.customerFiles.map(({ dataUrl: _dataUrl, ...file }: any) => file);
    }
    if (Array.isArray(order.webshopFiles)) {
      result.webshopFiles = order.webshopFiles.map((file: any) => ({ ...file, key: webshopFileKey(file?.url) }));
    }
    return result;
  }

  function serializePublicOrder(order: any, productUpload?: any) {
    const result: Record<string, unknown> = {};
    publicOrderFields.forEach((field) => {
      if (field in order) result[field] = order[field];
    });
    // Interne notities (wie werkt eraan, delen, verplaatsen, aanpassen) zijn niet voor de klant.
    if (Array.isArray(order.history)) result.history = order.history.filter((entry: any) => !entry?.internal).map(({ by: _by, ...entry }: any) => entry);
    const customerFiles = (Array.isArray(order.customerFiles) ? order.customerFiles : [])
      .filter((file: any) => !productUpload || file.productLineId === productUpload.id);
    result.customerFiles = customerFiles.map((file: any) => ({
      id: file.id,
      fileName: file.fileName,
      fileType: file.fileType,
      size: file.size,
      side: file.side,
      productName: file.productName,
      productQuantity: file.productQuantity,
      uploadedAt: file.uploadedAt
    }));
    if (productUpload) {
      result.orderNumber = order.order_number;
      result.productUpload = {
        id: productUpload.id,
        description: productUpload.description,
        quantity: productUpload.quantity,
        widthMm: productUpload.widthMm,
        heightMm: productUpload.heightMm,
        printSides: productUpload.printSides
      };
      return result;
    }

    result.hasDesignFile = Boolean(order.imageSrcUrl) || Object.keys(order.tshirt_files || {}).length > 0;
    if (order.order_type === "opdrachtbon") {
      let products: any[] = [];
      try {
        products = JSON.parse(String(order.products_json || "[]"));
      } catch {
        products = [];
      }
      const allFiles = Array.isArray(order.customerFiles) ? order.customerFiles : [];
      result.ticket = {
        orderNumber: order.order_number,
        orderStatus: order.order_status,
        paymentStatus: order.payment_status,
        grandTotal: order.grand_total,
        remaining: order.remaining,
        deliveryDate: order.delivery_date,
        deliveryMethod: order.delivery_method,
        customerApproved: Boolean(order.customer_approved),
        products: (Array.isArray(products) ? products : []).map((product: any) => ({
          id: product.id,
          uploadToken: product.uploadToken,
          description: product.description,
          quantity: product.quantity,
          widthMm: product.widthMm,
          heightMm: product.heightMm,
          printSides: product.printSides,
          files: allFiles.filter((file: any) => file.productLineId === product.id).map((file: any) => ({
            id: file.id,
            fileName: file.fileName,
            fileType: file.fileType,
            uploadedAt: file.uploadedAt
          }))
        }))
      };
    }
    // Interne notities nooit naar de klant (ook niet via de opdrachtbon-statuspagina).
    result.history = (Array.isArray(order.history) ? order.history : []).filter((entry: any) => !entry?.internal).slice(-30).map((entry: any) => ({
      date: entry.date,
      status: String(entry.status || "").slice(0, 100),
      note: String(entry.note || "").slice(0, 500),
      ...(entry.message ? { message: true } : {})
    }));
    return result;
  }

  const MAX_INLINE_IMAGE_BYTES = 6 * 1024 * 1024;
  const allowedOrderFields = [
    "clientName", "clientEmail", "clientPhone", "clientReference", "clientComments", "clientQuantity",
    "selectedProductId", "selectedProductName", "selectedProductCategory", "customWidth", "customHeight",
    "printSides", "imageSrcUrl", "backImageSrcUrl", "frontRotationDegrees", "backRotationDegrees",
    "frontFitMode", "backFitMode", "frontFileName", "backFileName", "frontPixelWidth", "frontPixelHeight",
    "backPixelWidth", "backPixelHeight", "frontComputedDpi", "backComputedDpi", "tshirt_json"
  ];
  const ticketOrderFields = [
    "order_type", "order_number", "contact_person", "client_address", "client_postcode_city", "delivery_date", "delivery_method", "delivery_address",
    "assisted_by", "order_status", "payment_status", "products_json", "subtotal", "vat", "grand_total",
    "prepayment", "remaining", "customer_approved", "notes", "internal_notes", "rush", "ready_time", "offset"
  ];

  function isValidInlineImage(value: unknown) {
    if (value === undefined || value === null || value === "") return true;
    if (typeof value !== "string") return false;
    const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
    if (!match) return false;

    const bytes = Buffer.from(match[2], "base64");
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_INLINE_IMAGE_BYTES) return false;
    if (match[1] === "png") {
      return bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }

  function validateCustomerFile(value: any) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    if (typeof value.fileName !== "string" || typeof value.fileType !== "string" || typeof value.dataUrl !== "string") return null;

    const fileName = path.basename(value.fileName.replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f]/g, "").trim();
    const match = /^data:(application\/pdf|image\/png|image\/jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value.dataUrl);
    if (!fileName || fileName.length > 255 || !match || match[1] !== value.fileType) return null;

    const bytes = Buffer.from(match[2], "base64");
    if (bytes.length === 0 || bytes.length > MAX_CUSTOMER_FILE_BYTES) return null;
    if (value.fileType === "application/pdf" && !bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) return null;
    if (value.fileType === "image/png" && !bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return null;
    if (value.fileType === "image/jpeg" && (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff)) return null;

    return { fileName, fileType: value.fileType, dataUrl: value.dataUrl, size: bytes.length };
  }

  function sanitizeOrderData(data: any, allowTicketFields = false) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    if (typeof data.clientName !== "string" || !data.clientName.trim() || data.clientName.length > 200) return null;
    if (typeof data.clientEmail !== "string" || data.clientEmail.length > 320) return null;
    // Bij een opdrachtbon aan de balie mag het e-mailadres leeg blijven.
    const emailOptional = data.order_type === "opdrachtbon" && data.clientEmail.trim() === "";
    if (!emailOptional && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.clientEmail)) return null;
    if (!isValidInlineImage(data.imageSrcUrl) || !isValidInlineImage(data.backImageSrcUrl)) return null;

    const safeData: Record<string, unknown> = {};
    for (const field of allowTicketFields ? [...allowedOrderFields, ...ticketOrderFields] : allowedOrderFields) {
      if (data[field] !== undefined) safeData[field] = data[field];
    }

    for (const field of [
      "clientPhone", "clientReference", "clientComments", "selectedProductId", "selectedProductName",
      "selectedProductCategory", "frontFileName", "backFileName", "frontFitMode", "backFitMode",
      "order_type", "order_number", "contact_person", "client_address", "client_postcode_city", "delivery_date", "delivery_method", "delivery_address",
      "assisted_by", "order_status", "payment_status", "products_json", "notes", "internal_notes", "tshirt_json"
    ]) {
      const maxLength = field === "products_json" ? 50000 : field === "tshirt_json" ? 10000 : 2000;
      if (safeData[field] !== undefined && (typeof safeData[field] !== "string" || String(safeData[field]).length > maxLength)) return null;
    }
    if (safeData.order_type !== undefined && safeData.order_type !== "opdrachtbon") return null;
    if (safeData.printSides !== undefined && !["single", "double"].includes(String(safeData.printSides))) return null;
    for (const field of [
      "customWidth", "customHeight", "clientQuantity", "frontPixelWidth", "frontPixelHeight", "backPixelWidth",
      "backPixelHeight", "frontComputedDpi", "backComputedDpi", "frontRotationDegrees", "backRotationDegrees",
      "subtotal", "vat", "grand_total", "prepayment", "remaining"
    ]) {
      const value = safeData[field];
      const maxValue = ["subtotal", "vat", "grand_total", "prepayment", "remaining"].includes(field) ? 1000000000 : 100000;
      if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > maxValue)) return null;
    }
    if (safeData.customer_approved !== undefined && typeof safeData.customer_approved !== "boolean") return null;
    if (safeData.rush !== undefined && typeof safeData.rush !== "boolean") return null;
    if (safeData.offset !== undefined && safeData.offset !== null && typeof safeData.offset !== "boolean") return null;
    if (safeData.ready_time !== undefined && safeData.ready_time !== "" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(safeData.ready_time))) return null;
    if (safeData.delivery_method !== undefined && !["Afhalen", "Bezorgen"].includes(String(safeData.delivery_method))) return null;
    if (safeData.order_status !== undefined && ![
      "Nieuw", "Wacht op klantinformatie", "Wacht op betaling", "Wacht op goedkeuring", "In productie",
      "Gereed", "Afgeleverd/afgehaald", "Afgerond", "Geannuleerd"
    ].includes(String(safeData.order_status))) return null;
    if (safeData.payment_status !== undefined && !["Niet betaald", "Deels betaald", "Volledig betaald"].includes(String(safeData.payment_status))) return null;
    if (safeData.delivery_date !== undefined && safeData.delivery_date !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(String(safeData.delivery_date))) return null;
    if (safeData.products_json !== undefined) {
      try {
        const products = JSON.parse(String(safeData.products_json));
        if (!Array.isArray(products) || products.length === 0 || products.length > 100 || products.some((product: any) =>
          !product ||
          typeof product.description !== "string" ||
          !product.description.trim() ||
          product.description.length > 2000 ||
          !Number.isInteger(product.quantity) ||
          product.quantity <= 0 ||
          product.quantity > 100000 ||
          typeof product.unitPrice !== "number" ||
          !Number.isFinite(product.unitPrice) ||
          product.unitPrice < 0 ||
          product.unitPrice > 100000 ||
          typeof product.productId !== "string" ||
          product.productId.length > 100 ||
          typeof product.category !== "string" ||
          product.category.length > 100 ||
          typeof product.widthMm !== "number" ||
          !Number.isFinite(product.widthMm) ||
          product.widthMm <= 0 ||
          product.widthMm > 100000 ||
          typeof product.heightMm !== "number" ||
          !Number.isFinite(product.heightMm) ||
          product.heightMm <= 0 ||
          product.heightMm > 100000 ||
          !["single", "double"].includes(product.printSides) ||
          (product.vatIncluded !== undefined && typeof product.vatIncluded !== "boolean") ||
          (product.fixedTotal !== undefined && product.fixedTotal !== null && (
            typeof product.fixedTotal !== "number" || !Number.isFinite(product.fixedTotal) || product.fixedTotal < 0 || product.fixedTotal > 1000000000
          )) ||
          (product.sku !== undefined && (typeof product.sku !== "string" || product.sku.length > 100)) ||
          (product.priceSource !== undefined && (typeof product.priceSource !== "string" || product.priceSource.length > 300)) ||
          (product.prepressNote !== undefined && (typeof product.prepressNote !== "string" || product.prepressNote.length > 300)) ||
          (product.tshirt !== undefined && !normalizeTshirtLineJson(product.tshirt))
        )) return null;
        safeData.products_json = JSON.stringify(products.map((product: any) => ({
          description: product.description.trim(),
          productId: product.productId,
          category: product.category,
          widthMm: product.widthMm,
          heightMm: product.heightMm,
          printSides: product.printSides,
          quantity: product.quantity,
          unitPrice: product.unitPrice,
          vatIncluded: product.vatIncluded === true,
          ...(typeof product.fixedTotal === "number" ? { fixedTotal: product.fixedTotal } : {}),
          ...(product.sku ? { sku: product.sku } : {}),
          ...(product.priceSource ? { priceSource: product.priceSource } : {}),
          ...(product.prepressNote ? { prepressNote: product.prepressNote } : {}),
          // T-shirtontwerp (kleur, maten, plaats en maat van elke opdruk) uit de ontwerper op de bon.
          ...(product.tshirt !== undefined ? { tshirt: normalizeTshirtLineJson(product.tshirt) } : {})
        })));
      } catch {
        return null;
      }
    }
    if (safeData.tshirt_json !== undefined) {
      // T-shirt (DTF) van de klantpagina: spec controleren en de prijs zelf narekenen.
      const tshirt = normalizeTshirtOrder(safeData.tshirt_json, safeData);
      if (!tshirt) return null;
      safeData.tshirt_json = tshirt;
    }
    if ((safeData.customWidth !== undefined && Number(safeData.customWidth) <= 0) || (safeData.customHeight !== undefined && Number(safeData.customHeight) <= 0)) return null;
    safeData.clientName = data.clientName.trim();
    safeData.clientEmail = data.clientEmail.trim().toLowerCase();
    return safeData;
  }

  function normalizeTshirtOrder(value: unknown, safeData: Record<string, unknown>): string | null {
    let raw: any;
    try {
      raw = JSON.parse(String(value));
    } catch {
      return null;
    }
    const designs = parseTshirtDesigns(raw?.designs);
    if (!designs) return null;
    const spec = parseTshirtSpec({ ...(raw?.spec || {}), prints: printsFromDesigns(designs) });
    if (!spec) return null;
    const price = calculateTshirtPrice(spec);
    if (!price.valid) return null;
    const notes = new Map<string, any>((Array.isArray(raw.designs) ? raw.designs : []).map((design: any) => [design?.id, design]));
    const enriched = designs.map((design) => {
      const extra = notes.get(design.id) || {};
      return {
        ...design,
        dpi: typeof extra.dpi === "number" && Number.isFinite(extra.dpi) ? Math.max(0, Math.min(100000, Math.round(extra.dpi))) : 0,
        check: ["ok", "warning", "error"].includes(extra.check) ? extra.check : "warning",
        checkNotes: Array.isArray(extra.checkNotes) ? extra.checkNotes.filter((note: unknown) => typeof note === "string").slice(0, 5).map((note: string) => note.slice(0, 300)) : [],
      };
    });
    safeData.clientQuantity = price.quantity;
    safeData.selectedProductCategory = "T-shirt";
    return JSON.stringify({ version: 2, spec, designs: enriched, total: price.total, perShirt: price.perShirt, description: price.description, source: price.source, lines: price.lines });
  }

  /** Bestanden van een online T-shirtbestelling: één afbeelding per opdruk plus proefbeelden per kant. */
  function prepareTshirtFiles(orderData: any, filesValue: unknown, proofsValue: unknown) {
    let designs: any[] = [];
    try {
      designs = JSON.parse(String(orderData?.tshirt_json)).designs;
    } catch {
      return null;
    }
    if (!Array.isArray(designs) || !Array.isArray(filesValue) || filesValue.length !== designs.length) return null;
    const now = new Date().toISOString();
    const addFiles: NewFile[] = [];
    const extraFiles: any[] = [];
    const designFiles: Record<string, string> = {};
    let total = 0;
    for (const [index, design] of designs.entries()) {
      const entry = (filesValue as any[]).find((item) => item && item.designId === design?.id);
      const file = validateCustomerFile(entry);
      if (!file || file.fileType === "application/pdf") return null;
      total += file.size;
      const id = crypto.randomBytes(12).toString("hex");
      const side = design.side === "achter" ? "achterkant" : "voorkant";
      addFiles.push({ id, fileName: file.fileName, fileType: file.fileType, dataUrl: file.dataUrl });
      extraFiles.push({ id, fileName: file.fileName, fileType: file.fileType, size: file.size, label: `T-shirt opdruk ${index + 1} – ${side}`, by: "Klant", uploadedAt: now });
      designFiles[String(design.id)] = id;
    }
    const proofFiles: Record<string, string> = {};
    for (const proof of Array.isArray(proofsValue) ? proofsValue.slice(0, 2) : []) {
      const side = proof?.side === "achter" ? "achter" : proof?.side === "voor" ? "voor" : "";
      const file = validateCustomerFile(proof);
      if (!side || !file || file.fileType !== "image/png" || proofFiles[side]) continue;
      total += file.size;
      const id = crypto.randomBytes(12).toString("hex");
      addFiles.push({ id, fileName: file.fileName, fileType: file.fileType, dataUrl: file.dataUrl });
      extraFiles.push({ id, fileName: file.fileName, fileType: file.fileType, size: file.size, label: `Proefbeeld ${side === "voor" ? "voorkant" : "achterkant"}`, by: "Klant", uploadedAt: now });
      proofFiles[side] = id;
    }
    if (total > 45 * 1024 * 1024) return null;
    return { addFiles, fields: { extraFiles, tshirt_files: designFiles, tshirt_proofs: proofFiles } };
  }

  /** Soort bestand aan de eerste bytes herkennen (de naam of het webadres is niet te vertrouwen). */
  function sniffFileType(bytes: Buffer): "application/pdf" | "image/png" | "image/jpeg" | null {
    if (bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) return "application/pdf";
    if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    return null;
  }

  /**
   * Opent een webshopbestand als stroom (tot 100 MB, dus niet eerst helemaal in het geheugen).
   * De nieuwe webshop verwijst door naar zijn opslag; bij de oude moet ook de doorverwijzing in de uploadmap blijven.
   */
  async function openWebshopFile(startUrl: unknown): Promise<{ stream: Readable; fileType: string } | { error: string }> {
    const newShop = webshopUrl(startUrl);
    let url = newShop || webshopUploadUrl(String(startUrl));
    if (!url) return { error: "De link wijst niet naar de webshop." };
    const { protocol } = new URL(url);
    // Alleen wachten op het antwoord heeft een grens; de webshop kan eerst wakker moeten worden.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 85000);
    try {
      for (let hop = 0; hop < 4; hop++) {
        const response: Response = await fetch(url, { redirect: "manual", signal: abort.signal, headers: { "user-agent": "FD-Werkplaats/1.0" } });
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel();
          const next: URL = new URL(response.headers.get("location") || "", url);
          const allowed: string | null = newShop ? (next.protocol === protocol ? next.toString() : null) : webshopUploadUrl(next.toString());
          if (!allowed) return { error: "De webshop verwijst door naar een onbekend adres." };
          url = allowed;
          continue;
        }
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          return { error: response.status === 404 ? "Dit bestand staat niet meer in de webshop. De klant heeft het vervangen of verwijderd." : `De webshop gaf fout ${response.status}. Probeer het opnieuw.` };
        }
        const chunks = (response.body as any)[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>;
        let head = Buffer.alloc(0);
        while (head.length < 8) {
          const { value, done } = await chunks.next();
          if (done) break;
          head = Buffer.concat([head, value]);
        }
        const fileType = sniffFileType(head);
        if (!fileType) {
          await chunks.return?.();
          return { error: "Dit bestand is geen PDF, PNG of JPG en kan niet worden geïmposeerd." };
        }
        const stream = Readable.from((async function* () {
          yield head;
          yield* { [Symbol.asyncIterator]: () => chunks };
        })(), { objectMode: false });
        return { stream, fileType };
      }
      return { error: "De webshop verwijst te vaak door." };
    } catch {
      return { error: "De webshop is niet bereikbaar. Probeer het over een minuut opnieuw." };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Haalt één geüpload bestand op uit de webshop. Alleen adressen van de eigen webshop, ook na een doorverwijzing. */
  async function downloadWebshopFile(startUrl: string, deadline: number): Promise<{ data: Buffer; fileType: string } | { error: string }> {
    let url: string | null = webshopUploadUrl(startUrl);
    for (let hop = 0; hop < 4; hop++) {
      if (!url) return { error: "link wijst niet naar de webshop" };
      const remaining = deadline - Date.now();
      if (remaining < 1000) return { error: "ophalen duurde te lang" };
      let response: Response;
      try {
        response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(Math.min(remaining, 25000)), headers: { "user-agent": "FD-Werkplaats/1.0" } });
      } catch {
        return { error: "webshop niet bereikbaar" };
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        try {
          url = location ? webshopUploadUrl(new URL(location, url).toString()) : null;
        } catch {
          url = null;
        }
        continue;
      }
      if (!response.ok || !response.body) return { error: `webshop gaf fout ${response.status}` };
      if (Number(response.headers.get("content-length") || 0) > MAX_CUSTOMER_FILE_BYTES) return { error: "groter dan 20 MB" };
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of response.body as any) {
          size += chunk.length;
          if (size > MAX_CUSTOMER_FILE_BYTES) return { error: "groter dan 20 MB" };
          chunks.push(Buffer.from(chunk));
        }
      } catch {
        return { error: "ophalen is afgebroken" };
      }
      const data = Buffer.concat(chunks);
      const fileType = sniffFileType(data);
      if (!fileType) return { error: "geen PDF, PNG of JPG" };
      return { data, fileType };
    }
    return { error: "te vaak doorverwezen" };
  }

  /**
   * Zet de bestanden die de klant in de webshop heeft geüpload bij het juiste product op de opdracht,
   * net als een bestand dat de klant via de uploadlink aanlevert. Lukt een bestand niet, dan komt de
   * link met de reden in de interne notitie, zodat het personeel hem zelf kan ophalen.
   */
  async function attachWebshopFiles(orderId: string, productLinks: any[], lines: WeborderLine[]) {
    const deadline = Date.now() + 40000;
    const fetched: { productLine: any; fileName: string; fileType: string; data: Buffer }[] = [];
    const problems: string[] = [];
    // De links zelf worden altijd bij de opdracht bewaard, zodat het personeel het bestand met één klik kan openen.
    const webshopFiles: { url: string; fileName: string; productLineId: string }[] = [];
    let total = 0;
    for (const [index, line] of lines.entries()) {
      const productLine = productLinks[index];
      if (!productLine) continue;
      for (const file of line.files) {
        webshopFiles.push({ url: file.url, fileName: file.fileName, productLineId: String(productLine.id) });
        const result = await downloadWebshopFile(file.url, deadline);
        if ("error" in result) {
          problems.push(`${file.fileName} (${result.error}): ${file.url}`);
          continue;
        }
        if (total + result.data.length > 60 * 1024 * 1024) {
          problems.push(`${file.fileName} (samen te groot): ${file.url}`);
          continue;
        }
        total += result.data.length;
        fetched.push({ productLine, fileName: file.fileName, fileType: result.fileType, data: result.data });
      }
    }
    if (!webshopFiles.length) return { attached: 0, failed: 0 };

    await storage.updateOrder(orderId, (order) => {
      const now = new Date().toISOString();
      const addFiles: NewFile[] = [];
      (order as any).webshopFiles = webshopFiles.slice(0, 100);
      order.history = Array.isArray(order.history) ? order.history : [];
      if (fetched.length) {
        const customerFiles = Array.isArray(order.customerFiles) ? order.customerFiles : [];
        for (const file of fetched) {
          const id = crypto.randomBytes(12).toString("hex");
          customerFiles.push({
            id,
            fileName: file.fileName,
            fileType: file.fileType,
            size: file.data.length,
            side: "product",
            productLineId: file.productLine.id,
            productName: file.productLine.description,
            productQuantity: file.productLine.quantity,
            uploadedAt: now,
            source: "webshop",
          });
          addFiles.push({ id, fileName: file.fileName, fileType: file.fileType, dataUrl: `data:${file.fileType};base64,${file.data.toString("base64")}` });
        }
        order.customerFiles = customerFiles;
        order.status = "Bestanden Ontvangen";
        order.history.push({ date: now, status: "Bestanden Ontvangen", note: `Bestand uit de webshop ontvangen: ${fetched.map((file) => file.fileName).join(", ")}.` });
      }
      if (problems.length) {
        const warning = `Bestand uit de webshop niet automatisch opgehaald, haal het zelf op: ${problems.join(" | ")}`;
        (order as any).internal_notes = [String((order as any).internal_notes || ""), warning].filter(Boolean).join(" ").slice(0, 2000);
        order.history.push({ date: now, status: order.status || "Ingediend", note: warning.slice(0, 1500), internal: true, by: "Webshop" } as any);
      }
      return { addFiles };
    });
    return { attached: fetched.length, failed: problems.length };
  }

  function findProductUpload(order: Order, uploadToken: string) {
    if (order.order_type !== "opdrachtbon" || typeof order.products_json !== "string") return undefined;
    try {
      return JSON.parse(order.products_json).find((product: any) => product.uploadToken === uploadToken);
    } catch {
      return undefined;
    }
  }

  /** Klantbestanden en drukklare bestanden van een opdracht kopiëren (max. 20 bestanden, samen max. 40 MB). */
  async function copyFilesForRepeat(source: Order) {
    const sourceLabel = String(source.order_number || source.id);
    const candidates = [
      ...(Array.isArray(source.customerFiles) ? source.customerFiles : []),
      ...(Array.isArray(source.extraFiles) ? source.extraFiles.filter((file: any) => file?.printReady) : []),
    ].slice(0, 20);
    const addFiles: NewFile[] = [];
    const extraFiles: any[] = [];
    let total = 0;
    for (const meta of candidates) {
      if (!meta?.id) continue;
      const file = await storage.getFile(source.id, String(meta.id));
      if (!file || total + file.data.length > 40 * 1024 * 1024) continue;
      total += file.data.length;
      const id = crypto.randomBytes(12).toString("hex");
      addFiles.push({ id, fileName: file.fileName, fileType: file.fileType, dataUrl: `data:${file.fileType};base64,${file.data.toString("base64")}` });
      extraFiles.push({ id, fileName: file.fileName, fileType: file.fileType, size: file.data.length, label: `Uit vorige opdracht ${sourceLabel}`, uploadedAt: new Date().toISOString(), ...(meta.printReady ? { printReady: true } : {}) });
    }
    return { addFiles, fields: { extraFiles } };
  }

  async function createOrder(data: any, assignedStaff?: string, allowTicketFields = false, branch?: unknown, extras?: { addFiles: NewFile[]; fields: Record<string, unknown> }) {
    const safeData = sanitizeOrderData(data, allowTicketFields);
    if (!safeData) return null;

    let productUploadLinks: any[] = [];
    if (safeData.order_type === "opdrachtbon" && typeof safeData.products_json === "string") {
      const products = JSON.parse(safeData.products_json).map((product: any) => ({
        ...product,
        id: crypto.randomBytes(12).toString("hex"),
        uploadToken: crypto.randomBytes(24).toString("hex")
      }));
      safeData.products_json = JSON.stringify(products);
      productUploadLinks = products.map(({ id, uploadToken, description, quantity, widthMm, heightMm, printSides }: any) => ({
        id,
        uploadToken,
        description,
        quantity,
        widthMm,
        heightMm,
        printSides
      }));
    }

    const now = new Date().toISOString();
    const order: Order = {
      id: `FD-${crypto.randomBytes(5).toString("hex").toUpperCase()}`,
      ...safeData,
      ...(assignedStaff ? { assignedStaff } : {}),
      branch: isBranch(branch) ? branch : DEFAULT_BRANCH,
      sharedWith: [],
      trackingToken: crypto.randomBytes(24).toString("hex"),
      createdAt: now,
      status: "Ingediend",
      history: [{
        date: now,
        status: "Ingediend",
        note: "Uw preflight-gevalideerde opdracht is ontvangen en staat in de wachtrij van FD Printing."
      }]
    };

    if (extras) Object.assign(order, extras.fields);
    await storage.insertOrder(order, extras ? { addFiles: extras.addFiles } : undefined);
    return { order, productUploadLinks };
  }

  app.get("/api/health", asyncRoute(async (req, res) => {
    try {
      await storage.ping();
      return res.json({ ok: true, storage: storage.kind });
    } catch (error) {
      console.error("[health] Database niet bereikbaar:", error);
      return res.status(503).json({ ok: false, storage: storage.kind, error: "Database niet bereikbaar." });
    }
  }));

  app.get("/api/catalog", asyncRoute(async (req, res) => {
    const data = await catalog.get();
    return res.json({ ...catalog.status(), products: data.products });
  }));

  app.get("/api/admin/map", requireAdmin, asyncRoute(async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    return res.json(await projectMap.get(req.query.refresh === "1"));
  }));

  // Taakstatussen en eigen ideeën voor de overzichtskaart (/map).
  const MAP_STATE_KEY = "map_state_v1";
  const MAP_STATUSES = ["Idee", "Te doen", "Bezig", "Klaar", "Niet doen"];
  const MAP_SOURCES = ["Eigen idee"];
  const MAP_PRIORITIES = ["Hoog", "Middel", "Laag"];
  app.get("/api/admin/map/state", requireAdmin, asyncRoute(async (_req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    const raw = await storage.getMeta(MAP_STATE_KEY);
    try {
      return res.json(raw ? JSON.parse(raw) : { statuses: {}, custom: [] });
    } catch {
      return res.json({ statuses: {}, custom: [] });
    }
  }));
  app.put("/api/admin/map/state", requireAdmin, asyncRoute(async (req, res) => {
    const body = req.body || {};
    const statuses: Record<string, string> = {};
    if (body.statuses && typeof body.statuses === "object") {
      for (const [key, value] of Object.entries(body.statuses).slice(0, 500)) {
        if (typeof value === "string" && MAP_STATUSES.includes(value) && key.length <= 60) statuses[key] = value;
      }
    }
    const custom: any[] = [];
    if (Array.isArray(body.custom)) {
      for (const item of body.custom.slice(0, 200)) {
        if (!item || typeof item.id !== "string" || typeof item.title !== "string" || !item.title.trim()) continue;
        custom.push({
          id: item.id.slice(0, 60),
          nodeId: String(item.nodeId || "").slice(0, 40),
          title: item.title.trim().slice(0, 140),
          what: String(item.what || "").slice(0, 600),
          source: MAP_SOURCES.includes(item.source) ? item.source : "Eigen idee",
          priority: MAP_PRIORITIES.includes(item.priority) ? item.priority : "Laag",
          effort: item.effort === "Groot" ? "Groot" : "Quick win",
          status: MAP_STATUSES.includes(item.status) ? item.status : "Idee",
          custom: true,
          createdAt: String(item.createdAt || "").slice(0, 40),
        });
      }
    }
    await storage.setMeta(MAP_STATE_KEY, JSON.stringify({ statuses, custom }));
    return res.json({ ok: true });
  }));

  app.post("/api/admin/catalog/sync", requireAdmin, asyncRoute(async (req, res) => {
    try {
      await catalog.sync();
      return res.json({ ok: true, ...catalog.status() });
    } catch {
      return res.status(502).json({ ok: false, ...catalog.status() });
    }
  }));

  app.get("/api/public/orders/:token/files/:fileId", asyncRoute(async (req, res) => {
    const { token, fileId } = req.params;
    if (!/^[a-f0-9]{48}$/.test(token) || !/^[a-f0-9]{24}$/.test(fileId)) {
      return res.status(404).json({ error: "File not found." });
    }
    let order = await storage.findOrderByTrackingToken(token);
    let productLineId: string | null = null;
    if (!order) {
      order = await storage.findOrderByUploadToken(token);
      productLineId = order ? findProductUpload(order, token)?.id || "-" : null;
    }
    const meta = (Array.isArray(order?.customerFiles) ? order!.customerFiles : []).find((item: any) => item.id === fileId);
    if (!order || !meta || (productLineId !== null && meta.productLineId !== productLineId)) {
      return res.status(404).json({ error: "File not found." });
    }
    const file = await storage.getFile(order.id, fileId);
    if (!file) return res.status(404).json({ error: "File not found." });
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", "inline");
    return res.type(file.fileType).send(file.data);
  }));

  app.post("/api/auth/login", rateLimit(AUTH_RATE_LIMIT_MAX_REQUESTS), asyncRoute(async (req, res) => {
    const submittedPassword = typeof req.body?.password === "string" ? req.body.password : "";
    const requestedBranch = req.body?.branch;
    const requestedStaffId = typeof req.body?.staffId === "string" ? req.body.staffId : "";
    let sessionId: string;
    let loginBranch = "";

    if (requestedStaffId) {
      // Persoonlijke login: eigen wachtwoord en eigen rechten, ingesteld door de beheerder.
      const member = (await storage.listStaff()).find((item) => item.id === requestedStaffId);
      const stored = member ? await storage.getMeta(`staffpw:${member.id}`) : null;
      if (!member || !isBranch(member.branch) || !stored || !submittedPassword || !verifyPassword(submittedPassword, stored)) {
        return res.status(401).json({ error: "Invalid password." });
      }
      loginBranch = member.branch;
      sessionId = await createAdminSession("branch", member.branch, member.id);
    } else if (isBranch(requestedBranch)) {
      // Filiaal-login: elk filiaal heeft een eigen wachtwoord dat de beheerder instelt.
      const stored = await storage.getMeta(`branchpw:${requestedBranch}`);
      if (!stored) return res.status(401).json({ error: "Voor dit filiaal is nog geen wachtwoord ingesteld. Vraag de beheerder." });
      if (!submittedPassword || !verifyPassword(submittedPassword, stored)) return res.status(401).json({ error: "Invalid password." });
      loginBranch = requestedBranch;
      sessionId = await createAdminSession("branch", requestedBranch);
    } else {
      if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 12) {
        return res.status(503).json({ error: "Admin auth is not configured." });
      }
      if (!safeCompare(submittedPassword, ADMIN_PASSWORD)) {
        return res.status(401).json({ error: "Invalid password." });
      }
      sessionId = await createAdminSession("admin");
    }

    res.cookie("fd_admin_session", sessionId, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: ADMIN_SESSION_TTL_MS,
    });

    return res.json({ ok: true, role: loginBranch ? "branch" : "admin", branch: loginBranch });
  }));

  app.post("/api/auth/logout", asyncRoute(async (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    const sessionId = cookies.fd_admin_session;
    if (sessionId) {
      await storage.deleteSession(sessionId);
      if (/^[a-f0-9]{64}$/.test(sessionId)) await storage.setMeta(sessionRoleKey(sessionId), "");
    }

    res.clearCookie("fd_admin_session", { path: "/", httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production" });
    return res.json({ ok: true });
  }));

  app.get("/api/auth/session", asyncRoute(async (req, res) => {
    const info = await getSessionInfo(req);
    return res.json({
      authenticated: Boolean(info),
      role: info?.role ?? null,
      branch: info?.branch ?? "",
      staffName: info?.staffName ?? "",
      permissions: info ? (info.role === "admin" || info.perms === null ? [...STAFF_PERMISSIONS] : info.perms) : [],
      branches: BRANCHES
    });
  }));

  app.get("/api/staff", requireStaffSession, asyncRoute(async (req, res) => {
    const info = res.locals.session as SessionInfo;
    const staff = await storage.listStaff();
    // Een filiaal ziet alleen de eigen medewerkers (en medewerkers die nog geen filiaal hebben).
    res.json(info.role === "admin" ? staff : staff.filter((member) => !member.branch || member.branch === info.branch));
  }));

  // Namen voor het keuzemenu "Geholpen door" op de opdrachtbon. Alleen na inloggen: namen van personeel zijn niet openbaar.
  app.get("/api/public/staff", requireStaffSession, asyncRoute(async (req, res) => {
    const branch = req.query.branch;
    if (!isBranch(branch)) return res.status(400).json({ error: "Kies een filiaal." });
    const staff = await storage.listStaff();
    const inBranch = staff.filter((member) => !member.branch || member.branch === branch);
    const members: Array<{ id: string; name: string }> = [];
    for (const member of inBranch) if (member.branch === branch && (await storage.getMeta(`staffpw:${member.id}`))) members.push({ id: member.id, name: member.name });
    res.json({ names: inBranch.map((member) => member.name), members });
  }));

  // Medewerkers met een eigen wachtwoord, per filiaal (alleen naam en filiaal). Alleen na inloggen.
  app.get("/api/public/staff-login", requireStaffSession, asyncRoute(async (req, res) => {
    const members: Array<{ id: string; name: string; branch: string }> = [];
    for (const member of await storage.listStaff()) {
      if (isBranch(member.branch) && (await storage.getMeta(`staffpw:${member.id}`))) members.push({ id: member.id, name: member.name, branch: member.branch });
    }
    res.json({ members });
  }));

  app.post("/api/staff", requireAdmin, asyncRoute(async (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const role = typeof req.body?.role === "string" ? req.body.role.trim() : "";
    const branch = req.body?.branch;
    if (!name || !role || name.length > 200 || role.length > 200) {
      return res.status(400).json({ error: "Naam en rol zijn verplicht." });
    }
    if (!isBranch(branch)) {
      return res.status(400).json({ error: "Kies een filiaal voor deze medewerker." });
    }
    const newMember = {
      id: `S-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
      name,
      role,
      branch
    };
    await storage.addStaff(newMember);
    await audit("Beheerder", "Medewerker toegevoegd", undefined, { name, role, branch });
    res.json(newMember);
  }));

  app.get("/api/admin/staff-access", requireAdmin, asyncRoute(async (req, res) => {
    const staff = await storage.listStaff();
    const access: Record<string, { permissions: StaffPermission[]; passwordSet: boolean }> = {};
    for (const member of staff) {
      access[member.id] = { permissions: parsePerms(await storage.getMeta(`staffperm:${member.id}`)), passwordSet: Boolean(await storage.getMeta(`staffpw:${member.id}`)) };
    }
    res.json({ permissionsAvailable: STAFF_PERMISSIONS, access });
  }));

  app.put("/api/admin/staff/:id/access", requireAdmin, asyncRoute(async (req, res) => {
    const member = (await storage.listStaff()).find((item) => item.id === req.params.id);
    if (!member) return res.status(404).json({ error: "Medewerker niet gevonden." });
    const { permissions, password } = req.body || {};
    if (permissions !== undefined) {
      if (!Array.isArray(permissions) || !permissions.every((perm: unknown) => STAFF_PERMISSIONS.includes(perm as StaffPermission))) {
        return res.status(400).json({ error: "Ongeldige rechten." });
      }
      await storage.setMeta(`staffperm:${member.id}`, JSON.stringify(permissions));
    }
    if (password !== undefined && password !== "") {
      if (typeof password !== "string" || password.length < 8 || password.length > 100) return res.status(400).json({ error: "Het wachtwoord moet 8 tot 100 tekens zijn." });
      if (!isBranch(member.branch)) return res.status(400).json({ error: "Geef deze medewerker eerst een filiaal." });
      await storage.setMeta(`staffpw:${member.id}`, hashPassword(password));
    }
    await audit("Beheerder", "Rechten medewerker gewijzigd", undefined, { name: member.name, ...(permissions !== undefined ? { permissions } : {}), ...(password ? { password: "nieuw wachtwoord ingesteld" } : {}) });
    res.json({ success: true });
  }));

  app.delete("/api/staff/:id", requireAdmin, asyncRoute(async (req, res) => {
    const removed = (await storage.listStaff()).find((item) => item.id === req.params.id);
    await storage.deleteStaff(req.params.id);
    if (removed) await audit("Beheerder", "Medewerker verwijderd", undefined, { name: removed.name, branch: removed.branch || "" });
    await storage.setMeta(`staffpw:${req.params.id}`, "");
    await storage.setMeta(`staffperm:${req.params.id}`, "");
    res.json({ success: true });
  }));

  app.get("/api/admin/branches", requireAdmin, asyncRoute(async (req, res) => {
    const branches = await Promise.all(BRANCHES.map(async (branch) => ({ branch, passwordSet: Boolean(await storage.getMeta(`branchpw:${branch}`)), permissions: parsePerms(await storage.getMeta(`branchperm:${branch}`)) })));
    res.json({ branches });
  }));

  app.put("/api/admin/branches/:branch/permissions", requireAdmin, asyncRoute(async (req, res) => {
    const branch = req.params.branch;
    const permissions = req.body?.permissions;
    if (!isBranch(branch)) return res.status(404).json({ error: "Onbekend filiaal." });
    if (!Array.isArray(permissions) || !permissions.every((perm: unknown) => STAFF_PERMISSIONS.includes(perm as StaffPermission))) {
      return res.status(400).json({ error: "Ongeldige rechten." });
    }
    await storage.setMeta(`branchperm:${branch}`, JSON.stringify(permissions));
    await audit("Beheerder", "Rechten filiaal gewijzigd", undefined, { branch, permissions });
    res.json({ success: true });
  }));

  app.put("/api/admin/staff/:id/branch", requireAdmin, asyncRoute(async (req, res) => {
    const branch = req.body?.branch;
    if (!isBranch(branch)) return res.status(400).json({ error: "Kies een filiaal." });
    if (!(await storage.listStaff()).some((member) => member.id === req.params.id)) return res.status(404).json({ error: "Medewerker niet gevonden." });
    await storage.updateStaffBranch(req.params.id, branch);
    await audit("Beheerder", "Filiaal medewerker gewijzigd", undefined, { staffId: req.params.id, branch });
    res.json({ success: true });
  }));

  app.put("/api/admin/branches/:branch/password", requireAdmin, asyncRoute(async (req, res) => {
    const branch = req.params.branch;
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!isBranch(branch)) return res.status(404).json({ error: "Onbekend filiaal." });
    if (password.length < 8 || password.length > 100) return res.status(400).json({ error: "Het wachtwoord moet 8 tot 100 tekens zijn." });
    await storage.setMeta(`branchpw:${branch}`, hashPassword(password));
    await audit("Beheerder", "Wachtwoord filiaal gewijzigd", undefined, { branch });
    res.json({ success: true });
  }));

  // Klantnotities (bijv. "wil altijd 350 grams"), per klant-sleutel: e:<e-mail>, p:<telefoon> of n:<naam>.
  const CUSTOMER_NOTES_KEY = "customer_notes";
  const readCustomerNotes = async (): Promise<Record<string, { note: string; by: string; at: string }>> => {
    try {
      const parsed = JSON.parse((await storage.getMeta(CUSTOMER_NOTES_KEY)) || "{}");
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };

  app.get("/api/customer-notes", requireStaffSession, asyncRoute(async (_req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ notes: await readCustomerNotes() });
  }));

  app.put("/api/customer-notes", requireStaffSession, asyncRoute(async (req, res) => {
    const info = res.locals.session as SessionInfo;
    const key = typeof req.body?.key === "string" ? req.body.key.trim() : "";
    const note = typeof req.body?.note === "string" ? req.body.note.replace(/\r\n/g, "\n").trim() : null;
    if (!/^[epno]:.{1,320}$/.test(key) || note === null || note.length > 2000) {
      return res.status(400).json({ error: "Ongeldige klantnotitie (max. 2000 tekens)." });
    }
    const notes = await readCustomerNotes();
    if (note) notes[key] = { note, by: await resolveActor(info, req.body?.actingAs), at: new Date().toISOString() };
    else delete notes[key];
    await storage.setMeta(CUSTOMER_NOTES_KEY, JSON.stringify(notes));
    res.json({ success: true, note: notes[key] || null });
  }));

  const visibleOrders = async (info: SessionInfo) => (await storage.listOrdersLight()).filter((order) => canSeeOrder(order, info)).map(serializeAdminOrder);

  app.get("/api/orders", requireStaffSession, asyncRoute(async (req, res) => {
    res.json(await visibleOrders(res.locals.session));
  }));

  app.get("/api/admin/orders", requireStaffSession, asyncRoute(async (req, res) => {
    res.json(await visibleOrders(res.locals.session));
  }));

  app.get("/api/orders/:id", requireStaffSession, asyncRoute(async (req, res) => {
    const order = await storage.getOrder(req.params.id);
    if (!order || !canSeeOrder(order, res.locals.session)) {
      return res.status(404).json({ error: "Order not found." });
    }
    res.json(serializeAdminOrder(order));
  }));

  app.get("/api/orders/:id/design/:side", requireStaffSession, asyncRoute(async (req, res) => {
    const side = req.params.side;
    if (side !== "front" && side !== "back") return res.status(404).json({ error: "File not found." });
    const order = await storage.getOrder(req.params.id);
    if (!order || !canSeeOrder(order, res.locals.session)) return res.status(404).json({ error: "File not found." });
    const match = /^data:(image\/(?:png|jpeg));base64,(.+)$/.exec(String((side === "front" ? order.imageSrcUrl : order.backImageSrcUrl) || ""));
    if (!match) return res.status(404).json({ error: "File not found." });
    res.setHeader("Cache-Control", "private, no-cache");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.type(match[1]).send(Buffer.from(match[2], "base64"));
  }));

  app.get("/api/orders/:id/files/:fileId", requireStaffSession, asyncRoute(async (req, res) => {
    if (!hasPerm(res.locals.session, "bestanden")) return denyPerm(res);
    if (!/^[a-f0-9]{24}$/.test(req.params.fileId)) {
      return res.status(404).json({ error: "File not found." });
    }
    const order = await storage.getOrder(req.params.id);
    if (!order || !canSeeOrder(order, res.locals.session)) {
      return res.status(404).json({ error: "File not found." });
    }

    const file = await storage.getFile(req.params.id, req.params.fileId);
    if (!file) {
      return res.status(404).json({ error: "File not found." });
    }

    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.type(file.fileType).attachment(file.fileName).send(file.data);
  }));

  // Bestand dat nog in de webshop staat, doorgegeven aan de browser om te imposeren. Het wordt hier niet bewaard.
  app.get("/api/orders/:id/webshop-files/:key", requireStaffSession, asyncRoute(async (req, res) => {
    if (!hasPerm(res.locals.session, "bestanden")) return denyPerm(res);
    const order: any = await storage.getOrder(req.params.id);
    if (!order || !canSeeOrder(order, res.locals.session)) return res.status(404).json({ error: "Opdracht niet gevonden." });
    const file = (Array.isArray(order.webshopFiles) ? order.webshopFiles : []).find((item: any) => webshopFileKey(item?.url) === req.params.key);
    if (!file) return res.status(404).json({ error: "Dit bestand hoort niet meer bij de opdracht. Vernieuw de pagina." });
    const result = await openWebshopFile(file.url);
    if ("error" in result) return res.status(502).json({ error: result.error });
    res.type(result.fileType);
    try {
      await pipeline(result.stream, res);
    } catch (error) {
      console.warn("[webshop] Bestand doorgeven afgebroken:", (error as Error).message);
      res.destroy();
    }
  }));

  // Extra bijlagen bij een opdracht (intern; de klant ziet ze niet).
  app.post("/api/orders/:id/attachments", requireStaffSession, asyncRoute(async (req, res) => {
    const info = res.locals.session as SessionInfo;
    if (!hasPerm(info, "bestanden")) return denyPerm(res);
    const current = await storage.getOrder(req.params.id);
    if (!current || !canSeeOrder(current, info)) return res.status(404).json({ error: "Order not found." });
    const file = validateCustomerFile(req.body?.file);
    if (!file) return res.status(400).json({ error: "Upload een geldig PDF-, PNG- of JPG-bestand van maximaal 20 MB." });
    const label = typeof req.body?.label === "string" ? req.body.label.trim().slice(0, 200) : "";
    const printReady = req.body?.printReady === true;
    const prepressOf = typeof req.body?.prepressOf === "string" ? req.body.prepressOf : "";
    if (prepressOf) {
      if (!hasPerm(info, "prepress")) return denyPerm(res);
      if (!(Array.isArray((current as any).customerFiles) ? (current as any).customerFiles : []).some((item: any) => item.id === prepressOf)) {
        return res.status(400).json({ error: "Het bestand waarvoor de pre-press check is gedaan bestaat niet." });
      }
    }
    const prepressOk = req.body?.prepressOk === true;
    const prepressNote = cleanNote(req.body?.prepressNote);
    const prepressBleed = cleanBleed(req.body?.prepressBleedMm);
    const actor = await resolveActor(info, req.body?.actingAs);
    let limitReached = false;
    const updated = await storage.updateOrder(req.params.id, (order) => {
      const existing: any[] = Array.isArray((order as any).extraFiles) ? (order as any).extraFiles : [];
      if (existing.length >= 30) { limitReached = true; return false; }
      const fileId = crypto.randomBytes(12).toString("hex");
      const uploadedAt = new Date().toISOString();
      (order as any).extraFiles = [...existing, { id: fileId, fileName: file.fileName, fileType: file.fileType, size: file.size, label, by: actor, uploadedAt, ...(printReady ? { printReady: true } : {}), ...(prepressOf ? { prepressOf } : {}) }];
      order.history = Array.isArray(order.history) ? order.history : [];
      order.history.push({ date: uploadedAt, status: order.status || "Ingediend", note: printReady ? `Bestand klaar om te printen: ${file.fileName}${label ? ` (${label})` : ""}.` : `Extra bijlage toegevoegd: ${file.fileName}${label ? ` (${label})` : ""}.`, internal: true, by: actor } as any);
      // Klaar om te printen = bestand is in orde: een nog niet goedgekeurde opdracht gaat naar "Preflight Goedgekeurd".
      if (prepressOf) {
        const original = ((order as any).customerFiles || []).find((item: any) => item.id === prepressOf);
        if (original) {
          original.prepress = { ok: prepressOk, note: prepressNote, bleedMm: prepressBleed, by: actor, at: uploadedAt, processedId: fileId };
          order.history.push({ date: uploadedAt, status: order.status || "Ingediend", note: `Pre-press check gedaan voor ${original.fileName}${prepressNote ? `: ${prepressNote}` : ""}.`, internal: true, by: actor } as any);
        }
      }
      if ((printReady || (prepressOf && prepressOk)) && PRE_APPROVAL_STATUSES.includes(order.status || "Ingediend")) {
        order.status = "Preflight Goedgekeurd";
        order.history.push({ date: uploadedAt, status: "Preflight Goedgekeurd", note: "Uw bestand is gecontroleerd en klaar om te printen.", by: actor } as any);
      }
      const newFile: NewFile = { id: fileId, fileName: file.fileName, fileType: file.fileType, dataUrl: file.dataUrl };
      return { addFiles: [newFile] };
    });
    if (limitReached) return res.status(400).json({ error: "Er zijn al 30 extra bijlagen toegevoegd." });
    if (!updated) return res.status(404).json({ error: "Order not found." });
    return res.json({ success: true, order: serializeAdminOrder(updated) });
  }));

  app.delete("/api/orders/:id/attachments/:fileId", requireStaffSession, asyncRoute(async (req, res) => {
    const info = res.locals.session as SessionInfo;
    if (!hasPerm(info, "bestanden")) return denyPerm(res);
    if (!/^[a-f0-9]{24}$/.test(req.params.fileId)) return res.status(404).json({ error: "File not found." });
    const current = await storage.getOrder(req.params.id);
    if (!current || !canSeeOrder(current, info)) return res.status(404).json({ error: "Order not found." });
    const target = (Array.isArray((current as any).extraFiles) ? (current as any).extraFiles : []).find((item: any) => item.id === req.params.fileId);
    if (!target) return res.status(404).json({ error: "File not found." });
    const actor = await resolveActor(info, req.body?.actingAs ?? req.query.actingAs);
    const updated = await storage.updateOrder(req.params.id, (order) => {
      (order as any).extraFiles = ((order as any).extraFiles || []).filter((item: any) => item.id !== req.params.fileId);
      order.history = Array.isArray(order.history) ? order.history : [];
      order.history.push({ date: new Date().toISOString(), status: order.status || "Ingediend", note: `Extra bijlage verwijderd: ${target.fileName}.`, internal: true, by: actor } as any);
      return { removeFileIds: [req.params.fileId] };
    });
    if (!updated) return res.status(404).json({ error: "Order not found." });
    return res.json({ success: true, order: serializeAdminOrder(updated) });
  }));

  app.get("/api/public/orders/:trackingToken", asyncRoute(async (req, res) => {
    const token = req.params.trackingToken;
    if (!/^[a-f0-9]{48}$/.test(token)) {
      return res.status(404).json({ error: "Order not found." });
    }

    const trackedOrder = await storage.findOrderByTrackingToken(token);
    if (trackedOrder) return res.json(serializePublicOrder(trackedOrder));

    const uploadOrder = await storage.findOrderByUploadToken(token);
    const productUpload = uploadOrder ? findProductUpload(uploadOrder, token) : undefined;
    if (!uploadOrder || !productUpload) {
      return res.status(404).json({ error: "Order not found." });
    }
    return res.json(serializePublicOrder(uploadOrder, productUpload));
  }));

  app.post("/api/orders", rateLimit(10), asyncRoute(async (req, res) => {
    const orderData = req.body?.orderData;
    if (orderData?.order_type === "opdrachtbon") {
      // Opdrachtbonnen maakt alleen ingelogd personeel (via /api/admin/orders).
      return res.status(401).json({ error: "Log in via de backoffice om een opdrachtbon te maken." });
    }
    if (false as boolean) {
      if (
        typeof orderData.order_number !== "string" ||
        typeof orderData.products_json !== "string" ||
        typeof orderData.grand_total !== "number" ||
        !Number.isFinite(orderData.grand_total)
      ) {
        return res.status(400).json({ error: "Invalid order data." });
      }

      // Betaling mag direct op de bon worden vastgelegd (balie). Omdat dit zonder inlog gebeurt, markeren we het
      // voor controle in de backoffice.
      const total = orderData.grand_total;
      const claimedPrepayment = Number.isFinite(Number(orderData.prepayment)) ? Math.min(Math.max(0, Number(orderData.prepayment)), total) : 0;
      const claimedStatus = ["Deels betaald", "Volledig betaald"].includes(String(orderData.payment_status)) ? String(orderData.payment_status) : "Niet betaald";
      const paymentStatus = claimedStatus === "Deels betaald" && claimedPrepayment <= 0 ? "Niet betaald" : claimedStatus;
      const settled = paymentStatus === "Volledig betaald";
      const ticketOrder = {
        ...orderData,
        order_status: "Nieuw",
        payment_status: paymentStatus,
        prepayment: settled && claimedPrepayment <= 0 ? 0 : claimedPrepayment,
        remaining: settled ? 0 : Math.max(0, Math.round((total - claimedPrepayment) * 100) / 100),
        customer_approved: false,
        assisted_by: typeof orderData.assisted_by === "string" ? orderData.assisted_by.trim().slice(0, 200) : "",
        internal_notes: paymentStatus === "Niet betaald"
          ? ""
          : `Betaling is op de bon ingevuld zonder inlog (${paymentStatus.toLowerCase()}, aanbetaling € ${claimedPrepayment.toFixed(2).replace(".", ",")}). Controleer dit in de backoffice.`,
      };
      const ticketBranch = isBranch(orderData.branch) ? orderData.branch : null;
      if (!ticketBranch) return res.status(400).json({ error: "Kies het filiaal waar de bon wordt gemaakt." });
      const branchStaff = (await storage.listStaff()).filter((member) => !member.branch || member.branch === ticketBranch).map((member) => member.name);
      if (!ticketOrder.assisted_by || (branchStaff.length > 0 && !branchStaff.includes(ticketOrder.assisted_by))) {
        return res.status(400).json({ error: "Kies de medewerker die de klant heeft geholpen." });
      }
      const created = await createOrder(ticketOrder, undefined, true, ticketBranch);
      if (!created) return res.status(400).json({ error: "Invalid order data." });
      return res.status(201).json({
        success: true,
        orderId: created.order.id,
        trackingToken: created.order.trackingToken,
        productUploadLinks: created.productUploadLinks,
        branch: ticketBranch
      });
    }

    let tshirtExtras: ReturnType<typeof prepareTshirtFiles> | undefined;
    if (orderData?.tshirt_json !== undefined) {
      tshirtExtras = prepareTshirtFiles(orderData, req.body?.tshirtFiles, req.body?.tshirtProofs);
      if (!tshirtExtras) return res.status(400).json({ error: "De T-shirtbestanden zijn ongeldig of te groot (max 20 MB per afbeelding, 40 MB samen)." });
      // Afbeeldingen staan als bestanden bij de opdracht, niet in de opdrachtgegevens.
      delete orderData.imageSrcUrl;
      delete orderData.backImageSrcUrl;
    }
    const created = await createOrder(orderData, undefined, false, isBranch(orderData?.branch) ? orderData.branch : DEFAULT_BRANCH, tshirtExtras || undefined);
    if (!created) return res.status(400).json({ error: orderData?.tshirt_json !== undefined ? "De T-shirtbestelling kon niet worden gecontroleerd. Controleer de opdrukken en maten." : "Invalid order data." });
    return res.status(201).json({ success: true, orderId: created.order.id, trackingToken: created.order.trackingToken });
  }));

  app.post("/api/admin/orders", requireStaffSession, asyncRoute(async (req, res) => {
    const info = res.locals.session as SessionInfo;
    if (!hasPerm(info, "bon_maken")) return denyPerm(res);
    const orderData = req.body?.orderData;
    // Een filiaal maakt altijd orders voor het eigen filiaal; de beheerder kiest zelf.
    const newBranch = info.role === "branch" ? info.branch : isBranch(orderData?.branch) ? orderData.branch : DEFAULT_BRANCH;
    const assignedStaff = typeof orderData?.assignedStaff === "string" ? orderData.assignedStaff.trim() : "";
    const staffExists = !assignedStaff || (await storage.listStaff()).some((member) => member.name === assignedStaff);
    if (!staffExists) return res.status(400).json({ error: "Invalid staff assignment." });
    // "Herhaal order": bestanden van de vorige opdracht gaan als bijlage mee naar de nieuwe bon.
    let repeatExtras: { addFiles: NewFile[]; fields: Record<string, unknown> } | undefined;
    const repeatOf = typeof req.body?.repeatOf === "string" ? req.body.repeatOf : "";
    if (repeatOf) {
      const source = await storage.getOrder(repeatOf);
      if (!source || !canSeeOrder(source, info)) return res.status(404).json({ error: "De opdracht om te herhalen bestaat niet." });
      repeatExtras = await copyFilesForRepeat(source);
    }
    const created = await createOrder(orderData, assignedStaff || undefined, true, newBranch, repeatExtras);
    if (!created) return res.status(400).json({ error: "Invalid order data." });
    await audit(await resolveActor(info, req.body?.actingAs), "Opdracht aangemaakt", created.order.id, { ...orderRef(created.order), ...(repeatOf ? { repeatOf } : {}) });
    if (repeatOf) {
      const label = String((await storage.getOrder(repeatOf))?.order_number || repeatOf);
      const actor = await resolveActor(info, req.body?.actingAs);
      await storage.updateOrder(created.order.id, (order) => {
        order.repeatOf = repeatOf;
        order.history = Array.isArray(order.history) ? order.history : [];
        order.history.push({ date: new Date().toISOString(), status: order.status || "Ingediend", note: `Herhaling van opdracht ${label}.`, internal: true, by: actor } as any);
      });
    }
    return res.status(201).json({
      success: true,
      orderId: created.order.id,
      trackingToken: created.order.trackingToken,
      productUploadLinks: created.productUploadLinks,
      branch: newBranch
    });
  }));

  app.put("/api/orders/:id", requireStaffSession, asyncRoute(async (req, res) => {
    const info = res.locals.session as SessionInfo;
    const { status, note, assignedStaff, payment, sharedWith, moveToBranch, edit, logNote, extraInfo, helpRequest, actingAs, prepressCheck, workTask, workDone, customerMessage, rush, readyTime, offset, production, checklist, reprint, reprintRemove } = req.body || {};
    const actor = await resolveActor(info, actingAs);
    const current = await storage.getOrder(req.params.id);
    if (!current || !canSeeOrder(current, info)) return res.status(404).json({ error: "Order not found." });
    if ((edit !== undefined || sharedWith !== undefined || moveToBranch !== undefined) && !hasPerm(info, "bon_aanpassen")) return denyPerm(res);
    if (payment !== undefined && !hasPerm(info, "betaling")) return denyPerm(res);
    if ((status !== undefined || note !== undefined || assignedStaff !== undefined || logNote !== undefined || extraInfo !== undefined || helpRequest !== undefined || workTask !== undefined || workDone !== undefined || customerMessage !== undefined || rush !== undefined || readyTime !== undefined || offset !== undefined || production !== undefined) && !hasPerm(info, "status_wijzigen")) return denyPerm(res);
    if (customerMessage !== undefined && (typeof customerMessage !== "string" || !customerMessage.trim() || customerMessage.length > 2000)) return res.status(400).json({ error: "Typ een bericht voor de klant (maximaal 2000 tekens)." });
    if (rush !== undefined && typeof rush !== "boolean") return res.status(400).json({ error: "Ongeldige waarde voor ultraspoed." });
    if (readyTime !== undefined && readyTime !== "" && (typeof readyTime !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(readyTime))) return res.status(400).json({ error: "Vul een tijd in als 14:30." });
    if (offset !== undefined && offset !== null && typeof offset !== "boolean") return res.status(400).json({ error: "Ongeldige waarde voor offset." });
    if (production !== undefined && (typeof production !== "object" || production === null || Array.isArray(production)
      || (production.ref !== undefined && (typeof production.ref !== "string" || production.ref.length > 100))
      || (production.expected !== undefined && production.expected !== "" && (typeof production.expected !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(production.expected))))) {
      return res.status(400).json({ error: "Ongeldig productienummer of datum." });
    }
    if (workTask !== undefined && (typeof workTask !== "string" || workTask.length > 2000)) return res.status(400).json({ error: "De werkopdracht is te lang (maximaal 2000 tekens)." });
    if (workDone !== undefined && typeof workDone !== "boolean") return res.status(400).json({ error: "Ongeldige waarde voor 'gedaan'." });
    if (extraInfo !== undefined && (typeof extraInfo !== "string" || extraInfo.length > 3000)) return res.status(400).json({ error: "De extra info is te lang (maximaal 3000 tekens)." });
    if (logNote !== undefined && (typeof logNote !== "string" || logNote.length > 500)) return res.status(400).json({ error: "Invalid note." });
    if ((sharedWith !== undefined || moveToBranch !== undefined || edit !== undefined) && !canManageOrder(current, info)) {
      return res.status(403).json({ error: "Alleen het filiaal van deze opdracht of de beheerder kan dit aanpassen." });
    }
    if (sharedWith !== undefined && (!Array.isArray(sharedWith) || sharedWith.length > BRANCHES.length || !sharedWith.every(isBranch))) {
      return res.status(400).json({ error: "Ongeldige filialen om mee te delen." });
    }
    if (moveToBranch !== undefined && (info.role !== "admin" || !isBranch(moveToBranch))) {
      return res.status(403).json({ error: "Alleen de beheerder kan een opdracht naar een ander filiaal verplaatsen." });
    }
    let editData: Record<string, unknown> | null = null;
    let editedProducts: any[] | null = null;
    if (edit !== undefined) {
      if (current.order_type !== "opdrachtbon") return res.status(400).json({ error: "Alleen opdrachtbonnen kunnen zo worden aangepast." });
      const incoming = (() => { try { return JSON.parse(String(edit?.orderData?.products_json)); } catch { return null; } })();
      editData = sanitizeOrderData({ ...edit?.orderData, order_type: "opdrachtbon" }, true);
      if (!editData || !Array.isArray(incoming)) return res.status(400).json({ error: "Ongeldige opdrachtbon." });
      const oldProducts: any[] = (() => { try { return JSON.parse(String(current.products_json)); } catch { return []; } })();
      const cleaned: any[] = JSON.parse(String(editData.products_json));
      // Bestaande productregels houden hun id en uploadlink; nieuwe regels krijgen er een.
      editedProducts = cleaned.map((product, index) => {
        const previous = oldProducts.find((item) => item?.id && item.id === incoming[index]?.id);
        return { ...product, id: previous?.id ?? crypto.randomBytes(12).toString("hex"), uploadToken: previous?.uploadToken ?? crypto.randomBytes(24).toString("hex") };
      });
    }
    if (payment !== undefined) {
      const okAction = payment && typeof payment === "object" && (
        (payment.action === "set-prepayment" && typeof payment.amount === "number" && Number.isFinite(payment.amount) && payment.amount >= 0 && payment.amount <= 1000000000) ||
        payment.action === "mark-paid" || payment.action === "mark-unpaid"
      );
      if (!okAction) return res.status(400).json({ error: "Invalid payment update." });
    }
    if (prepressCheck !== undefined) {
      if (!hasPerm(info, "prepress")) return denyPerm(res);
      const pc = prepressCheck as any;
      const known = (Array.isArray((current as any).customerFiles) ? (current as any).customerFiles : []).some((item: any) => item.id === pc?.fileId);
      if (!pc || typeof pc !== "object" || typeof pc.ok !== "boolean" || !known) return res.status(400).json({ error: "Ongeldige pre-press check." });
    }
    const helpOpen = (Array.isArray(current.helpRequests) ? current.helpRequests : []) as any[];
    if (helpRequest !== undefined) {
      const hr = helpRequest as any;
      const isAdmin = info.role === "admin";
      if (!hr || typeof hr !== "object") return res.status(400).json({ error: "Ongeldige hulpvraag." });
      if (hr.action === "create") {
        const to = typeof hr.to === "string" ? hr.to.trim() : "";
        const message = typeof hr.message === "string" ? hr.message.trim() : "";
        if (!to || !message || message.length > 500) return res.status(400).json({ error: "Kies een collega en schrijf kort wat er moet gebeuren (max. 500 tekens)." });
        const allowed = [orderBranch(current), ...(Array.isArray(current.sharedWith) ? current.sharedWith : []), info.branch];
        const member = (await storage.listStaff()).find((item) => item.name === to && (!item.branch || allowed.includes(item.branch)));
        if (!member) return res.status(400).json({ error: "Deze collega is niet gevonden." });
      } else if (["accepted", "declined", "done", "cancel"].includes(hr.action)) {
        const target = helpOpen.find((item) => item.id === hr.id);
        if (!target) return res.status(404).json({ error: "Deze hulpvraag bestaat niet meer." });
        if (hr.reply !== undefined && (typeof hr.reply !== "string" || hr.reply.length > 300)) return res.status(400).json({ error: "Het antwoord is te lang (max. 300 tekens)." });
        if (hr.action === "accepted" || hr.action === "declined") {
          if (target.status !== "open") return res.status(409).json({ error: "Deze hulpvraag is al beantwoord." });
          if (!isAdmin && actor !== target.to) return res.status(403).json({ error: `Alleen ${target.to} kan dit beantwoorden. Kies bovenin wie je bent.` });
        } else if (hr.action === "done") {
          if (target.status !== "accepted") return res.status(409).json({ error: "Alleen een geaccepteerde hulpvraag kan klaar worden gemeld." });
          if (!isAdmin && actor !== target.to && actor !== target.from) return res.status(403).json({ error: "Alleen de gevraagde collega of de aanvrager kan dit afronden." });
        } else {
          if (target.status !== "open") return res.status(409).json({ error: "Deze hulpvraag is al beantwoord." });
          if (!isAdmin && actor !== target.from) return res.status(403).json({ error: "Alleen de aanvrager kan de vraag intrekken." });
        }
      } else {
        return res.status(400).json({ error: "Ongeldige hulpvraag." });
      }
    }
    if (status !== undefined && (typeof status !== "string" || !KNOWN_STATUSES.includes(status))) {
      return res.status(400).json({ error: "Onbekende status." });
    }
    // Afrondchecklist: een opdracht gaat pas naar "Klaar voor afhalen" of "Afgerond" als geteld, afgewerkt en verpakt zijn afgevinkt.
    const checklistOk = checklist !== undefined && checklist !== null && typeof checklist === "object"
      && FINISH_CHECKLIST.every((item) => checklist[item.key] === true);
    if (checklist !== undefined && !checklistOk) return res.status(400).json({ error: "Vink alle punten van de afrondchecklist af.", code: "checklist_required" });
    if (status && FINISH_STATUSES.includes(status) && status !== (current.status || "Ingediend") && !(current as any).finishChecklist && !checklistOk) {
      return res.status(400).json({ error: "Vink eerst de afrondchecklist af (geteld, afgewerkt, verpakt).", code: "checklist_required" });
    }
    if (reprint !== undefined) {
      if (!hasPerm(info, "status_wijzigen")) return denyPerm(res);
      const r = reprint as any;
      const valid = r && typeof r === "object" && !Array.isArray(r)
        && REPRINT_CAUSES.includes(r.cause)
        && typeof r.description === "string" && r.description.trim().length > 0 && r.description.length <= 1000
        && (r.quantity === undefined || r.quantity === null || (Number.isInteger(r.quantity) && r.quantity >= 0 && r.quantity <= 100000))
        && (r.cost === undefined || r.cost === null || (typeof r.cost === "number" && Number.isFinite(r.cost) && r.cost >= 0 && r.cost <= 100000))
        && (r.kind === "herdruk" || r.kind === "klacht");
      if (!valid) return res.status(400).json({ error: "Vul soort, oorzaak en omschrijving van de herdruk of klacht in." });
    }
    if (reprintRemove !== undefined && (info.role !== "admin" || typeof reprintRemove !== "string")) {
      return res.status(403).json({ error: "Alleen de beheerder kan een registratie verwijderen." });
    }
    if (note !== undefined && (typeof note !== "string" || note.length > 2000)) {
      return res.status(400).json({ error: "Invalid note." });
    }
    if (assignedStaff !== undefined && (typeof assignedStaff !== "string" || assignedStaff.length > 200)) {
      return res.status(400).json({ error: "Invalid staff assignment." });
    }

    const updated = await storage.updateOrder(req.params.id, (order) => {
      const oldStatus = order.status || "Ingediend";
      order.history = Array.isArray(order.history) ? order.history : [];
      const historyStart = order.history.length;
      if (status) {
        order.status = status;
        // De klant ziet bij een statuswijziging alleen de vaste, vriendelijke zin voor die status.
        // Een eigen bericht aan de klant gaat los, via customerMessage.
        order.history.push({
          date: new Date().toISOString(),
          status,
          note: note || customerStatusText(status, order),
          ...(actor ? { by: actor } : {}),
          ...(oldStatus === status ? {} : { from: oldStatus })
        } as any);
      }

      if (payment) {
        const o = order as any;
        const total = Number(o.grand_total || 0);
        const euro = (value: number) => `€ ${value.toFixed(2).replace(".", ",")}`;
        let paymentNote = "";
        if (payment.action === "set-prepayment") {
          const amount = Math.min(Math.round(payment.amount * 100) / 100, total);
          o.prepayment = amount;
          o.payment_status = amount >= total && total > 0 ? "Volledig betaald" : amount > 0 ? "Deels betaald" : "Niet betaald";
          o.remaining = Math.max(0, Math.round((total - amount) * 100) / 100);
          paymentNote = `Aanbetaling geregistreerd: ${euro(amount)}.`;
        } else if (payment.action === "mark-paid") {
          o.payment_status = "Volledig betaald";
          o.remaining = 0;
          paymentNote = "Restbedrag als betaald geregistreerd.";
        } else {
          o.payment_status = Number(o.prepayment || 0) > 0 ? "Deels betaald" : "Niet betaald";
          o.remaining = Math.max(0, Math.round((total - Number(o.prepayment || 0)) * 100) / 100);
          paymentNote = "Betaling teruggezet naar openstaand.";
        }
        order.history.push({
          date: new Date().toISOString(),
          status: status || order.status || "Betaling",
          note: paymentNote
        });
      }

      if (sharedWith !== undefined) {
        const own = orderBranch(order);
        order.sharedWith = (sharedWith as string[]).filter((branch, index, all) => branch !== own && all.indexOf(branch) === index);
        order.history.push({
          date: new Date().toISOString(),
          status: order.status || "Gedeeld",
          note: order.sharedWith.length ? `Opdracht gedeeld met: ${order.sharedWith.join(", ")}.` : "Delen van de opdracht gestopt.",
          internal: true
        });
      }

      if (moveToBranch !== undefined) {
        order.branch = moveToBranch;
        order.sharedWith = (Array.isArray(order.sharedWith) ? order.sharedWith : []).filter((branch: string) => branch !== moveToBranch);
        order.history.push({ date: new Date().toISOString(), status: order.status || "Verplaatst", note: `Opdracht verplaatst naar filiaal ${moveToBranch}.`, internal: true });
      }

      if (editData && editedProducts) {
        for (const [key, value] of Object.entries(editData)) {
          if (key === "products_json") continue;
          (order as any)[key] = value;
        }
        (order as any).products_json = JSON.stringify(editedProducts);
        order.history.push({
          date: new Date().toISOString(),
          status: order.status || "Aangepast",
          note: `Opdrachtbon aangepast${info.role === "branch" ? ` (${info.branch})` : " door de beheerder"}.`,
          internal: true
        });
      }

      if (typeof logNote === "string" && logNote.trim()) {
        order.history.push({ date: new Date().toISOString(), status: order.status || "Ingediend", note: logNote.trim(), internal: true });
      }

      if (typeof customerMessage === "string") {
        order.history.push({ date: new Date().toISOString(), status: order.status || "Ingediend", note: customerMessage.trim(), message: true, ...(actor ? { by: actor } : {}) } as any);
      }
      if (typeof rush === "boolean") {
        (order as any).rush = rush;
        order.history.push({ date: new Date().toISOString(), status: order.status || "Ingediend", note: rush ? "Ultraspoed aangezet." : "Ultraspoed uitgezet.", internal: true });
      }
      if (typeof readyTime === "string") (order as any).ready_time = readyTime;
      if (offset !== undefined) {
        (order as any).offset = offset;
        order.history.push({ date: new Date().toISOString(), status: order.status || "Ingediend", note: offset ? "Gemarkeerd als offsetopdracht." : "Geen offsetopdracht.", internal: true });
      }
      if (production) {
        const current = (order as any).production || {};
        (order as any).production = {
          ref: typeof production.ref === "string" ? production.ref.trim() : current.ref || "",
          expected: typeof production.expected === "string" ? production.expected : current.expected || "",
        };
        const p = (order as any).production;
        order.history.push({ date: new Date().toISOString(), status: order.status || "Ingediend", note: `Productie: ${p.ref ? `productienummer ${p.ref}` : "geen productienummer"}${p.expected ? `, verwacht gereed ${p.expected}` : ""}.`, internal: true });
      }

      // Werkopdracht: wat er gedaan moet worden, met een eigen "gedaan"-vinkje (los van "opdracht afgerond").
      if (typeof workTask === "string") {
        (order as any).workTask = workTask.trim();
        order.history.push({ date: new Date().toISOString(), status: order.status || "Ingediend", note: workTask.trim() ? "Werkopdracht aangepast." : "Eigen werkopdracht verwijderd (automatische tekst wordt gebruikt).", internal: true });
      }
      if (typeof workDone === "boolean") {
        const now = new Date().toISOString();
        (order as any).workDone = workDone ? { by: actor || undefined, at: now } : null;
        order.history.push({ date: now, status: order.status || "Ingediend", note: workDone ? "Werk gedaan." : "Werk teruggezet naar 'nog te doen'.", internal: true });
      }

      if (typeof extraInfo === "string") {
        (order as any).extraInfo = extraInfo.trim();
        order.history.push({ date: new Date().toISOString(), status: order.status || "Ingediend", note: extraInfo.trim() ? "Extra info bij de specificatie aangepast." : "Extra info bij de specificatie verwijderd.", internal: true });
      }

      if (prepressCheck) {
        const pc = prepressCheck as any;
        const now = new Date().toISOString();
        const original = ((order as any).customerFiles || []).find((item: any) => item.id === pc.fileId);
        if (original) {
          const note = cleanNote(pc.note);
          original.prepress = { ok: pc.ok, note, by: actor, at: now, useOriginal: true };
          order.history.push({ date: now, status: order.status || "Ingediend", note: `Pre-press check gedaan voor ${original.fileName} (origineel gebruikt)${note ? `: ${note}` : ""}.`, internal: true });
          if (pc.ok && PRE_APPROVAL_STATUSES.includes(order.status || "Ingediend")) {
            order.status = "Preflight Goedgekeurd";
            order.history.push({ date: now, status: "Preflight Goedgekeurd", note: "Uw bestand is gecontroleerd en klaar om te printen." });
          }
        }
      }

      if (helpRequest) {
        const hr = helpRequest as any;
        const now = new Date().toISOString();
        const list: any[] = Array.isArray((order as any).helpRequests) ? [...(order as any).helpRequests] : [];
        const addNote = (text: string) => order.history.push({ date: now, status: order.status || "Ingediend", note: text, internal: true });
        if (hr.action === "create") {
          const item = { id: crypto.randomBytes(8).toString("hex"), from: actor, to: String(hr.to).trim(), message: String(hr.message).trim(), status: "open", createdAt: now };
          list.push(item);
          addNote(`Hulp gevraagd aan ${item.to}: ${item.message}`);
        } else {
          const item = list.find((entry) => entry.id === hr.id);
          if (item) {
            const reply = typeof hr.reply === "string" && hr.reply.trim() ? ` (${hr.reply.trim()})` : "";
            if (hr.action === "accepted") { item.status = "accepted"; item.respondedAt = now; item.reply = hr.reply?.trim() || undefined; addNote(`${item.to} heeft de hulpvraag van ${item.from} geaccepteerd: ${item.message}${reply}`); }
            if (hr.action === "declined") { item.status = "declined"; item.respondedAt = now; item.reply = hr.reply?.trim() || undefined; addNote(`${item.to} kan niet helpen met: ${item.message}${reply}`); }
            if (hr.action === "done") { item.status = "done"; item.doneAt = now; addNote(`Hulpvraag afgerond (${item.to}): ${item.message}`); }
            if (hr.action === "cancel") { item.status = "cancelled"; item.respondedAt = now; addNote(`Hulpvraag aan ${item.to} ingetrokken: ${item.message}`); }
          }
        }
        (order as any).helpRequests = list.slice(-50);
      }

      if (assignedStaff !== undefined) {
        order.assignedStaff = assignedStaff;
        order.history.push({
          date: new Date().toISOString(),
          status: status || order.status || "Toegewezen",
          note: assignedStaff
            ? `Order toegewezen aan medewerker: ${assignedStaff}.`
            : "Toewijzing van order ingetrokken.",
          internal: true
        });
      }
      if (checklistOk && !(order as any).finishChecklist) {
        (order as any).finishChecklist = { ...Object.fromEntries(FINISH_CHECKLIST.map((item) => [item.key, true])), by: actor, at: new Date().toISOString() };
        order.history.push({ date: new Date().toISOString(), status: order.status || "Ingediend", note: `Afrondchecklist afgevinkt: ${FINISH_CHECKLIST.map((item) => item.label.toLowerCase()).join(", ")}.`, internal: true });
      }

      if (reprint !== undefined) {
        const r = reprint as any;
        const entry = {
          id: crypto.randomBytes(8).toString("hex"),
          kind: r.kind,
          cause: r.cause,
          description: r.description.trim(),
          ...(Number.isInteger(r.quantity) ? { quantity: r.quantity } : {}),
          ...(typeof r.cost === "number" ? { cost: Math.round(r.cost * 100) / 100 } : {}),
          by: actor,
          at: new Date().toISOString(),
        };
        (order as any).reprints = [...(Array.isArray((order as any).reprints) ? (order as any).reprints : []), entry].slice(-50);
        order.history.push({ date: entry.at, status: order.status || "Ingediend", note: `${entry.kind === "herdruk" ? "Herdruk" : "Klacht"} geregistreerd (oorzaak: ${entry.cause.toLowerCase()}): ${entry.description}`, internal: true });
      }
      if (reprintRemove !== undefined) {
        const list: any[] = Array.isArray((order as any).reprints) ? (order as any).reprints : [];
        const target = list.find((item) => item.id === reprintRemove);
        if (target) {
          (order as any).reprints = list.filter((item) => item.id !== reprintRemove);
          order.history.push({ date: new Date().toISOString(), status: order.status || "Ingediend", note: `Registratie verwijderd: ${target.kind} (${target.cause}).`, internal: true });
        }
      }

      // Wie deed het? Alleen zichtbaar in de backoffice, nooit voor de klant.
      for (let index = historyStart; index < order.history.length; index += 1) (order.history[index] as any).by = actor;
    });

    if (!updated) {
      return res.status(404).json({ error: "Order not found." });
    }
    const changes = auditDiff(current, updated);
    if (changes.length) await audit(actor, edit !== undefined ? "Bon aangepast" : payment !== undefined ? "Betaling gewijzigd" : "Opdracht gewijzigd", updated.id, { ...orderRef(updated), changes });
    if (reprint !== undefined) await audit(actor, "Herdruk/klacht geregistreerd", updated.id, { ...orderRef(updated), ...reprint });
    if (reprintRemove !== undefined) await audit(actor, "Herdruk/klacht verwijderd", updated.id, { ...orderRef(updated), id: reprintRemove });
    if (moveToBranch !== undefined || sharedWith !== undefined) await audit(actor, "Filiaal/delen gewijzigd", updated.id, { ...orderRef(updated), ...(moveToBranch !== undefined ? { moveToBranch } : {}), ...(sharedWith !== undefined ? { sharedWith } : {}) });
    return res.json({ success: true, order: serializeAdminOrder(updated) });
  }));

  // Concept-uploads: tijdens het maken van een opdrachtbon scant de klant een QR-code en stuurt het
  // bestand vanaf de telefoon naar de balie, nog voordat de bon is opgeslagen. Blijft 8 uur bewaard.
  const DRAFT_TTL_MS = 8 * 60 * 60 * 1000;
  const DRAFT_TOKEN = /^[a-f0-9]{48}$/;

  async function readDraft(token: string) {
    if (!DRAFT_TOKEN.test(token)) return null;
    const raw = await storage.getMeta(`draft:${token}`);
    if (!raw) return null;
    try {
      const draft = JSON.parse(raw);
      if (typeof draft?.createdAt !== "number" || Date.now() - draft.createdAt > DRAFT_TTL_MS) {
        await storage.setMeta(`draft:${token}`, "");
        return null;
      }
      return draft;
    } catch {
      return null;
    }
  }

  app.post("/api/ticket-drafts", rateLimit(30), asyncRoute(async (req, res) => {
    const clean = (value: unknown, max: number) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max) : "");
    const size = (value: unknown) => {
      const number = Number(value);
      return Number.isFinite(number) && number > 0 && number < 100000 ? number : null;
    };
    const token = crypto.randomBytes(24).toString("hex");
    const draft = {
      createdAt: Date.now(),
      description: clean(req.body?.description, 200),
      widthMm: size(req.body?.widthMm),
      heightMm: size(req.body?.heightMm)
    };
    await storage.setMeta(`draft:${token}`, JSON.stringify(draft));
    return res.json({ token, expiresAt: draft.createdAt + DRAFT_TTL_MS });
  }));

  app.get("/api/public/ticket-drafts/:token", asyncRoute(async (req, res) => {
    const draft = await readDraft(req.params.token);
    if (!draft) return res.status(404).json({ error: "Deze uploadlink is verlopen of bestaat niet." });
    res.setHeader("Cache-Control", "no-store");
    return res.json({
      description: draft.description,
      widthMm: draft.widthMm,
      heightMm: draft.heightMm,
      expiresAt: draft.createdAt + DRAFT_TTL_MS,
      file: draft.file ? { fileName: draft.file.fileName, fileType: draft.file.fileType, size: draft.file.size, uploadedAt: draft.file.uploadedAt } : null
    });
  }));

  app.post("/api/public/ticket-drafts/:token/file", rateLimit(10), asyncRoute(async (req, res) => {
    const draft = await readDraft(req.params.token);
    if (!draft) return res.status(404).json({ error: "Deze uploadlink is verlopen of bestaat niet." });
    const file = validateCustomerFile(req.body?.file);
    if (!file) return res.status(400).json({ error: "Upload een geldig PDF-, PNG- of JPG-bestand van maximaal 20 MB." });
    draft.file = { ...file, uploadedAt: new Date().toISOString() };
    await storage.setMeta(`draft:${req.params.token}`, JSON.stringify(draft));
    return res.json({ success: true });
  }));

  app.get("/api/public/ticket-drafts/:token/file", asyncRoute(async (req, res) => {
    const draft = await readDraft(req.params.token);
    if (!draft?.file) return res.status(404).json({ error: "Nog geen bestand ontvangen." });
    const match = /^data:[^;]+;base64,(.+)$/.exec(draft.file.dataUrl);
    if (!match) return res.status(404).json({ error: "Bestand niet beschikbaar." });
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", draft.file.fileType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-File-Name", encodeURIComponent(draft.file.fileName));
    return res.send(Buffer.from(match[1], "base64"));
  }));

  app.delete("/api/public/ticket-drafts/:token/file", rateLimit(30), asyncRoute(async (req, res) => {
    const draft = await readDraft(req.params.token);
    if (!draft) return res.status(404).json({ error: "Deze uploadlink is verlopen of bestaat niet." });
    delete draft.file;
    await storage.setMeta(`draft:${req.params.token}`, JSON.stringify(draft));
    return res.json({ success: true });
  }));

  // Ruimer: bij een T-shirt worden meerdere bestanden (opdrukken + proefbeelden) na elkaar bij één regel gezet.
  app.post("/api/public/orders/:uploadToken/product-files", rateLimit(60), asyncRoute(async (req, res) => {
    const uploadToken = req.params.uploadToken;
    if (!/^[a-f0-9]{48}$/.test(uploadToken)) {
      return res.status(404).json({ error: "Product upload link not found." });
    }

    const file = validateCustomerFile(req.body?.file);
    // Bij het maken van de opdrachtbon wordt het origineel bewaard en eventueel ook de op maat gezette versie (pre-press check).
    const processed = req.body?.processed ? validateCustomerFile(req.body.processed) : null;
    if (req.body?.processed && (!processed || processed.fileType !== "application/pdf")) {
      return res.status(400).json({ error: "Het op maat gezette bestand is ongeldig." });
    }
    const prepressNote = cleanNote(req.body?.prepressNote);
    const prepressBleed = cleanBleed(req.body?.prepressBleedMm);
    const existing = await storage.findOrderByUploadToken(uploadToken);
    if (!existing || !findProductUpload(existing, uploadToken)) {
      return res.status(404).json({ error: "Product upload link not found." });
    }
    if (!file) {
      return res.status(400).json({ error: "Upload een geldig PDF-, PNG- of JPG-bestand van maximaal 20 MB." });
    }

    let productUpload: any;
    let limitReached = false;
    const updated = await storage.updateOrder(existing.id, (order) => {
      productUpload = findProductUpload(order, uploadToken);
      if (!productUpload) return false;

      const customerFiles = Array.isArray(order.customerFiles) ? order.customerFiles : [];
      if (customerFiles.filter((item: any) => item.productLineId === productUpload.id).length >= 20) {
        limitReached = true;
        return false;
      }

      const fileId = crypto.randomBytes(12).toString("hex");
      const processedId = processed ? crypto.randomBytes(12).toString("hex") : "";
      const uploadedAt = new Date().toISOString();
      order.customerFiles = [...customerFiles, {
        id: fileId,
        fileName: file.fileName,
        fileType: file.fileType,
        size: file.size,
        side: "product",
        productLineId: productUpload.id,
        productName: productUpload.description,
        productQuantity: productUpload.quantity,
        uploadedAt,
        ...(processed || prepressNote ? { prepress: { ok: !/aandachtspunten/i.test(prepressNote), note: prepressNote, bleedMm: prepressBleed, by: "Bij het maken van de bon", at: uploadedAt, ...(processed ? { processedId } : { useOriginal: true }) } } : {})
      }];
      if (processed) {
        (order as any).extraFiles = [...(Array.isArray((order as any).extraFiles) ? (order as any).extraFiles : []), { id: processedId, fileName: processed.fileName, fileType: processed.fileType, size: processed.size, label: "Pre-press: op maat gezet", by: "Bij het maken van de bon", uploadedAt, prepressOf: fileId }];
      }
      order.status = "Bestanden Ontvangen";
      order.history = Array.isArray(order.history) ? order.history : [];
      order.history.push({
        date: uploadedAt,
        status: "Bestanden Ontvangen",
        note: `Klant heeft ${file.fileName} aangeleverd voor ${productUpload.description} (${productUpload.quantity} stuks).`
      });

      const newFile: NewFile = { id: fileId, fileName: file.fileName, fileType: file.fileType, dataUrl: file.dataUrl };
      const addFiles: NewFile[] = [newFile];
      if (processed) addFiles.push({ id: processedId, fileName: processed.fileName, fileType: processed.fileType, dataUrl: processed.dataUrl });
      return { addFiles };
    });

    if (limitReached) {
      return res.status(400).json({ error: "Voor dit product zijn al 20 bestanden ontvangen." });
    }
    if (!updated || !productUpload) {
      return res.status(404).json({ error: "Product upload link not found." });
    }
    return res.json({
      success: true,
      order: serializePublicOrder(updated, productUpload)
    });
  }));

  app.post("/api/public/orders/:trackingToken/update-file", rateLimit(10), asyncRoute(async (req, res) => {
    const { side, imageSrcUrl, fileName, dpi, pixelWidth, pixelHeight } = req.body || {};
    if (!/^[a-f0-9]{48}$/.test(req.params.trackingToken)) {
      return res.status(404).json({ error: "Order not found." });
    }
    const existing = await storage.findOrderByTrackingToken(req.params.trackingToken);
    if (!existing) {
      return res.status(404).json({ error: "Order not found." });
    }

    if (!isValidInlineImage(imageSrcUrl) || typeof imageSrcUrl !== "string" || !fileName || typeof fileName !== "string" || fileName.length > 255 || !["front", "back"].includes(side) || !Number.isInteger(pixelWidth) || pixelWidth < 1 || pixelWidth > 30000 || !Number.isInteger(pixelHeight) || pixelHeight < 1 || pixelHeight > 30000 || typeof dpi !== "number" || !Number.isFinite(dpi) || dpi < 1 || dpi > 10000) {
      return res.status(400).json({ error: "Invalid file payload." });
    }

    const sourceFile = req.body?.sourceFile === undefined ? null : validateCustomerFile(req.body.sourceFile);
    if (req.body?.sourceFile !== undefined && !sourceFile) {
      return res.status(400).json({ error: "The original file is invalid or exceeds the 20 MB limit." });
    }

    const updated = await storage.updateOrder(existing.id, (order) => {
      if (side === "front") {
        order.imageSrcUrl = imageSrcUrl;
        order.frontFileName = fileName;
        order.frontComputedDpi = dpi;
        order.frontPixelWidth = pixelWidth;
        order.frontPixelHeight = pixelHeight;
      } else {
        order.backImageSrcUrl = imageSrcUrl;
        order.backFileName = fileName;
        order.backComputedDpi = dpi;
        order.backPixelWidth = pixelWidth;
        order.backPixelHeight = pixelHeight;
      }

      const changes: { addFiles: NewFile[]; removeFileIds: string[] } = { addFiles: [], removeFileIds: [] };
      if (sourceFile) {
        const customerFiles = Array.isArray(order.customerFiles) ? order.customerFiles : [];
        const fileId = crypto.randomBytes(12).toString("hex");
        changes.removeFileIds = customerFiles.filter((file: any) => file.side === side).map((file: any) => file.id);
        changes.addFiles = [{ id: fileId, fileName: sourceFile.fileName, fileType: sourceFile.fileType, dataUrl: sourceFile.dataUrl }];
        order.customerFiles = [
          ...customerFiles.filter((file: any) => file.side !== side),
          {
            id: fileId,
            fileName: sourceFile.fileName,
            fileType: sourceFile.fileType,
            size: sourceFile.size,
            side,
            uploadedAt: new Date().toISOString()
          }
        ];
      }

      order.status = "Bestanden Gewijzigd";
      order.history = Array.isArray(order.history) ? order.history : [];
      order.history.push({
        date: new Date().toISOString(),
        status: "Bestanden Gewijzigd",
        note: `Klant heeft nieuwe bestanden geüpload voor de ${side === "front" ? "Voorkant (A-zijde)" : "Achterkant (B-zijde)"} (${fileName}).`
      });
      return changes;
    });

    if (!updated) {
      return res.status(404).json({ error: "Order not found." });
    }
    return res.json({ success: true, order: serializePublicOrder(updated) });
  }));

  app.delete("/api/orders/:id", requireAdmin, asyncRoute(async (req, res) => {
    const info = res.locals.session as SessionInfo;
    const order = await storage.getOrder(req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found." });
    await storage.deleteOrder(req.params.id, actorName(info));
    await audit(actorName(info), "Opdracht verwijderd (prullenbak)", order.id, orderRef(order));
    res.json({ success: true });
  }));

  /* ---------- Beheer: wijzigingslog, prullenbak, bestanden opruimen ---------- */

  const TRASH_DAYS = 30;

  app.get("/api/admin/audit", requireAdmin, asyncRoute(async (req, res) => {
    const orderId = typeof req.query.orderId === "string" ? req.query.orderId : undefined;
    const limit = Number(req.query.limit) || 300;
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ entries: await storage.listAudit({ limit, orderId }) });
  }));

  app.get("/api/admin/trash", requireAdmin, asyncRoute(async (_req, res) => {
    const orders = await storage.listDeletedOrders();
    res.json({
      days: TRASH_DAYS,
      orders: orders.map((order) => ({
        id: order.id, order_number: order.order_number || "", clientName: order.clientName || "", branch: order.branch || "",
        grand_total: Number(order.grand_total) || 0, createdAt: order.createdAt, deletedAt: order.deletedAt, deletedBy: order.deletedBy || "",
      })),
    });
  }));

  app.post("/api/admin/trash/:id/restore", requireAdmin, asyncRoute(async (req, res) => {
    const info = res.locals.session as SessionInfo;
    const restored = await storage.restoreOrder(req.params.id);
    if (!restored) return res.status(404).json({ error: "Deze opdracht staat niet (meer) in de prullenbak." });
    await storage.updateOrder(restored.id, (order) => {
      order.history = Array.isArray(order.history) ? order.history : [];
      order.history.push({ date: new Date().toISOString(), status: order.status || "Ingediend", note: "Opdracht teruggezet uit de prullenbak.", internal: true, by: actorName(info) } as any);
    });
    await audit(actorName(info), "Opdracht teruggezet uit prullenbak", restored.id, orderRef(restored));
    res.json({ success: true });
  }));

  // Bestanden van afgeronde opdrachten na X maanden verwijderen (AVG). De opdracht zelf blijft bestaan.
  const RETENTION_KEY = "file_retention";
  type RetentionSettings = { enabled: boolean; months: number; lastRun?: string; lastRemoved?: number };
  const readRetention = async (): Promise<RetentionSettings> => {
    try {
      const parsed = JSON.parse((await storage.getMeta(RETENTION_KEY)) || "{}");
      return { enabled: parsed.enabled === true, months: Number.isInteger(parsed.months) && parsed.months >= 1 && parsed.months <= 120 ? parsed.months : 6, lastRun: parsed.lastRun, lastRemoved: parsed.lastRemoved };
    } catch {
      return { enabled: false, months: 6 };
    }
  };

  const lastActivity = (order: Order) => {
    const dates = [order.createdAt, ...(Array.isArray(order.history) ? order.history.map((entry: any) => entry?.date) : [])].filter(Boolean).map((value) => new Date(value).getTime()).filter(Number.isFinite);
    return dates.length ? Math.max(...dates) : 0;
  };
  const storedFilesOf = (order: Order) => [...(Array.isArray(order.customerFiles) ? order.customerFiles : []), ...(Array.isArray(order.extraFiles) ? order.extraFiles : [])].filter((file: any) => file?.id);

  async function retentionCandidates(months: number) {
    const cutoff = new Date();
    cutoff.setMonth(cutoff.getMonth() - months);
    return (await storage.listOrders()).filter((order) =>
      order.status === "Verzonden"
      && lastActivity(order) < cutoff.getTime()
      && (storedFilesOf(order).length > 0 || order.imageSrcUrl || order.backImageSrcUrl));
  }

  async function purgeOrderFiles(order: Order, actor: string) {
    const files = storedFilesOf(order);
    const names = files.map((file: any) => String(file.fileName || "")).slice(0, 50);
    const count = files.length + (order.imageSrcUrl ? 1 : 0) + (order.backImageSrcUrl ? 1 : 0);
    await storage.updateOrder(order.id, (current) => {
      const ids = storedFilesOf(current).map((file: any) => String(file.id));
      current.customerFiles = [];
      current.extraFiles = [];
      current.tshirt_files = {};
      current.tshirt_proofs = {};
      delete current.imageSrcUrl;
      delete current.backImageSrcUrl;
      current.filesPurged = { at: new Date().toISOString(), count, names, by: actor };
      current.history = Array.isArray(current.history) ? current.history : [];
      current.history.push({ date: new Date().toISOString(), status: current.status || "Verzonden", note: `${count} bestand(en) verwijderd volgens de bewaartermijn.`, internal: true, by: actor } as any);
      return { removeFileIds: ids };
    });
    return count;
  }

  async function runRetention(actor: string) {
    const settings = await readRetention();
    const candidates = await retentionCandidates(settings.months);
    let removed = 0;
    for (const order of candidates) removed += await purgeOrderFiles(order, actor);
    await storage.setMeta(RETENTION_KEY, JSON.stringify({ ...settings, lastRun: new Date().toISOString(), lastRemoved: removed }));
    if (candidates.length) await audit(actor, "Bestanden opgeruimd (bewaartermijn)", undefined, { termijnMaanden: settings.months, opdrachten: candidates.length, bestanden: removed });
    return { orders: candidates.length, files: removed };
  }

  app.get("/api/admin/file-retention", requireAdmin, asyncRoute(async (_req, res) => {
    const settings = await readRetention();
    const candidates = await retentionCandidates(settings.months);
    res.json({
      ...settings,
      preview: candidates.slice(0, 200).map((order) => ({
        id: order.id, order_number: order.order_number || "", clientName: order.clientName || "", lastActivity: new Date(lastActivity(order)).toISOString(),
        files: storedFilesOf(order).length + (order.imageSrcUrl ? 1 : 0) + (order.backImageSrcUrl ? 1 : 0),
      })),
      total: candidates.length,
    });
  }));

  app.put("/api/admin/file-retention", requireAdmin, asyncRoute(async (req, res) => {
    const info = res.locals.session as SessionInfo;
    const enabled = req.body?.enabled;
    const months = req.body?.months;
    if (typeof enabled !== "boolean" || !Number.isInteger(months) || months < 1 || months > 120) {
      return res.status(400).json({ error: "Kies een bewaartermijn van 1 tot 120 maanden." });
    }
    const current = await readRetention();
    await storage.setMeta(RETENTION_KEY, JSON.stringify({ ...current, enabled, months }));
    await audit(actorName(info), "Bewaartermijn bestanden ingesteld", undefined, { automatisch: enabled ? "aan" : "uit", termijnMaanden: months });
    res.json({ success: true });
  }));

  app.post("/api/admin/file-retention/run", requireAdmin, asyncRoute(async (_req, res) => {
    const info = res.locals.session as SessionInfo;
    res.json({ success: true, ...(await runRetention(actorName(info))) });
  }));

  // Dagelijks onderhoud: prullenbak legen na 30 dagen en (als aangezet) oude bestanden opruimen.
  const housekeeping = async () => {
    try {
      const before = new Date(Date.now() - TRASH_DAYS * 24 * 60 * 60 * 1000);
      const purged = await storage.purgeDeletedOrders(before);
      if (purged) await audit("Systeem", "Prullenbak geleegd", undefined, { opdrachten: purged, ouderDanDagen: TRASH_DAYS });
      const settings = await readRetention();
      const lastRun = settings.lastRun ? new Date(settings.lastRun).getTime() : 0;
      if (settings.enabled && Date.now() - lastRun > 20 * 60 * 60 * 1000) await runRetention("Systeem");
    } catch (error) {
      console.error("[onderhoud] Mislukt:", (error as Error).message);
    }
  };
  setTimeout(housekeeping, 60 * 1000).unref();
  setInterval(housekeeping, 6 * 60 * 60 * 1000).unref();

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.get("/orders", async (req, res, next) => {
      try {
        const template = fs.readFileSync(path.join(process.cwd(), "index.html"), "utf-8");
        const html = await vite.transformIndexHtml(req.originalUrl, template);
        res.status(200).type("html").send(html);
      } catch (error) {
        next(error);
      }
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.use((req, res) => {
    res.status(404).json({ error: "Not found." });
  });

  app.use((error: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error(`[error] ${req.method} ${req.path}:`, error);
    if (res.headersSent) return;
    res.status(500).json({ error: "Er ging iets mis op de server. Probeer het opnieuw." });
  });

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[Full-Stack] Server booted successfully on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((error) => {
  console.error("[startup] Server kon niet starten:", error);
  process.exit(1);
});
