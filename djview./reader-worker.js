// Decodes DjVu pages off the main thread.
// - receives the decoder already compiled (compiled once by the page, shared by all workers)
// - reads the opened file itself, so the page never copies it
// - keeps the last few decoded pages, so a page rendered at several sizes is decoded once
// - returns black-and-white/gray pages as one byte per pixel (a quarter of the memory of colour)
import init, { WasmDocument, WasmPixmap, WasmRenderRequest } from './lib/djvu_rs.js';

let doc = null, gen = 0, out = null, ready = null;
const cache = new Map();          // page index -> WasmPage, least recently used first
const CACHE = 4;

function getPage(i) {
  let p = cache.get(i);
  if (p) { cache.delete(i); cache.set(i, p); return p; }
  p = doc.page(i);
  cache.set(i, p);
  if (cache.size > CACHE) { const [k, old] = cache.entries().next().value; cache.delete(k); old.free(); }
  return p;
}
function clearCache() { for (const p of cache.values()) p.free(); cache.clear(); }

// true when every sampled pixel has r == g == b
function isGray(v) {
  const step = 4 * 61;
  for (let j = 0; j < v.length; j += step) if (v[j] !== v[j + 1] || v[j] !== v[j + 2]) return false;
  return true;
}
function toGray(v) {
  const u = new Uint32Array(v.buffer, v.byteOffset, v.length >> 2), n = u.length, g = new Uint8Array(n);
  for (let o = 0; o < n; o++) g[o] = u[o] & 255;
  return g;
}

async function render(m, o, coarse, wantDerive) {
  const p = getPage(m.page);
  const nat = p.dpi() || 300;
  const H = p.height_at(nat) || 1;
  const dpi = Math.max(1, Math.round(nat * o.h / H));
  let region = null;
  if (o.region) {
    const W2 = p.width_at(dpi), H2 = p.height_at(dpi);
    const x = Math.max(0, Math.floor(o.region[0] * W2)), y = Math.max(0, Math.floor(o.region[1] * H2));
    const w = Math.max(1, Math.min(W2 - x, Math.ceil(o.region[2] * W2))), h = Math.max(1, Math.min(H2 - y, Math.ceil(o.region[3] * H2)));
    const rq = new WasmRenderRequest(dpi);
    rq.set_region(x, y, w, h);
    p.render_request(rq, out);
    rq.free();
    region = [x / W2, y / H2, out.width() / W2, out.height() / H2];
  } else if (coarse) {
    // quick first pass for heavy colour pages: throws for pages with no colour background (text pages)
    const rq = new WasmRenderRequest(dpi);
    rq.set_coarse();
    try { p.render_request(rq, out); } finally { rq.free(); }
  } else {
    p.render_into_pixmap(dpi, out);
  }
  const w = out.width(), h = out.height();
  // partial: a coarse image (a full one may follow); more: this same job will send a better one
  const base = { type: 'page', gen: m.gen, page: m.page, kind: o.kind, h: o.h, region, partial: !!coarse, more: !!coarse && !o.coarseOnly };
  const v = out.view();
  if (m.gray && isGray(v)) {
    const g = toGray(v);
    postMessage({ ...base, gray: g, w, hh: h }, [g.buffer]);
  } else {
    const bmp = await createImageBitmap(new ImageData(out.to_bytes(), w, h));
    let small = null;
    if (wantDerive) {   // the page's small preview, scaled from this render instead of decoding the page again
      try { small = await createImageBitmap(bmp, { resizeWidth: Math.max(1, Math.round(w * wantDerive / h)), resizeHeight: wantDerive, resizeQuality: 'high' }); }
      catch { small = null; }
    }
    postMessage({ ...base, bmp }, [bmp]);
    return small;
  }
  return null;
}

onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'init') {
    ready = (async () => { await init(m.module); out = new WasmPixmap(); })();
    ready.then(
      () => postMessage({ type: 'ready' }),
      (err) => postMessage({ type: 'fatal', msg: String(err && err.message || err) })
    );
    return;
  }
  await ready;
  if (m.type === 'open') {
    gen = m.gen;
    try {
      let buf;
      try { buf = m.file ? await m.file.arrayBuffer() : m.buf; }
      catch (err) {   // some browsers (Safari, on pages opened from disk) don't let a worker read the file: ask for the bytes
        postMessage({ type: 'needbuf', gen: m.gen, sizes: m.sizes });
        return;
      }
      if (m.gen !== gen) return;
      clearCache();
      if (doc) { doc.free(); doc = null; }
      doc = WasmDocument.from_bytes(new Uint8Array(buf));
      const n = doc.page_count();
      let sizes = null;
      if (m.sizes) {
        sizes = new Float32Array(n * 2);
        for (let i = 0; i < n; i++) {
          try {
            const p = doc.page(i);
            const d = p.dpi() || 300;
            sizes[i * 2] = p.width_at(d);
            sizes[i * 2 + 1] = p.height_at(d);
            p.free();
          } catch { sizes[i * 2] = 0; sizes[i * 2 + 1] = 0; }
        }
      }
      postMessage({ type: 'opened', gen, n, sizes });
    } catch (err) {
      postMessage({ type: 'openfail', gen: m.gen, msg: String(err && err.message || err) });
    }
    return;
  }
  if (m.type === 'render') {
    const pOut = m.outs.find((o) => o.kind === 'p');
    let pDone = false;
    for (const o of m.outs) {
      if (!doc || m.gen !== gen) break;
      if (o.kind === 'p' && pDone) continue;
      if (o.coarse || o.coarseOnly) {
        try {
          const small = await render(m, o, true, pOut && !pDone ? pOut.h : 0);
          if (small) { postMessage({ type: 'page', gen: m.gen, page: m.page, kind: 'p', h: pOut.h, bmp: small }, [small]); pDone = true; }
          if (o.coarseOnly) continue;   // far from the reader: the coarse image is enough for now
        } catch { /* no colour background (a text page): its full render is cheap anyway */ }
      }
      try { await render(m, o, false, 0); }
      catch (err) { postMessage({ type: 'pagefail', gen: m.gen, page: m.page, kind: o.kind, msg: String(err && err.message || err) }); }
    }
    postMessage({ type: 'done', gen: m.gen, page: m.page });
  }
};
