import { createHash, randomBytes, randomInt } from 'node:crypto';
import { DEFAULT_RATING } from './elo.js';
import { SIDE, VARIANT, opposite } from './engine.js';
import {
  Room, SIDES, cleanAvatarIndex, cleanAvatarUrl, generateRoomId, normalizeVariant, seatProfile,
} from './room.js';
import { DEFAULT_CLOCK_LIMITS, normalizeTimeControl, timeControlKey } from './clock.js';

const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (error) => ({ ok: false, error });

const PLAYER_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

// Giới hạn tần suất: tối đa 60 sự kiện / 5 giây cho mỗi kết nối.
const RATE_WINDOW_MS = 5000;
const RATE_MAX_EVENTS = 60;

// Ghép trận theo Elo (xem GameServer.joinQueue).
const MATCHMAKING_DEFAULTS = { baseWindow: 100, growthPerSec: 10, guestAfterMs: 30_000 };

// Chat trong phòng.
const CHAT_MAX_CHARS = 200;
const CHAT_HISTORY = 50;
const CHAT_RATE = { max: 5, windowMs: 10_000 }; // tối đa 5 tin / 10 giây / người
const MAX_SPECTATORS = 50;

const asObject = (v) => (v && typeof v === 'object' ? v : {});

function parsePos(p) {
  if (!p || typeof p !== 'object') return null;
  const { col, row } = p;
  if (!Number.isInteger(col) || !Number.isInteger(row)) return null;
  if (col < 0 || col > 8 || row < 0 || row > 9) return null;
  return { col, row };
}

/** Tên khách tự sinh, ổn định theo playerId, ví dụ "Khách-3FA9". */
export function guestName(playerId) {
  return `Khách-${createHash('sha1').update(playerId).digest('hex').slice(0, 4).toUpperCase()}`;
}

function cleanName(name, fallback) {
  // eslint-disable-next-line no-control-regex
  const s = String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24);
  return s || fallback;
}

/**
 * Điểm Elo khách do client tự lưu và gửi lên (chế độ khách). Server KHÔNG lưu điểm khách vào CSDL —
 * chỉ dùng để ghép trận theo Elo và để báo lại điểm đối thủ lúc kết thúc ván, giúp client tự tính/lưu
 * điểm tại máy. Giá trị không hợp lệ (thiếu, sai kiểu, ngoài khoảng) rơi về [DEFAULT_RATING].
 */
function cleanGuestRating(value) {
  if (!Number.isFinite(value)) return DEFAULT_RATING;
  const r = Math.round(value);
  return Math.min(4000, Math.max(100, r));
}

/**
 * Điểm Elo gắn vào ghế khi tạo/vào phòng bằng mã (không qua ghép trận). Chỉ KHÁCH cần điểm này để
 * tự tính điểm tại máy khi ván kết thúc; tài khoản được server tính điểm riêng nên để null.
 */
function seatRating(data) {
  return data.guest ? (data.guestRating ?? DEFAULT_RATING) : null;
}

/**
 * Làm sạch tin chat: bỏ ký tự điều khiển (kể cả xuống dòng) và ký tự đảo chiều chữ (U+202A-202E, U+2066-2069, dùng để
 * giả mạo nội dung), gộp khoảng trắng. Server KHÔNG escape HTML: client web phải tự escape khi hiển thị.
 */
