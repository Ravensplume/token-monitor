'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createContextBarOverlay } = require('../../src/electron/contextBar/overlay');
const { placeBar, placeCard } = require('../../src/electron/contextBar/placement');

function display(workArea, scale = 1) {
  function convert(rect, ratio) {
    return Object.fromEntries(Object.entries(rect).map(([key, value]) => [key, Math.round(value * ratio)]));
  }
  return {
    screenToDipRect: (_, rect) => convert(rect, 1 / scale),
    dipToScreenRect: (_, rect) => convert(rect, scale),
    getDisplayMatching: () => ({ workArea })
  };
}
const rect = { x: 0, y: 0, width: 1000, height: 800 };
const screen = display(rect);
const anchor = { x: 250, y: 710, width: 340, height: 28 };
const target = { rect, anchor, mode: 'auto' };

function translateWindow(win) {
  const b = win.getBounds();
  return (dx,dy) => {
    win.setBounds({ ...b, x:b.x+dx, y:b.y+dy });
    return true;
  };
}

test('both automatic and locked strips fit the same compact safe rectangle', () => {
  const place = (patch, mode = 'auto') => placeBar(screen, { ...target, mode, anchor: { ...anchor, ...patch } }, {});
  assert.deepEqual(place({}).bar, { x: 250, y: 712, width: 340, height: 24 });
  assert.equal(place({ width: 80 }).bar.width, 80);
  assert.equal(place({ width: 79 }), null);
  assert.equal(place({ width: 79 }, 'locked'), null);
  assert.equal(place({ width: 80 }, 'locked').bar.width, 80);
  assert.equal(place({ width: 156 }, 'locked').bar.width, 156);
  assert.equal(place({ height: 23 }), null);
  assert.equal(placeBar(screen, { ...target, anchor: null }, {}), null);
  assert.equal(place({ x: 970 }), null);
});

test('negative secondary desktop coordinates, physical scaling and taskbar clipping', () => {
  for (const scale of [1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 3]) {
    const work = { x: -1280, y: -200, width: 1280, height: 1000 };
    const secondary = display(work, scale);
    const scaled = {
      rect: secondary.dipToScreenRect(null, { ...work, width: 1800, height: 1100 }),
      anchor: secondary.dipToScreenRect(null, { x: -200, y: 776, width: 264, height: 28 })
    };
    assert.deepEqual(placeBar(secondary, scaled, {}), {
      bar: { x: -200, y: 776, width: 200, height: 24 }, visible: work
    });
  }
});

test('a temporarily undersized anchor recovers on DPI change without a new session update', async t => {
  const { overlay, windows, desktop } = fixture(t);
  overlay.show(state);
  await windows[0].loaded();
  t.mock.timers.tick(300);
  await windows[1].loaded();
  Object.assign(desktop, display(rect, 1.75));
  desktop.emit('display-metrics-changed');
  assert.ok(windows.every(w => w.isDestroyed()));
  const queries = desktop.getCursorScreenPoint.mock.callCount();
  t.mock.timers.tick(500);
  assert.equal(desktop.getCursorScreenPoint.mock.callCount(), queries);
  Object.assign(desktop, display(rect, 1));
  desktop.emit('display-metrics-changed');
  assert.equal(windows.length, 3);
  await windows[2].loaded();
  assert.deepEqual(windows[2].bounds, { x: 250, y: 712, width: 340, height: 24 });
  t.mock.timers.tick(300);
  assert.deepEqual(windows[3].bounds, { x: 248, y: 326, width: 344, height: 376 });
  overlay.show({ visible: false });
  for (const event of ['display-metrics-changed', 'display-added', 'display-removed']) {
    assert.equal(desktop.listenerCount(event), 0);
    desktop.emit(event);
  }
  assert.equal(windows.length, 4);
});

test('manual offsets stay in logical units across live scaling changes', async t => {
  const { overlay, windows, desktop } = fixture(t);
  const frame = { ...state, rect: { ...rect, width: 1600, height: 1200 }, anchor: null };
  overlay.configure({ manual: true, offsetX: -20, offsetY: -10 });
  Object.assign(desktop, display(frame.rect, 1));
  overlay.show(frame);
  await windows[0].loaded();
  assert.deepEqual(windows[0].bounds, { x: 1204, y: 1094, width: 360, height: 24 });
  Object.assign(desktop, display({ ...rect, width: 800, height: 600 }, 2));
  desktop.emit('display-metrics-changed');
  assert.equal(windows.length, 1);
  assert.deepEqual(windows[0].bounds, { x: 404, y: 494, width: 360, height: 24 });
});

test('reconnecting a second monitor restores a negative-origin target at its own scale', async t => {
  const { overlay, windows, desktop } = fixture(t);
  const secondary = display({ ...rect, x: -1000 }, 1.5);
  const next = { ...state, dpi: 144,
    rect: secondary.dipToScreenRect(null, { ...rect, x: -1000 }),
    anchor: secondary.dipToScreenRect(null, { ...anchor, x: -750 }) };
  overlay.show(next);
  overlay.show(next);
  assert.equal(windows.length, 0);
  Object.assign(desktop, secondary);
  desktop.emit('display-added');
  assert.equal(windows.length, 1);
  await windows[0].loaded();
  assert.deepEqual(windows[0].bounds, { x: -750, y: 712, width: 340, height: 24 });
  assert.equal(desktop.listenerCount('display-added'), 1);
  Object.assign(desktop, screen);
  desktop.emit('display-removed');
  assert.ok(windows[0].isDestroyed());
  overlay.dispose();
  assert.equal(desktop.listenerCount('display-added'), 0);
});

test('manual offsets are in DIP relative to the visible window and cannot leave it', () => {
  const manual = { ...target, anchor: null, rect: { x: 125, y: 60, width: 600, height: 1000 } };
  const position = (offsetX, offsetY) => placeBar(screen, manual, { manual: true, offsetX, offsetY }).bar;
  assert.deepEqual(position(-50, 12), { x: 299, y: 716, width: 360, height: 24 });
  assert.deepEqual(position(999, -999), { x: 365, y: 60, width: 360, height: 24 });
  assert.deepEqual(position(-999, 999), { x: 125, y: 776, width: 360, height: 24 });
});

test('hover centers just above the strip, flips only when necessary, and stays in Codex', () => {
  const { bar, visible } = placeBar(screen, target, {});
  assert.deepEqual(placeCard(bar, visible, 376), { x: 248, y: 326, width: 344, height: 376 });
  assert.deepEqual(placeCard({ ...bar, width: 116, y: 164 }, visible, 154),
    { x: 136, y: 0, width: 344, height: 154 });
  assert.deepEqual(placeCard({ ...bar, width: 116, y: 163 }, visible, 154),
    { x: 136, y: 197, width: 344, height: 154 });
  assert.deepEqual(placeCard({ ...bar, x: 0, width: 100, y: 10 }, visible, 320),
    { x: 0, y: 44, width: 344, height: 320 });
  assert.deepEqual(placeCard({ ...bar, x: 900, width: 100 }, visible, 154),
    { x: 656, y: 548, width: 344, height: 154 });
  assert.equal(placeCard(bar, visible, 720), null);
  assert.equal(placeCard(bar, { ...visible, width: 300 }, 320), null);
});

const time = Date.UTC(2026, 11, 12, 1, 30);
const analysis = {
  updatedAt: time, counts: { toolOutput: 4, user: 2, assistant: 2, toolCall: 1, instructions: 1, secret: 'private' },
  total: 10, context: { contextTokens: 35, contextWindow: 100, file: 'private' },
  reasons: ['image', 'reasoning', 'private'], secret: 'private'
};
const state = { ...target, visible: true, status: 'partial', analysis, title: 'private' };

function fixture(t, layerFactory, readCost, readWeeklyRemaining) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: time });
  const windows = [];
  const cursor = { x: 440, y: 720 };
  const desktop = Object.assign(new EventEmitter(), screen, {
    getCursorScreenPoint: t.mock.fn(() => cursor)
  });
  const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: false });
  const powerMonitor = new EventEmitter();
  class Window extends EventEmitter {
    constructor(options) {
      super();
      windows.push(this);
      this.options = options;
      this.topmost = options.alwaysOnTop;
      this.restoreAttempts = 0;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {}, ipc: new EventEmitter(),
        send: (channel, data, ticket) => {
          assert.equal(channel, 'context-bar:display');
          this.ticket = ticket;
          this.messages = (this.messages || 0) + 1;
          this.data = data;
        },
        setWindowOpenHandler: fn => { this.open = fn; }
      });
    }
    setBounds(bounds) { this.bounds = bounds; }
    getBounds() { return this.bounds; }
    setIgnoreMouseEvents(ignore) { this.ignoresMouse = ignore; }
    setOpacity(value) { this.opacity = value; }
    getOpacity() { return this.opacity ?? 1; }
    hide() { this.visible = false; }
    loadFile() { return new Promise(resolve => { this.loaded = resolve; }); }
    showInactive() { this.visible = true; this.shows = (this.shows || 0) + 1; }
    isVisible() { return !!this.visible; }
    isAlwaysOnTop() { return this.topmost; }
    setAlwaysOnTop(value) {
      this.restoreAttempts++;
      if (this.shellBusy) throw new Error('shell is restoring');
      this.topmost = value;
    }
    isDestroyed() { return !!this.destroyed; }
    destroy() { this.destroyed = true; this.visible = false; this.emit('closed'); }
  }
  const overlay = createContextBarOverlay({ electron: { BrowserWindow: Window, nativeTheme, screen: desktop, powerMonitor }, layerFactory, readCost, readWeeklyRemaining });
  t.after(() => overlay.dispose());
  return { overlay, windows, cursor, desktop, nativeTheme, powerMonitor };
}

