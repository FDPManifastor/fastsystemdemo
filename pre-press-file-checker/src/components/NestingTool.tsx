import React, { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, Lock, LockOpen, Plus, Trash2, X } from 'lucide-react';
import { A_SIZES, B_SIZES, DEFAULT_BLEED_MM, backLayout, backPlacement, cropMarks, edgeInset, nest, withTrimEdge, type CutMode, type NestItem, type NestMedia, type NestOptions } from '../utils/nesting';
import { buildNestPdf, placeArt, readArtFile, type ArtFile, type ArtJob } from '../utils/nestingPdf';
import { DEFAULT_GAP_MM } from '../utils/imposition';
import { loadPdfJs } from '../utils/pdfLoader';

/** Een bestand dat meteen klaar moet staan, bijvoorbeeld uit een opdrachtbon. */
export interface NestingSource {
  name: string;
  /** Adres van het originele bestand, of het bestand zelf. */
  url?: string;
  bytes?: Uint8Array;
  quantity?: number;
  /** Eindformaat uit de opdracht; anders wordt het uit het bestand gelezen. */
  widthMm?: number;
  heightMm?: number;
  /** Afloop die zeker rondom in de pdf zit; anders wordt die uit het bestand gelezen. */
  bleedMm?: number;
  /** Bijvoorbeeld het ordernummer. */
  label?: string;
}

interface NestingToolProps {
  initial?: NestingSource[];
  /** Eigen manier van opslaan. Zonder deze prop downloadt de browser het bestand. */
  onSave?: (pdf: Uint8Array, fileName: string) => Promise<void>;
  /** Bewaart het resultaat bij de opdracht. Geeft een foutmelding terug als het niet lukt. */
  onPrintReady?: (pdf: Uint8Array, fileName: string, note: string) => Promise<string | null>;
  /** Kleine regel onder de titel, bijvoorbeeld dat er voorbeelden klaarstaan. */
  notice?: string;
  onClose?: () => void;
}

interface Job extends ArtJob {
  label: string;
  quantity: number;
  allowRotate: boolean;
  lockRatio: boolean;
}

interface MediaPreset extends NestMedia { id: string; name: string; short: string; cut: CutMode; marks: boolean; /** Standaard groter maken voor afloop en snijtekens. */ edge?: boolean }

/** Machines van FD Printing Center (Notion, Machines en apparaten). De randen zijn aan te passen in het scherm. */
export const MEDIA_PRESETS: MediaPreset[] = [
  { id: 'sra3', short: 'SRA3', name: 'Vel SRA3 (320 × 450 mm)', kind: 'sheet', widthMm: 320, heightMm: 450, marginMm: 5, cut: 'straight', marks: true },
  ...[...A_SIZES, ...B_SIZES].map(([name, widthMm, heightMm]): MediaPreset => ({ id: name, short: name, name: `Vel ${name} (${widthMm} × ${heightMm} mm)`, kind: 'sheet', widthMm, heightMm, marginMm: 5, cut: 'straight', marks: true, edge: true })),
  { id: 'sg3', short: 'Rol 1371', name: 'Rol Roland SG3-540 (1371 mm)', kind: 'roll', widthMm: 1371, heightMm: 3000, marginMm: 12.5, cut: 'free', marks: false },
  { id: 'by20', short: 'DTF 515', name: 'Rol Roland BY-20 DTF (515 mm)', kind: 'roll', widthMm: 515, heightMm: 3000, marginMm: 5, cut: 'free', marks: false },
  { id: 'sheet', short: 'Eigen vel', name: 'Eigen vel', kind: 'sheet', widthMm: 500, heightMm: 700, marginMm: 5, cut: 'straight', marks: true },
  { id: 'roll', short: 'Eigen rol', name: 'Eigen rol', kind: 'roll', widthMm: 1000, heightMm: 3000, marginMm: 10, cut: 'free', marks: false },
];

const SIZES: Array<[string, number, number]> = [
  ['Visitekaartje', 85, 55], ['DL', 99, 210], ...A_SIZES, ...B_SIZES,
];
const SIZE_GROUPS: Array<[string, Array<[string, number, number]>]> = [['A-formaten', A_SIZES], ['B-formaten', B_SIZES], ['Overig', SIZES.slice(0, 2)]];
const TINTS = ['#dbeafe', '#fef3c7', '#dcfce7', '#fce7f3', '#ede9fe', '#ffedd5', '#cffafe', '#fee2e2'];

const field = 'min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 text-base text-slate-900 tabular-nums focus:border-[#e31c24] focus:outline-none focus:ring-1 focus:ring-[#e31c24]';
const caption = 'block text-[13px] font-semibold text-slate-600';
const checkRow = 'flex min-h-[44px] cursor-pointer items-center gap-3 text-sm font-semibold text-slate-700';
const nl = (value: number, digits = 1) => value.toLocaleString('nl-NL', { maximumFractionDigits: digits });
const round = (value: number) => Math.round(value * 10) / 10;

/** Getalveld dat pas doorgeeft als er iets geldigs staat; tussentijds typen wordt niet overschreven. */
function NumberField({ value, onChange, min = 0, whole = false, ...rest }: { value: number; onChange: (value: number) => void; min?: number; whole?: boolean } & Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'min'>) {
  const [draft, setDraft] = useState<string | null>(null);
  const parse = (text: string) => {
    const parsed = Number(text.trim().replace(',', '.'));
    return text.trim() && Number.isFinite(parsed) && parsed >= min && (!whole || Number.isInteger(parsed)) ? parsed : null;
  };
  const wrong = draft !== null && parse(draft) === null;
  return (
    <input
      {...rest}
      inputMode={whole ? 'numeric' : 'decimal'}
      aria-invalid={wrong}
      value={draft ?? String(value).replace('.', ',')}
      onChange={(event) => {
        setDraft(event.target.value);
        const parsed = parse(event.target.value);
        if (parsed !== null) onChange(parsed);
      }}
      onBlur={() => setDraft(null)}
      className={`${field} ${wrong ? 'border-amber-500 bg-amber-50' : ''}`}
    />
  );
}

