// Test PikafishEngine với Pikafish giả (test/fixtures/fake-pikafish.js) và, nếu có, binary thật.
// Binary thật: đặt PIKAFISH_PATH (+ PIKAFISH_NNUE_PATH) trong shell; thiếu thì các test đó bị skip.

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { PikafishEngine, EngineError } from '../src/bot/pikafish-engine.js';
import { XiangqiGame, SIDE } from '../src/engine.js';
import { uciToMove, movesToUci } from '../src/bot/uci-notation.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-pikafish.js', import.meta.url));

function captureLog() {
  const sent = [];
  const warns = [];
  return {
    sent,
    warns,
    debug(obj) { if (obj?.cmd) sent.push(obj.cmd); },
    info() {},
    warn(...a) { warns.push(a); },
    error(...a) { warns.push(a); },
  };
}

function fakeEngine(mode = 'ok', extraEnv = {}, opts = {}) {
  const log = captureLog();
  const engine = new PikafishEngine({
    path: process.execPath,
    args: [FAKE],
    nnuePath: FAKE, // file tồn tại bất kỳ, chỉ để kiểm EvalFile được gửi
    env: { ...process.env, FAKE_PIKAFISH: '1', FAKE_MODE: mode, ...extraEnv },
    log,
    stopGraceMs: 200,
    quitTimeoutMs: 300,
    startTimeoutMs: 5000,
    ...opts,
  });
  return { engine, log };
}

