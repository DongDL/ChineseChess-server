// Task 7.1 (pikafish-bot): ván bot đi qua recorder/elo.js đúng luật hiện tại, không đổi RATE_VS_GUEST hay elo.js.
// - Tài khoản đấu bot: rateVsGuest TẮT → không tính điểm; BẬT → tính theo computeRatings với điểm hiển thị của bot.
// - Khách đấu bot: server không lưu Elo; game:over.ratings có đủ hai bên (bot guest:true) để client tự tính.
// - Ván bot lưu, nằm trong lịch sử tài khoản (/me/games) và xem lại được (GET /games/:id) như ván khách.
// - Bot không tạo tài khoản, không có dòng bảng xếp hạng.
// Chạy trên MemoryStore; PgStore chỉ chạy khi có TEST_DATABASE_URL (⚠ bộ test XOÁ SẠCH CSDL đó).
// Xem design.md mục 5; requirements R3.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiRoutes } from '../src/api-http.js';
import { DEFAULT_RATING, RATED_MIN_MOVES, computeRatings } from '../src/elo.js';
import { GameRecorder } from '../src/recorder.js';
import { MemoryStore } from '../src/stores/memory.js';
import { PgStore } from '../src/stores/pg.js';
import { cleanupHarnesses, makeHarness } from './helpers/bot-harness.js';

afterEach(cleanupHarnesses);

const PG_URL = process.env.TEST_DATABASE_URL;

const impls = [
  ['MemoryStore', async (opts) => new MemoryStore(opts), null],
  ['PgStore (PostgreSQL thật)', async (opts) => {
    const s = new PgStore({ connectionString: PG_URL, log: { error() {}, warn() {}, info() {}, debug() {} }, ...opts });
    await s.migrate();
    await s._truncateAllForTests();
    return s;
  }, PG_URL ? null : 'bỏ qua: chưa đặt TEST_DATABASE_URL'],
];

/** Gọi thẳng route HTTP /me/*, /games/*, /leaderboard bằng req/res giả (không mở cổng mạng). */
function apiClient(store, usersByToken) {
  const auth = { authenticate: async (token) => (token && usersByToken.get(token)) || null };
  const handle = createApiRoutes(auth, store, { log: { error() {}, warn() {}, info() {}, debug() {} } });
  return async (path, token = null) => {
    const req = { url: path, method: 'GET', headers: token ? { authorization: `Bearer ${token}` } : {} };
    const res = {
      status: 0, body: null,
      writeHead(status) { this.status = status; },
      end(raw) { this.body = JSON.parse(raw); },
    };
    assert.equal(await handle(req, res), true, path);
    return res;
  };
}

/**
 * Một ván người (Đỏ) đấu bot (Đen) dài ít nhất `plies` nước, kết thúc bằng việc bot thua (finish 'resign' – chỉ
 * mô phỏng kết quả, bot thật không bao giờ đầu hàng), chờ recorder ghi xong.
 * Bot đi bằng engine giả ('ok' = nước hợp lệ đầu tiên); người đi nước hợp lệ cuối cùng (tránh lặp thế sớm).
 */
