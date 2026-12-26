import {
  EncryptedPDFError, PDFArray, PDFDocument, PDFName, clip, concatTransformationMatrix, endPath, popGraphicsState, pushGraphicsState, rectangle, rgb,
} from 'pdf-lib';
import type { PDFImage, PDFEmbeddedPage, PDFPage } from 'pdf-lib';
import { A_SIZES, B_SIZES, backLayout, backPlacement, cropMarks, usedBleed, type NestLayout, type NestOptions } from './nesting';

/**
 * Bestanden inlezen en het ingeslagen vel als pdf maken. Het originele bestand blijft ongemoeid:
 * pdf-pagina's gaan als vector mee, jpg's zonder opnieuw comprimeren en png's zonder verlies.
 */

const MM = 72 / 25.4;

/** Eén pagina of afbeelding, zoals je hem rechtop ziet. */
export interface ArtPage {
  /** 0 voor een afbeelding. */
  pageIndex: number;
  /** Hele pagina, inclusief afloop. Bij een afbeelding: pixels. */
  width: number;
  height: number;
  unit: 'mm' | 'px';
  /** Eindformaat in het bestand; alleen bekend bij een pdf. */
  trimWidthMm?: number;
  trimHeightMm?: number;
  /** Afloop die al in het bestand zit. */
  bleedMm: number;
  /** Pixels per inch volgens het bestand zelf. */
  dpi?: number;
}

export interface ArtFile {
  id: string;
  name: string;
  type: 'application/pdf' | 'image/png' | 'image/jpeg';
  bytes: Uint8Array;
  /** Stand volgens de camera (jpg), 1 = rechtop. */
  orientation: number;
  pages: ArtPage[];
  /** Er zit al een CutContour-snijlijn in; dan mag het ontwerp niet vanzelf vergroot worden. */
  hasCutLine: boolean;
}

/** Wat er getekend moet worden voor één ontwerp. */
export interface ArtJob {
  id: string;
  file: ArtFile;
  front: number;
  /** Paginanummer van de achterkant, of null bij enkelzijdig. */
  back: number | null;
  widthMm: number;
  heightMm: number;
  /** Afloop die in het bestand zit, gemeten in het bestand. */
  sourceBleedMm: number;
  /** Afloop die het ontwerp op het vel moet krijgen. */
  bleedMm: number;
  /** 'fill': vak vullen, 'fit': hele ontwerp laten zien. */
  fit: 'fill' | 'fit';
  /** Ontwerp iets vergroten zodat er afloop ontstaat. */
  makeBleed: boolean;
}

const KNOWN_TRIMS: Array<[number, number]> = [...[...A_SIZES, ...B_SIZES].map(([, w, h]): [number, number] => [w, h]), [99, 210], [85, 55], [90, 50]];

/** Herkent bijvoorbeeld 154 × 216 mm als A5 met 3 mm afloop. */
export function guessBleed(width: number, height: number) {
  const small = Math.min(width, height);
  const large = Math.max(width, height);
  for (const bleed of [0, 2, 3, 5]) {
    for (const trim of KNOWN_TRIMS) {
      const a = Math.min(...trim) + 2 * bleed;
      const b = Math.max(...trim) + 2 * bleed;
      if (Math.abs(small - a) < 0.6 && Math.abs(large - b) < 0.6) return bleed;
    }
  }
  return 0;
}

export function sniffType(bytes: Uint8Array): ArtFile['type'] | null {
  const head = String.fromCharCode(...bytes.subarray(0, 1024));
  if (bytes[0] === 0x89 && head.slice(1, 4) === 'PNG') return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (head.includes('%PDF-')) return 'application/pdf';
  return null;
}

/** Maat, resolutie en stand uit de kop van een jpg. */
function readJpeg(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let orientation = 1;
  let dpi: number | undefined;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) { offset += 1; continue; }
    const marker = bytes[offset + 1];
    if (marker === 0xff) { offset += 1; continue; }
    if (marker === 0xda) break;
    const size = view.getUint16(offset + 2);
    const body = offset + 4;
    const text = (from: number, length: number) => String.fromCharCode(...bytes.subarray(from, from + length));
    if (marker === 0xe0 && text(body, 4) === 'JFIF') {
      const unit = bytes[body + 7];
      const density = view.getUint16(body + 8);
      if (density > 1 && unit) dpi = unit === 2 ? density * 2.54 : density;
    } else if (marker === 0xe1 && text(body, 4) === 'Exif') {
      const tiff = body + 6;
      const little = text(tiff, 2) === 'II';
      const directory = tiff + view.getUint32(tiff + 4, little);
      if (directory + 2 <= bytes.length) {
        const count = view.getUint16(directory, little);
        for (let i = 0; i < count && directory + 14 + i * 12 <= bytes.length; i += 1) {
          const entry = directory + 2 + i * 12;
          if (view.getUint16(entry, little) === 0x0112) orientation = view.getUint16(entry + 8, little) || 1;
        }
      }
    } else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: view.getUint16(body + 1), width: view.getUint16(body + 3), orientation: orientation > 8 ? 1 : orientation, dpi };
    }
    offset = body + size - 2;
  }
  throw new Error('Deze jpg is beschadigd en kan niet worden gelezen.');
}

