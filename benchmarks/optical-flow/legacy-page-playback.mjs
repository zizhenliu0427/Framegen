// A minimal page player with the same capture and 4x presentation schedule for both APIs.
// Counts unique draws submitted to the canvas. The compositor and physical scanout are downstream.
function sampleCanvas(source) {
  const size = [48,27];
  const ctx = new OffscreenCanvas(...size).getContext('2d',{willReadFrequently:true});
  ctx.drawImage(source,0,0,...size);
  return ctx.getImageData(0,0,...size).data;
}

function canvasError(expected, actual) {
  let error = 0, min = 255, max = 0;
  for (let i = 0; i < actual.length; i += 4) {
    for (let j=i; j<i+3; j++) {
      error += Math.abs(expected[j]-actual[j]);
      min = Math.min(min,actual[j]);
      max = Math.max(max,actual[j]);
    }
  }
  const mae = error / (actual.length * 0.75);
  if (max-min < 32 || mae > 4) throw Error('Video-to-canvas validation failed: '+JSON.stringify({mae,min,max}));
  return mae;
}

async function checkMidpoint(backend, view, slot, width, height) {
  view.present(slot,2);
  const displayed = sampleCanvas(view.canvas);
  const bytes = await backend.read(1);
  const canvas = new OffscreenCanvas(width,height);
  canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(bytes.buffer,bytes.byteOffset,bytes.length),width,height),0,0);
  return canvasError(sampleCanvas(canvas),displayed);
}

export async function playback(backend, width, height) {
  const video = document.createElement('video');
  video.muted = true;
  video.loop = true;
  video.playsInline = true;
  video.style.width = '128px';
  video.src = '/demo/test_720p.mp4';
  const staging = new OffscreenCanvas(width, height);
  const capture = staging.getContext('2d', {alpha:false});
  const view = backend.presenter(width, height);
  view.canvas.style.width = 'min(80vw, 800px)';
  document.body.append(video, view.canvas);
  video.playbackRate = 1.25; // Native fixture is 24 fps. Target 30 decoded frames/s.
  const sourcePeriod = 1000 / (24 * video.playbackRate);
  const stats = { callbacks:0, sources:0, mids:0, byPhase:[0,0,0,0], busySkips:0, discontinuities:0, decodedCallbacks:0 };
  let pending, failure, anchor, previousTime, previousSlot = -1, sourceSlot = -1, nextSlot = 0, drawn = -1;
  let videoId, rafId, lastDrawTime, measuring = false, active = true;
  const drawIntervals = [];
  function onVideo(_, meta) {
    if (!active) return;
    videoId = video.requestVideoFrameCallback(onVideo);
    if (measuring) stats.decodedCallbacks++;
    if (pending) {
      if (measuring) stats.busySkips++;
      previousTime = undefined;
      return;
    }
    try {
      capture.drawImage(video, 0, 0, width, height);
      view.upload(nextSlot, staging);
      if (stats.sourceCanvasMae === undefined) {
        view.present(nextSlot,0);
        stats.sourceCanvasMae = canvasError(sampleCanvas(staging),sampleCanvas(view.canvas));
      }
      const gap = meta.mediaTime - previousTime;
      if (previousTime !== undefined && gap > 0 && gap < 1.5/24) {
        backend.estimateSlots(previousSlot, nextSlot);
        backend.generate4x();
        sourceSlot = previousSlot;
        // Anchor the pair to its first canvas presentation tick. The decoder's
        // predicted display time may be several refreshes in the future.
        anchor = undefined;
        drawn = -1;
        const completion = stats.midpointCanvasMae === undefined
          ? checkMidpoint(backend,view,sourceSlot,width,height).then(value => { stats.midpointCanvasMae = value; })
          : backend.wait();
        pending = completion.catch(e => { failure = e; }).finally(() => { pending = null; });
      } else {
        sourceSlot = -1;
        if (measuring) stats.discontinuities++;
      }
      previousTime = meta.mediaTime;
      previousSlot = nextSlot;
      nextSlot = 1-nextSlot;
    } catch (err) { failure = err; }
  }
  function onPaint(now) {
    if (!active) return;
    rafId = requestAnimationFrame(onPaint);
    if (measuring) stats.callbacks++;
    if (sourceSlot < 0) return;
    anchor ??= now;
    const phase = Math.min(3, Math.max(0, Math.round((now-anchor)/(sourcePeriod/4))));
    if (phase <= drawn) return;
    try {
      view.present(sourceSlot, phase);
      drawn = phase;
      if (measuring) {
        if (lastDrawTime !== undefined) drawIntervals.push(now-lastDrawTime);
        lastDrawTime = now;
        stats.byPhase[phase]++;
        if (phase === 0) stats.sources++;
        else stats.mids++;
      }
    } catch (err) { failure = err; }
  }
  const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
  try {
    await video.play();
    videoId = video.requestVideoFrameCallback(onVideo);
    rafId = requestAnimationFrame(onPaint);
    await delay(1800);
    const start = performance.now();
    measuring = true;
    await delay(6000);
    const seconds = (performance.now()-start)/1000;
    measuring = false;
    if (failure) throw failure;
    if (stats.decodedCallbacks < 60 || stats.mids === 0) throw Error('Playback did not advance: '+JSON.stringify(stats));
    drawIntervals.sort((a,b) => a-b);
    return { ...stats, seconds, drawIntervalP95:drawIntervals[Math.ceil(drawIntervals.length*0.95)-1], callbackHz:stats.callbacks/seconds, canvasFps:(stats.mids+stats.sources)/seconds };
  } finally {
    active = false;
    video.cancelVideoFrameCallback(videoId);
    cancelAnimationFrame(rafId);
    video.pause();
    video.remove();
    video.removeAttribute('src');
    video.load();
    await pending;
    await backend.wait();
    view.free();
    view.canvas.remove();
  }
}

