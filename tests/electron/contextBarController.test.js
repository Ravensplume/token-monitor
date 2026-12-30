'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { createContextBarController } = require('../../src/electron/contextBar/controller');

const nativeSessionId = '00000000-0000-4000-8000-abcdef012345';
const lock = { sessionId: 'rollout-example', nativeSessionId };
const binding = { titleHash: '1'.repeat(64), projectHash: 'a'.repeat(64) };
const frame = {
  visible: true, windowId: '11:22', dpi: 144, rect: { x: -1400, y: 20, width: 1300, height: 900 },
  anchor: { x: -420, y: 810, width: 300, height: 42 }, binding
};
const enabled = { enabled: true };
const hidden = { visible: false };
const result = { type: 'result', analysis: { status: 'estimated', total: 21 }, confirmedProof: '5'.repeat(64) };

function fixture(t, platform = 'win32', backgroundVisible = () => true, estimateCost) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const helpers = [];
  const workers = [];
  const states = [];
  const controller = createContextBarController({
    platform, electron: { app: { isPackaged: false } }, onState: state => states.push(state),
    backgroundVisible, estimateCost,
    launch(exe, followWindow) {
      const helper = Object.assign(new EventEmitter(), {
        exe, followWindow, pid: 1, exitCode: null, signalCode: null,
        stdin: Object.assign(new EventEmitter(), { end: () => { helper.closed = true; } }),
        stdout: Object.assign(new EventEmitter(), { setEncoding() {} }),
        kill() { this.killed = true; }
      });
      helpers.push(helper);
      return helper;
    },
    startWorker(homes) {
      const worker = Object.assign(new EventEmitter(), {
        homes, messages: [],
        postMessage(data) { this.messages.push(data); },
        reply(message = result) { this.emit('message', message); },
        async terminate() { this.terminated = true; }
      });
      workers.push(worker);
      return worker;
    }
  });
  t.after(() => controller.dispose());
  const send = (data = frame, helper = helpers.at(-1)) =>
    helper.stdout.emit('data', typeof data === 'string' ? data : JSON.stringify(data) + '\r\n');
  const tick = ms => t.mock.timers.tick(ms);
  return { ...controller, helpers, workers, states, last: () => states.at(-1), send, tick };
}

test('only a verified current selection can request a session estimate, even without window following', t => {
  const ids = [];
  const c = fixture(t, 'win32', undefined, (id, proof) => {
    assert.equal(proof, 'f'.repeat(64));
    ids.push(id);
    return '$3.00';
  });
  c.configure(enabled);
  c.send();
  c.tick(150);
  assert.equal(c.workers[0].messages[0].confirm, true);
  c.workers[0].reply({ ...result, confirmedId: nativeSessionId, costProof: 'f'.repeat(64) });
  assert.deepEqual(ids, []);
  assert.equal(c.getSessionCost(), '$3.00');
  assert.deepEqual(ids, [nativeSessionId]);
  assert.ok(!JSON.stringify(c.last()).includes(nativeSessionId));
  c.send({ ...frame, binding: { titleHash:'3'.repeat(64), headerVerified:true } });
  assert.equal(c.getSessionCost(), null);
  c.tick(150);
  c.workers.at(-1).reply({type:'missing'});
  assert.equal(c.getSessionCost(), null);
  assert.ok(c.setLock(lock));
  c.tick(150);
  c.workers.at(-1).reply({ ...result, confirmedId: nativeSessionId, costProof: 'f'.repeat(64) });
  assert.equal(c.getSessionCost(), '$3.00');
  c.configure({ ...enabled, sourceKey:'changed' });
  assert.equal(c.getSessionCost(), null);
});

test('disabled, disposed and non-Windows controllers do no background work', t => {
  const c = fixture(t);
  c.configure({ enabled: false });
  assert.equal(c.setLock(lock), false);
  c.dispose();
  c.configure(enabled);
  c.tick(10000);
  assert.equal(c.helpers.length, 0);
  assert.equal(c.workers.length, 0);
  assert.equal(require.cache[require.resolve('../../src/electron/contextBar/analyzer')], undefined);
  assert.equal(require.cache[require.resolve('gpt-tokenizer/encoding/o200k_base')], undefined);
});

