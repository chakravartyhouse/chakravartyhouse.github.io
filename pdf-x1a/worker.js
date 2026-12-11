// ═══════════════════════════════════════════════════════════════
//  worker.js  —  PDF/X-1a conversion worker
//
//  Loaded as a MODULE worker ({ type: 'module' }) so we can use
//  dynamic import() to fetch gs.mjs from jsDelivr.
//
//  HOW GHOSTSCRIPT-WASM ACTUALLY WORKS (critical reading):
//  ─────────────────────────────────────────────────────────
//  @jspawn/ghostscript-wasm is an Emscripten build.  When you call
//  initGhostscript({ ... }) it returns a fully-booted Module object.
//  After that first boot the WASM runtime is "used up" — you cannot
//  call callMain() on the same instance a second time reliably.
//
//  The correct pattern for repeated conversions:
//    • Re-initialise the Module fresh for every job, OR
//    • Use callMain() on the returned instance for the FIRST run
//      (before the runtime has exited) and handle the fact that
//      Emscripten may throw ExitStatus when it finishes.
//
//  We take the simpler approach: initialise once, write files to FS
//  BEFORE the Module boots (via preRun), read result in postRun.
//  For subsequent conversions we re-init (the WASM binary is cached
//  by the browser, so only the JS startup cost repeats — ~0.5 s).
//
//  PIPELINE:
//    1. Receive ArrayBuffer + colorMode from main thread
//    2. Build Module config (preRun writes PDF + PS to virtual FS)
//    3. Set Module.arguments to our GS command-line flags
//    4. Call initGhostscript() — this boots the WASM AND runs GS
//    5. postRun reads output.pdf from virtual FS
//    6. Post bytes back to main thread
// ═══════════════════════════════════════════════════════════════

const GS_VERSION  = '0.0.2';
const GS_BASE_URL = `https://cdn.jsdelivr.net/npm/@jspawn/ghostscript-wasm@${GS_VERSION}`;
const GS_MJS_URL  = `${GS_BASE_URL}/gs.mjs`;

