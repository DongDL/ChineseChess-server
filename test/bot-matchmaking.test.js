// Test Task 6.1: nối BotManager vào hàng đợi ghép trận của GameServer (joinQueue/botTick trong matchTick, dropRoom,
// tắt server). Dùng đồng hồ giả (this.now) và gọi matchTick() bằng tay. Xem design.md 3.1, sơ đồ mục 2;
// requirements R1, R2, R7, R8.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { GameServer } from '../src/game-server.js';
import { BotManager } from '../src/bot/bot-manager.js';
import { PikafishPool } from '../src/bot/pikafish-pool.js';
import { MemoryStore } from '../src/stores/memory.js';
import {
  FakeTimers, ScriptEngine, botConfig, cleanupHarnesses, fakeSocket, makeHarness, silentLog,
} from './helpers/bot-harness.js';
import { connectWith, emit, waitFor } from './helpers/sockets.js';

afterEach(cleanupHarnesses);

const TC_5 = { baseMs: 300_000, incrementMs: 0 };
const TC_10 = { baseMs: 600_000, incrementMs: 0 };

/** Một người (socket giả) gọi joinQueue thật của GameServer. */
async function join(hx, playerId, { variant = 'xiangqi', timeControl = null, rating = 1500, name } = {}) {
  const socket = fakeSocket(playerId, { name: name ?? `Người ${playerId}` });
  socket.data.guestRating = rating;
  hx.server.sockets.set(playerId, socket);
  let res;
  await hx.server.joinQueue(socket, timeControl ? { timeControl } : {}, (r) => { res = r; }, variant);
  const entry = hx.server.queue.find((e) => e.playerId === playerId) ?? null;
  return { socket, res, entry, playerId };
}

const events = (socket, name) => socket.emitted.filter((e) => e.event === name);
/** Đặt đồng hồ giả tới `t` rồi chạy matchTick. */
const tickAt = (hx, t) => { hx.timers.t = t; hx.server.matchTick(); };
const botOpponent = (hx, room, humanId) => room.seats[room.sideOf(humanId) === 'red' ? 'black' : 'red'];

test('joinQueue gắn botAt trong [now+joinMin, now+joinMax] chỉ cho Cờ Tướng khi bot bật', async () => {
  const hx = makeHarness({ rng: () => 0.5 });
  const t0 = hx.timers.now();
  const a = await join(hx, 'player-xiangqi-01');
  assert.equal(a.res.ok, true);
  assert.equal(a.res.matched, false);
  assert.equal(a.entry.roomId, a.res.roomId, 'mục chờ gắn với phòng ghép nhanh của người đó');
  assert.ok(a.entry.botAt >= t0 + 10_000 && a.entry.botAt <= t0 + 20_000, String(a.entry.botAt - t0));
  const j = await join(hx, 'player-jieqi-0001', { variant: 'jieqi' });
  assert.equal(j.entry.botAt, undefined);
});

test('chờ một mình tới botAt → bot vào: match:found + game:start; trước hạn thì chưa', async () => {
  const hx = makeHarness();
  const a = await join(hx, 'player-alone-0001');
  tickAt(hx, a.entry.botAt - 1);
  assert.equal(hx.manager.activeGames, 0);
  assert.equal(events(a.socket, 'match:found').length, 0);
  assert.equal(hx.server.queue.length, 1);

  tickAt(hx, a.entry.botAt);
  assert.equal(hx.manager.activeGames, 1);
  assert.equal(hx.server.queue.length, 0);
  const [found] = events(a.socket, 'match:found');
  assert.ok(found, 'có match:found');
  const room = hx.server.rooms.get(found.payload.roomId);
  assert.equal(found.payload.side, room.sideOf(a.playerId));
  const [start] = events(a.socket, 'game:start');
  assert.ok(start, 'có game:start');
  const opp = start.payload.seats?.[found.payload.side === 'red' ? 'black' : 'red']
    ?? botOpponent(hx, room, a.playerId);
  assert.ok(botConfig().names.includes(opp.name));
  assert.equal(opp.guest, true);
  assert.doesNotMatch(JSON.stringify(start.payload), /"bot"|isBot|bot-[0-9a-f]{12}/);
});

test('người thứ hai cùng khoá vào trước botAt → ghép người-người, không có bot', async () => {
  const hx = makeHarness();
  const a = await join(hx, 'player-human-0001');
  hx.timers.t += 5_000;
  const b = await join(hx, 'player-human-0002');
  assert.equal(b.res.matched, true);
  tickAt(hx, a.entry.botAt + 30_000);
  assert.equal(hx.manager.activeGames, 0);
  const room = hx.server.rooms.get(b.res.roomId);
  assert.ok(room.sideOf(a.playerId) && room.sideOf(b.playerId));
});

