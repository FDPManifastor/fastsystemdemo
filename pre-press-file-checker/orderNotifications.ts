/**
 * Ordermeldingen voor FD Werkplaats.
 *
 * Bij elke nieuwe order en elke statuswijziging stuurt de server een kort bericht naar een
 * n8n-webhook (ORDER_WEBHOOK_URL). n8n stuurt het door naar Telegram (FDPcenterBot).
 *
 * - Werkt op opslagniveau: elke plek in de code die een order aanmaakt of een status wijzigt
 *   (werkplaats, klantenportaal, automatische pre-press-goedkeuring) wordt zo meegenomen.
 * - Een melding mag een order nooit tegenhouden: fouten worden alleen gelogd.
 * - Zonder ORDER_WEBHOOK_URL staat dit uit.
 */
import type { Order, Storage } from "./storage";
import { orderLines, statusLabel } from "./src/utils/statuses";

const WEBHOOK_URL = process.env.ORDER_WEBHOOK_URL?.trim() || "";
const WEBHOOK_SECRET = process.env.ORDER_WEBHOOK_SECRET?.trim() || "";

const esc = (value: unknown) =>
  String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const euro = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) ? "€ " + n.toFixed(2).replace(".", ",") : null;
};

function customerOf(order: Order) {
  return order.contact_person || order.clientName || "Onbekende klant";
}

function productOf(order: Order) {
  try {
    const lines = orderLines(order);
    if (lines.length) {
      const first = lines.slice(0, 3).map((l) => `${l.quantity}× ${l.description}`).join(", ");
      return lines.length > 3 ? `${first} (+${lines.length - 3})` : first;
    }
  } catch {
    /* geen regels: val terug op het gekozen product */
  }
  const name = order.selectedProductName || order.selectedProductId;
  return name ? `${order.clientQuantity ? order.clientQuantity + "× " : ""}${name}` : null;
}

function lastActor(order: Order) {
  const history = Array.isArray(order.history) ? order.history : [];
  const last = history[history.length - 1];
  return last && typeof last.by === "string" && last.by.trim() ? last.by.trim() : null;
}

function header(order: Order) {
  const nr = order.order_number ? ` (bon ${esc(order.order_number)})` : "";
  return `<b>${esc(order.id)}</b>${nr} · ${esc(order.branch || "Amsterdam")}`;
}

function newOrderText(order: Order) {
  const kind = order.order_type === "opdrachtbon" ? "opdrachtbon (balie)" : order.tshirt_json ? "T-shirtbestelling (portaal)" : "bestelling (klantenportaal)";
  const lines = [
    `${order.rush ? "🚨 <b>ULTRASPOED</b> " : ""}🆕 <b>Nieuwe order</b>: ${kind}`,
    header(order),
    `Klant: ${esc(customerOf(order))}`,
  ];
  const product = productOf(order);
  if (product) lines.push(`Product: ${esc(product)}`);
  const total = euro(order.grand_total);
  if (total) lines.push(`Totaal: ${total}${order.payment_status ? ` · ${esc(order.payment_status)}` : ""}`);
  if (order.delivery_date) lines.push(`Gewenst klaar: ${esc(order.delivery_date)}${order.ready_time ? " " + esc(order.ready_time) : ""}`);
  if (order.assisted_by) lines.push(`Geholpen door: ${esc(order.assisted_by)}`);
  return lines.join("\n");
}

function statusText(order: Order, from: string, to: string) {
  const lines = [
    `🔄 <b>Status gewijzigd</b>: ${esc(statusLabel(from, order))} → <b>${esc(statusLabel(to, order))}</b>`,
    header(order),
    `Klant: ${esc(customerOf(order))}`,
  ];
  const actor = lastActor(order);
  if (actor) lines.push(`Door: ${esc(actor)}`);
  return lines.join("\n");
}

async function send(payload: Record<string, unknown>) {
  if (!WEBHOOK_URL) return;
  try {
    const response = await fetch(WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(WEBHOOK_SECRET ? { "x-fdp-key": WEBHOOK_SECRET } : {}) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) console.warn(`[melding] n8n antwoordde ${response.status}`);
  } catch (error) {
    console.warn("[melding] Kon melding niet versturen:", (error as Error).message);
  }
}

export function notifyNewOrder(order: Order) {
  void send({ event: "new_order", orderId: order.id, branch: order.branch, status: order.status, text: newOrderText(order) });
}

export function notifyStatusChange(order: Order, from: string, to: string) {
  void send({ event: "status_change", orderId: order.id, branch: order.branch, from, to, text: statusText(order, from, to) });
}

/** Zet meldingen om de opslag heen: nieuwe orders en statuswijzigingen worden automatisch gemeld. */
export function withOrderNotifications<S extends Storage>(storage: S): S {
  if (!WEBHOOK_URL) {
    console.log("[melding] ORDER_WEBHOOK_URL niet ingesteld: ordermeldingen staan uit.");
    return storage;
  }
  const insertOrder = storage.insertOrder.bind(storage);
  const updateOrder = storage.updateOrder.bind(storage);

  storage.insertOrder = (async (order: Order, changes?: any) => {
    await insertOrder(order, changes);
    notifyNewOrder(order);
  }) as S["insertOrder"];

  storage.updateOrder = (async (id: string, mutate: any) => {
    let before: string | null = null;
    const updated = await updateOrder(id, async (order: Order) => {
      before = String(order.status || "Ingediend");
      return mutate(order);
    });
    if (updated && before !== null) {
      const after = String(updated.status || "Ingediend");
      if (after !== before) notifyStatusChange(updated, before, after);
    }
    return updated;
  }) as S["updateOrder"];

  return storage;
}
