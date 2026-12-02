const http = require('http'), fs = require('fs'), path = require('path'), { WebSocketServer } = require('ws');
const PUB = path.join(__dirname, 'public'), MIME = { '.html': 'text/html', '.png': 'image/png' };
const WORDS = `apple,banana,bicycle,castle,rocket,guitar,pizza,volcano,umbrella,dragon,snowman,pirate,robot,butterfly,lighthouse,sandwich,elephant,tornado,jellyfish,spider,cactus,airplane,hamburger,mountain,rainbow,scissors,telescope,penguin,candle,helicopter,crocodile,skateboard,sunglasses,waterfall,backpack,pyramid,octopus,campfire,headphones,cupcake,giraffe,submarine,toothbrush,windmill,ladder,anchor,pancake,scarecrow,fireworks,keyboard,kangaroo,treasure,lightning,wizard,balloon,bridge,notebook,cricket bat,ice cream,traffic light,solar panel,oil rig,badminton,laptop,train,mosquito,diamond,snake,bookshelf,teapot,parachute,vampire,ghost,tent,swing,clock,flower,monkey,whale,hammer,candy,zebra,mushroom,spaceship,magnet,trophy,camera,microscope,battery,circuit board`.split(',');

const rooms = new Map(); let uid = 0;
const rnd = a => a[Math.floor(Math.random() * a.length)];
const clamp = (v, a, b, d) => (Number.isFinite(+v) ? Math.min(b, Math.max(a, Math.round(+v))) : d);
const send = (p, o) => p.ws.readyState === 1 && p.ws.send(JSON.stringify(o));
const all = (r, o) => r.players.forEach(p => send(p, o));
const sys = (r, x, ok) => all(r, { t: 'chat', sys: x, ok });
const customList = r => r.set.custom.split(',').map(w => w.trim().toLowerCase()).filter(w => w && w.length <= 32);

