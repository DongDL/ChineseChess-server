// Kiá»ƒm tra nhanh báº£n Pikafish trÃªn mÃ¡y: khá»Ÿi Ä‘á»™ng, liá»‡t kÃª option UCI, náº¡p nnue, há»i má»™t nÆ°á»›c.
//
// CÃ¡ch cháº¡y:
//   npm run bot:check                      (Ä‘á»c PIKAFISH_PATH, PIKAFISH_NNUE_PATH tá»« .env)
//   node --env-file=.env scripts/pikafish-check.js --probe
//
// --probe: cháº¡y thÃªm vÃ i phÃ©p thá»­ Ä‘á»ƒ chá»‘t thiáº¿t káº¿ bot (go depth+movetime, UCI_Elo,
//          quy Æ°á»›c toáº¡ Ä‘á»™ qua lá»‡nh 'd', FEN tháº¿ xuáº¥t phÃ¡t).
//
// MÃ£ thoÃ¡t: 0 á»•n Â· 1 cáº¥u hÃ¬nh/thiáº¿u file Â· 2 khÃ´ng khá»Ÿi Ä‘á»™ng Ä‘Æ°á»£c Â· 3 quÃ¡ háº¡n Â· 4 engine tráº£ lá»i sai/thoÃ¡t.

import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const MAX_BUFFER = 1024 * 1024; // cháº·n bá»™ Ä‘á»‡m stdout 1 MB, engine lá»—i khÃ´ng lÃ m trÃ n bá»™ nhá»›
const START_FEN = 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1';

function fail(code, message) {
  console.error(`[pikafish-check] Lá»–I: ${message}`);
  process.exit(code);
}

function requireFile(name) {
  const value = (process.env[name] ?? '').trim();
  if (!value) fail(1, `chÆ°a Ä‘áº·t biáº¿n mÃ´i trÆ°á»ng ${name} (xem má»¥c "ChÆ¡i vá»›i mÃ¡y (Pikafish)" trong README).`);
  const full = resolve(value);
  let st;
  try {
    st = statSync(full);
  } catch {
    fail(1, `${name}=${full} khÃ´ng tá»“n táº¡i.`);
  }
  if (!st.isFile()) fail(1, `${name}=${full} khÃ´ng pháº£i lÃ  file.`);
  return full;
}

const probe = process.argv.includes('--probe');
const enginePath = requireFile('PIKAFISH_PATH');
const nnuePath = requireFile('PIKAFISH_NNUE_PATH');

console.log(`Binary: ${enginePath}`);
console.log(`NNUE  : ${nnuePath}`);

// KhÃ´ng dÃ¹ng shell, khÃ´ng Ä‘á»‘i sá»‘: Ä‘Æ°á»ng dáº«n chá»‰ láº¥y tá»« env cá»§a quáº£n trá»‹ viÃªn.
const child = spawn(enginePath, [], {
  cwd: dirname(enginePath),
  stdio: ['pipe', 'pipe', 'pipe'],
  shell: false,
  windowsHide: true,
});

let exited = false;
let buffer = '';
const lines = [];      // má»i dÃ²ng Ä‘Ã£ nháº­n
let waiter = null;     // { test, resolve } Ä‘ang chá» má»™t dÃ²ng khá»›p

child.on('error', (err) => fail(2, `khÃ´ng cháº¡y Ä‘Æ°á»£c binary: ${err.message}`));
child.on('exit', (code, signal) => {
  exited = true;
  if (waiter) fail(4, `engine thoÃ¡t báº¥t ngá» (code=${code}, signal=${signal}).`);
});
child.stderr.on('data', (d) => process.stderr.write(`[stderr] ${d}`));
child.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  if (buffer.length > MAX_BUFFER) fail(4, 'stdout cá»§a engine vÆ°á»£t 1 MB mÃ  khÃ´ng cÃ³ xuá»‘ng dÃ²ng.');
  let i;
  while ((i = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, i).replace(/\r$/, '');
    buffer = buffer.slice(i + 1);
    lines.push(line);
    if (waiter && waiter.test(line)) {
      const w = waiter;
      waiter = null;
      w.resolve(line);
    }
  }
});

function send(cmd) {
  child.stdin.write(cmd + '\n');
}

// Chá» dÃ²ng khá»›p `test`; chá»‰ má»™t ngÆ°á»i chá» táº¡i má»™t thá»i Ä‘iá»ƒm.
function waitFor(test, timeoutMs, what) {
  const from = lines.length;
  return new Promise((res) => {
    const timer = setTimeout(() => {
      waiter = null;
      child.kill();
      fail(3, `quÃ¡ ${timeoutMs} ms váº«n chÆ°a nháº­n ${what}.`);
    }, timeoutMs);
    waiter = {
      test,
      resolve: (line) => {
        clearTimeout(timer);
        res({ line, received: lines.slice(from) });
      },
    };
  });
}

