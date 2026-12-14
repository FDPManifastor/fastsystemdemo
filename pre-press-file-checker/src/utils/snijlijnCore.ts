// @ts-nocheck
// Snijlijn-maker: kern (vorm vrijstellen, snijlijn, afloop, PDF met steunkleur CutContour). Draait in de browser.
/*
 * Snijlijn-maker (CutContour) - kern.
 * Werkt in de browser en in Node. Geen DOM nodig: alles gaat over pixelarrays.
 *
 * Werkwijze:
 *  1. vorm vrijstellen (alpha, of witte achtergrond weg)
 *  2. gaten dichten, vorm gladstrijken
 *  3. snijlijn: contour / gladde contour / afgeronde rechthoek / ovaal / perfecte cirkel
 *  4. rand: afloop (kleur doortrekken, snijlijn op de rand van het ontwerp)
 *           of witte rand (vorm laten groeien, snijlijn om de witte rand)
 *  5. PDF met het ontwerp en de snijlijn als steunkleur "CutContour"
 */
const C: any = {};
{
  const INF = 1e10;

  /* ------------------------------------------------------------------ */
  /* Afstandstransformatie (exact, met dichtstbijzijnde bronpixel)       */
  /* ------------------------------------------------------------------ */
  function dt1d(f, n, d, arg, v, z) {
    let k = 0;
    v[0] = 0; z[0] = -INF; z[1] = INF;
    for (let q = 1; q < n; q++) {
      let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) {
        k--;
        s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      }
      k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < n; q++) {
      while (z[k + 1] < q) k++;
      d[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
      arg[q] = v[k];
    }
  }

  // feature: Uint8Array (niet nul = bron). Geeft kwadraat-afstand tot de dichtstbijzijnde bron.
  function edt(feature, W, H, wantSrc) {
    const n = W * H;
    const d1 = new Float32Array(n);
    const p1 = wantSrc ? new Int32Array(n) : null;
    const m = Math.max(W, H);
    const f = new Float64Array(m), d = new Float64Array(m), v = new Int32Array(m + 1),
      z = new Float64Array(m + 2), arg = new Int32Array(m);
    for (let x = 0; x < W; x++) {
      for (let y = 0; y < H; y++) f[y] = feature[y * W + x] ? 0 : INF;
      dt1d(f, H, d, arg, v, z);
      for (let y = 0; y < H; y++) { d1[y * W + x] = d[y]; if (p1) p1[y * W + x] = arg[y]; }
    }
    const d2 = new Float32Array(n);
    const src = wantSrc ? new Int32Array(n) : null;
    for (let y = 0; y < H; y++) {
      const o = y * W;
      for (let x = 0; x < W; x++) f[x] = d1[o + x];
      dt1d(f, W, d, arg, v, z);
      for (let x = 0; x < W; x++) {
        d2[o + x] = d[x];
        if (src) { const xs = arg[x]; src[o + x] = p1[o + xs] * W + xs; }
      }
    }
    return { d2, src };
  }

  /* ------------------------------------------------------------------ */
  /* Maskers: componenten, gaten, kleine stukjes                         */
  /* ------------------------------------------------------------------ */
  function labelCC(mask, W, H) {
    const n = W * H, labels = new Int32Array(n), stack = new Int32Array(n);
    const areas = [0]; let cnt = 0;
    for (let s = 0; s < n; s++) {
      if (!mask[s] || labels[s]) continue;
      cnt++; let sp = 0; stack[sp++] = s; labels[s] = cnt; let area = 0;
      while (sp > 0) {
        const p = stack[--sp]; area++;
        const x = p % W, y = (p - x) / W;
        const x0 = x > 0 ? x - 1 : 0, x1 = x < W - 1 ? x + 1 : W - 1;
        const y0 = y > 0 ? y - 1 : 0, y1 = y < H - 1 ? y + 1 : H - 1;
        for (let yy = y0; yy <= y1; yy++) {
          for (let xx = x0; xx <= x1; xx++) {
            const q = yy * W + xx;
            if (mask[q] && !labels[q]) { labels[q] = cnt; stack[sp++] = q; }
          }
        }
      }
      areas.push(area);
    }
    return { labels, count: cnt, areas };
  }

  function fillHoles(mask, W, H) {
    const n = W * H, seen = new Uint8Array(n), stack = new Int32Array(n);
    let sp = 0;
    const push = (p) => { if (!mask[p] && !seen[p]) { seen[p] = 1; stack[sp++] = p; } };
    for (let x = 0; x < W; x++) { push(x); push((H - 1) * W + x); }
    for (let y = 0; y < H; y++) { push(y * W); push(y * W + W - 1); }
    while (sp > 0) {
      const p = stack[--sp]; const x = p % W; const y = (p - x) / W;
      if (x > 0) push(p - 1);
      if (x < W - 1) push(p + 1);
      if (y > 0) push(p - W);
      if (y < H - 1) push(p + W);
    }
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = (mask[i] || !seen[i]) ? 255 : 0;
    return out;
  }

  function dropSmall(mask, W, H, minPx) {
    const { labels, count, areas } = labelCC(mask, W, H);
    const keep = new Uint8Array(count + 1);
    let dropped = 0;
    for (let i = 1; i <= count; i++) { if (areas[i] >= minPx) keep[i] = 1; else dropped++; }
    const out = new Uint8Array(W * H);
    for (let i = 0; i < out.length; i++) if (labels[i] && keep[labels[i]]) out[i] = 255;
    return { mask: out, dropped, kept: count - dropped };
  }

  // sluiten met een schijf (r in pixels): inkepingen < 2r dichtknijpen
  function closeDisk(mask, W, H, r) {
    if (r < 0.5) return mask;
    const r2 = r * r;
    const d1 = edt(mask, W, H, false).d2;
    const notDil = new Uint8Array(W * H);
    for (let i = 0; i < notDil.length; i++) notDil[i] = d1[i] <= r2 ? 0 : 1;
    const d2 = edt(notDil, W, H, false).d2;
    const out = new Uint8Array(W * H);
    for (let i = 0; i < out.length; i++) out[i] = (!notDil[i] && d2[i] > r2) ? 255 : 0;
    return out;
  }

  function morph3(mask, W, H, doErode) {
    const tmp = new Uint8Array(W * H), out = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        let a = mask[y * W + x] ? 1 : 0;
        const l = x > 0 ? (mask[y * W + x - 1] ? 1 : 0) : (doErode ? 0 : 0);
        const r = x < W - 1 ? (mask[y * W + x + 1] ? 1 : 0) : 0;
        tmp[y * W + x] = doErode ? (a & l & r) : (a | l | r);
      }
    }
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const a = tmp[y * W + x];
        const u = y > 0 ? tmp[(y - 1) * W + x] : 0;
        const d = y < H - 1 ? tmp[(y + 1) * W + x] : 0;
        out[y * W + x] = (doErode ? (a & u & d) : (a | u | d)) ? 255 : 0;
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* Vervagen (3x boxblur ~ gauss)                                       */
  /* ------------------------------------------------------------------ */
  function boxH(src, dst, W, H, r) {
    const inv = 1 / (2 * r + 1);
    for (let y = 0; y < H; y++) {
      const o = y * W; let acc = 0;
      for (let k = -r; k <= r; k++) acc += src[o + Math.min(W - 1, Math.max(0, k))];
      dst[o] = acc * inv;
      for (let x = 1; x < W; x++) {
        acc += src[o + Math.min(W - 1, x + r)] - src[o + Math.max(0, x - r - 1)];
        dst[o + x] = acc * inv;
      }
    }
  }
  function boxV(src, dst, W, H, r) {
    const inv = 1 / (2 * r + 1);
    for (let x = 0; x < W; x++) {
      let acc = 0;
      for (let k = -r; k <= r; k++) acc += src[Math.min(H - 1, Math.max(0, k)) * W + x];
      dst[x] = acc * inv;
      for (let y = 1; y < H; y++) {
        acc += src[Math.min(H - 1, y + r) * W + x] - src[Math.max(0, y - r - 1) * W + x];
        dst[y * W + x] = acc * inv;
      }
    }
  }
  // mask (0/255) -> Float32Array 0..1, vervaagd met ongeveer gauss(sigma)
  function blurMask(mask, W, H, sigma) {
    let a = new Float32Array(W * H);
    for (let i = 0; i < a.length; i++) a[i] = mask[i] ? 1 : 0;
    if (sigma < 0.8) return a;
    const passes = 3;
    const wIdeal = Math.sqrt((12 * sigma * sigma) / passes + 1);
    let wl = Math.floor(wIdeal); if (wl % 2 === 0) wl--;
    const wu = wl + 2;
    const m = Math.round((12 * sigma * sigma - passes * wl * wl - 4 * passes * wl - 3 * passes) / (-4 * wl - 4));
    let tmp = new Float32Array(W * H);
    for (let i = 0; i < passes; i++) {
      const r = ((i < m ? wl : wu) - 1) / 2;
      boxH(a, tmp, W, H, r);
      boxV(tmp, a, W, H, r);
    }
    return a;
  }

  /* ------------------------------------------------------------------ */
  /* Contour: marching squares (sub-pixel) + vereenvoudigen              */
  /* ------------------------------------------------------------------ */
  function marching(f, W, H, th) {
    const next = new Map();
    for (let y = 0; y < H - 1; y++) {
      for (let x = 0; x < W - 1; x++) {
        const tl = f[y * W + x] >= th, tr = f[y * W + x + 1] >= th;
        const br = f[(y + 1) * W + x + 1] >= th, bl = f[(y + 1) * W + x] >= th;
        const c = (tl ? 1 : 0) | (tr ? 2 : 0) | (br ? 4 : 0) | (bl ? 8 : 0);
        if (c === 0 || c === 15) continue;
        const T = (y * W + x) * 2, B = ((y + 1) * W + x) * 2;
        const L = (y * W + x) * 2 + 1, R = (y * W + x + 1) * 2 + 1;
        switch (c) {
          case 1: next.set(L, T); break;
          case 2: next.set(T, R); break;
          case 3: next.set(L, R); break;
          case 4: next.set(R, B); break;
          case 5: next.set(L, T); next.set(R, B); break;
          case 6: next.set(T, B); break;
          case 7: next.set(L, B); break;
          case 8: next.set(B, L); break;
          case 9: next.set(B, T); break;
          case 10: next.set(T, R); next.set(B, L); break;
          case 11: next.set(B, R); break;
          case 12: next.set(R, L); break;
          case 13: next.set(R, T); break;
          case 14: next.set(T, L); break;
        }
      }
    }
    const coordOf = (e) => {
      const p = e >> 1; const x = p % W, y = (p - x) / W;
      if ((e & 1) === 0) { const a = f[y * W + x], b = f[y * W + x + 1]; return [x + (th - a) / (b - a) + 0.5, y + 0.5]; }
      const a = f[y * W + x], b = f[(y + 1) * W + x];
      return [x + 0.5, y + (th - a) / (b - a) + 0.5];
    };
    const visited = new Set(); const loops = [];
    for (const start of next.keys()) {
      if (visited.has(start)) continue;
      let e = start; const pts = [];
      while (e !== undefined && !visited.has(e)) { visited.add(e); pts.push(coordOf(e)); e = next.get(e); }
      if (e === start && pts.length >= 3) loops.push(pts);
    }
    return loops;
  }

  function polyArea(p) {
    let a = 0;
    for (let i = 0, n = p.length; i < n; i++) { const q = p[(i + 1) % n]; a += p[i][0] * q[1] - q[0] * p[i][1]; }
    return a / 2;
  }

  function dpRange(pts, i0, i1, eps2, keep) {
    const stack = [[i0, i1]];
    while (stack.length) {
      const [a, b] = stack.pop();
      if (b <= a + 1) continue;
      const ax = pts[a][0], ay = pts[a][1], bx = pts[b][0], by = pts[b][1];
      const dx = bx - ax, dy = by - ay; const len2 = dx * dx + dy * dy;
      let md = -1, mi = -1;
      for (let i = a + 1; i < b; i++) {
        let d2;
        if (len2 === 0) { const ex = pts[i][0] - ax, ey = pts[i][1] - ay; d2 = ex * ex + ey * ey; }
        else {
          const t = ((pts[i][0] - ax) * dx + (pts[i][1] - ay) * dy) / len2;
          const tt = Math.max(0, Math.min(1, t));
          const ex = pts[i][0] - (ax + tt * dx), ey = pts[i][1] - (ay + tt * dy); d2 = ex * ex + ey * ey;
        }
        if (d2 > md) { md = d2; mi = i; }
      }
      if (md > eps2) { keep[mi] = 1; stack.push([a, mi]); stack.push([mi, b]); }
    }
  }
  function simplifyClosed(pts, eps) {
    const n = pts.length; if (n < 5) return pts;
    let fi = 0, fd = -1;
    for (let i = 1; i < n; i++) {
      const dx = pts[i][0] - pts[0][0], dy = pts[i][1] - pts[0][1]; const d = dx * dx + dy * dy;
      if (d > fd) { fd = d; fi = i; }
    }
    const q = pts.concat([pts[0]]); const keep = new Uint8Array(n + 1);
    keep[0] = 1; keep[fi] = 1; keep[n] = 1;
    dpRange(q, 0, fi, eps * eps, keep); dpRange(q, fi, n, eps * eps, keep);
    const out = [];
    for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i]);
    return out;
  }

  // loops uit een vloeiend veld; alleen buitencontouren; kleine stukjes weg
  function traceLoops(F, W, H, ppm, simplifyMm) {
    let loops = marching(F, W, H, 0.5);
    if (!loops.length) return [];
    let big = loops[0], bigA = Math.abs(polyArea(loops[0]));
    for (const l of loops) { const a = Math.abs(polyArea(l)); if (a > bigA) { bigA = a; big = l; } }
    const sign = Math.sign(polyArea(big));
    loops = loops.filter((l) => Math.sign(polyArea(l)) === sign && Math.abs(polyArea(l)) > 4);
    return loops.map((l) => simplifyClosed(l, simplifyMm * ppm)).filter((l) => l.length >= 3);
  }

  function ellipsePath(cx, cy, a, b, mmPerPx) {
    const n = Math.max(96, Math.min(720, Math.round(Math.max(a, b) * mmPerPx * 6)));
    const pts = [];
    for (let i = 0; i < n; i++) { const t = (i / n) * Math.PI * 2; pts.push([cx + a * Math.cos(t), cy + b * Math.sin(t)]); }
    return pts;
  }
  function roundRectPath(cx, cy, hw, hh, r) {
    r = Math.max(0, Math.min(r, hw, hh)); const pts = []; const nc = 20;
    const corners = [[cx + hw - r, cy - hh + r, -Math.PI / 2], [cx + hw - r, cy + hh - r, 0],
      [cx - hw + r, cy + hh - r, Math.PI / 2], [cx - hw + r, cy - hh + r, Math.PI]];
    for (const [x, y, a0] of corners) {
      for (let i = 0; i <= nc; i++) { const t = a0 + (i / nc) * (Math.PI / 2); pts.push([x + r * Math.cos(t), y + r * Math.sin(t)]); }
    }
    return pts;
  }
  function rasterRoundRect(W, H, cx, cy, hw, hh, r) {
    r = Math.max(0, Math.min(r, hw, hh)); const out = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      const py = Math.abs(y + 0.5 - cy) - (hh - r);
      for (let x = 0; x < W; x++) {
        const px = Math.abs(x + 0.5 - cx) - (hw - r);
        const ax = Math.max(px, 0), ay = Math.max(py, 0);
        if (Math.sqrt(ax * ax + ay * ay) + Math.min(Math.max(px, py), 0) - r <= 0) out[y * W + x] = 255;
      }
    }
    return out;
  }
  function rasterEllipse(W, H, cx, cy, a, b) {
    const out = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      const dy = (y + 0.5 - cy) / b;
      for (let x = 0; x < W; x++) {
        const dx = (x + 0.5 - cx) / a;
        if (dx * dx + dy * dy <= 1) out[y * W + x] = 255;
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* Bestand lezen: vorm vrijstellen en bijsnijden                       */
  /* ------------------------------------------------------------------ */
  // rgba: straight alpha, w*h*4
  C.analyzeSource = function (rgba, w, h) {
    const n = w * h;
    let hasAlpha = false;
    for (let i = 0; i < n; i++) if (rgba[i * 4 + 3] < 250) { hasAlpha = true; break; }
    let nf = new Uint8Array(n), edge = new Uint8Array(n);
    if (hasAlpha) {
      for (let i = 0; i < n; i++) { const v = rgba[i * 4 + 3] > 127 ? 255 : 0; nf[i] = v; edge[i] = v; }
    } else {
      for (let i = 0; i < n; i++) {
        const mn = Math.min(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
        nf[i] = mn < 235 ? 255 : 0; edge[i] = mn < 175 ? 255 : 0;
      }
      nf = morph3(morph3(nf, w, h, true), w, h, false);
      edge = morph3(morph3(edge, w, h, true), w, h, false);
    }
    const filled = fillHoles(edge, w, h);
    let x0 = w, x1 = -1, y0 = h, y1 = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (filled[y * w + x]) {
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    if (x1 < 0) return null;
    const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
    const crop = (src, k) => {
      const out = new (src.constructor)(cw * ch * k);
      for (let y = 0; y < ch; y++) {
        const so = ((y + y0) * w + x0) * k; out.set(src.subarray(so, so + cw * k), y * cw * k);
      }
      return out;
    };
    return { hasAlpha, w: cw, h: ch, rgba: crop(rgba, 4), nf: crop(nf, 1), edge: crop(edge, 1), filled: crop(filled, 1) };
  };

  // Op werkresolutie brengen. resizer(rgba,w0,h0,w1,h1) -> straight RGBA
  C.prepareAt = async function (base, widthMm, ppm, resizer) {
    const wMm = widthMm, hMm = widthMm * base.h / base.w;
    const ww = Math.max(8, Math.round(wMm * ppm)), wh = Math.max(8, Math.round(hMm * ppm));
    const rgba = await resizer(base.rgba, base.w, base.h, ww, wh);
    const pack = new Uint8ClampedArray(base.w * base.h * 4);
    for (let i = 0; i < base.w * base.h; i++) {
      pack[i * 4] = base.nf[i]; pack[i * 4 + 1] = base.edge[i]; pack[i * 4 + 2] = base.filled[i]; pack[i * 4 + 3] = 255;
    }
    const m = await resizer(pack, base.w, base.h, ww, wh);
    const nf = new Uint8Array(ww * wh), edge = new Uint8Array(ww * wh), filled = new Uint8Array(ww * wh);
    for (let i = 0; i < ww * wh; i++) {
      nf[i] = m[i * 4] > 127 ? 255 : 0; edge[i] = m[i * 4 + 1] > 127 ? 255 : 0; filled[i] = m[i * 4 + 2] > 127 ? 255 : 0;
    }
    return { ww, wh, ppm: ww / wMm, wMm, hMm: wh / (ww / wMm), scale: ww / base.w, rgba, nf, edge, filled, hasAlpha: base.hasAlpha };
  };

  // Herkent cirkel/ovaal en rechthoek
  C.analyzeShape = function (prep) {
    const { ww, wh, filled } = prep;
    let area = 0, inter = 0, uni = 0;
    const cx = ww / 2, cy = wh / 2, a = ww / 2, b = wh / 2;
    for (let y = 0; y < wh; y++) {
      const dy = (y + 0.5 - cy) / b;
      for (let x = 0; x < ww; x++) {
        const dx = (x + 0.5 - cx) / a; const inE = dx * dx + dy * dy <= 1; const inF = filled[y * ww + x] > 0;
        if (inF) area++; if (inE && inF) inter++; if (inE || inF) uni++;
      }
    }
    const rectIoU = area / (ww * wh), ellipseIoU = inter / uni;
    return { rectIoU, ellipseIoU, isRect: rectIoU >= 0.95, isEllipse: ellipseIoU >= 0.97 && rectIoU < 0.95 };
  };

  C.variantsFor = function (material, an, o) {
    o = o || {}; const bleed = o.bleedMm || 2, wit = o.witMm || 2, join = o.joinWords !== false;
    const snap = !!an.isEllipse; const list = [];
    list.push({
      key: 'contour-afloop', shape: 'contour', edge: 'afloop', mm: bleed, snap, joinWords: join, recommended: true,
      title: snap ? 'Cirkel met afloop' : 'Contour met afloop',
      desc: 'Snijlijn precies op de rand van het ontwerp, de kleur loopt ' + bleed + ' mm door. Geen wit zichtbaar.'
    });
    if (material === 'wit') {
      list.push({
        key: 'contour-wit', shape: 'contour', edge: 'wit', mm: wit, snap, joinWords: join,
        title: snap ? 'Cirkel met witte rand' : 'Contour met witte rand',
        desc: 'Een witte rand van ' + wit + ' mm om het ontwerp, snijlijn om die rand heen.'
      });
      list.push({
        key: 'rect-wit', shape: 'rect', edge: 'wit', mm: wit, title: 'Afgeronde rechthoek',
        desc: 'Het ontwerp op een afgeronde rechthoek met ' + wit + ' mm wit eromheen.'
      });
      list.push({
        key: 'ovaal-wit', shape: 'ellipse', edge: 'wit', mm: wit, title: 'Rond of ovaal',
        desc: 'Het ontwerp op een ronde of ovale sticker met ' + wit + ' mm wit eromheen.'
      });
    } else {
      list.push({
        key: 'glad-afloop', shape: 'glad', edge: 'afloop', mm: bleed, joinWords: true,
        title: 'Gladde contour met afloop',
        desc: 'Een rustigere, afgeronde vorm om het ontwerp, met ' + bleed + ' mm afloop.'
      });
    }
    return list;
  };

  /* ------------------------------------------------------------------ */
  /* Eén opmaak uitrekenen                                               */
  /* ------------------------------------------------------------------ */
  C.compute = function (prep, spec) {
    const { ww, wh, ppm } = prep;
    const mmPerPx = 1 / ppm;
    const mm = spec.mm;
    const extra = spec.shape === 'ellipse' ? Math.ceil(0.3 * Math.max(ww, wh)) : 0;
    const pad = Math.ceil((mm + 3) * ppm) + extra;
    const W = ww + 2 * pad, H = wh + 2 * pad;
    const padU8 = (src) => {
      const out = new Uint8Array(W * H);
      for (let y = 0; y < wh; y++) out.set(src.subarray(y * ww, y * ww + ww), (y + pad) * W + pad);
      return out;
    };
    const rgbaP = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < wh; y++) rgbaP.set(prep.rgba.subarray(y * ww * 4, y * ww * 4 + ww * 4), ((y + pad) * W + pad) * 4);
    const nfP = padU8(prep.nf), edgeP = padU8(prep.edge), flP = padU8(prep.filled);
    const cx = W / 2, cy = H / 2;
    const info = { dropped: 0, holes: 0 };

    // ---- basisvorm S (de vorm waar de snijlijn op ligt bij afloop) ----
    let S, F = null, loopsPx = null;
    const minPieceMm2 = 4;
    if (spec.shape === 'rect') {
      // rechthoek om het ontwerp: bij 'wit' meteen inclusief witte rand
      const hw = ww / 2 + mm * ppm, hh = wh / 2 + mm * ppm;
      const rr = Math.min(mm + 0.06 * Math.min(prep.wMm, prep.hMm), 8) * ppm;
      S = rasterRoundRect(W, H, cx, cy, hw, hh, rr);
      loopsPx = [roundRectPath(cx, cy, hw, hh, rr)];
    } else if (spec.shape === 'ellipse') {
      let k = 1; const a = ww / 2, b = wh / 2;
      for (let y = 0; y < wh; y++) {
        const dy = (y + 0.5 - b) / b;
        for (let x = 0; x < ww; x++) if (prep.filled[y * ww + x]) {
          const dx = (x + 0.5 - a) / a; const q = Math.sqrt(dx * dx + dy * dy); if (q > k) k = q;
        }
      }
      const A = k * a + mm * ppm, B = k * b + mm * ppm;
      S = rasterEllipse(W, H, cx, cy, A, B);
      loopsPx = [ellipsePath(cx, cy, A, B, mmPerPx)];
    } else if (spec.snap) {
      const a = ww / 2, b = wh / 2;
      S = rasterEllipse(W, H, cx, cy, a, b);
      loopsPx = [ellipsePath(cx, cy, a, b, mmPerPx)];
    } else {
      let closingMm = spec.shape === 'glad' ? 3 : (spec.joinWords ? 1.5 : 0.5);
      let smoothMm = spec.shape === 'glad' ? 0.8 : 0.25;
      if (spec.shape !== 'glad' && spec.closeMm != null) { closingMm = Math.max(spec.closeMm, spec.joinWords ? 1.5 : 0); smoothMm = spec.smoothMm; }
      let fl = closeDisk(flP, W, H, closingMm * ppm);
      const r = dropSmall(fl, W, H, Math.round(minPieceMm2 * ppm * ppm));
      info.dropped = r.dropped;
      F = blurMask(r.mask, W, H, Math.max(1, smoothMm * ppm));
      S = new Uint8Array(W * H);
      for (let i = 0; i < S.length; i++) S[i] = F[i] >= 0.5 ? 255 : 0;
      loopsPx = traceLoops(F, W, H, ppm, 0.05);
    }

    let alpha = new Uint8Array(W * H);
    const color = new Uint8ClampedArray(W * H * 4);

    if (spec.edge === 'wit') {
      // ---- witte rand: vorm laten groeien (alleen bij contour/glad; rect en ellipse hebben de rand al) ----
      let SP = S;
      if (spec.shape === 'contour' || spec.shape === 'glad') {
        if (spec.snap) {
          const a = ww / 2 + mm * ppm, b = wh / 2 + mm * ppm;
          SP = rasterEllipse(W, H, cx, cy, a, b);
          loopsPx = [ellipsePath(cx, cy, a, b, mmPerPx)];
        } else {
          const D = edt(S, W, H, false).d2; const r2 = (mm * ppm) * (mm * ppm);
          let G = new Uint8Array(W * H);
          for (let i = 0; i < G.length; i++) G[i] = D[i] <= r2 ? 255 : 0;
          G = fillHoles(G, W, H);
          const F2 = blurMask(G, W, H, Math.max(1, 0.25 * ppm));
          SP = new Uint8Array(W * H);
          for (let i = 0; i < SP.length; i++) SP[i] = F2[i] >= 0.5 ? 255 : 0;
          loopsPx = traceLoops(F2, W, H, ppm, 0.05);
        }
      }
      for (let i = 0; i < W * H; i++) {
        if (!SP[i]) continue;
        const a = rgbaP[i * 4 + 3] / 255;
        color[i * 4] = rgbaP[i * 4] * a + 255 * (1 - a);
        color[i * 4 + 1] = rgbaP[i * 4 + 1] * a + 255 * (1 - a);
        color[i * 4 + 2] = rgbaP[i * 4 + 2] * a + 255 * (1 - a);
        alpha[i] = 255;
      }
    } else {
      // ---- afloop: kleur van de rand doortrekken, snijlijn op de rand van het ontwerp ----
      const er = Math.max(1, Math.round(Math.max(1, prep.scale)));
      const D = edt(S, W, H, false).d2; const bl2 = (mm * ppm) * (mm * ppm);
      const notS = new Uint8Array(W * H); for (let i = 0; i < notS.length; i++) notS[i] = S[i] ? 0 : 255;
      const Db = edt(notS, W, H, false).d2; const er2 = er * er;
      // bronpixels: ontwerp op 1 originele pixel van de rand af
      const edgeIn = new Uint8Array(W * H); const notEdgeIn = new Uint8Array(W * H);
      for (let i = 0; i < edgeIn.length; i++) { edgeIn[i] = (edgeP[i] && S[i]) ? 255 : 0; notEdgeIn[i] = edgeIn[i] ? 0 : 255; }
      const De = edt(notEdgeIn, W, H, false).d2;
      let src = new Uint8Array(W * H), any = false;
      for (let i = 0; i < src.length; i++) if (edgeIn[i] && De[i] > er2) { src[i] = 255; any = true; }
      if (!any) src = edgeIn;
      const nearest = edt(src, W, H, true).src;
      // echte omsloten gaten (binnenkant van een O): onbedrukt laten
      const holeMask = new Uint8Array(W * H);
      for (let i = 0; i < holeMask.length; i++) holeMask[i] = (S[i] && flP[i] && !nfP[i]) ? 255 : 0;
      const hc = labelCC(holeMask, W, H); const holeBig = new Uint8Array(hc.count + 1);
      for (let i = 1; i <= hc.count; i++) if (hc.areas[i] >= ppm * ppm) { holeBig[i] = 1; info.holes++; }
      for (let i = 0; i < W * H; i++) {
        if (D[i] > bl2) continue;
        if (hc.labels[i] && holeBig[hc.labels[i]]) continue;
        const keepOrig = S[i] && Db[i] > er2 && nfP[i];
        const s = keepOrig ? i : nearest[i];
        color[i * 4] = rgbaP[s * 4]; color[i * 4 + 1] = rgbaP[s * 4 + 1]; color[i * 4 + 2] = rgbaP[s * 4 + 2];
        alpha[i] = 255;
      }
    }

    // ---- bijsnijden op het bedrukte gebied ----
    let x0 = W, x1 = -1, y0 = H, y1 = -1;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (alpha[y * W + x]) {
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    if (x1 < 0) return null;
    const pw = x1 - x0 + 1, ph = y1 - y0 + 1;
    const rgba = new Uint8ClampedArray(pw * ph * 4);
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
      const si = (y + y0) * W + x + x0, di = y * pw + x;
      rgba[di * 4] = color[si * 4]; rgba[di * 4 + 1] = color[si * 4 + 1]; rgba[di * 4 + 2] = color[si * 4 + 2];
      rgba[di * 4 + 3] = alpha[si];
    }
    const loops = loopsPx.map((l) => l.map(([x, y]) => [(x - x0) / ppm, (y - y0) / ppm])); // mm, y omlaag
    return {
      w: pw, h: ph, ppm, rgba, loops, pageWmm: pw / ppm, pageHmm: ph / ppm,
      pieces: loops.length, dropped: info.dropped, holes: info.holes,
      nodes: loops.reduce((s, l) => s + l.length, 0), spec
    };
  };


  /* ------------------------------------------------------------------ */
  /* Vaste vorm (cirkel, ovaal, rechthoek ...) met de afbeelding erin    */
  /* spec: {shape:'circle'|'ellipse'|'rect'|'rrect', wMm, hMm, rMm,      */
  /*        fit:'vullen'|'passen', zoom, dx, dy, bg:[r,g,b], bleedMm}    */
  /* ------------------------------------------------------------------ */
  C.computeShape = async function (base, spec, ppm0, resizer) {
    const b = spec.bleedMm, W = spec.wMm, H = (spec.shape === 'circle' || spec.shape === 'square') ? spec.wMm : spec.hMm;
    const pw = Math.max(8, Math.round((W + 2 * b) * ppm0)), ph = Math.max(8, Math.round((H + 2 * b) * ppm0));
    const ppm = pw / (W + 2 * b);
    const cx = pw / 2, cy = ph / 2, hw = (W / 2 + b) * ppm, hh = (H / 2 + b) * ppm;
    let mask, loopPx;
    if (spec.shape === 'circle' || spec.shape === 'ellipse') {
      mask = rasterEllipse(pw, ph, cx, cy, hw, hh);
      loopPx = ellipsePath(cx, cy, W / 2 * ppm, H / 2 * ppm, 1 / ppm);
    } else {
      const r = spec.shape === 'rrect' ? Math.max(0, spec.rMm || 0) : 0;
      mask = rasterRoundRect(pw, ph, cx, cy, hw, hh, r > 0 ? (r + b) * ppm : 0);
      const iw = W / 2 * ppm, ih = H / 2 * ppm;
      loopPx = r > 0 ? [roundRectPath(cx, cy, iw, ih, r * ppm)][0]
        : [[cx - iw, cy - ih], [cx + iw, cy - ih], [cx + iw, cy + ih], [cx - iw, cy + ih]];
    }
    const zoom = spec.zoom || 1;
    const s = (spec.fit === 'passen'
      ? Math.min(W * ppm / base.w, H * ppm / base.h)
      : Math.max((W + 2 * b) * ppm / base.w, (H + 2 * b) * ppm / base.h)) * zoom;
    const sw = base.w * s, sh = base.h * s;
    const ox = (pw - sw) / 2 + (spec.dx || 0) * Math.abs(pw - sw) / 2;
    const oy = (ph - sh) / 2 + (spec.dy || 0) * Math.abs(ph - sh) / 2;
    const bg = spec.bg || [255, 255, 255];
    const out = new Uint8ClampedArray(pw * ph * 4);
    const ix0 = Math.max(0, Math.floor(ox)), ix1 = Math.min(pw, Math.ceil(ox + sw));
    const iy0 = Math.max(0, Math.floor(oy)), iy1 = Math.min(ph, Math.ceil(oy + sh));
    let img = null, iw2 = 0, ih2 = 0;
    if (ix1 > ix0 && iy1 > iy0) {
      const sx0 = Math.max(0, Math.floor((ix0 - ox) / s)), sx1 = Math.min(base.w, Math.ceil((ix1 - ox) / s));
      const sy0 = Math.max(0, Math.floor((iy0 - oy) / s)), sy1 = Math.min(base.h, Math.ceil((iy1 - oy) / s));
      const cw = sx1 - sx0, ch = sy1 - sy0;
      if (cw > 0 && ch > 0) {
        const crop = new Uint8ClampedArray(cw * ch * 4);
        for (let y = 0; y < ch; y++) crop.set(base.rgba.subarray(((y + sy0) * base.w + sx0) * 4, ((y + sy0) * base.w + sx0 + cw) * 4), y * cw * 4);
        iw2 = ix1 - ix0; ih2 = iy1 - iy0;
        img = await resizer(crop, cw, ch, iw2, ih2);
      }
    }
    for (let y = 0; y < ph; y++) {
      for (let x = 0; x < pw; x++) {
        const i = y * pw + x; if (!mask[i]) continue;
        let r = bg[0], g = bg[1], bl = bg[2];
        if (img && x >= ix0 && x < ix1 && y >= iy0 && y < iy1) {
          const j = ((y - iy0) * iw2 + (x - ix0)) * 4, a = img[j + 3] / 255;
          r = img[j] * a + bg[0] * (1 - a); g = img[j + 1] * a + bg[1] * (1 - a); bl = img[j + 2] * a + bg[2] * (1 - a);
        }
        out[i * 4] = r; out[i * 4 + 1] = g; out[i * 4 + 2] = bl; out[i * 4 + 3] = 255;
      }
    }
    const loop = loopPx.map(([x, y]) => [x / ppm, y / ppm]);
    return {
      w: pw, h: ph, ppm, rgba: out, loops: [loop], pageWmm: pw / ppm, pageHmm: ph / ppm, pieces: 1, dropped: 0, holes: 0,
      nodes: loop.length, effDpi: base.w / (sw / ppm / 25.4), spec
    };
  };

  /* ------------------------------------------------------------------ */
  /* PDF met steunkleur CutContour                                       */
  /* ------------------------------------------------------------------ */
  C.buildPdf = async function (PDFLib, res, title) {
    const { PDFDocument, PDFName } = PDFLib;
    const MM = 72 / 25.4;
    const doc = await PDFDocument.create();
    if (title) doc.setTitle(title);
    const ctx = doc.context;
    const pwPt = res.pageWmm * MM, phPt = res.pageHmm * MM;
    const page = doc.addPage([pwPt, phPt]);
    const n = res.w * res.h;
    const rgb = new Uint8Array(n * 3), a = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      rgb[i * 3] = res.rgba[i * 4]; rgb[i * 3 + 1] = res.rgba[i * 4 + 1]; rgb[i * 3 + 2] = res.rgba[i * 4 + 2]; a[i] = res.rgba[i * 4 + 3];
    }
    const smaskRef = ctx.register(ctx.flateStream(a, {
      Type: 'XObject', Subtype: 'Image', Width: res.w, Height: res.h, ColorSpace: 'DeviceGray', BitsPerComponent: 8
    }));
    const imgRef = ctx.register(ctx.flateStream(rgb, {
      Type: 'XObject', Subtype: 'Image', Width: res.w, Height: res.h, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, SMask: smaskRef
    }));
    // steunkleur: 0% = wit, 100% = magenta (standaard formule)
    const fnRef = ctx.register(ctx.obj({ FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [0, 1, 0, 0], N: 1 }));
    const csRef = ctx.register(ctx.obj([PDFName.of('Separation'), PDFName.of('CutContour'), PDFName.of('DeviceCMYK'), fnRef]));
    const f = (v) => (Math.round(v * 1000) / 1000).toString();
    const ops = ['q', f(pwPt) + ' 0 0 ' + f(phPt) + ' 0 0 cm', '/Im0 Do', 'Q', '/CutContour CS', '1 SCN', '0.25 w', '1 j'];
    for (const l of res.loops) {
      l.forEach(([x, y], i) => ops.push(f(x * MM) + ' ' + f(phPt - y * MM) + (i === 0 ? ' m' : ' l')));
      ops.push('h', 'S');
    }
    const contentRef = ctx.register(ctx.stream(ops.join('\n')));
    page.node.set(PDFName.of('Contents'), contentRef);
    const resources = page.node.Resources();
    resources.set(PDFName.of('XObject'), ctx.obj({ Im0: imgRef }));
    resources.set(PDFName.of('ColorSpace'), ctx.obj({ CutContour: csRef }));
    return await doc.save();
  };

}

export default C;

