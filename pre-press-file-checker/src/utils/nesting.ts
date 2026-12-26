/**
 * Nesting: meerdere ontwerpen (ook uit verschillende opdrachten) zo op vellen of een rol leggen
 * dat er weinig afval is. Alleen rekenwerk, zonder DOM of pdf. Alle maten in mm, (0,0) is linksboven.
 *
 * De afspraken zijn gelijk aan utils/imposition.ts: ruimte van snijrand tot snijrand (standaard 5 mm)
 * en nooit meer afloop dan de helft van die ruimte.
 */

export interface NestItem {
  id: string;
  /** Eindformaat (schoongesneden). */
  widthMm: number;
  heightMm: number;
  quantity: number;
  /** Mag het ontwerp een kwartslag gedraaid worden? */
  allowRotate: boolean;
  /** Afloop die rondom beschikbaar is. */
  bleedMm: number;
}

export interface NestMedia {
  kind: 'sheet' | 'roll';
  widthMm: number;
  /** Vel: hoogte. Rol: grootste lengte van één printbestand. */
  heightMm: number;
  /** Rand die de machine niet kan bedrukken. */
  marginMm: number;
}

/**
 * 'straight': alles is met doorlopende rechte sneden los te snijden (stapelsnijder).
 * 'free': dichter op elkaar, voor een snijplotter of los uitsnijden.
 */
export type CutMode = 'straight' | 'free';

export interface NestOptions {
  gapMm: number;
  cut: CutMode;
  cropMarks: boolean;
  /** Lege plekken op vellen vullen met extra exemplaren. */
  fillUp: boolean;
  /** Automatisch grid: elk ontwerp krijgt eigen vellen, met zo veel mogelijk exemplaren per vel. */
  grid?: boolean;
}

export interface Placement {
  itemId: string;
  xMm: number;
  yMm: number;
  /** Maten zoals het op het vel ligt (dus na draaien). */
  widthMm: number;
  heightMm: number;
  /** Een kwartslag met de klok mee gedraaid. */
  rotated: boolean;
}

export interface NestLayout {
  widthMm: number;
  heightMm: number;
  placements: Placement[];
  /** Hoe vaak dit vel (of dit stuk rol) geprint moet worden. */
  copies: number;
}

export interface NestResult {
  layouts: NestLayout[];
  /** Ontwerpen die niet op het vel of de rol passen. */
  tooLarge: string[];
  /** Aantal vellen of stukken rol, herhalingen meegeteld. */
  sheets: number;
  /** Totale lengte (alleen zinvol bij een rol). */
  lengthMm: number;
  /** Deel van het materiaal dat bedrukt product wordt, 0 tot 1. */
  usage: number;
  /** Wat er per ontwerp uitkomt, inclusief extra exemplaren. */
  produced: Record<string, number>;
}

/** ISO 216, staand, in mm. */
export const A_SIZES: Array<[string, number, number]> = [
  ['A8', 52, 74], ['A7', 74, 105], ['A6', 105, 148], ['A5', 148, 210], ['A4', 210, 297], ['A3', 297, 420], ['A2', 420, 594], ['A1', 594, 841], ['A0', 841, 1189],
];
export const B_SIZES: Array<[string, number, number]> = [
  ['B8', 62, 88], ['B7', 88, 125], ['B6', 125, 176], ['B5', 176, 250], ['B4', 250, 353], ['B3', 353, 500], ['B2', 500, 707], ['B1', 707, 1000], ['B0', 1000, 1414],
];
/** Afloop die een toegevoegd ontwerp standaard krijgt. */
export const DEFAULT_BLEED_MM = 2;

export const MARK_GAP_MM = 1;
export const MARK_LENGTH_MM = 4;
/** Een pdf-pagina kan niet langer zijn dan 14.400 punten (5.080 mm). */
export const MAX_PDF_MM = 5000;
const EPS = 1e-6;

