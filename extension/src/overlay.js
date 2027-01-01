import { createPageFix, createRtxOutput } from './rtx-video.js';
import { uiLayer } from './ui/layer.js';

const IS_MAC = globalThis.navigator?.userAgentData?.platform === 'macOS' || /Mac/.test(globalThis.navigator?.platform);
let hdrAnchor = null;
function syncHdrAnchor(r, visible) {
  if (!visible || !IS_MAC) { if (hdrAnchor) hdrAnchor.style.display = 'none'; return; }
  if (!hdrAnchor) {
    hdrAnchor = document.createElement('div');
    hdrAnchor.style.cssText = 'position:fixed; width:1px; height:1px; pointer-events:none;'
      + 'z-index:2147483644; backdrop-filter:blur(1px); -webkit-backdrop-filter:blur(1px);';
    uiLayer().appendChild(hdrAnchor);
  }
  const right = Math.min(innerWidth, r.right);
  const bottom = Math.min(innerHeight, r.bottom);
  hdrAnchor.style.display = 'block';
  hdrAnchor.style.left = (right - 2) + 'px';
  hdrAnchor.style.top = (bottom - 2) + 'px';
}

// The overlay canvas: a sibling of the <video> with a modest z-index (above the video, below the site's controls), sized
// and placed like the video and mirroring its object-fit, so the browser applies the same fit and crop to our frame.
export class Overlay {
  constructor({ log }) {
    this.log = log;
    this.canvas = null;
    // true: in the video's own layer, under everything the site draws over the video (SiteControls decides)
    this.low = false;
    this.fit = 'fill';
    this.fitRequested = 'fill';
    this.fitSupported = true;
    this.sourceWidth = 0;
    this.sourceHeight = 0;
    this.onClick = null;
    this.onDblClick = null;
  }

  // A canvas a worker draws on keeps its size there: the page sets the size it wants here, and the worker takes it.
  get backing() { return this.handedOver?.canvas === this.canvas ? this.handedOver : this.canvas; }
  get width() { return this.canvas ? this.backing.width : 0; }
  get height() { return this.canvas ? this.backing.height : 0; }
  get view() { return this.rtx?.host || this.canvas; }
  get visible() { return !!this.view && this.view.style.opacity === '1' && this.view.style.visibility !== 'hidden'; }

  ensure() {
    if (this.canvas) return this.canvas;
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:absolute; pointer-events:none; z-index:2; opacity:0; transition:opacity .25s;';
    // on native-controls players the canvas owns the pointer: a dblclick must never reach the <video>, whose own
    // handler would fullscreen the bare element, where no canvas can exist
    this.bindPointer(canvas);
    this.canvas = canvas;
    return canvas;
  }

  handOver() {
    const canvas = this.ensure(), { width, height } = canvas;
    const offscreen = canvas.transferControlToOffscreen();
    this.handedOver = { canvas, width, height };
    return offscreen;
  }

  dropCanvas() {
    this.canvas?.remove();
    this.canvas = null;
  }

  bindPointer(element) {
    element.addEventListener('click', () => this.onClick?.());
    element.addEventListener('dblclick', e => { e.preventDefault(); this.onDblClick?.(); });
  }

  // Above the video and, unless `low`, above plain layers the site puts over it. A site may lift its video past our usual
  // level, and a canvas under the video shows nothing.
  layer(videoZ) {
    const z = this.low ? videoZ : String(Math.max(2, parseInt(videoZ, 10) || 0));
    const view = this.view;
    if (view && view.style.zIndex !== z) view.style.zIndex = z;
  }

  setLow(video, low) {
    this.low = low;
    this.layer(getComputedStyle(video).zIndex);
  }

