// Test PikafishPool (src/bot/pikafish-pool.js) bằng engine giả trong bộ nhớ, cộng một test với fake-pikafish.js.
// Xem design.md 4.3, requirements R2.3, R2.4, R7.3.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { PikafishPool } from '../src/bot/pikafish-pool.js';
import { PikafishEngine, EngineError } from '../src/bot/pikafish-engine.js';

const tick = () => new Promise((r) => setImmediate(r));

/** Engine giả: đếm số lần start/dispose; `failStart` làm start() lỗi; `kill()` giả lập tiến trình chết. */
class FakeEngine {
  constructor(id, { failStart = false } = {}) {
    this.id = id;
    this.failStart = failStart;
    this.alive = false;
    this.started = 0;
    this.disposed = 0;
  }
  async start() {
    this.started++;
    await tick();
    if (this.failStart) throw new EngineError('engine_spawn_failed', 'giả lập');
    this.alive = true;
  }
  async dispose() { this.disposed++; this.alive = false; }
  kill() { this.alive = false; }
}

function makePool({ size = 2, failStart = () => false, ...opts } = {}) {
  const engines = [];
  let t = 0;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const pool = new PikafishPool({
    size,
    now: clock.now,
    createEngine: () => {
      const e = new FakeEngine(engines.length, { failStart: failStart(engines.length) });
      engines.push(e);
      return e;
    },
    ...opts,
  });
  return { pool, engines, clock };
}

test('10 yêu cầu với size=2: không bao giờ quá 2 engine bận, phục vụ theo thứ tự FIFO', async () => {
  const { pool, engines } = makePool({ size: 2 });
  let busy = 0;
  let maxBusy = 0;
  const startedOrder = [];
  const inUse = new Set();
  const jobs = Array.from({ length: 10 }, (_, i) => pool.run(async (engine) => {
    assert.ok(!inUse.has(engine), 'một engine không được cho hai người mượn cùng lúc');
    inUse.add(engine);
    startedOrder.push(i);
    busy++;
    maxBusy = Math.max(maxBusy, busy);
    for (let k = 0; k < 3; k++) await tick();
    busy--;
    inUse.delete(engine);
    return i;
  }));
  assert.deepEqual(await Promise.all(jobs), [...Array(10).keys()]);
  assert.equal(maxBusy, 2);
  assert.deepEqual(startedOrder, [...Array(10).keys()]);
  assert.equal(engines.length, 2, 'chỉ tạo đúng size engine');
  assert.deepEqual(pool.stats, { engines: 2, idle: 2, busy: 0, waiting: 0, created: 2, suspended: false });
  await pool.dispose();
});

test('khởi tạo lười: chưa có yêu cầu thì không tạo engine; dùng tuần tự chỉ tạo 1 engine', async () => {
  const { pool, engines } = makePool({ size: 3 });
  assert.equal(engines.length, 0);
  for (let i = 0; i < 5; i++) await pool.run(async () => {});
  assert.equal(engines.length, 1);
  assert.equal(engines[0].started, 1, 'engine được start đúng một lần');
  await pool.dispose();
});

