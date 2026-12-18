'use strict';

const fs = require('fs');
const path = require('path');

const DATA_VERSION = 1;
const STEP = 8;
const TICKRATE = 64;

const EVENT_NAMES = [
  'round_start', 'round_end', 'round_freeze_end',
  'player_death', 'player_hurt',
  'bomb_planted', 'bomb_defused', 'bomb_exploded', 'bomb_pickup', 'bomb_dropped',
  'smokegrenade_detonate', 'smokegrenade_expired',
  'flashbang_detonate', 'hegrenade_detonate',
  'molotov_detonate', 'inferno_startburn', 'inferno_expire', 'decoy_started',
];
const PLAYER_EXTRA = ['X', 'Y', 'Z', 'health', 'team_num'];
const OTHER_EXTRA = ['total_rounds_played'];
const TICK_PROPS = [
  'X', 'Y', 'Z', 'yaw', 'health', 'team_num', 'active_weapon_name',
  'armor_value', 'balance', 'is_defusing', 'team_rounds_total', 'is_bomb_planted',
];

const WEAPON_RU = {
  ak47: 'AK-47', m4a1: 'M4A4', m4a1_silencer: 'M4A1-S', awp: 'AWP', deagle: 'Desert Eagle',
  usp_silencer: 'USP-S', hkp2000: 'P2000', glock: 'Glock-18', p250: 'P250', fiveseven: 'Five-SeveN',
  tec9: 'Tec-9', cz75a: 'CZ75-Auto', revolver: 'R8 Revolver', dualberettas: 'Dual Berettas',
  galilar: 'Galil AR', famas: 'FAMAS', sg556: 'SG 553', aug: 'AUG', ssg08: 'SSG 08',
  sawedoff: 'Sawed-Off', mag7: 'MAG-7', nova: 'Nova', xm1014: 'XM1014', negev: 'Negev', m249: 'M249',
  mp9: 'MP9', mp7: 'MP7', mp5sd: 'MP5-SD', ump45: 'UMP-45', p90: 'P90', bizon: 'PP-Bizon', mac10: 'MAC-10',
  hegrenade: 'HE-граната', flashbang: 'Световая граната', smokegrenade: 'Дымовая граната',
  molotov: 'Коктейль Молотова', inferno: 'Зажигательная граната', decoy: 'Ложная граната',
  taser: 'Zeus x27', knife: 'Нож', knife_t: 'Нож', knife_ct: 'Нож', bayonet: 'Штык-нож',
  world: 'Мир', worldspawn: 'Мир', trigger_hurt: 'Окружение', planted_c4: 'C4', c4: 'C4',
  flashbang_projectile: 'Световая граната', inferno_projectile: 'Зажигательная граната',
};

function prettyWeapon(raw) {
  if (!raw) return '—';
  const k = String(raw).toLowerCase();
  if (WEAPON_RU[k]) return WEAPON_RU[k];
  return String(raw).replace(/^weapon_/, '').replace(/_/g, ' ');
}

