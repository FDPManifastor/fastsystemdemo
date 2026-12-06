import { useState } from 'react';
import { currentStepIndex, orderLines, statusLabel, statusSteps, type AnyOrder } from '../utils/statuses';
import { nextTodos } from '../utils/orderProgress';
import { toIsoDay, addWorkdays, OFFSET_WORKDAYS } from '../utils/deadlines';

type Act = (body: Record<string, unknown>) => Promise<boolean>;

const btn = 'min-h-[44px] rounded-xl px-4 text-sm font-extrabold active:scale-[0.98] disabled:opacity-50';

/** "500× visitekaartjes, 2× poster A2" — kort. */
export function orderSummary(order: AnyOrder, max = 2) {
  const lines = orderLines(order).filter((line) => line.description);
  if (!lines.length) return 'Product niet opgegeven';
  const shown = lines.slice(0, max).map((line) => `${line.quantity}× ${line.description}`).join(', ');
  return lines.length > max ? `${shown} +${lines.length - max} meer` : shown;
}

/**
 * Grote statusbalk op elke opdracht: wat het is, waar het staat, wat er nog moet gebeuren,
 * en grote knoppen om naar de volgende stap te gaan. Een statuswijziging stuurt zelf geen bericht;
 * de klant ziet alleen de vaste standaardzin per status.
 */
