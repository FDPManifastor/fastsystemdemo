import { useEffect, useMemo, useState } from 'react';
import { groupCustomers, orderAmount, orderOwed, type Customer } from '../utils/customers';
import { statusLabel, orderLines } from '../utils/statuses';

type AnyOrder = Record<string, any>;
type Note = { note: string; by: string; at: string };

interface CustomersPanelProps {
  orders: AnyOrder[];
  onOpenOrder: (order: AnyOrder) => void;
  /** Niet meegegeven = geen recht om bonnen te maken. */
  onRepeatOrder?: (order: AnyOrder) => void;
  /** Wie er achter het filiaalaccount zit (voor het logboek van notities). */
  me?: string;
}

type SortKey = 'recent' | 'orders' | 'total';

const euro = (value: number) => `€ ${value.toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (value?: string) => (value ? new Date(value).toLocaleDateString('nl-NL', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '–');
const REGULAR_FROM = 3;

function noteFor(customer: Customer, notes: Record<string, Note>) {
  if (notes[customer.key]) return { key: customer.key, ...notes[customer.key] };
  const other = customer.keys.find((key) => notes[key]);
  return other ? { key: other, ...notes[other] } : null;
}

export default function CustomersPanel({ orders, onOpenOrder, onRepeatOrder, me }: CustomersPanelProps) {
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortKey>('recent');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, Note>>({});
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    fetch('/api/customer-notes', { credentials: 'include' })
      .then((response) => (response.ok ? response.json() : { notes: {} }))
      .then((data) => setNotes(data.notes || {}))
      .catch(() => setNotes({}));
  }, []);

  const customers = useMemo(() => groupCustomers(orders), [orders]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const digits = q.replace(/\D/g, '');
    const list = customers.filter((customer) => {
      if (!q) return true;
      const text = [customer.name, customer.contactPerson, customer.email, customer.address, ...customer.orders.map((order) => order.order_number || '')].join(' ').toLowerCase();
      return text.includes(q) || (digits.length >= 4 && customer.phone.replace(/\D/g, '').includes(digits));
    });
    return list.sort((a, b) => {
      if (sort === 'orders') return b.orders.length - a.orders.length || b.lastOrderAt.localeCompare(a.lastOrderAt);
      if (sort === 'total') return b.total - a.total || b.lastOrderAt.localeCompare(a.lastOrderAt);
      return b.lastOrderAt.localeCompare(a.lastOrderAt);
    });
  }, [customers, query, sort]);

  const selected = customers.find((customer) => customer.key === selectedKey || customer.keys.includes(selectedKey || '')) || null;
  const selectedNote = selected ? noteFor(selected, notes) : null;

  useEffect(() => {
    setDraft(selectedNote?.note || '');
    setMessage('');
    // Alleen opnieuw vullen bij een andere klant of nadat de notities zijn geladen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.key, selectedNote?.at]);

  const saveNote = async () => {
    if (!selected) return;
    setSaving(true);
    setMessage('');
    try {
      const key = selectedNote?.key || selected.key;
      const response = await fetch('/api/customer-notes', {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, note: draft, actingAs: me || undefined }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        setMessage(result.error || 'Opslaan mislukt.');
        return;
      }
      setNotes((current) => {
        const next = { ...current };
        if (result.note) next[key] = result.note;
        else delete next[key];
        return next;
      });
      setMessage('Opgeslagen.');
    } catch {
      setMessage('De server is niet bereikbaar.');
    } finally {
      setSaving(false);
    }
  };

  const regulars = customers.filter((customer) => customer.orders.length >= REGULAR_FROM).length;

  return (
    <div className="space-y-4 font-sans">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-extrabold text-slate-900">Klanten</h2>
          <p className="text-xs text-slate-500">
            {customers.length} klanten · {regulars} vaste klanten ({REGULAR_FROM}+ opdrachten). Opdrachten met hetzelfde e-mailadres of telefoonnummer horen bij één klant.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Zoek op naam, e-mail, telefoon of bonnummer"
            className="min-h-[44px] w-72 max-w-full rounded-xl border border-slate-200 bg-white px-3 text-sm"
            aria-label="Klant zoeken"
          />
          <select value={sort} onChange={(event) => setSort(event.target.value as SortKey)} className="min-h-[44px] rounded-xl border border-slate-200 bg-white px-3 text-sm font-semibold" aria-label="Sorteren">
            <option value="recent">Laatste opdracht</option>
            <option value="orders">Meeste opdrachten</option>
            <option value="total">Hoogste bedrag</option>
          </select>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-5">
        <ul className="max-h-[70vh] space-y-2 overflow-y-auto pr-1 lg:col-span-2" aria-label="Klantenlijst">
          {visible.length === 0 && <li className="rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-500">Geen klanten gevonden.</li>}
          {visible.map((customer) => {
            const active = selected?.key === customer.key;
            return (
              <li key={customer.key}>
                <button
                  type="button"
                  onClick={() => setSelectedKey(customer.key)}
                  className={`w-full rounded-xl border p-3 text-left transition-colors ${active ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-200 bg-white hover:bg-slate-50'}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-extrabold">{customer.name}</span>
                    {customer.orders.length >= REGULAR_FROM && (
                      <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${active ? 'bg-white/20' : 'bg-emerald-50 text-emerald-700'}`}>Vaste klant</span>
                    )}
                  </div>
                  <div className={`mt-1 flex flex-wrap gap-x-3 text-xs ${active ? 'text-slate-200' : 'text-slate-500'}`}>
                    <span>{customer.orders.length} {customer.orders.length === 1 ? 'opdracht' : 'opdrachten'}</span>
                    {customer.total > 0 && <span>{euro(customer.total)}</span>}
                    <span>laatst {day(customer.lastOrderAt)}</span>
                    {customer.owed > 0 && <span className={active ? 'text-amber-200' : 'font-bold text-amber-700'}>{euro(customer.owed)} open</span>}
                  </div>
                </button>
              </li>
            );
          })}
        </ul>

        <section className="lg:col-span-3" aria-live="polite">
          {!selected ? (
            <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">Kies een klant om de klantenkaart te openen.</div>
          ) : (
            <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="text-xl font-extrabold text-slate-900">{selected.name}</h3>
                  {selected.contactPerson && selected.contactPerson !== selected.name && <p className="text-sm text-slate-600">t.a.v. {selected.contactPerson}</p>}
                  <p className="mt-1 text-xs text-slate-500">Klant sinds {day(selected.firstOrderAt)}{selected.branches.length ? ` · ${selected.branches.join(', ')}` : ''}</p>
                </div>
                <div className="flex flex-wrap gap-2 text-sm">
                  {selected.phone && selected.phone !== '-' && <a href={`tel:${selected.phone.replace(/[^\d+]/g, '')}`} className="rounded-lg border border-slate-300 px-3 py-1.5 font-bold text-slate-800 hover:bg-slate-50">Bel {selected.phone}</a>}
                  {selected.email && <a href={`mailto:${selected.email}`} className="rounded-lg border border-slate-300 px-3 py-1.5 font-bold text-slate-800 hover:bg-slate-50">Mail</a>}
                </div>
              </div>

              <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {[
                  ['Opdrachten', String(selected.orders.length)],
                  ['Totaal', euro(selected.total)],
                  ['Gemiddeld', euro(selected.orders.length ? selected.total / selected.orders.length : 0)],
                  ['Nog te betalen', euro(selected.owed)],
                ].map(([label, value]) => (
                  <div key={label} className="rounded-xl bg-slate-50 p-3">
                    <dt className="text-[10px] font-bold uppercase tracking-wide text-slate-400">{label}</dt>
                    <dd className="font-mono text-base font-extrabold text-slate-900">{value}</dd>
                  </div>
                ))}
              </dl>

              {(selected.email || selected.address) && (
                <p className="text-xs text-slate-600">{[selected.email, selected.address].filter(Boolean).join(' · ')}</p>
              )}

              <div className="space-y-2">
                <label htmlFor="customer-note" className="text-xs font-extrabold uppercase tracking-wide text-slate-500">Notitie bij deze klant</label>
                <textarea
                  id="customer-note"
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  maxLength={2000}
                  rows={3}
                  placeholder="Bijv. wil altijd 350 grams, betaalt op factuur, vraag naar Petra."
                  className="w-full rounded-xl border border-slate-200 p-3 text-sm"
                />
                <div className="flex flex-wrap items-center gap-3">
                  <button type="button" onClick={saveNote} disabled={saving || draft.trim() === (selectedNote?.note || '')} className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-bold text-white hover:bg-slate-700 disabled:opacity-50">
                    {saving ? 'Opslaan…' : 'Notitie opslaan'}
                  </button>
                  {selectedNote && <span className="text-[11px] text-slate-400">Laatst gewijzigd door {selectedNote.by || 'onbekend'} op {day(selectedNote.at)}</span>}
                  {message && <span className="text-[11px] font-bold text-slate-600">{message}</span>}
                </div>
              </div>

              <div>
                <h4 className="mb-2 text-xs font-extrabold uppercase tracking-wide text-slate-500">Opdrachten</h4>
                <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200">
                  {selected.orders.map((order) => {
                    const lines = orderLines(order);
                    const owedNow = orderOwed(order);
                    return (
                      <li key={order.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
                        <div className="min-w-0">
                          <p className="text-sm font-bold text-slate-900">
                            {order.order_number ? `#${order.order_number}` : order.id} <span className="font-normal text-slate-500">· {day(order.createdAt)} · {statusLabel(order.status, order)}</span>
                          </p>
                          <p className="truncate text-xs text-slate-500">
                            {lines.length ? lines.map((line) => `${line.quantity}× ${line.description}`).join(', ') : order.selectedProductName || '—'}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          {orderAmount(order) > 0 && <span className="font-mono text-xs font-bold text-slate-700">{euro(orderAmount(order))}</span>}
                          {owedNow > 0 && <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-bold text-amber-700">open</span>}
                          <button type="button" onClick={() => onOpenOrder(order)} className="rounded-lg bg-slate-900 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-slate-700">Open</button>
                          {onRepeatOrder && order.order_type === 'opdrachtbon' && (
                            <button type="button" onClick={() => onRepeatOrder(order)} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-[11px] font-bold text-slate-800 hover:bg-slate-50">↻ Herhaal</button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
