export const WINDOWS_FG = Object.freeze({winDLSS:'DLSS-G', winVFG:'NVIDIA VFG', winFSR:'FSR 3.1'});
export const isWindowsFG = method => Object.hasOwn(WINDOWS_FG, method);
export const isNativeMethod = method => method === 'metalFX' || method === 'videoToolbox' || isWindowsFG(method);
export const isNativeBackend = kind => kind === 'metalfx' || kind === 'videoToolbox' || isWindowsFG(kind);
export const isEngineHdrMethod = method => method === 'flyhigh' || method === 'flow' || method === 'flowWebGL';
export const runnableMethod = (method, webgpu = !!globalThis.navigator?.gpu) =>
  webgpu || method === 'flowWebGL' || isNativeMethod(method) ? method : 'flowWebGL';
export const maxNativeFactor = method => method === 'winFSR' ? 2 : method === 'winVFG' ? 8 : 4;
export const qualityCeiling = (fg, method) => method === 'winVFG' ? 2160 : fg && isNativeMethod(method) ? 720 : 1080;
// The menus list only what the method can run. These hide the rest, and return the rate to show and the highest quality.
export function limitFactorOptions(select, fg, method, factor) {
  const native = fg && isNativeMethod(method);
  const factors = ['auto', '2', ...[4, 8].filter(value => value <= maxNativeFactor(method)).map(String)];
  const runs = value => native ? factors.includes(value) : value !== '8';
  for (const option of select.options) option.hidden = option.disabled = !runs(option.value);
  // a stored 8x runs as 6x on the other methods
  return runs(String(factor)) ? String(factor) : native ? '2' : '6';
}

export function limitQualityOptions(select, fg, method) {
  const ceiling = qualityCeiling(fg, method);
  for (const option of select.options) option.hidden = option.disabled = Number(option.value) > ceiling;
  return ceiling;
}
