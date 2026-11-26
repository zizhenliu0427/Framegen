async function* sourceFrames(context) {
  const {width, height} = context.canvas;
  const animation = await fetch('/docs/media/hero.gif');
  if (!animation.ok) throw Error('Missing motion fixture');
  const decoder = new ImageDecoder({type:'image/gif', data:await animation.arrayBuffer()});
  try {
    for (let index = 0; index < 6; index++) {
      const {image} = await decoder.decode({frameIndex:30+index*4});
      const halfWidth = Math.floor(image.displayWidth/2);
      context.drawImage(image, 0, 0, halfWidth, image.displayHeight, 0, 0, width, height);
      image.close();
      yield 'animation';
    }
  } finally { decoder.close(); }
  const photos = await Promise.all(['I0_0','I0_1'].map(async name => {
    const response = await fetch('/demo/'+name+'.png');
    if (!response.ok) throw Error('Missing pan fixture');
    return createImageBitmap(await response.blob());
  }));
  try {
    for (let index = 0; index < 8; index++) {
      const cut = index >= 4;
      const photo = photos[Number(cut)];
      context.save();
      if (cut) {
        context.translate(width,0);
        context.scale(-1,1);
      }
      context.drawImage(photo, 5+index*4, 3+index, photo.width-40, photo.height-20, 0,0,width,height);
      context.restore();
      context.save();
      context.scale(width/640,height/360);
      context.translate(index*14,0);
      context.strokeStyle = '#23180f';
      for (let stem=-140; stem<700; stem+=77) {
        context.beginPath();
        context.lineWidth=3;
        context.moveTo(stem,360);
        context.lineTo(stem+24,230);
        context.lineTo(stem+9,96);
        context.stroke();
        context.beginPath();
        context.lineWidth=1.5;
        context.moveTo(stem+24,230);
        context.lineTo(stem+76,162);
        context.moveTo(stem+15,145);
        context.lineTo(stem-18,83);
        context.stroke();
      }
      context.restore();
      yield index === 0 ? 'pan-start' : index === 4 ? 'cut' : 'pan-and-occlusion';
    }
  } finally { photos.forEach(photo => photo.close()); }
  const tile = new OffscreenCanvas(257,251);
  const tileContext = tile.getContext('2d');
  const pixels = tileContext.createImageData(tile.width,tile.height);
  let seed = 8327;
  for (let offset=0; offset<pixels.data.length; offset+=4) {
    seed = (Math.imul(seed,1664525)+1013904223) >>> 0;
    pixels.data[offset] = seed >>> 24;
    pixels.data[offset+1] = (seed >>> 16) & 255;
    pixels.data[offset+2] = (seed >>> 8) & 255;
    pixels.data[offset+3] = 255;
  }
  tileContext.putImageData(pixels,0,0);
  const pattern = context.createPattern(tile,'repeat');
  for (let frame=0; frame<4; frame++) {
    context.fillStyle = pattern;
    pattern.setTransform(new DOMMatrix().translate(11*frame,-5*frame));
    context.fillRect(0,0,width,height);
    pattern.setTransform(new DOMMatrix().translate(-7*frame,3*frame));
    context.fillStyle = pattern;
    context.fillRect(Math.floor(width/3)-7*frame,0,Math.ceil(width/4),height);
    yield frame ? 'native-detail' : 'native-start';
  }
}

export async function compareMotionSequence(backends, width, height) {
  const context = new OffscreenCanvas(width,height).getContext('2d',{willReadFrequently:true});
  const priorError = new Int16Array(width*height*3);
  const rows = [];
  let index = 0;
  let previous;
  for await (const scene of sourceFrames(context)) {
    const slot = index % 2;
    const input = context.getImageData(0,0,width,height).data;
    for (const backend of backends) backend.upload(slot,input);
    if (index > 0 && !scene.endsWith('-start')) {
      let changedSamples = 0;
      for (let pixel=0; pixel<input.length; pixel+=64) {
        if (Math.abs(input[pixel]-previous[pixel])+Math.abs(input[pixel+1]-previous[pixel+1])
            +Math.abs(input[pixel+2]-previous[pixel+2]) > 12) changedSamples++;
      }
      if (!changedSamples) throw Error('Missing input motion at '+scene+' '+index);
      const pairMs = {webgpu:[], webgl2:[]};
      for (const backend of backends) await backend.wait();
      for (let repeat = 0; repeat < 4; repeat++) {
        const order = (index+repeat)%2 ? [1,0] : [0,1];
        for (const id of order) {
          const backend = backends[id];
          const start = performance.now();
          backend.estimateSlots(1-slot,slot);
          backend.generate4x();
          await backend.wait();
          if (repeat) pairMs[id ? 'webgl2' : 'webgpu'].push(performance.now()-start);
        }
      }
      for (let output=0; output<3; output++) {
        const [reference,actual] = await Promise.all(backends.map(backend => backend.read(output)));
        let changed = 0, maxError = 0, maxTemporalError = 0, squared = 0;
        let channel = 0;
        for (let pixel=0; pixel<actual.length; pixel+=4) {
          for (let color=0; color<3; color++,channel++) {
            const error = actual[pixel+color]-reference[pixel+color];
            changed += Number(error !== 0);
            squared += error*error;
            maxError = Math.max(maxError,Math.abs(error));
            maxTemporalError = Math.max(maxTemporalError,Math.abs(error-priorError[channel]));
            priorError[channel] = error;
          }
        }
        const row = {scene, index, phase:(output+1)/4, changed, maxError, maxTemporalError, rmse:Math.sqrt(squared/channel)};
        if (output===0) Object.assign(row,{pairMs,changedSamples});
        if (row.rmse > 0.1 || row.maxError > 2) throw Error('Motion sequence diverged: '+JSON.stringify(row));
        rows.push(row);
      }
    } else priorError.fill(0);
    previous = input;
    index++;
  }
  return rows;
}