// ── Message handler ──────────────────────────────────────────
self.onmessage = async (event) => {
  const { arrayBuffer, colorMode } = event.data;

  try {
    postProgress('Loading Ghostscript…');

    // Fetch the ESM init function from jsDelivr
    const { default: initGhostscript } = await import(GS_MJS_URL);

    postProgress('Preparing files…');

    const inputBytes  = new Uint8Array(arrayBuffer);
    const pdfxDefText = new TextEncoder().encode(buildPdfxDef());
    const gsArgs      = buildGsArgs(colorMode);

    // Will hold the output bytes once postRun fires
    let outputBytes   = null;
    let gsStderr      = [];
    let conversionErr = null;

    // ── Boot Ghostscript with our custom Module config ───────
    //
    //  preRun  : runs synchronously just before GS starts interpreting.
    //            We write both input files here so GS can find them.
    //  postRun : runs synchronously just after GS finishes (exit 0).
    //            We read the output file here.
    //  arguments : the argv[] that GS receives (like the CLI).
    //  noExitRuntime=1 : keep the runtime alive after main() returns
    //            so postRun can still access FS.
    //
    //  NOTE: initGhostscript() will THROW an ExitStatus object when
    //  GS calls exit() internally (even on success in some builds).
    //  We catch that specifically and treat exit code 0 as success.
    // ────────────────────────────────────────────────────────
    postProgress('Converting to PDF/X-1a…');

    try {
      await initGhostscript({
        // Tell Emscripten where gs.wasm lives (CDN, not our origin)
        locateFile: (filename) => `${GS_BASE_URL}/${filename}`,

        // Silence stdout; capture stderr for error reporting
        print:    () => {},
        printErr: (text) => { gsStderr.push(text); },

        // Keep runtime alive so postRun can read the FS
        noExitRuntime: 1,

        // Ghostscript command-line arguments
        // (index 0 is the program name, Emscripten ignores it)
        arguments: gsArgs,

        preRun: [function(Module) {
          // Write the uploaded PDF into the in-memory virtual filesystem
          Module.FS.writeFile('input.pdf', inputBytes);
          // Write the PDF/X-1a OutputIntent preamble
          Module.FS.writeFile('PDFX_def.ps', pdfxDefText);
        }],

        postRun: [function(Module) {
          // Read the converted PDF back out of the virtual FS
          try {
            outputBytes = Module.FS.readFile('output.pdf');
          } catch (e) {
            conversionErr = 'Output file not created: ' + e.message;
          }
        }],
      });
    } catch (exitErr) {
      // Emscripten throws an ExitStatus object when the C runtime calls
      // exit().  status === 0 means GS finished cleanly.
      if (exitErr && typeof exitErr.status === 'number') {
        if (exitErr.status !== 0) {
          const detail = extractUsefulError(gsStderr);
          throw new Error(
            `Ghostscript exited with code ${exitErr.status}. ${detail}`
          );
        }
        // status === 0 → clean exit, fall through to read result
      } else {
        // A real JS error (not an ExitStatus) — rethrow
        throw exitErr;
      }
    }

    if (conversionErr) throw new Error(conversionErr);

    if (!outputBytes || outputBytes.length === 0) {
      throw new Error(
        'Ghostscript ran but produced no output. ' +
        extractUsefulError(gsStderr) ||
        'The PDF may be encrypted, corrupt, or use unsupported features. ' +
        'Try re-saving in PDFGear first.'
      );
    }

    postProgress('Finalising…');

    // Transfer buffer zero-copy back to the main thread
    self.postMessage(
      { type: 'success', payload: outputBytes.buffer },
      [outputBytes.buffer]
    );

  } catch (err) {
    self.postMessage({ type: 'error', payload: formatErrorForUser(err) });
  }
};

