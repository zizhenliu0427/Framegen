export function hdrPhaseShader(maps, width, height) {
  return `
enable f16;
@group(0) @binding(0) var<storage, read> flow: array<f16>;
@group(0) @binding(1) var<storage, read> visibility: array<f16>;
@group(0) @binding(2) var<storage, read> previous: array<u32>;
@group(0) @binding(3) var<storage, read> current: array<u32>;
@group(0) @binding(4) var<storage, read_write> result: array<u32>;
@group(0) @binding(5) var<uniform> phase: f32;
const size = vec2u(${width}, ${height});
const grid = vec2u(${maps.width}, ${maps.height});
struct Motion { a: vec2f, b: vec2f, weight: f32 };
fn motion(pixel: vec2f) -> Motion {
  let at = (pixel + 0.5) * vec2f(grid) / vec2f(${maps.paddedWidth}, ${maps.paddedHeight}) - 0.5;
  let lo = vec2i(floor(at)); let f = fract(at);
  var offsets = vec4f(0); var logits = vec3f(0);
  for (var y=0; y<2; y++) { for (var x=0; x<2; x++) {
    let ij = vec2u(clamp(lo + vec2i(x,y), vec2i(0), vec2i(grid)-1));
    let i = ij.y * grid.x + ij.x; let stride = grid.x * grid.y;
    let weight = select(1.0-f.x,f.x,x==1) * select(1.0-f.y,f.y,y==1);
    for(var c=0u; c<4; c++) { offsets[c] += weight*f32(flow[i+(c+${maps.flowChannel}u)*stride]); }
    for(var c=0u; c<3; c++) { logits[c] += weight*f32(visibility[i+(c+${maps.visibilityChannel}u)*stride]); }
  }}
  logits *= ${Number(maps.visibilityScale).toFixed(9)};
  let e = exp(logits-max(logits.x,max(logits.y,logits.z)));
  let a = (e.x+0.5*e.z)*(1.0-phase); let b = (e.y+0.5*e.z)*phase;
  let scale = vec2f(${maps.flowX},${maps.flowY})*2.0;
  return Motion(offsets.xy*scale*phase, offsets.zw*scale*(1.0-phase), b/(a+b));
}
fn code(index:u32, second:bool) -> f32 {
  var v:u32;
  if(second) { v=current[index/2]; } else { v=previous[index/2]; }
  return f32((v>>((index%2)*16))&1023);
}
fn samplePlane(at:vec2f, dims:vec2u, base:u32, second:bool) -> f32 {
  let p=clamp(at,vec2f(0),vec2f(dims-1)); let f=fract(p);
  let lo=vec2u(floor(p)); let hi=min(lo+1,dims-1);
  let row0=base+lo.y*dims.x; let row1=base+hi.y*dims.x;
  return mix(mix(code(row0+lo.x,second),code(row0+hi.x,second),f.x),
             mix(code(row1+lo.x,second),code(row1+hi.x,second),f.x),f.y);
}
fn stationaryDetail(pixel:vec2u) -> bool {
  let center=vec2i(pixel);
  var low=1023.; var high=0.;
  for(var tap=0u; tap<5u; tap++) {
    let offsets=array<vec2i,5>(vec2i(0),vec2i(-3,0),vec2i(3,0),vec2i(0,-3),vec2i(0,3));
    let coord=vec2u(clamp(center+offsets[tap],vec2i(0),vec2i(size)-1));
    let index=coord.y*size.x+coord.x;
    let first=code(index,false);
    if(abs(first-code(index,true))>5.) {return false;}
    low=min(low,first); high=max(high,first);
  }
  return high-low>12.;
}
fn warp(pixel:vec2u, dims:vec2u, base:u32, step:f32) -> u32 {
  let m=motion((vec2f(pixel)+0.5)*step-0.5);
  let a=samplePlane(vec2f(pixel)+m.a/step,dims,base,false);
  let b=samplePlane(vec2f(pixel)+m.b/step,dims,base,true);
  let warped=mix(a,b,m.weight);
  let index=base+pixel.y*dims.x+pixel.x;
  let first=code(index,false); let last=code(index,true);
  let anchor=mix(first,last,phase);
  if(abs(first-last)<=5. && abs(warped-anchor)>1. && stationaryDetail(pixel*u32(step))) {
    return u32(round(anchor));
  }
  return u32(round(warped));
}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u) {
  let chroma=id.z!=0; let dims=select(size,size/2,chroma);
  let p=vec2u(id.x*2,id.y); if(any(p>=dims)) {return;}
  let area=size.x*size.y;
  let base=select(0u, area+select(0u,area/4,id.z==2),chroma);
  let step=select(1.,2.,chroma);
  result[(base+p.y*dims.x+p.x)/2]=warp(p,dims,base,step)|(warp(p+vec2u(1,0),dims,base,step)<<16);
}`;
}
