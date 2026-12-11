# PDF to PDF/X-1a Converter

A free, 100% client-side web tool that converts any PDF to a print-ready
**PDF/X-1a:2001** file for submission to IngramSpark and Repro.

**Your files never leave your browser.** Processing runs entirely in
[Ghostscript compiled to WebAssembly](https://www.npmjs.com/package/@jspawn/ghostscript-wasm).

## What it fixes

- ✅ File Contains Curves
- ✅ PDF Contains ICC Color Profiles
- ✅ Not PDF/X-1a:2001 compliant
- ✅ RGB colour → CMYK conversion

## Files

```
index.html   — UI, form, status/download handling
style.css    — All styles (light + dark mode via prefers-color-scheme)
worker.js    — Web Worker: loads Ghostscript WASM, runs conversion
README.md    — This file
```

No `npm install`, no build step. Push these four files to any static
host and it works.

## Hosting

### GitHub Pages

```bash
git init
git add .
git commit -m "Initial commit"
gh repo create pdf-x1a-converter --public --push
# Then enable Pages in repo Settings → Pages → Deploy from branch: main
```

### Netlify / Vercel

Drag and drop the folder into the Netlify or Vercel web UI. Done.

### Local (development)

Because the Worker uses `{ type: 'module' }`, you can't open `index.html`
directly as a `file://` URL in Chrome — you need a local server:

```bash
# Python
python3 -m http.server 8080

# Node.js (npx, no install)
npx serve .

# VS Code — install "Live Server" extension, click "Go Live"
```

Then open `http://localhost:8080`.

> **Note:** Firefox supports module workers from v114. Safari from v15.
> For older browsers, the tool will display a plain error message.

## Technical notes

### Ghostscript flags

The conversion runs Ghostscript with these key flags:

| Flag | Purpose |
|------|---------|
| `-dPDFX` | Enable PDF/X output mode |
| `-dCompatibilityLevel=1.3` | PDF/X-1a requires PDF ≤ 1.3 (no transparency) |
| `-sDEVICE=pdfwrite` | PDF output driver |
| `-sColorConversionStrategy=CMYK` | Convert all RGB/Lab/etc. to Device CMYK |
| `-sProcessColorModel=DeviceCMYK` | Output device colour model |
| `-dEmbedAllFonts=true` | Required by PDF/X-1a spec |
| `-sDefaultCMYKProfile=default_cmyk.icc` | Use GS built-in CMYK profile |

### PDFX_def.ps

The preamble file is generated in-memory in the Worker and declares:

- `GTS_PDFXVersion (PDF/X-1:2001)` — required metadata string
- `Trapped /False` — PDF/X-1a requires a definite trapped value
- `OutputIntent` with `OutputConditionIdentifier (CGATS TR 001)` — U.S. Web
  Coated (SWOP) v2, the standard North American printing condition
- `DestOutputProfile` pointing at Ghostscript's built-in `default_cmyk.icc`

### Licence note

Ghostscript is licensed under **AGPL v3**. Any project that distributes or
runs Ghostscript (including via WASM) must comply with the AGPL.
This means your project's source code must be publicly available if you
distribute the app. GitHub Pages hosting of a public repo satisfies this.
If you need a commercial (closed-source) licence, contact
[Artifex Software](https://artifex.com/).
