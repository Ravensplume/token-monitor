'use strict';

// Also runnable as a headless Electron entry point with a scratch --user-data-dir.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker, isMainThread, workerData } = require('node:worker_threads');
const { createContextBarController } = require('../../src/electron/contextBar/controller');

const id = '00000000-0000-4000-8000-000000000001';
const digest = text => createHash('sha256').update(text).digest('hex');
const binding = { titleHash: digest('Synthetic'), projectHash: digest('Demo') };
const row = (type, payload) => JSON.stringify({ type, payload }) + '\n';
const meta = row('session_meta', { id, cwd: 'C:\\Demo' });
const question = row('response_item', {
  type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello world' }]
});

function fixture(root) {
  const dir = path.join(root, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, 'session_index.jsonl'), JSON.stringify({ id, thread_name: 'Synthetic' }) + '\n');
  const file = path.join(dir, id + '.jsonl');
  fs.writeFileSync(file, meta + question);
  return file;
}

function check(result, total) {
  assert.equal(result.status, 'estimated');
  assert.equal(result.total, total);
  assert.equal(result.counts.user, total);
  for (const value of [id, 'Synthetic', 'Demo', 'Hello world', binding.titleHash, binding.projectHash, '.jsonl']) {
    assert.ok(!JSON.stringify(result).includes(value));
  }
  assert.equal(require.cache[require.resolve('../../src/electron/contextBar/analyzer')], undefined);
  assert.equal(require.cache[require.resolve('gpt-tokenizer/encoding/o200k_base')], undefined);
}

async function exerciseWorker(root) {
  const file = fixture(root);
  const worker = new Worker(require.resolve('../../src/electron/contextBar/analysisWorker'), {
    workerData: { env: { CODEX_HOME: root, TOKSCALE_EXTRA_DIRS: '' } }
  });
  const request = { type: 'sample', binding };
  async function sample(expected = 'result', invalidated = false) {
    worker.postMessage(request);
    if (invalidated) {
      const [reset] = await once(worker, 'message', { signal: AbortSignal.timeout(10000) });
      assert.equal(reset.type, 'invalidate');
    }
    const [reply] = await once(worker, 'message', { signal: AbortSignal.timeout(10000) });
    assert.equal(reply.type, expected);
    return reply.analysis;
  }
  try {
    worker.postMessage(request);
    const [source] = await once(worker, 'message', { signal: AbortSignal.timeout(10000) });
    assert.equal(source.type, 'source');
    request.sourceFingerprint = source.fingerprint;
    check(await sample(), 2);
    await sample('unchanged');
    request.expectedId = id.slice(0, -1) + '2';
    await sample('missing');
    delete request.expectedId;
    check(await sample(), 2);
    fs.appendFileSync(file, question + row('response_item', { type: 'reasoning', encrypted_content: 'Synthetic' }));
    const partial = await sample();
    assert.equal(partial.status, 'partial');
    assert.equal(partial.total, 4);
    fs.writeFileSync(file, meta + question);
    check(await sample('result', true), 2);
    fs.unlinkSync(file);
    await sample('missing', true);
    fs.writeFileSync(file, meta);
    assert.equal((await sample()).status, 'unavailable');
    worker.postMessage({ type: 'clear' });
    request.binding = null;
    request.lock = { sessionId: id, nativeSessionId: id };
    fs.appendFileSync(file, question);
    check(await sample(), 2);
    fs.writeFileSync(file, meta.replace(id, id.slice(0, -1) + '2'));
    await sample('missing', true);
    fs.writeFileSync(file, meta + question + question);
    check(await sample(), 4);
  } finally { await worker.terminate(); }
}