// Gá»­i 'go ...' vÃ  chá» bestmove; tráº£ { bestmove, info } (info = dÃ²ng info cuá»‘i cÃ³ score).
async function go(cmd, timeoutMs = 10000) {
  send(cmd);
  const { line, received } = await waitFor((l) => l.startsWith('bestmove'), timeoutMs, `bestmove cho "${cmd}"`);
  const info = received.filter((l) => / score /.test(l)).pop() ?? '';
  const m = /^bestmove ([a-i][0-9][a-i][0-9])\b/.exec(line);
  return { line, move: m ? m[1] : null, info, depth: Number(/ depth (\d+)/.exec(info)?.[1] ?? NaN) };
}

const t0 = Date.now();

// 1) uci â†’ danh sÃ¡ch option â†’ uciok
send('uci');
const { received: uciLines } = await waitFor((l) => l === 'uciok', 10000, 'uciok');
console.log('\n== uci ==');
for (const l of uciLines) if (l.startsWith('id ') || l.startsWith('option ') || l === 'uciok') console.log(l);

const options = new Map();
for (const l of uciLines) {
  const m = /^option name (.+?) type (\S+)(.*)$/.exec(l);
  if (m) options.set(m[1], { type: m[2], rest: m[3].trim() });
}

// 2) Náº¡p nnue náº¿u engine cÃ³ option EvalFile, rá»“i isready â†’ readyok
if (options.has('EvalFile')) send(`setoption name EvalFile value ${nnuePath}`);
else console.warn('[pikafish-check] Cáº¢NH BÃO: engine khÃ´ng cÃ³ option EvalFile; nnue pháº£i Ä‘áº·t cáº¡nh binary.');
send('isready');
await waitFor((l) => l === 'readyok', 30000, 'readyok');
console.log('readyok');

// 3) Tháº¿ xuáº¥t phÃ¡t, go movetime 200
send('position startpos');
const basic = await go('go movetime 200');
console.log(`\n== position startpos; go movetime 200 ==\n${basic.info}\n${basic.line}`);
if (!basic.move) fail(4, `bestmove khÃ´ng há»£p lá»‡: "${basic.line}"`);

if (probe) {
  console.log('\n== PROBE ==');

  // go depth N movetime M: dá»«ng á»Ÿ cÃ¡i nÃ o Ä‘áº¿n trÆ°á»›c?
  send('ucinewgame');
  send('position startpos');
  let t = Date.now();
  const d4 = await go('go depth 4 movetime 3000');
  console.log(`go depth 4 movetime 3000 â†’ ${d4.move}, depth cuá»‘i=${d4.depth}, ${Date.now() - t} ms`);
  t = Date.now();
  const d40 = await go('go depth 40 movetime 300');
  console.log(`go depth 40 movetime 300 â†’ ${d40.move}, depth cuá»‘i=${d40.depth}, ${Date.now() - t} ms`);

  // UCI_LimitStrength + UCI_Elo (náº¿u cÃ³)
  const elo = options.get('UCI_Elo');
  if (options.has('UCI_LimitStrength') && elo) {
    const min = Number(/min (\d+)/.exec(elo.rest)?.[1]);
    send('setoption name UCI_LimitStrength value true');
    send(`setoption name UCI_Elo value ${min}`);
    send('isready');
    await waitFor((l) => l === 'readyok', 10000, 'readyok sau UCI_Elo');
    send('position startpos');
    const weak = await go('go movetime 200');
    console.log(`UCI_Elo=${min} â†’ ${weak.line}`);
    send('setoption name UCI_LimitStrength value false');
  } else {
    console.log('KhÃ´ng cÃ³ UCI_LimitStrength/UCI_Elo.');
  }
  if (options.has('Skill Level')) console.log(`Skill Level: ${options.get('Skill Level').rest}`);

  // Toáº¡ Ä‘á»™: h2e2 pháº£i lÃ  PhÃ¡o Äá» vÃ o giá»¯a; 'd' in bÃ n + FEN
  send('position startpos moves h2e2');
  send('d');
  const { received: dLines } = await waitFor((l) => l.startsWith('Checkers'), 5000, 'káº¿t quáº£ lá»‡nh d');
  console.log('position startpos moves h2e2; d:');
  for (const l of dLines) console.log('  ' + l);

  // FEN tháº¿ xuáº¥t phÃ¡t chuáº©n cÃ³ Ä‘Æ°á»£c cháº¥p nháº­n nhÆ° startpos khÃ´ng
  send(`position fen ${START_FEN}`);
  send('d');
  const { received: fLines } = await waitFor((l) => l.startsWith('Checkers'), 5000, 'káº¿t quáº£ lá»‡nh d (fen)');
  const fenLine = fLines.find((l) => l.startsWith('Fen:')) ?? '(khÃ´ng cÃ³ dÃ²ng Fen:)';
  console.log(`position fen <START_FEN>; d â†’ ${fenLine}`);
}

// 4) ÄÃ³ng gá»n: quit, quÃ¡ háº¡n thÃ¬ kill
send('quit');
await new Promise((res) => {
  if (exited) return res();
  const timer = setTimeout(() => { child.kill(); res(); }, 2000);
  child.once('exit', () => { clearTimeout(timer); res(); });
});
console.log(`\nOK (${Date.now() - t0} ms).`);