/** Verkleinde afbeelding van een pagina, alleen voor het scherm. */
async function renderPages(file: ArtFile, pages: number[]): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) return result;
  if (file.type !== 'application/pdf') {
    const bitmap = await createImageBitmap(new Blob([file.bytes as unknown as BlobPart], { type: file.type }));
    const scale = Math.min(1, 700 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    result[`${file.id}:0`] = canvas.toDataURL('image/png');
    return result;
  }
  const pdfjs = await loadPdfJs();
  // pdf.js neemt de bytes over, dus krijgt het een kopie.
  const task = pdfjs.getDocument({ data: file.bytes.slice() });
  try {
    const document = await task.promise;
    for (const index of pages) {
      const page = await document.getPage(index + 1);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 700 / Math.max(base.width, base.height) });
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      await page.render({ canvas, canvasContext: context, viewport }).promise;
      result[`${file.id}:${index}`] = canvas.toDataURL('image/jpeg', 0.85);
    }
  } finally {
    await task.destroy();
  }
  return result;
}

const newId = () => Math.random().toString(36).slice(2, 10);

function jobsFrom(file: ArtFile, source: NestingSource): Job[] {
  const make = (front: number, back: number | null): Job => {
    const page = file.pages[front];
    let widthMm: number;
    let heightMm: number;
    if (source.widthMm && source.heightMm) {
      // De maat uit de opdracht volgt de stand van het ontwerp.
      const turned = (page.width > page.height) !== (source.widthMm > source.heightMm);
      widthMm = turned ? source.heightMm : source.widthMm;
      heightMm = turned ? source.widthMm : source.heightMm;
    } else if (page.trimWidthMm && page.trimHeightMm) {
      widthMm = round(page.trimWidthMm);
      heightMm = round(page.trimHeightMm);
    } else {
      // Afbeelding: de maat uit het bestand als die geloofwaardig is, anders op 300 dpi.
      const dpi = page.dpi && page.dpi >= 140 ? page.dpi : 300;
      widthMm = Math.max(1, round((page.width / dpi) * 25.4));
      heightMm = Math.max(1, round((page.height / dpi) * 25.4));
    }
    let sourceBleedMm = page.bleedMm;
    if (page.unit === 'mm' && source.bleedMm !== undefined) sourceBleedMm = source.bleedMm;
    else if (page.unit === 'mm' && !sourceBleedMm && source.widthMm && source.heightMm) {
      // Afwijkend formaat: rondom evenveel groter dan de maat uit de opdracht is afloop.
      const extraW = (page.width - widthMm) / 2;
      const extraH = (page.height - heightMm) / 2;
      if (Math.abs(extraW - extraH) < 0.5 && extraW > 0.3 && extraW <= 10) sourceBleedMm = Math.round((extraW + extraH) * 50) / 100;
    }
    return {
      id: newId(), file, front, back, widthMm, heightMm, sourceBleedMm, fit: 'fill', bleedMm: DEFAULT_BLEED_MM, makeBleed: !file.hasCutLine,
      label: [source.label, file.pages.length > 2 ? `pagina ${front + 1}` : ''].filter(Boolean).join(' · '),
      quantity: Math.max(1, Math.round(source.quantity || 1)), allowRotate: true, lockRatio: true,
    };
  };
  if (file.pages.length === 2) return [make(0, 1)];
  return file.pages.map((_, index) => make(index, null));
}

/** Hoeveel van het ontwerp wegvalt of wit blijft als de verhouding niet klopt (0 tot 1). */
function mismatch(job: Job) {
  const page = job.file.pages[job.front];
  const bleed = page.unit === 'mm' ? 2 * job.sourceBleedMm : 0;
  const a = (page.width - bleed) / (page.height - bleed);
  const b = job.widthMm / job.heightMm;
  return 1 - Math.min(a / b, b / a);
}

function jobDpi(job: Job, gapMm: number) {
  const page = job.file.pages[job.front];
  return page.unit === 'px' ? page.width / (placeArt(job, page, gapMm).width / 25.4) : null;
}

interface JobCardProps {
  job: Job;
  tint: string;
  thumb?: string;
  gapMm: number;
  roll: boolean;
  tooLarge: boolean;
  produced: number;
  onChange: (change: Partial<Job>) => void;
  onRemove: () => void;
  onFitPaper: () => void;
}

