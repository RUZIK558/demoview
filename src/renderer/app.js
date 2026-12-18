'use strict';

(function () {
  const $ = id => document.getElementById(id);
  const API = window.api;
  const TICKRATE_DEFAULT = 64;

  // ---------------------------------------------------------------- helpers
  function b64ToTyped(b64, Ctor) {
    const bin = atob(b64 || '');
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Ctor(bytes.buffer);
  }
  function fmtClock(sec) {
    sec = Math.max(0, Math.round(sec));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    if (h > 0) return h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    return m + ':' + String(s).padStart(2, '0');
  }
  function fmtSize(bytes) {
    if (!bytes) return '';
    if (bytes > 1048576 * 1024) return (bytes / 1048576 / 1024).toFixed(2) + ' ГБ';
    return (bytes / 1048576).toFixed(1) + ' МБ';
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  const REASONS = {
    ct_killed: 'Спецназ уничтожен',
    t_killed: 'Террористы уничтожены',
    bomb_exploded: 'Бомба взорвана',
    bomb_defused: 'Бомба обезврежена',
    time_ran_out: 'Время вышло',
    target_saved: 'Цель спасена',
    target_bombed: 'Цель взорвана',
    hostages_rescued: 'Заложники спасены',
    hostages_not_rescued: 'Заложники не спасены',
    round_draw: 'Ничья',
    game_start: 'Старт матча',
    surrender: 'Сдача',
    terrorists_win: 'Победа террористов',
    ct_win: 'Победа спецназа',
  };
  function prettyReason(r) {
    return REASONS[r] || (r ? String(r).replace(/_/g, ' ') : '—');
  }

  const SPEEDS = [0.25, 0.5, 1, 2, 4, 8];

  // ---------------------------------------------------------------- state
  const S = {
    maps: {},
    recents: [],
    demoPath: null,
    demo: null,
    mapCfg: null,
    mapName: '',
    players: [],
    playerBySid: {},
    frames: null,
    rounds: [],
    events: [],
    kills: [],
    stats: {},
    weapons: [],
    tickrate: 64,
    step: 8,
    maxTick: 0,
    bookmarks: [],
    grenades: null,
    grenadesReady: false,
    grenadesLoading: false,
    radarReady: false,
    radar: null,
    feed: { items: [], activeIdx: -1, roundRendered: -1 },
    rowEls: new Map(),
    parsingActive: false,
    parserOrder: ['header', 'info', 'events', 'ticks', 'build'],
    errors: [],
    snapCam: true,
    toastTimer: null,
    cs2Target: '',
  };

  const V = {
    tick: 0, playing: false, speed: 1, followSid: null, tab: 'events', feedAll: false,
    showGrenades: true, lastHudKey: '', lastHudSec: -1, lastRoundIdx: -1,
    lastRadarRenderTs: 0, lastFps: 0, framesDrawn: 0, fpsWindowStart: 0, demoEpoch: 0,
  };

  window.addEventListener('error', e => S.errors.push(String(e.message || e.error)));
  window.addEventListener('unhandledrejection', e => S.errors.push(String(e.reason)));

  // ---------------------------------------------------------------- welcome / recents
  function renderRecents() {
    const list = $('recentsList');
    const menu = $('recentsMenu');
    if (!S.recents.length) {
      list.innerHTML = '<div class="empty-note">Пока пусто — откройте первый .dem, и он появится здесь.</div>';
      menu.innerHTML = '<div class="menu-empty">Недавних демо пока нет</div>';
      return;
    }
    const item = (r, inMenu) => {
      const mapTitle = (S.maps[r.map] && S.maps[r.map].name) || r.map || '';
      const sub = [mapTitle, r.server, fmtSize(r.size)].filter(Boolean).join(' · ');
      return `<div class="${inMenu ? 'menu-item' : 'recent-item'}" data-path="${esc(r.path)}" title="${esc(r.path)}">
        ${inMenu ? '' : '<div class="recent-ico">DEM</div>'}
        <div class="${inMenu ? 'mi-main' : 'recent-main'}">
          <div class="${inMenu ? 'mi-name' : 'recent-name'}">${esc(r.name)}</div>
          <div class="${inMenu ? 'mi-sub' : 'recent-sub'}">${esc(sub)}</div>
        </div>
      </div>`;
    };
    const rows = S.recents.slice(0, 6).map(r => item(r, false)).join('');
    list.innerHTML = rows;
    menu.innerHTML = S.recents.slice(0, 10).map(r => item(r, true)).join('') + '<div class="menu-sep"></div><div class="menu-danger" id="menuClearRecents">Очистить список</div>';
  }

  // ---------------------------------------------------------------- parsing overlay
  let parseTimer = null;
  let parseStartedAt = 0;
  let parseLastProgressAt = 0;

  function tickParseTimer() {
    if (!S.parsingActive) {
      if (parseTimer) { clearInterval(parseTimer); parseTimer = null; }
      return;
    }
    const elapsed = Math.floor((Date.now() - parseStartedAt) / 1000);
    const el = $('parseElapsed');
    if (el) el.textContent = elapsed >= 1 ? elapsed + ' с' : '';
    const busy = Date.now() - parseLastProgressAt > 450;
    $('parseBar').classList.toggle('busy', busy);
  }
  function stopParseTimer() {
    if (parseTimer) { clearInterval(parseTimer); parseTimer = null; }
    $('parseBar').classList.remove('busy');
  }
  function showParsing(path) {
    S.parsingActive = true;
    parseStartedAt = Date.now();
    parseLastProgressAt = Date.now();
    $('parseName').textContent = path || '';
    $('parseBar').style.width = '0%';
    $('parsePct').textContent = '0%';
    $('parseElapsed').textContent = '';
    $('parseLabel').textContent = 'Чтение файла…';
    for (const el of $('parseStages').children) el.className = '';
    $('parsing').classList.remove('hidden');
    if (!parseTimer) parseTimer = setInterval(tickParseTimer, 200);
  }
  function hideParsing() {
    S.parsingActive = false;
    stopParseTimer();
    $('parsing').classList.add('hidden');
  }
  function onProgress(msg) {
    if (msg.mode === 'grenades') return;
    if (!S.parsingActive) return;
    parseLastProgressAt = Date.now();
    const pct = clamp(Math.round(msg.pct || 0), 0, 100);
    $('parseBar').style.width = pct + '%';
    $('parseBar').classList.remove('busy');
    $('parsePct').textContent = pct + '%';
    if (msg.label) $('parseLabel').textContent = msg.label;
    const order = S.parserOrder;
    const cur = order.indexOf(msg.stage);
    for (const el of $('parseStages').children) {
      const idx = order.indexOf(el.dataset.stage);
      el.className = '';
      if (msg.stage === 'done' || idx < cur) el.className = 'done';
      else if (idx === cur) el.className = 'active';
    }
  }

  function setGrenBadge(show) {
    const badge = $('grenBadge');
    badge.classList.toggle('hidden', !show);
  }

  function toast(text, kind) {
    const el = $('toast');
    el.textContent = text;
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.classList.remove('hidden');
    clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(() => el.classList.add('hidden'), kind === 'error' ? 6000 : 3200);
  }

  // ---------------------------------------------------------------- open demo
  async function openDemo(path) {
    if (!path) return null;
    const epoch = ++V.demoEpoch;
    setPlaying(false);
    showParsing(path);
    try {
      const res = await API.loadDemo(path);
      if (epoch !== V.demoEpoch) return null;
      await enterWorkspace(path, res.data, res.cached);
      if (epoch !== V.demoEpoch) return null;
      hideParsing();
      return { map: S.demo.map, players: S.players.length, rounds: S.rounds.length, cached: !!res.cached };
    } catch (err) {
      if (epoch !== V.demoEpoch) return null;
      hideParsing();
      const msg = String((err && err.message) || err);
      if (msg === 'CANCELLED') return null;
      let human = msg;
      if (/UnknownFile|Invalid|EOF|UnexpectedEof|out of bounds|failed to fill/i.test(msg)) {
        human = 'файл повреждён или не является демо-записью Counter-Strike 2';
      } else if (/ENOENT/.test(msg)) {
        human = 'файл не найден';
      }
      toast('Не удалось открыть демо: ' + human, 'error');
      throw err;
    }
  }

  async function enterWorkspace(path, data, cached) {
    const epoch = V.demoEpoch;
    S.demoPath = path;
    S.demo = data;
    S.weapons = data.weapons || ['—'];
    S.tickrate = data.tickrate || TICKRATE_DEFAULT;
    S.step = data.step || 8;
    S.maxTick = data.lastTick || (data.frames.n * S.step);
    S.rounds = data.rounds || [];
    S.events = data.events || [];
    S.kills = S.events.filter(e => e.type === 'kill');
    S.stats = data.stats || {};
    S.grenades = null;
    S.grenadesReady = false;
    S.grenadesLoading = false;
    S.bookmarks = [];
    S.playerBySid = {};

    S.players = (data.players || []).map(p => {
      const fps = data.frames.players[p.sid] || {};
      const pl = {
        sid: String(p.sid), name: p.name || p.sid, roster: p.roster || '',
        X: b64ToTyped(fps.X, Float32Array), Y: b64ToTyped(fps.Y, Float32Array), Z: b64ToTyped(fps.Z, Float32Array),
        yaw: b64ToTyped(fps.yaw, Int16Array), hp: b64ToTyped(fps.hp, Uint8Array), team: b64ToTyped(fps.team, Uint8Array),
        wpn: b64ToTyped(fps.wpn, Uint8Array), armor: b64ToTyped(fps.armor, Uint8Array),
        flags: b64ToTyped(fps.flags, Uint8Array), bal: b64ToTyped(fps.bal, Uint16Array),
      };
      S.playerBySid[pl.sid] = pl;
      return pl;
    });
    S.frames = {
      n: data.frames.n,
      sc: b64ToTyped(data.frames.sc, Uint8Array),
      st: b64ToTyped(data.frames.st, Uint8Array),
      pl: b64ToTyped(data.frames.pl, Uint8Array),
      rd: b64ToTyped(data.frames.rd, Uint8Array),
    };

    try { S.bookmarks = await API.loadBookmarks(path) || []; } catch (e) { S.bookmarks = []; }

    S.mapCfg = S.maps[data.map] || null;
    S.mapName = (S.mapCfg && S.mapCfg.name) || data.map || 'Неизвестная карта';

    // reset view state
    V.followSid = null;
    V.playing = false;
    V.speed = 1;
    V.feedAll = ($('feedAll') && $('feedAll').checked) || false;
    V.tab = 'events';
    setTab('events', true);
    updateSpeedUi();
    $('btnFollowClear').classList.add('hidden');
    $('followCard').classList.add('hidden');
    $('grenBadge').classList.add('hidden');
    $('btnGrenades').classList.toggle('active', V.showGrenades);

    // top bar
    $('chipMap').innerHTML = `${esc(S.mapName)}${data.header && data.header.server ? ` <small>· ${esc(data.header.server)}</small>` : ''}`;
    $('chipMap').title = [data.map, data.header && data.header.client, data.header && data.header.patch ? 'patch ' + data.header.patch : ''].filter(Boolean).join(' · ');

    // radar map
    radar.cam = { x: 512, y: 512, zoom: 1 };
    S.snapCam = true;
    const ok = await radar.setMap(data.map, S.maps);
    if (epoch !== V.demoEpoch) return;
    S.radarReady = !!ok;
    radar.resize();

    // start position: beginning of the first real round
    const firstReal = S.rounds.find(r => !r.knife) || S.rounds[0];
    V.tick = firstReal ? firstReal.freeze : 0;
    V.lastRoundIdx = -1;
    V.lastHudKey = '';
    V.lastHudSec = -1;

    $('welcome').classList.add('hidden');
    $('workspace').classList.remove('hidden');
    $('timeTotal').textContent = fmtClock(S.maxTick / S.tickrate);

    buildTimeline();
    buildTeams();
    buildRounds();
    renderNotes();
    S.feed.roundRendered = -1;
    updateAllUi(true);
    radar.resize();

    // refresh recents & load grenades in the background
    API.init().then(info => { S.recents = info.recents || []; renderRecents(); }).catch(() => {});
    loadGrenades(path);
  }

  async function loadGrenades(path) {
    const epoch = V.demoEpoch;
    S.grenadesLoading = true;
    setGrenBadge(true);
    try {
      const res = await API.loadGrenades(path);
      if (epoch !== V.demoEpoch) return;
      const list = (res.data && res.data.list) || [];
      S.grenades = list.map(g => ({
        ty: g.ty, sid: g.sid, t0: g.t0,
        t: g.t || [], x: g.x || [], y: g.y || [],
        tEnd: g.t && g.t.length ? g.t0 + g.t[g.t.length - 1] : g.t0,
      })).sort((a, b) => a.t0 - b.t0);
      S.grenadesReady = true;
    } catch (err) {
      if (String(err && err.message) !== 'CANCELLED') console.warn('grenades:', err);
    } finally {
      if (epoch === V.demoEpoch) {
        S.grenadesLoading = false;
        setGrenBadge(false);
      }
    }
  }

  // ---------------------------------------------------------------- timeline
  function roundTooltip(rd) {
    const win = rd.knife ? 'ножевой раунд' : ('победа ' + rd.winner + ' · счёт ' + rd.sc + ':' + rd.st);
    return (rd.knife ? 'Ножевой раунд' : ('Раунд ' + (rd.i))) + ' · ' + win;
  }
  function buildTimeline() {
    const total = S.maxTick || 1;
    const segs = $('tlSegs'), marks = $('tlMarks');
    segs.innerHTML = '';
    marks.innerHTML = '';
    S.segEls = new Map();
    for (const rd of S.rounds) {
      const s = document.createElement('div');
      const cls = rd.knife ? 'knife' : (rd.winner === 'T' ? 't' : 'ct');
      s.className = 'tl-seg ' + cls;
      s.style.left = (rd.start / total * 100) + '%';
      s.style.width = Math.max(0.25, (rd.end - rd.start) / total * 100) + '%';
      s.title = roundTooltip(rd);
      segs.appendChild(s);
      S.segEls.set(rd.i, s);
      if (rd.next > rd.end) {
        const gap = document.createElement('div');
        gap.className = 'tl-seg gap';
        gap.style.left = (rd.end / total * 100) + '%';
        gap.style.width = Math.max(0.05, (rd.next - rd.end) / total * 100) + '%';
        segs.appendChild(gap);
      }
    }
    for (const e of S.events) {
      if (e.type !== 'kill' && e.type !== 'plant' && e.type !== 'defuse' && e.type !== 'explode') continue;
      const m = document.createElement('div');
      m.className = 'tl-mark ' + e.type;
      m.style.left = (e.tick / total * 100) + '%';
      m.title = e.type === 'kill' ? (e.an + ' → ' + e.vn + ' (' + e.w + ')') : ({ plant: 'Закладка бомбы', defuse: 'Бомба обезврежена', explode: 'Бомба взорвалась' }[e.type]);
      marks.appendChild(m);
    }
    for (const b of S.bookmarks) {
      const m = document.createElement('div');
      m.className = 'tl-mark bookmark';
      m.style.left = (b.tick / total * 100) + '%';
      m.title = 'Закладка: ' + (b.text || '');
      marks.appendChild(m);
    }
  }

  let tlDrag = false;
  function seekFromPointer(e) {
    if (!S.demo) return;
    const track = $('tlTrack');
    const rect = track.getBoundingClientRect();
    const ratio = clamp((e.clientX - rect.left - 3) / Math.max(1, rect.width - 6), 0, 1);
    seekTick(ratio * S.maxTick);
  }

  // ---------------------------------------------------------------- playback
  function setPlaying(on) {
    if (!S.demo) on = false;
    if (on && V.tick >= S.maxTick - 1) V.tick = 0;
    V.playing = !!on;
    $('icoPlay').classList.toggle('hidden', V.playing);
    $('icoPause').classList.toggle('hidden', !V.playing);
    $('btnPlay').title = V.playing ? 'Пауза (Пробел)' : 'Воспроизведение (Пробел)';
  }
  function setSpeed(sp) {
    sp = Number(sp);
    if (!SPEEDS.includes(sp)) return;
    V.speed = sp;
    updateSpeedUi();
  }
  function updateSpeedUi() {
    for (const b of $('speedGroup').children) {
      b.classList.toggle('active', Number(b.dataset.speed) === V.speed);
    }
  }
  function seekTick(t) {
    if (!S.demo) return;
    V.tick = clamp(t, 0, S.maxTick);
    updateAllUi(true);
  }
  function roundIndexAtTick(tick) {
    let lo = 0, hi = S.rounds.length - 1, found = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (S.rounds[mid].start <= tick) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return found;
  }
  function seekRound(i, secAfterFreeze) {
    if (!S.demo || !S.rounds.length) return;
    const rd = S.rounds[clamp(i, 0, S.rounds.length - 1)];
    const t = rd.freeze + (secAfterFreeze || 0) * S.tickrate;
    seekTick(clamp(t, rd.start, Math.min(rd.next - 1, rd.end + 0.99 * S.tickrate)));
  }
  function navEvents() {
    return S.events.filter(e => e.type === 'kill' || e.type === 'plant' || e.type === 'defuse' || e.type === 'explode');
  }
  function nextEvent() {
    if (!S.demo) return;
    const list = navEvents();
    const cur = V.tick;
    const e = list.find(x => x.tick > cur + 4);
    if (e) seekTick(Math.max(0, e.tick - 24));
    else seekTick(S.maxTick);
  }
  function prevEvent() {
    if (!S.demo) return;
    const list = navEvents();
    const cur = V.tick;
    let target = null;
    for (const x of list) {
      if (x.tick < cur - 26) target = x; else break;
    }
    if (target) seekTick(Math.max(0, target.tick - 24));
    else seekTick(0);
  }
  function nextRound() {
    if (!S.demo) return;
    const i = roundIndexAtTick(V.tick);
    if (i + 1 < S.rounds.length) seekRound(i + 1, 0);
  }
  function prevRound() {
    if (!S.demo) return;
    const i = roundIndexAtTick(V.tick);
    const rd = S.rounds[i];
    if (rd && V.tick > rd.start + 0.6 * S.tickrate) seekRound(i, 0);
    else if (i > 0) seekRound(i - 1, 0);
    else seekTick(0);
  }
  function toggleGrenades() {
    V.showGrenades = !V.showGrenades;
    $('btnGrenades').classList.toggle('active', V.showGrenades);
    if (S.demo) updateAllUi(true);
  }
  function setFollow(sid) {
    if (!sid && sid !== 0 && sid !== '') { V.followSid = null; }
    else {
      if (typeof sid === 'number') sid = S.players[sid] ? S.players[sid].sid : null;
      V.followSid = sid && S.playerBySid[sid] ? String(sid) : null;
    }
    $('btnFollowClear').classList.toggle('hidden', !V.followSid);
    if (!V.followSid) $('followCard').classList.add('hidden');
    for (const [s, el] of S.rowEls) el.classList.toggle('followed', s === V.followSid);
    updateAllUi(true);
  }

  // ---------------------------------------------------------------- sampling
  function samplePlayers(tick) {
    const n = S.frames.n, step = S.step;
    const f = tick / step;
    let i0 = Math.floor(f);
    if (i0 < 0) i0 = 0;
    if (i0 > n - 1) i0 = n - 1;
    const i1 = Math.min(n - 1, i0 + 1);
    const fr = clamp(f - i0, 0, 1);
    const out = [];
    for (let k = 0; k < S.players.length; k++) {
      const p = S.players[k];
      const hp0 = p.hp[i0];
      const hp1 = p.hp[i1];
      const x0 = p.X[i0], y0 = p.Y[i0], z0 = p.Z[i0];
      const x1 = p.X[i1], y1 = p.Y[i1], z1 = p.Z[i1];
      let yaw0 = p.yaw[i0] / 100, yaw1 = p.yaw[i1] / 100;
      let d = yaw1 - yaw0;
      while (d > 180) d -= 360;
      while (d < -180) d += 360;
      const yaw = yaw0 + d * fr;
      const tnum = p.team[i0] || p.team[i1];
      const team = tnum === 3 ? 'CT' : (tnum === 2 ? 'T' : '');
      out.push({
        sid: p.sid,
        name: p.name,
        x: x0 + (x1 - x0) * fr,
        y: y0 + (y1 - y0) * fr,
        z: z0 + (z1 - z0) * fr,
        yaw,
        hp: hp0 > 0 ? hp0 : 0,
        team,
        tnum,
        alive: hp0 > 0 && !!team,
        weapon: S.weapons[p.wpn[i0]] || '—',
        armor: p.armor[i0] || 0,
        bal: p.bal[i0] || 0,
        defusing: !!(p.flags[i0] & 1),
        carrier: false,
        follow: false,
      });
    }
    return { players: out, i0, i1, fr };
  }

  function carrierAt(tick, rd) {
    const log = S.demo && S.demo.bombLog;
    if (!log || !log.length) return '';
    let sid = '';
    for (let i = 0; i < log.length; i++) {
      if (log[i][0] > tick) break;
      if (log[i][0] >= rd.start) sid = log[i][1] || '';
    }
    return sid;
  }

  function bombAt(tick, rd) {
    let plant = null, defuseTick = 0, explodeTick = 0;
    for (const e of S.events) {
      if (e.round !== rd.i) continue;
      if (e.type === 'plant') plant = e;
      else if (e.type === 'defuse') defuseTick = e.tick;
      else if (e.type === 'explode') explodeTick = e.tick;
    }
    if (!plant) return null;
    if (tick < plant.tick) return null;
    const stop = defuseTick || explodeTick || (rd.next);
    if (tick >= stop) return null;
    return { x: plant.x, y: plant.y };
  }

  function effectsAt(tick, rd, out) {
    const fx = out.effects, bursts = out.bursts;
    fx.length = 0; bursts.length = 0;
    const TR = S.tickrate;
    for (let i = 0; i < S.events.length; i++) {
      const e = S.events[i];
      if (e.tick > tick) break;
      if (e.round !== rd.i) continue;
      if (e.type === 'smoke' || e.type === 'molotov' || e.type === 'decoy') {
        if (tick <= e.end) fx.push({ ty: e.type, x: e.x, y: e.y, remain: (e.end - tick) / TR });
      } else if (e.type === 'flash' || e.type === 'he') {
        const age = (tick - e.tick) / TR;
        const dur = e.type === 'flash' ? 0.45 : 0.55;
        if (age >= 0 && age <= dur) bursts.push({ ty: e.type, x: e.x, y: e.y, frac: age / dur });
      }
    }
  }

  // ---------------------------------------------------------------- radar rendering
  const _viewObj = { players: [], effects: [], bursts: [], grenades: [], kills: [], bomb: null, level: 'default', camTarget: null, snapCam: false, tick: 0 };
  const _fx = { effects: [], bursts: [] };

  function renderRadarFrame() {
    if (!S.demo) return;
    const tick = V.tick;
    const rdIdx = roundIndexAtTick(tick);
    const rd = S.rounds[rdIdx];
    const smp = samplePlayers(tick);
    const carrier = rd ? carrierAt(tick, rd) : '';

    const drawPlayers = [];
    let followPos = null;
    let sumZ = 0, cntZ = 0;
    for (const p of smp.players) {
      p.carrier = !!carrier && p.sid === carrier;
      p.follow = p.sid === V.followSid;
      if (p.follow) followPos = p;
      if (p.alive) {
        sumZ += p.z; cntZ++;
        drawPlayers.push(p);
      }
    }

    _viewObj.players = drawPlayers;
    _viewObj.tick = tick;
    effectsAt(tick, rd, _fx);

    // grenades & trajectories
    const gren = [];
    if (V.showGrenades && S.grenades) {
      const maxAge = S.tickrate * 16;
      for (const g of S.grenades) {
        if (g.t0 < rd.start) continue;
        if (g.t0 > tick) break;
        const age = tick - g.t0;
        if (age > maxAge) continue;
        const alpha = clamp(1.15 - age / (S.tickrate * 14), 0.18, 1);
        gren.push({ ty: g.ty, t0: g.t0, t: g.t, x: g.x, y: g.y, alpha });
      }
    }
    _viewObj.grenades = V.showGrenades ? gren : [];
    _viewObj.effects = V.showGrenades ? _fx.effects : [];
    _viewObj.bursts = V.showGrenades ? _fx.bursts : [];

    // recent kills
    const kills = [];
    for (const k of S.kills) {
      const age = tick - k.tick;
      if (age < 0) break;
      if (age <= 160) kills.push({ x: k.x, y: k.y, alpha: 1 - age / 160 });
    }
    _viewObj.kills = kills;
    _viewObj.bomb = bombAt(tick, rd);

    // radar level (lower floors, e.g. Nuke)
    let level = 'default';
    const cfg = S.mapCfg;
    if (cfg && cfg.radars && cfg.radars.lower && cfg.verticalsections && cfg.verticalsections.lower) {
      const lowerMax = cfg.verticalsections.lower.AltitudeMax;
      const zRef = followPos && followPos.alive ? followPos.z : (cntZ ? sumZ / cntZ : 0);
      if (zRef < lowerMax) level = 'lower';
    }
    _viewObj.level = level;

    // camera
    if (followPos && S.mapCfg) {
      const [px, py] = radar.worldToRadar(followPos.x, followPos.y);
      _viewObj.camTarget = { x: px, y: py, zoom: 2.35 };
    } else {
      _viewObj.camTarget = { x: 512, y: 512, zoom: 1 };
    }
    _viewObj.snapCam = S.snapCam;
    S.snapCam = false;

    radar.render(_viewObj);

    // follow HUD card
    updateFollowCard(followPos);

    // HUD / topbar
    const hud = updateHud(tick, rd, rdIdx, smp);
    updateTransport(tick, rd);
    updateSidebarTick(tick, rd, rdIdx, smp, hud.secKey);
  }

  function updateFollowCard(p) {
    const card = $('followCard');
    if (!p) { card.classList.add('hidden'); return; }
    card.classList.remove('hidden');
    const hp = Math.round(p.hp);
    const cls = p.team === 'CT' ? 'ct' : 't';
    const col = p.team === 'CT' ? '#4da3ff' : '#ffb02e';
    const key = [p.sid, Math.round(p.hp), Math.round(p.armor), Math.round(p.bal), p.weapon, p.alive ? 1 : 0, p.defusing ? 1 : 0].join('|');
    if (card.dataset.key === key) return;
    card.dataset.key = key;
    const st = S.stats[p.sid] || { k: 0, d: 0, a: 0, adr: 0, hsp: 0 };
    card.innerHTML = `
      <div class="fc-head">
        <span class="fc-dot ${cls}"></span>
        <span class="fc-name">${esc(p.name)}</span>
        <span class="fc-hp">${p.alive ? hp + ' HP' : 'мёртв'}</span>
      </div>
      <div class="fc-hpbar"><div style="width:${p.alive ? clamp(hp, 0, 100) : 0}%;background:${hp <= 25 ? '#ff5d6c' : col}"></div></div>
      <div class="fc-rows">
        <span>Оружие</span><b>${esc(p.alive ? p.weapon : '—')}</b>
        <span>Броня</span><b>${p.alive ? (Math.round(p.armor) + (p.defusing ? ' · обезвреживает' : '')) : '—'}</b>
        <span>Деньги</span><b>${p.alive ? '$' + Math.round(p.bal) : '—'}</b>
        <span>Статистика</span><b>${st.k} / ${st.d} / ${st.a} · ADR ${st.adr}</b>
      </div>`;
  }

  function updateHud(tick, rd, rdIdx, smp) {
    let label, clock, phaseCls, phaseTxt;
    if (!rd) {
      label = 'Раунд —'; clock = '0:00'; phaseCls = ''; phaseTxt = '';
    } else if (rd.knife) {
      label = 'Ножевой раунд';
      if (tick < rd.freeze) { phaseCls = 'freeze'; phaseTxt = 'Заморозка'; clock = fmtClock((rd.freeze - tick) / S.tickrate); }
      else if (tick <= rd.end) { phaseCls = ''; phaseTxt = 'Идёт раунд'; clock = fmtClock((tick - rd.freeze) / S.tickrate); }
      else { phaseCls = 'ended'; phaseTxt = 'Раунд завершён'; clock = fmtClock((rd.end - rd.freeze) / S.tickrate); }
    } else {
      label = 'Раунд ' + rd.i;
      if (tick < rd.freeze) { phaseCls = 'freeze'; phaseTxt = 'Заморозка'; clock = fmtClock((rd.freeze - tick) / S.tickrate); }
      else if (tick <= rd.end) { phaseCls = ''; phaseTxt = 'Идёт раунд'; clock = fmtClock((tick - rd.freeze) / S.tickrate); }
      else { phaseCls = 'ended'; phaseTxt = 'Раунд завершён'; clock = fmtClock((rd.end - rd.freeze) / S.tickrate); }
    }
    const fi = smp.i0;
    const sc = S.frames.sc[fi], st = S.frames.st[fi];
    const totalReal = S.rounds.filter(r => !r.knife).length;
    const roundChip = rd ? (rd.knife ? 'Ножевой раунд' : ('Раунд ' + rd.i + ' / ' + totalReal)) : 'Раунд —';
    const key = [label, clock, phaseTxt, sc, st, roundChip].join('|');
    if (key !== V.lastHudKey) {
      V.lastHudKey = key;
      $('hudRound').textContent = label;
      $('hudClock').textContent = clock;
      const ph = $('hudPhase');
      ph.textContent = phaseTxt;
      ph.className = 'hud-phase' + (phaseCls ? ' ' + phaseCls : '');
      $('scoreCT').textContent = sc;
      $('scoreT').textContent = st;
      $('roundChip').textContent = roundChip;
      $('roundNowLabel').textContent = rd ? (rd.knife ? 'Ножевой раунд' : ('Раунд ' + rd.i + ' из ' + totalReal)) : '';
    }
    if (rdIdx !== V.lastRoundIdx) {
      V.lastRoundIdx = rdIdx;
      if (S.segEls) for (const [i, el] of S.segEls) el.classList.toggle('current', i === rdIdx);
      for (const el of $('roundsList').children) el.classList.toggle('current', Number(el.dataset.round) === rdIdx);
      S.feed.roundRendered = -1;
      renderFeed();
    }
    return { secKey: Math.floor(tick / S.tickrate) };
  }

  function updateTransport(tick, rd) {
    const total = S.maxTick || 1;
    const ratio = clamp(tick / total, 0, 1);
    const track = $('tlTrack');
    const w = track.clientWidth - 6;
    const x = 3 + ratio * Math.max(0, w);
    $('tlHandle').style.left = x + 'px';
    $('tlFill').style.width = Math.max(0, ratio * Math.max(0, w)) + 'px';
    const nowStr = fmtClock(tick / S.tickrate);
    if (nowStr !== V.lastTimeStr) {
      V.lastTimeStr = nowStr;
      $('timeNow').textContent = nowStr;
    }
  }

  // ---------------------------------------------------------------- sidebar: feed
  function rosterClass(sid) {
    const p = sid && S.playerBySid[sid];
    if (!p) return 'dim';
    return p.roster === 'CT' ? 'ct' : (p.roster === 'T' ? 't' : 'dim');
  }
  function feedItemHtml(e, rd) {
    const t = fmtClock(Math.max(0, (e.tick - rd.freeze) / S.tickrate));
    let line = '', sub = '';
    if (e.type === 'kill') {
      if (!e.a || e.a === e.v) {
        line = `<b class="${rosterClass(e.v)}">${esc(e.vn || 'Игрок')}</b><span class="dim">погиб</span>`;
        if (e.w && e.w !== '—') sub = prettyWeapon(e.w);
      } else {
        const tags = [];
        tags.push(`<span class="tag">${esc(e.w)}</span>`);
        if (e.hs) tags.push('<span class="tag hs">в голову</span>');
        if (e.wb) tags.push('<span class="tag">через стену</span>');
        if (e.ns) tags.push('<span class="tag">без прицела</span>');
        if (e.bl) tags.push('<span class="tag">вслепую</span>');
        line = `<b class="${rosterClass(e.a)}">${esc(e.an)}</b><span class="dim">убил</span><b class="${rosterClass(e.v)}">${esc(e.vn)}</b>${tags.join('')}`;
        const parts = [];
        if (e.as) parts.push('помог: ' + esc(e.asn));
        if (e.dmg) parts.push('урон ' + e.dmg);
        sub = parts.join(' · ');
      }
    } else if (e.type === 'plant') {
      line = `<b class="${rosterClass(e.sid)}">${esc(e.name)}</b><span class="dim">закладывает бомбу</span><span class="tag obj">Закладка C4</span>`;
    } else if (e.type === 'defuse') {
      line = `<b class="${rosterClass(e.sid)}">${esc(e.name)}</b><span class="dim">обезвреживает бомбу</span><span class="tag def">Обезврежена</span>`;
    } else if (e.type === 'explode') {
      line = `<b>Бомба взорвалась</b><span class="tag obj">Взрыв C4</span>`;
    } else if (e.type === 'smoke') {
      line = `<b class="${rosterClass(e.sid)}">${esc(e.name)}</b><span class="dim">ставит дым</span><span class="tag nade">Дымовая</span>`;
    } else if (e.type === 'flash') {
      line = `<b class="${rosterClass(e.sid)}">${esc(e.name)}</b><span class="dim">кидает флешку</span><span class="tag nade">Световая</span>`;
    } else if (e.type === 'he') {
      line = `<b class="${rosterClass(e.sid)}">${esc(e.name)}</b><span class="dim">кидает гранату</span><span class="tag nade">HE</span>`;
    } else if (e.type === 'molotov') {
      line = `<b class="${rosterClass(e.sid)}">${esc(e.name)}</b><span class="dim">поджигает</span><span class="tag nade">Молотов</span>`;
    } else if (e.type === 'decoy') {
      line = `<b class="${rosterClass(e.sid)}">${esc(e.name)}</b><span class="dim">кидает ложную</span><span class="tag nade">Ложная</span>`;
    }
    return `<div class="feed-item" data-tick="${e.tick}">
      <div class="feed-time">${t}</div>
      <div class="feed-main"><div class="feed-line">${line}</div>${sub ? `<div class="feed-sub">${sub}</div>` : ''}</div>
    </div>`;
  }
  function prettyWeapon(w) { return w; }

  function renderFeed() {
    if (!S.demo || V.tab !== 'events') return;
    const list = $('feedList');
    const curIdx = roundIndexAtTick(V.tick);
    const rd = S.rounds[curIdx];
    const items = [];
    let html = '';
    if (V.feedAll) {
      $('feedRoundTitle').textContent = 'Все события матча';
      let lastRound = -1;
      for (const e of S.events) {
        const r = S.rounds[e.round];
        if (!r) continue;
        if (e.round !== lastRound) {
          lastRound = e.round;
          const win = r.knife ? 'ножевой раунд' : `победа <span class="${r.winner === 'CT' ? 'ct' : 't'}">${r.winner}</span>`;
          html += `<div class="round-sep">${r.knife ? 'Ножевой раунд' : 'Раунд ' + r.i} · ${win}</div>`;
        }
        html += feedItemHtml(e, r);
        items.push(e.tick);
      }
    } else if (rd) {
      $('feedRoundTitle').textContent = rd.knife ? 'Ножевой раунд' : ('Раунд ' + rd.i + ' · ' + prettyReason(rd.reason));
      for (const e of S.events) {
        if (e.round !== rd.i) continue;
        html += feedItemHtml(e, rd);
        items.push(e.tick);
      }
      if (!items.length) html = '<div class="feed-empty">В этом раунде нет событий</div>';
    }
    list.innerHTML = html;
    S.feed.items = items;
    S.feed.activeIdx = -1;
    S.feed.roundRendered = curIdx;
    updateFeedActive(V.tick, true);
  }

  function updateFeedActive(tick, scroll) {
    if (V.tab !== 'events' || !S.feed.items.length) return;
    const items = S.feed.items;
    let idx = -1;
    for (let i = 0; i < items.length; i++) { if (items[i] <= tick) idx = i; else break; }
    if (idx === S.feed.activeIdx && !scroll) return;
    S.feed.activeIdx = idx;
    const list = $('feedList');
    const children = list.querySelectorAll('.feed-item');
    let activeEl = null;
    for (let i = 0; i < children.length; i++) {
      const on = i === idx;
      children[i].classList.toggle('active', on);
      if (on) activeEl = children[i];
    }
    if (activeEl && scroll) {
      const top = activeEl.offsetTop, bottom = top + activeEl.offsetHeight;
      if (top < list.scrollTop + 8 || bottom > list.scrollTop + list.clientHeight - 8) {
        list.scrollTop = Math.max(0, top - list.clientHeight / 3);
      }
    }
  }

  // ---------------------------------------------------------------- sidebar: teams
  function buildTeams() {
    const wrap = $('teamsWrap');
    S.rowEls.clear();
    const groups = [
      { roster: 'CT', title: 'Старт за спецназ', cls: 'ct' },
      { roster: 'T', title: 'Старт за террористов', cls: 't' },
    ];
    let html = '';
    for (const g of groups) {
      const ps = S.players.filter(p => p.roster === g.roster);
      if (!ps.length) continue;
      html += `<div class="team-block">
        <div class="team-head"><span class="dot ${g.cls}"></span><span class="side-tag ${g.cls}">${g.roster}</span>${g.title}<span class="line"></span></div>
        <div class="stat-head"><span>Игрок</span><span>У</span><span>С</span><span>П</span><span>HS</span><span>ADR</span></div>`;
      for (const p of ps) {
        const st = S.stats[p.sid] || { k: 0, d: 0, a: 0, hsp: 0, adr: 0 };
        html += `<div class="player-row" data-sid="${esc(p.sid)}">
          <div class="pr-name"><i class="dot ${g.cls}"></i><i class="alive"></i><span>${esc(p.name)}</span></div>
          <span class="st">${st.k}</span><span class="st muted">${st.d}</span><span class="st muted">${st.a}</span>
          <span class="st muted">${st.hsp}%</span><span class="st">${st.adr}</span>
        </div>`;
      }
      html += '</div>';
    }
    wrap.innerHTML = html;
    for (const el of wrap.querySelectorAll('.player-row')) S.rowEls.set(el.dataset.sid, el);
    $('scoreboardHint').textContent = `Нажмите на игрока, чтобы следить за ним на радаре. Статистика за ${S.demo.realRounds} раундов (ножевой не учитывается).`;
  }
  let lastTeamsSec = -1;
  function updateTeamsTick(smp, secKey) {
    if (V.tab !== 'players') return;
    if (secKey === lastTeamsSec) return;
    lastTeamsSec = secKey;
    const bySid = {};
    for (const p of smp.players) bySid[p.sid] = p;
    for (const [sid, el] of S.rowEls) {
      const p = bySid[sid];
      el.classList.toggle('dead', !(p && p.alive));
    }
  }

  // ---------------------------------------------------------------- sidebar: rounds
  function buildRounds() {
    const wrap = $('roundsList');
    const totalReal = S.rounds.filter(r => !r.knife).length;
    let html = '';
    for (const rd of S.rounds) {
      const dur = fmtClock(Math.max(0, (rd.end - rd.freeze) / S.tickrate));
      const winCls = rd.knife ? 'knife' : (rd.winner === 'T' ? 't' : 'ct');
      const winTxt = rd.knife ? 'НОЖ' : rd.winner;
      const num = rd.knife ? 'Ножевой' : ('Раунд ' + rd.i);
      const sub = rd.knife ? 'выбор стороны' : ('из ' + totalReal + ' · ' + dur);
      const sc = rd.knife ? '' : `${rd.sc} : ${rd.st}`;
      html += `<div class="round-row" data-round="${rd.i}" title="${esc(roundTooltip(rd))}">
        <div class="rr-num">${num}<small>${sub}</small></div>
        <div class="rr-mid"><div class="rr-reason">${esc(prettyReason(rd.reason))}</div>${sc ? `<div class="rr-score">Счёт после раунда: ${sc}</div>` : ''}</div>
        <div class="rr-win ${winCls}">${winTxt}</div>
      </div>`;
    }
    wrap.innerHTML = html;
  }
  function buildNotes() { renderNotes(); }

  // ---------------------------------------------------------------- sidebar: notes
  function fmtMoment(tick) {
    const ri = roundIndexAtTick(tick);
    const rd = S.rounds[ri];
    const sec = rd ? Math.max(0, (tick - rd.freeze) / S.tickrate) : tick / S.tickrate;
    return { text: fmtClock(sec), round: rd ? (rd.knife ? 'ножевой раунд' : 'раунд ' + rd.i) : '' };
  }
  function renderNotes() {
    const list = $('notesList');
    const sorted = S.bookmarks.slice().sort((a, b) => a.tick - b.tick);
    if (!sorted.length) {
      list.innerHTML = '<div class="empty-note" style="padding:12px 4px">Закладок пока нет. Найдите интересный момент и добавьте заметку.</div>';
      return;
    }
    list.innerHTML = sorted.map((b, i) => {
      const m = fmtMoment(b.tick);
      return `<div class="note-item" data-tick="${b.tick}">
        <div class="note-top"><span class="note-when">${m.text}</span><span class="note-round">${m.round} · тик ${b.tick}</span><button class="note-del" data-id="${b.id}" title="Удалить">×</button></div>
        <div class="note-text">${esc(b.text)}</div>
      </div>`;
    }).join('');
  }
  function addBookmark(text) {
    if (!S.demo) return;
    text = String(text || '').trim();
    if (!text) { toast('Введите текст заметки'); return; }
    const item = { id: 'b' + Date.now() + Math.random().toString(36).slice(2, 6), tick: Math.round(V.tick), text, ts: Date.now() };
    S.bookmarks.push(item);
    renderNotes();
    buildTimeline();
    API.saveBookmarks(S.demoPath, S.bookmarks).catch(() => {});
    toast('Закладка добавлена', 'ok');
  }
  function removeBookmark(id) {
    const idx = S.bookmarks.findIndex(b => b.id === id);
    if (idx < 0) return;
    S.bookmarks.splice(idx, 1);
    renderNotes();
    buildTimeline();
    API.saveBookmarks(S.demoPath, S.bookmarks).catch(() => {});
  }

  // ---------------------------------------------------------------- tabs
  function setTab(tab, silent) {
    V.tab = tab;
    for (const b of $('tabs').children) b.classList.toggle('active', b.dataset.tab === tab);
    for (const name of ['events', 'players', 'rounds', 'notes']) {
      const el = $('tab' + name[0].toUpperCase() + name.slice(1));
      if (el) el.classList.toggle('hidden', name !== tab);
    }
    if (tab === 'events' && S.demo) { S.feed.roundRendered = -1; renderFeed(); }
    if (tab === 'players') { lastTeamsSec = -1; if (S.demo) updateAllUi(true); }
    if (tab === 'notes' && !silent) { try { $('noteInput').focus(); } catch (e) { /* ignore */ } }
  }

  // ---------------------------------------------------------------- global UI update
  function updateAllUi(force) {
    if (!S.demo) return;
    if (force) { V.lastHudKey = ''; V.lastHudSec = -1; lastTeamsSec = -1; }
    S.forceRenderFrames = 60;
    renderRadarFrame();
    if (V.tab === 'players') {
      const smp = samplePlayers(V.tick);
      // force refresh of alive states
      lastTeamsSec = -1;
      updateTeamsTick(smp, Math.floor(V.tick / S.tickrate));
    }
  }

  function updateSidebarTick(tick, rd, rdIdx, smp, secKey) {
    updateFeedActive(tick, true);
    updateTeamsTick(smp, Math.floor(tick / S.tickrate));
    if (V.tab === 'rounds') {
      for (const el of $('roundsList').children) {
        const on = Number(el.dataset.round) === rdIdx;
        if (el.classList.contains('current') !== on) el.classList.toggle('current', on);
      }
    }
  }

  // ---------------------------------------------------------------- main loop
  const perf = { maxFrameMs: 0, maxRenderMs: 0, lastRenderMs: 0, avgRenderMs: 0, renders: 0 };
  let lastTs = 0;
  function loop(ts) {
    const raw = lastTs ? Math.max(0, ts - lastTs) : 0;
    if (!document.hidden && raw > perf.maxFrameMs) perf.maxFrameMs = raw;
    const dt = Math.min(0.12, raw / 1000);
    lastTs = ts;
    if (S.demo && !document.hidden) {
      if (V.playing) {
        V.tick += dt * S.tickrate * V.speed;
        if (V.tick >= S.maxTick) { V.tick = S.maxTick; setPlaying(false); }
      }
      // While paused the radar is redrawn only after a user action (seek, follow, resize),
      // so an idle window costs no CPU and never lags the interface.
      if (V.playing || S.forceRenderFrames > 0) {
        const t0 = performance.now();
        renderRadarFrame();
        const rMs = performance.now() - t0;
        perf.lastRenderMs = rMs;
        perf.renders++;
        perf.avgRenderMs = perf.avgRenderMs ? perf.avgRenderMs * 0.9 + rMs * 0.1 : rMs;
        if (rMs > perf.maxRenderMs) perf.maxRenderMs = rMs;
        if (!V.playing && S.forceRenderFrames > 0) S.forceRenderFrames--;
      }
    }
    requestAnimationFrame(loop);
  }

  // ---------------------------------------------------------------- radar hover
  function bindRadarPointer() {
    const canvas = $('radar');
    const tip = $('radarTip');
    canvas.addEventListener('mousemove', e => {
      if (!S.demo) return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left, y = e.clientY - rect.top;
      const sid = radar.hitTest(x, y);
      if (sid) {
        const p = S.playerBySid[sid];
        const smp = samplePlayers(V.tick).players.find(q => q.sid === sid);
        canvas.classList.add('pointer');
        if (p && smp) {
          tip.innerHTML = `<b>${esc(p.name)}</b> · ${smp.alive ? Math.round(smp.hp) + ' HP' : 'мёртв'}${smp.alive ? ' · ' + esc(smp.weapon) : ''}`;
          tip.style.left = x + 'px';
          tip.style.top = y + 'px';
          tip.classList.remove('hidden');
        }
      } else {
        canvas.classList.remove('pointer');
        tip.classList.add('hidden');
      }
    });
    canvas.addEventListener('mouseleave', () => { tip.classList.add('hidden'); canvas.classList.remove('pointer'); });
    canvas.addEventListener('click', e => {
      if (!S.demo) return;
      const rect = canvas.getBoundingClientRect();
      const sid = radar.hitTest(e.clientX - rect.left, e.clientY - rect.top);
      if (sid) setFollow(sid === V.followSid ? null : sid);
    });
  }

  // ---------------------------------------------------------------- bindings
  function bindEvents() {
    $('btnOpenWelcome').addEventListener('click', pickAndOpen);
    $('btnOpenTop').addEventListener('click', pickAndOpen);
    $('btnCancelParse').addEventListener('click', () => { API.cancel(); });

    $('recentsList').addEventListener('click', e => {
      const it = e.target.closest('.recent-item');
      if (it && it.dataset.path) openDemo(it.dataset.path).catch(() => {});
    });
    $('btnRecents').addEventListener('click', e => {
      e.stopPropagation();
      $('recentsMenu').classList.toggle('hidden');
    });
    $('recentsMenu').addEventListener('click', e => {
      if (e.target.id === 'menuClearRecents') {
        API.clearRecents().then(() => { S.recents = []; renderRecents(); $('recentsMenu').classList.add('hidden'); });
        return;
      }
      const it = e.target.closest('.menu-item');
      if (it && it.dataset.path) {
        $('recentsMenu').classList.add('hidden');
        openDemo(it.dataset.path).catch(() => {});
      }
    });
    document.addEventListener('click', () => $('recentsMenu').classList.add('hidden'));

    $('btnPlay').addEventListener('click', () => setPlaying(!V.playing));
    $('btnNextEvent').addEventListener('click', nextEvent);
    $('btnPrevEvent').addEventListener('click', prevEvent);
    $('btnNextRound').addEventListener('click', nextRound);
    $('btnPrevRound').addEventListener('click', prevRound);
    $('speedGroup').addEventListener('click', e => {
      const b = e.target.closest('button[data-speed]');
      if (b) setSpeed(b.dataset.speed);
    });
    $('btnGrenades').addEventListener('click', toggleGrenades);
    $('btnFollowClear').addEventListener('click', () => setFollow(null));
    $('btnHelp').addEventListener('click', () => $('helpModal').classList.remove('hidden'));
    $('btnCloseHelp').addEventListener('click', () => $('helpModal').classList.add('hidden'));
    $('helpModal').addEventListener('click', e => { if (e.target.id === 'helpModal') $('helpModal').classList.add('hidden'); });

    // "Смотреть в CS2"
    $('btnWatchCS2').addEventListener('click', () => { watchInCS2(); });
    $('btnCloseCs2').addEventListener('click', hideCS2Modal);
    $('btnCs2Ok').addEventListener('click', hideCS2Modal);
    $('cs2Modal').addEventListener('click', e => { if (e.target.id === 'cs2Modal') hideCS2Modal(); });
    $('btnCopyCs2Cmd').addEventListener('click', () => {
      const ok = API.copyText($('cs2Cmd').textContent);
      toast(ok ? 'Команда скопирована в буфер обмена' : 'Не удалось скопировать', ok ? 'ok' : 'error');
    });
    $('btnShowCs2File').addEventListener('click', () => {
      if (S.cs2Target) API.showItem(S.cs2Target);
    });

    // timeline drag
    const track = $('tlTrack');
    track.addEventListener('pointerdown', e => {
      if (!S.demo) return;
      tlDrag = true;
      try { track.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      seekFromPointer(e);
    });
    track.addEventListener('pointermove', e => { if (tlDrag) seekFromPointer(e); });
    const endDrag = () => { tlDrag = false; };
    track.addEventListener('pointerup', endDrag);
    track.addEventListener('pointercancel', endDrag);

    // tabs
    $('tabs').addEventListener('click', e => {
      const b = e.target.closest('.tab');
      if (b) setTab(b.dataset.tab);
    });
    $('feedAll').addEventListener('change', e => {
      V.feedAll = e.target.checked;
      S.feed.roundRendered = -1;
      renderFeed();
    });
    $('feedList').addEventListener('click', e => {
      const it = e.target.closest('.feed-item');
      if (it) seekTick(Number(it.dataset.tick));
    });
    $('roundsList').addEventListener('click', e => {
      const it = e.target.closest('.round-row');
      if (it) { setPlaying(false); seekRound(Number(it.dataset.round), 0); }
    });
    $('teamsWrap').addEventListener('click', e => {
      const it = e.target.closest('.player-row');
      if (it) setFollow(it.dataset.sid === V.followSid ? null : it.dataset.sid);
    });
    $('btnAddNote').addEventListener('click', () => {
      const inp = $('noteInput');
      addBookmark(inp.value);
      inp.value = '';
    });
    $('noteInput').addEventListener('keydown', e => {
      if (e.key === 'Enter') { addBookmark(e.target.value); e.target.value = ''; }
      e.stopPropagation();
    });
    $('notesList').addEventListener('click', e => {
      const del = e.target.closest('.note-del');
      if (del) { e.stopPropagation(); removeBookmark(del.dataset.id); return; }
      const it = e.target.closest('.note-item');
      if (it) seekTick(Number(it.dataset.tick));
    });

    // keyboard
    window.addEventListener('keydown', e => {
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (e.key === 'Escape') {
        if (!$('cs2Modal').classList.contains('hidden')) { hideCS2Modal(); return; }
        if (!$('helpModal').classList.contains('hidden')) { $('helpModal').classList.add('hidden'); return; }
        if (V.followSid) { setFollow(null); return; }
        return;
      }
      if (!S.demo) return;
      if (e.code === 'Space') { e.preventDefault(); setPlaying(!V.playing); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); seekTick(V.tick + (e.shiftKey ? 5 : 1) * S.tickrate); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); seekTick(V.tick - (e.shiftKey ? 5 : 1) * S.tickrate); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); const i = SPEEDS.indexOf(V.speed); setSpeed(SPEEDS[Math.min(SPEEDS.length - 1, i + 1)]); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); const i = SPEEDS.indexOf(V.speed); setSpeed(SPEEDS[Math.max(0, i - 1)]); }
      else if (e.key === 'e' || e.key === 'E' || e.key === 'у' || e.key === 'У') { if (e.shiftKey) prevEvent(); else nextEvent(); }
      else if (e.key === 'r' || e.key === 'R' || e.key === 'к' || e.key === 'К') { if (e.shiftKey) prevRound(); else nextRound(); }
      else if (e.key === 'g' || e.key === 'G' || e.key === 'п' || e.key === 'П') toggleGrenades();
    });

    // drag & drop files
    let dragDepth = 0;
    const isFiles = e => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
    window.addEventListener('dragenter', e => {
      if (!isFiles(e)) return;
      e.preventDefault();
      dragDepth++;
      $('dropOverlay').classList.remove('hidden');
      $('dropZone').classList.add('hot');
    });
    window.addEventListener('dragover', e => { if (isFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
    window.addEventListener('dragleave', e => {
      if (!isFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) { $('dropOverlay').classList.add('hidden'); $('dropZone').classList.remove('hot'); }
    });
    window.addEventListener('drop', e => {
      if (!isFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      $('dropOverlay').classList.add('hidden');
      $('dropZone').classList.remove('hot');
      const file = e.dataTransfer.files && e.dataTransfer.files[0];
      if (!file) return;
      const p = API.pathForFile(file);
      if (p) openDemo(p).catch(() => {});
      else toast('Не удалось определить путь к файлу', 'error');
    });

    window.addEventListener('resize', () => {
      if (radar) radar.resize();
      S.forceRenderFrames = 4;
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) { lastTs = 0; S.forceRenderFrames = 4; }
    });
    window.addEventListener('focus', () => { lastTs = 0; S.forceRenderFrames = Math.max(S.forceRenderFrames, 3); });
    window.addEventListener('blur', () => { /* keep state */ });
  }

  async function pickAndOpen() {
    try {
      const p = await API.pickDemo();
      if (p) openDemo(p).catch(() => {});
    } catch (err) { toast('Ошибка выбора файла: ' + err.message, 'error'); }
  }

  // ---------------------------------------------------------------- "Смотреть в CS2"
  function showCS2Modal(res) {
    let msg = res.message || '';
    if (res.copyNote) msg += '\n' + res.copyNote;
    $('cs2Msg').textContent = msg;
    $('cs2Cmd').textContent = res.command || '';
    $('cs2Path').textContent = res.usedPath || res.target || '';
    $('cs2StepCmd').classList.toggle('hidden', !res.command);
    $('cs2StepPath').classList.toggle('hidden', !(res.usedPath || res.target));
    S.cs2Target = res.usedPath || res.target || '';
    $('cs2Modal').classList.remove('hidden');
  }
  function hideCS2Modal() { $('cs2Modal').classList.add('hidden'); }

  async function watchInCS2(opts) {
    if (!S.demoPath) return { ok: false, code: 'NO_DEMO', message: 'Демо не открыто' };
    const btn = $('btnWatchCS2');
    if (btn.classList.contains('busy')) return null;
    btn.classList.add('busy');
    $('btnWatchCS2Text').textContent = 'Подготовка…';
    try {
      const res = await API.watchInCS2(S.demoPath, opts || {});
      if (!res || !res.ok) {
        toast('Не удалось открыть в CS2: ' + ((res && res.message) || 'неизвестная ошибка'), 'error');
        return res;
      }
      if (res.dryRun) return res;
      if (res.launched) {
        const note = res.copyNote ? ' ' + res.copyNote : '';
        toast('Демка «' + res.fileName + '» готова в CS2. ' + res.message + ' В игре нажмите Shift+F2 — пульт демо.' + note, 'ok');
      } else {
        showCS2Modal(res);
      }
      return res;
    } catch (err) {
      const msg = String((err && err.message) || err);
      toast('Ошибка запуска CS2: ' + msg, 'error');
      return { ok: false, message: msg };
    } finally {
      btn.classList.remove('busy');
      $('btnWatchCS2Text').textContent = 'Смотреть в CS2';
    }
  }

  // ---------------------------------------------------------------- radar check & test API
  function checkRadar() {
    if (!S.demo || !S.mapCfg || !S.radarReady) return { inside: 0, total: 0, error: 'radar not ready' };
    const smp = samplePlayers(V.tick);
    let inside = 0, onMap = 0, total = 0;
    const img = (S.mapCfg.radars.lower && _viewObj.level === 'lower') ? radar.images.lower : radar.images.default;
    let data = null;
    try {
      const oc = document.createElement('canvas');
      oc.width = 1024; oc.height = 1024;
      const octx = oc.getContext('2d', { willReadFrequently: true });
      octx.drawImage(img, 0, 0, 1024, 1024);
      data = octx.getImageData(0, 0, 1024, 1024).data;
    } catch (e) { data = null; }
    const positions = [];
    for (const p of smp.players) {
      if (!p.alive) continue;
      total++;
      const [px, py] = radar.worldToRadar(p.x, p.y);
      if (px >= 0 && px <= 1024 && py >= 0 && py <= 1024) inside++;
      let alpha = -1;
      if (data) {
        const ix = Math.round(px), iy = Math.round(py);
        if (ix >= 0 && ix < 1024 && iy >= 0 && iy < 1024) alpha = data[(iy * 1024 + ix) * 4 + 3];
        if (alpha > 16) onMap++;
      }
      positions.push({ name: p.name, x: Math.round(p.x), y: Math.round(p.y), rx: Math.round(px), ry: Math.round(py), alpha });
    }
    return { inside, onMap, total, map: S.map, level: _viewObj.level, cfg: S.mapCfg, positions };
  }

  function getState() {
    if (!S.demo) return { loaded: false, errors: S.errors.slice() };
    const rdIdx = roundIndexAtTick(V.tick);
    return {
      loaded: true, map: S.demo.map, mapName: S.mapName, tick: Math.round(V.tick), maxTick: S.maxTick,
      roundIndex: rdIdx, roundCount: S.rounds.length, round: S.rounds[rdIdx] ? S.rounds[rdIdx].i : -1,
      playing: V.playing, speed: V.speed, followSid: V.followSid, tab: V.tab, feedAll: V.feedAll,
      showGrenades: V.showGrenades, grenadesReady: S.grenadesReady, grenadesLoading: S.grenadesLoading,
      grenadeCount: S.grenades ? S.grenades.length : 0,
      players: S.players.length, rounds: S.rounds.length, events: S.events.length,
      bookmarks: S.bookmarks.length, radarReady: S.radarReady, errors: S.errors.slice(),
      perf: {
        maxFrameMs: Math.round(perf.maxFrameMs),
        maxRenderMs: Math.round(perf.maxRenderMs * 10) / 10,
        avgRenderMs: Math.round(perf.avgRenderMs * 10) / 10,
        lastRenderMs: Math.round(perf.lastRenderMs * 10) / 10,
        renders: perf.renders,
        pendingFrames: S.forceRenderFrames || 0,
      },
    };
  }
  function resetPerf() {
    perf.maxFrameMs = 0; perf.maxRenderMs = 0; perf.avgRenderMs = 0; perf.lastRenderMs = 0; perf.renders = 0;
  }

  // ---------------------------------------------------------------- init
  async function init() {
    S.maps = API.getMaps() || {};
    let info = {};
    try { info = await API.init(); } catch (e) { /* ignore */ }
    S.recents = info.recents || [];
    radar = new RadarView($('radar'), $('radarWrap'));
    renderRecents();
    bindEvents();
    bindRadarPointer();
    API.onProgress(onProgress);
    requestAnimationFrame(loop);

    window.__demo = {
      openDemo,
      getState,
      seekTick,
      seekRound,
      seekEvent: (type, index, offset) => {
        const list = S.events.filter(e => e.type === type);
        if (!list.length) return null;
        const e = list[clamp(index || 0, 0, list.length - 1)];
        const t = clamp(e.tick + (offset || 0), 0, S.maxTick);
        seekTick(t);
        return t;
      },
      setFollow,
      setTab,
      play: () => setPlaying(true),
      pause: () => setPlaying(false),
      setSpeed,
      addBookmark,
      toggleGrenades,
      checkRadar,
      resetPerf,
      watchInCS2: opts => watchInCS2(opts),
      detectCS2: () => API.detectCS2(),
      errors: () => S.errors.slice(),
    };

    if (info.startupFile) openDemo(info.startupFile).catch(() => {});
  }

  let radar = null;
  // expose radar instance for checkRadar closures
  Object.defineProperty(window, '__radarRef', { get: () => radar });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
