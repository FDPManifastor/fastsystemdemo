import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as PDFLib from 'pdf-lib';
import { ArrowLeft, CheckCircle2, AlertTriangle, Download, Loader2, Scissors, UploadCloud } from 'lucide-react';
import CutCore from '../../utils/snijlijnCore';
import { loadPdfJs } from '../../utils/pdfLoader';
import { SNIJLIJN_PRIJS, SnijlijnMaterial, berekenSnijlijnPrijs, euro } from '../../utils/snijlijnPricing';

/* ------------------------------------------------------------------ */
/* Types                                                                */
/* ------------------------------------------------------------------ */
export type SnijlijnType = 'circle' | 'square' | 'rect' | 'free' | 'ellipse' | 'rrect';

/** Wat de maker teruggeeft om in een regel van de opdrachtbon te zetten (bedragen incl. btw). */
export interface SnijlijnApplied {
  description: string;
  widthMm: number;
  heightMm: number;
  quantity: number;
  total: number;
  totalExVat: number;
  source: string;
  material: SnijlijnMaterial;
  /** Het productiebestand met de snijlijn (steunkleur CutContour). */
  productionFile: File;
  /** Het aangeleverde ontwerp. */
  originalFile: File | null;
  /** Voorbeeld met snijlijn (PNG). */
  previewFile: File | null;
}

interface Props {
  onBack?: () => void;
  /** Uit een opdrachtbon of opdracht: begin met deze gegevens. */
  initial?: {
    type?: SnijlijnType; widthMm?: number; heightMm?: number; quantity?: number; material?: SnijlijnMaterial;
    /** Het bestand van de opdracht, dat direct wordt geopend. */
    file?: File;
    /** Afloop die al rondom in dat bestand zit. */
    bleedMm?: number;
  };
  /** Bewaart het bestand met snijlijn bij de opdracht. Geeft een foutmelding terug als het niet lukt. */
  onPrintReady?: (pdf: Uint8Array, fileName: string, note: string) => Promise<string | null>;
  /** Als dit er is, komt er een knop "Overnemen in regel". */
  onApply?: (applied: SnijlijnApplied) => void;
}

interface Variant {
  key: string;
  title: string;
  desc: string;
  recommended?: boolean;
  custom?: boolean;
  fit?: 'vullen' | 'passen';
  shape?: string;
  edge?: string;
  mm?: number;
  snap?: boolean;
  joinWords?: boolean;
  wStar?: number;
  thumb?: string;
  area?: number;
}

const TIGHT: Record<string, { c: number | null; s: number | null; h: string }> = {
  strak: { c: 0.3, s: 0.15, h: 'Strak: volgt elk detail, ook kleine inkepingen. Let op: het mes kan smalle inkepingen niet snijden.' },
  normaal: { c: null, s: null, h: 'Normaal: volgt de vorm, kleine inkepingen gaan dicht.' },
  glad: { c: 2, s: 0.6, h: 'Glad: rustige, afgeronde rand, inkepingen tot ongeveer 4 mm gaan dicht.' },
  heel: { c: 4, s: 1.2, h: 'Heel glad: bijna een simpele bloemvorm om het ontwerp.' },
};
const TIGHT_LABEL: Record<string, string> = { strak: 'Strak', normaal: 'Normaal', glad: 'Glad', heel: 'Heel glad' };
const TYPE_LABEL: Record<SnijlijnType, string> = {
  circle: 'Rond', square: 'Vierkant', rect: 'Rechthoek', free: 'Vrije vorm (volgt het ontwerp)', ellipse: 'Ovaal', rrect: 'Afgeronde rechthoek',
};

/* ------------------------------------------------------------------ */
/* Hulpfuncties (beeld, rekenen, tekenen)                               */
/* ------------------------------------------------------------------ */
const ppmFor = (sizeMm: number, maxPx: number, cap: number) => Math.max(1.5, Math.min(cap, maxPx / sizeMm));
const hex2rgb = (h: string) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

function areaCm2(r: any) {
  let s = 0;
  for (const l of r.loops) {
    let a = 0;
    for (let i = 0; i < l.length; i += 1) { const j = (i + 1) % l.length; a += l[i][0] * l[j][1] - l[j][0] * l[i][1]; }
    s += Math.abs(a) / 2;
  }
  return s / 100;
}
function bbox(r: any) {
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const l of r.loops) for (const p of l) { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
  return { w: x1 - x0, h: y1 - y0 };
}

async function decode(src: Blob | HTMLCanvasElement) {
  let w: number, h: number; let bmp: any;
  if (src instanceof Blob) { bmp = await createImageBitmap(src); w = bmp.width; h = bmp.height; } else { bmp = src; w = src.width; h = src.height; }
  const s = Math.min(1, 3000 / Math.max(w, h));
  const cw = Math.round(w * s), ch = Math.round(h * s);
  const c = document.createElement('canvas'); c.width = cw; c.height = ch;
  const x = c.getContext('2d', { willReadFrequently: true })!; x.imageSmoothingQuality = 'high'; x.drawImage(bmp, 0, 0, cw, ch);
  const d = x.getImageData(0, 0, cw, ch);
  return { data: d.data, w: cw, h: ch };
}