export function gpuPresenter(device, inputs, output, width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('webgpu');
  const format = navigator.gpu.getPreferredCanvasFormat();
  ctx.configure({device,format,alphaMode:'opaque'});
  const module = device.createShaderModule({code:`
    @vertex fn vs(@builtin(vertex_index) i:u32) -> @builtin(position) vec4f {
      let uv = vec2f(f32((i << 1u) & 2u),f32(i & 2u));
      return vec4f(uv*2.0-1.0,0,1);
    }
    @group(0) @binding(0) var frame: texture_2d<f32>;
    @fragment fn fs(@builtin(position) pos:vec4f) -> @location(0) vec4f {
      return textureLoad(frame,vec2i(pos.xy),0);
    }`});
  const pipe = device.createRenderPipeline({layout:'auto',vertex:{module,entryPoint:'vs'},
    fragment:{module,entryPoint:'fs',targets:[{format}]}});
  const group = texture => device.createBindGroup({layout:pipe.getBindGroupLayout(0),
    entries:[{binding:0,resource:texture.createView()}]});
  const source = inputs.slice(0,2).map(group), mids = [0,1,2].map(i => group(output(i)));
  return {
    canvas,
    upload(slot, frame) { device.queue.copyExternalImageToTexture({source:frame},{texture:inputs[slot]},[width,height]); },
    present(slot, phase) {
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({colorAttachments:[{view:ctx.getCurrentTexture().createView(),
        loadOp:'clear',storeOp:'store',clearValue:{r:0,g:0,b:0,a:1}}]});
      pass.setPipeline(pipe);
      pass.setBindGroup(0,phase ? mids[phase-1] : source[slot]);
      pass.draw(3);
      pass.end();
      device.queue.submit([encoder.finish()]);
    },
    free() { ctx.unconfigure(); },
  };
}

export function glPresenter(gl, stream, inputs, mids, width, height) {
  const canvas = gl.canvas;
  canvas.width = width;
  canvas.height = height;
  return {
    canvas,
    upload(slot, frame) {
      gl.bindTexture(gl.TEXTURE_2D,inputs[slot]);
      gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,gl.RGBA,gl.UNSIGNED_BYTE,frame);
    },
    present(slot, phase) {
      stream.present(phase ? mids[phase-1].texture : inputs[slot]);
    },
    free() {
      const err = gl.getError();
      if (err !== gl.NO_ERROR) throw Error('WebGL playback error '+err);
    },
  };
}
