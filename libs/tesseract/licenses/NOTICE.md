# Third-party notices

This extension bundles the following, all used unmodified:

- **Tesseract.js** (`tesseract.min.js`, `worker.min.js`) — Apache License 2.0.
  https://github.com/naptha/tesseract.js — see `tesseract.js.LICENSE.md`.
- **tesseract.js-core** (WASM build of the Tesseract OCR engine,
  `tesseract-core-*.wasm(.js)`) — Apache License 2.0.
  https://github.com/naptha/tesseract.js-core — see `tesseract.js-core.LICENSE`.
- **Trained data** (`lang-data/*.traineddata.gz`) — Apache License 2.0,
  originally from the Tesseract OCR project (https://github.com/tesseract-ocr/tessdata),
  distributed here via the `@tesseract.js-data/*` npm packages (packaging
  itself MIT-licensed, https://github.com/naptha/tessdata).
- Bundled minified builds additionally include small MIT/BSD-licensed
  helper libraries (`regenerator-runtime`, `buffer`, `ieee754`, `zlib.js`) —
  see `tesseract.min.js.THIRD-PARTY-NOTICES.txt` and
  `worker.min.js.THIRD-PARTY-NOTICES.txt`.

No code or data in this folder was written by this project — it's vendored
here only so the extension can run fully offline without a CDN fetch at
runtime. See `README.md` §7 for how to add more languages the same way.