test('background mode follows only a confirmed foreground selection and pauses under cover', t => {
  let clear = true;
  const c = fixture(t, 'win32', () => clear);
  const background = { ...frame, background: true };
  c.configure({ ...enabled, followWindow: true });
  assert.equal(c.helpers[0].followWindow, true);
  c.send(background);
  c.tick(200);
  assert.equal(c.workers.length, 0);
  c.send();
  c.tick(150);
  c.workers[0].reply({ ...result, confirmedId: nativeSessionId });
  c.send(background);
  assert.equal(c.last().layer.background, true);
  assert.equal(c.last().analysis.total, 21);
  clear = false;
  c.send(background);
  assert.deepEqual(c.last(), hidden);
  c.tick(1500);
  clear = true;
  c.send(background);
  c.tick(150);
  assert.equal(c.workers.at(-1).messages.at(-1).expectedId, nativeSessionId);
  assert.equal(c.workers.at(-1).messages.at(-1).expectedProof, result.confirmedProof);
  c.workers.at(-1).reply({ ...result, confirmedId: nativeSessionId });
  assert.equal(c.last().analysis.total, 21);
  for (const bad of [{ windowId: '11:77' }, { binding: null }, { binding: { ...binding, titleHash: '9'.repeat(64) } }]) {
    c.send({ ...background, ...bad });
    assert.deepEqual(c.last(), hidden);
    c.send();
  }
});

test('never acquire an unconfirmed or renamed session in the background', t => {
  const c = fixture(t);
  c.configure({ ...enabled, followWindow: true });
  c.send();
  c.tick(150);
  c.send({ ...frame, background: true });
  c.workers[0].reply({ ...result, confirmedId: nativeSessionId });
  assert.deepEqual(c.last(), hidden);
  c.send();
  c.tick(150);
  c.workers.at(-1).reply({ ...result, confirmedId: nativeSessionId });
  c.send({ ...frame, background: true });
  c.tick(1000);
  c.workers.at(-1).reply({ ...result, confirmedId: nativeSessionId.slice(0, -1) + '6' });
  assert.deepEqual(c.last(), hidden);
  assert.ok(!JSON.stringify(c.states).includes(nativeSessionId));
});

test('background changes to a different account with the same id are hidden', t => {
  const c = fixture(t);
  c.configure({...enabled, followWindow:true});
  c.send(); c.tick(150);
  const [worker] = c.workers;
  worker.reply({...result,confirmedId:nativeSessionId});
  c.send({...frame,background:true}); c.tick(1000);
  worker.reply({...result,confirmedId:nativeSessionId,confirmedProof:'a'.repeat(64)});
  assert.deepEqual(c.last(),hidden);
  assert.ok(!JSON.stringify(c.states).includes(result.confirmedProof));
});

test('live switching replaces the watcher, ignores late frames and preserves an explicit pin', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send();
  c.setLock(lock);
  const first = c.helpers[0];
  c.configure({ ...enabled, followWindow: true });
  assert.ok(first.closed);
  assert.equal(c.getLockSuffix(), nativeSessionId.slice(-8));
  c.send(frame, first);
  assert.deepEqual(c.last(), hidden);
  c.send();
  c.configure(enabled);
  assert.equal(c.helpers.length, 3);
  assert.equal(c.helpers[2].followWindow, false);
  c.send({ ...frame, background: true });
  assert.deepEqual(c.last(), hidden);
});

test('Windows-only helper cannot start on Linux', t => {
  const c = fixture(t, 'linux');
  c.configure(enabled);
  assert.equal(c.helpers.length, 0);
});

test('split frames, position bursts and heartbeats reuse a single selection and coalesce refreshes', t => {
  const c = fixture(t);
  c.configure(enabled);
  assert.equal(c.helpers[0].exe, path.resolve(__dirname, '../../build/windows-context/TokenMonitor.Context.exe'));
  const data = JSON.stringify(frame);
  c.send(data.slice(0, 90));
  c.tick(200);
  assert.equal(c.states.length, 0);
  c.send(data.slice(90) + '\r\n');
  assert.equal(c.last().status, 'loading');
  for (let i = 0; i < 100; i++) {
    c.send({ ...frame, anchor: { ...frame.anchor, x: -500 - i, extra: 'private' } });
    c.tick(20);
  }
  const [worker] = c.workers;
  assert.deepEqual(worker.messages, [{ type: 'sample', binding, lock: null, sourceFingerprint: '' }]);
  worker.reply();
  assert.equal(c.last().anchor.x, -599);
  assert.equal(c.last().analysis.total, 21);
  c.send();
  const count = c.states.length;
  c.tick(1000);
  c.send();
  c.configure(enabled);
  worker.reply({ type: 'unchanged' });
  assert.equal(worker.messages.length, 2);
  assert.equal(c.workers.length, 1);
  assert.equal(c.states.length, count);
  for (const secret of [frame.windowId, binding.titleHash, binding.projectHash, 'private']) {
    assert.ok(!JSON.stringify(c.states).includes(secret));
  }
});

