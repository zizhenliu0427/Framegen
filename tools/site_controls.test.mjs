import assert from 'node:assert/strict';
import test from 'node:test';

async function siteControlsOkOn(hostname) {
  globalThis.location = { hostname, href: `https://${hostname}/` };
  const sites = await import(`../extension/src/sites.js?host=${hostname}`);
  return sites.SITE_CONTROLS_OK;
}

test('players whose own controls stay above the canvas get no second control bar', async () => {
  for (const host of ['kick.com', 'www.kick.com', 'www.twitch.tv', 'www.youtube.com', 'youtu.be', 'vimeo.com']) {
    assert.equal(await siteControlsOkOn(host), true, host);
  }
  for (const host of ['notkick.com', 'kick.com.example.org', 'jut.su']) {
    assert.equal(await siteControlsOkOn(host), false, host);
  }
});

globalThis.location = { hostname: 'player.test', href: 'https://player.test/' };
const { findSiteControls, shownRect, SiteControls, hideBilibiliPlayingIcon, keepCommentsCheap } = await import('../extension/src/sites.js?controls');
const rect = { left: 0, top: 0, width: 1280, height: 720, bottom: 720 };

// Elements at any point, top to bottom; a control is its own closest control.
function page(...layers) {
  const make = ({ height = 24, ours = false, control = true } = {}) => {
    const el = { getBoundingClientRect: () => ({ height }) };
    el.closest = selector => (selector.includes('fc-') ? (ours ? el : null) : control ? el : null);
    return el;
  };
  const canvas = { style: { pointerEvents: 'none', zIndex: '2' } }, video = {};
  const els = layers.map(l => (l === 'canvas' ? canvas : l === 'video' ? video : make(l)));
  return { canvas, video, doc: { elementsFromPoint: () => { assert.equal(canvas.style.pointerEvents, 'auto'); return els; } } };
}
const look = p => findSiteControls(p.video, p.canvas, rect, p.doc);

test('a site control bar is found above the canvas, or under it', () => {
  assert.equal(look(page({}, {}, 'canvas', 'video')), 'above');
  assert.equal(look(page('canvas', {}, {}, 'video')), 'below');
  assert.equal(look(page('canvas', 'video', {}, {})), 'none', 'behind the video');
  const p = page({}, {}, 'canvas', 'video');
  look(p);
  assert.equal(p.canvas.style.pointerEvents, 'none', 'the canvas lets the pointer through again');
});

test('a click catcher, a lone button, plain layers and our own controls are not a control bar', () => {
  assert.equal(look(page({ height: 720 }, { height: 720 }, 'canvas', 'video')), 'none');
  assert.equal(look(page({}, 'canvas', 'video')), 'none');
  assert.equal(look(page({ control: false }, { control: false }, 'canvas', 'video')), 'none');
  assert.equal(look(page({ ours: true }, { ours: true }, 'canvas', 'video')), 'none');
});

test('our bar waits for a few looks, gives way for good to a site bar, and the canvas goes under one it covered', async () => {
  const { Overlay } = await import('../extension/src/overlay.js');
  globalThis.document = { fullscreenElement: null };
  globalThis.getComputedStyle = video => ({ zIndex: video.z ?? 'auto' });
  const overlay = new Overlay({ log() {} });
  overlay.canvas = { style: { zIndex: '2' } };
  const video = {};
  let places = [];
  const site = new SiteControls({ find: () => places.shift() ?? 'none' });
  const ours = (now, near = true) => site.needOurs(video, overlay, rect, near, now);
  assert.equal(ours(0), false);
  assert.equal(ours(130), false);
  assert.equal(ours(260), true, 'no site bar after three looks');
  places = ['above'];
  assert.equal(ours(400), false);
  assert.equal(ours(9000), false, 'kept');

  places = ['below', 'above'];
  assert.equal(site.needOurs({}, overlay, rect, true, 0), false);
  assert.equal(overlay.canvas.style.zIndex, 'auto');
  places = ['below', 'below'];
  assert.equal(site.needOurs({}, overlay, rect, true, 0), false);
  assert.equal(overlay.canvas.style.zIndex, '2', 'no better there: back on top');

  overlay.layer('7');
  assert.equal(overlay.canvas.style.zIndex, '7', 'never under a video the site lifted');
  overlay.layer('1');
  assert.equal(overlay.canvas.style.zIndex, '2');
  delete globalThis.document;
  delete globalThis.getComputedStyle;
});

test('the controls are looked for in the part of the video its frame shows', () => {
  globalThis.document = { body: {} };
  const box = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const plain = { overflow: 'visible', parentElement: globalThis.document.body, getBoundingClientRect: () => box(0, 0, 10, 10) };
  const frame = { overflow: 'hidden', parentElement: plain, getBoundingClientRect: () => box(0, 0, 1180, 570) };
  globalThis.getComputedStyle = el => el;
  assert.deepEqual(shownRect({ parentElement: frame }, box(0, -50, 1180, 664)), box(0, 0, 1180, 570));
  assert.deepEqual(shownRect({ parentElement: plain }, box(0, -50, 1180, 664)), box(0, -50, 1180, 664));
  delete globalThis.document;
  delete globalThis.getComputedStyle;
});

test('the comment layer of a videogular player gets a new value while the video plays, and none after', () => {
  const layerOf = () => {
    const values = [], layer = { values, style: { setProperty: (name, value) => values.push([name, value]), removeProperty: name => values.push([name, null]) } };
    return layer;
  };
  const videoIn = (layer, paused = false) => ({ paused, closest: tag => (tag === 'vg-player' && layer !== undefined ? { querySelector: () => layer } : null) });
  keepCommentsCheap(videoIn(undefined));
  keepCommentsCheap(videoIn(null));
  const first = layerOf(), second = layerOf();
  for (let i = 0; i < 3; i++) keepCommentsCheap(videoIn(first));
  assert.equal(new Set(first.values.map(([, value]) => value)).size, 3, 'never the same value twice');
  keepCommentsCheap(videoIn(first, true));
  assert.equal(first.values.length, 3, 'nothing while paused');
  keepCommentsCheap(videoIn(second));
  assert.equal(first.values.at(-1)[1], null, 'the old layer is left as it was');
  keepCommentsCheap(null);
  assert.equal(second.values.at(-1)[1], null);
  keepCommentsCheap(null);
  assert.equal(second.values.length, 2);
});

test('the playing icon of a Bilibili playlist is hidden only while frames are generated', async () => {
  const styles = [];
  globalThis.document = {
    getElementById: id => styles.find(style => style.id === id) ?? null,
    createElement: () => ({ remove() { styles.splice(styles.indexOf(this), 1); } }),
    head: { appendChild: style => styles.push(style) },
  };
  const previous = globalThis.location;
  try {
    for (const hostname of ['www.youtube.com', 'notbilibili.com', 'bilibili.com.example.org']) {
      globalThis.location = { hostname };
      hideBilibiliPlayingIcon(true);
      assert.equal(styles.length, 0, hostname);
    }
    globalThis.location = { hostname: 'www.bilibili.com' };
    hideBilibiliPlayingIcon(true);
    hideBilibiliPlayingIcon(true);
    assert.equal(styles.length, 1, 'a restart adds no second one');
    assert.match(styles[0].textContent, /^\.video-pod \.playing-gif \{ visibility: hidden/);
    hideBilibiliPlayingIcon(false);
    hideBilibiliPlayingIcon(false);
    assert.equal(styles.length, 0);
  } finally {
    globalThis.location = previous;
    delete globalThis.document;
  }
});