async function playBotGame(store, { rating = DEFAULT_RATING, guest = true, userId = null, name = 'Người Thật',
  rng = () => 0.5, plies = RATED_MIN_MOVES + 2 } = {}) {
  const hx = makeHarness({ rng });
  hx.server.recorder = new GameRecorder(store, { retryDelaysMs: [0], log: hx.log });
  const g = hx.startBotGame({ rating, guest, userId, name, botSide: 'black' });
  assert.ok(g.room, 'phải tạo được ván bot');
  hx.server.announce(g.room);
  hx.server.markReady(g.room, g.humanSide);
  await hx.timers.advance(3000);
  assert.equal(g.room.status, 'playing');
  while (g.room.status === 'playing' && g.room.game.history.length < plies) {
    if (g.room.game.turn === g.humanSide) {
      const all = g.room.game.allLegalMoves();
      const m = all[all.length - 1];
      assert.equal(hx.server.performMove(g.room, g.humanSide, m.from, m.to).ok, true);
    }
    await hx.timers.advance(3000);
  }
  assert.equal(g.room.status, 'playing', 'ván không được kết thúc sớm');
  assert.ok(g.room.game.history.length >= plies);
  const seats = { human: { ...g.room.seats[g.humanSide] }, bot: { ...g.room.seats[g.botSide] } };
  hx.server.finish(g.room, g.botSide === 'black' ? 'red' : 'black', 'resign'); // bot "thua" (người thắng)
  await hx.server.recorder.drain();
  const over = hx.events.find((e) => e.name === 'game:over')?.payload;
  const rated = hx.events.find((e) => e.name === 'game:rating')?.payload;
  assert.ok(over, 'có game:over');
  assert.ok(rated, 'có game:rating sau khi ghi ván');
  assert.equal(hx.log.errors.length, 0, JSON.stringify(hx.log.errors));
  return { hx, g, seats, over, rated, gameId: g.room.gameId, plies: g.room.game.history.length };
}

/** Quét đệ quy: chuỗi `needle` không xuất hiện trong đối tượng (dùng để chắc bot không có tài khoản/dòng xếp hạng). */
const mentions = (obj, needle) => JSON.stringify(obj).includes(needle);

