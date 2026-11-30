// Task 7.2 (pikafish-bot): quét MỌI payload client nhận được trong và sau một ván bot, khẳng định không có dấu hiệu
// bot (R6, R9; design.md mục 7). Chạy một server thật (createApp + Socket.IO + HTTP) với BotManager dùng engine giả
// và đồng hồ/timer giả, một TÀI KHOẢN đấu bot (để có /me/games, game:rating có điểm) và một KHÁN GIẢ khách.
// Các test bot-player/bot-manager/bot-matchmaking/bot-elo đã kiểm từng phần; file này gom lại thành một lần quét.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { AuthService } from '../src/auth.js';
import { BotManager } from '../src/bot/bot-manager.js';
import { PikafishPool } from '../src/bot/pikafish-pool.js';
import { MemoryStore } from '../src/stores/memory.js';
import { FakeTimers, ScriptEngine, botConfig, silentLog } from './helpers/bot-harness.js';
import { connectWith, emit, sleep, waitFor } from './helpers/sockets.js';

const FAST = { N: 1024, r: 8, p: 1 };
const BIG = { max: 100_000, windowMs: 60 * 60_000 };

// Khoá lộ thông tin bot/engine (không phân biệt hoa thường). `level`, `depth`... không phải trường của giao thức.
const BAD_KEY = /^(bot|isbot|bots|botid|botlevel|botside|level|ucielo|movetimems|depth|skill|engine|pikafish|scorecp|mate)$/i;
const BOT_ID_RE = /bot-[0-9a-f]{12}/;
const ENGINE_RE = /pikafish|uci_?elo|movetime/i;
// Bộ khoá công khai của MỌI ghế (người, khách, bot), khớp `PlayerInfo.fromJson` của client.
const PUBLIC_SEAT_KEYS = ['avatarIndex', 'avatarUrl', 'connected', 'guest', 'name', 'rating'];

/** Quét đệ quy một payload; trả danh sách vi phạm (đường dẫn + lý do). */
function leaks(value, botId, path = '$') {
  const out = [];
  if (typeof value === 'string') {
    if (value === botId || value.includes(botId)) out.push(`${path}: chứa playerId bot`);
    if (BOT_ID_RE.test(value)) out.push(`${path}: dạng playerId bot (${value})`);
    if (ENGINE_RE.test(value)) out.push(`${path}: nhắc engine (${value})`);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => out.push(...leaks(v, botId, `${path}[${i}]`)));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (BAD_KEY.test(k)) out.push(`${path}.${k}: khoá cấm`);
      if (k === botId || BOT_ID_RE.test(k)) out.push(`${path}.${k}: khoá là playerId bot`);
      out.push(...leaks(v, botId, `${path}.${k}`));
    }
  }
  return out;
}

/** Ghi lại mọi sự kiện một socket nhận (song song với log/waiters của helpers/sockets.js). */
const record = (s, sink, who) => s.onAny((ev, ...args) => sink.push({ who, ev, payload: args[0] }));

