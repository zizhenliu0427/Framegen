// The pipeline of one page: a <video> into the engine's stream, the Pacer's ticks onto the overlay canvas. Source
// frames arrive through requestVideoFrameCallback, display ticks through requestAnimationFrame; the Pacer says what to
// present on each tick and what to generate for the coming ones (the engine's ARCHITECTURE.md, the Pacer). Everything
// GPU-side lives on the backend's device: the stream's slots, the canvas, the upscaler.
import { log } from './log.js';
import { loadEngine, loadHdrEngine, tuneStore, stageStore, SIZES, MODEL, LIGHT_MODEL, HELD_FRAMES, isFlowMethod, isIntegrated,
  integratedGpu, timedIntegrated, webglRenderer, rendererName } from './engine.js';
import { HDR_DELAY_MS, HdrStream } from './hdr-stream.js';
import { FlyHighHdrStream } from './flyhigh-hdr.js';
import { FlowHdrStream } from './flow-hdr.js';
import { WebGLHdrStream } from './webgl-hdr.js';
import { OpticalFlowStream } from './optical-flow.js';
import { openWebGLPlayer, WebGLFlowStream, WebGLPresenter } from './webgl-player.js';
import { FlowWorker, flowWorkerSupported } from './flow-worker-client.js';
import { bridgeSize, nativeDisplayLimit, NativeAutoRate, NativePresenter, openNativePlayer } from './metalfx-player.js';
import { isEngineHdrMethod, isNativeBackend, isNativeMethod, isWindowsFG, maxNativeFactor, runnableMethod } from './native-methods.js';
import { DuplicateCadence } from './duplicate-cadence.js';
import { makeReadable, isCorsError, framesReadable } from './capture.js';
import { Presenter } from './present.js';
import { calibratedCurve, sourceTransfer } from './native-hdr.js';
import { rtxSupported } from './rtx-video.js';
import { GPU_BUSY_SUPPORTED, GpuBusy } from './gpu-busy.js';
import { PlaybackLog } from './playback-log.js';
import { Profiles } from './profiles.js';
import { Upscaler } from './upscale.js';
import { PaintedFrames } from './painted-frames.js';
import { t, tEnglish } from './i18n.js';

const url = p => chrome.runtime.getURL(p);
const ENGINE_URLS = {
  [MODEL]: { graph: url('engine/graph2.json'), manifest: url('engine/flyhighfg2.json'), weights: url('engine/flyhighfg2.bin') },
  [LIGHT_MODEL]: { graph: url('engine/graph2s.json'), manifest: url('engine/flyhighfg2s.json'), weights: url('engine/flyhighfg2s.bin') },
};
const HDR_ENGINE_URLS = { graph: url('engine-hdr/graph.json'), manifest: url('engine-hdr/flyhighfg.json'), weights: url('engine-hdr/flyhighfg.bin') };
const SR_URLS = { weights: url('assets/rt_sr.bin'), manifest: url('assets/rt_sr.json') };
const MAX_INPUTS = 24, MAX_OUTPUTS = 20;
// an output not named by a present within this time after its due was dropped or superseded: the slot is free again
const OUTPUT_HOLD_MS = 250;
const HDR_HEALTH_WINDOW_MS = 2000;
const HDR_GIVE_UP_WINDOWS = 2;
const HDR_GIVE_UP_SHARE = 0.9;
const UNREADABLE_FRAMES = 30;
// a playing video that gives no frame for this long will not give one
const NO_FRAMES_MS = 6000;
// Firefox reading the canvas back through the CPU shows as this many stalls of the page within the window
const PRESENT_STALLS = 6, PRESENT_STALL_WINDOW_MS = 3000;
// spaced presents are tried without again after this long, twice as long after every relapse
const SLOW_PRESENT_RETRY_MS = 30000, SLOW_PRESENT_RETRY_MAX_MS = 480000;
// a count given up is tried again: one bad stretch (a run of cuts, a browser stall) must not cost the rest of the video
const COUNT_RETRY_MS = 5000, COUNT_RETRY_MAX_MS = 80000;
const UI_INTERVAL_MS = 1000 / 15;
const HUD_INTERVAL_MS = 400;
const TUNE_IDLE_POLL_MS = 3000, TUNE_FORCE_AFTER_MS = 120000;
const rateNumber = value => Number(value.toFixed(2));
// Haitai and Huawei Browser on HarmonyOS have navigator.gpu but never an adapter, and each request logs "Failed to
// create WebGPU Context Provider". The answer is kept for this browser version (the user agent) and asked again after
// an update or an extension update.
export const NO_WEBGPU_KEY = 'noWebGPU';
export async function webgpuAdapterAvailable() {
  if (!navigator.gpu) return false;
  const storage = globalThis.chrome?.storage?.local;
  const known = await storage?.get(NO_WEBGPU_KEY).catch(() => null);
  if (known?.[NO_WEBGPU_KEY] === navigator.userAgent) return false;
  const adapter = await navigator.gpu.requestAdapter().catch(() => null);
  if (!adapter) await storage?.set({ [NO_WEBGPU_KEY]: navigator.userAgent }).catch(() => {});
  else if (known?.[NO_WEBGPU_KEY]) await storage?.remove(NO_WEBGPU_KEY).catch(() => {});
  return !!adapter;
}

function anchorWindowMs(report, span, playbackRate) {
  const hz = report?.plan?.output_hz, source = report?.source_hz;
  if (!report?.plan?.interpolation_allowed || !(hz > 0 && source > 0)) return 0;
  const ratio = hz / source, factor = Math.round(ratio);
  // FlyHigh allows 5% of a display tick for an original. Include millisecond-rounded PTS and NTSC multiples.
  if (factor < 2 || Math.abs(ratio - factor) > factor * 0.0011) return 0;
  if (!(span > 0) || Math.abs(span - 1000 * playbackRate / source) > 1.01) return 0;
  return Math.min(2.1, 500 / hz) * playbackRate;
}

// A ProMotion clock measured at 118 Hz shows a 60 fps video at 2x with a frame repeated now and then; the Pacer rounds
// only 119 Hz and up to 120 and refuses the rest.
export function nearlyDoublesSource(report) {
  return report?.plan?.state === 'no_two_x_display' && !!report.display?.measured && report.source_hz > 0
    && report.display.raw_hz >= 1.94 * report.source_hz;
}

function planWarning(plan, message = t) {
  switch (plan.state) {
    case 'no_two_x_gpu': return message('state_no_two_x_gpu');
    case 'no_two_x_display': return message('state_no_two_x_display');
    case 'invalid_target': return message('state_invalid_target');
    case 'probing_gpu': return message('state_probing_gpu');
  }
  if (plan.clamp === 'gpu' && plan.requested_hz != null && plan.output_hz != null) {
    return message('warning_gpu_clamp', {
      requested: rateNumber(plan.requested_hz), output: rateNumber(plan.output_hz),
    });
  }
  return plan.warning;
}

export const STREAM_KEYS = ['webglMotion720', 'res', 'maxRes', 'anime', 'periodicRepair', 'cadenceSmoothing', 'guard', 'renderCubic', 'sr', 'fgMethod', 'duplicateFrames'];
export const PACER_KEYS = ['factor', 'targetFps', 'fpsLimit', 'limitToDisplay', 'fillDisplay', 'holdRate', 'motionAdaptive', 'anime', 'cadenceSmoothing', 'periodicRepair'];
export const PRESENT_KEYS = ['rtxVideo', 'nativeHdr', 'nativeHdrGain', 'hdr', 'hdrPeak', 'sharpness', 'pictureMode'];
export const MODE_KEYS = ['rtxVideo', 'nativeHdr', 'nativeHdrGain', 'macHdrFix', 'rtxUnblock', 'fg', 'sr', 'hdr', 'sharpness', 'pictureMode', 'compare'];


// The pair stage the engine kept at the warm-up (precise motion and its refinements, or the plain stage and passes) and
// the model it runs, of the spec's models.
function stageOf(stream, spec) {
  try {
    const r = stream.report();
    const label = r.precise_motion ? `precise x${r.precise_iterations}` : `plain k${r.k}`;
    const iterations = r.precise_motion ? r.precise_iterations : 0;
    return { label, iterations, pairMs: r.precise_pair_ms ?? null, internal: [r.internal_width, r.internal_height],
      model: spec.models?.[r.model_index ?? 0] ?? spec.model, name: r.model || '' };
  } catch { return null; }
}

export class Player {
  constructor({ settings, overlay, subtitles, notices, hooks, benchMode = false }) {
    this.settings = settings;
    this.overlay = overlay;
    this.subtitles = subtitles;
    this.notices = notices;
    this.hooks = hooks;
    this.benchMode = benchMode;
    this.benchBudgetMs = null;
    this.backend = null;
    this.backendLoading = null;
    this.kernelsReady = null;
    this.interpolationReady = false;
    this.blocked = null;
    this.workerFailed = false;
    this.sys = { gpu: '-', f16: false, integrated: false, timed: false, renderer: '', hdrOk: false, hdrOn: false };
    // Firefox shows a float canvas through the CPU (present.js): HDR there stalls the page
    this.firefox = typeof navigator !== 'undefined' && /firefox/i.test(navigator.userAgent);
    try { this.sys.hdrOk = !this.firefox && !!(window.matchMedia && matchMedia('(dynamic-range: high)').matches); } catch { /* no media queries */ }
    this.video = null;
    this.slowSource = false;
    this.sourceRun = 0;
    this.sourceRunSlow = false;
    this.lastSourcePts = NaN;
    this.nearDouble = false;
    this.watched = null;
    this.running = false;
    this.epoch = 0;
    this.rvfc = { id: null, video: null };
    this.paintedFrames = null;
    this.unreadableFrames = 0;
    this.noFramesSince = null;
    this.slowPresent = false;
    this.slowPresentWait = 0;
    this.slowPresentUntil = 0;
    this.tickStalls = [];
    this.lastTickAt = 0;
    this.countGivenUp = false;
    this.countRetryAt = 0;
    this.countRetryMs = COUNT_RETRY_MS;
    this.rafId = null;
    this.stream = null;
    this.streamKey = '';
    this.spec = null;
    this.startStages = new Map();
    // counts the resets within a stream: a frame taken before one must not reach the Pacer or the history after it
    this.sourceGen = 0;
    this.pacer = null;
    this.pacerKey = '';
    this.recording = false;
    this.source = null;
    this.pictureInput = null;
    this.costs = null;
    this.costSink = null;
    this.presenter = null;
    this.upscaler = null;
    this.poolDims = null;
    this.prev = -1;
    this.sourceAnchors = [];
    this.recent = [];
    this.outputSlots = [];
    this.lastPresentDue = -Infinity;
    this.compareRing = [];
    this.lastShownSource = -1;
    this.busyEpoch = null;
    this.waitingFrame = null;
    this.cadence = new DuplicateCadence();
    this.sourceIntervalMs = 42;
    this.stats = this.freshStats();
    this.nextUiAt = 0;
    this.hudAt = 0;
    this.lastRect = null;
    this.tuneTimer = 0;
    this.tuning = false;
    this.recovering = false;
    this.onSourceChange = event => {
      if (event.type === 'emptied') {
        this.nativeSource = undefined;
        this.nativeCurve = null;
        this.hdrRequest = null;
        this.nativeCalibrationFailed = false;
        this.overlay.hideInstant();
      }
      this.resetPipeline('source change', true, event.type === 'seeking');
    };
    this.onRateChange = () => this.resetPipeline('rate change', false);
    this.onPlayState = () => {
      this.holdGpu();
      this.syncRemote();
    };
    this.gpuBusy = new GpuBusy(() => this.wantsGpuBusy(), { log });
    this.playbackLog = new PlaybackLog();
  }

  freshStats() {
    return { fpsWin: [], dropWin: [], sourceWin: [], drops: 0, factor: 1, inputExhausted: 0, presents: 0 };
  }

  get cfg() { return this.settings.cfg; }
  get wantsWebGL() { return !!this.cfg.fg && this.cfg.fgMethod === 'flowWebGL'; }
  get requestedBackend() {
    if (this.wantsWebGL) return 'webgl2';
    if (this.cfg.fg && isNativeMethod(this.cfg.fgMethod)) return this.cfg.fgMethod === 'metalFX' ? 'metalfx' : this.cfg.fgMethod;
    // with frame generation off too: the engine cannot start there
    return this.webgpuUsable === false && this.webglAvailable ? 'webgl2' : 'engine';
  }
  isRunning() { return this.running; }
  // WebGL Flow in a worker (flow-worker-client.js): the stream, the Pacer and the presents are there, and this Player
  // sends it frames and shows its canvas.
  get remote() { return this.backend?.worker ?? null; }

  get engineHdrMethod() { return this.cfg.fg && isEngineHdrMethod(this.cfg.fgMethod); }
  get detectsHdr() { return this.sys.hdrOk || this.engineHdrMethod || this.backend?.kind === 'videoToolbox'; }
  get nativeMode() {
    return this.nativeSource && this.detectsHdr ? this.cfg.nativeHdr : 'off';
  }
  get nativeHdrTrack() {
    if (!this.nativeSource || !this.cfg.fg || this.cfg.nativeHdr !== 'real') return false;
    if (this.backend?.hdrFrames) return true;
    const kind = this.backend?.kind;
    const engine = this.cfg.fgMethod === 'flowWebGL' ? kind === 'webgl2'
      : kind === 'engine' && (this.cfg.fgMethod === 'flow' || this.backend.device.features.has('shader-f16'));
    return this.engineHdrMethod && engine &&
      typeof MediaStreamTrackGenerator === 'function' && typeof VideoDecoder === 'function' && typeof VideoEncoder === 'function';
  }

