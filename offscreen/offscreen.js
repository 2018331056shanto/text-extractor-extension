// offscreen/offscreen.js
//
// This is where Phases 3-6 (capture → preprocess → OCR → cleanup → video
// aggregation) actually run. It exists because MV3 service workers have no
// DOM: no <canvas>, and no reliable way to host the Web Worker Tesseract.js
// spawns internally. An offscreen document is a regular, hidden HTML page
// that ships with the extension — it has both of those things — and
// background.js talks to it purely over chrome.runtime messaging.
//
// background.js is the only sender we expect messages from; we don't talk
// to content scripts directly (offscreen documents can't use chrome.tabs).

import { pipeline } from '../ocr/image-preprocessor.js';
import { recognize } from '../ocr/ocr-engine.js';
import {
  cleanupText,
  fixConfusions,
  reconstructReadingOrder,
  toBoundingBoxes,
  VideoTranscriptAggregator,
} from '../ocr/text-detector.js';

// sessionId -> { aggregator, frameCount }
const videoSessions = new Map();

async function bitmapFromDataUrl(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  return createImageBitmap(blob);
}

function toDeviceRect(rect, dpr, bitmap) {
  const x = Math.max(0, Math.round(rect.x * dpr));
  const y = Math.max(0, Math.round(rect.y * dpr));
  const width = Math.max(1, Math.min(Math.round(rect.width * dpr), bitmap.width - x));
  const height = Math.max(1, Math.min(Math.round(rect.height * dpr), bitmap.height - y));
  return { x, y, width, height };
}

/** Runs the full pipeline for one captured frame (works for both single-shot and video-frame requests). */
async function processOcr(payload) {
  const { dataUrl, rect, dpr, lang, mode, sessionId } = payload;

  const bitmap = await bitmapFromDataUrl(dataUrl);
  const devRect = toDeviceRect(rect, dpr, bitmap);
  const { canvas, scale } = pipeline(bitmap, devRect);
  bitmap.close?.();

  const data = await recognize(canvas, lang);

  const reading = reconstructReadingOrder(data.words);
  const text = fixConfusions(cleanupText(reading || data.text || ''));
  const words = toBoundingBoxes(data.words, scale, dpr);
  const confidence = Number.isFinite(data.confidence) ? data.confidence : 0;

  if (mode !== 'video-frame') {
    return { ok: true, text, words, confidence };
  }

  const session = videoSessions.get(sessionId);
  if (!session) return { ok: false, error: 'Video session not found (was it stopped?).' };
  session.frameCount += 1;
  const { addedAny, fullTranscript } = session.aggregator.addFrame(text);
  return {
    ok: true,
    text,
    words,
    confidence,
    addedAny,
    fullTranscript,
    frameCount: session.frameCount,
  };
}

const HANDLED_TYPES = new Set(['PROCESS_OCR', 'VIDEO_SESSION_START', 'VIDEO_SESSION_STOP']);

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  // See the matching comment in background.js — runtime.sendMessage
  // broadcasts to every extension context, so this listener also overhears
  // messages addressed to background.js (START_SELECTION, REQUEST_OCR, ...).
  // Ignore those rather than opening a response channel nothing will close.
  if (!HANDLED_TYPES.has(message.type)) return false;

  (async () => {
    try {
      switch (message.type) {
        case 'PROCESS_OCR': {
          const result = await processOcr(message.payload);
          sendResponse(result);
          break;
        }
        case 'VIDEO_SESSION_START': {
          videoSessions.set(message.sessionId, {
            aggregator: new VideoTranscriptAggregator(),
            frameCount: 0,
          });
          sendResponse({ ok: true });
          break;
        }
        case 'VIDEO_SESSION_STOP': {
          videoSessions.delete(message.sessionId);
          sendResponse({ ok: true });
          break;
        }
      }
    } catch (err) {
      sendResponse({ ok: false, error: err.message || String(err) });
    }
  })();
  return true; // async response
});
