// Bộ dựng dùng chung cho test bot (bot-player.test.js, bot-manager.test.js): đồng hồ/timer giả, engine giả theo
// kịch bản chạy trong PikafishPool thật, socket giả cho người chơi, GameServer với io giả.
import { GameClock } from '../../src/clock.js';
import { XiangqiGame } from '../../src/engine.js';
import { GameServer } from '../../src/game-server.js';
import { DEFAULT_LEVELS } from '../../src/bot/bot-level.js';
import { BotManager } from '../../src/bot/bot-manager.js';
import { EngineError } from '../../src/bot/pikafish-engine.js';
import { PikafishPool } from '../../src/bot/pikafish-pool.js';
import { moveToUci, uciToMove } from '../../src/bot/uci-notation.js';

export const flush = async (rounds = 10) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
};

/** Timer giả: chỉ chạy khi gọi advance(ms); `now()` là đồng hồ giả dùng chung. */
export class FakeTimers {
  #queue = new Map();
  #seq = 0;
  constructor(start = 1_000_000) {
    this.t = start;
    this.now = () => this.t;
    this.setTimeout = (fn, ms) => {
      const id = ++this.#seq;
      this.#queue.set(id, { id, at: this.t + Math.max(0, ms), fn });
      return id;
    };
    this.clearTimeout = (id) => { this.#queue.delete(id); };
  }

  get pending() { return this.#queue.size; }

  /** Tiến đồng hồ, chạy các timer đến hạn theo thứ tự, xả microtask/setImmediate giữa các timer. */
  async advance(ms) {
    const end = this.t + ms;
    await flush();
    for (;;) {
      let next = null;
      for (const e of this.#queue.values()) {
        if (e.at <= end && (!next || e.at < next.at || (e.at === next.at && e.id < next.id))) next = e;
      }
      if (!next) break;
      this.#queue.delete(next.id);
      this.t = next.at;
      next.fn();
      await flush();
    }
    this.t = end;
    await flush();
  }
}

/** Dựng lại ván từ chuỗi nước UCI. */
export function gameFromUci(moves) {
  const g = new XiangqiGame();
  for (const m of moves) {
    const { from, to } = uciToMove(m);
    if (!g.play(from, to)) throw new Error(`nước không hợp lệ trong lịch sử: ${m}`);
  }
  return g;
}

/**
 * Engine giả cho pool: hành vi theo `ctl.mode`:
 *  'ok'      → nước hợp lệ đầu tiên của thế hiện tại, điểm `ctl.score`, `ctl.mate`
 *  'fixed'   → `ctl.move`
 *  'illegal' → 'a0a9' (đúng định dạng nhưng sai luật)
 *  'error'   → EngineError('engine_died')
 *  'hang'    → không trả lời đến khi unhang()/dispose()
 */
export class ScriptEngine {
  constructor(ctl) {
    this.ctl = ctl;
    this.alive = false;
    this.calls = [];
    this.hangs = [];
    this.disposed = 0;
  }
  async start() { this.alive = true; }
  async dispose() {
    this.disposed++;
    this.alive = false;
    this.unhang('engine_disposed');
  }
  unhang(code = 'engine_timeout') {
    for (const rej of this.hangs.splice(0)) rej(new EngineError(code));
  }
  bestMove({ moves, level, timeoutMs }) {
    this.calls.push({ moves: [...moves], level: { ...level }, timeoutMs });
    const { mode } = this.ctl;
    if (mode === 'hang') return new Promise((_, rej) => this.hangs.push(rej));
    if (mode === 'error') return Promise.reject(new EngineError('engine_died'));
    if (mode === 'illegal') return Promise.resolve({ move: 'a0a9', scoreCp: 0, mate: null });
    if (mode === 'fixed') return Promise.resolve({ move: this.ctl.move, scoreCp: this.ctl.score ?? 0, mate: null });
    const g = gameFromUci(moves);
    const [m] = g.allLegalMoves();
    if (!m) return Promise.reject(new EngineError('engine_no_move'));
    return Promise.resolve({ move: moveToUci(m.from, m.to), scoreCp: this.ctl.score ?? 0, mate: this.ctl.mate ?? null });
  }
}

/** Socket giả của người chơi: ghi lại mọi sự kiện nhận được. */
export function fakeSocket(playerId, { name = 'Người Thật', guest = true, userId = null } = {}) {
  const emitted = [];
  return {
    id: `sock-${playerId}`,
    data: { playerId, name, guest, userId },
    emitted,
    rooms: new Set(),
    emit(event, payload) { emitted.push({ event, payload }); },
    join(id) { this.rooms.add(id); },
    leave(id) { this.rooms.delete(id); },
  };
}

export const silentLog = () => {
  const warns = [];
  const errors = [];
  return {
    warns, errors,
    debug() {}, info() {}, warn(obj, msg) { warns.push({ obj, msg }); }, error(obj, msg) { errors.push({ obj, msg }); },
  };
};

export function botConfig(overrides = {}) {
  return {
    maxGames: 5, joinMinMs: 10000, joinMaxMs: 20000, maxConcurrent: 2,
    names: ['Minh Quân', 'Hoàng Nam', 'Thanh Tùng'], levels: DEFAULT_LEVELS,
    pikafish: { path: 'x', nnuePath: 'y', threads: 1, hashMb: 16 },
    ...overrides,
  };
}

/** GameServer + BotManager + pool (engine giả) + timer giả. */
export function makeHarness({ mode = 'ok', score = 10, config = {}, rng = () => 0.5, poolSize = 2 } = {}) {
  const timers = new FakeTimers();
  const log = silentLog();
  const events = [];
  const io = {
    to: (roomId) => ({ emit: (name, payload) => events.push({ roomId, name, payload, at: timers.now() }) }),
  };
  const server = new GameServer(io, { log, now: timers.now });
  const ctl = { mode, score, mate: null, move: null };
  const engines = [];
  const pool = new PikafishPool({
    size: poolSize,
    now: timers.now,
    log,
    createEngine: () => {
      const e = new ScriptEngine(ctl);
      engines.push(e);
      return e;
    },
  });
  const manager = new BotManager({ config: botConfig(config), pool, server, timers, rng, now: timers.now, log });

  server.bots = manager;

  let n = 0;
  /** Một người vào hàng đợi (giả lập joinQueue) và được ghép với bot ngay. */
  function startBotGame({ rating = 1500, timeControl = null, botSide = null, name, guest = true, userId = null } = {}) {
    n++;
    const playerId = `human-player-${String(n).padStart(4, '0')}`;
    const socket = fakeSocket(playerId, { name: name ?? `Người ${n}`, guest, userId });
    server.sockets.set(playerId, socket);
    const entry = {
      playerId, key: `xiangqi:${timeControl ? 'tc' : 'none'}`, variant: 'xiangqi', timeControl, rating,
      joinedAt: timers.now(),
    };
    server.queue.push(entry);
    const room = manager.startFor(entry);
    if (!room) return { room: null, socket, entry };
    // Room do BotManager tạo dùng đồng hồ thật (performance.now): đổi sang đồng hồ giả bên dưới. Lưu ý flagTimer
    // của server vẫn là setTimeout THẬT, nên mọi ván phải kết thúc (cleanup) để process thoát được.
    room.randomSide = false; // test cần màu cố định (startGame không đổi chỗ)
    if (timeControl) room.clock = new GameClock(timeControl, timers.now);
    let humanSide = room.sideOf(playerId);
    if (botSide && room.seats[botSide].playerId === playerId) {
      room.swapSeats();
      humanSide = room.sideOf(playerId);
    }
    const bSide = humanSide === 'red' ? 'black' : 'red';
    return { room, socket, entry, humanSide, botSide: bSide, botId: room.seats[bSide].playerId };
  }

  const rooms = [];
  const wrappedStart = (opts) => {
    const g = startBotGame(opts);
    if (g.room) rooms.push(g.room);
    return g;
  };
  /** Kết thúc mọi ván còn dở (huỷ flagTimer THẬT của server) và đóng pool. Gọi nhiều lần không sao. */
  const cleanup = () => {
    for (const room of rooms) if (room.status !== 'over') server.finish(room, 'draw', 'agreement');
    server.dispose();
    for (const e of engines) e.unhang('engine_disposed');
    return manager.dispose();
  };
  const hx = { timers, log, events, io, server, ctl, engines, pool, manager, startBotGame: wrappedStart, cleanup };
  openHarnesses.push(hx);
  return hx;
}

/** Mọi harness đã tạo; test gọi cleanupHarnesses() trong afterEach để test lỗi giữa chừng cũng không để lại timer thật. */
export const openHarnesses = [];
export async function cleanupHarnesses() {
  for (const hx of openHarnesses.splice(0)) await hx.cleanup();
}

/** Ván ngẫu nhiên (rng có seed) dài đúng `plies` nước mà chưa kết thúc. */
export function randomOngoingGame(plies, seed = 1) {
  for (let s = seed; s < seed + 500; s++) {
    let x = s >>> 0;
    const rnd = () => {
      x = (x + 0x6d2b79f5) >>> 0;
      let t = x;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const g = new XiangqiGame();
    while (g.history.length < plies && !g.isOver) {
      const all = g.allLegalMoves();
      const m = all[Math.floor(rnd() * all.length)];
      g.play(m.from, m.to);
    }
    if (!g.isOver && g.history.length === plies) return g;
  }
  throw new Error('không tạo được ván ngẫu nhiên');
}
