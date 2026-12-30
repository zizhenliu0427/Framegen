'use strict';

chrome.runtime.onInstalled.addListener(() => chrome.storage.local.remove('noWebGPU').catch(() => {}));

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'fcOpenOptions') return undefined;

  const createOptions = {
    url: chrome.runtime.getURL('options.html'),
    active: true,
  };
  if (Number.isInteger(sender.tab?.windowId)) createOptions.windowId = sender.tab.windowId;
  if (Number.isInteger(sender.tab?.index)) createOptions.index = sender.tab.index + 1;

  chrome.tabs.create(createOptions)
    .then(tab => sendResponse({ ok: true, tabId: tab.id }))
    .catch(error => sendResponse({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }));
  return true;
});

chrome.runtime.onConnect.addListener(page => {
  const hosts = {'framegen-metal':'org.framegen.metalfx', 'framegen-vt':'org.framegen.videotoolbox', 'framegen-windows':'org.framegen.windows'};
  if (!Object.hasOwn(hosts, page.name) || page.sender?.id !== chrome.runtime.id || !page.sender.tab) return;
  const host = chrome.runtime.connectNative(hosts[page.name]);
  page.onMessage.addListener(message => host.postMessage(message));
  host.onMessage.addListener(message => page.postMessage(message));
  page.onDisconnect.addListener(() => host.disconnect());
  host.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message;
    if (error) { try { page.postMessage({error}); } catch { /* tab closed */ } }
    page.disconnect();
  });
});
// The options page stores every setting, so a new default alone would not reach anyone who ever saved there.
chrome.runtime.onInstalled.addListener(({ reason, previousVersion }) => {
  if (reason === 'update' && olderThan(previousVersion, [2, 3, 2])) chrome.storage.local.set({ cadenceSmoothing: false });
  if (reason === 'update') replaceCanvas4k();
});

// The 4K canvas switch became the 2160p choice of the maximum output resolution.
async function replaceCanvas4k() {
  const { canvas4k } = await chrome.storage.local.get('canvas4k');
  if (canvas4k === undefined) return;
  if (canvas4k === true) await chrome.storage.local.set({ maxRes: 2160 });
  await chrome.storage.local.remove('canvas4k');
}

function olderThan(version, than) {
  const parts = String(version).split('.').map(Number);
  for (let i = 0; i < than.length; i++) {
    const d = (parts[i] || 0) - than[i];
    if (d) return d < 0;
  }
  return false;
}
