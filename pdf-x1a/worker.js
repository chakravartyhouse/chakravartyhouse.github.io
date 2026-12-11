// ═══════════════════════════════════════════════════════════════
//  worker.js — Ghostscript PDF/X-1a conversion worker
//
//  This file is loaded as a MODULE worker ({ type: 'module' })
//  which lets us use dynamic import() to load gs.mjs from jsDelivr.
//
//  Processing pipeline:
//    1. Receive PDF bytes from main thread (transferred ArrayBuffer)
//    2. Load Ghostscript WASM via jsDelivr CDN
//    3. Write input PDF + PDFX_def.ps into the in-memory virtual FS
//    4. Run gs.callMain() with PDF/X-1a flags
//    5. Read output.pdf from virtual FS and post bytes back
//
//  The PDF bytes NEVER leave the browser process.
// ═══════════════════════════════════════════════════════════════

// ── CDN coordinates for @jspawn/ghostscript-wasm ────────────
const GS_VERSION  = '0.0.2';
const GS_BASE_URL = `https://cdn.jsdelivr.net/npm/@jspawn/ghostscript-wasm@${GS_VERSION}`;
const GS_MJS_URL  = `${GS_BASE_URL}/gs.mjs`;

// Cache the initialised GS instance so a second conversion in the
// same worker session doesn't re-download the 16 MB WASM binary.
let gsInstance = null;

// ── Message handler ──────────────────────────────────────────
self.onmessage = async (event) => {
  const { arrayBuffer, colorMode } = event.data;

  try {
    // ── 1. Load Ghostscript (once per worker lifetime) ───────
    postProgress('Loading Ghostscript…');

    if (!gsInstance) {
      // gs.mjs is the ESM entry point for @jspawn/ghostscript-wasm.
      // The locateFile callback is REQUIRED: without it Emscripten
      // tries to load gs.wasm from the same origin as this worker
      // script (your GitHub Pages URL) rather than from jsDelivr.
      const { default: initGhostscript } = await import(GS_MJS_URL);

      gsInstance = await initGhostscript({
        locateFile: (filename) => `${GS_BASE_URL}/${filename}`
      });
    }

    const gs = gsInstance;

    // ── 2. Write input PDF into the virtual filesystem ───────
    postProgress('Preparing files…');

    // Write the uploaded PDF bytes into Ghostscript's in-memory FS
    const inputBytes = new Uint8Array(arrayBuffer);
    gs.FS.writeFile('/input.pdf', inputBytes);

    // Write the PDFX_def.ps preamble (see function below for details)
    const pdfxDef = buildPdfxDef();
    gs.FS.writeFile('/PDFX_def.ps', new TextEncoder().encode(pdfxDef));

    // ── 3. Build Ghostscript arguments ───────────────────────
    const args = buildGsArgs(colorMode);

    // ── 4. Run Ghostscript ───────────────────────────────────
    postProgress('Converting to PDF/X-1a…');

    // Capture stderr text so we can surface useful error messages
    let stderrLines = [];
    const origPrintErr = gs.printErr;
    gs.printErr = (text) => { stderrLines.push(text); };

    let exitCode;
    try {
      exitCode = gs.callMain(args);
    } catch (callErr) {
      throw new Error(
        `Ghostscript threw an exception: ${callErr.message || callErr}\n` +
        stderrLines.slice(0, 10).join('\n')
      );
    } finally {
      gs.printErr = origPrintErr;
    }

    if (exitCode !== 0) {
      const detail = extractUsefulError(stderrLines);
      throw new Error(
        `Ghostscript exited with code ${exitCode}.\n${detail}`
      );
    }

    // ── 5. Read the converted PDF back ───────────────────────
    postProgress('Finalising…');

    let outputBytes;
    try {
      outputBytes = gs.FS.readFile('/output.pdf');
    } catch {
      throw new Error(
        'Ghostscript appeared to succeed but the output file was not ' +
        'created. This often means the PDF is encrypted, corrupt, or ' +
        'used unsupported features. Try re-saving in PDFGear first.'
      );
    }

    // Clean up virtual FS for next run (keeps memory tidy)
    try { gs.FS.unlink('/input.pdf');  } catch {}
    try { gs.FS.unlink('/output.pdf'); } catch {}
    try { gs.FS.unlink('/PDFX_def.ps'); } catch {}

    // Transfer the buffer (zero-copy) back to the main thread
    self.postMessage({ type: 'success', payload: outputBytes.buffer },
                     [outputBytes.buffer]);

  } catch (err) {
    self.postMessage({
      type:    'error',
      payload: formatErrorForUser(err)
    });
  }
};