function readPng(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let dpi: number | undefined;
  for (let offset = 8; offset + 12 < bytes.length;) {
    const size = view.getUint32(offset);
    const kind = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (kind === 'pHYs' && bytes[offset + 16] === 1) dpi = view.getUint32(offset + 8) * 0.0254;
    if (kind === 'IDAT') break;
    offset += size + 12;
  }
  return { width: view.getUint32(16), height: view.getUint32(20), dpi };
}

const visibleBox = (page: PDFPage) => {
  const crop = page.getCropBox();
  const media = page.getMediaBox();
  const left = Math.max(crop.x, media.x);
  const bottom = Math.max(crop.y, media.y);
  const right = Math.min(crop.x + crop.width, media.x + media.width);
  const top = Math.min(crop.y + crop.height, media.y + media.height);
  return right > left && top > bottom ? { left, bottom, right, top } : { left: media.x, bottom: media.y, right: media.x + media.width, top: media.y + media.height };
};
const pageTurn = (page: PDFPage) => ((Math.round(page.getRotation().angle / 90) * 90) % 360 + 360) % 360;

async function openPdf(bytes: Uint8Array) {
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (reason) {
    if (reason instanceof EncryptedPDFError || /encrypted/i.test(String(reason))) throw new Error('Deze pdf is beveiligd. Sla hem zonder wachtwoord op en probeer opnieuw.');
    throw new Error('Deze pdf is beschadigd en kan niet worden gelezen.');
  }
}

export async function readArtFile(id: string, name: string, bytes: Uint8Array): Promise<ArtFile> {
  const type = sniffType(bytes);
  if (!type) throw new Error('Dit bestandstype kan niet. Gebruik pdf, jpg of png.');
  if (type === 'application/pdf') {
    const document = await openPdf(bytes);
    const pages = document.getPages().map((page, pageIndex): ArtPage => {
      const box = visibleBox(page);
      const sideways = pageTurn(page) % 180 !== 0;
      const w = (box.right - box.left) / MM;
      const h = (box.top - box.bottom) / MM;
      const trim = page.getTrimBox();
      const edges = [trim.x - box.left, trim.y - box.bottom, box.right - trim.x - trim.width, box.top - trim.y - trim.height].map((value) => value / MM);
      // Alleen een nette, gecentreerde TrimBox vertrouwen; anders naar de maat kijken.
      const tidy = edges.every((value) => value > -0.1) && Math.max(...edges) - Math.min(...edges) < 0.5 && Math.min(...edges) > 0.1;
      const bleedMm = tidy ? Math.round(Math.min(...edges) * 100) / 100 : guessBleed(w, h);
      const width = sideways ? h : w;
      const height = sideways ? w : h;
      return { pageIndex, width, height, unit: 'mm', trimWidthMm: width - 2 * bleedMm, trimHeightMm: height - 2 * bleedMm, bleedMm };
    });
    if (!pages.length) throw new Error("Deze pdf heeft geen pagina's.");
    const hasCutLine = document.context.enumerateIndirectObjects().some(([, object]) => object instanceof PDFArray && object.size() === 4 && String(object.get(1)) === '/CutContour');
    return { id, name, type, bytes, orientation: 1, pages, hasCutLine };
  }
  const info = type === 'image/png' ? { ...readPng(bytes), orientation: 1 } : readJpeg(bytes);
  if (!info.width || !info.height) throw new Error('Deze afbeelding is beschadigd en kan niet worden gelezen.');
  const sideways = info.orientation >= 5;
  return {
    id, name, type, bytes, orientation: info.orientation, hasCutLine: false,
    pages: [{ pageIndex: 0, width: sideways ? info.height : info.width, height: sideways ? info.width : info.height, unit: 'px', bleedMm: 0, dpi: info.dpi }],
  };
}