test('fn ném lỗi: lỗi trả cho người gọi và engine vẫn được trả về pool', async () => {
  const { pool, engines } = makePool({ size: 1 });
  await assert.rejects(pool.run(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(pool.stats.busy, 0);
  assert.equal(pool.stats.idle, 1);
  // size=1: nếu chưa trả thì lệnh sau sẽ treo
  assert.equal(await pool.run(async (e) => e.id), 0);
  assert.equal(engines.length, 1);
  await pool.dispose();
});

test('engine chết được thay bằng engine mới ở lần dùng kế tiếp', async () => {
  const { pool, engines } = makePool({ size: 1 });
  // chết khi đang dùng (ví dụ engine_died)
  await assert.rejects(pool.run(async (e) => { e.kill(); throw new EngineError('engine_died'); }),
    (err) => err.code === 'engine_died');
  assert.equal(engines[0].disposed, 1, 'engine chết được dispose');
  assert.equal(await pool.run(async (e) => e.id), 1);
  // chết khi đang rảnh
  engines[1].kill();
  assert.equal(await pool.run(async (e) => e.id), 2);
  assert.equal(pool.stats.engines, 1);
  assert.equal(pool.suspended, false);
  await pool.dispose();
});

test('quá 3 lần khởi động lại trong 1 phút → suspended, hết cửa sổ thì khởi động lại được và resumed', async () => {
  const { pool, engines, clock } = makePool({ size: 1 });
  const events = [];
  pool.on('suspended', () => events.push('suspended'));
  pool.on('resumed', () => events.push('resumed'));
  const crash = () => pool.run(async (e) => { e.kill(); });
  for (let i = 0; i < 3; i++) { await crash(); clock.advance(1000); }
  assert.equal(pool.suspended, false, '3 sự cố vẫn trong giới hạn');
  await crash(); // sự cố thứ 4 trong cửa sổ
  assert.equal(pool.suspended, true);
  assert.deepEqual(events, ['suspended']);
  const before = engines.length;
  await assert.rejects(pool.run(async () => {}), (err) => err.code === 'pool_suspended');
  assert.equal(engines.length, before, 'không sinh tiến trình khi đang tạm ngừng');

  clock.advance(60000);
  assert.equal(await pool.run(async (e) => e.id), before);
  assert.equal(pool.suspended, false);
  assert.deepEqual(events, ['suspended', 'resumed']);
  await pool.dispose();
});

test('start() lỗi: người gọi nhận lỗi, chỗ được trả lại, người chờ sau vẫn được phục vụ', async () => {
  const { pool, engines } = makePool({ size: 1, failStart: (i) => i === 0 });
  const first = pool.run(async () => 'a');
  const second = pool.run(async (e) => e.id);
  await assert.rejects(first, (err) => err.code === 'engine_spawn_failed');
  assert.equal(await second, 1);
  assert.equal(engines[0].disposed, 1);
  assert.equal(pool.stats.engines, 1);
  await pool.dispose();
});

test('createEngine ném lỗi đồng bộ: không giữ chỗ', async () => {
  let n = 0;
  const pool = new PikafishPool({
    size: 1,
    createEngine: () => { if (n++ === 0) throw new Error('không tạo được'); return new FakeEngine(n); },
  });
  await assert.rejects(pool.run(async () => {}), /không tạo được/);
  assert.equal(pool.stats.engines, 0);
  assert.ok(await pool.run(async (e) => e instanceof FakeEngine));
  await pool.dispose();
});

test('dispose: đóng mọi engine, từ chối người đang chờ và mọi yêu cầu sau đó', async () => {
  const { pool, engines } = makePool({ size: 1 });
  let releaseHold;
  const hold = pool.run(() => new Promise((r) => { releaseHold = r; }));
  await tick(); await tick();
  const queued = pool.acquire();
  assert.equal(pool.stats.waiting, 1);
  await pool.dispose();
  await assert.rejects(queued, (err) => err.code === 'pool_disposed');
  assert.equal(engines[0].disposed, 1);
  assert.equal(engines[0].alive, false);
  releaseHold();
  await hold; // release sau dispose không lỗi
  await assert.rejects(pool.run(async () => {}), (err) => err.code === 'pool_disposed');
  await assert.rejects(pool.acquire(), (err) => err.code === 'pool_disposed');
  assert.equal(engines.length, 1);
  await pool.dispose(); // idempotent
});

test('constructor kiểm tra tham số', () => {
  assert.throws(() => new PikafishPool({ size: 0, createEngine: () => ({}) }), RangeError);
  assert.throws(() => new PikafishPool({ size: 1.5, createEngine: () => ({}) }), RangeError);
  assert.throws(() => new PikafishPool({ size: 1 }), TypeError);
});

test('với fake-pikafish.js thật: 4 yêu cầu song song, size=2, đóng sạch tiến trình', async () => {
  const FAKE = fileURLToPath(new URL('./fixtures/fake-pikafish.js', import.meta.url));
  const created = [];
  const pool = new PikafishPool({
    size: 2,
    createEngine: () => {
      const e = new PikafishEngine({
        path: process.execPath,
        args: [FAKE],
        env: { ...process.env, FAKE_PIKAFISH: '1', FAKE_MODE: 'ok' },
        quitTimeoutMs: 300,
        startTimeoutMs: 5000,
      });
      created.push(e);
      return e;
    },
  });
  const level = { depth: 2, movetimeMs: 50 };
  const results = await Promise.all(Array.from({ length: 4 },
    () => pool.run((e) => e.bestMove({ moves: [], level }))));
  for (const r of results) assert.match(r.move, /^[a-i][0-9][a-i][0-9]$/);
  assert.equal(created.length, 2);
  await pool.dispose();
  for (const e of created) assert.equal(e.alive, false);
});
