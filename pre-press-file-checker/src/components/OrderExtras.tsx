import { Suspense, lazy, useEffect, useRef, useState, type ReactNode } from 'react';
import { FileThumb, TicketPrepressModal, getUploadFileType, MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL, readFileAsDataUrl } from './ticket/TicketTools';
import { createPortal } from 'react-dom';
import type { NestingSource } from './NestingTool';
import type { SnijlijnType } from './snijlijn/SnijlijnMaker';
import { formatWhen, helpRequestsOf, orderProgress, type AnyOrder } from '../utils/orderProgress';

const ImpositionModal = lazy(() => import('./ImpositionModal'));
const NestingTool = lazy(() => import('./NestingTool'));
const SnijlijnMaker = lazy(() => import('./snijlijn/SnijlijnMaker'));

type Act = (body: Record<string, unknown>) => Promise<boolean>;

const HELP_SUGGESTIONS = [
  'Kun je dit printen en snijden?',
  'Kun je dit opmaken?',
  'Kun je de klant bellen?',
  'Kun je dit inpakken en klaarzetten?',
  'Kun je dit controleren?',
];

const HELP_STATUS: Record<string, { label: string; tone: string }> = {
  open: { label: 'Wacht op antwoord', tone: 'border-amber-200 bg-amber-50 text-amber-900' },
  accepted: { label: 'Geaccepteerd', tone: 'border-emerald-200 bg-emerald-50 text-emerald-900' },
  declined: { label: 'Kan niet helpen', tone: 'border-rose-200 bg-rose-50 text-rose-900' },
  done: { label: 'Klaar', tone: 'border-slate-200 bg-slate-50 text-slate-600' },
  cancelled: { label: 'Ingetrokken', tone: 'border-slate-200 bg-slate-50 text-slate-500' },
};

const btn = 'min-h-[40px] rounded-lg px-4 text-sm font-bold active:scale-[0.98] disabled:opacity-50';

/** Grote badge: wie is hiermee bezig? Met één tik "ik pak dit op", of kies een collega uit de lijst. */
export function WhoBadge({ order, me, canAssign, onAssign, staff = [] }: { order: AnyOrder; me: string; canAssign: boolean; onAssign: (name: string) => void; staff?: string[] }) {
  const names = Array.from(new Set([...staff, ...(order.assignedStaff ? [String(order.assignedStaff)] : [])])).filter(Boolean);
  const picker = canAssign && names.length > 0 && (
    <select
      value={order.assignedStaff || ''}
      onClick={(event) => event.stopPropagation()}
      onChange={(event) => { event.stopPropagation(); onAssign(event.target.value); }}
      aria-label="Kies wie hiermee bezig is"
      className="ml-1 min-h-[36px] max-w-[150px] cursor-pointer rounded-lg border border-slate-300 bg-white px-2 text-xs font-bold text-slate-800"
    >
      <option value="">{order.assignedStaff ? 'Niemand meer' : 'Kies collega…'}</option>
      {names.map((name) => <option key={name} value={name}>{name}</option>)}
    </select>
  );
  if (order.assignedStaff) {
    return (
      <span className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-emerald-300 bg-emerald-50 px-3 text-sm font-bold text-emerald-900">
        <span aria-hidden>👤</span> {order.assignedStaff} is bezig
        {canAssign && me && me !== order.assignedStaff && (
          <button type="button" onClick={(event) => { event.stopPropagation(); onAssign(me); }} className="ml-1 rounded-lg border border-emerald-300 bg-white px-2 py-1 text-[11px] font-bold text-emerald-900 hover:bg-emerald-100">
            Overnemen
          </button>
        )}
        {picker}
      </span>
    );
  }
  return (
    <span className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 text-sm font-bold text-amber-900">
      <span aria-hidden>⚠</span> Nog niemand bezig
      {canAssign && me && (
        <button type="button" onClick={(event) => { event.stopPropagation(); onAssign(me); }} className="ml-1 rounded-lg bg-amber-600 px-2.5 py-1.5 text-[11px] font-bold text-white hover:bg-amber-700">
          Ik pak dit op
        </button>
      )}
      {picker}
    </span>
  );
}

const sidesLabel = (sides?: string) => (sides === 'double' ? 'dubbelzijdig' : sides === 'single' ? 'enkelzijdig' : '');

/** Automatische takenlijst uit de bestelling: producten, formaat, zijden, opmerkingen, levering. */
export function autoWorkItems(order: AnyOrder): string[] {
  const items: string[] = [];
  let lines: any[] = [];
  if (order.order_type === 'opdrachtbon') {
    try { const parsed = JSON.parse(order.products_json || '[]'); if (Array.isArray(parsed)) lines = parsed; } catch { lines = []; }
  }
  if (lines.length) {
    for (const line of lines) {
      const size = line.widthMm && line.heightMm ? `${line.widthMm} × ${line.heightMm} mm` : '';
      const extra = [size, sidesLabel(line.printSides)].filter(Boolean).join(', ');
      items.push(`${line.quantity}× ${line.description}${extra ? ` (${extra})` : ''}`);
      if (line.prepressNote) items.push(`↳ ${line.prepressNote}`);
    }
  } else {
    const size = order.customWidth && order.customHeight ? `${order.customWidth} × ${order.customHeight} mm` : '';
    const extra = [size, sidesLabel(order.printSides)].filter(Boolean).join(', ');
    items.push(`${order.clientQuantity || 100}× ${order.selectedProductName || order.selectedProductCategory || 'Product niet opgegeven'}${extra ? ` (${extra})` : ''}`);
  }
  if (order.notes) items.push(`Opmerking klant: ${order.notes}`);
  if (order.extraInfo) items.push(`Extra info: ${order.extraInfo}`);
  if (order.delivery_method || order.delivery_date) {
    items.push([order.delivery_method, order.delivery_date ? `uiterlijk ${new Date(`${order.delivery_date}T12:00:00`).toLocaleDateString('nl-NL', { weekday: 'short', day: 'numeric', month: 'short' })}` : ''].filter(Boolean).join(' · '));
  }
  return items;
}

