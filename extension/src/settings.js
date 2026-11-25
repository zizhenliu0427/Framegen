// The live settings of this page: the flat keys of chrome.storage.local, sanitized through the schema, kept in sync
// with every other tab and the options page, and announced to the host as sets of changed keys.
import { Profiles } from './profiles.js';

export function createSettings({ live = true, log = () => {} } = {}) {
  const keys = [...Profiles.SETTINGS_KEYS, 'autoSites'];
  const cfg = { ...Profiles.DEFAULT_SETTINGS, autoSites: [] };
  const listeners = new Set();
  const profileListeners = new Set();
  let settle = () => {};
  const ready = live
    ? new Promise(resolve => { settle = resolve; })
    : Promise.resolve();

  function assign(values) {
    const previous = { ...cfg };
    const clean = Profiles.sanitizeSettings({ ...cfg, ...values });
    const changed = new Set();
    if (Object.hasOwn(values, 'autoSites')) {
      const sites = Array.isArray(values.autoSites) ? [...new Set(values.autoSites.filter(s => typeof s === 'string' && s))] : [];
      if (JSON.stringify(sites) !== JSON.stringify(cfg.autoSites)) changed.add('autoSites');
      cfg.autoSites = sites;
    }
    for (const key of Profiles.SETTINGS_KEYS) {
      if (cfg[key] !== clean[key]) changed.add(key);
      cfg[key] = clean[key];
    }
    return { changed, previous };
  }

  function notify(change) {
    if (!change.changed.size) return;
    for (const listener of listeners) {
      try { listener(change); } catch (e) { log('settings listener', e); }
    }
  }

  function persist(keys) {
    const payload = {};
    for (const key of keys) payload[key] = cfg[key];
    try { chrome.storage.local.set(payload); } catch { /* storage unavailable in this frame */ }
  }

  if (live) {
    try {
      chrome.storage.local.get(keys, stored => {
        try {
          const storedFpsLimit = stored.fpsLimit;
          notify(assign(stored));
          if (storedFpsLimit !== undefined && storedFpsLimit !== cfg.fpsLimit) persist(['fpsLimit']);
        } finally { settle(); }
      });
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        const incoming = {};
        for (const key of keys) {
          if (Object.hasOwn(changes, key)) incoming[key] = changes[key].newValue;
        }
        if (Object.keys(incoming).length) {
          const change = assign(incoming);
          notify(change);
          if (Object.hasOwn(incoming, 'fpsLimit') && incoming.fpsLimit !== cfg.fpsLimit) persist(['fpsLimit']);
        }
        if (Object.hasOwn(changes, Profiles.STORE_KEY)) {
          for (const listener of profileListeners) {
            try { listener(changes[Profiles.STORE_KEY].newValue); } catch (e) { log('profile listener', e); }
          }
        }
      });
    } catch { settle(); }
  }

  return {
    cfg,
    ready,
    onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    onProfilesChange(listener) { profileListeners.add(listener); return () => profileListeners.delete(listener); },
    set(values, { persist: write = true } = {}) {
      const change = assign(values);
      notify(change);
      if (write && change.changed.size) persist(change.changed);
      return change;
    },
  };
}
