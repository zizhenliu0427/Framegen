export function rtxSupported(info = {}) {
  return /win/i.test(navigator.userAgentData?.platform || navigator.platform)
    && typeof MediaStreamTrackGenerator === 'function' && typeof VideoFrame === 'function'
    && /nvidia/i.test(info.vendor || info.description)
    && !/fermi|kepler|maxwell|pascal|volta/i.test(info.architecture || '');
}

export function createRtxOutput(canvas, bindPointer, log, direct = false) {
  const host = document.createElement('framegen-video');
  host.style.cssText = canvas.style.cssText;
  host.style.display = 'block';
  const output = document.createElement('video');
  output.muted = output.autoplay = output.playsInline = true;
  output.disablePictureInPicture = output.disableRemotePlayback = true;
  output.style.cssText = 'display:block;width:100%;height:100%';
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.appendChild(output);
  bindPointer(host);
  const track = new MediaStreamTrackGenerator({ kind: 'video' });
  const writer = track.writable.getWriter();
  output.srcObject = new MediaStream([track]);
  let inflight = 0, videoEl, closed = false, comparison, outputError;
  let lastSubmitted;
  const rateSamples = [];
  let timingCallback = null, previousDisplay;
  const gaps = [];
  function sampleDisplay(now, meta) {
    if (previousDisplay && meta.presentedFrames === previousDisplay.presentedFrames+1) {
      gaps.push({at:now, ms:meta.expectedDisplayTime-previousDisplay.expectedDisplayTime});
    }
    while (gaps.length && gaps[0].at <= now-1000) gaps.shift();
    previousDisplay = meta;
    timingCallback = output.requestVideoFrameCallback(sampleDisplay);
  }
  let sourceVeil = null; // { el, value, priority }: the site <video> and its inline opacity

  function veilSource(on) {
    if (on && videoEl) {
      if (sourceVeil && sourceVeil.el !== videoEl) veilSource(false);
      if (!sourceVeil) {
        sourceVeil = { el: videoEl, value: videoEl.style.getPropertyValue('opacity'),
          priority: videoEl.style.getPropertyPriority('opacity') };
      }
      if (videoEl.style.getPropertyValue('opacity') !== '0') videoEl.style.setProperty('opacity', '0', 'important');
      return;
    }
    if (!sourceVeil) return;
    const { el, value, priority } = sourceVeil;
    if (value) el.style.setProperty('opacity', value, priority);
    else el.style.removeProperty('opacity');
    sourceVeil = null;
  }
  return {
    host, output,
    displayGap(enabled, now = performance.now()) {
      if (enabled && direct && timingCallback === null && output.requestVideoFrameCallback) {
        timingCallback = output.requestVideoFrameCallback(sampleDisplay);
      } else if (!enabled && timingCallback !== null) {
        output.cancelVideoFrameCallback(timingCallback);
        timingCallback = previousDisplay = null;
        gaps.length = 0;
      }
      const recent = gaps.filter(gap => gap.at > now-1000);
      return recent.length ? Math.max(...recent.map(gap => gap.ms)) : null;
    },
    frameRate(now = performance.now()) {
      if (!direct || !output.getVideoPlaybackQuality) return null;
      const quality = output.getVideoPlaybackQuality();
      const displayed = quality.totalVideoFrames - quality.droppedVideoFrames;
      const last = rateSamples.at(-1);
      if (last && (displayed < last.displayed || now-last.at > 2000)) rateSamples.length = 0;
      if (!rateSamples.length || now-rateSamples.at(-1).at >= 150) rateSamples.push({at:now, displayed});
      while (rateSamples.length > 1 && rateSamples[1].at <= now-1000) rateSamples.shift();
      const first = rateSamples[0];
      return now-first.at >= 500 ? Math.round((displayed-first.displayed)*1000/(now-first.at)) : null;
    },
    status() {
      const quality = output.getVideoPlaybackQuality?.();
      let transfer;
      if (direct && output.readyState >= 2) {
        try { const frame = new VideoFrame(output); transfer = frame.colorSpace.transfer; frame.close(); } catch {}
      }
      return { width: output.videoWidth, height: output.videoHeight, frames: quality?.totalVideoFrames ?? null,
        ...(direct ? {transfer, droppedFrames:quality?.droppedVideoFrames ?? null} : {}) };
    },
    setSource(source) {
      if (videoEl !== source) veilSource(false);
      videoEl = source;
    },
    present(source = canvas, compare = null, split = 0) {
      if (outputError) throw outputError;
      if (direct && !(source instanceof VideoFrame)) return false;
      if (direct && inflight >= 2) return false;
      if (direct && compare instanceof VideoFrame && split > 0) {
        if (!comparison) {
          comparison = createRtxOutput(canvas, () => {}, log, true);
          comparison.host.style.cssText = 'position:absolute;inset:0;display:block;pointer-events:none';
          shadow.appendChild(comparison.host);
        }
        comparison.output.style.objectFit = output.style.objectFit;
        comparison.output.style.objectPosition = output.style.objectPosition;
        comparison.host.style.clipPath = `inset(0 ${(1 - split) * 100}% 0 0)`;
        comparison.host.style.visibility = comparison.present(compare) ? 'visible' : 'hidden';
      } else if (comparison) {
        comparison.close();
        comparison = null;
      }
      if (direct && lastSubmitted === source && host.style.opacity === '1') return false;
      if (inflight < 2) {
        let frame;
        try {
          frame = new VideoFrame(source, { timestamp: Math.round(performance.now() * 1000) });
          inflight++;
          writer.write(frame).catch(e => {
            if (closed) return;
            if (direct) { outputError = e; veilSource(false); host.style.opacity = '0'; }
            else log('RTX frame', e);
          }).finally(() => { inflight--; frame.close(); });
          if (direct) lastSubmitted = source;
        } catch (e) { if (frame) { frame.close(); inflight--; } if (direct) throw e; }
      }
      if (output.paused) output.play().catch(() => {});
      if (output.readyState < 2) return false;
      if (!direct) veilSource(true);
      return true;
    },
    hide() { veilSource(false); },
    close() {
      closed = true;
      if (timingCallback !== null) output.cancelVideoFrameCallback(timingCallback);
      comparison?.close();
      veilSource(false);
      output.srcObject = null;
      track.stop();
      writer.releaseLock();
      host.remove();
    },
  };
}

