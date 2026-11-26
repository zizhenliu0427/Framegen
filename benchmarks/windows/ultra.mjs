import { loadEngine } from '../../extension/src/engine.js';
import { pixelErrors } from '../../web/flyhigh_phase_bench.mjs';
import { openNativePlayer } from '../../extension/src/metalfx-player.js';
import { maxNativeFactor } from '../../extension/src/native-methods.js';
import { nativeStaticDetail } from '../../extension/src/native-static-detail.js';

function verifyStaticDetail() {
  const w=48, h=32;
  const canvas = () => new OffscreenCanvas(w,h).getContext('2d',{willReadFrequently:true});
  const a=canvas(), b=canvas(), mid=canvas(), out=canvas();
  const first=a.createImageData(w,h), last=b.createImageData(w,h), guess=mid.createImageData(w,h);
  for (let y=0;y<h;y++) for (let x=0;x<w;x++) {
    const i=4*(y*w+x), value=20+3*y+x;
    first.data.set([value,60,100,255],i);
    last.data.set([value+(x<8?35:0),60,100,255],i);
    guess.data.set([value+(x<8 || (x===26 && y===11)?50:3),60,100,255],i);
  }
  a.putImageData(first,0,0); b.putImageData(last,0,0); mid.putImageData(guess,0,0);
  const detail=nativeStaticDetail(w,h);
  try {
    if (!detail?.draw(out,{id:'a',canvas:a.canvas},{id:'b',canvas:b.canvas},mid.canvas,.5)) throw Error('No static detail renderer');
    const actual=out.getImageData(0,0,w,h).data;
    for (let y=0;y<h;y++) for (let x=0;x<w;x++) {
      if (x>=8 && x<10) continue;
      const i=4*(y*w+x), keep=x<8 || (x===26 && y===11);
      if (Math.abs(actual[i]-(keep?guess.data[i]:first.data[i]))>1) throw Error(`Static restoration mismatch at ${x},${y}`);
    }
  } finally { detail?.free(); }
}

function drawInput(stream, slot, pixels, width, height, timestamp) {
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
  const frame = new VideoFrame(canvas, {timestamp});
  try { stream.write(slot, frame); stream.push(slot); }
  finally { frame.close(); }
}

function cropPosition(width, height, before, after) {
  const side = 224;
  let best = -1, left = 0, top = 0;
  for (let y=0; y+side<=height; y+=64) for (let x=0; x+side<=width; x+=64) {
    let motion = 0;
    for (let j=y; j<y+side; j+=8) for (let i=x; i<x+side; i+=8) {
      const k = 4*(j*width+i);
      motion += Math.abs(before[k+1]-after[k+1]);
    }
    if (motion > best) { best=motion; left=x; top=y; }
  }
  return {side,left,top};
}

function motionCrop(width,height,pictures,{side,left,top},caption) {
  const canvas=document.createElement('canvas');
  canvas.width=side*pictures.length; canvas.height=side+55;
  const ctx=canvas.getContext('2d');
  ctx.fillStyle='#17191c'; ctx.fillRect(0,0,canvas.width,canvas.height);
  ctx.fillStyle='white'; ctx.font='16px sans-serif';
  for (const [i,[label, pixels]] of pictures.entries()) {
    ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels),width,height),i*side-left,29-top,left,top,side,side);
    ctx.fillText(label,i*side+8,20);
  }
  ctx.font='13px sans-serif';
  ctx.fillText(caption,8,canvas.height-8);
  return canvas.toDataURL('image/png').split(',')[1];
}

function temporalMae(actual, previous, target, lastTarget, before, after) {
  let sum = 0, count = 0;
  for (let i=0; i<actual.length; i+=4) {
    const motion = Math.abs(before[i]-after[i]) + Math.abs(before[i+1]-after[i+1]) + Math.abs(before[i+2]-after[i+2]);
    if (motion <= 48) continue;
    for (let k=i; k<i+3; k++) sum += Math.abs((actual[k]-target[k])-(previous[k]-lastTarget[k]));
    count += 3;
  }
  return count ? sum/count : null;
}