  // Returns whether the fit, its support or the source size changed: frames queued for the old geometry are stale.
  position(video, rectIn, { needsCanvas, debug, maxWidth = 1920, maxHeight = 1080, macHdr, rtx, unblock, hdrTrack = false }) {
    if (!this.canvas || !video?.isConnected || !video.parentElement) return false;
    if (this.rtx && this.hdrTrack !== hdrTrack) this.closeOutput();
    this.hdrTrack = hdrTrack;
    if ((rtx || hdrTrack) && needsCanvas && !this.rtx && !this.rtxFailed) {
      try { this.rtx = createRtxOutput(this.canvas, el => this.bindPointer(el), this.log, hdrTrack); }
      catch (e) { this.rtxFailed = true; this.log('RTX output', e); }
      if (this.rtx) { this.rtx.host.style.opacity = '0'; this.canvas.remove(); }
    } else if ((!(rtx || hdrTrack) || !needsCanvas) && this.rtx) {
      this.rtx.close();
      this.rtx = null;
      this.canvas.style.opacity = '0';
      this.canvas.style.display = 'block';
    }
    this.rtx?.setSource(video);
    if (rtx && unblock) {
      this.pageFix ??= createPageFix();
      this.pageFix.update(video);
    } else {
      this.clearPageFix();
    }
    const canvas = this.view;
    if (canvas.parentElement !== video.parentElement) video.parentElement.insertBefore(canvas, video.nextSibling);
    const r = rectIn || video.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) { this.hideInstant(); return false; }
    const style = getComputedStyle(video);
    const sourceWidth = video.videoWidth, sourceHeight = video.videoHeight;
    const sourceChanged = sourceWidth !== this.sourceWidth || sourceHeight !== this.sourceHeight;
    this.sourceWidth = sourceWidth;
    this.sourceHeight = sourceHeight;
    this.fitRequested = style.objectFit || 'fill';
    let fit = this.fitRequested;
    if (!['fill', 'contain', 'cover', 'none', 'scale-down'].includes(fit)) fit = 'fill';
    // scale-down is the smaller of none and contain; resolved here because the canvas's own intrinsic size would
    // otherwise decide which one the browser picks
    // Ultrawide stretch and zoom extensions leave object-fit:contain on the video and stretch it with
    // scale/translate/transform. The bounding rect is the post-transform box, so fitting into it letterboxes where
    // the video is stretched (issue #24). Use the same layout box and the same transforms instead.
    const transformed = style.transform !== 'none' || style.scale !== 'none'
      || style.translate !== 'none' || style.rotate !== 'none';
    const boxW = transformed ? parseFloat(style.width) || r.width : r.width;
    const boxH = transformed ? parseFloat(style.height) || r.height : r.height;
    if (fit === 'scale-down' && sourceWidth && sourceHeight) {
      fit = sourceWidth <= boxW && sourceHeight <= boxH ? 'none' : 'contain';
    }
    this.layer(style.zIndex);
    const media = this.rtx?.output || canvas;
    media.style.objectFit = fit;
    media.style.objectPosition = style.objectPosition;
    canvas.style.transform = style.transform;
    canvas.style.scale = style.scale;
    canvas.style.translate = style.translate;
    canvas.style.rotate = style.rotate;
    canvas.style.transformOrigin = style.transformOrigin;
    // size before measuring: with a transform the rect depends on it
    canvas.style.width = boxW + 'px';
    canvas.style.height = boxH + 'px';
    // self-calibrating placement: measure where the canvas landed and nudge by the delta, whatever containing block
    // and margins the site uses
    const cur = canvas.getBoundingClientRect();
    const dx = r.left - cur.left, dy = r.top - cur.top;
    if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
      canvas.style.left = ((parseFloat(canvas.style.left) || 0) + dx) + 'px';
      canvas.style.top = ((parseFloat(canvas.style.top) || 0) + dy) + 'px';
    }
    canvas.style.outline = debug ? '3px solid #19c37d' : 'none';
    let bw = r.width * devicePixelRatio, bh = r.height * devicePixelRatio;
    let supported = fit === 'fill' || !!(sourceWidth && sourceHeight);
    if (fit === 'none' && supported) {
      // object-fit:none depends on the intrinsic CSS pixels; an unscaled source above the resolution cap cannot obey both,
      // so the raw video stays visible there
      bw = sourceWidth;
      bh = sourceHeight;
      supported = bw <= maxWidth && bh <= maxHeight;
    } else if (fit !== 'fill' && supported) {
      const sx = bw / sourceWidth, sy = bh / sourceHeight;
      const scale = fit === 'cover' ? Math.max(sx, sy) : Math.min(sx, sy);
      bw = sourceWidth * scale;
      bh = sourceHeight * scale;
    }
    const changed = supported !== this.fitSupported || fit !== this.fit || sourceChanged;
    if (changed) {
      this.fitSupported = supported;
      this.fit = fit;
      canvas.style.opacity = '0';
      if (debug && !supported) this.log('object-fit fallback to the raw video', this.fitRequested, bw, bh);
    }
    canvas.style.visibility = supported && needsCanvas ? 'visible' : 'hidden';
    canvas.style.pointerEvents = supported && needsCanvas && video.controls ? 'auto' : 'none';
    if (supported && needsCanvas) {
      const limitW = this.rtx && sourceWidth ? Math.min(maxWidth, sourceWidth) : maxWidth;
      const limitH = this.rtx && sourceHeight ? Math.min(maxHeight, sourceHeight) : maxHeight;
      const cap = Math.min(1, limitW / bw, limitH / bh);
      bw = Math.round(bw * cap);
      bh = Math.round(bh * cap);
      const backing = this.backing;
      if (backing.width !== bw || backing.height !== bh) { backing.width = bw; backing.height = bh; }
    }
    if (!supported || !needsCanvas || changed) this.rtx?.hide();
    syncHdrAnchor(r, macHdr && needsCanvas && supported && this.visible);
    return changed;
  }

  show() {
    clearTimeout(this.fadeTimer);
    if (!this.canvas) return;
    this.view.style.opacity = '0';
    this.view.style.display = 'block';
  }

  // Revealed only once pixels exist, so there is no black flash, and at once: the first frame drawn is the one the
  // video shows, while a fade would blend the video (ahead by the presentation delay) with the frames under way.
  reveal(frame, compare, split) {
    const c = this.view;
    if (this.hdrTrack && !this.rtx) return false;
    if (this.rtx && !this.rtx.present(frame, compare, split)) return false;
    if (!c) return false;
    if (c.style.opacity === '1') return true;
    c.style.transition = 'none';
    c.style.visibility = 'visible';
    c.style.opacity = '1';
    return true;
  }

  // No fade: a fade would blend the previous stream's last frame over the new one for 250 ms.
  hideInstant() {
    this.rtx?.hide();
    syncHdrAnchor(null, false);
    const c = this.view;
    if (!c) return;
    c.style.transition = 'none';
    c.style.opacity = '0';
    c.style.visibility = 'hidden';
    c.style.pointerEvents = 'none';
  }

  // Native passthrough: the browser's own compositor shows the video; the canvas stays in the DOM, invisible.
  passthrough() {
    this.rtx?.hide();
    syncHdrAnchor(null, false);
    const c = this.view;
    if (!c) return;
    c.style.opacity = '0';
    c.style.visibility = 'hidden';
    c.style.pointerEvents = 'none';
  }

  // Fade out, then release the layer; the raw video underneath is identical.
  clearPageFix() {
    this.pageFix?.restore();
    this.pageFix = null;
  }

  closeOutput() {
    this.clearPageFix();
    syncHdrAnchor(null, false);
    this.rtx?.close();
    this.rtx = null;
    this.hdrTrack = false;
    this.rtxFailed = false;
  }

  fadeOut(stillStopped) {
    this.closeOutput();
    const c = this.view;
    if (!c) return;
    c.style.opacity = '0';
    clearTimeout(this.fadeTimer);
    this.fadeTimer = setTimeout(() => { if (stillStopped() && this.canvas) this.canvas.style.display = 'none'; }, 260);
  }

  resetGeometry() {
    this.fitSupported = false;
    this.sourceWidth = 0;
    this.sourceHeight = 0;
  }
}
