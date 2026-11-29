// Đọc và kiểm tra cấu hình bot từ biến môi trường. Xem design.md mục 6 (danh sách biến) và 4.8 (tên bot).
//
// botConfigFromEnv(env, log) KHÔNG BAO GIỜ ném lỗi: cấu hình hợp lệ → object đã đóng băng; bot bị tắt hoặc
// cấu hình sai → trả `null` và `log.warn` nêu rõ biến nào sai (R7.2), để server vẫn khởi động và ghép
// trận người-người như cũ.
//
// Quy ước giá trị:
// - Biến không đặt (undefined) hoặc chỉ toàn khoảng trắng → dùng giá trị mặc định.
//   Riêng PIKAFISH_PATH/PIKAFISH_NNUE_PATH bắt buộc phải có (trống = tắt bot).
// - BOT_NAMES không đặt → danh sách tên mẫu. Đặt nhưng sau khi chuẩn hoá không còn tên nào → tắt bot.

import { statSync } from 'node:fs';
import { DEFAULT_LEVELS, parseLevels } from './bot-level.js';

// ~30 tên mẫu (design.md mục 6). Người dùng thay bằng BOT_NAMES.
export const DEFAULT_BOT_NAMES = Object.freeze([
  'Minh Quân', 'Hoàng Nam', 'Thanh Tùng', 'Đức Anh', 'Quốc Bảo', 'Gia Huy', 'Tuấn Kiệt', 'Văn Long',
  'Hữu Phước', 'Trọng Nghĩa', 'Anh Khoa', 'Bảo Châu', 'Thu Hà', 'Ngọc Lan', 'Mai Anh', 'Khánh Linh',
  'Phương Thảo', 'Hải Đăng', 'Công Minh', 'Duy Khánh', 'Thành Đạt', 'Việt Hùng', 'Quang Vinh', 'Đình Phong',
  'Xuân Trường', 'Hồng Sơn', 'Kim Ngân', 'Tiến Dũng', 'Bá Thông', 'Thiên Long',
]);

export const BOT_DEFAULTS = Object.freeze({
  maxGames: 5,
  joinMinMs: 10000,
  joinMaxMs: 20000,
  maxConcurrent: 2,
  threads: 1,
  hashMb: 16,
});

// Cùng giới hạn với cleanName() trong game-server.js (tên người thật): bỏ ký tự điều khiển, cắt khoảng
// trắng hai đầu, tối đa 24 đơn vị UTF-16 (`String.prototype.slice`).
export const MAX_NAME_LENGTH = 24;

/**
 * Chuẩn hoá một tên bot giống cleanName() của người thật, thêm gộp khoảng trắng liên tiếp thành một
 * (design.md 4.8 "bỏ khoảng trắng thừa"). Trả '' nếu không còn gì.
 */
export function cleanBotName(raw) {
  // eslint-disable-next-line no-control-regex
  const s = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME_LENGTH);
  return s.replace(/\s+/g, ' ').trim();
}

