import { useState } from 'react';
import QRCode from 'qrcode';
import { FINISH_CHECKLIST, REPRINT_CAUSES, reprintsOf, scanUrl, type ReprintKind } from '../utils/production';
import { statusLabel, orderLines } from '../utils/statuses';
import { BRANCH_DETAILS } from '../utils/branches';

type AnyOrder = Record<string, any>;

const euro = (value: number) => `€ ${value.toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const when = (value?: string) => (value ? new Date(value).toLocaleString('nl-NL', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const orderNo = (order: AnyOrder) => String(order.order_number || order.id || '');

function Modal({ title, children, onClose }: { title: string; children: React.ReactNode; onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-[90] flex items-end justify-center bg-slate-900/60 p-3 sm:items-center" role="dialog" aria-modal="true" aria-label={title} onClick={onClose}>
      <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl" onClick={(event) => event.stopPropagation()}>
        <h2 className="mb-3 text-lg font-extrabold text-slate-900">{title}</h2>
        {children}
      </div>
    </div>
  );
}

/** Afrondchecklist: pas na afvinken gaat de opdracht naar "Klaar voor afhalen" of "Afgerond". */
export function FinishChecklistDialog({ order, targetLabel, onConfirm, onCancel, offerReadySlip = false }: {
  order: AnyOrder;
  targetLabel: string;
  /** printSlip: de medewerker wil de Klaar bon printen (alleen als offerReadySlip). */
  onConfirm: (checklist: Record<string, boolean>, printSlip: boolean) => void;
  onCancel: () => void;
  offerReadySlip?: boolean;
}) {
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [printSlip, setPrintSlip] = useState(true);
  const allDone = FINISH_CHECKLIST.every((item) => checked[item.key]);
  return (
    <Modal title="Afrondchecklist" onClose={onCancel}>
      <p className="mb-4 text-sm text-slate-600">
        Opdracht <b>{orderNo(order)}</b> ({order.clientName || 'klant'}) gaat naar <b>{targetLabel}</b>. Vink af wat gedaan is.
      </p>
      <ul className="space-y-2">
        {FINISH_CHECKLIST.map((item) => (
          <li key={item.key}>
            <label className="flex min-h-[52px] cursor-pointer items-center gap-3 rounded-xl border border-slate-200 px-4 text-base font-bold text-slate-800 has-[:checked]:border-emerald-500 has-[:checked]:bg-emerald-50">
              <input type="checkbox" className="h-6 w-6 accent-emerald-600" checked={Boolean(checked[item.key])} onChange={(event) => setChecked((current) => ({ ...current, [item.key]: event.target.checked }))} />
              {item.label}
            </label>
          </li>
        ))}
      </ul>
      {offerReadySlip && (
        <label className="mt-4 flex cursor-pointer items-center gap-3 rounded-xl bg-slate-50 px-4 py-3 text-sm font-bold text-slate-700">
          <input type="checkbox" className="h-5 w-5 accent-slate-900" checked={printSlip} onChange={(event) => setPrintSlip(event.target.checked)} />
          Klaar bon printen (klantnaam en contactgegevens op de opdracht)
        </label>
      )}
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="min-h-[48px] rounded-xl border border-slate-300 px-4 text-sm font-bold text-slate-700 hover:bg-slate-50">Annuleren</button>
        <button type="button" disabled={!allDone} onClick={() => onConfirm(Object.fromEntries(FINISH_CHECKLIST.map((item) => [item.key, true])), offerReadySlip && printSlip)} className="min-h-[48px] rounded-xl bg-emerald-600 px-5 text-sm font-black text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-40">
          Alles gedaan
        </button>
      </div>
    </Modal>
  );
}

/** Herdruk of klacht vastleggen: wat ging er mis, waardoor, hoeveel en wat kostte het (schatting). */
export function ReprintDialog({ order, onSave, onCancel }: {
  order: AnyOrder;
  onSave: (reprint: { kind: ReprintKind; cause: string; description: string; quantity?: number; cost?: number }) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [kind, setKind] = useState<ReprintKind>('herdruk');
  const [cause, setCause] = useState('');
  const [description, setDescription] = useState('');
  const [quantity, setQuantity] = useState('');
  const [cost, setCost] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const submit = async () => {
    const qty = quantity.trim() ? Number(quantity) : undefined;
    const amount = cost.trim() ? Number(cost.replace(',', '.')) : undefined;
    if (!cause) return setError('Kies een oorzaak.');
    if (!description.trim()) return setError('Beschrijf kort wat er misging.');
    if (qty !== undefined && (!Number.isInteger(qty) || qty < 0)) return setError('Vul een heel aantal in.');
    if (amount !== undefined && (!Number.isFinite(amount) || amount < 0)) return setError('Vul een geldig bedrag in, bijv. 12,50.');
    setSaving(true);
    const ok = await onSave({ kind, cause, description: description.trim(), ...(qty !== undefined ? { quantity: qty } : {}), ...(amount !== undefined ? { cost: amount } : {}) });
    setSaving(false);
    if (!ok) setError('Opslaan mislukt.');
  };

  const field = 'w-full rounded-xl border border-slate-200 px-3 py-2.5 text-sm';
  return (
    <Modal title={`Herdruk / klacht · ${orderNo(order)}`} onClose={onCancel}>
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Soort">
          {(['herdruk', 'klacht'] as const).map((value) => (
            <button key={value} type="button" role="radio" aria-checked={kind === value} onClick={() => setKind(value)} className={`min-h-[44px] rounded-xl border text-sm font-extrabold ${kind === value ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-200 bg-white text-slate-700'}`}>
              {value === 'herdruk' ? 'Herdruk' : 'Klacht'}
            </button>
          ))}
        </div>
        <label className="block text-xs font-bold text-slate-600">Oorzaak
          <select value={cause} onChange={(event) => setCause(event.target.value)} className={`${field} mt-1`}>
            <option value="">— kies —</option>
            {REPRINT_CAUSES.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </label>
        <label className="block text-xs font-bold text-slate-600">Wat ging er mis?
          <textarea value={description} onChange={(event) => setDescription(event.target.value)} maxLength={1000} rows={3} className={`${field} mt-1`} placeholder="Bijv. kleur te donker, verkeerd gesneden, klant ontving te weinig." />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="block text-xs font-bold text-slate-600">Aantal opnieuw
            <input inputMode="numeric" value={quantity} onChange={(event) => setQuantity(event.target.value)} className={`${field} mt-1`} placeholder="bijv. 250" />
          </label>
          <label className="block text-xs font-bold text-slate-600">Geschat verlies (€)
            <input inputMode="decimal" value={cost} onChange={(event) => setCost(event.target.value)} className={`${field} mt-1`} placeholder="bijv. 35,00" />
          </label>
        </div>
        {error && <p role="alert" className="text-xs font-bold text-rose-700">{error}</p>}
      </div>
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="min-h-[48px] rounded-xl border border-slate-300 px-4 text-sm font-bold text-slate-700 hover:bg-slate-50">Annuleren</button>
        <button type="button" onClick={submit} disabled={saving} className="min-h-[48px] rounded-xl bg-slate-900 px-5 text-sm font-black text-white hover:bg-slate-700 disabled:opacity-50">{saving ? 'Opslaan…' : 'Vastleggen'}</button>
      </div>
    </Modal>
  );
}