  get rtxActive() {
    return this.sys.rtxOk && !this.overlay?.rtxFailed && this.cfg.rtxVideo === 'auto' && !['fix', 'real'].includes(this.nativeMode);
  }

  needsCanvas() {
    if (this.nativeHdrTrack) return true;
    if (this.nativeMode === 'original' || (['fix', 'real'].includes(this.nativeMode) && !this.nativeCurve)) return false;
    const c = this.cfg;
    // WebGL draws the frame as it is or sharpened: a look or HDR output would only cover the video with the same picture
    if (this.backend?.kind === 'webgl2') return c.fg || c.sharpness > 0 || c.compare;
    return (!!this.nativeCurve && ['fix', 'real'].includes(this.nativeMode)) || c.fg || (c.sr && !!this.backend?.f16 && !this.rtxActive) || (c.hdr && this.sys.hdrOk && !this.rtxActive) || c.sharpness > 0 || c.pictureMode !== 'original' || c.compare;
  }

  // ---------- backend ----------
  // A browser without a WebGPU adapter (Haitai on HarmonyOS has navigator.gpu but no adapter) runs WebGL Flow for the
  // methods that need WebGPU. The stored choice stays for a browser that gains one.
  async useRunnableMethod() {
    if (this.webgpuUsable === undefined && this.requestedBackend === 'engine') {
      this.webgpuProbe ??= webgpuAdapterAvailable();
      this.webgpuUsable = await this.webgpuProbe;
    }
    if (this.webgpuUsable !== false || !this.hasWebGL2()) return;
    const method = runnableMethod(this.cfg.fgMethod, false);
    if (method === this.cfg.fgMethod) return;
    log('no WebGPU adapter: using', method);
    this.choosingMethod = true;
    try { this.settings.set({ fgMethod: method }, { persist: false }); } finally { this.choosingMethod = false; }
  }

  // Only a success is kept: a context can fail while the GPU process restarts, and a page that cached that kept
  // asking WebGPU (Haitai, a Bilibili video page).
  hasWebGL2() {
    if (!this.webglAvailable) {
      const canvas = document.createElement('canvas');
      let reason = '';
      canvas.addEventListener('webglcontextcreationerror', e => { reason = e.statusMessage; }, { once: true });
      const gl = canvas.getContext('webgl2');
      this.webglAvailable = !!gl;
      if (!gl) {
        log('WebGL 2 unavailable', reason);
        return false;
      }
      const debug = gl.getExtension('WEBGL_debug_renderer_info');
      this.webglName = gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
    return this.webglAvailable;
  }

  async ensureBackend() {
    await this.settings.ready;
    await this.useRunnableMethod();
    const kind = this.requestedBackend;
    if (this.backendLoading && this.loadingKind !== kind) {
      try { await this.backendLoading; } catch { /* the newly selected backend can still start */ }
      return this.ensureBackend();
    }
    if (this.backend && this.backend.kind !== kind) this.releaseBackend();
    if (this.backend) return this.backend;
    if (!this.backendLoading) {
      this.loadingKind = kind;
      this.backendLoading = (async () => {
        if (isNativeBackend(kind)) {
          const backend = await openNativePlayer(kind);
          this.sys.gpu = backend.name;
          this.sys.integrated = this.sys.timed = this.sys.f16 = this.sys.rtxOk = false;
          this.sys.renderer = '';
          this.interpolationReady = true;
          this.backend = backend;
          return backend;
        }
        if (kind === 'webgl2') {
          const backend = await this.openWebGL();
          this.sys.gpu = backend.name;
          this.sys.integrated = isIntegrated(backend.name);
          this.sys.timed = this.sys.f16 = this.sys.rtxOk = false;
          this.sys.renderer = '';
          if (!backend.worker) this.overlay.canvas.addEventListener('webglcontextlost', () => {
            if (backend === this.backend) this.onDeviceLost(backend, {reason:'WebGL context lost'}).catch(e => log('WebGL recovery', e));
          }, {once:true});
          this.interpolationReady = true;
          this.backend = backend;
          return backend;
        }
        if (this.webgpuUsable === false) throw new Error(t('webgl_unavailable_help'));
        if (!navigator.gpu) throw new Error(t('gpu_help'));
        // the engine would fail on the same empty answer with wgpu's backend dump instead of something a viewer can act on
        const adapter = await navigator.gpu.requestAdapter().catch(() => null);
        if (!adapter) throw new Error(t('no_adapter_help'));
        let backend;
        try {
          backend = await loadEngine(ENGINE_URLS);
        } catch (e) {
          if (e?.wasmBlocked) {
            // Chrome applies the page's CSP to the content script's world when WebAssembly compiles: without
            // 'wasm-unsafe-eval' or 'unsafe-eval' in its script-src nothing in the extension can run the engine here
            this.blocked = true;
            log(t('blocked_wasm'), e.message);
            throw new Error(t('blocked_wasm'));
          }
          throw e;
        }
        this.sys.rtxOk = rtxSupported(adapter.info);
        this.sys.gpu = backend.name;
        this.sys.f16 = backend.f16;
        this.detectGpu(backend.hidden ? '' : backend.name);
        backend.device.lost
          .then(info => this.onDeviceLost(backend, info))
          .catch(e => log('device loss handler', e));
        this.backend = backend;
        log('backend', backend.kind, backend.class, backend.name, backend.timestamps ? 'timestamps' : 'no timestamps');
        return backend;
      })().finally(() => { this.backendLoading = null; });
    }
    return this.backendLoading;
  }

  // An HDR track is built from the page's media objects, and the bench reads the stream: both stay on the page's thread.
  get wantsWorker() {
    return !this.benchMode && !this.workerFailed && !(this.nativeSource && this.cfg.nativeHdr === 'real') && flowWorkerSupported();
  }

  async openWebGL() {
    if (!this.wantsWorker) return openWebGLPlayer(this.overlay.ensure());
    let worker = null;
    try {
      worker = await FlowWorker.load();
      const { name, timestamps } = await worker.open(this.overlay.handOver(), this.cfg, this.hooks.version);
      const backend = { kind: 'webgl2', class: 'WebGL 2', f16: false, name, timestamps, worker, report: () => ({ backend: 'webgl2' }), free: () => worker.free() };
      worker.on = {
        shown: () => this.showRemote(),
        passthrough: () => this.overlay.passthrough(),
        state: state => { if (this.running && this.cfg.fg && backend === this.backend) this.takeRemoteState(state); },
        lost: ({ reason }) => this.onDeviceLost(backend, { reason }).catch(e => log('WebGL recovery', e)),
        failed: ({ message }) => { if (backend === this.backend) this.leaveWorker(message); },
      };
      return backend;
    } catch (e) {
      log('WebGL Flow runs on the page thread:', e?.message || e);
      this.workerFailed = true;
      worker?.free();
      // a canvas handed over cannot be drawn on here
      if (worker) this.overlay.dropCanvas();
      return openWebGLPlayer(this.overlay.ensure());
    }
  }

  // Whether the GPU is integrated, and the WebGL renderer when that had to decide, for the status readout.
  detectGpu(name) {
    let renderer = '';
    this.sys.integrated = integratedGpu(name, () => (renderer = webglRenderer()));
    this.sys.timed = this.sys.integrated && timedIntegrated(name || renderer);
    this.sys.renderer = rendererName(renderer);
  }

  // Adapter info for the popup before any device exists: no device, no weights.
  async probeAdapter() {
    if (isNativeBackend(this.requestedBackend)) return this.backend?.kind === this.requestedBackend;
    if (!this.backend) await this.useRunnableMethod();
    if (this.wantsWebGL || this.webgpuUsable === false) return this.backend?.kind === 'webgl2' || this.hasWebGL2();
    if (this.backend || this.sys.gpu !== '-') return true;
    if (!navigator.gpu) return false;
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (this.backend) return true;
      if (!adapter) return false;
      const info = adapter.info || {};
      this.sys.rtxOk = rtxSupported(info);
      const name = info.description || [info.vendor, info.architecture].filter(Boolean).join(' ');
      this.sys.gpu = name || rendererName(webglRenderer());
      this.sys.f16 = adapter.features.has('shader-f16');
      this.detectGpu(name);
      return true;
    } catch { return !!this.backend; }
  }

  // An integrated GPU loads FlyHighFG2s only and Firefox FlyHighFG2 only. Chromium loads both, on an integrated GPU
  // the auto stages time too: a ladder stream needs them when it opens, and the quality and the frame size that decide
  // whether a stream runs the auto stages change without a new page.
  prepareInterpolation(backend) {
    if (backend.kind === 'webgl2' || isNativeBackend(backend.kind)) return Promise.resolve();
    if (!this.kernelsReady) {
      this.kernelsReady = Promise.all([tuneStore.loaded ? null : tuneStore.load(), stageStore.loaded ? null : stageStore.load()])
        .then(() => {
          const full = !this.sys.integrated || (this.sys.timed && !backend.adapters.FIREFOX);
          return Promise.all([full ? backend.loadModel(MODEL) : null,
            this.sys.integrated || !backend.adapters.FIREFOX ? backend.loadModel(LIGHT_MODEL) : null]);
        })
        .then(() => backend.precompile((done, total) => {
          if (this.isPreparing) this.notices.setHud(t('starting_kernels', { done, total }), true);
        }).catch(e => log('precompile', e)))
        .then(() => { if (this.backend === backend) this.interpolationReady = true; })
        .catch(e => {
          if (this.backend === backend) this.kernelsReady = null;
          throw e;
        });
    }
    return this.kernelsReady;
  }

  // The engine a stream of `spec` runs on: 10-bit HDR has its own (engine.js).
  engineOf(spec) {
    return (spec?.hdrTransfer && this.backend.hdr) || this.backend;
  }

  get needsHdrEngine() {
    return this.nativeHdrTrack && this.backend.kind === 'engine' && !this.backend.hdr;
  }

  prepareHdr(backend = this.backend) {
    backend.hdrLoading ??= loadHdrEngine(HDR_ENGINE_URLS, backend.name).then(hdr => {
      if (backend.freed) { hdr.free(); return; }
      backend.hdr = hdr;
      hdr.device.lost.then(info => this.onDeviceLost(backend, info)).catch(e => log('device loss handler', e));
      log('HDR engine', hdr.class);
    }).finally(() => { backend.hdrLoading = null; });
    return backend.hdrLoading;
  }

  async preload() {
    await this.settings.ready;
    if (this.blocked) throw new Error(t('blocked_wasm'));
    const backend = await this.ensureBackend();
    if (this.cfg.fg) await this.prepareInterpolation(backend);
    return backend;
  }

  // ---------- the stream and the pacer ----------
  repairLevel() {
    const c = this.cfg;
    return c.periodicRepair === false ? 0 : c.anime ? 2 : 1;
  }

  // Video mode: one source frame of lookahead and cadence re-timing of drawings held on twos; Animation mode with
  // cadence smoothing, sources up to 30 fps. At 60 fps animation is not drawn on twos and the lookahead only costs.
  videoMode() {
    const c = this.cfg;
    return !!(!isFlowMethod(c.fgMethod) && c.anime && c.cadenceSmoothing && this.slowSource);
  }

  // Held frames are told apart only at 32 ms a frame or more, where animation is drawn on twos and a change after a held
  // frame is shown as drawn. Game footage in a 60 fps stream repeats frames unevenly, and every change after a repeat
  // would lose its in-betweens. A repeated 60 fps stream is slow only while its pattern is known.
  heldFrames() {
    const cadence = this.cadence;
    return !!(this.cfg.anime && this.slowSource && (!cadence || cadence.pattern || !(cadence.tickMs > 0 && cadence.tickMs < 32)));
  }

  // Eight source intervals in a row on one side of 32 ms decide; a seek or a dropped frame does not.
  noteSourceInterval(pts) {
    const interval = pts - this.lastSourcePts;
    this.lastSourcePts = pts;
    if (!(interval > 0 && interval < 200)) return;
    const slow = interval >= 32;
    this.sourceRun = slow === this.sourceRunSlow ? this.sourceRun + 1 : 1;
    this.sourceRunSlow = slow;
    if (this.sourceRun >= 8) this.slowSource = slow;
  }

  // Kept only when the stream timed the whole ladder or stepped below the remembered stage, so the day-old entry, not
  // each start, decides when the stages above are timed again.
  rememberStage(backend) {
    const spec = this.spec;
    if (!spec || !this.stage || !backend.autoStage(spec)) return;
    const { model, iterations } = this.stage, lines = this.stage.internal[1];
    const key = backend.stageKey(spec), known = stageStore.get(key);
    if (!known || model !== known.model || iterations < known.iterations || lines < (known.lines ?? Infinity)) {
      stageStore.put(key, { model, iterations, lines, at: Date.now() });
    }
  }