const moved = dx => ({ ...frame, rect: { ...frame.rect, x: frame.rect.x + dx },
  anchor: { ...frame.anchor, x: frame.anchor.x + dx } });
const moving = dx => ({ ...moved(dx), binding: null, anchor: null });

test('a move sends only a geometry hint until the foreground selection is revalidated', t => {
  const c = fixture(t);
  c.configure({ ...enabled, followWindow: true });
  c.send(); c.tick(150);
  const [worker] = c.workers;
  worker.reply({ ...result, confirmedId: nativeSessionId });
  for (const dx of [10, 30, 60]) {
    c.send(moving(dx));
    assert.deepEqual(c.last(), { visible:false, moving:true });
    c.tick(100);
  }
  assert.equal(worker.messages.length, 1);
  const beforeRecheck = c.states.length;
  c.send(moved(60));
  assert.equal(c.states.length, beforeRecheck, 'no loading layout before the verified reading');
  assert.deepEqual(c.last(), {visible:false,moving:true});
  assert.equal(worker.messages.at(-1).revalidate, true);
  worker.reply({ ...result, analysis: { status: 'estimated', total: 45 }, confirmedId: nativeSessionId });
  assert.equal(c.last().analysis.total, 45);
  assert.equal(c.last().anchor.x, frame.anchor.x + 60);
  c.send({ ...moved(60), background: true });
  assert.equal(c.last().layer.background, true);
});

test('when translation has parked at the edge a slow recheck can still report progress', t => {
  const c=fixture(t);
  c.configure({...enabled,followWindow:true});
  c.send(); c.tick(150);
  const worker=c.workers[0];
  worker.reply({...result,confirmedId:nativeSessionId});
  c.send(moving(-300));
  c.send(moved(-300));
  assert.equal(worker.messages.at(-1).revalidate,true);
  assert.deepEqual(c.last(),{visible:false,moving:true});
  c.tick(1000); c.send(moved(-300));
  assert.equal(c.last().status,'loading');
  assert.equal(c.last().analysis,null);
  worker.reply({type:'missing',reason:'ambiguous'});
  assert.equal(c.last().analysis,null);
  assert.equal(c.last().status,'unbound');
});

test('an occupied composer retracts on release even when the selected thread still matches', t => {
  const c=fixture(t);
  c.configure({...enabled,followWindow:true});
  c.send(); c.tick(150);
  const worker=c.workers[0];
  worker.reply({...result,confirmedId:nativeSessionId});
  c.send(moving(15));
  assert.ok(c.last().moving);
  c.send({...moved(15),anchor:null});
  assert.deepEqual(c.last(),hidden);
  assert.equal(worker.messages.at(-1).type,'clear');
  c.tick(25);
  assert.deepEqual(c.last(),hidden);
  c.send(moved(15));
  assert.equal(c.last().analysis,null);
  c.tick(150);
  assert.equal(worker.messages.at(-1).type,'sample');
  assert.equal(c.last().analysis,null);
  worker.reply({...result,confirmedId:nativeSessionId});
  assert.equal(c.last().analysis.total,21);
});

for (const change of ['DPI change', 'resize', 'combined change']) {
  test(`after a ${change} the hidden strip resumes with one verified layout`, t => {
    const c = fixture(t);
    c.configure({ ...enabled, followWindow:true });
    c.send(); c.tick(150);
    const [worker] = c.workers;
    worker.reply({ ...result, confirmedId:nativeSessionId });
    const next = { ...moved(500), dpi:change === 'resize' ? frame.dpi : 168 };
    if (change !== 'DPI change') next.rect = { ...next.rect, width:1500, height:1000 };
    c.send({ ...next, anchor:null, binding:null });
    assert.deepEqual(c.last(), hidden);
    const count = c.states.length;
    c.send(next);
    assert.equal(worker.messages.at(-1).revalidate,true);
    c.tick(22);
    worker.reply({ ...result, confirmedId:nativeSessionId });
    assert.deepEqual(c.states.slice(count).map(s => s.status),['estimated']);
    assert.deepEqual(c.last().rect,next.rect);
    assert.equal(c.last().dpi,next.dpi);
  });
}

