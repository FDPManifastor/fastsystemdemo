import { useCallback, useEffect, useState } from 'react';
import { FinishChecklistDialog } from './ProductionTools';
import { needsFinishChecklist } from '../utils/production';
import { statusLabel, orderLines } from '../utils/statuses';

type AnyOrder = Record<string, any>;

/** Volgorde van de productiestappen die je vanaf de werkvloer met de telefoon zet. */
const SCAN_STEPS = ['In Controle', 'In Druk', 'Klaar voor Afhalen', 'Verzonden'];
/** Oudere tussenstappen tellen als "In productie". */
const PRODUCTION_STATUSES = ['Preflight Goedgekeurd', 'Offset Ingepland', 'In Druk', 'Afwerking'];

const orderIdFromPath = () => decodeURIComponent(window.location.pathname.replace(/\/+$/, '').split('/').pop() || '');

/**
 * /scan/<opdracht>: wordt geopend door de QR-code op de werkbon.
 * Toont de opdracht groot en leesbaar met knoppen voor de volgende stap. Werkt alleen ingelogd.
 */
export default function ScanOrderPage() {
  const orderId = orderIdFromPath();
  const [state, setState] = useState<'loading' | 'login' | 'notfound' | 'ready' | 'error'>('loading');
  const [order, setOrder] = useState<AnyOrder | null>(null);
  const [saving, setSaving] = useState('');
  const [message, setMessage] = useState('');
  const [checklistFor, setChecklistFor] = useState<string | null>(null);
  const person = (() => { try { return localStorage.getItem('fd_person') || ''; } catch { return ''; } })();

  const load = useCallback(async () => {
    try {
      const response = await fetch(`/api/orders/${encodeURIComponent(orderId)}`, { credentials: 'include' });
      if (response.status === 401 || response.status === 403) return setState('login');
      if (response.status === 404) return setState('notfound');
      if (!response.ok) return setState('error');
      setOrder(await response.json());
      setState('ready');
    } catch {
      setState('error');
    }
  }, [orderId]);

  useEffect(() => { load(); }, [load]);

  const setStatus = async (status: string, checklist?: Record<string, boolean>) => {
    if (!order) return;
    if (!checklist && needsFinishChecklist(order, status)) {
      setChecklistFor(status);
      return;
    }
    setChecklistFor(null);
    setSaving(status);
    setMessage('');
    try {
      const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, ...(checklist ? { checklist } : {}), actingAs: person || undefined }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        setMessage(result.error || 'Dit lukt niet.');
        return;
      }
      setOrder(result.order || order);
      setMessage(`Status gezet: ${statusLabel(status, order)}.`);
    } catch {
      setMessage('De server is niet bereikbaar.');
    } finally {
      setSaving('');
    }
  };

  if (state !== 'ready' || !order) {
    const text = {
      loading: 'Opdracht laden…',
      login: 'Log eerst in op de werkplaats op dit toestel. Scan daarna de werkbon opnieuw.',
      notfound: 'Deze opdracht bestaat niet of hoort bij een ander filiaal.',
      error: 'De server is niet bereikbaar. Probeer het opnieuw.',
      ready: '',
    }[state];
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-100 p-6 font-sans">
        <div className="max-w-sm rounded-2xl bg-white p-6 text-center shadow">
          <p className="text-base font-bold text-slate-800">{text}</p>
          {state === 'login' && <a href="/" className="mt-4 inline-block rounded-xl bg-slate-900 px-5 py-3 text-sm font-bold text-white">Naar inloggen</a>}
          {state === 'error' && <button type="button" onClick={load} className="mt-4 rounded-xl bg-slate-900 px-5 py-3 text-sm font-bold text-white">Opnieuw</button>}
        </div>
      </main>
    );
  }

  const current = order.status || 'Ingediend';
  const currentIndex = SCAN_STEPS.indexOf(PRODUCTION_STATUSES.includes(current) ? 'In Druk' : current);
  const lines = orderLines(order);

  return (
    <main className="min-h-screen bg-slate-100 p-4 font-sans text-slate-900">
      <div className="mx-auto max-w-lg space-y-4">
        <header className="rounded-2xl bg-white p-5 shadow">
          <p className="text-xs font-bold uppercase tracking-wide text-slate-400">Werkbon</p>
          <h1 className="text-3xl font-black">{order.order_number || order.id}</h1>
          <p className="text-lg font-bold">{order.clientName}</p>
          <p className="mt-2 inline-block rounded-full bg-slate-900 px-3 py-1 text-sm font-bold text-white">{statusLabel(current, order)}</p>
          <div className="mt-2 flex flex-wrap gap-2 text-xs font-bold">
            {order.rush && <span className="rounded bg-rose-100 px-2 py-1 text-rose-800">⚡ Ultraspoed</span>}
            {order.delivery_date && <span className="rounded bg-slate-100 px-2 py-1">Klaar: {new Date(`${order.delivery_date}T12:00:00`).toLocaleDateString('nl-NL', { weekday: 'short', day: 'numeric', month: 'short' })}{order.ready_time ? ` ${order.ready_time}` : ''}</span>}
            {order.assignedStaff && <span className="rounded bg-slate-100 px-2 py-1">{order.assignedStaff}</span>}
          </div>
          <ul className="mt-3 space-y-1 text-sm">
            {lines.map((line, index) => <li key={index}><b>{line.quantity}×</b> {line.description}</li>)}
          </ul>
          {(order.notes || order.workTask) && <p className="mt-3 rounded-lg bg-amber-50 p-2 text-sm text-amber-900">{order.workTask || order.notes}</p>}
        </header>

        <section className="space-y-2" aria-label="Status zetten">
          {SCAN_STEPS.map((step, index) => {
            const done = currentIndex >= 0 && index <= currentIndex;
            const next = index === currentIndex + 1;
            return (
              <button
                key={step}
                type="button"
                disabled={Boolean(saving) || step === current}
                onClick={() => setStatus(step)}
                className={`flex min-h-[60px] w-full items-center justify-between rounded-2xl px-5 text-left text-lg font-extrabold shadow-sm transition active:scale-[0.99] disabled:cursor-default ${
                  step === current ? 'bg-slate-900 text-white' : next ? 'bg-emerald-600 text-white' : done ? 'bg-white text-slate-400' : 'bg-white text-slate-800'
                }`}
              >
                <span>{statusLabel(step, order)}</span>
                <span className="text-sm font-bold">{saving === step ? 'bezig…' : step === current ? 'nu' : next ? 'volgende →' : ''}</span>
              </button>
            );
          })}
        </section>

        {message && <p role="status" className="rounded-xl bg-white p-3 text-center text-sm font-bold text-slate-700 shadow">{message}</p>}
        <p className="text-center text-xs text-slate-500">
          {person ? `Je werkt als ${person}. ` : ''}<a className="underline" href="/">Open de werkplaats</a>
        </p>
      </div>
      {checklistFor && (
        <FinishChecklistDialog
          order={order}
          targetLabel={statusLabel(checklistFor, order)}
          onConfirm={(checklist) => setStatus(checklistFor, checklist)}
          onCancel={() => setChecklistFor(null)}
        />
      )}
    </main>
  );
}
