// Khoá API dùng chung cho người thật và bot (Task 5.1): markReady, performMove, offerDraw, respondDraw
// và các móc `bots.onRoomChanged`. Gọi thẳng trên GameServer với io giả, không mở socket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GameServer } from '../src/game-server.js';
import { Room } from '../src/room.js';

/** io giả: ghi lại mọi sự kiện phát tới phòng. */
function fakeIo(events) {
  return { to: (roomId) => ({ emit: (name, payload) => events.push({ roomId, name, payload }) }) };
}

/** GameServer + phòng 2 ghế (không socket), màu cố định; bots giả ghi lại mọi lần gọi onRoomChanged. */
function setup({ timeControl = null } = {}) {
  const events = [];
  const changes = [];
  const bots = { onRoomChanged: (room, kind) => changes.push(kind) };
  const server = new GameServer(fakeIo(events), { bots, log: { info() {}, warn() {}, error() {} } });
  const room = new Room('ROOM01', timeControl);
  room.seat('red', 'player-red-1', 'Đỏ');
  room.seat('black', 'player-black-1', 'Đen');
  server.rooms.set(room.id, room);
  return { server, room, events, changes };
}

function startedGame(opts) {
  const ctx = setup(opts);
  ctx.server.markReady(ctx.room, 'red');
  ctx.server.markReady(ctx.room, 'black');
  return ctx;
}

const H2E2 = { from: { col: 7, row: 7 }, to: { col: 4, row: 7 } }; // Pháo Đỏ bình trung
const H9G7 = { from: { col: 7, row: 0 }, to: { col: 6, row: 2 } }; // Mã Đen

test('markReady: một bên sẵn sàng trả state, đủ hai bên thì bắt đầu ván và báo "started"', () => {
  const { server, room, changes } = setup();
  const order = [];
  const first = server.markReady(room, 'red', (r) => order.push(['accepted', r.ok]));
  assert.equal(first.ok, true);
  assert.equal(first.state.ready.red, true);
  assert.equal(room.status, 'waiting');
  const second = server.markReady(room, 'black', () => order.push(['accepted', room.status]));
  assert.deepEqual(second, { ok: true });
  assert.equal(room.status, 'playing');
  // onAccepted chạy TRƯỚC khi ván bắt đầu (giữ thứ tự phản hồi → game:start như cũ).
  assert.deepEqual(order, [['accepted', true], ['accepted', 'waiting']]);
  assert.deepEqual(changes, ['started']);
});

test('markReady: lỗi not_waiting / opponent_missing, không gọi onAccepted', () => {
  const { server, room } = setup();
  room.seats.black = null;
  let called = false;
  assert.deepEqual(server.markReady(room, 'red', () => { called = true; }), { ok: false, error: 'opponent_missing' });
  room.status = 'playing';
  assert.deepEqual(server.markReady(room, 'red', () => { called = true; }), { ok: false, error: 'not_waiting' });
  assert.equal(called, false);
});

test('performMove: nước hợp lệ phát game:move rồi mới gọi onAccepted, báo "moved"', () => {
  const { server, room, events, changes } = startedGame();
  const order = [];
  const res = server.performMove(room, 'red', H2E2.from, H2E2.to, () => order.push(events.map((e) => e.name).join(',')));
  assert.deepEqual(res, { ok: true });
  assert.deepEqual(order, ['game:move']);
  assert.equal(room.game.history.length, 1);
  assert.equal(room.game.turn, 'black');
  assert.deepEqual(changes, ['started', 'moved']);
});

test('performMove: mã lỗi giữ nguyên như handleMove', () => {
  const { server, room } = startedGame();
  assert.deepEqual(server.performMove(room, 'black', H9G7.from, H9G7.to), { ok: false, error: 'not_your_turn' });
  assert.deepEqual(server.performMove(room, 'red', { col: 9, row: 0 }, H2E2.to), { ok: false, error: 'bad_payload' });
  assert.deepEqual(server.performMove(room, 'red', null, H2E2.to), { ok: false, error: 'bad_payload' });
  assert.deepEqual(server.performMove(room, 'red', { col: 0, row: 9 }, { col: 1, row: 9 }), { ok: false, error: 'illegal_move' }); // Xe đè Mã nhà
  assert.equal(room.game.history.length, 0);
  room.status = 'over';
  assert.deepEqual(server.performMove(room, 'red', H2E2.from, H2E2.to), { ok: false, error: 'not_playing' });
});

test('offerDraw + respondDraw: từ chối rồi đồng ý; ván kết thúc báo "over"', () => {
  const { server, room, events, changes } = startedGame();
  assert.deepEqual(server.respondDraw(room, 'black', true), { ok: false, error: 'no_draw_offer' });
  assert.deepEqual(server.offerDraw(room, 'red'), { ok: true });
  assert.deepEqual(server.offerDraw(room, 'red'), { ok: false, error: 'already_offered' });
  assert.equal(changes.at(-1), 'draw_offered');
  assert.deepEqual(server.respondDraw(room, 'black', false), { ok: true });
  assert.equal(room.drawOfferFrom, null);
  assert.ok(events.some((e) => e.name === 'game:draw:declined' && e.payload.by === 'black'));

  server.offerDraw(room, 'black');
  // Chỉ `true` mới là đồng ý.
  assert.deepEqual(server.respondDraw(room, 'red', 'yes'), { ok: true });
  assert.equal(room.status, 'playing');
  server.offerDraw(room, 'black');
  assert.deepEqual(server.respondDraw(room, 'red', true), { ok: true });
  assert.equal(room.status, 'over');
  assert.equal(room.game.result, 'draw');
  assert.equal(changes.at(-1), 'over');
  assert.deepEqual(server.respondDraw(room, 'red', true), { ok: false, error: 'not_playing' });
});

test('offerDraw: đối phương đang xin hoà thì coi như đồng ý', () => {
  const { server, room } = startedGame();
  server.offerDraw(room, 'red');
  assert.deepEqual(server.offerDraw(room, 'black'), { ok: true });
  assert.equal(room.status, 'over');
  assert.equal(room.game.endReason, 'agreement');
});

test('bots = null (mặc định): các hàm chạy bình thường', () => {
  const server = new GameServer(fakeIo([]), { log: { info() {}, warn() {}, error() {} } });
  assert.equal(server.bots, null);
  const room = new Room('ROOM02');
  room.seat('red', 'player-red-2', 'Đỏ');
  room.seat('black', 'player-black-2', 'Đen');
  server.markReady(room, 'red');
  server.markReady(room, 'black');
  assert.deepEqual(server.performMove(room, room.game.turn, H2E2.from, H2E2.to), { ok: true });
  server.finish(room, 'red', 'resign');
  assert.equal(room.status, 'over');
});
