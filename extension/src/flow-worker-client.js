// The page's end of WebGL Flow in a worker (flow-worker.js): hands it the overlay canvas, the video's frames, the layout
// and the settings, and keeps the state it reports for the readouts.
const READY_TIMEOUT_MS = 8000;
// A worker that stops taking frames (a shader compile) would keep every one of them, and the decoder runs out of them.
const MAX_FRAMES_UNTAKEN = 6;

export function flowWorkerSupported() {
  return typeof Worker === 'function' && typeof VideoFrame === 'function' && typeof OffscreenCanvas === 'function'
    && typeof HTMLCanvasElement === 'function' && typeof HTMLCanvasElement.prototype.transferControlToOffscreen === 'function'
    && !/firefox/i.test(navigator.userAgent);
}

export class FlowWorker {
  constructor(worker) {
    this.worker = worker;
    this.state = null;
    this.hideId = 0;
    this.shown = false;
    this.untaken = 0;
    this.sent = {};
    this.freed = false;
    this.on = {};
    worker.onmessage = ({ data }) => this.receive(data);
    worker.onerror = event => {
      event.preventDefault?.();
      this.receive({ type: 'failed', message: event.message || 'the worker did not start' });
    };
  }

  // Resolves once the worker has its modules and handlers. A page whose CSP refuses blob workers, or whose worker cannot
  // reach the extension's files, rejects here, before the canvas is given away.
  static async load(getURL = path => chrome.runtime.getURL(path)) {
    const source = `globalThis.chrome = { runtime: { getURL: path => ${JSON.stringify(getURL(''))} + path } };
      import(${JSON.stringify(getURL('src/flow-worker.js'))}).then(m => m.load(), e => postMessage({ type: 'failed', message: String(e) }));`;
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    let client = null;
    try {
      client = new FlowWorker(new Worker(url, { type: 'module' }));
      await client.reply('ready', READY_TIMEOUT_MS);
      return client;
    } catch (e) {
      client?.free();
      throw e;
    } finally { URL.revokeObjectURL(url); }
  }

  reply(type, timeoutMs = 0) {
    return new Promise((resolve, reject) => {
      const timer = timeoutMs ? setTimeout(() => reject(new Error('the worker does not answer')), timeoutMs) : 0;
      const settle = (done, value) => {
        clearTimeout(timer);
        this.waiting = null;
        done(value);
      };
      this.waiting = { type, resolve: value => settle(resolve, value), reject: message => settle(reject, new Error(message)) };
    });
  }

  receive(message) {
    if (this.freed) return;
    if (this.waiting) {
      if (message.type === this.waiting.type) { this.waiting.resolve(message); return; }
      if (message.type === 'failed' || message.type === 'lost') { this.waiting.reject(message.message || message.reason); return; }
    }
    if (message.type === 'taken') this.untaken = Math.max(0, this.untaken - 1);
    else if (message.type === 'state') this.takeState(message);
    else if (message.type === 'shown') {
      if (message.id === this.hideId) this.on.shown?.();
    } else this.on[message.type]?.(message);
  }

  takeState(message) {
    const shift = message.timeOrigin - performance.timeOrigin;
    message.at += shift;
    for (const frame of message.stats.sourceWin) frame.at += shift;
    this.state = message;
    this.on.state?.(message);
  }

  post(message, transfer = []) {
    if (!this.freed) this.worker.postMessage(message, transfer);
  }

  async open(canvas, cfg, version) {
    const opened = this.reply('opened');
    this.post({ type: 'open', canvas, cfg: { ...cfg }, version }, [canvas]);
    return opened;
  }

  // `hide` numbers every time the page took the canvas away, so a "shown" sent before it does not bring it back.
  hide() {
    this.shown = false;
    this.post({ type: 'hide', id: ++this.hideId });
  }

  start(cfg) {
    this.hide();
    this.state = null;
    this.untaken = 0;
    this.post({ type: 'start', cfg: { ...cfg } });
  }

  stop() { this.post({ type: 'stop' }); }

  send(type, key, value) {
    const text = JSON.stringify(value);
    if (this.sent[type] === text) return;
    this.sent[type] = text;
    this.post({ type, [key]: value });
  }

  syncVideo(video) {
    const { currentSrc, videoWidth, videoHeight, playbackRate, paused } = video;
    this.send('video', 'state', { currentSrc, videoWidth, videoHeight, playbackRate, paused });
  }

  syncLayout({ width, height, fitSupported }) { this.send('layout', 'view', { width, height, fitSupported }); }
  syncSplit(x) { this.send('split', 'x', x); }

  // A frame left out here shows in the count of presented frames, as one the page missed.
  sendFrame(frame, metadata) {
    if (this.untaken >= MAX_FRAMES_UNTAKEN) { frame.close(); return false; }
    this.untaken++;
    this.post({ type: 'frame', frame, metadata: { mediaTime: metadata?.mediaTime, presentedFrames: metadata?.presentedFrames } }, [frame]);
    return true;
  }

  redraw(frame) { this.post({ type: 'redraw', frame }, [frame]); }
  reset(reason, hideCanvas, sameSource) { this.post({ type: 'reset', reason, hideCanvas, sameSource }); }
  modeChange() { this.post({ type: 'modeChange' }); }
  settings(cfg, changed) { this.post({ type: 'settings', cfg: { ...cfg }, changed: [...changed] }); }

  free() {
    this.freed = true;
    this.worker.terminate();
  }
}
