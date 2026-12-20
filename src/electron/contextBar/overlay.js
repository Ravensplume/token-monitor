// @ts-check
'use strict';

const path = require('node:path');
const { placeBar, placeCard } = require('./placement');
const { createWindowLayer } = require('./windowLayer');

/** @typedef {Parameters<Parameters<typeof import('./controller').createContextBarController>[0]['onState']>[0]} State */
/** @typedef {Extract<State,{visible:true}>} Visible */
/** @typedef {{showSpeed?:boolean,showCache?:boolean,showUsage?:boolean,showUsageWarning?:boolean,usageThreshold?:number,showCompactionWarning?:boolean,compactionThreshold?:number}} Metrics */
/** @typedef {Parameters<typeof placeBar>[2] & Metrics & {theme?:string,language?:string}} Options */
/** @typedef {{electron:Pick<typeof import('electron'),'BrowserWindow'|'screen'|'nativeTheme'|'powerMonitor'>,logger?:(message:string)=>void,layerFactory?:typeof createWindowLayer,readCost?:()=>string|null,readWeeklyRemaining?:()=>number|null}} Host */
/** @typedef {(window:Electron.BrowserWindow)=>boolean} Guard */

const categories = /** @type {const} */ (['toolOutput', 'user', 'assistant', 'toolCall', 'instructions']);
const locales = /** @type {const} */ (['en', 'zh-CN', 'zh-TW', 'ko', 'ja', 'es', 'pt-BR']);
const reasons = ['empty', 'image', 'reasoning', 'metadata', 'unknown', 'compaction', 'rollback', 'invalid', 'limit'];
// Match the host's 30-minute recent-context horizon. A quiet log can still
// have a valid estimate, so label the age rather than inventing a reset.
const OLD_LOG = 30 * 60 * 1000;
const RATE_TTL = 60000;
const TOP_CHECK_MS = 500;
const STRIP_IDLE_MS = 15000;
const PAINT_TIMEOUT_MS = 1000;

// Snapshot physical work areas once per drag. A strip may span two
// equal-scale monitors only across their shared, unobstructed edge.
/** @param {Electron.Screen} screen @param {Electron.Display} origin @param {Electron.Display[]} displays @param {number} dpi */
function dragAreas(screen, origin, displays, dpi) {
  /** @param {Electron.Display} display */
  function area(display) {
    const { x, y, width, height } = screen.dipToScreenRect(null, display.workArea);
    return { left:x, top:y, right:x+width, bottom:y+height, hz:display.displayFrequency };
  }
  const areas = [area(origin)];
  if (Math.round(origin.scaleFactor * 96) !== dpi) return areas;
  for (const display of displays) {
    if (display.id !== origin.id && display.scaleFactor === origin.scaleFactor) areas.push(area(display));
  }
  const regions = areas.slice();
  for (const a of areas) for (const b of areas) {
    if (a.right === b.left) {
      regions.push({ left:a.left, right:b.right, top:Math.max(a.top,b.top),
        bottom:Math.min(a.bottom,b.bottom), hz:a.hz });
    } else if (a.bottom === b.top) {
      regions.push({ top:a.top, bottom:b.bottom, left:Math.max(a.left,b.left),
        right:Math.min(a.right,b.right), hz:a.hz });
    }
  }
  return regions;
}

/** @param {Electron.Rectangle} a @param {Electron.Rectangle} b */
function sameRect(a, b) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

// Compare against the original translated gap, not the previous sample.
// A rounding change is harmless only if the new gap still fits the strip.
/** @param {Electron.Rectangle} old @param {Electron.Rectangle} gap @param {Electron.Rectangle} bar */
function fitsLanding(old, gap, bar) {
  if (sameRect(old, gap)) return true;
  const right = gap.x + gap.width, bottom = gap.y + gap.height;
  return Math.abs(old.x - gap.x) <= 2 && Math.abs(old.y - gap.y) <= 2 &&
    Math.abs(old.x + old.width - right) <= 2 && Math.abs(old.y + old.height - bottom) <= 2 &&
    bar.x >= gap.x && bar.y >= gap.y && bar.x + bar.width <= right && bar.y + bar.height <= bottom;
}

