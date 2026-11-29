// Test cấu hình bot (src/bot/config.js). Xem design.md mục 6 và 4.8.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  botConfigFromEnv, parseBotNames, cleanBotName, nameKey, DEFAULT_BOT_NAMES, MAX_NAME_LENGTH,
} from '../src/bot/config.js';
import { DEFAULT_LEVELS } from '../src/bot/bot-level.js';

// Logger ghi lại cảnh báo.
function makeLog() {
  const warns = [];
  return { warns, warn: (m) => warns.push(String(m)), info() {} };
}

const BASE = Object.freeze({ PIKAFISH_PATH: '/e/pikafish', PIKAFISH_NNUE_PATH: '/e/pikafish.nnue' });
const allExist = { fileExists: () => true };

// Gọi với env = BASE + ghi đè; trả { cfg, warns }.
function load(overrides = {}, opts = allExist) {
  const log = makeLog();
  const cfg = botConfigFromEnv({ ...BASE, ...overrides }, log, opts);
  return { cfg, warns: log.warns };
}

// Khẳng định bot bị tắt và cảnh báo có nhắc tới `needle`.
function assertDisabled({ cfg, warns }, needle) {
  assert.equal(cfg, null);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /Bot TẮT/);
  assert.ok(warns[0].includes(needle), `cảnh báo "${warns[0]}" phải nhắc "${needle}"`);
}

test('cấu hình tối thiểu → giá trị mặc định đúng design.md mục 6', () => {
  const { cfg, warns } = load();
  assert.deepEqual(warns, []);
  assert.equal(cfg.maxGames, 5);
  assert.equal(cfg.joinMinMs, 10000);
  assert.equal(cfg.joinMaxMs, 20000);
  assert.equal(cfg.maxConcurrent, 2);
  assert.deepEqual(cfg.pikafish, { path: '/e/pikafish', nnuePath: '/e/pikafish.nnue', threads: 1, hashMb: 16 });
  assert.deepEqual(cfg.levels, DEFAULT_LEVELS);
  assert.deepEqual(cfg.names, DEFAULT_BOT_NAMES);
  assert.equal(cfg.names.length, 30);
  assert.ok(Object.isFrozen(cfg) && Object.isFrozen(cfg.pikafish) && Object.isFrozen(cfg.names));
});

test('giá trị trống/khoảng trắng dùng mặc định; BOT_ENABLED=1 bật', () => {
  const { cfg } = load({ BOT_ENABLED: '1', BOT_MAX_GAMES: '', BOT_JOIN_MIN_MS: '  ', BOT_LEVELS: '' });
  assert.equal(cfg.maxGames, 5);
  assert.equal(cfg.joinMinMs, 10000);
  assert.deepEqual(cfg.levels, DEFAULT_LEVELS);
});

test('đọc đúng giá trị tuỳ chỉnh', () => {
  const levels = [{ minElo: 0, uciElo: 1300, movetimeMs: 100, depth: 3 }, { minElo: 1800, uciElo: 2000, movetimeMs: 400, depth: 9 }];
  const { cfg, warns } = load({
    BOT_MAX_GAMES: '3', BOT_JOIN_MIN_MS: '5000', BOT_JOIN_MAX_MS: '5000', BOT_MAX_CONCURRENT: '4',
    PIKAFISH_THREADS: '2', PIKAFISH_HASH_MB: '64', BOT_NAMES: 'An,Bình', BOT_LEVELS: JSON.stringify(levels),
    PIKAFISH_PATH: '  /x/pf  ',
  });
  assert.deepEqual(warns, []);
  assert.equal(cfg.maxGames, 3);
  assert.equal(cfg.joinMinMs, 5000);
  assert.equal(cfg.joinMaxMs, 5000); // min = max được phép
  assert.equal(cfg.maxConcurrent, 4);
  assert.deepEqual(cfg.pikafish, { path: '/x/pf', nnuePath: '/e/pikafish.nnue', threads: 2, hashMb: 64 });
  assert.deepEqual(cfg.names, ['An', 'Bình']);
  assert.deepEqual(cfg.levels, levels);
});

test('BOT_ENABLED=0 (và false/off) → tắt', () => {
  for (const v of ['0', 'false', 'OFF', ' no ']) assertDisabled(load({ BOT_ENABLED: v }), 'BOT_ENABLED=0');
  // Tắt chủ động thì không cần kiểm file.
  const log = makeLog();
  assert.equal(botConfigFromEnv({ BOT_ENABLED: '0' }, log), null);
  assert.equal(log.warns.length, 1);
});

test('BOT_ENABLED lạ → tắt kèm cảnh báo', () => {
  assertDisabled(load({ BOT_ENABLED: 'maybe' }), 'BOT_ENABLED');
});

test('thiếu PIKAFISH_PATH / PIKAFISH_NNUE_PATH → tắt', () => {
  assertDisabled(load({ PIKAFISH_PATH: undefined }), 'PIKAFISH_PATH');
  assertDisabled(load({ PIKAFISH_NNUE_PATH: '' }), 'PIKAFISH_NNUE_PATH');
});