/** Bovenaan elke opdracht: wat moet er gebeuren + knop "Gedaan" (los van "Opdracht afgerond"). */
export function WorkTaskBox({ order, me, canEdit, act }: { order: AnyOrder; me: string; canEdit: boolean; act: Act }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const done = order.workDone && typeof order.workDone === 'object' ? order.workDone : null;
  const items = autoWorkItems(order);
  const custom = String(order.workTask || '').trim();

  const run = async (body: Record<string, unknown>) => {
    setBusy(true);
    const ok = await act(body);
    setBusy(false);
    return ok;
  };

  return (
    <div
      onClick={(event) => event.stopPropagation()}
      className="flex flex-col gap-3 border-b border-slate-200 px-4 py-3.5 sm:flex-row sm:items-start sm:justify-between"
    >
      <div className="min-w-0 flex-1">
        <h5 className={`text-sm font-bold ${done ? 'text-emerald-800' : 'text-slate-900'}`}>
          {done ? '✓ Werk gedaan' : 'Wat moet er gebeuren'}
        </h5>
        <ul className={`mt-1.5 space-y-0.5 text-sm ${done ? 'text-slate-500 line-through decoration-emerald-400' : 'text-slate-900'}`}>
          {items.map((item, index) => <li key={index} className={item.startsWith('↳') ? 'pl-4 text-xs text-slate-600' : 'font-bold'}>{item.startsWith('↳') ? item : `• ${item}`}</li>)}
        </ul>
        {editing ? (
          <div className="mt-2 space-y-2">
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              maxLength={2000}
              rows={3}
              autoFocus
              placeholder="Bijv. eerst proefdruk laten zien, daarna snijden op 85 × 55 mm"
              className="w-full rounded-lg border border-slate-300 bg-white p-2 text-sm"
            />
            <div className="flex gap-2">
              <button type="button" disabled={busy} onClick={async () => { if (await run({ workTask: draft })) setEditing(false); }} className={`${btn} bg-slate-900 text-white hover:bg-slate-700`}>Opslaan</button>
              <button type="button" onClick={() => setEditing(false)} className={`${btn} border border-slate-300 bg-white text-slate-700`}>Annuleren</button>
            </div>
          </div>
        ) : (
          <>
            {custom && (
              <p className="mt-2 whitespace-pre-wrap rounded-lg border border-amber-200 bg-white px-3 py-2 text-sm font-semibold text-slate-900">
                <span className="mr-1 text-[10px] font-bold uppercase tracking-wider text-amber-800">Instructie:</span>{custom}
              </p>
            )}
            {canEdit && !done && (
              <button type="button" onClick={() => { setDraft(custom); setEditing(true); }} className="mt-2 text-xs font-bold text-slate-600 underline hover:text-slate-900">
                {custom ? 'Instructie aanpassen' : '+ Eigen instructie toevoegen'}
              </button>
            )}
          </>
        )}
      </div>
      {canEdit && (
        <div className="flex shrink-0 flex-col items-stretch gap-1 sm:items-end">
          {done ? (
            <>
              <span className="text-xs font-bold text-emerald-800">{[done.by, formatWhen(done.at)].filter(Boolean).join(' · ')}</span>
              <button type="button" disabled={busy} onClick={() => run({ workDone: false })} className={`${btn} border border-slate-300 bg-white text-slate-700 hover:bg-slate-50`}>
                ↺ Toch nog niet klaar
              </button>
            </>
          ) : (
            <button type="button" disabled={busy} onClick={() => run({ workDone: true })} className="min-h-[40px] rounded-lg bg-amber-500 px-6 text-base font-bold text-white shadow-sm hover:bg-amber-600 active:scale-[0.98] disabled:opacity-50">
              ✓ Gedaan
            </button>
          )}
          {!me && !done && <span className="text-[10px] text-slate-500">Tip: kies bovenin wie je bent, dan komt je naam erbij.</span>}
        </div>
      )}
    </div>
  );
}

/** Kleine voortgangsbalk voor in de kaartkop. */
export function ProgressMini({ order, compact = false }: { order: AnyOrder; compact?: boolean }) {
  const steps = orderProgress(order);
  const done = steps.filter((step) => step.done).length;
  const next = steps.find((step) => !step.done);
  return (
    <span className="flex items-center gap-2 text-[10px] font-bold text-slate-500" title={next ? `Volgende: ${next.label}` : 'Alles gedaan'}>
      <span className="flex gap-0.5">
        {steps.map((step) => <span key={step.key} className={`h-1.5 w-4 rounded-full ${step.done ? 'bg-emerald-500' : 'bg-slate-200'}`} />)}
      </span>
      {done}/{steps.length}{compact ? '' : next ? ` · nu: ${next.label}` : ' · klaar'}
    </span>
  );
}

