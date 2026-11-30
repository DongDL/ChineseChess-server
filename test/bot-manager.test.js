// Test BotManager (src/bot/bot-manager.js): tạo phòng người + bot, bộ đếm BOT_MAX_GAMES, chọn tên, Elo bot,
// dọn dẹp, không rò rỉ bot ra payload, và 100 ván liên tiếp không rò rỉ timer/engine.
// Xem design.md 4.7, 4.8, 3.2; requirements R2, R3, R6, R8.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIN_RATING } from '../src/elo.js';
import { BotManager, botRatingFor, createBotManager, pickName } from '../src/bot/bot-manager.js';
import { nameKey } from '../src/bot/config.js';
import { botConfig, cleanupHarnesses, makeHarness } from './helpers/bot-harness.js';

// Test lỗi giữa chừng vẫn phải kết thúc ván (huỷ flagTimer thật) để process thoát.
afterEach(cleanupHarnesses);

const BOT_LEAK_RE = /"bot"|isBot|"bot-|bot-[0-9a-f]{12}/;

test('pickDeadline nằm trong [joinMinMs, joinMaxMs]', () => {
  for (const r of [0, 0.3, 0.999]) {
    const { manager } = makeHarness({ rng: () => r });
    const d = manager.pickDeadline(1000);
    assert.ok(d >= 11000 && d <= 21000, String(d));
  }
});

test('botRatingFor: Elo người ± 50, chặn [MIN_RATING, 3000], Elo hỏng → quanh 1500', () => {
  assert.equal(botRatingFor(1800, () => 0.5), 1800);
  assert.equal(botRatingFor(1800, () => 0), 1750);
  assert.equal(botRatingFor(1800, () => 0.9999), 1850);
  assert.equal(botRatingFor(MIN_RATING + 10, () => 0), MIN_RATING);
  assert.equal(botRatingFor(2990, () => 0.9999), 3000);
  assert.equal(botRatingFor(undefined, () => 0.5), 1500);
});

test('pickName: bỏ tên đã dùng theo nameKey (không phân biệt hoa/thường, khoảng trắng)', () => {
  const names = ['Minh Quân', 'Hoàng Nam'];
  assert.equal(pickName(names, new Set([nameKey('  minh   QUÂN ')]), () => 0), 'Hoàng Nam');
  assert.equal(pickName(names, new Set(names.map(nameKey)), () => 0), null);
});

test('startFor: phòng người + bot, bot là khách, không đăng ký vào sockets/playerRoom', () => {
  const hx = makeHarness();
  const g = hx.startBotGame({ rating: 1840 });
  assert.ok(g.room);
  const { room, botId } = g;
  assert.equal(hx.server.queue.length, 0, 'entry bị gỡ khỏi hàng đợi');
  assert.equal(hx.server.rooms.get(room.id), room);
  assert.equal(hx.server.playerRoom.get(g.entry.playerId), room.id);
  assert.ok(g.socket.rooms.has(room.id));
  assert.equal(hx.server.playerRoom.has(botId), false);
  assert.equal(hx.server.sockets.has(botId), false);
  assert.match(botId, /^bot-[0-9a-f]{12}$/);
  const seat = room.seats[g.botSide];
  assert.equal(seat.guest, true);
  assert.equal(seat.userId, null);
  assert.equal(seat.bot, true);
  assert.ok(Math.abs(seat.rating - 1840) <= 50);
  assert.ok(botConfig().names.includes(seat.name));
  assert.equal(room.seats[g.humanSide].rating, 1840);
  assert.equal(room.variant, 'xiangqi');
  assert.equal(room.status, 'waiting');
  assert.equal(hx.manager.activeGames, 1);
  hx.manager.release(room);
});

test('startFor: mức engine theo Elo NGƯỜI chơi (không theo Elo hiển thị của bot)', async () => {
  const hx = makeHarness({ rng: () => 0.9999 }); // bot = người + 50
  const g = hx.startBotGame({ rating: 1990, botSide: 'red' }); // bot hiển thị 2040 nhưng mức theo 1990
  hx.server.markReady(g.room, g.humanSide);
  await hx.timers.advance(5000);
  assert.equal(hx.engines[0].calls[0].level.uciElo, 1950);
  hx.server.finish(g.room, g.humanSide, 'resign');
  hx.server.dispose();
});

test('startFor từ chối: Cờ Úp, người đã ngắt kết nối, đã ở phòng khác', () => {
  const hx = makeHarness();
  const base = { key: 'k', timeControl: null, rating: 1500, joinedAt: 0 };
  assert.equal(hx.manager.startFor({ ...base, playerId: 'nobody-here-01', variant: 'xiangqi' }), null);
  const g = hx.startBotGame();
  assert.equal(hx.manager.startFor({ ...base, playerId: g.entry.playerId, variant: 'xiangqi' }), null);
  const s = { data: { playerId: 'jieqi-player-01', name: 'X', guest: true }, join() {}, emit() {} };
  hx.server.sockets.set('jieqi-player-01', s);
  assert.equal(hx.manager.startFor({ ...base, playerId: 'jieqi-player-01', variant: 'jieqi' }), null);
  assert.equal(hx.manager.activeGames, 1);
  hx.manager.release(g.room);
});