function resizer(buf: Uint8ClampedArray, w0: number, h0: number, w1: number, h1: number): Promise<Uint8ClampedArray> {
  const a = document.createElement('canvas'); a.width = w0; a.height = h0;
  a.getContext('2d')!.putImageData(new ImageData(buf as any, w0, h0), 0, 0);
  const b = document.createElement('canvas'); b.width = w1; b.height = h1;
  const x = b.getContext('2d', { willReadFrequently: true })!; x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
  x.drawImage(a, 0, 0, w1, h1);
  return Promise.resolve(x.getImageData(0, 0, w1, h1).data);
}

function draw(cv: HTMLCanvasElement, r: any, cut: boolean, maxH: number) {
  const sc = maxH ? Math.min(1, (maxH * 2) / r.h) : 1;
  const w = Math.max(1, Math.round(r.w * sc)), h = Math.max(1, Math.round(r.h * sc));
  const off = document.createElement('canvas'); off.width = r.w; off.height = r.h;
  off.getContext('2d')!.putImageData(new ImageData(r.rgba, r.w, r.h), 0, 0);
  cv.width = w; cv.height = h;
  const x = cv.getContext('2d')!; x.imageSmoothingQuality = 'high'; x.drawImage(off, 0, 0, w, h);
  if (cut) {
    x.strokeStyle = '#e5007d'; x.lineWidth = maxH ? 1.4 : Math.max(1.6, w / 700); x.lineJoin = 'round';
    const k = r.ppm * sc;
    for (const l of r.loops) {
      x.beginPath();
      l.forEach((p: number[], j: number) => { if (j) x.lineTo(p[0] * k, p[1] * k); else x.moveTo(p[0] * k, p[1] * k); });
      x.closePath(); x.stroke();
    }
  }
}

const chip = (active: boolean) => `rounded-full border px-3 py-1 text-xs font-bold ${active ? 'border-[#e31c24] bg-rose-50 text-slate-900' : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'}`;
const inputCls = 'w-full min-h-[40px] rounded-lg border border-slate-300 bg-white px-3 text-sm font-bold tabular-nums text-slate-900 focus:border-[#e31c24] focus:outline-none focus:ring-1 focus:ring-[#e31c24]';
const labelCls = 'text-xs font-bold text-slate-600';
const sectionTitle = 'text-[11px] font-extrabold uppercase tracking-wider text-slate-500 mb-2';