  buildSpec(width, height) {
    const c = this.cfg;
    const spec = { width, height, fgMethod: c.fgMethod || 'flyhigh', res: c.res, repair: this.repairLevel(), render: c.renderCubic ? 'bicubic' : 'bilinear',
      guard: !!c.guard, video: this.videoMode(), filterDuplicates: c.duplicateFrames !== 'off', tune: null };
    // the player holds repeated frames itself when it filters duplicates
    spec.held = !spec.filterDuplicates && this.heldFrames();
    if (spec.fgMethod === 'flowWebGL') spec.webglMotion720 = !!c.webglMotion720;
    if (this.nativeJpegOnly) spec.nativeJpeg = true;
    if (this.nativeHdrTrack) {
      spec.hdrTransfer = this.nativeSource;
      if (this.engineHdrMethod) spec.video = false;
    }
    if (!this.backend || this.backend.kind === 'webgl2' || isNativeBackend(this.backend.kind)) return spec;
    spec.integrated = this.sys.integrated;
    spec.timed = this.sys.timed;
    if (!spec.hdrTransfer) {
      spec.budgetMs = this.benchBudgetMs;
      const key = this.backend.stageKey(spec);
      spec.stage = stageStore.get(key);
      if (this.backend.autoStage(spec)) {
        // a size's auto streams in one page start as its first did: the engine starts a stream of the same models and
        // options at the stage it kept, which a start narrowed by the stage saved since would miss
        if (!this.startStages.has(key)) this.startStages.set(key, spec.stage);
        spec.stage = this.startStages.get(key);
      }
      spec.models = this.backend.modelsFor(spec);
      spec.model = spec.models[0];
    }
    if (!isFlowMethod(spec.fgMethod)) spec.tune = tuneStore.get(this.engineOf(spec).tuneKey(spec));
    return spec;
  }

  get nativeJpegOnly() { return this.backend?.jpegOnly && !this.nativeHdrTrack; }
  get nativeQualityLimit() { return Math.min(this.backend?.maxQuality ?? 720, this.nativeJpegOnly ? 1080 : Infinity); }
  nativeMaxFactor() {
    return Math.min(maxNativeFactor(this.cfg.fgMethod), this.backend?.maxFactor ?? 4, this.nativeJpegOnly ? 4 : 8);
  }

  nativeFactor() {
    const max = this.nativeMaxFactor();
    if (this.cfg.factor === 'auto') return Math.min(max, this.metalAutoFactor ?? 2);
    const requested = this.cfg.factor === 4 || this.cfg.factor === 8 ? Math.min(max, this.cfg.factor) : 2;
    return this.cfg.limitToDisplay === false ? requested : Math.min(requested, this.metalDisplayLimit ?? 2);
  }

  updateNativeRate(now) {
    const automatic = this.cfg.factor === 'auto';
    if (!automatic && this.cfg.limitToDisplay === false) return;
    const report = this.report();
    if (!report?.source_ready || !report.source_hz || !this.stream) return;
    const before = this.nativeFactor();
    if (report.display?.measured) {
      this.metalDisplayLimit = nativeDisplayLimit(report.display.display_hz, report.source_hz, this.metalDisplayLimit);
    }
    if (automatic) {
      const cap = this.cfg.fpsLimit;
      const max = this.nativeMaxFactor();
      let ceiling = Math.min(max, this.cfg.limitToDisplay === false ? max : (this.metalDisplayLimit ?? 2));
      if (cap > 0) {
        for (const factor of [8, 4, 2]) {
          if (ceiling === factor && report.source_hz * factor > cap + 0.01) ceiling /= 2;
        }
      }
      const hostLimit = this.nativeQualityLimit;
      this.metalAutoRate ??= new NativeAutoRate(hostLimit);
      const maxQuality = Math.min(hostLimit, this.cfg.res, ...this.wantedPoolDims());
      const warming = isWindowsFG(this.backend?.kind) && now-this.stream.openedAt < 4000 &&
        (this.stream.firstReplyAt == null || now-this.stream.firstReplyAt < 800);
      this.metalAutoFactor = warming ? Math.min(ceiling, this.metalAutoRate.loadLimit) :
        this.metalAutoRate.update(now, ceiling, report.counters, this.stream.busyPairs, maxQuality,
          this.backend.kind === 'winVFG' && this.cfg.limitToDisplay !== false && report.display?.measured
            ? this.stream.presented?.reduce((total, count) => total + count, 0) : null);
    }
    if (this.nativeFactor() !== before) this.ensurePacer(now);
  }

  // The tune table and the status follow the model the warm-up kept; the stream is not rebuilt for it.
  followModel(backend) {
    const spec = this.spec, model = this.stage?.model;
    if (!spec || !model || model === spec.model) return;
    spec.model = model;
    spec.tune = tuneStore.get(this.engineOf(spec).tuneKey(spec));
    if (!spec.tune) this.scheduleTune(spec);
  }

  pacerOptions() {
    const c = this.cfg;
    const nearDouble = this.nearDouble && (c.factor === 'hz' || c.factor === 'target');
    const mode = c.factor === 'auto' ? 'auto' : c.factor === 'hz' || nearDouble ? 'display_hz'
      : c.factor === 'target' ? { target: c.targetFps } : { factor: Math.min(6, Number(c.factor)) };
    const w = this.spec?.width || 848, h = this.spec?.height || 480;
    const native = isNativeBackend(this.backend?.kind);
    const nativeFactor = native ? this.nativeFactor() : 1;
    let delayFloorMs = nativeFactor >= 4 ? 100 : 0;
    if (this.engineHdrMethod && this.nativeHdrTrack) delayFloorMs = HDR_DELAY_MS;
    if (nativeFactor > 1 && this.nativeHdrTrack) delayFloorMs = nativeFactor >= 4 ? 160 : 150;
    if (nativeFactor > 1 && isWindowsFG(this.backend?.kind)) {
      delayFloorMs = Math.max(w,h) > 1280 ? (nativeFactor >= 4 ? 160 : 125) : (nativeFactor >= 4 ? 100 : 75);
      if (this.nativeHdrTrack && this.backend.kind === 'winVFG' && this.backend.maxQuality > 1080)
        delayFloorMs = Math.max(w,h) > 2560 ? 125 : 85;
    }
    return {
      ...this.backend?.pacerDefaults?.(this.slowPresent),
      mode: native ? {factor:nativeFactor} : mode,
      ...(delayFloorMs ? {delayFloorMs} : {}),
      // At 240 Hz the native presentation delay can queue over 40 frames before the first is due.
      ...(nativeFactor > 4 ? {queueCapacity:nativeFactor * 8} : {}),
      fpsLimit: c.factor === 'auto' ? c.fpsLimit : null,
      limitToDisplay: c.limitToDisplay !== false && !nearDouble,
      fillDisplay: c.fillDisplay === true,
      ...(c.holdRate ? {computeBudget:1} : {}),
      motionAdaptive: c.motionAdaptive !== false,
      lookahead: !!this.spec?.video,
      gpuTimestamps: !!this.backend?.timestamps,
      // a pair over a tick and a half goes out in slices between the ticks' presents (tickBody)
      slicePair: !isFlowMethod(c.fgMethod) && !this.nativeHdrTrack,
      playbackRate: this.playbackRate(),
      // until the first measurement; a seed far above the real cost keeps fixed factors from generating at all and
      // holds Auto at x2 wherever the measurement does not land
      midCostSeedMs: this.backend?.kind === 'webgl2' || isNativeBackend(this.backend?.kind) || this.backend?.sessionOptions(this.spec || { width: w, height: h, res: this.cfg.res }).linearT ? 1 : 3,
    };
  }

  playbackRate() {
    return Math.max(0.01, Math.abs(Number(this.video?.playbackRate) || 1));
  }

  ensurePacer(now = performance.now()) {
    const options = this.pacerOptions();
    const key = JSON.stringify(options);
    if (!this.pacer) {
      this.pacer = this.backend.createPacer(options);
      this.pacerKey = key;
      this.syncRecording();
      return;
    }
    if (key === this.pacerKey) return;
    this.pacerKey = key;
    try { this.pacer.setOptions(now, options); } catch (e) { log('pacer options', e); }
  }

  syncRecording() {
    if (!this.pacer) return;
    const wanted = this.benchMode || this.cfg.debug;
    if (wanted && !this.recording) {
      this.pacer.record(`Framegen ${this.hooks.version} ${this.backend.class} ${navigator.userAgent}`);
      this.recording = true;
    } else if (!wanted && this.recording) {
      this.pacer.stopRecording();
      this.recording = false;
    }
  }

  // The stream for the current pool size and settings; rebuilt when either changes (tens of milliseconds).
  ensureStream(width, height) {
    const spec = this.buildSpec(width, height);
    // the remembered stage, the models it starts from and the autotune table steer the next build only: saving them
    // after a warm-up must not rebuild the warmed-up stream and time its stages again
    const key = JSON.stringify({ ...spec, stage: undefined, tune: undefined, models: undefined, model: undefined });
    if (this.stream && key === this.streamKey) return false;
    const replacing = !!this.stream;
    const now = performance.now();
    this.freeStream();
    const engine = this.engineOf(spec);
    const inputStream = engine.openStream(spec);
    if (spec.hdrTransfer && isEngineHdrMethod(spec.fgMethod)) {
      const Stream = { flow: FlowHdrStream, flowWebGL: WebGLHdrStream }[spec.fgMethod] || FlyHighHdrStream;
      try { this.stream = new Stream(engine, inputStream, spec); }
      catch (e) { inputStream.free(); throw e; }
    } else if (spec.fgMethod === 'flow' || spec.fgMethod === 'flowLegacy') {
      try { this.stream = new OpticalFlowStream(this.backend.device, inputStream, spec); }
      catch (e) { inputStream.free(); throw e; }
    } else {
      this.stream = inputStream;
    }
    this.source = this.stream instanceof HdrStream || isNativeBackend(this.backend.kind) || this.backend.kind === 'webgl2' ? this.stream : new this.backend.adapters.VideoSource(this.backend.device, this.stream);
    this.spec = spec;
    this.streamKey = key;
    this.warmedUp = false;
    this.presenter?.invalidate();
    this.resetSlots(replacing && isNativeBackend(this.backend.kind) && this.cfg.factor === 'auto');
    if (this.pacer) {
      this.ensurePacer(now);
      this.pacer.reset(now);
      if (replacing) this.pacer.modeChange(now);
      const pacer = this.pacer, stream = this.stream;
      this.costSink = { costSample: (...sample) =>
        this.stream === stream && this.pacer === pacer && pacer.costSample(...sample),
      ...(stream.pushIdle ? { wantsPair: () => pacer.wantsPair() } : {}) };
      this.costs = new engine.adapters.CostSampler(this.costSink, engine.nudge);
    }
    log('stream', `${width}x${height}`, spec.video ? 'video' : 'realtime', ...(spec.models ? [spec.models.join(' > ')] : []), `rung ${spec.res}`, `repair ${spec.repair}`, spec.tune ? 'tuned' : 'untuned', this.backend.class);
    clearTimeout(this.tuneTimer);
    if (!isFlowMethod(spec.fgMethod) && !spec.tune) this.scheduleTune(spec);
    return true;
  }

  // Times the new stream's pair stages, of every model it holds, and keeps the one the GPU has room for. False when the
  // player moved to another start or video.
  async settleStream(backend, epoch, video) {
    if (!this.cfg.fg || !this.stream || this.warmedUp || isFlowMethod(this.spec?.fgMethod)) return true;
    const stream = this.stream, engine = this.spec?.hdrTransfer ? this.engineOf(this.spec) : backend;
    const t0 = performance.now();
    try { await engine.warmUp(stream); } catch (e) { if (stream === this.stream) log('warm-up skipped', e); }
    if (epoch !== this.epoch || this.video !== video) return false;
    if (stream !== this.stream) return true;
    this.warmedUp = true;
    this.stage = stageOf(stream, this.spec);
    log('warm-up', `${(performance.now() - t0).toFixed(0)} ms`, this.stage?.name || this.spec.model, this.stage?.label || '');
    this.rememberStage(backend);
    this.followModel(backend);
    engine.rememberKernels();
    return true;
  }

  freeStream() {
    this.costSink = null;
    if (!this.stream) return;
    try { this.stream.free(); } catch { /* already freed */ }
    this.stream = null;
    this.source = null;
    this.streamKey = '';
  }

  releaseInterpolation() {
    if (!this.stream && !this.pacer) return;
    clearTimeout(this.tuneTimer);
    this.presenter?.invalidate();
    this.freeStream();
    this.pacer?.free();
    this.pacer = null;
    this.pacerKey = '';
    this.recording = false;
    this.costs = null;
    this.spec = null;
    this.resetSlots();
  }

  resetSlots(keepNativePolicy = false) {
    this.sourceAnchors = [];
    this.hdrMissingSince = null;
    this.hdrRetryAt = 0;
    this.hdrHealth = null;
    if (keepNativePolicy) {
      if (this.metalAutoRate) this.metalAutoRate.baseline = null;
    } else {
      this.metalDisplayLimit = undefined;
      this.metalAutoRate = this.metalAutoFactor = undefined;
    }
    this.prev = -1;
    this.recent = [];
    this.outputSlots = [];
    this.lastPresentDue = -Infinity;
    this.compareRing = [];
    this.lastShownSource = -1;
    this.lastPresentedFrames = null;
    this.cadence = new DuplicateCadence();
  }

