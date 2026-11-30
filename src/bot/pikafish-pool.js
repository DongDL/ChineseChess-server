// Pool tiến trình Pikafish: giới hạn số engine chạy đồng thời (BOT_MAX_CONCURRENT) và xếp hàng FIFO.
// Xem design.md 4.3, requirements R2.3, R2.4, R7.3.
//
// - Khởi tạo lười: engine chỉ được tạo + start() khi có yêu cầu đầu tiên cần nó; tổng số engine (kể cả đang
//   khởi động) không bao giờ vượt `size`. Không có yêu cầu nào thì không có tiến trình nào (R2.4).
// - Yêu cầu vượt quá `size` phải chờ theo thứ tự đến (FIFO), không bị bỏ qua và không sinh thêm tiến trình (R2.3).
// - Engine chết (`alive === false`, ví dụ sau engine_died/engine_timeout) bị loại khỏi pool, chỗ trống được dùng để
//   tạo engine mới ở lần dùng kế tiếp. Mỗi lần engine chết hoặc start() lỗi tính là một "sự cố"; quá
//   `maxRestarts` sự cố trong `restartWindowMs` thì pool `suspended` (phát sự kiện 'suspended') và tạm ngừng tạo
//   engine mới đến khi các sự cố cũ ra khỏi cửa sổ. Lần khởi động thành công kế tiếp gỡ `suspended` ('resumed').
//   BotManager dựa vào `suspended` để không nhận ván bot mới (R7.3).
// - Pool chỉ cần đối tượng "giống engine": `start()`, `dispose()`, `alive`. Không phụ thuộc PikafishEngine.

import { EventEmitter } from 'node:events';
import { EngineError } from './pikafish-engine.js';

export const DEFAULT_MAX_RESTARTS = 3;          // tối đa 3 lần khởi động lại ...
export const DEFAULT_RESTART_WINDOW_MS = 60000; // ... trong 1 phút

const NOOP_LOG = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });

export class PikafishPool extends EventEmitter {
  #size; #createEngine; #now; #log; #maxRestarts; #windowMs;

  #engines = new Set(); // mọi engine đang chiếm chỗ (đang khởi động, rảnh hoặc bận)
  #idle = [];           // engine rảnh, đã start
  #busy = new Set();    // engine đang được mượn
  #waiters = [];        // hàng chờ FIFO: { resolve, reject }
  #faults = [];         // thời điểm các sự cố gần đây (engine chết / start lỗi)
  #created = 0;         // tổng số engine đã tạo (để kiểm khởi tạo lười)
  #suspended = false;
  #disposed = false;
  #disposePromise = null;

  /**
   * @param {object} o
   * @param {number} o.size              Số engine đồng thời tối đa (BOT_MAX_CONCURRENT), số nguyên ≥ 1.
   * @param {() => object} o.createEngine Hàm tạo engine mới (chưa start).
   * @param {Function} [o.now=Date.now]   Đồng hồ (tiêm được để test).
   * @param {object} [o.log]              Logger kiểu pino.
   * @param {number} [o.maxRestarts=3]    Số sự cố tối đa trong cửa sổ trước khi tạm ngừng.
   * @param {number} [o.restartWindowMs=60000]
   */
  constructor({
    size, createEngine, now = Date.now, log = NOOP_LOG,
    maxRestarts = DEFAULT_MAX_RESTARTS, restartWindowMs = DEFAULT_RESTART_WINDOW_MS,
  } = {}) {
    super();
    if (!Number.isInteger(size) || size < 1) throw new RangeError('PikafishPool: size phải là số nguyên ≥ 1');
    if (typeof createEngine !== 'function') throw new TypeError('PikafishPool: thiếu createEngine');
    this.#size = size;
    this.#createEngine = createEngine;
    this.#now = now;
    this.#log = log ?? NOOP_LOG;
    this.#maxRestarts = maxRestarts;
    this.#windowMs = restartWindowMs;
  }

