// content/content.js
//
// Runs in the page's isolated world. Coordinates:
//   - activating the SelectionTool (content/selector.js) on request
//   - asking background.js to capture + OCR the chosen region
//   - rendering the result panel, bounding boxes, copy button
//   - driving the live "video text tracking" loop (Phase 6)
//
// Guarded against duplicate injection: clicking "Start Selection" twice
// re-runs this file (see background.js), so we keep exactly one active
// session and bail out of re-registering the message listener.
(function () {
  // background.js always insertCSS+executeScript THEN sends an
  // ACTIVATE_SELECTION message right after. On re-injection we just need to
  // not redeclare the listener below a second time — the long-lived
  // listener from the first injection is still attached and will receive
  // that incoming message correctly, with the right (new) language. No need
  // to manually re-dispatch anything here, and doing so was actually a bug:
  // it used to fire activation immediately with the *previous* call's
  // language, a beat before the real message arrived with the new one.
  if (window.__txExtractorContentLoaded) return;
  window.__txExtractorContentLoaded = true;

  /** @type {{tool:any, panel:HTMLElement|null, bboxNodes:HTMLElement[], tracking:{active:boolean, sessionId:string|null}, requestToken:number}} */
  const state = {
    tool: null,
    panel: null,
    bboxNodes: [],
    tracking: { active: false, sessionId: null },
    requestToken: 0, // bumped on every teardown so stale async OCR responses can be discarded
  };

  function teardownActiveSession() {
    state.requestToken += 1;
    if (state.tracking.active) stopVideoTracking();
    if (state.tool) {
      state.tool.destroy();
      state.tool = null;
    }
    removePanel();
    clearBboxes();
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === 'ACTIVATE_SELECTION') {
      teardownActiveSession();
      beginSelection(message.lang || 'eng');
    }
  });

  function beginSelection(lang) {
    state.tool = new window.__TX_SelectionTool({
      onSelect: (rect) => onRegionSelected(rect, lang),
      // SelectionTool has already destroyed its own DOM by the time this
      // fires; routing through the shared teardown (rather than just
      // nulling state.tool) also bumps requestToken, so an Escape press
      // while OCR is mid-flight correctly discards that response instead
      // of popping up a result panel for a selection the user cancelled.
      onCancel: () => teardownActiveSession(),
    });
  }

  // -------------------------------------------------------------- capture

  async function onRegionSelected(rect, lang) {
    const myToken = state.requestToken;
    state.tool.lockBox();
    const badge = document.createElement('div');
    badge.className = 'tx-loading-badge';
    badge.innerHTML = `<span class="tx-spinner"></span> Reading text…`;
    badge.style.display = 'flex';
    badge.style.alignItems = 'center';
    badge.style.gap = '6px';
    state.tool.box.appendChild(badge);

    const videoEl = findOverlappingVideo(rect);

    // Briefly lock page scroll while the (async, ~hundreds-of-ms) capture
    // round-trip is in flight, so the screenshot background.js grabs still
    // lines up with the rect we already showed the user.
    const prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';

    let response;
    try {
      response = await chrome.runtime.sendMessage({
        type: 'REQUEST_OCR',
        payload: { rect, dpr: window.devicePixelRatio || 1, lang, mode: 'image' },
      });
    } catch (err) {
      response = { ok: false, error: err.message || String(err) };
    } finally {
      document.documentElement.style.overflow = prevOverflow;
    }

    // A newer selection (or a cancel) started while this was in flight —
    // drop the result rather than rendering a panel for a rect that's no
    // longer current.
    if (myToken !== state.requestToken) return;

    renderResultPanel(rect, response, { videoEl, lang });
  }

  function findOverlappingVideo(rect) {
    const videos = Array.from(document.querySelectorAll('video'));
    const rectArea = rect.width * rect.height;
    if (rectArea <= 0) return null;
    for (const v of videos) {
      const r = v.getBoundingClientRect();
      const ix = Math.max(0, Math.min(rect.x + rect.width, r.right) - Math.max(rect.x, r.left));
      const iy = Math.max(0, Math.min(rect.y + rect.height, r.bottom) - Math.max(rect.y, r.top));
      const overlap = ix * iy;
      if (overlap / rectArea > 0.4) return v;
    }
    return null;
  }

  // ------------------------------------------------------------- rendering

  function removePanel() {
    if (state.panel) {
      state.panel.remove();
      state.panel = null;
    }
  }

  function clearBboxes() {
    state.bboxNodes.forEach((n) => n.remove());
    state.bboxNodes = [];
  }

  function drawBboxes(rect, words) {
    clearBboxes();
    for (const w of words || []) {
      const node = document.createElement('div');
      node.className = 'tx-bbox';
      node.style.left = `${rect.x + w.bbox.x}px`;
      node.style.top = `${rect.y + w.bbox.y}px`;
      node.style.width = `${w.bbox.width}px`;
      node.style.height = `${w.bbox.height}px`;
      document.documentElement.appendChild(node);
      state.bboxNodes.push(node);
    }
  }

  function positionPanel(panel, rect) {
    const margin = 10;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const panelWidth = 340;

    let left = rect.x + rect.width + margin;
    if (left + panelWidth > vw) left = Math.max(margin, rect.x - panelWidth - margin);
    if (left + panelWidth > vw) left = Math.max(margin, vw - panelWidth - margin);

    let top = rect.y;
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    // Clamp vertically after layout so we know the real height.
    requestAnimationFrame(() => {
      const h = panel.offsetHeight;
      if (top + h > vh - margin) {
        panel.style.top = `${Math.max(margin, vh - h - margin)}px`;
      }
    });
  }

  function renderResultPanel(rect, response, { videoEl, lang }) {
    if (state.tool) {
      state.tool.box.querySelector('.tx-loading-badge')?.remove();
    }

    removePanel();
    const panel = document.createElement('div');
    panel.className = 'tx-result-panel';

    const header = document.createElement('div');
    header.className = 'tx-result-header';
    header.innerHTML = `
      <span class="tx-result-title"><span class="tx-dot"></span>Extracted text</span>
    `;
    const closeBtn = document.createElement('button');
    closeBtn.className = 'tx-result-close';
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', teardownActiveSession);
    header.appendChild(closeBtn);

    const body = document.createElement('div');
    body.className = 'tx-result-body';

    const textEl = document.createElement('pre');
    textEl.className = 'tx-result-text';

    const meta = document.createElement('div');
    meta.className = 'tx-result-meta';

    const footer = document.createElement('div');
    footer.className = 'tx-result-footer';

    panel.appendChild(header);
    panel.appendChild(body);
    body.appendChild(textEl);
    body.appendChild(meta);
    panel.appendChild(footer);

    document.documentElement.appendChild(panel);
    state.panel = panel;
    positionPanel(panel, rect);

    if (!response || response.ok === false) {
      textEl.classList.add('tx-result-empty');
      textEl.textContent = `Couldn't read this area${response?.error ? `: ${response.error}` : '.'}`;
    } else if (!response.text || !response.text.trim()) {
      textEl.classList.add('tx-result-empty');
      textEl.textContent = 'No text detected in this area.';
    } else {
      textEl.textContent = response.text;
      meta.innerHTML = `<span>${langLabel(lang)}</span><span>${Math.round(
        response.confidence || 0
      )}% confidence</span>`;
    }

    const copyBtn = makeButton('Copy', 'tx-btn-primary', () => copyText(textEl.textContent, copyBtn));
    const bboxBtn = makeButton('Boxes', '', () => {
      if (state.bboxNodes.length) {
        clearBboxes();
        bboxBtn.textContent = 'Boxes';
      } else if (response?.words?.length) {
        drawBboxes(rect, response.words);
        bboxBtn.textContent = 'Hide boxes';
      }
    });
    if (!response?.words?.length) bboxBtn.disabled = true;
    footer.appendChild(copyBtn);
    footer.appendChild(bboxBtn);

    if (videoEl && response?.ok !== false) {
      const trackBtn = makeButton('Track live text', '', () =>
        toggleVideoTracking(rect, lang, textEl, meta, trackBtn, header)
      );
      footer.appendChild(trackBtn);
    }
  }

  function langLabel(code) {
    const map = { eng: 'English', ben: 'বাংলা', hin: 'हिन्दी', chi_sim: '简体中文' };
    return map[code] || code;
  }

  function makeButton(label, extraClass, onClick) {
    const btn = document.createElement('button');
    btn.className = `tx-btn ${extraClass}`.trim();
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    return btn;
  }

  async function copyText(text, btn) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Fallback for pages that block the async Clipboard API.
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast('Copied to clipboard');
    const original = btn.textContent;
    btn.textContent = 'Copied ✓';
    setTimeout(() => (btn.textContent = original), 1200);
  }

  function showToast(msg) {
    const toast = document.createElement('div');
    toast.className = 'tx-toast';
    toast.textContent = msg;
    document.documentElement.appendChild(toast);
    const x = window.innerWidth / 2 - 60;
    toast.style.left = `${x}px`;
    toast.style.bottom = '28px';
    requestAnimationFrame(() => toast.classList.add('tx-show'));
    setTimeout(() => {
      toast.classList.remove('tx-show');
      setTimeout(() => toast.remove(), 200);
    }, 1600);
  }

  // -------------------------------------------------------- video tracking
  // Phase 6: periodic frame capture + aggregation. The interval loop here
  // is self-scheduling (waits for each round trip to resolve) rather than
  // a fixed setInterval, so it naturally respects background.js's capture
  // throttle instead of piling up queued requests.

  let trackingTimer = null;

  function toggleVideoTracking(rect, lang, textEl, meta, trackBtn, header) {
    if (state.tracking.active) {
      stopVideoTracking();
      trackBtn.textContent = 'Track live text';
      header.querySelector('.tx-result-title').classList.remove('tx-live');
      return;
    }
    startVideoTracking(rect, lang, textEl, meta);
    trackBtn.textContent = 'Stop tracking';
    trackBtn.classList.add('tx-btn-live');
    header.querySelector('.tx-result-title').classList.add('tx-live');
  }

  async function startVideoTracking(rect, lang, textEl, meta) {
    const sessionId = `sess_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    state.tracking = { active: true, sessionId };
    textEl.classList.remove('tx-result-empty');
    textEl.textContent = '';

    try {
      await chrome.runtime.sendMessage({ type: 'VIDEO_SESSION_BEGIN', sessionId, lang });
    } catch (err) {
      meta.textContent = `Couldn't start tracking: ${err.message || err}`;
      state.tracking.active = false;
      return;
    }

    const FRAME_INTERVAL_MS = 500;
    const loop = async () => {
      if (!state.tracking.active || state.tracking.sessionId !== sessionId) return;
      const t0 = Date.now();
      try {
        const res = await chrome.runtime.sendMessage({
          type: 'VIDEO_SESSION_FRAME',
          sessionId,
          payload: { rect, dpr: window.devicePixelRatio || 1, lang },
        });
        if (res?.ok !== false && state.tracking.sessionId === sessionId) {
          if (res.fullTranscript) textEl.textContent = res.fullTranscript;
          meta.innerHTML = `<span>${langLabel(lang)} · live</span><span>${res.frameCount || 0} frames</span>`;
        }
      } catch {
        /* transient — keep looping */
      }
      const elapsed = Date.now() - t0;
      const wait = Math.max(0, FRAME_INTERVAL_MS - elapsed);
      trackingTimer = setTimeout(loop, wait);
    };
    loop();
  }

  function stopVideoTracking() {
    const sessionId = state.tracking.sessionId;
    state.tracking = { active: false, sessionId: null };
    if (trackingTimer) clearTimeout(trackingTimer);
    if (sessionId) {
      chrome.runtime.sendMessage({ type: 'VIDEO_SESSION_END', sessionId }).catch(() => {});
    }
  }

  // Clean teardown on Escape anywhere, including while a panel (not the
  // selector) has focus.
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && (state.panel || state.tool)) teardownActiveSession();
  });
})();