test('weekly balance updates on a quiet strip and stays separate from the hover cache hit rate', async t => {
  let percent = 68;
  const { overlay, windows, cursor } = fixture(t, undefined, undefined, () => percent);
  const current = { ...state, analysis: { ...analysis, metrics: { cacheHitRate: 0.812 } } };
  overlay.show(current);
  const [strip] = windows;
  await strip.loaded();
  assert.equal(strip.data.weeklyRemaining, 68);
  Object.assign(cursor, { x:strip.bounds.x + 10, y:strip.bounds.y + 10 });
  t.mock.timers.tick(400);
  const card = windows[1];
  await card.loaded();
  assert.equal(card.data.cacheHitRate, 0.812);
  assert.equal(card.data.weeklyRemaining, undefined);
  for (const value of [0, 100, 74.5, null, NaN, -1, 102]) {
    percent = value;
    t.mock.timers.tick(1100);
    assert.equal(strip.data.weeklyRemaining, value >= 0 && value <= 100 ? value : null);
    assert.equal(card.data.cacheHitRate, 0.812);
    assert.equal(windows[0], strip);
  }
  percent = 12;
  overlay.configure({ showCache: false });
  t.mock.timers.tick(1100);
  assert.equal(strip.data.weeklyRemaining, null);
  assert.equal(card.data.cacheHitRate, 0.812);
});

test('only the hovered detail receives the formatted cost and refreshes when collection catches up', async t => {
  let cost = '$18.11', reads = 0;
  const { overlay, windows, cursor } = fixture(t, undefined, () => { reads++; return cost; });
  cursor.x = 0;
  overlay.show(state);
  const [strip] = windows;
  await strip.loaded();
  t.mock.timers.tick(1100);
  assert.equal(reads, 0);
  Object.assign(cursor, { x:strip.bounds.x + 10, y:strip.bounds.y + 10 });
  t.mock.timers.tick(400);
  const card = windows[1];
  await card.loaded();
  assert.equal(card.data.sessionCost, '$18.11');
  assert.ok(!strip.data.sessionCost);
  cost = '$20.22';
  t.mock.timers.tick(1100);
  assert.equal(card.data.sessionCost, '$20.22');
  cost = null;
  t.mock.timers.tick(1100);
  assert.equal(card.data.sessionCost, null);
  cursor.x = 30;
  t.mock.timers.tick(200);
  const left = reads;
  t.mock.timers.tick(1500);
  assert.equal(reads, left);
});

test('activity belongs only to the hover and its warning never controls the strip', async t => {
  const { overlay, windows, cursor } = fixture(t);
  const update = compactions => overlay.show({ ...state,analysis: { ...state.analysis,
    activity: { workMs: 187000,compactions,partialTime:false,partialCount:false,secret:'not-for-display' } } });
  const prefs = { showUsage:false,showUsageWarning:false,showCompactionWarning:true,compactionThreshold:3 };
  overlay.configure(prefs);
  update(2);
  const [strip] = windows;
  await strip.loaded();
  Object.assign(cursor,{x:strip.bounds.x+10,y:strip.bounds.y+10});
  t.mock.timers.tick(400);
  const detail = windows[1];
  await detail.loaded();
  assert.equal(detail.data.activity.workMs,187000);
  assert.equal(detail.data.activity.warning,false);
  update(3);
  assert.equal(detail.data.activity.warning,true);
  assert.equal(strip.data.activity,undefined);
  assert.equal(strip.data.usageWarning,false);
  assert.ok(!JSON.stringify(detail.data).includes('not-for-display'));
  overlay.configure({...prefs,compactionThreshold:4});
  assert.equal(detail.data.activity.warning,false);
  update(5);
  assert.equal(detail.data.activity.warning,true);
  overlay.configure({...prefs,showCompactionWarning:false});
  assert.equal(detail.data.activity.warning,false);
  assert.equal(detail.data.activity.compactions,5);
});

test('isolated passive window receives only allowlisted display data and follows theme', async t => {
  const { overlay, windows, nativeTheme, desktop } = fixture(t);
  overlay.show(state);
  const [strip] = windows;
  assert.ok(overlay.owns(strip));
  assert.ok(!overlay.owns(null));
  assert.ok(!strip.isVisible());
  assert.equal(strip.options.focusable, false);
  assert.equal(strip.options.skipTaskbar, true);
  assert.equal(strip.options.transparent, true);
  assert.ok(strip.ignoresMouse);
  const { sandbox, contextIsolation, nodeIntegration } = strip.options.webPreferences;
  assert.ok(sandbox && contextIsolation && !nodeIntegration);
  assert.equal(strip.open().action, 'deny');
  await strip.loaded();
  assert.ok(strip.isVisible());
  assert.doesNotMatch(JSON.stringify(strip.data), /private|rect|anchor|windowId/);
  assert.deepEqual(strip.data.counts, [4, 2, 2, 1, 1]);
  assert.deepEqual(strip.data.segments, [4, 2, 2, 1, 1, 25, 65]);
  assert.deepEqual(strip.data.reasons, ['image', 'reasoning']);
  assert.equal(strip.data.dark, false);
  nativeTheme.shouldUseDarkColors = true;
  nativeTheme.emit('updated');
  assert.equal(strip.data.dark, true);
  overlay.configure({ theme: 'light', language: 'en' });
  assert.equal(strip.data.dark, false);
  assert.equal(strip.data.locale, 'en');
  overlay.close();
  assert.ok(!overlay.owns(strip));
  assert.ok(strip.isDestroyed());
  assert.equal(nativeTheme.listenerCount('updated'), 0);
  assert.equal(desktop.listenerCount('display-metrics-changed'), 0);
  t.mock.timers.tick(500);
  assert.equal(desktop.getCursorScreenPoint.mock.callCount(), 0);
});

test('usage warning follows unrounded context occupancy and clears on compaction or lost capacity', async t => {
  const { overlay, windows } = fixture(t);
  const update = (contextTokens, contextWindow = 10000) => overlay.show({
    ...state, analysis: { ...analysis, context: { contextTokens, contextWindow } }
  });
  overlay.configure({ usageThreshold: 85, showUsageWarning: true });
  update(8499);
  const [strip] = windows;
  await strip.loaded();
  assert.equal(strip.data.usageThreshold, 85);
  assert.equal(strip.data.usageWarning, false);
  update(8500);
  assert.equal(strip.data.usageWarning, true);
  overlay.configure({ usageThreshold: 86, showUsageWarning: true });
  assert.equal(strip.data.usageThreshold, 86);
  assert.equal(strip.data.usageWarning, false);
  update(10001);
  assert.equal(strip.data.usageWarning, true);
  overlay.configure({ usageThreshold: 86, showUsageWarning: false });
  assert.equal(strip.data.usageThreshold, null);
  assert.equal(strip.data.usageWarning, false);
  overlay.configure({ usageThreshold: 86, showUsageWarning: true });
  assert.equal(strip.data.usageWarning, true);
  update(2200);
  assert.equal(strip.data.usageWarning, false);
  update(9000, null);
  assert.equal(strip.data.usageWarning, false);
  update(null);
  assert.equal(strip.data.usageWarning, false);
  assert.equal(windows.length, 1);
});

test('language changes update the existing strip and hovered detail with the resolved app locale', async t => {
  const { overlay, windows, cursor } = fixture(t);
  overlay.show(state);
  const [strip] = windows;
  await strip.loaded();
  Object.assign(cursor, { x: strip.bounds.x + 5, y: strip.bounds.y + 5 });
  t.mock.timers.tick(300);
  const card = windows[1];
  await card.loaded();
  for (const language of ['zh-TW', 'ko', 'ja', 'es', 'pt-BR', 'en', 'zh-CN', 'unsupported']) {
    overlay.configure({ language });
    const expected = language === 'unsupported' ? 'en' : language;
    assert.equal(strip.data.locale, expected);
    assert.equal(card.data.locale, expected);
    assert.ok(strip.isVisible() && card.isVisible());
    assert.equal(windows.length, 2);
    assert.deepEqual(strip.data.segments, [4, 2, 2, 1, 1, 25, 65]);
  }
});

test('whole-window chart reserves free space and scales excess estimates without negative other', async t => {
  const { windows, overlay } = fixture(t);
  const show = (used, capacity) => overlay.show({ ...state, analysis: { ...analysis,
    context: capacity ? { contextTokens: used, contextWindow: capacity } : null } });
  show(5, 20);
  const [strip] = windows;
  await strip.loaded();
  assert.deepEqual(strip.data.segments, [2, 1, 1, 0.5, 0.5, 0, 15]);
  assert.equal(strip.data.adjusted, true);
  assert.deepEqual(analysis.counts, { toolOutput: 4, user: 2, assistant: 2, toolCall: 1, instructions: 1, secret: 'private' });
  show(10, 10);
  assert.deepEqual(strip.data.segments, [4, 2, 2, 1, 1, 0, 0]);
  show(25, 20);
  assert.deepEqual(strip.data.segments, [4, 2, 2, 1, 1, 15, 0]);
  assert.equal(strip.data.used, 25);
  show(25, 8);
  assert.equal(strip.data.adjusted, false);
  assert.deepEqual(strip.data.segments, [4, 2, 2, 1, 1, 15, 0]);
  show(null, null);
  assert.equal(strip.data.segments, null);
  assert.equal(strip.data.capacity, null);
});

