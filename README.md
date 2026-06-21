# Text Extractor — OCR for Images & Video

A Manifest V3 Chrome extension that lets you drag-select any region of a
webpage — photos, video frames, `<canvas>` content, PDF previews rendered in
the browser — and pull out the text using on-device OCR. No image data ever
leaves your machine; there is no network call anywhere in the OCR path.

This is built to **load unpacked**, not to publish to the Chrome Web Store.

---

## 1. Install it (2 minutes)

1. Open `chrome://extensions`.
2. Toggle **Developer mode** on (top-right).
3. Click **Load unpacked**, and select the `text-extractor-extension/` folder.
4. Pin the extension (puzzle-piece icon in the toolbar → pin "Text Extractor").
5. Click the icon on any page, pick a language, click **Start Selection**, and
   drag a box over some text. Click an `<img>`/`<video>`/`<canvas>` instead of
   dragging to grab it whole.

First run in a new language will take a moment longer — it's loading that
language's trained-data file from the bundled `libs/tesseract/lang-data/`
folder for the first time. After that it's cached for the rest of the
browser session (see [Performance](#6-performance) below).

---

## 2. Folder structure & what each file does

```
text-extractor-extension/
├── manifest.json              MV3 manifest: permissions, background worker, popup, icons
│
├── background/
│   └── background.js          Service worker. Pure plumbing: injects the content
│                               script, owns the offscreen document, captures the
│                               visible tab, and relays messages between content.js
│                               and offscreen.js. No image/OCR logic lives here.
│
├── content/
│   ├── content.js              Orchestrator that runs on the page. Wires the
│                                selection tool to background.js, renders the
│                                result panel / bounding boxes / copy button,
│                                drives the live video-tracking loop.
│   ├── selector.js              The drag-to-select tool itself (Phase 2):
│                                spotlight overlay, drag rectangle, click-to-grab-
│                                whole-element shortcut for img/video/canvas.
│   └── overlay.css              All injected UI styling (overlay, result panel,
│                                bounding boxes, toasts), namespaced with a `tx-`
│                                prefix and `all: initial` so it can't collide
│                                with the host page's styles.
│
├── popup/
│   ├── popup.html / .js / .css  Toolbar popup: language picker, Start Selection
│                                button, persists the chosen language via
│                                chrome.storage.local.
│
├── ocr/
│   ├── ocr-engine.js            Wraps Tesseract.js: creates + caches one worker
│                                per language (lazy-loaded), runs recognize().
│   ├── image-preprocessor.js    Canvas pipeline: crop → upscale → grayscale →
│                                denoise → contrast stretch → sharpen → optional
│                                threshold (Phase 5).
│   └── text-detector.js         Post-processing: cleanup, reading-order
│                                reconstruction from word boxes, conservative
│                                character-confusion fixes, bounding-box mapping,
│                                video-frame transcript deduplication.
│
├── offscreen/
│   ├── offscreen.html           Hidden extension page (see §3.1) that loads
│                                Tesseract.js and the ocr/ modules.
│   └── offscreen.js             Message handler that actually calls the
│                                preprocess → recognize → postprocess pipeline.
│
├── libs/tesseract/              Tesseract.js v5, the LSTM-only WASM core (both
│   ├── tesseract.min.js         SIMD and non-SIMD builds — the loader auto-
│   ├── worker.min.js            detects SIMD support at runtime), and trained
│   ├── tesseract-core*.wasm(.js) data for 4 languages, all bundled locally so
│   └── lang-data/*.traineddata.gz OCR works fully offline. See §7 to add more.
│
└── assets/                      Toolbar/extension icons.
```

One deliberate deviation from a typical "background + content + popup"
sketch: there's an `offscreen/` folder that wasn't in the original outline.
That's not optional polish — see §3.1, it's required for MV3.

---

## 3. Architecture

```
 popup.js                 content.js                  background.js                offscreen.js
    │  "Start Selection"      │                            │                            │
    ├────────────────────────────────────────────────────► │ inject selector.js +       │
    │                         │ ◄──────────────────────────┤ content.js, then            │
    │                         │   ACTIVATE_SELECTION        │ tabs.sendMessage(...)       │
    │                         │                             │                            │
    │                user drags a box (selector.js)         │                            │
    │                         │  REQUEST_OCR {rect, dpr}    │                            │
    │                         ├────────────────────────────►│ tabs.captureVisibleTab()   │
    │                         │                             ├───────────────────────────►│
    │                         │                             │   PROCESS_OCR {dataUrl,…}  │ crop → preprocess
    │                         │                             │ ◄───────────────────────────┤ → Tesseract.recognize()
    │                         │ ◄────────────────────────────┤  {text, words, confidence} │ → cleanup/reading-order
    │                  render result panel                  │                             │
```

### 3.1 Why an offscreen document exists

A Manifest V3 service worker has **no DOM** — no `<canvas>`, no reliable way
to host the `Worker` that Tesseract.js spawns internally, and no
`OffscreenCanvas`-friendly environment guaranteed across Chrome versions for
this kind of sustained, repeated work. Chrome's answer to this for exactly
this class of problem is the `chrome.offscreen` API: a hidden, ordinary HTML
page that ships with the extension and *does* have a full DOM, on which
`background.js` can lean for anything DOM-shaped. `background.js` creates it
once (`reasons: ['WORKERS']`) and reuses it for every OCR call; it's the
permanent home of the `ocr/*` pipeline.

### 3.2 Why capture via `captureVisibleTab` instead of `drawImage()` on the element directly

The obvious-looking approach — grab the `<img>`/`<video>`/`<canvas>` element
and `ctx.drawImage()` it into a local canvas — breaks the moment the source
is cross-origin: the canvas becomes ["tainted"](https://developer.mozilla.org/en-US/docs/Web/HTML/CORS_enabled_image)
and `getImageData()`/`toDataURL()` throw a security error. Since the brief
explicitly calls out "any visible webpage content" and cross-origin images
are the common case (CDNs, embedded video players, ad creatives, etc.),
`chrome.tabs.captureVisibleTab()` is used instead — it captures the
*compositor's rendered pixels* for the whole visible tab, which has no
concept of CORS because it isn't reading pixel data out of any individual
DOM element. `background.js` then forwards that screenshot + the selection
rectangle to the offscreen document, which crops it down to just the
selected area. This is also exactly how the periodic video-frame capture in
§5 sidesteps `<video>` CORS restrictions.

The trade-off: `captureVisibleTab` is rate-limited by Chrome to roughly 2
calls/second per profile, which is why video tracking polls every 500ms
(see `MIN_CAPTURE_INTERVAL_MS` in `background.js`) rather than faster.

---

## 4. OCR engine: why Tesseract.js

Full reasoning is in the header comment of `ocr/ocr-engine.js`; short
version: the brief's hard requirement is **offline, on-device, no data
leaves the machine**, which rules out any cloud Vision API immediately. That
leaves Tesseract.js (a mature WASM port of Tesseract's LSTM engine, runs
fully in a Worker, supports 100+ languages) vs. hand-rolling a custom ONNX
detector+recognizer pipeline (PaddleOCR/EasyOCR-style). The custom-ONNX path
can outperform Tesseract on heavily rotated/curved text in photos, but it
means shipping and maintaining our own trained model weights and a text
*detection* stage from scratch — real ML engineering, not something to vendor
in blind. Tesseract.js is the right v1 choice; the ONNX path is listed as a
concrete next step in §8 if a specific use case needs it.

We use **LSTM-only** engine mode with the matching `4.0.0_best_int` trained
data — smaller to bundle and faster than the legacy+LSTM combined engine,
which mainly exists for fonts that don't show up on web pages.

---

## 5. Video text extraction (Phase 6)

When a selection overlaps a `<video>` element by more than 40% of its area,
the result panel offers a **Track live text** button. Turning it on:

1. Tells `background.js`/`offscreen.js` to open a tracking *session*
   (`VIDEO_SESSION_BEGIN` → `VIDEO_SESSION_START`).
2. `content.js` runs a **self-scheduling** loop (not a fixed `setInterval`):
   it waits for each capture+OCR round trip to resolve, then waits out the
   remainder of a 500ms window before firing the next one. This naturally
   respects `captureVisibleTab`'s rate limit instead of queuing up requests
   Chrome would just reject.
3. Each frame's cleaned text goes through
   `VideoTranscriptAggregator.addFrame()` (`ocr/text-detector.js`), which
   does Levenshtein-similarity deduplication against previously-seen lines
   so a caption that's been on screen for 10 seconds doesn't get appended
   20 times — only genuinely new lines extend the transcript.
4. **Stop tracking** ends the session and frees its aggregator state.

---

## 6. Performance

- **Web Worker, always.** Tesseract.js's own internal worker does the actual
  OCR compute; the offscreen document just orchestrates. The page you're
  scanning never blocks.
- **Lazy load.** No language's trained data is fetched until you actually OCR
  something in it (`ocr-engine.js`'s `workerCache`).
- **Cached models.** Once a language's worker is created, it's reused for the
  rest of the browser session — switching back and forth between languages
  after the first use is instant.
- **Capture throttling.** See §3.2 — `background.js` enforces a minimum gap
  between `captureVisibleTab` calls so video tracking can't outrun Chrome's
  own rate limit and start erroring.
- **Selective upscaling.** Small selections are upscaled before OCR (glyphs
  below ~600px in their shorter dimension are hard for the LSTM model to
  resolve); large selections are left alone rather than wastefully blown up.

---

## 7. Adding more languages

Four languages ship in `libs/tesseract/lang-data/`: English, Bangla, Hindi,
Chinese (Simplified). To add another:

1. Get that language's `<code>.traineddata.gz` (LSTM/`best_int` variant —
   the [tesseract.js-data npm packages](https://www.npmjs.com/search?q=%40tesseract.js-data)
   are the easiest source: `npm pack @tesseract.js-data/<code>@1.0.0`, then
   pull `4.0.0_best_int/<code>.traineddata.gz` out of the tarball).
2. Drop the `.gz` file into `libs/tesseract/lang-data/`.
3. Add an `<option>` for it in `popup/popup.html`'s language `<select>`, and
   a matching entry in the `langLabel()` map in `content/content.js`.

No other code changes needed — `ocr-engine.js` passes whatever language code
it's given straight through to Tesseract.

---

## 8. Known limitations & possible improvements

- **Cross-origin iframes:** drag-selecting still works (capture is pixel-
  based, see §3.2), but the "click an image/video to grab it whole" shortcut
  only looks at the top frame's DOM, so it won't reach into a same-origin-
  policy-isolated iframe's `<img>`/`<video>` elements directly — drag-select
  over that area instead.
- **`captureVisibleTab` rate limit (~2/sec):** caps how fast video tracking
  can sample frames; fine for captions/subtitles, not for fast-scrolling
  credits or flash-cut text.
- **Rotated/curved text:** Tesseract handles modest skew reasonably but isn't
  a full scene-text detector; heavily rotated text (e.g. a sign photographed
  at an angle) is the clearest case for the ONNX detector+recognizer upgrade
  path mentioned in §4.
- **Thresholding is heuristic, not always-on** — see the design note at the
  top of `ocr/image-preprocessor.js`. It only kicks in automatically for
  low-contrast, near-grayscale crops; a manual override hook
  (`pipeline(bitmap, rect, { forceThreshold: true })`) is there if you want
  to force it for a specific use case.
- **Character-confusion correction is intentionally narrow** — see the
  design note at the top of `ocr/text-detector.js`. It does not implement a
  blind global find/replace (that would corrupt phone numbers, years, part
  numbers, etc.); it only corrects digit/letter look-alikes inside tokens
  whose own majority character class makes the swap unambiguous.
- **Next steps worth building:** a real text-*detection* stage (CRAFT/DBNet
  via ONNX Runtime Web) ahead of recognition, for selections that contain
  multiple unrelated text blocks in a photo; a dictionary/spellcheck pass as
  a second, optional correction layer; exporting the bounding-box JSON
  directly from the result panel for downstream automation.

---

## 9. Permissions, and why each one is requested

| Permission   | Why |
|---|---|
| `activeTab`  | Grants temporary access to the tab the user is looking at *only after* they click the extension icon — covers content-script injection and `captureVisibleTab` without requesting standing access to every site you visit. |
| `scripting`  | Lets `background.js` inject `selector.js`/`content.js`/`overlay.css` into the active tab on demand, instead of declaring a content script that runs on every page load. |
| `tabs`       | Used for tab lifecycle bookkeeping: messaging a specific `tabId`, reading `tab.windowId` for capture, and cleaning up an in-progress video session if its tab is closed (`chrome.tabs.onRemoved`). |
| `storage`    | Persists your last-chosen OCR language across popup opens (`chrome.storage.local`). |
| `offscreen`  | Required to create the offscreen document described in §3.1 — not in the brief's original permission list, added because it's what makes Phase 4 onward technically possible under MV3. |

No `host_permissions` are requested — everything works through `activeTab`'s
per-click, per-tab grant.

---

## 10. Security

- No network requests anywhere in the OCR path — `corePath`, `workerPath`,
  and `langPath` in `ocr/ocr-engine.js` all point at `chrome.runtime.getURL()`
  paths inside the extension itself.
- Captured screenshots and cropped canvases live only as in-memory
  `ImageBitmap`/`OffscreenCanvas` objects inside the offscreen document for
  the duration of one OCR call; nothing is written to disk or
  `chrome.storage`. `bitmap.close()` releases the decoded image as soon as
  cropping is done.
- The only thing persisted between sessions is your language preference.

---

## 11. Debugging

- **Background service worker:** `chrome://extensions` → Text Extractor card
  → "Inspect views: service worker". Logs from `background.js` land here.
- **Offscreen document (where OCR actually runs):** same card → "Inspect
  views: offscreen.html" (Chrome 116+ shows this link once the document is
  open — start a selection first if you don't see it yet).
- **Content script:** regular page DevTools console — `content.js`'s
  `console` calls (if you add any) show up like any other page script,
  since it runs in the page's isolated world.
- **Popup:** right-click the popup while it's open → Inspect.
- If a selection silently does nothing, check the service-worker console
  first — `chrome:` pages and the Chrome Web Store are blocked from
  injection by design (`activateSelectionInTab` in `background.js` throws a
  readable error for that case, surfaced back in the popup).