export function createPageFix() {
  let videoEl, lastCheck = -Infinity;
  // Two invisible things also keep a page off the overlay path (yifan.tv, where VSR
  // came and went with the window width): any other <video> in the frame - there a
  // 1x1 px autoplay-unlock clip (DCLayerResult 8) - and a backdrop-filter quad over
  // the picture (11) - there an episode drawer parked just outside the overflow:hidden
  // player, whose compositor quad still overlapped the picture's edge. While RTX
  // Video is on (and the page fix, cfg.rtxUnblock, is), tiny videos are hidden and a
  // backdrop-filter clipped out of sight is dropped until it slides into view.
  const hiddenStrayVideos = new Map(), droppedBackdrops = new Map(); // el -> saved inline value
  let backdropCandidates = [], backdropScanAt = 0;
  function saveInline(el, prop) {
    return { value: el.style.getPropertyValue(prop), priority: el.style.getPropertyPriority(prop) };
  }
  function restoreInline(el, prop, { value, priority }) {
    if (value) el.style.setProperty(prop, value, priority);
    else el.style.removeProperty(prop);
  }
  // el's border box, and that box cut by the viewport and by the overflow clips of
  // its containing-block chain (a static ancestor never clips an absolute child)
  function visibleBox(el) {
    const box = el.getBoundingClientRect();
    let { left, top, right, bottom } = box;
    let position = getComputedStyle(el).position;
    for (let a = el.parentElement; a && a !== document.body && a !== document.documentElement
      && left < right && top < bottom; a = a.parentElement) {
      const s = getComputedStyle(a);
      const contains = s.transform !== 'none'
        || (position !== 'fixed' && (position !== 'absolute' || s.position !== 'static'));
      if (!contains) continue;
      position = s.position;
      if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
      const c = a.getBoundingClientRect();
      if (s.overflowX !== 'visible') { left = Math.max(left, c.left); right = Math.min(right, c.right); }
      if (s.overflowY !== 'visible') { top = Math.max(top, c.top); bottom = Math.min(bottom, c.bottom); }
    }
    return { box, left: Math.max(left, 0), top: Math.max(top, 0),
      right: Math.min(right, innerWidth), bottom: Math.min(bottom, innerHeight) };
  }
  function unseenOverPicture(el, r, px) {
    if (!el.isConnected) return false;
    const v = visibleBox(el), b = v.box;
    return b.right > r.left - px && b.left < r.right + px && b.bottom > r.top - px && b.top < r.bottom + px
      && (v.right - v.left < px || v.bottom - v.top < px);
  }
  function clearOverlayBlockers() {
    for (const v of document.getElementsByTagName('video')) {
      if (v === videoEl) continue;
      const r = v.getBoundingClientRect();
      const tiny = r.width > 0 && r.height > 0 && r.width * r.height <= 16;
      if (tiny && !hiddenStrayVideos.has(v)) {
        hiddenStrayVideos.set(v, saveInline(v, 'visibility'));
        v.style.setProperty('visibility', 'hidden', 'important');
      } else if (!tiny && hiddenStrayVideos.has(v)) {
        restoreInline(v, 'visibility', hiddenStrayVideos.get(v));
        hiddenStrayVideos.delete(v);
      }
    }
    for (const [v, saved] of hiddenStrayVideos) if (!v.isConnected || v === videoEl) {
      restoreInline(v, 'visibility', saved);
      hiddenStrayVideos.delete(v);
    }
    const now = performance.now();
    if (now - backdropScanAt > 2000) { // ~2-4 ms on a 2300-element page
      backdropScanAt = now;
      backdropCandidates = [];
      for (const el of document.getElementsByTagName('*')) {
        if (!droppedBackdrops.has(el) && getComputedStyle(el).backdropFilter !== 'none') backdropCandidates.push(el);
      }
    }
    const r = videoEl.getBoundingClientRect(), px = 1 / devicePixelRatio;
    for (const el of backdropCandidates) {
      if (droppedBackdrops.has(el) || !unseenOverPicture(el, r, px)) continue;
      droppedBackdrops.set(el, saveInline(el, 'backdrop-filter'));
      el.style.setProperty('backdrop-filter', 'none', 'important');
    }
    for (const [el, saved] of droppedBackdrops) {
      if (unseenOverPicture(el, r, px)) continue;
      restoreInline(el, 'backdrop-filter', saved);
      droppedBackdrops.delete(el);
      if (el.isConnected) backdropCandidates.push(el); // a drawer slides out again
    }
  }
  function restoreOverlayBlockers() {
    for (const [v, saved] of hiddenStrayVideos) restoreInline(v, 'visibility', saved);
    for (const [el, saved] of droppedBackdrops) restoreInline(el, 'backdrop-filter', saved);
    hiddenStrayVideos.clear();
    droppedBackdrops.clear();
    backdropCandidates = [];
    backdropScanAt = 0;
  }
  return {
    update(source) {
      if (source === videoEl && performance.now() - lastCheck < 250) return;
      lastCheck = performance.now();
      videoEl = source;
      clearOverlayBlockers();
    },
    restore: restoreOverlayBlockers,
  };
}