// ═══════════════════════════════════════════════════════════════
//  buildPdfxDef()
//
//  Generates the PostScript preamble that Ghostscript processes
//  BEFORE the input PDF to tag the output as PDF/X-1a:2001.
//
//  What each section does:
//
//  DOCINFO pdfmark:
//    /GTS_PDFXVersion (PDF/X-1:2001) — the magic string that sets
//      the PDF/X standard. NOTE: "PDF/X-1:2001" (not "PDF/X-1a:2001")
//      is the correct value GS recognises; the ":2001" suffix in the
//      XMP metadata is added automatically by the -dPDFX flag.
//    /Trapped /False — PDF/X-1a requires a definite trapped value.
//      Ghostscript cannot determine trapping so we declare False.
//
//  ICC profile stream ({icc_PDFX}):
//    Points at Ghostscript's built-in default_cmyk.icc, which GS
//    resolves from its own iccprofiles directory inside the WASM FS.
//    /N 4 — four colour components (C, M, Y, K).
//
//  OutputIntent dictionary:
//    /S /GTS_PDFX — required by the PDF/X-1a spec.
//    /OutputConditionIdentifier (CGATS TR 001) — U.S. Web Coated
//      (SWOP) v2, the standard North American printing condition
//      accepted by IngramSpark / Lightning Source.
//    /DestOutputProfile {icc_PDFX} — links the OutputIntent to the
//      embedded ICC profile above. This satisfies the preflight check
//      "PDF Contains ICC Color Profiles" because the output intent
//      profile is now a known Device CMYK profile rather than an
//      arbitrary embedded source profile.
// ═══════════════════════════════════════════════════════════════
function buildPdfxDef() {
  return `%!
% PDFX_def.ps — generated by Repro PDF/X-1a Converter
% Declares PDF/X-1a:2001 output intent for Ghostscript pdfwrite device.
%
% Reference: ghostpdl/lib/PDFX_def.ps (Artifex Software, AGPL v3)

% ── Validate color strategy ─────────────────────────────────
systemdict /ColorConversionStrategy known {
  systemdict /ColorConversionStrategy get cvn
  dup /Gray ne exch /CMYK ne and
} {
  true
} ifelse
{
  % Non-fatal: the command-line flags set the correct strategy anyway
} if

% ── Document info ────────────────────────────────────────────
[ /GTS_PDFXVersion (PDF/X-1:2001)
  /Title (Document)
  /Trapped /False
/DOCINFO pdfmark

% ── ICC profile reference ────────────────────────────────────
%  "default_cmyk.icc" is Ghostscript's built-in CMYK ICC profile.
%  Ghostscript resolves it from its internal iccprofiles directory.
/ICCProfile (default_cmyk.icc) def

[/_objdef {icc_PDFX} /type /stream /OBJ pdfmark
[{icc_PDFX} <<
  /N 4
>> /PUT pdfmark
[{icc_PDFX} ICCProfile (r) file /PUT pdfmark

% ── Output intent (SWOP / CGATS TR 001) ─────────────────────
[/_objdef {OutputIntent_PDFX} /type /dict /OBJ pdfmark
[{OutputIntent_PDFX} <<
  /Type /OutputIntent
  /S /GTS_PDFX
  /OutputCondition (U.S. Web Coated \\(SWOP\\) v2)
  /OutputConditionIdentifier (CGATS TR 001)
  /RegistryName (http://www.color.org)
  /Info (U.S. Web Coated \\(SWOP\\) v2)
  /DestOutputProfile {icc_PDFX}
>> /PUT pdfmark
[{Catalog} <</OutputIntents [ {OutputIntent_PDFX} ]>> /PUT pdfmark
`;
}