interface Rect { x: number; y: number; w: number; h: number }
interface Placed extends Rect { type: number; rotated: boolean }
interface PackType { w: number; h: number; rotate: boolean }
interface Strategy {
  order: 'area' | 'height' | 'width' | 'long';
  orient: 'any' | 'upright' | 'turned';
  score: 'short' | 'long' | 'low';
  split: 'across' | 'along' | 'short';
  cut: CutMode;
}

/** Afloop die een ontwerp echt krijgt. */
export const usedBleed = (availableMm: number, gapMm: number) => Math.max(0, Math.min(availableMm, gapMm / 2));

/** Afstand van de rand van het materiaal tot de eerste snijrand. */
export function edgeInset(items: NestItem[], media: NestMedia, options: NestOptions) {
  const bleed = Math.max(0, ...items.map((item) => usedBleed(item.bleedMm, options.gapMm)));
  return bleed + Math.max(media.marginMm, options.cropMarks ? MARK_GAP_MM + MARK_LENGTH_MM : 0);
}

/**
 * Papier met snijrand: het gekozen formaat blijft helemaal bruikbaar en het vel wordt rondom groter
 * voor afloop en snijtekens. Een A1 met 2 mm afloop wordt zo 608 × 855 mm.
 */
export function withTrimEdge(items: NestItem[], media: NestMedia, options: NestOptions): NestMedia {
  const net = { ...media, marginMm: 0 };
  const edge = edgeInset(items, net, options);
  return { ...net, widthMm: media.widthMm + 2 * edge, heightMm: media.heightMm + 2 * edge };
}

const ORDER: Record<Strategy['order'], (type: PackType) => number> = {
  area: (type) => type.w * type.h,
  height: (type) => type.h,
  width: (type) => type.w,
  long: (type) => Math.max(type.w, type.h),
};

function strategiesFor(roll: boolean, cut: CutMode, many: boolean): Strategy[] {
  const list: Strategy[] = [];
  const orders: Strategy['order'][] = many ? ['area', 'long'] : ['area', 'height', 'width', 'long'];
  const scores: Strategy['score'][] = roll ? ['low'] : many ? ['short', 'low'] : ['short', 'long', 'low'];
  // Bij vrij nesten doen de rechte indelingen ook mee: soms zijn die net zo goed of beter.
  const cuts: Array<[CutMode, Strategy['split'][]]> = [['straight', roll ? ['across'] : ['across', 'along', 'short']]];
  if (cut === 'free') cuts.push(['free', ['across']]);
  for (const order of orders) for (const orient of ['upright', 'turned', 'any'] as const) {
    for (const score of scores) for (const [mode, splits] of cuts) for (const split of splits) list.push({ order, orient, score, split, cut: mode });
  }
  return list;
}

const inside = (a: Rect, b: Rect) => a.x >= b.x - EPS && a.y >= b.y - EPS && a.x + a.w <= b.x + b.w + EPS && a.y + a.h <= b.y + b.h + EPS;