test('file không tồn tại → tắt, nêu đúng biến', () => {
  const onlyBinary = { fileExists: (p) => p === BASE.PIKAFISH_PATH };
  const r = load({}, onlyBinary);
  assertDisabled(r, 'PIKAFISH_NNUE_PATH');
  assert.ok(!r.warns[0].includes('PIKAFISH_PATH='));
  assertDisabled(load({}, { fileExists: () => false }), 'PIKAFISH_PATH');
});

test('kiểm file thật trên đĩa (không tiêm fileExists)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-config-'));
  try {
    const bin = join(dir, 'pikafish.exe');
    const nnue = join(dir, 'pikafish.nnue');
    writeFileSync(bin, '');
    writeFileSync(nnue, '');
    const log = makeLog();
    const cfg = botConfigFromEnv({ PIKAFISH_PATH: bin, PIKAFISH_NNUE_PATH: nnue }, log);
    assert.ok(cfg);
    assert.equal(cfg.pikafish.path, bin);
    // Thư mục không phải file.
    assert.equal(botConfigFromEnv({ PIKAFISH_PATH: dir, PIKAFISH_NNUE_PATH: nnue }, log), null);
    assert.equal(botConfigFromEnv({ PIKAFISH_PATH: join(dir, 'khong-co'), PIKAFISH_NNUE_PATH: nnue }, log), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BOT_NAMES đặt nhưng rỗng → tắt', () => {
  for (const v of ['', '   ', ' , ,, ', '\u0001\u0002']) assertDisabled(load({ BOT_NAMES: v }), 'BOT_NAMES');
});

test('BOT_JOIN_MIN_MS > BOT_JOIN_MAX_MS → tắt', () => {
  assertDisabled(load({ BOT_JOIN_MIN_MS: '20001' }), 'BOT_JOIN_MIN_MS');
  assertDisabled(load({ BOT_JOIN_MIN_MS: '3000', BOT_JOIN_MAX_MS: '2000' }), 'BOT_JOIN_MAX_MS');
});

test('số âm / không nguyên / bằng 0 / không phải số → tắt, nêu đúng biến', () => {
  const vars = ['BOT_MAX_GAMES', 'BOT_JOIN_MIN_MS', 'BOT_JOIN_MAX_MS', 'BOT_MAX_CONCURRENT', 'PIKAFISH_THREADS', 'PIKAFISH_HASH_MB'];
  for (const name of vars) {
    for (const v of ['-1', '1.5', '0', 'abc', '1e3', '99999999999999999999']) {
      assertDisabled(load({ [name]: v }), `${name}="${v}"`);
    }
  }
});

test('BOT_LEVELS sai → tắt, cảnh báo nhắc BOT_LEVELS', () => {
  for (const v of ['không phải json', '{}', '[]', '[{"minElo":100,"uciElo":1500,"movetimeMs":100,"depth":4}]',
    '[{"minElo":0,"uciElo":1000,"movetimeMs":100,"depth":4}]']) {
    assertDisabled(load({ BOT_LEVELS: v }), 'BOT_LEVELS');
  }
});

test('nhiều lỗi cùng lúc → một cảnh báo liệt kê đủ', () => {
  const r = load({ BOT_MAX_GAMES: '-2', BOT_NAMES: ',', PIKAFISH_PATH: '' });
  assertDisabled(r, 'BOT_MAX_GAMES');
  assert.ok(r.warns[0].includes('BOT_NAMES') && r.warns[0].includes('PIKAFISH_PATH'));
});

test('không bao giờ ném lỗi, kể cả env/log lạ', () => {
  assert.equal(botConfigFromEnv(undefined, undefined), null);
  assert.equal(botConfigFromEnv(null, null), null);
  const throwingLog = { warn() { throw new Error('logger hỏng'); } };
  assert.equal(botConfigFromEnv({}, throwingLog), null);
  assert.equal(botConfigFromEnv({ ...BASE }, makeLog(), { fileExists: () => { throw new Error('x'); } }), null);
});

test('chuẩn hoá tên: cắt khoảng trắng, bỏ rỗng, bỏ trùng không phân biệt hoa/thường', () => {
  assert.deepEqual(
    parseBotNames('  Minh Quân , minh  quân,, MINH QUÂN ,Thu   Hà,thu hà, Lan '),
    ['Minh Quân', 'Thu Hà', 'Lan'],
  );
  // NFD và NFC của cùng một tên được coi là trùng.
  assert.deepEqual(parseBotNames(`Đức Anh,${'Đức Anh'.normalize('NFD')}`), ['Đức Anh']);
  const { cfg } = load({ BOT_NAMES: ' An , an ,Bình' });
  assert.deepEqual(cfg.names, ['An', 'Bình']);
});

test('tên qua cùng bộ lọc với cleanName của người thật: bỏ ký tự điều khiển, tối đa 24 ký tự', () => {
  assert.equal(cleanBotName('A\u0000n\u001f\u007f'), 'An');
  const long = 'Nguyễn Văn Một Hai Ba Bốn Năm Sáu';
  const cleaned = cleanBotName(long);
  assert.equal(cleaned, long.slice(0, MAX_NAME_LENGTH).trim());
  assert.ok(cleaned.length <= MAX_NAME_LENGTH);
  assert.equal(nameKey('  Minh   QUÂN '), nameKey('minh quân'));
  // Mọi tên mẫu đã sạch sẵn.
  for (const n of DEFAULT_BOT_NAMES) assert.equal(cleanBotName(n), n);
});
