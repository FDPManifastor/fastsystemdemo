/**
 * Productie: afrondchecklist en herdruk/klacht-registratie. Wordt door de server én de app gebruikt.
 */

/** Wat afgevinkt moet zijn voordat een opdracht naar "Klaar voor afhalen" of "Afgerond" gaat. */
export const FINISH_CHECKLIST = [
  { key: 'counted', label: 'Aantal geteld' },
  { key: 'finished', label: 'Gesneden en afgewerkt' },
  { key: 'packed', label: 'Verpakt' },
] as const;

export type FinishChecklistKey = (typeof FINISH_CHECKLIST)[number]['key'];

/** Statussen waarvoor de afrondchecklist nodig is. */
export const FINISH_STATUSES = ['Klaar voor Afhalen', 'Verzonden'];

export const REPRINT_CAUSES = ['Klantbestand', 'Medewerker', 'Machine', 'Materiaal', 'Leverancier', 'Anders'];

export type ReprintKind = 'herdruk' | 'klacht';

export interface ReprintEntry {
  id: string;
  kind: ReprintKind;
  cause: string;
  description: string;
  quantity?: number;
  cost?: number;
  by?: string;
  at: string;
}

export const reprintsOf = (order: Record<string, any>): ReprintEntry[] => (Array.isArray(order.reprints) ? order.reprints : []);

/** Heeft deze opdracht de checklist nodig voordat hij naar `status` mag? */
export const needsFinishChecklist = (order: Record<string, any>, status: string) =>
  FINISH_STATUSES.includes(status) && status !== (order.status || 'Ingediend') && !order.finishChecklist;

/** Adres achter de QR-code op de werkbon: opent de opdracht op een telefoon (ingelogd). */
export const scanUrl = (orderId: string, origin = window.location.origin) => `${origin}/scan/${encodeURIComponent(orderId)}`;