test('a slow recheck after crossing monitors still reports progress and refuses a stale session', t => {
  const c = fixture(t);
  c.configure({ ...enabled, followWindow:true });
  c.send(); c.tick(150);
  const [worker] = c.workers;
  worker.reply({ ...result, confirmedId:nativeSessionId });
  const next = { ...moved(1500), dpi:168 };
  c.send({ ...next, anchor:null, binding:null });
  c.send(next);
  assert.deepEqual(c.last(),hidden);
  c.tick(1000);
  c.send(next);
  assert.equal(c.last().status,'loading');
  assert.equal(c.last().analysis,null);
  c.send(hidden);
  worker.reply({ ...result, confirmedId:nativeSessionId });
  assert.deepEqual(c.last(),hidden);
});

test('a move hint ends on focus loss or a resize, even before a fresh binding arrives', t => {
  const c = fixture(t);
  c.configure({ ...enabled, followWindow: true });
  for (const stop of [hidden, { ...moving(60), dpi: 192 },
    { ...moving(60), rect: { ...frame.rect, width: 1450 } }]) {
    c.send(); c.tick(150);
    c.workers.at(-1).reply({ ...result, confirmedId: nativeSessionId });
    c.send(moving(20));
    assert.ok(c.last().moving);
    c.send(stop);
    assert.deepEqual(c.last(), hidden);
    c.send(hidden);
  }
});

test('a move cannot retain history across another binding, focus loss, or a stalled locator', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send(); c.tick(150);
  const [worker] = c.workers;
  worker.reply();
  c.send(moving(20));
  c.send({ ...moved(20), binding: { ...binding, titleHash: '3'.repeat(64) } });
  assert.equal(worker.messages.at(-1).type, 'clear');
  assert.equal(c.last().analysis, null);
  c.tick(150);
  assert.ok(!worker.messages.at(-1).revalidate);
  worker.reply();
  c.send(moving(50));
  c.send(hidden);
  assert.equal(worker.messages.at(-1).type, 'clear');
  c.send(); c.tick(150); worker.reply();
  c.send(moving(80)); c.tick(1000);
  c.send(moving(80)); c.tick(300); // an identical heartbeat cannot extend a stalled move
  assert.equal(worker.messages.at(-1).type, 'clear');
  assert.deepEqual(c.last(), hidden);
  c.send(moved(80)); c.tick(150);
  assert.ok(!worker.messages.at(-1).revalidate);
});

test('a move during analysis cancels the busy worker and rejects its late data', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send(); c.tick(150);
  const [worker] = c.workers;
  c.send(moving(10)); c.send(moved(10));
  worker.reply();
  assert.ok(worker.terminated);
  assert.equal(c.last().analysis, null);
});

test('double-checked foreground labels start promptly and rapid changes only sample the final selection', t => {
  const c = fixture(t);
  c.configure(enabled);
  const header = { titleHash: '5'.repeat(64), headerVerified: true };
  const page = { ...binding, pageVerified: true };
  c.send({ ...frame, binding: header });
  c.tick(25);
  c.send({ ...frame, binding: page });
  c.tick(75);
  assert.equal(c.workers.length, 1);
  const [worker] = c.workers;
  assert.deepEqual(worker.messages.map(m => m.binding), [page]);
  worker.reply();
  c.send({ ...frame, binding: header });
  c.tick(75);
  assert.deepEqual(worker.messages.at(-1).binding, header);
  worker.reply();
  c.send();
  c.tick(75);
  assert.equal(worker.messages.at(-1).type, 'clear');
});

test('shrinking to a verified header requests a fresh binding and never keeps the prior display', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send();
  c.tick(150);
  const [worker] = c.workers;
  worker.reply();
  const header = { titleHash: binding.titleHash, headerVerified: true };
  c.send({ ...frame, binding: { ...header, secret: 'do not forward' } });
  assert.equal(c.last().status, 'loading');
  assert.equal(c.last().analysis, null);
  c.tick(150);
  assert.deepEqual(worker.messages.at(-1).binding, header);
  worker.reply();
  assert.equal(c.last().status, 'estimated');
  c.send({ ...frame, binding: null });
  assert.equal(c.last().status, 'unbound');
  assert.equal(c.last().analysis, null);
  c.send({ ...frame, binding: { ...header, projectHash: binding.projectHash } });
  assert.equal(c.last().visible, false);
});

