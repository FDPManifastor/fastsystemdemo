import { useState } from 'react';
import { currentStepIndex, isOffsetOrder, offsetPlanned, orderLines, PRODUCTION_CODE, statusLabel, statusSteps, type AnyOrder } from '../utils/statuses';
import { nextTodos } from '../utils/orderProgress';
import { toIsoDay, addWorkdays, OFFSET_WORKDAYS } from '../utils/deadlines';

type Act = (body: Record<string, unknown>) => Promise<boolean>;

const btn = 'min-h-[40px] rounded-lg px-3 text-sm font-semibold active:scale-[0.98] disabled:opacity-50';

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
    if (code === PRODUCTION_CODE && isOffsetOrder(order) && !offsetPlanned(order)) {
      setRef(String(order.production?.ref || ''));
      setExpected(String(order.production?.expected || toIsoDay(addWorkdays(new Date(), OFFSET_WORKDAYS))));
      setOffsetForm(true);
      return;
    }
    const target = steps.findIndex((step) => step.code === code);
    if (target >= 0 && target < index && !window.confirm(`Status terugzetten naar "${steps[target].label}"?`)) return;
    await run({ status: code });
  };

  const needsOffsetPlan = !done && currentStepIndex(order) === 2 && isOffsetOrder(order) && !offsetPlanned(order);

  return (
    <div onClick={(event) => event.stopPropagation()} className="space-y-2.5 border-b border-slate-200 bg-white px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        {/* Stappenbalk: vijf stappen aan elkaar, huidige stap donker */}
        <ol className="grid min-w-[20rem] flex-1 overflow-hidden rounded-lg border border-slate-300" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }} aria-label="Status van de opdracht">
          {steps.map((step, stepIndex) => {
            const isCurrent = stepIndex === index;
            const isPast = stepIndex < index;
            const tone = isCurrent
              ? waiting ? 'bg-rose-600 text-white font-bold' : 'bg-slate-900 text-white font-bold'
              : isPast ? 'bg-emerald-50 text-emerald-800 font-medium' : 'bg-white text-slate-500 font-medium';
            return (
              <li key={step.code} className={stepIndex > 0 ? 'border-l border-slate-200' : ''}>
                <button
                  type="button"
                  disabled={!canEdit || busy || (isCurrent && !needsOffsetPlan)}
                  onClick={() => goTo(step.code)}
                  aria-current={isCurrent ? 'step' : undefined}
                  className={`flex h-9 w-full items-center justify-center px-1 text-center text-xs leading-tight sm:text-sm ${tone} ${canEdit && !isCurrent ? 'hover:bg-slate-100' : ''}`}
                >
                  {isPast ? '✓ ' : ''}{step.label}
                </button>
              </li>
            );
          })}
        </ol>
        {canEdit && !done && (
          <>
            {waiting ? (
              <button type="button" disabled={busy} onClick={() => run({ status: 'In Controle' })} className={`${btn} border border-rose-300 bg-rose-50 text-rose-800 hover:bg-rose-100`}>
                ▶ Klant heeft gereageerd
              </button>
            ) : (
              <button type="button" disabled={busy} onClick={async () => { if (await run({ status: 'Actie Vereist' })) onAskCustomer?.(); }} className={`${btn} border border-slate-300 bg-white text-slate-700 hover:bg-slate-50`}>
                ⏸ Wacht op klant
              </button>
            )}
            {needsOffsetPlan && (
              <button type="button" disabled={busy} onClick={() => goTo(PRODUCTION_CODE)} className={`${btn} bg-indigo-700 text-white hover:bg-indigo-800`}>
                Offset inplannen
              </button>
            )}
            {next && !waiting && (
              <button type="button" disabled={busy} onClick={() => goTo(next.code)} className={`${btn} bg-slate-900 font-bold text-white hover:bg-slate-700`}>
                Naar {next.label.toLowerCase()} ▶
              </button>
            )}
          </>
        )}
      </div>

      {(todos.length > 0 || order.production?.ref) && (
        <p className="text-xs text-slate-600">
          {todos.length > 0 && <><span className="font-bold text-slate-800">Nog doen:</span> {todos.join(' → ')}</>}
          {order.production?.ref && (
            <span className="text-slate-500">
              {todos.length > 0 ? ' · ' : ''}Productienummer {order.production.ref}{order.production.expected ? ` · verwacht gereed ${new Date(`${order.production.expected}T12:00:00`).toLocaleDateString('nl-NL', { weekday: 'short', day: 'numeric', month: 'short' })}` : ''}
            </span>
          )}
        </p>
      )}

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
            <button type="button" disabled={busy} onClick={async () => { if (await run({ status: PRODUCTION_CODE, production: { ref, expected } })) setOffsetForm(false); }} className={`${btn} bg-indigo-700 text-white hover:bg-indigo-800`}>
              Ingepland, naar in productie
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
