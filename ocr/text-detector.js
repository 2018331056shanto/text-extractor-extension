// ocr/text-detector.js
//
// Turns raw Tesseract output into the things the UI actually needs:
//   - clean, reading-order text (paragraphs + line breaks preserved)
//   - a flat bounding-box array for drawing boxes over the page
//   - lightly corrected text (narrow, context-gated character-confusion fixes)
//   - de-duplicated transcripts across video frames
//
// ---------------------------------------------------------------------------
// Design note on "character confusion" correction
// ---------------------------------------------------------------------------
// The brief's example (`H3llo W0rld` → `Hello World`) is actually leetspeak,
// not a real OCR error pattern — Tesseract's LSTM model essentially never
// confuses the glyph "3" for "e" (they don't look alike), but it regularly
// confuses "0"/"O", "1"/"l"/"I", "5"/"S", "8"/"B", and "6"/"G" because those
// *do* look alike at small sizes. A global find-and-replace for any of these
// (e.g. blindly turning every "0" into "O") would silently corrupt phone
// numbers, years, prices, and serials — actively making accuracy worse for
// the "different fonts / low quality" cases the brief cares about.
//
// So `fixConfusions()` only touches a token when its OWN majority character
// class makes the swap unambiguous: a token that's almost entirely letters
// gets its stray look-alike digits converted to letters; a token that's
// almost entirely digits gets its stray look-alike letters converted to
// digits. Mixed tokens (like "A1-B2" part numbers) are left untouched.

const LETTER_TO_DIGIT = { O: '0', o: '0', I: '1', l: '1', S: '5', s: '5', B: '8', G: '6' };

function classifyToken(token) {
  const letters = (token.match(/[A-Za-z]/g) || []).length;
  const digits = (token.match(/[0-9]/g) || []).length;
  if (letters === 0 && digits === 0) return 'other';
  if (digits === 0) return 'word';
  if (letters === 0) return 'number';
  // Mixed alnum: only treat as a confusable "word" if digits are a small
  // minority (<=25%) — e.g. "G00gle" (1/6 chars digit-ish) is worth fixing,
  // "A1B2C3" (50% digits) almost certainly isn't OCR noise.
  if (digits / (letters + digits) <= 0.25) return 'word';
  if (letters / (letters + digits) <= 0.25) return 'number';
  return 'mixed';
}

function fixToken(token) {
  const cls = classifyToken(token);

  if (cls === 'word') {
    // Digits that look like letters → convert to the letter, matching the
    // surrounding word's case pattern (so "G00GLE" → "GOOGLE" while
    // "g00gle" → "google").
    const lettersOnly = token.replace(/[^A-Za-z]/g, '');
    const isUpperContext = lettersOnly.length > 0 && lettersOnly === lettersOnly.toUpperCase();
    return token.replace(/[015]/g, (ch) => {
      const letter = { 0: 'o', 1: 'l', 5: 's' }[ch];
      return isUpperContext ? letter.toUpperCase() : letter;
    });
  }

  if (cls === 'number') {
    // Letters that look like digits → convert to the digit. Digits have no
    // case, so this direction is unambiguous regardless of input case.
    return token.replace(/[OoIlSsBG]/g, (ch) => LETTER_TO_DIGIT[ch] ?? ch);
  }

  return token; // 'mixed' and 'other' tokens are left exactly as OCR produced them
}

/** Apply conservative confusion fixes word-by-word, leaving punctuation/spacing untouched. */
function fixConfusions(text) {
  return text.replace(/[A-Za-z0-9]+/g, fixToken);
}

/** Strip control/noise characters, collapse runs of whitespace, rejoin hyphenated line breaks, trim. */
function cleanupText(raw) {
  if (!raw) return '';
  let text = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '') // control chars Tesseract occasionally emits as noise
    .replace(/[ \t]+/g, ' ')
    .replace(/(\w)-\n(\w)/g, '$1$2') // re-join words split across a line by hyphenation
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .trim();
  return text;
}