/* ------------------------------------------------------------------ */
/* Component                                                            */
/* ------------------------------------------------------------------ */
export default function SnijlijnMaker({ onBack, initial, onApply, onPrintReady }: Props) {
  const [material, setMaterial] = useState<SnijlijnMaterial>(initial?.material ?? 'wit');
  const [type, setType] = useState<SnijlijnType>(initial?.type ?? 'circle');
  const [w, setW] = useState<number>(initial?.widthMm ?? 50);
  const [h, setH] = useState<number>(initial?.heightMm ?? initial?.widthMm ?? 50);
  const [r, setR] = useState<number>(5);
  const [qty, setQty] = useState<number>(initial?.quantity ?? 1);
  const [bleed, setBleed] = useState<number>(initial?.bleedMm ?? 2);
  const [wit, setWit] = useState<number>(2);
  const [join, setJoin] = useState<boolean>(false);
  const [tight, setTight] = useState<string>('normaal');
  const [zoom, setZoom] = useState<number>(1);
  const [dx, setDx] = useState<number>(0);
  const [dy, setDy] = useState<number>(0);
  const [bg, setBg] = useState<string>('#ffffff');
  const [showCut, setShowCut] = useState<boolean>(true);
  const [priceOn, setPriceOn] = useState<boolean>(!initial?.file);

  const [base, setBase] = useState<any>(null);
  /** De hele pagina, zonder witte randen eraf te halen. */
  const [page, setPage] = useState<any>(null);
  const [vector, setVector] = useState<boolean>(false);
  const [fileName, setFileName] = useState<string>('');
  const [originalFile, setOriginalFile] = useState<File | null>(null);
  const [isSample, setIsSample] = useState<boolean>(true);
  const [pdfDoc, setPdfDoc] = useState<any>(null);
  const [pageNo, setPageNo] = useState<number>(1);
  const [message, setMessage] = useState<string>('');
  const [variants, setVariants] = useState<Variant[]>([]);
  const [selectedKey, setSelectedKey] = useState<string>('');
  const [busy, setBusy] = useState<string>('');
  const [stats, setStats] = useState<{ sticker: string; file: string; pieces: number; dropped: number; holes: number; dpi: number | null } | null>(null);
  const [area, setArea] = useState<number>(0);
  const [analysis, setAnalysis] = useState<any>({});
  const [dragOver, setDragOver] = useState(false);

  const bigRef = useRef<HTMLCanvasElement | null>(null);
  const lastRes = useRef<any>(null);
  const token = useRef(0);
  const bigToken = useRef(0);
  const fileInput = useRef<HTMLInputElement | null>(null);

  const isFree = type === 'free';
  const sq = type === 'circle' || type === 'square';
  const box = useMemo(() => ({ W: w, H: sq ? w : h }), [w, h, sq]);

  /* ---- start: het bestand van de opdracht, of anders een voorbeeldontwerp ---- */
  useEffect(() => {
    if (initial?.file) { void useFile(initial.file); return undefined; }
    let alive = true;
    (async () => {
      const c = document.createElement('canvas'); c.width = 900; c.height = 800; const x = c.getContext('2d')!;
      x.fillStyle = '#1f6f4a'; x.beginPath();
      x.moveTo(120, 420); x.bezierCurveTo(60, 200, 260, 60, 450, 90); x.bezierCurveTo(650, 50, 850, 200, 780, 420);
      x.bezierCurveTo(850, 620, 650, 760, 450, 720); x.bezierCurveTo(250, 770, 60, 640, 120, 420); x.fill();
      x.fillStyle = '#f4c542'; x.beginPath(); x.arc(450, 330, 150, 0, 7); x.fill();
      x.fillStyle = '#1f6f4a'; x.beginPath(); x.arc(450, 330, 95, 0, 7); x.fill();
      x.fillStyle = '#fff'; x.font = '700 120px sans-serif'; x.textAlign = 'center'; x.fillText('VOORBEELD', 450, 610);
      const img = await decode(c);
      if (alive) setBase(CutCore.analyzeSource(img.data, img.w, img.h));
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---- hulpfuncties die van de instellingen afhangen ---- */
  const specFor = useCallback((v: Variant) => {
    const s: any = { ...v };
    if (v.shape === 'contour' && TIGHT[tight].c != null) { s.closeMm = TIGHT[tight].c; s.smoothMm = TIGHT[tight].s; }
    return s;
  }, [tight]);

  const shapeSpec = useCallback((fit: string) => ({
    shape: type, wMm: box.W, hMm: box.H, rMm: r, fit, zoom, dx, dy, bg: hex2rgb(bg), bleedMm: bleed,
  }), [type, box, r, zoom, dx, dy, bg, bleed]);

  // Heeft het bestand van de opdracht al de verhouding van de sticker, dan blijft de witruimte erin staan en verandert de schaal niet.
  const shapeBase = useMemo(() => {
    if (!page) return base;
    const ratio = (page.w / page.h) / ((box.W + 2 * bleed) / (box.H + 2 * bleed));
    return Math.abs(ratio - 1) < 0.03 ? page : base;
  }, [page, base, box, bleed]);

  const renderVariant = useCallback(async (v: Variant, ppmCap: number, maxPx: number) => {
    const m = Math.max(box.W, box.H) + 2 * bleed;
    if (v.custom) return CutCore.computeShape(shapeBase, shapeSpec(v.fit!), ppmFor(m, maxPx, ppmCap), resizer);
    const ws = v.wStar!;
    const p = await CutCore.prepareAt(base, ws, ppmFor(Math.max(ws, ws * base.h / base.w), maxPx, ppmCap), resizer);
    return CutCore.compute(p, specFor(v));
  }, [base, shapeBase, box, bleed, shapeSpec, specFor]);

  /* ---- alle opmaken uitrekenen ---- */
  useEffect(() => {
    if (!base) return undefined;
    const tok = ++token.current;
    setBusy('Bezig met berekenen…');
    const timer = setTimeout(async () => {
      try {
        let an: any = {};
        if (isFree) { const pa = await CutCore.prepareAt(base, Math.max(10, box.W * 0.8), 4, resizer); an = CutCore.analyzeShape(pa); }
        if (tok !== token.current) return;
        setAnalysis(an);
        let vs: Variant[];
        if (!isFree) {
          vs = [{ key: 'vullen', fit: 'vullen', custom: true, title: 'Vullen', desc: 'Het ontwerp vult de hele vorm. Wat buiten de vorm valt, wordt afgesneden.', recommended: true }];
          if (material === 'wit') vs.push({ key: 'passen', fit: 'passen', custom: true, title: 'Passen', desc: 'Het hele ontwerp blijft zichtbaar, de rest van de vorm krijgt de kleur rondom.' });
        } else {
          vs = CutCore.variantsFor(material, an, { bleedMm: bleed, witMm: wit, joinWords: join }) as Variant[];
          vs.forEach((v) => { v.joinWords = join; if (v.shape === 'glad') v.joinWords = true; });
          const rec = (an.isRect && material === 'wit') ? 'rect-wit' : 'contour-afloop';
          vs.forEach((v) => { v.recommended = v.key === rec; });
          vs.sort((a, b) => (b.recommended ? 1 : 0) - (a.recommended ? 1 : 0));
        }
        const m = Math.max(box.W, box.H) + 2 * bleed;
        for (const v of vs) {
          if (!v.custom) {
            // Ontwerpbreedte zo kiezen dat de snijlijn in het formaat past.
            const mm = Math.max(box.W, box.H); const ppm = ppmFor(mm, 260, 4); const spec = specFor(v);
            const ev = async (wd: number) => { const p = await CutCore.prepareAt(base, wd, ppm, resizer); const rr = CutCore.compute(p, spec); return rr ? bbox(rr) : { w: wd, h: wd * base.h / base.w }; };
            const w0 = Math.max(10, mm * 0.8), w1 = w0 * 0.7; const a = await ev(w0); const c = await ev(w1);
            const sol = (L: number, x0: number, x1: number, y0: number, y1: number) => { const k = (y0 - y1) / (x0 - x1); return k > 0.05 ? x0 + (L - y0) / k : (x0 * L) / y0; };
            v.wStar = Math.max(3, Math.min(sol(box.W, w0, w1, a.w, c.w), sol(box.H, w0, w1, a.h, c.h)));
            if (tok !== token.current) return;
          }
          const res = v.custom
            ? await CutCore.computeShape(shapeBase, shapeSpec(v.fit!), ppmFor(m, 420, 5), resizer)
            : await (async () => { const p = await CutCore.prepareAt(base, v.wStar!, ppmFor(Math.max(v.wStar!, v.wStar! * base.h / base.w), 420, 5), resizer); return CutCore.compute(p, specFor(v)); })();
          if (tok !== token.current) return;
          if (res) { const cv = document.createElement('canvas'); draw(cv, res, true, 140); v.thumb = cv.toDataURL('image/png'); }
          await new Promise((rs) => setTimeout(rs, 0));
        }
        if (tok !== token.current) return;
        setVariants(vs);
        setSelectedKey((cur) => (vs.some((v) => v.key === cur) ? cur : vs[0].key));
        setBusy('');
      } catch (e: any) {
        console.error(e); setBusy(`Er ging iets mis bij het berekenen: ${e.message}`);
      }
    }, 300);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, material, type, w, h, r, bleed, wit, join, tight, zoom, dx, dy, bg]);

  const current = variants.find((v) => v.key === selectedKey) ?? variants[0];

  /* ---- grote proef ---- */
  useEffect(() => {
    if (!current || !base) return undefined;
    const tok = ++bigToken.current;
    setBusy('Voorbeeld wordt gemaakt…');
    const timer = setTimeout(async () => {
      try {
        const res = await renderVariant(current, 10, 900);
        if (tok !== bigToken.current || !res) return;
        lastRes.current = res;
        if (bigRef.current) draw(bigRef.current, res, showCut, 0);
        const bb = bbox(res);
        setArea(areaCm2(res));
        const dpi = res.effDpi != null ? res.effDpi : base.w / ((current.wStar ?? w) / 25.4);
        setStats({ sticker: `${bb.w.toFixed(1).replace('.', ',')} × ${bb.h.toFixed(1).replace('.', ',')} mm`, file: `${res.pageWmm.toFixed(1)} × ${res.pageHmm.toFixed(1)} mm`, pieces: res.pieces, dropped: res.dropped || 0, holes: res.holes || 0, dpi });
        setBusy('');
      } catch (e: any) { console.error(e); setBusy(`Voorbeeld maken lukte niet: ${e.message}`); }
    }, 20);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.key, current?.wStar, variants]);

  useEffect(() => { if (lastRes.current && bigRef.current) draw(bigRef.current, lastRes.current, showCut, 0); }, [showCut]);

  /* ---- bestand lezen ---- */
  const loadPdfPage = async (doc: any, n: number, f: File | null) => {
    const pg = await doc.getPage(n); const v1 = pg.getViewport({ scale: 1 });
    const s = Math.min(6, 3000 / Math.max(v1.width, v1.height)); const v = pg.getViewport({ scale: s });
    const c = document.createElement('canvas'); c.width = Math.round(v.width); c.height = Math.round(v.height);
    await pg.render({ canvasContext: c.getContext('2d')!, canvas: c, viewport: v, background: 'rgba(0,0,0,0)' }).promise;
    const img = await decode(c); const b = CutCore.analyzeSource(img.data, img.w, img.h);
    if (!b) { setMessage('Geen ontwerp gevonden op deze pagina.'); return false; }
    setBase(b); setPage(f === initial?.file ? { rgba: img.data, w: img.w, h: img.h } : null); setVector(true); return true;
  };
  const useFile = async (f: File) => {
    try {
      setMessage('');
      const isPdf = f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
      if (isPdf) {
        const pdfjs: any = await loadPdfJs();
        const doc = await pdfjs.getDocument({ data: new Uint8Array(await f.arrayBuffer()) }).promise;
        setPdfDoc(doc); setPageNo(1);
        if (!(await loadPdfPage(doc, 1, f))) return;
      } else {
        setPdfDoc(null); setVector(false);
        const img = await decode(f); const b = CutCore.analyzeSource(img.data, img.w, img.h);
        if (!b) { setMessage('Geen ontwerp gevonden in dit bestand.'); return; }
        setBase(b); setPage(f === initial?.file ? { rgba: img.data, w: img.w, h: img.h } : null);
      }
      setFileName(f.name); setOriginalFile(f); setIsSample(false);
    } catch (e) { console.error(e); setMessage('Dit bestand kon niet gelezen worden. Probeer een PDF, PNG of JPG.'); }
  };

  /* ---- bestanden maken ---- */
  const fileBase = () => {
    const n = (fileName || 'sticker').replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9._ -]/g, '').trim() || 'sticker';
    return `${n} ${type} ${current?.key ?? ''} ${Math.round(box.W)}${sq ? '' : `x${Math.round(box.H)}`}mm`.replace(/\s+/g, ' ');
  };
  const buildProduction = async () => {
    const cap = Math.max(8, Math.min(20, base.w / Math.max(1, current!.wStar || w)));
    const res = await renderVariant(current!, current!.custom ? 20 : cap, 3600);
    return CutCore.buildPdf(PDFLib, res, fileBase()) as Promise<Uint8Array>;
  };
  const download = (name: string, blob: Blob) => {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  };
  const onPdf = async () => {
    if (!current) return; setBusy('PDF wordt gemaakt…');
    try { const bytes = await buildProduction(); download(`${fileBase()}.pdf`, new Blob([bytes], { type: 'application/pdf' })); setBusy(`PDF klaar (${(bytes.length / 1048576).toFixed(1)} MB).`); }
    catch (e: any) { console.error(e); setBusy(`PDF maken lukte niet: ${e.message}`); }
  };
  const onReady = async () => {
    if (!current || !onPrintReady) return; setBusy('Bestand wordt bij de opdracht bewaard…');
    try { setBusy((await onPrintReady(await buildProduction(), `${fileBase()}.pdf`, `Snijlijn (CutContour), ${dimText}, ${qty} stuks`)) || 'Opgeslagen bij de opdracht: dit bestand is klaar om te printen.'); }
    catch (e: any) { console.error(e); setBusy(`Opslaan lukte niet: ${e.message}`); }
  };
  const onPng = () => { bigRef.current?.toBlob((b) => { if (b) download(`${fileBase()} voorbeeld.png`, b); }, 'image/png'); };

  /* ---- prijs ---- */
  const ready = !isSample && !!current && area > 0;
  const price = ready ? berekenSnijlijnPrijs(area, qty, material, true) : null;
  const dimText = isFree ? `max. ${Math.round(box.W)} × ${Math.round(box.H)} mm` : type === 'circle' ? `rond, Ø ${Math.round(box.W)} mm` : type === 'square' ? `vierkant, ${Math.round(box.W)} × ${Math.round(box.W)} mm` : `${TYPE_LABEL[type].toLowerCase()}, ${Math.round(box.W)} × ${Math.round(box.H)} mm`;
  const productName = material === 'wit' ? 'Vinyl stickers, wit' : 'Vinyl stickers, transparant';

  const apply = async () => {
    if (!onApply || !price || !current || !stats) return;
    setBusy('Bestand voor de bon wordt gemaakt…');
    try {
      const bytes = await buildProduction();
      const productionFile = new File([bytes], `${fileBase()}.pdf`, { type: 'application/pdf' });
      const png: Blob | null = await new Promise((res) => bigRef.current?.toBlob((b) => res(b), 'image/png'));
      const previewFile = png ? new File([png], `${fileBase()} voorbeeld.png`, { type: 'image/png' }) : null;
      const bb = lastRes.current ? bbox(lastRes.current) : { w: box.W, h: box.H };
      onApply({
        description: `${productName} met snijlijn, ${dimText}`,
        widthMm: Math.round(bb.w * 10) / 10, heightMm: Math.round(bb.h * 10) / 10, quantity: qty,
        total: Math.round(price.totaalInclBtw * 100) / 100, totalExVat: Math.round(price.totaal * 100) / 100,
        source: `Snijlijn-maker: ${area.toFixed(1)} cm² × ${euro(SNIJLIJN_PRIJS.perCm2[material]).replace('€ ', '€ ')}/cm²${price.korting > 0 ? `, ${Math.round(price.korting * 100)}% korting` : ''}, opstart ${euro(price.opstart)} (ex. btw)`,
        material, productionFile, originalFile, previewFile,
      });
      setBusy('');
    } catch (e: any) { console.error(e); setBusy(`Overnemen lukte niet: ${e.message}`); }
  };

  /* ---------------------------------------------------------------- */
  return (
    <div className="mx-auto max-w-7xl space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Scissors className="h-5 w-5 text-[#e31c24]" />
          <h1 className="text-xl font-extrabold text-slate-900">Snijlijn-maker</h1>
          <span className="text-xs text-slate-500">Print-and-cut bestand met CutContour</span>
        </div>
        {onBack && (
          <button type="button" onClick={onBack} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50">
            <ArrowLeft className="h-3.5 w-3.5" /> Terug
          </button>
        )}
      </div>

      <div className="grid gap-4 lg:grid-cols-[20rem_minmax(0,1fr)]">
        {/* ---------------- instellingen ---------------- */}
        <aside className="space-y-5 self-start rounded-2xl border border-slate-200 bg-white p-4">
          <section>
            <h2 className={sectionTitle}>1. Product</h2>
            <div className="grid grid-cols-2 gap-1.5">
              <button type="button" className={chip(material === 'wit')} onClick={() => setMaterial('wit')}>Vinyl wit</button>
              <button type="button" className={chip(material === 'transparant')} onClick={() => setMaterial('transparant')}>Vinyl transparant</button>
            </div>
            <p className="mt-1.5 text-[11px] text-slate-500">{material === 'wit' ? 'Wit vinyl: afloop of witte rand mogelijk.' : 'Transparant vinyl: alleen afloop, geen wit.'}</p>
          </section>

          <section>
            <h2 className={sectionTitle}>2. Formaat en aantal</h2>
            <label className="block">
              <span className={labelCls}>Vorm van de sticker</span>
              <select value={type} onChange={(e) => { const t = e.target.value as SnijlijnType; setType(t); if (t !== 'free' && material === 'transparant') { /* vullen is de enige keuze */ } }} className={`${inputCls} mt-1`}>
                {(['circle', 'square', 'rect', 'free', 'ellipse', 'rrect'] as SnijlijnType[]).map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
              </select>
            </label>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <label className="block"><span className={labelCls}>{type === 'circle' ? 'Diameter (mm)' : type === 'square' ? 'Zijde (mm)' : isFree ? 'Max. breedte (mm)' : 'Breedte (mm)'}</span>
                <input type="number" min={5} max={1000} step={1} value={w} onChange={(e) => { const v = parseFloat(e.target.value); if (v >= 5 && v <= 1000) setW(v); }} className={`${inputCls} mt-1`} /></label>
              {!sq && <label className="block"><span className={labelCls}>{isFree ? 'Max. hoogte (mm)' : 'Hoogte (mm)'}</span>
                <input type="number" min={5} max={1000} step={1} value={h} onChange={(e) => { const v = parseFloat(e.target.value); if (v >= 5 && v <= 1000) setH(v); }} className={`${inputCls} mt-1`} /></label>}
            </div>
            {type === 'rrect' && <label className="mt-2 block"><span className={labelCls}>Hoekstraal (mm)</span>
              <input type="number" min={1} max={50} step={1} value={r} onChange={(e) => { const v = parseFloat(e.target.value); if (v >= 1 && v <= 50) setR(v); }} className={`${inputCls} mt-1`} /></label>}
            <p className="mt-1.5 text-[11px] text-slate-500">{isFree ? 'Het ontwerp wordt zo groot mogelijk in dit formaat gezet, de snijlijn volgt de vorm.' : 'Dit is de buitenmaat van de sticker, de snijlijn ligt precies op deze maat.'}</p>
            <label className="mt-2 block"><span className={labelCls}>Aantal stickers</span>
              <input type="number" min={1} max={100000} step={1} value={qty} onChange={(e) => { const v = parseInt(e.target.value, 10); if (v >= 1) setQty(v); }} className={`${inputCls} mt-1`} /></label>
          </section>

          <section>
            <h2 className={sectionTitle}>3. Ontwerp aanleveren</h2>
            <div
              role="button" tabIndex={0} onClick={() => fileInput.current?.click()}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.current?.click(); } }}
              onDragOver={(e) => { e.preventDefault(); setDragOver(true); }} onDragLeave={() => setDragOver(false)}
              onDrop={(e) => { e.preventDefault(); setDragOver(false); const f = e.dataTransfer.files[0]; if (f) void useFile(f); }}
              className={`flex cursor-pointer flex-col items-center gap-1 rounded-xl border-2 border-dashed px-3 py-4 text-center text-xs ${dragOver ? 'border-[#e31c24] bg-rose-50' : 'border-slate-300 text-slate-500 hover:border-slate-500'}`}
            >
              <UploadCloud className="h-5 w-5 text-slate-400" />
              <b className="text-slate-800">Sleep een bestand hierheen</b>
              of klik om te kiezen (PDF, PNG, JPG, WEBP)
            </div>
            <input ref={fileInput} type="file" hidden accept="application/pdf,.pdf,image/png,image/jpeg,image/webp" onChange={(e) => { const f = e.target.files?.[0]; if (f) void useFile(f); e.target.value = ''; }} />
            <p className="mt-1.5 break-all font-mono text-[11px] text-slate-500">{isSample && initial?.file ? (message ? '' : 'Bestand van de opdracht wordt geopend…') : isSample ? 'Voorbeeld (getekend). Lever het ontwerp aan om te beginnen.' : fileName}</p>
            {message && <p className="mt-1 text-xs font-bold text-rose-700">{message}</p>}
            {pdfDoc && pdfDoc.numPages > 1 && (
              <label className="mt-2 block"><span className={labelCls}>Pagina van de PDF (1 t/m {pdfDoc.numPages})</span>
                <input type="number" min={1} max={pdfDoc.numPages} value={pageNo} onChange={(e) => { const n = parseInt(e.target.value, 10); if (n >= 1 && n <= pdfDoc.numPages) { setPageNo(n); void loadPdfPage(pdfDoc, n, originalFile); } }} className={`${inputCls} mt-1`} /></label>
            )}
          </section>

          <section>
            <h2 className={sectionTitle}>4. Opties</h2>
            <label className="block"><span className={labelCls}>Afloop: <b className="font-mono text-slate-900">{String(bleed).replace('.', ',')} mm</b></span>
              <input type="range" min={0.5} max={3} step={0.5} value={bleed} onChange={(e) => setBleed(parseFloat(e.target.value))} className="mt-1 w-full accent-[#e31c24]" /></label>
            {isFree ? (
              <div className="mt-3 space-y-3">
                <div><span className={labelCls}>Witte rand</span>
                  <div className="mt-1 flex flex-wrap gap-1.5">{[1, 2, 3, 4].map((m) => <button key={m} type="button" className={chip(wit === m)} onClick={() => setWit(m)}>{m} mm</button>)}</div></div>
                <div><span className={labelCls}>Strakheid van de snijrand</span>
                  <div className="mt-1 flex flex-wrap gap-1.5">{Object.keys(TIGHT).map((k) => <button key={k} type="button" className={chip(tight === k)} onClick={() => setTight(k)}>{TIGHT_LABEL[k]}</button>)}</div>
                  <p className="mt-1 text-[11px] text-slate-500">{TIGHT[tight].h}</p></div>
                <label className="flex cursor-pointer items-start gap-2 text-xs text-slate-700"><input type="checkbox" checked={join} onChange={(e) => setJoin(e.target.checked)} className="mt-0.5 accent-[#e31c24]" />
                  <span>Woorden en losse delen samenvoegen tot één snijvorm<br /><span className="text-[11px] text-slate-500">Uit: elk woord of los deel krijgt een eigen snijlijn.</span></span></label>
              </div>
            ) : (
              <div className="mt-3 space-y-3">
                <label className="block"><span className={labelCls}>Inzoomen</span><input type="range" min={1} max={2.5} step={0.05} value={zoom} onChange={(e) => setZoom(parseFloat(e.target.value))} className="mt-1 w-full accent-[#e31c24]" /></label>
                <label className="block"><span className={labelCls}>Horizontaal verschuiven</span><input type="range" min={-100} max={100} step={5} value={dx * 100} onChange={(e) => setDx(parseFloat(e.target.value) / 100)} className="mt-1 w-full accent-[#e31c24]" /></label>
                <label className="block"><span className={labelCls}>Verticaal verschuiven</span><input type="range" min={-100} max={100} step={5} value={dy * 100} onChange={(e) => setDy(parseFloat(e.target.value) / 100)} className="mt-1 w-full accent-[#e31c24]" /></label>
                <label className="block"><span className={labelCls}>Kleur rondom (bij Passen)</span>
                  <input type="color" value={bg} onChange={(e) => setBg(e.target.value)} className="mt-1 h-9 w-16 rounded-lg border border-slate-300 bg-white p-0.5" />
                  <span className="ml-2 text-[11px] text-slate-500">Zonder witte inkt wordt wit bij transparant vinyl niet bedrukt.</span></label>
              </div>
            )}
          </section>

          {stats && (
            <section className="space-y-1 text-xs">
              <div className="flex justify-between"><span className="text-slate-500">Sticker (snijlijn)</span><span className="font-mono font-bold">{stats.sticker}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">Bestand</span><span className="font-mono font-bold">{stats.file}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">Snijvormen</span><span className="font-mono font-bold">{stats.pieces}</span></div>
              {stats.dropped > 0 && <div className="flex justify-between"><span className="text-slate-500">Weggelaten spikkels</span><span className="font-mono font-bold">{stats.dropped}</span></div>}
              <div className={`mt-2 flex gap-2 rounded-lg px-2.5 py-1.5 font-medium ${vector || (stats.dpi ?? 999) >= 150 ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-800'}`}>
                {vector || (stats.dpi ?? 999) >= 150 ? <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" /> : <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
                <span>{vector ? 'PDF: vectoren worden scherp omgezet naar het drukbestand.' : (stats.dpi ?? 999) >= 150 ? `Resolutie ongeveer ${Math.round(stats.dpi!)} dpi in dit formaat.` : `Lage resolutie: ongeveer ${Math.round(stats.dpi!)} dpi in dit formaat. Het ontwerp kan onscherp worden.`}</span>
              </div>
              {isFree && <p className="rounded-lg bg-slate-50 px-2.5 py-1.5 text-slate-600">{analysis.isEllipse ? 'Herkend: ronde of ovale vorm.' : analysis.isRect ? 'Herkend: rechthoekige vorm.' : 'Herkend: vrije vorm, de snijlijn volgt de contour.'}</p>}
              {stats.holes > 0 && <p className="rounded-lg bg-slate-50 px-2.5 py-1.5 text-slate-600">{stats.holes} {stats.holes === 1 ? 'gat blijft' : 'gaten blijven'} onbedrukt (bijvoorbeeld de binnenkant van een O).</p>}
            </section>
          )}
        </aside>

        {/* ---------------- voorbeelden en proef ---------------- */}
        <main className="min-w-0 space-y-4">
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-label="Voorbeelden van de opmaak">
            {variants.map((v) => (
              <button key={v.key} type="button" onClick={() => setSelectedKey(v.key)} aria-pressed={v.key === selectedKey}
                className={`flex min-w-0 flex-col gap-2 rounded-xl border-2 bg-white p-2.5 text-left ${v.key === selectedKey ? 'border-[#e31c24] ring-2 ring-rose-100' : 'border-slate-200 hover:border-slate-400'}`}>
                <div className="flex h-32 items-center justify-center overflow-hidden rounded-lg bg-slate-100">
                  {v.thumb ? <img src={v.thumb} alt="" className="max-h-full max-w-full" /> : <Loader2 className="h-4 w-4 animate-spin text-slate-400" />}
                </div>
                <div className="flex items-center justify-between gap-2 text-sm font-extrabold text-slate-900">
                  <span>{v.title}</span>
                  {v.recommended && variants.length > 1 && <span className="rounded-full bg-rose-50 px-2 py-0.5 text-[10px] font-extrabold text-[#e31c24]">Aanbevolen</span>}
                </div>
                <p className="text-[11px] leading-snug text-slate-500">{v.desc}</p>
              </button>
            ))}
          </div>

          <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-extrabold text-slate-900">{current ? `${current.title} · ${dimText}` : 'Proef'}</h2>
              <label className="flex cursor-pointer items-center gap-2 text-xs font-bold text-slate-700"><input type="checkbox" checked={showCut} onChange={(e) => setShowCut(e.target.checked)} className="accent-[#e31c24]" /> Snijlijn tonen</label>
            </div>
            <div className="flex min-h-[300px] items-center justify-center overflow-auto rounded-xl bg-slate-300 p-4">
              <canvas ref={bigRef} width={10} height={10} aria-label="Voorbeeld van het gekozen bestand" className="block h-auto max-w-full shadow-md" />
            </div>
            <div className="flex flex-wrap gap-4 text-[11px] text-slate-500">
              <span className="flex items-center gap-1.5"><i className="inline-block w-3.5 border-t-2 border-[#e5007d]" /> Snijlijn (CutContour)</span>
              <span className="flex items-center gap-1.5"><i className="inline-block h-3 w-3 border border-slate-300 bg-white" /> Wit gedrukt</span>
              <span className="flex items-center gap-1.5"><i className="inline-block h-3 w-3 border border-slate-300 bg-slate-300" /> Niet bedrukt</span>
            </div>
            <p className="min-h-[18px] text-xs text-slate-500" role="status">{busy}</p>
            <div className="flex flex-wrap gap-2">
              {onApply && (
                <button type="button" onClick={apply} disabled={!ready || !price} className="rounded-lg bg-[#e31c24] px-4 py-2.5 text-sm font-extrabold text-white hover:bg-[#b8141a] disabled:cursor-not-allowed disabled:opacity-50">
                  Overnemen in regel
                </button>
              )}
              {onPrintReady && (
                <button type="button" onClick={onReady} disabled={!ready || busy.endsWith('…')} className="rounded-lg bg-emerald-700 px-4 py-2.5 text-sm font-extrabold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50">Klaar om te printen</button>
              )}
              <button type="button" onClick={onPdf} disabled={!current} className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-bold text-white hover:bg-slate-700 disabled:opacity-50"><Download className="h-4 w-4" /> PDF downloaden (met CutContour)</button>
              <button type="button" onClick={onPng} disabled={!current} className="rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50">Voorbeeld als PNG</button>
            </div>
          </section>

          {/* ---------------- prijsopgave ---------------- */}
          <section className="ml-auto w-full max-w-2xl space-y-3 rounded-2xl border border-slate-200 bg-white p-4">
            <div className="flex items-baseline justify-between border-b-2 border-slate-900 pb-2">
              <h2 className="text-lg font-extrabold text-slate-900">Prijsopgave</h2>
              <span className="text-xs text-slate-500">{new Date().toLocaleDateString('nl-NL', { day: 'numeric', month: 'long', year: 'numeric' })}</span>
            </div>
            <label className="flex cursor-pointer items-start gap-2 text-xs text-slate-700"><input type="checkbox" checked={priceOn} onChange={(e) => setPriceOn(e.target.checked)} className="mt-0.5 accent-[#e31c24]" />
              <span>Prijs berekenen (nieuwe order)<br /><span className="text-[11px] text-slate-500">Uit bij een opdracht die al betaald is.</span></span></label>
            {priceOn && !price && <p className="text-xs text-slate-500">De prijs verschijnt zodra het ontwerp is aangeleverd.</p>}
            {priceOn && price && (
              <table className="w-full border-collapse text-sm">
                <thead><tr className="border-b border-slate-200 text-[11px] uppercase tracking-wider text-slate-500"><th className="py-2 text-left font-bold">Omschrijving</th><th className="py-2 text-right font-bold">Aantal</th><th className="py-2 text-right font-bold">Bedrag</th></tr></thead>
                <tbody className="[&_td]:border-b [&_td]:border-slate-100 [&_td]:py-2 [&_td]:align-top">
                  <tr><td>{productName}<span className="block text-xs text-slate-500">{dimText} · {price.areaCm2.toFixed(1).replace('.', ',')} cm² per sticker</span></td><td className="text-right tabular-nums">{qty.toLocaleString('nl-NL')}</td><td className="text-right tabular-nums">{euro(price.stickers)}</td></tr>
                  <tr><td>Tarief<span className="block text-xs text-slate-500">{SNIJLIJN_PRIJS.perCm2[material].toFixed(3).replace('.', ',')} per cm² · totaal {(price.totCm2 / 10000).toFixed(2).replace('.', ',')} m²</span></td><td /><td /></tr>
                  {price.korting > 0 && <tr><td>Hoeveelheidskorting<span className="block text-xs text-slate-500">{Math.round(price.korting * 100)}% (reeds verwerkt)</span></td><td /><td /></tr>}
                  <tr><td>Prijs per sticker<span className="block text-xs text-slate-500">ex. btw</span></td><td /><td className="text-right tabular-nums">{euro(price.perStuk)}</td></tr>
                  <tr><td>Opstartkosten<span className="block text-xs text-slate-500">eenmalig per order</span></td><td /><td className="text-right tabular-nums">{euro(price.opstart)}</td></tr>
                </tbody>
                <tfoot className="[&_td]:py-1.5">
                  <tr className="border-t border-slate-900"><td className="pt-2.5">Subtotaal ex. btw</td><td /><td className="pt-2.5 text-right tabular-nums">{euro(price.totaal)}</td></tr>
                  <tr><td>Btw {Math.round(SNIJLIJN_PRIJS.btw * 100)}%</td><td /><td className="text-right tabular-nums">{euro(price.btwBedrag)}</td></tr>
                  <tr className="border-t-2 border-slate-900 text-lg font-extrabold"><td className="pt-2.5">Totaal incl. btw</td><td /><td className="pt-2.5 text-right tabular-nums">{euro(price.totaalInclBtw)}</td></tr>
                </tfoot>
              </table>
            )}
            <p className="text-[11px] text-slate-500">Alle bedragen zijn in euro. Prijzen zijn exclusief btw, tenzij anders vermeld.</p>
          </section>
        </main>
      </div>
    </div>
  );
}
