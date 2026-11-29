const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');
const PORT = process.env.PORT || 3000;
const MAXT = 25;
const WINDOW = 30000, MAXD = 25;   // Torn: 30-second window, distraction capped at level 25
const W = { p: { n: 'SMG', d: [100, 160] }, s: { n: 'Blowgun', d: [60, 100] }, m: { n: 'Cattle Prod', d: [70, 130] }, g: { n: 'Grenade', d: [20, 40] } };
const rand = (a, b) => a + Math.random() * (b - a);
const rid = n => [...Array(n)].map(() => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.random() * 32 | 0]).join('');
const clean = s => String(s || '').replace(/[<>&"]/g, '').trim().slice(0, 20);

const server = http.createServer((req, res) => {
  if (req.url === '/healthz') return res.end('ok');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  const f = ['public/index.html', 'index.html'].map(p => path.join(__dirname, p)).find(fs.existsSync);
  res.end(fs.readFileSync(f));
});
const wss = new WebSocketServer({ server });
const rooms = new Map();

function newRoom() {
  return {
    key: crypto.randomBytes(8).toString('hex'), clients: new Set(), botNext: {}, defNext: 0, dirty: true, last: Date.now(), lastHit: {},
    S: { status: 'lobby', t0: 0, def: { hp: 3000, max: 3000, str: 100, spd: 100, dex: 100, def: 100 }, att: {}, lobby: {}, bench: [], botN: 0, log: [] }
  };
}
const mkAtt = (name, bot) => ({ name, bot, hp: 2000, dist: 0, turns: 0, g: false, last: 0 });
function addLog(R, m, c) {
  const S = R.S;
  S.log.unshift({ m, c: c || '', t: S.t0 ? ((Date.now() - S.t0) / 1000).toFixed(1) + 's' : '0.0s' });
  S.log = S.log.slice(0, 40); R.dirty = true;
}

// Distraction level D for attacker `id` = number of OTHER attackers who made an aggressive action
// within the last 30 s AND since this attacker's own last action (own action resets it to 0). Capped at 25.
function distOf(S, id, now) {
  const me = S.att[id]; let n = 0;
  for (const o in S.att) {
    if (o === id) continue;
    const t = S.att[o].last;
    if (t && now - t <= WINDOW && t > me.last) n++;
  }
  return Math.min(MAXD, n);
}
function refreshDist(R) {
  const now = Date.now();
  for (const id in R.S.att) { const d = distOf(R.S, id, now); if (R.S.att[id].dist !== d) { R.S.att[id].dist = d; R.dirty = true; } }
}

// returns a denial message, or null when the hit was applied
function doHit(R, id, w) {
  const S = R.S, a = S.att[id];
  if (!a || !W[w]) return 'You’re not in the attack yet — wait for the host to send you in.';
  if (S.status === 'lobby') return 'The fight hasn’t started — the host has to press “Start fight”.';
  if (S.status !== 'live') return 'The fight is over.';
  if (!a.bot && a.hp <= 0) return 'The defender knocked you down — you can’t attack any more.';
  if (a.turns >= MAXT) return `You’ve used all ${MAXT} of your turns.`;
  if (w === 'g' && a.g) return 'You’ve already thrown your grenade.';
  if (w !== 'g' && !a.g) return 'Throw your grenade first — it unlocks your other weapons.';
  const now = Date.now(), d = S.def, k = distOf(S, id, now); a.turns++;
  // Suppression debuff: Defense and Dexterity are multiplied by 1 / 2^D
  const defE = d.def / 2 ** k, dexE = d.dex / 2 ** k;
  const miss = Math.max(0, (dexE - 100) / (dexE + 100));
  // Aggression debuff: after this turn the defender gets a turn with probability 1 / (D + 1)
  const respChance = 1 / (k + 1), responds = Math.random() < respChance;
  const cls = a.bot ? '' : 'me';
  let txt;
  if (Math.random() < miss) txt = `${a.name} missed with ${W[w].n}`;
  else {
    const dmg = Math.round(rand(...W[w].d) * 200 / (100 + defE));
    d.hp = Math.max(0, d.hp - dmg);
    txt = `${a.name} hit with <b>${W[w].n}</b> for <b>${dmg}</b>`;
  }
  if (w === 'g') a.g = true;
  a.last = now;                                   // every attack is an aggressive action
  if (d.hp <= 0) { S.status = 'won'; addLog(R, txt, cls); addLog(R, 'Defender eliminated. Nice rotation!', 'ok'); refreshDist(R); R.dirty = true; return null; }
  addLog(R, `${txt} · D=${k}, defender response chance ${Math.round(respChance * 100)}% → ${responds ? 'it responds' : 'no response'}`, cls);
  if (k > 0 && k === Object.keys(S.att).length - 1) addLog(R, `★ PERFECT ROTATION — every other attacker hit before ${a.name}`, 'ok');
  if (responds) defTurn(R, id);
  refreshDist(R); R.dirty = true; return null;
}

// Defender's turn against the attacker who just hit. Strength = damage, Speed = accuracy (simulator settings).
function defTurn(R, id) {
  const S = R.S, a = S.att[id];
  if (a.bot) return addLog(R, `Defender turned on ${a.name} (bots can’t be hurt)`, 'bad');
  if (a.hp <= 0) return;
  if (Math.random() > Math.min(0.95, 0.6 * S.def.spd / 100)) return addLog(R, `Defender swung at ${a.name} and missed`, 'bad');
  const dmg = Math.round(rand(60, 100) * S.def.str / 100);
  a.hp = Math.max(0, a.hp - dmg); addLog(R, `Defender hit ${a.name} for ${dmg}`, 'bad');
  if (!Object.values(S.att).some(x => x.bot || x.hp > 0)) { S.status = 'lost'; addLog(R, 'All attackers are down.', 'bad'); }
}

function hostAct(R, m) {
  const S = R.S, d = S.def, id = m.id, v = +m.v || 0;
  switch (m.a) {
    case 'start':
      if (S.status === 'live') return 'The fight is already running.';
      if (S.status !== 'lobby') return 'The fight has ended — press “Reset” before starting again.';
      if (!Object.keys(S.att).length) return 'Nobody is in the attack yet — send at least one player or bot in from the lobby first.';
      S.status = 'live'; S.t0 = Date.now(); R.defNext = 0; addLog(R, 'Fight started.', 'ok'); break;
    case 'reset':
      if (S.status === 'lobby' && !S.t0) return 'Nothing to reset — the fight hasn’t started yet.';
      S.status = 'lobby'; S.t0 = 0; d.hp = d.max; R.botNext = {}; R.defNext = 0; S.log = [];
      for (const i in S.att) Object.assign(S.att[i], { hp: 2000, dist: 0, turns: 0, g: false, last: 0 });
      addLog(R, 'Fight reset.'); break;
    case 'admit': {
      if (S.att[id]) return 'That attacker is already in the fight.';
      const b = S.bench.findIndex(x => x.id === id);
      if (b >= 0) { S.att[id] = mkAtt(S.bench[b].name, true); S.bench.splice(b, 1); }
      else if (S.lobby[id]) { S.att[id] = mkAtt(S.lobby[id].name, false); delete S.lobby[id]; }
      else return 'That player is no longer in the lobby (they may have left).';
      addLog(R, `${S.att[id].name} joined the attack${S.status === 'live' ? ' mid-fight' : ''}.`); break; }
    case 'kick': {
      const x = S.att[id]; if (!x) return 'That attacker isn’t in the fight.';
      addLog(R, `${x.name} left the attack.`);
      if (x.bot) S.bench.push({ id, name: x.name }); else S.lobby[id] = { name: x.name };
      delete S.att[id]; delete R.botNext[id]; break; }
    case 'addbot':
      if (S.bench.length + Object.values(S.att).filter(x => x.bot).length >= 10) return 'Maximum of 10 bots reached.';
      S.botN++; S.bench.push({ id: 'bot' + S.botN, name: 'Bot ' + S.botN }); break;
    case 'stat': {
      if (!['hp', 'def', 'dex', 'str', 'spd'].includes(id)) return 'Unknown stat.';
      if (id === 'hp') {
        if (d.max + v < 500) return 'Max life can’t go below 500.';
        if (d.max + v > 100000) return 'Max life can’t go above 100,000.';
        d.max += v; d.hp = Math.min(d.max, Math.max(1, d.hp + v));
      } else {
        if (d[id] + v < 25) return `${id.toUpperCase()} can’t go below 25.`;
        if (d[id] + v > 2000) return `${id.toUpperCase()} can’t go above 2000.`;
        d[id] += v;
      }
      addLog(R, `Host changed defender ${id.toUpperCase()} to ${id === 'hp' ? d.max : d[id]}.`); break; }
    default: return 'Unknown action.';
  }
  R.dirty = true; return null;
}

function tick() {
  for (const R of rooms.values()) {
    const S = R.S; if (S.status !== 'live') continue;
    const now = Date.now();
    for (const id in S.att) {
      const a = S.att[id]; if (!a.bot || a.turns >= MAXT) continue;
      if (!R.botNext[id]) R.botNext[id] = now + rand(800, 2500);
      if (now >= R.botNext[id]) {
        R.botNext[id] = now + rand(1500, 3500);
        doHit(R, id, a.g ? 'psm'[Math.floor(Math.random() * 3)] : 'g');
        if (S.status !== 'live') break;
      }
    }
    refreshDist(R);   // levels decay as the 30-second window expires
  }
}
function broadcast() {
  for (const R of rooms.values()) {
    if (!R.dirty) continue; R.dirty = false;
    const msg = JSON.stringify({ t: 'state', S: R.S });
    for (const c of R.clients) if (c.readyState === 1) c.send(msg);
  }
}
setInterval(tick, 300); setInterval(broadcast, 150);
setInterval(() => { for (const [k, R] of rooms) if (Date.now() - R.last > 6 * 3600e3) rooms.delete(k); }, 600e3);

wss.on('connection', ws => {
  const send = o => ws.readyState === 1 && ws.send(JSON.stringify(o));
  const deny = msg => send({ t: 'deny', msg });
  const attach = (R, code) => { ws.R = R; ws.code = code; R.clients.add(ws); R.dirty = true; };
  ws.on('close', () => ws.R && ws.R.clients.delete(ws));
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'create') {
      let code; do code = rid(5); while (rooms.has(code));
      const R = newRoom(); rooms.set(code, R); return send({ t: 'created', room: code, key: R.key });
    }
    if (m.t === 'host' || m.t === 'watch') {
      const R = rooms.get(String(m.room || '').toUpperCase());
      if (!R) return send({ t: 'err', msg: 'That room doesn’t exist (it may have expired). Ask the host for a fresh link.' });
      if (m.t === 'host') {
        if (m.key !== R.key) return send({ t: 'err', msg: 'Wrong host key for this room.' });
        ws.host = true;
      } else ws.pid = String(m.pid || '').slice(0, 16);
      return attach(R, m.room);
    }
    const R = ws.R; if (!R) return; R.last = Date.now();
    if (m.t === 'act') return ws.host ? (e => e && deny(e))(hostAct(R, m)) : deny('Only the host can do that.');
    if (!ws.pid) return;
    if (m.t === 'join') {
      const name = clean(m.name) || 'Player';
      if (R.S.att[ws.pid]) return deny('You’re already in the attack.');
      if (Object.keys(R.S.lobby).length >= 60) return deny('The lobby is full (60 players).');
      R.S.lobby[ws.pid] = { name }; R.dirty = true; return;
    }
    if (m.t === 'leave') {
      delete R.S.lobby[ws.pid]; delete R.S.att[ws.pid]; R.dirty = true; return;
    }
    if (m.t === 'hit') {
      if (Date.now() - (R.lastHit[ws.pid] || 0) < 600) return deny('Slow down — wait a moment between attacks.');
      R.lastHit[ws.pid] = Date.now();
      const e = doHit(R, ws.pid, m.w); if (e) deny(e);
    }
  });
});
server.listen(PORT, () => console.log('Group Attack running on port ' + PORT));