/** @param {Visible} state */
function recentRate({ analysis }) {
  const { sampledAt, tokPerSec } = analysis?.metrics ?? {};
  if (sampledAt == null || tokPerSec == null || !(tokPerSec > 0) || !Number.isFinite(tokPerSec)) return null;
  const age = Date.now() - sampledAt;
  return age >= 0 && age < RATE_TTL ? tokPerSec : null;
}

/** @param {Visible} state @param {boolean} old @param {boolean} dark @param {string} language @param {Metrics} prefs */
function displayData(state, old, dark, language, prefs) {
  const { status, lockSuffix, mode, analysis } = state;
  const raw = analysis?.counts;
  const counts = raw ? categories.map(key => raw[key]) : null;
  const used = analysis?.context?.contextTokens ?? null;
  const capacity = analysis?.context?.contextWindow ?? null;
  const total = analysis?.total ?? null;
  const hit = analysis?.metrics?.cacheHitRate;
  const meterStatus = analysis?.meterStatus ?? 'current';
  const historical = meterStatus === 'previous' || meterStatus === 'inherited';
  const usageThreshold = prefs.showUsageWarning === true ? prefs.usageThreshold ?? null : null;
  // The reported occupancy and local estimates are independent clocks. Never
  // borrow from free space or alter the original estimates to force a match.
  let segments = null;
  let adjusted = false;
  const intact = analysis && analysis.scope !== 'unknown' &&
    (counts || analysis.reasons.some(key => ['image', 'reasoning', 'metadata', 'unknown'].includes(key)));
  const meterOnly = !intact && analysis?.meterStatus != null && meterStatus !== 'waiting' &&
    used != null && used >= 0 && capacity != null && capacity > 0;
  if (meterOnly) {
    segments = [Math.min(used,capacity),Math.max(0,capacity-used)];
  } else if (intact && used != null && used >= 0 && capacity && capacity > 0) {
    // Preserve the real residual even when the log reports over-capacity.
    // With zero free space the flex track automatically fits the used parts.
    const factor = total && total > used ? used / total : 1;
    adjusted = factor < 1;
    segments = (counts ?? [0, 0, 0, 0, 0]).map(n => n * factor);
    segments.push(Math.max(0, used - (total ?? 0)), Math.max(0, capacity - used));
  }
  return {
    locale: locales.find(code => code === language) ?? 'en',
    showSpeed: prefs.showSpeed !== false,
    showCache: prefs.showCache !== false,
    showUsage: prefs.showUsage !== false,
    // Compare the reported tokens before rounding the displayed percentage.
    usageThreshold,
    usageWarning: !historical && usageThreshold != null &&
      used != null && capacity != null && capacity > 0 && used * 100 >= capacity * usageThreshold,
    dark, old, status, bindingReason: state.bindingReason, locked: mode === 'locked' ? lockSuffix : null,
    counts, total, used, capacity, segments, adjusted, meterOnly, meterStatus,
    tokPerSec: historical ? null : recentRate(state),
    cacheHitRate: !historical && hit != null && hit >= 0 && hit <= 1 ? hit : null,
    reasons: reasons.filter(reason => analysis?.reasons.includes(reason)),
    updatedAt: analysis?.context ? analysis.measuredAt ?? null : analysis?.updatedAt ?? null
  };
}

/** @param {Visible} current @param {Metrics} prefs */
function activityData(current, prefs) {
  const activity = current.analysis?.activity;
  if (!activity) return undefined;
  const { workMs, partialTime, compactions, partialCount } = activity;
  return { workMs, partialTime, compactions, partialCount,
    warning: prefs.showCompactionWarning !== false && compactions >= (prefs.compactionThreshold ?? 3) };
}

/** @typedef {ReturnType<typeof displayData> & {weeklyRemaining?:number|null,sessionCost?:string|null,activity?:ReturnType<typeof activityData>}} SurfaceData */
/** @typedef {SurfaceData & {card:boolean,width:number}} Payload */

/**
 * Only a fully loaded strip can be parked. The isolated preload clears it
 * and acknowledges a fresh frame before it can be revealed again.
 * @param {Host} host @param {boolean} card @param {()=>void} [onFailure] @param {()=>void} [onResize]
 * @param {()=>void} [onTimeout]
 */
