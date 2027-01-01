// WebGL Flow in a dedicated worker: the page's Player with a stand-in for the video and for the overlay, so pairs,
// duplicates, seeks and presents run the same code on either thread. The page takes the frames, lays the canvas out and
// draws the UI (flow-worker-client.js). On a MateBook in Haitai, Bilibili and a software AV1 decoder keep the page's
// thread too busy for 120 presents a second; the worker's own display ticks do not wait for it.
import init from '../engine/flyhigh_web.js';
import { Player } from './player.js';
import { log } from './log.js';

const nothing = () => {};

// What the Player and WebGLFlowStream read of a <video>, and the last frame the page took from it.
export class FrameSource {
  constructor() {
    Object.assign(this, { currentSrc: '', videoWidth: 0, videoHeight: 0, playbackRate: 1, paused: true });
    this.isConnected = true;
    this.frame = null;
    this.callback = null;
  }

  update(state) { Object.assign(this, state); }
  addEventListener() {}
  removeEventListener() {}
  getBoundingClientRect() { return null; }
  requestVideoFrameCallback(callback) { this.callback = callback; return 1; }
  cancelVideoFrameCallback() { this.callback = null; }

  hold(frame) {
    this.frame?.close();
    this.frame = frame;
  }

  deliver(frame, metadata) {
    this.hold(frame);
    const callback = this.callback;
    this.callback = null;
    callback?.(performance.now(), metadata);
  }
}

// The canvas as the page laid it out. A new size waits for the next picture: setting it clears the canvas.
export class WorkerView {
  constructor(canvas, video, post) {
    this.canvas = canvas;
    this.video = video;
    this.post = post;
    this.width = canvas.width;
    this.height = canvas.height;
    this.fitSupported = false;
    this.visible = false;
    this.hideId = 0;
  }

  get view() { return this.canvas; }
  get sourceWidth() { return this.video.videoWidth; }
  get sourceHeight() { return this.video.videoHeight; }
  ensure() { return this.canvas; }
  layout({ width, height, fitSupported }) { Object.assign(this, { width, height, fitSupported }); }
  fitCanvas() {
    if (this.canvas.width !== this.width) this.canvas.width = this.width;
    if (this.canvas.height !== this.height) this.canvas.height = this.height;
  }

  hide(id) {
    this.hideId = id;
    this.visible = false;
  }

  // The page shows the canvas a display tick later, when this picture is on it and not the one from before a seek.
  reveal() {
    if (this.visible) return true;
    this.visible = true;
    const id = this.hideId;
    requestAnimationFrame(() => this.post({ type: 'shown', id }));
    return true;
  }

  passthrough() {
    if (this.visible) this.post({ type: 'passthrough' });
    this.visible = false;
  }

  hideInstant() { this.visible = false; }
  fadeOut() { this.visible = false; }
  position() { return false; }
  show() {}
  resetGeometry() {}
  closeOutput() {}
}

export class WorkerPlayer extends Player {
  constructor({ post, ...options }) {
    super(options);
    this.post = post;
  }

  // The page chose WebGL before it opened this worker, also for a picture without frame generation.
  get requestedBackend() { return 'webgl2'; }
  async useRunnableMethod() {}

  // The page reads the source's transfer and keeps HDR tracks to itself.
  updateNativeHdr() { this.nativeSource = null; }
  wantsGpuBusy() { return false; }
  probe() {}
  hudText() { return ''; }
  // The page sends a frame when a paused picture has to be drawn again (redraw).
  redrawPaused() {}

  async start(video) {
    await super.start(video);
    if (video.paused && video.frame && !this.cfg.fg) super.redrawPaused();
  }

  redraw(frame) {
    this.video.hold(frame);
    return super.redrawPaused();
  }

  present(...args) {
    this.overlay.fitCanvas();
    return super.present(...args);
  }

  resetPipeline(...args) {
    this.waitingFrame = null;
    super.resetPipeline(...args);
  }

  fail(message, error) {
    log(message, error);
    this.stop();
    this.post({ type: 'failed', message: error?.message || message });
  }

  async onDeviceLost(backend, info) {
    if (this.backend !== backend) return;
    this.running = false;
    this.cancelLoops();
    this.video?.hold(null);
    this.post({ type: 'lost', reason: info?.reason });
  }

  state() {
    const { fpsWin, dropWin, sourceWin, drops, factor, inputExhausted, presents } = this.stats;
    return {
      timeOrigin: performance.timeOrigin, at: performance.now(), pacer: this.report(), stream: this.stream?.report() ?? null, spec: this.spec, omitted: this.cadence.omitted,
      stats: { fpsWin, dropWin, sourceWin, drops, factor, inputExhausted, presents },
    };
  }
}

// The engine's wasm too: a page's CSP can refuse it in a worker, and by then the page must still have its canvas.
export async function load() {
  try { await init(); }
  catch (e) {
    postMessage({ type: 'failed', message: e?.message || String(e) });
    return;
  }
  serve();
}

export function serve(scope = globalThis) {
  const post = message => scope.postMessage(message);
  const settings = { cfg: {}, ready: Promise.resolve(), set: nothing };
  const video = new FrameSource();
  let player = null, split = 0.5;
  const notices = { setHud: nothing, hudVisible: nothing, advise: nothing, hideAll: nothing, hideWarnings: nothing, showCritical: nothing, watermark: { style: {} } };
  const hooks = { version: '', splitX: () => split, onStateChange: nothing, onVideoGone: nothing, onUiTick: nothing, onStatus: () => post({ type: 'state', ...player.state() }) };

  const handlers = {
    async open({ canvas, cfg, version }) {
      settings.cfg = cfg;
      hooks.version = version;
      player = new WorkerPlayer({ post, settings, notices, hooks, overlay: new WorkerView(canvas, video, post), subtitles: { sync: nothing } });
      const backend = await player.ensureBackend();
      post({ type: 'opened', name: backend.name, timestamps: backend.timestamps });
    },
    start({ cfg }) {
      Object.assign(settings.cfg, cfg);
      Object.assign(player, { nearDouble: false, slowSource: false, sourceRun: 0 });
      return player.start(video);
    },
    stop() {
      player.stop();
      video.hold(null);
    },
    video({ state }) { video.update(state); },
    frame({ frame, metadata }) {
      post({ type: 'taken' });
      video.deliver(frame, metadata);
    },
    redraw({ frame }) { return player.redraw(frame); },
    layout({ view }) { player.overlay.layout(view); },
    hide({ id }) { player.overlay.hide(id); },
    split({ x }) { split = x; },
    reset({ reason, hideCanvas, sameSource }) { player.resetPipeline(reason, hideCanvas, sameSource); },
    settings({ cfg, changed }) {
      Object.assign(settings.cfg, cfg);
      player.applySettings(new Set(changed));
    },
    modeChange() { player.onFullscreenChange(); },
  };
  scope.onmessage = async ({ data }) => {
    try { await handlers[data.type](data); }
    catch (e) {
      log('worker', data.type, e);
      post({ type: 'failed', message: e?.message || String(e) });
    }
  };
  post({ type: 'ready' });
}
