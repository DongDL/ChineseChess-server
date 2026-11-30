// Bọc MỘT tiến trình Pikafish qua giao thức UCI (stdin/stdout). Xem design.md 4.2 / 4.2.1.
//
// - spawn không dùng shell, đường dẫn chỉ lấy từ cấu hình của quản trị viên (NFR-3).
// - Đọc stdout theo dòng, bộ đệm tối đa 1 MB; mọi dòng của engine chỉ là dữ liệu, parse theo mẫu chặt.
// - Hàng đợi lệnh nội bộ: tại mỗi thời điểm chỉ có MỘT thao tác (start hoặc một lần 'go') chạy.
// - Engine không giữ trạng thái ván: mỗi lần hỏi gửi lại 'position startpos moves ...', nên tiến trình nào
//   trong pool cũng phục vụ được phòng nào. Chỉ nhớ mức sức mạnh đã đặt để không 'setoption' thừa.
// - Quá hạn: gửi 'stop', chờ ngắn; vẫn không có 'bestmove' thì kill. Tiến trình chết bất ngờ: người chờ hiện tại
//   nhận lỗi 'engine_died', `alive=false`. Việc khởi động lại do PikafishPool quyết định.

import { spawn } from 'node:child_process';
import { accessSync, chmodSync, constants as fsConstants, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const MAX_STDOUT_BUFFER = 1024 * 1024; // 1 MB cho phần dòng chưa kết thúc
export const UCI_ELO_MIN = 1280; // phạm vi UCI_Elo của bản Pikafish đã kiểm (Task 1)
export const UCI_ELO_MAX = 3133;

// Thang điểm dùng để báo 'score cp'. PawnValueNormalized: 100 cp ≈ lợi thế một Tốt (chuẩn hoá theo xác suất thắng),
// gần 0 nghĩa là thế cân bằng. Quyết định ở Task 3, xem design.md 4.2.1 và 4.6.
export const DEFAULT_SCORE_TYPE = 'PawnValueNormalized';

const UCI_MOVE_RE = /^[a-i][0-9][a-i][0-9]$/;
const BESTMOVE_RE = /^bestmove ([a-i][0-9][a-i][0-9])(?: ponder \S+)?\s*$/;
const SCORE_RE = /\bscore (cp|mate) (-?\d+)\b/;
const DEPTH_RE = /\bdepth (\d+)\b/;
const OPTION_RE = /^option name (.+?) type (\S+)(.*)$/;

const NOOP_LOG = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });

/** Lỗi của engine, có `code` ổn định để bên gọi xử lý (engine_died, engine_timeout, ...). */
export class EngineError extends Error {
  constructor(code, message) {
    super(message ? `${code}: ${message}` : code);
    this.name = 'EngineError';
    this.code = code;
  }
}

export class PikafishEngine {
  #path; #args; #env; #nnuePath; #threads; #hashMb; #scoreType;
  #spawnFn; #log; #now;
  #startTimeoutMs; #stopGraceMs; #quitTimeoutMs;

  #child = null;
  #alive = false;
  #disposed = false;
  #exitPromise = null;
  #buffer = '';
  #waiter = null;       // { test, collected, resolve, reject, timer }
  #chain = Promise.resolve(); // hàng đợi lệnh: mỗi thao tác nối vào sau thao tác trước
  #startPromise = null;
  #options = new Map(); // tên option → { type, rest }
  #levelKey = 'full';   // mức sức mạnh đã đặt gần nhất ('full' = UCI_LimitStrength=false, mặc định engine)