type Matrix = [number, number, number, number, number, number];
/** Eerst a, dan b. */
const then = (a: Matrix, b: Matrix): Matrix => [
  a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
];
/** Draait een vlak van w × h met de klok mee en zet het weer in de hoek. */
const turn = (degrees: number, w: number, h: number): Matrix => {
  if (degrees === 90) return [0, -1, 1, 0, 0, w];
  if (degrees === 180) return [-1, 0, 0, -1, w, h];
  if (degrees === 270) return [0, 1, -1, 0, h, 0];
  return [1, 0, 0, 1, 0, 0];
};
const EXIF: Record<number, { flip: boolean; turn: number }> = {
  1: { flip: false, turn: 0 }, 2: { flip: true, turn: 0 }, 3: { flip: false, turn: 180 }, 4: { flip: true, turn: 180 },
  5: { flip: true, turn: 270 }, 6: { flip: false, turn: 90 }, 7: { flip: true, turn: 90 }, 8: { flip: false, turn: 270 },
};

/**
 * Waar de hele pagina (rechtop) komt te liggen ten opzichte van het eindformaat, in mm.
 * Het voorbeeld en de pdf gebruiken allebei deze functie.
 */
export function placeArt(job: ArtJob, page: ArtPage, gapMm: number) {
  const trimW = page.width - (page.unit === 'mm' ? 2 * job.sourceBleedMm : 0);
  const trimH = page.height - (page.unit === 'mm' ? 2 * job.sourceBleedMm : 0);
  const pick = job.fit === 'fill' ? Math.max : Math.min;
  let scale = pick(job.widthMm / trimW, job.heightMm / trimH);
  const available = page.unit === 'mm' ? job.sourceBleedMm * scale : 0;
  const wanted = usedBleed(job.bleedMm, gapMm);
  let bleedMm = Math.min(available, wanted);
  if (job.makeBleed && job.fit === 'fill' && bleedMm < wanted - 0.01) {
    bleedMm = wanted;
    scale = Math.max(scale, (job.widthMm + 2 * bleedMm) / page.width, (job.heightMm + 2 * bleedMm) / page.height);
  }
  const width = page.width * scale;
  const height = page.height * scale;
  return { width, height, x: (job.widthMm - width) / 2, y: (job.heightMm - height) / 2, bleedMm };
}

export interface NestPdfOptions {
  layouts: NestLayout[];
  jobs: ArtJob[];
  options: NestOptions;
  flip: 'long' | 'short';
  /** Snijlijn om elk ontwerp als steunkleur CutContour, voor de snijplotter. */
  cutContour: boolean;
  /** Elk vel zo vaak in de pdf zetten als het geprint moet worden. */
  repeatPages: boolean;
}

