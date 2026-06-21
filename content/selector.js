// content/selector.js
//
// Phase 2: screen/text selection.
//
// Wrapped in an IIFE so this file can be safely re-injected every time the
// user clicks "Start Selection" without throwing "already declared" errors
// for the class below (classic scripts injected via chrome.scripting share
// one global lexical scope per tab — `let`/`class` at top level would
// collide on re-injection if not scoped like this).
(function () {
  class SelectionTool {
    /**
     * @param {Object} opts
     * @param {(rect: {x:number,y:number,width:number,height:number}) => void} opts.onSelect
     * @param {() => void} opts.onCancel
     */
    constructor(opts) {
      this.onSelect = opts.onSelect;
      this.onCancel = opts.onCancel;
      this.dragging = false;
      this.startX = 0;
      this.startY = 0;
      this._buildDom();
      this._bind();
    }

    _buildDom() {
      this.overlay = document.createElement('div');
      this.overlay.className = 'tx-overlay';

      this.hint = document.createElement('div');
      this.hint.className = 'tx-hint';
      this.hint.textContent =
        'Drag to select an area — or click an image/video to grab it whole. Esc to cancel.';

      this.closeBtn = document.createElement('button');
      this.closeBtn.className = 'tx-close-btn';
      this.closeBtn.setAttribute('aria-label', 'Cancel selection');
      this.closeBtn.textContent = '✕';

      this.box = document.createElement('div');
      this.box.className = 'tx-selection-box';
      this.box.style.display = 'none';

      this.overlay.appendChild(this.hint);
      this.overlay.appendChild(this.closeBtn);
      this.overlay.appendChild(this.box);
      document.documentElement.appendChild(this.overlay);
    }

    _bind() {
      this._onPointerDown = this._onPointerDown.bind(this);
      this._onPointerMove = this._onPointerMove.bind(this);
      this._onPointerUp = this._onPointerUp.bind(this);
      this._onKeyDown = this._onKeyDown.bind(this);

      this.overlay.addEventListener('pointerdown', this._onPointerDown);
      window.addEventListener('pointermove', this._onPointerMove);
      window.addEventListener('pointerup', this._onPointerUp);
      window.addEventListener('keydown', this._onKeyDown, true);
      this.closeBtn.addEventListener('click', () => this.cancel());
    }

    _onPointerDown(e) {
      if (e.target === this.closeBtn) return;
      this.dragging = true;
      this.dragMoved = false;
      this.startX = e.clientX;
      this.startY = e.clientY;
      this.box.style.display = 'block';
      this._updateBox(e.clientX, e.clientY);
      e.preventDefault();
    }

    _onPointerMove(e) {
      if (!this.dragging) return;
      if (
        Math.abs(e.clientX - this.startX) > 3 ||
        Math.abs(e.clientY - this.startY) > 3
      ) {
        this.dragMoved = true;
      }
      this._updateBox(e.clientX, e.clientY);
    }

    _onPointerUp(e) {
      if (!this.dragging) return;
      this.dragging = false;

      if (!this.dragMoved) {
        // Treat as a click: if it landed on an image/video/canvas, select
        // that element's full rendered bounding box — this is the "click an
        // image to grab it whole" shortcut mentioned in the hint.
        const el = this._findMediaElementAt(this.startX, this.startY);
        if (el) {
          const r = el.getBoundingClientRect();
          this._finish({ x: r.left, y: r.top, width: r.width, height: r.height });
          return;
        }
        // Plain click on empty space with no drag: do nothing, keep
        // selection mode active so the user can try again.
        this.box.style.display = 'none';
        return;
      }

      const rect = this._currentRect(e.clientX, e.clientY);
      if (rect.width < 6 || rect.height < 6) {
        this.box.style.display = 'none';
        return;
      }
      this._finish(rect);
    }

    _onKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        this.cancel();
      }
    }

    _findMediaElementAt(x, y) {
      this.overlay.style.pointerEvents = 'none';
      const el = document.elementFromPoint(x, y);
      this.overlay.style.pointerEvents = 'auto';
      if (!el) return null;
      if (['IMG', 'VIDEO', 'CANVAS'].includes(el.tagName)) return el;
      // SVGs and background-image divs are common too; fall back to the
      // closest element that looks image-like by tag.
      return el.closest('img, video, canvas, svg');
    }

    _currentRect(curX, curY) {
      const x = Math.min(this.startX, curX);
      const y = Math.min(this.startY, curY);
      const width = Math.abs(curX - this.startX);
      const height = Math.abs(curY - this.startY);
      return { x, y, width, height };
    }

    _updateBox(curX, curY) {
      const r = this._currentRect(curX, curY);
      this.box.style.left = `${r.x}px`;
      this.box.style.top = `${r.y}px`;
      this.box.style.width = `${r.width}px`;
      this.box.style.height = `${r.height}px`;
    }

    _finish(rect) {
      // Clamp to viewport bounds — captureVisibleTab only ever gives us
      // the visible viewport, so a rect that hangs off-screen would crop
      // to garbage.
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const clamped = {
        x: Math.max(0, rect.x),
        y: Math.max(0, rect.y),
        width: Math.min(rect.width, vw - Math.max(0, rect.x)),
        height: Math.min(rect.height, vh - Math.max(0, rect.y)),
      };
      this.onSelect(clamped);
    }

    /** Freeze the box in place (used while OCR is running) instead of tearing down the whole overlay. */
    lockBox() {
      this.overlay.classList.add('tx-locked');
      this.hint.style.display = 'none';
    }

    destroy() {
      window.removeEventListener('pointermove', this._onPointerMove);
      window.removeEventListener('pointerup', this._onPointerUp);
      window.removeEventListener('keydown', this._onKeyDown, true);
      this.overlay.remove();
    }

    cancel() {
      this.destroy();
      if (this.onCancel) this.onCancel();
    }
  }

  // Expose to content.js (loaded right after this file, same isolated world).
  window.__TX_SelectionTool = SelectionTool;
})();
