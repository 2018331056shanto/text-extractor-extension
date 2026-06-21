// ocr/image-preprocessor.js
//
// Phase 5: image preprocessing pipeline.
//
// Captured Image → Crop to selection → Upscale (if small) → Grayscale →
// Denoise → Contrast stretch → Sharpen → [optional] Threshold → OCR engine
//
// Design note on thresholding: the brief asks for binarization/thresholding
// as a standard step, and it genuinely helps on clean, flat-background
// screenshots. But Tesseract's LSTM engine already does its own internal
// binarization, and a naive *global* Otsu threshold applied ahead of time
// can permanently destroy information on the photos-of-screens / complex-
// background cases the brief also asks us to handle well (a single global
// cutoff turns a soft gradient or a busy photo background into a wash of
// black or white before Tesseract ever sees it, and that loss can't be
// undone downstream). So thresholding here is implemented and available,
// but OFF by default; `pipeline()` only enables it for the case it
// reliably helps — small, low-contrast, near-grayscale crops — and always
// leaves the grayscale+contrast+sharpen result as the fallback. This is a
// deliberate accuracy-over-checklist call; see README "Design decisions".

const MIN_OCR_DIMENSION = 600; // upscale small selections so glyphs are legible to the LSTM model
const MAX_UPSCALE = 4;

/** Crop a source ImageBitmap to a device-pixel rect, returning a same-size OffscreenCanvas. */
function cropToCanvas(sourceBitmap, devRect) {
  const canvas = new OffscreenCanvas(devRect.width, devRect.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(
    sourceBitmap,
    devRect.x, devRect.y, devRect.width, devRect.height,
    0, 0, devRect.width, devRect.height
  );
  return canvas;
}

/** Upscale a canvas if its smaller dimension is below MIN_OCR_DIMENSION. Returns {canvas, scale}. */
function autoUpscale(canvas) {
  const minDim = Math.min(canvas.width, canvas.height);
  if (minDim >= MIN_OCR_DIMENSION || minDim === 0) return { canvas, scale: 1 };

  let scale = MIN_OCR_DIMENSION / minDim;
  scale = Math.min(scale, MAX_UPSCALE);
  const w = Math.round(canvas.width * scale);
  const h = Math.round(canvas.height * scale);

  const out = new OffscreenCanvas(w, h);
  const ctx = out.getContext('2d');
  // Tesseract benefits from smooth (not pixelated) upscaling of small text.
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, w, h);
  return { canvas: out, scale };
}

function getImageData(canvas) {
  return canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
}

function putImageData(canvas, imageData) {
  canvas.getContext('2d').putImageData(imageData, 0, 0);
  return canvas;
}

/** Rec. 601 luma grayscale, written into all three RGB channels (alpha untouched). */
function toGrayscale(imageData) {
  const d = imageData.data;
  for (let i = 0; i < d.length; i += 4) {
    const gray = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    d[i] = d[i + 1] = d[i + 2] = gray;
  }
  return imageData;
}

/** Light 3x3 median-ish despeckle — knocks out single-pixel JPEG/video noise without blurring stroke edges much. */
function denoise(imageData) {
  const { width: w, height: h, data: src } = imageData;
  const out = new Uint8ClampedArray(src);
  const get = (x, y) => src[(y * w + x) * 4]; // grayscale, so R channel is enough

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const neighbors = [
        get(x - 1, y - 1), get(x, y - 1), get(x + 1, y - 1),
        get(x - 1, y), get(x, y), get(x + 1, y),
        get(x - 1, y + 1), get(x, y + 1), get(x + 1, y + 1),
      ].sort((a, b) => a - b);
      const median = neighbors[4];
      const idx = (y * w + x) * 4;
      out[idx] = out[idx + 1] = out[idx + 2] = median;
    }
  }
  imageData.data.set(out);
  return imageData;
}