function surface({ electron, logger }, card, onFailure, onResize, onTimeout) {
  /** @type {Electron.BrowserWindow|null} */
  let win = null;
  /** @type {Payload|null} */
  let data = null;
  let ready = false;
  let paintedWidth = 0;
  /** @type {Guard|null} */
  let guard = null;
  let retryAt = 0;
  let masked = false;
  let waiting = false;
  let ticket = 0;
  let sent = '';
  /** @type {NodeJS.Timeout|undefined} */
  let deadline;

  function close() {
    clearTimeout(deadline);
    waiting = false;
    ticket = 0;
    sent = '';
    const previous = win;
    win = null;
    ready = false;
    guard = null;
    masked = false;
    retryAt = 0;
    paintedWidth = 0;
    data = null;
    if (previous && !previous.isDestroyed()) previous.destroy();
  }

  // A native hide/show restarts the long system transition. A failed
  // placement and a transient loss of geometry must both retract the strip.
  /** @param {Electron.BrowserWindow} window */
  function conceal(window) {
    try {
      window.setOpacity(0);
      return window.getOpacity() === 0;
    } catch { return false; }
  }

  function park() {
    if (!ready || !win || card || win.isDestroyed()) return close();
    if (!data) return;
    clearTimeout(deadline);
    if (!conceal(win)) return close();
    masked = false;
    waiting = true;
    sent = '';
    retryAt = paintedWidth = 0;
    data = null;
    win.webContents.send('context-bar:display', null);
    deadline = setTimeout(close, STRIP_IDLE_MS);
  }

  function check() {
    if (!win || !ready || !data || waiting || Date.now() < retryAt) return false;
    if (!guard) return win.isVisible();
    const hidden = !win.isVisible();
    if (hidden) {
      win.setOpacity(0);
      win.showInactive();
    }
    if (!guard(win)) {
      masked = !card && conceal(win);
      if (!masked) win.hide();
      retryAt = Date.now() + 500;
      return false;
    }
    if (hidden || masked) win.setOpacity(1);
    masked = false;
    retryAt = 0;
    return true;
  }

  function paint() {
    if (!win || !ready || !data) return;
    // Position changes still require layer validation, but no DOM rebuild.
    // Only the detail card renders the timestamp. A recheck can refresh
    // that timestamp without changing a single visible strip metric.
    const key = JSON.stringify(card ? data : { ...data, updatedAt:null });
    if (key !== sent) {
      sent = key;
      if (waiting) {
        // A hidden renderer may throttle animation frames. Keep opacity at
        // zero until the reply for this exact display arrives.
        if (!win.isVisible()) win.showInactive();
        win.webContents.send('context-bar:display', data, ++ticket);
      } else win.webContents.send('context-bar:display', data);
    }
    if (waiting) return;
    if (guard) check();
    else if (!win.isVisible()) win.showInactive();
  }

  /** @param {Electron.Rectangle} bounds @param {SurfaceData} next @param {Guard|null} verify */
  function show(bounds, next, verify, alreadyPlaced = false) {
    if (win && Boolean(verify) !== Boolean(guard)) close();
    guard = verify;
    if (waiting && !data) {
      clearTimeout(deadline);
      deadline = setTimeout(() => {
        close();
        onTimeout?.();
      }, PAINT_TIMEOUT_MS);
    }
    // The renderer's width is a maximum. The native viewport can be
    // temporarily narrower at the edge and already fits the content.
    data = { ...next, card, width:alreadyPlaced && data ? data.width : bounds.width };
    if (win) {
      // A failed layer check applies to the old position. A moved strip
      // still has to pass the guard before becoming visible.
      const previous = retryAt || !alreadyPlaced ? win.getBounds() : null;
      if (previous && (previous.x !== bounds.x || previous.y !== bounds.y)) retryAt = 0;
      if (!alreadyPlaced && previous && !sameRect(previous, bounds)) win.setBounds(bounds);
      paint();
      return;
    }
    const current = new electron.BrowserWindow({
      ...bounds, show: false, frame: false, type: 'toolbar', focusable: false,
      transparent: true, backgroundColor: '#00000000', thickFrame: false, hasShadow: false,
      alwaysOnTop: !guard, skipTaskbar: true, resizable: false, movable: false,
      minimizable: false, maximizable: false, fullscreenable: false,
      webPreferences: {
        preload: path.join(__dirname, 'overlayPreload.js'), zoomMode: 'isolated',
        // A moving target may cover the strip until its next frame is
        // acknowledged. That frame must run before we can restore stacking.
        ...(!card && guard ? { backgroundThrottling: false } : {}),
        sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false
      }
    });
    win = current;
    if (!card) {
      current.webContents.ipc.on('context-bar:painted', (event, id) => {
        if (win !== current || event.senderFrame !== current.webContents.mainFrame ||
            !waiting || !data || id !== ticket) return;
        clearTimeout(deadline);
        waiting = false;
        if (!guard || check()) current.setOpacity(1);
      });
      current.webContents.ipc.on('context-bar:width', (event, value, id = 0) => {
        if (win !== current || event.senderFrame !== current.webContents.mainFrame || !data || id !== ticket ||
          !Number.isInteger(value) || value < 1 || value > data.width || value === paintedWidth) return;
        paintedWidth = value;
        onResize?.();
      });
    }
    current.setIgnoreMouseEvents(true);
    // Windows may inflate even a frameless constructor's initial bounds.
    current.setBounds(bounds);
    current.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    current.webContents.on('will-navigate', event => event.preventDefault());
    function failed() {
      if (win !== current) return;
      close();
      onFailure?.();
      logger?.('[context-bar] display unavailable');
    }
    current.once('closed', failed);
    current.webContents.once('render-process-gone', failed);
    current.webContents.once('preload-error', failed);
    current.loadFile(path.join(__dirname, '../renderer/contextBar/overlay.html')).then(() => {
      if (win !== current) return;
      ready = true;
      paint();
    }).catch(failed);
  }

  return {
    show, close, park, check, window: () => win, width: () => paintedWidth,
    /** @param {number|null} percent */
    refreshWeekly(percent) {
      if (!data || data.card || data.weeklyRemaining === percent) return;
      data = { ...data, weeklyRemaining: percent };
      paint();
    },
    /** @param {string|null} cost */
    refreshCost(cost) {
      if (!data?.card || data.sessionCost === cost) return;
      data = { ...data, sessionCost: cost };
      paint();
    },
    owns: (/** @type {Electron.BaseWindow} */ candidate) => win !== null && candidate === win
  };
}