/** Vult één vel van W × H. De maten zijn al inclusief de tussenruimte. */
function fillOne(W: number, H: number, types: PackType[], left: number[], strategy: Strategy, extra: boolean): Placed[] {
  let free: Rect[] = [{ x: 0, y: 0, w: W, h: H }];
  const placed: Placed[] = [];

  const best = (type: PackType, turned: boolean) => {
    const w = turned ? type.h : type.w;
    const h = turned ? type.w : type.h;
    let found: { index: number; w: number; h: number; turned: boolean; a: number; b: number } | null = null;
    for (let index = 0; index < free.length; index += 1) {
      const rect = free[index];
      if (w > rect.w + EPS || h > rect.h + EPS) continue;
      const short = Math.min(rect.w - w, rect.h - h);
      const long = Math.max(rect.w - w, rect.h - h);
      const a = strategy.score === 'low' ? rect.y + h : strategy.score === 'short' ? short : long;
      const b = strategy.score === 'low' ? rect.x : strategy.score === 'short' ? long : short;
      if (!found || a < found.a - EPS || (a < found.a + EPS && b < found.b - EPS)) found = { index, w, h, turned, a, b };
    }
    return found;
  };

  const place = (typeIndex: number) => {
    const type = types[typeIndex];
    const upright = strategy.orient === 'turned' && type.rotate ? null : best(type, false);
    const turned = type.rotate && (strategy.orient !== 'upright' || !upright) ? best(type, true) : null;
    let spot = strategy.orient === 'upright' ? upright || turned : turned || upright;
    if (strategy.orient === 'any' && upright && turned) spot = turned.a < upright.a - EPS ? turned : upright;
    if (!spot && strategy.orient === 'turned') spot = best(type, false);
    if (!spot) return false;
    const rect = free[spot.index];
    const item: Placed = { type: typeIndex, x: rect.x, y: rect.y, w: spot.w, h: spot.h, rotated: spot.turned };
    placed.push(item);

    if (strategy.cut === 'straight') {
      // Elke plaatsing deelt het vak met één doorlopende snede in tweeën.
      const across = strategy.split === 'across' || (strategy.split === 'short' && rect.w - item.w < rect.h - item.h);
      free.splice(spot.index, 1);
      const right = { x: rect.x + item.w, y: rect.y, w: rect.w - item.w, h: across ? item.h : rect.h };
      const below = { x: rect.x, y: rect.y + item.h, w: across ? rect.w : item.w, h: rect.h - item.h };
      for (const part of [right, below]) if (part.w > EPS && part.h > EPS) free.push(part);
      return true;
    }

    // Vrij nesten: alle grootst mogelijke lege rechthoeken bijhouden.
    const keep: Rect[] = [];
    const cutUp: Rect[] = [];
    for (const f of free) {
      const hit = item.x < f.x + f.w - EPS && item.x + item.w > f.x + EPS && item.y < f.y + f.h - EPS && item.y + item.h > f.y + EPS;
      if (!hit) { keep.push(f); continue; }
      if (item.x > f.x + EPS) cutUp.push({ x: f.x, y: f.y, w: item.x - f.x, h: f.h });
      if (item.x + item.w < f.x + f.w - EPS) cutUp.push({ x: item.x + item.w, y: f.y, w: f.x + f.w - item.x - item.w, h: f.h });
      if (item.y > f.y + EPS) cutUp.push({ x: f.x, y: f.y, w: f.w, h: item.y - f.y });
      if (item.y + item.h < f.y + f.h - EPS) cutUp.push({ x: f.x, y: item.y + item.h, w: f.w, h: f.y + f.h - item.y - item.h });
    }
    for (let i = 0; i < cutUp.length; i += 1) {
      const covered = keep.some((other) => inside(cutUp[i], other));
      if (!covered) {
        for (let k = keep.length - 1; k >= 0; k -= 1) if (inside(keep[k], cutUp[i])) keep.splice(k, 1);
        keep.push(cutUp[i]);
      }
    }
    free = keep;
    return true;
  };

  const order = types.map((_, index) => index).sort((a, b) => ORDER[strategy.order](types[b]) - ORDER[strategy.order](types[a]) || a - b);
  for (const index of order) for (let n = 0; n < left[index]; n += 1) if (!place(index)) break;
  if (extra) for (const index of order) if (left[index] >= 0) while (place(index)) { /* vullen tot het vel vol is */ }
  return placed;
}

interface Sheet { W: number; H: number; placed: Placed[]; copies: number }

const areaOf = (placed: Placed[]) => placed.reduce((sum, item) => sum + item.w * item.h, 0);
const depthOf = (placed: Placed[]) => placed.reduce((max, item) => Math.max(max, item.y + item.h), 0);