  get size() { return this.#size; }
  /**
   * Pool đang tạm ngừng vì engine hỏng liên tục; BotManager không nên nhận ván mới.
   * Hết cửa sổ sự cố thì tự gỡ (cho phép thử lại). Nếu chỉ chờ một lần khởi động thành công mới gỡ thì sẽ kẹt
   * vĩnh viễn: BotManager thấy `suspended` nên không nhận ván → không ai gọi acquire → không bao giờ khởi động lại.
   */
  get suspended() {
    if (this.#suspended && !this.#disposed && !this.#blocked()) {
      this.#suspended = false;
      this.#log.info?.('Pikafish hết thời gian tạm ngừng, bot nhận ván trở lại');
      this.emit('resumed');
    }
    return this.#suspended;
  }
  get disposed() { return this.#disposed; }
  /** Số liệu để log/test. */
  get stats() {
    return {
      engines: this.#engines.size, idle: this.#idle.length, busy: this.#busy.size,
      waiting: this.#waiters.length, created: this.#created, suspended: this.suspended,
    };
  }

  /** Mượn một engine đã sẵn sàng; hết chỗ thì chờ FIFO. Phải trả lại bằng release(engine). */
  acquire() {
    if (this.#disposed) return Promise.reject(new EngineError('pool_disposed'));
    return new Promise((resolve, reject) => {
      this.#waiters.push({ resolve, reject });
      this.#dispatch();
    });
  }

  /** Trả engine về pool. Engine đã chết thì bị loại (chỗ trống dùng cho engine mới). Gọi thừa không sao. */
  release(engine) {
    if (!this.#busy.delete(engine)) return;
    if (this.#disposed) return;
    if (engine.alive) this.#idle.push(engine);
    else this.#drop(engine, 'chết khi đang dùng');
    this.#dispatch();
  }

  /** acquire → fn(engine) → release (luôn trong finally, kể cả khi fn ném lỗi). */
  async run(fn) {
    const engine = await this.acquire();
    try {
      return await fn(engine);
    } finally {
      this.release(engine);
    }
  }

  /** Đóng mọi engine, từ chối mọi yêu cầu đang chờ và về sau. Idempotent. */
  dispose() {
    if (this.#disposePromise) return this.#disposePromise;
    this.#disposed = true;
    const err = new EngineError('pool_disposed');
    for (const w of this.#waiters.splice(0)) w.reject(err);
    const all = [...this.#engines];
    this.#engines.clear();
    this.#idle = [];
    this.#busy.clear();
    this.#disposePromise = Promise.allSettled(all.map((e) => safeDispose(e))).then(() => {});
    return this.#disposePromise;
  }

  // ---------------------------------------------------------------- nội bộ

  /** Phục vụ hàng chờ theo thứ tự: engine rảnh trước, rồi tạo engine mới nếu còn chỗ. */
  #dispatch() {
    while (this.#waiters.length && !this.#disposed) {
      const engine = this.#takeIdle();
      if (engine) {
        this.#busy.add(engine);
        this.#waiters.shift().resolve(engine);
        continue;
      }
      if (this.#engines.size >= this.#size) return; // đủ chỗ bận: chờ release
      if (this.#blocked()) {
        // Không được tạo engine mới. Còn engine đang bận/khởi động thì chờ nó; không còn gì thì từ chối hết
        // để người gọi (BotPlayer) rơi về nước ngẫu nhiên hợp lệ thay vì treo.
        if (this.#engines.size === 0) {
          const err = new EngineError('pool_suspended');
          for (const w of this.#waiters.splice(0)) w.reject(err);
        }
        return;
      }
      this.#spawn(this.#waiters.shift());
    }
  }

  /** Lấy engine rảnh còn sống; engine rảnh đã chết thì loại bỏ. */
  #takeIdle() {
    while (this.#idle.length) {
      const engine = this.#idle.shift();
      if (engine.alive) return engine;
      this.#drop(engine, 'chết khi đang rảnh');
    }
    return null;
  }

  /** Tạo + start một engine cho người chờ `waiter`. Chỗ được giữ ngay để không vượt `size`. */
  #spawn(waiter) {
    let engine;
    try {
      engine = this.#createEngine();
    } catch (err) {
      this.#onStartFailed(null, waiter, err);
      return;
    }
    this.#created++;
    this.#engines.add(engine);
    Promise.resolve()
      .then(() => engine.start())
      .then(() => {
        if (this.#disposed || !this.#engines.has(engine)) {
          safeDispose(engine);
          waiter.reject(new EngineError('pool_disposed'));
          return;
        }
        if (this.#suspended) {
          this.#suspended = false;
          this.#log.info?.('Pikafish khởi động lại thành công, bot nhận ván trở lại');
          this.emit('resumed');
        }
        this.#busy.add(engine);
        waiter.resolve(engine);
      }, (err) => this.#onStartFailed(engine, waiter, err));
  }

  /** start() lỗi: trả chỗ, báo lỗi cho đúng người gọi, ghi sự cố, phục vụ tiếp hàng chờ. */
  #onStartFailed(engine, waiter, err) {
    if (engine) {
      this.#engines.delete(engine);
      safeDispose(engine);
    }
    waiter.reject(err);
    if (this.#disposed) return;
    this.#log.warn?.({ err: err?.message ?? String(err) }, 'Pikafish khởi động lỗi');
    this.#fault();
    this.#dispatch();
  }

  /** Loại engine chết khỏi pool và ghi sự cố. */
  #drop(engine, why) {
    this.#engines.delete(engine);
    safeDispose(engine);
    this.#log.warn?.(`Pikafish ${why}, sẽ thay engine mới`);
    this.#fault();
  }

  #fault() {
    this.#faults.push(this.#now());
    if (this.#blocked() && !this.#suspended) {
      this.#suspended = true;
      this.#log.warn?.(
        `Pikafish lỗi quá ${this.#maxRestarts} lần trong ${this.#windowMs} ms: bot tạm ngừng nhận ván mới`);
      this.emit('suspended');
    }
  }

  /** Đang vượt giới hạn tần suất khởi động lại (số sự cố trong cửa sổ > maxRestarts). */
  #blocked() {
    const since = this.#now() - this.#windowMs;
    while (this.#faults.length && this.#faults[0] <= since) this.#faults.shift();
    return this.#faults.length > this.#maxRestarts;
  }
}

function safeDispose(engine) {
  try {
    return Promise.resolve(engine.dispose?.()).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}
