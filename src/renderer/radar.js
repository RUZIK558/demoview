'use strict';

(function () {
  const CT_COLOR = '#4da3ff';
  const T_COLOR = '#ffb02e';
  const NADE_COLORS = {
    smoke: '#9fb3c8',
    flash: '#ffe066',
    he: '#ff7a45',
    molotov: '#ff9a3c',
    decoy: '#b58cff',
  };

  function rgba(hex, a) {
    const h = hex.replace('#', '');
    const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
  }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  class RadarView {
    constructor(canvas, wrap) {
      this.canvas = canvas;
      this.wrap = wrap;
      this.ctx = canvas.getContext('2d');
      this.mapKey = null;
      this.mapCfg = null;
      this.images = {};
      this.w = 100; this.h = 100; this.dpr = 1;
      this.cam = { x: 512, y: 512, zoom: 1 };
      this.hit = [];
      this.scale = 1; this.offX = 0; this.offY = 0;
      this.resize();
    }

    resize() {
      const r = this.wrap.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      this.w = Math.max(80, Math.round(r.width));
      this.h = Math.max(80, Math.round(r.height));
      this.dpr = dpr;
      this.canvas.width = Math.round(this.w * dpr);
      this.canvas.height = Math.round(this.h * dpr);
      this.canvas.style.width = this.w + 'px';
      this.canvas.style.height = this.h + 'px';
    }

    async setMap(mapKey, mapsMeta) {
      this.mapKey = mapKey;
      this.mapCfg = (mapsMeta && mapsMeta[mapKey]) || null;
      this.images = {};
      this.cam = { x: 512, y: 512, zoom: 1 };
      if (!this.mapCfg) return false;
      const base = '../../assets/maps/';
      const load = src => new Promise(res => {
        const im = new Image();
        im.onload = () => res(im);
        im.onerror = () => res(null);
        im.src = src;
      });
      const main = await load(base + this.mapCfg.radars.default);
      this.images.default = main;
      if (this.mapCfg.radars.lower) {
        this.images.lower = await load(base + this.mapCfg.radars.lower);
      }
      return !!main;
    }

    worldToRadar(x, y) {
      const c = this.mapCfg;
      return [(x - c.pos_x) / c.scale, (c.pos_y - y) / c.scale];
    }

    _setupTransform(zoom, cx, cy) {
      const fit = (Math.min(this.w, this.h) * 0.985) / 1024;
      const s = fit * zoom;
      const ox = this.w / 2 - cx * s;
      const oy = this.h / 2 - cy * s;
      this.scale = s; this.offX = ox; this.offY = oy;
      this.ctx.setTransform(this.dpr * s, 0, 0, this.dpr * s, this.dpr * ox, this.dpr * oy);
    }

    render(v) {
      const ctx = this.ctx;
      const W = this.w, H = this.h, dpr = this.dpr;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = '#090e16';
      ctx.fillRect(0, 0, W, H);

      const treat = this.mapCfg && (v.level === 'lower' && this.images.lower ? this.images.lower : this.images.default);
      if (!this.mapCfg || !treat) {
        ctx.fillStyle = '#7e8ea5';
        ctx.font = '600 15px "Segoe UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('Радар для карты «' + (this.mapKey || '—') + '» не найден', W / 2, H / 2 - 10);
        ctx.font = '12.5px "Segoe UI", sans-serif';
        ctx.fillStyle = '#5e6f86';
        ctx.fillText('Игроки и события по-прежнему доступны на таймлайне и в панелях справа', W / 2, H / 2 + 14);
        this.hit = [];
        return;
      }

      // Camera smoothing
      const target = v.camTarget || { x: 512, y: 512, zoom: 1 };
      const k = v.snapCam ? 1 : 0.16;
      this.cam.x += (target.x - this.cam.x) * k;
      this.cam.y += (target.y - this.cam.y) * k;
      this.cam.zoom += (target.zoom - this.cam.zoom) * k;

      // Clamp camera to stay inside the map
      const fit = (Math.min(W, H) * 0.985) / 1024;
      const sNow = fit * this.cam.zoom;
      const halfW = (W / 2) / sNow, halfH = (H / 2) / sNow;
      let cx = this.cam.x, cy = this.cam.y;
      if (halfW * 2 < 1024) cx = clamp(cx, halfW, 1024 - halfW); else cx = 512;
      if (halfH * 2 < 1024) cy = clamp(cy, halfH, 1024 - halfH); else cy = 512;
      this._setupTransform(this.cam.zoom, cx, cy);
      const s = this.scale;
      const u = 1 / s; // one screen pixel in map units

      // Map image
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,.7)';
      ctx.shadowBlur = 30 * u;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(treat, 0, 0, 1024, 1024);
      ctx.restore();

      // Subtle frame + grid ticks for style
      ctx.save();
      ctx.strokeStyle = 'rgba(120,150,190,.10)';
      ctx.lineWidth = 1 * u;
      ctx.strokeRect(0.5 * u, 0.5 * u, 1024 - u, 1024 - u);
      ctx.restore();

      const toR = (x, y) => [(x - this.mapCfg.pos_x) / this.mapCfg.scale, (this.mapCfg.pos_y - y) / this.mapCfg.scale];

      // ---- Area effects (molotov, smoke, decoy) ----
      for (const ef of v.effects || []) {
        const [px, py] = toR(ef.x, ef.y);
        if (ef.ty === 'molotov') {
          const R = 128 / this.mapCfg.scale;
          const g = ctx.createRadialGradient(px, py, R * 0.1, px, py, R);
          g.addColorStop(0, 'rgba(255,150,60,.55)');
          g.addColorStop(0.65, 'rgba(255,110,40,.32)');
          g.addColorStop(1, 'rgba(255,90,30,0)');
          ctx.fillStyle = g;
          ctx.beginPath(); ctx.arc(px, py, R, 0, Math.PI * 2); ctx.fill();
          ctx.strokeStyle = 'rgba(255,170,90,.4)';
          ctx.lineWidth = 1.2 * u;
          ctx.beginPath(); ctx.arc(px, py, R * 0.86, 0, Math.PI * 2); ctx.stroke();
        } else if (ef.ty === 'smoke') {
          const R = 144 / this.mapCfg.scale;
          const g = ctx.createRadialGradient(px, py, R * 0.05, px, py, R);
          g.addColorStop(0, 'rgba(214,222,235,.88)');
          g.addColorStop(0.55, 'rgba(165,178,196,.72)');
          g.addColorStop(0.85, 'rgba(120,135,156,.38)');
          g.addColorStop(1, 'rgba(100,115,135,.05)');
          ctx.fillStyle = g;
          ctx.beginPath(); ctx.arc(px, py, R, 0, Math.PI * 2); ctx.fill();
          if (ef.remain !== undefined && ef.remain < 3) {
            ctx.strokeStyle = 'rgba(255,255,255,.5)';
            ctx.lineWidth = 1.6 * u;
            ctx.beginPath(); ctx.arc(px, py, R * 0.94, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(0, ef.remain / 3)); ctx.stroke();
          }
        } else if (ef.ty === 'decoy') {
          const R = (60 + 10 * Math.sin((v.tick || 0) / 6)) / this.mapCfg.scale;
          ctx.strokeStyle = 'rgba(181,140,255,.65)';
          ctx.lineWidth = 1.6 * u;
          ctx.beginPath(); ctx.arc(px, py, R, 0, Math.PI * 2); ctx.stroke();
        }
      }

      // ---- Grenade trajectories ----
      for (const g of v.grenades || []) {
        const col = NADE_COLORS[g.ty] || '#9fb3c8';
        const alpha = g.alpha;
        if (alpha <= 0.01) continue;
        const n = g.t.length;
        ctx.save();
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        let started = false, lastPx = 0, lastPy = 0;
        // soft halo pass
        ctx.beginPath();
        for (let i = 0; i < n; i++) {
          const t = g.t0 + g.t[i];
          if (t > v.tick) break;
          const [px, py] = toR(g.x[i], g.y[i]);
          if (!started) { ctx.moveTo(px, py); started = true; } else ctx.lineTo(px, py);
          lastPx = px; lastPy = py;
        }
        if (started) {
          ctx.strokeStyle = rgba(col, 0.22 * alpha);
          ctx.lineWidth = 6 * u;
          ctx.stroke();
          ctx.strokeStyle = rgba(col, 0.95 * alpha);
          ctx.lineWidth = 2.3 * u;
          ctx.stroke();
        }
        // glowing head while in flight
        const tEnd = g.t0 + g.t[n - 1];
        if (v.tick >= g.t0 && v.tick <= tEnd && started) {
          const pulse = 0.5 + 0.5 * Math.sin((v.tick || 0) / 3);
          ctx.beginPath();
          ctx.arc(lastPx, lastPy, (7.5 + 2 * pulse) * u, 0, Math.PI * 2);
          ctx.fillStyle = rgba(col, 0.4);
          ctx.fill();
          ctx.beginPath();
          ctx.arc(lastPx, lastPy, 4.4 * u, 0, Math.PI * 2);
          ctx.fillStyle = '#ffffff';
          ctx.fill();
        }
        ctx.restore();
      }

      // ---- Instant bursts (flash / he) ----
      for (const ef of v.bursts || []) {
        const [px, py] = toR(ef.x, ef.y);
        const f = clamp(ef.frac, 0, 1);
        if (ef.ty === 'flash') {
          const R = (34 + 130 * f) / this.mapCfg.scale;
          const g = ctx.createRadialGradient(px, py, 1, px, py, R);
          g.addColorStop(0, 'rgba(255,255,255,' + (0.95 * (1 - f)) + ')');
          g.addColorStop(0.5, 'rgba(255,240,170,' + (0.55 * (1 - f)) + ')');
          g.addColorStop(1, 'rgba(255,240,170,0)');
          ctx.fillStyle = g;
          ctx.beginPath(); ctx.arc(px, py, R, 0, Math.PI * 2); ctx.fill();
        } else if (ef.ty === 'he') {
          const R = (26 + 130 * f) / this.mapCfg.scale;
          ctx.strokeStyle = 'rgba(255,140,70,' + (0.9 * (1 - f)) + ')';
          ctx.lineWidth = 3 * u * (1 - 0.6 * f);
          ctx.beginPath(); ctx.arc(px, py, R, 0, Math.PI * 2); ctx.stroke();
          ctx.fillStyle = 'rgba(255,150,80,' + (0.22 * (1 - f)) + ')';
          ctx.beginPath(); ctx.arc(px, py, R, 0, Math.PI * 2); ctx.fill();
        }
      }

      // ---- Recent kills ----
      for (const km of v.kills || []) {
        const [px, py] = toR(km.x, km.y);
        const a = clamp(km.alpha, 0, 1);
        const r = 7 * u;
        ctx.save();
        ctx.globalAlpha = a;
        ctx.strokeStyle = '#ff5d6c';
        ctx.lineWidth = 2.4 * u;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(px - r, py - r); ctx.lineTo(px + r, py + r);
        ctx.moveTo(px + r, py - r); ctx.lineTo(px - r, py + r);
        ctx.stroke();
        ctx.restore();
      }

      // ---- Bomb planted ----
      if (v.bomb) {
        const [px, py] = toR(v.bomb.x, v.bomb.y);
        const pulse = 0.5 + 0.5 * Math.sin((v.tick || 0) / 5);
        const R = (44 + 9 * pulse) / this.mapCfg.scale;
        ctx.strokeStyle = 'rgba(255,70,80,' + (0.5 + 0.35 * pulse) + ')';
        ctx.lineWidth = 2.2 * u;
        ctx.beginPath(); ctx.arc(px, py, R, 0, Math.PI * 2); ctx.stroke();
        ctx.fillStyle = 'rgba(255,70,80,' + (0.14 + 0.10 * pulse) + ')';
        ctx.beginPath(); ctx.arc(px, py, R, 0, Math.PI * 2); ctx.fill();
        // C4 badge
        const bw = 24 * u, bh = 15 * u;
        ctx.fillStyle = '#1b232f';
        ctx.strokeStyle = '#ff5d6c';
        ctx.lineWidth = 1.4 * u;
        roundRect(ctx, px - bw / 2, py - bh / 2, bw, bh, 3.5 * u);
        ctx.fill(); ctx.stroke();
        ctx.fillStyle = '#ff8d97';
        ctx.font = '700 ' + Math.round(9.5 * u) + 'px "Segoe UI", sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText('C4', px, py + 0.5 * u);
        ctx.textBaseline = 'alphabetic';
      }

      // ---- Players ----
      this.hit = [];
      const ordered = (v.players || []).slice().sort((a, b) => (a.follow ? 1 : 0) - (b.follow ? 1 : 0));
      // Plan label positions (avoid overlapping names when players stand close together)
      const labelPlan = new Map();
      {
        const placed = [];
        const planOrder = ordered.slice().sort((a, b) => (b.follow ? 1 : 0) - (a.follow ? 1 : 0));
        for (const p of planOrder) {
          const [px, py] = toR(p.x, p.y);
          const follow = !!p.follow;
          const fs = Math.round((follow ? 12.5 : 11.2) * u);
          const w = Math.max(fs * 2, p.name.length * fs * 0.62) + 6 * u;
          const h = fs + 5 * u;
          const overlaps = by => placed.some(r => Math.abs(px - (r.x + r.w / 2)) < (w + r.w) / 2 + 2 * u && Math.abs((by - fs) - r.y) < h);
          const def = py - 17.5 * u;
          let baseline = def;
          let tries = 0;
          while (overlaps(baseline) && tries < 4) { tries++; baseline = def - tries * (h + 2 * u); }
          if (overlaps(baseline)) {
            let k = 0;
            while (overlaps(py + 26 * u + k * (h + 2 * u)) && k < 4) k++;
            baseline = py + 26 * u + k * (h + 2 * u);
          }
          placed.push({ x: px - w / 2, y: baseline - fs, w, h });
          labelPlan.set(p, { baseline, px, py, def });
        }
      }
      for (const p of ordered) {
        const [px, py] = toR(p.x, p.y);
        const col = p.team === 'CT' ? CT_COLOR : T_COLOR;
        const follow = !!p.follow;
        const ang = -p.yaw * Math.PI / 180;
        const L = (follow ? 56 : 44) * u;
        // view cone
        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.arc(px, py, L, ang - 0.46, ang + 0.46);
        ctx.closePath();
        const cg = ctx.createRadialGradient(px, py, 2 * u, px, py, L);
        cg.addColorStop(0, rgba(col, follow ? 0.34 : 0.26));
        cg.addColorStop(1, rgba(col, 0));
        ctx.fillStyle = cg;
        ctx.fill();
        // defusing ring
        if (p.defusing) {
          ctx.beginPath(); ctx.arc(px, py, 15.5 * u, 0, Math.PI * 2);
          ctx.strokeStyle = '#ff5d6c'; ctx.lineWidth = 2 * u; ctx.stroke();
        }
        // body
        const r = (follow ? 8.4 : 7.4) * u;
        ctx.beginPath(); ctx.arc(px, py, r + 3.5 * u, 0, Math.PI * 2);
        ctx.fillStyle = rgba(col, 0.16); ctx.fill();
        ctx.beginPath(); ctx.arc(px, py, r, 0, Math.PI * 2);
        ctx.fillStyle = col; ctx.fill();
        ctx.lineWidth = 1.6 * u; ctx.strokeStyle = '#09101a'; ctx.stroke();
        // hp ring
        const hr = 11.6 * u;
        ctx.beginPath(); ctx.arc(px, py, hr, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(255,255,255,.16)'; ctx.lineWidth = 2.3 * u; ctx.stroke();
        const hpFrac = clamp((p.hp || 0) / 100, 0, 1);
        if (hpFrac > 0) {
          ctx.beginPath();
          ctx.arc(px, py, hr, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * hpFrac);
          ctx.strokeStyle = hpFrac <= 0.25 ? '#ff5d6c' : col;
          ctx.lineWidth = 2.3 * u; ctx.lineCap = 'round'; ctx.stroke();
        }
        // follow highlight
        if (follow) {
          const pr = (18 + 1.3 * Math.sin((v.tick || 0) / 10)) * u;
          ctx.beginPath(); ctx.arc(px, py, pr, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(255,255,255,.92)'; ctx.lineWidth = 1.6 * u; ctx.stroke();
        }
        // C4 carrier badge
        if (p.carrier) {
          const bx = px + 10 * u, by = py - 13 * u;
          ctx.fillStyle = '#ffcf66';
          roundRect(ctx, bx - 9 * u, by - 6.5 * u, 18 * u, 11 * u, 3 * u);
          ctx.fill();
          ctx.fillStyle = '#1a1206';
          ctx.font = '700 ' + Math.round(7.6 * u) + 'px "Segoe UI", sans-serif';
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillText('C4', bx, by + 0.3 * u);
          ctx.textBaseline = 'alphabetic';
        }
        // name (with leader line when the label was moved to avoid overlap)
        const fs = Math.round((follow ? 12.5 : 11.2) * u);
        const plan = labelPlan.get(p) || { baseline: py - 17.5 * u, px, py, def: py - 17.5 * u };
        if (Math.abs(plan.baseline - plan.def) > 5 * u) {
          ctx.beginPath();
          if (plan.baseline < plan.def) {
            ctx.moveTo(px, py - 13.5 * u);
            ctx.lineTo(px, plan.baseline + 3 * u);
          } else {
            ctx.moveTo(px, py + 13.5 * u);
            ctx.lineTo(px, plan.baseline - fs);
          }
          ctx.strokeStyle = 'rgba(230,240,250,.4)';
          ctx.lineWidth = 1.1 * u;
          ctx.stroke();
        }
        ctx.font = '600 ' + fs + 'px "Segoe UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.lineWidth = 3 * u; ctx.strokeStyle = 'rgba(5,8,13,.88)';
        ctx.lineJoin = 'round';
        ctx.strokeText(p.name, plan.px, plan.baseline);
        ctx.fillStyle = follow ? '#ffffff' : '#e8f0fa';
        ctx.fillText(p.name, plan.px, plan.baseline);
        // record hit target (screen css px)
        this.hit.push({ sid: p.sid, x: px * s + this.offX, y: py * s + this.offY, r: 18 });
      }
      // reset text align/baseline
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.lineCap = 'butt';
      ctx.lineJoin = 'miter';
    }

    hitTest(x, y) {
      let best = null, bestD = Infinity;
      for (const h of this.hit) {
        const dx = x - h.x, dy = y - h.y;
        const d = dx * dx + dy * dy;
        if (d <= h.r * h.r && d < bestD) { best = h; bestD = d; }
      }
      return best ? best.sid : null;
    }

    screenPos(worldX, worldY) {
      if (!this.mapCfg) return null;
      const [px, py] = this.worldToRadar(worldX, worldY);
      return { x: px * this.scale + this.offX, y: py * this.scale + this.offY };
    }
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  window.RadarView = RadarView;
})();
