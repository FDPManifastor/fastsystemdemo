import { useMemo, useState } from 'react';
import { groupCustomers, isCancelled, orderAmount, orderOwed } from '../utils/customers';
import { reprintsOf } from '../utils/production';
import { orderLines, statusLabel } from '../utils/statuses';

type AnyOrder = Record<string, any>;
type Period = 'today' | 'week' | 'month' | 'lastmonth' | 'year' | 'all';

interface ReportsPanelProps {
  orders: AnyOrder[];
  branches: string[];
}

const PERIODS: Array<{ key: Period; label: string }> = [
  { key: 'today', label: 'Vandaag' },
  { key: 'week', label: 'Deze week' },
  { key: 'month', label: 'Deze maand' },
  { key: 'lastmonth', label: 'Vorige maand' },
  { key: 'year', label: 'Dit jaar' },
  { key: 'all', label: 'Alles' },
];

const DONE = ['Klaar voor Afhalen', 'Verzonden'];
const euro = (value: number) => `€ ${value.toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (part: number, total: number) => (total ? `${Math.round((part / total) * 100)}%` : '–');
const day = (value?: string) => (value ? new Date(value).toLocaleDateString('nl-NL', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '');
const localDate = (value: string) => {
  const date = new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

function periodRange(period: Period, now = new Date()): [Date | null, Date | null] {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (period === 'today') return [start, null];
  if (period === 'week') {
    const monday = new Date(start);
    monday.setDate(start.getDate() - ((start.getDay() + 6) % 7));
    return [monday, null];
  }
  if (period === 'month') return [new Date(now.getFullYear(), now.getMonth(), 1), null];
  if (period === 'lastmonth') return [new Date(now.getFullYear(), now.getMonth() - 1, 1), new Date(now.getFullYear(), now.getMonth(), 1)];
  if (period === 'year') return [new Date(now.getFullYear(), 0, 1), null];
  return [null, null];
}

/** Eerste moment dat de opdracht klaar was (Klaar voor afhalen of Afgerond). */
export function finishedAt(order: AnyOrder): string | null {
  const entry = (Array.isArray(order.history) ? order.history : []).find((item: AnyOrder) => DONE.includes(item?.status) && !item.internal);
  return entry?.date || null;
}

/** Op tijd = klaar op of vóór de leverdatum. Zonder leverdatum of nog niet klaar: telt niet mee. */
export function onTime(order: AnyOrder): boolean | null {
  const done = finishedAt(order);
  if (!order.delivery_date || !done) return null;
  return localDate(done) <= String(order.delivery_date);
}

const leadHours = (order: AnyOrder) => {
  const done = finishedAt(order);
  if (!done || !order.createdAt) return null;
  return Math.max(0, (new Date(done).getTime() - new Date(order.createdAt).getTime()) / 3_600_000);
};

const formatLead = (hours: number | null) => {
  if (hours === null) return '–';
  if (hours < 24) return `${Math.round(hours)} u`;
  return `${(hours / 24).toFixed(1).replace('.', ',')} dg`;
};

const staffOf = (order: AnyOrder) => String(order.assignedStaff || '').trim() || 'Niet toegewezen';

/* ---------- CSV (Excel NL: puntkomma, decimale komma, UTF-8 met BOM) ---------- */

const csvCell = (value: unknown) => {
  const text = typeof value === 'number' ? String(value).replace('.', ',') : String(value ?? '');
  // Voorkom dat Excel een cel als formule uitvoert.
  const safe = /^[=+\-@\t\r]/.test(text) && typeof value !== 'number' ? `'${text}` : text;
  return /[";\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

function downloadCsv(name: string, header: string[], rows: unknown[][]) {
  const content = `﻿${[header, ...rows].map((row) => row.map(csvCell).join(';')).join('\r\n')}`;
  const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------- Bouwstenen ---------- */

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <p className="text-[10px] font-bold uppercase tracking-wide text-slate-400">{label}</p>
      <p className="mt-1 font-mono text-2xl font-extrabold text-slate-900">{value}</p>
      {sub && <p className="mt-0.5 text-xs text-slate-500">{sub}</p>}
    </div>
  );
}