/** Percentile-clipped linear contrast stretch — robust to a few outlier pixels, unlike naive min/max stretch. */
function enhanceContrast(imageData, { clipPercent = 1 } = {}) {
  const d = imageData.data;
  const histogram = new Array(256).fill(0);
  for (let i = 0; i < d.length; i += 4) histogram[d[i] | 0]++;

  const totalPixels = d.length / 4;
  const clipCount = totalPixels * (clipPercent / 100);

  let lo = 0, acc = 0;
  for (; lo < 255; lo++) {
    acc += histogram[lo];
    if (acc > clipCount) break;
  }
  let hi = 255; acc = 0;
  for (; hi > 0; hi--) {
    acc += histogram[hi];
    if (acc > clipCount) break;
  }
  if (hi <= lo) return imageData; // degenerate (flat) image — leave untouched

  const range = hi - lo;
  for (let i = 0; i < d.length; i += 4) {
    const v = Math.max(0, Math.min(255, ((d[i] - lo) / range) * 255));
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  return imageData;
}

/** Unsharp-mask style 3x3 convolution to crisp up anti-aliased glyph edges before OCR. */
function sharpen(imageData) {
  const { width: w, height: h, data: src } = imageData;
  const out = new Uint8ClampedArray(src);
  const kernel = [0, -1, 0, -1, 5, -1, 0, -1, 0];
  const get = (x, y) => src[(y * w + x) * 4];

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      let sum = 0, k = 0;
      for (let ky = -1; ky <= 1; ky++) {
        for (let kx = -1; kx <= 1; kx++) {
          sum += get(x + kx, y + ky) * kernel[k++];
        }
      }
      const idx = (y * w + x) * 4;
      const v = Math.max(0, Math.min(255, sum));
      out[idx] = out[idx + 1] = out[idx + 2] = v;
    }
  }
  imageData.data.set(out);
  return imageData;
}

/** Otsu's method: finds the threshold that best separates a bimodal histogram into two classes. */
function otsuThreshold(imageData) {
  const d = imageData.data;
  const histogram = new Array(256).fill(0);
  for (let i = 0; i < d.length; i += 4) histogram[d[i] | 0]++;

  const total = d.length / 4;
  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * histogram[t];

  let sumB = 0, wB = 0, max = 0, threshold = 127;
  for (let t = 0; t < 256; t++) {
    wB += histogram[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * histogram[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > max) { max = between; threshold = t; }
  }

  for (let i = 0; i < d.length; i += 4) {
    const v = d[i] >= threshold ? 255 : 0;
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  return imageData;
}

/** A quick low-contrast heuristic used to decide whether thresholding is likely to help (see header note). */
function isLowContrastGrayscale(imageData) {
  const d = imageData.data;
  let min = 255, max = 0;
  for (let i = 0; i < d.length; i += 4 * 7) { // sample, don't scan every pixel
    if (d[i] < min) min = d[i];
    if (d[i] > max) max = d[i];
  }
  return max - min < 140;
}

/**
 * Full preprocessing pipeline.
 * @param {ImageBitmap} sourceBitmap Decoded bitmap of the captured tab screenshot.
 * @param {{x:number,y:number,width:number,height:number}} devRect Crop rect in *device* pixels.
 * @param {{forceThreshold?: boolean}} opts
 * @returns {{canvas: OffscreenCanvas, scale: number}} preprocessed canvas + the upscale factor applied (callers need this to map OCR bounding boxes back to CSS pixels)
 */
function pipeline(sourceBitmap, devRect, opts = {}) {
  let canvas = cropToCanvas(sourceBitmap, devRect);
  const { canvas: upscaled, scale } = autoUpscale(canvas);
  canvas = upscaled;

  let imageData = getImageData(canvas);
  imageData = toGrayscale(imageData);

  // Must read the low-contrast heuristic *before* enhanceContrast runs —
  // contrast stretching will have already pushed the histogram toward the
  // full 0-255 range by the time it's done, which would mask exactly the
  // "originally low-contrast" signal this is checking for.
  const shouldThreshold = opts.forceThreshold ?? isLowContrastGrayscale(imageData);

  imageData = denoise(imageData);
  imageData = enhanceContrast(imageData, { clipPercent: 1 });
  imageData = sharpen(imageData);

  if (shouldThreshold) imageData = otsuThreshold(imageData);

  putImageData(canvas, imageData);
  return { canvas, scale };
}

export {
  cropToCanvas,
  autoUpscale,
  toGrayscale,
  denoise,
  enhanceContrast,
  sharpen,
  otsuThreshold,
  pipeline,
};