test('only an explicit sidebar page match reaches the resolver and rechecks the current selection', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send();
  c.tick(150);
  const [worker] = c.workers;
  worker.reply();
  const confirmed = { ...binding, pageVerified: true };
  c.send({ ...frame, binding: { ...confirmed, secret: 'not forwarded' } });
  assert.equal(c.last().analysis, null);
  c.tick(150);
  assert.deepEqual(worker.messages.at(-1).binding, confirmed);
  c.send({ ...frame, binding: { ...confirmed, pageVerified: 'true' } });
  assert.equal(c.last().visible, false);
});

test('a newly indexed foreground selection recovers promptly without continuous fast polling', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send(); c.tick(150);
  const [worker] = c.workers;
  worker.reply({ type: 'source', fingerprint: 'f'.repeat(64) });
  const waiting = { type: 'missing', reason: 'waiting' };
  worker.reply(waiting);
  assert.equal(c.last().bindingReason, 'waiting');
  assert.equal(c.last().analysis, null);
  c.tick(500);
  worker.reply();
  assert.equal(c.last().analysis?.total, 21);

  const next = { ...frame, windowId: '11:44' };
  c.send(next); c.tick(150);
  worker.reply(waiting);
  assert.equal(c.last().analysis, null);
  const n = worker.messages.length;
  c.tick(500);
  assert.equal(worker.messages.length, n + 1);
  worker.reply(waiting);
  c.send(next); c.tick(1500); c.send(next); c.tick(999);
  assert.equal(worker.messages.length, n + 1);
  c.tick(1);
  assert.equal(worker.messages.length, n + 2);
  worker.reply(waiting);
  c.send(next); c.tick(1500); c.send(next); c.tick(1499);
  assert.equal(worker.messages.length, n + 2);
  c.tick(1);
  assert.equal(worker.messages.length, n + 3);
});

const verifiedFrame = { ...frame, binding: { titleHash: binding.titleHash, headerVerified: true } };
const pendingIndex = { type: 'missing', reason: 'waiting' };

test('a verified switch can load worker code early but never starts reading the abandoned selection', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send(verifiedFrame);
  c.tick(20);
  assert.equal(c.workers.length, 1);
  const [worker] = c.workers;
  assert.deepEqual(worker.messages, []);
  c.send(hidden);
  c.tick(80);
  assert.deepEqual(worker.messages, []);
  const next = { ...verifiedFrame.binding, titleHash: '9'.repeat(64) };
  c.send({ ...frame, binding: next });
  c.tick(49);
  assert.deepEqual(worker.messages, []);
  c.tick(1);
  assert.deepEqual(worker.messages.map(m => m.binding), [next]);
  worker.reply();
  c.send(hidden);
  c.send(verifiedFrame); c.send(hidden);
  assert.deepEqual(worker.messages.map(m => m.type), ['sample', 'clear']);
  for (let i = 0; i < 30; i++) { c.send(hidden); c.tick(1000); }
  assert.ok(worker.terminated);
});

test('a new source always owns a fresh worker, even during the verified debounce', t => {
  const c = fixture(t);
  c.configure({ ...enabled, sourceKey:1 });
  c.send(verifiedFrame);
  c.tick(20);
  assert.equal(c.workers.length, 1);
  const [first] = c.workers;
  c.configure({ ...enabled, sourceKey:2 });
  assert.ok(first.terminated);
  c.send(verifiedFrame);
  c.tick(50);
  first.reply();
  assert.equal(c.last().analysis, null);
  assert.equal(c.workers[1].messages[0].sourceFingerprint, '');
  c.workers[1].reply();
  assert.equal(c.last().analysis.total, 21);
});

test('a worker exiting before the first request cancels the pending read and backs off', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send(verifiedFrame);
  c.tick(20);
  assert.equal(c.workers.length, 1);
  c.workers[0].emit('exit', 1);
  assert.equal(c.last().status, 'error');
  c.tick(1999);
  assert.equal(c.workers.length, 1);
  c.tick(1);
  assert.equal(c.workers[1].messages.length, 1);
});

test('a verified foreground title catches an index arriving just after the half-second probe', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send(verifiedFrame); c.tick(50);
  const [worker] = c.workers;
  worker.reply(pendingIndex);
  for (let elapsed = 50; elapsed < 900; elapsed += 10) {
    const n = worker.messages.length;
    c.tick(10);
    if (worker.messages.length > n) worker.reply(elapsed + 10 >= 700 ? result : pendingIndex);
  }
  assert.equal(c.last().analysis?.total, 21);
  assert.ok(worker.messages.length <= 5);
});