test('cùng khoá nhưng chưa ghép được (lệch Elo) → không có bot; khác mức thời gian → mỗi người một bot', async () => {
  const hx = makeHarness();
  const a = await join(hx, 'player-elo-00001', { rating: 1200 });
  const b = await join(hx, 'player-elo-00002', { rating: 2600 });
  // Cửa sổ Elo nới 10 điểm/giây: tới botAt (≤ 20 s) cửa sổ ≤ 300 < 1400 nên vẫn chưa ghép được.
  tickAt(hx, Math.max(a.entry.botAt, b.entry.botAt));
  assert.equal(hx.manager.activeGames, 0);
  assert.equal(hx.server.queue.length, 2);
  hx.server.removeFromQueue(a.playerId);
  hx.server.removeFromQueue(b.playerId);

  const c = await join(hx, 'player-tc-000001', { timeControl: TC_5 });
  const d = await join(hx, 'player-tc-000002', { timeControl: TC_10 });
  assert.equal(c.res.matched, false);
  assert.equal(d.res.matched, false);
  tickAt(hx, Math.max(c.entry.botAt, d.entry.botAt));
  assert.equal(hx.manager.activeGames, 2);
  assert.equal(events(c.socket, 'match:found').length, 1);
  assert.equal(events(d.socket, 'match:found').length, 1);
});

test('rời hàng đợi hoặc ngắt kết nối trước botAt → không có bot, không timer treo', async () => {
  const hx = makeHarness();
  const a = await join(hx, 'player-leave-001');
  const b = await join(hx, 'player-leave-002', { timeControl: TC_5 });
  hx.server.leaveQueue(a.playerId); // queue:leave: rời luôn phòng ghép nhanh đang chờ
  hx.server.sockets.delete(b.playerId); // ngắt kết nối (purgeQueue bỏ người không còn socket)
  tickAt(hx, Math.max(a.entry.botAt, b.entry.botAt) + 1);
  assert.equal(hx.manager.activeGames, 0);
  assert.equal(hx.server.rooms.has(a.res.roomId), false, 'phòng của người rời hàng đợi bị xoá');
  // Phòng của người mất mạng còn giữ chỗ trong thời gian chờ nối lại (onDisconnect hẹn detach), nhưng không có bot.
  assert.equal(hx.server.rooms.get(b.res.roomId)?.isFull, false);
  assert.equal(hx.server.queue.length, 0);
  assert.equal(hx.timers.pending, 0);
  assert.equal(hx.engines.length, 0, 'không sinh engine khi không có ván bot');
});

test('đạt BOT_MAX_GAMES → người tiếp theo vẫn chờ; một ván xong thì người đó có bot', async () => {
  const hx = makeHarness({ config: { maxGames: 1 } });
  const a = await join(hx, 'player-max-00001');
  tickAt(hx, a.entry.botAt);
  assert.equal(hx.manager.activeGames, 1);
  const roomA = hx.server.roomOf(a.playerId);

  const b = await join(hx, 'player-max-00002');
  tickAt(hx, b.entry.botAt + 1);
  assert.equal(hx.manager.activeGames, 1);
  assert.equal(hx.server.queue.length, 1, 'người thứ hai vẫn trong hàng đợi');
  assert.equal(events(b.socket, 'match:found').length, 0);

  hx.server.finish(roomA, 'draw', 'agreement'); // ván bot kết thúc → release
  assert.equal(hx.manager.activeGames, 0);
  tickAt(hx, hx.timers.now() + 1);
  assert.equal(hx.manager.activeGames, 1);
  assert.equal(events(b.socket, 'match:found').length, 1);
});

test('ghép nhanh: hai người cùng đang chờ trong phòng riêng → gộp vào phòng của người chờ lâu hơn, không có bot', async () => {
  const hx = makeHarness();
  const a = await join(hx, 'player-merge-001', { rating: 1200 });
  hx.timers.t += 1_000;
  const b = await join(hx, 'player-merge-002', { rating: 1600 }); // chênh 400: chưa ghép ngay
  assert.equal(b.res.matched, false);
  assert.notEqual(a.res.roomId, b.res.roomId);
  tickAt(hx, a.entry.joinedAt + 31_000); // cửa sổ 100 + 10 * 30 = 400
  assert.equal(hx.manager.activeGames, 0);
  assert.equal(hx.server.queue.length, 0);
  const room = hx.server.rooms.get(a.res.roomId);
  assert.ok(room.sideOf(a.playerId) && room.sideOf(b.playerId), 'cả hai ngồi phòng của A');
  assert.equal(hx.server.rooms.has(b.res.roomId), false, 'phòng chờ của B bị bỏ');
  assert.equal(hx.server.roomOf(b.playerId), room);
  assert.deepEqual([...b.socket.rooms], [room.id]);
  for (const p of [a, b]) {
    const [found] = events(p.socket, 'match:found');
    assert.equal(found.payload.roomId, room.id);
  }
});

