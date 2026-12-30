// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { serialize, deserialize } = require('node:v8');
const { ContextHistory } = require('./history');
const { countText } = require('./tokenizer');
const { fingerprint: version } = require('./binding');
const { transcriptSource, read } = require('./transcriptIO');
/** @typedef {import('./transcriptIO').Source} Source */

const HEADER_LIMIT = 8 * 1024 * 1024;
const ROW_LIMIT = 16 * 1024 * 1024;
const REPLAY_CHUNK = 256 * 1024;
const decoder = new TextDecoder('utf8', { fatal: true });
const IMAGE_KEY = Buffer.from('"image_url"');

/** @typedef {(bytes:number)=>boolean} Budget */
// Charge bytes even when a single oversized record contains no newline.
// Also yield between CPU-heavy records. Never split a tokenizer call.
function sliceBudget() {
  let bytes = 0;
  let deadline = performance.now() + 40;
  return (/** @type {number} */ consumed) => {
    bytes += consumed;
    if (bytes < 4 * 1024 * 1024 && performance.now() < deadline) return false;
    bytes = 0;
    deadline = performance.now() + 40;
    return true;
  };
}

// Match only literal JSON field names. The longest supported prefix is
// shorter than the 128 bytes held across reads. Latin-1 is a reversible
// byte mapping here, not the final UTF-8 decoding of the JSON record.
function imageFilter() {
  const prefix = /"image_url"[ \t\r]{0,16}:[ \t\r]{0,16}"data:image\/[a-zA-Z0-9.+-]{1,32};base64,/g;
  const boundary = /[^A-Za-z0-9+/=]/g;
  let carry = '';
  let image = false;
  return (/** @type {Buffer} */ bytes, /** @type {boolean} */ final) => {
    // No candidate key in this block, including one straddling the next
    // boundary. Keep the existing zero-copy path for ordinary large text.
    if (!carry && !image && (!bytes.includes(34) ||
        ((final || !bytes.subarray(-128).includes(34)) && !bytes.includes(IMAGE_KEY)))) return bytes;
    const input = carry + bytes.toString('latin1');
    const stop = final ? input.length : Math.max(0, input.length - 128);
    let pos = 0;
    const keep = [];
    while (pos < input.length) {
      if (image) {
        // Keep the closing quote and every non-base64 byte. A malformed
        // escape, control byte or invalid UTF-8 must still fail validation.
        boundary.lastIndex = pos;
        const end = boundary.exec(input);
        if (!end) { pos = input.length; break; }
        pos = end.index;
        image = false;
      }
      if (pos >= stop) break;
      prefix.lastIndex = pos;
      const match = prefix.exec(input);
      if (!match || match.index >= stop) {
        keep.push(input.slice(pos, stop));
        pos = stop;
        break;
      }
      keep.push(input.slice(pos, prefix.lastIndex));
      pos = prefix.lastIndex;
      image = true;
    }
    carry = input.slice(pos);
    return Buffer.from(keep.join(''), 'latin1');
  };
}

// No carry buffer survives a refresh. Resume at the last committed newline,
// even when a partial record ends in the middle of a multi-byte character.
/** @param {Source} fd @param {number} start @param {number} end @param {number} chunkSize
 * @param {Cache|null} [cache] @param {Budget} [pause]
 * @param {boolean} [body] Only project body records. Header identity always uses raw bytes. */
function* records(fd, start, end, chunkSize, cache, pause, body = false) {
  /** @type {Buffer[]} */
  let parts = [];
  let size = 0;
  let lines = 0;
  let filter = null;
  let digest = cache?.digest;
  for (let pos = start; pos < end; pos += chunkSize) {
    const chunk = read(fd, pos, Math.min(chunkSize, end - pos));
    if (digest && cache) {
      // Hash original bytes, including images. Only commit through the last
      // newline. A partial suffix will be read again on the next refresh.
      const cut = chunk.lastIndexOf(10) + 1;
      if (cut) {
        digest.update(chunk.subarray(0, cut));
        cache.digest = digest;
      }
      if (cut < chunk.length) {
        if (digest === cache.digest) digest = digest.copy();
        digest.update(chunk.subarray(cut));
      }
    }
    for (let offset = 0; offset < chunk.length;) {
      const nl = chunk.indexOf(10, offset);
      const final = nl >= 0 || (body && pos + chunk.length === end);
      if (size <= ROW_LIMIT) {
        const slice = chunk.subarray(offset, nl < 0 ? chunk.length : nl);
        if (body && !final && !filter) filter = imageFilter();
        const piece = filter ? filter(slice, final) : slice;
        size += piece.length;
        if (size > ROW_LIMIT) parts = [];
        else if (piece.length) parts.push(piece);
      }
      if (!final) break;
      const bytes = size > ROW_LIMIT ? null : parts.length === 1 ? parts[0] : Buffer.concat(parts, size);
      yield { bytes, next: nl < 0 ? end : pos + nl + 1, provisional: nl < 0 };
      if (nl < 0) break;
      if (pause && (size >= 4096 || ++lines % 64 === 0) && pause(0)) yield null;
      parts = [];
      filter = null;
      size = 0;
      offset = nl + 1;
    }
    if (pause?.(chunk.length)) yield null;
  }
}

