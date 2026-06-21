// ocr/ocr-engine.js
//
// Phase 4: OCR integration.
//
// ---------------------------------------------------------------------------
// Why Tesseract.js (and not an ONNX model or a cloud Vision API)
// ---------------------------------------------------------------------------
// The brief asks for accuracy, speed, and offline capability, in that order,
// with an explicit security requirement that no image data ever leaves the
// machine. That last constraint rules out cloud OCR APIs outright regardless
// of how good their accuracy is.
//
// That leaves two realistic offline options:
//
//   1. Tesseract.js — a WASM port of Tesseract 4/5's LSTM engine. Mature,
//      actively maintained, supports 100+ languages with pre-trained data,
//      and runs entirely in a Worker so it never blocks the page. Trained
//      models are downloaded once (we bundle them locally instead — see
//      libs/tesseract/) and reused.
//
//   2. A custom ONNX text-detection + recognition model (e.g. a CRAFT/DBNet
//      detector feeding a CRNN recognizer, the architecture PaddleOCR and
//      EasyOCR use). This *can* beat Tesseract on messy real-world photos
//      with rotated/curved text, but it requires shipping and maintaining
//      our own trained weights, an ONNX Runtime Web build, and a detector
//      stage we'd have to build from scratch — multiple person-weeks of
//      ML engineering, not something to vendor blind into a browser
//      extension. It's listed under "Possible improvements" in the README
//      as the natural next step if Tesseract's accuracy proves insufficient
//      for a specific use case (e.g. heavily rotated or curved text).
//
// Tesseract.js is the right choice for a v1: it's a known quantity, ships
// today, and meets every hard requirement (offline, in-browser, scriptable
// bounding boxes via word-level output).
//
// We use the LSTM-only engine mode with LSTM-only trained data ("best_int"
// variant) rather than the legacy+LSTM combined core — it's faster, smaller
// to bundle, and the legacy engine mode mainly helps with manuscript-era
// fonts that don't matter for webpage screenshots.

const CORE_PATH = chrome.runtime.getURL('libs/tesseract/');
const WORKER_PATH = chrome.runtime.getURL('libs/tesseract/worker.min.js');
const LANG_PATH = chrome.runtime.getURL('libs/tesseract/lang-data/');

// lang -> Promise<Tesseract.Worker>. Caching means switching back to a
// previously used language is instant, and the (multi-MB) trained data is
// only ever fetched once per language per browser session — this is the
// "lazy load + cache OCR models" requirement from the brief.
const workerCache = new Map();

async function getWorker(lang) {
  if (workerCache.has(lang)) return workerCache.get(lang);

  const workerPromise = Tesseract.createWorker(lang, Tesseract.OEM.LSTM_ONLY, {
    corePath: CORE_PATH,
    workerPath: WORKER_PATH,
    langPath: LANG_PATH,
    gzip: true,
    workerBlobURL: false, // load the worker script directly from the
    // extension's own origin instead of via a Blob URL — simpler under a
    // strict `script-src 'self'` CSP and one less moving part to debug.
    logger: () => {}, // wire up to a UI progress bar here if desired
  }).then(async (worker) => {
    // PSM.AUTO works well for arbitrary user-selected regions: it lets
    // Tesseract figure out the block layout rather than assuming a single
    // uniform line, which matters because selections range from a single
    // word to a multi-paragraph screenshot.
    await worker.setParameters({
      tessedit_pageseg_mode: Tesseract.PSM.AUTO,
      preserve_interword_spaces: '1',
    });
    return worker;
  });

  workerCache.set(lang, workerPromise);
  return workerPromise;
}

/**
 * Run OCR on a canvas/ImageBitmap/Blob/data URL and return Tesseract's raw
 * recognition result for the given language. Preprocessing happens before
 * this is called (see image-preprocessor.js) — this module only talks to
 * the OCR engine itself.
 *
 * @param {OffscreenCanvas|HTMLCanvasElement|Blob|string} image
 * @param {string} lang Tesseract language code ('eng', 'ben', 'hin', 'chi_sim', or '+'-joined combos)
 * @returns {Promise<Tesseract.RecognizeResult['data']>}
 */
async function recognize(image, lang) {
  const worker = await getWorker(lang);
  const { data } = await worker.recognize(image);
  return data;
}

/** Pre-warm a language's worker without running OCR yet (call on popup language change, optional). */
function preload(lang) {
  return getWorker(lang);
}

export { recognize, preload, getWorker };
