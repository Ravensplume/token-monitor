'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWindowLayer } = require('../../src/electron/contextBar/windowLayer');

const frame = { windowId: '11:22', rect: { x: 0, y: 0, width: 800, height: 600 } };
const area = { x: 100, y: 500, width: 350, height: 24 };
const target = { left: 0, top: 0, right: 800, bottom: 600 };
function fixture() {
  const s = {
    order: [33, 22, 55], hidden: new Set(), calls: [], cover: target,
    previous(h) { return this.order[this.order.indexOf(h) - 1] || 0; },
    foreground: () => 33, visible(h) { return !this.hidden.has(h); },
    pid: h => h === 22 ? 11 : process.pid,
    topmost: () => false, bounds: h => h === 22 ? target : s.cover,
    local: win => win.id,
    insert(h, prev) {
      this.calls.push([h, prev]);
      this.order.splice(this.order.indexOf(h), 1);
      this.order.splice(this.order.indexOf(prev) + 1, 0, h);
      return true;
    }
  };
  const win = { id: 55, moveAbove: () => { throw Error('no effect'); } };
  return { s, win, layer: createWindowLayer(s) };
}

test('composition timing rejects mismatched, stale or unavailable clocks', t => {
  t.mock.method(performance,'now',()=>100);
  const {s,layer}=fixture();
  for(const timing of [null,{period:0,blank:100},{period:10,blank:NaN},{period:10,blank:45},
    {period:10,blank:180},{period:16.67,blank:103}]){
    s.compositionClock=()=>timing;
    assert.equal(layer.refreshClock(100),null);
  }
  s.compositionClock=()=>{throw Error('offline');};
  assert.equal(layer.refreshClock(100),null);
  s.compositionClock=()=>({period:8.342,blank:104});
  assert.deepEqual(layer.refreshClock(119),{period:8.342,blank:104});
  assert.equal(layer.refreshClock(0),null);
});

test('drag coordinates require the same foreground, owner, scale and size', () => {
  const { s, layer } = fixture();
  s.foreground = () => 22;
  s.dragging = h => h === 22;
  s.dpi = () => 144;
  s.bounds = () => ({ left: -820, top: -50, right: -20, bottom: 550 });
  const read = () => layer.dragPosition({ ...frame, dpi: 144 });
  assert.deepEqual(read(), { x: -820, y: -50, width: 800, height: 600, moving: true });
  s.dragging = () => false;
  assert.equal(read().moving, false);
  s.dragging = () => true;
  s.foreground = () => 33;
  assert.equal(read(), null);
  s.foreground = () => 22;
  s.dpi = () => 192;
  assert.equal(read(), null);
  s.dpi = () => 144;
  s.hidden.add(22);
  assert.equal(read(), null);
  s.hidden.clear();
  s.bounds = () => ({ ...target, right: 805 });
  assert.equal(read(), null);
  s.bounds = () => target;
  s.pid = () => 99;
  assert.equal(read(), null);
});

test('native drag preserves the physical origin and only moves the same owned strip', () => {
  const { s, win, layer } = fixture();
  s.dpi = () => 168;
  s.origin = () => ({ x: -1403, y: 405, width:550, height:64 });
  const moves = [];
  s.translate = (h,x,y) => { moves.push([h,x,y]); return true; };
  const move = layer.beginMove(win, 168);
  assert.ok(move(3, -2));
  assert.ok(move(13, 9));
  assert.ok(move(13, 9));
  assert.ok(move(0, 0));
  assert.deepEqual(moves, [[55,-1400,403],[55,-1390,414],[55,-1403,405]]);
  s.dpi = () => 96;
  assert.equal(move(1, 1), false);
  s.dpi = () => 168;
  win.id = 22;
  assert.equal(move(2, 2), false);
  assert.equal(layer.beginMove(win, 168), null);
  assert.equal(moves.length, 3);
});