export function cleanChat(raw) {
  if (typeof raw !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Server làm trọng tài: client chỉ GỬI Ý ĐỊNH đi quân, server kiểm tra bằng engine
 * rồi mới phát nước đi cho cả hai bên. Client không thể gian lận luật hay đi sai lượt.
 *
 * Danh tính người chơi = `playerId` do client tự sinh và lưu lại (gửi qua `auth`).
 * Nhờ vậy mất mạng / tắt app mở lại vẫn vào lại đúng ván đang chơi.
 */
export class GameServer {
  constructor(io, {
    graceMs = 60_000, sweepMs = 60_000, clockLimits = DEFAULT_CLOCK_LIMITS, authService = null, recorder = null,
    ratingOf = null, matchmaking = {}, matchTickMs = 2000, now = Date.now, log = console, bots = null,
  } = {}) {
    this.log = log; // logger Pino (hoặc console) cho sự kiện socket và lỗi
    // BotManager (src/bot/bot-manager.js) hoặc null. Mọi chỗ gọi đều dùng `this.bots?.` nên null = không có bot.
    this.bots = bots;
    this.ratingOf = ratingOf; // async (userId) => Elo hiện tại, dùng để ghép trận theo Elo (null: mọi tài khoản coi như 1500)
    this.matchmaking = { ...MATCHMAKING_DEFAULTS, ...matchmaking };
    this.matchTickMs = matchTickMs;
    this.now = now; // đồng hồ có thể thay trong test
    /** playerId -> roomId của phòng đang xem (khán giả) */
    this.spectating = new Map();
    this.io = io;
    this.authService = authService;
    this.recorder = recorder; // ghi ván đã kết thúc vào CSDL (có thể null)
    this.clockLimits = clockLimits;
    this.graceMs = graceMs;
    this.sweepMs = sweepMs;
    /** @type {Map<string, Room>} */
    this.rooms = new Map();
    /** playerId -> roomId */
    this.playerRoom = new Map();
    /** playerId -> socket đang hoạt động */
    this.sockets = new Map();
    /** Người đang chờ ghép trận: { playerId, key, timeControl } */
    this.queue = [];
    this.sweeper = null;
  }

  attach() {
    // Hai chế độ danh tính:
    //  - Tài khoản: auth.token (lấy từ /auth/login) -> playerId = "u:<id tài khoản>".
    //  - Khách:     auth.playerId (client tự sinh và lưu) -> chơi không cần đăng nhập.
    // Dấu ':' không nằm trong playerId hợp lệ của khách nên khách không thể mạo danh tài khoản.
    this.io.use(async (socket, next) => {
      try {
        const auth = asObject(socket.handshake.auth);
        socket.data.rate = { start: Date.now(), count: 0 };

        if (auth.token !== undefined) {
          const user = typeof auth.token === 'string' && this.authService
            ? await this.authService.authenticate(auth.token)
            : null;
          if (!user) return next(new Error('invalid_token'));
          Object.assign(socket.data, {
            playerId: `u:${user.id}`, name: user.displayName, guest: false, userId: user.id,
            // Ảnh hồ sơ lấy từ CSDL (không tin client), để đối thủ thấy avatar của tài khoản.
            avatarUrl: cleanAvatarUrl(user.avatarUrl),
            // Elo hiển thị cho khung avatar khi vào phòng bằng mã (không qua ghép trận). Nạp lúc kết nối;
            // ghép trận sẽ cập nhật lại bằng điểm mới nhất.
            displayRatings: await this.loadDisplayRatings(user.id),
          });
          return next();
        }

        if (typeof auth.playerId !== 'string' || !PLAYER_ID_RE.test(auth.playerId)) {
          return next(new Error('invalid_player_id'));
        }
        Object.assign(socket.data, {
          playerId: auth.playerId,
          name: cleanName(auth.name, guestName(auth.playerId)),
          guest: true,
          // Điểm khách do client gửi (được lưu tại máy). Chỉ dùng để ghép trận và báo lại điểm đối thủ.
          guestRating: cleanGuestRating(auth.rating),
          // Avatar mặc định khách chọn tại máy (0..11), chỉ để đối thủ thấy đúng ảnh.
          avatarIndex: cleanAvatarIndex(auth.avatarIndex),
        });
        return next();
      } catch (err) {
        this.log.error({ err, 'event.module': 'socket.auth' }, 'Lỗi xác thực kết nối socket');
        return next(new Error('auth_error'));
      }
    });
    this.io.on('connection', (socket) => this.onConnection(socket));
    this.sweeper = setInterval(() => this.sweep(), this.sweepMs);
    this.sweeper.unref?.();
    this.matcher = setInterval(() => this.matchTick(), this.matchTickMs);
    this.matcher.unref?.();
  }

  /** Elo hiện tại của tài khoản theo từng biến thể, chỉ dùng để hiển thị khung avatar. Lỗi thì bỏ qua. */
  async loadDisplayRatings(userId) {
    const out = {};
    if (!this.ratingOf) return out;
    for (const variant of [VARIANT.XIANGQI, VARIANT.JIEQI]) {
      try {
        out[variant] = (await this.ratingOf(userId, variant)) ?? null;
      } catch (err) {
        this.log.error({ err, userId, variant }, 'Không đọc được Elo hiển thị');
      }
    }
    return out;
  }

  dispose() {
    clearInterval(this.sweeper);
    clearInterval(this.matcher);
    for (const room of this.rooms.values()) {
      for (const side of SIDES) clearTimeout(room.timers[side]);
      clearTimeout(room.flagTimer);
    }
  }

  stats() {
    return { rooms: this.rooms.size, players: this.sockets.size, queue: this.queue.length };
  }

  // ---------------------------------------------------------------- tra cứu

  roomOf(playerId) {
    const id = this.playerRoom.get(playerId);
    return id ? this.rooms.get(id) ?? null : null;
  }

  /** Phòng của người chơi nếu ván CHƯA kết thúc. */
  activeRoomOf(playerId) {
    const room = this.roomOf(playerId);
    return room && room.status !== 'over' ? room : null;
  }

  /** Nếu ván cũ đã kết thúc thì tự rời để người chơi bắt đầu ván mới. */
  leaveIfOver(playerId) {
    const room = this.roomOf(playerId);
    if (room && room.status === 'over') this.detach(playerId);
  }

  removeFromQueue(playerId) {
    this.queue = this.queue.filter((e) => e.playerId !== playerId);
  }

  // ------------------------------------------------------------- kết nối

  onConnection(socket) {
    const { playerId } = socket.data;
    this.log.info?.({
      'event.action': 'socket.connect',
      'socket.id': socket.id,
      playerId,
      guest: socket.data.guest === true,
    }, 'Kết nối socket mới');

    // Cùng một playerId kết nối lại: đóng kết nối cũ.
    const prev = this.sockets.get(playerId);
    this.sockets.set(playerId, socket);
    if (prev && prev.id !== socket.id) {
      prev.emit('session:replaced');
      prev.disconnect(true);
      this.stopSpectating(playerId); // kết nối mới chưa ở trong phòng socket.io của phòng đang xem: xem lại bằng room:spectate
    }

    // Giới hạn tần suất (trả lỗi qua ack, bỏ qua gói tin).
    socket.use((packet, next) => {
      const r = socket.data.rate;
      const now = Date.now();
      if (now - r.start > RATE_WINDOW_MS) {
        r.start = now;
        r.count = 0;
      }
      if (++r.count <= RATE_MAX_EVENTS) return next();
      const ack = packet[packet.length - 1];
      if (typeof ack === 'function') ack(fail('rate_limited'));
      return undefined;
    });

    // Đang có ván dở: đưa vào lại phòng và gửi toàn bộ trạng thái.
    const room = this.roomOf(playerId);
    if (room) this.resume(socket, room);

    const on = (event, handler) => {
      socket.on(event, (payload, ack) => {
        const reply = typeof ack === 'function' ? ack : () => {};
        this.log.debug?.({
          'event.action': event,
          'event.category': 'socket',
          'socket.id': socket.id,
          playerId,
        }, `socket ${event}`);
        try {
          handler(asObject(payload), reply);
        } catch (err) {
          this.log.error({
            err, 'event.action': event, 'socket.id': socket.id, playerId,
          }, `Lỗi xử lý sự kiện socket ${event}`);
          reply(fail('internal_error'));
        }
      });
    };

    on('room:create', (p, reply) => this.createRoom(socket, p, reply, VARIANT.XIANGQI));
    on('room:join', (p, reply) => this.joinRoom(socket, p, reply, VARIANT.XIANGQI));
    on('jieqi:create_room', (p, reply) => this.createRoom(socket, p, reply, VARIANT.JIEQI));
    on('jieqi:join_room', (p, reply) => this.joinRoom(socket, p, reply, VARIANT.JIEQI));
    // Ván chỉ bắt đầu khi đủ hai người và cả hai đã bấm Sẵn sàng.
    on('room:ready', (p, reply) => this.handleReady(socket, reply, VARIANT.XIANGQI));
    on('jieqi:ready', (p, reply) => this.handleReady(socket, reply, VARIANT.JIEQI));
    on('room:leave', (p, reply) => this.leaveRoom(socket, reply));
    on('room:spectate', (p, reply) => this.spectate(socket, p, reply, VARIANT.XIANGQI));
    on('jieqi:spectate', (p, reply) => this.spectate(socket, p, reply, VARIANT.JIEQI));
    on('rooms:list', (p, reply) => this.listSpectatableRooms(p, reply));
    on('chat:send', (p, reply) => this.handleChat(socket, p, reply));
    on('queue:join', (p, reply) => this.joinQueue(socket, p, reply, VARIANT.XIANGQI));
    on('jieqi:queue_join', (p, reply) => this.joinQueue(socket, p, reply, VARIANT.JIEQI));
    const leaveQueue = (p, reply) => { this.leaveQueue(playerId); reply(ok()); };
    on('queue:leave', leaveQueue);
    on('jieqi:queue_leave', leaveQueue);
    on('game:move', (p, reply) => this.handleMove(socket, p, reply, VARIANT.XIANGQI));
    on('jieqi:move', (p, reply) => this.handleMove(socket, p, reply, VARIANT.JIEQI));
    on('game:resign', (p, reply) => this.handleResign(socket, reply, VARIANT.XIANGQI));
    on('jieqi:resign', (p, reply) => this.handleResign(socket, reply, VARIANT.JIEQI));
    on('game:draw:offer', (p, reply) => this.handleDrawOffer(socket, reply, VARIANT.XIANGQI));
    on('jieqi:draw_offer', (p, reply) => this.handleDrawOffer(socket, reply, VARIANT.JIEQI));
    on('game:draw:respond', (p, reply) => this.handleDrawRespond(socket, p, reply, VARIANT.XIANGQI));
    on('jieqi:draw_respond', (p, reply) => this.handleDrawRespond(socket, p, reply, VARIANT.JIEQI));
    const sync = (expected, reply) => {
      const r = this.roomOf(playerId);
      if (!r) {
        const watching = this.rooms.get(this.spectating.get(playerId));
        if (!watching || watching.variant !== expected) return reply(fail('not_in_room'));
        return reply(ok({ state: watching.toState(null) }));
      }
      if (r.variant !== expected) return reply(fail('wrong_variant'));
      return reply(ok({ state: r.toState(r.sideOf(playerId)) }));
    };
    on('game:sync', (p, reply) => sync(VARIANT.XIANGQI, reply));
    on('jieqi:sync', (p, reply) => sync(VARIANT.JIEQI, reply));

    socket.on('disconnect', () => this.onDisconnect(socket));
  }

  onDisconnect(socket) {
    const { playerId } = socket.data;
    this.log.info?.({
      'event.action': 'socket.disconnect',
      'socket.id': socket.id,
      playerId,
    }, 'Ngắt kết nối socket');
    // Đã bị kết nối mới thay thế thì bỏ qua.
    if (this.sockets.get(playerId) !== socket) return;
    this.sockets.delete(playerId);
    this.removeFromQueue(playerId);
    this.stopSpectating(playerId);

    const room = this.roomOf(playerId);
    if (!room) return;
    const side = room.sideOf(playerId);
    room.seats[side].connected = false;
    if (room.status === 'over') return;

    // Thông báo cho đối thủ và đếm ngược chờ nối lại.
    this.io.to(room.id).emit('opponent:status', { connected: false, graceMs: this.graceMs });
    clearTimeout(room.timers[side]);
    room.timers[side] = setTimeout(() => {
      room.timers[side] = null;
      if (room.status === 'playing') this.finish(room, opposite(side), 'disconnect');
      else if (room.status === 'waiting') this.detach(playerId);
    }, this.graceMs);
  }

  /** Đưa socket vào lại phòng đang có (nối lại sau khi mất kết nối). */
  resume(socket, room) {
    const { playerId } = socket.data;
    const side = room.sideOf(playerId);
    clearTimeout(room.timers[side]);
    room.timers[side] = null;
    room.seats[side].connected = true;
    socket.join(room.id);
    const state = room.toState(side);
    socket.emit(room.variant === VARIANT.JIEQI ? 'jieqi:state' : 'session:resume', state);
    if (room.chat.length > 0) socket.emit('chat:history', { roomId: room.id, messages: room.chat });
    socket.to(room.id).emit('opponent:status', { connected: true });
    // Mất mạng lúc đang chờ trong phòng ghép nhanh (bị gỡ khỏi hàng đợi): nối lại thì tiếp tục tìm đối thủ.
    this.requeueQuickRoom(room);
  }

  // ------------------------------------------------------------ phòng chơi

  createRoom(socket, payload, reply, forcedVariant = null) {
    const { playerId, name, guest, userId } = socket.data;
    let variant;
    try { variant = normalizeVariant(forcedVariant ?? payload.variant); } catch { return reply(fail('bad_variant')); }
    this.leaveIfOver(playerId);
    if (this.roomOf(playerId)) return reply(fail('already_in_room'));
    let timeControl;
    try {
      timeControl = normalizeTimeControl(payload.timeControl, this.clockLimits);
    } catch {
      return reply(fail('bad_time_control'));
    }
    this.removeFromQueue(playerId);
    this.stopSpectating(playerId);

    const randomSide = !(payload.side === SIDE.RED || payload.side === SIDE.BLACK);
    const side = randomSide ? SIDES[randomInt(2)] : payload.side;
    const room = new Room(generateRoomId((id) => this.rooms.has(id)), timeControl, {
      variant,
      randomSide,
      // Seed do crypto của server sinh; client không bao giờ được quyền cung cấp.
      seed: variant === VARIANT.JIEQI ? randomBytes(16).toString('hex') : null,
    });
    room.seat(side, playerId, name, guest, userId, seatRating(socket.data), seatProfile(socket.data, variant));
    this.rooms.set(room.id, room);
    this.playerRoom.set(playerId, room.id);
    socket.join(room.id);
    return reply(ok({ roomId: room.id, side, state: room.toState(side) }));
  }

  joinRoom(socket, payload, reply, expectedVariant = null) {
    const { playerId, name, guest, userId } = socket.data;
    const roomId = String(payload.roomId ?? '').trim().toUpperCase();
    const room = this.rooms.get(roomId);
    if (!room) return reply(fail('room_not_found'));
    if (expectedVariant && room.variant !== expectedVariant) return reply(fail('wrong_variant'));

    const existing = room.sideOf(playerId);
    if (existing && this.playerRoom.get(playerId) === room.id) {
      this.resume(socket, room);
      return reply(ok({ roomId, side: existing, state: room.toState(existing) }));
    }

    this.leaveIfOver(playerId);
    if (this.roomOf(playerId)) return reply(fail('already_in_room'));
    if (room.isFull || room.status !== 'waiting') return reply(fail('room_full'));
    this.removeFromQueue(playerId);
    this.stopSpectating(playerId);

    const [side] = room.freeSides();
    room.seat(side, playerId, name, guest, userId, seatRating(socket.data), seatProfile(socket.data, room.variant));
    this.playerRoom.set(playerId, room.id);
    socket.join(room.id);
    // Đủ hai người nhưng chưa bắt đầu: chờ cả hai bấm Sẵn sàng (xem handleReady).
    room.resetReady();
    reply(ok({ roomId, side, state: room.toState(side) }));
    return this.emitState(room);
  }

  /** Người chơi bấm Sẵn sàng. Đủ cả hai thì chọn màu (nếu ngẫu nhiên), xếp lại bàn và bắt đầu ván. */
  handleReady(socket, reply, expectedVariant = null) {
    const { playerId } = socket.data;
    const room = this.roomOf(playerId);
    if (!room) return reply(fail('not_in_room'));
    if (expectedVariant && room.variant !== expectedVariant) return reply(fail('wrong_variant'));
    if (room.status !== 'waiting') return reply(fail('not_waiting'));
    const result = this.markReady(room, room.sideOf(playerId), reply);
    if (!result.ok) reply(result);
  }

  /**
   * Đánh dấu một phe sẵn sàng (dùng chung cho người thật và bot). Đủ cả hai thì bắt đầu ván, ngược lại phát trạng thái.
   * `onAccepted(result)` (nếu có) được gọi NGAY TRƯỚC khi phát sự kiện, để handler trả lời socket đúng thứ tự cũ
   * (phản hồi trước, `game:start` sau). Trả về `{ ok: true, ... }` hoặc `{ ok: false, error }` (khi lỗi không gọi `onAccepted`).
   */
  markReady(room, side, onAccepted = null) {
    if (room.status !== 'waiting') return fail('not_waiting');
    if (!room.isFull) return fail('opponent_missing');
    room.ready[side] = true;
    if (room.allReady) {
      const result = ok();
      onAccepted?.(result);
      this.startGame(room);
      return result;
    }
    const result = ok({ state: room.toState(side) });
    onAccepted?.(result);
    this.emitState(room);
    return result;
  }

  /** Gửi trạng thái phòng cho hai người chơi và khán giả. */
  emitState(room) {
    const jieqi = room.variant === VARIANT.JIEQI;
    const playerEvent = jieqi ? 'jieqi:state' : 'game:start';
    for (const side of SIDES) {
      const seat = room.seats[side];
      if (seat) this.sockets.get(seat.playerId)?.emit(playerEvent, room.toState(side));
    }
    for (const pid of room.spectators.keys()) {
      this.sockets.get(pid)?.emit(jieqi ? 'jieqi:state' : 'spectate:state', room.toState(null));
    }
  }

  /**
   * Xếp hàng ghép trận. Chỉ ghép với người chọn CÙNG mức thời gian, và ưu tiên người có Elo gần nhất:
   * cửa sổ ghép ban đầu là ±matchmaking.baseWindow điểm, nới thêm growthPerSec điểm mỗi giây chờ (nên không ai chờ mãi).
   * Khách (không có Elo) ghép với khách; khách và tài khoản chỉ ghép với nhau khi một bên đã chờ quá guestAfterMs
   * (ván đó không tính điểm). Việc ghép lại được thử mỗi matchTickMs vì cửa sổ nới dần theo thời gian chờ.
   */
  async joinQueue(socket, payload, reply, forcedVariant = null) {
    try {
      const { playerId, userId, guest } = socket.data;
      let variant;
      try { variant = normalizeVariant(forcedVariant ?? payload.variant); } catch { return reply(fail('bad_variant')); }
      this.leaveIfOver(playerId);
      if (this.roomOf(playerId)) return reply(fail('already_in_room'));
      let timeControl;
      try {
        timeControl = normalizeTimeControl(payload.timeControl, this.clockLimits);
      } catch {
        return reply(fail('bad_time_control'));
      }
      // Variant là một phần của khoá để hai hàng đợi tuyệt đối không ghép chéo.
      const key = `${variant}:${timeControlKey(timeControl)}`;
      this.removeFromQueue(playerId);

      // Khách cũng có điểm Elo (do client lưu tại máy, gửi lên khi kết nối) để ghép trận theo Elo
      // và cộng/trừ điểm y như tài khoản. Server KHÔNG lưu điểm khách, chỉ dùng trong phiên này.
      let rating = guest ? (socket.data.guestRating ?? DEFAULT_RATING) : DEFAULT_RATING;
      if (!guest && userId && this.ratingOf) {
        try {
          rating = (await this.ratingOf(userId, variant)) ?? DEFAULT_RATING;
          // Làm tươi Elo hiển thị (khung avatar) cho các lần vào phòng bằng mã sau này.
          (socket.data.displayRatings ??= {})[variant] = rating;
        } catch (err) {
          this.log.error({ err, userId, variant }, 'Không đọc được Elo, dùng điểm mặc định');
        }
      }
      if (this.sockets.get(playerId) !== socket) return undefined;
      this.leaveIfOver(playerId);
      if (this.roomOf(playerId)) return reply(fail('already_in_room'));
      this.removeFromQueue(playerId);
      this.stopSpectating(playerId);

      const entry = this.queueEntry(playerId, { key, variant, timeControl, rating });
      this.queue.push(entry);
      const responseVariant = variant === VARIANT.JIEQI ? { variant } : {};
      // Có người đang chờ trong phòng ghép nhanh phù hợp: vào thẳng phòng của họ.
      const room = this.matchEntry(entry);
      if (room) {
        reply(ok({ matched: true, roomId: room.id, side: room.sideOf(playerId), ...responseVariant }));
        return this.announce(room);
      }
      // Chưa có ai: tự mở phòng ghép nhanh và chờ trong đó (người sau tìm thấy phòng này, hoặc bot vào khi tới hạn).
      const own = this.openQuickRoom(socket, entry);
      const side = own.sideOf(playerId);
      return reply(ok({ matched: false, roomId: own.id, side, state: own.toState(side), ...responseVariant }));
    } catch (err) {
      this.log.error({ err, 'event.action': 'queue:join', playerId }, 'Lỗi khi tham gia hàng đợi ghép trận');
      return reply(fail('internal_error'));
    }
  }

  /** Cửa sổ chênh lệch Elo chấp nhận được của một người đang chờ. */
  matchWindow(entry, now) {
    const { baseWindow, growthPerSec } = this.matchmaking;
    return baseWindow + (growthPerSec * Math.max(0, now - entry.joinedAt)) / 1000;
  }

  /** Hai người đang chờ có được ghép với nhau ở thời điểm [now] không (cùng mức thời gian do người gọi đảm bảo). */
  compatible(a, b, now) {
    if (a.rating === null && b.rating === null) return true;
    if (a.rating !== null && b.rating !== null) {
      return Math.abs(a.rating - b.rating) <= Math.max(this.matchWindow(a, now), this.matchWindow(b, now));
    }
    const { guestAfterMs } = this.matchmaking;
    return now - a.joinedAt >= guestAfterMs || now - b.joinedAt >= guestAfterMs;
  }

  /** Độ "xa" giữa hai người để chọn đối thủ gần nhất (khách-khách = 0, khách-tài khoản = rất xa). */
  matchDistance(a, b) {
    if (a.rating === null && b.rating === null) return 0;
    if (a.rating === null || b.rating === null) return 1_000_000;
    return Math.abs(a.rating - b.rating);
  }

  /**
   * Mục chờ ghép trận. Cờ Tướng + có bot: hẹn giờ cho bot vào nếu tới hạn mà vẫn chờ một mình (xem matchTick).
   * Luôn gắn hạn kể cả khi pool đang tạm ngừng: botTick kiểm canStart() lúc tới hạn, nên pool hồi phục
   * trong lúc người này chờ thì bot vẫn vào được.
   */
  queueEntry(playerId, { key, variant, timeControl, rating, roomId = undefined }) {
    const entry = { playerId, key, variant, timeControl, rating, joinedAt: this.now() };
    if (roomId) entry.roomId = roomId;
    if (variant === VARIANT.XIANGQI && this.bots) entry.botAt = this.bots.pickDeadline(this.now());
    return entry;
  }

  /** Phòng ghép nhanh của [entry] nếu người đó vẫn đang ngồi MỘT MÌNH trong đó chờ đối thủ. */
  ownQuickRoom(entry) {
    if (!entry.roomId) return null;
    const room = this.rooms.get(entry.roomId);
    if (!room?.quick || room.status !== 'waiting' || room.isFull) return null;
    return this.roomOf(entry.playerId) === room ? room : null;
  }

  /**
   * Mở phòng ghép nhanh cho [entry] và ngồi vào đó. Phòng giống phòng tạo bằng mã (chọn màu ngẫu nhiên khi bắt đầu),
   * thêm cờ nội bộ `quick` để người ghép sau tìm thấy và để người còn lại được xếp hàng lại khi đối thủ rời đi.
   */
  openQuickRoom(socket, entry) {
    const d = socket.data;
    const room = new Room(generateRoomId((id) => this.rooms.has(id)), entry.timeControl, {
      variant: entry.variant,
      randomSide: true,
      seed: entry.variant === VARIANT.JIEQI ? randomBytes(16).toString('hex') : null,
    });
    // Cờ nội bộ: toState/publicSeat chỉ chép trường cố định nên không ra payload.
    room.quick = { key: entry.key, timeControl: entry.timeControl };
    room.seat(SIDES[randomInt(2)], d.playerId, d.name, d.guest, d.userId, entry.rating, seatProfile(d, entry.variant));
    this.rooms.set(room.id, room);
    this.playerRoom.set(d.playerId, room.id);
    socket.join(room.id);
    entry.roomId = room.id;
    return room;
  }

  /**
   * Người đang ngồi một mình trong phòng ghép nhanh còn kết nối: đưa lại vào hàng đợi (hạn bot mới).
   * Gọi khi đối thủ rời phòng trước khi ván bắt đầu, hoặc khi người đó nối lại sau khi mất mạng.
   */
  requeueQuickRoom(room) {
    if (!room?.quick || room.status !== 'waiting' || room.isFull) return;
    const seat = SIDES.map((s) => room.seats[s]).find(Boolean);
    if (!seat || seat.bot || !this.sockets.has(seat.playerId)) return;
    if (this.playerRoom.get(seat.playerId) !== room.id) return;
    if (this.queue.some((e) => e.playerId === seat.playerId)) return;
    this.queue.push(this.queueEntry(seat.playerId, {
      key: room.quick.key, variant: room.variant, timeControl: room.quick.timeControl, rating: seat.rating,
      roomId: room.id,
    }));
  }

  /** Rời hàng đợi (`queue:leave`). Đang ngồi một mình trong phòng ghép nhanh thì rời luôn phòng đó. */
  leaveQueue(playerId) {
    const entry = this.queue.find((e) => e.playerId === playerId);
    this.removeFromQueue(playerId);
    const room = this.roomOf(playerId);
    if (room?.quick && room.status === 'waiting' && (!entry || entry.roomId === room.id)) this.detach(playerId);
  }

  /** Bỏ khỏi hàng đợi người đã ngắt kết nối hoặc đã vào ván khác (ngồi chờ trong phòng ghép nhanh của mình thì giữ). */
  purgeQueue() {
    this.queue = this.queue.filter((e) => {
      if (!this.sockets.has(e.playerId)) return false;
      this.leaveIfOver(e.playerId);
      if (this.ownQuickRoom(e)) return true;
      return !this.roomOf(e.playerId);
    });
  }

  /**
   * Tìm đối thủ phù hợp nhất cho [entry]. Có thì xếp hai người vào chung MỘT phòng (chưa phát sự kiện) và trả về phòng:
   * người đã có phòng ghép nhanh làm chủ phòng (cả hai có thì người chờ lâu hơn), người kia chuyển sang phòng đó.
   */
  matchEntry(entry) {
    this.purgeQueue();
    const now = this.now();
    let best = null;
    for (const other of this.queue) {
      if (other === entry || other.key !== entry.key || other.playerId === entry.playerId) continue;
      if (!this.compatible(entry, other, now)) continue;
      const d = this.matchDistance(entry, other);
      if (!best || d < best.d) best = { other, d };
    }
    if (!best) return null;
    this.queue = this.queue.filter((e) => e !== entry && e !== best.other);

    const hostRooms = [entry, best.other]
      .map((e) => ({ e, room: this.ownQuickRoom(e) }))
      .filter((x) => x.room)
      .sort((x, y) => x.e.joinedAt - y.e.joinedAt);
    if (hostRooms.length > 0) {
      const { e: host, room } = hostRooms[0];
      const guest = host === entry ? best.other : entry;
      this.moveIntoQuickRoom(guest, room);
      return room;
    }

    const room = new Room(generateRoomId((id) => this.rooms.has(id)), entry.timeControl, {
      variant: entry.variant,
      randomSide: true,
      seed: entry.variant === VARIANT.JIEQI ? randomBytes(16).toString('hex') : null,
    });
    const socks = [this.sockets.get(entry.playerId), this.sockets.get(best.other.playerId)];
    const byId = new Map([[entry.playerId, entry.rating], [best.other.playerId, best.other.rating]]);
    const [first, second] = randomInt(2) === 0 ? socks : [socks[1], socks[0]];
    for (const [side, s] of [[SIDE.RED, first], [SIDE.BLACK, second]]) {
      const d = s.data;
      room.seat(side, d.playerId, d.name, d.guest, d.userId, byId.get(d.playerId), seatProfile(d, entry.variant));
    }
    this.rooms.set(room.id, room);
    for (const s of [first, second]) {
      this.playerRoom.set(s.data.playerId, room.id);
      s.join(room.id);
    }
    return room;
  }

  /**
   * Chuyển người của [entry] vào ghế trống của phòng ghép nhanh [room]. Người đó đang chờ trong phòng ghép nhanh riêng
   * (ghép ở matchTick) thì phòng cũ bị bỏ; client nhận `match:found` + trạng thái mang mã phòng mới.
   */
  moveIntoQuickRoom(entry, room) {
    const socket = this.sockets.get(entry.playerId);
    const d = socket.data;
    const old = this.ownQuickRoom(entry);
    if (old && old !== room) {
      const oldSide = old.sideOf(d.playerId);
      clearTimeout(old.timers[oldSide]);
      old.timers[oldSide] = null;
      old.seats[oldSide] = null;
      this.playerRoom.delete(d.playerId);
      socket.leave(old.id);
      this.dropRoom(old);
    }
    const [side] = room.freeSides();
    room.seat(side, d.playerId, d.name, d.guest, d.userId, entry.rating, seatProfile(d, room.variant));
    room.resetReady();
    this.playerRoom.set(d.playerId, room.id);
    socket.join(room.id);
  }

  /** Báo cho hai người đã được ghép rồi bắt đầu ván. */
  announce(room) {
    for (const side of SIDES) {
      const event = room.variant === VARIANT.JIEQI ? 'jieqi:match_found' : 'match:found';
      this.sockets.get(room.seats[side].playerId)?.emit(event, { roomId: room.id, side, variant: room.variant });
    }
    // Chưa bắt đầu ván: chờ cả hai bấm Sẵn sàng.
    this.emitState(room);
  }

  /** Thử ghép lại những người đang chờ (cửa sổ Elo nới dần theo thời gian chờ). Gọi định kỳ. */
  matchTick() {
    this.purgeQueue();
    for (const entry of [...this.queue]) {
      if (!this.queue.includes(entry)) continue;
      const room = this.matchEntry(entry);
      if (room) this.announce(room);
    }
    this.botTick();
  }

  /**
   * Cho bot vào với người đã chờ tới hạn `entry.botAt` mà vẫn ĐỨNG MỘT MÌNH trong hàng đợi cùng `entry.key`.
   * Có người thật cùng khoá thì để cơ chế ghép người-người xử lý. Gọi cuối matchTick (độ phân giải = matchTickMs).
   */
  botTick() {
    if (!this.bots) return;
    const now = this.now();
    for (const entry of [...this.queue]) {
      if (entry.botAt === undefined || entry.botAt > now) continue;
      if (!this.queue.includes(entry)) continue;
      if (this.queue.some((e) => e !== entry && e.key === entry.key)) continue;
      if (!this.bots.canStart()) return;
      const room = this.bots.startFor(entry);
      if (room) this.announce(room);
    }
  }

  startGame(room) {
    // Cả hai đã sẵn sàng: chọn màu ngẫu nhiên (nếu phòng chọn vậy) rồi xếp lại bàn cờ.
    if (room.randomSide && randomInt(2) === 1) room.swapSeats();
    room.rearrange(room.variant === VARIANT.JIEQI ? randomBytes(16).toString('hex') : null);
    room.resetReady();
    room.status = 'playing';
    room.startedAt = Date.now();
    // KHÔNG bắt đầu đồng hồ ngay - chờ nước đi đầu tiên
    // room.clock?.start(SIDE.RED);
    this.scheduleFlag(room);
    this.emitState(room);
    // Sau swapSeats nên phe của bot đã chốt.
    this.bots?.onRoomChanged(room, 'started');
  }

  /** Hẹn giờ phát hiện bên đang chạy hết giờ. Đồng hồ do SERVER tính, không tin client. */
  scheduleFlag(room) {
    clearTimeout(room.flagTimer);
    room.flagTimer = null;
    if (!room.clock || room.status !== 'playing') return;
    const ms = room.clock.msUntilFlag();
    if (!Number.isFinite(ms)) return;
    room.flagTimer = setTimeout(() => this.onFlag(room), ms + 5);
  }

  onFlag(room) {
    room.flagTimer = null;
    if (room.status !== 'playing' || !room.clock) return;
    room.clock.tick();
    const side = room.clock.running;
    if (side && room.clock.isExpired(side)) this.finish(room, opposite(side), 'timeout');
    else this.scheduleFlag(room);
  }

  leaveRoom(socket, reply) {
    const { playerId } = socket.data;
    const room = this.roomOf(playerId);
    if (!room) {
      this.stopSpectating(playerId); // đang xem thì chỉ thôi xem
      return reply(ok());
    }
    if (room.status === 'playing') {
      this.finish(room, opposite(room.sideOf(playerId)), 'resign');
    }
    this.detach(playerId);
    return reply(ok());
  }

  /** Gỡ người chơi khỏi phòng; phòng không còn ai thì xoá. */
  detach(playerId) {
    const room = this.roomOf(playerId);
    if (!room) return;
    // Rời phòng ghép nhanh đang chờ thì cũng thôi tìm đối thủ.
    this.removeFromQueue(playerId);
    const side = room.sideOf(playerId);
    clearTimeout(room.timers[side]);
    room.timers[side] = null;
    this.playerRoom.delete(playerId);
    this.sockets.get(playerId)?.leave(room.id);
    // Chưa bắt đầu: nhả ghế để người khác vào được và huỷ trạng thái sẵn sàng của cả hai.
    const waiting = room.status === 'waiting';
    if (waiting) {
      room.seats[side] = null;
      room.resetReady();
    }

    const anyoneLeft = SIDES.some((s) => {
      const seat = room.seats[s];
      return seat && this.playerRoom.get(seat.playerId) === room.id;
    });
    if (!anyoneLeft) this.dropRoom(room);
    else if (waiting) {
      this.emitState(room);
      // Phòng ghép nhanh: đối thủ rời trước khi bắt đầu thì người còn lại tiếp tục tìm đối thủ (hoặc chờ bot).
      this.requeueQuickRoom(room);
    }
  }

  /** Xoá phòng; khán giả còn lại được báo để app đóng màn hình xem. */
  dropRoom(room) {
    this.bots?.release(room); // idempotent: phòng đang chờ có bot bị xoá cũng dọn bot
    for (const pid of [...room.spectators.keys()]) {
      this.sockets.get(pid)?.emit('spectate:closed', { roomId: room.id });
      this.stopSpectating(pid);
    }
    this.rooms.delete(room.id);
  }

  // ------------------------------------------------- khán giả và chat

  /**
   * Liệt kê tối đa 50 ván đang chơi và còn chỗ cho khán giả. Cả phòng ghép nhanh lẫn phòng tạo bằng mã
   * đều nằm trong `rooms`, nên cùng xuất hiện mà không cần tin dữ liệu do client cung cấp.
   */
  listSpectatableRooms(payload, reply) {
    let variant;
    try {
      variant = normalizeVariant(payload.variant);
    } catch {
      return reply(fail('bad_variant'));
    }
    const rooms = [...this.rooms.values()]
      .filter((room) => room.variant === variant
        && room.status === 'playing'
        && room.isFull
        && room.spectators.size < MAX_SPECTATORS)
      .sort((a, b) => b.spectators.size - a.spectators.size
        || (b.startedAt ?? 0) - (a.startedAt ?? 0)
        || a.id.localeCompare(b.id))
      .slice(0, 50)
      .map((room) => room.toSpectatableRoom());
    return reply(ok({ rooms }));
  }

  /**
   * Xem một phòng bằng mã. Danh sách công khai chỉ đưa ra các phòng đang chơi; mã nhập trực tiếp vẫn cho phép xem
   * phòng đang chờ hoặc vừa kết thúc. Khán giả nhận mọi sự kiện của
   * phòng (nước đi, kết quả, chat) nhưng không đi quân được. Khách xem được nhưng không chat được (cần tài khoản).
   */
  spectate(socket, payload, reply, expectedVariant = null) {
    const { playerId, name, guest, userId } = socket.data;
    const roomId = String(payload.roomId ?? '').trim().toUpperCase();
    const room = this.rooms.get(roomId);
    if (!room) return reply(fail('room_not_found'));
    if (expectedVariant && room.variant !== expectedVariant) return reply(fail('wrong_variant'));
    this.leaveIfOver(playerId);
    if (this.roomOf(playerId)) return reply(fail('already_in_room'));
    const already = this.spectating.get(playerId) === roomId;
    if (!already && room.spectators.size >= MAX_SPECTATORS) return reply(fail('too_many_spectators'));
    this.removeFromQueue(playerId);
    if (!already) this.stopSpectating(playerId); // đang xem phòng khác thì chuyển sang
    room.spectators.set(playerId, { name, guest, userId });
    this.spectating.set(playerId, roomId);
    socket.join(roomId);
    this.emitSpectators(room);
    return reply(ok({
      roomId, state: room.toState(null), chat: room.chat, spectators: room.spectators.size,
    }));
  }

  stopSpectating(playerId) {
    const roomId = this.spectating.get(playerId);
    if (!roomId) return;
    this.spectating.delete(playerId);
    this.sockets.get(playerId)?.leave(roomId);
    const room = this.rooms.get(roomId);
    if (room?.spectators.delete(playerId)) this.emitSpectators(room);
  }

  emitSpectators(room) {
    this.io.to(room.id).emit('room:spectators', { roomId: room.id, count: room.spectators.size });
  }

  /** Gửi tin nhắn vào phòng: người chơi (kể cả khách) hoặc khán giả có tài khoản. */
  handleChat(socket, payload, reply) {
    const { playerId, name, guest } = socket.data;
    let room = this.roomOf(playerId);
    let role = room ? room.sideOf(playerId) : null;
    if (!room) {
      const watching = this.spectating.get(playerId);
      room = watching ? this.rooms.get(watching) ?? null : null;
      role = 'spectator';
    }
    if (!room) return reply(fail('not_in_room'));
    if (role === 'spectator' && guest) return reply(fail('login_required'));

    const text = cleanChat(payload.text);
    if (text === '') return reply(fail('empty_message'));
    if ([...text].length > CHAT_MAX_CHARS) return reply(fail('message_too_long'));

    const now = this.now();
    const times = (socket.data.chatTimes ??= []).filter((t) => now - t < CHAT_RATE.windowMs);
    if (times.length >= CHAT_RATE.max) return reply(fail('chat_rate_limited'));
    times.push(now);
    socket.data.chatTimes = times;

    const msg = { id: ++room.chatSeq, roomId: room.id, from: { name, role, guest }, text, at: now };
    room.chat.push(msg);
    if (room.chat.length > CHAT_HISTORY) room.chat.shift();
    this.io.to(room.id).emit('chat:message', msg);
    return reply(ok({ id: msg.id }));
  }

  // ----------------------------------------------------------- ván cờ

  /** Lấy phòng đang chơi + phe của người gửi, hoặc trả lỗi. */
  playing(socket, reply, expectedVariant = null) {
    const { playerId } = socket.data;
    const room = this.roomOf(playerId);
    if (!room || room.status !== 'playing') {
      reply(fail('not_playing'));
      return null;
    }
    if (expectedVariant && room.variant !== expectedVariant) {
      reply(fail('wrong_variant'));
      return null;
    }
    return { room, side: room.sideOf(playerId) };
  }

  handleMove(socket, payload, reply, expectedVariant = null) {
    const ctx = this.playing(socket, reply, expectedVariant);
    if (!ctx) return;
    const result = this.performMove(ctx.room, ctx.side, payload.from, payload.to, reply);
    if (!result.ok) reply(result);
  }

  /**
   * Đi một nước cho `side` trong `room` (dùng chung cho người thật và bot). Kiểm lượt, đồng hồ, toạ độ và luật bằng
   * engine của server; hợp lệ thì phát nước đi cho phòng và kết thúc ván nếu nước đó kết thúc ván.
   * `from`/`to` là `{ col, row }` chưa tin cậy (được kiểm bằng parsePos). `onAccepted(result)` (nếu có) được gọi ngay
   * sau khi phát nước đi và TRƯỚC khi kết thúc ván, giữ đúng thứ tự cũ: `game:move` → phản hồi → `game:over`.
   * Trả `{ ok: true }` hoặc `{ ok: false, error }` (khi lỗi không gọi `onAccepted`).
   */
  performMove(room, side, from, to, onAccepted = null) {
    if (room.status !== 'playing') return fail('not_playing');
    if (room.game.turn !== side) return fail('not_your_turn');

    // Nước đi đầu tiên: bắt đầu đồng hồ
    const isFirstMove = room.game.history.length === 0;
    if (isFirstMove && room.clock) {
      room.clock.start(side);
    }

    if (room.clock) {
      room.clock.tick();
      if (room.clock.isExpired(side)) {
        this.finish(room, opposite(side), 'timeout');
        return fail('time_expired');
      }
    }

    const fromPos = parsePos(from);
    const toPos = parsePos(to);
    if (!fromPos || !toPos) return fail('bad_payload');
    const record = room.game.play(fromPos, toPos);
    if (!record) return fail('illegal_move');

    room.moveTimes.push(Date.now() - room.startedAt);
    room.clock?.press();
    this.scheduleFlag(room);
    room.drawOfferFrom = null;

    const common = {
      roomId: room.id,
      moveNumber: room.game.history.length,
      turn: room.game.turn,
      isCheck: room.game.isCheck,
      repetitions: room.game.repetitionCount,
      clock: room.clock ? room.clock.snapshot() : null,
    };
    if (room.variant === VARIANT.JIEQI) {
      // Không broadcast một payload chung: loại quân úp bị ăn chỉ tới người ăn.
      for (const viewerSide of SIDES) {
        const pid = room.seats[viewerSide]?.playerId;
        this.sockets.get(pid)?.emit('jieqi:moved', { ...room.moveForViewer(record, viewerSide, common.moveNumber), ...common });
      }
      for (const pid of room.spectators.keys()) {
        this.sockets.get(pid)?.emit('jieqi:moved', { ...room.moveForViewer(record, null, common.moveNumber), ...common });
      }
    } else {
      this.io.to(room.id).emit('game:move', {
        ...common,
        from: record.from,
        to: record.to,
        pieceId: record.piece.id,
        capturedId: record.captured?.id ?? null,
        givesCheck: record.givesCheck,
      });
    }
    const result = ok();
    onAccepted?.(result);
    if (room.game.isOver) this.finish(room, room.game.result, room.game.endReason);
    else this.bots?.onRoomChanged(room, 'moved');
    return result;
  }

  handleResign(socket, reply, expectedVariant = null) {
    const ctx = this.playing(socket, reply, expectedVariant);
    if (!ctx) return;
    this.finish(ctx.room, opposite(ctx.side), 'resign');
    reply(ok());
  }

  handleDrawOffer(socket, reply, expectedVariant = null) {
    const ctx = this.playing(socket, reply, expectedVariant);
    if (!ctx) return;
    reply(this.offerDraw(ctx.room, ctx.side));
  }

  /**
   * `side` xin hoà. Nếu đối phương đang xin hoà thì coi như đồng ý (kết thúc ván hoà). Sự kiện được phát trước,
   * kết quả trả về để handler phản hồi sau, giữ thứ tự cũ. Trả `{ ok: true }` hoặc `{ ok: false, error }`.
   */
  offerDraw(room, side) {
    if (room.status !== 'playing') return fail('not_playing');
    if (room.drawOfferFrom === side) return fail('already_offered');
    if (room.drawOfferFrom === opposite(side)) {
      this.finish(room, 'draw', 'agreement');
      return ok();
    }
    room.drawOfferFrom = side;
    this.io.to(room.id).emit(room.variant === VARIANT.JIEQI ? 'jieqi:draw_offered' : 'game:draw:offered', { roomId: room.id, from: side });
    this.bots?.onRoomChanged(room, 'draw_offered');
    return ok();
  }

  handleDrawRespond(socket, payload, reply, expectedVariant = null) {
    const ctx = this.playing(socket, reply, expectedVariant);
    if (!ctx) return;
    reply(this.respondDraw(ctx.room, ctx.side, payload.accept === true));
  }

  /**
   * `side` trả lời lời xin hoà của đối phương (dùng chung cho người thật và bot). Chỉ `accept === true` mới là đồng ý.
   * Trả `{ ok: true }` hoặc `{ ok: false, error }`.
   */
  respondDraw(room, side, accept) {
    if (room.status !== 'playing') return fail('not_playing');
    if (room.drawOfferFrom !== opposite(side)) return fail('no_draw_offer');
    if (accept === true) {
      this.finish(room, 'draw', 'agreement');
    } else {
      room.drawOfferFrom = null;
      this.io.to(room.id).emit(room.variant === VARIANT.JIEQI ? 'jieqi:draw_declined' : 'game:draw:declined', { roomId: room.id, by: side });
    }
    return ok();
  }

  /** Kết thúc ván: result là phe thắng ('red' | 'black') hoặc 'draw'. */
  finish(room, result, reason) {
    if (room.status === 'over') return;
    if (!room.game.isOver) room.game.forceEnd(result, reason);
    room.status = 'over';
    room.endedAt = Date.now();
    room.drawOfferFrom = null;
    for (const side of SIDES) {
      clearTimeout(room.timers[side]);
      room.timers[side] = null;
    }
    room.clock?.stop();
    clearTimeout(room.flagTimer);
    room.flagTimer = null;
    // Bot (nếu có) huỷ timer và trả tài nguyên ngay khi ván kết thúc.
    this.bots?.onRoomChanged(room, 'over');
    // Lưu ván vào CSDL ở nền; không chờ để việc báo kết quả không bị chậm.
    // Ghi xong (và đã cập nhật Elo) thì báo điểm mới cho hai bên; ván không tính điểm vẫn gửi rated:false để app thôi chờ.
    this.recorder?.record(room.toRecord(), (saved) => {
      const r = saved?.rating ?? null;
      // Cập nhật Elo hiển thị (khung avatar) của tài khoản để ván tiếp theo vào phòng bằng mã dùng điểm mới,
      // không phải chờ kết nối lại. Chỉ tài khoản có điểm mới (khách không có dòng rating trên server).
      for (const side of SIDES) {
        const after = r?.[side]?.after;
        const seat = room.seats[side];
        if (!seat || seat.guest || !Number.isFinite(after)) continue;
        const data = this.sockets.get(seat.playerId)?.data;
        if (data) (data.displayRatings ??= {})[room.variant] = after;
      }
      this.io.to(room.id).emit('game:rating', {
        roomId: room.id,
        gameId: room.gameId,
        ...(room.variant === VARIANT.JIEQI ? { variant: room.variant } : {}),
        rated: r !== null,
        red: r?.red ?? null,
        black: r?.black ?? null,
      });
    });
    const over = {
      roomId: room.id,
      gameId: room.gameId,
      result: room.game.result,
      reason: room.game.endReason,
      clock: room.clock ? room.clock.snapshot() : null,
      // Điểm Elo (lúc vào ván) của hai bên, kèm cờ guest. Dùng cho khách TỰ tính/lưu điểm tại máy:
      // server không tính điểm cho khách nhưng vẫn báo điểm đối thủ để client cộng/trừ y như tài khoản.
      ratings: {
        red: room.seats.red ? { rating: room.seats.red.rating, guest: room.seats.red.guest } : null,
        black: room.seats.black ? { rating: room.seats.black.rating, guest: room.seats.black.guest } : null,
      },
    };
    if (room.variant === VARIANT.JIEQI) {
      // Kết thúc ván không giải mật seed, bàn đầy đủ hay quân úp đã bị ăn.
      this.io.to(room.id).emit('jieqi:game_over', {
        ...over,
        variant: room.variant,
      });
    } else {
      this.io.to(room.id).emit('game:over', over);
    }
  }

  /** Dọn phòng bị bỏ quên: chờ quá 30 phút, hoặc đã kết thúc quá 1 giờ. */
  sweep() {
    const now = Date.now();
    for (const room of [...this.rooms.values()]) {
      const staleWaiting = room.status === 'waiting' && now - room.createdAt > 30 * 60_000;
      const staleOver = room.status === 'over' && now - room.endedAt > 60 * 60_000;
      if (!staleWaiting && !staleOver) continue;
      for (const side of SIDES) {
        const seat = room.seats[side];
        if (seat) this.detach(seat.playerId);
      }
      this.dropRoom(room);
    }
  }
}
