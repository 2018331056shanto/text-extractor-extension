// background/background.js
//
// Responsibilities (Phase 1 / Phase 7 of the build):
//   1. Wake up when the popup asks to start a selection, inject the content
//      script into the active tab (idempotently), and hand off control.
//   2. Own the single OffscreenDocument that hosts Tesseract.js. Service
//      workers have no DOM/Canvas/Worker-friendly environment of their own,
//      so all image cropping + preprocessing + OCR happens over there.
//   3. Capture the visible tab (the only reliable way to grab pixels for
//      <video>/<canvas>/cross-origin <img> content without fighting CORS
//      canvas-tainting) and forward the crop region to the offscreen doc.
//   4. Relay results back to the originating tab's content script.
//
// This file intentionally contains NO image processing or OCR logic itself
// — it is pure plumbing. That keeps the service worker lightweight (it can
// be killed and restarted by Chrome at any time) and keeps heavy work in
// the longer-lived offscreen document.

const OFFSCREEN_URL = 'offscreen/offscreen.html';
// Loaded as classic (non-module) scripts sharing one isolated-world global
// scope, in dependency order. All OCR/postprocessing logic stays out of the
// content script on purpose — see ocr/text-detector.js, which only the
// offscreen document (an ES-module-capable extension page) imports.
const CONTENT_FILES = ['content/selector.js', 'content/content.js'];
const CONTENT_CSS = ['content/overlay.css'];

// tabId -> Set of active video-tracking sessionIds, so we can clean up if a
// tab is closed or navigated away mid-session.
const tabSessions = new Map();

// ---------------------------------------------------------------------------
// Offscreen document lifecycle
// ---------------------------------------------------------------------------

let creatingOffscreen = null; // de-dupes concurrent createDocument calls

async function ensureOffscreenDocument() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  if (existing.length > 0) return;

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }

  creatingOffscreen = chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['WORKERS'],
    justification:
      'Runs Tesseract.js (Web Worker + WASM) and Canvas-based image preprocessing for on-device OCR. Service workers cannot host a DOM canvas or spawn the worker Tesseract.js requires.',
  });

  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

// ---------------------------------------------------------------------------
// Content script injection (Phase 1 / Phase 2)
// ---------------------------------------------------------------------------

async function activateSelectionInTab(tab, options) {
  if (!tab || !tab.id || tab.id === chrome.tabs.TAB_ID_NONE) {
    throw new Error('No active tab to inject into.');
  }
  if (/^(chrome|edge|about|chrome-extension):/i.test(tab.url || '')) {
    throw new Error('This page is protected by the browser and cannot be scanned.');
  }

  await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: CONTENT_CSS });
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: CONTENT_FILES });

  await chrome.tabs.sendMessage(tab.id, {
    type: 'ACTIVATE_SELECTION',
    lang: options.lang,
  });
}

// ---------------------------------------------------------------------------
// Capture + OCR pipeline
// ---------------------------------------------------------------------------

// Throttles chrome.tabs.captureVisibleTab, which Chrome hard-limits to
// roughly 2 calls/second per profile. Video tracking mode requests frames
// faster than that, so we queue and coalesce rather than erroring out.
let lastCaptureAt = 0;
const MIN_CAPTURE_INTERVAL_MS = 550;

async function captureVisibleTabThrottled(windowId) {
  const now = Date.now();
  const wait = Math.max(0, lastCaptureAt + MIN_CAPTURE_INTERVAL_MS - now);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCaptureAt = Date.now();
  return chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
}

async function handleOcrRequest(payload, tab) {
  await ensureOffscreenDocument();
  const dataUrl = await captureVisibleTabThrottled(tab.windowId);

  // Forward to the offscreen document, which crops to `rect`, preprocesses,
  // and runs Tesseract. See offscreen/offscreen.js + ocr/* for that logic.
  const result = await chrome.runtime.sendMessage({
    type: 'PROCESS_OCR',
    payload: { ...payload, dataUrl },
  });
  return result;
}

// ---------------------------------------------------------------------------
// Message router
// ---------------------------------------------------------------------------

const HANDLED_TYPES = new Set([
  'START_SELECTION',
  'REQUEST_OCR',
  'VIDEO_SESSION_BEGIN',
  'VIDEO_SESSION_FRAME',
  'VIDEO_SESSION_END',
]);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // chrome.runtime.sendMessage broadcasts to every extension context that
  // has a listener — this background page AND the offscreen document both
  // overhear messages addressed to the other one (e.g. background overhears
  // the PROCESS_OCR / VIDEO_SESSION_START messages it itself sends to
  // offscreen.js). Bail out early for anything not ours so we don't return
  // `true` and leave a sendResponse channel open that nothing will ever
  // resolve.
  if (!HANDLED_TYPES.has(message.type)) return false;

  (async () => {
    try {
      switch (message.type) {
        case 'START_SELECTION': {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          await activateSelectionInTab(tab, { lang: message.lang });
          sendResponse({ ok: true });
          break;
        }

        case 'REQUEST_OCR': {
          // Comes from content.js (sender.tab is set automatically by Chrome
          // for messages sent from a content script).
          const result = await handleOcrRequest(message.payload, sender.tab);
          sendResponse(result);
          break;
        }

        case 'VIDEO_SESSION_BEGIN': {
          const tabId = sender.tab.id;
          if (!tabSessions.has(tabId)) tabSessions.set(tabId, new Set());
          tabSessions.get(tabId).add(message.sessionId);
          await ensureOffscreenDocument();
          const result = await chrome.runtime.sendMessage({
            type: 'VIDEO_SESSION_START',
            sessionId: message.sessionId,
            lang: message.lang,
          });
          sendResponse(result);
          break;
        }

        case 'VIDEO_SESSION_FRAME': {
          const result = await handleOcrRequest(
            { ...message.payload, mode: 'video-frame', sessionId: message.sessionId },
            sender.tab
          );
          sendResponse(result);
          break;
        }

        case 'VIDEO_SESSION_END': {
          const tabId = sender.tab?.id;
          if (tabId && tabSessions.has(tabId)) tabSessions.get(tabId).delete(message.sessionId);
          const result = await chrome.runtime.sendMessage({
            type: 'VIDEO_SESSION_STOP',
            sessionId: message.sessionId,
          });
          sendResponse(result);
          break;
        }
      }
    } catch (err) {
      sendResponse({ ok: false, error: err.message || String(err) });
    }
  })();
  return true; // keep the message channel open for the async response
});

// Clean up any in-flight video sessions when their tab disappears.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const sessions = tabSessions.get(tabId);
  if (!sessions) return;
  for (const sessionId of sessions) {
    try {
      await chrome.runtime.sendMessage({ type: 'VIDEO_SESSION_STOP', sessionId });
    } catch {
      /* offscreen doc may already be gone */
    }
  }
  tabSessions.delete(tabId);
});

chrome.runtime.onInstalled.addListener(async () => {
  const { ocrLang } = await chrome.storage.local.get('ocrLang');
  if (!ocrLang) await chrome.storage.local.set({ ocrLang: 'eng' });
});