test('image-only usage goes to other but a failed rollback has no recoverable chart', async t => {
  const { windows, overlay } = fixture(t);
  const snapshot = { ...analysis, total: null, counts: null, metrics: null };
  overlay.show({ ...state, status: 'unavailable', analysis: { ...snapshot, reasons: ['image'] } });
  await windows[0].loaded();
  assert.deepEqual(windows[0].data.segments, [0, 0, 0, 0, 0, 35, 65]);
  overlay.show({ ...state, status: 'unavailable', analysis: { ...snapshot, scope: 'unknown', reasons: ['rollback'] } });
  assert.equal(windows[0].data.segments, null);
});

test('a verified meter survives missing breakdown, previous measurements cannot raise a fresh warning', async t => {
  const {windows,overlay}=fixture(t);
  overlay.configure({showUsageWarning:true,usageThreshold:85});
  const snap={...analysis,total:null,counts:null,scope:'unknown',meterStatus:'current',measuredAt:time,
    reasons:['compaction'],context:{contextTokens:93,contextWindow:100}};
  overlay.show({...state,status:'unavailable',analysis:snap});
  await windows[0].loaded();
  const [strip]=windows;
  assert.equal(strip.data.meterOnly,true);
  assert.deepEqual(strip.data.segments,[93,7]);
  assert.equal(strip.data.usageWarning,true);
  for(const meterStatus of ['previous','inherited']){
    overlay.show({...state,status:'unavailable',analysis:{...snap,meterStatus,updatedAt:time,measuredAt:time-6000000}});
    assert.equal(strip.data.usageWarning,false);
    assert.equal(strip.data.old,true);
    assert.deepEqual(strip.data.segments,[93,7]);
    assert.equal(strip.data.meterOnly,true);
  }
  overlay.show({...state,status:'unavailable',analysis:{...snap,context:null,measuredAt:null}});
  assert.equal(strip.data.segments,null);
  assert.equal(strip.data.usageWarning,false);
});

test('a delayed high reading cannot trigger the overlay warning but a newer one can', async t => {
  const { ContextHistory } = require('../../src/electron/contextBar/history');
  const history = new ContextHistory({}, text => text.length);
  const { overlay, windows } = fixture(t);
  overlay.configure({ showUsageWarning: true, usageThreshold: 85 });
  function report(offset, total, cached) {
    history.apply({
      type: 'event_msg', timestamp: new Date(time + offset).toISOString(),
      payload: { type: 'token_count', info: { model_context_window: 200,
        last_token_usage: { total_tokens: total, input_tokens: 100, cached_input_tokens: cached } } }
    });
    overlay.show({ ...state, analysis: history.result(time) });
  }
  report(-1000, 120, 75);
  const [strip] = windows;
  await strip.loaded();
  assert.equal(strip.data.usageWarning, false);
  report(-2000, 180, 25);
  assert.equal(strip.data.usageWarning, false);
  assert.equal(strip.data.used, 120);
  assert.equal(strip.data.cacheHitRate, 0.75);
  report(0, 180, 25);
  assert.equal(strip.data.usageWarning, true);
  assert.equal(strip.data.used, 180);
  assert.equal(strip.data.cacheHitRate, 0.25);
});

test('only current rate is shown, zero cache is measured, no stale metrics after selection change', async t => {
  const { windows, overlay } = fixture(t);
  overlay.show({ ...state, analysis: { ...analysis,
    metrics: { cacheHitRate: 0, tokPerSec: 42, sampledAt: time, secret: 'private' } } });
  const [strip] = windows;
  await strip.loaded();
  assert.equal(strip.data.tokPerSec, 42);
  assert.equal(strip.data.cacheHitRate, 0);
  assert.doesNotMatch(JSON.stringify(strip.data), /secret|private/);
  t.mock.timers.tick(59900);
  assert.equal(strip.data.tokPerSec, 42);
  t.mock.timers.tick(100);
  assert.equal(strip.data.tokPerSec, null);
  assert.equal(strip.data.cacheHitRate, 0);
  overlay.show({ ...state, status: 'unbound', analysis: null });
  await windows.at(-1).loaded();
  assert.equal(windows.at(-1).data.cacheHitRate, null);
  assert.equal(windows.at(-1).data.segments, null);
});

test('a parked strip drops old data and only reveals the latest confirmed frame', async t => {
  const { overlay, windows, desktop } = fixture(t);
  overlay.show(state);
  const [strip] = windows;
  await strip.loaded();
  t.mock.timers.tick(300);
  const card = windows[1];
  await card.loaded();
  overlay.show({ visible: false });
  assert.ok(card.isDestroyed());
  assert.equal(strip.data, null);
  assert.ok(strip.isVisible() && !strip.isDestroyed() && strip.ignoresMouse);
  assert.equal(strip.opacity, 0);
  assert.equal(desktop.listenerCount('display-added'), 0);
  const { ipc, mainFrame } = strip.webContents;
  const ack = (ticket, senderFrame = mainFrame) => ipc.emit('context-bar:painted', { senderFrame }, ticket);
  overlay.show({ ...state, status: 'loading', analysis: null });
  const pending = strip.ticket;
  assert.equal(strip.opacity, 0);
  overlay.show({ ...state, analysis: { ...analysis, context: { contextTokens: 89, contextWindow: 100 } } });
  assert.equal(windows.length, 2);
  assert.equal(strip.data.used, 89);
  ack(pending);
  ack(strip.ticket, {});
  t.mock.timers.tick(300);
  assert.equal(strip.opacity, 0);
  assert.equal(windows.length, 2);
  const fresh = strip.ticket;
  ack(fresh);
  assert.equal(strip.opacity, 1);
  assert.equal(strip.shows, 1, 'do not restart the native show transition');
  overlay.show({ visible: false });
  ack(fresh);
  assert.equal(strip.opacity, 0);
  t.mock.timers.tick(15000);
  assert.ok(strip.isDestroyed());
});

test('a short fade belongs to the resumed strip, never to normal updates or a superseded frame', () => {
  const ipcRenderer = new EventEmitter();
  const painted = [];
  const frames = [];
  const animations = [];
  let reduced = false;
  let content = null;
  const main = {
    replaceChildren() { content = null; },
    animate(keys, options) {
      const entry = { keys, options, cancelled: false, cancel() { this.cancelled = true; } };
      animations.push(entry);
      return entry;
    }
  };
  ipcRenderer.send = (channel, id) => { if (channel === 'context-bar:painted') painted.push(id); };
  const contextBridge = { exposeInMainWorld(_, bridge) { bridge.onDisplay(data => { content = data; }); } };
  const source = require('node:fs').readFileSync(require.resolve('../../src/electron/contextBar/overlayPreload'), 'utf8');
  require('node:vm').runInNewContext(source, {
    require: () => ({ contextBridge, ipcRenderer }),
    document: { querySelector: selector => selector === 'main' ? main : null },
    MutationObserver: class { observe() {} },
    requestAnimationFrame: fn => frames.push(fn),
    matchMedia: () => ({ matches: reduced })
  });
  const display = (data, id) => ipcRenderer.emit('context-bar:display', {}, data, id);
  const flush = () => { while (frames.length) frames.shift()(); };
  display({ total: 1 });
  assert.equal(animations.length, 0);
  display(null);
  display({ total: 2 }, 1);
  assert.equal(animations.length, 1);
  assert.equal(animations[0].keys[0].opacity, 0);
  assert.equal(animations[0].keys.at(-1).opacity, 1);
  assert.equal(animations[0].options.easing, 'ease-in-out');
  assert.equal(animations[0].options.duration, 55);
  display(null);
  flush();
  assert.equal(content, null);
  assert.ok(animations[0].cancelled);
  assert.deepEqual(painted, []);
  display({ total: 3 }, 2);
  flush();
  display({ total: 4 });
  assert.equal(content.total, 4);
  assert.equal(animations.length, 2);
  assert.deepEqual(painted, [2]);
  display(null);
  reduced = true;
  display({ total: 5 }, 3);
  flush();
  assert.equal(animations.length, 2);
  assert.deepEqual(painted, [2, 3]);
});

test('an idle strip cannot receive hover or flash after repeated focus loss', async t => {
  const { overlay, windows, desktop } = fixture(t);
  overlay.show(state);
  const [strip] = windows;
  await strip.loaded();
  overlay.show({ visible: false });
  const checks = desktop.getCursorScreenPoint.mock.callCount();
  t.mock.timers.tick(8000);
  overlay.show({ visible: false });
  assert.equal(strip.opacity, 0);
  assert.equal(strip.data, null);
  assert.equal(windows.length, 1);
  assert.equal(desktop.getCursorScreenPoint.mock.callCount(), checks);
  t.mock.timers.tick(7000);
  assert.ok(strip.isDestroyed());
});

test('parking fails closed when the native window stays opaque', async t => {
  const { overlay, windows } = fixture(t);
  overlay.show(state);
  const [strip] = windows;
  await strip.loaded();
  strip.setOpacity = () => {};
  overlay.show({visible:false});
  assert.ok(strip.isDestroyed());
});

