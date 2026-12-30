// @ts-check
'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { followForeground } = require('./foreground');

/** @typedef {NonNullable<Parameters<Parameters<typeof followForeground>[1]>[0]>} Frame */
/** @typedef {NonNullable<ReturnType<ReturnType<typeof import('./analyzer').createContextAnalyzer>['analyze']>>} Analysis */
/** @typedef {import('./binding').Lock} Lock */
/** @typedef {{enabled:boolean,sourceKey?:string|number,customScanPaths?:{codex?:string[]},manual?:boolean,followWindow?:boolean}} Config */
/** @typedef {Analysis['status']|'loading'|'unbound'|'lock-missing'|'error'} Status */
/**
 * @typedef {{visible:false,moving?:true}|{
 *   visible:true,dpi:number,rect:Frame['rect'],anchor:Frame['anchor'],layer?:{windowId:string,background:boolean},
 *   mode:'auto'|'locked',lockSuffix:string|null,status:Status,analysis:Analysis|null,bindingReason?:import('./binding').BindingReason
 * }} State
 */

/** @param {string[]} homes */
function createWorker(homes) {
  return new Worker(path.join(__dirname, 'analysisWorker.js'), {
    workerData: { customScanPaths: { codex: homes } }
  });
}

/**
 * Main only. Supply trusted local roots and change sourceKey whenever the
 * device, account or privacy context changes. Reconfiguration of either
 * source clears the in-memory lock. Geometry is in physical screen pixels.
 * @param {{
 *   electron:Parameters<typeof followForeground>[0],onState:(state:State)=>void,
 *   platform?:NodeJS.Platform,launch?:Parameters<typeof followForeground>[2],
 *   startWorker?:typeof createWorker, backgroundVisible?:(frame:Frame)=>boolean, estimateCost?:(id:string,proof:string)=>string|null
 * }} options
 */
