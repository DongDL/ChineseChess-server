// Test BotPlayer (src/bot/bot-player.js) qua đường đi thật của GameServer (markReady/performMove/respondDraw),
// với engine giả trong PikafishPool, đồng hồ và timer giả. Xem design.md 4.5, 4.6; requirements R5, R8.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { GameClock } from '../src/clock.js';
import { XiangqiGame, boardFrom } from '../src/engine.js';
import {
  DRAW_MAX_ABS_CP, DRAW_MIN_PLIES, MIN_MOVETIME_MS, humanDelay, remainingFor, shouldAcceptDraw, thinkBudget, watchdogMs,
} from '../src/bot/bot-player.js';
import { cleanupHarnesses, flush, makeHarness, randomOngoingGame } from './helpers/bot-harness.js';

// Test lỗi giữa chừng vẫn phải kết thúc ván (huỷ flagTimer thật) để process thoát.
afterEach(cleanupHarnesses);

const H2E2 = { from: { col: 7, row: 7 }, to: { col: 4, row: 7 } };
const moveEvents = (events) => events.filter((e) => e.name === 'game:move');

/** Dựng ván bot, người bấm Sẵn sàng, chờ bot sẵn sàng → ván bắt đầu. Trả về harness + thông tin ván. */
async function startedBotGame(opts = {}) {
  const { timeControl = null, botSide = 'red', ...h } = opts;
  const hx = makeHarness(h);
  const g = hx.startBotGame({ botSide, timeControl, rating: opts.rating ?? 1500 });
  hx.server.markReady(g.room, g.humanSide);
  await hx.timers.advance(2000); // bot sẵn sàng trong 0,5–2 s
  assert.equal(g.room.status, 'playing');
  return { ...hx, ...g };
}

function cleanup(hx) {
  if (hx.room.status !== 'over') hx.server.finish(hx.room, hx.humanSide, 'resign');
  hx.server.dispose();
}

test('hàm thuần: ngân sách nghĩ, độ trễ, watchdog, thời gian còn lại', () => {
  const level = { movetimeMs: 650 };
  assert.equal(thinkBudget(level, Infinity), 650);
  assert.equal(thinkBudget(level, 600_000), 650);
  assert.equal(thinkBudget(level, 4000), 200);
  assert.equal(thinkBudget(level, 1999), MIN_MOVETIME_MS);
  for (let i = 0; i < 20; i++) {
    const d = humanDelay(() => i / 20, Infinity);
    assert.ok(d >= 400 && d <= 2500);
  }
  assert.equal(humanDelay(() => 0.99, 1500), 150);
  assert.equal(watchdogMs(150, Infinity), 3150);
  assert.equal(watchdogMs(50, 1500), 750);
  const room = { clock: new GameClock({ baseMs: 60000, incrementMs: 0, perMoveMs: 20000 }, () => 0) };
  assert.equal(remainingFor(room, 'red'), 20000); // đồng hồ chưa chạy: giờ mỗi nước còn nguyên
  assert.equal(remainingFor({ clock: null }, 'red'), Infinity);
});

test('quy tắc hoà: ván ngắn / điểm lớn / mate / chưa có điểm → từ chối', () => {
  assert.equal(shouldAcceptDraw(DRAW_MIN_PLIES, { scoreCp: 0, mate: null }), true);
  assert.equal(shouldAcceptDraw(DRAW_MIN_PLIES, { scoreCp: -DRAW_MAX_ABS_CP, mate: null }), true);
  assert.equal(shouldAcceptDraw(DRAW_MIN_PLIES - 1, { scoreCp: 0, mate: null }), false);
  assert.equal(shouldAcceptDraw(120, { scoreCp: DRAW_MAX_ABS_CP + 1, mate: null }), false);
  assert.equal(shouldAcceptDraw(120, { scoreCp: null, mate: 3 }), false);
  assert.equal(shouldAcceptDraw(120, null), false);
});

test('bot Đỏ đi nước đầu sau độ trễ 400–2500 ms, đúng nước của engine', async () => {
  const hx = makeHarness();
  const g = hx.startBotGame({ botSide: 'red' });
  hx.server.markReady(g.room, g.humanSide);
  await hx.timers.advance(1250); // rng=0.5 → bot sẵn sàng sau 500 + 750 ms
  assert.equal(g.room.status, 'playing');
  await hx.timers.advance(399);
  assert.equal(g.room.game.history.length, 0, 'không đi trước 400 ms');
  await hx.timers.advance(2101);
  assert.equal(g.room.game.history.length, 1);
  assert.equal(g.room.game.history[0].piece.side, 'red');
  const [call] = hx.engines[0].calls;
  assert.deepEqual(call.moves, []);
  assert.equal(call.level.uciElo, 1280); // Elo 1500 → mức 1
  assert.equal(moveEvents(hx.events).length, 1);
  cleanup({ ...hx, ...g });
});