/** Legt meteen vast hoe vaak hetzelfde vel achter elkaar geprint kan worden. */
function repeats(placed: Placed[], left: number[]) {
  const counts = left.map(() => 0);
  for (const item of placed) counts[item.type] += 1;
  let copies = Infinity;
  counts.forEach((count, index) => { if (count) copies = Math.min(copies, Math.floor(left[index] / count)); });
  return { counts, copies: Math.max(1, copies) };
}

function run(shapes: Array<{ W: number; H: number }>, types: PackType[], quantities: number[], strategies: Strategy[], roll: boolean): Sheet[] {
  const left = [...quantities];
  const sheets: Sheet[] = [];
  while (left.some((count) => count > 0)) {
    let pick: { W: number; H: number; placed: Placed[]; value: number } | null = null;
    for (const shape of shapes) for (const strategy of strategies) {
      const placed = fillOne(shape.W, shape.H, types, left, strategy, false);
      if (!placed.length) continue;
      const value = roll ? areaOf(placed) / (shape.W * depthOf(placed)) : areaOf(placed);
      if (!pick || value > pick.value + EPS) pick = { ...shape, placed, value };
    }
    if (!pick) break;
    const { counts, copies } = repeats(pick.placed, left);
    sheets.push({ W: pick.W, H: pick.H, placed: pick.placed, copies });
    counts.forEach((count, index) => { left[index] -= count * copies; });
  }
  return sheets;
}

const EMPTY: NestResult = { layouts: [], tooLarge: [], sheets: 0, lengthMm: 0, usage: 0, produced: {} };