function createContextBarController({ electron, onState, platform = process.platform, launch, startWorker = createWorker, estimateCost,
  backgroundVisible = () => false }) {
  /** @type {(()=>void)|null} */
  let stop = null;
  /** @type {string[]} */
  let homes = [];
  /** @type {Config['sourceKey']} */
  let sourceKey;
  // Scope the pin to the source, independently of worker lifetime or focus.
  let sourceFingerprint = '';
  /** @type {(Lock & {nativeSessionId:string})|null} */
  let lock = null;
  /** @type {Frame|null} */
  let frame = null;
  /** @type {Worker|null} */
  let worker = null;
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  /** @type {Analysis|null} */
  let analysis = null;
  /** @type {Status} */
  let status = 'unbound';
  /** @type {import('./binding').BindingReason | undefined} */
  let bindingReason;
  let lastState = '';
  let target = '';
  /** @type {Frame|null} */
  let moving = null;
  let translating = false;
  const missingInterval = 3000;
  // Split only the first foreground wait. Unverified selections can be
  // transient sidebar signals and keep their original single early check.
  const verifiedWaits = [200, 300, 300, 700, 700, 800];
  const ordinaryWaits = [500, 2500];
  const writeRetries = [80, 250];
  let waitStep = 0;
  let writeStep = 0;
  let busy = false;
  let sampled = false;
  let manual = false;
  let followWindow = false;
  let foregroundSelection = '';
  // Never publish this native identity. The background may only continue
  // reading the exact transcript previously resolved in the foreground.
  let confirmedId = '';
  let confirmedProof = '';
  let costId = '';
  let costProof = '';
  let disposed = false;
  let retryDelay = 2000;

  function getLockSuffix() {
    return lock?.nativeSessionId.slice(-8) ?? null;
  }

  // Keep the verified identity in main. Re-read the local estimate on demand
  // since the collector can catch up after the last transcript append.
  function getSessionCost() {
    if (!analysis || !costId || !costProof || !estimateCost || (lock && lock.nativeSessionId !== costId)) return null;
    return estimateCost(costId, costProof);
  }

  function publish() {
    /** @type {State} */
    const state = frame && target && (!frame.background || analysis) ? {
      visible: true, dpi: frame.dpi, rect: frame.rect, anchor: frame.anchor,
      ...(followWindow ? { layer: { windowId: frame.windowId, background: frame.background } } : {}),
      mode: lock ? 'locked' : 'auto', lockSuffix: getLockSuffix(), status, analysis,
      ...(!analysis && bindingReason ? { bindingReason } : {})
    } : moving && translating ? { visible: false, moving: true } : { visible: false };
    const key = JSON.stringify(state);
    if (lastState !== key) {
      lastState = key;
      onState(state);
    }
  }

  function terminate() {
    const previous = worker;
    worker = null;
    busy = false;
    sampled = false;
    if (previous) void previous.terminate().catch(() => {});
  }

  function failure() {
    clearTimeout(timer);
    terminate();
    if (moving) return resetSelection();
    if (!target || (!lock && !frame?.binding)) return;
    analysis = null;
    status = 'error';
    bindingReason = undefined;
    timer = setTimeout(poll, retryDelay);
    retryDelay = Math.min(60000, retryDelay * 2);
    publish();
  }

  /** @param {{type:string,analysis?:Analysis,fingerprint?:string,confirmedId?:string,confirmedProof?:string,costProof?:string,reason?:string}} message */
  function receive(message) {
    if (!busy) return;
    if (message.type === 'progress') {
      // The worker still owns this request. A stalled slice times out just
      // like a normal sample. No intermediate reading reaches the renderer.
      clearTimeout(timer);
      timer = setTimeout(failure, 30000);
      if (analysis) {
        analysis = null;
        status = 'loading';
        publish();
      }
      return;
    }
    if (message.type === 'source') {
      if (sourceFingerprint || !message.fingerprint || !/^[a-f0-9]{64}$/.test(message.fingerprint)) return failure();
      sourceFingerprint = message.fingerprint;
      clearTimeout(timer);
      poll();
      return;
    }
    if (message.type !== 'unchanged') bindingReason = undefined;
    if (message.type === 'invalidate') {
      status = 'loading';
      analysis = null;
      publish();
      return;
    }
    if (message.type === 'result' && message.analysis) {
      if (followWindow && !lock) {
        if (frame?.background && (message.confirmedId !== confirmedId || message.confirmedProof !== confirmedProof)) {
          terminate();
          update(null);
          return;
        }
        if (!frame?.background) {
          confirmedId = message.confirmedId || '';
          confirmedProof = message.confirmedProof || '';
        }
      }
      costId = message.confirmedId || '';
      costProof = message.costProof || '';
      analysis = message.analysis;
      status = analysis.status;
    } else if (message.type === 'missing' || message.type === 'retry') {
      analysis = null;
      status = message.type === 'retry' ? 'loading' : lock ? 'lock-missing' : 'unbound';
      if (message.type === 'missing' && (message.reason === 'ambiguous' ||
          message.reason === 'waiting' || message.reason === 'history-unresolved')) bindingReason = message.reason;
    } else if (message.type !== 'unchanged') return failure();
    else if (message.costProof !== undefined) costProof = message.costProof;

    // Only a new selection opens the index window. Heartbeats and alternating
    // missing/retry replies must not sustain fast polling indefinitely.
    let delay = frame?.background ? 2000 : 1000;
    const foregroundAuto = frame && !frame.background && !lock;
    if (message.type === 'missing') {
      delay = missingInterval;
      if (bindingReason === 'waiting' && foregroundAuto) {
        const signal = frame?.binding;
        const waits = signal?.headerVerified || signal?.pageVerified ? verifiedWaits : ordinaryWaits;
        if (waitStep < waits.length) delay = waits[waitStep++];
      }
    } else if (message.type === 'retry' && foregroundAuto && writeStep < writeRetries.length) {
      delay = writeRetries[writeStep++];
    }
    if (message.type !== 'missing' || bindingReason !== 'waiting') waitStep = verifiedWaits.length;
    if (message.type === 'result' || message.type === 'unchanged') writeStep = 0;
    busy = false;
    retryDelay = 2000;
    clearTimeout(timer);
    timer = setTimeout(poll, delay);
    publish();
  }

  function ensureWorker() {
    if (worker) return worker;
    const active = startWorker(homes);
    worker = active;
    const failed = () => { if (worker === active) failure(); };
    active.on('error', failed);
    active.on('messageerror', failed);
    active.once('exit', failed);
    active.on('message', message => { if (worker === active) receive(message); });
    return active;
  }

  function poll(revalidate = false) {
    if (!frame || !target || (!lock && !frame.binding)) return;
    try {
      const active = ensureWorker();
      sampled = true;
      busy = true;
      timer = setTimeout(failure, 30000);
      active.postMessage({ type: 'sample', binding: lock ? null : frame.binding, lock, sourceFingerprint,
        ...(revalidate ? { revalidate: true } : {}),
        ...(estimateCost || (followWindow && !lock) ? { confirm: true } : {}),
        ...(frame.background && !lock ? { expectedId: confirmedId, expectedProof: confirmedProof } : {}) });
    } catch (_) { failure(); }
  }

  // No queue builds up behind the tokenizer. An in-flight worker belongs to
  // exactly one selection; detach it before publishing any new selection.
  // An idle worker can keep its vocabulary, but must forget the old history.
  function resetSelection() {
    clearTimeout(timer);
    if (busy) terminate();
    else if (worker && sampled) {
      sampled = false;
      try { worker.postMessage({ type: 'clear' }); } catch (_) { terminate(); }
    }
    target = '';
    moving = null;
    costId = costProof = '';
    bindingReason = undefined;
    analysis = null;
    publish();
  }

  // Geometry is never a new binding. Only a verified foreground selection
  // can suggest translating the already painted strip while polling pauses.
  /** @param {Frame} next */
  function suspendMove(next) {
    if (manual || busy || !worker || next.background || next.anchor || next.binding) return false;
    const previous = moving ?? (analysis && frame);
    if (!previous || previous.background || previous.windowId !== next.windowId) return false;
    if (previous.dpi === next.dpi && JSON.stringify(previous.rect) === JSON.stringify(next.rect)) {
      return !!moving; // A heartbeat alone must not extend the deadline.
    }
    translating = (moving ? translating : followWindow && !!confirmedId && !!confirmedProof && !lock) &&
      previous.dpi === next.dpi && previous.rect.width === next.rect.width && previous.rect.height === next.rect.height;
    moving = next;
    foregroundSelection = confirmedId = confirmedProof = '';
    costId = costProof = '';
    frame = null;
    analysis = null;
    clearTimeout(timer);
    timer = setTimeout(() => update(null), 1300);
    publish();
    return true;
  }

  /** @param {Frame|null} next @param {boolean} [failed] */
  function update(next, failed = false) {
    if (failed) foregroundSelection = confirmedId = '';
    else if (next && suspendMove(next)) return;
    if (next) {
      const identity = next.binding ? JSON.stringify([next.windowId, next.binding]) : '';
      if (next.background) {
        if (!followWindow || !identity || identity !== foregroundSelection ||
          (!lock && (!confirmedId || !confirmedProof)) || !backgroundVisible(next)) next = null;
      } else if (followWindow) {
        if (foregroundSelection !== identity) confirmedId = '';
        foregroundSelection = identity;
      }
    }
    frame = next;
    if (failed) {
      clearTimeout(timer);
      terminate();
    }
    const key = frame && (frame.anchor || manual) ? JSON.stringify([frame.windowId, lock ?? frame.binding]) : '';
    if (key !== target) {
      resetSelection();
      target = key;
      if (target && (lock || frame?.binding)) {
        waitStep = writeStep = 0;
        status = 'loading';
        const verified = !lock && !frame?.background && (frame?.binding?.headerVerified || frame?.binding?.pageVerified);
        // Load modules during debounce. Only poll() may pin a source or
        // supply a selection, after the last foreground frame has settled.
        if (verified && !worker) {
          try { ensureWorker(); } catch (_) { return failure(); }
        }
        timer = setTimeout(poll, verified ? 50 : 150);
      } else {
        status = 'unbound';
        if (worker) timer = setTimeout(terminate, 30000);
      }
    } else if (moving) {
      moving = null;
      clearTimeout(timer);
      status = 'loading';
      poll(true);
      // Even a same-size move can park the strip at the desktop edge.
      // Let the same-selection recheck supply the first fit. A slow
      // request can still show progress on the next locator heartbeat.
      if (busy && followWindow && !lock) return;
    }
    publish();
  }

  function shutdown() {
    stop?.();
    stop = null;
    clearTimeout(timer);
    terminate();
    lock = null;
    frame = null;
    foregroundSelection = confirmedId = '';
    homes = [];
    sourceKey = undefined;
    sourceFingerprint = '';
    retryDelay = 2000;
    resetSelection();
  }

  /** @param {Config} config */
  function configure(config) {
    if (disposed) return;
    const paths = config.customScanPaths?.codex ?? [];
    const enabled = config.enabled === true && platform === 'win32';
    if (stop && (!enabled || sourceKey !== config.sourceKey || JSON.stringify(paths) !== JSON.stringify(homes))) shutdown();
    if (!enabled) return;
    manual = config.manual === true;
    if (followWindow !== (config.followWindow === true)) {
      followWindow = config.followWindow === true;
      stop?.();
      stop = null;
      foregroundSelection = confirmedId = '';
      update(null);
    }
    if (!stop) {
      homes = [...paths];
      sourceKey = config.sourceKey;
      stop = followForeground(electron, update, launch, followWindow);
    } else update(frame);
  }

  /**
   * Only accept a host-verified local Codex detail, never a renderer path.
   * The worker independently checks the file key and header on resolution.
   * @param {Lock|null} next
   */
  function setLock(next) {
    if (!stop || disposed) return false;
    if (next === null) lock = null;
    else {
      if (!next || typeof next !== 'object') return false;
      const id = next.nativeSessionId ?? next.canonicalSessionId;
      const key = next.sessionId;
      if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
        || (next.canonicalSessionId != null && next.canonicalSessionId !== id)
        || typeof key !== 'string' || key.length > 255 || (key !== id && !/^rollout-[\w.-]+$/.test(key))) return false;
      if (next.scope !== undefined && next.scope !== 'session' && next.scope !== 'file') return false;
      if (next.scope === 'session' && (!next.proof || !/^[a-f0-9]{64}$/.test(next.proof))) return false;
      lock = { sessionId: key, nativeSessionId: id, ...(next.scope ? { scope: next.scope, proof: next.proof } : {}) };
    }
    confirmedId = '';
    update(frame);
    return true;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    shutdown();
  }

  return { configure, setLock, getLockSuffix, getSessionCost, dispose };
}

module.exports = { createContextBarController };