/** Eén afvinklijst: wat is gedaan (met naam en tijd) en wat moet nog, in volgorde. */
export function ProgressChecklist({ order }: { order: AnyOrder }) {
  const steps = orderProgress(order);
  const doneCount = steps.filter((step) => step.done).length;
  const firstOpen = steps.findIndex((step) => !step.done);
  const help = helpRequestsOf(order).filter((item) => item.status === 'open' || item.status === 'accepted');
  return (
    <div className="space-y-2">
      <p className="flex items-baseline justify-between gap-2">
        <span className="text-xs font-bold text-slate-700">Voortgang</span>
        <span className="text-xs text-slate-500">{doneCount} van {steps.length} gedaan</span>
      </p>
      <ul className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
        {steps.map((step, index) => (
          <li key={step.key} className="flex gap-2 text-sm">
            <span aria-hidden="true" className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border text-[10px] font-bold ${step.done ? 'border-emerald-700 bg-emerald-700 text-white' : index === firstOpen ? 'border-slate-900 bg-white' : 'border-slate-300 bg-white'}`}>{step.done ? '✓' : ''}</span>
            <span className="min-w-0">
              <span className={step.done ? 'text-slate-500' : index === firstOpen ? 'font-semibold text-slate-900' : 'text-slate-800'}>{step.label}</span>
              <span className="sr-only">{step.done ? ' (gedaan)' : ' (nog doen)'}</span>
              {step.done && (step.who || step.when) && <span className="block text-[11px] text-slate-500">{[step.who, formatWhen(step.when)].filter(Boolean).join(' · ')}</span>}
              {!step.done && step.detail && <span className="block text-[11px] text-slate-500">{step.detail}</span>}
            </span>
          </li>
        ))}
        {help.map((item) => (
          <li key={item.id} className="flex gap-2 text-sm">
            <span aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 rounded border border-indigo-400 bg-indigo-100" />
            <span className="min-w-0">
              <span className="text-slate-800">Hulp: {item.to}</span>
              <span className="block text-[11px] text-slate-500">{item.message} · {item.status === 'open' ? 'wacht op antwoord' : 'geaccepteerd'}</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Bestand bij één productregel zetten vanuit de werkplaats (zelfde route als de QR-upload van de klant). */
export function LineUploadButton({ uploadToken, hasFile, onChanged }: { uploadToken: string; hasFile: boolean; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const upload = async (file: File | null) => {
    if (!file) return;
    setError('');
    const fileType = getUploadFileType(file);
    if (!fileType) { setError('Kies een PDF-, PNG- of JPG-bestand.'); return; }
    if (file.size > MAX_UPLOAD_BYTES) { setError(`Het bestand is groter dan ${MAX_UPLOAD_LABEL}.`); return; }
    setBusy(true);
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const response = await fetch(`/api/public/orders/${encodeURIComponent(uploadToken)}/product-files`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: { fileName: file.name, fileType, dataUrl } }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        setError(body.error || 'Uploaden is mislukt. Probeer het opnieuw.');
      } else {
        onChanged();
      }
    } catch {
      setError('De server is niet bereikbaar. Probeer het opnieuw.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="inline-flex flex-col items-end gap-1">
      <label className={`inline-flex min-h-[32px] cursor-pointer items-center rounded-md border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 focus-within:ring-2 focus-within:ring-slate-400 ${busy ? 'pointer-events-none opacity-60' : ''}`}>
        {busy ? 'Bezig met uploaden…' : hasFile ? 'Nog een bestand' : 'Bestand uploaden'}
        <input type="file" accept="application/pdf,image/png,image/jpeg" disabled={busy} onChange={(event) => { const file = event.target.files?.[0] || null; event.target.value = ''; void upload(file); }} className="sr-only" />
      </label>
      {error && <span role="alert" className="max-w-[14rem] text-right text-[11px] font-semibold text-rose-700">{error}</span>}
    </span>
  );
}

/** Regel met label links en waarde rechts, voor de gegevenskolom. */
export function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-sm">
      <span className="shrink-0 text-slate-500">{label}</span>
      <span className="min-w-0 text-right font-medium text-slate-900">{children}</span>
    </div>
  );
}

export interface ActionMenuItem { label: string; onClick: () => void; hidden?: boolean; tone?: 'rose' }

/** Uitklapknop met een korte lijst acties. Sluit bij een klik erbuiten of Escape. */
export function ActionMenu({ label, items }: { label: string; items: ActionMenuItem[] }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const shown = items.filter((item) => !item.hidden);
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => { if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  if (shown.length === 0) return null;
  return (
    <div ref={ref} className="relative">
      <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open} aria-haspopup="menu" className={`flex min-h-[40px] items-center gap-1.5 rounded-lg border px-3 text-sm font-semibold ${open ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-50'}`}>
        {label}
        <span aria-hidden="true" className={`text-[10px] transition-transform ${open ? 'rotate-180' : ''}`}>▼</span>
      </button>
      {open && (
        <div role="menu" className="absolute left-0 top-full z-20 mt-1 flex min-w-[13rem] flex-col rounded-lg border border-slate-300 bg-white p-1 shadow-lg">
          {shown.map((item) => (
            <button key={item.label} type="button" role="menuitem" onClick={() => { setOpen(false); item.onClick(); }} className={`min-h-[40px] rounded-md px-3 text-left text-sm font-medium hover:bg-slate-100 ${item.tone === 'rose' ? 'text-rose-800' : 'text-slate-900'}`}>
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Wat is er gedaan (met naam en tijd) en wat moet nog. */
export function ProgressPanel({ order }: { order: AnyOrder }) {
  const steps = orderProgress(order);
  const todo = steps.filter((step) => !step.done);
  const done = steps.filter((step) => step.done);
  const help = helpRequestsOf(order).filter((item) => item.status === 'open' || item.status === 'accepted');
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <section className="rounded-lg border border-amber-200 bg-amber-50/60 p-3">
        <h5 className="text-xs font-bold uppercase tracking-widest text-amber-900">Nog te doen ({todo.length + help.length})</h5>
        {todo.length + help.length === 0 ? (
          <p className="mt-2 text-sm font-bold text-emerald-800">Alles is gedaan ✓</p>
        ) : (
          <ul className="mt-2 space-y-1.5">
            {todo.map((step, index) => (
              <li key={step.key} className="flex gap-2 text-sm">
                <span className={`mt-0.5 h-4 w-4 shrink-0 rounded-full border-2 ${index === 0 ? 'border-amber-600 bg-amber-200' : 'border-amber-300'}`} />
                <span>
                  <strong className={index === 0 ? 'text-slate-900' : 'text-slate-700'}>{step.label}</strong>
                  {step.detail && <span className="block text-[11px] text-slate-600">{step.detail}</span>}
                </span>
              </li>
            ))}
            {help.map((item) => (
              <li key={item.id} className="flex gap-2 text-sm">
                <span className="mt-0.5 h-4 w-4 shrink-0 rounded-full border-2 border-indigo-400 bg-indigo-100" />
                <span>
                  <strong className="text-slate-900">Hulp: {item.to}</strong>
                  <span className="block text-[11px] text-slate-600">{item.message} · {item.status === 'open' ? 'wacht op antwoord' : 'geaccepteerd'}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="rounded-lg border border-emerald-200 bg-emerald-50/60 p-3">
        <h5 className="text-xs font-bold uppercase tracking-widest text-emerald-900">Al gedaan ({done.length})</h5>
        <ul className="mt-2 space-y-1.5">
          {done.map((step) => (
            <li key={step.key} className="flex gap-2 text-sm">
              <span className="mt-0.5 shrink-0 text-emerald-700">✓</span>
              <span>
                <strong className="text-slate-800">{step.label}</strong>
                {(step.who || step.when) && (
                  <span className="block text-[11px] text-slate-600">{[step.who, formatWhen(step.when)].filter(Boolean).join(' · ')}</span>
                )}
              </span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

/** Hulp vragen aan een collega; de collega accepteert of weigert. */
export function HelpRequestBox({ order, staff, me, isAdmin, canAsk, act }: { order: AnyOrder; staff: AnyOrder[]; me: string; isAdmin: boolean; canAsk: boolean; act: Act }) {
  const [to, setTo] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const requests = helpRequestsOf(order);
  const names = staff.map((member) => String(member.name)).filter((name) => name !== me);

  const send = async () => {
    if (!to || !message.trim()) return;
    setBusy(true);
    if (await act({ helpRequest: { action: 'create', to, message: message.trim() } })) {
      setMessage('');
    }
    setBusy(false);
  };

  return (
    <section className="rounded-lg border border-indigo-200 bg-indigo-50/50 p-3">
      <h5 className="text-xs font-bold uppercase tracking-widest text-indigo-900">Hulp vragen aan een collega</h5>
      {canAsk && (
        <div className="mt-2 space-y-2">
          <select value={to} onChange={(event) => setTo(event.target.value)} aria-label="Collega" className="min-h-[40px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm font-bold text-slate-800">
            <option value="">Kies een collega…</option>
            {names.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
          <div className="flex flex-wrap gap-1.5">
            {HELP_SUGGESTIONS.map((text) => (
              <button key={text} type="button" onClick={() => setMessage(text)} className="rounded-full border border-indigo-200 bg-white px-3 py-1.5 text-[11px] font-bold text-indigo-900 hover:bg-indigo-100">{text}</button>
            ))}
          </div>
          <textarea value={message} onChange={(event) => setMessage(event.target.value)} maxLength={500} rows={2} placeholder="Wat moet er gebeuren? Bijvoorbeeld: 200 flyers A5 printen en snijden." className="w-full rounded-lg border border-slate-300 bg-white p-2.5 text-sm" />
          <button type="button" disabled={busy || !to || !message.trim()} onClick={send} className={`${btn} bg-indigo-700 text-white hover:bg-indigo-800`}>
            {busy ? 'Versturen…' : '🙋 Hulp vragen'}
          </button>
        </div>
      )}
      {requests.length > 0 && (
        <ul className="mt-3 space-y-2">
          {[...requests].reverse().map((item) => {
            const status = HELP_STATUS[item.status] || HELP_STATUS.open;
            const mine = item.to === me || isAdmin;
            return (
              <li key={item.id} className="rounded-lg border border-slate-200 bg-white p-2.5 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold text-slate-900">{item.from} → {item.to}</span>
                  <span className={`rounded-md border px-2 py-0.5 text-[10px] font-bold ${status.tone}`}>{status.label}</span>
                </div>
                <p className="mt-1 text-slate-700">{item.message}</p>
                <p className="text-[10px] text-slate-400">{formatWhen(item.createdAt)}{item.reply ? ` · "${item.reply}"` : ''}</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {item.status === 'open' && mine && (
                    <>
                      <button type="button" onClick={() => act({ helpRequest: { action: 'accepted', id: item.id } })} className={`${btn} bg-emerald-700 text-white hover:bg-emerald-800`}>✓ Accepteren</button>
                      <button type="button" onClick={() => { const reply = window.prompt('Waarom lukt het niet? (mag leeg blijven)', ''); if (reply !== null) act({ helpRequest: { action: 'declined', id: item.id, reply } }); }} className={`${btn} border border-slate-300 bg-white text-slate-800 hover:bg-slate-50`}>Kan niet</button>
                    </>
                  )}
                  {item.status === 'accepted' && (mine || item.from === me) && (
                    <button type="button" onClick={() => act({ helpRequest: { action: 'done', id: item.id } })} className={`${btn} bg-slate-900 text-white hover:bg-slate-700`}>Klaar gemeld</button>
                  )}
                  {item.status === 'open' && (item.from === me || isAdmin) && (
                    <button type="button" onClick={() => act({ helpRequest: { action: 'cancel', id: item.id } })} className="min-h-[40px] rounded-lg px-3 text-xs font-bold text-slate-500 underline">Intrekken</button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** Extra info + extra bijlagen bij de productspecificatie; altijd direct zichtbaar. */
export function ExtraSpecBox({ order, me, canEdit, canFiles, canPrepress, act, onChanged }: { order: AnyOrder; me: string; canEdit: boolean; canFiles: boolean; canPrepress: boolean; act: Act; onChanged: () => void }) {
  const saved = String(order.extraInfo || '');
  const [text, setText] = useState(saved);
  const [dirty, setDirty] = useState(false);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const files: AnyOrder[] = (Array.isArray(order.extraFiles) ? order.extraFiles : []).filter((file: AnyOrder) => !file.printReady && !file.prepressOf);

  // Nieuwe versie van de server overschrijft alleen als je niet zelf aan het typen bent.
  useEffect(() => { if (!dirty) setText(saved); }, [saved, dirty]);

  const save = async () => {
    setBusy(true);
    if (await act({ extraInfo: text })) setDirty(false);
    setBusy(false);
  };

  const upload = async (list: FileList | null) => {
    if (!list || list.length === 0) return;
    setBusy(true);
    setError('');
    for (const file of Array.from(list)) {
      const fileType = getUploadFileType(file);
      if (!fileType) { setError(`${file.name}: alleen PDF, PNG of JPG.`); continue; }
      if (file.size > MAX_UPLOAD_BYTES) { setError(`${file.name}: maximaal ${MAX_UPLOAD_LABEL}.`); continue; }
      try {
        const dataUrl = await readFileAsDataUrl(file);
        const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}/attachments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ file: { fileName: file.name, fileType, dataUrl }, label: label.trim(), actingAs: me || undefined }),
        });
        if (!response.ok) setError(((await response.json().catch(() => ({}))) as any).error || `${file.name}: uploaden mislukt.`);
      } catch {
        setError(`${file.name}: uploaden mislukt.`);
      }
    }
    setLabel('');
    if (inputRef.current) inputRef.current.value = '';
    setBusy(false);
    onChanged();
  };

  const remove = async (file: AnyOrder) => {
    if (!window.confirm(`"${file.fileName}" verwijderen?`)) return;
    const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}/attachments/${encodeURIComponent(file.id)}${me ? `?actingAs=${encodeURIComponent(me)}` : ''}`, { method: 'DELETE', credentials: 'include' });
    if (!response.ok) window.alert(((await response.json().catch(() => ({}))) as any).error || 'Verwijderen mislukt.');
    onChanged();
  };

  return (
    <section className="space-y-3 rounded-lg border border-sky-200 bg-sky-50/60 p-3">
      <h5 className="text-xs font-bold uppercase tracking-widest text-sky-900">Extra info en bijlagen (intern)</h5>
      <div className="space-y-2">
        <textarea
          value={text}
          onChange={(event) => { setText(event.target.value); setDirty(true); }}
          disabled={!canEdit}
          maxLength={3000}
          rows={3}
          placeholder="Extra info voor de werkplaats: afwerking, snijden, kleur, bijzonderheden…"
          className="w-full rounded-lg border border-slate-300 bg-white p-2.5 text-sm disabled:bg-slate-50"
        />
        {canEdit && dirty && (
          <div className="flex gap-2">
            <button type="button" disabled={busy} onClick={save} className={`${btn} bg-sky-700 text-white hover:bg-sky-800`}>Opslaan</button>
            <button type="button" onClick={() => { setText(saved); setDirty(false); }} className="min-h-[40px] rounded-lg px-3 text-xs font-bold text-slate-500 underline">Annuleren</button>
          </div>
        )}
      </div>

      {files.length > 0 && (
        <ul className="space-y-2">
          {files.map((file) => {
            const url = `/api/orders/${encodeURIComponent(order.id)}/files/${encodeURIComponent(file.id)}`;
            return (
              <li key={file.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-slate-200 bg-white p-2">
                <FileThumb remoteUrl={url} fileName={file.fileName} fileType={file.fileType} size={56} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-bold text-slate-800" title={file.fileName}>{file.fileName}</p>
                  <p className="text-[11px] text-slate-500">{file.label ? `${file.label} · ` : ''}{file.by ? `${file.by} · ` : ''}{formatWhen(file.uploadedAt)}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {canFiles && <ImposeButton order={order} fileName={file.fileName} load={() => fetchOrderFile(url, file.fileName)} productName={file.fileName} size="large" me={me} canPrepress={canPrepress} onChanged={onChanged} />}
                  <a href={url} className="inline-flex min-h-[40px] items-center rounded-lg bg-sky-700 px-4 text-sm font-bold text-white hover:bg-sky-800">Open</a>
                  {canFiles && <button type="button" onClick={() => remove(file)} aria-label={`${file.fileName} verwijderen`} className="min-h-[40px] rounded-lg border border-slate-300 bg-white px-3 text-sm font-bold text-slate-600 hover:bg-rose-50">🗑</button>}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {canFiles && (
        <div className="space-y-2 rounded-lg border border-dashed border-sky-300 bg-white p-2.5">
          <input value={label} onChange={(event) => setLabel(event.target.value)} maxLength={200} placeholder="Korte omschrijving (optioneel), bijvoorbeeld: snijlijn" className="w-full rounded-lg border border-slate-300 px-2.5 py-2 text-sm" />
          <input ref={inputRef} type="file" multiple accept="application/pdf,image/png,image/jpeg" disabled={busy} onChange={(event) => upload(event.target.files)} className="block w-full text-sm file:mr-3 file:min-h-[40px] file:rounded-lg file:border-0 file:bg-sky-700 file:px-4 file:text-sm file:font-bold file:text-white" />
          <p className="text-[11px] text-slate-500">PDF, PNG of JPG, maximaal {MAX_UPLOAD_LABEL} per bestand. De klant ziet deze bijlagen niet.</p>
          {busy && <p className="text-[11px] font-bold text-sky-800">Bezig…</p>}
          {error && <p className="text-[11px] font-bold text-rose-700">{error}</p>}
        </div>
      )}
    </section>
  );
}

/** Melding voor de ingelogde medewerker: hulpvragen die op antwoord wachten en hulp die je hebt toegezegd. */
export function MyHelpBanner({ orders, me, onOpenOrder, act }: { orders: AnyOrder[]; me: string; onOpenOrder: (order: AnyOrder) => void; act: (orderId: string, body: Record<string, unknown>) => Promise<boolean> }) {
  if (!me) return null;
  const rows: Array<{ order: AnyOrder; item: any }> = [];
  for (const order of orders) for (const item of helpRequestsOf(order)) if (item.to === me && (item.status === 'open' || item.status === 'accepted')) rows.push({ order, item });
  if (rows.length === 0) return null;
  rows.sort((a, b) => Number(b.item.status === 'open') - Number(a.item.status === 'open'));
  return (
    <section className="rounded-2xl border-2 border-indigo-300 bg-indigo-50 p-3" aria-live="polite">
      <h4 className="text-sm font-bold text-indigo-900">🙋 {rows.filter((row) => row.item.status === 'open').length > 0 ? `${me}, collega's vragen om hulp` : `${me}, hier help je mee`}</h4>
      <ul className="mt-2 space-y-2">
        {rows.map(({ order, item }) => (
          <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white p-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-bold text-slate-900">{item.from}: {item.message}</p>
              <button type="button" onClick={() => onOpenOrder(order)} className="text-[11px] font-bold text-indigo-800 underline">Opdracht {order.order_number || order.id} · {order.contact_person || order.clientName}</button>
            </div>
            <div className="flex gap-2">
              {item.status === 'open' ? (
                <>
                  <button type="button" onClick={() => act(order.id, { helpRequest: { action: 'accepted', id: item.id } })} className={`${btn} bg-emerald-700 text-white hover:bg-emerald-800`}>✓ Accepteren</button>
                  <button type="button" onClick={() => { const reply = window.prompt('Waarom lukt het niet? (mag leeg blijven)', ''); if (reply !== null) act(order.id, { helpRequest: { action: 'declined', id: item.id, reply } }); }} className={`${btn} border border-slate-300 bg-white text-slate-800 hover:bg-slate-50`}>Kan niet</button>
                </>
              ) : (
                <button type="button" onClick={() => act(order.id, { helpRequest: { action: 'done', id: item.id } })} className={`${btn} bg-slate-900 text-white hover:bg-slate-700`}>Klaar gemeld</button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

const toBase64 = (bytes: Uint8Array) => {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
};

/** Ingeslagen vellen die klaar zijn om te printen. */
export function PrintReadyBox({ order, canFiles, me, onChanged }: { order: AnyOrder; canFiles: boolean; me: string; onChanged: () => void }) {
  const files: AnyOrder[] = (Array.isArray(order.extraFiles) ? order.extraFiles : []).filter((file: AnyOrder) => file.printReady);
  if (files.length === 0) return null;
  const remove = async (file: AnyOrder) => {
    if (!window.confirm(`"${file.fileName}" verwijderen?`)) return;
    const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}/attachments/${encodeURIComponent(file.id)}${me ? `?actingAs=${encodeURIComponent(me)}` : ''}`, { method: 'DELETE', credentials: 'include' });
    if (!response.ok) window.alert(((await response.json().catch(() => ({}))) as any).error || 'Verwijderen mislukt.');
    onChanged();
  };
  return (
    <section className="space-y-2 rounded-lg border-2 border-emerald-400 bg-emerald-50 p-3">
      <h5 className="text-sm font-bold uppercase tracking-wide text-emerald-900">✓ Klaar om te printen</h5>
      {files.map((file) => {
        const url = `/api/orders/${encodeURIComponent(order.id)}/files/${encodeURIComponent(file.id)}`;
        return (
          <div key={file.id} className="space-y-2 rounded-lg bg-white p-3">
            <div className="flex items-center gap-3">
              <FileThumb remoteUrl={url} fileName={file.fileName} fileType={file.fileType} size={56} />
              <div className="min-w-0 flex-1">
                <p className="break-words text-sm font-bold text-slate-900">{file.fileName}</p>
                <p className="text-[11px] text-slate-600">{file.label ? `${file.label} · ` : ''}{file.by ? `${file.by} · ` : ''}{formatWhen(file.uploadedAt)}</p>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <a href={url} className="inline-flex min-h-[40px] items-center rounded-lg bg-emerald-700 px-5 text-sm font-bold text-white hover:bg-emerald-800">⬇ Downloaden en printen</a>
              {canFiles && <button type="button" onClick={() => remove(file)} className="min-h-[40px] rounded-lg border border-slate-300 bg-white px-4 text-sm font-bold text-slate-600 hover:bg-rose-50">Verwijderen</button>}
            </div>
          </div>
        );
      })}
    </section>
  );
}

const PAPER_FOR_CHECK = [
  { id: 'A8', width: 52, height: 74 }, { id: 'A7', width: 74, height: 105 }, { id: 'A6', width: 105, height: 148 },
  { id: 'A5', width: 148, height: 210 }, { id: 'A4', width: 210, height: 297 }, { id: 'A3', width: 297, height: 420 },
];

async function sendJson(path: string, body: Record<string, unknown>, me: string, method = 'POST'): Promise<string | null> {
  const response = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ ...body, actingAs: me || undefined }) });
  if (!response.ok) return ((await response.json().catch(() => ({}))) as any).error || 'Opslaan is mislukt.';
  return null;
}

/** Bewaart een ingeslagen vel bij de opdracht als "klaar om te printen". Geeft een foutmelding terug als het niet lukt. */
async function savePrintReady(order: AnyOrder, me: string, onChanged: () => void, pdf: Uint8Array, fileName: string, note: string): Promise<string | null> {
  if (pdf.length > 20 * 1024 * 1024) return 'Het bestand is groter dan 20 MB en kan niet bij de opdracht worden bewaard. Download de pdf.';
  try {
    const failure = await sendJson(`/api/orders/${encodeURIComponent(order.id)}/attachments`, { file: { fileName, fileType: 'application/pdf', dataUrl: `data:application/pdf;base64,${toBase64(pdf)}` }, label: note, printReady: true }, me);
    if (!failure) onChanged();
    return failure;
  } catch {
    return 'De server is niet bereikbaar.';
  }
}

/** Haalt een bestand op dat bij de opdracht hoort. */
export async function fetchOrderFile(url: string, fileName: string): Promise<File> {
  const response = await fetch(url, { credentials: 'include' });
  if (!response.ok) throw new Error(((await response.json().catch(() => ({}))) as any).error || 'Het bestand kon niet worden opgehaald.');
  const blob = await response.blob();
  return new File([blob], fileName, { type: blob.type });
}

export const orderFileUrl = (order: AnyOrder, fileId: string) => `/api/orders/${encodeURIComponent(order.id)}/files/${encodeURIComponent(fileId)}`;

/** Hoeveel stuks er gedrukt moeten worden: "1× Flyers — Oplage: 500" uit de webshop zijn er 500. */
export function printRun(line: AnyOrder): number {
  const run = /oplage:\s*(\d{1,3}(?:\.\d{3})+|\d+)/i.exec(String(line.description || ''));
  return Math.max(1, Math.round((Number(line.quantity) || 1) * (run ? Number(run[1].replace(/\./g, '')) : 1)));
}

/** Klein formaat voor in de productregel, groot voor naast andere knoppen. */
const IMPOSE_SIZES = {
  small: 'min-h-[32px] rounded-md px-3 text-xs',
  large: 'min-h-[40px] rounded-lg px-4 text-sm',
};

/** Een tool over het hele scherm, met het bestand van de opdracht erin. */
function ToolScreen({ label, children }: { label: string; children: ReactNode }) {
  useEffect(() => {
    const before = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = before; };
  }, []);
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={label} className="fixed inset-0 z-50 overflow-y-auto bg-slate-100">
      {children}
    </div>,
    document.body,
  );
}

/** De vorm van de sticker volgens de omschrijving op de bon; de medewerker kan hem in de snijlijn-maker altijd wijzigen. */
export function stickerShape(text: string, widthMm?: number, heightMm?: number): SnijlijnType {
  const same = !!widthMm && widthMm === heightMm;
  if (/vrije vorm|contour|uitgesneden|op vorm/i.test(text) || !widthMm || !heightMm) return 'free';
  if (/\b(afgeronde|ronde) hoeken\b|afgeronde rechthoek/i.test(text)) return 'rrect';
  if (/\b(rond|ronde|cirkel|ovaal|ovale)\b/i.test(text)) return same ? 'circle' : 'ellipse';
  return same ? 'square' : 'rect';
}

/** Knoppen bij een bestand van een opdracht: haalt het op en opent het direct in het imposeerscherm, de nestingtool of de snijlijn-maker. */
export function ImposeButton({ order, fileName, load, productName, widthMm, heightMm, bleedMm, quantity, size = 'small', me, canPrepress, onChanged }: {
  order: AnyOrder;
  fileName: string;
  load: () => Promise<File>;
  productName?: string;
  /** Eindformaat volgens de opdracht; onbekend = het formaat van de pdf. */
  widthMm?: number;
  heightMm?: number;
  /** Afloop die zeker rondom in het bestand zit; anders wordt die uit de pdf gelezen. */
  bleedMm?: number;
  /** Aantal stuks dat gedrukt moet worden, voor de nestingtool. */
  quantity?: number;
  size?: keyof typeof IMPOSE_SIZES;
  me: string;
  canPrepress: boolean;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState<'' | 'impose' | 'nest' | 'cut'>('');
  const [error, setError] = useState('');
  const [nesting, setNesting] = useState<NestingSource[] | null>(null);
  const [cutting, setCutting] = useState<{ file: File; widthMm?: number; heightMm?: number; bleedMm?: number } | null>(null);
  const [artwork, setArtwork] = useState<{ file: File; width?: number; height?: number; sourceBleedMm: number } | null>(null);

  const open = async (tool: 'impose' | 'nest' | 'cut') => {
    setBusy(tool);
    setError('');
    try {
      const file = await load();
      const known = Number(widthMm) > 0 && Number(heightMm) > 0;
      let width = known ? Number(widthMm) : undefined, height = known ? Number(heightMm) : undefined;
      if (tool === 'nest') {
        setNesting([{ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()), quantity, widthMm: width, heightMm: height, bleedMm, label: String(order.order_number || order.id) }]);
        return;
      }
      let sourceBleedMm = 0;
      // Ligt het ontwerp anders dan het product op de bon, dan volgt het vel het ontwerp.
      if (file.type === 'application/pdf') {
        const { inspectPdfArtwork } = await import('../utils/imposition');
        const found = await inspectPdfArtwork(new Uint8Array(await file.arrayBuffer()), width, height);
        width = found.widthMm;
        height = found.heightMm;
        sourceBleedMm = bleedMm ?? found.sourceBleedMm;
      } else if (width && height) {
        const image = await createImageBitmap(file);
        if (image.width > image.height !== width > height) [width, height] = [height, width];
        image.close();
      }
      if (tool === 'cut') {
        // De snijlijn-maker werkt met 0,5 tot 3 mm afloop, in stappen van een halve mm.
        const inFile = file.type === 'application/pdf' ? sourceBleedMm : bleedMm ?? 0;
        const keep = Math.min(3, Math.floor(inFile * 2 + 0.1) / 2);
        let art = file;
        if (keep > 0 && file.type === 'application/pdf') {
          const { cropPdfToBleed } = await import('../utils/imposition');
          art = new File([await cropPdfToBleed(new Uint8Array(await file.arrayBuffer()), inFile, keep)], file.name, { type: file.type });
        }
        setCutting({ file: art, widthMm: width, heightMm: height, bleedMm: keep || undefined });
        return;
      }
      setArtwork({ file, width, height, sourceBleedMm });
    } catch (reason) {
      setError(reason instanceof TypeError ? 'Het bestand kon niet worden opgehaald. Probeer het opnieuw.' : reason instanceof Error ? reason.message : 'Het bestand kon niet worden geopend.');
    } finally {
      setBusy('');
    }
  };

  return (
    <>
      <button type="button" disabled={!canPrepress || !!busy} onClick={() => open('impose')} title={canPrepress ? `${fileName} openen in Imposeren` : 'Imposeren mag alleen met het recht “Pre-press”. Vraag de beheerder.'} className={`inline-flex items-center justify-center bg-[#e31c24] font-bold text-white hover:bg-[#b8141a] disabled:opacity-50 ${IMPOSE_SIZES[size]}`}>
        {busy === 'impose' ? 'Bestand ophalen…' : 'Imposeren'}
      </button>
      <button type="button" disabled={!canPrepress || !!busy} onClick={() => open('nest')} title={canPrepress ? `${fileName} openen in Impositie en nesting` : 'Nesting mag alleen met het recht “Pre-press”. Vraag de beheerder.'} className={`inline-flex items-center justify-center bg-slate-900 font-bold text-white hover:bg-slate-700 disabled:opacity-50 ${IMPOSE_SIZES[size]}`}>
        {busy === 'nest' ? 'Bestand ophalen…' : 'Nesting'}
      </button>
      <button type="button" disabled={!canPrepress || !!busy} onClick={() => open('cut')} title={canPrepress ? `${fileName} openen in de snijlijn-maker` : 'De snijlijn-maker mag alleen met het recht “Pre-press”. Vraag de beheerder.'} className={`inline-flex items-center justify-center bg-[#c4006a] font-bold text-white hover:bg-[#9d0055] disabled:opacity-50 ${IMPOSE_SIZES[size]}`}>
        {busy === 'cut' ? 'Bestand ophalen…' : 'Snijlijn'}
      </button>
      {error && <p role="alert" className="w-full text-xs font-semibold text-rose-700">{error}</p>}
      {nesting && (
        <Suspense fallback={null}>
          <ToolScreen label={`Nesting van ${nesting[0].name}`}>
            <NestingTool initial={nesting} onPrintReady={(pdf, name, note) => savePrintReady(order, me, onChanged, pdf, name, note)} onClose={() => setNesting(null)} />
          </ToolScreen>
        </Suspense>
      )}
      {cutting && (
        <Suspense fallback={null}>
          <ToolScreen label={`Snijlijn van ${cutting.file.name}`}>
            <div className="p-4 sm:p-6">
              <SnijlijnMaker
                initial={{ ...cutting, quantity, type: stickerShape(productName || '', cutting.widthMm, cutting.heightMm), material: /transparant|doorzichtig/i.test(productName || '') ? 'transparant' : 'wit' }}
                onPrintReady={(pdf, name, note) => savePrintReady(order, me, onChanged, pdf, name, note)}
                onBack={() => setCutting(null)}
              />
            </div>
          </ToolScreen>
        </Suspense>
      )}
      {artwork && (
        <Suspense fallback={null}>
          <ImpositionModal
            file={artwork.file}
            fileName={artwork.file.name}
            fileType={artwork.file.type}
            productName={productName}
            defaultWidthMm={artwork.width}
            defaultHeightMm={artwork.height}
            sourceBleedMm={artwork.sourceBleedMm}
            defaultBleedMm={Math.min(3, artwork.sourceBleedMm)}
            onPrintReady={(pdf, name, note) => savePrintReady(order, me, onChanged, pdf, name, note)}
            onClose={() => setArtwork(null)}
          />
        </Suspense>
      )}
    </>
  );
}

/** Imposeren van een bestand van de klant: het op maat gezette bestand als dat er is, anders het origineel. */
export function CustomerFileImposeButton({ order, file, widthMm, heightMm, ...rest }: { order: AnyOrder; file: AnyOrder; widthMm?: number; heightMm?: number; quantity?: number; size?: 'small' | 'large'; me: string; canPrepress: boolean; onChanged: () => void }) {
  const processed = file.prepress?.processedId ? (Array.isArray(order.extraFiles) ? order.extraFiles : []).find((item: AnyOrder) => item.id === file.prepress.processedId) : undefined;
  const source = processed || file;
  return (
    <ImposeButton
      order={order}
      fileName={source.fileName}
      load={() => fetchOrderFile(orderFileUrl(order, source.id), source.fileName)}
      productName={file.productName || order.selectedProductName}
      widthMm={widthMm}
      heightMm={heightMm}
      bleedMm={processed ? Number(file.prepress.bleedMm) || 0 : undefined}
      {...rest}
    />
  );
}

/** Bestanden van de klant: pre-press check (origineel blijft bewaard) en imposeren. */
export function CustomerFilesBox({ order, lines, me, canPrepress, onChanged }: { order: AnyOrder; lines: AnyOrder[]; me: string; canPrepress: boolean; onChanged: () => void }) {
  const [check, setCheck] = useState<{ file: AnyOrder; blob: File; width: number; height: number } | null>(null);
  const [sizeChoice, setSizeChoice] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const files: AnyOrder[] = Array.isArray(order.customerFiles) ? order.customerFiles : [];
  const extra: AnyOrder[] = Array.isArray(order.extraFiles) ? order.extraFiles : [];
  if (files.length === 0) return null;
  const fileUrl = (id: string) => orderFileUrl(order, id);

  const knownSize = (file: AnyOrder, line?: AnyOrder) => {
    const w = Number(line?.widthMm || order.customWidth);
    const h = Number(line?.heightMm || order.customHeight);
    return w > 0 && h > 0 ? { width: w, height: h } : null;
  };
  const detectedId = (file: AnyOrder) => {
    const match = /(?:^|[^a-z0-9])a\s?([3-8])(?![0-9])/i.exec(String(file.productName || order.selectedProductName || ''));
    return match ? `A${match[1]}` : '';
  };

  const startCheck = async (file: AnyOrder, line?: AnyOrder) => {
    setMessage('');
    setBusyId(file.id);
    try {
      const response = await fetch(fileUrl(file.id), { credentials: 'include' });
      if (!response.ok) throw new Error('Het bestand kon niet worden opgehaald.');
      const blob = await response.blob();
      const chosen = sizeChoice[file.id] || (knownSize(file, line) ? 'order' : detectedId(file) || 'A4');
      const size = chosen === 'order' ? knownSize(file, line)! : PAPER_FOR_CHECK.find((item) => item.id === chosen)!;
      setCheck({ file, blob: new File([blob], file.fileName, { type: file.fileType || blob.type }), width: size.width, height: size.height });
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'De pre-press check kon niet worden gestart.');
    } finally {
      setBusyId(null);
    }
  };

  const post = (path: string, body: Record<string, unknown>, method = 'POST') => sendJson(path, body, me, method);

  const finishCheck = async (outcome: { ok: boolean; note: string; file?: File; bleedMm?: number }) => {
    if (!check) return;
    const target = check.file;
    setCheck(null);
    setBusyId(target.id);
    let failure: string | null;
    if (outcome.file) {
      if (outcome.file.size > 20 * 1024 * 1024) failure = 'Het op maat gezette bestand is groter dan 20 MB. Gebruik het origineel.';
      else {
        const dataUrl = await readFileAsDataUrl(outcome.file);
        failure = await post(`/api/orders/${encodeURIComponent(order.id)}/attachments`, { file: { fileName: outcome.file.name, fileType: 'application/pdf', dataUrl }, label: 'Pre-press: op maat gezet', prepressOf: target.id, prepressOk: outcome.ok, prepressNote: outcome.note, prepressBleedMm: outcome.bleedMm });
      }
    } else {
      failure = await post(`/api/orders/${encodeURIComponent(order.id)}`, { prepressCheck: { fileId: target.id, ok: outcome.ok, note: outcome.note } }, 'PUT');
    }
    setBusyId(null);
    setMessage(failure || 'Pre-press check bewaard. Het origineel blijft bewaard. Je kunt nu imposeren.');
    onChanged();
  };

  return (
    <section className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
      <h5 className="text-xs font-bold uppercase tracking-widest text-slate-700">Bestanden van de klant</h5>
      <p className="text-[11px] text-slate-500">Je kunt elk bestand direct imposeren. Een pre-press check vooraf zet het precies op maat. Het originele bestand blijft altijd bewaard.</p>
      {message && <p role="status" className="rounded-lg border border-slate-200 bg-white p-2 text-xs font-semibold text-slate-800">{message}</p>}
      {files.map((file) => {
        const line = lines.find((item) => item.id && item.id === file.productLineId);
        const prepress = file.prepress;
        const processed = prepress?.processedId ? extra.find((item) => item.id === prepress.processedId) : undefined;
        const known = knownSize(file, line);
        const detected = detectedId(file);
        const choice = sizeChoice[file.id] || (known ? 'order' : detected || 'A4');
        const chosenSize = choice === 'order' ? known : PAPER_FOR_CHECK.find((item) => item.id === choice);
        // Zonder formaat op de opdracht en zonder eigen keuze is het formaat van de pdf zelf het beste begin.
        const imposeSize = known || detected || prepress || sizeChoice[file.id] ? chosenSize : undefined;
        return (
          <div key={file.id} className="space-y-3 rounded-lg bg-white p-3">
            <div className="flex items-center gap-3">
              <FileThumb remoteUrl={fileUrl(file.id)} fileName={file.fileName} fileType={file.fileType} size={56} />
              <div className="min-w-0 flex-1">
                <p className="break-words text-sm font-bold text-slate-900" title={file.fileName}>{file.fileName}</p>
                <p className="text-[11px] text-slate-500">
                  {file.productName ? `${file.productName} · ${file.productQuantity} stuks` : file.side === 'back' ? 'Achterzijde' : 'Voorzijde'} · {(file.size / (1024 * 1024)).toFixed(2)} MB · {new Date(file.uploadedAt).toLocaleDateString('nl-NL')}
                </p>
              </div>
            </div>

            <div className={`rounded-lg border p-2.5 text-xs ${prepress ? (prepress.ok ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-amber-200 bg-amber-50 text-amber-900') : 'border-slate-200 bg-slate-50 text-slate-700'}`}>
              {prepress ? (
                <>
                  <p className="font-bold">{prepress.ok ? '✓ Pre-press check gedaan' : '⚠ Pre-press check gedaan, met aandachtspunten'} · {processed ? 'op maat gezet' : 'origineel gebruikt'}</p>
                  <p className="mt-0.5">{[prepress.by, formatWhen(prepress.at)].filter(Boolean).join(' · ')}{prepress.note ? ` · ${prepress.note}` : ''}</p>
                </>
              ) : (
                <p className="font-bold">Nog geen pre-press check gedaan.</p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              <label className="flex items-center gap-2 font-bold text-slate-600">
                Formaat voor de check
                <select value={choice} onChange={(event) => setSizeChoice((current) => ({ ...current, [file.id]: event.target.value }))} className="min-h-[40px] rounded-lg border border-slate-300 bg-white px-2 text-sm font-bold text-slate-900">
                  {known && <option value="order">Zoals in de opdracht ({known.width} × {known.height} mm)</option>}
                  {PAPER_FOR_CHECK.map((item) => <option key={item.id} value={item.id}>{item.id} ({item.width} × {item.height} mm)</option>)}
                </select>
              </label>
            </div>

            <div className="grid gap-2 sm:grid-cols-2">
              <button type="button" disabled={!canPrepress || busyId === file.id} onClick={() => startCheck(file, line)} className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 text-sm font-bold text-white hover:bg-slate-700 disabled:opacity-50">
                {busyId === file.id ? 'Bezig…' : prepress ? '🔍 Check opnieuw' : '🔍 Pre-press check'}
              </button>
              <CustomerFileImposeButton order={order} file={file} widthMm={imposeSize?.width} heightMm={imposeSize?.height} quantity={line ? printRun(line) : Number(file.productQuantity || order.clientQuantity) || 1} size="large" me={me} canPrepress={canPrepress} onChanged={onChanged} />
              <a href={fileUrl(file.id)} className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 text-sm font-bold text-slate-800 hover:bg-slate-50">⬇ Origineel downloaden</a>
            </div>
            {processed && <a href={fileUrl(processed.id)} className="inline-block text-[11px] font-bold text-slate-700 underline">Op maat gezet bestand downloaden ({processed.fileName})</a>}
            {!canPrepress && <p className="text-[11px] text-slate-500">Check en imposeren mogen alleen met het recht “Pre-press”. Vraag de beheerder.</p>}
          </div>
        );
      })}
      {check && (
        <TicketPrepressModal
          file={check.blob}
          description={String(check.file.productName || order.selectedProductName || 'Product')}
          category="Flyer"
          widthMm={check.width}
          heightMm={check.height}
          doneLabel={`✓ Klaar: zet op ${check.width} × ${check.height} mm en bewaar voor imposeren`}
          originalLabel="Origineel gebruiken (niet aanpassen)"
          onClose={() => setCheck(null)}
          onDone={finishCheck}
        />
      )}
    </section>
  );
}