test('a verified drag translates the strip without repainting, then reconciles the real anchor', async t => {
  let x = 20, moving = true;
  const { overlay, windows, cursor } = fixture(t, () => ({
    place: () => true, clear: () => true, local: () => 1,
    beginMove: translateWindow, dragPosition: () => ({ ...rect, x, moving })
  }));
  const followed = { ...state, dpi:96, layer:{ windowId:'11:22', background:false } };
  overlay.show(followed);
  const [strip] = windows;
  await strip.loaded();
  overlay.show({ visible:false, moving:true });
  assert.equal(strip.bounds.x, anchor.x + x);
  assert.equal(strip.opacity, 1);
  x = 90;
  t.mock.timers.tick(40);
  assert.equal(strip.bounds.x, anchor.x + x);
  assert.equal(strip.messages, 1);
  moving = false;
  t.mock.timers.tick(90);
  const fresh = { ...followed, rect:{ ...rect, x }, anchor:{ ...anchor, x:anchor.x+x+3 } };
  overlay.show({ ...fresh, status:'loading', analysis:null });
  assert.equal(strip.messages, 1);
  cursor.x = 0;
  overlay.show(fresh);
  assert.equal(strip.bounds.x, anchor.x+x+3);
  assert.equal(strip.shows, 1);
  assert.equal(strip.messages, 1);
  assert.equal(windows.length, 1);
  assert.ok(!strip.isDestroyed());
});

test('release keeps the physical placement through refreshes, including follow-up drags', async t => {
  let x=0, y=0, moving=false, valid=true;
  const { overlay, windows, desktop } = fixture(t, () => ({
    place: () => valid,
    dragPosition: () => ({...frame, x, y, moving}),
    beginMove: win => {
      const start=win.getBounds();
      return (dx,dy) => {
        win.bounds={...start,x:start.x+dx/1.75,y:start.y+dy/1.75};
        return true;
      };
    }
  }));
  Object.assign(desktop, display(rect, 1.75));
  const frame = desktop.dipToScreenRect(null,rect);
  const current = () => ({ ...state, dpi:168, rect:{...frame,x,y},
    anchor:{x:330+x,y:740+y,width:557,height:60}, layer:{windowId:'11:22',background:false} });
  overlay.show(current());
  const [strip] = windows;
  await strip.loaded();
  const reset = t.mock.method(strip, 'setBounds');
  for (let i=0;i<12;i++) {
    x+=17; y+=5; moving=true;
    overlay.show({visible:false,moving:true});
    moving=false;
    t.mock.timers.tick(36);
    const before = strip.getBounds();
    overlay.show({ ...current(),status:'loading',analysis:null });
    t.mock.timers.tick(15);
    overlay.show(current());
    overlay.show(current());
    assert.deepEqual(strip.getBounds(),before);
    assert.equal(strip.messages,1);
    assert.equal(strip.opacity,1);
  }
  assert.equal(reset.mock.callCount(),0);
  overlay.show({...current(),analysis:{...analysis,context:{contextTokens:45,contextWindow:100}}});
  assert.equal(strip.data.used,45);
  assert.equal(reset.mock.callCount(),0);
  valid=false;
  overlay.show(current());
  assert.equal(strip.opacity,0);
});

test('a two pixel change at release can keep a safe strip but must respect a smaller gap', async t => {
  let x=0;
  const { overlay, windows, desktop } = fixture(t, () => ({
    place: () => true, dragPosition: () => ({ ...frame, x, moving:true }),
    beginMove: () => () => true
  }));
  Object.assign(desktop, display(rect,1.75));
  const frame = desktop.dipToScreenRect(null,rect);
  const current = (offset = 0) => ({ ...state, dpi:168, rect:{...frame,x},
    anchor:{x:330+x+offset,y:740,width:557,height:60}, layer:{windowId:'11:22',background:false} });
  overlay.show(current());
  const [win] = windows;
  await win.loaded();
  const initial = desktop.dipToScreenRect(null,win.getBounds());
  assert.ok(initial.x >= 332 && initial.x + initial.width <= 885);
  const set = t.mock.method(win, 'setBounds');
  for (const offset of [-2,1,2,-1,0]) {
    x+=25;
    overlay.show({visible:false,moving:true});
    overlay.show(current(offset));
    assert.equal(set.mock.callCount(),0);
    assert.equal(win.messages,1);
  }
  x+=25;
  overlay.show({visible:false,moving:true});
  const changed = current();
  changed.anchor.width -= 30;
  overlay.show(changed);
  assert.equal(set.mock.callCount(),1);
  assert.ok(win.data.width < initial.width/1.75);
});

test('at 175% a full-width strip translates without resizing and cannot cross a work area edge', async t => {
  let x = 1;
  const calls = [];
  const { overlay, windows, desktop } = fixture(t, () => ({
    place: () => true,
    dragPosition: () => ({ ...frame, x, moving:true }),
    beginMove: () => (dx, dy) => { calls.push([dx,dy]); return true; }
  }));
  Object.assign(desktop, display(rect, 1.75));
  const frame = desktop.dipToScreenRect(null,rect);
  overlay.show({ ...state, dpi:168, rect:frame, anchor:{ x:330,y:740,width:557,height:60 },
    layer:{windowId:'11:22',background:false} });
  const [strip] = windows;
  await strip.loaded();
  const first = strip.bounds;
  overlay.show({ visible:false, moving:true });
  for (x=2; x<=20; x++) t.mock.timers.tick(8);
  assert.deepEqual(calls, Array.from({length:20},(_,i)=>[i+1,0]));
  assert.equal(strip.bounds,first);
  assert.equal(strip.messages,1);
  x=1400; t.mock.timers.tick(8);
  assert.equal(strip.opacity,0);
  assert.equal(calls.length,20);
});

test('a window location notification moves the active strip before the next tick and expires on detach', async t => {
  const callbacks = [];
  let cancelled = 0, x = 0;
  const { overlay, windows } = fixture(t, () => ({
    place: () => true, beginMove: translateWindow,
    dragPosition: () => ({ ...rect, x, moving:true }),
    watchLocation(id, notify) {
      assert.equal(id,'11:22');
      callbacks.push(notify);
      return () => { cancelled++; };
    }
  }));
  const followed = { ...state, dpi:96, layer:{ windowId:'11:22', background:false } };
  overlay.show(followed);
  const [strip] = windows;
  await strip.loaded();
  overlay.show(followed);
  assert.equal(callbacks.length, 1);
  x = 38;
  callbacks[0]();
  assert.equal(strip.bounds.x, anchor.x + 38);
  overlay.show({ visible:false });
  assert.equal(cancelled,1);
  callbacks[0]();
  assert.equal(strip.opacity,0);
  overlay.show({ ...followed, layer:{windowId:'11:22',background:true} });
  assert.equal(callbacks.length,1);
});

test('moving just the sidebar outside one display keeps the original visible fit', async t => {
  const { shift, live, callbacks, current, overlay, strip, reset } = await dragFixture(t);
  for (const x of [-80,-190,-245,-80]) {
    t.mock.timers.tick(20);
    shift(x);
    assert.equal(strip.opacity,1);
    assert.equal(strip.bounds.x,anchor.x+x);
  }
  live.moving=false;
  callbacks[0](true);
  overlay.show(current());
  assert.equal(reset.mock.callCount(),0);
  assert.equal(strip.messages,1);
});

test('transparent padding below the Windows strip does not cause an extra release fit',async t=>{
  let x=0,moving=true;
  const {overlay,windows}=fixture(t,()=>({
    place:()=>true,dragPosition:()=>({...rect,x,moving}),
    beginMove:win=>Object.assign((dx,dy)=>{
      win.bounds={ ...win.bounds, x:anchor.x+dx };
      return true;
    },{bounds:{...win.bounds,height:38}})
  }));
  const current=()=>({...state,rect:{...rect,x},anchor:{...anchor,x:anchor.x+x},dpi:96,
    layer:{windowId:'11:22',background:false}});
  overlay.show(current());
  const [win]=windows;
  await win.loaded();
  const reset=t.mock.method(win,'setBounds');
  x=27;
  overlay.show({visible:false,moving:true});
  moving=false;
  const next=current();
  next.anchor.y++;
  overlay.show(next);
  assert.equal(reset.mock.callCount(),0);
  assert.equal(win.opacity,1);
});

test('slow left-edge movement follows each physical pixel without a jump on release', async t => {
  const { shift, callbacks, live, overlay, current, strip, reset, desktop } = await dragFixture(t,120);
  const only={id:1,workArea:rect,bounds:rect,scaleFactor:1,displayFrequency:120};
  desktop.getDisplayMatching=()=>only;
  desktop.getAllDisplays=()=>[only];
  let width=anchor.width;
  const widths=[];
  for(const overflow of [...Array.from({length:95},(_,i)=>i),...Array.from({length:71},(_,i)=>93-i)]){
    t.mock.timers.tick(10);
    shift(-anchor.x-overflow);
    const b=strip.bounds;
    assert.ok(Math.abs(b.width-width)<=1, 'unexpected width jump: '+Math.abs(b.width-width));
    assert.ok(b.x>=0 && b.x<=4);
    assert.equal(b.x+b.width,anchor.width-overflow);
    assert.equal(strip.opacity,1);
    widths.push(b.width);
    width=b.width;
  }
  assert.ok(new Set(widths).size>=94);
  const last=strip.getBounds();
  live.moving=false;
  callbacks[0](true);
  overlay.show(current());
  t.mock.timers.tick(180);
  assert.deepEqual(strip.getBounds(),last);
  assert.equal(strip.messages,1);
  assert.equal(reset.mock.callCount(),0);
});

