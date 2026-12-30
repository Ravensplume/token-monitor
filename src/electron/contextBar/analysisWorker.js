// @ts-check
'use strict';

const fs = require('node:fs');
const { parentPort, workerData } = require('node:worker_threads');
const { createPinnedBindingResolver, fingerprint } = require('./binding');
const { createContextAnalyzer } = require('./analyzer');

const analyzer = createContextAnalyzer();
/** @typedef {NonNullable<ReturnType<typeof createPinnedBindingResolver>>} Source */
/** @typedef {NonNullable<ReturnType<Source['resolve']>>} Hit */
/** @type {Source|null} */
let source = null;
/** @typedef {{hit:Hit,stat:import('node:fs').BigIntStats,checked:number}} Selection */
/** @type {Selection|null} */
let current = null;

function clearAnalysis() {
  analyzer.clear();
  current = null;
}

/** @param {{file:string}} hit */
function statFile(hit) {
  return fs.lstatSync(hit.file, { bigint: true, throwIfNoEntry: false });
}

/** @param {Selection} previous @param {Hit} hit @param {import('node:fs').BigIntStats} stat */
function sameFile(previous, hit, stat) {
  return previous.hit.file === hit.file && previous.hit.nativeSessionId === hit.nativeSessionId
    && (previous.hit === hit || JSON.stringify(previous.hit.prefixes) === JSON.stringify(hit.prefixes))
    && previous.stat.dev === stat.dev && previous.stat.ino === stat.ino && previous.stat.birthtimeNs === stat.birthtimeNs;
}

/** @param {Selection} previous @param {Hit} hit @param {ReturnType<typeof statFile>} stat */
function change(previous, hit, stat) {
  if (!stat || !stat.isFile() || !sameFile(previous, hit, stat)) return 'replace';
  if (stat.size > previous.stat.size) return 'append';
  return stat.size === previous.stat.size && stat.mtimeNs === previous.stat.mtimeNs
    && stat.ctimeNs === previous.stat.ctimeNs ? 'same' : 'replace';
}

function invalidate() {
  clearAnalysis();
  parentPort?.postMessage({ type: 'invalidate' });
}

/**
 * The controller clears on every selection change. An unchanged file only
 * needs a cheap stat between periodic checks for index changes or duplicates.
 * Always re-resolve before reading any content, including after an append.
 * @param {Parameters<Source['resolve']>[0] & {sourceFingerprint?:string,expectedId?:string,expectedProof?:string,confirm?:boolean,revalidate?:boolean}} selection
 */
function* sample(selection) {
  // No index or header read until main has pinned this source generation.
  // On replacement, retry root discovery only, so restoring the junction works.
  source ??= createPinnedBindingResolver(workerData, true);
  if (!source) return { type: 'missing' };
  if (!selection.sourceFingerprint) return { type: 'source', fingerprint: source.fingerprint };
  if (selection.sourceFingerprint !== source.fingerprint) {
    clearAnalysis();
    source = null;
    return { type: 'missing' };
  }
  const { resolve } = source;
  const now = performance.now();
  // After motion, main has no visible reading. Bypass both unchanged
  // shortcuts and recheck the binding, header, prefixes and append anchor.
  if (selection.revalidate) current = null;
  if (current) {
    const state = change(current, current.hit, statFile(current.hit));
    if (state === 'same' && !selection.expectedId && now - current.checked < 5000) {
      const stale = current.hit.prefixes?.some(page => {
        const stat = statFile(page);
        return !stat || fingerprint(stat) !== page.version;
      });
      if (!stale) return { type: 'unchanged' };
    }
    if (state === 'replace') invalidate();
  }
  const resolved = source.resolveWithReason(selection);
  const { hit, reason } = resolved;
  const stat = hit && statFile(hit);
  if (!hit || !stat?.isFile() || (selection.expectedId && hit.nativeSessionId !== selection.expectedId) ||
      (selection.expectedProof && resolved.proof !== selection.expectedProof)) {
    clearAnalysis();
    return { type: 'missing', ...(reason ? { reason } : {}) };
  }
  if (current && change(current, hit, stat) === 'replace') invalidate();
  if (current && change(current, hit, stat) === 'same') {
    current.checked = now;
    return { type: 'unchanged', ...(selection.confirm ? { costProof: resolved.costProof } : {}) };
  }
  // A parked checkpoint is never evidence of a binding. Only an automatic
  // selection freshly resolved under this worker's pinned roots may use it.
  const input = { ...hit, leafVersion: resolved.leafVersion };
  const proof = hit.mode === 'auto' ? resolved.proof : undefined;
  const analysis = hit.segmented ? yield* analyzer.batches(input, proof) : analyzer.analyze(input, proof);
  // An append during a cold read can leave useful verified progress in B3.
  // Keep that progress, withhold the result, and re-resolve on the next poll.
  current = analysis ? { hit, stat, checked: now } : null;
  if (!analysis) {
    const after = statFile(hit);
    if (after && fingerprint(after) === resolved.leafVersion) return { type:'missing', reason:'history-unresolved' };
    return { type: 'retry' };
  }
  // The index or the candidate set can change while tokenizing a long
  // transcript even if the file handle itself remained stable.
  if (current && (hit.segmented || performance.now() - now > 500)) {
    const confirmed = resolve(selection);
    const state = confirmed ? change(current, confirmed, statFile(confirmed)) : 'replace';
    if (state !== 'same') {
      // Never publish this snapshot. For an append on the same page chain
      // keep only replay progress. The next sample must resolve again and
      // the analyzer checks the header, file identity and old end anchor.
      current = null;
      if (state !== 'append') analyzer.clear();
      return { type: 'retry' };
    }
  }
  return { type: 'result', analysis, ...(selection.confirm ? {
    confirmedId: hit.nativeSessionId, confirmedProof: resolved.proof, costProof: resolved.costProof
  } : {}) };
}

// Keep only one request in flight. A yield renews the main-process watchdog
// without publishing partial usage or re-enumerating the source each time.
/** @type {ReturnType<typeof sample>|null} */
let active = null;
/** @param {ReturnType<typeof sample>} job */
function advance(job) {
  if (active !== job) return;
  try {
    const step = job.next();
    if (step.done) {
      active = null;
      parentPort?.postMessage(step.value);
      return;
    }
    parentPort?.postMessage({ type:'progress' });
    setImmediate(() => advance(job));
  } catch (_) {
    active = null;
    clearAnalysis();
    parentPort?.postMessage({ type: 'missing' });
  }
}

parentPort?.on('message', request => {
  if (active) {
    // Run the generator's finally blocks to close all pinned files.
    active.return({ type:'missing' });
    active = null;
    clearAnalysis();
  }
  if (request.type === 'clear') {
    if (current && current.hit.mode === 'auto') analyzer.park();
    else analyzer.clear();
    current = null;
    // A selection change forgets the title lookup. A miss on the same
    // selection can reuse it until B2 detects an updated index.
    source?.resolve({});
    return;
  }
  active = sample(request);
  advance(active);
});
