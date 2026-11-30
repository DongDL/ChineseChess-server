import { createHash, randomInt, randomUUID } from 'node:crypto';
import { XiangqiGame, SIDE, VARIANT, opposite, redactBoard, serializeBoard } from './engine.js';
import { GameClock } from './clock.js';

export const SIDES = [SIDE.RED, SIDE.BLACK];
export const VARIANTS = [VARIANT.XIANGQI, VARIANT.JIEQI];
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function normalizeVariant(value, fallback = VARIANT.XIANGQI) {
  const variant = value ?? fallback;
  if (!VARIANTS.includes(variant)) throw new RangeError('bad_variant');
  return variant;
}

export function generateRoomId(exists) {
  let id;
  do { id = Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join(''); } while (exists(id));
  return id;
}

/**
 * Thông tin công khai của một ghế. Mọi ghế (tài khoản, khách, bot) luôn có ĐỦ cùng một bộ khoá để
 * không phân biệt được bot qua hình dạng payload.
 *
 * - `rating`: Elo của biến thể phòng (điểm ghép trận, hoặc điểm hiển thị nạp lúc kết nối), null nếu không có.
 *   Chỉ để client chọn khung avatar; khách thì client vẫn hiện khung thấp nhất.
 * - `avatarUrl`: ảnh hồ sơ của TÀI KHOẢN lấy từ CSDL (không bao giờ từ client), chỉ `https://`.
 * - `avatarIndex`: chỉ số avatar mặc định 0..11 khách tự chọn tại máy (server không lưu CSDL).
 */
const publicSeat = (seat) => seat ? {
  name: seat.name,
  connected: seat.connected,
  guest: seat.guest,
  rating: seat.rating ?? seat.displayRating ?? null,
  avatarUrl: seat.avatarUrl ?? null,
  avatarIndex: seat.avatarIndex ?? null,
} : null;

/** Số avatar mặc định có trong app client (assets/images/defaultAvatar/avatar_chess_01..12.png). */
export const AVATAR_COUNT = 12;

/**
 * Chỉ số avatar mặc định khách gửi qua `auth.avatarIndex`. Chỉ nhận số nguyên 0..11, sai thì null
 * (client tự chọn avatar theo hash). Chỉ giữ trong bộ nhớ phòng, KHÔNG ghi CSDL.
 */
export function cleanAvatarIndex(value) {
  return Number.isInteger(value) && value >= 0 && value < AVATAR_COUNT ? value : null;
}

/** Ảnh hồ sơ tài khoản: chỉ `https://` và tối đa 500 ký tự (cùng quy tắc với `cleanAvatar` của oauth.js). */
export function cleanAvatarUrl(u) {
  return typeof u === 'string' && u.startsWith('https://') && u.length <= 500 ? u : null;
}

/**
 * Phần hiển thị của ghế (khung avatar + ảnh) lấy từ dữ liệu kết nối `socket.data` cho biến thể [variant].
 * Tài khoản: Elo hiển thị + ảnh hồ sơ từ CSDL. Khách: chỉ số avatar mặc định đã làm sạch.
 */
export function seatProfile(data, variant) {
  return {
    displayRating: data.guest ? null : (data.displayRatings?.[variant] ?? null),
    avatarUrl: data.guest ? null : (data.avatarUrl ?? null),
    avatarIndex: data.guest ? (data.avatarIndex ?? null) : null,
  };
}

/** Băm seed bí mật để lưu dấu vết audit nội bộ cùng bản ghi ván. */
export const seedCommitment = (seed) => createHash('sha256').update(String(seed), 'utf8').digest('hex');

export class Room {
  constructor(id, timeControl = null, { variant = VARIANT.XIANGQI, seed = null, randomSide = false } = {}) {
    this.id = id;
    this.randomSide = randomSide;
    this.ready = { red: false, black: false };
    this.gameId = randomUUID();
    this.variant = normalizeVariant(variant);
    this.seed = this.variant === VARIANT.JIEQI ? String(seed) : null;
    if (this.variant === VARIANT.JIEQI && !/^[0-9a-f]{32}$/.test(this.seed)) {
      throw new RangeError('bad_jieqi_seed');
    }
    this.seedHash = this.variant === VARIANT.JIEQI ? seedCommitment(this.seed) : null;
    this.startedAt = null;
    this.moveTimes = [];
    this.game = this.variant === VARIANT.JIEQI ? XiangqiGame.jieqiSecure(this.seed) : new XiangqiGame();
    this.clock = timeControl ? new GameClock(timeControl) : null;
    this.flagTimer = null;
    this.seats = { red: null, black: null };
    this.status = 'waiting';
    this.drawOfferFrom = null;
    this.timers = { red: null, black: null };
    this.createdAt = Date.now();
    this.endedAt = null;
    this.spectators = new Map();
    this.chat = [];
    this.chatSeq = 0;
  }

  sideOf(playerId) { return SIDES.find((s) => this.seats[s]?.playerId === playerId) ?? null; }
  get isFull() { return this.seats.red !== null && this.seats.black !== null; }
  freeSides() { return SIDES.filter((s) => this.seats[s] === null); }
  /**
   * Xếp người vào ghế. [rating] là điểm dùng để tính Elo/ghi ván (giữ nguyên ý nghĩa cũ).
   * [profile] chỉ phục vụ hiển thị: `displayRating` (Elo hiển thị khi [rating] null), `avatarUrl`, `avatarIndex`.
   */
  seat(side, playerId, name, guest = true, userId = null, rating = null,
    { displayRating = null, avatarUrl = null, avatarIndex = null } = {}) {
    this.seats[side] = {
      playerId, name, guest, userId, rating, displayRating, avatarUrl, avatarIndex, connected: true,
    };
  }
  opponentOf(side) { return opposite(side); }