/** @param {Host} host */
function createContextBarOverlay(host) {
  const { screen, nativeTheme, powerMonitor } = host.electron;
  /** @type {ReturnType<typeof createWindowLayer>|null|undefined} */
  let layer;
  function getLayer() {
    if (layer === undefined) {
      try { layer = (host.layerFactory ?? createWindowLayer)(); }
      catch { layer = null; }
    }
    return layer;
  }
  const strip = surface(host, false, close, () => {
    if (hoverTicks) refresh();
  }, refresh);
  const card = surface(host, true);
  /** @type {Options} */
  let options = {};
  /** @type {Visible|null} */
  let state = null;
  /** @type {ReturnType<typeof placeBar>} */
  let layout = null;
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  let disposed = false;
  let old = false;
  let rateVisible = false;
  let hoverTicks = 0;
  let costTicks = 0;
  let weeklyTicks = 0;
  let lastWidth = 0;
  let lastGeometry = '';
  let lastTopCheck = 0;
  /** @type {NodeJS.Timeout|undefined} */
  let dragTimer;
  let releasedAt = 0;
  let edgeMasked = false;
  /** @type {((dx:number,dy:number,moving:boolean)=>boolean)|null} */
  let moveStrip = null;
  // Retain the physical landing point through ordinary data updates. A
  // round trip through integer DIPs can resize a transparent window.
  /** @type {{pixels:Electron.Rectangle,rect:Electron.Rectangle,anchor:Electron.Rectangle,clippedLeft:boolean,inset:number}|null} */
  let landing = null;
  let watchedId = '';
  let watchGeneration = 0;
  /** @type {(()=>void)|null} */
  let unsubscribe = null;

  /** @param {string} id */
  function watchMovement(id) {
    if (watchedId === id) return;
    watchedId = id;
    const generation = ++watchGeneration;
    try { unsubscribe?.(); } catch { /* already detached */ }
    unsubscribe = null;
    if (!id || !layer?.watchLocation) return;
    try {
      unsubscribe = layer.watchLocation(id, ended => {
        if (watchGeneration === generation && !followDrag(ended ? 'end' : undefined) && dragTimer) detach(true);
      });
    } catch { /* Foreground hints and the timer remain available. */ }
  }

  function stopDrag() {
    // Any path other than a validated return must clear the hidden strip.
    if (edgeMasked) strip.park();
    edgeMasked = false;
    clearInterval(dragTimer);
    dragTimer = undefined;
    releasedAt = 0;
    moveStrip = null;
  }

  // Translate from the last confirmed physical anchor, never from a rounded
  // DIP position. No display data or hover card is created during a drag.
  /** @param {Visible|'end'} [release] */
  function followDrag(release) {
    const win = strip.window();
    if (!state?.layer || state.layer.background || !state.anchor || state.mode !== 'auto' ||
        !state.analysis || options.manual || !layout || !win || win.isDestroyed() ||
        !win.isVisible() || win.getOpacity() !== (edgeMasked ? 0 : 1) || !layer?.dragPosition) return false;
    const target = { ...state.layer, rect:state.rect, dpi:state.dpi };
    let live = layer.dragPosition(target);
    if (!live) return false;
    if (!dragTimer && (!live.moving || (live.x === state.rect.x && live.y === state.rect.y))) return false;
    // During a fast drag the target can advance twice between the DWM read
    // and layer check. Recheck only a new physical position, never spin.
    for (let attempt = 0; !layer.place(win, { ...state.layer, rect:live }); attempt++) {
      if (attempt >= 2) return false;
      const fresh = layer.dragPosition(target);
      if (!fresh || (fresh.x === live.x && fresh.y === live.y)) return false;
      live = fresh;
    }
    const { moving, ...rect } = live;
    // An analysis requested at the last stop may finish after the same
    // foreground window has moved on. Only trust the validated live rect.
    let advanced = false;
    if (release && release !== 'end' && !sameRect(rect, release.rect)) {
      // A new point can supersede the position, but not evidence that
      // controls have occupied the original gap. Compare at one origin.
      if (!landing || !release.anchor) return 'unsafe';
      const gap = { ...release.anchor,
        x:release.anchor.x + landing.rect.x - release.rect.x,
        y:release.anchor.y + landing.rect.y - release.rect.y };
      if (!fitsLanding(landing.anchor, gap, landing.pixels)) return 'unsafe';
      advanced = true;
    }
    const dx = rect.x - state.rect.x, dy = rect.y - state.rect.y;
    // Bridge mouse-up to a fresh locator sample for the same selection.
    if (!moving) {
      const now = Date.now();
      releasedAt ||= now;
      if (now < releasedAt || now - releasedAt > 160) return false;
    } else releasedAt = 0;
    if (!moveStrip) {
      const translate = layer.beginMove(win, state.dpi, landing);
      if (!translate) return false;
      // The layout was already fitted to the verified gap. Keep that fit
      // until release or until the bar no longer fits the usable desktop.
      // Windows can pad the native window below the painted strip. Preserve
      // the native height for moves but validate only the visible strip.
      const fitted = landing?.pixels ?? screen.dipToScreenRect(null, layout.bar);
      const bar = translate.bounds ? { ...translate.bounds, height:fitted.height } : fitted;
      const origin = state.rect;
      const gap = landing?.anchor ?? state.anchor;
      const display = screen.getDisplayMatching(layout.bar);
      const displays = screen.getAllDisplays?.() ?? [];
      const areas = dragAreas(screen, display, displays, state.dpi);
      const leftEdge = displays.length === 1 && display.bounds.x === display.workArea.x &&
        Math.round(display.scaleFactor * 96) === state.dpi;
      const clippedLeft = landing?.clippedLeft ?? (gap.x < areas[0].left);
      const minimum = Math.ceil(80 * state.dpi / 96);
      const slack = Math.ceil(4 * state.dpi / 96);
      let hz = areas[0].hz;
      // DWM timing is desktop-wide. With one matching display, take the
      // first live sample in a short lead window before each refresh.
      // On multiple monitors keep the per-display rate fallback.
      const clock = displays.length === 1 ? layer.refreshClock?.(hz) : null;
      const start = clock ? clock.blank - Math.min(2, clock.period / 4) : performance.now();
      let lastSlot = -Infinity;
      moveStrip = (x,y,dragging) => {
        const left = bar.x + x, top = bar.y + y;
        let inset = 0;
        let work = areas.find(a => left >= a.left && top >= a.top &&
          left + bar.width <= a.right && top + bar.height <= a.bottom);
        if (!work) {
          const home = areas[0];
          if (!leftEdge || left >= home.left || left + bar.width > home.right ||
              top < home.top || top + bar.height > home.bottom) return false;
          const overflow = home.left - left;
          if (bar.width - overflow < minimum) {
            if (!dragging) return false;
            if (!edgeMasked) {
              try { win.setOpacity(0); } catch { return false; }
              if (win.getOpacity() !== 0) return false;
              edgeMasked = true;
              lastSlot = -Infinity;
            }
            return true;
          }
          // Trim only the physical pixels beyond the screen. The same
          // display cadence below limits both position and width updates.
          inset = overflow;
          work = home;
        }
        // Ignore tiny reversals, then expand pixel for pixel. Keeping this
        // rule on mouse-up avoids a final snap or a trailing animation.
        const previousInset = landing?.inset ?? 0;
        if (inset < previousInset) {
          inset = Math.min(previousInset, Math.max(0, work.left + slack - left));
        }
        if (hz !== work.hz) {
          hz = work.hz;
          lastSlot = -Infinity;
        }
        // Limit writes, never validation. The hook and fallback poll both
        // sample live coordinates. No queued point can replay after release.
        if (!dragging) lastSlot = -Infinity;
        if (!edgeMasked && landing?.rect.x === origin.x+x && landing.rect.y === origin.y+y &&
            landing.inset === inset) return true;
        if (dragging && hz > 0) {
          const slot = Math.floor((performance.now() - start) / (clock?.period ?? 1000 / hz));
          if (slot === lastSlot) return true;
          lastSlot = slot;
        }
        if (!translate(x,y,inset)) return false;
        if (edgeMasked) {
          try { win.setOpacity(1); } catch { return false; }
          edgeMasked = false;
        }
        landing = {
          clippedLeft, inset,
          pixels: { ...bar, x:left+inset, y:top, width:bar.width-inset },
          rect: { ...origin, x:origin.x+x, y:origin.y+y },
          anchor: { ...gap, x:gap.x+x, y:gap.y+y }
        };
        return true;
      };
    }
    if (!moveStrip(dx, dy, moving && (!release || advanced))) return false;
    if (!dragTimer) {
      leave();
      dragTimer = setInterval(() => {
        if (!followDrag()) detach(true);
      }, 8);
    }
    return advanced ? 'advanced' : true;
  }

  function leave() {
    hoverTicks = 0;
    costTicks = 0;
    card.close();
  }

  // A shell restore can finish after the wake event. Retry on the existing
  // heartbeat, including after a clock adjustment. A following window must
  // never be raised here, even when native ordering is unavailable.
  function checkTopmost() {
    if (!state || state.layer) return;
    lastTopCheck = Date.now();
    for (const win of [strip.window(), card.window()]) {
      if (!win || win.isDestroyed() || !win.isVisible()) continue;
      try {
        if (!win.isAlwaysOnTop()) win.setAlwaysOnTop(true, 'pop-up-menu');
      } catch { /* The shell may still be restoring one of the windows. */ }
    }
  }

  function hide(temporary = false) {
    landing = null;
    watchMovement('');
    stopDrag();
    if (timer) {
      clearInterval(timer);
      timer = undefined;
      nativeTheme.removeListener('updated', refresh);
      powerMonitor?.removeListener('resume', checkTopmost);
      powerMonitor?.removeListener('unlock-screen', checkTopmost);
    }
    lastTopCheck = 0;
    layout = null;
    leave();
    if (temporary) strip.park();
    else strip.close();
  }

  function oldLog() {
    const a = state?.analysis;
    return !!a && Date.now() - (a.measuredAt ?? a.updatedAt) >= OLD_LOG;
  }

  /** @param {Electron.Rectangle} bar */
  function paintedBar(bar) {
    const width = Math.min(strip.width() || bar.width, bar.width);
    return { ...bar, x: bar.x + bar.width - width, width };
  }

  /** @param {import('./windowLayer').Target} target @param {Electron.Rectangle} area @param {boolean} partial */
  function clear(target, area, partial) {
    const api = getLayer();
    if (!api) return false;
    try {
      const ignore = [strip.window(), card.window()].flatMap(w => w && !w.isDestroyed() ? [api.local(w)] : []);
      return api.clear(target, screen.dipToScreenRect(null, area), ignore, partial);
    } catch { return false; }
  }

  /** @param {import('./foreground').Frame} frame */
  function backgroundVisible(frame) {
    const next = placeBar(screen, { ...frame, layer:frame, mode: 'auto' }, options);
    if (!next) return false;
    const key = JSON.stringify([frame.windowId, frame.dpi, next.bar.width, options]);
    if (key !== lastGeometry) lastWidth = 0;
    lastGeometry = key;
    // A covered strip is destroyed. Its container can be much wider than
    // its painted content, so keep the last measurement across heartbeats.
    if (strip.width()) lastWidth = strip.width();
    const width = Math.min(lastWidth || next.bar.width, next.bar.width);
    return clear(frame, { ...next.bar, width, x: next.bar.x + next.bar.width - width }, false);
  }

  /** @param {Electron.BrowserWindow} win */
  function alignStrip(win) {
    return !!state?.layer && !!layer?.place(win, { ...state.layer, rect: state.rect });
  }

  /** @param {Electron.BrowserWindow} win */
  function alignCard(win) {
    if (!state?.layer || !layer || !strip.window()) return false;
    const target = { ...state.layer, rect: state.rect };
    return clear(target, win.getBounds(), true) && layer.place(win, target, strip.window());
  }

  function readCost() {
    if (!state?.analysis || !host.readCost) return null;
    try { return host.readCost(); } catch { return null; }
  }

  function readWeekly() {
    // Keep the existing middle-slot preference for already installed profiles.
    if (!state?.analysis || options.showCache === false) return null;
    try {
      const value = host.readWeeklyRemaining?.();
      return typeof value === 'number' && value >= 0 && value <= 100 ? value : null;
    } catch { return null; }
  }

  function draw() {
    if (!state || !layout) return;
    const { bar, visible } = layout;
    const { theme, language = 'zh-CN' } = options;
    const dark = theme === 'dark' || (theme !== 'light' && nativeTheme.shouldUseDarkColors);
    const data = displayData(state, old, dark, language, options);
    rateVisible = data.tokPerSec != null;
    const follow = state.layer && getLayer();
    if (!follow && state.layer?.background) return hide();
    strip.show(bar, { ...data, weeklyRemaining: readWeekly() }, follow ? alignStrip : null, !!landing);
    watchMovement(follow && state.layer && !state.layer.background && state.mode === 'auto' &&
      !options.manual && state.anchor && state.analysis ? state.layer.windowId : '');
    if (hoverTicks === 3) {
      const bounds = placeCard(paintedBar(bar), visible, data.meterOnly ? 200 : data.counts || data.segments ? 376 : 154);
      if (bounds) {
        costTicks = 0;
        card.show(bounds, { ...data, sessionCost: readCost(), activity: activityData(state, options) }, follow ? alignCard : null);
      } else card.close();
    }
  }

  /** @param {Electron.Rectangle} bar */
  function overStrip(bar) {
    const { x, y } = screen.getCursorScreenPoint();
    bar = paintedBar(bar);
    if (x < bar.x || x >= bar.x + bar.width || y < bar.y || y >= bar.y + bar.height) return false;
    const radius = bar.height / 2;
    const half = bar.width / 2;
    const dx = Math.abs(x + 0.5 - (bar.x + bar.width / 2));
    const dy = y + 0.5 - (bar.y + radius);
    return Math.hypot(Math.max(0, dx - (half - radius)), dy) <= radius;
  }

  function tick() {
    if (!layout || dragTimer || followDrag()) return;
    if (!strip.check()) { if (hoverTicks) leave(); return; }
    // A quota update or reset need not change the current transcript.
    if (++weeklyTicks >= 10) {
      weeklyTicks = 0;
      strip.refreshWeekly(readWeekly());
    }
    if (!overStrip(layout.bar) || (state?.layer && layer &&
      !clear({ ...state.layer, rect: state.rect }, paintedBar(layout.bar), true))) {
      if (hoverTicks) leave();
    } else if (hoverTicks < 3 && ++hoverTicks === 3) draw();
    else if (hoverTicks === 3 && card.check() && ++costTicks >= 10) {
      costTicks = 0;
      card.refreshCost(readCost());
    }
    const elapsed = Date.now() - lastTopCheck;
    if (!state?.layer && (elapsed < 0 || elapsed >= TOP_CHECK_MS)) checkTopmost();
    if (old !== oldLog() || (rateVisible && state && recentRate(state) == null)) refresh();
  }

  function refresh() {
    if (!state) return;
    if (dragTimer) return detach(true);
    const next = placeBar(screen, state, options);
    if (!next) return hide();
    // A strip fitted at the left desktop edge may have lost part of its
    // width. Reclaim it only after a new measurement, never per move.
    if (landing?.clippedLeft && !landing.inset && layout && next.bar.width > layout.bar.width) landing = null;
    if (landing && layout) {
      // Keep the existing CSS width. Hit testing and the detail card need
      // only the updated location in logical desktop coordinates.
      const { x, y, width } = screen.screenToDipRect(null, landing.pixels);
      next.bar = { ...layout.bar, x, y, width };
    }
    if (hoverTicks && !overStrip(next.bar)) leave();
    layout = next;
    old = oldLog();
    draw();
    if (!timer) {
      timer = setInterval(tick, 100);
      nativeTheme.on('updated', refresh);
      powerMonitor?.on('resume', checkTopmost);
      powerMonitor?.on('unlock-screen', checkTopmost);
    }
  }

  function displayChanged() {
    landing = null;
    refresh();
  }

  function detach(temporary = false) {
    screen.removeListener('display-metrics-changed', displayChanged);
    screen.removeListener('display-added', displayChanged);
    screen.removeListener('display-removed', displayChanged);
    state = null;
    hide(temporary);
  }

  function close() {
    detach();
  }

  /** @param {State} next */
  function show(next) {
    if (disposed) return;
    if (!next.visible && next.moving && (dragTimer || followDrag())) return;
    if (!next.visible) return detach(true);
    if (dragTimer && next.status === 'loading' && !next.layer?.background &&
        state?.layer?.windowId === next.layer?.windowId) return;
    // Reconcile a final point even if its hook hasn't arrived yet. If the
    // live target has already advanced, never setBounds to an obsolete stop.
    // Keep the original release deadline and all invalidation paths.
    if (dragTimer && landing && next.analysis && next.anchor && next.mode === 'auto' &&
        next.layer && !next.layer.background && next.layer.windowId === state?.layer?.windowId &&
        next.dpi === state.dpi && next.rect.width === state.rect.width && next.rect.height === state.rect.height &&
        (!state.analysis?.counts || next.analysis.counts)) {
      const result = followDrag(next);
      if (result === 'unsafe') return detach(true);
      if (result === 'advanced') return;
    }
    stopDrag();
    // A DPI change can temporarily leave no usable space. Keep observing the
    // foreground target even when its windows and hover timer are suspended.
    if (!state) {
      screen.on('display-metrics-changed', displayChanged);
      screen.on('display-added', displayChanged);
      screen.on('display-removed', displayChanged);
    }
    // The controller publishes a hidden state before a change of selection.
    // Also retract old numbers immediately on invalidation within a selection.
    if ((state && state.layer?.windowId !== next.layer?.windowId) ||
      (state?.analysis && !next.analysis) || (state?.analysis?.counts && !next.analysis?.counts)) hide();
    if (landing && (!next.analysis || next.mode !== 'auto' || next.layer?.background ||
        next.dpi !== state?.dpi || !sameRect(landing.rect, next.rect) ||
        !next.anchor || !fitsLanding(landing.anchor, next.anchor, landing.pixels))) landing = null;
    state = next;
    refresh();
  }

  /** @param {Options} next */
  function configure(next) {
    if (disposed) return;
    if (next.manual) landing = null;
    options = { ...next };
    refresh();
  }

  function dispose() {
    disposed = true;
    close();
  }

  /** @param {Electron.BaseWindow} win */
  function owns(win) {
    return strip.owns(win) || card.owns(win);
  }

  return { show, configure, close, owns, dispose, backgroundVisible };
}

module.exports = { createContextBarOverlay };