  // A seek, a new source, a rate change: forget the pushed frames and the output grid. A seek in the same source
  // keeps the overlay geometry, which would otherwise reset the pipeline again on the next frame, and what native
  // Auto learned: starting over at 4x let the restart's busy pairs read as missing headroom and stepped 4K down to
  // 1440p for half a minute.
  resetPipeline(reason, hideCanvas, sameSource = false) {
    const now = performance.now();
    this.syncRemote();
    this.remote?.reset(reason, hideCanvas, sameSource);
    this.sourceGen++;
    if (!sameSource) this.nearDouble = false;
    this.resetSlots(sameSource && isNativeBackend(this.backend?.kind) && this.cfg.factor === 'auto');
    this.paintedFrames?.restart();
    this.poolDims = null;
    if (this.stream) { try { this.stream.reset(); } catch (e) { log('stream reset', e); } }
    if (this.pacer) {
      this.pacerKey = '';
      this.ensurePacer(now);
      this.pacer.reset(now);
    }
    if (hideCanvas) {
      this.overlay.hideInstant();
      this.remote?.hide();
      if (!sameSource) this.overlay.resetGeometry();
    }
    if (this.cfg.debug) log('pipeline reset:', reason);
  }

  // ---------- autotune ----------
  // it takes seconds of GPU time, so it waits for an idle player
  scheduleTune(spec) {
    clearTimeout(this.tuneTimer);
    // Firefox compiles every tuned variant again, and the GPU shows nothing for 1 to 2 s meanwhile; it gained nothing there
    if (this.backend.adapters.FIREFOX) return;
    const key = this.engineOf(spec).tuneKey(spec);
    const t0 = performance.now();
    const tick = () => {
      if (!this.backend || tuneStore.get(key) || this.tuning) return;
      if (!this.spec || this.engineOf(this.spec).tuneKey(this.spec) !== key) return;
      const idle = !this.running || !this.video || this.video.paused;
      if (idle || performance.now() - t0 > TUNE_FORCE_AFTER_MS) { this.runTune(spec, key); return; }
      this.tuneTimer = setTimeout(tick, TUNE_IDLE_POLL_MS);
    };
    this.tuneTimer = setTimeout(tick, 4000);
  }

  async runTune(spec, key) {
    this.tuning = true;
    const backend = this.backend;
    try {
      const t0 = performance.now();
      const table = await this.engineOf(spec).autotune(spec);
      if (!table) { log('autotune: no timestamp queries, default kernel routing kept'); return; }
      await tuneStore.put(key, table);
      log('autotune', key, `${(performance.now() - t0).toFixed(0)} ms`);
      // the table applies at the next stream build: when idle, now
      if (this.backend === backend && this.stream && !this.running) this.streamKey = '';
    } catch (e) {
      log('autotune skipped', e);
    } finally {
      this.tuning = false;
    }
  }

  // ---------- pool size ----------
  // Presentation-sized pools for the sharp full-resolution render; with the upscaler active and a genuinely smaller
  // source, the native pixels, so it gets real low-resolution input instead of a frame already enlarged to the canvas.
  maxDims() {
    return this.cfg.maxRes === 2160 ? [3840, 2160] : this.cfg.maxRes === 1440 ? [2560, 1440] : [1920, 1080];
  }

  wantedPoolDims() {
    const v = this.video;
    const fw = v.videoWidth, fh = v.videoHeight;
    const [maxW, maxH] = this.maxDims();
    const s = Math.min(1, maxW / fw, maxH / fh);
    const sw = Math.round(fw * s), sh = Math.round(fh * s);
    const ow = this.overlay.width, oh = this.overlay.height;
    if (this.wantsUpscale() && this.backend.f16 && Upscaler.needed(sw, sh, ow, oh)) return [sw, sh];
    if (ow && oh) {
      // Above 1920x1080 the pool is no larger than the source: a 4K pool for a 1080p video costs four times the memory
      // for a picture the canvas scales just as well.
      const k = Math.min(1, Math.max(sw / ow, sh / oh, Math.min(1920 / ow, 1080 / oh)));
      return [Math.round(ow * k), Math.round(oh * k)];
    }
    return [sw, sh];
  }

  // Dead-banded against the committed size: the canvas backing is round(rect * DPR) and player chrome, hover controls
  // or a scrollbar nudge it by a few pixels every tick, and a rebuilt stream is a visible freeze.
  poolDimsNow() {
    const dims = this.wantedPoolDims();
    if (this.engineHdrMethod && this.nativeHdrTrack) {
      const scale = Math.min(1, this.video.videoWidth / dims[0], this.video.videoHeight / dims[1]);
      const [w,h] = bridgeSize(dims[0]*scale, dims[1]*scale, this.cfg.res, 1080);
      return [Math.max(4,w-w%4), Math.max(2,h-h%2)];
    }
    if (isNativeBackend(this.backend?.kind)) {
      const hostLimit = this.nativeQualityLimit;
      const limit = this.cfg.factor === 'auto' ? this.metalAutoRate?.qualityLimit ?? hostLimit : hostLimit;
      const size = bridgeSize(...dims, Math.min(this.cfg.res, limit), hostLimit);
      return this.nativeHdrTrack || (this.backend.kind === 'winVFG' && this.backend.maxQuality > 1080 && !this.nativeJpegOnly)
        ? size.map(side => Math.max(2, side - side % 2)) : size;
    }
    if (this.backend?.kind === 'webgl2') return dims;
    const stable = this.poolDims;
    if (stable) {
      const tolW = Math.max(16, Math.round(dims[0] * 0.02)), tolH = Math.max(16, Math.round(dims[1] * 0.02));
      if (Math.abs(stable[0] - dims[0]) <= tolW && Math.abs(stable[1] - dims[1]) <= tolH) return stable;
    }
    this.poolDims = dims;
    return dims;
  }