test('a missing verified page stops fast checks even with continuing locator heartbeats', t => {
  const c = fixture(t);
  c.configure(enabled);
  const page = { ...frame, binding: { ...binding, pageVerified: true } };
  c.send(page); c.tick(50);
  const [worker] = c.workers;
  worker.reply(pendingIndex);
  const attempts = [];
  for (let ms = 10; ms <= 12000; ms += 10) {
    if (!(ms % 500)) c.send(page);
    const n = worker.messages.length;
    c.tick(10);
    if (n === worker.messages.length) continue;
    attempts.push(ms);
    worker.reply(pendingIndex);
  }
  assert.ok(attempts.some(ms => ms >= 1500 && ms <= 1900));
  assert.ok(attempts.length <= 10);
  assert.deepEqual(attempts.filter(ms => ms > 3000), [6000, 9000, 12000]);
  assert.equal(c.last().bindingReason, 'waiting');
});

test('concurrent writes get limited foreground retries then resume normal polling', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send(verifiedFrame); c.tick(50);
  const [worker] = c.workers;
  worker.reply();
  c.tick(1000);
  const retry = { type: 'retry' };
  worker.reply(retry);
  assert.equal(c.last().analysis, null);
  for (const budget of [120, 300]) {
    const n = worker.messages.length;
    c.tick(budget);
    assert.equal(worker.messages.length, n + 1);
    worker.reply(retry);
  }
  const n = worker.messages.length;
  c.send(verifiedFrame); c.tick(999);
  assert.equal(worker.messages.length, n);
  c.tick(1); worker.reply();
  assert.equal(c.last().analysis?.total, 21);
  c.tick(999);
  assert.equal(worker.messages.length, n + 1);
});

test('a foreground retry is cancelled on selection loss and cannot shorten a subsequent conflict', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send(verifiedFrame); c.tick(50);
  const [worker] = c.workers;
  worker.reply({ type: 'retry' });
  c.send(hidden);
  c.send({ ...verifiedFrame, windowId:'22:33' }); c.tick(50);
  worker.reply({ type:'missing', reason:'ambiguous' });
  const n = worker.messages.length;
  c.tick(1500);
  assert.equal(worker.messages.length, n);
  assert.equal(c.last().bindingReason, 'ambiguous');
});

test('a pending early check is cancelled on switch and does not accelerate ambiguous matches', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send(); c.tick(150);
  const [worker] = c.workers;
  worker.reply({ type: 'missing', reason: 'waiting' });
  c.tick(100);
  c.send({ ...frame, windowId: '11:33' }); c.tick(150);
  worker.reply({ type: 'missing', reason: 'ambiguous' });
  const n = worker.messages.length;
  c.tick(1000);
  assert.equal(worker.messages.length, n);
  assert.equal(c.last().bindingReason, 'ambiguous');
});

test('a conflict retracts old numbers and only exposes the reason until recovery', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send(); c.tick(150);
  const [worker] = c.workers;
  worker.reply(); c.tick(1000);
  worker.reply({ type:'missing', reason:'ambiguous', file:'private' });
  assert.equal(c.last().analysis, null);
  assert.equal(c.last().bindingReason, 'ambiguous');
  assert.doesNotMatch(JSON.stringify(c.last()), /private/);
  c.tick(3000);
  worker.reply();
  assert.equal(c.last().bindingReason, undefined);
  c.tick(1000);
  worker.reply({ type:'missing', reason:'private' });
  assert.doesNotMatch(JSON.stringify(c.last()), /private/);
});

test('segmented progress extends only the current read and never publishes a partial result', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send();
  c.tick(150);
  const [worker] = c.workers;
  for (let i = 0; i < 36; i++) {
    c.send();
    c.tick(1000);
    if (i % 10 === 0) worker.reply({ type:'progress', analysis:result.analysis });
  }
  assert.equal(c.last().status,'loading');
  assert.equal(c.last().analysis,null);
  assert.equal(worker.messages.length,1);
  assert.ok(!worker.terminated);
  c.send({...frame,windowId:'11:24'});
  assert.ok(worker.terminated);
  c.tick(150);
  worker.reply({type:'progress'});
  worker.reply();
  assert.equal(c.last().analysis,null);
  const next = c.workers.at(-1);
  next.reply({type:'progress'});
  for (let i = 0; i < 30; i++) {
    c.send({...frame,windowId:'11:24'});
    c.tick(1000);
  }
  assert.ok(next.terminated);
  assert.equal(c.last().status,'error');
});