test('BOT_MAX_GAMES: đạt giới hạn thì canStart=false, release thì nhận lại', () => {
  const hx = makeHarness({ config: { maxGames: 2 } });
  const a = hx.startBotGame();
  const b = hx.startBotGame();
  assert.ok(a.room && b.room);
  assert.equal(hx.manager.canStart(), false);
  const c = hx.startBotGame();
  assert.equal(c.room, null);
  assert.equal(hx.server.queue.length, 1, 'người thứ ba vẫn trong hàng đợi');
  assert.equal(hx.manager.release(a.room), true);
  assert.equal(hx.manager.release(a.room), false, 'release idempotent');
  assert.equal(hx.manager.activeGames, 1);
  assert.equal(hx.manager.canStart(), true);
  hx.manager.release(b.room);
});

test('tên bot: không trùng tên người trong ván, không trùng bot khác; hết tên → canStart=false', () => {
  const hx = makeHarness({ config: { names: ['Minh Quân', 'Hoàng Nam'] }, rng: () => 0 });
  const a = hx.startBotGame({ name: 'minh quân' });
  assert.equal(a.room.seats[a.botSide].name, 'Hoàng Nam');
  const b = hx.startBotGame({ name: 'Ai Đó' });
  assert.equal(b.room.seats[b.botSide].name, 'Minh Quân');
  assert.equal(hx.manager.canStart(), false, 'hết tên');
  hx.manager.release(a.room);
  const c = hx.startBotGame({ name: 'Hoàng  Nam' }); // tên duy nhất còn trống trùng tên người
  assert.equal(c.room, null);
  hx.manager.release(b.room);
});

test('pool tạm ngừng (engine hỏng) → enabled=false, canStart=false', () => {
  const pool = { suspended: true, run: async () => { throw new Error('x'); }, dispose: async () => {} };
  const m = new BotManager({ config: botConfig(), pool });
  assert.equal(m.enabled, false);
  assert.equal(m.canStart(), false);
  pool.suspended = false;
  assert.equal(m.enabled, true);
});

test('dispose: dọn mọi bot và đóng pool; sau đó không nhận ván mới', async () => {
  const hx = makeHarness();
  const g = hx.startBotGame({ botSide: 'red' });
  hx.server.markReady(g.room, g.humanSide);
  await hx.timers.advance(3000);
  assert.equal(hx.engines.length, 1);
  await hx.manager.dispose();
  await hx.manager.dispose();
  assert.equal(hx.manager.activeGames, 0);
  assert.equal(hx.timers.pending, 0);
  assert.equal(hx.engines[0].alive, false);
  assert.equal(hx.pool.disposed, true);
  assert.equal(hx.manager.canStart(), false);
  hx.server.finish(g.room, g.humanSide, 'resign');
  hx.server.dispose();
});

test('createBotManager: cấu hình tắt/sai → null, không tạo tiến trình', () => {
  const warns = [];
  const log = { warn: (m) => warns.push(m), info() {} };
  assert.equal(createBotManager({ env: { BOT_ENABLED: '0' }, log }), null);
  assert.equal(createBotManager({ env: { BOT_ENABLED: '1' }, log }), null);
  assert.ok(warns.some((w) => /PIKAFISH_PATH/.test(w)));
});

