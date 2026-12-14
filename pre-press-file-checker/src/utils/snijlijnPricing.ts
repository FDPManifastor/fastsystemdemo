/** Prijsregels voor stickers met snijlijn. Alle bedragen ex. btw, per cm² van de snijlijn (contour). */
export type SnijlijnMaterial = 'wit' | 'transparant';

export const SNIJLIJN_PRIJS = {
  perCm2: { wit: 0.008, transparant: 0.010 } as Record<SnijlijnMaterial, number>,
  /** 5% korting per volle 0,5 m² (5000 cm²) totaal oppervlak van de bestelling. */
  kortingPerStap: 0.05,
  stapCm2: 5000,
  kortingMax: 0.40,
  /** Eenmalig per nieuwe order. */
  opstart: 8.5,
  btw: 0.21,
};

export interface SnijlijnPrijs {
  areaCm2: number;
  totCm2: number;
  korting: number;
  perStuk: number;
  stickers: number;
  opstart: number;
  /** Totaal ex. btw (stickers + opstartkosten). */
  totaal: number;
  btwBedrag: number;
  totaalInclBtw: number;
}

export function berekenSnijlijnPrijs(areaCm2: number, aantal: number, materiaal: SnijlijnMaterial, metOpstart = true): SnijlijnPrijs {
  const p = SNIJLIJN_PRIJS;
  const totCm2 = areaCm2 * aantal;
  const korting = Math.min(p.kortingMax, Math.floor(totCm2 / p.stapCm2) * p.kortingPerStap);
  const perStuk = areaCm2 * p.perCm2[materiaal] * (1 - korting);
  const stickers = perStuk * aantal;
  const opstart = metOpstart ? p.opstart : 0;
  const totaal = stickers + opstart;
  const btwBedrag = totaal * p.btw;
  return { areaCm2, totCm2, korting, perStuk, stickers, opstart, totaal, btwBedrag, totaalInclBtw: totaal + btwBedrag };
}

export const euro = (x: number) => `€ ${x.toFixed(2).replace('.', ',')}`;
