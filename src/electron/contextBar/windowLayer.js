// @ts-check
'use strict';

/** @typedef {Electron.BrowserWindow} Window */
/** @typedef {{windowId:string,rect:Electron.Rectangle}} Target */

// Keep native handles in main. No enumeration of window names or content.
function windows() {
  const koffi = require('koffi');
  const user = koffi.load('user32.dll');
  const dwm = koffi.load('dwmapi.dll');
  const gdi = koffi.load('gdi32.dll');
  const getRegion = user.func('int __stdcall GetWindowRgn(uintptr_t h, uintptr_t region)');
  const getRect = user.func('int __stdcall GetWindowRect(uintptr_t h, void *rect)');
  const createRegion = gdi.func('uintptr_t __stdcall CreateRectRgn(int left, int top, int right, int bottom)');
  const rectInRegion = gdi.func('int __stdcall RectInRegion(uintptr_t region, void *rect)');
  const deleteRegion = gdi.func('int __stdcall DeleteObject(uintptr_t region)');
  const previous = user.func('uintptr_t __stdcall GetWindow(uintptr_t h, uint32_t command)');
  const owner = user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t h, _Out_ uint32_t *pid)');
  const visible = user.func('int __stdcall IsWindowVisible(uintptr_t h)');
  const foreground = user.func('uintptr_t __stdcall GetForegroundWindow()');
  const dpi = user.func('uint32_t __stdcall GetDpiForWindow(uintptr_t h)');
  const guiThread = user.func('int __stdcall GetGUIThreadInfo(uint32_t thread, void *info)');
  // GUITHREADINFO on 64-bit Windows: two DWORDs, six HWNDs and a RECT.
  const info = Buffer.alloc(72);
  info.writeUInt32LE(info.length);
  const iconic = user.func('int __stdcall IsIconic(uintptr_t h)');
  const style = user.func('int32_t __stdcall GetWindowLongW(uintptr_t h, int index)');
  const move = user.func('int __stdcall SetWindowPos(uintptr_t h, uintptr_t after, int x, int y, int w, int hgt, uint32_t flags)');
  const attribute = dwm.func('int __stdcall DwmGetWindowAttribute(uintptr_t h, uint32_t key, void *out, uint32_t size)');
  const buffer = Buffer.alloc(16);

  // The timing call is optional. Never wait on DwmFlush in the main process.
  function createClock() {
    const kernel = koffi.load('kernel32.dll');
    const timing = dwm.func('int __stdcall DwmGetCompositionTimingInfo(uintptr_t h, void *out)');
    const counter = kernel.func('int __stdcall QueryPerformanceCounter(void *out)');
    const frequency = kernel.func('int __stdcall QueryPerformanceFrequency(void *out)');
    const stamp = Buffer.alloc(8);
    if (!frequency(stamp)) return null;
    const perMs = Number(stamp.readBigInt64LE()) / 1000;
    if (!(perMs > 0)) return null;
    // Win32 DWM_TIMING_INFO is packed. cbSize, rateRefresh,
    // qpcRefreshPeriod, rateCompose and qpcVBlank are its first fields.
    const data = Buffer.alloc(292);
    data.writeUInt32LE(data.length);
    return () => {
      if (timing(0, data) !== 0 || !counter(stamp)) return null;
      const now = performance.now();
      return {
        period:Number(data.readBigUInt64LE(12)) / perMs,
        blank:now + Number(data.readBigUInt64LE(28) - stamp.readBigInt64LE()) / perMs
      };
    };
  }
  /** @type {ReturnType<typeof createClock>|undefined} */
  let clock;

  // Only the verified window's UI thread. Native callbacks must leave the
  // message pump before touching Electron, as in windowsForegroundHook.js.
  /** @param {string} id @param {(ended:boolean)=>void} notify */
  function watchLocation(id, notify) {
    const [pid,h] = id.split(':').map(Number);
    if (!Number.isSafeInteger(h) || !h || !pid) return null;
    const actual = [0];
    const thread = owner(h, actual);
    if (!thread || actual[0] !== pid) return null;
    const install = user.func('void * __stdcall SetWinEventHook(uint32_t first, uint32_t last, void *module, void *fn, uint32_t pid, uint32_t tid, uint32_t flags)');
    const remove = user.func('bool __stdcall UnhookWinEvent(void *handle)');
    const event = 0x800b; // EVENT_OBJECT_LOCATIONCHANGE
    const end = 0x000b; // EVENT_SYSTEM_MOVESIZEEND
    const proc = koffi.proto('__stdcall', null, 'void',
      ['void *','uint32_t','uintptr_t','int32_t','int32_t','uint32_t','uint32_t']);
    let closed = false;
    let ending = false;
    /** @type {NodeJS.Immediate|undefined} */
    let pending;
    /** @param {unknown} _hook @param {number} kind @param {number|bigint} hwnd @param {number} object @param {number} child */
    function onLocation(_hook, kind, hwnd, object, child) {
      if (closed || Number(hwnd) !== h) return;
      if (kind === end) ending = true;
      else if (kind !== event || object || child) return;
      if (pending) return;
      pending = setImmediate(() => {
        pending = undefined;
        const ended = ending;
        ending = false;
        if (!closed) notify(ended);
      });
    }
    const callback = koffi.register(onLocation, koffi.pointer(proc));
    let hook;
    try {
      hook = install(event, event, null, callback, pid, thread, 2); // out of context, skip own process
    } finally {
      if (!hook) koffi.unregister(callback);
    }
    if (!hook) return null;
    // Subscribe separately so no unrelated event range is observed. The
    // existing short poll also handles systems with a missing end event.
    let endHook = null;
    try { endHook = install(end, end, null, callback, pid, thread, 2); } catch { /* optional */ }
    return () => {
      if (closed) return;
      closed = true;
      clearImmediate(pending);
      // Don't free a callback that Windows could still invoke.
      const detached = !endHook || remove(endHook);
      if (remove(hook) && detached) koffi.unregister(callback);
    };
  }
  return {
    watchLocation,
    compositionClock() {
      if (clock === undefined) clock = createClock();
      return clock?.() ?? null;
    },
    /** @param {Window} win */
    local: win => Number(win.getNativeWindowHandle().readBigUInt64LE()),
    /** @param {number} h */
    previous: h => Number(previous(h, 3)),
    foreground: () => Number(foreground()),
    /** @param {number} h */
    dpi: h => dpi(h),
    /** @param {number} h */
    dragging(h) {
      if (!guiThread(0, info)) return null;
      if (!(info.readUInt32LE(4) & 2)) return false; // GUI_INMOVESIZE
      return Number(info.readBigUInt64LE(8)) === h && Number(info.readBigUInt64LE(40)) === h ? true : null;
    },
    /** @param {number} h */
    topmost: h => (style(h, -20) & 8) !== 0,
    /** @param {number} h */
    pid(h) {
      const value = [0];
      return owner(h, value) ? value[0] : 0;
    },
    /** @param {number} h */
    visible(h) {
      if (!visible(h) || iconic(h)) return false;
      if (attribute(h, 14, buffer, 4) !== 0) throw Error('Unknown visibility');
      return !buffer.readUInt32LE(0);
    },
    /** @param {number} h */
    bounds(h) {
      if (attribute(h, 9, buffer, 16) !== 0) throw Error('Unknown frame');
      return { left: buffer.readInt32LE(0), top: buffer.readInt32LE(4),
        right: buffer.readInt32LE(8), bottom: buffer.readInt32LE(12) };
    },
    /** @param {number} h */
    origin(h) {
      if (!getRect(h, buffer)) throw Error('Unknown strip origin');
      const x = buffer.readInt32LE(0), y = buffer.readInt32LE(4);
      return { x, y, width:buffer.readInt32LE(8)-x, height:buffer.readInt32LE(12)-y };
    },
    // Only for the owned strip, whose fixed-size frame restores the old
    // width on WM_WINDOWPOSCHANGING. Use SWP_NOSENDCHANGING on width
    // transitions only. Verify the resulting native rectangle in beginMove.
    /** @param {number} h @param {number} x @param {number} y @param {number} [width] @param {number} [height] */
    translate: (h,x,y,width,height) => !!move(h, 0, x, y, width ?? 0, height ?? 0,
      (width == null ? 0x01 : 0x0400) | 0x04 | 0x10 | 0x0200), // keep z order, activation and owner
    // A capture overlay may span the screen but draw only a border or a
    // widget. Window regions use the window origin, including resize borders,
    // not the DWM visible frame. No region or a failed query keeps the box.
    /** @param {number} h @param {number} left @param {number} top @param {number} right @param {number} bottom */
    intersects(h, left, top, right, bottom) {
      const region = createRegion(0, 0, 0, 0);
      if (!region) return true;
      try {
        const kind = getRegion(h, region);
        if (kind === 1) return false; // NULLREGION
        if ((kind !== 2 && kind !== 3) || !getRect(h, buffer)) return true;
        const x = buffer.readInt32LE(0), y = buffer.readInt32LE(4);
        if (left < x || top < y || right > buffer.readInt32LE(8) || bottom > buffer.readInt32LE(12)) return true;
        buffer.writeInt32LE(left - x, 0);
        buffer.writeInt32LE(top - y, 4);
        buffer.writeInt32LE(right - x, 8);
        buffer.writeInt32LE(bottom - y, 12);
        return rectInRegion(region, buffer) !== 0;
      } finally {
        deleteRegion(region);
      }
    },
    /** @param {number} h @param {number} after */
    insert: (h, after) => !!move(h, after, 0, 0, 0, 0, 0x10 | 0x01 | 0x02 | 0x0200) // no activate/move/size/owner change
  };
}

