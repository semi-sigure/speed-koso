// スピードこそが重要だ — オンライン対戦サーバー
// ・部屋は1つだけ。名前（いつもの4人）を選んで入り、青／赤の席に座る
// ・空いた席はCPU（CPUの計算は「開始」を押した人のブラウザが受け持つ）
// ・物理の計算は各ブラウザが自分のフィールドだけ行い、サーバーは中継と進行（時間イベント・勝敗）を担当
const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUB = process.env.PUBLIC_DIR || path.join(__dirname, 'public');
const MEMBERS = [
  { id: 'yoshiki', name: 'よしき' },
  { id: 'monmemono', name: 'monmemono' },
  { id: 'negi', name: 'ネギおじさん' },
  { id: 'hiro', name: 'ひろ君' },
];
const EVENT_TIMES = [60, 120, 180]; // 時間イベント（1分・2分・3分）
const teamOf = seat => (seat < 2 ? 0 : 1);

// ---- 静的ファイル ----
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.webp': 'image/webp', '.png': 'image/png', '.css': 'text/css', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const file = path.join(PUB, path.normalize(p));
  if (!file.startsWith(PUB)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    const ext = path.extname(file);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-cache' : 'max-age=3600' });
    res.end(data);
  });
});

// ---- 部屋の状態 ----
const conns = new Map();            // ws → { member }
let seats = [null, null, null, null]; // ロビーの席（メンバーid）
let game = null;                    // 試合中の情報

const online = () => [...conns.values()].map(c => c.member).filter(Boolean);
let fillCpu = true, cpuLevel = 3; // cpuLevel：1弱い〜4最強 // 空いた席をCPUで埋めるか（オフなら1対1・2対1もできる）
const lobbyState = () => ({ t: 'lobby', phase: game ? 'game' : 'lobby', seats, fillCpu, cpuLevel, online: online(), game: game && { seats: game.seats } });
function send(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }
function broadcast(msg, except) { const s = JSON.stringify(msg); for (const ws of conns.keys()) if (ws !== except && ws.readyState === 1) ws.send(s); }
const sendLobby = () => broadcast(lobbyState());

function startGame(starter) {
  const gs = seats.map(m => (m ? { kind: 'human', member: m } : fillCpu ? { kind: 'cpu' } : { kind: 'none' }));
  game = { seats: gs, cpuHost: starter, cpuLevel, out: gs.map(x => x.kind === 'none'), outAt: [null, null, null, null], startAt: Date.now(), evIdx: 0 };
  broadcast({ t: 'start', seats: gs, cpuHost: starter, cpuLevel });
  game.timer = setInterval(() => {
    if (!game) return;
    const time = (Date.now() - game.startAt) / 1000;
    broadcast({ t: 'tick', time });
    while (game.evIdx < EVENT_TIMES.length && time >= EVENT_TIMES[game.evIdx]) broadcast({ t: 'ev', i: game.evIdx++ });
  }, 250);
  sendLobby();
}
function markOut(seat) {
  if (!game || game.out[seat]) return;
  game.out[seat] = true;
  game.outAt[seat] = (Date.now() - game.startAt) / 1000;
  broadcast({ t: 'out', seat, time: game.outAt[seat] });
  const alive = team => game.seats.some((s, i) => teamOf(i) === team && !game.out[i]);
  const a0 = alive(0), a1 = alive(1);
  if (!a0 || !a1) endGame(a0 ? 0 : 1);
}
function endGame(win) {
  if (!game) return;
  clearInterval(game.timer);
  game = null;
  broadcast({ t: 'end', win });
  sendLobby();
}
// その席を動かしているのは誰か（人ならその人、CPUなら開始した人）
const controller = seat => (game.seats[seat].kind === 'human' ? game.seats[seat].member : game.cpuHost);

const wss = new WebSocketServer({ server });
wss.on('connection', ws => {
  conns.set(ws, { member: null });
  send(ws, { t: 'hello', members: MEMBERS });
  send(ws, lobbyState());
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const c = conns.get(ws);
    if (!c) return;
    switch (m.t) {
      case 'pick': { // 名前を選ぶ
        if (!MEMBERS.some(x => x.id === m.member)) return;
        if ([...conns.values()].some(o => o !== c && o.member === m.member)) return send(ws, { t: 'pickNg' });
        if (c.member && c.member !== m.member) seats = seats.map(s => (s === c.member ? null : s));
        c.member = m.member;
        send(ws, { t: 'picked', member: m.member });
        sendLobby(); break;
      }
      case 'sit': { // 席に座る（ロビーのみ）
        if (game || !c.member || !(m.seat >= 0 && m.seat < 4)) return;
        if (seats[m.seat] && seats[m.seat] !== c.member) return;
        seats = seats.map(s => (s === c.member ? null : s));
        seats[m.seat] = c.member;
        sendLobby(); break;
      }
      case 'watch': { // 観戦：今の試合の情報を送る
        if (!game) return;
        send(ws, { t: 'start', watch: true, seats: game.seats, cpuHost: game.cpuHost, cpuLevel: game.cpuLevel, time: (Date.now() - game.startAt) / 1000, evIdx: game.evIdx, out: game.out, outAt: game.outAt });
        break;
      }
      case 'opt': { if (game) return; if ('fillCpu' in m) fillCpu = !!m.fillCpu; if ([1, 2, 3, 4].includes(m.cpuLevel)) cpuLevel = m.cpuLevel; sendLobby(); break; }
      case 'stand': { if (game) return; seats = seats.map(s => (s === c.member ? null : s)); sendLobby(); break; }
      case 'shuffle': { // 座っている人をランダムに分ける
        if (game) return;
        const people = seats.filter(Boolean), idx = [0, 1, 2, 3].sort(() => Math.random() - 0.5);
        seats = [null, null, null, null];
        people.forEach((p, k) => { seats[idx[k]] = p; });
        sendLobby(); break;
      }
      case 'start': {
        if (game || !c.member || !seats.includes(c.member)) return;
        if (!fillCpu && (!(seats[0] || seats[1]) || !(seats[2] || seats[3]))) return send(ws, { t: 'startNg', msg: '青と赤に1人ずつ以上座ってください（CPUなしのとき）' });
        startGame(c.member); break;
      }
      case 'snap': { // フィールドの様子（他の人へ）
        if (!game || controller(m.seat) !== c.member) return;
        broadcast(m, ws); break;
      }
      case 'garbage': case 'tilt': case 'help': { // おじゃま・坂・援護（全員へ。受け持っている人が反映）
        if (!game || !(m.to >= 0 && m.to < 4)) return;
        broadcast(m); break;
      }
      case 'out': { if (game && controller(m.seat) === c.member) markOut(m.seat); break; }
    }
  });
  ws.on('close', () => {
    const c = conns.get(ws);
    conns.delete(ws);
    if (!c) return;
    if (c.member) seats = seats.map(s => (s === c.member ? null : s));
    if (game && c.member) {
      // 試合中に抜けた人は脱落。CPUを受け持っていたら、CPUも脱落
      game.seats.forEach((s, i) => { if (game && controller(i) === c.member) markOut(i); });
    }
    if (game && !online().some(m => game.seats.some(s => s.member === m) || m === game.cpuHost)) endGame(-1);
    sendLobby();
  });
});

server.listen(PORT, () => console.log(`スピードこそが重要だ: http://localhost:${PORT}`));