test('an edge fit keeps the verified right edge, restores the exact native width and rejects undersizing', () => {
  const {s,win,layer}=fixture();
  const origin={x:420,y:624,width:557,height:42};
  let live={...origin};
  const calls=[];
  s.dpi=()=>168;
  s.origin=()=>({...live});
  s.translate=(h,x,y,width,height)=>{
    calls.push([h,x,y,width,height]);
    live={x,y,width:width??live.width,height:height??live.height};
    return true;
  };
  const shift=layer.beginMove(win,168);
  assert.ok(shift(-458,0,56));
  assert.deepEqual(live,{x:18,y:624,width:501,height:42});
  assert.ok(shift(-459,2,56));
  assert.equal(calls[1][3],undefined);
  assert.ok(shift(-459,2,56));
  assert.equal(calls.length,2);
  assert.equal(shift(-420,0,418),false);
  assert.equal(shift(-420,0,-1),false);
  assert.equal(calls.length,2);
  assert.ok(shift(-400,1));
  assert.deepEqual(live,{x:20,y:625,width:557,height:42});
  assert.equal(calls.length,3);
});

test('the next drag can expand a previously verified native inset only from the same landing', () => {
  const {s,win,layer}=fixture();
  let live={x:18,y:624,width:501,height:64};
  s.dpi=()=>168;
  s.origin=()=>({...live});
  s.translate=(h,x,y,width,height)=>{
    live={x,y,width:width??live.width,height:height??live.height};
    return true;
  };
  const prior={inset:56,pixels:{...live,height:42}};
  const shift=layer.beginMove(win,168,prior);
  assert.ok(shift(100,0));
  assert.deepEqual(live,{x:62,y:624,width:557,height:64});
  assert.equal(layer.beginMove(win,168,prior),null);
});

test('an owned fixed-size toolbar shrinks without the normal width constraint and verifies the readback', {
  skip: process.platform !== 'win32'
}, t => {
  const koffi = require('koffi');
  let x=420, width=557, reject=false;
  const flags=[];
  const api={
    GetWindowThreadProcessId(h,pid){pid[0]=process.pid;return 1;},
    GetDpiForWindow:()=>168,GetWindowLongW:()=>0,
    GetWindowRect(h,b){
      [x,624,x+width,688].forEach((v,i)=>b.writeInt32LE(v,i*4));
      return 1;
    },
    SetWindowPos(h,after,left,top,w,height,mask){
      assert.equal(h,55);
      flags.push(mask);
      x=left;
      if(!reject && (mask&0x400) && !(mask&1))width=w;
      return 1;
    }
  };
  t.mock.method(koffi,'load',()=>({func:s=>api[s.match(/(\w+)\(/)[1]]}));
  const handle=Buffer.alloc(8);handle.writeBigUInt64LE(55n);
  const move=createWindowLayer().beginMove({getNativeWindowHandle:()=>handle},168);
  assert.equal(move(-458,0,56),true);
  assert.equal(move(-459,0,56),true);
  assert.equal(move(-230,0,0),true);
  assert.deepEqual(flags,[0x614,0x215,0x614]);
  reject=true;
  assert.equal(move(-458,0,56),false);
});

test('location events are scoped to the owning thread, coalesced and cancelled before releasing the callback', {
  skip: process.platform !== 'win32'
}, async t => {
  const koffi = require('koffi');
  let callback, released = 0, calls = 0;
  const installed=[], removed=[], hints=[];
  const api = {
    GetWindowThreadProcessId(h, pid) { pid[0]=11; return 54; },
    SetWinEventHook(first, last, lib, ptr, pid, thread, flags) {
      installed.push([first,last,lib,ptr,pid,thread,flags]);
      return first === 0x800b ? 7 : 8;
    },
    UnhookWinEvent(handle) { removed.push(handle); return true; }
  };
  t.mock.method(koffi,'load',()=>({func:s=>api[s.match(/(\w+)\(/)[1]]}));
  t.mock.method(koffi,'register',fn=>{callback=fn;return 1n;});
  t.mock.method(koffi,'unregister',ptr=>{assert.equal(ptr,1n);released++;});
  const layer=createWindowLayer();
  const notify=end=>{calls++;hints.push(end);};
  assert.equal(layer.watchLocation('12:22',notify),null);
  assert.equal(callback,undefined);
  const stop=layer.watchLocation('11:22',notify);
  assert.deepEqual(installed,[[0x800b,0x800b,null,1n,11,54,2],[11,11,null,1n,11,54,2]]);
  callback(8,11,23,0,0);
  callback(7,0x800b,23,0,0);
  callback(7,0x800b,22,1,0);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,0);
  callback(7,0x800b,22,0,0);
  callback(7,0x800b,22,0,0);
  assert.equal(calls,0);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);
  callback(7,0x800b,22,0,0);
  callback(8,11,22,0,0);
  callback(7,0x800b,22,0,0);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(hints,[false,true]);
  callback(8,11,22,0,0);
  stop();stop();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,2);
  assert.deepEqual(removed.sort(),[7,8]);
  assert.equal(released,1);
});

