// Quản lý các bot đang chơi: bộ đếm ván (BOT_MAX_GAMES), chọn tên, tạo Room, chuyển sự kiện phòng cho BotPlayer,
// dọn dẹp. Xem design.md 4.7, 4.8 và requirements R2, R3, R6, R8.
//
// GameServer gọi (Task 6): `enabled`, `pickDeadline(now)`, `canStart()`, `startFor(entry)`, `onRoomChanged(room, kind)`,
// `release(room)`, `dispose()`. BotManager chỉ đọc/ghi các cấu trúc mà matchEntry vẫn dùng (`rooms`, `playerRoom`,
// `sockets`, `queue`) và KHÔNG đăng ký bot vào `sockets`/`playerRoom` (nhờ vậy detach không coi bot là "còn người").

import { randomBytes, randomInt } from 'node:crypto';
import { DEFAULT_RATING, MIN_RATING } from '../elo.js';
import { SIDE, VARIANT } from '../engine.js';
import { AVATAR_COUNT, Room, generateRoomId, seatProfile } from '../room.js';
import { pickLevel } from './bot-level.js';
import { BotPlayer, REAL_TIMERS, randInt } from './bot-player.js';
import { botConfigFromEnv, nameKey } from './config.js';
import { PikafishEngine } from './pikafish-engine.js';
import { PikafishPool } from './pikafish-pool.js';

export const BOT_RATING_JITTER = 50;
export const BOT_MAX_RATING = 3000;
export const BOT_ID_PREFIX = 'bot-';

const NOOP_LOG = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });

/** Sinh playerId nội bộ cho bot: 'bot-' + 12 ký tự hex (không chứa ':', không trùng playerId khách hợp lệ đang có). */
export function generateBotId() {
  return BOT_ID_PREFIX + randomBytes(6).toString('hex');
}

/** Elo hiển thị của bot: Elo người chơi ± jitter, chặn trong [MIN_RATING, 3000]. */
export function botRatingFor(humanRating, rng, jitter = BOT_RATING_JITTER) {
  const base = Number.isFinite(humanRating) ? humanRating : DEFAULT_RATING;
  const r = Math.round(base) + randInt(rng, -jitter, jitter);
  return Math.min(BOT_MAX_RATING, Math.max(MIN_RATING, r));
}

/**
 * Chọn ngẫu nhiên một tên trong `names` mà khoá (nameKey) không nằm trong `usedKeys`. Hết tên → null.
 * Hàm thuần (nhận `rng`).
 */
export function pickName(names, usedKeys, rng) {
  const free = names.filter((n) => !usedKeys.has(nameKey(n)));
  if (free.length === 0) return null;
  return free[Math.floor(rng() * free.length)] ?? free[0];
}

export class BotManager {
  #config; #pool; #server = null; #timers; #rng; #log; #now; #jitter; #createId;
  /** roomId → { bot: BotPlayer, room, name } */
  #active = new Map();
  #disposed = false;

  /**
   * @param {object} o
   * @param {object} o.config   Kết quả botConfigFromEnv (không null).
   * @param {object} o.pool     PikafishPool (hoặc đối tượng có run(fn), suspended, dispose()).
   * @param {object} [o.server] GameServer; có thể gán sau bằng attach(server).
   * @param {object} [o.timers] { setTimeout, clearTimeout } (tiêm đồng hồ giả khi test).
   * @param {Function} [o.rng=Math.random] @param {Function} [o.now=Date.now] @param {object} [o.log]
   * @param {number} [o.ratingJitter=50] @param {Function} [o.createId=generateBotId]
   */
  constructor({
    config, pool, server = null, timers = REAL_TIMERS, rng = Math.random, now = Date.now, log = NOOP_LOG,
    ratingJitter = BOT_RATING_JITTER, createId = generateBotId,
  }) {
    if (!config) throw new TypeError('BotManager: thiếu config');
    if (!pool) throw new TypeError('BotManager: thiếu pool');
    this.#config = config;
    this.#pool = pool;
    this.#server = server;
    this.#timers = timers;
    this.#rng = rng;
    this.#now = now;
    this.#log = log ?? NOOP_LOG;
    this.#jitter = ratingJitter;
    this.#createId = createId;
  }