test('createBotManager: env hợp lệ → BotManager bật, chưa tạo engine nào cho tới lần dùng đầu (R2.4)', async () => {
  // File tạm thay cho binary + nnue: config chỉ kiểm file tồn tại; engine giả nên không spawn gì.
  const dir = mkdtempSync(join(tmpdir(), 'bot-cfg-'));
  const bin = join(dir, 'pikafish.exe');
  const nnue = join(dir, 'pikafish.nnue');
  writeFileSync(bin, '');
  writeFileSync(nnue, '');
  const infos = [];
  const warns = [];
  const log = { debug() {}, info: (o, m) => infos.push({ o, m }), warn: (m) => warns.push(m), error() {} };
  let created = 0;
  const createEngine = () => {
    created++;
    return { alive: true, async start() {}, async dispose() { this.alive = false; }, async bestMove() { throw new Error('x'); } };
  };
  try {
    const m = createBotManager({
      env: { PIKAFISH_PATH: bin, PIKAFISH_NNUE_PATH: nnue, BOT_MAX_GAMES: '3', BOT_MAX_CONCURRENT: '1' },
      log,
      createEngine,
    });
    assert.ok(m instanceof BotManager);
    assert.equal(m.enabled, true);
    assert.equal(m.maxGames, 3);
    assert.deepEqual(warns, []);
    const on = infos.find((i) => i.m === 'Bot Pikafish BẬT');
    assert.deepEqual(on?.o, { maxGames: 3, maxConcurrent: 1 }, 'một dòng log khởi động, không lộ đường dẫn');
    assert.equal(created, 0, 'không sinh engine lúc khởi động');
    await m.dispose();
    assert.equal(created, 0, 'dispose khi chưa dùng cũng không sinh engine');
    assert.equal(m.enabled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('không rò rỉ bot: toState/toRecord và mọi payload gửi cho người/khán giả', async () => {
  const hx = makeHarness();
  const g = hx.startBotGame({ botSide: 'red', timeControl: { baseMs: 60000, incrementMs: 0, perMoveMs: 0 } });
  hx.server.announce(g.room);
  hx.server.markReady(g.room, g.humanSide);
  await hx.timers.advance(5000);
  const [m] = g.room.game.allLegalMoves();
  hx.server.performMove(g.room, g.humanSide, m.from, m.to);
  await hx.timers.advance(5000);
  hx.server.offerDraw(g.room, g.humanSide);
  await hx.timers.advance(5000);

  for (const viewer of ['red', 'black', null]) {
    const st = g.room.toState(viewer);
    assert.deepEqual(
      Object.keys(st.players[g.botSide]).sort(),
      ['avatarIndex', 'avatarUrl', 'connected', 'guest', 'name', 'rating'],
    );
    assert.doesNotMatch(JSON.stringify(st), BOT_LEAK_RE);
  }
  const rec = g.room.toRecord();
  assert.deepEqual(rec[g.botSide], {
    userId: null, name: g.room.seats[g.botSide].name, guest: true, rating: g.room.seats[g.botSide].rating,
  });
  assert.doesNotMatch(JSON.stringify(rec), BOT_LEAK_RE);

  hx.server.finish(g.room, g.botSide, 'resign');
  const names = new Set([...hx.events.map((e) => e.name), ...g.socket.emitted.map((e) => e.event)]);
  for (const n of ['match:found', 'game:start', 'game:move', 'game:draw:declined', 'game:over']) assert.ok(names.has(n), n);
  assert.doesNotMatch(JSON.stringify(hx.events), BOT_LEAK_RE);
  assert.doesNotMatch(JSON.stringify(g.socket.emitted), BOT_LEAK_RE);
  const over = hx.events.find((e) => e.name === 'game:over').payload;
  assert.deepEqual(over.ratings[g.botSide], { rating: g.room.seats[g.botSide].rating, guest: true });
  hx.server.dispose();
});

test('100 ván bot liên tiếp: không rò rỉ timer, engine, bộ đếm hay tên', async () => {
  const hx = makeHarness({ config: { maxGames: 3, names: ['Minh Quân', 'Hoàng Nam', 'Thanh Tùng'] }, poolSize: 2 });
  const endings = ['resign', 'leave', 'timeout', 'draw'];
  for (let i = 0; i < 100; i++) {
    const tc = { baseMs: 60000, incrementMs: 0, perMoveMs: 0 };
    const g = hx.startBotGame({ timeControl: tc });
    assert.ok(g.room, `ván ${i} phải tạo được bot`);
    hx.server.markReady(g.room, g.humanSide);
    await hx.timers.advance(2000);
    assert.equal(g.room.status, 'playing');
    // Vài nước qua lại: người đi nước hợp lệ đầu tiên, bot tự đáp.
    for (let k = 0; k < 6 && g.room.status === 'playing'; k++) {
      if (g.room.game.turn === g.humanSide) {
        const [m] = g.room.game.allLegalMoves();
        hx.server.performMove(g.room, g.humanSide, m.from, m.to);
      }
      await hx.timers.advance(2600);
    }
    const end = endings[i % endings.length];
    if (g.room.status === 'playing') {
      if (end === 'resign') hx.server.finish(g.room, g.botSide, 'resign');
      else if (end === 'leave') hx.server.leaveRoom(g.socket, () => {});
      else if (end === 'timeout') hx.server.finish(g.room, g.botSide, 'timeout');
      else hx.server.finish(g.room, 'draw', 'agreement');
    }
    hx.server.detach(g.entry.playerId); // người rời phòng sau ván → phòng bị xoá
    hx.server.sockets.delete(g.entry.playerId);
    hx.manager.release(g.room); // dropRoom sẽ gọi ở Task 6; ở đây gọi thẳng (idempotent)
    assert.equal(hx.manager.activeGames, 0, `ván ${i}`);
  }
  await hx.timers.advance(10000);
  assert.equal(hx.manager.pendingTimers, 0);
  assert.equal(hx.timers.pending, 0);
  assert.equal(hx.server.rooms.size, 0);
  assert.equal(hx.server.playerRoom.size, 0);
  assert.equal(hx.pool.stats.busy, 0);
  assert.ok(hx.pool.stats.engines <= 2);
  assert.ok(hx.engines.length <= 2, 'không tạo engine mới cho mỗi ván');
  assert.equal(hx.manager.canStart(), true);
  await hx.manager.dispose();
  assert.ok(hx.engines.every((e) => e.alive === false));
  hx.server.dispose();
});
