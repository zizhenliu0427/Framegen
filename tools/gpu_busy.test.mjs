import assert from 'node:assert/strict';
import test from 'node:test';

import { GpuBusy } from '../extension/src/gpu-busy.js';

globalThis.GPUBufferUsage ??= { STORAGE: 1, UNIFORM: 2, COPY_DST: 4 };
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function fakeGpu() {
  const state = { devices: 0, destroyed: 0, submits: 0, pending: [], lose: null };
  const pass = { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} };
  state.gpu = { requestAdapter: async () => ({ requestDevice: async () => {
    state.devices++;
    return { lost: new Promise(resolve => { state.lose = resolve; }), destroy() { state.destroyed++; },
      createShaderModule: () => ({}), createComputePipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
      createBuffer: () => ({}), createBindGroup: () => ({}), createCommandEncoder: () => ({ beginComputePass: () => pass, finish: () => ({}) }),
      queue: { writeBuffer() {}, submit() { state.submits++; }, onSubmittedWorkDone: () => new Promise(resolve => state.pending.push(resolve)) } };
  } }) };
  return state;
}

test('two pieces of work stay in flight while wanted and none is added afterwards', async () => {
  const state = fakeGpu();
  let wanted = false;
  const busy = new GpuBusy(() => wanted, { gpu: state.gpu });
  busy.poke();
  await settle();
  assert.equal(state.devices, 0);
  wanted = true;
  for (let i = 0; i < 5; i++) busy.poke();
  await settle();
  assert.deepEqual([state.devices, state.submits], [1, 2]);
  state.pending.shift()();
  await settle();
  assert.equal(state.submits, 3);
  wanted = false;
  while (state.pending.length) state.pending.shift()();
  await settle();
  assert.equal(state.submits, 3);
  wanted = true;
  busy.poke();
  assert.equal(state.submits, 5);
});

test('stopping frees the device, also while it is opening, and a lost device is not retried', async () => {
  const state = fakeGpu();
  const busy = new GpuBusy(() => true, { gpu: state.gpu });
  busy.poke();
  busy.free();
  await settle();
  assert.deepEqual([state.destroyed, state.submits], [state.devices, 0]);
  busy.poke();
  await settle();
  const opened = state.devices;
  state.lose();
  await settle();
  busy.poke();
  await settle();
  assert.equal(state.devices, opened);
});
