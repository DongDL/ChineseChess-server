// Demo Task 2 (bot Pikafish): tự đấu ngẫu nhiên, mỗi thế gọi toFen, hỏi Pikafish thật bestmove
// (cả 'position fen ...' lẫn 'position startpos moves ...'), uciToMove rồi kiểm XiangqiGame chấp nhận.
//
// Cách chạy (PowerShell, trong ChineseChess-server):
//   $env:PIKAFISH_PATH='engines/pikafish/Pikafish-Windows-x86-64-universal.exe'
//   $env:PIKAFISH_NNUE_PATH='engines/pikafish/pikafish.nnue'
//   node scripts/uci-notation-demo.js [sốNước=50] [seed=1]
//
// Mã thoát: 0 tất cả nước hợp lệ · 1 thiếu cấu hình · 2 có nước không hợp lệ/không khớp · 3 engine lỗi.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { XiangqiGame, Mulberry32 } from '../src/engine.js';
import { toFen, uciToMove, movesToUci } from '../src/bot/uci-notation.js';

const PLIES = Number(process.argv[2] ?? 50);
const SEED = Number(process.argv[3] ?? 1);
const enginePath = resolve(process.env.PIKAFISH_PATH ?? '');
const nnuePath = resolve(process.env.PIKAFISH_NNUE_PATH ?? '');
if (!process.env.PIKAFISH_PATH || !existsSync(enginePath)) { console.error('Thiếu PIKAFISH_PATH'); process.exit(1); }
if (!process.env.PIKAFISH_NNUE_PATH || !existsSync(nnuePath)) { console.error('Thiếu PIKAFISH_NNUE_PATH'); process.exit(1); }

const child = spawn(enginePath, [], { cwd: dirname(enginePath), stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
let buffer = '';
let waiter = null;
child.on('error', (e) => { console.error(`Không chạy được engine: ${e.message}`); process.exit(3); });
child.stdout.on('data', (d) => {
  buffer += d.toString('utf8');
  let i;
  while ((i = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, i).replace(/\r$/, '');
    buffer = buffer.slice(i + 1);
    if (waiter && waiter.test(line)) { const w = waiter; waiter = null; w.done(line); }
  }
});
const send = (cmd) => child.stdin.write(cmd + '\n');
const waitFor = (test, ms = 10000) => new Promise((res, rej) => {
  const t = setTimeout(() => { waiter = null; rej(new Error('quá hạn')); }, ms);
  waiter = { test, done: (l) => { clearTimeout(t); res(l); } };
});
async function best(position) {
  send(position);
  send('go depth 6 movetime 100');
  const line = await waitFor((l) => l.startsWith('bestmove'));
  return /^bestmove (\S+)/.exec(line)[1];
}

try {
  send('uci'); await waitFor((l) => l === 'uciok');
  send(`setoption name EvalFile value ${nnuePath}`);
  send('isready'); await waitFor((l) => l === 'readyok', 30000);

  const rng = new Mulberry32(SEED);
  let game = new XiangqiGame();
  let checked = 0; let bad = 0; let games = 1;
  for (let ply = 0; ply < PLIES; ply++) {
    if (game.isOver) { game = new XiangqiGame(); games++; }
    const fen = toFen(game);
    const moves = movesToUci(game.history);
    const byFen = await best(`position fen ${fen}`);
    const byMoves = await best(moves.length ? `position startpos moves ${moves.join(' ')}` : 'position startpos');
    for (const [label, s] of [['fen', byFen], ['moves', byMoves]]) {
      checked++;
      let ok = false;
      try { const { from, to } = uciToMove(s); ok = game.isLegal(from, to); } catch { ok = false; }
      if (!ok) { bad++; console.log(`KHÔNG HỢP LỆ [${label}] ply ${ply}: ${s} @ ${fen}`); }
    }
    // Đi tiếp một nước ngẫu nhiên để có thế đa dạng
    const legal = game.allLegalMoves();
    const m = legal[rng.nextInt(legal.length)];
    game.play(m.from, m.to);
  }
  console.log(`Đã kiểm ${checked} bestmove trên ${PLIES} thế (${games} ván): ${checked - bad} hợp lệ, ${bad} không hợp lệ.`);
  send('quit');
  process.exitCode = bad ? 2 : 0;
} catch (e) {
  console.error(`Engine lỗi: ${e.message}`);
  child.kill();
  process.exitCode = 3;
}
