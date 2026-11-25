import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { initLanguage, getLanguage } from '../extension/src/i18n.js';

test('upgrading the fork preserves the saved Chinese interface preference', async () => {
  globalThis.chrome = { storage: { onChanged: { addListener() {} }, local: { get: async () => ({ fgLang: 'zh' }) } } };
  globalThis.fetch = async url => ({ ok: true, json: () => JSON.parse(readFileSync(url, 'utf8')) });
  await initLanguage();
  assert.equal(getLanguage(), 'zh_CN');
});
