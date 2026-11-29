// In bảng Elo người chơi → mức bot từ env hiện tại (BOT_LEVELS), không có thì dùng bảng mặc định.
// Dùng: npm run bot:levels   (đọc .env nếu có)
import { DEFAULT_LEVELS, parseLevels, pickLevel } from '../src/bot/bot-level.js';

const raw = process.env.BOT_LEVELS;
let levels;
if (raw && raw.trim()) {
  try {
    levels = parseLevels(raw);
    console.log('Nguồn: BOT_LEVELS trong env');
  } catch (e) {
    console.error(`BOT_LEVELS sai: ${e.message}`);
    process.exit(1);
  }
} else {
  levels = DEFAULT_LEVELS;
  console.log('Nguồn: bảng mặc định (env không có BOT_LEVELS)');
}

const rows = levels.map((l, i) => {
  const next = levels[i + 1];
  return {
    'Mức': i + 1,
    'Elo người chơi': next ? `${l.minElo}–${next.minElo - 1}` : `≥ ${l.minElo}`,
    uciElo: l.uciElo,
    movetimeMs: l.movetimeMs,
    depth: l.depth,
  };
});
console.table(rows);

// Kiểm nhanh vài Elo tiêu biểu.
for (const elo of [0, 1500, 1600, 1750, 1950, 2100, 2300, 2500, 2800, NaN]) {
  console.log(`Elo ${String(elo).padStart(4)} → mức ${levels.indexOf(pickLevel(levels, elo)) + 1}`);
}