async function exerciseController(root, electron) {
  process.env.CODEX_HOME = root;
  process.env.TOKSCALE_EXTRA_DIRS = '';
  const stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
  const stdin = Object.assign(new EventEmitter(), { end() {} });
  const helper = Object.assign(new EventEmitter(), { stdin, stdout });
  const states = new EventEmitter();
  const controller = createContextBarController({
    electron, launch: () => helper, onState: state => states.emit('state', state)
  });
  const pulse = () => stdout.emit('data', JSON.stringify({
    visible: true, dpi: 96, windowId: '123:99', rect: { x: 0, y: 0, width: 800, height: 800 },
    anchor: { x: 10, y: 400, width: 200, height: 40 }, binding
  }) + '\n');
  const interval = setInterval(pulse, 800);
  try {
    controller.configure({ enabled: true });
    pulse();
    const [state] = await once(states, 'state', { signal: AbortSignal.timeout(10000) });
    check(state.analysis, 4);
    fs.appendFileSync(path.join(root, 'sessions', id + '.jsonl'), question);
    const [updated] = await once(states, 'state', { signal: AbortSignal.timeout(10000) });
    check(updated.analysis, 6);
    // Keep both the foreground and transcript stable. Index-only changes
    // still need to revoke the old numbers and discover a later match.
    const index = path.join(root, 'session_index.jsonl');
    const original = fs.readFileSync(index);
    fs.writeFileSync(index, '');
    const [missing] = await once(states, 'state', { signal: AbortSignal.timeout(10000) });
    assert.equal(missing.status, 'unbound');
    assert.equal(missing.analysis, null);
    fs.writeFileSync(index, original);
    const [restored] = await once(states, 'state', { signal: AbortSignal.timeout(10000) });
    check(restored.analysis, 6);
  } finally {
    clearInterval(interval);
    controller.dispose();
  }
}

// Run the real worker with a synthetic junction and record opens before
// either the resolver or analyzer can see the synthetic transcripts.
function probe(t, root, destination = root, appendBeforeConfirm = false) {
  const counts = new Int32Array(new SharedArrayBuffer(16));
  const worker = new Worker(__filename, { workerData: {
    env: { CODEX_HOME: root, TOKSCALE_EXTRA_DIRS: '' }, destination, counts, appendBeforeConfirm
  } });
  t.after(() => worker.terminate());
  async function sample(request) {
    worker.postMessage(request);
    const [reply] = await once(worker, 'message', { signal: AbortSignal.timeout(10000) });
    if (reply.type === 'source') {
      assert.ok(!request.sourceFingerprint);
      assert.match(reply.fingerprint, /^[a-f0-9]{64}$/);
      request.sourceFingerprint = reply.fingerprint;
      return sample(request);
    }
    return reply;
  }
  return { worker, counts, sample, restore: () => Atomics.store(counts, 2, 1) };
}