/** @param {Buffer} bytes */
function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// Check the old end as well as the inode. A writer may truncate and regrow
// the same file between polls. Rollouts otherwise follow append-only semantics.
/** @param {Source} fd @param {number} size */
function anchor(fd, size) {
  const length = Math.min(size, 4096);
  return hash(read(fd, size - length, length));
}

/** @param {string} file */
function localStat(file) {
  if (!path.isAbsolute(file) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(file))
    || path.relative(file, fs.realpathSync.native(file))) throw new Error('Non-local binding');
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile()) throw new Error('Not a file');
  return stat;
}

/** @typedef {Pick<import('./binding').Bound,'file'|'nativeSessionId'|'prefixes'|'leafVersion'>} Hit */
/** @typedef {{file:string, identity:string, version:string, size:number, offset:number, anchor:string, stagedTail:boolean, history:InstanceType<typeof ContextHistory>,proof:string,digest:import('node:crypto').Hash|null}} Cache */
/** @typedef {{identity:string,version:string,size:number,checksum:string,bytes:Buffer}} Checkpoint */
const MAX_PARKED = 4;
const MAX_BYTES = 1024 * 1024;

// A top-level durable compaction unconditionally resets the prompt.
// A missed hint costs extra tokenization; a nested label must never cut history.
/** @param {Source} fd @param {number} start @param {number} end @param {Budget} [pause] */
function* lastCompaction(fd, start, end, pause) {
  let cutoff = 0;
  for (const row of records(fd, start, end, REPLAY_CHUNK, null, pause, true)) {
    if (!row) { yield; continue; }
    if (row.provisional) break;
    const { bytes, next } = row;
    if (!bytes?.includes('"compacted"')) continue;
    try {
      if (JSON.parse(decoder.decode(bytes))?.type === 'compacted') cutoff = next;
    } catch { /* replay handles malformed records */ }
  }
  return cutoff;
}

const skipCount = () => 0;

/** @param {Cache['history']} history @param {Source} fd @param {number} start @param {number} end
 * @param {{range?:import('./binding').Prefix, prefixes?:import('./binding').Prefix[]}} [cold]
 * @param {Cache|null} [cache] @param {Budget} [pause]
 * @returns {Generator<void,number,unknown>} */
function* replay(history, fd, start, end, cold, cache, pause) {
  // On cold reads still replay every event for activity, receipts and model
  // changes. Only skip token counts that a later reset will discard.
  const count = history.count;
  const { range, prefixes } = cold ?? {};
  const scan = cold && count !== skipCount && (prefixes?.length || end - start > REPLAY_CHUNK);
  let cutoff = scan ? yield* lastCompaction(fd, start, end, pause) : 0;
  if (cutoff) history.count = skipCount;
  for (const prefix of prefixes ?? []) yield* inherit(history, prefix, pause);
  if (prefixes?.length && history.context) history.meterStatus = 'inherited';
  let offset = start;
  let ordinal = range?.first ?? 0;
  for (const row of records(fd, start, end, REPLAY_CHUNK, cache, pause, true)) {
    if (!row) { yield; continue; }
    const { bytes, next } = row;
    if (row.provisional) {
      // Apply a valid final object only on the leaf. Never advance its
      // committed offset or park it. A later append rebuilds that state.
      if (cache && bytes) {
        let tail;
        try { tail = JSON.parse(decoder.decode(bytes)); } catch { /* still being written */ }
        if (tail && typeof tail.type === 'string') {
          history.apply(tail);
          cache.stagedTail = true;
        }
      }
      break;
    }
    offset = next;
    if (range && ordinal >= range.limit) throw new Error('Parent exceeds inherited ordinal');
    if (!bytes) {
      if (range) throw new Error('Invalid inherited record');
      history.activity.gap();
      history.invalidate('limit');
      continue;
    }
    let record;
    try {
      const line = decoder.decode(bytes);
      if (!line.trim()) continue;
      record = JSON.parse(line);
    } catch (error) {
      if (range) throw error;
      history.activity.gap();
      history.invalidate('invalid');
      continue;
    }
    if (range && record?.ordinal != null && record.ordinal !== ordinal) throw new Error('Parent ordinal mismatch');
    ordinal++;
    if (cutoff && next === cutoff && record?.type === 'compacted') {
      history.count = count;
      cutoff = 0;
    }
    history.apply(record, range?.ancestor);
    if (pause && (history.turns.length > 65536 || history.echoes.size > 65536)) {
      throw new Error('History state budget exceeded');
    }
  }
  if (cutoff) throw new Error('Compaction changed during replay');
  if (range && ordinal !== range.limit) throw new Error('Incomplete inherited range');
  return offset;
}