test('a background strip stays below the cover, while no-op and failed moves require proof', () => {
  const { s, win, layer } = fixture();
  assert.ok(layer.place(win, frame));
  assert.deepEqual(s.calls, [[55, 33]]);
  assert.ok(layer.place(win, frame));
  assert.equal(s.calls.length, 1);
  s.order = [55, 33, 22];
  win.moveAbove = () => {};
  s.insert = () => true;
  assert.equal(layer.place(win, frame), false);
  s.topmost = h => h === 55;
  assert.equal(layer.place(win, frame), false);
});

test('skip long hidden chains but refuse an unknown or unbounded layer', () => {
  const { s, win, layer } = fixture();
  const hidden = Array.from({ length: 144 }, (_, i) => 1000 + i);
  s.hidden = new Set(hidden);
  s.order = [33, 55, ...hidden, 22];
  assert.ok(layer.place(win, frame));
  assert.equal(s.calls.length, 0);
  s.previous = () => 1001;
  assert.equal(layer.place(win, frame), false);
  s.visible = () => { throw Error('unavailable'); };
  assert.equal(layer.place(win, frame), false);
});

test('check geometry and process, suppress hover on even partial overlap, ignore both owned surfaces', () => {
  const { s, layer } = fixture();
  s.order = [33, 66, 55, 22];
  assert.ok(!layer.clear(frame, area, [55, 66], false));
  s.cover = { ...target, right: 200 };
  assert.ok(layer.clear(frame, area, [55, 66], false));
  assert.ok(!layer.clear(frame, area, [55, 66], true));
  s.hidden.add(33);
  assert.ok(layer.clear(frame, area, [55, 66], true));
  assert.ok(!layer.clear({ ...frame, windowId: '12:22' }, area, [], true));
  assert.ok(!layer.clear({ ...frame, rect: { ...frame.rect, x: 1 } }, area, [], true));
  assert.ok(!layer.clear({ ...frame, windowId: '11:999999999999999999' }, area, [], true));
});

test('two windows can jointly cover the entire painted area', () => {
  const { s, layer } = fixture();
  s.order = [33, 44, 22];
  s.bounds = h => h === 33 ? { ...target, right: 200 } : h === 44 ? { ...target, left: 200 } : target;
  assert.equal(layer.clear(frame, area, [], false), false);
  assert.equal(layer.clear(frame, area, [44], false), true);
});

test('a recording overlay with a hole over the strip and card does not block either surface', () => {
  const { s, layer } = fixture();
  const popup = { x: 100, y: 100, width: 344, height: 376 };
  s.intersects = (h, left, top, right) => h !== 33 || (right > 750 && top < 60);
  assert.ok(layer.clear(frame, area, [], true));
  assert.ok(layer.clear(frame, area, [], false));
  assert.ok(layer.clear(frame, popup, [], true));
  // A real widget on that same overlay must still block a card at its edge.
  assert.equal(layer.clear(frame, { x: 407, y: 59, width: 344, height: 376 }, [], true), false);
  s.order = [33, 44, 22];
  assert.equal(layer.clear(frame, area, [], true), false);
  assert.equal(layer.clear(frame, area, [], false), false);
});

