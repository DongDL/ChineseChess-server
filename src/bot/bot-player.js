// Một bot ngồi MỘT ghế trong MỘT phòng. Xem design.md 4.5 (chu trình nghĩ) và 4.6 (quy tắc hoà).
//
// - Bot không có socket: mọi hành động đi qua đúng các hàm dùng chung của GameServer (markReady, performMove,
//   respondDraw), nên server vẫn là trọng tài (kiểm luật, đồng hồ, phát sự kiện, kết thúc ván).
// - Phe của bot đọc lại từ `room.sideOf(playerId)` mỗi lần cần, vì startGame có thể đổi chỗ (swapSeats).
// - Mọi timer đi qua `timers` (tiêm được để test bằng đồng hồ giả) và đều bị huỷ trong dispose().
// - Mọi nước Pikafish trả về đều được kiểm lại bằng XiangqiGame; lỗi/quá hạn/không hợp lệ → nước ngẫu nhiên hợp lệ.
// - Bot không bao giờ chat, xin hoà hay đầu hàng. Hết giờ (nếu có) do scheduleFlag của server xử lý.

import { opposite } from '../engine.js';
import { movesToUci, uciToMove } from './uci-notation.js';

// Ngưỡng hoà (design.md 4.6): ván đủ dài VÀ điểm phân tích gần nhất gần 0 (thang PawnValueNormalized, 100 ≈ một Tốt).
export const DRAW_MIN_PLIES = 80;
export const DRAW_MAX_ABS_CP = 30;

// Ngân sách nghĩ (design.md 4.5).
export const MIN_MOVETIME_MS = 50;       // thời gian nghĩ tối thiểu của engine
export const LOW_TIME_MS = 2000;         // còn dưới mức này thì đi nhanh nhất
export const THINK_TIME_FRACTION = 0.05; // engine dùng tối đa 5% thời gian còn lại
export const DELAY_TIME_FRACTION = 0.1;  // độ trễ giả tối đa 10% thời gian còn lại
export const WATCHDOG_TIME_FRACTION = 0.5; // quá 50% thời gian còn lại mà engine chưa trả lời → đi nước dự phòng
export const ENGINE_GRACE_MS = 3000;     // hạn cứng của engine = movetime + 3 s
export const HUMAN_DELAY_MS = Object.freeze([400, 2500]);
export const READY_DELAY_MS = Object.freeze([500, 2000]);
export const DRAW_REPLY_DELAY_MS = Object.freeze([1000, 3000]);

const NOOP_LOG = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });

/** Timer thật (mặc định). Test truyền đồng hồ giả cùng giao diện. */
export const REAL_TIMERS = Object.freeze({
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h),
});

/** Số nguyên ngẫu nhiên trong [min, max] (gồm cả hai đầu), `rng` trả số trong [0, 1). */
export function randInt(rng, min, max) {
  if (max <= min) return min;
  return min + Math.floor(rng() * (max - min + 1));
}

/**
 * Thời gian còn lại (ms) cho nước hiện tại của `side`: tổng giờ, và cả giờ mỗi nước nếu phòng giới hạn mỗi nước.
 * Không có đồng hồ → Infinity.
 */
export function remainingFor(room, side) {
  if (!room.clock) return Infinity;
  const s = room.clock.snapshot();
  let ms = s.remainingMs[side];
  if (s.perMoveMs > 0) {
    // Đồng hồ chưa chạy cho bên này (ví dụ nước đầu của Đỏ): giờ mỗi nước còn nguyên.
    const perMove = s.running === side ? s.moveRemainingMs : s.perMoveMs;
    ms = Math.min(ms, perMove);
  }
  return Math.max(0, ms);
}

/** Thời gian nghĩ cho engine: min(movetime của mức, max(50, 5% giờ còn lại)); còn dưới 2 s thì 50 ms. */
export function thinkBudget(level, remainingMs) {
  if (!Number.isFinite(remainingMs)) return level.movetimeMs;
  if (remainingMs < LOW_TIME_MS) return Math.min(level.movetimeMs, MIN_MOVETIME_MS);
  return Math.min(level.movetimeMs, Math.max(MIN_MOVETIME_MS, Math.floor(remainingMs * THINK_TIME_FRACTION)));
}

/** Độ trễ giả sau khi có nước: ngẫu nhiên 400–2500 ms, bị chặn bởi 10% giờ còn lại. */
export function humanDelay(rng, remainingMs) {
  const d = randInt(rng, HUMAN_DELAY_MS[0], HUMAN_DELAY_MS[1]);
  return Number.isFinite(remainingMs) ? Math.min(d, Math.floor(remainingMs * DELAY_TIME_FRACTION)) : d;
}

