// Demo PikafishEngine với binary thật: hỏi nước ở thế xuất phát với mức 1 và mức 8, in nước + thời gian.
//
//   node --env-file=.env scripts/pikafish-demo.js            (hoặc đặt PIKAFISH_PATH/PIKAFISH_NNUE_PATH trong shell)
//   node scripts/pikafish-demo.js --scores                   so sánh thang 'score cp' giữa các ScoreType
//
// Mức lấy theo bảng mẫu design.md 4.4.

import { PikafishEngine } from '../src/bot/pikafish-engine.js';
import { XiangqiGame } from '../src/engine.js';
import { uciToMove } from '../src/bot/uci-notation.js';

const path = process.env.PIKAFISH_PATH;
const nnuePath = process.env.PIKAFISH_NNUE_PATH || null;
if (!path) {
  console.error('Chưa đặt PIKAFISH_PATH (xem README, mục "Chơi với máy (Pikafish)").');
  process.exit(1);
}

const LEVEL_1 = { uciElo: 1280, movetimeMs: 150, depth: 4 };
const LEVEL_8 = { uciElo: 2700, movetimeMs: 1500, depth: 18 };

async function demoLevels() {
  const engine = new PikafishEngine({ path, nnuePath });
  try {
    let t = Date.now();
    await engine.start();
    console.log(`start(): ${Date.now() - t} ms, pid=${engine.pid}`);
    for (const [name, level] of [['Mức 1', LEVEL_1], ['Mức 8', LEVEL_8]]) {
      t = Date.now();
      const r = await engine.bestMove({ moves: [], level });
      const ok = new XiangqiGame().isLegal(uciToMove(r.move).from, uciToMove(r.move).to);
      console.log(`${name} ${JSON.stringify(level)} → ${r.move} (hợp lệ: ${ok}), score cp=${r.scoreCp} mate=${r.mate},`
        + ` depth=${r.depth}, ${Date.now() - t} ms`);
    }
  } finally {
    await engine.dispose();
  }
}

// Các thế để so thang điểm: cân bằng, lệch nhẹ, lệch rõ (Đen bỏ Xe).
const POSITIONS = [
  ['thế xuất phát (Đỏ đi)', []],
  ['h2e2 h9g7 (Đỏ đi)', ['h2e2', 'h9g7']],
  ['h2e2 h9g7 e2e6 (Đen đi, Đỏ hơn một Tốt)', ['h2e2', 'h9g7', 'e2e6']],
  ['h2e2 i9i8 e2e6 i8f8 h0g2 (Đen đi)', ['h2e2', 'i9i8', 'e2e6', 'i8f8', 'h0g2']],
  ['b2b9 (Đen đi, Pháo Đỏ ăn Mã)', ['b2b9']],
];

async function compareScores() {
  for (const scoreType of [null, 'PawnValueNormalized', 'Raw']) {
    const engine = new PikafishEngine({ path, nnuePath, scoreType });
    try {
      await engine.start();
      console.log(`\nScoreType=${scoreType ?? 'Elo (mặc định)'}`);
      for (const [label, moves] of POSITIONS) {
        const g = new XiangqiGame();
        for (const m of moves) {
          const { from, to } = uciToMove(m);
          if (!g.play(from, to)) throw new Error(`nước mẫu không hợp lệ: ${m}`);
        }
        const r = await engine.bestMove({ moves, level: { movetimeMs: 500 } });
        console.log(`  ${label.padEnd(48)} cp=${String(r.scoreCp).padStart(6)} mate=${r.mate} depth=${r.depth}`);
      }
    } finally {
      await engine.dispose();
    }
  }
}

if (process.argv.includes('--scores')) await compareScores();
else await demoLevels();