function num(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function round1(v) {
  return Math.round(v * 10) / 10;
}

function b64(arr) {
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64');
}

const WEAPON_TYPE_ALIASES = {
  CSmokeGrenadeProjectile: 'smoke',
  CFlashbangProjectile: 'flash',
  CHEGrenadeProjectile: 'he',
  CMolotovProjectile: 'molotov',
  CIncendiaryGrenadeProjectile: 'molotov',
  CIncendiaryProjectile: 'molotov',
  CDecoyProjectile: 'decoy',
};

function buildBase(demoPath, progress) {
  const { parseHeader, parsePlayerInfo, parseEvents, parseTicks } = require('@laihoe/demoparser2');
  const stat = fs.statSync(demoPath);
  progress('header', 4, 'Читаю заголовок демо');
  const headerRaw = parseHeader(demoPath) || {};
  const header = {
    map: headerRaw.map_name || '',
    server: headerRaw.server_name || '',
    client: headerRaw.client_name || '',
    patch: headerRaw.patch_version || '',
    demoVersion: headerRaw.demo_version_name || '',
  };

  progress('info', 8, 'Список игроков');
  let info = [];
  try { info = parsePlayerInfo(demoPath) || []; } catch (e) { info = []; }

  progress('events', 14, 'Извлекаю события матча');
  const evRaw = parseEvents(demoPath, EVENT_NAMES, PLAYER_EXTRA, OTHER_EXTRA) || [];
  const byName = {};
  for (const e of evRaw) (byName[e.event_name] || (byName[e.event_name] = [])).push(e);
  for (const k of Object.keys(byName)) byName[k].sort((a, b) => a.tick - b.tick);

  const roundStarts = byName.round_start || [];
  const roundEnds = byName.round_end || [];
  const roundFreezes = byName.round_freeze_end || [];

  let maxEventTick = 0;
  for (const e of evRaw) if (e.tick > maxEventTick) maxEventTick = e.tick;
  const sampleEnd = Math.ceil((maxEventTick + 640) / STEP) * STEP;
  const nFrames = Math.floor(sampleEnd / STEP) + 1;

  progress('ticks', 24, 'Читаю тики и позиции игроков');
  const ticks = new Array(nFrames);
  for (let i = 0; i < nFrames; i++) ticks[i] = i * STEP;
  const rows = parseTicks(demoPath, TICK_PROPS, ticks) || [];

  // Players
  const players = [];
  const pIndex = new Map();
  function addPlayer(sid, name) {
    if (!sid) return -1;
    if (pIndex.has(sid)) return pIndex.get(sid);
    const idx = players.length;
    pIndex.set(sid, idx);
    players.push({ sid, name: name || sid, slot: idx });
    return idx;
  }
  for (const it of info) addPlayer(String(it.steamid), it.name || '');
  // Also any steamids appearing in tick rows
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || !r.steamid) continue;
    if (!pIndex.has(String(r.steamid))) addPlayer(String(r.steamid), r.player_name || '');
  }

  const nPlayers = players.length;
  const arrX = players.map(() => new Float32Array(nFrames));
  const arrY = players.map(() => new Float32Array(nFrames));
  const arrZ = players.map(() => new Float32Array(nFrames));
  const arrYaw = players.map(() => new Int16Array(nFrames));
  const arrHp = players.map(() => new Uint8Array(nFrames));
  const arrTeam = players.map(() => new Uint8Array(nFrames));
  const arrWpn = players.map(() => new Uint8Array(nFrames));
  const arrArmor = players.map(() => new Uint8Array(nFrames));
  const arrFlags = players.map(() => new Uint8Array(nFrames));
  const arrBal = players.map(() => new Uint16Array(nFrames));
  for (let p = 0; p < nPlayers; p++) {
    arrYaw[p].fill(0);
    arrBal[p].fill(0);
  }
  const weapons = ['—'];
  const weaponIdx = new Map([['—', 0]]);
  function getWeaponIdx(name) {
    const nm = name ? String(name) : '—';
    let i = weaponIdx.get(nm);
    if (i === undefined) {
      i = weapons.length;
      weapons.push(nm);
      weaponIdx.set(nm, i);
    }
    return i;
  }
  const sc = new Uint8Array(nFrames);
  const st = new Uint8Array(nFrames);
  const pl = new Uint8Array(nFrames);

  // latest names from ticks (in case info is stale)
  const lastX = new Float32Array(nPlayers);
  const lastY = new Float32Array(nPlayers);
  const lastZ = new Float32Array(nPlayers);
  const lastYaw = new Int16Array(nPlayers);

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || typeof r.tick !== 'number') continue;
    const fi = Math.floor(r.tick / STEP);
    if (fi < 0 || fi >= nFrames) continue;
    const p = pIndex.get(String(r.steamid));
    if (p === undefined) continue;
    if (r.player_name && players[p].name !== r.player_name) players[p].name = r.player_name;
    let x = num(r.X, NaN), y = num(r.Y, NaN), z = num(r.Z, NaN);
    // guard against teleport / missing values
    if (Number.isFinite(x)) lastX[p] = x; else x = lastX[p];
    if (Number.isFinite(y)) lastY[p] = y; else y = lastY[p];
    if (Number.isFinite(z)) lastZ[p] = z; else z = lastZ[p];
    arrX[p][fi] = x; arrY[p][fi] = y; arrZ[p][fi] = z;
    let yaw = num(r.yaw, NaN);
    if (Number.isFinite(yaw)) {
      yaw = ((yaw + 180) % 360 + 360) % 360 - 180;
      lastYaw[p] = Math.max(-18000, Math.min(18000, Math.round(yaw * 100)));
    }
    arrYaw[p][fi] = lastYaw[p];
    const h = num(r.health, 0);
    arrHp[p][fi] = Math.max(0, Math.min(255, Math.round(h)));
    arrTeam[p][fi] = num(r.team_num, 0);
    arrWpn[p][fi] = getWeaponIdx(r.active_weapon_name);
    arrArmor[p][fi] = Math.max(0, Math.min(255, Math.round(num(r.armor_value, 0))));
    let flags = 0;
    if (r.is_defusing) flags |= 1;
    arrFlags[p][fi] = flags;
    arrBal[p][fi] = Math.max(0, Math.min(65535, Math.round(num(r.balance, 0))));
    const tn = num(r.team_num, 0);
    const srt = num(r.team_rounds_total, -1);
    if (srt >= 0) {
      if (tn === 3 && srt < 30) sc[fi] = srt;
      if (tn === 2 && srt < 30) st[fi] = srt;
    }
    if (r.is_bomb_planted) pl[fi] = 1;
  }
  // forward-fill team scores and bomb planted for frames without rows
  let lsc = 0, lst = 0, lpl = 0;
  for (let fi = 0; fi < nFrames; fi++) {
    if (sc[fi] === 0 && fi > 0 && lsc > 0) sc[fi] = lsc; else lsc = sc[fi];
    if (st[fi] === 0 && fi > 0 && lst > 0) st[fi] = lst; else lst = st[fi];
    if (pl[fi] === 0 && lpl === 1 && fi > 0) {
      // keep planted until a kill/defuse/explode resets it later; simplest: leave as reported
    }
    lpl = pl[fi];
  }

  progress('build', 88, 'Собираю раунды и статистику');

  // Rounds. Chronological index of round_start / round_freeze_end / round_end is the
  // reliable numbering (their total_rounds_played fields are shifted when a knife round exists).
  const rounds = [];
  const nRounds = Math.min(roundStarts.length, roundEnds.length);
  const lastTickClamp = sampleEnd;
  for (let i = 0; i < nRounds; i++) {
    const re = roundEnds[i];
    const start = roundStarts[i] ? roundStarts[i].tick : (i === 0 ? 0 : rounds[rounds.length - 1].end);
    let freeze = roundFreezes[i] ? roundFreezes[i].tick : start;
    if (freeze > re.tick) freeze = start;
    const end = re.tick;
    const nextStart = (i + 1 < nRounds && roundStarts[i + 1]) ? roundStarts[i + 1].tick : Math.min(lastTickClamp, end + 640);
    rounds.push({
      i,
      start,
      freeze,
      end,
      next: nextStart,
      winner: re.winner === 'T' ? 'T' : (re.winner === 'CT' ? 'CT' : ''),
      reason: re.reason || '',
      knife: false,
      sc: 0,
      st: 0,
    });
  }
  // Knife round detection: all alive players hold a knife at freeze end
  for (const rd of rounds) {
    const fi = Math.max(0, Math.min(nFrames - 1, Math.round(rd.freeze / STEP)));
    let alive = 0, knives = 0;
    for (let p = 0; p < nPlayers; p++) {
      if (arrHp[p][fi] > 0 && arrTeam[p][fi] > 1) {
        alive++;
        const wn = (weapons[arrWpn[p][fi]] || '').toLowerCase();
        if (/knife|bayonet|karambit|dagger|taser/.test(wn) && !/grenade/.test(wn)) knives++;
      }
    }
    rd.knife = alive >= 8 && knives === alive && rounds.length > 1 && rd.i === 0;
  }
  // Scores at the end of each round
  for (const rd of rounds) {
    const probeTick = Math.min(rd.next - STEP, rd.end + 320);
    const fi = Math.max(0, Math.min(nFrames - 1, Math.floor(probeTick / STEP)));
    rd.sc = sc[fi];
    rd.st = st[fi];
  }
  // Frame -> round index (0-based)
  const frameRound = new Uint8Array(nFrames);
  {
    let ri = 0;
    for (let fi = 0; fi < nFrames; fi++) {
      const t = fi * STEP;
      while (ri + 1 < rounds.length && t >= rounds[ri + 1].start) ri++;
      frameRound[fi] = ri;
    }
  }

  // Roster (team at the start of the first real round)
  const firstReal = rounds.find(r => !r.knife) || rounds[0];
  if (firstReal) {
    const fi = Math.max(0, Math.min(nFrames - 1, Math.round(firstReal.freeze / STEP)));
    for (let p = 0; p < nPlayers; p++) players[p].roster = arrTeam[p][fi] === 3 ? 'CT' : (arrTeam[p][fi] === 2 ? 'T' : '');
  }
  for (const p of players) if (!p.roster) p.roster = '';
  players.sort((a, b) => {
    const ra = a.roster === 'CT' ? 0 : 1, rb = b.roster === 'CT' ? 0 : 1;
    if (ra !== rb) return ra - rb;
    return a.name.localeCompare(b.name, 'ru');
  });
  // reorder arrays according to sorted players
  const order = players.map(p => pIndex.get(p.sid));
  const remap = arr => order.map(p => arr[p]);
  const oX = remap(arrX), oY = remap(arrY), oZ = remap(arrZ), oYaw = remap(arrYaw), oHp = remap(arrHp),
    oTeam = remap(arrTeam), oWpn = remap(arrWpn), oArmor = remap(arrArmor), oFlags = remap(arrFlags), oBal = remap(arrBal);

  // Events
  const events = [];
  const seenExpired = new Map();
  const expiredGrenades = {};
  for (const nm of ['smokegrenade_expired', 'inferno_expire']) {
    for (const e of byName[nm] || []) {
      const key = num(e.entityid, -1);
      if (key >= 0) expiredGrenades[key] = e.tick;
    }
  }
  function roundOf(e) {
    let lo = 0, hi = rounds.length - 1, found = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (rounds[mid].start <= e.tick) { found = rounds[mid].i; lo = mid + 1; } else hi = mid - 1;
    }
    return found;
  }
  function posXY(e) {
    let x = num(e.x, NaN), y = num(e.y, NaN);
    if (!Number.isFinite(x)) x = num(e.user_X, 0);
    if (!Number.isFinite(y)) y = num(e.user_Y, 0);
    return [round1(x || 0), round1(y || 0)];
  }
  function posZ(e) {
    let z = num(e.z, NaN);
    if (!Number.isFinite(z)) z = num(e.user_Z, 0);
    return round1(z || 0);
  }

  for (const e of byName.player_death || []) {
    const [x, y] = posXY(e);
    events.push({
      type: 'kill', tick: e.tick, round: roundOf(e),
      a: e.attacker_steamid ? String(e.attacker_steamid) : '', an: e.attacker_name || '',
      v: e.user_steamid ? String(e.user_steamid) : '', vn: e.user_name || '',
      as: e.assister_steamid ? String(e.assister_steamid) : '', asn: e.assister_name || '',
      w: prettyWeapon(e.weapon), hs: !!e.headshot, wb: num(e.penetrated, 0) > 0,
      ns: !!e.noscope, bl: !!e.attackerblind, dmg: num(e.dmg_health, 0), x, y,
    });
  }
  for (const e of byName.bomb_planted || []) {
    const [x, y] = posXY(e);
    events.push({ type: 'plant', tick: e.tick, round: roundOf(e), sid: e.user_steamid ? String(e.user_steamid) : '', name: e.user_name || '', x, y });
  }
  for (const e of byName.bomb_defused || []) {
    const [x, y] = posXY(e);
    events.push({ type: 'defuse', tick: e.tick, round: roundOf(e), sid: e.user_steamid ? String(e.user_steamid) : '', name: e.user_name || '', x, y });
  }
  for (const e of byName.bomb_exploded || []) {
    const [x, y] = posXY(e);
    events.push({ type: 'explode', tick: e.tick, round: roundOf(e), sid: e.user_steamid ? String(e.user_steamid) : '', name: e.user_name || '', x, y });
  }
  for (const e of byName.smokegrenade_detonate || []) {
    const [x, y] = posXY(e);
    const id = num(e.entityid, -1);
    const end = expiredGrenades[id] || e.tick + 18 * TICKRATE;
    events.push({ type: 'smoke', tick: e.tick, round: roundOf(e), sid: e.user_steamid ? String(e.user_steamid) : '', name: e.user_name || '', x, y, z: posZ(e), end });
  }
  for (const e of byName.flashbang_detonate || []) {
    const [x, y] = posXY(e);
    events.push({ type: 'flash', tick: e.tick, round: roundOf(e), sid: e.user_steamid ? String(e.user_steamid) : '', name: e.user_name || '', x, y, z: posZ(e) });
  }
  for (const e of byName.hegrenade_detonate || []) {
    const [x, y] = posXY(e);
    events.push({ type: 'he', tick: e.tick, round: roundOf(e), sid: e.user_steamid ? String(e.user_steamid) : '', name: e.user_name || '', x, y, z: posZ(e) });
  }
  for (const e of byName.inferno_startburn || []) {
    const [x, y] = posXY(e);
    const id = num(e.entityid, -1);
    const end = expiredGrenades[id] || e.tick + 7 * TICKRATE;
    events.push({ type: 'molotov', tick: e.tick, round: roundOf(e), sid: e.user_steamid ? String(e.user_steamid) : '', name: e.user_name || '', x, y, z: posZ(e), end });
  }
  for (const e of byName.decoy_started || []) {
    const [x, y] = posXY(e);
    events.push({ type: 'decoy', tick: e.tick, round: roundOf(e), sid: e.user_steamid ? String(e.user_steamid) : '', name: e.user_name || '', x, y, z: posZ(e), end: e.tick + 10 * TICKRATE });
  }
  events.sort((a, b) => {
    if (a.tick !== b.tick) return a.tick - b.tick;
    const prio = { plant: 0, defuse: 0, explode: 0, kill: 1, molotov: 2, smoke: 2, flash: 2, he: 2, decoy: 2 };
    return (prio[a.type] ?? 5) - (prio[b.type] ?? 5);
  });

  // Bomb carrier log
  const bombLog = [];
  for (const e of byName.bomb_pickup || []) {
    bombLog.push([e.tick, e.user_steamid ? String(e.user_steamid) : '']);
  }
  for (const e of byName.bomb_dropped || []) bombLog.push([e.tick, '']);
  for (const e of byName.bomb_planted || []) bombLog.push([e.tick, '']);
  bombLog.sort((a, b) => a[0] - b[0]);

  // Player stats (knife round excluded)
  const realRounds = rounds.filter(r => !r.knife).length;
  const stats = {};
  const mkStat = sid => (stats[sid] || (stats[sid] = { k: 0, d: 0, a: 0, hs: 0, dmg: 0 }));
  for (const p of players) mkStat(p.sid);
  const knifeRoundSet = new Set(rounds.filter(r => r.knife).map(r => r.i));
  for (const ev of events) {
    if (knifeRoundSet.has(ev.round)) continue;
    if (ev.type === 'kill') {
      if (ev.a && ev.a !== ev.v) { const s = mkStat(ev.a); s.k++; if (ev.hs) s.hs++; }
      if (ev.v) mkStat(ev.v).d++;
      if (ev.as) mkStat(ev.as).a++;
    }
  }
  for (const e of byName.player_hurt || []) {
    const r = roundOf(e);
    if (knifeRoundSet.has(r)) continue;
    const atk = e.attacker_steamid ? String(e.attacker_steamid) : '';
    const usr = e.user_steamid ? String(e.user_steamid) : '';
    if (!atk || atk === usr) continue;
    if (stats[atk]) stats[atk].dmg += Math.max(0, num(e.dmg_health, 0));
  }
  for (const sid of Object.keys(stats)) {
    const s = stats[sid];
    s.adr = realRounds ? Math.round(s.dmg / realRounds) : 0;
    s.hsp = s.k ? Math.round(s.hs / s.k * 100) : 0;
  }

  const data = {
    v: DATA_VERSION,
    step: STEP,
    tickrate: TICKRATE,
    file: { name: path.basename(demoPath), size: stat.size, mtimeMs: stat.mtimeMs },
    header,
    map: header.map || '',
    tickCount: nFrames,
    lastTick: sampleEnd,
    matchEndTick: maxEventTick,
    players: players.map(p => ({ sid: p.sid, name: p.name, roster: p.roster })),
    weapons,
    frames: {
      n: nFrames,
      sc: b64(sc),
      st: b64(st),
      pl: b64(pl),
      rd: b64(frameRound),
      players: {},
    },
    rounds,
    events,
    bombLog,
    stats,
    realRounds,
    knifeRounds: rounds.filter(r => r.knife).map(r => r.i),
  };
  players.forEach((p, i) => {
    data.frames.players[p.sid] = {
      X: b64(oX[i]), Y: b64(oY[i]), Z: b64(oZ[i]), yaw: b64(oYaw[i]),
      hp: b64(oHp[i]), team: b64(oTeam[i]), wpn: b64(oWpn[i]),
      armor: b64(oArmor[i]), flags: b64(oFlags[i]), bal: b64(oBal[i]),
    };
  });

  progress('done', 100, 'Готово');
  return data;
}