  /** Phe chỉ được chốt khi ván bắt đầu (cả hai đã sẵn sàng) nếu phòng chọn màu ngẫu nhiên. */
  get sidePending() { return this.randomSide && this.status === 'waiting'; }

  /** Cả hai ghế đã có người và cả hai đã bấm Sẵn sàng. */
  get allReady() { return this.isFull && this.ready.red && this.ready.black; }

  resetReady() { this.ready = { red: false, black: false }; }

  /** Đổi chỗ hai người chơi (chọn màu ngẫu nhiên). */
  swapSeats() {
    [this.seats.red, this.seats.black] = [this.seats.black, this.seats.red];
    [this.timers.red, this.timers.black] = [this.timers.black, this.timers.red];
  }

  /**
   * Xếp lại bàn cờ khi ván bắt đầu: Cờ Tướng dựng bàn mới, Cờ Úp xáo quân với seed mới
   * (seed do server sinh, client không được cung cấp). Ván mới có gameId mới.
   */
  rearrange(seed = null) {
    if (this.variant === VARIANT.JIEQI) {
      if (!/^[0-9a-f]{32}$/.test(String(seed))) throw new RangeError('bad_jieqi_seed');
      this.seed = String(seed);
      this.seedHash = seedCommitment(this.seed);
      this.game = XiangqiGame.jieqiSecure(this.seed);
    } else {
      this.game = new XiangqiGame();
    }
    this.gameId = randomUUID();
  }

  /** Nước đi live/history được dựng riêng theo viewer để không lộ quân úp bị ăn. */
  moveForViewer(record, viewerSide = null, moveNumber = null) {
    const captured = record.captured ? {
      id: record.captured.id,
      side: record.captured.side,
      ...(record.captured.roleType ? { roleType: record.captured.roleType } : {}),
      faceDown: Boolean(record.capturedWasFaceDown),
      ...(!record.capturedWasFaceDown || viewerSide === record.piece.side
        ? { type: record.captured.type }
        : {}),
    } : null;
    return {
      ...(moveNumber === null ? {} : { roomId: this.id, moveNumber }),
      from: record.from,
      to: record.to,
      pieceId: record.piece.id,
      capturedId: record.captured?.id ?? null,
      captured,
      capturedWasFaceDown: record.capturedWasFaceDown,
      revealed: record.revealed,
      givesCheck: record.givesCheck,
    };
  }

  toState(viewerSide = null) {
    const g = this.game;
    const jieqi = this.variant === VARIANT.JIEQI;
    return {
      roomId: this.id,
      gameId: this.gameId,
      ...(jieqi ? { variant: this.variant } : {}),
      status: this.status,
      ready: { red: this.ready.red, black: this.ready.black },
      sidePending: this.sidePending,
      you: viewerSide,
      players: { red: publicSeat(this.seats.red), black: publicSeat(this.seats.black) },
      turn: g.turn,
      isCheck: g.isCheck,
      repetitions: g.repetitionCount,
      clock: this.clock ? this.clock.snapshot() : null,
      board: jieqi ? redactBoard(g.board) : serializeBoard(g.board),
      moves: g.history.map((r) => jieqi ? this.moveForViewer(r, viewerSide) : ({
        from: r.from, to: r.to, pieceId: r.piece.id,
        capturedId: r.captured?.id ?? null, givesCheck: r.givesCheck,
      })),
      result: g.isOver ? g.result : null,
      endReason: g.isOver ? g.endReason : null,
      drawOfferFrom: this.drawOfferFrom,
    };
  }

  /** Metadata công khai, gọn nhẹ cho danh sách các ván đang có thể xem. */
  toSpectatableRoom() {
    return {
      roomId: this.id,
      variant: this.variant,
      players: { red: publicSeat(this.seats.red), black: publicSeat(this.seats.black) },
      spectators: this.spectators.size,
      startedAt: this.startedAt,
    };
  }

  toRecord() {
    const g = this.game;
    const seat = (s) => ({
      userId: s.userId ?? null, name: s.name, guest: s.guest, rating: s.rating ?? null,
    });
    const snap = this.clock ? this.clock.snapshot() : null;
    return {
      id: this.gameId,
      roomId: this.id,
      variant: this.variant,
      seed: this.seed,
      seedHash: this.seedHash,
      red: seat(this.seats.red),
      black: seat(this.seats.black),
      timeControl: this.clock
        ? { baseMs: this.clock.baseMs, incrementMs: this.clock.incrementMs, perMoveMs: this.clock.perMoveMs }
        : null,
      result: g.result,
      endReason: g.endReason,
      moves: g.history.map((r, i) => ({
        from: r.from, to: r.to, pieceId: r.piece.id,
        moverSide: r.piece.side,
        capturedId: r.captured?.id ?? null,
        capturedType: r.captured?.type ?? null,
        capturedWasFaceDown: r.capturedWasFaceDown,
        revealedPiece: r.revealed,
        givesCheck: r.givesCheck,
        elapsedMs: this.moveTimes[i] ?? null,
      })),
      clock: snap ? { redMs: snap.remainingMs.red, blackMs: snap.remainingMs.black } : null,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
    };
  }
}