/** Ranglijst met één kleur: de lengte toont de grootte, het getal staat ernaast. */
function RankList({ title, rows, empty, format = (value: number) => String(value) }: {
  title: string;
  rows: Array<{ label: string; value: number; note?: string }>;
  empty: string;
  format?: (value: number) => string;
}) {
  const max = Math.max(...rows.map((row) => row.value), 0);
  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <h3 className="mb-3 text-sm font-extrabold text-slate-900">{title}</h3>
      {rows.length === 0 ? (
        <p className="text-xs text-slate-500">{empty}</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((row) => (
            <li key={row.label} className="group" title={`${row.label}: ${format(row.value)}${row.note ? ` · ${row.note}` : ''}`}>
              <div className="flex items-baseline justify-between gap-2 text-xs">
                <span className="truncate font-semibold text-slate-700">{row.label}</span>
                <span className="shrink-0 font-mono font-bold text-slate-900">{format(row.value)}{row.note && <span className="ml-1 font-sans font-normal text-slate-400">{row.note}</span>}</span>
              </div>
              <div className="mt-1 h-2 rounded-full bg-slate-100">
                <div className="h-2 rounded-full bg-slate-700 transition-colors group-hover:bg-slate-900" style={{ width: `${max ? Math.max(2, (row.value / max) * 100) : 0}%` }} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default function ReportsPanel({ orders, branches }: ReportsPanelProps) {
  const [period, setPeriod] = useState<Period>('month');
  const [branch, setBranch] = useState('');

  const inScope = useMemo(() => {
    const [from, to] = periodRange(period);
    return orders.filter((order) => {
      if (branch && (order.branch || 'Amsterdam') !== branch) return false;
      const created = order.createdAt ? new Date(order.createdAt) : null;
      if (!created) return period === 'all';
      if (from && created < from) return false;
      if (to && created >= to) return false;
      return true;
    });
  }, [orders, period, branch]);

  const report = useMemo(() => {
    const active = inScope.filter((order) => !isCancelled(order));
    const revenue = active.reduce((sum, order) => sum + orderAmount(order), 0);
    const paidOrders = active.filter((order) => orderAmount(order) > 0);
    const owed = active.reduce((sum, order) => sum + orderOwed(order), 0);
    const timed = active.map(onTime).filter((value): value is boolean => value !== null);
    const leads = active.map(leadHours).filter((value): value is number => value !== null);

    const products = new Map<string, { label: string; orders: number; pieces: number }>();
    active.forEach((order) => orderLines(order).forEach((line) => {
      const label = line.description.trim() || 'Onbekend product';
      const key = label.toLowerCase();
      const item = products.get(key) || { label, orders: 0, pieces: 0 };
      item.orders += 1;
      item.pieces += line.quantity;
      products.set(key, item);
    }));

    const customers = groupCustomers(active).sort((a, b) => b.total - a.total || b.orders.length - a.orders.length);

    const reprints = active.flatMap((order) => reprintsOf(order).map((entry) => ({ order, entry })));
    const causes = new Map<string, { count: number; cost: number }>();
    reprints.forEach(({ entry }) => {
      const item = causes.get(entry.cause) || { count: 0, cost: 0 };
      item.count += 1;
      item.cost += entry.cost || 0;
      causes.set(entry.cause, item);
    });

    const branchRows = branches.map((name) => {
      const list = active.filter((order) => (order.branch || 'Amsterdam') === name);
      const t = list.map(onTime).filter((value): value is boolean => value !== null);
      return { name, orders: list.length, revenue: list.reduce((sum, order) => sum + orderAmount(order), 0), onTime: pct(t.filter(Boolean).length, t.length), reprints: list.reduce((sum, order) => sum + reprintsOf(order).length, 0) };
    }).filter((row) => row.orders > 0);

    const staff = new Map<string, AnyOrder[]>();
    active.forEach((order) => staff.set(staffOf(order), [...(staff.get(staffOf(order)) || []), order]));
    const staffRows = [...staff.entries()].map(([name, list]) => {
      const done = list.filter((order) => finishedAt(order));
      const l = list.map(leadHours).filter((value): value is number => value !== null);
      const t = list.map(onTime).filter((value): value is boolean => value !== null);
      return {
        name,
        orders: list.length,
        done: done.length,
        lead: l.length ? l.reduce((a, b) => a + b, 0) / l.length : null,
        onTime: pct(t.filter(Boolean).length, t.length),
        reprints: list.reduce((sum, order) => sum + reprintsOf(order).length, 0),
      };
    }).sort((a, b) => b.orders - a.orders);

    return {
      active, revenue, paidOrders, owed, timed, leads, customers, reprints, causes, branchRows, staffRows,
      cancelled: inScope.length - active.length,
      products: [...products.values()].sort((a, b) => b.orders - a.orders || b.pieces - a.pieces),
    };
  }, [inScope, branches]);

  const stamp = new Date().toISOString().slice(0, 10);
  const suffix = `${period}${branch ? `-${branch.toLowerCase()}` : ''}-${stamp}`;

  const exportOrders = () => downloadCsv(`opdrachten-${suffix}.csv`,
    ['Opdracht', 'Bonnummer', 'Aangemaakt', 'Filiaal', 'Klant', 'Contactpersoon', 'E-mail', 'Telefoon', 'Producten', 'Status', 'Leverdatum', 'Klaar op', 'Op tijd', 'Medewerker', 'Totaal incl. btw', 'Betaalstatus', 'Nog te betalen', 'Herdrukken/klachten'],
    inScope.map((order) => {
      const done = finishedAt(order);
      const ot = onTime(order);
      return [
        order.id, order.order_number || '', day(order.createdAt), order.branch || 'Amsterdam', order.clientName || '', order.contact_person || '',
        order.clientEmail || '', order.clientPhone && order.clientPhone !== '-' ? order.clientPhone : '',
        orderLines(order).map((line) => `${line.quantity}x ${line.description}`).join(', '),
        isCancelled(order) ? 'Geannuleerd' : statusLabel(order.status, order), order.delivery_date || '', done ? day(done) : '',
        ot === null ? '' : ot ? 'ja' : 'nee', order.assignedStaff || '', orderAmount(order), order.payment_status || '', orderOwed(order), reprintsOf(order).length,
      ];
    }));

  const exportCustomers = () => downloadCsv(`klanten-${suffix}.csv`,
    ['Klant', 'Contactpersoon', 'E-mail', 'Telefoon', 'Adres', 'Opdrachten', 'Totaal incl. btw', 'Nog te betalen', 'Eerste opdracht', 'Laatste opdracht', 'Filialen'],
    groupCustomers(inScope).sort((a, b) => b.total - a.total).map((customer) => [
      customer.name, customer.contactPerson, customer.email, customer.phone === '-' ? '' : customer.phone, customer.address, customer.orders.length,
      customer.total, customer.owed, day(customer.firstOrderAt), day(customer.lastOrderAt), customer.branches.join(', '),
    ]));

  const exportReprints = () => downloadCsv(`herdrukken-${suffix}.csv`,
    ['Datum', 'Opdracht', 'Bonnummer', 'Klant', 'Filiaal', 'Soort', 'Oorzaak', 'Omschrijving', 'Aantal', 'Geschat verlies', 'Geregistreerd door', 'Medewerker opdracht'],
    inScope.flatMap((order) => reprintsOf(order).map((entry) => [
      day(entry.at), order.id, order.order_number || '', order.clientName || '', order.branch || 'Amsterdam', entry.kind, entry.cause, entry.description,
      entry.quantity ?? '', entry.cost ?? '', entry.by || '', order.assignedStaff || '',
    ])));

  const reprintCost = report.reprints.reduce((sum, { entry }) => sum + (entry.cost || 0), 0);
  const button = 'min-h-[40px] rounded-xl border px-3 text-xs font-extrabold';

  return (
    <div className="space-y-5 font-sans">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-extrabold text-slate-900">Rapportage</h2>
          <p className="text-xs text-slate-500">Op basis van de opdrachten in het systeem (aanmaakdatum). Bedragen zijn incl. btw volgens de bon; geannuleerde opdrachten tellen niet mee.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap gap-1" role="group" aria-label="Periode">
            {PERIODS.map((item) => (
              <button key={item.key} type="button" aria-pressed={period === item.key} onClick={() => setPeriod(item.key)} className={`${button} ${period === item.key ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'}`}>
                {item.label}
              </button>
            ))}
          </div>
          <select value={branch} onChange={(event) => setBranch(event.target.value)} aria-label="Filiaal" className="min-h-[40px] rounded-xl border border-slate-200 bg-white px-3 text-xs font-bold">
            <option value="">Alle filialen</option>
            {branches.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Tile label="Opdrachten" value={String(report.active.length)} sub={report.cancelled ? `${report.cancelled} geannuleerd` : undefined} />
        <Tile label="Omzet (bonnen)" value={euro(report.revenue)} sub={`${report.paidOrders.length} met bedrag`} />
        <Tile label="Gem. orderwaarde" value={report.paidOrders.length ? euro(report.revenue / report.paidOrders.length) : '–'} />
        <Tile label="Op tijd klaar" value={pct(report.timed.filter(Boolean).length, report.timed.length)} sub={report.timed.length ? `${report.timed.filter(Boolean).length} van ${report.timed.length} met leverdatum` : 'nog geen afgeronde opdrachten met leverdatum'} />
        <Tile label="Gem. doorlooptijd" value={formatLead(report.leads.length ? report.leads.reduce((a, b) => a + b, 0) / report.leads.length : null)} sub="van binnenkomst tot klaar" />
        <Tile label="Herdrukken / klachten" value={String(report.reprints.length)} sub={reprintCost ? `${euro(reprintCost)} geschat verlies` : undefined} />
      </div>
      {report.owed > 0 && <p className="text-xs text-slate-500">Nog te betalen van deze opdrachten: <b className="text-slate-800">{euro(report.owed)}</b></p>}

      <div className="grid gap-4 lg:grid-cols-3">
        <RankList title="Topproducten (aantal opdrachten)" empty="Geen opdrachten in deze periode." rows={report.products.slice(0, 8).map((item) => ({ label: item.label, value: item.orders, note: `${item.pieces.toLocaleString('nl-NL')} st.` }))} />
        <RankList title="Topklanten (omzet)" empty="Geen omzet in deze periode." format={euro} rows={report.customers.filter((customer) => customer.total > 0).slice(0, 8).map((customer) => ({ label: customer.name, value: customer.total, note: `${customer.orders.length}×` }))} />
        <RankList title="Herdrukken per oorzaak" empty="Geen herdrukken of klachten geregistreerd. 👍" rows={[...report.causes.entries()].sort((a, b) => b[1].count - a[1].count).map(([cause, item]) => ({ label: cause, value: item.count, note: item.cost ? euro(item.cost) : undefined }))} />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="overflow-x-auto rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <h3 className="mb-3 text-sm font-extrabold text-slate-900">Per filiaal</h3>
          <table className="w-full text-left text-xs">
            <thead className="text-[10px] uppercase tracking-wide text-slate-400"><tr><th className="py-1.5">Filiaal</th><th className="text-right">Opdrachten</th><th className="text-right">Omzet</th><th className="text-right">Op tijd</th><th className="text-right">Herdrukken</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {report.branchRows.map((row) => (
                <tr key={row.name}><td className="py-2 font-bold text-slate-800">{row.name}</td><td className="text-right font-mono">{row.orders}</td><td className="text-right font-mono">{euro(row.revenue)}</td><td className="text-right font-mono">{row.onTime}</td><td className="text-right font-mono">{row.reprints}</td></tr>
              ))}
              {!report.branchRows.length && <tr><td colSpan={5} className="py-2 text-slate-500">Geen opdrachten.</td></tr>}
            </tbody>
          </table>
        </section>
        <section className="overflow-x-auto rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <h3 className="mb-3 text-sm font-extrabold text-slate-900">Per medewerker <span className="font-normal text-slate-400">(toegewezen opdrachten)</span></h3>
          <table className="w-full text-left text-xs">
            <thead className="text-[10px] uppercase tracking-wide text-slate-400"><tr><th className="py-1.5">Medewerker</th><th className="text-right">Opdrachten</th><th className="text-right">Klaar</th><th className="text-right">Doorlooptijd</th><th className="text-right">Op tijd</th><th className="text-right">Herdrukken</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {report.staffRows.map((row) => (
                <tr key={row.name}><td className="py-2 font-bold text-slate-800">{row.name}</td><td className="text-right font-mono">{row.orders}</td><td className="text-right font-mono">{row.done}</td><td className="text-right font-mono">{formatLead(row.lead)}</td><td className="text-right font-mono">{row.onTime}</td><td className="text-right font-mono">{row.reprints}</td></tr>
              ))}
              {!report.staffRows.length && <tr><td colSpan={6} className="py-2 text-slate-500">Geen opdrachten.</td></tr>}
            </tbody>
          </table>
        </section>
      </div>

      <section className="flex flex-wrap items-center gap-2 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <span className="mr-2 text-sm font-extrabold text-slate-900">Exporteren naar Excel (CSV)</span>
        <button type="button" onClick={exportOrders} className={`${button} border-slate-300 bg-white text-slate-800 hover:bg-slate-50`}>⬇ Opdrachten ({inScope.length})</button>
        <button type="button" onClick={exportCustomers} className={`${button} border-slate-300 bg-white text-slate-800 hover:bg-slate-50`}>⬇ Klanten</button>
        <button type="button" onClick={exportReprints} className={`${button} border-slate-300 bg-white text-slate-800 hover:bg-slate-50`}>⬇ Herdrukken ({report.reprints.length})</button>
        <span className="text-[11px] text-slate-400">Volgt de gekozen periode en het filiaal.</span>
      </section>
    </div>
  );
}