test('inconclusive window region data keeps the conservative rectangular fallback', () => {
  const { s, layer } = fixture();
  s.intersects = () => undefined;
  assert.equal(layer.clear(frame, area, [], true), false);
  s.intersects = () => { throw Error('window disappeared'); };
  assert.equal(layer.clear(frame, area, [], true), false);
});

test('Windows region checks use the window origin, not the DWM frame or the primary monitor', {
  skip: process.platform !== 'win32'
}, t => {
  // Use real GDI regions with synthetic windows. No desktop handles are used.
  const koffi = require('koffi');
  const gdi = koffi.load('gdi32.dll');
  const setRect = gdi.func('int __stdcall SetRectRgn(uintptr_t h, int l, int t, int r, int b)');
  const create = gdi.func('uintptr_t __stdcall CreateRectRgn(int a, int b, int c, int d)');
  const combine = gdi.func('int __stdcall CombineRgn(uintptr_t dest, uintptr_t a, uintptr_t b, int mode)');
  const release = gdi.func('int __stdcall DeleteObject(uintptr_t region)');
  let kind = 2, edge = 110, rectAvailable = true;
  function write(out, values) {
    values.forEach((v, i) => out.writeInt32LE(v, i * 4));
    return 1;
  }
  const api = {
    GetWindow: h => h === 22 ? 33 : 0,
    GetWindowThreadProcessId: (h, id) => { id[0] = 11; return 1; },
    GetWindowLongW: () => 0, IsWindowVisible: () => 1, IsIconic: () => 0,
    DwmGetWindowAttribute: (h, key, out) => {
      write(out, key === 14 ? [0] : [-800, 0, 0, 600]);
      return 0;
    },
    GetWindowRect: (h, out) => rectAvailable ? write(out, [-810, -8, 10, 608]) : 0,
    GetWindowRgn: (h, region) => {
      if (!kind) return 0;
      if (kind === 3) {
        const hole = create(10, 10, 810, 606);
        try {
          assert.ok(setRect(region, 0, 0, 820, 616));
          return combine(region, region, hole, 4); // RGN_DIFF
        } finally {
          release(hole);
        }
      }
      assert.ok(setRect(region, 0, 507, edge, 509));
      return kind;
    }
  };
  const fake = { func: signature => api[signature.match(/(\w+)\(/)[1]] };
  t.mock.method(koffi, 'load', name => name === 'gdi32.dll' ? gdi : fake);
  const layer = createWindowLayer();
  const shifted = { ...frame, rect: { ...frame.rect, x: -800 } };
  const probe = { ...area, x: -700 };
  assert.equal(layer.clear(shifted, probe, [], true), true);
  edge = 111; // Just one pixel into the strip.
  assert.equal(layer.clear(shifted, probe, [], true), false);
  kind = 3; // A border around the entire capture window.
  assert.equal(layer.clear(shifted, probe, [], true), true);
  assert.equal(layer.clear(shifted, { ...probe, y: 1 }, [], true), false);
  kind = 1; // NULLREGION
  assert.equal(layer.clear(shifted, probe, [], true), true);
  kind = 0; // No region or an error.
  assert.equal(layer.clear(shifted, probe, [], true), false);
  rectAvailable = false;
  kind = 2;
  edge = 110;
  assert.equal(layer.clear(shifted, probe, [], true), false);
});

test('a hover panel is below other programs and immediately above the strip', () => {
  const { s, win, layer } = fixture();
  s.order = [33, 55, 22, 66];
  const card = { id: 66, moveAbove: win.moveAbove };
  assert.ok(layer.place(card, frame, win));
  assert.deepEqual(s.order, [33, 66, 55, 22]);
  s.order = [55, 33, 22, 66];
  assert.ok(!layer.place(card, frame, win));
});
