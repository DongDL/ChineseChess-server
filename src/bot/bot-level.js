// Bảng độ khó của bot: Elo người chơi → mức engine. Xem design.md 4.4.
//
// Mỗi mức: { minElo, uciElo, movetimeMs, depth }.
// - minElo: Elo người chơi thấp nhất áp dụng mức này (mức đầu luôn là 0, các mức sau tăng ngặt).
// - uciElo: giá trị UCI_Elo gửi cho Pikafish, phải nằm trong phạm vi engine báo (1280..3133).
// - movetimeMs, depth: giới hạn tìm kiếm cho một nước ('go depth N movetime M').
//
// Hàm thuần, không giữ trạng thái. parseLevels ném lỗi (thông điệp tiếng Việt nêu rõ chỗ sai) để
// config.js bắt và log.warn rồi tắt bot.

import { DEFAULT_RATING } from '../elo.js';
import { UCI_ELO_MIN, UCI_ELO_MAX } from './pikafish-engine.js';

// Bảng mẫu (design.md 4.4), dùng khi env không có BOT_LEVELS.
export const DEFAULT_LEVELS = Object.freeze([
  { minElo: 0, uciElo: 1280, movetimeMs: 150, depth: 4 },
  { minElo: 1600, uciElo: 1500, movetimeMs: 200, depth: 6 },
  { minElo: 1700, uciElo: 1750, movetimeMs: 300, depth: 8 },
  { minElo: 1920, uciElo: 1950, movetimeMs: 450, depth: 10 },
  { minElo: 2000, uciElo: 2100, movetimeMs: 650, depth: 12 },
  { minElo: 2200, uciElo: 2300, movetimeMs: 850, depth: 14 },
  { minElo: 2400, uciElo: 2500, movetimeMs: 1100, depth: 16 },
  { minElo: 2600, uciElo: 2700, movetimeMs: 1500, depth: 18 },
].map((l) => Object.freeze(l)));

/** Lỗi cấu hình bảng mức (config.js bắt lỗi này). */
export class BotLevelError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BotLevelError';
  }
}

const isInt = (v) => typeof v === 'number' && Number.isInteger(v);

/**
 * Đọc và kiểm tra bảng mức.
 * @param {string|Array} input chuỗi JSON (giá trị BOT_LEVELS) hoặc mảng đã parse.
 * @returns {ReadonlyArray<{minElo:number,uciElo:number,movetimeMs:number,depth:number}>} bản sao đã đóng băng.
 * @throws {BotLevelError} khi sai định dạng/giá trị.
 */
export function parseLevels(input) {
  let data = input;
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input);
    } catch (e) {
      throw new BotLevelError(`BOT_LEVELS không phải JSON hợp lệ: ${e.message}`);
    }
  }
  if (!Array.isArray(data)) throw new BotLevelError('BOT_LEVELS phải là một mảng JSON');
  if (data.length === 0) throw new BotLevelError('BOT_LEVELS rỗng, cần ít nhất một mức');

  const levels = data.map((raw, i) => {
    const at = `BOT_LEVELS[${i}]`;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new BotLevelError(`${at} phải là một object`);
    }
    const { minElo, uciElo, movetimeMs, depth } = raw;
    if (!isInt(minElo) || minElo < 0) throw new BotLevelError(`${at}.minElo phải là số nguyên ≥ 0`);
    if (!isInt(uciElo) || uciElo < UCI_ELO_MIN || uciElo > UCI_ELO_MAX) {
      throw new BotLevelError(`${at}.uciElo phải là số nguyên trong ${UCI_ELO_MIN}..${UCI_ELO_MAX}`);
    }
    if (!isInt(movetimeMs) || movetimeMs <= 0) throw new BotLevelError(`${at}.movetimeMs phải là số nguyên dương`);
    if (!isInt(depth) || depth <= 0) throw new BotLevelError(`${at}.depth phải là số nguyên dương`);
    // Chỉ giữ các trường đã biết.
    return Object.freeze({ minElo, uciElo, movetimeMs, depth });
  });

  if (levels[0].minElo !== 0) throw new BotLevelError('BOT_LEVELS[0].minElo phải bằng 0');
  for (let i = 1; i < levels.length; i++) {
    if (levels[i].minElo <= levels[i - 1].minElo) {
      throw new BotLevelError(`BOT_LEVELS[${i}].minElo phải lớn hơn mức trước (tăng ngặt)`);
    }
  }
  return Object.freeze(levels);
}

/**
 * Chọn mức theo Elo người chơi: mức cuối cùng có minElo ≤ elo.
 * Elo không phải số hữu hạn → dùng DEFAULT_RATING (1500).
 * `levels` phải là kết quả của parseLevels (mức đầu minElo = 0, tăng ngặt).
 */
export function pickLevel(levels, elo) {
  const e = typeof elo === 'number' && Number.isFinite(elo) ? elo : DEFAULT_RATING;
  let chosen = levels[0];
  for (const l of levels) {
    if (l.minElo <= e) chosen = l;
    else break;
  }
  return chosen;
}
