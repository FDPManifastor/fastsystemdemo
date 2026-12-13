/**
 * Statussen in printshoptaal.
 *
 * De opgeslagen statuscodes (zoals "Preflight Goedgekeurd") blijven hetzelfde, zodat bestaande
 * opdrachten niets kwijtraken. Overal waar een status getoond wordt, gebruiken we de namen hieronder.
 * Dit bestand wordt door de server én de app gebruikt.
 */

export type AnyOrder = Record<string, any>;

export interface StatusInfo {
  /** Naam voor het personeel. */
  label: string;
  /** Korte naam voor de klant (statuspagina). */
  customerLabel: string;
  /** Standaardzin die de klant ziet bij deze status. */
  customerText: string;
}

export const STATUS_INFO: Record<string, StatusInfo> = {
  Ingediend: { label: 'Nieuw', customerLabel: 'Ontvangen', customerText: 'We hebben uw opdracht ontvangen.' },
  'Bestanden Ontvangen': { label: 'Nieuw', customerLabel: 'Ontvangen', customerText: 'We hebben uw opdracht en bestanden ontvangen.' },
  'In Controle': { label: 'Check', customerLabel: 'In controle', customerText: 'We controleren uw bestanden.' },
  'Actie Vereist': { label: 'Wacht op klant', customerLabel: 'Actie nodig', customerText: 'We hebben iets van u nodig. Bekijk het bericht hieronder of neem contact met ons op.' },
  'Preflight Goedgekeurd': { label: 'In productie', customerLabel: 'In productie', customerText: 'Uw bestanden zijn goedgekeurd. Uw opdracht is in productie.' },
  'Offset Ingepland': { label: 'In productie', customerLabel: 'In productie', customerText: 'Uw drukwerk is ingepland voor productie.' },
  'In Druk': { label: 'In productie', customerLabel: 'In productie', customerText: 'Uw opdracht is in productie.' },
  Afwerking: { label: 'In productie', customerLabel: 'In productie', customerText: 'Uw drukwerk wordt afgewerkt.' },
  'Klaar voor Afhalen': { label: 'Klaar voor afhalen', customerLabel: 'Klaar', customerText: 'Uw opdracht ligt klaar om af te halen.' },
  Verzonden: { label: 'Afgerond', customerLabel: 'Afgerond', customerText: 'Uw opdracht is afgerond. Bedankt!' },
};

export const KNOWN_STATUSES = Object.keys(STATUS_INFO);

const isDelivery = (order?: AnyOrder) => order?.delivery_method === 'Bezorgen';

export function statusLabel(status?: string, order?: AnyOrder) {
  const code = status || 'Ingediend';
  if (code === 'Klaar voor Afhalen' && isDelivery(order)) return 'Klaar voor verzending';
  return STATUS_INFO[code]?.label || code;
}

export function customerStatusLabel(status?: string) {
  const code = status || 'Ingediend';
  return STATUS_INFO[code]?.customerLabel || code;
}

export function customerStatusText(status?: string, order?: AnyOrder) {
  const code = status || 'Ingediend';
  if (code === 'Klaar voor Afhalen' && isDelivery(order)) return 'Uw opdracht is klaar en wordt bezorgd.';
  return STATUS_INFO[code]?.customerText || `Status: ${code}.`;
}

/** Productlijst van een opdracht (opdrachtbon of webbestelling) als korte tekst. */
export function orderLines(order: AnyOrder): Array<{ quantity: number; description: string }> {
  if (order.order_type === 'opdrachtbon') {
    try {
      const parsed = JSON.parse(order.products_json || '[]');
      if (Array.isArray(parsed) && parsed.length) return parsed.map((line: any) => ({ quantity: Number(line.quantity) || 1, description: String(line.description || '') }));
    } catch { /* onleesbaar: val terug op het hoofdproduct */ }
  }
  return [{ quantity: Number(order.clientQuantity) || 1, description: String(order.selectedProductName || order.selectedProductCategory || '') }];
}

/** Offsetwerk: herkend aan "offset" in de productnaam, of handmatig aangezet op de opdracht. */
export function isOffsetOrder(order: AnyOrder) {
  if (typeof order.offset === 'boolean') return order.offset;
  if (order.status === 'Offset Ingepland') return true;
  return orderLines(order).some((line) => /offset/i.test(line.description));
}

/**
 * Alles tussen "Check" en "Klaar" is voor het personeel één stap: In productie.
 * Nieuwe opdrachten krijgen de code "In Druk"; de andere codes komen alleen nog voor bij oudere opdrachten.
 */
export const PRODUCTION_CODE = 'In Druk';
export const PRODUCTION_STATUSES = ['Preflight Goedgekeurd', 'Offset Ingepland', 'In Druk', 'Afwerking'];

/** De vijf stappen van de statusbalk: Nieuw, Check, In productie, Klaar, Afgerond. */
export function statusSteps(order: AnyOrder): Array<{ code: string; label: string }> {
  return [
    { code: 'Ingediend', label: 'Nieuw' },
    { code: 'In Controle', label: 'Check' },
    { code: PRODUCTION_CODE, label: 'In productie' },
    { code: 'Klaar voor Afhalen', label: isDelivery(order) ? 'Klaar (verzenden)' : 'Klaar' },
    { code: 'Verzonden', label: 'Afgerond' },
  ];
}

/** Op welke stap staat de opdracht (index in statusSteps). "Wacht op klant" telt als de check-stap. */
export function currentStepIndex(order: AnyOrder) {
  const steps = statusSteps(order);
  const code = order.status || 'Ingediend';
  const mapped = code === 'Bestanden Ontvangen' ? 'Ingediend' : code === 'Actie Vereist' ? 'In Controle' : PRODUCTION_STATUSES.includes(code) ? PRODUCTION_CODE : code;
  const index = steps.findIndex((step) => step.code === mapped);
  return index < 0 ? 0 : index;
}

/** Is het offsetwerk al ingepland? Ja zodra er een productienummer of verwachte datum is, of de opdracht verder is dan de check. */
export function offsetPlanned(order: AnyOrder) {
  const code = order.status || 'Ingediend';
  if (order.production?.ref || order.production?.expected) return true;
  return ['Offset Ingepland', 'In Druk', 'Afwerking', 'Klaar voor Afhalen', 'Verzonden'].includes(code);
}