test('tiny reversals near a width boundary retain the same fit', async t => {
  const { shift,strip,desktop }=await dragFixture(t);
  const only={id:1,workArea:rect,bounds:rect,scaleFactor:1,displayFrequency:60};
  desktop.getDisplayMatching=()=>only;
  desktop.getAllDisplays=()=>[only];
  const widths=[];
  for(const overflow of [33,31,32,30,33,31,32,30]){
    t.mock.timers.tick(20);
    shift(-anchor.x-overflow);
    widths.push(strip.bounds.width);
  }
  assert.equal(new Set(widths).size,1);
  assert.ok(anchor.width-widths[0]<=37);
});

test('a partial left edge fits inside the live gap, reopens during the same drag and never loads', async t => {
  const { shift, live, callbacks, current, overlay, strip, reset, desktop } = await dragFixture(t);
  const only={id:1, workArea:rect, bounds:rect, scaleFactor:1, displayFrequency:60};
  desktop.getDisplayMatching=()=>only;
  desktop.getAllDisplays=()=>[only];
  const widths=[];
  for(const x of [-225,-251,-255,-266,-273,-279,-510,-500,-239,-130]){
    t.mock.timers.tick(20);
    shift(x);
    const b=strip.bounds;
    assert.equal(strip.opacity,1);
    assert.ok(b.width>=80 && b.x>=0 && b.x>=anchor.x+x);
    assert.equal(b.x+b.width,anchor.x+anchor.width+x);
    widths.push(b.width);
  }
  assert.deepEqual(widths.slice(1,6),[339,335,324,317,311]);
  assert.equal(strip.bounds.width,anchor.width);
  live.moving=false;
  callbacks[0](true);
  overlay.show(current());
  assert.equal(strip.messages,1);
  assert.equal(reset.mock.callCount(),0);
});

test('a narrowed landing survives release, data changes and the next drag without a second fit', async t => {
  const {shift,live,callbacks,current,overlay,strip,reset,desktop}=await dragFixture(t);
  const only={id:1,workArea:rect,bounds:rect,scaleFactor:1,displayFrequency:60};
  desktop.getDisplayMatching=()=>only;
  desktop.getAllDisplays=()=>[only];
  shift(-272);
  const narrowed=strip.getBounds();
  live.moving=false;
  callbacks[0](true);
  const next=current();
  overlay.show({...next,analysis:null,status:'loading'});
  assert.equal(strip.opacity,1);
  assert.equal(strip.messages,1);
  overlay.show(next);
  assert.equal(strip.opacity,1);
  assert.deepEqual(strip.getBounds(),narrowed);
  assert.equal(strip.messages,1);
  assert.equal(reset.mock.callCount(),0);
  assert.equal(strip.data.used,35);
  overlay.show({...next,analysis:{...analysis,context:{contextTokens:49,contextWindow:100}}});
  assert.equal(strip.data.used,49);
  assert.equal(reset.mock.callCount(),0);
  live.moving=true;
  shift(-90);
  assert.equal(strip.bounds.x,160);
  assert.equal(strip.bounds.width,340);
  assert.equal(strip.opacity,1);
  live.moving=false;
  callbacks[0](true);
  overlay.show(current());
  assert.equal(reset.mock.callCount(),0);
});

test('a left-edge excursion can rejoin the same verified drag before mouse-up', async t => {
  const { shift, live, callbacks, current, overlay, strip, reset, desktop } = await dragFixture(t);
  const only = {id:1, workArea:rect, bounds:rect, scaleFactor:1, displayFrequency:60};
  desktop.getDisplayMatching=()=>only;
  desktop.getAllDisplays=()=>[only];
  shift(-200);
  t.mock.timers.tick(20);
  shift(-511); // only 79 DIP remain
  assert.equal(strip.opacity,0);
  assert.equal(strip.bounds.x,50);
  shift(-610); // fully outside, still held
  t.mock.timers.tick(24);
  shift(-480); // return into a safe but still narrow gap
  assert.equal(strip.opacity,1);
  assert.ok(strip.bounds.x>=0 && strip.bounds.width>=80);
  t.mock.timers.tick(20);
  shift(-175);
  assert.equal(strip.opacity,1);
  assert.equal(strip.bounds.x,75);
  live.moving=false;
  callbacks[0](true);
  overlay.show(current());
  assert.equal(strip.messages,1);
  assert.equal(reset.mock.callCount(),0);
});

for (const stop of ['focus','release','invalidation','display']) {
  test(`an interrupted edge excursion clears its contents on ${stop}`, async t => {
    const {shift,live,callbacks,overlay,strip,desktop}=await dragFixture(t);
    const only={id:1,workArea:rect,bounds:rect,scaleFactor:1,displayFrequency:60};
    desktop.getDisplayMatching=()=>only;
    desktop.getAllDisplays=()=>[only];
    shift(-150);
    shift(-520);
    assert.equal(strip.opacity,0);
    if(stop==='focus') { live.valid=false; callbacks[0](); }
    if(stop==='release') { live.moving=false; callbacks[0](true); }
    if(stop==='invalidation') overlay.show({visible:false});
    if(stop==='display') desktop.emit('display-metrics-changed');
    live.valid=true;
    live.x=-180;
    callbacks[0]();
    assert.equal(strip.opacity,0);
    assert.equal(strip.data,null);
  });
}

test('returning from a clipped start restores the full width at the newly verified gap',async t=>{
  let x=-150, moving=false;
  const {overlay,windows}=fixture(t,()=>({
    place:()=>true,dragPosition:()=>({...rect,x,moving}),beginMove:translateWindow
  }));
  const current=()=>({...state,dpi:96,rect:{...rect,x},
    anchor:{...anchor,x:100+x},layer:{windowId:'11:22',background:false}});
  overlay.show(current());
  const [strip]=windows;
  await strip.loaded();
  assert.equal(strip.bounds.width,290);
  x=0; moving=true;
  overlay.show({visible:false,moving:true});
  moving=false;
  t.mock.timers.tick(16);
  const reset=t.mock.method(strip,'setBounds');
  overlay.show(current());
  assert.equal(strip.bounds.width,340);
  assert.equal(strip.bounds.x,100);
  assert.equal(reset.mock.callCount(),1);
  assert.equal(strip.opacity,1);
});

test('a strip can cross a contiguous equal-DPI seam and land on a negative-origin monitor', async t => {
  const { shift, live, current, overlay, strip, reset, callbacks, desktop } = await dragFixture(t,120);
  const left = { id:2, workArea:{...rect,x:-1000}, displayFrequency:60, scaleFactor:1 };
  const right = { id:1, workArea:rect, displayFrequency:120, scaleFactor:1 };
  desktop.getAllDisplays = () => [left,right];
  desktop.getDisplayMatching = area => area.x+area.width/2<0 ? left : right;
  for (const x of [-205,-315,-445,-595,-820]) {
    t.mock.timers.tick(20);
    shift(x);
    assert.equal(strip.opacity,1);
    assert.equal(strip.bounds.x,anchor.x+x);
  }
  live.moving=false;
  callbacks[0](true);
  overlay.show(current());
  assert.equal(reset.mock.callCount(),0);
  assert.equal(strip.messages,1);
  assert.equal(strip.opacity,1);
  assert.equal(strip.bounds.x,anchor.x-820);
});

test('a vertical seam at 175% stays inside the shared work area until display removal', async t => {
  let y=0;
  const scale=1.75;
  const upper={ id:1, workArea:rect, scaleFactor:scale, displayFrequency:120 };
  const lower={ id:2, workArea:{...rect,x:100,y:800}, scaleFactor:scale, displayFrequency:60 };
  const { desktop, windows, overlay } = fixture(t,()=>({
    place:()=>true,
    dragPosition:()=>({ ...frame, y, moving:true }),
    beginMove: win=>{
      const origin=win.getBounds();
      return (_,dy)=>{ win.bounds={...origin,y:origin.y+dy/scale}; return true; };
    }
  }));
  Object.assign(desktop,display(rect,scale));
  desktop.getAllDisplays=()=>[upper,lower];
  desktop.getDisplayMatching=area=>area.y+area.height/2<800 ? upper : lower;
  const frame=desktop.dipToScreenRect(null,rect);
  const gap=desktop.dipToScreenRect(null,{ ...anchor,height:32 });
  overlay.show({...state,rect:frame,anchor:gap,dpi:168,layer:{windowId:'11:22',background:false}});
  const [strip]=windows;
  await strip.loaded();
  const origin=strip.bounds.y;
  t.mock.method(performance,'now',()=>Date.now()-time);
  for (const dy of [50,125,145,160,200,350]) {
    y=dy;
    overlay.show({visible:false,moving:true});
    t.mock.timers.tick(18);
    assert.equal(strip.opacity,1);
    assert.equal(strip.bounds.y,origin+y/scale);
    assert.equal(strip.messages,1);
  }
  desktop.emit('display-removed');
  assert.equal(strip.opacity,0);
  assert.equal(strip.data,null);
});

for (const obstacle of ['gap','taskbar','other-dpi']) {
  test(`a seam with a ${obstacle} still needs a fresh measurement`, async t => {
    const { shift, strip, desktop } = await dragFixture(t);
    const left={id:2,scaleFactor:obstacle==='other-dpi'?1.5:1,workArea:{...rect,
      height:obstacle==='taskbar'?720:800,x:obstacle==='gap'?-1001:-1000}};
    const right={id:1,scaleFactor:1,workArea:rect};
    desktop.getAllDisplays=()=>[left,right];
    desktop.getDisplayMatching=()=>right;
    shift(-100);
    shift(-315);
    assert.equal(strip.opacity,0);
    assert.equal(strip.data,null);
  });
}