  /**
   * @param {object} o
   * @param {string} o.path        Đường dẫn binary Pikafish.
   * @param {string} [o.nnuePath]  File nnue (option EvalFile).
   * @param {number} [o.threads=1] @param {number} [o.hashMb=16]
   * @param {string|null} [o.scoreType=DEFAULT_SCORE_TYPE] Giá trị option ScoreType (null = giữ mặc định engine).
   * @param {string[]} [o.args=[]] Đối số cố định (chỉ dùng cho test, ví dụ chạy fake bằng node).
   * @param {object} [o.env]       Biến môi trường cho tiến trình con (mặc định kế thừa).
   * @param {Function} [o.spawnFn=spawn] @param {object} [o.log] logger kiểu pino @param {Function} [o.now=Date.now]
   */
  constructor({
    path, nnuePath = null, threads = 1, hashMb = 16, scoreType = DEFAULT_SCORE_TYPE,
    args = [], env = undefined, spawnFn = spawn, log = NOOP_LOG, now = Date.now,
    startTimeoutMs = 30000, stopGraceMs = 1000, quitTimeoutMs = 2000,
  } = {}) {
    if (typeof path !== 'string' || !path) throw new TypeError('PikafishEngine: thiếu path');
    // Đổi sang đường dẫn tuyệt đối: tiến trình con chạy với cwd = thư mục binary nên đường dẫn tương đối sẽ sai.
    this.#path = resolve(path);
    this.#args = [...args];
    this.#env = env;
    this.#nnuePath = nnuePath ? resolve(nnuePath) : null;
    this.#threads = threads;
    this.#hashMb = hashMb;
    this.#scoreType = scoreType;
    this.#spawnFn = spawnFn;
    this.#log = log ?? NOOP_LOG;
    this.#now = now;
    this.#startTimeoutMs = startTimeoutMs;
    this.#stopGraceMs = stopGraceMs;
    this.#quitTimeoutMs = quitTimeoutMs;
  }

