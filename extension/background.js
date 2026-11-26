'use strict';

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
  if (!['framegen-metal', 'framegen-windows'].includes(page.name) || page.sender?.id !== chrome.runtime.id || !page.sender.tab) return;
  const host = chrome.runtime.connectNative(page.name === 'framegen-metal' ? 'org.framegen.metalfx' : 'org.framegen.windows');
  page.onMessage.addListener(message => host.postMessage(message));
  host.onMessage.addListener(message => page.postMessage(message));
  page.onDisconnect.addListener(() => host.disconnect());
  host.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message;
    if (error) { try { page.postMessage({error}); } catch { /* tab closed */ } }
    page.disconnect();
  });
});