async function dragFixture(t, hz = 60, refreshClock) {
  const callbacks = [], moves = [];
  const live = { x:0, moving:true, valid:true };
  const { overlay, windows, desktop } = fixture(t, () => ({
    place: (_, target) => live.valid && target.rect.x === live.x,
    refreshClock,
    watchLocation: (_, notify) => { callbacks.push(notify); return () => {}; },
    dragPosition: () => live.valid ? { ...rect, x:live.x, moving:live.moving } : null,
    beginMove: (win,dpi,prior) => {
      const offset=prior?.inset??0;
      const origin={ ...win.bounds,x:win.bounds.x-offset,width:win.bounds.width+offset };
      return Object.assign((dx,dy,inset=0) => {
        const x=origin.x+dx+inset;
        if (win.bounds.x !== x) moves.push(x-anchor.x);
        win.bounds={ ...origin, x, width:origin.width-inset };
        return true;
      },{bounds:origin});
    }
  }));
  t.mock.method(performance, 'now', () => Date.now()-time);
  desktop.getDisplayMatching = () => ({workArea:rect, displayFrequency:hz});
  const current = () => ({ ...state, rect:{...rect,x:live.x}, anchor:{...anchor,x:anchor.x+live.x},
    dpi:96, layer:{windowId:'11:22',background:false} });
  overlay.show(current());
  const [strip]=windows;
  await strip.loaded();
  const reset=t.mock.method(strip,'setBounds');
  return { overlay, strip, reset, moves, live, current, callbacks, desktop,
    shift(x) { live.x=x; callbacks.at(-1)(); } };
}

test('the next composited frame uses the latest point regardless of when dragging starts', async t => {
  let calls=0;
  const {desktop,live,shift,moves,callbacks,overlay,current,strip}=await dragFixture(t,100,()=>{
    calls++;
    return {period:10,blank:6};
  });
  const display={id:1,scaleFactor:1,bounds:rect,workArea:rect,displayFrequency:100};
  desktop.getAllDisplays=()=>[display];
  desktop.getDisplayMatching=()=>display;
  shift(1);
  t.mock.timers.tick(3);shift(15);
  assert.deepEqual(moves,[1]);
  t.mock.timers.tick(1);shift(22);
  assert.deepEqual(moves,[1,22]);
  t.mock.timers.tick(1);shift(25);
  live.moving=false;
  callbacks[0](true);
  assert.deepEqual(moves,[1,22,25]);
  assert.equal(calls,1);
  overlay.show(current());
  t.mock.timers.tick(80);
  assert.deepEqual(moves,[1,22,25]);
  assert.equal(strip.messages,1);
});

test('a delayed reading from the last stop cannot mask the next verified drag', async t => {
  const { shift, live, current, overlay, strip, reset, callbacks } = await dragFixture(t, 120);
  shift(25);
  live.moving=false;
  callbacks[0](true);
  const previous=current();
  overlay.show({ ...previous, analysis:null, status:'loading' });
  t.mock.timers.tick(12);
  live.moving=true;
  shift(60);
  overlay.show(previous);
  assert.equal(strip.opacity,1);
  assert.equal(strip.bounds.x,anchor.x+60);
  assert.equal(reset.mock.callCount(),0);
  live.moving=false;
  callbacks[0](true);
  overlay.show({ ...current(), analysis:{ ...analysis, context:{contextTokens:51,contextWindow:100} } });
  assert.equal(strip.data.used,51);
  assert.equal(strip.opacity,1);
  assert.equal(reset.mock.callCount(),0);
});

test('a delayed stop must not extend the release deadline or survive an invalidation', async t => {
  const { shift, live, current, overlay, strip, callbacks } = await dragFixture(t);
  shift(6);
  const previous=current();
  live.moving=false;
  shift(12);
  t.mock.timers.tick(90);
  overlay.show(previous);
  assert.equal(strip.opacity,1);
  t.mock.timers.tick(80);
  assert.equal(strip.opacity,0);
  assert.equal(strip.data,null);
  callbacks[0](true);
  assert.equal(strip.data,null);
});

test('a newer physical point never overrides a change in the usable composer gap', async t => {
  const { shift, live, current, overlay, strip, callbacks } = await dragFixture(t);
  shift(20);
  live.moving=false;
  callbacks[0](true);
  const previous=current();
  previous.anchor.width-=45;
  live.moving=true;
  shift(70);
  overlay.show(previous);
  assert.equal(strip.opacity,0);
  assert.equal(strip.data,null);
});

test('a stale point cannot prevent an immediate clear or revive it from an old hook', async t => {
  const { shift, live, current, overlay, strip, callbacks } = await dragFixture(t);
  shift(7);
  const previous=current();
  live.moving=false;
  shift(12);
  overlay.show(previous);
  overlay.show({visible:false});
  assert.equal(strip.opacity,0);
  assert.equal(strip.data,null);
  callbacks[0](true);
  assert.equal(strip.data,null);
});

test('a fresh timestamp alone updates the detail without replacing the strip', async t => {
  const { overlay, windows } = fixture(t);
  const show = measuredAt => overlay.show({...state,analysis:{...analysis,measuredAt}});
  show(time);
  await windows[0].loaded();
  t.mock.timers.tick(300);
  await windows[1].loaded();
  show(time+100);
  assert.equal(windows[0].messages,1);
  assert.equal(windows[1].data.updatedAt,time+100);
  overlay.show({...state,analysis:{...analysis,measuredAt:time+100,context:{contextTokens:38,contextWindow:100}}});
  assert.equal(windows[0].messages,2);
  assert.equal(windows[0].data.used,38);
});

for (const hz of [60,120,165]) {
  test(`a long drag at ${hz} Hz samples the latest position once per interval and lands on release`, async t => {
    const { shift, live, moves, overlay, current, strip, reset } = await dragFixture(t,hz);
    shift(1);
    assert.deepEqual(moves,[1]);
    for (let i=1;i<3000;i++) {
      t.mock.timers.tick(1);
      const x=350-Math.abs(350-i%700);
      shift(x);
      assert.ok(Math.abs(moves.at(-1)-x) <= Math.ceil(1000/hz));
    }
    assert.ok(moves.length >= 3*hz-5 && moves.length <= 3*hz+1, String(moves.length));
    live.moving=false;
    shift(375);
    assert.equal(moves.at(-1),375);
    const count=moves.length;
    overlay.show(current());
    t.mock.timers.tick(100);
    assert.equal(moves.length,count);
    assert.equal(reset.mock.callCount(),0);
    assert.equal(strip.messages,1);
    assert.equal(strip.opacity,1);
  });
}

test('an end hint flushes a fresh point even if the GUI thread still reports moving', async t => {
  const { shift, callbacks, moves, live, strip } = await dragFixture(t);
  shift(10);
  shift(40);
  live.x=65;
  callbacks[0](true);
  assert.deepEqual(moves,[10,65]);
  live.valid=false;
  live.x=99;
  callbacks[0](true);
  assert.equal(strip.opacity,0);
  assert.deepEqual(moves,[10,65]);
});

test('a fresh verified reading can beat the last hook and the next drag starts immediately', async t => {
  const { shift, live, moves, overlay, current, reset } = await dragFixture(t);
  shift(10);
  shift(30);
  live.x=70;
  live.moving=false;
  overlay.show(current());
  assert.deepEqual(moves,[10,70]);
  assert.equal(reset.mock.callCount(),0);
  live.moving=true;
  shift(52);
  shift(33);
  live.moving=false;
  live.x=-20;
  t.mock.timers.tick(8);
  assert.deepEqual(moves,[10,70,52,-20]);
  overlay.show(current());
  t.mock.timers.tick(100);
  assert.equal(reset.mock.callCount(),0);
  assert.equal(moves.at(-1),-20);
});

test('coalescing never defers a failed guard or allows a detached hook to drive the same target', async t => {
  const { shift, live, moves, overlay, current, strip, callbacks } = await dragFixture(t);
  shift(5);
  shift(17);
  live.valid=false;
  shift(32);
  assert.equal(strip.opacity,0);
  assert.equal(strip.data,null);
  t.mock.timers.tick(30);
  live.valid=true;
  live.x=0;
  overlay.show(current());
  strip.webContents.ipc.emit('context-bar:painted',{ senderFrame:strip.webContents.mainFrame },strip.ticket);
  live.x=45;
  callbacks[0]();
  assert.deepEqual(moves,[5]);
  shift(50);
  assert.equal(moves.at(-1),50);
  shift(900);
  assert.equal(strip.opacity,0);
  assert.equal(moves.at(-1),50);
});

test('a live move racing the first layer check uses the new coordinates without hiding', async t => {
  let x = 0;
  const { overlay, windows } = fixture(t, () => ({
    place: (_, target) => {
      if (x === 13) x = 26;
      return target.rect.x === x;
    },
    beginMove: translateWindow, dragPosition: () => ({...rect, x, moving:true})
  }));
  overlay.show({ ...state, dpi:96, layer:{ windowId:'11:22', background:false } });
  const [strip] = windows;
  await strip.loaded();
  x = 13;
  overlay.show({visible:false,moving:true});
  assert.equal(strip.opacity, 1);
  assert.equal(strip.bounds.x, anchor.x + 26);
  assert.equal(strip.messages, 1);
});