export async function buildNestPdf({ layouts, jobs, options, flip, cutContour, repeatPages }: NestPdfOptions): Promise<Uint8Array> {
  if (!layouts.length) throw new Error('Er is nog geen indeling om te maken.');
  const output = await PDFDocument.create();
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const used = new Set(layouts.flatMap((layout) => layout.placements.map((placement) => placement.itemId)));
  const active = jobs.filter((job) => used.has(job.id));

  // Elk bestand komt één keer in de pdf, hoe vaak het ook op het vel ligt.
  type Art = { object: PDFEmbeddedPage | PDFImage; image: boolean; upright: Matrix; w: number; h: number };
  const art = new Map<string, Art>();
  const files = new Map(active.map((job) => [job.file.id, job.file]));
  for (const file of files.values()) {
    const needed = [...new Set(active.filter((job) => job.file.id === file.id).flatMap((job) => (job.back === null ? [job.front] : [job.front, job.back])))];
    if (file.type === 'application/pdf') {
      const source = await openPdf(file.bytes);
      const pages = needed.map((index) => source.getPage(index));
      const boxes = pages.map(visibleBox);
      const embedded = await output.embedPages(pages, boxes);
      embedded.forEach((object, i) => {
        const w = boxes[i].right - boxes[i].left;
        const h = boxes[i].top - boxes[i].bottom;
        const degrees = pageTurn(pages[i]);
        const sideways = degrees % 180 !== 0;
        art.set(`${file.id}:${needed[i]}`, { object, image: false, upright: turn(degrees, w, h), w: sideways ? h : w, h: sideways ? w : h });
      });
    } else {
      const object = file.type === 'image/png' ? await output.embedPng(file.bytes) : await output.embedJpg(file.bytes);
      const { flip: mirrored, turn: degrees } = EXIF[file.orientation] || EXIF[1];
      const w = object.width;
      const h = object.height;
      const upright = then(mirrored ? [-1, 0, 0, 1, w, 0] : [1, 0, 0, 1, 0, 0], turn(degrees, w, h));
      const sideways = degrees % 180 !== 0;
      art.set(`${file.id}:0`, { object, image: true, upright, w: sideways ? h : w, h: sideways ? w : h });
    }
  }

  let spotColor: ReturnType<typeof output.context.register> | null = null;
  if (cutContour) {
    const { context } = output;
    const tint = context.register(context.obj({ FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [0, 1, 0, 0], N: 1 }));
    spotColor = context.register(context.obj([PDFName.of('Separation'), PDFName.of('CutContour'), PDFName.of('DeviceCMYK'), tint]));
  }

  const bleedFor = (job: ArtJob) => placeArt(job, job.file.pages[job.front], options.gapMm).bleedMm;

  const drawSide = (layout: NestLayout, side: 'front' | 'back') => {
    const page = output.addPage([layout.widthMm * MM, layout.heightMm * MM]);
    for (const placement of layout.placements) {
      const job = byId.get(placement.itemId);
      const pageIndex = job && (side === 'front' ? job.front : job.back);
      if (!job || pageIndex === null || pageIndex === undefined) continue;
      const source = art.get(`${job.file.id}:${pageIndex}`);
      if (!source) continue;
      const spot = side === 'front' ? { xMm: placement.xMm, yMm: placement.yMm, rotation: placement.rotated ? 90 : 0 } : backPlacement(layout, placement, flip);
      const where = placeArt(job, job.file.pages[pageIndex], options.gapMm);
      const x = spot.xMm * MM;
      const y = (layout.heightMm - spot.yMm - placement.heightMm) * MM;
      const bleed = where.bleedMm * MM;
      const scale = (where.width * MM) / source.w;
      let matrix = then(source.upright, [scale, 0, 0, scale, where.x * MM, where.y * MM]);
      matrix = then(matrix, turn(spot.rotation, job.widthMm * MM, job.heightMm * MM));
      matrix = then(matrix, [1, 0, 0, 1, x, y]);
      page.pushOperators(
        pushGraphicsState(),
        rectangle(x - bleed, y - bleed, placement.widthMm * MM + 2 * bleed, placement.heightMm * MM + 2 * bleed), clip(), endPath(),
        concatTransformationMatrix(...matrix),
      );
      if (source.image) page.drawImage(source.object as PDFImage, { x: 0, y: 0, width: source.object.width, height: source.object.height });
      else page.drawPage(source.object as PDFEmbeddedPage, { x: 0, y: 0 });
      page.pushOperators(popGraphicsState());
    }
    if (options.cropMarks) {
      for (const line of cropMarks(side === 'front' ? layout : backLayout(layout, flip), options.gapMm, (id) => { const job = byId.get(id); return job ? bleedFor(job) : 0; })) {
        page.drawLine({
          start: { x: line.x1 * MM, y: (layout.heightMm - line.y1) * MM },
          end: { x: line.x2 * MM, y: (layout.heightMm - line.y2) * MM },
          thickness: 0.25, color: rgb(0, 0, 0),
        });
      }
    }
    if (spotColor && side === 'front') {
      const colorSpaces = output.context.obj({ CutContour: spotColor });
      page.node.Resources()!.set(PDFName.of('ColorSpace'), colorSpaces);
      const f = (value: number) => (Math.round(value * 1000) / 1000).toString();
      const paths = layout.placements.map((item) => `${f(item.xMm * MM)} ${f((layout.heightMm - item.yMm - item.heightMm) * MM)} ${f(item.widthMm * MM)} ${f(item.heightMm * MM)} re S`);
      page.node.addContentStream(output.context.register(output.context.stream(`q /CutContour CS 1 SCN 0.25 w\n${paths.join('\n')}\nQ`)));
    }
    if (layout.placements.length === 1) {
      // Eén ontwerp op het vel, zoals een poster: eindformaat en afloop ook voor de RIP vastleggen.
      const [only] = side === 'front' ? layout.placements : backLayout(layout, flip).placements;
      const job = byId.get(only.itemId);
      const bleed = job ? bleedFor(job) : 0;
      const bottom = layout.heightMm - only.yMm - only.heightMm;
      page.setTrimBox(only.xMm * MM, bottom * MM, only.widthMm * MM, only.heightMm * MM);
      page.setBleedBox((only.xMm - bleed) * MM, (bottom - bleed) * MM, (only.widthMm + 2 * bleed) * MM, (only.heightMm + 2 * bleed) * MM);
    }
    return page;
  };

  for (const layout of layouts) {
    const hasBack = layout.placements.some((placement) => byId.get(placement.itemId)?.back != null);
    const times = repeatPages ? layout.copies : 1;
    for (let n = 0; n < times; n += 1) {
      drawSide(layout, 'front');
      if (hasBack) drawSide(layout, 'back');
    }
  }
  output.setTitle('Ingeslagen drukwerk');
  output.setProducer('FD Printing Center');
  return output.save();
}