  // ---------- presenting ----------
  pictureFrame(video) {
    const [width, height] = this.poolDimsNow();
    if (this.pictureInput?.width !== width || this.pictureInput?.height !== height) {
      this.freePictureInput();
      if (this.backend.kind === 'webgl2') {
        this.pictureInput = { width, height, stream: this.backend.openStream(this.buildSpec(width, height)) };
        return this.pictureFrame(video);
      }
      const { device, adapters } = this.backend;
      const texture = device.createTexture({ label: 'fc-picture-input', size: [width, height], format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
      this.pictureInput = { texture, width, height, source: new adapters.VideoSource(device, { inputTexture: () => texture }) };
    }
    const { texture, source, stream } = this.pictureInput;
    if (stream) {
      stream.writeImage(0, video);
      return stream.inputTexture(0);
    }
    // Capture and presentation are submitted to the same queue in order; nothing holds a picture frame for a later tick.
    source.write(0, video);
    return texture;
  }

  freePictureInput() {
    if (!this.pictureInput) return;
    this.presenter?.invalidate();
    if (this.pictureInput.stream) this.pictureInput.stream.free();
    else this.pictureInput.texture.destroy();
    this.pictureInput = null;
  }

  ensurePresenter() {
    if (this.presenter || this.remote) return;
    if (isNativeBackend(this.backend.kind)) {
      this.presenter = new NativePresenter(this.overlay.ensure());
      this.configurePresenter();
      return;
    }
    this.presenter = this.backend.kind === 'webgl2' ? new WebGLPresenter(this.backend.gl, () => this.stream ?? this.pictureInput?.stream)
      : new Presenter(this.backend.device, this.overlay.ensure(), log);
    this.configurePresenter();
  }

  configurePresenter() {
    if (!this.presenter) return;
    const mode = this.nativeMode;
    const native = ['fix', 'real'].includes(mode) && this.nativeCurve
      ? { mode, transfer: this.nativeSource, gain: this.cfg.nativeHdrGain, lut: this.nativeCurve } : null;
    this.sys.hdrOn = this.nativeHdrTrack ? this.sys.hdrOk
      : this.presenter.configure({ hdr: !!native || (this.cfg.hdr && this.sys.hdrOk && !this.rtxActive), hdrPeak: this.cfg.hdrPeak, native, sharpness: this.cfg.sharpness, pictureMode: this.cfg.pictureMode });
  }

  // Resolves false while nothing is presented yet or the canvas cannot be HDR.
  drawHdrLevels(canvas) {
    if (!this.presenter?.drawLevels || !this.sys.hdrOk) return Promise.resolve(false);
    return this.presenter.drawLevels(canvas, Profiles.HDR_PEAKS).catch(() => false);
  }

  wantsUpscale() {
    return !this.nativeHdrTrack && !this.rtxActive && (this.cfg.sr || this.cfg.pictureMode === 'detail');
  }

  ensureUpscaler() {
    if (!this.wantsUpscale() || !this.backend?.f16) return;
    if (!this.upscaler) this.upscaler = new Upscaler(this.backend.device, SR_URLS, { nudge: this.backend.nudge, log });
    this.upscaler.load().catch(e => log('SR', e));
  }

  // Half a source frame's time is the most the upscale may take. When it stops, the Pacer drops its present cost
  // with a mode change, or nothing would be generated with the cost of an upscale that no longer runs.
  upscalerTooSlow(now) {
    const up = this.upscaler;
    if (up.slowMs) return true;
    if (!up.tooSlow(this.sourceIntervalMs / this.playbackRate() / 2)) return false;
    this.pacer?.modeChange(now);
    return true;
  }

  present(texture, now, { source = -1 } = {}) {
    if (!this.presenter || !this.overlay.fitSupported) return;
    if (this.stream instanceof HdrStream) {
      if (now < this.hdrRetryAt) return;
      if (texture) this.hdrMissingSince = null;
      else if (source >= 0 && this.overlay.visible) {
        this.hdrMissingSince ??= now;
        if (now-this.hdrMissingSince >= 350) {
          this.overlay.passthrough();
          this.hdrRetryAt = now+1000;
          this.hdrMissingSince = null;
        }
      }
    }
    if (!texture) return;
    let tex = texture;
    if (this.wantsUpscale() && this.backend.f16 && this.upscaler?.ready
        && Upscaler.needed(texture.width, texture.height, this.overlay.width, this.overlay.height)
        && !this.upscalerTooSlow(now)) {
      tex = this.upscaler.process(texture, now, this.costSink) || texture;
    }
    let compare = null;
    if (this.cfg.compare) {
      if (!this.cfg.fg) {
        // generation off: the frame on screen is the source frame itself, so there is nothing to delay
        compare = texture;
      } else if (this.stream) {
        const ring = this.compareRing;
        while (ring.length > 1 && ring[1].at <= now) ring.shift();
        if (ring.length && ring[0].at <= now) compare = this.stream.inputTexture(ring[0].slot);
      }
    }
    let drawn;
    if (this.nativeHdrTrack) {
      try {
        if (this.overlay.rtxFailed) throw Error('HDR video track unavailable');
        drawn = this.overlay.reveal(tex, compare, this.hooks.splitX());
      } catch (e) {
        this.fail(t('framegen_error', {detail:e.message}), e);
        return false;
      }
    } else {
      drawn = this.presenter.present(tex, { compare, splitX: this.hooks.splitX(), width: this.overlay.width, height: this.overlay.height });
    }
    if (!drawn) return;
    if (source >= 0) {
      this.lastShownSource = source;
      if (this.stream instanceof HdrStream) this.stream.didPresentSource(texture);
    }
    this.preparing(false);
    if (!this.nativeHdrTrack) this.overlay.reveal();
    this.stats.presents++;
    const win = this.stats.fpsWin;
    win.push(now);
    while (win.length && win[0] < now - 1000) win.shift();
    return true;
  }

  // ---------- WebGL Flow in a worker ----------
  // The stand-ins in the worker follow the video, the layout and the compare line; a canvas hidden here is shown again
  // by the worker's next picture.
  syncRemote() {
    const remote = this.remote;
    if (!remote || !this.video) return;
    remote.syncVideo(this.video);
    remote.syncLayout(this.overlay);
    remote.syncSplit(this.hooks.splitX());
    if (remote.shown && !this.overlay.visible) remote.hide();
  }

  showRemote() {
    if (!this.running) return;
    if (!this.needsCanvas() || !this.overlay.fitSupported) { this.remote.hide(); return; }
    this.preparing(false);
    this.remote.shown = !!this.overlay.reveal();
  }

  takeRemoteState({ stats, spec, omitted }) {
    Object.assign(this.stats, stats);
    this.spec = spec;
    this.cadence.omitted = omitted;
  }

  sendFrame(metadata) {
    if (!this.frameWanted()) return;
    let frame;
    try { frame = new VideoFrame(this.video); } catch (e) {
      this.frameFailed(e);
      return;
    }
    this.unreadableFrames = 0;
    this.noFramesSince = null;
    // texImage2D turns the picture of a rotated video, not of its frame
    if (frame.rotation || frame.flip) {
      frame.close();
      this.leaveWorker('rotated video');
      return;
    }
    this.syncRemote();
    this.remote.sendFrame(frame, metadata);
  }

  redrawRemote() {
    if (!this.running || !this.video?.paused || !this.video.videoWidth || !this.overlay.fitSupported || !this.needsCanvas()) return;
    let frame;
    try { frame = new VideoFrame(this.video); } catch (e) {
      log('redraw skipped', e?.name || e);
      return;
    }
    this.syncRemote();
    this.remote.redraw(frame);
  }

  tickRemote(now) {
    this.syncRemote();
    if (!this.cfg.fg || now - this.hudAt <= HUD_INTERVAL_MS) return;
    this.hudAt = now;
    this.showReadouts();
  }

  // The same method goes on with the page's own thread, after a failure for the rest of this page.
  leaveWorker(reason, failed = true) {
    log('WebGL Flow leaves its worker:', reason);
    this.workerFailed ||= failed;
    const video = this.video, wasRunning = this.running || this.isPreparing;
    this.stop();
    this.releaseBackend();
    if (!wasRunning) return;
    const pending = this.start(video), epoch = this.epoch;
    pending.catch(e => { if (epoch === this.epoch) this.fail(t('framegen_error', { detail: e.message }), e); });
  }

  // ---------- lifecycle ----------
  cancelLoops() {
    this.epoch++;
    this.settling = null;
    if (this.rvfc.id !== null && this.rvfc.video) {
      try { this.rvfc.video.cancelVideoFrameCallback(this.rvfc.id); } catch { /* gone */ }
    }
    this.rvfc = { id: null, video: null };
    if (this.rafId !== null) { try { cancelAnimationFrame(this.rafId); } catch { /* gone */ } }
    this.rafId = null;
    return this.epoch;
  }

  watch(video) {
    if (this.watched === video) return;
    if (this.watched) {
      this.watched.removeEventListener('emptied', this.onSourceChange);
      this.watched.removeEventListener('seeking', this.onSourceChange);
      this.watched.removeEventListener('ratechange', this.onRateChange);
      for (const type of ['play', 'pause']) this.watched.removeEventListener(type, this.onPlayState);
    }
    this.watched = video;
    video.addEventListener('emptied', this.onSourceChange);
    video.addEventListener('seeking', this.onSourceChange);
    video.addEventListener('ratechange', this.onRateChange);
    for (const type of ['play', 'pause']) video.addEventListener(type, this.onPlayState);
  }

  wantsGpuBusy() {
    return GPU_BUSY_SUPPORTED && this.cfg.gpuBusy && this.cfg.fg && this.running && !!(this.stream || this.remote) && !!this.video && !this.video.paused && !document.hidden;
  }

  holdGpu() {
    this.backend?.nudge?.hold?.(this.slowPresent && this.running && !!this.video && !this.video.paused);
  }

  // Not every Firefox shows the canvas straight from the GPU (software compositing, a preference): there the page stops
  // again and again while frames go up. Spaced presents and a polled GPU keep it going.
  notePresentStalls(now) {
    const gap = now - this.lastTickAt;
    this.lastTickAt = now;
    if (this.slowPresent) {
      if (now < this.slowPresentUntil) return;
      // one bad stretch (a compile, a busy page) must not keep a browser that shows the canvas directly at spaced presents
      this.slowPresent = false;
      this.tickStalls = [];
      log('presents are no longer spaced');
      this.holdGpu();
      if (this.pacer) this.ensurePacer(now);
      return;
    }
    if (!this.backend?.adapters?.FIREFOX || !this.overlay.visible || this.video.paused) return;
    if (gap < 45 || gap > 400) return;
    const stalls = this.tickStalls;
    stalls.push(now);
    while (stalls[0] < now - PRESENT_STALL_WINDOW_MS) stalls.shift();
    if (stalls.length < PRESENT_STALLS) return;
    this.slowPresent = true;
    this.slowPresentWait = Math.min(2 * (this.slowPresentWait || SLOW_PRESENT_RETRY_MS / 2), SLOW_PRESENT_RETRY_MAX_MS);
    this.slowPresentUntil = now + this.slowPresentWait;
    log('the browser stalls on canvas presents: spacing them');
    this.holdGpu();
    if (this.pacer) this.ensurePacer(now);
  }

  // A 10-bit reference that is skipped or arrives after the presentation delay leaves its frame without a picture.
  // An overloaded GPU misses about half of them and a lower rate recovers; 4K HDR on an integrated GPU misses all
  // of them at any rate, so the encoder load buys nothing and the original plays.
  checkHdrReferences(now) {
    const stream = this.stream, stats = stream.referenceStats, {written, ready, missed} = stats, health = this.hdrHealth;
    stats.deadlineMs = Math.max(HDR_DELAY_MS, this.pacer?.delayMs() ?? 0);
    if (!ready) return false;
    if (health?.stream !== stream) {
      this.hdrHealth = {stream, since:now, written, missed, failing:0};
      return false;
    }
    if (now-health.since < HDR_HEALTH_WINDOW_MS) return false;
    const count = written-health.written, failing = count >= 20 && missed-health.missed > count*HDR_GIVE_UP_SHARE;
    this.hdrHealth = {stream, since:now, written, missed, failing:failing ? health.failing+1 : 0};
    if (this.hdrHealth.failing < HDR_GIVE_UP_WINDOWS) return false;
    const epoch = this.epoch;
    queueMicrotask(() => { if (this.running && epoch === this.epoch) this.showSlowHdr(); });
    return true;
  }

  showSlowHdr() {
    log('HDR references cannot keep up', this.stream?.report?.());
    this.stop();
    this.hooks.onOriginalHdr?.();
    this.notices.advise(t('hdr_too_slow'), 6000);
  }

  showOriginalHdr() {
    if (this.nativeHdrTrack) return false;
    const unavailable = ['fix', 'real'].includes(this.nativeMode) && this.nativeCalibrationFailed;
    if (this.nativeMode !== 'original' && !unavailable && !(this.nativeSource && this.backend?.kind === 'videoToolbox')) return false;
    this.stop();
    this.hooks.onOriginalHdr?.();
    this.notices.advise(t('original_hdr'), 4000);
    return true;
  }

  updateNativeHdr() {
    if (!this.detectsHdr || !this.video) return;
    if (this.nativeSource === undefined) this.nativeSource = sourceTransfer(this.video);
    if (this.engineHdrMethod && this.cfg.nativeHdr === 'real') { this.nativeCalibrationFailed = !this.nativeHdrTrack; return; }
    if (this.backend?.kind === 'webgl2' || isNativeBackend(this.backend?.kind)) { this.nativeCalibrationFailed = !!this.nativeSource; return; }
    if (!['fix', 'real'].includes(this.nativeMode) || this.hdrRequest === this.nativeSource) return;
    const transfer = this.nativeSource, video = this.video, epoch = this.epoch;
    this.hdrRequest = transfer;
    calibratedCurve(this.backend.device, transfer, log).then(lut => {
      if (epoch !== this.epoch || video !== this.video || transfer !== this.nativeSource) return;
      this.nativeCurve = lut;
      this.nativeCalibrationFailed = !lut;
      if (this.showOriginalHdr()) return;
      this.configurePresenter();
      this.layoutOverlay(null);
      if (this.running) this.redrawPaused();
    });
  }

  async start(video) {
    if (this.running && this.video === video) return;
    this.running = false;
    const epoch = this.cancelLoops();
    this.preparing(true);
    if (video.mediaKeys && !(await framesReadable(video))) {
      if (epoch === this.epoch) this.preparing(false);
      throw Object.assign(new Error(t('protected_video')), { notice: true });
    }
    if (epoch !== this.epoch) return;
    if (this.video !== video) {
      this.nearDouble = false;
      this.slowSource = false;
      this.sourceRun = 0;
      this.paintedFrames = PaintedFrames.supported(video) ? new PaintedFrames(video) : null;
      this.countGivenUp = false;
      this.countRetryMs = COUNT_RETRY_MS;
    }
    this.paintedFrames?.restart();
    this.video = video;
    this.watch(video);
    await this.ensureBackend();
    if (epoch !== this.epoch || this.video !== video) {
      if (isNativeBackend(this.backend?.kind) && !this.running && !this.isPreparing) this.releaseBackend();
      return;
    }
    const backend = this.backend;
    this.overlay.ensure();
    this.nativeSource = undefined;
    this.nativeCurve = null;
    this.nativeCalibrationFailed = false;
    this.hdrRequest = null;
    this.updateNativeHdr();
    if (this.showOriginalHdr()) return;
    if (this.remote && this.nativeHdrTrack) {
      this.releaseBackend();
      return this.start(video);
    }
    if (this.presenter) this.configurePresenter();
    this.ensurePresenter();
    this.overlay.show();
    this.resetSlots();
    this.poolDims = null;
    this.overlay.resetGeometry();
    this.layoutOverlay(null);
    this.stats = this.freshStats();
    if (!this.cfg.fg) this.releaseInterpolation();

    if (this.needsCanvas() && video.videoWidth && video.videoHeight && this.overlay.fitSupported) {
      const fg = this.cfg.fg;
      await Promise.all([this.presenter?.ready, fg ? this.prepareInterpolation(backend) : null,
        this.needsHdrEngine ? this.prepareHdr(backend) : null]);
      if (epoch !== this.epoch || this.video !== video) return;
      if (fg && this.cfg.fg && !this.remote) {
        this.freePictureInput();
        this.ensurePacer();
        this.ensureStream(...this.poolDimsNow());
      }
      // a cross-origin video fails on its first read: find out (and reload it with CORS) before anything is shown
      try {
        this.probe(video);
      } catch (e) {
        if (isCorsError(e)) {
          this.notices.showCritical(t('cors_reload'));
          await makeReadable(video, log);
          if (epoch !== this.epoch || this.video !== video) return;
          try { this.probe(video); } catch (e2) { log('probe skipped', e2.name || e2); }
        } else if (e?.name === 'OperationError' || e?.name === 'InvalidStateError') {
          log('probe skipped (no decoded frame yet)');
        } else throw e;
      }
      if (epoch !== this.epoch || this.video !== video) return;
      if (!(await this.settleStream(backend, epoch, video))) return;
    }
    this.ensureUpscaler();
    this.running = true;
    if (this.remote) {
      this.syncRemote();
      this.remote.start(this.cfg);
    }
    this.noFramesSince = null;
    this.tickStalls = [];
    this.holdGpu();
    this.pacer?.reset(performance.now());
    // the first seconds stall while the browser prepares pipelines: not a GPU limit
    this.pacer?.modeChange(performance.now());
    if (!this.needsCanvas()) { this.overlay.passthrough(); this.preparing(false); }
    if (!this.isPreparing) this.notices.setHud('', this.cfg.showFps);
    if (this.sys.integrated) {
      this.notices.advise(t('integrated_advice', { gpu: this.sys.gpu || t('unknown_gpu') }), 14000);
    }
    this.hooks.onStateChange(true);
    this.armVideoFrames(epoch);
    this.armTicks(epoch);
    if (!this.cfg.fg && video.paused) this.redrawPaused();
  }

  // Reads the current frame into a slot without presenting it: the canvas stays transparent over the playing video until
  // the Pacer's first present, so the kernels' first-use compilation (the warm-up) never shows as a frozen frame.
  probe(video) {
    if (!this.needsCanvas()) return;
    if (this.remote) { new VideoFrame(video).close(); return; }
    if (!this.cfg.fg) { this.pictureFrame(video); return; }
    if (!this.stream) return;
    const slot = this.stream.nextInput([]);
    if (slot < 0) return;
    if (this.source.probe) this.source.probe(slot, video);
    else this.source.write(slot, video)?.catch(e => log('probe skipped', e?.name || e));
  }

  preparing(on) {
    if (this.isPreparing === on) return;
    this.isPreparing = on;
    this.notices.setHud(on ? t('starting') : '', on || (this.running && this.cfg.showFps));
    this.hooks.onPreparing?.(on);
  }

  stop() {
    const wasRunning = this.running;
    this.preparing(false);
    // kernels compiled while running (the classifier, the cadence composite, a tuned conv variant) join the list
    if (this.stream) this.backend?.rememberKernels?.();
    this.running = false;
    this.holdGpu();
    this.gpuBusy?.free();
    this.playbackLog?.stop();
    this.cancelLoops();
    this.busyEpoch = null;
    if (this.remote) {
      this.remote.stop();
      this.spec = null;
    }
    this.releaseInterpolation();
    this.freePictureInput();
    if (isNativeBackend(this.backend?.kind)) this.releaseBackend();
    this.overlay.fadeOut(() => !this.running);
    this.notices.hideAll();
    this.subtitles.sync({ active: false, video: this.video, canvas: this.overlay.canvas, canvasVisible: false });
    if (wasRunning) this.hooks.onStateChange(false);
  }

  armVideoFrames(epoch) {
    const video = this.video;
    if (!this.running || epoch !== this.epoch || !video) return;
    const id = video.requestVideoFrameCallback((now, metadata) => {
      if (this.rvfc.id === id) this.rvfc = { id: null, video: null };
      if (!this.running || epoch !== this.epoch || this.video !== video) return;
      this.onVideoFrame(metadata, epoch);
    });
    this.rvfc = { id, video };
  }

  armTicks(epoch) {
    if (!this.running || epoch !== this.epoch) return;
    const id = requestAnimationFrame(now => {
      if (this.rafId === id) this.rafId = null;
      if (!this.running || epoch !== this.epoch) return;
      this.onTick(now, epoch);
    });
    this.rafId = id;
  }

  // ---------- source frames ----------
  onVideoFrame(metadata, epoch) {
    this.armVideoFrames(epoch);
    return this.takeVideoFrame(metadata, epoch);
  }

  // A frame that arrives while the last one still waits on the GPU is taken as soon as that one finishes; a newer frame
  // replaces it. In Huawei Browser the thumbnail fence waits behind the previous pair, 25 ms and at times over 33, and
  // dropping the frame that arrived meanwhile lost up to 9 of 30 source frames a second.
  takeWaitingFrame() {
    const frame = this.waitingFrame;
    this.waitingFrame = null;
    if (frame && this.busyEpoch === null && this.running && frame.epoch === this.epoch) {
      this.takeVideoFrame(frame.metadata, frame.epoch);
    }
  }

  async takeVideoFrame(metadata, epoch) {
    if (this.nativeSource === undefined && this.detectsHdr) {
      this.updateNativeHdr();
      if (this.showOriginalHdr()) return;
      if (this.nativeSource) { this.configurePresenter(); this.layoutOverlay(null); }
    }
    if (this.remote) {
      if (this.nativeHdrTrack) this.leaveWorker('HDR track', false);
      else this.sendFrame(metadata);
      return;
    }
    if (this.countGivenUp && !this.paintedFrames && performance.now() >= this.countRetryAt) {
      this.paintedFrames = new PaintedFrames(this.video);
      this.countGivenUp = false;
      log('painted frame count tried again');
      this.resetPipeline('frame count', false);
    }
    if (this.paintedFrames) return this.onFrameTime(metadata);
    if (this.frameWanted()) return this.takeFrame(epoch, at => this.callbackTiming(metadata, at));
    if (this.busyEpoch !== null) this.waitingFrame = { metadata, epoch };
  }

  onFrameTime(metadata) {
    const frames = this.paintedFrames;
    frames.anchor(Number(metadata?.mediaTime) * 1000, Number(metadata?.presentedFrames));
    if (frames.usable) return;
    this.paintedFrames = null;
    this.countGivenUp = true;
    this.countRetryAt = performance.now() + this.countRetryMs;
    this.countRetryMs = Math.min(this.countRetryMs * 2, COUNT_RETRY_MAX_MS);
    log('painted frame count does not follow the video, frames from the callbacks');
    this.resetPipeline('frame count', false);
  }

  frameWanted() {
    const video = this.video;
    if (video.videoWidth !== this.overlay.sourceWidth || video.videoHeight !== this.overlay.sourceHeight) this.layoutOverlay(null);
    if (!this.overlay.fitSupported) return false;
    if (!this.needsCanvas()) { this.overlay.passthrough(); return false; }
    return this.busyEpoch === null;
  }

  callbackTiming(metadata, now) {
    const pts = Number.isFinite(metadata?.mediaTime) ? metadata.mediaTime * 1000 : now * this.playbackRate();
    const presented = Number(metadata?.presentedFrames);
    let skipped = 0;
    if (Number.isFinite(presented)) {
      if (this.lastPresentedFrames !== null && presented - this.lastPresentedFrames > 1) skipped = presented - this.lastPresentedFrames - 1;
      this.lastPresentedFrames = presented;
    }
    return { pts, skipped };
  }

  async takeFrame(epoch, timing) {
    const video = this.video;
    this.busyEpoch = epoch;
    let stream;
    try {
      const now = performance.now();
      const { pts, skipped: missed } = timing(now);
      const taken = this.stats.sourceWin;
      taken.push({ at: now, skipped: missed });
      while (taken[0].at < now - 1000) taken.shift();
      if (!video.videoWidth || !video.videoHeight) return;
      if (this.cfg.fg && !this.interpolationReady && !this.kernelsReady) {
        this.prepareInterpolation(this.backend).catch(e => {
          if (this.running && this.cfg.fg && epoch === this.epoch) this.fail(t('framegen_error', { detail: e?.message || e }), e);
        });
      }
      if (!this.cfg.fg || !this.interpolationReady) {
        this.present(this.pictureFrame(video), now);
        this.unreadableFrames = 0;
        this.noFramesSince = null;
        this.stats.factor = 1;
        return;
      }
      // HDR found while playing: the original stays on screen until its engine is there
      if (this.needsHdrEngine) {
        await this.prepareHdr();
        return;
      }
      if (!this.pacer) {
        this.freePictureInput();
        this.ensurePacer();
        this.pacer.modeChange(performance.now());
      }
      const [w, h] = this.poolDimsNow();
      if (this.ensureStream(w, h) && !isFlowMethod(this.spec.fgMethod)) {
        const settling = this.settleStream(this.backend, epoch, video)
          .catch(e => log('warm-up skipped', e))
          .finally(() => {
            if (this.settling !== settling) return;
            this.settling = null;
            if (this.stream) this.freePictureInput();
            this.pacer?.reset(performance.now());
          });
        this.settling = settling;
      }
      // the stream is timed before frames go in: until then the source frames show as they are
      if (this.settling) {
        if (!this.nativeHdrTrack) this.present(this.pictureFrame(video), now);
        this.stats.factor = 1;
        return;
      }
      stream = this.stream;
      const cadence = this.cadence;
      cadence.advance(pts, missed);

      const slot = stream.nextInput(this.inUse());
      if (slot < 0) {
        if (stream.report().inputs < MAX_INPUTS) { stream.addInput(); this.presenter?.invalidate(); }
        this.stats.inputExhausted++;
        cadence.missing++;
        cadence.resetPattern();
        return;
      }
      const written = this.source.write(slot, video, this.backend.kind === 'winVFG' && this.nativeFactor() === 8);
      // a seek while the planes are copied resets the pipeline: the frame from before it would reach the new Pacer
      // with an older time, and in Haitai a looping AV1 video stopped generating at its first loop
      if (written && stream instanceof WebGLFlowStream) {
        await written;
        if (!this.running || epoch !== this.epoch || stream !== this.stream || cadence !== this.cadence) return;
      }
      if (stream instanceof HdrStream) this.checkHdrReferences(now);
      // the first frame after a start goes up at once and holds for the presentation delay: appearing with the Pacer's
      // first frame would step the picture back by that delay
      if (!this.overlay.visible) this.present(stream.inputTexture(slot), now, { source: slot });
      let kind = 'motion', motion;
      const gen = this.sourceGen;
      if (this.prev >= 0) {
        const c = await this.engineOf(this.spec).nudge.wrap(stream.classify(this.prev, slot, pts - cadence.offsetMs));
        if (!this.running || epoch !== this.epoch || stream !== this.stream || gen !== this.sourceGen || cadence !== this.cadence) return;
        if (this.cfg.duplicateFrames === 'auto' && cadence.omitDuplicate(c)) {
          if (slot !== this.lastShownSource) stream.discardSource?.(slot);
          return;
        }
        kind = c.kind;
        motion = c.motion;
        if (this.spec.filterDuplicates && this.heldFrames() && !c.busy) {
          const held = kind !== 'cut' && cadence.repeated && c.mean < HELD_FRAMES.mean && c.max < HELD_FRAMES.max;
          if (held) kind = 'hold';
          else if (cadence.lastKeptHold && !this.spec.video) kind = 'cut';
          cadence.lastKeptHold = held;
        } else cadence.lastKeptHold = false;
      }
      const skipped = cadence.missing;
      cadence.missing = 0;
      const sourcePts = pts - cadence.offsetMs;
      if (cadence.keptPts != null && sourcePts > cadence.keptPts) {
        const d = (sourcePts - cadence.keptPts) / (skipped + 1);
        if (d > 1 && d < 500) this.sourceIntervalMs = this.sourceIntervalMs * 0.9 + d * 0.1;
      }
      cadence.keptPts = sourcePts;
      this.noteSourceInterval(sourcePts);
      const t = performance.now();
      // media time as it is: the Pacer applies the playback rate, and dividing here too would count it twice
      if (stream.preparePair && this.stats.factor >= 2 && this.prev >= 0 && kind === 'motion' && !skipped) {
        let factor = 2;
        while (factor < this.nativeFactor() && factor < this.stats.factor) factor *= 2;
        stream.preparePair(this.prev, slot, this.sourceIntervalMs / 1000, factor);
      }
      const flush = this.pacer.sourceFrame(t, { id: slot, ptsMs: sourcePts, kind, motion, skipped });
      this.recordSourceAnchor(slot, sourcePts);
      this.generate(t, flush);
      if (this.spec.fgMethod === 'flow') stream.continuous = kind === 'motion' && !skipped;
      stream.setPairSlices?.(this.pacer.pairSlices());
      const p = this.costs.push(stream, slot, sourcePts);
      if (p.statsPending) await this.engineOf(this.spec).nudge.wrap(stream.stats());
      if (epoch !== this.epoch || stream !== this.stream || gen !== this.sourceGen || cadence !== this.cadence) return;
      this.prev = slot;
      const history = Math.max(3, Math.ceil(this.pacer.delayMs() / Math.max(1, this.sourceIntervalMs / this.playbackRate())) + 3);
      this.recent.push(slot);
      this.unreadableFrames = 0;
      this.noFramesSince = null;
      while (this.recent.length > history) this.recent.shift();
      if (this.cfg.compare) {
        this.compareRing.push({ slot, at: t + this.pacer.delayMs() });
        while (this.compareRing.length > history) this.compareRing.shift();
      }
    } catch (e) {
      if (epoch !== this.epoch || (stream && stream !== this.stream) || e?.name === 'AbortError') return;
      this.frameFailed(e);
    } finally {
      if (this.busyEpoch === epoch) this.busyEpoch = null;
      this.takeWaitingFrame();
    }
  }

  // InvalidStateError is VideoFrame's word for a video without a frame, OperationError WebGPU's.
  frameFailed(e) {
    const video = this.video;
    if (e?.name === 'OperationError' || (this.remote && e?.name === 'InvalidStateError')) {
      const now = performance.now();
      this.noFramesSince ??= now;
      if (!video.paused && now - this.noFramesSince > NO_FRAMES_MS) this.fail(t(video.mediaKeys ? 'protected_video' : 'no_frames'), e);
      else log('frame skipped (decoder gap)');
    } else if (isCorsError(e) && ++this.unreadableFrames < UNREADABLE_FRAMES) {
      // Firefox refuses the frames of a seek with SecurityError; a cross-origin video never gives one
      if (this.unreadableFrames === 1) log('frame skipped (unreadable)', e?.name || e);
    } else if (isCorsError(e)) {
      this.fail(t('cors_unreadable'), e);
    } else {
      this.fail(t('framegen_error', { detail: e?.message || e }), e);
    }
  }

  inUse() {
    const used = this.recent.slice();
    for (const c of this.compareRing) used.push(c.slot);
    if (this.lastShownSource >= 0) used.push(this.lastShownSource);
    return used;
  }

  fail(message, error) {
    log(message, error);
    this.stop();
    this.notices.showCritical(message);
  }

  // ---------- generated frames ----------
  recordSourceAnchor(slot, pts) {
    if (this.spec.fgMethod !== 'flyhigh' || (this.cfg.factor !== 'hz' && this.cfg.factor !== 'target')) {
      this.sourceAnchors.length = 0;
      return;
    }
    const previous = this.prev, span = pts - this.sourceAnchors[previous]?.pts;
    this.sourceAnchors[slot] = {pts, previous, span, windowMs:anchorWindowMs(this.report(), span, this.playbackRate())};
  }

  acquireOutput(now, request) {
    const slots = this.outputSlots;
    const count = this.stream.report().outputs;
    while (slots.length < count) slots.push({ token: null, freeAt: 0 });
    let slot = slots.findIndex(output => output.freeAt <= now);
    if (slot < 0) {
      const limit = this.backend?.kind === 'winVFG' && this.nativeFactor() === 8 ? 32 : MAX_OUTPUTS;
      if (count >= limit) return -1;
      slot = this.stream.addOutput();
      slots[slot] = { token: null, freeAt: 0 };
      this.presenter?.invalidate();
    }
    slots[slot].token = null;
    slots[slot].freeAt = Math.max(now, request.due_ms) + OUTPUT_HOLD_MS;
    // Retimed frames can enter the presentation queue with a different deadline.
    slots[slot].due = request.retime ? Infinity : request.due_ms;
    return slot;
  }

  generate(now, requests) {
    if (!requests || !requests.length) return;
    if (this.sourceAnchors.length) {
      requests = requests.filter(r => {
        const pair = this.sourceAnchors[r.current], t = r.t;
        if (!pair?.windowMs || pair.previous !== r.previous || r.probe || r.retime || !(t >= 0 && t <= 1)) return true;
        const distance = Math.min(t, 1 - t) * pair.span;
        if (distance > pair.windowMs || (distance === pair.windowMs && t < 0.5)) return true;
        this.pacer.skipped(r.id);
        return false;
      });
      if (!requests.length) return;
    }
    if (this.stream instanceof HdrStream || isNativeBackend(this.backend?.kind)) {
      for (const request of requests) this.generateNative(now, request);
      return;
    }
    if (this.stream?.generate4x && requests.length === 3 && requests.every((r, i) =>
      !r.probe && r.t === (i+1)/4 && r.previous === this.stream.previous && r.current === this.stream.latest)) {
      const slots = requests.map(r => this.acquireOutput(now, r));
      if (slots.every(slot => slot >= 0) && this.stream.generate4x(slots)) {
        requests.forEach((r, i) => {
          this.outputSlots[slots[i]].token = r.id >>> 0;
          this.pacer.generated(now, r.id, r.id >>> 0);
        });
        return;
      }
      for (const slot of slots) if (slot >= 0) this.outputSlots[slot].freeAt = 0;
    }
    for (const r of requests) {
      const out = this.acquireOutput(now, r);
      if (out < 0) {
        this.pacer.skipped(r.id);
        continue;
      }
      let written = false;
      try { written = this.costs.generate(this.stream, r, out); } catch (e) { log('generate', e); }
      const slot = this.outputSlots[out];
      if (written) {
        // The Pacer's output ID is an opaque u32. A late tick must name the frame, even after the texture is recycled.
        slot.token = r.id >>> 0;
        this.pacer.generated(now, r.id, slot.token);
      } else {
        slot.freeAt = 0;
        this.pacer.skipped(r.id);
      }
    }
  }

  async generateNative(now, request) {
    const stream = this.stream, pacer = this.pacer, slots = this.outputSlots;
    const factor = this.nativeFactor(), phase = request.t * factor;
    if (request.retime || (this.stream instanceof HdrStream ? !(request.t > 0 && request.t < 1) : !(Number.isInteger(phase) && phase > 0 && phase < factor))) { pacer.skipped(request.id); return; }
    const out = this.acquireOutput(now, request);
    if (out < 0) { pacer.skipped(request.id); return; }
    const slot = slots[out];
    slot.freeAt = Infinity;
    try {
      const written = await stream.midpoint(request, out);
      if (slots !== this.outputSlots || stream !== this.stream || pacer !== this.pacer) return;
      if (written && request.due_ms >= this.lastPresentDue) {
        slot.token = request.id >>> 0;
        slot.freeAt = Math.max(performance.now(), request.due_ms) + OUTPUT_HOLD_MS;
        pacer.generated(performance.now(), request.id, slot.token);
      } else { slot.freeAt = 0; pacer.skipped(request.id); }
    } catch (error) {
      if (slots === this.outputSlots && stream === this.stream) this.fail(t('framegen_error', {detail:error.message}), error);
    }
  }

  // ---------- display ticks ----------
  onTick(now, epoch) {
    try { this.tickBody(now); } catch (e) { log('tick', e); }
    finally { this.armTicks(epoch); }
  }

  tickBody(now) {
    const video = this.video;
    if (video && !video.isConnected) { this.stop(); this.hooks.onVideoGone(); return; }
    this.gpuBusy?.poke();
    this.notePresentStalls(now);
    if (now >= this.nextUiAt) {
      this.nextUiAt = now + UI_INTERVAL_MS;
      const rect = video.getBoundingClientRect();
      this.lastRect = rect;
      this.layoutOverlay(rect);
      this.hooks.onUiTick(now, rect);
    }
    if (!this.needsCanvas()) { this.overlay.passthrough(); return; }
    if (this.remote) { this.tickRemote(now); return; }
    const frames = this.paintedFrames;
    if (frames && frames.pending() && this.frameWanted()) this.takeFrame(this.epoch, at => frames.take(at, this.playbackRate()));
    if (!this.cfg.fg || !this.stream || !this.pacer) return;
    const tick = this.pacer.tick(now);
    if (tick.present) {
      const f = tick.present.frame;
      if ('output' in f) {
        const slot = this.outputSlots.findIndex(output => output.token === f.output);
        if (slot >= 0) {
          if (this.present(this.stream.outputTexture(slot), now)) this.stream.didPresentOutput?.(slot);
          this.outputSlots[slot].token = null;
          this.outputSlots[slot].freeAt = 0;
          this.stream.releaseOutput?.(slot);
        } else if (this.lastShownSource >= 0) {
          this.present(this.stream.inputTexture(this.lastShownSource), now, { source: this.lastShownSource });
        } else {
          this.overlay.passthrough();
        }
      } else {
        const drawn = this.present(this.stream.inputTexture(f.source), now, { source: f.source });
        if (drawn && !this.cfg.compare) this.stream.releasePresentedSources?.(f.source);
      }
      // The Pacer consumes entries in deadline order. Older mids cannot be presented after this tick.
      if (this.nativeHdrTrack || this.backend?.kind === 'webgl2' || isNativeBackend(this.backend?.kind)) {
        this.lastPresentDue = tick.present.due_ms;
        for (const [index, slot] of this.outputSlots.entries()) {
          if (slot.token !== null && slot.due < tick.present.due_ms) {
            slot.token = null;
            slot.freeAt = 0;
            this.stream.releaseOutput?.(index);
          }
        }
      }
    }
    if (tick.dropped) {
      this.stats.drops += tick.dropped;
      for (let i = 0; i < tick.dropped; i++) this.stats.dropWin.push(now);
    }
    while (this.stats.dropWin.length && this.stats.dropWin[0] < now - 2000) this.stats.dropWin.shift();
    this.stats.factor = tick.factor;
    let requests = tick.generate;
    // the next slice of a pair goes behind this tick's present; the pair's in-betweens wait for its last one
    if (this.stream.slicesLeft?.() > 0 && this.stream.slice() === 0) requests = requests.concat(this.pacer.pairReady(now));
    this.generate(now, requests);
    if (now - this.hudAt > HUD_INTERVAL_MS) {
      this.hudAt = now;
      if (isNativeBackend(this.backend?.kind)) this.updateNativeRate(now);
      if (!this.nearDouble && nearlyDoublesSource(this.report())) {
        this.nearDouble = true;
        this.ensurePacer(now);
      }
      this.showReadouts();
    }
  }

  showReadouts() {
    // showFps is the switch for the plate itself; Debug only picks the verbose text
    if (!this.isPreparing) this.notices.setHud(this.hudText(), this.cfg.showFps);
    if (this.cfg.playbackLog && !this.video?.paused) this.playbackLog?.sample(this.logEntry());
    this.hooks.onStatus();
  }

  layoutOverlay(rect) {
    const [maxWidth, maxHeight] = this.maxDims();
    const changed = this.overlay.position(this.video, rect, { needsCanvas: this.needsCanvas(), debug: this.cfg.debug, maxWidth, maxHeight,
      macHdr: this.sys.hdrOn && this.cfg.macHdrFix, rtx: this.rtxActive, unblock: this.cfg.rtxUnblock, hdrTrack:this.nativeHdrTrack });
    if (changed && this.running) this.resetPipeline('canvas geometry', false);
    this.syncRemote();
    this.subtitles.sync({ active: this.cfg.subtitleOverlay && this.running && this.needsCanvas() && !!this.video,
      video: this.video, canvas: this.overlay.view || this.overlay.canvas, canvasVisible: this.overlay.fitSupported && this.overlay.visible });
  }

  // ---------- settings ----------
  applySettings(changed) {
    if (changed.has('factor') || changed.has('res')) this.metalAutoRate = this.metalAutoFactor = undefined;
    const has = keys => keys.some(k => changed.has(k));
    const restartHdr = !!this.nativeSource && (changed.has('fgMethod') || changed.has('nativeHdr') || changed.has('fg')) &&
      (this.stream instanceof HdrStream || this.engineHdrMethod);
    const switchBackend = (changed.has('fgMethod') || changed.has('fg')) &&
      (this.backend ? (this.backend.kind || 'engine') : this.loadingKind) !== this.requestedBackend;
    if (!this.choosingMethod && (switchBackend || restartHdr) && (this.running || this.isPreparing)) {
      const video = this.video;
      this.stop();
      this.overlay.hideInstant();
      const pending = this.start(video);
      const epoch = this.epoch;
      pending.catch(e => { if (epoch === this.epoch) this.fail(t('framegen_error', {detail:e.message}), e); });
      return;
    }
    if (this.remote) {
      this.remote.settings(this.cfg, changed);
      if (changed.has('fg')) {
        this.remote.state = this.spec = null;
        this.stats = this.freshStats();
      }
    }
    if (changed.has('fg') && !this.cfg.fg) this.releaseInterpolation();
    if (has(STREAM_KEYS)) {
      this.streamKey = '';
      this.poolDims = null;
    }
    if (has(PACER_KEYS) && this.pacer && this.backend) {
      this.pacerKey = '';
      this.ensurePacer();
      this.pacer.reset(performance.now());
    }
    if (changed.has('nativeHdr') && this.running) {
      this.updateNativeHdr();
      if (this.showOriginalHdr()) return;
    }
    if (has(PRESENT_KEYS)) this.configurePresenter();
    if (changed.has('sr') || changed.has('rtxVideo') || changed.has('nativeHdr') || changed.has('pictureMode')) this.ensureUpscaler();
    if (has(MODE_KEYS) && this.running) {
      if (this.pacer) this.pacer.reset(performance.now());
      if (!this.needsCanvas()) {
        this.freePictureInput();
        this.overlay.passthrough();
      }
      this.layoutOverlay(null);
    }
    if (!this.cfg.compare) this.compareRing = [];
    if (changed.has('gpuBusy') && !this.cfg.gpuBusy) this.gpuBusy?.free();
    if (changed.has('playbackLog') && !this.cfg.playbackLog) this.playbackLog?.stop();
    if (changed.has('debug')) this.syncRecording();
    if (changed.has('showFps') || changed.has('debug')) this.notices.hudVisible(this.running && this.cfg.showFps);
    if (changed.has('showWarnings') && !this.cfg.showWarnings) this.notices.hideWarnings();
    if (changed.has('showWatermark') && !this.cfg.showWatermark) this.notices.watermark.style.display = 'none';
    if (this.running && (changed.has('subtitleOverlay') || changed.has('maxRes'))) this.layoutOverlay(null);
    if (has(MODE_KEYS) || changed.has('maxRes') || changed.has('hdrPeak')) this.redrawPaused();
  }

  // A paused video delivers no frames, so a new look would not show until playback resumed.
  redrawPaused() {
    if (this.remote) { this.redrawRemote(); return; }
    const epoch = this.epoch, presenter = this.presenter;
    return presenter?.ready?.then(() => {
      if (!this.running || epoch !== this.epoch || presenter !== this.presenter) return;
      if (!this.video?.paused || !this.video.videoWidth || !this.video.videoHeight || !this.overlay.fitSupported || !this.needsCanvas()) return;
      if (!this.cfg.fg) { this.present(this.pictureFrame(this.video), performance.now()); return; }
      if (!this.stream || !this.source || this.settling) return;
      const slot = this.stream.nextInput(this.inUse());
      if (slot < 0) return;
      if (this.nativeHdrTrack) {
        if (this.stream instanceof HdrStream) {
          const stream = this.stream;
          return stream.write(slot, this.video)?.then(() => {
            if (epoch === this.epoch && this.stream === stream && this.video?.paused) {
              this.present(stream.inputTexture(slot), performance.now(), {source:slot});
            }
          });
        }
        const frame = new VideoFrame(this.video);
        try { this.present(frame, performance.now()); } finally { frame.close(); }
        return;
      }
      const stream = this.stream, written = this.source.write(slot, this.video);
      if (written) {
        return written.then(() => {
          if (epoch === this.epoch && this.stream === stream && this.video?.paused) this.present(stream.inputTexture(slot), performance.now(), { source: slot });
        });
      }
      this.present(stream.inputTexture(slot), performance.now(), { source: slot });
    }).catch(e => {
      if (epoch === this.epoch && this.running && e?.name !== 'OperationError') this.fail(t('redraw_failed'), e);
    });
  }

  onFullscreenChange() {
    if (this.pacer) this.pacer.modeChange(performance.now());
    this.remote?.modeChange();
    this.poolDims = null;
    this.nextUiAt = 0;
  }

  // ---------- device loss ----------
  releaseBackend() {
    const backend = this.backend;
    this.releaseInterpolation();
    this.freePictureInput();
    this.presenter?.destroy();
    this.upscaler?.destroy();
    this.backend = this.presenter = this.upscaler = this.kernelsReady = null;
    this.interpolationReady = false;
    this.sys.hdrOn = false;
    this.blocked = null;
    this.overlay.closeOutput();
    this.overlay.dropCanvas();
    backend?.free();
  }

  async onDeviceLost(backend, info) {
    if (this.backend !== backend) return;
    log('device lost', info?.reason || 'unknown', info?.message || '');
    const video = this.video, wasRunning = this.running;
    this.running = false;
    backend.nudge?.hold?.(false);
    this.cancelLoops();
    clearTimeout(this.tuneTimer);
    this.freePictureInput();
    this.freeStream();
    try { this.presenter?.destroy(); } catch { /* gone */ }
    try { this.upscaler?.destroy(); } catch { /* gone */ }
    try { backend.free(); } catch { /* gone */ }
    this.presenter = null;
    this.upscaler = null;
    this.pacer = null;
    this.pacerKey = '';
    this.recording = false;
    this.backend = null;
    this.kernelsReady = null;
    this.interpolationReady = false;
    this.overlay.hideInstant();
    this.overlay.closeOutput();
    if (backend.kind === 'webgl2') {
      this.overlay.dropCanvas();
      this.busyEpoch = null;
    }
    if (!wasRunning || !video?.isConnected || this.recovering) { this.hooks.onStateChange(false); return; }
    this.recovering = true;
    this.notices.showCritical(t('gpu_recovering'));
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await this.ensureBackend();
          await this.start(video);
          if (this.running) { this.notices.advise(t('gpu_restored'), 3500); return; }
        } catch (e) {
          log('recovery attempt failed', e);
        }
      }
      this.notices.showCritical(t('gpu_recovery_failed'));
      this.hooks.onStateChange(false);
    } finally {
      this.recovering = false;
    }
  }

  // ---------- readouts ----------
  report() {
    if (this.remote) return this.remote.state?.pacer ?? null;
    try { return this.pacer ? this.pacer.report() : null; } catch { return null; }
  }

  streamReport() {
    return this.remote ? this.remote.state?.stream ?? null : this.stream?.report?.();
  }

  logEntry() {
    const r = this.report(), c = this.cfg, v = this.video, s = this.streamReport();
    const round = (value, digits = 1) => Number.isFinite(value) ? Number(value.toFixed(digits)) : null;
    return {
      fps: this.outputFps(), target_fps: round(r?.plan?.requested_hz ?? r?.plan?.output_hz), source_fps: round(r?.source_hz, 2),
      source_size: v ? `${v.videoWidth}x${v.videoHeight}` : null, frame_size: this.spec ? `${this.spec.width}x${this.spec.height}` : null,
      network_size: s?.internal_width ? `${s.internal_width}x${s.internal_height}` : null,
      quality: c.res, model: this.spec?.model ?? this.spec?.fgMethod ?? null,
      pair_ms: round(r?.pair_cost_ms), mid_ms: round(r?.mid_cost_ms, 2), present_ms: round(r?.present_cost_ms, 2),
      factor: this.stats.factor, state: r?.plan?.state ?? null, clamp: r?.plan?.clamp ?? null, drops: this.stats.drops,
      display_hz: round(r?.display?.raw_hz), hold_rate: c.holdRate, gpu_busy: GPU_BUSY_SUPPORTED && c.gpuBusy, upscale: c.sr, sharpness: c.sharpness,
    };
  }

  rateLabel(message = t) {
    const c = this.cfg;
    if (isNativeBackend(this.backend?.kind)) return `${c.factor === 'auto' ? message('auto') + ' · ' : ''}${this.nativeFactor()}× ${this.backend.class}`;
    if (c.factor === 'auto') return c.fpsLimit !== null ? message('auto_limit', { rate: rateNumber(c.fpsLimit) }) : message('auto');
    if (c.factor === 'hz') return message('match_display');
    if (c.factor === 'target') return message('custom_rate', { rate: rateNumber(c.targetFps) });
    return message('factor_source', { factor: c.factor });
  }

  rateState(r, message = t) {
    const label = this.rateLabel(message);
    const plan = r?.plan;
    if (!plan || plan.state === 'factor') return label;
    const hz = plan.output_hz ? message('rate_approx', { rate: rateNumber(plan.output_hz) }) : '';
    if (plan.state === 'measuring') return `${label} · ${message('measuring')}`;
    if (!plan.interpolation_allowed) return `${label} · ${planWarning(plan, message) || plan.state.replaceAll('_', ' ')}`;
    if (plan.clamp) return `${label}${hz} · ${message(`clamp_${plan.clamp}`)}`;
    return `${label}${hz}`;
  }

  // The plate the viewer can act on, or null: a rate capped by the display, the 2x floor or the scheduler is the
  // planner doing its job and stays in the status line.
  warningText(r) {
    const c = this.cfg;
    if (!c.fg || !r) return null;
    if (this.source?.path === 'canvas') return t('warning_old_firefox');
    // Energy and battery savers draw a page 30 times a second; a display that slow is rare and reads the same
    if (r.display?.measured && r.display.raw_hz > 20 && r.display.raw_hz < 35) return t('warning_browser_limit', { rate: Math.round(r.display.raw_hz) });
    const presents = Math.max(1, this.stats.fpsWin.length);
    // presents wait behind a pair, or a slice of one, on the GPU: one that takes several display ticks hitches at any rate
    // above the source's
    const heavy = r.display_floor_ms > 0 && r.pair_cost_ms / (r.pair_slices || 1) > 2.5 * r.display_floor_ms;
    const dropping = (this.stats.dropWin.length / 2) / presents > (heavy ? 0.04 : 0.12);
    const fixed = typeof c.factor === 'number';
    if ((fixed || (heavy && c.factor !== 'auto')) && dropping) return t('warning_drops');
    const plan = r.plan;
    if (c.factor === 'auto' && plan?.state === 'no_two_x_gpu') return t('warning_auto_gpu');
    if (plan?.warning && !['measuring', 'factor'].includes(plan.state)
        && !['display', 'minimum', 'runtime'].includes(plan.clamp)) return planWarning(plan);
    if (fixed && this.stats.factor > 1 && this.stats.factor < (isNativeBackend(this.backend?.kind) ? this.nativeFactor() : c.factor)) {
      return t('warning_fixed_gpu', { actual: this.stats.factor, requested: c.factor });
    }
    return null;
  }

  outputFps() {
    if (this.overlay?.hdrTrack) return this.overlay.rtx?.frameRate() ?? null;
    return this.stats.fpsWin.length;
  }

  hudText() {
    const r = this.report();
    const fps = this.outputFps() ?? '…';
    const gap = this.overlay?.hdrTrack ? this.overlay.rtx?.displayGap(this.cfg.debug) : null;
    const v = this.video;
    const mid = r ? r.mid_cost_ms : 0;
    const native = isNativeBackend(this.backend?.kind) ? this.stream?.report() : null;
    if (native && !this.cfg.debug) return `FG ${fps}fps · ${this.rateLabel()}`;
    if (!this.cfg.debug) return t('hud_fps_rate', { fps, rate: this.rateLabel(), mid: mid.toFixed(0) });
    if (!r) return `FG ${fps}fps`;
    const srcHz = r.source_hz ? r.source_hz.toFixed(0) : '?';
    return [
      `${v.videoWidth}x${v.videoHeight} · input est. ${srcHz}fps → ${fps}fps ×${this.stats.factor} (${this.rateLabel(tEnglish)})`,
      native ? `${this.backend.class} round trip ${native.meanRoundTripMs?.toFixed(1) ?? '…'}ms` : `pair ${r.pair_cost_ms.toFixed(1)}${r.pair_slices > 1 ? ` /${r.pair_slices}` : ''} + mid ${mid.toFixed(1)}ms@${this.cfg.res}p · present ${r.present_cost_ms.toFixed(1)}`,
      `buf ${r.delay_ms.toFixed(0)} · rAF ${r.display.display_hz}Hz · late ${r.late_avg_ms.toFixed(1)}`,
      `drop ${this.stats.drops} (${r.pressure.toFixed(1)}) · penalty ${r.penalty}+${r.strain_penalty}`,
      `cut ${r.counters.cuts} hold ${r.counters.holds} · motion ${r.motion_avg.toFixed(0)} · queue ${r.queued}`,
      `dedup ${this.cfg.duplicateFrames} · omitted ${this.cadence.omitted}`,
      ...(this.stream instanceof HdrStream ? [`HDR ${this.nativeSource?.toUpperCase()} · ref ${this.stream.referenceCodec()} · mids ${this.stream.midsPerSecond()}/s · mids sent ${this.stream.presented}`] : []),
      ...(this.overlay?.hdrTrack ? [`track drop ${this.overlay.rtx?.output.getVideoPlaybackQuality?.().droppedVideoFrames ?? '…'}`] : []),
      ...(gap != null ? [`max gap ${gap.toFixed(1)}ms`] : []),
      `${this.backend.class} · pool ${this.spec?.width}x${this.spec?.height}${this.spec?.video ? ' video' : ''}`,
    ].join('  ·  ');
  }

  intakeLine() {
    const now = this.remote?.state?.at ?? performance.now();
    const taken = this.stats.sourceWin.filter(f => f.at >= now - 1000);
    const missed = taken.reduce((sum, f) => sum + f.skipped, 0);
    const via = this.paintedFrames ? 'painted count' : this.countGivenUp ? 'video callbacks (painted count given up)' : 'video callbacks';
    return `frames: ${via} · taken: ${taken.length}/s · missed: ${missed}/s`;
  }

  statusLines() {
    const c = this.cfg;
    const r = this.report();
    const video = this.video || this.hooks.candidateVideo();
    const frameSize = this.spec || this.pictureInput;
    const srNeeded = !frameSize || Upscaler.needed(frameSize.width, frameSize.height, this.overlay.width, this.overlay.height);
    let srState = 'off';
    if (this.wantsUpscale()) {
      if (this.backend && !this.backend.f16) srState = 'unavailable (no f16)';
      else if (!this.upscaler?.ready) srState = 'loading';
      else if (this.upscaler.slowMs) srState = `off, too slow on this GPU (${this.upscaler.slowMs.toFixed(0)} ms a frame)`;
      else srState = srNeeded ? 'on x2' : 'ready, not needed at this size';
    }
    const engine = this.backend?.class || (this.blocked
      ? `unavailable (${tEnglish('blocked_wasm')})` : 'not loaded');
    const hdr = this.nativeHdrTrack ? `10-bit ${this.nativeSource.toUpperCase()} · ${{ flyhigh: 'FlyHigh', flow: 'WebGPU Flow', flowWebGL: 'WebGL Flow' }[this.cfg.fgMethod] || this.backend?.class || 'VideoToolbox'}` : this.firefox ? 'not in Firefox' : !this.sys.hdrOk ? 'display not HDR' : c.hdr ? (this.sys.hdrOn ? `on, peak ${c.hdrPeak}x` : 'failed, SDR') : 'off';
    const lines = [
      `GPU: ${this.sys.gpu || 'unknown GPU'}${this.sys.renderer && this.sys.renderer !== this.sys.gpu ? ` (WebGL: ${this.sys.renderer})` : ''}`
        + `${this.sys.integrated ? ' ⚠ INTEGRATED' : ''}`,
      `engine: ${{ flow: 'WebGPU Flow (new)', flowLegacy: 'WebGPU Flow (legacy)', flowWebGL:'WebGL 2 Flow' }[this.spec?.fgMethod] || engine}${this.remote ? ' (worker)' : ''}`,
      `FG: ${c.fg ? 'on' : 'OFF'} · upscale: ${srState}`,
      `source: ${video?.videoWidth ? `${video.videoWidth}×${video.videoHeight}` : 'unknown'}`,
      `output rate: ${this.rateState(r, tEnglish)}`,
      `HDR: ${hdr}`,
      `sharpness: ${c.sharpness === 0 ? 'off' : c.sharpness}`,
      `status: ${this.running ? 'running' : 'stopped'}`,
    ];
    if (this.sys.rtxOk) lines.push(`RTX Video: ${this.overlay?.rtx ? 'video output' : this.cfg.rtxVideo === 'off' ? 'off' : 'native / standby'}`);
    if (this.running && r) {
      const pool = this.spec ? this.spec.width * this.spec.height * 4 * (this.streamReport()?.inputs + this.streamReport()?.outputs) / 1048576 : 0;
      lines.push(
        `out: ${this.outputFps() ?? '…'}fps · factor ×${this.stats.factor}`,
        `browser callbacks: ${r.display.measured ? r.display.display_hz + 'Hz' : 'measuring'} · source: ${r.source_hz ? r.source_hz.toFixed(2) : '?'}fps`,
        this.intakeLine(),
        isNativeBackend(this.backend?.kind) ? `${this.backend.class} round trip ${this.stream?.report().meanRoundTripMs?.toFixed(1) ?? '…'}ms` : `pair: ${r.pair_cost_ms.toFixed(1)}ms${r.pair_slices > 1 ? ` in ${r.pair_slices} slices` : ''} · mid: ${r.mid_cost_ms.toFixed(1)}ms @ ${c.res}p · present: ${r.present_cost_ms.toFixed(1)}ms`,
        `delay: ${r.delay_ms.toFixed(0)}ms · drops: ${this.stats.drops} · queue: ${r.queued}`,
        `VRAM pool: ~${pool.toFixed(0)}MB${this.spec?.video ? ' · video mode (lookahead)' : ''}`);
    }
    return lines;
  }

  status() {
    const r = this.report();
    const frameSize = this.spec || this.pictureInput;
    return {
      running: this.running, fgMethod: this.spec?.fgMethod || null,
      gpu: this.sys.gpu, integrated: this.sys.integrated, renderer: this.sys.renderer, f16: this.sys.f16,
      engine: this.backend ? this.backend.class : null, blocked: this.blocked ? t('blocked_wasm') : null,
      fps: this.outputFps(), factor: this.stats.factor,
      midMs: r ? +r.mid_cost_ms.toFixed(1) : 0, pairMs: r ? +r.pair_cost_ms.toFixed(1) : 0,
      drops: this.stats.drops, res: this.cfg.res, stage: this.stage || null, model: this.spec?.model || null,
      rateLabel: this.rateLabel(), rateState: this.rateState(r),
      browserCallbackHz: r?.display?.measured ? r.display.raw_hz : null,
      presentationMode: this.nativeHdrTrack && this.overlay?.hdrTrack ? 'hdr-video' : this.overlay?.rtx && this.needsCanvas() ? 'rtx-video' : this.needsCanvas() ? 'canvas' : 'native',
      rtxVideo: this.overlay?.rtx && !this.overlay.hdrTrack ? this.overlay.rtx.status() : null,
      hdrVideo: this.overlay?.hdrTrack && this.overlay.rtx ? { ...this.overlay.rtx.status(),
        ...(this.stream instanceof HdrStream ? {presentedMids:this.stream.presented} : {}) } : null,
      pool: frameSize ? { width: frameSize.width, height: frameSize.height, video: !!frameSize.video } : null,
      pacer: r,
    };
  }
}
