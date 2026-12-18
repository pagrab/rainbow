DjVu reader
===========

A self-contained web app. Serve this folder from any static web server and open index.html.

It must be served over http(s), not opened as a file (file://), because browsers block
background workers and WebAssembly loading from local files. To open it straight from disk,
use djvu-reader-offline.html instead (everything is embedded in that one file).

Quick local test (needs Python):
    cd djvu-reader
    python3 -m http.server 8000
    then open http://localhost:8000

Hosting: upload the whole folder unchanged (keep the lib/ subfolder) to any static host,
e.g. GitHub Pages, Netlify, or your own web space.

Files
  index.html        interface, page layout, gestures, zoom, page-turn logic
  gl-renderer.js    WebGL renderer (GPU page curl, shadows)
  reader-worker.js  background worker that decodes pages
  lib/              djvu-rs DjVu decoder (WebAssembly, MIT licence; see lib/LICENSE
                    and lib/THIRD_PARTY_NOTICES)