// Replay each inherited range once on a cold read. The next page's header
// specifies the cutoff; the rest of its parent belongs to a discarded tail.
/** @param {Cache['history']} history @param {import('./binding').Prefix} prefix
 * @param {Budget} [pause] @returns {Generator<void,void,unknown>} */
function* inherit(history, prefix, pause) {
  if (version(localStat(prefix.file)) !== prefix.version) throw new Error('Changed parent');
  const fd = fs.openSync(prefix.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    if (version(fs.fstatSync(fd, { bigint: true })) !== prefix.version ||
        (yield* replay(history, transcriptSource(prefix.file,fd), prefix.start, prefix.end,
          { range: prefix }, null, pause)) !== prefix.end) throw new Error('Incomplete parent');
  } finally { fs.closeSync(fd); }
}

/**
 * Synchronous, worker-local only. Pass the trusted B2 hit,
 * never a path from IPC. Clear on lost binding or source change; once stopped
 * terminate the worker to unload its vocabulary.
 * @param {{count?:(text:string)=>number}} [options]
 */
function createContextAnalyzer(options = {}) {
  /** @type {Cache|null} */
  let cache = null;
  /** @type {Map<string,Checkpoint>} */
  const parked = new Map();
  function clear() {
    cache = null;
    parked.clear();
  }

  // Keep bounded, private replay state only. No raw transcript buffers,
  // paths, index lookups or ready-to-display results survive a switch.
  function park() {
    const old = cache;
    cache = null;
    if (!old?.digest || !old.proof || old.offset !== old.size || old.stagedTail) return;
    const h = old.history;
    // Bound transient serialization work too, even for unusual logs.
    if (h.turns.length > 8192 || h.echoes.size > 8192 || h.activity.turns.size > 8192 ||
        h.activity.compactionIds.size > 8192 || h.model.length > 1024 || h.lastSnapshot.length > 4096) return;
    try {
      const bytes = serialize({ ...h, count: undefined });
      if (bytes.length > MAX_BYTES) return;
      parked.delete(old.proof);
      if (parked.size >= MAX_PARKED) {
        const oldest = parked.keys().next().value;
        if (oldest) parked.delete(oldest);
      }
      parked.set(old.proof, {identity:old.identity,version:old.version,size:old.size,
        checksum:old.digest.digest('hex'),bytes:Buffer.from(bytes)});
    } catch { /* A checkpoint is optional. Rebuild on the next selection. */ }
  }

  // After time away an in-place rewrite can keep both the header and the
  // last 4 KiB. Verify the entire old leaf before applying any delta.
  /** @param {number} fd @param {number} start @param {Checkpoint} saved @param {Budget} [pause] */
  function* restore(fd, start, saved, pause) {
    const digest = createHash('sha256');
    for (let pos = start; pos < saved.size; pos += REPLAY_CHUNK) {
      const length = Math.min(REPLAY_CHUNK, saved.size - pos);
      digest.update(read(fd, pos, length));
      if (pause?.(length)) yield;
    }
    if (digest.copy().digest('hex') !== saved.checksum) return null;
    // Only deserialize our own in-memory bytes. Restore the class methods
    // and shared receipt set before replaying new records.
    const state = deserialize(saved.bytes);
    const history = new ContextHistory({}, options.count ?? countText);
    const activity = Object.assign(history.activity, state.activity);
    const metrics = Object.assign(history.metrics, state.metrics);
    Object.assign(history, state, { activity, metrics, count:options.count ?? countText });
    return {history,digest};
  }

  /** @param {number} fd @param {Hit} hit @param {string} expected @param {string} proof @param {Budget} [pause] */
  function* refresh(fd, { file, nativeSessionId, prefixes, leafVersion }, expected, proof, pause) {
    if (leafVersion && expected !== leafVersion) throw new Error('Changed continuation');
    const stat = fs.fstatSync(fd, { bigint: true });
    if (version(stat) !== expected) throw new Error('Changed file');
    const source = transcriptSource(file,fd);
    const size = typeof source === 'number' ? Number(stat.size) : source.length;
    if (!Number.isSafeInteger(size)) throw new Error('Invalid file size');
    const header = records(source, 0, Math.min(size, HEADER_LIMIT), 16 * 1024).next().value;
    if (!header?.bytes || !nativeSessionId) throw new Error('Missing header');
    const meta = JSON.parse(decoder.decode(header.bytes));
    if (meta?.type !== 'session_meta' || meta.payload?.id !== nativeSessionId) throw new Error('Wrong session');

    const identity = createHash('sha256').update(JSON.stringify([file,String(stat.dev),String(stat.ino),
      String(stat.birthtimeNs),hash(header.bytes),prefixes])).digest('hex');
    if (!cache && proof) {
      const saved = parked.get(proof);
      parked.delete(proof);
      if (saved && source === fd && saved.identity === identity &&
          (size > saved.size || (size === saved.size && expected === saved.version))) {
        const prior = yield* restore(fd,header.next,saved,pause);
        if (prior) cache = { ...prior, file, identity, proof, version:saved.version, size:saved.size,
          offset:saved.size, anchor:anchor(fd,saved.size), stagedTail:false };
      }
    }
    if (!cache || cache.proof !== proof || cache.file !== file || cache.identity !== identity || size < cache.size
      || ((cache.size === size || cache.stagedTail || source !== fd) && cache.version !== expected) ||
      cache.anchor !== anchor(source, cache.size)) {
      cache = {
        file, identity, version: '', size: 0, offset: header.next, anchor: '', stagedTail:false,
        history: new ContextHistory(meta.payload, options.count ?? countText),
        proof, digest: proof && source === fd ? createHash('sha256') : null
      };
      if (typeof meta.timestamp === 'string') cache.history.updatedAt = Date.parse(meta.timestamp) || 0;
    }
    const { history } = cache;
    if (cache.version !== expected) {
      cache.anchor = anchor(source, size);
      cache.offset = yield* replay(history, source, cache.offset, size, cache.version ? undefined : { prefixes }, cache, pause);
      cache.size = size;
      cache.version = expected;
    }
    if (prefixes?.some(p => version(localStat(p.file)) !== p.version)) throw new Error('Changed parent');
    const after = fs.fstatSync(fd, { bigint: true });
    if (version(after) !== expected || version(localStat(file)) !== expected) {
      // Preserve progress, never publish stale data. A subsequent read must
      // re-verify the header, file identity and anchor before resuming.
      if (source === fd && after.size > stat.size && version(after) === version(localStat(file)) && cache.anchor === anchor(fd, size)) {
        return null;
      }
      throw new Error('Changed during analysis');
    }
    return history.result(Number(stat.mtimeMs));
  }

  /** @param {Hit} hit @param {string} [proof] @param {Budget} [pause] */
  function* steps(hit, proof = '', pause) {
    try {
      const expected = version(localStat(hit.file));
      const fd = fs.openSync(hit.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try { return yield* refresh(fd, hit, expected, proof, pause); }
      finally { fs.closeSync(fd); }
    } catch (_) {
      clear();
      return null;
    }
  }
  /** @param {Hit} hit @param {string} [proof] */
  function analyze(hit, proof) {
    const result = steps(hit, proof).next();
    return result.done ? result.value : null;
  }

  /** @param {Hit} hit @param {string} [proof] */
  function batches(hit, proof) {
    return steps(hit, proof, sliceBudget());
  }
  return { analyze, batches, clear, park };
}

module.exports = { createContextAnalyzer };