for (const scenario of ['twice', 'still moving', 'lost foreground', 'no progress']) {
  test('layer validation races on two consecutive samples: '+scenario, async t => {
    let x = 0, checks = 0;
    const { overlay, windows } = fixture(t, () => ({
      place: (_, target) => {
        if (!x) return true;
        ++checks;
        if (scenario==='no progress') return false;
        if (checks <= 2 || scenario==='still moving') x+=10;
        return target.rect.x===x;
      },
      beginMove: translateWindow,
      dragPosition: () => scenario==='lost foreground' && checks===2 ? null : {...rect,x,moving:true}
    }));
    overlay.show({ ...state, dpi:96, layer:{windowId:'11:22',background:false} });
    const [strip] = windows;
    await strip.loaded();
    x = 10;
    overlay.show({visible:false,moving:true});
    if (scenario === 'twice') {
      assert.equal(strip.opacity,1);
      assert.equal(strip.bounds.x,anchor.x+30);
      assert.equal(strip.messages,1);
    } else {
      assert.equal(strip.opacity,0);
      assert.equal(strip.data,null);
    }
    assert.ok(checks <= (scenario === 'no progress' ? 1 : 3));
  });
}

test('fast translations with advancing bounds stay inside the physical gap until a DPI change', async t => {
  const { createWindowLayer } = require('../../src/electron/contextBar/windowLayer');
  let x, y, width, height, dpi, scaleChanged = false, advance = false, retries = 0, moving = false;
  const os = {
    foreground: () => 22, dragging: () => moving, dpi: () => scaleChanged ? dpi + 24 : dpi,
    pid: h => h === 22 ? 11 : process.pid, visible: () => true, topmost: () => false,
    local: () => 33, previous: h => h === 22 ? 33 : 0,
    origin: () => desktop.dipToScreenRect(null, windows.at(-1).bounds),
    translate(h,left,top) {
      const win=windows.at(-1);
      win.bounds={...win.bounds,x:left*96/dpi,y:top*96/dpi};
      return true;
    },
    bounds() {
      const b = { left:x, top:y, right:x+width, bottom:y+height };
      if (advance) { advance=false; x+=3; retries++; }
      return b;
    }
  };
  const { overlay, windows, desktop } = fixture(t, () => createWindowLayer(os));
  for (const scale of [1, 1.25, 1.5, 1.75, 2]) {
    scaleChanged = moving = false;
    Object.assign(desktop, display({x:-1600, y:-300, width:2600, height:1300}, scale));
    dpi = scale * 96;
    const box = desktop.dipToScreenRect(null, { ...rect, x:-1250, y:-200 });
    ({x,y,width,height} = box);
    const gap = desktop.dipToScreenRect(null, { ...anchor, x:-1000, y:510, height:30 });
    overlay.show({ ...state, rect:box, anchor:gap, dpi, layer:{windowId:'11:22',background:false} });
    const strip = windows.at(-1);
    await strip.loaded();
    moving = true;
    for (let i=0;i<100;i++) {
      x+=13;
      y+=i%2 === 0 ? 5 : -3;
      advance=i%4 === 0;
      if (!i) overlay.show({ visible:false, moving:true });
      else t.mock.timers.tick(8);
      const b = desktop.dipToScreenRect(null, strip.bounds);
      const left = gap.x + x - box.x, top = gap.y + y - box.y;
      assert.ok(b.x >= left && b.x+b.width <= left+gap.width);
      assert.ok(b.y >= top && b.y+b.height <= top+gap.height);
      assert.equal(strip.opacity, 1);
      assert.equal(strip.messages, 1);
    }
    scaleChanged=true;
    t.mock.timers.tick(8);
    assert.equal(strip.opacity, 0);
    assert.equal(strip.data, null);
    overlay.close();
  }
  assert.equal(retries, 125);
});

test('movement is never inferred from rect changes, and loss of proof immediately retracts a drag', async t => {
  let live = { ...rect, x:10, moving:false };
  let accepted = true;
  const { overlay, windows } = fixture(t, () => ({
    beginMove: translateWindow, place: () => accepted, dragPosition: () => live
  }));
  const followed = { ...state, dpi:96, layer:{windowId:'11:22',background:false} };
  for (const reason of ['idle', 'focus', 'guard', 'timeout', 'switch']) {
    accepted = true;
    live = { ...rect, x:10, moving:reason!=='idle' };
    overlay.show(followed);
    const win = windows.at(-1);
    await win.loaded();
    overlay.show({visible:false,moving:true});
    if (reason!=='idle') assert.equal(win.opacity, 1);
    if (reason==='focus') live = null;
    if (reason==='guard') accepted = false;
    if (reason==='timeout') { live.moving = false; t.mock.timers.tick(10); }
    if (reason==='switch') overlay.show({visible:false});
    t.mock.timers.tick(reason==='timeout' ? 300 : 25);
    assert.equal(win.opacity, 0, reason);
    assert.equal(win.data, null);
    overlay.close();
  }
});

test('only the following strip needs paint callbacks while occluded behind its target', async t => {
  const { overlay, windows } = fixture(t, () => ({ place: () => true, clear: () => true, local: () => 1 }));
  overlay.show({ ...state, layer: { windowId:'11:22', background:false } });
  await windows[0].loaded();
  assert.equal(windows[0].options.webPreferences.backgroundThrottling, false);
  t.mock.timers.tick(300);
  assert.notEqual(windows[1].options.webPreferences.backgroundThrottling, false);
});

test('a position-only move still checks stacking without resending the same display', async t => {
  let accepted = true;
  const { overlay, windows } = fixture(t, () => ({ place: () => accepted }));
  const followed = { ...state, layer: { windowId:'11:22', background:false } };
  overlay.show(followed);
  const [strip] = windows;
  await strip.loaded();
  accepted = false;
  overlay.show({ ...followed, anchor: { ...anchor, x: 160 } });
  assert.equal(strip.bounds.x, 160);
  assert.equal(strip.opacity, 0);
  assert.equal(strip.messages, 1);
  accepted = true;
  overlay.show(followed);
  assert.ok(strip.isVisible());
  assert.equal(strip.opacity, 1);
  assert.equal(strip.shows, 1);
  assert.equal(strip.messages, 1);
  overlay.show({ ...followed, anchor: { ...anchor, width: 210 } });
  assert.equal(strip.messages, 2);
});

test('a reused following strip cannot bypass the layer guard, even with a valid paint reply', async t => {
  let valid = true;
  const { overlay, windows } = fixture(t, () => ({ place: () => valid }));
  const followed = { ...state, layer: { windowId:'11:22', background:false } };
  overlay.show(followed);
  const [strip] = windows;
  await strip.loaded();
  overlay.show({ visible: false });
  valid = false;
  overlay.show(followed);
  assert.equal(windows.length, 1);
  const { ipc, mainFrame } = strip.webContents;
  ipc.emit('context-bar:painted', { senderFrame: mainFrame }, strip.ticket);
  assert.equal(strip.opacity, 0);
  valid = true;
  t.mock.timers.tick(600);
  assert.ok(strip.isVisible() && !strip.isAlwaysOnTop());
  assert.equal(strip.opacity, 1);
  assert.equal(strip.shows, 1);
  overlay.show({ visible: false });
  overlay.close();
  assert.ok(strip.isDestroyed());
});

test('a missing paint reply recreates the strip without revealing the old one', async t => {
  const { overlay, windows } = fixture(t);
  overlay.show(state);
  await windows[0].loaded();
  overlay.show({ visible: false });
  overlay.show(state);
  assert.equal(windows.length, 1);
  t.mock.timers.tick(1200);
  assert.ok(windows[0].isDestroyed());
  assert.equal(windows.length, 2);
  await windows[1].loaded();
  assert.ok(windows[1].isVisible());
  const { ipc, mainFrame } = windows[1].webContents;
  ipc.emit('context-bar:width', { senderFrame: mainFrame }, 90);
  t.mock.timers.tick(400);
  assert.equal(windows.length, 2, 'new strip must honor its own measured width after timeout');
  overlay.dispose();
  t.mock.timers.tick(16000);
  assert.equal(windows.length, 2);
});

test('late load cannot expose a previous selection, stale estimates, or detached hover card', async t => {
  const { overlay, windows } = fixture(t);
  overlay.show(state);
  overlay.show({ visible: false });
  overlay.show({ ...state, mode: 'locked', lockSuffix: 'abc12345' });
  await windows[0].loaded();
  assert.ok(windows[0].isDestroyed() && !windows[0].isVisible());
  await windows[1].loaded();
  t.mock.timers.tick(200);
  assert.equal(windows.length, 2);
  t.mock.timers.tick(100);
  assert.equal(windows.length, 3);
  assert.ok(windows[2].ignoresMouse);
  assert.ok(overlay.owns(windows[2]));
  overlay.show({ ...state, status: 'unbound', analysis: null });
  await windows[2].loaded();
  assert.ok(windows[1].isDestroyed() && windows[2].isDestroyed() && !windows[2].isVisible());
  await windows[3].loaded();
  assert.ok(windows[3].isVisible());
  assert.equal(windows[3].data.status, 'unbound');
  for (const key of ['counts', 'total', 'used', 'capacity', 'updatedAt', 'locked']) assert.equal(windows[3].data[key], null);
  overlay.dispose();
  overlay.show(state);
  assert.ok(windows.every(win => win.isDestroyed()));
});

