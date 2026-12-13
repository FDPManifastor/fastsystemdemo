import { useCallback, useEffect, useMemo, useState } from 'react';

type AuditEntry = { id?: string; at?: string; actor: string; action: string; orderId?: string; details?: Record<string, any> };
type TrashOrder = { id: string; order_number: string; clientName: string; branch: string; grand_total: number; createdAt?: string; deletedAt?: string; deletedBy?: string };
type Retention = {
  enabled: boolean;
  months: number;
  lastRun?: string;
  lastRemoved?: number;
  total: number;
  preview: Array<{ id: string; order_number: string; clientName: string; lastActivity: string; files: number }>;
};

const when = (value?: string) => (value ? new Date(value).toLocaleString('nl-NL', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const day = (value?: string) => (value ? new Date(value).toLocaleDateString('nl-NL', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '');
const euro = (value: number) => `€ ${value.toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const card = 'rounded-2xl border border-slate-200 bg-white p-4 shadow-sm';
const btn = 'min-h-[40px] rounded-xl px-3 text-xs font-extrabold disabled:opacity-50';

const getJson = async (url: string) => {
  const response = await fetch(url, { credentials: 'include' });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Laden mislukt.');
  return response.json();
};
const send = async (url: string, method: string, body?: unknown) => {
  const response = await fetch(url, { method, credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || 'Dit lukt niet.');
  return result;
};

function describe(entry: AuditEntry) {
  const d = entry.details || {};
  const ref = [d.orderNumber ? `#${d.orderNumber}` : entry.orderId, d.client].filter(Boolean).join(' · ');
  return ref;
}

function Details({ entry }: { entry: AuditEntry }) {
  const d = entry.details || {};
  if (Array.isArray(d.changes) && d.changes.length) {
    return (
      <ul className="mt-1 space-y-0.5">
        {d.changes.map((change: any, index: number) => (
          <li key={index} className="text-[11px] text-slate-600">
            <b className="text-slate-800">{change.field}:</b> <span className="text-rose-700 line-through decoration-rose-300">{change.from || '(leeg)'}</span> → <span className="text-emerald-800">{change.to || '(leeg)'}</span>
          </li>
        ))}
      </ul>
    );
  }
  const rest = Object.entries(d).filter(([key]) => !['orderNumber', 'client', 'total', 'changes'].includes(key));
  if (!rest.length) return null;
  return <p className="mt-1 text-[11px] text-slate-500">{rest.map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : String(value)}`).join(' · ')}</p>;
}

export default function AdminLogPanel({ onRestored }: { onRestored?: () => void }) {
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [trash, setTrash] = useState<TrashOrder[]>([]);
  const [trashDays, setTrashDays] = useState(30);
  const [retention, setRetention] = useState<Retention | null>(null);
  const [months, setMonths] = useState(6);
  const [query, setQuery] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState('');

  const load = useCallback(async () => {
    try {
      const [audit, bin, keep] = await Promise.all([getJson('/api/admin/audit?limit=500'), getJson('/api/admin/trash'), getJson('/api/admin/file-retention')]);
      setEntries(audit.entries || []);
      setTrash(bin.orders || []);
      setTrashDays(bin.days || 30);
      setRetention(keep);
      setMonths(keep.months || 6);
    } catch (error) {
      setMessage((error as Error).message);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((entry) => JSON.stringify(entry).toLowerCase().includes(q));
  }, [entries, query]);

  const act = async (key: string, run: () => Promise<string>) => {
    setBusy(key);
    setMessage('');
    try {
      setMessage(await run());
      await load();
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy('');
    }
  };

  const restore = (order: TrashOrder) => act(`restore-${order.id}`, async () => {
    await send(`/api/admin/trash/${encodeURIComponent(order.id)}/restore`, 'POST');
    onRestored?.();
    return `Opdracht ${order.order_number || order.id} is teruggezet.`;
  });

  const saveRetention = (enabled: boolean) => act('retention', async () => {
    await send('/api/admin/file-retention', 'PUT', { enabled, months });
    return enabled ? `Automatisch opruimen staat aan: bestanden van afgeronde opdrachten worden na ${months} maanden verwijderd.` : 'Automatisch opruimen staat uit.';
  });

  const runNow = () => {
    if (!retention?.total) return;
    if (!window.confirm(`Nu de bestanden van ${retention.total} afgeronde opdracht(en) verwijderen? De opdrachten zelf blijven bestaan. Dit kan niet ongedaan worden gemaakt.`)) return;
    act('run', async () => {
      const result = await send('/api/admin/file-retention/run', 'POST');
      return `${result.files} bestand(en) van ${result.orders} opdracht(en) verwijderd.`;
    });
  };

  const daysLeft = (deletedAt?: string) => {
    if (!deletedAt) return '';
    const left = Math.ceil((new Date(deletedAt).getTime() + trashDays * 86_400_000 - Date.now()) / 86_400_000);
    return left > 0 ? `nog ${left} ${left === 1 ? 'dag' : 'dagen'}` : 'wordt vandaag opgeruimd';
  };

  return (
    <div className="space-y-5 font-sans">
      <div>
        <h2 className="text-lg font-extrabold text-slate-900">Logboek</h2>
        <p className="text-xs text-slate-500">Wie wat wijzigde aan bedragen, betalingen, klantgegevens, medewerkers en rechten; verwijderde opdrachten terugzetten; en de bewaartermijn van klantbestanden.</p>
      </div>
      {message && <p role="status" className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm font-bold text-slate-700">{message}</p>}

      <div className="grid gap-4 lg:grid-cols-2">
        <section className={card}>
          <h3 className="text-sm font-extrabold text-slate-900">Prullenbak <span className="font-normal text-slate-400">({trash.length})</span></h3>
          <p className="mb-3 text-xs text-slate-500">Verwijderde opdrachten blijven {trashDays} dagen bewaard, met bestanden. Daarna worden ze definitief verwijderd.</p>
          {trash.length === 0 ? <p className="text-xs text-slate-500">De prullenbak is leeg.</p> : (
            <ul className="divide-y divide-slate-100">
              {trash.map((order) => (
                <li key={order.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <div className="text-xs">
                    <p className="font-bold text-slate-900">{order.order_number ? `#${order.order_number}` : order.id} · {order.clientName || 'Onbekend'} {order.grand_total ? <span className="font-mono font-normal text-slate-500">{euro(order.grand_total)}</span> : null}</p>
                    <p className="text-slate-500">Verwijderd {when(order.deletedAt)}{order.deletedBy ? ` door ${order.deletedBy}` : ''} · {daysLeft(order.deletedAt)}</p>
                  </div>
                  <button type="button" disabled={Boolean(busy)} onClick={() => restore(order)} className={`${btn} bg-slate-900 text-white hover:bg-slate-700`}>{busy === `restore-${order.id}` ? 'Bezig…' : 'Terugzetten'}</button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className={card}>
          <h3 className="text-sm font-extrabold text-slate-900">Bewaartermijn klantbestanden</h3>
          <p className="mb-3 text-xs text-slate-500">Bestanden (PDF's, afbeeldingen) van <b>afgeronde</b> opdrachten worden verwijderd als er langer dan de termijn niets meer aan de opdracht is gebeurd. De opdracht zelf, met klant en bedragen, blijft bewaard.</p>
          {retention && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <label className="text-xs font-bold text-slate-700" htmlFor="retention-months">Termijn</label>
                <select id="retention-months" value={months} onChange={(event) => setMonths(Number(event.target.value))} className="min-h-[40px] rounded-xl border border-slate-200 bg-white px-3 text-xs font-bold">
                  {[3, 6, 12, 24, 36].map((value) => <option key={value} value={value}>{value} maanden</option>)}
                </select>
                <span className={`rounded-full px-2 py-1 text-[10px] font-extrabold ${retention.enabled ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-600'}`}>Automatisch: {retention.enabled ? `aan (${retention.months} mnd)` : 'uit'}</span>
              </div>
              <div className="flex flex-wrap gap-2">
                <button type="button" disabled={Boolean(busy)} onClick={() => saveRetention(true)} className={`${btn} bg-slate-900 text-white hover:bg-slate-700`}>{retention.enabled ? 'Termijn opslaan' : 'Automatisch opruimen aanzetten'}</button>
                {retention.enabled && <button type="button" disabled={Boolean(busy)} onClick={() => saveRetention(false)} className={`${btn} border border-slate-300 bg-white text-slate-700 hover:bg-slate-50`}>Uitzetten</button>}
                <button type="button" disabled={Boolean(busy) || !retention.total} onClick={runNow} className={`${btn} border border-rose-300 bg-rose-50 text-rose-800 hover:bg-rose-100`}>Nu opruimen ({retention.total})</button>
              </div>
              {retention.lastRun && <p className="text-[11px] text-slate-400">Laatst opgeruimd: {when(retention.lastRun)} · {retention.lastRemoved ?? 0} bestand(en)</p>}
              <div>
                <p className="mb-1 text-[11px] font-bold uppercase tracking-wide text-slate-400">Gaat weg bij de huidige termijn ({retention.months} mnd): {retention.total} opdracht(en)</p>
                {retention.preview.length === 0 ? <p className="text-xs text-slate-500">Niets om op te ruimen.</p> : (
                  <ul className="max-h-48 space-y-1 overflow-y-auto text-xs text-slate-600">
                    {retention.preview.map((order) => (
                      <li key={order.id}>{order.order_number ? `#${order.order_number}` : order.id} · {order.clientName} · {order.files} bestand(en) · laatst actief {day(order.lastActivity)}</li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </section>
      </div>

      <section className={card}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-extrabold text-slate-900">Wijzigingslog <span className="font-normal text-slate-400">(laatste {entries.length})</span></h3>
          <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Zoek op bonnummer, klant, medewerker…" aria-label="Zoeken in wijzigingslog" className="min-h-[40px] w-72 max-w-full rounded-xl border border-slate-200 px-3 text-xs" />
        </div>
        {visible.length === 0 ? <p className="text-xs text-slate-500">Nog geen wijzigingen vastgelegd.</p> : (
          <ul className="divide-y divide-slate-100">
            {visible.map((entry, index) => (
              <li key={entry.id || index} className="grid gap-1 py-2 sm:grid-cols-[140px_140px_1fr]">
                <span className="font-mono text-[11px] text-slate-500">{when(entry.at)}</span>
                <span className="text-xs font-bold text-slate-800">{entry.actor}</span>
                <div className="text-xs">
                  <span className="font-bold text-slate-900">{entry.action}</span>
                  {describe(entry) && <span className="text-slate-500"> · {describe(entry)}</span>}
                  <Details entry={entry} />
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
