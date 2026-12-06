export const WINDOWS_FG = Object.freeze({winDLSS:'DLSS-G', winVFG:'NVIDIA VFG', winFSR:'FSR 3.1'});
export const isWindowsFG = method => Object.hasOwn(WINDOWS_FG, method);
export const isNativeMethod = method => method === 'metalFX' || method === 'videoToolbox' || isWindowsFG(method);
export const isNativeBackend = kind => kind === 'metalfx' || kind === 'videoToolbox' || isWindowsFG(kind);
export const isEngineHdrMethod = method => method === 'flyhigh' || method === 'flow' || method === 'flowWebGL';
export const runnableMethod = (method, webgpu = !!globalThis.navigator?.gpu) =>
  webgpu || method === 'flowWebGL' || isNativeMethod(method) ? method : 'flowWebGL';
export const maxNativeFactor = method => method === 'winFSR' ? 2 : method === 'winVFG' ? 8 : 4;
export const qualityCeiling = (fg, method) => method === 'winVFG' ? 2160 : fg && isNativeMethod(method) ? 720 : 1080;
