// Pikafish GIẢ cho test: script Node đóng vai engine UCI qua stdin/stdout.
//
// Chỉ chạy khi FAKE_PIKAFISH=1 (node --test cũng nạp mọi file .js trong test/, khi đó script thoát ngay).
// Hành vi theo FAKE_MODE:
//   ok       trả bestmove ngay (mặc định)
//   slow     chờ FAKE_DELAY_MS (mặc định 300) rồi mới trả; 'stop' thì trả ngay
//   hang     không bao giờ trả bestmove, bỏ qua 'stop' và 'quit' (buộc bên gọi phải kill)
//   crash    in một dòng info rồi thoát mã 1 khi nhận 'go'
//   garbage  in rác rồi 'bestmove zz99'
//   illegal  trả nước đúng định dạng nhưng phi luật ('a0a9')
// FAKE_SCORE: phần điểm in trong dòng info, mặc định 'cp 25' (ví dụ 'mate -3').
// Nước trả về ở chế độ ok/slow phụ thuộc số nước trong 'position' để test kiểm được đúng thứ tự trả lời.
// Nhận 'go' khi đang nghĩ dở (vi phạm "một go một lúc") → ghi stderr và thoát mã 3.

import { createInterface } from 'node:readline';

if (process.env.FAKE_PIKAFISH !== '1') process.exit(0);

const MODE = process.env.FAKE_MODE ?? 'ok';
const DELAY_MS = Number(process.env.FAKE_DELAY_MS ?? 300);
const SCORE = process.env.FAKE_SCORE ?? 'cp 25';
const FAKE_REPLIES = ['h2e2', 'h9g7', 'h0g2', 'b9c7'];

const out = (s) => process.stdout.write(s + '\n');
let plies = 0;
let busy = null; // timer của lần 'go' đang chạy

function reply() {
  busy = null;
  const move = FAKE_REPLIES[plies % FAKE_REPLIES.length];
  out(`info depth 7 seldepth 9 score ${SCORE} nodes 1234 pv ${move}`);
  out(`bestmove ${move} ponder h9g7`);
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (raw) => {
  const line = raw.trim();
  const [cmd] = line.split(/\s+/);
  switch (cmd) {
    case 'uci':
      out('id name FakePikafish 1.0');
      out('id author test');
      out('option name EvalFile type string default pikafish.nnue');
      out('option name Threads type spin default 1 min 1 max 1024');
      // Cố ý KHÔNG có option Hash để kiểm engine chỉ setoption những option tồn tại.
      out('option name UCI_LimitStrength type check default false');
      out('option name UCI_Elo type spin default 1280 min 1280 max 3133');
      out('option name ScoreType type combo default Elo var Elo var PawnValueNormalized var Raw');
      out('uciok');
      break;
    case 'isready':
      out('readyok');
      break;
    case 'position': {
      const m = / moves (.*)$/.exec(line);
      plies = m ? m[1].trim().split(/\s+/).length : 0;
      break;
    }
    case 'go':
      if (busy) {
        process.stderr.write('fake-pikafish: nhận go khi đang nghĩ\n');
        process.exit(3);
      }
      if (MODE === 'ok') { reply(); break; }
      if (MODE === 'slow') { busy = setTimeout(reply, DELAY_MS); break; }
      if (MODE === 'hang') { busy = setInterval(() => {}, 1 << 30); break; }
      if (MODE === 'crash') { out('info depth 1 score cp 10'); process.exit(1); }
      if (MODE === 'garbage') {
        out('\u0000\u0001 ??? not uci at all');
        out('info score banana');
        out('bestmove zz99');
        break;
      }
      if (MODE === 'illegal') {
        out(`info depth 3 score ${SCORE}`);
        out('bestmove a0a9');
        break;
      }
      break;
    case 'stop':
      if (MODE === 'slow' && busy) { clearTimeout(busy); reply(); }
      break;
    case 'quit':
      if (MODE !== 'hang') process.exit(0);
      break;
    default:
      break; // setoption, ucinewgame, ... : bỏ qua
  }
});
rl.on('close', () => { if (MODE !== 'hang') process.exit(0); });