test('switching windows or binding, losing focus and returning never republish stale replies', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send();
  c.tick(150);
  const [first] = c.workers;
  first.reply();
  c.tick(1000);
  c.send({ ...frame, windowId: '11:23' });
  assert.deepEqual(c.states.at(-2), hidden);
  assert.equal(c.last().analysis, null);
  assert.ok(first.terminated);
  c.tick(150);
  c.send({ ...frame, windowId: '11:23', binding: { ...binding, titleHash: '2'.repeat(64) } });
  assert.ok(c.workers[1].terminated);
  c.tick(150);
  c.send(hidden);
  assert.ok(c.workers[2].terminated);
  assert.deepEqual(c.last(), hidden);
  c.send();
  c.tick(150);
  for (const old of c.workers.slice(0, 3)) {
    old.reply();
    old.emit('exit', 1);
  }
  assert.equal(c.last().analysis, null);
  c.workers[3].reply({ type: 'result', analysis: { status: 'partial', total: 7 } });
  assert.equal(c.last().status, 'partial');
  assert.equal(c.last().analysis.total, 7);
  c.send(hidden);
  assert.equal(c.workers[3].messages.at(-1).type, 'clear');
  c.send();
  assert.equal(c.last().analysis, null);
  c.tick(150);
  assert.equal(c.workers.length, 4);
});

test('the trusted session lock preserves its scope in the analysis worker', t => {
  const c=fixture(t); c.configure(enabled); c.send();
  const proof = '1'.repeat(64);
  assert.equal(c.setLock({...lock,scope:'session'}),false);
  assert.equal(c.setLock({...lock,scope:'session',proof}),true);
  c.tick(150);
  assert.deepEqual(c.workers.at(-1).messages.at(-1).lock,{...lock,scope:'session',proof});
  assert.equal(c.setLock({...lock,scope:'invalid'}),false);
});

test('manual placement, explicit lock, missing file, recovery and unlock never pick a fallback', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send({ ...frame, anchor: null, binding: null });
  assert.deepEqual(c.last(), hidden);
  c.configure({ ...enabled, manual: true });
  assert.equal(c.last().status, 'unbound');
  c.tick(200);
  assert.equal(c.workers.length, 0);
  assert.equal(c.setLock({ ...lock, sessionId: '../secret' }), false);
  assert.ok(c.setLock({ sessionId: lock.sessionId, canonicalSessionId: nativeSessionId }));
  assert.equal(c.getLockSuffix(), 'ef012345');
  c.tick(150);
  const [worker] = c.workers;
  worker.reply({ type: 'missing' });
  assert.equal(c.last().status, 'lock-missing');
  assert.equal(c.last().lockSuffix, 'ef012345');
  assert.equal(c.last().mode, 'locked');
  for (let i = 0; i < 3; i++) {
    c.send();
    c.tick(1000);
  }
  assert.deepEqual(worker.messages, Array(2).fill({ type: 'sample', binding: null, lock, sourceFingerprint: '' }));
  worker.reply();
  assert.equal(c.last().analysis.total, 21);
  assert.ok(!JSON.stringify(c.states).includes(nativeSessionId));
  c.setLock(null);
  assert.equal(c.last().mode, 'auto');
  assert.equal(c.last().analysis, null);
  c.tick(150);
  assert.deepEqual(worker.messages.at(-1), { type: 'sample', binding, lock: null, sourceFingerprint: '' });
  worker.reply({ type: 'missing' });
  assert.equal(c.last().status, 'unbound');
});

test('trusted roots, source change, disabling and disposal fence helper and worker activity', t => {
  const c = fixture(t);
  const customScanPaths = { codex: ['synthetic'], unrelated: ['secret'] };
  c.configure({ ...enabled, customScanPaths });
  c.send();
  c.setLock(lock);
  c.tick(150);
  const [worker] = c.workers;
  assert.deepEqual(worker.homes, ['synthetic']);
  c.configure({ ...enabled, customScanPaths, sourceKey: 2 });
  assert.equal(c.getLockSuffix(), null);
  assert.ok(worker.terminated && c.helpers[0].closed);
  worker.reply();
  c.send(frame, c.helpers[0]);
  assert.deepEqual(c.last(), hidden);
  c.send();
  c.setLock(lock);
  customScanPaths.codex.push('other');
  c.configure({ ...enabled, customScanPaths, sourceKey: 2 });
  assert.equal(c.getLockSuffix(), null);
  c.setLock(lock);
  c.send();
  c.tick(150);
  c.configure({ enabled: false });
  assert.equal(c.getLockSuffix(), null);
  assert.ok(c.workers[1].terminated);
  assert.ok(c.helpers.every(helper => helper.closed));
  c.tick(60000);
  assert.equal(c.helpers.length, 3);
  assert.equal(c.workers.length, 2);
  c.configure(enabled);
  c.send();
  c.dispose();
  c.dispose();
  c.tick(60000);
  assert.deepEqual(c.last(), hidden);
  assert.equal(c.helpers.length, 4);
  assert.ok(c.helpers.every(helper => helper.killed));
});