/** @param {ReturnType<typeof windows>} [os] */
function createWindowLayer(os = windows()) {
  /** @param {Target} frame */
  function target({ windowId, rect }) {
    const [pid, h] = windowId.split(':').map(Number);
    if (!Number.isSafeInteger(h) || !h || !pid || os.pid(h) !== pid || !os.visible(h) || os.topmost(h)) return 0;
    const b = os.bounds(h);
    return b.left === rect.x && b.top === rect.y && b.right === rect.x + rect.width &&
      b.bottom === rect.y + rect.height ? h : 0;
  }

  /** @param {number} h */
  function above(h) {
    let next = os.previous(h);
    for (let n = 0; next && n < 512; n++) {
      if (os.visible(next)) return next;
      next = os.previous(next);
    }
    if (next) throw Error('Incomplete layer order');
    return 0;
  }

  /** @param {Window} win @param {Target} frame @param {Window|null} [strip] */
  function place(win, frame, strip) {
    try {
      const t = target(frame);
      if (!t) return false;
      const below = strip ? os.local(strip) : t;
      const h = os.local(win);
      if (!h || os.pid(h) !== process.pid || os.topmost(h)) return false;
      if (strip && (os.pid(below) !== process.pid || above(t) !== below)) return false;
      const confirmed = () => above(below) === h && !os.topmost(h);
      if (confirmed()) return true;
      try { win.moveAbove('window:' + below + ':0'); } catch { /* Native fallback below. */ }
      if (!confirmed()) {
        const prev = above(below);
        if (prev === h || os.topmost(h) || target(frame) !== t || os.pid(h) !== process.pid) return false;
        // Never pass a topmost handle as the insertion point.
        if (!os.insert(h, prev && !os.topmost(prev) ? prev : 0)) return false;
      }
      return target(frame) === t && confirmed() && (!strip || above(t) === below);
    } catch { return false; }
  }

  // Rectangles are physical pixels. Suppress the card even on partial
  // overlap. A partly covered strip may stay below the covering window.
  /** @param {Target} frame @param {Electron.Rectangle} area @param {number[]} skip @param {boolean} partial */
  function clear(frame, area, skip, partial) {
    try {
      const t = target(frame);
      if (!t) return false;
      let h = os.previous(t);
      let exposed = [{ left: area.x, top: area.y, right: area.x + area.width, bottom: area.y + area.height }];
      for (let n = 0; h && n < 512; n++, h = os.previous(h)) {
        if (skip.includes(h) || !os.visible(h)) continue;
        const b = os.bounds(h);
        const remaining = [];
        for (const r of exposed) {
          const left = Math.max(r.left, b.left), top = Math.max(r.top, b.top);
          const right = Math.min(r.right, b.right), bottom = Math.min(r.bottom, b.bottom);
          if (left >= right || top >= bottom) { remaining.push(r); continue; }
          if (os.intersects?.(h, left, top, right, bottom) === false) { remaining.push(r); continue; }
          if (partial) return false;
          if (top > r.top) remaining.push({ ...r, bottom: top });
          if (bottom < r.bottom) remaining.push({ ...r, top: bottom });
          if (left > r.left) remaining.push({ left: r.left, top, right: left, bottom });
          if (right < r.right) remaining.push({ left: right, top, right: r.right, bottom });
        }
        if (!remaining.length || remaining.length > 64) return false;
        exposed = remaining;
      }
      return !h && target(frame) === t;
    } catch { return false; }
  }
  // Geometry only. The live window must still be the verified foreground
  // target. A resize or DPI transition requires a new accessibility sample.
  /** @param {Target & {dpi:number}} frame */
  function dragPosition({ windowId, rect, dpi }) {
    try {
      const [pid, h] = windowId.split(':').map(Number);
      if (!Number.isSafeInteger(h) || !h || !pid || os.foreground() !== h) return null;
      const moving = os.dragging(h);
      if (moving == null || os.pid(h) !== pid || os.dpi(h) !== dpi || !os.visible(h) || os.topmost(h)) return null;
      const b = os.bounds(h);
      if (b.right - b.left !== rect.width || b.bottom - b.top !== rect.height || os.foreground() !== h) return null;
      return { x:b.left, y:b.top, width:rect.width, height:rect.height, moving };
    } catch { return null; }
  }

  // GetWindowRect and SetWindowPos share a physical origin. Never round a
  // moving strip through DIPs or pass the target handle to SetWindowPos.
  /** @param {Window} win @param {number} dpi
   *  @param {{pixels:Electron.Rectangle,inset:number}|null} [prior] */
  function beginMove(win, dpi, prior) {
    try {
      const h = os.local(win);
      const valid = () => !!h && h === os.local(win) && os.pid(h) === process.pid &&
        os.dpi(h) === dpi && !os.topmost(h);
      if (!valid()) return null;
      const actual = os.origin(h);
      const initial = prior?.inset ?? 0;
      // Only carry a narrowed fit across gestures if the same window still
      // occupies that exact landing. Its extra native height is transparent.
      if (prior && initial && (actual.x !== prior.pixels.x || actual.y !== prior.pixels.y ||
          actual.width !== prior.pixels.width)) return null;
      const start = { ...actual, x:actual.x-initial, width:actual.width+initial };
      const minimum = Math.ceil(80 * dpi / 96);
      let lastX = 0, lastY = 0, lastInset = initial;
      /** @param {number} dx @param {number} dy @param {number} [inset] */
      function translate(dx, dy, inset = 0) {
        try {
          if (!valid() || !Number.isInteger(inset) || inset < 0 || start.width - inset < minimum) return false;
          if (dx === lastX && dy === lastY && inset === lastInset) return true;
          const x = start.x + dx + inset, y = start.y + dy;
          if (inset === lastInset) {
            if (!os.translate(h, x, y)) return false;
          } else {
            // Keep the right edge and the actual native height. An enforced
            // minimum width must never push the strip beyond its safe gap.
            const width = start.width - inset;
            if (!os.translate(h, x, y, width, start.height)) return false;
            const actual = os.origin(h);
            if (actual.x !== x || actual.y !== y || actual.width !== width || actual.height !== start.height) return false;
          }
          lastX = dx;
          lastY = dy;
          lastInset = inset;
          return true;
        } catch { return false; }
      }
      return Object.assign(translate, { bounds:start });
    } catch { return null; }
  }

  /** @param {number} hz */
  function refreshClock(hz) {
    try {
      const sample = os.compositionClock();
      if (!sample || !(hz > 0)) return null;
      const {period,blank} = sample;
      // Electron may round a fractional refresh rate to an integer.
      if (!(period > 0) || !(Math.abs(1000 / period - hz) <= 1) ||
          !(Math.abs(performance.now() - blank) <= 2 * period)) return null;
      return sample;
    } catch { return null; }
  }

  return { place, clear, local: os.local, dragPosition, beginMove, refreshClock, watchLocation:os.watchLocation };
}

module.exports = { createWindowLayer };