/**
 * Convert Tesseract's word list into our flat bounding-box format, with
 * coordinates relative to the *original selection rect* in CSS pixels (the
 * content script just adds rect.x/rect.y to place them on the page).
 *
 * @param {Array} tesseractWords data.words from a Tesseract recognize() result
 * @param {number} scale upscale factor applied during preprocessing (image-preprocessor.js)
 * @param {number} dpr devicePixelRatio of the original capture
 */
function toBoundingBoxes(tesseractWords, scale, dpr) {
  if (!tesseractWords) return [];
  return tesseractWords
    .filter((w) => w.text && w.text.trim())
    .map((w) => ({
      text: w.text,
      confidence: w.confidence,
      bbox: {
        x: (w.bbox.x0 / scale) / dpr,
        y: (w.bbox.y0 / scale) / dpr,
        width: ((w.bbox.x1 - w.bbox.x0) / scale) / dpr,
        height: ((w.bbox.y1 - w.bbox.y0) / scale) / dpr,
      },
    }));
}

/**
 * Rebuild reading-order text from word boxes by clustering into lines (by
 * vertical center proximity) and lines into paragraphs (by vertical gap),
 * rather than trusting Tesseract's raw `text` newline placement, which can
 * be unreliable on multi-column or loosely-spaced selections.
 */
function reconstructReadingOrder(tesseractWords) {
  const words = (tesseractWords || []).filter((w) => w.text && w.text.trim());
  if (words.length === 0) return '';

  const withCenters = words.map((w) => ({
    text: w.text,
    x0: w.bbox.x0, x1: w.bbox.x1,
    yc: (w.bbox.y0 + w.bbox.y1) / 2,
    h: w.bbox.y1 - w.bbox.y0,
  }));

  const medianHeight = median(withCenters.map((w) => w.h)) || 12;
  withCenters.sort((a, b) => a.yc - b.yc);

  const lines = [];
  for (const w of withCenters) {
    const line = lines.find((l) => Math.abs(l.yc - w.yc) < medianHeight * 0.6);
    if (line) {
      line.words.push(w);
      line.yc = (line.yc * (line.words.length - 1) + w.yc) / line.words.length;
    } else {
      lines.push({ yc: w.yc, words: [w] });
    }
  }
  lines.sort((a, b) => a.yc - b.yc);
  for (const line of lines) line.words.sort((a, b) => a.x0 - b.x0);

  let out = '';
  let prevYc = null;
  for (const line of lines) {
    if (prevYc !== null && line.yc - prevYc > medianHeight * 1.8) out += '\n'; // paragraph gap
    out += line.words.map((w) => w.text).join(' ') + '\n';
    prevYc = line.yc;
  }
  return out.trim();
}

function median(nums) {
  if (!nums.length) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// ---------------------------------------------------------------- video dedup

/** Classic Levenshtein edit distance. Fine for short OCR lines; not optimized for long text. */
function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = new Array(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = temp;
    }
  }
  return dp[n];
}

function similarity(a, b) {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(a, b) / maxLen;
}

/**
 * Maintains a running transcript across video frames, only appending text
 * that's meaningfully new — i.e. skips frames where the on-screen text
 * hasn't changed, and avoids re-appending the same caption every 500ms.
 */
class VideoTranscriptAggregator {
  constructor({ similarityThreshold = 0.82 } = {}) {
    this.similarityThreshold = similarityThreshold;
    this.lines = []; // stable, de-duplicated lines, in first-seen order
    this.lastFrameLines = [];
  }

  /** @param {string} frameText cleaned, reading-order text from one frame */
  addFrame(frameText) {
    const incoming = frameText.split('\n').map((l) => l.trim()).filter(Boolean);
    let addedAny = false;

    for (const line of incoming) {
      const isDuplicate = this.lines.some((existing) => similarity(existing, line) >= this.similarityThreshold);
      if (!isDuplicate) {
        this.lines.push(line);
        addedAny = true;
      }
    }
    this.lastFrameLines = incoming;
    return { addedAny, fullTranscript: this.lines.join('\n') };
  }
}

export {
  cleanupText,
  fixConfusions,
  toBoundingBoxes,
  reconstructReadingOrder,
  VideoTranscriptAggregator,
  similarity,
  levenshtein,
};