test('bot Đen đáp lại sau nước của người', async () => {
  const hx = await startedBotGame({ botSide: 'black' });
  await hx.timers.advance(5000);
  assert.equal(hx.room.game.history.length, 0, 'bot Đen không đi trước');
  assert.deepEqual(hx.server.performMove(hx.room, hx.humanSide, H2E2.from, H2E2.to), { ok: true });
  await hx.timers.advance(399);
  assert.equal(hx.room.game.history.length, 1);
  await hx.timers.advance(2200);
  assert.equal(hx.room.game.history.length, 2);
  assert.equal(hx.room.game.history[1].piece.side, 'black');
  assert.deepEqual(hx.engines[0].calls.at(-1).moves, ['h2e2']);
  cleanup(hx);
});

for (const mode of ['illegal', 'error']) {
  test(`engine ${mode} → bot vẫn đi một nước hợp lệ ngẫu nhiên và log cảnh báo`, async () => {
    const hx = await startedBotGame({ botSide: 'red', mode });
    await hx.timers.advance(3000);
    assert.equal(hx.room.game.history.length, 1);
    assert.equal(hx.room.status, 'playing');
    assert.ok(hx.log.warns.some((w) => /ngẫu nhiên/.test(w.msg)));
    assert.equal(hx.log.errors.length, 0);
    // Ván tiếp tục: người đi, bot lại đáp.
    const [m] = hx.room.game.allLegalMoves();
    hx.server.performMove(hx.room, hx.humanSide, m.from, m.to);
    await hx.timers.advance(3000);
    assert.equal(hx.room.game.history.length, 3);
    cleanup(hx);
  });
}

test('engine treo → watchdog đi nước dự phòng, ván không treo; engine trả về pool sau đó', async () => {
  const hx = await startedBotGame({ botSide: 'red', mode: 'hang' });
  // Bot bắt đầu nghĩ lúc ván bắt đầu (750 ms trước khi startedBotGame trả về); watchdog = movetime 150 + 3000.
  await hx.timers.advance(3150 - 750 - 1);
  assert.equal(hx.room.game.history.length, 0);
  await hx.timers.advance(2);
  assert.equal(hx.room.game.history.length, 1);
  assert.equal(hx.pool.stats.busy, 1);
  hx.engines[0].unhang(); // engine hết hạn cứng → lỗi → pool lấy lại
  await hx.timers.advance(0);
  assert.equal(hx.pool.stats.busy, 0);
  cleanup(hx);
});

test('còn ít giờ → bot nghĩ 50 ms và đi nhanh, không hết giờ', async () => {
  const tc = { baseMs: 60000, incrementMs: 0, perMoveMs: 0 };
  const hx = await startedBotGame({ botSide: 'black', timeControl: tc });
  hx.server.performMove(hx.room, hx.humanSide, H2E2.from, H2E2.to);
  // performMove đã gọi bot nghĩ với giờ đầy đủ; đặt lại giờ còn ít rồi cho nghĩ lại ở nước sau.
  await hx.timers.advance(3000);
  assert.equal(hx.room.game.history.length, 2);
  hx.room.clock.remaining.black = 1500;
  const [m] = hx.room.game.allLegalMoves();
  hx.server.performMove(hx.room, hx.humanSide, m.from, m.to);
  await flush();
  assert.equal(hx.engines[0].calls.at(-1).level.movetimeMs, MIN_MOVETIME_MS);
  await hx.timers.advance(151); // độ trễ ≤ 10% của 1500
  assert.equal(hx.room.game.history.length, 4);
  assert.equal(hx.room.status, 'playing');
  assert.ok(hx.room.clock.remaining.black > 1300);
  cleanup(hx);
});

test('còn ít giờ + engine treo → watchdog đi trước khi hết giờ', async () => {
  const tc = { baseMs: 60000, incrementMs: 0, perMoveMs: 0 };
  const hx = await startedBotGame({ botSide: 'black', timeControl: tc, mode: 'hang' });
  hx.room.clock.remaining.black = 1500;
  hx.server.performMove(hx.room, hx.humanSide, H2E2.from, H2E2.to);
  await hx.timers.advance(749);
  assert.equal(hx.room.game.history.length, 1);
  await hx.timers.advance(2);
  assert.equal(hx.room.game.history.length, 2); // đi ở 750 ms = 50% giờ còn lại
  assert.equal(hx.room.status, 'playing');
  assert.ok(hx.room.clock.remaining.black > 0);
  hx.engines[0].unhang();
  cleanup(hx);
});