test('hover respects dwell, expiry, departure, movement and screen loss', async t => {
  const { overlay, windows, cursor, desktop } = fixture(t);
  overlay.show({ ...state, analysis: { ...analysis, updatedAt: time - 1799600 } });
  await windows[0].loaded();
  t.mock.timers.tick(300);
  await windows[1].loaded();
  assert.equal(windows[1].data.old, false);
  t.mock.timers.tick(100);
  assert.equal(windows[1].data.old, true);
  cursor.x = 30;
  t.mock.timers.tick(100);
  assert.ok(windows[1].isDestroyed());
  cursor.x = 440;
  t.mock.timers.tick(300);
  await windows[2].loaded();
  overlay.show({ ...state, anchor: { ...anchor, x: 120 } });
  assert.ok(windows[2].isVisible());
  assert.deepEqual(windows[2].bounds, { x: 118, y: 326, width: 344, height: 376 });
  overlay.show({ ...state, anchor: { ...anchor, x: 50 } });
  assert.ok(windows[2].isDestroyed());
  assert.equal(windows.length, 3);
  desktop.getDisplayMatching = () => ({ workArea: { ...rect, x: -1400 } });
  desktop.emit('display-removed');
  assert.ok(windows[0].isDestroyed());
});

test('the visible right-aligned strip alone triggers hover and centers the card', async t => {
  const { overlay, windows, cursor } = fixture(t);
  overlay.show({ ...state, anchor: { ...anchor, width: 280 } });
  const [strip] = windows;
  await strip.loaded();
  const { ipc, mainFrame } = strip.webContents;
  const report = (width, frame = mainFrame) => ipc.emit('context-bar:width', { senderFrame: frame }, width);
  report(160);
  report(280, {});
  for (const invalid of ['280', null, 1000, -1, 0, Infinity, NaN]) report(invalid);
  for (cursor.x of [310, 369]) t.mock.timers.tick(400);
  assert.equal(windows.length, 1, 'unused space to the left is inert');
  Object.assign(cursor, { x: 371, y: 713 });
  t.mock.timers.tick(400);
  assert.equal(windows.length, 1, 'transparent corner is inert');
  Object.assign(cursor, { x: 370, y: 724 });
  t.mock.timers.tick(300);
  await windows[1].loaded();
  assert.equal(windows[1].bounds.x + windows[1].bounds.width / 2, 450);
  cursor.x = 529;
  t.mock.timers.tick(100);
  assert.ok(windows[1].isVisible());
  report(220);
  assert.equal(windows[1].bounds.x + windows[1].bounds.width / 2, 420);
  cursor.x = 300;
  t.mock.timers.tick(100);
  assert.ok(windows[1].isDestroyed());
  report(280);
  t.mock.timers.tick(300);
  assert.equal(windows.length, 3);
});

test('the visible strip and its card recover a lost topmost state without repeatedly raising healthy windows', async t => {
  const { overlay, windows } = fixture(t);
  overlay.show(state);
  const [strip] = windows;
  await strip.loaded();
  t.mock.timers.tick(300);
  const card = windows[1];
  await card.loaded();
  assert.equal(strip.restoreAttempts + card.restoreAttempts, 0);
  strip.topmost = card.topmost = false;
  t.mock.timers.tick(1000);
  assert.ok(strip.isAlwaysOnTop() && card.isAlwaysOnTop());
  t.mock.timers.tick(3000);
  assert.equal(strip.restoreAttempts + card.restoreAttempts, 2);
  assert.equal(windows.length, 2);
});

test('wake repairs the visible layer and a later shell reset without reviving closed windows', async t => {
  const { overlay, windows, cursor, powerMonitor } = fixture(t);
  cursor.y = 0;
  overlay.show(state);
  const [strip] = windows;
  await strip.loaded();
  strip.topmost = false;
  powerMonitor.emit('resume');
  assert.equal(strip.isAlwaysOnTop(), true);
  strip.topmost = false;
  t.mock.timers.tick(500);
  assert.equal(strip.isAlwaysOnTop(), true);
  strip.topmost = false;
  powerMonitor.emit('unlock-screen');
  assert.equal(strip.isAlwaysOnTop(), true);
  overlay.close();
  powerMonitor.emit('resume');
  t.mock.timers.tick(1200);
  assert.equal(powerMonitor.listenerCount('resume') + powerMonitor.listenerCount('unlock-screen'), 0);
  assert.ok(strip.isDestroyed() && windows.length === 1);
});

test('a failed layer change is retried at a bounded rate and never turns following into topmost', async t => {
  const { overlay, windows, powerMonitor, cursor } = fixture(t, () => ({ place: () => true, clear: () => true }));
  cursor.y = 0;
  overlay.show(state);
  const [strip] = windows;
  await strip.loaded();
  strip.topmost = false;
  strip.shellBusy = true;
  t.mock.timers.tick(2000);
  assert.ok(strip.restoreAttempts > 0 && strip.restoreAttempts <= 4);
  strip.shellBusy = false;
  t.mock.timers.tick(1000);
  assert.ok(strip.isAlwaysOnTop());
  overlay.show({ ...state, layer: { windowId: '11:22', background: false } });
  const next = windows.at(-1);
  await next.loaded();
  powerMonitor.emit('resume');
  t.mock.timers.tick(1500);
  assert.ok(next.isVisible() && !next.isAlwaysOnTop() && strip.isDestroyed());
});

test('window following stays non-topmost, rejects an obscured popup and rechecks the layer', async t => {
  let valid = true, cover = false;
  const { overlay, windows, powerMonitor } = fixture(t, () => ({
    place: () => valid, local: () => 33,
    clear: (_, area, skip, partial) => !partial || !cover
  }));
  const followed = { ...state, layer: { windowId: '11:22', background: true } };
  overlay.configure({ followWindow: true });
  overlay.show(followed);
  const strip = windows[0];
  assert.equal(strip.options.alwaysOnTop, false);
  await strip.loaded();
  assert.equal(strip.opacity, 1);
  assert.ok(!JSON.stringify(strip.data).includes('11:22'));
  t.mock.timers.tick(300);
  await windows[1].loaded();
  assert.ok(windows[1].isVisible() && !windows[1].options.alwaysOnTop);
  powerMonitor.emit('unlock-screen');
  t.mock.timers.tick(600);
  assert.ok(!strip.isAlwaysOnTop() && !windows[1].isAlwaysOnTop());
  cover = true;
  t.mock.timers.tick(100);
  assert.ok(windows[1].isDestroyed() && strip.isVisible());
  valid = false;
  t.mock.timers.tick(100);
  assert.equal(strip.opacity, 0);
  valid = true;
  t.mock.timers.tick(1200);
  assert.ok(strip.isVisible() && strip.opacity === 1);
  overlay.show(state);
  assert.ok(strip.isDestroyed());
  assert.equal(windows.at(-1).options.alwaysOnTop, true);
});

test('a failed layer check at the old position does not delay rechecking a moved foreground strip', async t => {
  let checks = 0;
  const { overlay, windows, cursor } = fixture(t, () => ({
    place: (_, target) => { checks++; return target.rect.x === 50; },
    clear: () => true
  }));
  cursor.y = 0;
  const followed = { ...state, layer: { windowId: '11:22', background: false } };
  overlay.show(followed);
  const [strip] = windows;
  await strip.loaded();
  assert.equal(strip.opacity, 0);
  t.mock.timers.tick(100);
  overlay.show(followed);
  assert.equal(checks, 1);
  overlay.show({ ...followed, rect: { ...rect, x: 50 }, anchor: { ...anchor, x: anchor.x + 50 } });
  assert.ok(strip.isVisible());
  assert.equal(checks, 2);
  assert.equal(strip.bounds.x, anchor.x + 50);
  assert.equal(strip.opacity, 1);
  assert.equal(strip.shows, 1);
  assert.ok(!strip.isAlwaysOnTop());
});

test('following with unavailable native ordering never repairs topmost or falls back in the background', async t => {
  const { overlay, windows, powerMonitor, cursor } = fixture(t, () => { throw new Error('unavailable'); });
  cursor.y = 0;
  const frame = { windowId: '11:22', background: false };
  overlay.show({ ...state, layer: frame });
  const [strip] = windows;
  await strip.loaded();
  strip.topmost = false;
  powerMonitor.emit('resume');
  t.mock.timers.tick(1500);
  assert.ok(strip.isVisible() && !strip.isAlwaysOnTop());
  overlay.show({ ...state, layer: { ...frame, background: true } });
  assert.ok(strip.isDestroyed() && windows.length === 1);
});

test('persistent coverage does not revive a closed compact strip on every heartbeat', async t => {
  const { overlay, windows } = fixture(t, () => ({
    place: () => true, local: () => 55, clear: (_, area) => area.width > 200
  }));
  const frame = { ...state, windowId: '11:22', layer: { windowId: '11:22', background: false } };
  overlay.configure({ followWindow: true });
  overlay.show(frame);
  await windows[0].loaded();
  const { ipc, mainFrame } = windows[0].webContents;
  ipc.emit('context-bar:width', { senderFrame: mainFrame }, 160);
  assert.equal(overlay.backgroundVisible(frame), false);
  overlay.close();
  assert.equal(overlay.backgroundVisible(frame), false);
  assert.equal(overlay.backgroundVisible({ ...frame, windowId: '22:33' }), true);
});

test('manual position survives a missing anchor, terminated page clears tracking', async t => {
  const { overlay, windows, desktop } = fixture(t);
  overlay.show({ ...state, anchor: null });
  assert.equal(windows.length, 0);
  overlay.configure({ manual: true, offsetX: -10 });
  await windows[0].loaded();
  assert.equal(windows[0].bounds.x, 614);
  windows[0].webContents.emit('render-process-gone');
  t.mock.timers.tick(500);
  assert.equal(desktop.getCursorScreenPoint.mock.callCount(), 0);
  assert.equal(desktop.listenerCount('display-removed'), 0);
  assert.ok(windows[0].isDestroyed());
});