export function OrderStatusBar({ order, canEdit, act, onComplete, onAskCustomer }: { order: AnyOrder; canEdit: boolean; act: Act; onComplete: () => void; onAskCustomer?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [offsetForm, setOffsetForm] = useState(false);
  const [ref, setRef] = useState('');
  const [expected, setExpected] = useState('');
  const steps = statusSteps(order);
  const index = currentStepIndex(order);
  const status = order.status || 'Ingediend';
  const waiting = status === 'Actie Vereist';
  const done = status === 'Verzonden';
  const next = !done && index < steps.length - 1 ? steps[index + 1] : null;
  const todos = nextTodos(order);

  const run = async (body: Record<string, unknown>) => {
    setBusy(true);
    const ok = await act(body);
    setBusy(false);
    return ok;
  };

  const goTo = async (code: string) => {
    if (busy || !canEdit) return;
    if (code === 'Verzonden') { onComplete(); return; }
    if (code === 'Offset Ingepland') {
      setRef(String(order.production?.ref || ''));
      setExpected(String(order.production?.expected || toIsoDay(addWorkdays(new Date(), OFFSET_WORKDAYS))));
      setOffsetForm(true);
      return;
    }
    const target = steps.findIndex((step) => step.code === code);
    if (target >= 0 && target < index && !window.confirm(`Status terugzetten naar "${steps[target].label}"?`)) return;
    await run({ status: code });
  };

  return (
    <div onClick={(event) => event.stopPropagation()} className="space-y-3 border-b border-slate-200 bg-white px-4 py-4">
      {/* Wat het is + waar het staat + wat er nog moet */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-lg font-black leading-tight text-slate-950">
            <span className={waiting ? 'text-rose-700' : ''}>{waiting ? '⏸ Wacht op klant' : statusLabel(status, order)}</span>
            <span className="font-bold text-slate-400"> · </span>
            <span className="font-bold text-slate-700">{orderSummary(order)}</span>
          </p>
          {todos.length > 0 && (
            <p className="mt-1 text-sm font-bold text-slate-700">
              <span className="mr-1 rounded bg-slate-900 px-1.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-white">Nog doen</span>
              {todos.join(' → ')}
            </p>
          )}
          {order.production?.ref && (
            <p className="mt-1 text-xs font-bold text-slate-500">
              Productienummer {order.production.ref}{order.production.expected ? ` · verwacht gereed ${new Date(`${order.production.expected}T12:00:00`).toLocaleDateString('nl-NL', { weekday: 'short', day: 'numeric', month: 'short' })}` : ''}
            </p>
          )}
        </div>
        {canEdit && !done && (
          <div className="flex flex-wrap gap-2">
            {waiting ? (
              <button type="button" disabled={busy} onClick={() => run({ status: 'In Controle' })} className={`${btn} border border-rose-300 bg-rose-50 text-rose-800 hover:bg-rose-100`}>
                ▶ Klant heeft gereageerd
              </button>
            ) : (
              <button type="button" disabled={busy} onClick={async () => { if (await run({ status: 'Actie Vereist' })) onAskCustomer?.(); }} className={`${btn} border border-slate-300 bg-white text-slate-700 hover:bg-slate-50`}>
                ⏸ Wacht op klant
              </button>
            )}
            {next && !waiting && (
              <button type="button" disabled={busy} onClick={() => goTo(next.code)} className="min-h-[56px] rounded-2xl bg-slate-900 px-6 text-base font-black text-white shadow-sm hover:bg-slate-700 active:scale-[0.98] disabled:opacity-50">
                Volgende stap: {next.label} ▶
              </button>
            )}
          </div>
        )}
      </div>

      {/* Stappenbalk: grote knoppen, huidige stap gekleurd */}
      <div className="-mx-1 overflow-x-auto px-1 pb-1">
      <ol className="grid min-w-[640px] gap-1.5" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }} aria-label="Status van de opdracht">
        {steps.map((step, stepIndex) => {
          const isCurrent = stepIndex === index;
          const isPast = stepIndex < index;
          const tone = isCurrent
            ? waiting ? 'border-rose-600 bg-rose-600 text-white' : 'border-slate-900 bg-slate-900 text-white'
            : isPast ? 'border-emerald-300 bg-emerald-50 text-emerald-800' : 'border-slate-200 bg-white text-slate-500';
          return (
            <li key={step.code}>
              <button
                type="button"
                disabled={!canEdit || busy || isCurrent}
                onClick={() => goTo(step.code)}
                aria-current={isCurrent ? 'step' : undefined}
                className={`flex min-h-[52px] w-full items-center justify-center rounded-xl border-2 px-1 text-center text-[11px] font-extrabold leading-tight transition-all sm:text-xs ${tone} ${canEdit && !isCurrent ? 'hover:border-slate-500 active:scale-[0.97]' : ''} disabled:cursor-default`}
              >
                {isPast ? '✓ ' : ''}{step.label}
              </button>
            </li>
          );
        })}
      </ol>
      </div>

      {offsetForm && (
        <div className="grid gap-2 rounded-xl border border-indigo-200 bg-indigo-50 p-3 sm:grid-cols-[1fr_auto_auto] sm:items-end">
          <label className="text-xs font-bold text-indigo-900">
            Productienummer
            <input value={ref} onChange={(event) => setRef(event.target.value)} maxLength={100} autoFocus placeholder="Bijv. 482913" className="mt-1 block w-full rounded-lg border border-indigo-200 bg-white px-3 py-2 text-sm" />
          </label>
          <label className="text-xs font-bold text-indigo-900">
            Verwacht gereed
            <input type="date" value={expected} onChange={(event) => setExpected(event.target.value)} className="mt-1 block rounded-lg border border-indigo-200 bg-white px-3 py-2 text-sm" />
          </label>
          <div className="flex gap-2">
            <button type="button" disabled={busy} onClick={async () => { if (await run({ status: 'Offset Ingepland', production: { ref, expected } })) setOffsetForm(false); }} className={`${btn} bg-indigo-700 text-white hover:bg-indigo-800`}>
              Offset ingepland
            </button>
            <button type="button" onClick={() => setOffsetForm(false)} className={`${btn} border border-slate-300 bg-white text-slate-700`}>Annuleren</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Twee losse acties: een bericht dat de klant ziet, en een notitie die alleen het personeel ziet. */
export function MessagePanel({ order, mode, act, onClose, onMail }: { order: AnyOrder; mode: 'klant' | 'intern'; act: Act; onClose: () => void; onMail: (text: string) => void }) {
  const [text, setText] = useState('');
  const [mail, setMail] = useState(Boolean(order.clientEmail));
  const [busy, setBusy] = useState(false);
  const forCustomer = mode === 'klant';
  const history = Array.isArray(order.history) ? order.history : [];
  const recent = history.filter((entry: any) => (forCustomer ? entry?.message : entry?.internal)).slice(-3).reverse();

  const send = async () => {
    const value = text.trim();
    if (!value) return;
    setBusy(true);
    const ok = await act(forCustomer ? { customerMessage: value } : { logNote: value });
    setBusy(false);
    if (!ok) return;
    if (forCustomer && mail && order.clientEmail) onMail(value);
    setText('');
    onClose();
  };

  return (
    <div onClick={(event) => event.stopPropagation()} className={`space-y-2 border-b px-4 py-3 ${forCustomer ? 'border-sky-200 bg-sky-50' : 'border-amber-200 bg-amber-50'}`}>
      <p className={`text-xs font-black uppercase tracking-widest ${forCustomer ? 'text-sky-900' : 'text-amber-900'}`}>
        {forCustomer ? '💬 Bericht aan de klant: komt op de statuspagina van de klant' : '🔒 Interne notitie: alleen voor personeel, de klant ziet dit nooit'}
      </p>
      <textarea
        value={text}
        onChange={(event) => setText(event.target.value)}
        maxLength={2000}
        rows={3}
        autoFocus
        placeholder={forCustomer ? 'Bijv. Uw proefdruk staat klaar, wilt u even langskomen om te kijken?' : 'Bijv. Papier 350 gr besteld, komt donderdag binnen.'}
        className="w-full rounded-xl border border-slate-300 bg-white p-2 text-sm"
      />
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" disabled={busy || !text.trim()} onClick={send} className={`${btn} ${forCustomer ? 'bg-sky-700 hover:bg-sky-800' : 'bg-amber-600 hover:bg-amber-700'} text-white`}>
          {forCustomer ? 'Bericht plaatsen' : 'Notitie opslaan'}
        </button>
        <button type="button" onClick={onClose} className={`${btn} border border-slate-300 bg-white text-slate-700`}>Annuleren</button>
        {forCustomer && (
          order.clientEmail ? (
            <label className="flex items-center gap-2 text-sm font-bold text-slate-700">
              <input type="checkbox" checked={mail} onChange={(event) => setMail(event.target.checked)} className="h-5 w-5" />
              Ook mailen naar {order.clientEmail}
            </label>
          ) : (
            <span className="text-xs text-slate-500">Geen e-mailadres bekend: de klant ziet het bericht via de QR-code/statuspagina.</span>
          )
        )}
      </div>
      {recent.length > 0 && (
        <ul className="space-y-1 pt-1 text-xs text-slate-600">
          {recent.map((entry: any, i: number) => (
            <li key={i}>
              <span className="font-mono text-slate-400">{new Date(entry.date).toLocaleString('nl-NL', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
              {entry.by ? <span className="font-bold"> {entry.by}:</span> : ' '} {entry.note}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