test('xin hoà ở ván ngắn → bot từ chối sau 1–3 s', async () => {
  const hx = await startedBotGame({ botSide: 'red' });
  await hx.timers.advance(3000);
  assert.equal(hx.room.game.history.length, 1);
  hx.server.offerDraw(hx.room, hx.humanSide);
  await hx.timers.advance(999);
  assert.equal(hx.room.drawOfferFrom, hx.humanSide);
  await hx.timers.advance(2001);
  assert.ok(hx.events.some((e) => e.name === 'game:draw:declined' && e.payload.by === hx.botSide));
  assert.equal(hx.room.status, 'playing');
  cleanup(hx);
});

for (const [score, accept] of [[10, true], [200, false]]) {
  test(`xin hoà sau ≥ 80 ply với scoreCp=${score} → ${accept ? 'đồng ý' : 'từ chối'}`, async () => {
    const hx = await startedBotGame({ botSide: 'black', score });
    hx.room.game = randomOngoingGame(DRAW_MIN_PLIES - 1); // 79 ply, đến lượt Đen (bot)
    hx.manager.onRoomChanged(hx.room, 'moved');
    await hx.timers.advance(3000);
    assert.equal(hx.room.game.history.length, DRAW_MIN_PLIES);
    hx.server.offerDraw(hx.room, hx.humanSide);
    await hx.timers.advance(3000);
    if (accept) {
      assert.equal(hx.room.status, 'over');
      assert.equal(hx.room.game.result, 'draw');
      assert.equal(hx.room.game.endReason, 'agreement');
      assert.equal(hx.manager.activeGames, 0);
    } else {
      assert.equal(hx.room.status, 'playing');
      assert.ok(hx.events.some((e) => e.name === 'game:draw:declined'));
    }
    cleanup(hx);
  });
}

/** Kiểm dọn dẹp sau khi ván kết thúc. */
async function assertReleased(hx) {
  await hx.timers.advance(5000);
  assert.equal(hx.manager.activeGames, 0);
  assert.equal(hx.manager.pendingTimers, 0);
  assert.equal(hx.timers.pending, 0, 'không còn timer bot nào');
  assert.equal(hx.pool.stats.busy, 0, 'engine đã trả về pool');
  assert.equal(hx.manager.isBotRoom(hx.room), false);
}

test('bot chiếu bí → ván kết thúc, bot được dọn', async () => {
  const h = makeHarness({ mode: 'fixed' });
  h.ctl.move = 'i4i9';
  const hx = { ...h, ...h.startBotGame({ botSide: 'red' }) };
  hx.server.markReady(hx.room, hx.humanSide);
  await hx.timers.advance(1250); // ván bắt đầu, bot đang chờ độ trễ giả
  assert.equal(hx.room.status, 'playing');
  // Thế chiếu bí 1 nước: Xe i4 → i9 (Tướng Đen ở e9 bị Xe a8 khoá hàng 8).
  hx.room.game = new XiangqiGame({
    board: boardFrom([[4, 0, 'black', 'general'], [0, 1, 'red', 'chariot', 0], [8, 5, 'red', 'chariot', 1], [3, 9, 'red', 'general']]),
  });
  await hx.timers.advance(3000);
  assert.equal(hx.room.status, 'over');
  assert.equal(hx.room.game.endReason, 'checkmate');
  assert.equal(hx.room.game.result, 'red');
  await assertReleased(hx);
  assert.equal(hx.manager.canStart(), true, 'tên được trả lại');
  hx.server.dispose();
});

test('người hết giờ → ván kết thúc, bot được dọn', async () => {
  const tc = { baseMs: 60000, incrementMs: 0, perMoveMs: 0 };
  const hx = await startedBotGame({ botSide: 'black', timeControl: tc });
  hx.server.performMove(hx.room, hx.humanSide, H2E2.from, H2E2.to);
  await hx.timers.advance(3000);
  assert.equal(hx.room.clock.running, hx.humanSide);
  hx.room.clock.remaining[hx.humanSide] = 0;
  clearTimeout(hx.room.flagTimer); // giả lập flagTimer (thật) của server đến hạn
  hx.server.onFlag(hx.room);
  assert.equal(hx.room.game.endReason, 'timeout');
  assert.equal(hx.room.game.result, hx.botSide);
  await assertReleased(hx);
  hx.server.dispose();
});

test('người đầu hàng/rời phòng khi bot đang nghĩ → dọn bot, phòng bị xoá (bot không tính là còn người)', async () => {
  const hx = await startedBotGame({ botSide: 'red', mode: 'hang' });
  await hx.timers.advance(100);
  assert.equal(hx.pool.stats.busy, 1);
  hx.server.leaveRoom(hx.socket, () => {});
  assert.equal(hx.room.game.endReason, 'resign');
  assert.equal(hx.server.rooms.has(hx.room.id), false);
  hx.engines[0].unhang();
  await assertReleased(hx);
  assert.equal(hx.room.game.history.length, 0, 'bot không đi sau khi ván kết thúc');
  hx.server.dispose();
});