for (const [implName, make, skip] of impls) {
  describe(`ván bot qua recorder/Elo — ${implName}`, { skip: skip ?? false }, () => {
    test('tài khoản đấu bot, rateVsGuest TẮT: lưu ván, không đổi Elo, có trong /me/games, xem lại được', async () => {
      const store = await make({ rateVsGuest: false });
      try {
        const user = await store.createUser({ username: 'acc_off', displayName: 'Tài Khoản Tắt', passwordHash: 'h' });
        const api = apiClient(store, new Map([['tok-off', user]]));
        const r = await playBotGame(store, { guest: false, userId: user.id, name: user.displayName, rating: DEFAULT_RATING });

        assert.deepEqual(
          { rated: r.rated.rated, red: r.rated.red, black: r.rated.black },
          { rated: false, red: null, black: null },
        );
        const after = await store.getRating(user.id, 'xiangqi');
        assert.deepEqual([after.rating, after.ratedGames, after.rank], [DEFAULT_RATING, 0, null]);

        const saved = await store.getGame(r.gameId);
        assert.ok(saved, 'ván được lưu');
        assert.deepEqual(
          [saved.redUserId, saved.blackUserId, saved.redGuest, saved.blackGuest, saved.rated],
          [user.id, null, false, true, false],
        );
        assert.equal(saved.blackName, r.seats.bot.name);
        assert.equal(saved.moveCount, r.plies);

        const list = await api('/me/games', 'tok-off');
        assert.equal(list.status, 200);
        assert.equal(list.body.games.length, 1);
        const s = list.body.games[0];
        assert.deepEqual(
          [s.id, s.mySide, s.outcome, s.rated, s.ratingChange, s.opponentName, s.opponentGuest, s.moveCount],
          [r.gameId, 'red', 'win', false, null, r.seats.bot.name, true, r.plies],
        );

        // Xem lại công khai như ván khách: đủ nước đi, không id tài khoản, không playerId bot.
        const detail = await api(`/games/${r.gameId}`);
        assert.equal(detail.status, 200);
        const game = detail.body.game;
        assert.deepEqual(
          [game.redName, game.blackName, game.redGuest, game.blackGuest, game.rated, game.ratings, game.moves.length],
          [user.displayName, r.seats.bot.name, false, true, false, null, r.plies],
        );
        assert.equal(mentions(detail.body, user.id), false);
        assert.equal(mentions(detail.body, r.seats.bot.playerId), false);

        // Bot không tạo tài khoản, không lên bảng xếp hạng.
        const lb = await api('/leaderboard');
        assert.deepEqual(lb.body.players, []);
        assert.equal(await store.findUserByUsername(r.seats.bot.name), null);
        if (store instanceof MemoryStore) assert.equal(store.users.size, 1);
      } finally {
        await store.close();
      }
    });

    test('tài khoản đấu bot, rateVsGuest BẬT: Elo đổi theo computeRatings với điểm hiển thị của bot', async () => {
      const store = await make({ rateVsGuest: true });
      try {
        const user = await store.createUser({ username: 'acc_on', displayName: 'Tài Khoản Bật', passwordHash: 'h' });
        const api = apiClient(store, new Map([['tok-on', user]]));
        // rng ≈ 1 → bot = người + 50 (1550), để chắc điểm đối thủ dùng là điểm ghế bot chứ không phải 1500 mặc định.
        const r = await playBotGame(store, {
          guest: false, userId: user.id, name: user.displayName, rating: DEFAULT_RATING, rng: () => 0.9999,
        });
        assert.equal(r.seats.bot.rating, DEFAULT_RATING + 50);
        const expected = computeRatings(
          { rating: DEFAULT_RATING, games: 0 }, { rating: r.seats.bot.rating, games: 0 }, 'red',
        );

        assert.equal(r.rated.rated, true);
        assert.deepEqual(r.rated.red, expected.red);
        assert.deepEqual(r.rated.black, expected.black);
        const after = await store.getRating(user.id, 'xiangqi');
        assert.deepEqual([after.rating, after.ratedGames, after.rank], [expected.red.after, 1, 1]);

        const saved = await store.getGame(r.gameId);
        assert.deepEqual(
          [saved.rated, saved.redRatingBefore, saved.redRatingAfter, saved.blackRatingBefore, saved.blackRatingAfter],
          [true, expected.red.before, expected.red.after, expected.black.before, expected.black.after],
        );
        const s = (await api('/me/games', 'tok-on')).body.games[0];
        assert.deepEqual(s.ratingChange, expected.red);

        // Bảng xếp hạng chỉ có tài khoản; điểm "sau" của bot không được lưu ở đâu ngoài bản ghi ván.
        const lb = (await api('/leaderboard')).body.players;
        assert.deepEqual(lb.map((p) => [p.displayName, p.rating, p.ratedGames]), [[user.displayName, expected.red.after, 1]]);
        assert.equal(mentions(lb, r.seats.bot.name), false);
        if (store instanceof MemoryStore) {
          assert.equal(store.users.size, 1);
          assert.deepEqual([...store.ratings.keys()], [`${user.id}:xiangqi`]);
        }
      } finally {
        await store.close();
      }
    });

    test('khách đấu bot: không lưu Elo, game:over.ratings đủ hai bên (bot guest:true), ván vẫn xem lại được', async () => {
      const store = await make({ rateVsGuest: true }); // cờ BẬT cũng không tính: hai khách
      try {
        const r = await playBotGame(store, { guest: true, rating: 1720, name: 'Khách An' });
        assert.deepEqual(r.over.ratings, {
          red: { rating: 1720, guest: true },
          black: { rating: r.seats.bot.rating, guest: true },
        });
        assert.ok(Math.abs(r.seats.bot.rating - 1720) <= 50);
        assert.equal(r.rated.rated, false);

        const saved = await store.getGame(r.gameId);
        assert.deepEqual(
          [saved.redUserId, saved.blackUserId, saved.redGuest, saved.blackGuest, saved.rated, saved.redName],
          [null, null, true, true, false, 'Khách An'],
        );
        const api = apiClient(store, new Map());
        const detail = await api(`/games/${r.gameId}`);
        assert.equal(detail.status, 200);
        assert.equal(detail.body.game.moves.length, r.plies);
        assert.deepEqual((await api('/leaderboard')).body.players, []);
        if (store instanceof MemoryStore) {
          assert.equal(store.users.size, 0, 'không tạo tài khoản nào cho bot hay khách');
          assert.equal(store.ratings.size, 0);
        }
      } finally {
        await store.close();
      }
    });
  });
}