/** Khoá so sánh tên: Unicode NFC, gộp khoảng trắng, không phân biệt hoa/thường. Dùng cả khi chọn tên (4.8). */
export function nameKey(name) {
  return String(name ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().toLocaleLowerCase('vi');
}

/** Tách chuỗi BOT_NAMES (phân tách dấu phẩy) → mảng tên đã chuẩn hoá, bỏ rỗng, bỏ trùng (không phân biệt hoa/thường). */
export function parseBotNames(raw) {
  const out = [];
  const seen = new Set();
  for (const part of String(raw ?? '').split(',')) {
    const name = cleanBotName(part).normalize('NFC');
    if (!name) continue;
    const key = nameKey(name);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

const NOOP_LOG = Object.freeze({ warn() {}, info() {} });

const isBlank = (v) => v === undefined || v === null || String(v).trim() === '';

function defaultFileExists(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Đọc cấu hình bot từ env.
 * @param {Record<string,string|undefined>} env thường là process.env.
 * @param {{warn:Function, info?:Function}} [log] logger kiểu pino.
 * @param {{fileExists?:(path:string)=>boolean}} [opts] tiêm hàm kiểm tra file (test).
 * @returns {null | Readonly<{
 *   maxGames:number, joinMinMs:number, joinMaxMs:number, maxConcurrent:number,
 *   names:ReadonlyArray<string>, levels:ReadonlyArray<object>,
 *   pikafish: Readonly<{path:string, nnuePath:string, threads:number, hashMb:number}>
 * }>}
 */
export function botConfigFromEnv(env = {}, log = NOOP_LOG, { fileExists = defaultFileExists } = {}) {
  const warn = (msg) => {
    try { log?.warn?.(msg); } catch { /* logger lỗi cũng không được làm sập server */ }
  };
  try {
    return readConfig(env ?? {}, warn, fileExists);
  } catch (e) {
    // Phòng hờ: mọi lỗi bất ngờ đều chỉ tắt bot.
    warn(`Bot TẮT: lỗi không mong đợi khi đọc cấu hình bot (${e?.message ?? e}).`);
    return null;
  }
}

function readConfig(env, warn, fileExists) {
  // 1. Công tắc chính.
  const enabledRaw = isBlank(env.BOT_ENABLED) ? '1' : String(env.BOT_ENABLED).trim().toLowerCase();
  if (['0', 'false', 'off', 'no'].includes(enabledRaw)) {
    warn('Bot TẮT: BOT_ENABLED=0.');
    return null;
  }
  const errors = [];
  if (!['1', 'true', 'on', 'yes'].includes(enabledRaw)) {
    errors.push(`BOT_ENABLED="${env.BOT_ENABLED}" không hợp lệ (dùng 1 hoặc 0)`);
  }

  // 2. Số nguyên dương.
  const posInt = (name, def) => {
    const raw = env[name];
    if (isBlank(raw)) return def;
    const s = String(raw).trim();
    if (!/^\d+$/.test(s) || Number(s) <= 0 || !Number.isSafeInteger(Number(s))) {
      errors.push(`${name}="${raw}" phải là số nguyên dương`);
      return def;
    }
    return Number(s);
  };
  const maxGames = posInt('BOT_MAX_GAMES', BOT_DEFAULTS.maxGames);
  const joinMinMs = posInt('BOT_JOIN_MIN_MS', BOT_DEFAULTS.joinMinMs);
  const joinMaxMs = posInt('BOT_JOIN_MAX_MS', BOT_DEFAULTS.joinMaxMs);
  const maxConcurrent = posInt('BOT_MAX_CONCURRENT', BOT_DEFAULTS.maxConcurrent);
  const threads = posInt('PIKAFISH_THREADS', BOT_DEFAULTS.threads);
  const hashMb = posInt('PIKAFISH_HASH_MB', BOT_DEFAULTS.hashMb);
  if (joinMinMs > joinMaxMs) {
    errors.push(`BOT_JOIN_MIN_MS (${joinMinMs}) phải ≤ BOT_JOIN_MAX_MS (${joinMaxMs})`);
  }

  // 3. Tên bot.
  let names = DEFAULT_BOT_NAMES;
  if (env.BOT_NAMES !== undefined && env.BOT_NAMES !== null) {
    names = parseBotNames(env.BOT_NAMES);
    if (names.length === 0) errors.push('BOT_NAMES rỗng (không có tên hợp lệ nào)');
  }

  // 4. Bảng mức.
  let levels = DEFAULT_LEVELS;
  if (!isBlank(env.BOT_LEVELS)) {
    try {
      levels = parseLevels(String(env.BOT_LEVELS));
    } catch (e) {
      errors.push(e.message); // thông điệp đã bắt đầu bằng "BOT_LEVELS..."
    }
  }

  // 5. File Pikafish.
  const file = (name) => {
    const raw = env[name];
    if (isBlank(raw)) {
      errors.push(`thiếu ${name}`);
      return null;
    }
    const p = String(raw).trim();
    if (!fileExists(p)) {
      errors.push(`${name}="${p}" không tồn tại hoặc không phải file`);
      return null;
    }
    return p;
  };
  const path = file('PIKAFISH_PATH');
  const nnuePath = file('PIKAFISH_NNUE_PATH');

  if (errors.length) {
    warn(`Bot TẮT: ${errors.join('; ')}. Ghép trận người-người vẫn hoạt động bình thường.`);
    return null;
  }

  return Object.freeze({
    maxGames,
    joinMinMs,
    joinMaxMs,
    maxConcurrent,
    names: Object.freeze([...names]),
    levels,
    pikafish: Object.freeze({ path, nnuePath, threads, hashMb }),
  });
}