// ═══════════════════════════════════════════════════════════════
//  buildPdfxDef()
//
//  PostScript preamble that stamps the output as PDF/X-1a:2001.
//
//  Processed by Ghostscript BEFORE the input PDF (because we list
//  PDFX_def.ps first in the arguments array).
//
//  /GTS_PDFXVersion (PDF/X-1:2001)
//    The exact string the PDF/X-1a spec requires.
//    Ghostscript writes this into the XMP metadata and the Info dict.
//
//  /Trapped /False
//    PDF/X-1a requires a definite value. Ghostscript cannot determine
//    trapping state automatically, so we declare False.
//
//  /ICCProfile (default_cmyk.icc)
//    Ghostscript's own built-in CMYK profile, resolved from its
//    internal iccprofiles directory inside the WASM virtual FS.
//    /N 4 = four colour components (C, M, Y, K).
//
//  OutputIntent /OutputConditionIdentifier (CGATS TR 001)
//    U.S. Web Coated (SWOP) v2 — the standard North American
//    printing condition.  IngramSpark / Lightning Source accept this.
//    /DestOutputProfile links it to the embedded ICC stream above,
//    which satisfies the "PDF Contains ICC Color Profiles" check by
//    replacing arbitrary source profiles with a known output intent.
// ═══════════════════════════════════════════════════════════════
function buildPdfxDef() {
  return `%!
% PDFX_def.ps — Repro PDF/X-1a Converter
% Declares PDF/X-1a:2001 output intent for the Ghostscript pdfwrite device.
% Based on ghostpdl/lib/PDFX_def.ps (Artifex Software, AGPL v3).

[ /GTS_PDFXVersion (PDF/X-1:2001)
  /Title (Document)
  /Trapped /False
/DOCINFO pdfmark

/ICCProfile (default_cmyk.icc) def

[/_objdef {icc_PDFX} /type /stream /OBJ pdfmark
[{icc_PDFX} << /N 4 >> /PUT pdfmark
[{icc_PDFX} ICCProfile (r) file /PUT pdfmark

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
//  Returns the argv array for Ghostscript.
//  argv[0] is the program name — Emscripten ignores it.
//
//  PDFX_def.ps MUST come before input.pdf so GS processes the
//  output-intent preamble first.
//
//  Key flags:
//  -dPDFX                       Enable PDF/X output mode
//  -dCompatibilityLevel=1.3     PDF/X-1a requires PDF ≤ 1.3
//                               (Ghostscript flattens transparency)
//  -dPDFACompatibilityPolicy=1  Auto-fix non-compliant objects
//  -sColorConversionStrategy=CMYK
//                               Convert RGB/Lab/etc → Device CMYK,
//                               stripping embedded ICC source profiles
//  -sColorConversionStrategy=LeaveColorUnchanged
//                               Keep existing CMYK values as-is
//  -sProcessColorModel=DeviceCMYK  Output device colour model
//  -sDefaultCMYKProfile=default_cmyk.icc
//                               Use GS built-in profile (matches
//                               the OutputIntent we declared above)
//  -dEmbedAllFonts=true         Required by PDF/X-1a
//  -dSubsetFonts=true           Reduce file size
//  -dPDFXSetBleedBoxToMediaBox  Set BleedBox = MediaBox (safe default)
//  -dNOSAFER                    Required in Emscripten FS builds
// ═══════════════════════════════════════════════════════════════
function buildGsArgs(colorMode) {
  const isRgb = colorMode === 'rgb';

  const args = [
    'gs',                              // argv[0] — ignored by Emscripten
    '-dBATCH',
    '-dNOPAUSE',
    '-dNOOUTERSAVE',
    '-dNOSAFER',                       // allow virtual FS access
    '-dCompatibilityLevel=1.3',        // PDF/X-1a: max PDF version 1.3
    '-sDEVICE=pdfwrite',
    '-dPDFX',
    '-dPDFACompatibilityPolicy=1',
    '-dEmbedAllFonts=true',
    '-dSubsetFonts=true',
    '-dPDFXSetBleedBoxToMediaBox=true',
    '-sProcessColorModel=DeviceCMYK',
    isRgb
      ? '-sColorConversionStrategy=CMYK'           // convert RGB → CMYK
      : '-sColorConversionStrategy=LeaveColorUnchanged', // keep CMYK as-is
    '-sDefaultCMYKProfile=default_cmyk.icc',
    // Input: preamble first, then the user's PDF
    'PDFX_def.ps',
    'input.pdf',
    '-sOutputFile=output.pdf',
  ];

  return args;
}

// ═══════════════════════════════════════════════════════════════
//  Helpers
// ═══════════════════════════════════════════════════════════════

function postProgress(msg) {
  self.postMessage({ type: 'progress', payload: msg });
}

function extractUsefulError(lines) {
  if (!lines || lines.length === 0) return '';
  const important = lines.filter(l =>
    /error|fail|invalid|not found|undefined|rangecheck|syntaxerror/i.test(l)
  );
  return (important.length ? important : lines).slice(0, 5).join(' | ');
}

function formatErrorForUser(err) {
  const msg = (err.message || String(err)).trim();
  if (/out of memory|oom|memory exhausted/i.test(msg))
    return 'Out of memory — the PDF may be too large. Try splitting it or compressing it in PDFGear first.';
  if (/encrypt|password/i.test(msg))
    return 'The PDF is password-protected. Remove the password before converting.';
  if (/syntaxerror|invalidaccess|rangecheck|corrupt/i.test(msg))
    return 'Ghostscript could not parse this PDF. Try opening and re-saving it in the free PDFGear app, then convert again.';
  if (/network|fetch|cors|failed to fetch/i.test(msg))
    return 'Could not load the Ghostscript engine. Check your internet connection and reload the page.';
  return msg.slice(0, 400);
}