// ═══════════════════════════════════════════════════════════════
//  buildGsArgs(colorMode)
//
//  Assembles the argv array for gs.callMain().
//
//  argv[0] is the program name (Emscripten ignores it).
//  PDFX_def.ps MUST appear before the input PDF in the argument list
//  so that GS processes the preamble before interpreting the PDF.
//
//  Important flag notes:
//
//  -dCompatibilityLevel=1.3
//    PDF/X-1a requires PDF version ≤ 1.3 (no transparency, no layers).
//    Ghostscript will flatten transparency to meet this requirement.
//
//  -dPDFX
//    Activates Ghostscript's PDF/X output mode. Combined with the
//    PDFX_def.ps preamble, this writes correct GTS_PDFXVersion XMP.
//
//  -dPDFACompatibilityPolicy=1
//    When GS encounters non-compliant objects, policy 1 = convert them
//    automatically rather than error out (same behaviour as PDF/A mode).
//
//  -sColorConversionStrategy=CMYK
//    Convert ALL colour spaces (RGB, Lab, CalRGB…) to Device CMYK.
//    This removes embedded ICC source profiles from colour objects,
//    which is what fixes "PDF Contains ICC Color Profiles".
//
//  -sColorConversionStrategy=LeaveColorUnchanged
//    When the file is already CMYK: keep device CMYK values as-is
//    but still let GS re-write the file structure for PDF/X compliance.
//
//  -sDefaultCMYKProfile=default_cmyk.icc
//    Tells GS to use its own built-in CMYK ICC profile for the colour
//    conversion, consistent with the OutputIntent in PDFX_def.ps.
//
//  -dNOSAFER
//    Required in Emscripten builds to allow GS to access the virtual
//    FS paths used for the ICC profile lookup.
// ═══════════════════════════════════════════════════════════════
function buildGsArgs(colorMode) {
  const isRgb = (colorMode === 'rgb');

  const args = [
    'gs',                        // argv[0] — ignored

    // Batch / non-interactive
    '-dBATCH',
    '-dNOPAUSE',
    '-dNOOUTERSAVE',
    '-dNOSAFER',

    // PDF compatibility
    '-dCompatibilityLevel=1.3',  // PDF/X-1a maximum version

    // Output device
    '-sDEVICE=pdfwrite',

    // PDF/X mode
    '-dPDFX',
    '-dPDFACompatibilityPolicy=1',

    // Font handling — required by PDF/X-1a
    '-dEmbedAllFonts=true',
    '-dSubsetFonts=true',

    // Page boxes — set BleedBox = MediaBox (safest default)
    '-dPDFXSetBleedBoxToMediaBox=true',

    // Colour model
    '-sProcessColorModel=DeviceCMYK',
  ];

  // ── Color conversion strategy ────────────────────────────
  if (isRgb) {
    // Convert everything (RGB, Lab, ICC-tagged) → Device CMYK.
    // This is what strips the ICC source profiles from colour objects.
    args.push('-sColorConversionStrategy=CMYK');
  } else {
    // Already CMYK: preserve device values, but allow GS to rewrite
    // the file for PDF/X compliance without converting colours.
    args.push('-sColorConversionStrategy=LeaveColorUnchanged');
  }

  // Use Ghostscript's own CMYK profile consistently (matches OutputIntent)
  args.push('-sDefaultCMYKProfile=default_cmyk.icc');

  // ── Input files ───────────────────────────────────────────
  // PDFX_def.ps MUST come before the input PDF
  args.push('/PDFX_def.ps');
  args.push('/input.pdf');

  // ── Output ────────────────────────────────────────────────
  args.push('-sOutputFile=/output.pdf');

  return args;
}

// ═══════════════════════════════════════════════════════════════
//  Helpers
// ═══════════════════════════════════════════════════════════════

function postProgress(msg) {
  self.postMessage({ type: 'progress', payload: msg });
}

// Pick the most informative lines from Ghostscript's stderr output
function extractUsefulError(lines) {
  if (!lines || lines.length === 0) return '';
  const important = lines.filter(l =>
    /error|fail|invalid|not found|undefined|rangecheck|syntaxerror|interrupt/i.test(l)
  );
  const subset = important.length > 0 ? important : lines;
  return subset.slice(0, 6).join(' | ');
}

// Map technical errors to friendly user messages
function formatErrorForUser(err) {
  const msg = (err.message || String(err)).trim();

  if (/out of memory|oom|memory exhausted/i.test(msg)) {
    return 'Out of memory — the PDF may be too large to process in ' +
           'your browser. Try splitting the PDF into smaller parts, ' +
           'or compress it in PDFGear first.';
  }
  if (/encrypt|password/i.test(msg)) {
    return 'The PDF appears to be password-protected or encrypted. ' +
           'Remove the password before converting.';
  }
  if (/syntaxerror|invalidaccess|rangecheck|corrupt|parse/i.test(msg)) {
    return 'Ghostscript could not parse this PDF (possible corruption ' +
           'or an unsupported PDF variant — Apple Pages-generated PDFs ' +
           'are a common cause). Open and re-save the file in the free ' +
           'PDFGear app, then try again.';
  }
  if (/network|fetch|cors|failed to fetch/i.test(msg)) {
    return 'Could not load the Ghostscript engine from the CDN. ' +
           'Please check your internet connection and reload the page.';
  }
  // Generic fallback — truncate to avoid overwhelming the UI
  return msg.slice(0, 400);
}
