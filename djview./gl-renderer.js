// WebGL renderer for the DjVu reader's book view.
// Pages are textures uploaded once; the fold, the flap, every shadow and the curl shading
// are computed per pixel in shaders, so a frame costs a handful of quads on the GPU.
// Coordinates passed in are "local" CSS pixels: x from the spine, y from the top of the page.
window.makeGLRenderer = function (canvas) {
  const opts = { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, powerPreference: 'default' };
  const gl = canvas.getContext('webgl2', opts) || canvas.getContext('webgl', opts);
  if (!gl) return null;
  const gl2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;

  const VS = `
attribute vec2 aP;
uniform vec4 uBox; uniform vec2 uOff; uniform vec2 uRes; uniform float uDpr; uniform float uZ; uniform vec2 uT;
varying vec2 vQ;
void main() {
  vQ = uBox.xy + aP * uBox.zw;
  vec2 px = ((vQ + uOff) * uZ + uT) * uDpr;
  gl_Position = vec4(px.x / uRes.x * 2.0 - 1.0, 1.0 - px.y / uRes.y * 2.0, 0.0, 1.0);
}`;

  const COMMON = `
precision highp float;
varying vec2 vQ;
const vec3 PAPER = vec3(1.0, 0.992, 0.976);
float sdBox(vec2 p, vec4 r) {           // r = x, y, w, h
  vec2 c = r.xy + r.zw * 0.5;
  vec2 d = abs(p - c) - r.zw * 0.5;
  return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
}
bool inUnit(vec2 t) { return t.x >= 0.0 && t.y >= 0.0 && t.x <= 1.0 && t.y <= 1.0; }
vec3 samp(sampler2D s, vec2 t, float gray) { vec4 c = texture2D(s, t); return gray > 0.5 ? c.rrr : c.rgb; }
vec3 gutter(vec3 c, float d, float w) {   // binding shade, d = distance from the spine edge
  float g = clamp(d / w, 0.0, 1.0);
  float a = g < 0.35 ? mix(0.22, 0.07, g / 0.35) : mix(0.07, 0.0, (g - 0.35) / 0.65);
  return mix(c, vec3(0.235, 0.157, 0.078), a);
}`;

  // A page in its slot. uMode: 0 plain, 1 flat part of the turning page (keeps side <= 0),
  // 2 page underneath (darkened beside the fold on side > 0).
  const FS_PAGE = COMMON + `
uniform sampler2D uTex; uniform float uHas; uniform vec4 uSlot; uniform vec4 uImg; uniform float uGray;
uniform sampler2D uDet; uniform float uHasDet; uniform vec4 uDetR; uniform float uDetGray;
uniform float uMirror; uniform float uGut; uniform float uGutW;
uniform vec3 uFold; uniform float uMode; uniform float uK; uniform float uS;
void main() {
  vec2 q = vQ;
  float side = dot(q, uFold.xy) - uFold.z;
  if (uMode > 0.5 && uMode < 1.5 && side > 0.0) discard;
  vec2 uv = (q - uSlot.xy) / uSlot.zw;
  if (uMirror > 0.5) uv.x = 1.0 - uv.x;
  vec3 c = PAPER;
  vec2 t = (uv - uImg.xy) / uImg.zw;
  if (uHas > 0.5 && inUnit(t)) {
    vec2 dt = (t - uDetR.xy) / uDetR.zw;   // sharp region rendered for deep zoom, if any
    c = uHasDet > 0.5 && inUnit(dt) ? samp(uDet, dt, uDetGray) : samp(uTex, t, uGray);
  }
  if (uGut > 0.5) c = gutter(c, uGut < 1.5 ? q.x - uSlot.x : uSlot.x + uSlot.z - q.x, uGutW);
  if (uMode > 0.5 && uMode < 1.5) c *= 1.0 - 0.12 * uK * clamp(1.0 + side / uS, 0.0, 1.0);
  if (uMode > 1.5 && side > 0.0) c = mix(c, vec3(0.118, 0.078, 0.039), 0.45 * uK * clamp(1.0 - side / uS, 0.0, 1.0));
  gl_FragColor = vec4(c, 1.0);
}`;

  // Soft drop shadow of a page rectangle (optionally only its side <= 0 part), plus the stacked page edges.
  const FS_SHADOW = COMMON + `
uniform vec4 uRect; uniform vec2 uShOff; uniform float uBlur; uniform float uA;
uniform vec3 uFold; uniform float uClip; uniform float uEdgeSide; uniform float uE;
void main() {
  vec2 q = vQ;
  if (uE > 0.5) {
    float x0 = uEdgeSide > 0.0 ? uRect.x + uRect.z : uRect.x - uE;
    if (q.x >= x0 && q.x <= x0 + uE && q.y >= uE * 0.6 && q.y <= uRect.y + uRect.w) {
      float m = mod(uEdgeSide > 0.0 ? q.x - x0 : x0 + uE - q.x, 2.0);
      vec3 c = vec3(0.867, 0.831, 0.769);
      if (m > 1.0 && m < 1.6) c = mix(c, vec3(0.47, 0.39, 0.31), 0.35);
      gl_FragColor = vec4(c, 1.0);
      return;
    }
  }
  vec2 p = q - uShOff;
  float sd = sdBox(p, uRect);
  if (uClip > 0.5) sd = max(sd, dot(p, uFold.xy) - uFold.z);
  float x = max(sd + uBlur * 0.15, 0.0) / uBlur;
  float a = uA * exp(-x * x * 2.2);
  if (a < 0.003) discard;
  gl_FragColor = vec4(0.0, 0.0, 0.0, a);
}`;

  // The folded flap: back of the turning sheet, its curl shading, and the shadow it casts.
  const FS_FLAP = COMMON + `
uniform vec3 uFold; uniform vec2 uWH;
uniform sampler2D uTex; uniform float uHas; uniform vec4 uImg; uniform float uGray;     // back page (spread mode)
uniform sampler2D uTex2; uniform float uHas2; uniform vec4 uImg2; uniform float uGray2; // front page, seen through (single mode)
uniform float uSingle; uniform float uAlpha; uniform float uK; uniform float uS2; uniform float uDpr;
uniform float uGutW; uniform vec2 uShOff; uniform float uBlur; uniform float uShA; uniform float uZ;
vec2 refl(vec2 q) { float s = dot(q, uFold.xy) - uFold.z; return q - 2.0 * s * uFold.xy; }
float sdRegion(vec2 r) { return max(sdBox(r, vec4(0.0, 0.0, uWH)), -(dot(r, uFold.xy) - uFold.z)); }
void main() {
  vec2 q = vQ;
  vec2 r = refl(q);
  float sd = sdRegion(r);
  float cov = clamp(0.5 - sd * uDpr * uZ, 0.0, 1.0);
  float sds = sdRegion(refl(q - uShOff));
  float x = max(sds + uBlur * 0.15, 0.0) / uBlur;
  vec4 shadow = vec4(0.0, 0.0, 0.0, uShA * exp(-x * x * 2.2));
  if (cov <= 0.0) {
    if (shadow.a < 0.003) discard;
    gl_FragColor = shadow * uAlpha;
    return;
  }
  vec3 col;
  if (uSingle > 0.5) {
    col = vec3(0.969, 0.953, 0.925);
    vec2 t = (r / uWH - uImg2.xy) / uImg2.zw;
    if (uHas2 > 0.5 && inUnit(t)) col = mix(col, samp(uTex2, t, uGray2), 0.09);
  } else {
    col = PAPER;
    vec2 uv = vec2(1.0 - r.x / uWH.x, r.y / uWH.y);
    vec2 t = (uv - uImg.xy) / uImg.zw;
    if (uHas > 0.5 && inUnit(t)) col = samp(uTex, t, uGray);
    col = gutter(col, r.x, uGutW);
  }
  float g = clamp((dot(r, uFold.xy) - uFold.z) / uS2, 0.0, 1.0);
  float v = g < 0.18 ? mix(-0.22, -0.06, g / 0.18) : g < 0.55 ? mix(-0.06, 0.10, (g - 0.18) / 0.37) : mix(0.10, -0.10, (g - 0.55) / 0.45);
  v *= uK;
  col = v < 0.0 ? col * (1.0 + v) : mix(col, vec3(1.0), v);
  gl_FragColor = mix(shadow, vec4(col, 1.0), cov) * uAlpha;
}`;

  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }
  let progs, buf;
  function build() {
    const vs = compile(gl.VERTEX_SHADER, VS);
    const mk = (fsSrc) => {
      const p = gl.createProgram();
      gl.attachShader(p, vs); gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fsSrc));
      gl.bindAttribLocation(p, 0, 'aP');
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      const u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
      for (let i = 0; i < n; i++) { const name = gl.getActiveUniform(p, i).name; u[name] = gl.getUniformLocation(p, name); }
      return { p, u };
    };
    progs = { page: mk(FS_PAGE), shadow: mk(FS_SHADOW), flap: mk(FS_FLAP) };
    buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  }
  try { build(); } catch (e) { console.warn('WebGL renderer unavailable:', e); return null; }

  const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
  let view = { off: [0, 0], res: [1, 1], dpr: 1, z: 1, t: { x: 0, y: 0 } };
  let cur = null;

  function use(name) {
    const pr = progs[name];
    if (cur !== pr) {
      cur = pr;
      gl.useProgram(pr.p);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    }
    gl.uniform2f(pr.u.uOff, view.off[0], view.off[1]);
    gl.uniform2f(pr.u.uRes, view.res[0], view.res[1]);
    gl.uniform1f(pr.u.uDpr, view.dpr);
    gl.uniform1f(pr.u.uZ, view.z);
    gl.uniform2f(pr.u.uT, view.t.x, view.t.y);
    return pr.u;
  }
  const quad = () => gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  const NOFOLD = [1, 0, 1e9];
  function bindTex(unit, tex) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex || null); }

  return {
    maxTex,
    lost: () => gl.isContextLost(),
    rebuild() { cur = null; build(); },
    // src: an ImageBitmap, or { gray: Uint8Array, w, h } (one byte per pixel).
    // Mipmaps only where a texture is shown smaller than its size (the zoom tier).
    upload(src, mips) {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      const gray = !!src.gray;
      if (gray) {
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        if (gl2) gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, src.w, src.h, 0, gl.RED, gl.UNSIGNED_BYTE, src.gray);
        else gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, src.w, src.h, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, src.gray);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      } else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      const useMips = mips && gl2;
      if (useMips) { gl.generateMipmap(gl.TEXTURE_2D); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); }
      else gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      const w = gray ? src.w : src.width, h = gray ? src.h : src.height;
      return { t, w, h, gray: gray && gl2, bytes: w * h * (gray ? 1 : 4) * (useMips ? 4 / 3 : 1) };
    },
    free(tex) { if (tex) gl.deleteTexture(tex.t); },

    begin(spineX, top, dpr, z = 1, t = { x: 0, y: 0 }) {
      view = { off: [spineX, top], res: [canvas.width, canvas.height], dpr, z, t };
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      cur = null;
    },

    // drop shadow (and page edges) under the page rectangle at x0
    shadow(x0, W, H, o = {}) {
      const u = use('shadow'), m = 60, e = o.e || 0, f = o.fold || NOFOLD;
      gl.uniform4f(u.uBox, x0 - m - e, -m, W + 2 * m + 2 * e, H + 2 * m);
      gl.uniform4f(u.uRect, x0, 0, W, H);
      gl.uniform2f(u.uShOff, 0, o.oy ?? 10);
      gl.uniform1f(u.uBlur, o.blur || 28);
      gl.uniform1f(u.uA, o.a ?? 0.36);
      gl.uniform3f(u.uFold, f[0], f[1], f[2]);
      gl.uniform1f(u.uClip, o.fold ? 1 : 0);
      gl.uniform1f(u.uEdgeSide, o.edgeSide || 1);
      gl.uniform1f(u.uE, e);
      quad();
    },

    // a page image in the slot [x0, x0+W] x [0, H]
    page(tex, x0, W, H, o = {}) {
      const u = use('page'), f = o.fold || NOFOLD;
      gl.uniform4f(u.uBox, x0, 0, W, H);
      gl.uniform4f(u.uSlot, x0, 0, W, H);
      const im = fit(tex, W, H);
      gl.uniform4f(u.uImg, im[0], im[1], im[2], im[3]);
      gl.uniform1f(u.uHas, tex ? 1 : 0);
      gl.uniform1f(u.uGray, tex && tex.gray ? 1 : 0);
      bindTex(0, tex && tex.t); gl.uniform1i(u.uTex, 0);
      const det = o.detail;
      gl.uniform1f(u.uHasDet, det ? 1 : 0);
      if (det) { const r = det.uv; gl.uniform4f(u.uDetR, r[0], r[1], r[2], r[3]); gl.uniform1f(u.uDetGray, det.tex.gray ? 1 : 0); }
      bindTex(1, det && det.tex.t); gl.uniform1i(u.uDet, 1);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1f(u.uMirror, o.mirror ? 1 : 0);
      gl.uniform1f(u.uGut, o.gutter === 'left' ? 1 : o.gutter === 'right' ? 2 : 0);
      gl.uniform1f(u.uGutW, o.gutW || W * 0.09);
      gl.uniform3f(u.uFold, f[0], f[1], f[2]);
      gl.uniform1f(u.uMode, o.mode || 0);
      gl.uniform1f(u.uK, o.k || 0);
      gl.uniform1f(u.uS, o.s || 1);
      quad();
    },

    flap(o) {
      const u = use('flap');
      gl.uniform4f(u.uBox, o.box[0], o.box[1], o.box[2], o.box[3]);
      gl.uniform3f(u.uFold, o.fold[0], o.fold[1], o.fold[2]);
      gl.uniform2f(u.uWH, o.W, o.H);
      const a = fit(o.back, o.W, o.H), b = fit(o.front, o.W, o.H);
      bindTex(0, o.back && o.back.t); gl.uniform1i(u.uTex, 0);
      bindTex(1, o.front && o.front.t); gl.uniform1i(u.uTex2, 1);
      gl.uniform1f(u.uHas, o.back ? 1 : 0); gl.uniform4f(u.uImg, a[0], a[1], a[2], a[3]); gl.uniform1f(u.uGray, o.back && o.back.gray ? 1 : 0);
      gl.uniform1f(u.uHas2, o.front ? 1 : 0); gl.uniform4f(u.uImg2, b[0], b[1], b[2], b[3]); gl.uniform1f(u.uGray2, o.front && o.front.gray ? 1 : 0);
      gl.uniform1f(u.uSingle, o.single ? 1 : 0);
      gl.uniform1f(u.uAlpha, o.alpha);
      gl.uniform1f(u.uK, o.k);
      gl.uniform1f(u.uS2, o.s2);
      gl.uniform1f(u.uGutW, o.gutW);
      gl.uniform2f(u.uShOff, o.shOff[0], o.shOff[1]);
      gl.uniform1f(u.uBlur, o.blur);
      gl.uniform1f(u.uShA, o.shA);
      quad();
      gl.activeTexture(gl.TEXTURE0);
    }
  };

  // where the image sits inside its slot, as fractions of the slot (keeps the page's own aspect)
  function fit(tex, W, H) {
    if (!tex) return [0, 0, 1, 1];
    const s = Math.min(W / tex.w, H / tex.h), iw = tex.w * s / W, ih = tex.h * s / H;
    return [(1 - iw) / 2, (1 - ih) / 2, iw, ih];
  }
};
