import test from 'node:test';
import assert from 'node:assert/strict';
import { XiangqiGame, SIDE, TYPE, Mulberry32, toIndex } from '../src/engine.js';
import { START_FEN, toFen, moveToUci, uciToMove, movesToUci } from '../src/bot/uci-notation.js';

const FROM_CHAR = {
  k: TYPE.GENERAL, a: TYPE.ADVISOR, b: TYPE.ELEPHANT, n: TYPE.HORSE,
  r: TYPE.CHARIOT, c: TYPE.CANNON, p: TYPE.SOLDIER,
};

/** Bộ đọc FEN độc lập (chỉ dùng trong test) → { cells: Map<index, {side,type}>, turn }. */
function parseFen(fen) {
  const [placement, turn] = fen.split(' ');
  const ranks = placement.split('/');
  assert.equal(ranks.length, 10, 'FEN phải có 10 hàng');
  const cells = new Map();
  ranks.forEach((rank, row) => {
    let col = 0;
    for (const ch of rank) {
      if (/[1-9]/.test(ch)) { col += Number(ch); continue; }
      const type = FROM_CHAR[ch.toLowerCase()];
      assert.ok(type, `ký tự FEN lạ: ${ch}`);
      cells.set(toIndex(col, row), { side: ch === ch.toUpperCase() ? SIDE.RED : SIDE.BLACK, type });
      col++;
    }
    assert.equal(col, 9, `hàng ${row} phải đủ 9 cột`);
  });
  return { cells, turn: turn === 'w' ? SIDE.RED : SIDE.BLACK };
}

function boardCells(game) {
  const cells = new Map();
  for (const [i, p] of game.board) cells.set(i, { side: p.side, type: p.type });
  return cells;
}

test('toFen: thế xuất phát đúng chuỗi chuẩn của Pikafish', () => {
  assert.equal(toFen(new XiangqiGame()), START_FEN);
  assert.equal(START_FEN, 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1');
});

test('toFen: sau h2e2 khớp FEN Pikafish báo (lượt Đen, 1 1)', () => {
  const g = new XiangqiGame();
  const { from, to } = uciToMove('h2e2');
  assert.ok(g.play(from, to));
  assert.equal(toFen(g), 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C2C4/9/RNBAKABNR b - - 1 1');
});

test('moveToUci/uciToMove là nghịch đảo trên mọi cặp ô (90 × 90)', () => {
  const squares = [];
  for (let row = 0; row < 10; row++) for (let col = 0; col < 9; col++) squares.push({ col, row });
  assert.equal(squares.length, 90);
  const seen = new Set();
  for (const from of squares) for (const to of squares) {
    const s = moveToUci(from, to);
    assert.match(s, /^[a-i][0-9][a-i][0-9]$/);
    assert.deepEqual(uciToMove(s), { from, to });
    seen.add(s);
  }
  assert.equal(seen.size, 90 * 90, 'mỗi nước có chuỗi riêng');
});

test('toạ độ: Pháo Đỏ h2e2, góc a0 (Xe Đỏ trái) và i9 (Xe Đen phải), nước Đen', () => {
  assert.equal(moveToUci({ col: 7, row: 7 }, { col: 4, row: 7 }), 'h2e2');
  assert.deepEqual(uciToMove('a0a1'), { from: { col: 0, row: 9 }, to: { col: 0, row: 8 } });
  assert.deepEqual(uciToMove('i9i8'), { from: { col: 8, row: 0 }, to: { col: 8, row: 1 } });
  const g = new XiangqiGame();
  assert.equal(g.board.get(toIndex(0, 9)).type, TYPE.CHARIOT);
  assert.equal(g.board.get(toIndex(0, 9)).side, SIDE.RED);
  assert.equal(g.board.get(toIndex(8, 0)).side, SIDE.BLACK);
  // Pháo Đen b7e7 (col 1,row 2 → col 4,row 2) là nước hợp lệ của Đen
  g.play(...Object.values(uciToMove('h2e2')));
  const black = uciToMove('b7e7');
  assert.deepEqual(black, { from: { col: 1, row: 2 }, to: { col: 4, row: 2 } });
  assert.ok(g.play(black.from, black.to));
});

test('toFen khớp bàn dựng lại từ FEN sau mỗi nước của 20 nước ngẫu nhiên (nhiều seed)', () => {
  for (let seed = 1; seed <= 25; seed++) {
    const rng = new Mulberry32(seed);
    const g = new XiangqiGame();
    for (let ply = 0; ply < 20 && !g.isOver; ply++) {
      const moves = g.allLegalMoves();
      const m = moves[rng.nextInt(moves.length)];
      g.play(m.from, m.to);
      const fen = toFen(g);
      const parsed = parseFen(fen);
      assert.deepEqual(parsed.cells, boardCells(g), `seed ${seed} ply ${ply}: ${fen}`);
      assert.equal(parsed.turn, g.turn);
      const [, , , , half, full] = fen.split(' ');
      assert.equal(Number(half), g.pliesSinceCapture);
      assert.equal(Number(full), 1 + Math.floor(g.history.length / 2));
    }
  }
});

test('movesToUci(history) đúng thứ tự và phát lại được thành cùng thế', () => {
  const g = new XiangqiGame();
  const seq = ['h2e2', 'h9g7', 'h0g2', 'i9h9', 'i0h0', 'b7b3'];
  for (const s of seq) {
    const { from, to } = uciToMove(s);
    assert.ok(g.play(from, to), `nước ${s} phải hợp lệ`);
  }
  assert.deepEqual(movesToUci(g.history), seq);
  assert.deepEqual(movesToUci([]), []);

  const replay = new XiangqiGame();
  for (const s of movesToUci(g.history)) replay.play(...Object.values(uciToMove(s)));
  assert.equal(toFen(replay), toFen(g));
});

test('đầu vào sai luôn ném RangeError', () => {
  for (const bad of ['', 'h2e', 'h2e2x', 'j2e2', 'h2e:', 'H2E2', 'h-1e2', ' h2e2', null, undefined, 42, {}]) {
    assert.throws(() => uciToMove(bad), RangeError, `uciToMove(${JSON.stringify(bad)})`);
  }
  assert.throws(() => moveToUci({ col: 9, row: 0 }, { col: 0, row: 0 }), RangeError);
  assert.throws(() => moveToUci({ col: 0, row: 10 }, { col: 0, row: 0 }), RangeError);
  assert.throws(() => moveToUci({ col: -1, row: 0 }, { col: 0, row: 0 }), RangeError);
  assert.throws(() => moveToUci({ col: 0.5, row: 0 }, { col: 0, row: 0 }), RangeError);
  assert.throws(() => moveToUci(null, { col: 0, row: 0 }), RangeError);
  assert.throws(() => movesToUci('h2e2'), RangeError);
  assert.throws(() => movesToUci([{ from: { col: 0, row: 0 } }]), RangeError);
  assert.throws(() => toFen(null), RangeError);
  assert.throws(() => toFen({}), RangeError);
});

test('toFen với Cờ Úp ném lỗi rõ ràng', () => {
  assert.throws(() => toFen(XiangqiGame.jieqi(123)), (err) => err instanceof RangeError && /xiangqi/.test(err.message));
});