// true when the strings are exactly one edit apart
function oneAway(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0; while (i < a.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : b.slice(i + 1) === a.slice(i);
}
const mask = r => r.word.split('').map((c, i) => (c === ' ' || r.shown.has(i) ? c : '_'));

function push(r) {
  for (const p of r.players.values()) {
    const seeAll = r.drawer === p.id || p.guessed || r.phase === 'reveal';
    send(p, {
      t: 'state', room: r.id, you: p.id, owner: r.owner, s: r.set, phase: r.phase, round: r.round,
      drawer: r.drawer, likes: r.likes, dislikes: r.dislikes, vote: p.vote, left: Math.max(0, r.endsAt - Date.now()),
      word: r.word ? (seeAll ? r.word.split('') : mask(r)) : null,
      choices: r.drawer === p.id && r.phase === 'choosing' ? r.choices : null,
      players: [...r.players.values()].map(q => ({ id: q.id, name: q.name, av: q.av, score: q.score, g: q.guessed })),
    });
  }
}
const at = (r, ms, fn) => { clearTimeout(r.timer); r.endsAt = Date.now() + ms; r.timer = setTimeout(fn, ms); };

function next(r) {
  clearTimeout(r.timer); r.hintT.forEach(clearTimeout); r.hintT = [];
  if (r.idx >= r.order.length) { r.round++; r.idx = 0; r.order = [...r.players.keys()]; }
  if (r.round > r.set.rounds || r.players.size < 2) { r.phase = 'end'; r.word = null; r.drawer = null; r.endsAt = 0; return push(r); }
  const id = r.order[r.idx++]; if (!r.players.has(id)) return next(r);
  if (r.idx === 1) all(r, { t: 'ev', e: 'round' });
  r.players.forEach(p => { p.guessed = false; p.vote = 0; p.pend = 0; }); r.likes = r.dislikes = 0; r.gcount = 0; r.gain = 0; r.ops = [];
  r.drawer = id; r.phase = 'choosing'; r.word = null;
  const c = customList(r), pool = r.set.customOnly && c.length >= 10 ? c : [...new Set(WORDS.concat(c))];
  r.choices = []; while (r.choices.length < Math.min(r.set.words, pool.length)) { const w = rnd(pool); if (!r.choices.includes(w)) r.choices.push(w); }
  all(r, { t: 'clear' });
  at(r, 10000, () => choose(r, rnd(r.choices))); push(r);
}
function choose(r, w) {
  r.word = w; r.phase = 'drawing'; r.shown = new Set();
  const ms = r.set.drawtime * 1000;
  at(r, ms, () => endTurn(r));
  for (let i = 1; i <= r.set.hints; i++) r.hintT.push(setTimeout(() => {
    const hid = [...w].map((c, k) => k).filter(k => w[k] !== ' ' && !r.shown.has(k));
    if (hid.length > 1) { r.shown.add(rnd(hid)); push(r); }
  }, (ms * i) / (r.set.hints + 1)));
  push(r);
}
function endTurn(r) {
  if (r.phase !== 'drawing') return;
  r.hintT.forEach(clearTimeout); r.phase = 'reveal';
  const d = r.players.get(r.drawer);
  r.players.forEach(p => { if (p.pend) { p.score += p.pend; sys(r, `${p.name} +${p.pend}`, true); } p.pend = 0; });
  // artist: D = 73 * n * (0.4 + 0.6 tau); n = guessers, tau = min(time left at last guess, 30s) / 30s. Nobody guessed => 0
  if (d && r.gcount) { const dp = Math.round(73 * r.gcount * (0.4 + 0.6 * Math.min(r.lastLeft, 30) / 30)); d.score += dp; sys(r, `${d.name} (artist) +${dp}`, true); }
  sys(r, `The word was "${r.word}"`); all(r, { t: 'ev', e: 'turn' });
  at(r, 5000, () => next(r)); push(r);
}
function chat(r, p, raw) {
  const x = String(raw).trim().slice(0, 100); if (!x) return;
  const g = x.toLowerCase();
  if (r.phase === 'drawing' && r.drawer !== p.id && !p.guessed) {
    if (g === r.word) {
      // guesser: G = 500 * (0.2 + 0.8 f) * (1 - 0.5 k/(N-1)); f = fraction of time left, k = guess order (0 = first), N = other players
      const left = r.endsAt - Date.now(), f = left / (r.set.drawtime * 1000), N = Math.max(1, r.players.size - 1);
      p.pend = Math.max(10, Math.round(500 * (0.2 + 0.8 * f) * (1 - 0.5 * r.gcount / Math.max(1, N - 1))));
      r.gcount++; r.lastLeft = left / 1000; p.guessed = true; // points are banked when the turn ends
      sys(r, `${p.name} guessed the word!`, true);
      if ([...r.players.values()].every(q => q.guessed || q.id === r.drawer)) endTurn(r); else push(r);
      return;
    }
    if (oneAway(g, r.word)) send(p, { t: 'chat', sys: 'Close!' });
  }
  const priv = r.phase === 'drawing' && (r.drawer === p.id || p.guessed);
  const msg = { t: 'chat', n: p.name, x, green: priv };
  r.players.forEach(q => { if (!priv || q.guessed || q.id === r.drawer) send(q, msg); });
}
function drop(t, msg) { send(t, { t: 'kicked', m: msg }); t.ws.close(); }
function leave(r, p) {
  r.players.delete(p.id);
  if (!r.players.size) { clearTimeout(r.timer); r.hintT.forEach(clearTimeout); return rooms.delete(r.id); }
  if (r.owner === p.id) r.owner = r.players.keys().next().value;
  sys(r, `${p.name} left`); all(r, { t: 'ev', e: 'leave' });
  if (r.drawer === p.id && (r.phase === 'choosing' || r.phase === 'drawing')) next(r); else push(r);
}

const srv = http.createServer((q, s) => {
  let p = q.url.split('?')[0]; if (p === '/' || p.startsWith('/r/')) p = '/index.html';
  const f = path.join(PUB, path.normalize(p));
  if (!f.startsWith(PUB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { s.writeHead(404); return s.end(); }
  s.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(s);
});
new WebSocketServer({ server: srv }).on('connection', (ws, req) => {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
  let r = null, me = null;
  const err = m => { send({ ws }, { t: 'err', m }); };
  ws.on('message', buf => {
    let m; try { m = JSON.parse(buf); } catch { return; }
    if (m.t === 'create' || m.t === 'join') {
      if (me) return;
      const name = String(m.name || '').trim().slice(0, 20); if (!name) return err('Enter a username');
      if (m.t === 'create') {
        const id = Math.random().toString(36).slice(2, 8);
        r = { id, players: new Map(), set: { players: 8, drawtime: 80, rounds: 3, words: 3, hints: 2, custom: '', customOnly: false },
          phase: 'lobby', bans: new Set(), kicks: new Map(), likes: 0, dislikes: 0, endsAt: 0, hintT: [], ops: [], order: [], idx: 0, round: 1 };
        rooms.set(id, r);
      } else {
        r = rooms.get(m.room); if (!r) return err('Lobby not found');
        if (r.bans.has(ip)) { r = null; return err('You are banned from this lobby'); }
        if (r.players.size >= r.set.players) { r = null; return err('Lobby is full'); }
      }
      me = { id: ++uid, name, av: clamp(m.av, 0, 19, 0), score: 0, guessed: false, vote: 0, ip, ws };
      r.players.set(me.id, me); if (m.t === 'create') r.owner = me.id;
      r.players.forEach(p => p !== me && send(p, { t: 'ev', e: 'join' })); sys(r, `${name} joined the lobby`, true);
      push(r); if (r.ops.length) send(me, { t: 'ops', ops: r.ops }); return;
    }
    if (!r || !me) return;
    const owner = r.owner === me.id, drawing = r.phase === 'drawing' && r.drawer === me.id;
    switch (m.t) {
      case 'set': if (!owner || r.phase !== 'lobby') return; {
        const s = m.s || {};
        r.set = { players: clamp(s.players, 2, 12, 8), drawtime: clamp(s.drawtime, 20, 240, 80), rounds: clamp(s.rounds, 1, 10, 3),
          words: clamp(s.words, 1, 5, 3), hints: clamp(s.hints, 0, 5, 2), custom: String(s.custom || '').slice(0, 20000), customOnly: !!s.customOnly };
        push(r);
      } break;
      case 'start': if (!owner || (r.phase !== 'lobby')) return;
        if (r.players.size < 2) return err('Need at least 2 players');
        if (r.set.customOnly && customList(r).length < 10) return err('Custom-only needs at least 10 words');
        r.players.forEach(p => (p.score = 0)); r.round = 1; r.idx = 0; r.order = [...r.players.keys()]; next(r); break;
      case 'lobby': if (owner && r.phase === 'end') { r.phase = 'lobby'; push(r); } break;
      case 'choose': if (r.phase === 'choosing' && r.drawer === me.id && r.choices[m.i]) choose(r, r.choices[m.i]); break;
      case 'op': if (!drawing || r.ops.length > 30000) return; r.ops.push(m.o);
        r.players.forEach(p => p !== me && send(p, { t: 'op', o: m.o })); break;
      case 'clear': if (!drawing) return; r.ops = []; r.players.forEach(p => p !== me && send(p, { t: 'clear' })); break;
      case 'vote': if (r.phase !== 'drawing' || r.drawer === me.id || me.vote) return; me.vote = m.v > 0 ? 1 : -1; if (m.v > 0) r.likes++; else r.dislikes++; push(r); break;
      case 'kick': { const t = r.players.get(m.id); if (!t || t === me || t.id === r.owner) return;
        if (!owner && r.players.size < 3) return err('Vote-kick needs at least 3 players');
        const vs = r.kicks.get(t.id) || new Set(); vs.add(me.id); r.kicks.set(t.id, vs);
        const need = Math.floor((r.players.size - 1) / 2) + 1;
        if (owner || vs.size >= need) return drop(t, 'You were kicked from the lobby');
        sys(r, `${me.name} is voting to kick ${t.name} (${vs.size}/${need})`); break; }
      case 'ban': { const t = r.players.get(m.id); if (!owner || !t || t === me) return; r.bans.add(t.ip); drop(t, 'You were banned from this lobby'); break; }
      case 'chat': chat(r, me, m.x); break;
    }
  });
  ws.on('close', () => r && me && leave(r, me));
});
srv.listen(process.env.PORT || 3000, () => console.log('Running on http://localhost:' + (process.env.PORT || 3000)));