/** Sau bao lâu mà engine chưa trả lời thì bỏ qua engine, đi nước ngẫu nhiên hợp lệ (để không bao giờ hết giờ). */
export function watchdogMs(budgetMs, remainingMs) {
  const hard = budgetMs + ENGINE_GRACE_MS;
  if (!Number.isFinite(remainingMs)) return hard;
  return Math.max(1, Math.min(hard, Math.floor(remainingMs * WATCHDOG_TIME_FRACTION)));
}

/**
 * Quy tắc hoà (design.md 4.6): chấp nhận khi ván đã ≥ 80 ply VÀ lần phân tích gần nhất có |scoreCp| ≤ 30.
 * Chưa có điểm, hoặc engine báo chiếu hết (mate) → từ chối.
 */
export function shouldAcceptDraw(plies, lastScore) {
  if (!(plies >= DRAW_MIN_PLIES)) return false;
  if (!lastScore || (lastScore.mate !== null && lastScore.mate !== undefined)) return false;
  const cp = lastScore.scoreCp;
  return typeof cp === 'number' && Number.isFinite(cp) && Math.abs(cp) <= DRAW_MAX_ABS_CP;
}

export class BotPlayer {
  #server; #pool; #timers; #rng; #log;
  #handles = new Set();
  #thinking = false;
  #seq = 0;          // mỗi lượt nghĩ một số; kết quả của lượt cũ bị bỏ qua
  #drawTimer = null;
  #lastScore = null; // { scoreCp, mate } của lần engine trả lời gần nhất
  #disposed = false;

  /**
   * @param {object} o
   * @param {object} o.server   GameServer (markReady, performMove, respondDraw).
   * @param {object} o.room     Room mà bot đang ngồi.
   * @param {string} o.playerId playerId nội bộ của bot ('bot-...').
   * @param {object} o.level    Mức bot { uciElo, movetimeMs, depth } (chọn theo Elo người chơi).
   * @param {object} o.pool     PikafishPool (hoặc đối tượng có run(fn)).
   * @param {object} [o.timers] { setTimeout(fn, ms), clearTimeout(h) }.
   * @param {Function} [o.rng=Math.random] @param {object} [o.log]
   */
  constructor({ server, room, playerId, level, pool, timers = REAL_TIMERS, rng = Math.random, log = NOOP_LOG }) {
    this.#server = server;
    this.room = room;
    this.playerId = playerId;
    this.level = level;
    this.#pool = pool;
    this.#timers = timers;
    this.#rng = rng;
    this.#log = log ?? NOOP_LOG;
  }