const JobCard: React.FC<JobCardProps> = ({ job, tint, thumb, gapMm, roll, tooLarge, produced, onChange, onRemove, onFitPaper }) => {
  const page = job.file.pages[job.front];
  const inner = page.unit === 'mm' ? 2 * job.sourceBleedMm : 0;
  const ratio = (page.width - inner) / (page.height - inner);
  const dpi = jobDpi(job, gapMm);
  const off = mismatch(job);
  const placed = placeArt(job, page, gapMm);
  const enlarged = placed.width > placeArt({ ...job, makeBleed: false }, page, gapMm).width + 0.01;
  const preset = SIZES.find(([, w, h]) => (w === job.widthMm && h === job.heightMm) || (h === job.widthMm && w === job.heightMm));
  const choose = (name: string) => {
    const size = SIZES.find(([id]) => id === name);
    if (!size) return;
    const landscape = ratio > 1;
    const [small, large] = [Math.min(size[1], size[2]), Math.max(size[1], size[2])];
    onChange({ widthMm: landscape ? large : small, heightMm: landscape ? small : large, lockRatio: false });
  };
  return (
    <li className="rounded-xl border border-slate-200 bg-white p-3">
      <div className="flex items-start gap-3">
        <span className="flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-lg p-1" style={{ background: tint }}>
          {thumb && <img src={thumb} alt="" className="max-h-full max-w-full object-contain" />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="break-words text-sm font-bold leading-snug text-slate-900">{job.file.name}</p>
          {job.label && <p className="text-[13px] text-slate-600">{job.label}</p>}
          <p className="text-[13px] text-slate-600">
            {[job.back !== null && !roll ? 'Dubbelzijdig' : 'Enkelzijdig', placed.bleedMm > 0 ? `${nl(placed.bleedMm)} mm afloop` : 'geen afloop'].join(', ')}
          </p>
          {enlarged && <p className="text-[13px] text-slate-600">Iets vergroot om afloop te maken. Er valt rondom een klein randje weg.</p>}
        </div>
        <button type="button" onClick={onRemove} aria-label={`${job.file.name} verwijderen`} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900"><Trash2 className="h-5 w-5" /></button>
      </div>

      <label className="mt-3 block space-y-1"><span className={caption}>Formaat van het ontwerp</span>
        <select id={`${job.id}-maat`} value={preset?.[0] || ''} onChange={(event) => choose(event.target.value)} className={field}>
          <option value="">Eigen maat</option>
          {SIZE_GROUPS.map(([group, sizes]) => <optgroup key={group} label={group}>{sizes.map(([name, w, h]) => <option key={name} value={name}>{name} ({w} × {h} mm)</option>)}</optgroup>)}
        </select></label>
      <div className="mt-3 grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_44px_minmax(0,1fr)] items-end gap-2">
        <label className="space-y-1"><span className={caption}>Aantal</span>
          <NumberField id={`${job.id}-aantal`} whole min={1} value={job.quantity} onChange={(quantity) => onChange({ quantity: Math.min(quantity, 100000) })} /></label>
        <label className="space-y-1"><span className={caption}>Breed (mm)</span>
          <NumberField id={`${job.id}-breed`} min={5} value={job.widthMm} onChange={(widthMm) => onChange({ widthMm, ...(job.lockRatio ? { heightMm: round(widthMm / ratio) } : {}) })} /></label>
        <button type="button" aria-pressed={job.lockRatio} aria-label="Verhouding vasthouden" title={job.lockRatio ? 'Verhouding staat vast' : 'Verhouding is vrij'}
          onClick={() => onChange(job.lockRatio ? { lockRatio: false } : { lockRatio: true, heightMm: round(job.widthMm / ratio) })}
          className={`flex h-11 w-11 items-center justify-center rounded-lg border ${job.lockRatio ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 bg-white text-slate-600'}`}>
          {job.lockRatio ? <Lock className="h-4 w-4" /> : <LockOpen className="h-4 w-4" />}
        </button>
        <label className="space-y-1"><span className={caption}>Hoog (mm)</span>
          <NumberField id={`${job.id}-hoog`} min={5} value={job.heightMm} onChange={(heightMm) => onChange({ heightMm, ...(job.lockRatio ? { widthMm: round(heightMm * ratio) } : {}) })} /></label>
      </div>

      {off > 0.01 && (
        <div className="mt-2 rounded-lg bg-amber-50 p-2.5 text-[13px] text-amber-950">
          <p>Het ontwerp heeft een andere verhouding dan deze maat. {job.fit === 'fill' ? `Er valt ongeveer ${nl(off * 100, 0)}% van het ontwerp weg.` : `Ongeveer ${nl(off * 100, 0)}% blijft wit.`}</p>
          <button type="button" onClick={() => onChange({ fit: job.fit === 'fill' ? 'fit' : 'fill' })} className="min-h-[44px] font-bold underline">{job.fit === 'fill' ? 'Hele ontwerp laten zien' : 'Vlak helemaal vullen'}</button>
        </div>
      )}
      {dpi !== null && dpi < 150 && <p className="mt-2 rounded-lg bg-amber-50 p-2.5 text-[13px] text-amber-950">Op deze maat is de afbeelding {nl(dpi, 0)} dpi. Van dichtbij kan dat onscherp zijn.</p>}
      {job.bleedMm > gapMm / 2 && <p className="mt-2 rounded-lg bg-amber-50 p-2.5 text-[13px] text-amber-950">Voor {nl(job.bleedMm)} mm afloop is minstens {nl(job.bleedMm * 2)} mm tussenruimte nodig.</p>}
      {tooLarge && (
        <div role="alert" className="mt-2 rounded-lg bg-rose-50 p-2.5 text-[13px] font-semibold text-rose-900">
          <p>Past niet op dit papier{job.allowRotate ? '' : ' zonder te draaien'} en is niet meegenomen.</p>
          <button type="button" onClick={onFitPaper} className="mt-2 min-h-[44px] rounded-lg bg-rose-900 px-3 text-sm font-bold text-white hover:bg-rose-950">Papier op {preset?.[0] || 'deze maat'} zetten, met snijrand</button>
        </div>
      )}
      {produced > job.quantity && <p className="mt-2 text-[13px] font-semibold text-emerald-800">Je krijgt er {nl(produced, 0)}: {nl(produced - job.quantity, 0)} extra.</p>}

      <details className="mt-1">
        <summary className="flex min-h-[44px] cursor-pointer items-center text-[13px] font-semibold text-slate-600">Meer instellingen{dpi !== null ? ` (${nl(dpi, 0)} dpi)` : ''}</summary>
        <div className="grid grid-cols-2 gap-2 pb-1">
          <label className="space-y-1"><span className={caption}>Afloop (mm)</span>
            <NumberField id={`${job.id}-wil`} value={job.bleedMm} onChange={(bleedMm) => onChange({ bleedMm: Math.min(bleedMm, 20) })} /></label>
          {page.unit === 'mm' && (
            <label className="space-y-1"><span className={caption}>Zit in bestand (mm)</span>
              <NumberField id={`${job.id}-afloop`} value={job.sourceBleedMm} onChange={(sourceBleedMm) => {
                if (2 * sourceBleedMm < Math.min(page.width, page.height) - 1) onChange({ sourceBleedMm });
              }} /></label>
          )}
          <div className="col-span-2">
            <label className={checkRow}><input type="checkbox" checked={job.allowRotate} onChange={(event) => onChange({ allowRotate: event.target.checked })} className="h-5 w-5 accent-[#e31c24]" /> Mag gedraaid worden</label>
            <label className={checkRow}><input type="checkbox" checked={job.makeBleed} onChange={(event) => onChange({ makeBleed: event.target.checked })} className="h-5 w-5 accent-[#e31c24]" /> Ontbrekende afloop maken door iets te vergroten</label>
            {!roll && job.file.pages.length === 2 && (
              <label className={checkRow}><input type="checkbox" checked={job.back !== null} onChange={(event) => onChange({ back: event.target.checked ? 1 : null })} className="h-5 w-5 accent-[#e31c24]" /> Pagina 2 is de achterkant</label>
            )}
          </div>
        </div>
      </details>
    </li>
  );
};

/** Impositie en nesting: ontwerpen uit één of meer opdrachten samen op vellen of een rol. */
export default function NestingTool({ initial, onSave, onPrintReady, notice, onClose }: NestingToolProps) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const [jobs, setJobs] = useState<Job[]>([]);
  const [images, setImages] = useState<Record<string, string>>({});
  const [mediaId, setMediaId] = useState('sra3');
  const [media, setMedia] = useState<MediaPreset>(MEDIA_PRESETS[0]);
  const [gapMm, setGapMm] = useState(DEFAULT_GAP_MM);
  const [cut, setCut] = useState<CutMode>('straight');
  const [marks, setMarks] = useState(true);
  const [fillUp, setFillUp] = useState(false);
  const [grid, setGrid] = useState(false);
  const [edge, setEdge] = useState(false);
  const [contour, setContour] = useState(false);
  const [repeatPages, setRepeatPages] = useState(false);
  const [flip, setFlip] = useState<'long' | 'short'>('long');
  const [active, setActive] = useState(0);
  const [side, setSide] = useState<'front' | 'back'>('front');
  const [loading, setLoading] = useState(0);
  const [errors, setErrors] = useState<string[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState<'' | 'save' | 'ready'>('');
  const [showNotice, setShowNotice] = useState(true);
  const [dragging, setDragging] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const started = useRef(false);

  const add = useCallback(async (sources: NestingSource[]) => {
    setLoading((count) => count + sources.length);
    setErrors([]);
    for (const source of sources) {
      try {
        let bytes = source.bytes;
        if (!bytes && source.url) {
          const response = await fetch(source.url, { credentials: 'include' });
          if (!response.ok) throw new Error('Het originele bestand kon niet worden opgehaald.');
          bytes = new Uint8Array(await response.arrayBuffer());
        }
        if (!bytes) throw new Error('Het bestand is leeg.');
        const file = await readArtFile(newId(), source.name, bytes);
        if (file.pages.length > 50) throw new Error("Deze pdf heeft meer dan 50 pagina's. Splits hem eerst op.");
        const added = jobsFrom(file, source);
        setJobs((current) => [...current, ...added]);
        // Zonder voorbeeld werkt de indeling ook; dan blijven de vlakken gekleurd.
        renderPages(file, file.pages.map((page) => page.pageIndex))
          .then((rendered) => setImages((current) => ({ ...current, ...rendered })))
          .catch(() => undefined);
      } catch (reason) {
        setErrors((current) => [...current, `${source.name}: ${reason instanceof Error ? reason.message : 'inlezen is mislukt.'}`]);
      } finally {
        setLoading((count) => count - 1);
      }
    }
  }, []);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (initial?.length) void add(initial);
  }, [initial, add]);

  const addFiles = async (list: FileList | null) => {
    const files = [...(list || [])];
    if (!files.length) return;
    const sources = await Promise.all(files.map(async (file) => ({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) })));
    void add(sources);
  };

  const pickMedia = (id: string) => {
    const preset = MEDIA_PRESETS.find((entry) => entry.id === id) || MEDIA_PRESETS[0];
    setMediaId(id);
    setMedia(preset);
    setCut(preset.cut);
    setMarks(preset.marks);
    setEdge(!!preset.edge);
    if (preset.kind === 'sheet') setContour(false);
  };

  const roll = media.kind === 'roll';
  const options = useMemo<NestOptions>(() => ({ gapMm, cut, cropMarks: marks, fillUp: fillUp && !roll, grid }), [gapMm, cut, marks, fillUp, roll, grid]);
  const drawn = useMemo(() => jobs.map((job) => (roll ? { ...job, back: null } : job)), [jobs, roll]);
  const items = useMemo<NestItem[]>(() => drawn.map((job) => ({
    id: job.id, widthMm: job.widthMm, heightMm: job.heightMm, quantity: job.quantity, allowRotate: job.allowRotate,
    bleedMm: placeArt(job, job.file.pages[job.front], gapMm).bleedMm,
  })), [drawn, gapMm]);

  // Typen blijft vlot: het rekenwerk loopt achter de invoer aan. Alles wat bij elkaar hoort gaat samen mee.
  const input = useDeferredValue(useMemo(() => ({ items, chosen: media, edge, media: edge ? withTrimEdge(items, media, options) : media, options, jobs: drawn }), [items, media, edge, options, drawn]));
  const result = useMemo(() => nest(input.items, input.media, input.options), [input]);
  const apart = useMemo(() => (input.items.length < 2 || input.options.grid ? null : input.items.reduce((sum, item) => {
    const single = nest([item], input.media, { ...input.options, fillUp: false });
    return sum + (input.media.kind === 'roll' ? single.lengthMm : single.sheets);
  }, 0)), [input]);
  const jobMap = useMemo(() => new Map(input.jobs.map((job) => [job.id, job])), [input]);
  const tint = (id: string) => TINTS[Math.max(0, input.jobs.findIndex((job) => job.id === id)) % TINTS.length];

  const index = Math.min(active, Math.max(0, result.layouts.length - 1));
  const layout = result.layouts[index];
  const twoSided = !!layout?.placements.some((placement) => jobMap.get(placement.itemId)?.back != null);
  const anyTwoSided = result.layouts.some((entry) => entry.placements.some((placement) => jobMap.get(placement.itemId)?.back != null));
  const shownSide = twoSided ? side : 'front';
  const lines = useMemo(() => (layout && input.options.cropMarks
    ? cropMarks(shownSide === 'front' ? layout : backLayout(layout, flip), input.options.gapMm, (id) => input.items.find((item) => item.id === id)?.bleedMm || 0) : []), [layout, input, shownSide, flip]);
  const inset = edgeInset(input.items.filter((item) => layout?.placements.some((placement) => placement.itemId === item.id)), input.media, input.options);
  const materialRoll = input.media.kind === 'roll';
  const unit = materialRoll ? 'Stuk' : 'Vel';
  const saved = apart === null ? 0 : apart - (materialRoll ? result.lengthMm : result.sheets);
  const stale = input.jobs !== drawn || input.chosen !== media || input.edge !== edge || input.options !== options;

  const materialName = (MEDIA_PRESETS.find((entry) => entry.id === mediaId)?.name || '').replace(/ \(.*/, '');
  const headline = !result.sheets ? '' : materialRoll ? `${nl(result.lengthMm / 1000, 2)} meter rol` : `${nl(result.sheets, 0)} ${result.sheets === 1 ? 'vel' : 'vellen'}`;

  const output = async (target: 'save' | 'ready') => {
    setBusy(target);
    setMessage('');
    setErrors([]);
    try {
      const pdf = await buildNestPdf({ layouts: result.layouts, jobs: input.jobs, options: input.options, flip, cutContour: contour && materialRoll, repeatPages });
      const now = new Date();
      const stamp = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
      const name = `${materialRoll ? 'nesting' : 'inslag'}_${materialName.replace(/^(Vel|Rol) /, '').replace(/\s+/g, '-')}_${stamp}.pdf`;
      if (target === 'ready' && onPrintReady) {
        const failure = await onPrintReady(pdf, name, `${headline} op ${materialName}, ${jobs.length} ontwerpen`);
        if (failure) throw new Error(failure);
        setMessage('Opgeslagen bij de opdracht: dit bestand is klaar om te printen.');
      } else if (onSave) {
        await onSave(pdf, name);
        setMessage(`${name} is klaar.`);
      } else {
        const url = URL.createObjectURL(new Blob([pdf as unknown as BlobPart], { type: 'application/pdf' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      }
    } catch (reason) {
      setErrors([reason instanceof Error ? reason.message : 'Het maken van de pdf is mislukt.']);
    } finally {
      setBusy('');
    }
  };

  // Een melding over een vorige pdf klopt niet meer zodra de indeling verandert.
  useEffect(() => setMessage(''), [result]);

  /** Papier op de maat van een ontwerp dat nu niet past, met ruimte voor afloop en snijtekens. */
  const fitPaper = (job: Job) => {
    const standard = [...A_SIZES, ...B_SIZES].find(([, w, h]) => (w === job.widthMm && h === job.heightMm) || (h === job.widthMm && w === job.heightMm));
    pickMedia(standard?.[0] || 'sheet');
    if (!standard) {
      setMedia((current) => ({ ...current, widthMm: job.widthMm, heightMm: job.heightMm }));
      setEdge(true);
    }
    setActive(0);
  };

  const update = (id: string, change: Partial<Job>) => setJobs((current) => current.map((job) => (job.id === id ? { ...job, ...change } : job)));

  return (
    <div
      className="min-h-full bg-slate-100 font-sans text-slate-900"
      onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
      onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false); }}
      onDrop={(event) => { event.preventDefault(); setDragging(false); void addFiles(event.dataTransfer.files); }}
    >
      <header className="bg-[#111111] text-white">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-4 sm:px-6">
          <h1 className="text-2xl font-bold sm:text-3xl">Impositie en nesting</h1>
          {onClose && <button type="button" onClick={onClose} aria-label="Sluiten" className="flex h-11 w-11 items-center justify-center rounded-lg hover:bg-white/10"><X className="h-6 w-6" /></button>}
        </div>
      </header>

      <div className="mx-auto grid max-w-7xl gap-5 px-4 py-5 sm:px-6 lg:grid-cols-[minmax(0,25rem)_minmax(0,1fr)]">
        <div className="order-2 space-y-5 lg:order-1">
          <section aria-label="Ontwerpen" className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-lg font-bold">Ontwerpen</h2>
              {jobs.length > 1 && <button type="button" onClick={() => { setJobs([]); setImages({}); setShowNotice(false); }} className="min-h-[44px] px-2 text-sm font-semibold text-slate-600 underline">Alles wissen</button>}
            </div>
            {notice && showNotice && jobs.length > 0 && <p className="text-sm text-slate-600">{notice}</p>}
            <input ref={picker} id={`${uid}-bestanden`} type="file" multiple accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" className="sr-only" tabIndex={-1} aria-label="Bestanden kiezen"
              onChange={(event) => { void addFiles(event.target.files); event.target.value = ''; }} />
            <button type="button" onClick={() => picker.current?.click()} className={`flex min-h-[64px] w-full items-center justify-center gap-2 rounded-xl border-2 border-dashed px-3 text-base font-bold ${dragging ? 'border-[#e31c24] bg-rose-50 text-[#b8141a]' : 'border-slate-400 bg-white text-slate-900 hover:border-[#e31c24]'}`}>
              <Plus className="h-5 w-5" /> {loading > 0 ? 'Bestanden inlezen…' : 'Pdf, jpg of png toevoegen'}
            </button>
            {jobs.length > 0 && (
              <ul className="space-y-3">
                {jobs.map((job) => (
                  <JobCard key={job.id} job={job} tint={tint(job.id)} thumb={images[`${job.file.id}:${job.front}`]} gapMm={gapMm} roll={roll} tooLarge={result.tooLarge.includes(job.id)} produced={result.produced[job.id] || 0}
                    onChange={(change) => update(job.id, change)} onFitPaper={() => fitPaper(job)} onRemove={() => setJobs((current) => current.filter((entry) => entry.id !== job.id))} />
                ))}
              </ul>
            )}
          </section>

          <section aria-label="Materiaal" className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
            <h2 className="text-lg font-bold">Materiaal en snijden</h2>
            <div className="grid grid-cols-2 gap-3">
              {(roll || mediaId === 'sheet') && (
                <>
                  <label className="space-y-1"><span className={caption}>{roll ? 'Rolbreedte (mm)' : 'Breed (mm)'}</span><NumberField id={`${uid}-mb`} min={50} value={media.widthMm} onChange={(widthMm) => setMedia({ ...media, widthMm })} /></label>
                  <label className="space-y-1"><span className={caption}>{roll ? 'Langste stuk (mm)' : 'Hoog (mm)'}</span><NumberField id={`${uid}-mh`} min={50} value={media.heightMm} onChange={(heightMm) => setMedia({ ...media, heightMm: roll ? Math.min(heightMm, 5000) : heightMm })} /></label>
                </>
              )}
              <label className="space-y-1"><span className={caption}>Tussenruimte (mm)</span><NumberField id={`${uid}-ruimte`} value={gapMm} onChange={(value) => setGapMm(Math.min(value, 100))} /></label>
              {!edge && <label className="space-y-1"><span className={caption}>Onbedrukbare rand (mm)</span><NumberField id={`${uid}-rand`} value={media.marginMm} onChange={(marginMm) => setMedia({ ...media, marginMm })} /></label>}
            </div>
            <fieldset className="space-y-1">
              <legend className={caption}>Hoe snijd je het los?</legend>
              <div className="grid grid-cols-2 gap-2">
                {([['straight', 'Rechte sneden', 'Stapelsnijder'], ['free', 'Los uitsnijden', 'Snijplotter of mes']] as const).map(([value, title, hint]) => (
                  <button key={value} type="button" aria-pressed={cut === value} onClick={() => setCut(value)} className={`min-h-[56px] rounded-xl border px-2 text-sm font-bold ${cut === value ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-50'}`}>
                    {title}<span className={`block text-[13px] font-normal ${cut === value ? 'text-slate-200' : 'text-slate-600'}`}>{hint}</span>
                  </button>
                ))}
              </div>
            </fieldset>
            <div>
              {!roll && mediaId !== 'sra3' && (
                <label className={checkRow}><input id={`${uid}-snijrand`} type="checkbox" checked={edge} onChange={(event) => setEdge(event.target.checked)} className="h-5 w-5 shrink-0 accent-[#e31c24]" />
                  <span className="py-1">Papier groter maken voor de snijrand{edge && <span className="block text-[13px] font-normal text-slate-600">{nl(media.widthMm)} × {nl(media.heightMm)} wordt {nl(input.media.widthMm)} × {nl(input.media.heightMm)} mm</span>}</span></label>
              )}
              <label className={checkRow}><input id={`${uid}-tekens`} type="checkbox" checked={marks} onChange={(event) => setMarks(event.target.checked)} className="h-5 w-5 accent-[#e31c24]" /> Snijtekens</label>
              {!roll && !grid && <label className={checkRow}><input id={`${uid}-vol`} type="checkbox" checked={fillUp} onChange={(event) => setFillUp(event.target.checked)} className="h-5 w-5 accent-[#e31c24]" /> Lege plekken vullen met extra exemplaren</label>}
              {roll && <label className={checkRow}><input id={`${uid}-contour`} type="checkbox" checked={contour} onChange={(event) => setContour(event.target.checked)} className="h-5 w-5 accent-[#e31c24]" /> Rechthoekige CutContour-lijn om elk ontwerp</label>}
              {result.sheets > result.layouts.length && <label className={checkRow}><input id={`${uid}-herhaal`} type="checkbox" checked={repeatPages} onChange={(event) => setRepeatPages(event.target.checked)} className="h-5 w-5 accent-[#e31c24]" /> Herhaalde {materialRoll ? 'stukken' : 'vellen'} ook in de pdf zetten</label>}
            </div>
            {anyTwoSided && (
              <label className="block space-y-1"><span className={caption}>Dubbelzijdig omslaan over</span>
                <select id={`${uid}-omslaan`} value={flip} onChange={(event) => setFlip(event.target.value as 'long' | 'short')} className={field}><option value="long">Lange zijde</option><option value="short">Korte zijde</option></select></label>
            )}
          </section>
        </div>

        <section aria-label="Indeling" className="order-1 min-w-0 lg:order-2">
          <div className="space-y-4 lg:sticky lg:top-4">
            <div className="grid gap-4 rounded-xl border border-slate-200 bg-white p-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]">
              <fieldset>
                <legend className={`${caption} mb-1`}>Indeling</legend>
                <div className="grid grid-cols-2 gap-2">
                  {([[true, 'Automatisch grid', roll ? 'Elk ontwerp apart' : 'Zo veel mogelijk per vel'], [false, 'Combineren', 'Alles door elkaar']] as const).map(([value, title, hint]) => (
                    <button key={title} type="button" aria-pressed={grid === value} onClick={() => { setGrid(value); setActive(0); }} className={`min-h-[56px] rounded-xl border px-2 text-sm font-bold ${grid === value ? 'border-[#e31c24] bg-[#e31c24] text-white' : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-50'}`}>
                      {title}<span className={`block text-[13px] font-normal ${grid === value ? 'text-white' : 'text-slate-600'}`}>{hint}</span>
                    </button>
                  ))}
                </div>
              </fieldset>
              <fieldset>
                <legend className={`${caption} mb-1`}>Papierformaat</legend>
                <div className="flex flex-wrap gap-2">
                  {([['A-formaat', A_SIZES], ['B-formaat', B_SIZES]] as const).map(([group, sizes]) => {
                    const chosen = sizes.some(([name]) => name === mediaId);
                    return (
                      <select key={group} id={`${uid}-${group}`} aria-label={`Papier, ${group}`} value={chosen ? mediaId : ''} onChange={(event) => { pickMedia(event.target.value); setActive(0); }} className={`min-h-[44px] rounded-lg border px-2 text-base font-bold ${chosen ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-50'}`}>
                        <option value="" disabled>{group}</option>
                        {sizes.map(([name, w, h]) => <option key={name} value={name}>{name} ({w} × {h} mm)</option>)}
                      </select>
                    );
                  })}
                  {MEDIA_PRESETS.filter((preset) => !SIZES.some(([name]) => name === preset.id)).map((preset) => (
                    <button key={preset.id} type="button" title={preset.name} aria-label={preset.name} aria-pressed={mediaId === preset.id} onClick={() => { pickMedia(preset.id); setActive(0); }} className={`min-h-[44px] rounded-lg border px-3 text-sm font-bold ${mediaId === preset.id ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-50'}`}>{preset.short}</button>
                  ))}
                </div>
              </fieldset>
            </div>
            <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
              <div aria-live="polite">
                <p className="text-3xl font-bold tabular-nums sm:text-4xl">{headline || 'Nog geen indeling'}</p>
                <p className="mt-1 text-base text-slate-700">
                  {result.sheets > 0
                    ? `${nl(result.usage * 100, 0)}% van het materiaal gebruikt.${saved > 0.5 ? ` ${materialRoll ? `${nl(saved / 1000, 2)} meter` : `${nl(saved, 0)} ${saved === 1 ? 'vel' : 'vellen'}`} minder dan elk ontwerp apart.` : ''}`
                    : jobs.length ? 'Geen van de ontwerpen past op dit materiaal.' : 'Voeg bestanden toe om te beginnen.'}
                </p>
              </div>
              <div className="flex w-full flex-wrap gap-2 sm:w-auto">
                {onPrintReady && <button type="button" disabled={!result.sheets || !!busy || stale} onClick={() => output('ready')} className="inline-flex min-h-[52px] flex-1 items-center justify-center rounded-xl bg-emerald-700 px-5 text-base font-bold text-white hover:bg-emerald-800 disabled:opacity-50">{busy === 'ready' ? 'Bezig…' : 'Klaar om te printen'}</button>}
                <button type="button" disabled={!result.sheets || !!busy || stale} onClick={() => output('save')} className="inline-flex min-h-[52px] flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-[#e31c24] px-5 text-base font-bold text-white hover:bg-[#b8141a] disabled:opacity-50"><Download className="h-5 w-5" /> {busy === 'save' ? 'Pdf maken…' : 'Pdf downloaden'}</button>
              </div>
            </div>
            {errors.map((error) => <p key={error} role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm font-semibold text-rose-900">{error}</p>)}
            {message && <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm font-semibold text-emerald-900">{message}</p>}

            {layout && (
              <div className="rounded-xl bg-slate-300 p-3 sm:p-5">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1">
                    {result.layouts.length > 1 && <button type="button" aria-label="Vorige" disabled={index === 0} onClick={() => setActive(index - 1)} className="flex h-11 w-11 items-center justify-center rounded-lg bg-white disabled:opacity-40"><ChevronLeft className="h-5 w-5" /></button>}
                    <p className="px-2 text-base font-bold">{unit} {index + 1} van {result.layouts.length}: {nl(layout.copies, 0)}× printen</p>
                    {result.layouts.length > 1 && <button type="button" aria-label="Volgende" disabled={index === result.layouts.length - 1} onClick={() => setActive(index + 1)} className="flex h-11 w-11 items-center justify-center rounded-lg bg-white disabled:opacity-40"><ChevronRight className="h-5 w-5" /></button>}
                  </div>
                  {twoSided && (
                    <div className="flex gap-1">
                      {(['front', 'back'] as const).map((value) => <button key={value} type="button" aria-pressed={shownSide === value} onClick={() => setSide(value)} className={`min-h-[44px] rounded-lg px-3 text-sm font-bold ${shownSide === value ? 'bg-slate-900 text-white' : 'bg-white text-slate-800'}`}>{value === 'front' ? 'Voorkant' : 'Achterkant'}</button>)}
                    </div>
                  )}
                </div>
                <svg viewBox={`0 0 ${layout.widthMm} ${layout.heightMm}`} role="img" aria-label={`${unit} ${index + 1} met ${layout.placements.length} exemplaren`} className="mx-auto block h-auto bg-white shadow-lg" style={{ width: `min(100%, calc(66vh * ${layout.widthMm / layout.heightMm}))` }}>
                  <defs>
                    {[...new Set(layout.placements.map((placement) => placement.itemId))].map((id) => {
                      const job = jobMap.get(id);
                      const page = job && (shownSide === 'front' ? job.front : job.back);
                      if (!job || page === null || page === undefined) return null;
                      const where = placeArt(job, job.file.pages[page], input.options.gapMm);
                      const b = where.bleedMm;
                      const href = images[`${job.file.id}:${page}`];
                      return (
                        <g key={id} id={`${uid}-${id}`}>
                          <clipPath id={`${uid}-${id}-c`}><rect x={-b} y={-b} width={job.widthMm + 2 * b} height={job.heightMm + 2 * b} /></clipPath>
                          <g clipPath={`url(#${uid}-${id}-c)`}>
                            {href ? <image href={href} x={where.x} y={where.y} width={where.width} height={where.height} preserveAspectRatio="none" /> : <rect width={job.widthMm} height={job.heightMm} fill={tint(id)} />}
                          </g>
                        </g>
                      );
                    })}
                  </defs>
                  <rect x={inset} y={inset} width={Math.max(0, layout.widthMm - 2 * inset)} height={Math.max(0, layout.heightMm - 2 * inset)} fill="none" stroke="#cbd5e1" strokeWidth="1" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
                  {layout.placements.map((placement, n) => {
                    const job = jobMap.get(placement.itemId);
                    if (!job) return null;
                    const spot = shownSide === 'front' ? { xMm: placement.xMm, yMm: placement.yMm, rotation: placement.rotated ? 90 : 0 } : backPlacement(layout, placement, flip);
                    const cx = spot.xMm + placement.widthMm / 2;
                    const cy = spot.yMm + placement.heightMm / 2;
                    return (
                      <g key={n}>
                        <use href={`#${uid}-${job.id}`} transform={`translate(${cx} ${cy}) rotate(${spot.rotation}) translate(${-job.widthMm / 2} ${-job.heightMm / 2})`} />
                        <rect x={spot.xMm} y={spot.yMm} width={placement.widthMm} height={placement.heightMm} fill="none" stroke={contour && materialRoll ? '#e5007d' : '#475569'} strokeWidth="1" strokeDasharray={contour && materialRoll ? undefined : '3 2'} vectorEffect="non-scaling-stroke" />
                      </g>
                    );
                  })}
                  {lines.map((line, n) => <line key={n} x1={line.x1} y1={line.y1} x2={line.x2} y2={line.y2} stroke="#000" strokeWidth="1" vectorEffect="non-scaling-stroke" />)}
                </svg>
                <p className="mt-3 text-center text-sm text-slate-800">{nl(layout.widthMm)} × {nl(layout.heightMm)} mm, {nl(layout.placements.length, 0)} exemplaren</p>
              </div>
            )}

            {result.layouts.length > 0 && jobs.length > 0 && (
              <div className="overflow-x-auto rounded-xl bg-white p-4">
                <h2 className="mb-2 text-lg font-bold">Printlijst</h2>
                <table className="w-full text-left text-sm tabular-nums">
                  <thead><tr className="border-b border-slate-300 text-slate-600"><th className="py-2 pr-3 font-semibold">{unit}</th><th className="py-2 pr-3 font-semibold">Printen</th><th className="py-2 font-semibold">Erop</th></tr></thead>
                  <tbody>
                    {result.layouts.map((entry, n) => {
                      const counts = new Map<string, number>();
                      entry.placements.forEach((placement) => counts.set(placement.itemId, (counts.get(placement.itemId) || 0) + 1));
                      return (
                        <tr key={n} className="border-b border-slate-100 align-top last:border-0">
                          <td className="py-2 pr-3"><button type="button" onClick={() => setActive(n)} className={`min-h-[44px] whitespace-nowrap font-bold underline ${n === index ? 'text-[#b8141a]' : 'text-slate-900'}`}>{unit} {n + 1}</button></td>
                          <td className="py-4 pr-3">{nl(entry.copies, 0)}×</td>
                          <td className="break-words py-4">{[...counts].map(([id, count]) => { const job = jobMap.get(id); return `${count}× ${job?.file.name.replace(/\.[^.]+$/, '')}${job?.label ? ` (${job.label})` : ''}`; }).join(', ')}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