/** Berekent de beste indeling. Dezelfde invoer geeft altijd dezelfde uitkomst. */
export function nest(allItems: NestItem[], media: NestMedia, options: NestOptions): NestResult {
  const positive = (value: number) => Number.isFinite(value) && value > 0;
  const items = allItems.filter((item) => positive(item.widthMm) && positive(item.heightMm) && Number.isInteger(item.quantity) && item.quantity > 0);
  if (!items.length || !positive(media.widthMm) || !positive(media.heightMm) || !(options.gapMm >= 0) || !(media.marginMm >= 0)) return EMPTY;

  if (options.grid && items.length > 1) {
    const parts = items.map((item) => nest([item], media, options));
    const material = (part: NestResult) => part.layouts.reduce((sum, layout) => sum + layout.widthMm * layout.heightMm * layout.copies, 0);
    const total = parts.reduce((sum, part) => sum + material(part), 0);
    return {
      layouts: parts.flatMap((part) => part.layouts),
      tooLarge: parts.flatMap((part) => part.tooLarge),
      sheets: parts.reduce((sum, part) => sum + part.sheets, 0),
      lengthMm: parts.reduce((sum, part) => sum + part.lengthMm, 0),
      usage: total ? parts.reduce((sum, part) => sum + part.usage * material(part), 0) / total : 0,
      produced: Object.assign({}, ...parts.map((part) => part.produced)),
    };
  }

  const roll = media.kind === 'roll';
  const gap = options.gapMm;
  const inset = edgeInset(items, media, options);
  const maxHeight = roll ? Math.min(media.heightMm, MAX_PDF_MM) : media.heightMm;
  const shape = (w: number, h: number) => ({ W: w - 2 * inset + gap, H: h - 2 * inset + gap });
  const shapes = [shape(media.widthMm, maxHeight)];
  if (!roll && media.widthMm !== maxHeight) shapes.push(shape(maxHeight, media.widthMm));

  const fits = (item: NestItem) => shapes.some(({ W, H }) => {
    const w = item.widthMm + gap;
    const h = item.heightMm + gap;
    return (w <= W + EPS && h <= H + EPS) || (item.allowRotate && h <= W + EPS && w <= H + EPS);
  });
  const usable = items.filter(fits);
  const tooLarge = items.filter((item) => !fits(item)).map((item) => item.id);
  if (!usable.length) return { ...EMPTY, tooLarge };

  const types = usable.map((item) => ({ w: item.widthMm + gap, h: item.heightMm + gap, rotate: item.allowRotate && item.widthMm !== item.heightMm }));
  const quantities = usable.map((item) => item.quantity);

  // Schatting van het aantal per vel: bij heel veel kleine stuks volstaan minder zoekroutes.
  const perSheet = Math.max(...shapes.map(({ W, H }) => (W * H) / Math.min(...types.map((type) => type.w * type.h))));
  const wanted = options.grid || options.fillUp ? Infinity : quantities.reduce((sum, count) => sum + count, 0);
  const busy = Math.min(perSheet, wanted) > 250;
  const strategies = strategiesFor(roll, options.cut, busy);

  const cost = (sheets: Sheet[]) => sheets.reduce((sum, sheet) => sum + sheet.copies * (roll ? depthOf(sheet.placed) - gap + 2 * inset : 1), 0);
  let best = run(shapes, types, quantities, strategies, roll);
  let bestCost = cost(best);
  for (const strategy of strategies) for (const candidateShape of shapes) {
    const candidate = run([candidateShape], types, quantities, [strategy], roll);
    const complete = quantities.every((count, index) => candidate.reduce((sum, sheet) => sum + sheet.copies * sheet.placed.filter((item) => item.type === index).length, 0) === count);
    const candidateCost = cost(candidate);
    // Bij gelijk materiaal: liever minder verschillende vellen.
    if (complete && (candidateCost < bestCost - EPS || (candidateCost < bestCost + EPS && candidate.length < best.length))) {
      best = candidate;
      bestCost = candidateCost;
    }
  }

  if (options.grid && !roll) {
    // Eén ontwerp: het vel met de meeste exemplaren, zo vaak als nodig is voor het aantal.
    let full: Sheet | null = null;
    for (const { W, H } of shapes) for (const strategy of strategies) {
      const placed = fillOne(W, H, types, [Infinity], strategy, false);
      if (placed.length > (full?.placed.length || 0)) full = { W, H, placed, copies: Math.ceil(quantities[0] / placed.length) };
    }
    if (full) best = [full];
  } else if (options.fillUp && !roll) {
    best = best.map((sheet) => {
      const minimum = types.map((_, index) => sheet.placed.filter((item) => item.type === index).length || -1);
      let full = sheet.placed;
      for (const strategy of strategies) {
        const attempt = fillOne(sheet.W, sheet.H, types, minimum, strategy, true);
        const complete = minimum.every((count, index) => count < 0 || attempt.filter((item) => item.type === index).length >= count);
        if (complete && areaOf(attempt) > areaOf(full) + EPS) full = attempt;
      }
      return { ...sheet, placed: full };
    });
  }

  const produced: Record<string, number> = {};
  let productArea = 0;
  let mediaArea = 0;
  let lengthMm = 0;
  const layouts = best.map((sheet): NestLayout => {
    const blockW = Math.max(...sheet.placed.map((item) => item.x + item.w)) - gap;
    const blockH = depthOf(sheet.placed) - gap;
    const widthMm = sheet.W - gap + 2 * inset;
    const heightMm = roll ? blockH + 2 * inset : sheet.H - gap + 2 * inset;
    // Op een vel ligt het geheel in het midden, op een rol tegen de linkerkant.
    const offsetX = roll ? inset : (widthMm - blockW) / 2;
    const offsetY = roll ? inset : (heightMm - blockH) / 2;
    const placements = sheet.placed.map((item): Placement => {
      const source = usable[item.type];
      produced[source.id] = (produced[source.id] || 0) + sheet.copies;
      productArea += source.widthMm * source.heightMm * sheet.copies;
      return { itemId: source.id, xMm: offsetX + item.x, yMm: offsetY + item.y, widthMm: item.w - gap, heightMm: item.h - gap, rotated: item.rotated };
    });
    mediaArea += widthMm * heightMm * sheet.copies;
    lengthMm += heightMm * sheet.copies;
    return { widthMm, heightMm, placements, copies: sheet.copies };
  });
  return { layouts, tooLarge, sheets: layouts.reduce((sum, layout) => sum + layout.copies, 0), lengthMm, usage: productArea / mediaArea, produced };
}