  /** Phe hiện tại của bot (có thể đổi khi ván bắt đầu vì chọn màu ngẫu nhiên). */
  get side() { return this.room.sideOf(this.playerId); }
  get disposed() { return this.#disposed; }
  /** Số timer đang chờ (để test kiểm không rò rỉ). */
  get pendingTimers() { return this.#handles.size; }
  get thinking() { return this.#thinking; }
  get lastScore() { return this.#lastScore; }

  /** Tự bấm Sẵn sàng sau 0,5–2 s (R5.1). */
  scheduleReady() {
    this.#setTimer(randInt(this.#rng, READY_DELAY_MS[0], READY_DELAY_MS[1]), () => {
      const side = this.side;
      if (this.#disposed || this.room.status !== 'waiting' || !side) return;
      const res = this.#server.markReady(this.room, side);
      if (!res.ok) this.#log.debug?.({ roomId: this.room.id, error: res.error }, 'Bot chưa sẵn sàng được');
    });
  }

  /** Ván vừa bắt đầu: bot cầm Đỏ thì nghĩ ngay. */
  onStarted() { this.#maybeThink(); }

  /** Có nước mới (của đối thủ hoặc của chính bot): đến lượt bot thì nghĩ. */
  onMoved() { this.#maybeThink(); }

  /** Đối thủ xin hoà: trả lời sau 1–3 s theo quy tắc ở design.md 4.6. */
  onDrawOffered() {
    const side = this.side;
    if (this.#disposed || !side || this.room.drawOfferFrom !== opposite(side)) return;
    if (this.#drawTimer) return; // đã hẹn trả lời
    this.#drawTimer = this.#setTimer(randInt(this.#rng, DRAW_REPLY_DELAY_MS[0], DRAW_REPLY_DELAY_MS[1]), () => {
      this.#drawTimer = null;
      const s = this.side;
      if (this.#disposed || this.room.status !== 'playing' || !s || this.room.drawOfferFrom !== opposite(s)) return;
      const accept = shouldAcceptDraw(this.room.game.history.length, this.#lastScore);
      this.#server.respondDraw(this.room, s, accept);
    });
  }

  /** Huỷ mọi timer, bỏ qua kết quả engine còn đang chờ. Gọi nhiều lần không sao. */
  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#seq++;
    this.#thinking = false;
    for (const h of this.#handles) this.#timers.clearTimeout(h);
    this.#handles.clear();
    this.#drawTimer = null;
  }

  // ---------------------------------------------------------------- nội bộ

  #setTimer(ms, fn) {
    const h = this.#timers.setTimeout(() => {
      this.#handles.delete(h);
      if (this.#disposed) return;
      try {
        fn();
      } catch (err) {
        this.#log.error?.({ err, roomId: this.room.id }, 'Lỗi trong timer của bot');
      }
    }, Math.max(0, ms));
    this.#handles.add(h);
    return h;
  }

  #clearTimer(h) {
    if (h == null || !this.#handles.delete(h)) return;
    this.#timers.clearTimeout(h);
  }

  #myTurn() {
    const side = this.side;
    return !this.#disposed && side !== null && this.room.status === 'playing'
      && !this.room.game.isOver && this.room.game.turn === side;
  }

  #maybeThink() {
    if (!this.#myTurn() || this.#thinking) return;
    this.#thinking = true;
    const token = ++this.#seq;
    const side = this.side;
    const ply = this.room.game.history.length;
    const remaining = remainingFor(this.room, side);
    const budget = thinkBudget(this.level, remaining);

    let settled = false;
    // Lưới an toàn: engine/pool chậm quá thì đi nước dự phòng ngay, không để hết giờ.
    const watchdog = this.#setTimer(watchdogMs(budget, remaining), () => {
      settle(null, 'engine quá hạn (watchdog)', true);
    });
    const settle = (move, failure, immediate = false) => {
      if (settled) return;
      settled = true;
      this.#clearTimer(watchdog);
      if (this.#disposed || token !== this.#seq) return;
      const delay = immediate ? 0 : humanDelay(this.#rng, remainingFor(this.room, side));
      this.#setTimer(delay, () => this.#play(token, ply, move, failure));
    };

    let moves;
    try {
      moves = movesToUci(this.room.game.history);
    } catch (err) {
      settle(null, `không đổi được lịch sử sang UCI (${err.message})`);
      return;
    }
    const level = { uciElo: this.level.uciElo, depth: this.level.depth, movetimeMs: budget };
    Promise.resolve()
      .then(() => this.#pool.run((engine) => engine.bestMove({ moves, level, timeoutMs: budget + ENGINE_GRACE_MS })))
      .then((res) => {
        if (token === this.#seq && !this.#disposed) {
          this.#lastScore = { scoreCp: res?.scoreCp ?? null, mate: res?.mate ?? null };
        }
        settle(res?.move ?? null, res?.move ? null : 'engine không trả nước');
      }, (err) => settle(null, `engine lỗi (${err?.code ?? err?.message ?? err})`));
  }

  /** Đi nước: kiểm lại bằng XiangqiGame; không hợp lệ/không có → nước ngẫu nhiên hợp lệ. */
  #play(token, ply, uci, failure) {
    if (token !== this.#seq) return;
    this.#thinking = false;
    if (!this.#myTurn() || this.room.game.history.length !== ply) return;
    const side = this.side;
    const game = this.room.game;

    let move = null;
    let why = failure;
    if (uci) {
      try {
        const m = uciToMove(uci);
        if (game.isLegal(m.from, m.to)) move = m;
        else why = `nước của engine không hợp lệ (${uci})`;
      } catch {
        why = `nước của engine sai định dạng (${String(uci).slice(0, 16)})`;
      }
    }
    if (!move) {
      const all = game.allLegalMoves();
      if (all.length === 0) return; // không còn nước (ván đã/sắp kết thúc do server xử lý)
      move = all[Math.floor(this.#rng() * all.length)] ?? all[0];
      this.#log.warn?.({ roomId: this.room.id, reason: why }, 'Bot dùng nước ngẫu nhiên hợp lệ');
    }

    const res = this.#server.performMove(this.room, side, move.from, move.to);
    if (!res.ok) {
      if (res.error === 'illegal_move') {
        this.#log.error?.({ roomId: this.room.id, move }, 'Server từ chối nước của bot (illegal_move)');
      } else {
        this.#log.debug?.({ roomId: this.room.id, error: res.error }, 'Nước của bot không được nhận');
      }
    }
  }
}
