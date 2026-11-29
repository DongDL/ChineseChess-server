// Demo Task 5: một ván bot trọn vẹn (qua GameServer thật, không socket) với "người giả" đi nước ngẫu nhiên hợp lệ.
//
//   node --env-file=.env scripts/bot-game-demo.js [elo=1500] [maxPlies=160] [speed=0.05]
//
// - Có PIKAFISH_PATH + PIKAFISH_NNUE_PATH (file tồn tại) → dùng Pikafish thật; không có → Pikafish giả
//   (test/fixtures/fake-pikafish.js).
// - `speed` thu nhỏ các độ trễ giả của bot (0.05 = nhanh gấp 20 lần) để demo không phải chờ lâu.
// - Người giả đầu hàng nếu ván vượt maxPlies nước. In lịch sử UCI và kết quả 'game:over'.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GameServer } from '../src/game-server.js';
import { DEFAULT_LEVELS } from '../src/bot/bot-level.js';
import { BotManager } from '../src/bot/bot-manager.js';
import { DEFAULT_BOT_NAMES } from '../src/bot/config.js';
import { PikafishEngine } from '../src/bot/pikafish-engine.js';
import { PikafishPool } from '../src/bot/pikafish-pool.js';
import { movesToUci } from '../src/bot/uci-notation.js';

const [elo = '1500', maxPliesArg = '160', speedArg = '0.05'] = process.argv.slice(2);
const maxPlies = Number(maxPliesArg);
const speed = Number(speedArg);

const realPath = process.env.PIKAFISH_PATH;
const realNnue = process.env.PIKAFISH_NNUE_PATH;
const useReal = Boolean(realPath && realNnue && existsSync(realPath) && existsSync(realNnue));
const FAKE = fileURLToPath(new URL('../test/fixtures/fake-pikafish.js', import.meta.url));
const log = {
  debug() {}, info() {},
  warn: (o, m) => console.log('[warn]', m ?? o, typeof o === 'object' ? JSON.stringify(o) : ''),
  error: (o, m) => console.error('[error]', m ?? o, typeof o === 'object' ? JSON.stringify(o) : ''),
};

const createEngine = () => (useReal
  ? new PikafishEngine({ path: realPath, nnuePath: realNnue, log })
  : new PikafishEngine({
    path: process.execPath, args: [FAKE], nnuePath: FAKE, log,
    env: { ...process.env, FAKE_PIKAFISH: '1', FAKE_MODE: 'ok' },
  }));
const pool = new PikafishPool({ size: 1, createEngine, log });

let human = null; // { room, side }
let finished = null;
const io = {
  to: () => ({
    emit: (name, payload) => {
      if (name === 'game:move') onMoved();
      if (name === 'game:over') finished?.(payload);
    },
  }),
};
const server = new GameServer(io, { log });
// Chỉ thu nhỏ độ trễ giả (sẵn sàng/suy nghĩ/trả lời hoà đều ≤ 3000 ms); watchdog của engine (≥ movetime + 3000 ms)
// giữ nguyên để không cắt ngang Pikafish thật đang khởi động hoặc đang nghĩ.
const timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms <= 3000 ? Math.round(ms * speed) : ms),
  clearTimeout: (h) => clearTimeout(h),
};
const config = {
  maxGames: 1, joinMinMs: 10000, joinMaxMs: 20000, maxConcurrent: 1,
  names: DEFAULT_BOT_NAMES, levels: DEFAULT_LEVELS, pikafish: {},
};
const bots = new BotManager({ config, pool, server, timers, log });
server.bots = bots;

/** Người giả: đến lượt thì đi nước ngẫu nhiên hợp lệ sau 10 ms; quá maxPlies thì đầu hàng. */
function onMoved() {
  if (!human) return;
  const { room, side } = human;
  setTimeout(() => {
    if (room.status !== 'playing' || room.game.turn !== side) return;
    if (room.game.history.length >= maxPlies) {
      server.finish(room, side === 'red' ? 'black' : 'red', 'resign');
      return;
    }
    const all = room.game.allLegalMoves();
    const m = all[Math.floor(Math.random() * all.length)];
    server.performMove(room, side, m.from, m.to);
  }, 10);
}

const playerId = 'demo-human-0001';
const socket = {
  id: 'demo', data: { playerId, name: 'Người Giả', guest: true, userId: null },
  emit() {}, join() {}, leave() {},
};
server.sockets.set(playerId, socket);
const entry = { playerId, key: 'xiangqi:none', variant: 'xiangqi', timeControl: null, rating: Number(elo), joinedAt: Date.now() };
server.queue.push(entry);

console.log(`Engine: ${useReal ? `Pikafish thật (${realPath})` : 'Pikafish giả (fake-pikafish.js)'}; Elo người = ${elo}`);
const t0 = Date.now();
const room = bots.startFor(entry);
if (!room) {
  console.error('Không tạo được ván bot');
  process.exit(1);
}
const done = new Promise((resolve) => { finished = resolve; });
server.announce(room);
server.markReady(room, room.sideOf(playerId));
// Bot tự bấm Sẵn sàng; khi ván bắt đầu, phe người có thể đã đổi (chọn màu ngẫu nhiên).
const waitStart = setInterval(() => {
  if (room.status !== 'playing') return;
  clearInterval(waitStart);
  human = { room, side: room.sideOf(playerId) };
  const botSide = human.side === 'red' ? 'black' : 'red';
  console.log(`Ván ${room.id}: người = ${human.side}, bot "${room.seats[botSide].name}" (Elo hiển thị ${room.seats[botSide].rating}) = ${botSide}`);
  onMoved();
}, 5);

const over = await done;
const uci = movesToUci(room.game.history);
console.log(`\nLịch sử (${uci.length} ply):`);
for (let i = 0; i < uci.length; i += 2) console.log(`${String(i / 2 + 1).padStart(3)}. ${uci[i]} ${uci[i + 1] ?? ''}`);
console.log('\ngame:over =', JSON.stringify(over));
console.log(`Thời gian: ${Date.now() - t0} ms; bot đang chơi: ${bots.activeGames}; pool:`, JSON.stringify(pool.stats));
await bots.dispose();
server.dispose();
console.log('Đã đóng pool:', JSON.stringify(pool.stats));