function buildGrenades(demoPath, progress) {
  const { parseGrenades } = require('@laihoe/demoparser2');
  progress('grenades', 0, 'Считаю траектории гранат');
  const rows = parseGrenades(demoPath) || [];
  progress('grenades', 70, 'Сжимаю траектории');
  // Group into continuous segments per entity
  const segs = new Map(); // key entity -> current segment
  const list = [];
  let cur = null;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.x === null || r.y === null || r.x === undefined) continue;
    const type = WEAPON_TYPE_ALIASES[r.grenade_type] || (String(r.grenade_type || '').toLowerCase().includes('smoke') ? 'smoke' : null);
    if (!type) continue;
    const id = r.grenade_entity_id;
    let seg = segs.get(id);
    if (!seg || r.tick - seg.lastT > 192 || Math.abs(r.x - seg.lastX) > 4000 || Math.abs(r.y - seg.lastY) > 4000) {
      seg = { ty: type, sid: String(r.steamid || ''), t0: r.tick, t: [], x: [], y: [], lastT: r.tick, lastX: r.x, lastY: r.y, lk: r.tick, lx: r.x, ly: r.y };
      segs.set(id, seg);
      list.push(seg);
    }
    const dx = r.x - seg.lx, dy = r.y - seg.ly;
    if (r.tick - seg.lk >= 2 || dx * dx + dy * dy >= 144 || seg.t.length === 0) {
      seg.t.push(r.tick - seg.t0);
      seg.x.push(Math.round(r.x));
      seg.y.push(Math.round(r.y));
      seg.lk = r.tick; seg.lx = r.x; seg.ly = r.y;
    }
    seg.lastT = r.tick; seg.lastX = r.x; seg.lastY = r.y;
  }
  const out = list.filter(s => s.t.length >= 2).map(s => ({ ty: s.ty, sid: s.sid, t0: s.t0, t: s.t, x: s.x, y: s.y }));
  progress('grenades', 100, 'Готово');
  return { list: out };
}

if (require.main === module) {
  const mode = process.argv[2];
  const demoPath = process.argv[3];
  const send = msg => { try { process.send && process.send(msg); } catch (e) { /* ignore */ } };
  const progress = (stage, pct, label) => send({ type: 'progress', stage, pct, label });
  try {
    if (mode === 'base') {
      const data = buildBase(demoPath, progress);
      send({ type: 'result', data });
    } else if (mode === 'grenades') {
      const data = buildGrenades(demoPath, progress);
      send({ type: 'result', data });
    } else {
      throw new Error('Unknown mode: ' + mode);
    }
    process.exit(0);
  } catch (err) {
    send({ type: 'error', message: String(err && err.message || err) });
    process.exit(1);
  }
}

module.exports = { buildBase, buildGrenades };
