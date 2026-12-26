/**
 * Bestellingen uit de nieuwe webshop (repo fdprinting-webshop, lib/werkplek.ts).
 *
 * - De webshop stuurt een betaalde bestelling als JSON naar POST /api/integrations/webshop-orders.
 *   Komt er later een bestand bij, dan stuurt hij dezelfde bestelling opnieuw en wordt de bon bijgewerkt.
 * - Wijzigt het team de status van zo'n bon, dan gaat die terug naar de webshop, zodat de klant hem ziet.
 *
 * WEBSHOP_KEY (min. 24 tekens) is dezelfde sleutel als WERKPLEK_KEY bij de webshop; WEBSHOP_URL is het adres
 * van de webshop. Zonder die twee staat de koppeling uit.
 */
import type { Order, Storage } from "./storage";

export const WEBSHOP_KEY = process.env.WEBSHOP_KEY?.trim() || "";
const WEBSHOP_URL = (process.env.WEBSHOP_URL?.trim() || "").replace(/\/+$/, "");
export const webshopReady = () => WEBSHOP_KEY.length >= 24 && Boolean(WEBSHOP_URL);

export type WebshopFile = { url: string; fileName: string; warnings: string[]; line: number };
export type WebshopOrder = {
  ref: string; number: string; test: boolean; branch: string; paidAt: string | null; paymentMethod: string;
  total: number; vat: number; customer: { name: string; email: string; phone: string };
  readyOn: string; rush: boolean; adminUrl: string;
  products: Record<string, unknown>[];
  files: WebshopFile[];
  /** Artikelen zonder vast formaat: A4 ingevuld, team moet kijken. */
  unknownSizes: string[];
};

const text = (value: unknown, max: number) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");
const euros = (cents: unknown) => (Number.isInteger(cents) && (cents as number) >= 0 ? (cents as number) / 100 : null);
const day = (value: unknown) => (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : "");
const shortDay = (value: string) => value.split("-").reverse().slice(0, 2).join("-");

/** Alleen adressen van de eigen webshop. */
export function webshopUrl(value: unknown) {
  try {
    const url = new URL(String(value));
    return url.origin === new URL(WEBSHOP_URL).origin && !url.username && !url.password ? url.toString() : "";
  } catch {
    return "";
  }
}

/** Controleert het bericht van de webshop. null = niet bruikbaar. */
export function readWebshopOrder(body: any): WebshopOrder | null {
  if (!body || typeof body !== "object" || !Array.isArray(body.items) || !body.items.length || body.items.length > 100) return null;
  const total = euros(body.totalCents), vat = euros(body.vatCents);
  const ref = /^[a-f0-9]{32}$/.test(body.ref) ? body.ref : "", number = /^FD\d{1,12}$/.test(body.number) ? body.number : "";
  const name = text(body.customer?.name, 200);
  if (!ref || !number || total === null || vat === null || vat > total || !name) return null;
  const readyOn = day(body.readyOn);
  const products: Record<string, unknown>[] = [], files: WebshopFile[] = [], unknownSizes: string[] = [];
  for (const [line, item] of body.items.entries()) {
    const itemName = text(item?.name, 300), amount = euros(item?.totalCents), quantity = item?.quantity;
    if (!itemName || amount === null || !Number.isInteger(quantity) || quantity < 1 || quantity > 100000) return null;
    const options = (Array.isArray(item.options) ? item.options : []).map((option: unknown) => text(option, 200)).filter(Boolean);
    const itemReady = day(item.readyOn);
    if (itemReady && itemReady !== readyOn) options.push(`Klaar: ${shortDay(itemReady)}`);
    const sized = Number(item.width) > 0 && Number(item.height) > 0;
    if (!sized) unknownSizes.push(itemName);
    products.push({
      description: [itemName, options.join(", ")].filter(Boolean).join(" — ").slice(0, 2000),
      productId: "webshop", category: "Webshop",
      widthMm: sized ? Number(item.width) : 210, heightMm: sized ? Number(item.height) : 297,
      printSides: item.sides === 2 ? "double" : "single",
      quantity, unitPrice: Math.round((amount / quantity) * 100) / 100, vatIncluded: true, fixedTotal: amount,
      ...(text(item.sku, 100) ? { sku: text(item.sku, 100) } : {}),
      priceSource: `Webshop ${number}`,
    });
    for (const file of Array.isArray(item.files) ? item.files.slice(0, 10) : []) {
      const url = webshopUrl(file?.url);
      if (!url) return null;
      files.push({ url, fileName: text(file.name, 255) || "bestand", warnings: (Array.isArray(file.warnings) ? file.warnings : []).map((w: unknown) => text(w, 300)).filter(Boolean).slice(0, 10), line });
    }
  }
  return {
    ref, number, test: body.test !== false, branch: text(body.branch, 40), paidAt: text(body.paidAt, 40) || null, paymentMethod: text(body.paymentMethod, 60),
    total, vat, customer: { name, email: text(body.customer?.email, 320), phone: text(body.customer?.phone, 40) },
    readyOn, rush: body.rush === true, adminUrl: webshopUrl(body.adminUrl), products, files, unknownSizes,
  };
}

/** Laatste keer dat de status veranderde. */
export function statusAt(order: Order) {
  const history = Array.isArray(order.history) ? order.history : [];
  const last = [...history].reverse().find((entry: any) => entry?.status === order.status);
  return String(last?.date || order.createdAt);
}

async function sendStatus(order: any, status: string, at: string) {
  const body = JSON.stringify({ ref: order.webshopRef, number: order.webshopOrderNumber, status, at });
  // De webshop kan slapen of net opnieuw starten; daarna komt de status mee met het antwoord op de volgende bestelling.
  for (const wait of [0, 60, 300, 1800]) {
    await new Promise((resolve) => setTimeout(resolve, wait * 1000).unref());
    try {
      const response = await fetch(`${WEBSHOP_URL}/api/werkplek/status`, {
        method: "POST", headers: { "Content-Type": "application/json", "x-fdp-key": WEBSHOP_KEY }, body, redirect: "error", signal: AbortSignal.timeout(90000),
      });
      if (response.ok) return;
      console.warn(`[webshop] Status van ${order.webshopOrderNumber} niet aangenomen: ${response.status}`);
      if (response.status === 404 || response.status === 422) return;
    } catch (error) {
      console.warn(`[webshop] Status van ${order.webshopOrderNumber} niet verstuurd:`, (error as Error).message);
    }
  }
}

/** Zit om de opslag heen, zodat elke plek die een status wijzigt wordt meegenomen. Een fout houdt de bon nooit tegen. */
export function withWebshopStatus<S extends Storage>(storage: S): S {
  if (!webshopReady()) return storage;
  const updateOrder = storage.updateOrder.bind(storage);
  storage.updateOrder = (async (id: string, mutate: any) => {
    let before = "";
    const updated = await updateOrder(id, async (order: Order) => {
      before = String(order.status);
      return mutate(order);
    });
    if (updated && (updated as any).webshopRef && String(updated.status) !== before) void sendStatus(updated, String(updated.status), new Date().toISOString());
    return updated;
  }) as S["updateOrder"];
  return storage;
}
