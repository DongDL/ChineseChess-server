// Chuyển đổi giữa XiangqiGame của server và ký hiệu UCI/FEN của Pikafish. Hàm thuần, không giữ trạng thái.
//
// Quy ước toạ độ (đã xác nhận với Pikafish thật, xem design.md 4.1):
//   - Server: { col: 0..8, row: 0..9 }, row 0 là hàng cuối của Đen (phía trên), row 9 là của Đỏ.
//   - UCI   : cột 'a'..'i' = col, hàng '0'..'9' với hàng 0 là phía Đỏ → rank = 9 - row.
//   Ví dụ Pháo Đỏ (col 7, row 7) → (col 4, row 7) là 'h2e2'.
//
// Đầu vào sai (chuỗi sai định dạng, ô ngoài bàn, biến thể không hỗ trợ) luôn ném RangeError.
// Không trả null ở bất kỳ hàm nào, để bên gọi xử lý lỗi bằng một kiểu duy nhất (try/catch).

import { SIDE, TYPE, VARIANT, inBoard, toIndex } from '../engine.js';

// Chữ quân trong FEN của Pikafish: Đỏ chữ hoa, Đen chữ thường.
const FEN_CHAR = Object.freeze({
  [TYPE.GENERAL]: 'k', [TYPE.ADVISOR]: 'a', [TYPE.ELEPHANT]: 'b', [TYPE.HORSE]: 'n',
  [TYPE.CHARIOT]: 'r', [TYPE.CANNON]: 'c', [TYPE.SOLDIER]: 'p',
});

export const START_FEN = 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1';

const UCI_MOVE_RE = /^([a-i])([0-9])([a-i])([0-9])$/;
const A_CODE = 'a'.charCodeAt(0);

// Chỉ Cờ Tướng thường: Pikafish không hiểu quân úp của Cờ Úp.
function assertXiangqi(game) {
  if (!game || typeof game !== 'object' || !(game.board instanceof Map)) {
    throw new RangeError('uci-notation: cần một XiangqiGame');
  }
  const variant = game.variant ?? VARIANT.XIANGQI;
  if (variant !== VARIANT.XIANGQI) {
    throw new RangeError(`uci-notation: chỉ hỗ trợ variant=xiangqi, nhận "${variant}" (Cờ Úp không dùng được Pikafish)`);
  }
}

function squareToUci(pos, label) {
  if (!pos || !Number.isInteger(pos.col) || !Number.isInteger(pos.row) || !inBoard(pos.col, pos.row)) {
    throw new RangeError(`uci-notation: ô ${label} không hợp lệ: ${JSON.stringify(pos)}`);
  }
  return String.fromCharCode(A_CODE + pos.col) + String(9 - pos.row);
}

/** Đổi một nước { from, to } (toạ độ server) thành chuỗi UCI, ví dụ 'h2e2'. */
export function moveToUci(from, to) {
  return squareToUci(from, 'đi') + squareToUci(to, 'đến');
}

/** Đổi chuỗi UCI 'h2e2' thành { from: {col,row}, to: {col,row} }. Sai định dạng → RangeError. */
export function uciToMove(str) {
  const m = typeof str === 'string' ? UCI_MOVE_RE.exec(str) : null;
  if (!m) throw new RangeError(`uci-notation: nước UCI không hợp lệ: ${JSON.stringify(str)}`);
  const sq = (file, rank) => ({ col: file.charCodeAt(0) - A_CODE, row: 9 - Number(rank) });
  return { from: sq(m[1], m[2]), to: sq(m[3], m[4]) };
}

/** Đổi lịch sử nước đi (XiangqiGame.history) thành mảng chuỗi UCI theo đúng thứ tự đã đi. */
export function movesToUci(history) {
  if (!Array.isArray(history)) throw new RangeError('uci-notation: history phải là mảng');
  return history.map((rec) => moveToUci(rec?.from, rec?.to));
}

/**
 * Đổi thế cờ hiện tại thành FEN của Pikafish.
 * Hàng FEN đi từ phía Đen (row 0) xuống phía Đỏ (row 9), trùng thứ tự row của server.
 * Đuôi: lượt ('w' Đỏ / 'b' Đen), '- -', số ply kể từ lần ăn quân cuối, số nước đầy đủ (bắt đầu từ 1).
 * Thế xuất phát cho đúng START_FEN ('... w - - 0 1').
 */
export function toFen(game) {
  assertXiangqi(game);
  const rows = [];
  for (let r = 0; r < 10; r++) {
    let row = '';
    let empty = 0;
    for (let c = 0; c < 9; c++) {
      const p = game.board.get(toIndex(c, r));
      if (!p) { empty++; continue; }
      const ch = FEN_CHAR[p.type];
      if (!ch || p.faceDown) throw new RangeError(`uci-notation: quân không hỗ trợ tại (${c},${r})`);
      if (empty) { row += empty; empty = 0; }
      row += p.side === SIDE.RED ? ch.toUpperCase() : ch;
    }
    if (empty) row += empty;
    rows.push(row);
  }
  const turn = game.turn === SIDE.BLACK ? 'b' : 'w';
  const plies = Array.isArray(game.history) ? game.history.length : 0;
  const halfmove = Number.isInteger(game.pliesSinceCapture) ? game.pliesSinceCapture : 0;
  const fullmove = 1 + Math.floor(plies / 2);
  return `${rows.join('/')} ${turn} - - ${halfmove} ${fullmove}`;
}