test('ván bot: không payload socket/HTTP nào lộ bot; ghế bot giống ghế khách thường', async () => {
  const timers = new FakeTimers();
  const log = silentLog();
  const engines = [];
  const pool = new PikafishPool({
    size: 2, now: timers.now, log,
    createEngine: () => { const e = new ScriptEngine({ mode: 'ok', score: 500 }); engines.push(e); return e; },
  });
  const manager = new BotManager({ config: botConfig(), pool, timers, rng: () => 0.5, now: timers.now, log });
  // rateVsGuest BẬT để game:rating có điểm thật của cả hai bên (payload "nặng" nhất).
  const store = new MemoryStore({ rateVsGuest: true });
  const authService = new AuthService({
    store, scryptParams: FAST, log: { error() {} }, jwtSecret: 'khoa-jwt-test-bot-leak',
    limits: { registerPerIp: BIG, loginPerIp: BIG },
  });
  const app = createApp({
    store, authService, bots: manager, graceMs: 5_000,
    gameServerOptions: { now: timers.now, matchTickMs: 3_600_000 },
  });
  const gs = app.gameServer;
  const clients = [];
  const seen = []; // { who, ev, payload }
  try {
    await new Promise((r) => app.httpServer.listen(0, r));
    const base = `http://127.0.0.1:${app.httpServer.address().port}`;
    const http = async (path, token) => {
      const res = await fetch(`${base}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
      const body = await res.json();
      seen.push({ who: 'http', ev: `GET ${path}`, payload: body });
      return { status: res.status, body };
    };

    const reg = await fetch(`${base}/auth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'nguoi_dau_bot', password: 'matkhau123' }),
    });
    assert.equal(reg.status, 200);
    const { token, user } = await reg.json();
    const humanId = `u:${user.id}`;

    let s = await connectWith(base, { token }, clients);
    record(s, seen, 'human');

    // --- Ghép trận: chờ một mình tới botAt → match:found + game:start (waiting).
    const queued = await emit(s, 'queue:join', {});
    assert.equal(queued.matched, false);
    assert.equal(queued.state.status, 'waiting', 'chưa có ai: tự mở phòng ghép nhanh và chờ trong đó');
    const entry = gs.queue.find((e) => e.playerId === humanId);
    assert.ok(entry?.botAt, 'có hạn bot');
    timers.t = entry.botAt;
    gs.matchTick();
    const found = await waitFor(s, 'match:found');
    const room = gs.rooms.get(found.roomId);
    const botSide = room.sideOf(humanId) === 'red' ? 'black' : 'red';
    const botId = room.seats[botSide].playerId;
    assert.match(botId, /^bot-[0-9a-f]{12}$/);
    assert.equal((await waitFor(s, 'game:start')).status, 'waiting');

    // --- Khán giả khách vào xem (phản hồi room:spectate + spectate:state về sau).
    const watcher = await connectWith(base, { playerId: 'khan-gia-khach-0001', name: 'Khán Giả' }, clients);
    record(watcher, seen, 'spectator');
    const spec = await emit(watcher, 'room:spectate', { roomId: room.id });
    assert.equal(spec.ok, true);
    seen.push({ who: 'spectator', ev: 'ack room:spectate', payload: spec });

    // --- Sẵn sàng → playing.
    await timers.advance(2_500); // bot bấm Sẵn sàng
    const readyAck = await emit(s, 'room:ready', {});
    assert.equal(readyAck.ok, true);
    seen.push({ who: 'human', ev: 'ack room:ready', payload: readyAck });
    for (;;) if ((await waitFor(s, 'game:start')).status === 'playing') break;
    await waitFor(watcher, 'spectate:state');

    const humanSide = () => room.sideOf(humanId); // startGame có thể đổi chỗ
    const playUntil = async (plies) => {
      while (room.status === 'playing' && room.game.history.length < plies) {
        if (room.game.turn === humanSide()) {
          const all = room.game.allLegalMoves();
          const m = all[all.length - 1];
          const ack = await emit(s, 'game:move', { from: m.from, to: m.to });
          assert.equal(ack.ok, true);
          seen.push({ who: 'human', ev: 'ack game:move', payload: ack });
        } else {
          const before = room.game.history.length;
          await timers.advance(5_000);
          assert.ok(room.game.history.length > before, 'bot đã đi');
        }
      }
      await sleep(30); // để các game:move cuối tới client
    };
    await playUntil(4);
    if (room.game.turn !== humanSide()) await playUntil(5); // xin hoà ở lượt người: nước của bot sẽ xoá lời đề nghị

    // --- Xin hoà khi ván còn ngắn → bot từ chối (game:draw:offered + game:draw:declined).
    const offer = await emit(s, 'game:draw:offer', {});
    assert.equal(offer.ok, true);
    await timers.advance(4_000);
    const declined = await waitFor(s, 'game:draw:declined');
    assert.equal(declined.by, botSide);
    assert.equal(room.status, 'playing');

    // --- Mất kết nối giữa ván rồi nối lại → session:resume (+ opponent:status cho khán giả).
    s.close();
    await sleep(50);
    s = await connectWith(base, { token }, clients);
    record(s, seen, 'human');
    const resumed = await waitFor(s, 'session:resume');
    seen.push({ who: 'human', ev: 'session:resume', payload: resumed });
    assert.equal(resumed.status, 'playing');
    const sync = await emit(s, 'game:sync', {});
    seen.push({ who: 'human', ev: 'ack game:sync', payload: sync });

    // --- Chơi tiếp đủ số nước tính điểm rồi đầu hàng → game:over + game:rating.
    await playUntil(10);
    assert.equal(room.status, 'playing');
    assert.equal((await emit(s, 'game:resign', {})).ok, true);
    const over = await waitFor(s, 'game:over');
    assert.equal(over.ratings[botSide].guest, true);
    const rating = await waitFor(s, 'game:rating');
    assert.equal(rating.rated, true);
    await sleep(30);

    // --- HTTP: xem lại ván, lịch sử tài khoản, bảng xếp hạng.
    assert.equal((await http(`/games/${room.gameId}`)).status, 200);
    const mine = await http('/me/games', token);
    assert.equal(mine.body.games.length, 1);
    assert.equal(mine.body.games[0].opponentGuest, true);
    const lb = await http('/leaderboard');
    assert.deepEqual(lb.body.players.map((p) => p.displayName), [user.displayName]);
    await http('/health');

    // --- Đủ loại sự kiện đã được quét.
    const kinds = new Set(seen.map((e) => e.ev));
    for (const ev of ['match:found', 'game:start', 'game:move', 'game:draw:offered', 'game:draw:declined',
      'game:over', 'game:rating', 'session:resume', 'spectate:state', 'opponent:status']) {
      assert.ok(kinds.has(ev), `đã nhận ${ev}`);
    }
    assert.ok(seen.some((e) => e.who === 'spectator' && e.ev === 'game:move'), 'khán giả thấy nước đi');

    // --- Quét toàn bộ (tự kiểm bộ quét trước: phải bắt được dấu hiệu bot giả lập).
    assert.equal(leaks({ a: [{ isBot: true }], b: botId, c: 'Pikafish', uciElo: 1 }, botId).length, 5);
    const problems = seen.flatMap((e) => leaks(e.payload, botId, `${e.who}:${e.ev}`));
    assert.deepEqual(problems, []);

    // --- Ghế bot trông như ghế khách thường.
    const st = room.toState(null);
    const botPub = st.players[botSide];
    const humanPub = st.players[humanSide()];
    assert.deepEqual(Object.keys(botPub).sort(), PUBLIC_SEAT_KEYS);
    assert.deepEqual(Object.keys(botPub).sort(), Object.keys(humanPub).sort());
    // Bot đóng vai khách: có avatar mặc định hợp lệ như khách thật, không có ảnh tài khoản.
    assert.ok(Number.isInteger(botPub.avatarIndex) && botPub.avatarIndex >= 0 && botPub.avatarIndex <= 11);
    assert.equal(botPub.avatarUrl, null);
    assert.equal(botPub.guest, true);
    assert.equal(botPub.connected, true);
    assert.ok(botConfig().names.includes(botPub.name));
    // Bên trong server: ngoài cờ nội bộ `bot`, ghế bot có đúng các trường của ghế người do Room.seat tạo.
    const internalKeys = (seat) => Object.keys(seat).filter((k) => k !== 'bot').sort();
    assert.deepEqual(internalKeys(room.seats[botSide]), internalKeys(room.seats[humanSide()]));
    assert.equal(room.seats[botSide].userId, null);
    const rec = room.toRecord();
    assert.deepEqual(Object.keys(rec[botSide]).sort(), Object.keys(rec[humanSide()]).sort());
    assert.deepEqual([rec[botSide].userId, rec[botSide].guest], [null, true]);
    // Bản ghi ván xem lại: cùng tập trường cho hai bên như ván khách.
    const game = seen.find((e) => e.ev === `GET /games/${room.gameId}`).payload.game;
    assert.equal(game[`${botSide}Guest`], true);
    assert.equal(game[`${botSide}Name`], botPub.name);
  } finally {
    clients.forEach((c) => c.close());
    await app.close();
    await store.close();
  }
  assert.equal(manager.activeGames, 0);
  assert.equal(timers.pending, 0);
  assert.ok(engines.every((e) => !e.alive), 'mọi engine đã đóng');
});