test('ghép nhanh: đối thủ rời trước khi bắt đầu → người còn lại tiếp tục tìm trong phòng cũ, tới hạn có bot', async () => {
  const hx = makeHarness();
  const a = await join(hx, 'player-stay-0001');
  const b = await join(hx, 'player-left-0001');
  assert.equal(b.res.matched, true);
  assert.equal(b.res.roomId, a.res.roomId);
  hx.server.leaveRoom(b.socket, () => {});
  const entry = hx.server.queue.find((e) => e.playerId === a.playerId);
  assert.ok(entry, 'A được xếp hàng lại');
  assert.equal(entry.roomId, a.res.roomId);
  tickAt(hx, entry.botAt);
  assert.equal(hx.manager.activeGames, 1);
  const room = hx.server.roomOf(a.playerId);
  assert.equal(room.id, a.res.roomId, 'bot vào đúng phòng A đang chờ');
  assert.equal(room.isFull, true);
  assert.equal(botOpponent(hx, room, a.playerId).bot, true);
});

test('Cờ Úp không bao giờ có bot', async () => {
  const hx = makeHarness();
  const j = await join(hx, 'player-jieqi-0002', { variant: 'jieqi' });
  tickAt(hx, hx.timers.now() + 120_000);
  assert.equal(hx.manager.activeGames, 0);
  assert.equal(hx.server.queue.length, 1);
  assert.equal(events(j.socket, 'jieqi:match_found').length, 0);
});

test('bot tắt (bots=null hoặc pool tạm ngừng) → hàng đợi như cũ', async () => {
  const hx = makeHarness();
  hx.server.bots = null;
  const a = await join(hx, 'player-nobot-001');
  assert.equal(a.entry.botAt, undefined);
  tickAt(hx, hx.timers.now() + 120_000);
  assert.equal(hx.server.queue.length, 1);
  assert.equal(hx.server.rooms.size, 1, 'chỉ có phòng ghép nhanh của người đang chờ');
  assert.equal(hx.server.rooms.get(a.res.roomId).isFull, false);
  const b = await join(hx, 'player-nobot-002');
  assert.equal(b.res.matched, true, 'người-người vẫn ghép như cũ');

  // GameServer không có tuỳ chọn bots (mặc định null).
  const plain = new GameServer({ to: () => ({ emit() {} }) }, { log: silentLog() });
  assert.equal(plain.bots, null);
  plain.matchTick();
  plain.dispose();
});

test('bot đã có hạn nhưng bị tạm ngừng (enabled=false) → không tạo bot khi tới hạn', async () => {
  const hx = makeHarness();
  const a = await join(hx, 'player-susp-0001');
  Object.defineProperty(hx.pool, 'suspended', { get: () => true, configurable: true });
  tickAt(hx, a.entry.botAt + 1);
  assert.equal(hx.manager.activeGames, 0);
  assert.equal(hx.server.queue.length, 1);
});

test('dropRoom (người rời phòng đang chờ) dọn bot: activeGames 0, không timer', async () => {
  const hx = makeHarness();
  const a = await join(hx, 'player-drop-0001');
  tickAt(hx, a.entry.botAt);
  const room = hx.server.roomOf(a.playerId);
  assert.ok(hx.manager.pendingTimers > 0, 'bot đã hẹn bấm Sẵn sàng');
  hx.server.leaveRoom(a.socket, () => {});
  assert.equal(hx.server.rooms.has(room.id), false, 'phòng bị xoá vì bot không tính là còn người');
  assert.equal(hx.manager.activeGames, 0);
  assert.equal(hx.manager.pendingTimers, 0);
  assert.equal(hx.timers.pending, 0);
  hx.manager.release(room); // idempotent
});