/** Plaats en draaiing op de achterkant, als het vel over de lange of korte zijde wordt omgeslagen. */
export function backPlacement(layout: NestLayout, placement: Placement, flip: 'long' | 'short') {
  const portrait = layout.heightMm >= layout.widthMm;
  const mirrorX = (flip === 'long') === portrait;
  return {
    xMm: mirrorX ? layout.widthMm - placement.xMm - placement.widthMm : placement.xMm,
    yMm: mirrorX ? placement.yMm : layout.heightMm - placement.yMm - placement.heightMm,
    /** Draaiing met de klok mee, zodat voor- en achterkant op elkaar passen als een bladzijde. */
    rotation: mirrorX ? (placement.rotated ? 270 : 0) : (placement.rotated ? 90 : 180),
  };
}

/** Hetzelfde vel, maar dan zoals de achterkant eruitziet. */
export const backLayout = (layout: NestLayout, flip: 'long' | 'short'): NestLayout => ({
  ...layout,
  placements: layout.placements.map((placement) => {
    const { xMm, yMm } = backPlacement(layout, placement, flip);
    return { ...placement, xMm, yMm };
  }),
});

export interface Line { x1: number; y1: number; x2: number; y2: number }

/**
 * Snijtekens: aan de buitenkant waar de snijlijn vrij doorloopt, en kleine tekens in de
 * tussenruimte voor snijranden die van buitenaf niet te zien zijn.
 */
export function cropMarks(layout: NestLayout, gapMm: number, bleedOf: (itemId: string) => number): Line[] {
  const lines: Line[] = [];
  const items = layout.placements;
  const reach = MARK_GAP_MM + MARK_LENGTH_MM;
  for (const vertical of [true, false]) {
    // Beide richtingen met dezelfde code: a loopt langs de snijlijn, p staat er haaks op.
    const boxes = items.map((item) => (vertical
      ? { p: item.xMm, pEnd: item.xMm + item.widthMm, a: item.yMm, aEnd: item.yMm + item.heightMm, bleed: bleedOf(item.itemId) }
      : { p: item.yMm, pEnd: item.yMm + item.heightMm, a: item.xMm, aEnd: item.xMm + item.widthMm, bleed: bleedOf(item.itemId) }));
    const add = (p: number, from: number, to: number) => lines.push(vertical ? { x1: p, y1: from, x2: p, y2: to } : { x1: from, y1: p, x2: to, y2: p });
    const marked = new Set<string>();
    const hidden: Array<{ p: number; a: number; aEnd: number }> = [];
    const key = (p: number) => p.toFixed(1);
    for (const box of boxes) for (const p of [box.p, box.pEnd]) {
      const crossing = boxes.filter((other) => other !== box && other.p - other.bleed < p - EPS && other.pEnd + other.bleed > p + EPS);
      const before = !crossing.some((other) => other.aEnd <= box.a + EPS);
      const after = !crossing.some((other) => other.a >= box.aEnd - EPS);
      if (before) add(p, box.a - box.bleed - MARK_GAP_MM, box.a - box.bleed - reach);
      if (after) add(p, box.aEnd + box.bleed + MARK_GAP_MM, box.aEnd + box.bleed + reach);
      if (before || after) marked.add(key(p));
      else hidden.push({ p, a: box.a, aEnd: box.aEnd });
    }
    const length = Math.min(MARK_LENGTH_MM, gapMm - 1);
    if (length > 0) for (const edge of hidden) {
      if (marked.has(key(edge.p))) continue;
      add(edge.p, edge.a - 0.5, edge.a - 0.5 - length);
      add(edge.p, edge.aEnd + 0.5, edge.aEnd + 0.5 + length);
    }
  }
  return lines;
}