  /** Gắn GameServer (khi BotManager được tạo trước server). */
  attach(server) {
    this.#server = server;
    return this;
  }

  /** Bot đang bật: có cấu hình, chưa dispose, pool không tạm ngừng vì engine hỏng (R7.3). */
  get enabled() { return !this.#disposed && !this.#pool.suspended; }
  get activeGames() { return this.#active.size; }
  get maxGames() { return this.#config.maxGames; }
  get pool() { return this.#pool; }
  /** Tổng số timer bot đang chờ (để test kiểm không rò rỉ). */
  get pendingTimers() {
    let n = 0;
    for (const { bot } of this.#active.values()) n += bot.pendingTimers;
    return n;
  }

  /** Hạn bot cho một mục chờ: now + ngẫu nhiên trong [joinMinMs, joinMaxMs]. */
  pickDeadline(now = this.#now()) {
    return now + randInt(this.#rng, this.#config.joinMinMs, this.#config.joinMaxMs);
  }

  /** Còn tạo được ván bot mới: đang bật, chưa đạt BOT_MAX_GAMES, còn tên trống. */
  canStart() {
    return this.enabled && this.#active.size < this.#config.maxGames && this.#freeName(new Set()) !== null;
  }

  /** Phòng này có bot không. */
  isBotRoom(room) { return Boolean(room && this.#active.has(room.id)); }

  /**
   * Tạo phòng người + bot cho mục chờ `entry` ({ playerId, variant, timeControl, rating }), giống matchEntry:
   * gỡ entry khỏi hàng đợi, ngồi hai ghế, đăng ký phòng cho NGƯỜI (không cho bot), hẹn bot bấm Sẵn sàng.
   * Trả về room (người gọi tự `announce(room)`), hoặc null nếu không tạo được.
   */
  startFor(entry) {
    const server = this.#server;
    if (!server || !entry || !this.canStart()) return null;
    if ((entry.variant ?? VARIANT.XIANGQI) !== VARIANT.XIANGQI) return null; // Cờ Úp không bao giờ có bot (R1.4)
    const socket = server.sockets.get(entry.playerId);
    if (!socket) return null; // người chơi đã ngắt kết nối
    // Người đang ngồi một mình trong phòng ghép nhanh của mình: bot vào ghế trống của phòng đó.
    // Không có phòng (mục chờ kiểu cũ): tạo phòng mới cho hai bên. Đã ở phòng khác thì từ chối.
    const quickRoom = entry.roomId ? server.ownQuickRoom?.(entry) ?? null : null;
    if (entry.roomId && !quickRoom) return null;
    if (!quickRoom && server.roomOf(entry.playerId)) return null; // đã vào phòng khác

    const human = socket.data;
    const name = this.#freeName(new Set([nameKey(human.name)]));
    if (!name) return null;

    server.removeFromQueue(entry.playerId);

    const level = pickLevel(this.#config.levels, entry.rating);
    const botRating = botRatingFor(entry.rating, this.#rng, this.#jitter);
    let botId = this.#createId();
    while (server.sockets.has(botId) || server.playerRoom.has(botId)) botId = this.#createId();

    let room = quickRoom;
    let botSide;
    if (room) {
      [botSide] = room.freeSides();
      room.resetReady();
    } else {
      room = new Room(generateRoomId((id) => server.rooms.has(id)), entry.timeControl ?? null, {
        variant: VARIANT.XIANGQI,
        randomSide: true,
      });
      const humanSide = this.#rng() < 0.5 ? SIDE.RED : SIDE.BLACK;
      botSide = humanSide === SIDE.RED ? SIDE.BLACK : SIDE.RED;
      room.seat(humanSide, human.playerId, human.name, human.guest, human.userId, entry.rating,
        seatProfile(human, VARIANT.XIANGQI));
    }
    // Bot đóng vai khách nên cũng có avatar mặc định ngẫu nhiên 0..11 như khách thật (không lộ là bot qua avatarIndex null).
    room.seat(botSide, botId, name, true, null, botRating, { avatarIndex: randomInt(AVATAR_COUNT) });
    // Cờ nội bộ: publicSeat/toState/toRecord chỉ chép trường cố định nên cờ này không ra ngoài (R6.1).
    room.seats[botSide].bot = true;

    if (!quickRoom) {
      server.rooms.set(room.id, room);
      server.playerRoom.set(human.playerId, room.id);
      socket.join(room.id);
    }

    const bot = new BotPlayer({
      server, room, playerId: botId, level, pool: this.#pool, timers: this.#timers, rng: this.#rng, log: this.#log,
    });
    this.#active.set(room.id, { bot, room, name });
    bot.scheduleReady();
    this.#log.info?.({
      roomId: room.id, humanRating: entry.rating, botRating, uciElo: level.uciElo, active: this.#active.size,
    }, 'Bot vào ván');
    return room;
  }

  /** Móc từ GameServer: 'started' | 'moved' | 'draw_offered' | 'over'. Phòng không có bot thì bỏ qua. */
  onRoomChanged(room, kind) {
    const rec = room && this.#active.get(room.id);
    if (!rec || rec.room !== room) return;
    switch (kind) {
      case 'started': rec.bot.onStarted(); break;
      case 'moved': rec.bot.onMoved(); break;
      case 'draw_offered': rec.bot.onDrawOffered(); break;
      case 'over': this.release(room); break;
      default: break;
    }
  }

  /** Dọn bot của phòng: huỷ timer, giảm bộ đếm, trả tên. Gọi nhiều lần / phòng không có bot đều không sao. */
  release(room) {
    const rec = room && this.#active.get(room.id);
    if (!rec || rec.room !== room) return false;
    this.#active.delete(room.id);
    rec.bot.dispose();
    this.#log.info?.({ roomId: room.id, active: this.#active.size }, 'Bot rời ván');
    return true;
  }

  /** Tắt server: dọn mọi bot và đóng mọi tiến trình Pikafish (R8.2). Idempotent. */
  dispose() {
    if (!this.#disposed) {
      this.#disposed = true;
      for (const { room } of [...this.#active.values()]) this.release(room);
    }
    return this.#pool.dispose();
  }

  /** Một tên trống: không trùng bot đang chơi và không trùng `extraKeys` (tên người trong ván). */
  #freeName(extraKeys) {
    const used = new Set(extraKeys);
    for (const { name } of this.#active.values()) used.add(nameKey(name));
    return pickName(this.#config.names, used, this.#rng);
  }
}

/**
 * Dựng BotManager từ env (dùng ở index.js, Task 6.2). Cấu hình tắt/sai → null (đã log.warn ở config.js),
 * server vẫn chạy và ghép trận người-người như cũ.
 *
 * Không sinh tiến trình Pikafish nào ở đây (R2.4): pool khởi tạo lười, engine đầu tiên chỉ được tạo khi bot cần
 * nước đi. `createEngine(opts)` tiêm được để test đếm số engine đã tạo (mặc định: PikafishEngine thật).
 */
export function createBotManager({
  env = process.env,
  log = NOOP_LOG,
  createEngine = (o) => new PikafishEngine(o),
  ...opts
} = {}) {
  const config = botConfigFromEnv(env, log);
  if (!config) return null;
  const { path, nnuePath, threads, hashMb } = config.pikafish;
  const pool = new PikafishPool({
    size: config.maxConcurrent,
    createEngine: () => createEngine({ path, nnuePath, threads, hashMb, log }),
    log,
  });
  log.info?.({ maxGames: config.maxGames, maxConcurrent: config.maxConcurrent }, 'Bot Pikafish BẬT');
  return new BotManager({ config, pool, log, ...opts });
}