test('người rời giữa ván bot → finish → bot dọn sạch, phòng bị xoá', async () => {
  const hx = makeHarness();
  const a = await join(hx, 'player-quit-0001');
  tickAt(hx, a.entry.botAt);
  const room = hx.server.roomOf(a.playerId);
  hx.server.markReady(room, room.sideOf(a.playerId));
  await hx.timers.advance(2_500); // bot bấm Sẵn sàng → bắt đầu
  assert.equal(room.status, 'playing');
  await hx.timers.advance(5_000); // nếu bot cầm Đỏ thì đi nước đầu
  hx.server.leaveRoom(a.socket, () => {});
  assert.equal(room.status, 'over');
  assert.equal(room.game.result, room.sideOf(a.playerId) === 'red' ? 'black' : 'red');
  assert.equal(hx.server.rooms.has(room.id), false);
  assert.equal(hx.manager.activeGames, 0);
  assert.equal(hx.timers.pending, 0);
});

test('tắt server (app.close) dọn mọi bot và đóng engine', async () => {
  const timers = new FakeTimers();
  const log = silentLog();
  const engines = [];
  const ctl = { mode: 'ok', score: 0 };
  const pool = new PikafishPool({
    size: 2, now: timers.now, log, createEngine: () => { const e = new ScriptEngine(ctl); engines.push(e); return e; },
  });
  const manager = new BotManager({ config: botConfig(), pool, timers, rng: () => 0.5, now: timers.now, log });
  const app = createApp({
    // graceMs ngắn: client đóng khi còn ở phòng sẽ hẹn timer chờ nối lại THẬT, không được giữ process 60 s.
    store: new MemoryStore(), bots: manager, graceMs: 200, gameServerOptions: { now: timers.now, matchTickMs: 3_600_000 },
  });
  const gs = app.gameServer;
  const clients = [];
  try {
    await new Promise((r) => app.httpServer.listen(0, r));
    const base = `http://127.0.0.1:${app.httpServer.address().port}`;
    const s = await connectWith(base, { playerId: 'khach-bot-test-0001', name: 'Khách Thử' }, clients);

    assert.equal((await emit(s, 'queue:join', {})).matched, false);
    const entry = gs.queue.find((e) => e.playerId === 'khach-bot-test-0001');
    timers.t = entry.botAt;
    gs.matchTick();
    const found = await waitFor(s, 'match:found');
    const room = gs.rooms.get(found.roomId);
    const waitingState = await waitFor(s, 'game:start');
    assert.equal(waitingState.status, 'waiting');
    assert.doesNotMatch(JSON.stringify([found, waitingState]), /"bot"|isBot|bot-[0-9a-f]{12}/);

    // Bot bấm Sẵn sàng sau 0,5–2 s (timer giả), người bấm room:ready → ván bắt đầu.
    await timers.advance(2_500);
    assert.equal((await emit(s, 'room:ready', {})).ok, true);
    for (;;) {
      const st = await waitFor(s, 'game:start');
      if (st.status === 'playing') break;
    }

    // Chơi vài nước: người đi nước hợp lệ đầu tiên, bot đáp bằng engine giả.
    let humanMoves = 0;
    while (humanMoves < 3 && room.status === 'playing') {
      const side = room.sideOf('khach-bot-test-0001'); // startGame có thể đã đổi chỗ
      if (room.game.turn === side) {
        const [m] = room.game.allLegalMoves();
        assert.equal((await emit(s, 'game:move', { from: m.from, to: m.to })).ok, true);
        humanMoves++;
      } else {
        const before = room.game.history.length;
        await timers.advance(5_000);
        assert.ok(room.game.history.length > before, 'bot đã đi');
      }
    }
    assert.ok(room.game.history.length >= 5);

    assert.equal((await emit(s, 'game:resign', {})).ok, true);
    const over = await waitFor(s, 'game:over');
    assert.equal(over.reason, 'resign');
    assert.ok(over.ratings, 'game:over có ratings');
    assert.doesNotMatch(JSON.stringify(over), /"bot"|isBot|bot-[0-9a-f]{12}/);
    assert.equal(manager.activeGames, 0);

    // Một ván bot nữa đang chờ lúc tắt server: close() phải dọn nó.
    assert.equal((await emit(s, 'room:leave', {})).ok, true);
    assert.equal((await emit(s, 'queue:join', {})).matched, false);
    timers.t = gs.queue[0].botAt;
    gs.matchTick();
    await waitFor(s, 'match:found');
    assert.equal(manager.activeGames, 1);
  } finally {
    clients.forEach((c) => c.close());
    await app.close();
  }
  assert.equal(manager.activeGames, 0);
  assert.equal(manager.enabled, false);
  assert.equal(timers.pending, 0);
  assert.ok(engines.length >= 1);
  assert.ok(engines.every((e) => e.disposed >= 1 && !e.alive), 'mọi engine đã đóng');
});
