/*
 * Pure image helpers for the vision pipeline.
 * Used by the background service worker to shrink captured screenshots
 * BEFORE they are base64-encoded into an LLM request — smaller uploads,
 * faster responses, lower token cost.
 * Exposes globalThis.ImageLib (browser only; no DOM-free fallback needed).
 */
(function () {
  'use strict';

  /** Decode a data URL into { bytes: Uint8Array, mimeType }. */
  function dataUrlToBytes(dataUrl) {
    const m = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(String(dataUrl || ''));
    if (!m) return null;
    const mime = m[1] || 'application/octet-stream';
    const payload = m[3] || '';
    if (!m[2]) return { bytes: new TextEncoder().encode(decodeURIComponent(payload)), mimeType: mime };
    const bin = atob(payload);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { bytes, mimeType: mime };
  }

  function bytesToDataUrl(bytes, mime) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return `data:${mime || 'image/jpeg'};base64,` + btoa(bin);
  }

  /**
   * Downscale + re-encode an image data URL via canvas.
   * @param {string} dataUrl   source image (any format the browser can decode)
   * @param {object} [opts]
   * @param {number} [opts.maxWidth]   max width in px (aspect ratio preserved)
   * @param {number} [opts.maxHeight]  max height in px
   * @param {number} [opts.quality]    JPEG quality 0..1
   * @returns {Promise<{ok: true, dataUrl: string, width: number, height: number, bytes: number}
   *                   |{ok: false, error: string}>}
   */
  async function shrinkDataUrl(dataUrl, opts) {
    const o = opts || {};
    const maxWidth = o.maxWidth || 1280;
    const maxHeight = o.maxHeight || 1600;
    const quality = o.quality != null ? o.quality : 0.72;
    try {
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => reject(new Error('image decode failed'));
        i.src = dataUrl;
      });
      const scale = Math.min(1, maxWidth / img.naturalWidth, maxHeight / img.naturalHeight);
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return { ok: false, error: 'canvas 2d context unavailable' };
      ctx.drawImage(img, 0, 0, w, h);
      const out = canvas.toDataURL('image/jpeg', quality);
      // base64 payload ≈ 0.75 bytes per char
      const size = Math.round((out.length - out.indexOf(',') - 1) * 0.75);
      return { ok: true, dataUrl: out, width: w, height: h, bytes: size };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  globalThis.ImageLib = {
    dataUrlToBytes,
    bytesToDataUrl,
    shrinkDataUrl,
  };
})();