if (!isMainThread) {
  const { env, destination, counts } = workerData;
  const real = fs.realpathSync.native;
  const open = fs.openSync;
  fs.realpathSync.native = dir => !Atomics.load(counts, 2) && dir === path.join(env.CODEX_HOME, 'sessions')
    ? path.join(destination, 'sessions') : real(dir);
  fs.openSync = (file, ...args) => {
    if (file === path.join(env.CODEX_HOME, 'session_index.jsonl')) Atomics.add(counts, 0, 1);
    if (file === path.join(destination, 'sessions', id + '.jsonl')) Atomics.add(counts, 1, 1);
    return open(file, ...args);
  };
  const { ContextHistory } = require('../../src/electron/contextBar/history');
  const apply = ContextHistory.prototype.apply;
  ContextHistory.prototype.apply = function (...args) {
    Atomics.add(counts, 3, 1);
    return apply.apply(this, args);
  };
  if (workerData.appendBeforeConfirm) {
    const now = performance.now.bind(performance);
    let elapsed = 0;
    performance.now = () => now() + elapsed;
    const result = ContextHistory.prototype.result;
    ContextHistory.prototype.result = function (...args) {
      const value = result.apply(this, args);
      if (!elapsed) {
        elapsed = 600;
        fs.appendFileSync(path.join(destination, 'sessions', id + '.jsonl'), question);
      }
      return value;
    };
  }
  require('../../src/electron/contextBar/analysisWorker');
} else if (process.versions.electron) {
  const electron = require('electron');
  assert.ok(electron.app.commandLine.getSwitchValue('user-data-dir'), 'Provide a dedicated scratch --user-data-dir');
  const root = fs.mkdtempSync(path.join(electron.app.getPath('userData'), 'synthetic-'));
  electron.app.disableHardwareAcceleration();
  electron.app.whenReady().then(async () => {
    await exerciseWorker(root);
    await exerciseController(root, electron);
    console.log('Electron context worker and controller passed', process.versions.electron);
    electron.app.exit(0);
  }).catch(error => {
    console.error(error);
    electron.app.exit(1);
  });
} else {
  const test = require('node:test');
  function workspace(t) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'context-worker-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
  }
  function switching(t, n = 2) {
    const root = workspace(t);
    const dir = path.join(root, 'sessions');
    fs.mkdirSync(dir);
    const index = path.join(root, 'session_index.jsonl');
    const key = i => id.slice(0, -1) + i;
    const file = i => path.join(dir, key(i) + '.jsonl');
    const title = i => 'Synthetic ' + i;
    const header = i => meta.replace(id, key(i));
    const indexLine = (i, name = title(i)) => JSON.stringify({id:key(i),thread_name:name})+'\n';
    for (let i=1;i<=n;i++) {
      fs.appendFileSync(index, indexLine(i));
      fs.writeFileSync(file(i), header(i) + question.repeat(i));
    }
    const {sample, worker, counts} = probe(t,root);
    let sourceFingerprint;
    async function select(i, expected = 'result') {
      worker.postMessage({type:'clear'});
      const request = {type:'sample',binding:{titleHash:digest(title(i)),headerVerified:true},confirm:true,sourceFingerprint};
      const before = counts[3];
      const reply = await sample(request);
      sourceFingerprint = request.sourceFingerprint;
      assert.equal(reply.type, expected);
      if (expected === 'result') assert.equal(reply.confirmedId, key(i));
      else assert.equal(reply.analysis, undefined);
      return {rows:counts[3]-before,analysis:reply.analysis,reason:reply.reason};
    }
    return {select, file, header, index, indexLine, counts, worker, sample};
  }
  test('A/B/A rechecks the index and replays only appended rows after a verified return', async t => {
    const {select,file,counts} = switching(t);
    const first = await select(1);
    check(first.analysis,2);
    check((await select(2)).analysis,4);
    const back = await select(1);
    assert.deepEqual(back.analysis,first.analysis);
    assert.equal(counts[0],3);
    assert.equal(back.rows,0);
    await select(2);
    fs.appendFileSync(file(1),question);
    const changed = await select(1);
    check(changed.analysis,4);
    assert.equal(changed.rows,1);
  });
  test('return rejects a rewritten middle even if the same header and 4 KiB tail survive regrowth', async t => {
    const {select,file,header} = switching(t);
    fs.writeFileSync(file(1),header(1)+question.repeat(60));
    await select(1); await select(2);
    fs.writeFileSync(file(1),header(1)+question.replace('Hello world','Hi')+question.repeat(60));
    const changed = await select(1);
    check(changed.analysis,121);
    assert.equal(changed.rows,61);
  });
  test('a conflicting title invalidates parked reads even after the title is unique again', async t => {
    const {select,index,indexLine} = switching(t);
    await select(1); await select(2);
    fs.appendFileSync(index,indexLine(2,'Synthetic 1'));
    assert.equal((await select(1,'missing')).reason,'ambiguous');
    fs.appendFileSync(index,indexLine(2));
    assert.equal((await select(1)).rows,1);
  });
  test('inactive sessions evict oldest progress and promote a verified return', async t => {
    const {select} = switching(t,6);
    for (const i of [1,2,3,4]) await select(i);
    assert.equal((await select(1)).rows,0);
    await select(5); await select(6);
    assert.equal((await select(1)).rows,0);
    assert.equal((await select(2)).rows,2);
  });
  test('resumed metrics, activity, receipts and rollbacks match a fresh replay', async t => {
    const {select,file} = switching(t);
    const done = row('event_msg',{type:'task_complete',turn_id:'turn',duration_ms:300});
    const receipt = row('token_usage_record',{request_id:'r',usage:{input_tokens:10,output_tokens:2}});
    const tokens = row('event_msg',{type:'token_count',info:{last_token_usage:{input_tokens:10,output_tokens:2,total_tokens:12},model_context_window:100}});
    fs.appendFileSync(file(1),done+question+receipt+tokens);
    await select(1); await select(2);
    fs.appendFileSync(file(1),done+row('event_msg',{type:'thread_rolled_back',num_turns:1})+question+tokens);
    const back = await select(1);
    const cold = probe(t,path.dirname(path.dirname(file(1))));
    const fresh = await cold.sample({type:'sample',binding:{titleHash:digest('Synthetic 1'),headerVerified:true}});
    assert.deepEqual(back.analysis,fresh.analysis);
    assert.equal(back.analysis.activity.workMs,300);
    assert.equal(back.rows,4);
  });
  test('uncommitted last rows are never used as checkpoints', async t => {
    const {select,file} = switching(t);
    fs.appendFileSync(file(1),question.trimEnd());
    check((await select(1)).analysis,4);
    await select(2);
    fs.appendFileSync(file(1),'\n'+question);
    const resumed = await select(1);
    check(resumed.analysis,6);
    assert.equal(resumed.rows,3);
  });
  test('replacing or truncating an inactive transcript rebuilds its history', async t => {
    const {select,file,header} = switching(t);
    await select(2); await select(1);
    fs.writeFileSync(file(2),header(2)+question);
    check((await select(2)).analysis,2);
    await select(1);
    fs.renameSync(file(2),file(2)+'.old');
    fs.writeFileSync(file(2),header(2)+question.repeat(2));
    const replaced = await select(2);
    check(replaced.analysis,4);
    assert.equal(replaced.rows,2);
  });
  test('the same id under a different account header cannot restore a checkpoint', async t => {
    const {select,file,header} = switching(t);
    await select(1); await select(2);
    const next = JSON.parse(header(1));
    next.payload.creator_account_id = 'new-owner';
    fs.writeFileSync(file(1),JSON.stringify(next)+'\n'+question.repeat(3));
    const changed = await select(1);
    check(changed.analysis,6);
    assert.equal(changed.rows,3);
  });
  test('a rejected source pin forgets all inactive sessions', async t => {
    const {select,worker,sample} = switching(t);
    await select(1); await select(2);
    worker.postMessage({type:'clear'});
    assert.equal((await sample({type:'sample',binding,sourceFingerprint:'invalid'})).type,'missing');
    const back = await select(1);
    check(back.analysis,2);
    assert.equal(back.rows,1);
  });
  for (const fork of [true,false]) {
    test('inactive state cannot outlive a replaced '+(fork?'fork parent':'prior page'), async t => {
      const {select,file} = switching(t);
      const parentId = fork ? id.slice(0,-1)+'3' : id;
      const base = {cwd:'C:\\Demo',history_mode:'paginated',thread_source:'user',source:'vscode'};
      const parent = row('session_meta',{...base,id:parentId,session_id:parentId})+question;
      fs.unlinkSync(file(1));
      const prefix = path.join(path.dirname(file(1)),'rollout-2026-11-15T12-00-00-');
      const parentPath = prefix+parentId+'.jsonl';
      const leaf = prefix+id+(fork?'':'_'+id.slice(0,-1)+'3')+'.jsonl';
      fs.writeFileSync(parentPath,parent);
      fs.writeFileSync(leaf,row('session_meta',{...base,id,session_id:id,
        ...(fork?{forked_from_id:parentId,forked_from_ordinal_exclusive:2}:{}),
        history_base:{thread_id:parentId,end_ordinal_exclusive:2,end_byte_offset:Buffer.byteLength(parent)}
      })+question);
      check((await select(1)).analysis,4);
      await select(2);
      assert.equal((await select(1)).rows,0);
      await select(2);
      fs.writeFileSync(parentPath,parent.replace('Hello world','           ')+question);
      const changed = await select(1);
      assert.equal(changed.rows,2);
      check(changed.analysis,3);
      await select(2);
      fs.unlinkSync(parentPath);
      await select(1,'missing');
    });
  }
  test('large activity histories fall back to fresh analysis above the byte budget', async t => {
    const {select,file,header} = switching(t);
    const events = Array.from({length:5000},(_,i)=>row('event_msg',{
      type:'task_complete',turn_id:'x'.repeat(230)+i,duration_ms:1
    })).join('');
    fs.writeFileSync(file(1),header(1)+question+events);
    await select(1); await select(2);
    const back = await select(1);
    assert.equal(back.rows,5001);
    assert.equal(back.analysis.activity.workMs,5000);
    check(back.analysis,2);
  });
  test('large paginated local history yields, verifies and resumes without exposing partial readings', async t => {
    const root = workspace(t);
    const file = fixture(root);
    const head = row('session_meta', { id, session_id:id, history_mode:'paginated', cwd:'C:\\Demo' });
    const first = row('event_msg', {type:'task_complete',duration_ms:43,turn_id:'prior'});
    const reset = row('compacted', {replacement_history:[{type:'message',role:'user',content:'Hello world'}]});
    fs.writeFileSync(file,head + first + question.repeat(3));
    // Keep the fixture small in memory and span both read and yield boundaries.
    const block = Buffer.from(row('event_msg',{type:'noop', padding:'x'.repeat(1024*1024)}));
    const fd = fs.openSync(file,'a');
    try { for(let i=0;i<201;i++) fs.writeFileSync(fd,block); }
    finally { fs.closeSync(fd); }
    fs.appendFileSync(file,reset+question);
    const {worker,counts} = probe(t,root);
    const request = {type:'sample',binding,confirm:true};
    async function run(onFirst) {
      let pauses = 0;
      worker.postMessage(request);
      for (;;) {
        const [reply] = await once(worker, 'message', {signal:AbortSignal.timeout(10000)});
        if (reply.type === 'source') {
          request.sourceFingerprint = reply.fingerprint;
          worker.postMessage(request);
        } else if (reply.type === 'progress') {
          assert.deepEqual(reply,{type:'progress'});
          if (++pauses === 1) onFirst?.();
        } else return {reply, pauses};
      }
    }
    const start=performance.now();
    const cold=await run();
    assert.equal(cold.reply.type,'result');
    assert.ok(cold.pauses>1);
    check(cold.reply.analysis,4);
    assert.equal(cold.reply.analysis.activity.workMs,43);
    assert.equal(cold.reply.analysis.activity.compactions,1);
    const before=counts[3];
    const loaded=performance.now();
    fs.appendFileSync(file,question);
    const delta=await run();
    check(delta.reply.analysis,6);
    assert.equal(counts[3]-before,1);
    t.diagnostic(`201 MiB, cold ${Math.round(loaded-start)} ms, ${cold.pauses} yields, append ${Math.round(performance.now()-loaded)} ms`);
    worker.postMessage({type:'clear'});
    const restored=await run();
    assert.ok(restored.pauses>1);
    check(restored.reply.analysis,6);
    assert.equal(counts[3]-before,1);
    worker.postMessage({type:'clear'});
    const raced=await run(()=>fs.appendFileSync(file,question));
    assert.deepEqual(raced.reply,{type:'retry'});
    check((await run()).reply.analysis,8);
    worker.postMessage({type:'clear'});
    const revoked=await run(()=>fs.writeFileSync(path.join(root,'session_index.jsonl'),''));
    assert.equal(revoked.reply.type,'retry');
    assert.equal(revoked.reply.analysis,undefined);
    assert.equal((await run()).reply.type,'missing');
    fs.writeFileSync(path.join(root,'session_index.jsonl'),JSON.stringify({id,thread_name:'Synthetic'})+'\n');
    const cancelled=await run(()=>{
      worker.postMessage({type:'clear'});
      worker.postMessage({...request,binding:{...binding,titleHash:digest('Other')}});
    });
    assert.ok(cancelled.pauses>0);
    assert.equal(cancelled.reply.type,'missing');
    assert.equal(cancelled.reply.analysis,undefined);
    fs.writeFileSync(file,head+question);
    check((await run()).reply.analysis,2);
  });
  test('isolated worker handles append, truncation, disappearance and verified recovery', async t => {
    await exerciseWorker(workspace(t));
  });
  test('append just before a slow confirmation withholds the old reading and replays only new rows', async t => {
    const root = workspace(t);
    fixture(root);
    const { sample, counts } = probe(t, root, root, true);
    const request = { type: 'sample', binding, confirm: true };
    assert.deepEqual(await sample(request), { type:'retry' });
    const reply = await sample(request);
    assert.equal(reply.confirmedId, id);
    check(reply.analysis, 4);
    assert.equal(counts[3], 2);
  });

  test('a changed tail after a slow confirmation forces a fresh replay', async t => {
    const root = workspace(t);
    const file = fixture(root);
    const { sample, counts } = probe(t, root, root, true);
    const request = { type:'sample', binding, confirm:true };
    assert.equal((await sample(request)).type, 'retry');
    fs.writeFileSync(file, meta + question.replace('Hello world', 'Hi') + question);
    const reply = await sample(request);
    check(reply.analysis, 3);
    assert.equal(counts[3], 3);
  });

  test('after movement the worker resolves the index again and sends a complete verified reading', async t => {
    const root = workspace(t);
    const file = fixture(root);
    const { sample } = probe(t, root);
    const request = { type: 'sample', binding, confirm: true };
    const first = await sample(request);
    assert.equal(first.type, 'result');
    request.revalidate = true;
    assert.deepEqual(await sample(request), first);
    fs.appendFileSync(file, question);
    assert.equal((await sample(request)).analysis.total, 4);
    fs.writeFileSync(path.join(root, 'session_index.jsonl'), '');
    assert.equal((await sample(request)).type, 'missing');
  });
  test('restarted worker rejects a redirected junction before opening the same locked key and UUID', async t => {
    const root = workspace(t);
    const other = path.join(root, 'other');
    fixture(root);
    fixture(other);
    const request = { type: 'sample', lock: { sessionId: id, nativeSessionId: id } };
    const first = probe(t, root);
    assert.equal((await first.sample(request)).type, 'result');
    await first.worker.terminate();
    const next = probe(t, root, other);
    const response = await next.sample(request);
    assert.equal(next.counts[1], 0);
    assert.equal(response.type, 'missing');
    next.restore();
    assert.equal((await next.sample(request)).type, 'result');
  });
  test('paged history updates invalidate prior results without sending page metadata', async t => {
    const root = workspace(t);
    const initial = fixture(root);
    const key = 'rollout-2026-12-11T08-00-00-' + id;
    const first = path.join(root, 'sessions', key + '.jsonl');
    fs.renameSync(initial, first);
    const payload = { id, session_id: id, cwd: 'C:\\Demo', history_mode: 'paginated' };
    const start = row('session_meta', payload) + question;
    fs.writeFileSync(first, start + question);
    const { sample, worker } = probe(t, root);
    const request = { type: 'sample', binding, confirm: true };
    check((await sample(request)).analysis, 4);
    request.expectedId = id; // force re-resolution just like the background follow guard
    const pageId = '00000000-0000-4000-8000-000000000002';
    const second = path.join(root, 'sessions', key + '_' + pageId + '.jsonl');
    const header = row('session_meta', { ...payload, history_base: {
      thread_id: id, end_ordinal_exclusive: 2, end_byte_offset: Buffer.byteLength(start)
    } });
    fs.writeFileSync(second, header + question + question);
    async function replaced(total) {
      const replies = [];
      const result = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('No page refresh')), 10000);
        function receive(message) {
          replies.push(message.type);
          if (message.type === 'invalidate') return;
          clearTimeout(timeout);
          worker.off('message', receive);
          resolve(message);
        }
        worker.on('message', receive);
      });
      worker.postMessage(request);
      const reply = await result;
      assert.deepEqual(replies, ['invalidate', 'result']);
      assert.equal(reply.confirmedId, id);
      assert.equal(reply.costProof, require('../../src/electron/contextBar/sessionCost').pageProof([key, key + '_' + pageId]));
      assert.ok(!JSON.stringify(reply).includes(pageId));
      check(reply.analysis, total);
    }
    await replaced(6);
    delete request.expectedId;
    fs.writeFileSync(first, start.replace('Hello world', '           '));
    await replaced(5);
    fs.appendFileSync(second, row('compacted', { replacement_history: [JSON.parse(question).payload] }));
    check((await sample(request)).analysis, 2);
  });

  test('a stable miss keeps the index warm until the selection or index changes', async t => {
    const root = workspace(t);
    fixture(root);
    const { sample, counts, worker } = probe(t, root);
    const request = { type: 'sample', binding: { ...binding, titleHash: digest('Absent') } };
    for (let i = 0; i < 3; i++) assert.equal((await sample(request)).type, 'missing');
    assert.equal(counts[0], 1);
    worker.postMessage({ type: 'clear' });
    assert.equal((await sample(request)).type, 'missing');
    assert.equal(counts[0], 2);
    fs.appendFileSync(path.join(root, 'session_index.jsonl'), JSON.stringify({ id, thread_name: 'Absent' }) + '\n');
    assert.equal((await sample(request)).type, 'result');
    assert.equal(counts[0], 3);
  });
}