function isRunning(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

async function waitGone(pid, ms = 3000) {
  const end = Date.now() + ms;
  while (isRunning(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return !isRunning(pid);
}

const LEVEL = { uciElo: 1500, depth: 4, movetimeMs: 100 };

test('start(): bắt tay UCI, chỉ setoption option có thật, đặt ScoreType', async (t) => {
  const { engine, log } = fakeEngine();
  t.after(() => engine.dispose());
  await engine.start();
  assert.equal(engine.alive, true);
  assert.ok(engine.options.has('UCI_Elo'));
  assert.ok(log.sent.includes(`setoption name EvalFile value ${FAKE}`));
  assert.ok(log.sent.includes('setoption name Threads value 1'));
  assert.ok(log.sent.includes('setoption name ScoreType value PawnValueNormalized'));
  assert.ok(!log.sent.some((c) => c.startsWith('setoption name Hash')), 'fake không có Hash nên không được gửi');
  assert.deepEqual(log.sent.slice(0, 1), ['uci']);
  assert.equal(log.sent.at(-1), 'isready');
  // start() gọi lại trả cùng kết quả, không spawn thêm
  const pid = engine.pid;
  await engine.start();
  assert.equal(engine.pid, pid);
});

test('bestMove: trả nước, parse score cp/depth, bỏ phần ponder; không setoption thừa', async (t) => {
  const { engine, log } = fakeEngine();
  t.after(() => engine.dispose());
  await engine.start();

  const r = await engine.bestMove({ moves: [], level: LEVEL });
  assert.equal(r.move, 'h2e2');
  assert.equal(r.scoreCp, 25);
  assert.equal(r.mate, null);
  assert.equal(r.depth, 7);
  assert.ok(r.elapsedMs >= 0);
  assert.ok(log.sent.includes('setoption name UCI_LimitStrength value true'));
  assert.ok(log.sent.includes('setoption name UCI_Elo value 1500'));
  assert.ok(log.sent.includes('position startpos'));
  assert.ok(log.sent.includes('go depth 4 movetime 100'));

  const before = log.sent.filter((c) => c.startsWith('setoption')).length;
  const r2 = await engine.bestMove({ moves: ['h2e2'], level: LEVEL });
  assert.equal(r2.move, 'h9g7');
  assert.ok(log.sent.includes('position startpos moves h2e2'));
  assert.equal(log.sent.filter((c) => c.startsWith('setoption')).length, before, 'cùng mức: không setoption lại');

  await engine.bestMove({ moves: [], level: { ...LEVEL, uciElo: 2700 } });
  assert.ok(log.sent.includes('setoption name UCI_Elo value 2700'));
});

test('bestMove: parse score mate', async (t) => {
  const { engine } = fakeEngine('ok', { FAKE_SCORE: 'mate -3' });
  t.after(() => engine.dispose());
  await engine.start();
  const r = await engine.bestMove({ moves: [], level: LEVEL });
  assert.equal(r.mate, -3);
  assert.equal(r.scoreCp, null);
});

test('chỉ một go một lúc: hai lời gọi song song được xếp hàng, trả đúng thứ tự', async (t) => {
  // Fake thoát mã 3 nếu nhận 'go' khi đang nghĩ, nên chồng lệnh sẽ thành engine_died.
  const { engine, log } = fakeEngine('slow', { FAKE_DELAY_MS: '150' });
  t.after(() => engine.dispose());
  await engine.start();
  const done = [];
  const p1 = engine.bestMove({ moves: [], level: LEVEL }).then((r) => { done.push(1); return r; });
  const p2 = engine.bestMove({ moves: ['h2e2'], level: LEVEL }).then((r) => { done.push(2); return r; });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.move, 'h2e2');
  assert.equal(r2.move, 'h9g7');
  assert.deepEqual(done, [1, 2]);
  assert.equal(engine.alive, true);
  // Thứ tự lệnh: position/go của lần 2 chỉ gửi sau khi lần 1 xong
  const gos = log.sent.map((c, i) => [c, i]).filter(([c]) => c.startsWith('position') || c.startsWith('go'));
  assert.deepEqual(gos.map(([c]) => c), ['position startpos', 'go depth 4 movetime 100',
    'position startpos moves h2e2', 'go depth 4 movetime 100']);
});

test('hang: quá hạn → stop → kill, lỗi engine_timeout, không mồ côi', async (t) => {
  const { engine, log } = fakeEngine('hang');
  t.after(() => engine.dispose());
  await engine.start();
  const pid = engine.pid;
  const t0 = Date.now();
  await assert.rejects(engine.bestMove({ moves: [], level: LEVEL, timeoutMs: 200 }),
    (err) => err instanceof EngineError && err.code === 'engine_timeout');
  assert.ok(Date.now() - t0 < 3000);
  assert.ok(log.sent.includes('stop'));
  assert.ok(await waitGone(pid), 'tiến trình treo phải bị kill');
  assert.equal(engine.alive, false);
});

test('crash giữa chừng → engine_died, lần sau cũng engine_died', async (t) => {
  const { engine } = fakeEngine('crash');
  t.after(() => engine.dispose());
  await engine.start();
  await assert.rejects(engine.bestMove({ moves: [], level: LEVEL }), (err) => err.code === 'engine_died');
  assert.equal(engine.alive, false);
  await assert.rejects(engine.bestMove({ moves: [], level: LEVEL }), (err) => err.code === 'engine_died');
});

test('garbage → engine_bad_output, engine vẫn dùng được', async (t) => {
  const { engine } = fakeEngine('garbage');
  t.after(() => engine.dispose());
  await engine.start();
  await assert.rejects(engine.bestMove({ moves: [], level: LEVEL }), (err) => err.code === 'engine_bad_output');
  assert.equal(engine.alive, true);
});

test('illegal: engine chỉ kiểm định dạng, trả nguyên nước (BotPlayer kiểm luật)', async (t) => {
  const { engine } = fakeEngine('illegal');
  t.after(() => engine.dispose());
  await engine.start();
  const r = await engine.bestMove({ moves: [], level: LEVEL });
  assert.equal(r.move, 'a0a9');
  const game = new XiangqiGame();
  const { from, to } = uciToMove(r.move);
  assert.equal(game.isLegal(from, to), false);
});

test('đầu vào sai bị từ chối trước khi gửi lệnh nào', async (t) => {
  const { engine, log } = fakeEngine();
  t.after(() => engine.dispose());
  await engine.start();
  const n = log.sent.length;
  await assert.rejects(engine.bestMove({ moves: ['h2e2\nquit'], level: LEVEL }), RangeError);
  await assert.rejects(engine.bestMove({ moves: [], level: { uciElo: 900 } }), RangeError);
  await assert.rejects(engine.bestMove({ moves: [], level: { depth: -1 } }), RangeError);
  assert.equal(log.sent.length, n);
});

test('dispose(): tiến trình thoát, idempotent, gọi sau dispose bị từ chối', async () => {
  const { engine } = fakeEngine();
  await engine.start();
  const pid = engine.pid;
  await engine.dispose();
  await engine.dispose();
  assert.ok(await waitGone(pid));
  assert.equal(engine.alive, false);
  await assert.rejects(engine.bestMove({ moves: [], level: LEVEL }), (err) => err.code === 'engine_disposed');
});

test('dispose() khi engine bỏ qua quit và đang nghĩ: kill, người chờ nhận engine_disposed', async () => {
  const { engine } = fakeEngine('hang');
  await engine.start();
  const pid = engine.pid;
  const pending = engine.bestMove({ moves: [], level: LEVEL, timeoutMs: 60000 });
  await new Promise((r) => setTimeout(r, 50));
  await engine.dispose();
  await assert.rejects(pending, (err) => err.code === 'engine_disposed');
  assert.ok(await waitGone(pid));
});

test('thiếu binary → start() lỗi engine_not_found nêu rõ đường dẫn', async () => {
  const engine = new PikafishEngine({ path: 'D:/khong-ton-tai/pikafish.exe' });
  await assert.rejects(engine.start(), (err) => err.code === 'engine_not_found' && err.message.includes('khong-ton-tai'));
  assert.equal(engine.alive, false);
  assert.equal(engine.pid, null);
  await engine.dispose();
});

test('bestMove khi chưa start → engine_not_started', async () => {
  const { engine } = fakeEngine();
  await assert.rejects(engine.bestMove({ moves: [], level: LEVEL }), (err) => err.code === 'engine_not_started');
  await engine.dispose();
});

// ---------------------------------------------------------------- binary thật (tuỳ chọn)

const REAL_PATH = process.env.PIKAFISH_PATH;
const REAL_NNUE = process.env.PIKAFISH_NNUE_PATH;
const hasReal = !!REAL_PATH && existsSync(REAL_PATH) && (!REAL_NNUE || existsSync(REAL_NNUE));

test('Pikafish thật: nước trả về luôn hợp lệ theo XiangqiGame, mức 1 và mức 8', { skip: !hasReal && 'chưa đặt PIKAFISH_PATH' }, async (t) => {
  const engine = new PikafishEngine({ path: REAL_PATH, nnuePath: REAL_NNUE || null });
  t.after(() => engine.dispose());
  await engine.start();
  assert.ok(engine.options.has('UCI_Elo'));
  const levels = [{ uciElo: 1280, depth: 4, movetimeMs: 150 }, { uciElo: 2700, depth: 18, movetimeMs: 300 }];
  const game = new XiangqiGame();
  for (let i = 0; i < 12 && !game.isOver; i++) {
    const level = levels[i % 2];
    const r = await engine.bestMove({ moves: movesToUci(game.history), level });
    const { from, to } = uciToMove(r.move);
    assert.ok(game.isLegal(from, to), `nước ${r.move} phải hợp lệ (lượt ${game.turn})`);
    assert.ok(r.scoreCp !== null || r.mate !== null);
    game.play(from, to);
  }
  assert.ok(game.history.length > 0);
  assert.ok([SIDE.RED, SIDE.BLACK].includes(game.turn));
});