/** Lijst van herdrukken/klachten op de orderkaart. */
export function ReprintList({ order, onRemove }: { order: AnyOrder; onRemove?: (id: string) => void }) {
  const list = reprintsOf(order);
  if (!list.length) return null;
  return (
    <div className="rounded-xl border border-orange-200 bg-orange-50/60 p-3">
      <p className="mb-2 text-[10px] font-extrabold uppercase tracking-wide text-orange-800">Herdrukken en klachten ({list.length})</p>
      <ul className="space-y-1.5">
        {list.map((item) => (
          <li key={item.id} className="flex items-start justify-between gap-2 text-xs text-orange-950">
            <span>
              <b>{item.kind === 'herdruk' ? 'Herdruk' : 'Klacht'}</b> · {item.cause}
              {item.quantity !== undefined ? ` · ${item.quantity} st.` : ''}
              {item.cost !== undefined ? ` · ${euro(item.cost)}` : ''} — {item.description}
              <span className="block text-[10px] text-orange-700">{item.by ? `${item.by}, ` : ''}{when(item.at)}</span>
            </span>
            {onRemove && <button type="button" onClick={() => onRemove(item.id)} className="shrink-0 text-[10px] font-bold text-orange-800 underline">verwijderen</button>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Werkbon (A5) met QR-code: scannen met een ingelogde telefoon opent de opdracht met statusknoppen. */
export async function printWorkTicket(order: AnyOrder) {
  const win = window.open('', '_blank', 'width=640,height=900');
  if (!win) {
    window.alert('Sta pop-ups toe om de werkbon te printen.');
    return;
  }
  const esc = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
  let lines: AnyOrder[] = [];
  try { lines = JSON.parse(String(order.products_json || '[]')); } catch { lines = []; }
  const rows = lines.length
    ? lines.map((line) => `<tr><td class="n">${esc(line.quantity)}</td><td>${esc(line.description)}${line.prepressNote ? `<div class="sub">Pre-press: ${esc(line.prepressNote)}</div>` : ''}</td><td>${line.widthMm && line.heightMm ? `${esc(line.widthMm)}×${esc(line.heightMm)} mm` : ''}</td><td>${line.printSides === 'double' ? '2-zijdig' : '1-zijdig'}</td></tr>`).join('')
    : orderLines(order).map((line) => `<tr><td class="n">${esc(line.quantity)}</td><td>${esc(line.description)}</td><td>${order.customWidth ? `${esc(order.customWidth)}×${esc(order.customHeight)} mm` : ''}</td><td>${order.printSides === 'double' ? '2-zijdig' : '1-zijdig'}</td></tr>`).join('');
  const files = [...(Array.isArray(order.customerFiles) ? order.customerFiles : []), ...(Array.isArray(order.extraFiles) ? order.extraFiles : [])]
    .map((file: AnyOrder) => `<li>${esc(file.fileName)}${file.printReady ? ' <b>(drukklaar)</b>' : ''}</li>`).join('');
  const qr = await QRCode.toDataURL(scanUrl(String(order.id)), { margin: 1, width: 360, errorCorrectionLevel: 'M' });
  const deadline = [order.delivery_date ? new Date(`${order.delivery_date}T12:00:00`).toLocaleDateString('nl-NL', { weekday: 'long', day: 'numeric', month: 'long' }) : '', order.ready_time ? `${order.ready_time} uur` : ''].filter(Boolean).join(' · ');
  const tags = [order.rush ? 'ULTRASPOED' : '', order.offset ? 'OFFSET' : '', order.delivery_method === 'Bezorgen' ? 'BEZORGEN' : 'AFHALEN'].filter(Boolean);
  win.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Werkbon ${esc(orderNo(order))}</title>
<style>
@page{size:A5;margin:9mm}*{box-sizing:border-box}body{font-family:Arial,Helvetica,sans-serif;margin:0;color:#000;font-size:12px}
.top{display:flex;justify-content:space-between;gap:12px;border-bottom:3px solid #000;padding-bottom:8px}
h1{font-size:30px;margin:0;letter-spacing:.5px}h2{font-size:17px;margin:2px 0 0}.meta{margin:2px 0}
.qr{text-align:center;font-size:9px}.qr img{width:34mm;display:block}
.tags span{display:inline-block;border:2px solid #000;padding:1px 6px;margin:6px 4px 0 0;font-weight:bold;font-size:11px}
.deadline{font-size:16px;font-weight:bold;margin-top:8px}
table{width:100%;border-collapse:collapse;margin-top:10px}th,td{border:1px solid #000;padding:4px 5px;text-align:left;vertical-align:top}th{background:#eee;font-size:10px;text-transform:uppercase}
td.n{width:12mm;text-align:right;font-weight:bold}.sub{font-size:10px;margin-top:2px}
.box{border:1px solid #000;padding:5px 6px;margin-top:8px;min-height:10mm;white-space:pre-wrap}.box b{display:block;font-size:10px;text-transform:uppercase;margin-bottom:2px}
.check{margin-top:10px;display:flex;gap:14px;flex-wrap:wrap;font-size:13px}.check span:before{content:'';display:inline-block;width:12px;height:12px;border:2px solid #000;margin-right:5px;vertical-align:-2px}
ul{margin:2px 0 0;padding-left:16px}.foot{margin-top:10px;font-size:10px;display:flex;justify-content:space-between}
</style></head><body>
<div class="top"><div>
<h1>${esc(orderNo(order))}</h1><h2>${esc(order.clientName || '')}${order.contact_person ? ` · t.a.v. ${esc(order.contact_person)}` : ''}</h2>
${order.clientPhone && order.clientPhone !== '-' ? `<p class="meta">Tel: ${esc(order.clientPhone)}</p>` : ''}
<p class="meta">Filiaal: ${esc(order.branch || 'Amsterdam')}${order.assignedStaff ? ` · Medewerker: ${esc(order.assignedStaff)}` : ''}</p>
<div class="tags">${tags.map((tag) => `<span>${tag}</span>`).join('')}</div>
${deadline ? `<p class="deadline">Klaar: ${esc(deadline)}</p>` : ''}
</div><div class="qr"><img src="${qr}" alt="QR-code"><div>Scan voor status</div></div></div>
<table><thead><tr><th>Aantal</th><th>Product</th><th>Formaat</th><th>Druk</th></tr></thead><tbody>${rows}</tbody></table>
${order.notes || order.clientComments ? `<div class="box"><b>Opmerking klant</b>${esc(order.notes || order.clientComments)}</div>` : ''}
${order.internal_notes ? `<div class="box"><b>Intern</b>${esc(order.internal_notes)}</div>` : ''}
${order.workTask ? `<div class="box"><b>Werkopdracht</b>${esc(order.workTask)}</div>` : ''}
${order.extraInfo ? `<div class="box"><b>Extra info</b>${esc(order.extraInfo)}</div>` : ''}
${files ? `<div class="box"><b>Bestanden</b><ul>${files}</ul></div>` : ''}
<div class="check">${FINISH_CHECKLIST.map((item) => `<span>${esc(item.label)}</span>`).join('')}</div>
<div class="foot"><span>Status bij printen: ${esc(statusLabel(order.status, order))}</span><span>Geprint ${esc(when(new Date().toISOString()))}</span></div>
<script>window.onload=function(){setTimeout(function(){window.print()},250)}</script></body></html>`);
  win.document.close();
}

/**
 * Klaar bon (100 × 150 mm, zelfde formaat als het label): gaat op of bij de klare opdracht,
 * zodat iedereen direct ziet voor wie het is en hoe de klant te bereiken is.
 * Het venster wordt direct geopend (in de klik), zodat de pop-upblokkering het niet tegenhoudt.
 */
export async function printReadySlip(order: AnyOrder) {
  const win = window.open('', '_blank', 'width=480,height=760');
  if (!win) {
    window.alert('Sta pop-ups toe om de Klaar bon te printen.');
    return;
  }
  const esc = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
  const lines = orderLines(order);
  const phone = order.clientPhone && order.clientPhone !== '-' ? String(order.clientPhone) : '';
  const branchName = BRANCH_DETAILS[order.branch || 'Amsterdam'] ? String(order.branch || 'Amsterdam') : 'Amsterdam';
  const delivery = order.delivery_method === 'Bezorgen';
  const address = [order.client_address, order.client_postcode_city].filter(Boolean).join(', ');
  const owed = order.payment_status && order.payment_status !== 'Volledig betaald' ? Math.max(0, Number(order.remaining ?? order.grand_total ?? 0)) : 0;
  const payment = order.payment_status ? (owed > 0 ? `Nog te betalen: ${euro(owed)}` : 'Betaald') : '';
  const qr = await QRCode.toDataURL(scanUrl(String(order.id)), { margin: 1, width: 240, errorCorrectionLevel: 'M' });
  const products = lines.slice(0, 6).map((line) => `<li><b>${esc(line.quantity)}×</b> ${esc(line.description)}</li>`).join('')
    + (lines.length > 6 ? `<li>… en ${lines.length - 6} meer</li>` : '');
  win.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Klaar bon ${esc(orderNo(order))}</title>
<style>
@page{size:100mm 150mm;margin:5mm}*{box-sizing:border-box}body{font-family:Arial,Helvetica,sans-serif;margin:0;color:#000}
.banner{background:#000;color:#fff;text-align:center;font-weight:900;font-size:26px;letter-spacing:3px;padding:6px 0}
.banner small{display:block;font-size:11px;letter-spacing:1px;font-weight:bold}
.name{font-size:28px;font-weight:900;line-height:1.1;margin:10px 0 2px;word-break:break-word}
.contact{font-size:13px;margin:1px 0}.big{font-size:17px;font-weight:bold}
.box{border:2px solid #000;border-radius:4px;padding:5px 7px;margin-top:8px}
.box h3{font-size:10px;text-transform:uppercase;margin:0 0 3px;letter-spacing:.5px}
ul{margin:0;padding-left:16px;font-size:13px}
.row{display:flex;justify-content:space-between;align-items:flex-end;gap:8px;margin-top:8px}
.no{font-size:20px;font-weight:900}.meta{font-size:11px;margin:1px 0}.qr img{width:24mm;display:block}
.pay{font-size:15px;font-weight:900;margin-top:6px}
</style></head><body>
<div class="banner">KLAAR<small>${delivery ? 'VOOR VERZENDING' : 'VOOR AFHALEN'} · ${esc(branchName.toUpperCase())}</small></div>
<div class="name">${esc(order.clientName || order.contact_person || 'Klant')}</div>
${order.contact_person && order.contact_person !== order.clientName ? `<p class="contact">t.a.v. ${esc(order.contact_person)}</p>` : ''}
${phone ? `<p class="contact big">Tel: ${esc(phone)}</p>` : ''}
${order.clientEmail ? `<p class="contact">${esc(order.clientEmail)}</p>` : ''}
${delivery ? `<p class="contact"><b>Bezorgen:</b> ${esc(order.delivery_address || address)}</p>` : address ? `<p class="contact">${esc(address)}</p>` : ''}
<div class="box"><h3>Opdracht</h3><ul>${products}</ul></div>
${order.notes ? `<div class="box"><h3>Opmerking</h3><div style="font-size:12px">${esc(order.notes)}</div></div>` : ''}
${payment ? `<p class="pay">${esc(payment)}</p>` : ''}
<div class="row"><div>
<div class="no">${esc(orderNo(order))}</div>
<p class="meta">Klaar: ${esc(when(new Date().toISOString()))}</p>
${order.assignedStaff ? `<p class="meta">Gemaakt door: ${esc(order.assignedStaff)}</p>` : ''}
</div><div class="qr"><img src="${qr}" alt="QR-code"></div></div>
<script>window.onload=function(){setTimeout(function(){window.print()},250)}</script></body></html>`);
  win.document.close();
}
