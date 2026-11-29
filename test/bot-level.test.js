// Test bảng độ khó bot (src/bot/bot-level.js). Xem design.md 4.4.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_LEVELS, parseLevels, pickLevel, BotLevelError } from '../src/bot/bot-level.js';

const levels = parseLevels(JSON.stringify(DEFAULT_LEVELS));
const indexOf = (elo) => levels.indexOf(pickLevel(levels, elo));

test('parseLevels đọc lại đúng bảng mặc định (chuỗi JSON và mảng)', () => {
  assert.deepEqual(levels, DEFAULT_LEVELS);
  assert.deepEqual(parseLevels(DEFAULT_LEVELS.map((l) => ({ ...l }))), DEFAULT_LEVELS);
  assert.ok(Object.isFrozen(levels));
});

test('parseLevels bỏ trường lạ', () => {
  const out = parseLevels([{ minElo: 0, uciElo: 1280, movetimeMs: 100, depth: 3, extra: 1 }]);
  assert.deepEqual(out, [{ minElo: 0, uciElo: 1280, movetimeMs: 100, depth: 3 }]);
});

test('pickLevel tại các ranh giới Elo', () => {
  const cases = [
    [0, 0], [1599, 0], [1600, 1], [1699, 1], [1700, 2], [1919, 2], [1920, 3], [1999, 3],
    [2000, 4], [2199, 4], [2200, 5], [2399, 5], [2400, 6], [2599, 6], [2600, 7], [3500, 7],
  ];
  for (const [elo, idx] of cases) assert.equal(indexOf(elo), idx, `elo ${elo}`);
});

test('pickLevel: Elo không hợp lệ → mức của 1500', () => {
  const at1500 = pickLevel(levels, 1500);
  for (const bad of [NaN, undefined, null, Infinity, -Infinity, '2000']) {
    assert.equal(pickLevel(levels, bad), at1500, String(bad));
  }
});

test('pickLevel không giảm khi Elo tăng (quét 0..3500)', () => {
  let prev = -1;
  for (let elo = 0; elo <= 3500; elo++) {
    const i = indexOf(elo);
    assert.ok(i >= prev, `elo ${elo}`);
    prev = i;
  }
});

test('parseLevels từ chối đầu vào sai', () => {
  const base = { minElo: 0, uciElo: 1280, movetimeMs: 100, depth: 4 };
  const bad = {
    'JSON hỏng': '[{',
    'không phải mảng': '{"minElo":0}',
    'mảng rỗng': '[]',
    'phần tử không phải object': [1],
    'đầu không phải 0': [{ ...base, minElo: 100 }],
    'không tăng': [base, { ...base, minElo: 1600 }, { ...base, minElo: 1600 }],
    'giảm': [base, { ...base, minElo: 1600 }, { ...base, minElo: 1500 }],
    'thiếu uciElo': [{ minElo: 0, movetimeMs: 100, depth: 4 }],
    'thiếu depth': [{ minElo: 0, uciElo: 1280, movetimeMs: 100 }],
    'thiếu movetimeMs': [{ minElo: 0, uciElo: 1280, depth: 4 }],
    'uciElo dưới phạm vi': [{ ...base, uciElo: 1279 }],
    'uciElo trên phạm vi': [{ ...base, uciElo: 3134 }],
    'movetimeMs âm': [{ ...base, movetimeMs: -1 }],
    'depth 0': [{ ...base, depth: 0 }],
    'depth thập phân': [{ ...base, depth: 1.5 }],
    'minElo là chuỗi': [{ ...base, minElo: '0' }],
  };
  for (const [name, input] of Object.entries(bad)) {
    assert.throws(() => parseLevels(input), BotLevelError, name);
  }
});

test('parseLevels chấp nhận biên phạm vi uciElo', () => {
  const out = parseLevels([
    { minElo: 0, uciElo: 1280, movetimeMs: 1, depth: 1 },
    { minElo: 1, uciElo: 3133, movetimeMs: 1, depth: 1 },
  ]);
  assert.equal(out.length, 2);
});
