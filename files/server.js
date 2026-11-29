const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');
const PORT = process.env.PORT || 3000;
const MAXT = 25;
const WINDOW = 30000, MAXD = 25;      // Torn: 30-second window, distraction capped at level 25
const DOWN_MS = 10000;                // cooldown before a hospitalized attacker can attack again
const POISON_MS = 12000, STUN_MS = 6000;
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
    key: crypto.randomBytes(8).toString('hex'), clients: new Set(), botNext: {}, dirty: true, last: Date.now(), lastHit: {},
    S: { status: 'lobby', t0: 0, initiated: false,
      def: { hp: 3000, max: 3000, str: 100, spd: 100, dex: 100, def: 100, poisonUntil: 0, nextPoison: 0, stunUntil: 0, fx: { poison: false, stun: false } },
      att: {}, lobby: {}, bench: [], botN: 0, log: [] }
  };
}
const mkAtt = (name, bot) => ({ name, bot, hp: 2000, dist: 0, turns: 0, g: false, last: 0, downUntil: 0, downSec: 0 });
const isDown = (a, now) => a.downUntil > now;
function addLog(R, m, c, n) {
  R.S.log.unshift({ m, c: c || '', n: n || '', t: new Date().toISOString().slice(11, 19) });   // clock time, UTC like Torn's TCT
  R.S.log = R.S.log.slice(0, 80); R.dirty = true;
}

// ---- Distraction: level D for attacker `id` = number of OTHER attackers who made an aggressive action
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
// Bots only act "in rotation": every other attacker who is currently active (acted in the last 30 s and
// is able to act) must have hit since this bot's last action.
function inRotation(S, id, now) {
  const me = S.att[id]; let need = 0, got = 0;
  for (const o in S.att) {
    if (o === id) continue;
    const x = S.att[o];
    if (!x.last || now - x.last > WINDOW || isDown(x, now) || x.turns >= MAXT) continue;
    need++; if (x.last > me.last) got++;
  }
  return got === need;
}

function phrase(n, w, hit, crit, dmg) {
  if (w === 'm') return hit ? `${n} ${crit ? 'critically hit' : 'hit'} Defender with their Cattle Prod for <b>${dmg}</b>` : `${n} missed Defender with their Cattle Prod`;
  if (w === 'g') return `${n} threw a Grenade ${hit ? `hitting Defender for <b>${dmg}</b>` : 'missing Defender'}`;
  return `${n} fired their ${W[w].n} ${hit ? `${crit ? 'critically hitting' : 'hitting'} Defender for <b>${dmg}</b>` : 'missing Defender'}`;
}

// returns a denial message, or null when the action was applied
function doHit(R, id, w) {
  const S = R.S, a = S.att[id], now = Date.now();
  if (!a || !W[w]) return 'You’re not in the attack yet — wait for the host to send you in.';
  if (S.status === 'lobby') return 'The fight hasn’t started — the host has to press “Start fight”.';
  if (S.status !== 'live') return 'The fight is over.';
  if (isDown(a, now)) return `You’re hospitalized — you can attack again in ${Math.ceil((a.downUntil - now) / 1000)}s.`;
  if (a.turns >= MAXT) return `You’ve used all ${MAXT} of your turns.`;
  if (w === 'g' && a.g) return 'You’ve already thrown your grenade.';
  if (w !== 'g' && !a.g) return 'Throw your grenade first — it unlocks your other weapons.';
  const d = S.def, k = distOf(S, id, now), cls = a.bot ? '' : 'me', name = `<b>${a.name}</b>`;
  a.turns++;
  if (!S.initiated) { S.initiated = true; addLog(R, `${name} initiated an attack against Defender`, cls); }
  // Suppression debuff: Defense and Dexterity are multiplied by 1 / 2^D
  const defE = d.def / 2 ** k, dexE = d.dex / 2 ** k;
  const hit = Math.random() >= Math.max(0, (dexE - 100) / (dexE + 100));
  const crit = hit && w !== 'g' && Math.random() < 0.1;
  let dmg = 0;
  if (hit) { dmg = Math.round(rand(...W[w].d) * 200 / (100 + defE) * (crit ? 2 : 1)); d.hp = Math.max(0, d.hp - dmg); }
  // Aggression debuff: after this turn the defender gets a turn with probability 1 / (D + 1)
  const chance = 1 / (k + 1);
  let stunned = d.stunUntil > now;
  const stunNew = hit && w === 'm' && Math.random() < 0.5;
  if (stunNew) { d.stunUntil = now + STUN_MS; stunned = true; }
  const responds = !stunned && Math.random() < chance;
  addLog(R, phrase(name, w, hit, crit, dmg), cls,
    `D=${k} · response chance ${Math.round(chance * 100)}% → ${stunned ? 'defender is stunned' : responds ? 'it responds' : 'no response'}`);
  if (w === 'g') a.g = true;
  a.last = now;                                   // every attack is an aggressive action
  if (d.hp <= 0) { S.status = 'won'; addLog(R, `${name} hospitalized Defender`, 'ok'); refreshDist(R); return null; }
  if (hit && w === 's') { d.poisonUntil = now + POISON_MS; if (!d.nextPoison || d.nextPoison < now) d.nextPoison = now + 2000; addLog(R, 'Defender is poisoned'); }
  if (stunNew) addLog(R, 'Defender is stunned');
  if (k > 0 && k === Object.keys(S.att).length - 1) addLog(R, `★ PERFECT ROTATION — every other attacker hit before ${a.name}`, 'ok');
  if (responds) defTurn(R, id, now);
  if (Object.values(S.att).every(x => x.turns >= MAXT)) { S.status = 'over'; addLog(R, 'All attackers are out of turns.'); }
  refreshDist(R); return null;
}