export async function compare({width, height, groups, read, windows, savePreview, saveFrame}) {
  const url = name => new URL(`../../extension/engine/${name}`, import.meta.url).href;
  const backend = await loadEngine({graph:url('graph.json'), manifest:url('flyhighfg.json'), weights:url('flyhighfg.bin')});
  const spec = {width, height, res:1080, repair:2, render:'bicubic', guard:true, video:false, anime:true, filterDuplicates:true};
  let stream;
  const clients = [];
  try {
    await backend.loadModel();
    stream = backend.openStream(spec);
    await backend.warmUp(stream);
    if (windows) {
      verifyStaticDetail();
      for (const kind of ['winVFG','winDLSS','winFSR']) {
        const host = await openNativePlayer(kind);
        clients.push({kind, host, stream:host.openStream(spec), factor:maxNativeFactor(kind)});
      }
    }
    const push = (pixels, ms) => {
      const slot = stream.nextInput([]);
      backend.device.queue.writeTexture({texture:stream.inputTexture(slot)}, pixels, {bytesPerRow:width*4}, [width,height]);
      stream.push(slot, ms);
    };
    const rows = [];
    let lastFile, previousMid, slot = 0;
    const saved = new Set();
    let movieCrop, movieIndex;
    for (const {scene, center, frames, step=4, sourceFps=120} of groups) {
      const fromMs=(center-step/2)*1000/sourceFps, toMs=(center+step/2)*1000/sourceFps;
      const before = await read(frames[0]), after = await read(frames.at(-1));
      const caption = scene.startsWith('Bunny-') ? `${scene.slice(6)} s  |  (c) copyright 2008, Blender Foundation / www.bigbuckbunny.org  |  CC BY 3.0  |  cropped` :
        `${scene}  |  UVG dataset, Mercat, Viitanen & Vanne  |  CC BY-NC  |  cropped`;
      const referenceLabel = `${sourceFps} fps reference`;
      if (lastFile !== frames[0]) {
        previousMid = null;
        stream.reset();
        push(before, fromMs);
        for (const c of clients) {
          c.stream.reset();
          drawInput(c.stream, slot, before, width, height, Math.round(fromMs*1000));
        }
        if (saveFrame) {
          if (frames.length !== 3 || saved.has(scene)) throw Error('Film requires one continuous midpoint sequence per scene');
          movieIndex=0;
          movieCrop=cropPosition(width,height,before,after);
          await saveFrame(scene,movieIndex++,motionCrop(width,height,[[referenceLabel,before],['FlyHigh Ultra',before],['NVIDIA VFG',before]],movieCrop,caption));
        }
      }
      push(after, toMs);
      for (const c of clients) {
        drawInput(c.stream, 1-slot, after, width, height, Math.round(toMs*1000));
        c.stream.preparePair(slot, 1-slot, step/sourceFps, c.factor);
      }
      for (let i = 1; i < frames.length-1; i++) {
        const t = i/(frames.length-1);
        if (!stream.generate(t, 0)) throw Error(`Missing Ultra result for ${scene} ${center} ${t}`);
        const generated = await backend.nudge.wrap(stream.readRgba(0));
        const target = await read(frames[i]);
        const row = {scene, center, t, ...pixelErrors(generated, target, before, after)};
        const pictures = [[referenceLabel,target],['FlyHigh Ultra',generated]];
        for (const c of clients) {
          if (!Number.isInteger(c.factor*t)) continue;
          const written = await c.stream.midpoint({previous:slot, current:1-slot, t}, 0);
          const pixels = written ? c.stream.outputTexture(0).getContext('2d').getImageData(0,0,width,height).data : before;
          row[c.kind] = {held:!written, ...pixelErrors(pixels, target, before, after)};
          pictures.push([c.host.class,pixels]);
        }
        if (frames.length === 3) {
          if (previousMid) {
            for (let j=1; j<pictures.length; j++) {
              const scores = j===1 ? row : row[clients[j-2].kind];
              scores.temporalMae = temporalMae(pictures[j][1],previousMid[j],target,previousMid[0],before,after);
            }
          }
          previousMid = pictures.map(([,pixels]) => pixels.slice());
        }
        if (windows && t === .5 && !saved.has(scene)) {
          await savePreview(scene,motionCrop(width,height,pictures,cropPosition(width,height,before,after),caption));
          saved.add(scene);
        }
        if (saveFrame) {
          await saveFrame(scene,movieIndex++,motionCrop(width,height,pictures.slice(0,3),movieCrop,caption));
          await saveFrame(scene,movieIndex++,motionCrop(width,height,pictures.slice(0,3).map(([name])=>[name,after]),movieCrop,caption));
        }
        rows.push(row);
      }
      slot = 1-slot;
      lastFile = frames.at(-1);
    }
    return {gpu:backend.name, precision:backend.class, spec, internal:backend.sessionOptions(spec).internal,
      clients:clients.map(c => ({method:c.kind, factor:c.factor, staticDetail:c.stream.report().staticDetail})), rows};
  } finally {
    for (const c of clients) { c.stream.free(); c.host.free(); }
    stream?.free(); backend.free();
  }
}