test('source fingerprint survives busy and idle worker replacement, never leaving main for the UI', t => {
  const c = fixture(t);
  const fingerprint = 'f'.repeat(64);
  c.configure(enabled);
  c.setLock(lock);
  c.send();
  c.tick(150);
  const [first] = c.workers;
  first.reply({ type: 'source', fingerprint });
  assert.equal(first.messages.at(-1).sourceFingerprint, fingerprint);
  c.send(hidden);
  assert.ok(first.terminated);
  c.send();
  c.tick(150);
  const second = c.workers[1];
  assert.equal(second.messages[0].sourceFingerprint, fingerprint);
  second.reply();
  c.send(hidden);
  for (let i = 0; i < 30; i++) {
    c.send(hidden);
    c.tick(1000);
  }
  assert.ok(second.terminated);
  c.send();
  c.tick(150);
  assert.equal(c.workers[2].messages[0].sourceFingerprint, fingerprint);
  c.workers[2].reply({ type: 'missing' });
  assert.equal(c.last().status, 'lock-missing');
  assert.ok(!JSON.stringify(c.states).includes(fingerprint));
  c.configure({ ...enabled, sourceKey: 'another' });
  c.send();
  c.tick(150);
  assert.ok(!c.workers[3].messages[0].sourceFingerprint);
});

test('bad protocol never extends the lease, invalid coordinates or identifiers hide immediately', t => {
  const c = fixture(t);
  c.configure(enabled);
  for (const invalid of [
    'broken\n', {}, { ...frame, windowId: 'pid' }, { ...frame, dpi: 0 },
    { ...frame, anchor: { ...frame.anchor, x: 1 } },
    { ...frame, binding: { ...binding, titleHash: 'private' } },
    { ...frame, rect: { ...frame.rect, width: 4 } }
  ]) {
    c.send();
    c.send(invalid);
    assert.deepEqual(c.last(), hidden);
  }
  c.send();
  c.tick(150);
  c.workers[0].reply();
  c.tick(1900);
  c.send('broken\n');
  c.tick(150);
  assert.ok(c.helpers[0].closed);
  assert.ok(c.workers[0].terminated);
  c.tick(2000);
  assert.equal(c.helpers.length, 2);
  c.send('x'.repeat(1025));
  assert.ok(c.helpers[1].closed);
});

test('missed heartbeats and broken pipes hide and restart with bounded backoff', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send();
  c.tick(150);
  c.workers[0].reply();
  c.tick(2050);
  assert.deepEqual(c.last(), hidden);
  assert.ok(c.workers[0].terminated);
  c.tick(1999);
  assert.equal(c.helpers.length, 1);
  c.tick(1);
  c.send();
  c.helpers[1].stdout.emit('end');
  c.helpers[1].emit('exit', 0);
  c.helpers[1].stdin.emit('error', new Error('synthetic'));
  assert.deepEqual(c.last(), hidden);
  c.tick(3999);
  assert.equal(c.helpers.length, 2);
  c.tick(1);
  assert.equal(c.helpers.length, 3);
  c.send();
  c.tick(150);
  c.workers[1].reply();
  assert.equal(c.last().analysis.total, 21);
});

test('invalidation, concurrent append and worker failure remove old numbers before retry', t => {
  const c = fixture(t);
  c.configure(enabled);
  c.send();
  c.tick(150);
  const [worker] = c.workers;
  worker.reply();
  c.tick(1000);
  worker.reply({ type: 'invalidate' });
  assert.equal(c.last().analysis, null);
  worker.reply({ type: 'retry' });
  c.send();
  c.tick(1000);
  worker.reply();
  assert.equal(c.last().analysis.total, 21);
  worker.emit('error', new Error('private'));
  assert.equal(c.last().status, 'error');
  assert.equal(c.last().analysis, null);
  c.send();
  c.tick(2000);
  assert.equal(c.workers.length, 2);
  for (let i = 0; i < 30; i++) {
    c.send();
    c.tick(1000);
  }
  assert.equal(c.workers[1].messages.length, 1);
  assert.ok(c.workers[1].terminated);
  assert.equal(c.last().status, 'error');
});
