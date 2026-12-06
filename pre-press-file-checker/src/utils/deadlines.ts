/**
 * Deadlines en urgentie van opdrachten: kleur op de kaart, tegels bovenaan en sorteervolgorde.
 * Werkdagen = maandag t/m vrijdag.
 */
import { currentStepIndex, isOffsetOrder, statusSteps, type AnyOrder } from './statuses';

/** Offset duurt 3-5 werkdagen; we rekenen met het slechtste geval. */
export const OFFSET_WORKDAYS = 5;
/** Ultraspoed: voor 12:00 besteld = vandaag klaar. */
export const RUSH_CUTOFF_HOUR = 12;

export type UrgencyLevel = 'rush' | 'offset' | 'late' | 'today' | 'soon' | 'ok' | 'none' | 'ready' | 'done';

export interface Urgency {
  level: UrgencyLevel;
  /** Korte, duidelijke tekst op de kaart. */
  label: string;
  /** Extra regel, bijvoorbeeld "uiterlijk bestellen: ma 8 dec". */
  detail?: string;
}

const DAY = 24 * 60 * 60 * 1000;

export function startOfDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function parseDay(value: unknown): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
}

export function toIsoDay(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

const isWeekend = (date: Date) => date.getDay() === 0 || date.getDay() === 6;

/** Tel (of trek af) een aantal werkdagen. */
export function addWorkdays(date: Date, amount: number) {
  const result = startOfDay(date);
  const step = amount < 0 ? -1 : 1;
  let left = Math.abs(amount);
  while (left > 0) {
    result.setDate(result.getDate() + step);
    if (!isWeekend(result)) left -= 1;
  }
  return result;
}

/** Aantal werkdagen van vandaag tot de datum (0 = vandaag, negatief = verleden). */
export function workdaysUntil(target: Date, now = new Date()) {
  const from = startOfDay(now);
  const to = startOfDay(target);
  if (to.getTime() === from.getTime()) return 0;
  const step = to > from ? 1 : -1;
  let count = 0;
  const cursor = new Date(from);
  while (cursor.getTime() !== to.getTime()) {
    cursor.setDate(cursor.getDate() + step);
    if (!isWeekend(cursor)) count += step;
  }
  // Een leverdatum in het weekend die nog komt, telt minstens als "morgen".
  if (step > 0 && count === 0) count = 1;
  return count;
}

export const shortDate = (date: Date) => date.toLocaleDateString('nl-NL', { weekday: 'short', day: 'numeric', month: 'short' });

/** Uiterlijke besteldatum voor offsetwerk (leverdatum min 5 werkdagen). */
export function offsetOrderBy(order: AnyOrder) {
  const due = parseDay(order.delivery_date);
  return due ? addWorkdays(due, -OFFSET_WORKDAYS) : null;
}

/** Is het offsetwerk al ingepland (stap "Offset ingepland" of verder)? */
export function offsetPlanned(order: AnyOrder) {
  const steps = statusSteps(order);
  const planned = steps.findIndex((step: { code: string }) => step.code === 'Offset Ingepland');
  return planned >= 0 && currentStepIndex(order) >= planned;
}

/** Sinds wanneer ligt de opdracht klaar (laatste keer op "Klaar voor Afhalen" gezet). */
export function readySince(order: AnyOrder): Date | null {
  const history = Array.isArray(order.history) ? order.history : [];
  const entry = [...history].reverse().find((item: any) => item?.status === 'Klaar voor Afhalen' && !item.internal);
  return entry?.date ? new Date(entry.date) : null;
}

export function orderUrgency(order: AnyOrder, now = new Date()): Urgency {
  const status = order.status || 'Ingediend';
  if (status === 'Verzonden') return { level: 'done', label: 'Afgerond' };
  if (status === 'Klaar voor Afhalen') {
    const since = readySince(order);
    const days = since ? Math.floor((startOfDay(now).getTime() - startOfDay(since).getTime()) / DAY) : 0;
    const what = order.delivery_method === 'Bezorgen' ? 'Klaar voor verzending' : 'Ligt klaar';
    return { level: 'ready', label: days >= 1 ? `${what} · al ${days} ${days === 1 ? 'dag' : 'dagen'}` : `${what} · sinds vandaag` };
  }

  const due = parseDay(order.delivery_date);
  const dueText = due ? shortDate(due) : '';

  if (order.rush) {
    const created = order.createdAt ? startOfDay(new Date(order.createdAt)) : startOfDay(now);
    const overdue = created.getTime() < startOfDay(now).getTime() && (!due || due < startOfDay(now));
    return {
      level: overdue ? 'late' : 'rush',
      label: overdue ? '⚡ Ultraspoed · te laat' : `⚡ Ultraspoed${order.ready_time ? ` · klaar om ${order.ready_time}` : ' · vandaag klaar'}`,
      detail: overdue ? 'Had al klaar moeten zijn' : undefined,
    };
  }

  if (isOffsetOrder(order) && !offsetPlanned(order)) {
    const orderBy = offsetOrderBy(order);
    const left = orderBy ? workdaysUntil(orderBy, now) : null;
    return {
      level: 'offset',
      label: 'Offset · nu controleren & inplannen',
      detail: orderBy
        ? left !== null && left < 0
          ? `Inplannen was uiterlijk ${shortDate(orderBy)}: levering ${dueText} komt in gevaar`
          : `Uiterlijk inplannen: ${shortDate(orderBy)} (levering ${dueText})`
        : 'Geen leverdatum: vraag de klant wanneer het klaar moet zijn',
    };
  }

  if (!due) return { level: 'none', label: 'Geen leverdatum' };
  const left = workdaysUntil(due, now);
  if (due < startOfDay(now)) {
    const late = Math.round((startOfDay(now).getTime() - due.getTime()) / DAY);
    return { level: 'late', label: `Te laat · ${late} ${late === 1 ? 'dag' : 'dagen'}`, detail: `Leverdatum was ${dueText}` };
  }
  if (left === 0) return { level: 'today', label: 'Vandaag klaar', detail: dueText };
  if (left === 1) return { level: 'soon', label: 'Morgen klaar', detail: dueText };
  if (left === 2) return { level: 'soon', label: 'Overmorgen klaar', detail: dueText };
  return { level: 'ok', label: `Klaar op ${dueText}`, detail: `nog ${left} werkdagen` };
}

/** Lager = belangrijker, voor de sorteervolgorde. */
export const URGENCY_RANK: Record<UrgencyLevel, number> = { rush: 0, late: 1, offset: 2, today: 3, soon: 4, ok: 5, none: 6, ready: 7, done: 9 };

/** Kleuren per niveau: kaartrand + achtergrond + label. Altijd met tekst erbij, niet alleen kleur. */
export const URGENCY_STYLE: Record<UrgencyLevel, { card: string; pill: string }> = {
  rush: { card: 'border-l-[12px] border-l-fuchsia-600 bg-fuchsia-50/60', pill: 'bg-fuchsia-600 text-white' },
  late: { card: 'border-l-[12px] border-l-red-600 bg-red-50/70', pill: 'bg-red-600 text-white' },
  offset: { card: 'border-l-[12px] border-l-red-600 bg-red-50/70', pill: 'bg-red-600 text-white' },
  today: { card: 'border-l-[12px] border-l-orange-500 bg-orange-50/70', pill: 'bg-orange-500 text-white' },
  soon: { card: 'border-l-[12px] border-l-yellow-400 bg-yellow-50/70', pill: 'bg-yellow-300 text-yellow-950' },
  ok: { card: 'border-l-[12px] border-l-emerald-500 bg-white', pill: 'bg-emerald-100 text-emerald-900' },
  none: { card: 'border-l-[12px] border-l-slate-300 bg-white', pill: 'bg-slate-100 text-slate-700' },
  ready: { card: 'border-l-[12px] border-l-sky-500 bg-sky-50/60', pill: 'bg-sky-600 text-white' },
  done: { card: 'border-l-[12px] border-l-slate-200 bg-slate-50', pill: 'bg-slate-200 text-slate-700' },
};

/** Datumfilter. */
export type DatePreset = 'alle' | 'vandaag' | 'morgen' | 'week' | 'telaat' | 'periode';
export type DateField = 'levering' | 'besteld';

export function matchesDateFilter(order: AnyOrder, field: DateField, preset: DatePreset, from: string, to: string, now = new Date()) {
  if (preset === 'alle') return true;
  const day = field === 'levering' ? parseDay(order.delivery_date) : order.createdAt ? startOfDay(new Date(order.createdAt)) : null;
  if (!day) return false;
  const today = startOfDay(now);
  if (preset === 'vandaag') return day.getTime() === today.getTime();
  if (preset === 'morgen') return day.getTime() === addWorkdays(today, 1).getTime() || day.getTime() === today.getTime() + DAY;
  if (preset === 'week') {
    const monday = new Date(today);
    monday.setDate(today.getDate() - ((today.getDay() + 6) % 7));
    const sunday = new Date(monday.getTime() + 6 * DAY);
    return day >= monday && day <= sunday;
  }
  if (preset === 'telaat') return field === 'levering' && day < today && (order.status || 'Ingediend') !== 'Verzonden';
  const fromDay = parseDay(from);
  const toDay = parseDay(to);
  if (fromDay && day < fromDay) return false;
  if (toDay && day > toDay) return false;
  return true;
}