// Defender's turn against the attacker who just hit. Strength = damage, Speed = accuracy (simulator settings).
function defTurn(R, id, now) {
  const S = R.S, a = S.att[id], n = `<b>${a.name}</b>`;
  if (a.bot) return addLog(R, `Defender turned on ${n} (bots can’t be hurt)`, 'bad');
  if (a.hp <= 0) return;
  if (Math.random() > Math.min(0.95, 0.6 * S.def.spd / 100)) return addLog(R, `Defender missed ${n}`, 'bad');
  const dmg = Math.round(rand(60, 100) * S.def.str / 100);
  a.hp = Math.max(0, a.hp - dmg); addLog(R, `Defender hit ${n} for <b>${dmg}</b>`, 'bad');
  if (a.hp <= 0) { a.downUntil = now + DOWN_MS; a.downSec = DOWN_MS / 1000; addLog(R, `Defender hospitalized ${n}`, 'bad', `back in the fight in ${DOWN_MS / 1000}s`); }
}

function hostAct(R, m) {
  const S = R.S, d = S.def, id = m.id, v = +m.v || 0;
  switch (m.a) {
    case 'start':
      if (S.status === 'live') return 'The fight is already running.';
      if (S.status !== 'lobby') return 'The fight has ended — press “Reset” before starting again.';
      if (!Object.keys(S.att).length) return 'Nobody is in the attack yet — send at least one player or bot in from the lobby first.';
      S.status = 'live'; S.t0 = Date.now(); S.initiated = false; addLog(R, 'Fight started.', 'ok'); break;
    case 'reset':
      if (S.status === 'lobby' && !S.t0) return 'Nothing to reset — the fight hasn’t started yet.';
      S.status = 'lobby'; S.t0 = 0; S.initiated = false; d.hp = d.max; R.botNext = {}; S.log = [];
      Object.assign(d, { poisonUntil: 0, nextPoison: 0, stunUntil: 0, fx: { poison: false, stun: false } });
      for (const i in S.att) Object.assign(S.att[i], { hp: 2000, dist: 0, turns: 0, g: false, last: 0, downUntil: 0, downSec: 0 });
      addLog(R, 'Fight reset.'); break;
    case 'admit': {
      if (S.att[id]) return 'That attacker is already in the fight.';
      const b = S.bench.findIndex(x => x.id === id);
      if (b >= 0) { S.att[id] = mkAtt(S.bench[b].name, true); S.bench.splice(b, 1); }
      else if (S.lobby[id]) { S.att[id] = mkAtt(S.lobby[id].name, false); delete S.lobby[id]; }
      else return 'That player is no longer in the lobby (they may have left).';
      addLog(R, `<b>${S.att[id].name}</b> joined the fight against Defender`); break; }
    case 'kick': {
      const x = S.att[id]; if (!x) return 'That attacker isn’t in the fight.';
      addLog(R, `<b>${x.name}</b> left the fight`);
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
    const now = Date.now(), d = S.def;
    // hospital cooldown: bring attackers back after 10 s
    for (const id in S.att) {
      const a = S.att[id]; if (!a.downUntil) continue;
      if (now >= a.downUntil) { a.downUntil = 0; a.downSec = 0; a.hp = 2000; addLog(R, `<b>${a.name}</b> is back in the fight`); }
      else { const s = Math.ceil((a.downUntil - now) / 1000); if (s !== a.downSec) { a.downSec = s; R.dirty = true; } }
    }
    // poison: damage over time, ignores Defense, is not an aggressive action (no distraction)
    if (d.poisonUntil > now && now >= d.nextPoison) {
      d.nextPoison = now + 2000;
      const p = Math.round(rand(15, 25)); d.hp = Math.max(0, d.hp - p);
      addLog(R, `Poison damaged Defender for <b>${p}</b>`);
      if (d.hp <= 0) { S.status = 'won'; addLog(R, 'Defender succumbed to the poison.', 'ok'); continue; }
    }
    const fx = { poison: d.poisonUntil > now, stun: d.stunUntil > now };
    if (fx.poison !== d.fx.poison || fx.stun !== d.fx.stun) { d.fx = fx; R.dirty = true; }
    // bots: only attack when it is their turn in the rotation
    for (const id in S.att) {
      const a = S.att[id]; if (!a.bot || a.turns >= MAXT) continue;
      if (!R.botNext[id]) R.botNext[id] = now + rand(800, 2500);
      if (now >= R.botNext[id] && inRotation(S, id, now)) {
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
    if (m.t === 'leave') { delete R.S.lobby[ws.pid]; delete R.S.att[ws.pid]; R.dirty = true; return; }
    if (m.t === 'hit') {
      if (Date.now() - (R.lastHit[ws.pid] || 0) < 600) return deny('Slow down — wait a moment between attacks.');
      R.lastHit[ws.pid] = Date.now();
      const e = doHit(R, ws.pid, m.w); if (e) deny(e);
    }
  });
});
server.listen(PORT, () => console.log('Group Attack running on port ' + PORT));
