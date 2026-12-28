/**
 * Liquid Glass SVG Displacement Filter Module (Vanilla JS, Zero Dependencies)
 *
 * Adapted from shuding/liquid-glass (https://github.com/shuding/liquid-glass)
 * for Shadow DOM panel and modal glass refraction without altering app logic.
 *
 * MIT License
 *
 * Copyright (c) 2025 Shu Ding
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
(function (root) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const XLINK_NS = 'http://www.w3.org/1999/xlink';

  // --- Core math utilities from shuding/liquid-glass ---
  function smoothStep(a, b, t) {
    if (a === b) return t < a ? 0 : 1;
    t = Math.max(0, Math.min(1, (t - a) / (b - a)));
    return t * t * (3 - 2 * t);
  }

  function length(x, y) {
    return Math.sqrt(x * x + y * y);
  }

  function roundedRectSDF(x, y, width, height, radius) {
    const qx = Math.abs(x) - width + radius;
    const qy = Math.abs(y) - height + radius;
    return Math.min(Math.max(qx, qy), 0) + length(Math.max(qx, 0), Math.max(qy, 0)) - radius;
  }

  function texture(x, y) {
    return { type: 't', x, y };
  }

  function generateId() {
    return 'ytlh-liquid-glass-' + Math.random().toString(36).slice(2, 11);
  }

  /**
   * Default liquid glass fragment shader adapted for rounded-rectangle UI surfaces
   * (panels and modals). Uses shuding/liquid-glass's roundedRectSDF + smoothStep
   * refraction profile concentrated smoothly along the rounded bezel while keeping
   * interior typography crisp and readable.
   */
  function createRoundedGlassFragment(options) {
    const cornerRadius = Number.isFinite(options.radius) ? options.radius : 20;
    const bezelWidth = Number.isFinite(options.bezelWidth) ? options.bezelWidth : 26;
    const refractionStrength = Number.isFinite(options.refractionStrength)
      ? options.refractionStrength
      : 14;
    const surfaceLens = Number.isFinite(options.surfaceLens) ? options.surfaceLens : 0.014;

    return function fragment(uv, width, height) {
      const halfW = width * 0.5;
      const halfH = height * 0.5;
      const px = (uv.x - 0.5) * width;
      const py = (uv.y - 0.5) * height;
      const r = Math.min(cornerRadius, halfW, halfH);

      // Signed distance to rounded rectangle boundary in CSS pixels (negative inside)
      const dist = roundedRectSDF(px, py, halfW, halfH, r);
      const edgeDepth = Math.max(0, -dist);

      // Compute outward normal via central difference on the SDF
      const eps = 1.0;
      const gx =
        roundedRectSDF(px + eps, py, halfW, halfH, r) -
        roundedRectSDF(px - eps, py, halfW, halfH, r);
      const gy =
        roundedRectSDF(px, py + eps, halfW, halfH, r) -
        roundedRectSDF(px, py - eps, halfW, halfH, r);
      const glen = length(gx, gy) || 1;
      const nx = gx / glen;
      const ny = gy / glen;

      // Liquid glass rim bend (smoothStep bezel profile inspired by shuding/liquid-glass)
      const rimFactor = smoothStep(bezelWidth, 0, edgeDepth);
      const rimCurve = smoothStep(0, 1, rimFactor);
      const rimDisp = rimCurve * refractionStrength;

      // Subtle convex surface lens pull + edge refraction bend inward toward center
      const dxPx = -nx * rimDisp - px * surfaceLens * rimCurve;
      const dyPx = -ny * rimDisp - py * surfaceLens * rimCurve;

      return texture((px + dxPx) / width + 0.5, (py + dyPx) / height + 0.5);
    };
  }

  /**
   * SVG feDisplacementMap generator (adapted from Shader in shuding/liquid-glass).
   * Designed to live inside the same ShadowRoot as the target element so
   * `backdrop-filter: url(#id_filter)` resolves cleanly in Chromium/Edge.
   */
  class LiquidGlassFilter {
    constructor(options = {}) {
      this.width = Math.max(16, Math.round(options.width || 380));
      this.height = Math.max(16, Math.round(options.height || 640));
      this.radius = Number.isFinite(options.radius) ? options.radius : 20;
      this.bezelWidth = Number.isFinite(options.bezelWidth) ? options.bezelWidth : 26;
      this.refractionStrength = Number.isFinite(options.refractionStrength)
        ? options.refractionStrength
        : 14;
      this.surfaceLens = Number.isFinite(options.surfaceLens) ? options.surfaceLens : 0.014;
      this.maxTextureDim = Number.isFinite(options.maxTextureDim) ? options.maxTextureDim : 220;
      this.fragment =
        typeof options.fragment === 'function'
          ? options.fragment
          : createRoundedGlassFragment({
              radius: this.radius,
              bezelWidth: this.bezelWidth,
              refractionStrength: this.refractionStrength,
              surfaceLens: this.surfaceLens
            });

      this.id = generateId();
      this.filterId = `${this.id}_filter`;
      this.mapId = `${this.id}_map`;
      this._lastWidth = 0;
      this._lastHeight = 0;
      this._destroyed = false;

      this._createSvgAndCanvas();
      this.updateShader(this.width, this.height);
    }

    _createSvgAndCanvas() {
      this.svg = document.createElementNS(SVG_NS, 'svg');
      this.svg.setAttribute('xmlns', SVG_NS);
      this.svg.setAttribute('width', '0');
      this.svg.setAttribute('height', '0');
      this.svg.setAttribute('aria-hidden', 'true');
      this.svg.style.cssText =
        'position:fixed;top:0;left:0;width:0;height:0;pointer-events:none;overflow:hidden;';

      const defs = document.createElementNS(SVG_NS, 'defs');
      this.filterEl = document.createElementNS(SVG_NS, 'filter');
      this.filterEl.setAttribute('id', this.filterId);
      this.filterEl.setAttribute('filterUnits', 'userSpaceOnUse');
      this.filterEl.setAttribute('color-interpolation-filters', 'sRGB');
      this.filterEl.setAttribute('x', '0');
      this.filterEl.setAttribute('y', '0');
      this.filterEl.setAttribute('width', String(this.width));
      this.filterEl.setAttribute('height', String(this.height));

      this.feImage = document.createElementNS(SVG_NS, 'feImage');
      this.feImage.setAttribute('id', this.mapId);
      this.feImage.setAttribute('result', this.mapId);
      this.feImage.setAttribute('x', '0');
      this.feImage.setAttribute('y', '0');
      this.feImage.setAttribute('width', String(this.width));
      this.feImage.setAttribute('height', String(this.height));
      this.feImage.setAttribute('preserveAspectRatio', 'none');

      this.feDisplacementMap = document.createElementNS(SVG_NS, 'feDisplacementMap');
      this.feDisplacementMap.setAttribute('in', 'SourceGraphic');
      this.feDisplacementMap.setAttribute('in2', this.mapId);
      this.feDisplacementMap.setAttribute('xChannelSelector', 'R');
      this.feDisplacementMap.setAttribute('yChannelSelector', 'G');
      this.feDisplacementMap.setAttribute('scale', '0');

      this.filterEl.appendChild(this.feImage);
      this.filterEl.appendChild(this.feDisplacementMap);
      defs.appendChild(this.filterEl);
      this.svg.appendChild(defs);

      this.canvas = document.createElement('canvas');
      this.context = this.canvas.getContext('2d');
    }

    updateShader(nextWidth, nextHeight) {
      if (this._destroyed || !this.context) return;

      const width = Math.max(16, Math.round(nextWidth || this.width));
      const height = Math.max(16, Math.round(nextHeight || this.height));

      if (
        Math.abs(width - this._lastWidth) < 2 &&
        Math.abs(height - this._lastHeight) < 2 &&
        this._lastWidth > 0
      ) {
        return;
      }

      this.width = width;
      this.height = height;
      this._lastWidth = width;
      this._lastHeight = height;

      // Sync SVG filter & feImage bounds to exact CSS pixel dimensions
      this.filterEl.setAttribute('width', String(width));
      this.filterEl.setAttribute('height', String(height));
      this.feImage.setAttribute('width', String(width));
      this.feImage.setAttribute('height', String(height));

      // Cap offscreen canvas texture size for fast (< 2ms) generation while SVG smoothly scales it
      const longest = Math.max(width, height);
      const renderScale = Math.min(0.75, Math.max(0.25, this.maxTextureDim / longest));
      const cw = Math.max(24, Math.round(width * renderScale));
      const ch = Math.max(24, Math.round(height * renderScale));

      this.canvas.width = cw;
      this.canvas.height = ch;

      const pixelCount = cw * ch;
      const data = new Uint8ClampedArray(pixelCount * 4);
      const rawValues = new Float32Array(pixelCount * 2);

      let maxAbsCss = 0;
      let rawIdx = 0;

      for (let y = 0; y < ch; y++) {
        const v = (y + 0.5) / ch;
        for (let x = 0; x < cw; x++) {
          const u = (x + 0.5) / cw;
          const pos = this.fragment({ x: u, y: v }, width, height);
          const dxCss = (pos.x - u) * width;
          const dyCss = (pos.y - v) * height;
          const absX = Math.abs(dxCss);
          const absY = Math.abs(dyCss);
          if (absX > maxAbsCss) maxAbsCss = absX;
          if (absY > maxAbsCss) maxAbsCss = absY;
          rawValues[rawIdx++] = dxCss;
          rawValues[rawIdx++] = dyCss;
        }
      }

      // SVG feDisplacementMap shifts by: scale * (channel - 0.5)
      // Setting scale = 2 * maxAbsCss keeps channel values strictly inside [0, 1].
      const scaleCss = maxAbsCss > 0.01 ? maxAbsCss * 2 : 1;
      const invScale = 1 / scaleCss;

      rawIdx = 0;
      for (let i = 0; i < data.length; i += 4) {
        const r = Math.max(0, Math.min(1, rawValues[rawIdx++] * invScale + 0.5));
        const g = Math.max(0, Math.min(1, rawValues[rawIdx++] * invScale + 0.5));
        data[i] = Math.round(r * 255);
        data[i + 1] = Math.round(g * 255);
        data[i + 2] = 128;
        data[i + 3] = 255;
      }

      this.context.putImageData(new ImageData(data, cw, ch), 0, 0);
      const dataUrl = this.canvas.toDataURL('image/png');
      this.feImage.setAttribute('href', dataUrl);
      this.feImage.setAttributeNS(XLINK_NS, 'href', dataUrl);
      this.feDisplacementMap.setAttribute('scale', (maxAbsCss > 0.01 ? scaleCss : 0).toFixed(2));
    }

    appendTo(parent) {
      if (parent && this.svg && !this._destroyed) {
        parent.appendChild(this.svg);
      }
    }

    getBackdropFilterValue(tail) {
      const suffix = tail || 'blur(18px) saturate(165%) brightness(1.04)';
      return `url(#${this.filterId}) ${suffix}`;
    }

    destroy() {
      this._destroyed = true;
      if (this.svg && this.svg.parentNode) {
        this.svg.parentNode.removeChild(this.svg);
      }
      this.canvas = null;
      this.context = null;
    }
  }

  /**
   * Attach a LiquidGlassFilter to a specific surface (panel or modal) inside a ShadowRoot.
   */
  function attach(targetEl, svgParent, options = {}) {
    if (!targetEl || !svgParent) return null;

    const rect = targetEl.getBoundingClientRect();
    const initW = Math.round(rect.width) || options.width || 380;
    const initH = Math.round(rect.height) || options.height || 640;

    const filter = new LiquidGlassFilter({
      width: initW,
      height: initH,
      radius: options.radius,
      bezelWidth: options.bezelWidth,
      refractionStrength: options.refractionStrength,
      surfaceLens: options.surfaceLens,
      maxTextureDim: options.maxTextureDim
    });

    filter.appendTo(svgParent);

    const backdropValue = filter.getBackdropFilterValue(options.backdropTail);
    targetEl.style.backdropFilter = backdropValue;
    targetEl.style.webkitBackdropFilter = backdropValue;

    let debounceTimer = null;

    function updateNow() {
      if (filter._destroyed || !targetEl.isConnected) return;
      const r = targetEl.getBoundingClientRect();
      if (r.width >= 16 && r.height >= 16) {
        filter.updateShader(r.width, r.height);
      }
    }

    function scheduleUpdate(delayMs) {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        updateNow();
      }, Number.isFinite(delayMs) ? delayMs : 90);
    }

    function destroy() {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (targetEl) {
        targetEl.style.backdropFilter = '';
        targetEl.style.webkitBackdropFilter = '';
      }
      filter.destroy();
    }

    return {
      filter,
      filterId: filter.filterId,
      update: updateNow,
      scheduleUpdate,
      destroy
    };
  }

  root.YTListeningLiquidGlass = {
    smoothStep,
    length,
    roundedRectSDF,
    texture,
    LiquidGlassFilter,
    attach
  };
})(window);