  /** Tiến trình đang sống và đã sẵn sàng nhận lệnh. */
  get alive() { return this.#alive; }

  /** PID của tiến trình con (để kiểm tra không mồ côi), null nếu chưa chạy. */
  get pid() { return this.#child?.pid ?? null; }

  /** Danh sách option engine báo ở lệnh 'uci' (chỉ đọc). */
  get options() { return new Map(this.#options); }

  /** Khởi động: spawn → 'uci' → 'uciok' → setoption → 'isready' → 'readyok'. Gọi nhiều lần trả cùng promise. */
  start() {
    if (this.#disposed) return Promise.reject(new EngineError('engine_disposed'));
    if (!this.#startPromise) {
      this.#startPromise = this.#enqueue(() => this.#doStart());
      this.#startPromise.catch(() => {}); // lỗi vẫn trả cho người gọi start(); tránh unhandled ở hàng đợi
    }
    return this.#startPromise;
  }

  /**
   * Hỏi nước đi tốt nhất.
   * @param {object} o
   * @param {string[]} o.moves  Các nước UCI từ thế xuất phát chuẩn.
   * @param {{uciElo?:number, depth?:number, movetimeMs?:number}} o.level Mức bot.
   * @param {number} [o.timeoutMs] Hạn cứng; mặc định movetimeMs + 3000.
   * @returns {Promise<{move:string, scoreCp:number|null, mate:number|null, depth:number|null, elapsedMs:number}>}
   *   Điểm tính theo góc nhìn bên đến lượt (quy ước UCI).
   */
  bestMove({ moves = [], level = {}, timeoutMs } = {}) {
    // Kiểm tra đầu vào trước khi đưa vào lệnh: không bao giờ ghép chuỗi tuỳ ý vào stdin của engine.
    if (!Array.isArray(moves) || !moves.every((m) => typeof m === 'string' && UCI_MOVE_RE.test(m))) {
      return Promise.reject(new RangeError('PikafishEngine.bestMove: moves phải là mảng nước UCI hợp lệ'));
    }
    const depth = optionalPositiveInt(level.depth, 'depth');
    const movetimeMs = optionalPositiveInt(level.movetimeMs, 'movetimeMs');
    const uciElo = level.uciElo == null ? null : Math.round(Number(level.uciElo));
    if (depth instanceof Error) return Promise.reject(depth);
    if (movetimeMs instanceof Error) return Promise.reject(movetimeMs);
    if (uciElo !== null && !(uciElo >= UCI_ELO_MIN && uciElo <= UCI_ELO_MAX)) {
      return Promise.reject(new RangeError(`PikafishEngine.bestMove: uciElo ngoài ${UCI_ELO_MIN}..${UCI_ELO_MAX}`));
    }
    const hardMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : (movetimeMs ?? 1000) + 3000;
    return this.#enqueue(() => this.#doBestMove({ moves, depth, movetimeMs, uciElo, hardMs }));
  }

  /** Đóng engine: 'quit', quá hạn thì kill. Idempotent; resolve khi tiến trình đã thoát. */
  async dispose() {
    this.#disposed = true;
    this.#rejectWaiter(new EngineError('engine_disposed'));
    const child = this.#child;
    if (!child || !this.#exitPromise) { this.#alive = false; return; }
    if (child.exitCode === null && child.signalCode === null) {
      this.#send('quit');
      const killTimer = setTimeout(() => this.#kill(), this.#quitTimeoutMs);
      let giveUp;
      // Chốt chặn cuối: không để dispose() treo nếu vì lý do nào đó 'exit' không bao giờ đến.
      const guard = new Promise((res) => { giveUp = setTimeout(res, this.#quitTimeoutMs + 2000); });
      await Promise.race([this.#exitPromise, guard]);
      clearTimeout(killTimer);
      clearTimeout(giveUp);
    }
    this.#alive = false;
  }

  // ---------------------------------------------------------------- nội bộ

  #enqueue(fn) {
    const run = this.#chain.then(() => {
      if (this.#disposed) throw new EngineError('engine_disposed');
      return fn();
    });
    this.#chain = run.catch(() => {});
    return run;
  }

  async #doStart() {
    try {
      const st = statSync(this.#path);
      if (!st.isFile()) throw new Error('không phải file');
    } catch (err) {
      throw new EngineError('engine_not_found', `không tìm thấy binary Pikafish tại "${this.#path}" (${err.message})`);
    }
    this.#ensureExecutable();
    if (this.#nnuePath) {
      try {
        if (!statSync(this.#nnuePath).isFile()) throw new Error('không phải file');
      } catch (err) {
        throw new EngineError('engine_not_found', `không tìm thấy file nnue tại "${this.#nnuePath}" (${err.message})`);
      }
    }

    let child;
    try {
      child = this.#spawnFn(this.#path, this.#args, {
        cwd: dirname(this.#path),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        ...(this.#env ? { env: this.#env } : {}),
      });
    } catch (err) {
      throw new EngineError('engine_spawn_failed', err.message);
    }
    this.#child = child;
    this.#exitPromise = new Promise((res) => {
      child.once('exit', (code, signal) => { this.#onExit(code, signal); res(); });
    });
    // 'error' (ví dụ ENOENT, EACCES) có thể đến thay cho 'exit'.
    const spawnError = new Promise((_, rej) => {
      child.once('error', (err) => {
        this.#alive = false;
        const e = new EngineError('engine_spawn_failed', err.message);
        this.#rejectWaiter(e);
        rej(e);
      });
    });
    spawnError.catch(() => {});
    child.stdin.on('error', (err) => this.#log.warn({ err: err.message }, 'Pikafish: lỗi ghi stdin'));
    child.stdout.on('data', (chunk) => this.#onData(chunk));
    child.stderr.on('data', (d) => this.#log.warn({ stderr: String(d).slice(0, 500) }, 'Pikafish: stderr'));

    const handshake = async () => {
      this.#send('uci');
      const { collected } = await this.#waitLine((l) => l === 'uciok', this.#startTimeoutMs);
      for (const l of collected) {
        const m = OPTION_RE.exec(l);
        if (m) this.#options.set(m[1], { type: m[2], rest: m[3].trim() });
      }
      if (this.#nnuePath) {
        if (this.#options.has('EvalFile')) this.#setOption('EvalFile', this.#nnuePath);
        else this.#log.warn('Pikafish: engine không có option EvalFile, nnue phải đặt cạnh binary');
      }
      this.#setOption('Threads', this.#threads);
      this.#setOption('Hash', this.#hashMb);
      if (this.#scoreType && this.#comboHas('ScoreType', this.#scoreType)) {
        this.#setOption('ScoreType', this.#scoreType);
      }
      this.#send('isready');
      await this.#waitLine((l) => l === 'readyok', this.#startTimeoutMs);
    };

    try {
      await Promise.race([handshake(), spawnError]);
    } catch (err) {
      this.#kill();
      if (err?.code === 'timeout') throw new EngineError('engine_timeout', 'quá hạn khi khởi động');
      throw err;
    }
    this.#alive = true;
    this.#log.info({ pid: child.pid }, 'Pikafish: đã sẵn sàng');
  }

  async #doBestMove({ moves, depth, movetimeMs, uciElo, hardMs }) {
    if (!this.#startPromise) throw new EngineError('engine_not_started');
    if (!this.#alive) throw new EngineError('engine_died', 'tiến trình không còn sống');
    const t0 = this.#now();

    this.#applyLevel(uciElo);
    this.#send(moves.length ? `position startpos moves ${moves.join(' ')}` : 'position startpos');
    const parts = ['go'];
    if (depth) parts.push('depth', String(depth));
    if (movetimeMs) parts.push('movetime', String(movetimeMs));
    if (parts.length === 1) parts.push('movetime', '1000');
    this.#send(parts.join(' '));

    const isBest = (l) => l.startsWith('bestmove');
    let line;
    let collected;
    try {
      ({ line, collected } = await this.#waitLine(isBest, hardMs));
    } catch (err) {
      if (err?.code !== 'timeout') throw err;
      // Quá hạn: xin dừng, chờ ngắn; vẫn im lặng thì giết tiến trình.
      this.#log.warn({ hardMs }, 'Pikafish: quá hạn, gửi stop');
      this.#send('stop');
      try {
        ({ line, collected } = await this.#waitLine(isBest, this.#stopGraceMs, err.collected));
      } catch (err2) {
        if (err2?.code !== 'timeout') throw err2;
        this.#log.error({ hardMs }, 'Pikafish: không phản hồi sau stop, kill tiến trình');
        this.#kill();
        throw new EngineError('engine_timeout', `không có bestmove sau ${hardMs} ms`);
      }
    }

    const m = BESTMOVE_RE.exec(line);
    if (!m) {
      throw new EngineError(line.startsWith('bestmove (none)') ? 'engine_no_move' : 'engine_bad_output',
        `dòng không hợp lệ: ${JSON.stringify(line.slice(0, 80))}`);
    }
    let scoreCp = null;
    let mate = null;
    let depthReached = null;
    for (let i = collected.length - 1; i >= 0; i--) {
      const l = collected[i];
      if (!l.startsWith('info ')) continue;
      const s = SCORE_RE.exec(l);
      if (!s) continue;
      if (s[1] === 'cp') scoreCp = Number(s[2]); else mate = Number(s[2]);
      const d = DEPTH_RE.exec(l);
      depthReached = d ? Number(d[1]) : null;
      break;
    }
    return { move: m[1], scoreCp, mate, depth: depthReached, elapsedMs: this.#now() - t0 };
  }

  // Đặt sức mạnh. Chỉ gửi khi mức khác lần trước và engine có option tương ứng.
  #applyLevel(uciElo) {
    const key = uciElo === null ? 'full' : String(uciElo);
    if (key === this.#levelKey) return;
    if (uciElo === null) {
      this.#setOption('UCI_LimitStrength', 'false');
    } else if (this.#options.has('UCI_LimitStrength') && this.#options.has('UCI_Elo')) {
      this.#setOption('UCI_LimitStrength', 'true');
      this.#setOption('UCI_Elo', uciElo);
    } else {
      this.#log.warn('Pikafish: engine không có UCI_LimitStrength/UCI_Elo, bỏ qua uciElo');
    }
    this.#levelKey = key;
  }

  // Linux/macOS: binary lấy từ git/zip thường mất quyền thực thi (git lưu mode 100644) → spawn lỗi EACCES.
  // Thử tự thêm quyền x; không được thì để spawn báo lỗi như cũ. Windows không cần.
  #ensureExecutable() {
    if (process.platform === 'win32' || this.#spawnFn !== spawn) return;
    try {
      accessSync(this.#path, fsConstants.X_OK);
    } catch {
      try {
        chmodSync(this.#path, statSync(this.#path).mode | 0o111);
        this.#log.warn({ path: this.#path }, 'Pikafish: binary thiếu quyền thực thi, đã chmod +x');
      } catch (err) {
        this.#log.error({ path: this.#path, err: err.message }, 'Pikafish: binary thiếu quyền thực thi, chmod lỗi');
      }
    }
  }

  #setOption(name, value) {
    if (!this.#options.has(name)) return false;
    this.#send(`setoption name ${name} value ${value}`);
    return true;
  }

  #comboHas(name, value) {
    const opt = this.#options.get(name);
    return !!opt && opt.type === 'combo' && ` ${opt.rest} `.includes(` var ${value} `);
  }

  #send(cmd) {
    const child = this.#child;
    if (!child || !child.stdin.writable) return;
    this.#log.debug({ cmd }, 'Pikafish <');
    try {
      child.stdin.write(cmd + '\n');
    } catch (err) {
      this.#log.warn({ err: err.message }, 'Pikafish: không ghi được stdin');
    }
  }

  // Chờ một dòng thoả `test`. Mọi dòng nhận trong lúc chờ được gom vào `collected`.
  // Quá hạn → reject với { code: 'timeout', collected } (nội bộ, bên gọi đổi thành EngineError).
  #waitLine(test, timeoutMs, collected = []) {
    if (!this.#child || this.#child.exitCode !== null || this.#child.signalCode !== null) {
      return Promise.reject(new EngineError('engine_died', 'tiến trình đã thoát'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#waiter !== w) return;
        this.#waiter = null;
        reject(Object.assign(new Error('timeout'), { code: 'timeout', collected }));
      }, timeoutMs);
      const w = { test, collected, resolve, reject, timer };
      this.#waiter = w;
    });
  }

  #rejectWaiter(err) {
    const w = this.#waiter;
    if (!w) return;
    this.#waiter = null;
    clearTimeout(w.timer);
    w.reject(err);
  }

  #onData(chunk) {
    this.#buffer += chunk.toString('utf8');
    let i;
    while ((i = this.#buffer.indexOf('\n')) >= 0) {
      const line = this.#buffer.slice(0, i).replace(/\r$/, '');
      this.#buffer = this.#buffer.slice(i + 1);
      const w = this.#waiter;
      if (!w) continue;
      if (w.test(line)) {
        this.#waiter = null;
        clearTimeout(w.timer);
        w.resolve({ line, collected: w.collected });
      } else if (w.collected.length < 10000) {
        w.collected.push(line);
      }
    }
    if (this.#buffer.length > MAX_STDOUT_BUFFER) {
      this.#buffer = '';
      this.#log.error('Pikafish: stdout vượt 1 MB không xuống dòng, kill tiến trình');
      this.#rejectWaiter(new EngineError('engine_bad_output', 'stdout vượt giới hạn bộ đệm'));
      this.#kill();
    }
  }

  #onExit(code, signal) {
    const wasAlive = this.#alive;
    this.#alive = false;
    this.#buffer = '';
    if (this.#disposed) {
      this.#rejectWaiter(new EngineError('engine_disposed'));
      return;
    }
    if (wasAlive) this.#log.warn({ code, signal }, 'Pikafish: tiến trình thoát bất ngờ');
    this.#rejectWaiter(new EngineError('engine_died', `tiến trình thoát (code=${code}, signal=${signal})`));
  }

  #kill() {
    const child = this.#child;
    this.#alive = false; // đã quyết định giết thì coi như chết ngay, không chờ sự kiện 'exit'
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill('SIGKILL'); } catch { /* đã thoát */ }
  }
}

function optionalPositiveInt(v, name) {
  if (v == null) return null;
  if (!Number.isInteger(v) || v <= 0) return new RangeError(`PikafishEngine.bestMove: ${name} phải là số nguyên dương`);
  return v;
}
