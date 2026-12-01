'use strict';
/* Cast in Stone — world.js
   The falling-sand world: a grid of cells, one material per cell, updated every
   fixed step. The grid is split into 32x32 chunks. Only chunks where something
   changed recently ("awake") are simulated, and every changed chunk is flagged
   "dirty" so that, later, a host can send only the changed chunks to the other
   player. All randomness comes from a seeded generator, so the same seed and
   the same actions give the same world. */

const KWorld = (() => {
  const Math = KMath;   // the same arithmetic on every device (dmath.js)
  const { M, materials, reactions } = KData;
  const N = materials.length;

  // Seeded random numbers (mulberry32).
  function makeRng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Material properties copied into flat arrays so the inner loop is fast.
  const ST = { empty: 0, static: 1, powder: 2, liquid: 3, gas: 4, fire: 5 };
  const STATE = new Uint8Array(N), DENS = new Float32Array(N), SOLID = new Uint8Array(N),
    HARD = new Uint8Array(N), FLOW = new Uint8Array(N), MOVE = new Float32Array(N),
    SLIDE = new Float32Array(N), CONDUCT = new Uint8Array(N), REACTIVE = new Uint8Array(N),
    LIFE0 = new Uint8Array(N), LIFE1 = new Uint8Array(N), COOL = new Uint8Array(N), FIXED = new Uint8Array(N);   // FIXED (v2.0): bedrock and a Lodestone's footing: nothing changes them once the world is made
  materials.forEach((m, i) => {
    STATE[i] = ST[m.state]; DENS[i] = m.density; SOLID[i] = m.solid ? 1 : 0; HARD[i] = m.hard ? 1 : 0; FIXED[i] = m.fixed ? 1 : 0;
    FLOW[i] = m.flow || 0; MOVE[i] = m.moveChance == null ? 1 : m.moveChance; SLIDE[i] = m.slide == null ? 1 : m.slide;
    CONDUCT[i] = m.conducts ? 1 : 0;
    if (m.life) { LIFE0[i] = m.life[0]; LIFE1[i] = m.life[1]; }
    COOL[i] = m.coolsTo || 0;
  });
  // react[a*N+b] -> { chance, ra, rb } (a is the cell being updated)
  const GROUND = new Uint8Array(N);   // solids and powders: what the renderer keeps colours for
  for (let i = 0; i < N; i++) GROUND[i] = STATE[i] === ST.static || STATE[i] === ST.powder ? 1 : 0;
  const REACT = new Array(N * N).fill(null);
  // Only the side that does something looks for a reaction: fire, magma, embers, acid, water, steam,
  // and whatever moves. Solid ground (dirt, wood, coal, ice, lichen) waits to be acted on, or every
  // cell of dirt in an awake chunk would roll dice each step. The acting side gets both sides' chance.
  for (const r of reactions) { REACTIVE[r.a] = 1; if (STATE[r.b] !== ST.static) REACTIVE[r.b] = 1; }
  for (const r of reactions) {
    const both = REACTIVE[r.a] && REACTIVE[r.b] && r.b !== M.EMPTY, chance = both ? r.chance : 1 - (1 - r.chance) * (1 - r.chance);
    REACT[r.a * N + r.b] = { chance, ra: r.ra, rb: r.rb, blast: r.blast || 0, ka: r.keepA || 0, kb: 0 };   // ka, kb: the chance that side is left as it was
    REACT[r.b * N + r.a] = { chance, ra: r.rb, rb: r.ra, blast: r.blast || 0, ka: 0, kb: r.keepA || 0 };
  }

  // Put a short list in a random order, asking the dice in a fixed sequence. (Never shuffle with
  // `list.sort(() => R() - 0.5)`: how many times a browser's sort asks depends on the browser, and in
  // Chrome on how long the page has been open, so the same seed gave different caves.)
  function shuffle(list, R) {
    for (let start = 1; start < list.length; start++) {
      const item = list[start]; let left = 0, right = start;
      while (left < right) { const mid = left + ((right - left) >> 1); if (R() - 0.5 < 0) right = mid; else left = mid + 1; }
      for (let k = start; k > left; k--) list[k] = list[k - 1];
      list[left] = item;
    }
    return list;
  }

  // Deterministic smooth noise for the map shape.
  // fast integer hash -> 0..1
  function hash(i, j, s) {
    let h = (Math.imul(i | 0, 374761393) + Math.imul(j | 0, 668265263) + Math.imul(s | 0, 1442695041)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }
  function noise(x, y, scale, s) {
    x /= scale; y /= scale;
    const i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j;
    const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
    const a = hash(i, j, s), b = hash(i + 1, j, s), c = hash(i, j + 1, s), d = hash(i + 1, j + 1, s);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  }

  class World {
    // lift: levels added everywhere in the cave (a deeper cave after the Emberwyrm falls: game.depth)
    // act: which act's regions and boss this cave has (KData.acts)
    // stage: { w, h } makes an empty set of that size instead of a generated cave (the intro builds its own, intro.js)
    // stage: { deep: true } makes the deep world instead (v2.0): its size and all nine regions
    constructor(seed, lift = 0, act = 0, stage = null) {
      this.deep = !!(stage && stage.deep); if (this.deep) stage = null;
      this.lift = lift | 0; this.act = act | 0; this.biomes = this.deep ? [].concat(...KData.acts.map(a => a.biomes)) : KData.acts[this.act].biomes;
      const { w, h } = stage || (this.deep ? KData.deep : KData.world), chunk = KData.world.chunk;
      this.w = w; this.h = h; this.cs = chunk; this.shift = Math.log2(chunk);
      this.cw = Math.ceil(w / chunk); this.ch = Math.ceil(h / chunk);
      this.mat = new Uint8Array(w * h);
      this.shade = new Uint8Array(w * h);   // texture variant per cell
      this.life = new Uint8Array(w * h);    // countdown for steam, fire, magma
      this.charge = new Uint8Array(w * h);  // electrified water
      this.stamp = new Uint8Array(w * h);   // last tick this cell moved
      this.awake = new Uint8Array(this.cw * this.ch);
      this.dirty = new Uint8Array(this.cw * this.ch);
      this.rev = new Uint32Array(this.cw * this.ch);   // counts every change to a chunk's cells (the renderer keeps each chunk's ground colours until it moves)
      this.tick = 0;
      this.seed = seed;
      this.rand = makeRng(seed);
      this.spawn = { x: 40, y: 100 };
      this.blasts = [];   // where gas has just gone off (x, y pairs), for the game to turn into explosions
      this.broken = []; this.cooled = [];   // crystal cells broken since the game last looked (x, y pairs)
      this.caches = [];
      this.decor = [];   // things drawn behind, not part of the sand: mine posts, lanterns (render.drawDecor)
      this.dummySpots = [];
      if (stage) { this.lodestones = []; this.bw = w >> 4; this.biomeMap = new Uint8Array(this.bw * (h >> 4)); this.hub = { x: w >> 1, y: h >> 1, rx: 60, ry: 40 }; this.nodes = []; this.edges = []; this.enemyHomes = []; this.lair = null;
        this.explored = new Uint8Array(this.cw * this.ch); this.changed = new Uint8Array(this.cw * this.ch); return; }
      this.generate();
    }

    // v1.18: a Lodestone is a place (Jaisah: "a key location, a load and save point; it has to be able to support up to 4
    // golems"). Each stands in the middle of a platform of dressed stone 73 wide that nothing can break, with clear air
    // above it, and nothing that burns or eats within reach: magma, acid and oil round the site are turned to rock, water
    // to earth. The last step of generation, so nothing reshapes it. `live`: on a cave already in play (a save from
    // before this), where the cells go in through put() so they are drawn and saved.
    stampStones(live) {
      this.building = true; try { this._stamp(live); } finally { this.building = false; }
    }
    _stamp(live) {
      const { w, h, mat } = this, W = World.STONE_HALF;
      // v1.26: never the boss's lake nor the rock round it (a Lodestone near the lair was turning part of the lake to rock)
      const LS = this.deep ? this.lairs : this.lair ? [this.lair] : [], inLair = (x, y) => LS.some(L => Math.abs(x - L.x) <= L.rx * 1.2 + 8 && y >= L.surface - 6 && y <= L.y + L.ry * 1.75 + 8);
      const set = (x, y, m) => { if (x < 4 || y < 4 || x >= w - 4 || y >= h - 4) return; const i = y * w + x; if (mat[i] === m) return;
        if (inLair(x, y) && (mat[i] === M.ROCK || (mat[i] === M.MAGMA && this.life[i] === 255))) return;   /* the lake and the rock that holds it stay */
        if (live) { this.put(i, m); this.wakeAt(x, y); } else mat[i] = m; this.life[i] = 0; };
      for (const l of this.lodestones) {
        for (let y = l.y - 72; y <= l.y + 50; y++) for (let x = l.x - W - 24; x <= l.x + W + 24; x++) { const m = this.get(x, y); if (m === M.MAGMA || m === M.ACID || m === M.OIL || m === M.GAS) set(x, y, M.ROCK); else if (m === M.WATER) set(x, y, M.EARTH); }
        // a pavilion the diggers built: a paved floor with a step at each end, a raised plinth under the stone, a stone
        // roof with a stepped gable, and two piers under the floor that go down to solid ground (through a lake if need be)
        const RH = 31, RW = 31;   // the roof: how high above the floor, and half its width
        // v1.21: it stands in a hall of its own, so it never plugs the tunnel it was built in (Jaisah: "it completely blocks
        // the path"): open air for 14 beyond each end of the floor and 14 above the roof. And where the cave went on
        // downwards past it, a way down beside the floor, on the side that had more open below.
        const HM = 14, HT = RH + 6 + HM, below = [0, 0];
        for (let dy = 6; dy <= 44; dy++) for (let dx = -W - HM; dx <= W + HM; dx++) if (this.get(l.x + dx, l.y + dy) === M.EMPTY) below[dx < 0 ? 0 : 1]++;
        for (let dx = -W - HM; dx <= W + HM; dx++) { const f = Math.abs(dx) / (W + HM), top = Math.round(HT * (1 - 0.3 * f * f * f)); for (let dy = 1; dy <= top; dy++) set(l.x + dx, l.y - dy, M.EMPTY); }
        if (below[0] + below[1] > 80 && !l.hub && !(this.dummySpots || []).some(d => Math.abs(d.x - l.x) < W + HM + 8)) { const s = below[1] >= below[0] ? 1 : -1; for (let dx = W + 2; dx <= W + HM; dx++) for (let dy = 0; dy <= 44; dy++) { const x = l.x + s * dx, y = l.y + dy; if (dy > 8 && this.get(x, y) === M.EMPTY && this.get(x, y + 3) === M.EMPTY) break; set(x, y, M.EMPTY); } }
        for (let dy = 0; dy <= 4; dy++) for (let dx = -W; dx <= W; dx++) { if (dy === 0 && Math.abs(dx) > W - 3) continue; set(l.x + dx, l.y + dy, M.SLAB); }   // the floor, a step down at each end
        for (let dy = 0; dy <= 6; dy++) for (const s of [-1, 1]) for (let k = 0; k < 3; k++) if (dy <= 4 - k * 2) set(l.x + s * (W - 12 - k) , l.y + 5 + dy, M.SLAB), set(l.x + s * (W - 4 + k), l.y + 5 + dy, M.SLAB);   // brackets beside the piers
        // v1.24: the two piers under the floor are drawn only, like the columns above it (Jaisah: a creature was shut in
        // between them, and a golem should be able to walk past). Solid ones from an earlier version are taken out.
        const piers = [];
        for (const s of [-1, 1]) { let foot = l.y + 7;
          for (let px = W - 11; px <= W - 5; px++) { const x = l.x + s * px; for (let y = l.y + 10; y < h - 6 && this.get(x, y) === M.SLAB; y++) set(x, y, M.EMPTY); }
          const cx = l.x + s * (W - 8); for (let n = 0; n < 150 && foot < h - 6; foot++, n++) { const m = this.get(cx, foot); if ((m === M.DIRT || m === M.ROCK || m === M.BRICK) && n > 3 && this.solid(cx, foot + 2)) break; }
          piers.push({ kind: 'column', x: cx - 3, y0: l.y + 5, y1: foot + 1, w: 7, cap: false }); }
        for (let dx = -RW; dx <= RW; dx++) { const a = Math.abs(dx); for (let dy = RH; dy <= RH + 2; dy++) set(l.x + dx, l.y - dy, M.SLAB); if (a <= RW - 7) set(l.x + dx, l.y - RH - 3, M.SLAB); if (a <= RW - 14) set(l.x + dx, l.y - RH - 4, M.SLAB); if (a <= RW - 21) set(l.x + dx, l.y - RH - 5, M.SLAB); }
        this.cleanup(l.x - W - HM - 8, l.y - HT - 12, l.x + W + HM + 8, l.y + 52, M.EMPTY);   // loose bits the digging left
        if (live) continue;
        // a relic cache that lay where the platform now is sits on it instead
        for (const c of this.caches) { if (Math.abs(c.x - l.x) > W + HM + 10 || c.y < l.y - HT - 14 || c.y > l.y + 54) continue;
          if (Math.abs(c.x - l.x) <= W && c.y <= l.y + 11) c.y = l.y; else if (!this.solid(c.x, c.y)) c.y = this.floorBelow(c.x, c.y); }   // v1.26: one the hall left hanging comes down to the floor
        for (const d of this.dummySpots || []) if (Math.abs(d.x - l.x) <= W + HM + 2 && Math.abs(d.y - l.y) < HT + 10) d.y = this.floorBelow(d.x, Math.min(d.y, l.y) - 3);   // a practice post stands on what is there now
        if (l.hub && Math.abs(this.spawn.x - l.x) <= W) this.spawn.y = l.y;   // v1.26: the waking place is on the floor, not in it
        // four columns hold the roof up (drawn behind, as all columns are), with a lamp hung between each pair
        this.decor.push(...piers);
        for (const s of [-1, 1]) { for (const px of [RW - 4, 13]) this.decor.push({ kind: 'column', x: l.x + s * px - 3, y0: l.y - RH + 1, y1: l.y - 1, w: 7, cap: true }); this.decor.push({ kind: 'lamp', x: l.x + s * 20, y: l.y - RH + 6 }); }
      }
    }

    // ----- basic access -----
    inb(x, y) { return x >= 0 && y >= 0 && x < this.w && y < this.h; }
    get(x, y) { return this.inb(x, y) ? this.mat[y * this.w + x] : M.ROCK; }
    solid(x, y) { return SOLID[this.get(x, y)] === 1; }
    isHard(m) { return HARD[m] === 1; }
    state(m) { return STATE[m]; }

    wakeAt(x, y) {
      const s = this.shift, cx = x >> s, cy = y >> s, cw = this.cw;
      const k = cy * cw + cx;
      this.awake[k] = 3; this.dirty[k] = 1;
      if (this.changed) this.changed[k] = 1;
      if (this.stale) this.stale[k] = 1;
      const lx = x & (this.cs - 1), ly = y & (this.cs - 1), e = this.cs - 1;
      if (lx === 0 && cx > 0) { this.awake[k - 1] = 3; }
      if (lx === e && cx < cw - 1) { this.awake[k + 1] = 3; }
      if (ly === 0 && cy > 0) { this.awake[k - cw] = 3; }
      if (ly === e && cy < this.ch - 1) { this.awake[k + cw] = 3; }
    }

    // Put material m into the cell at index i (no bounds check).
    put(i, m) {
      if (FIXED[this.mat[i]] && !this.building) return;   // v2.0: bedrock and footings never change once the world is made
      // v1.04: the renderer's kept ground colours (rev) are thrown away only when ground itself changes: a solid or a powder
      // appearing or going. Liquids, gas and fire moving through open cells are drawn from the live cell each frame, so they
      // no longer make every chunk they touch (and its eight neighbours) be worked out again.
      if (GROUND[this.mat[i]] || GROUND[m]) this.rev[(((i / this.w) | 0) >> this.shift) * this.cw + ((i % this.w) >> this.shift)]++;
      this.mat[i] = m;
      this.shade[i] = (this.rand() * 255) | 0;
      this.life[i] = LIFE1[m] ? LIFE0[m] + ((this.rand() * (LIFE1[m] - LIFE0[m])) | 0) : 0;
      this.charge[i] = 0;
      this.stamp[i] = this.tick;
      this.wakeAt(i % this.w, (i / this.w) | 0);
    }
    set(x, y, m) { if (this.inb(x, y)) this.put(y * this.w + x, m); }
    // v1.01: magma under a crust that has water standing on it goes on cooling: the magma cell below the new crust cell at i
    // is given a few seconds to live (a lake's magma is otherwise permanent), and when it sets it does the same to the one
    // below it, until the crust is 6 thick. So a flooded pool hardens from the top, a layer every few seconds.
    // v1.11: water soaks in. When water puts out an ember (cell i), the embers and flames within three cells of it mostly go
    // out with it, so a jet or a bucket of water puts out a patch of a burning beam, not one cell at a time (which the
    // embers beside it relit at once: water could not put out burning wood).
    douse(i) {
      const w = this.w, mat = this.mat, x0 = i % w, y0 = (i / w) | 0;
      if (mat[i] === M.COAL) this.life[i] = 255;
      for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
        const x = x0 + dx, y = y0 + dy;
        if ((!dx && !dy) || dx * dx + dy * dy > 10 || x < 1 || y < 1 || x >= w - 1 || y >= this.h - 1) continue;
        const j = y * w + x, m = mat[j];
        if (m === M.EMBER) { if (this.rand() < 0.7) { this.put(j, M.COAL); this.life[j] = 255; } }
        else if (m === M.FIRE) { if (this.rand() < 0.7) this.put(j, M.STEAM); }
        else if (m === M.WOOD || m === M.COAL) this.life[j] = 255;   // and what is beside it is soaked
      }
    }
    chill(i) {
      const w = this.w, mat = this.mat, below = i + w;
      if (below >= mat.length || mat[below] !== M.MAGMA || this.life[below] !== 255) return;
      let k = 1, wet = false;
      for (; k <= 7; k++) { const c = mat[i - k * w]; if (c === M.WATER || c === M.STEAM) { wet = true; break; } if (c !== M.DIRT) break; }
      if (!wet || k > 6) return;
      this.life[below] = 150 + ((this.rand() * 90) | 0);
      this.wakeAt(below % w, (below / w) | 0);
    }

    swap(i, j) {
      const { mat, shade, life, charge, stamp } = this;
      if (GROUND[mat[i]] || GROUND[mat[j]]) { const w = this.w, s = this.shift, cw = this.cw; this.rev[(((i / w) | 0) >> s) * cw + ((i % w) >> s)]++; this.rev[(((j / w) | 0) >> s) * cw + ((j % w) >> s)]++; }
      let t = mat[i]; mat[i] = mat[j]; mat[j] = t;
      t = shade[i]; shade[i] = shade[j]; shade[j] = t;
      t = life[i]; life[i] = life[j]; life[j] = t;
      t = charge[i]; charge[i] = charge[j]; charge[j] = t;
      stamp[i] = stamp[j] = this.tick;
      const w = this.w;
      this.wakeAt(i % w, (i / w) | 0); this.wakeAt(j % w, (j / w) | 0);
    }

    // Can a moving cell of material m enter a cell holding t?
    // dir: +1 moving down, -1 moving up, 0 sideways.
    canEnter(m, t, dir) {
      if (t === M.EMPTY) return true;
      const st = STATE[t];
      if (st === ST.static || st === ST.powder) return false;
      if (dir > 0) return DENS[m] > DENS[t];
      if (dir < 0) return DENS[m] < DENS[t];
      return false;
    }

    // ----- simulation -----
    // One step of the sand. Only chunks that are awake are worked through, and of those only the ones
    // within reach of a golem (`near`: [x, y] for each): what is further off waits, still awake, until
    // someone comes close. Nothing can be seen there, and a far-off mud slide used to cost every step.
    step(near) {
      this.tick = (this.tick + 1) & 255;
      if (this.tick === 0) this.tick = 1;
      const { w, h, cs, cw, ch, awake } = this, now = this._now || (this._now = new Uint8Array(awake.length)), rows = this._rows || (this._rows = new Uint8Array(ch));
      const RX = World.REACH_X, RY = World.REACH_Y;
      for (let cy = 0; cy < ch; cy++) {
        let any = 0;
        for (let cx = 0; cx < cw; cx++) {
          const k = cy * cw + cx; let on = 0;
          if (awake[k]) {
            if (!near) on = 1;
            else for (const p of near) if (Math.abs((p[0] >> this.shift) - cx) <= RX && Math.abs((p[1] >> this.shift) - cy) <= RY) { on = 1; break; }
            if (on) { awake[k]--; any = 1; }
          }
          now[k] = on;
        }
        rows[cy] = any;
      }
      for (let cy = ch - 1; cy >= 0; cy--) {
        if (!rows[cy]) continue;   // nothing awake in this band of the cave
        for (let y = Math.min(h, (cy + 1) * cs) - 1; y >= cy * cs; y--) {
          const ltr = ((y + this.tick) & 1) === 0;
          for (let c = 0; c < cw; c++) {
            const cx = ltr ? c : cw - 1 - c;
            if (!now[cy * cw + cx]) continue;
            const x0 = cx * cs, x1 = Math.min(w, x0 + cs);
            if (ltr) { for (let x = x0; x < x1; x++) this.cell(x, y); }
            else { for (let x = x1 - 1; x >= x0; x--) this.cell(x, y); }
          }
        }
      }
    }
    cell(x, y) {
      const w = this.w, i = y * w + x, mat = this.mat, m = mat[i];
      if (m === M.EMPTY) return;
      if (this.charge[i]) { this.charge[i]--; this.wakeAt(x, y); }
      if (this.stamp[i] === this.tick) return;
      const R = this.rand;

      // Reactions with one random neighbour.
      if (REACTIVE[m]) {
        const d = (R() * 4) | 0;
        const nx = x + (d === 0 ? 1 : d === 1 ? -1 : 0), ny = y + (d === 2 ? 1 : d === 3 ? -1 : 0);
        if (this.inb(nx, ny)) {
          const j = ny * w + nx, r = REACT[m * N + mat[j]];
          // v1.11: wet wood. Water touching wood or charred wood (coal) soaks it (its `life`, unused otherwise, counts how wet),
          // and a soaked cell shrugs off a few attempts to light it, drying a little each time.
          if (m === M.WATER && (mat[j] === M.WOOD || mat[j] === M.COAL) && this.life[j] < 200) this.life[j] = 255;
          if (r && R() < r.chance) {
            const mj = mat[j];
            if (r.rb === M.EMBER && (mj === M.WOOD || mj === M.COAL) && this.life[j] > 0) { this.life[j] = Math.max(0, this.life[j] - 36); return; }
            if (r.ra === M.EMBER && (m === M.WOOD || m === M.COAL) && this.life[i] > 0) { this.life[i] = Math.max(0, this.life[i] - 36); return; }
            if (r.ra !== m && !(r.ka && R() < r.ka)) { this.put(i, r.ra); if (m === M.MAGMA && r.ra === M.DIRT) this.chill(i); else if (m === M.EMBER && r.ra === M.COAL) this.douse(i); }
            if (r.rb !== mj && !(r.kb && R() < r.kb)) { this.put(j, r.rb); if (mj === M.MAGMA && r.rb === M.DIRT) this.chill(j); else if (mj === M.EMBER && r.rb === M.COAL) this.douse(j); }
            if (r.blast && this.blasts.length < 24 && R() < r.blast) this.blasts.push(nx, ny);   // gas going off (game.blastsTick)
            return;
          }
        }
      }

      const st = STATE[m];
      if (st === ST.static) {
        // an ember is the one solid that changes by itself: it burns down, then is gone
        if (m === M.EMBER) { if (this.life[i] > 0 && --this.life[i] === 0) this.put(i, M.EMPTY); else this.wakeAt(x, y); }
        return;
      }

      // Countdown materials (steam, fire, magma). 255 means permanent (pools the cave starts with).
      if (LIFE1[m] && this.life[i] !== 255) {
        if (st === ST.liquid ? R() < 0.5 : true) {
          if (this.life[i] > 0) this.life[i]--;
          if (this.life[i] === 0) {
            if (st === ST.gas) this.put(i, R() < materials[m].condense ? M.WATER : M.EMPTY);
            else if (COOL[m]) { this.put(i, COOL[m]); if (mat[i - w] !== M.DIRT && this.cooled.length < 4000) this.cooled.push(i); if (m === M.MAGMA) this.chill(i); }   // cooled magma is checked for crumbs (settle)
            else this.put(i, M.EMPTY);
            return;
          }
        }
        this.wakeAt(x, y);
      }

      if (MOVE[m] < 1 && R() > MOVE[m]) {
        // a slow material skipped this step; stay awake only if it could still move
        if (y + 1 < this.h && (this.canEnter(m, mat[i + w], 1) || (x > 0 && this.canEnter(m, mat[i + w - 1], 1)) || (x + 1 < w && this.canEnter(m, mat[i + w + 1], 1)) ||
            (st === ST.liquid && ((x > 0 && mat[i - 1] === M.EMPTY) || (x + 1 < w && mat[i + 1] === M.EMPTY))))) this.wakeAt(x, y);
        return;
      }

      if (st === ST.powder) {
        if (y + 1 < this.h && this.canEnter(m, mat[i + w], 1)) { this.swap(i, i + w); return; }
        if (R() < SLIDE[m] && y + 1 < this.h) {
          const d = R() < 0.5 ? 1 : -1;
          for (let dx = d, q = 0; q < 2; q++, dx = -dx) {   // v1.04: no array made per cell
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            if (this.canEnter(m, mat[i + w + dx], 1) && mat[i + dx] === M.EMPTY) { this.swap(i, i + w + dx); return; }
          }
        }
        return;
      }

      if (st === ST.liquid) {
        if (y + 1 < this.h && this.canEnter(m, mat[i + w], 1)) { this.swap(i, i + w); return; }
        const d = R() < 0.5 ? 1 : -1;
        if (y + 1 < this.h) {
          for (let dx = d, q = 0; q < 2; q++, dx = -dx) {   // v1.04: no array made per cell
            const nx = x + dx;
            if (nx >= 0 && nx < w && this.canEnter(m, mat[i + w + dx], 1)) { this.swap(i, i + w + dx); return; }
          }
        }
        // Spread sideways only towards somewhere lower (a drop within reach), so
        // pools level out and then rest instead of jittering for ever.
        for (let dx = d, q = 0; q < 2; q++, dx = -dx) {   // v1.04: no array made per cell
          let target = 0;
          for (let k = 1; k <= FLOW[m] * 3; k++) {
            const nx = x + dx * k;
            if (nx < 0 || nx >= w) break;
            const t = mat[i + dx * k];
            if (t !== M.EMPTY && !(STATE[t] === ST.gas || STATE[t] === ST.fire)) break;
            if (y + 1 < this.h && this.canEnter(m, mat[i + dx * k + w], 1)) { target = k; break; }
          }
          if (target) { this.swap(i, i + dx * Math.min(target, FLOW[m])); return; }
        }
        return;
      }

      if (st === ST.gas) {
        // Marsh gas keeps for ever only while it is shut in. Once it has room to move it starts to thin
        // out (a few seconds), so a breached pocket empties and its chunks can go back to sleep.
        if (this.life[i] === 255 && (mat[i - 1] === M.EMPTY || mat[i + 1] === M.EMPTY || (y > 0 && mat[i - w] === M.EMPTY))) { this.life[i] = 170 + ((R() * 80) | 0); this.wakeAt(x, y); }
        if (R() < 0.75 && y > 0) {
          const dx = R() < 0.5 ? 0 : (R() < 0.5 ? 1 : -1);
          const nx = x + dx;
          if (nx >= 0 && nx < w && this.canEnter(m, mat[i - w + dx], -1)) { this.swap(i, i - w + dx); return; }
        }
        const dx = R() < 0.5 ? 1 : -1, nx = x + dx;
        if (nx >= 0 && nx < w && mat[i + dx] === M.EMPTY) this.swap(i, i + dx);
        return;
      }

      if (st === ST.fire) {
        if (R() < 0.25 && y > 0) {
          const dx = R() < 0.5 ? 0 : (R() < 0.5 ? 1 : -1), nx = x + dx;
          if (nx >= 0 && nx < w && mat[i - w + dx] === M.EMPTY) this.swap(i, i - w + dx);
        }
      }
    }

    // ----- tools used by spells -----
    // Remove everything breakable inside a circle. Returns cells removed.
    // opts.fire: chance to leave fire on the rim; opts.boil: chance water turns to steam.
    explode(cx, cy, r, opts = {}) {
      let removed = 0;
      const r2 = r * r, R = this.rand, ring = r + 2.5;
      for (let y = Math.floor(cy - ring); y <= cy + ring; y++) {
        for (let x = Math.floor(cx - ring); x <= cx + ring; x++) {
          if (!this.inb(x, y)) continue;
          const dx = x - cx, dy = y - cy, d2 = dx * dx + dy * dy;
          const i = y * this.w + x, m = this.mat[i];
          if (d2 <= r2) {
            if (m === M.ROCK && opts.melt && d2 <= r2 * 0.6 && x >= 8 && y >= 8 && x < this.w - 8 && y < this.h - 8) { this.put(i, M.MAGMA); removed++; continue; }
            if (m === M.EMPTY || HARD[m] || m === M.MAGMA) continue;   // magma cannot be blasted away, only cooled
            if (m === M.WATER) { if (R() < (opts.boil || 0)) this.put(i, M.STEAM); continue; }
            if (STATE[m] === ST.liquid || STATE[m] === ST.gas) continue;   // a blast does not remove oil, acid or gas: the fire it leaves deals with them
            const edge = d2 > (r - 2) * (r - 2);
            if (m === M.CRYSTAL) this.broken.push(x, y);
            this.put(i, edge && opts.fire && R() < opts.fire ? M.FIRE : M.EMPTY);
            removed++;
          } else if (d2 <= ring * ring && opts.fire) {
            if (m === M.EMPTY && R() < opts.fire * 0.35) this.put(i, M.FIRE);
            else if (m === M.MOSS && R() < opts.fire) this.put(i, M.FIRE);
          }
        }
      }
      if (removed) this.cleanup(cx - ring - 2, cy - ring - 2, cx + ring + 2, cy + ring + 2);
      return removed;
    }

    // No crumbs: after terrain breaks, any loose piece of dirt or lichen smaller
    // than MIN_PIECE cells, and any single cell sticking out with at most one
    // neighbour, crumbles into loose earth and falls. Rock is never changed.
    cleanup(x0, y0, x1, y1, into = M.EARTH, rock = false) {
      const { w, h, mat } = this, MIN = World.MIN_PIECE;
      x0 = Math.max(1, Math.floor(x0)); y0 = Math.max(1, Math.floor(y0));
      x1 = Math.min(w - 2, Math.ceil(x1)); y1 = Math.min(h - 2, Math.ceil(y1));
      // v0.76, a rule for every material: anything solid that can be broken (all but rock) crumbles when it is left
      // as a loose bit, so nothing small and hard to see is ever left hanging in the way
      const breakable = m => SOLID[m] === 1 && STATE[m] === ST.static && (rock || !HARD[m]);   // rock only while the cave is made: nothing in play can break it
      if (!this.seenAt) this.seenAt = new Uint16Array(mat.length);
      if (++this.seenStamp >= 65535 || !this.seenStamp) { this.seenAt.fill(0); this.seenStamp = 1; }
      const seenAt = this.seenAt, st = this.seenStamp;
      const crumb = k => { if (this.mat[k] === M.CRYSTAL && this.broken.length < 400) this.broken.push(k % w, (k / w) | 0); this.put(k, into === M.EARTH && this.rand() > 0.35 ? M.EMPTY : into); };   // mostly dust; a third falls as loose earth; crystal gives its shards
      // first, single cells sticking out with at most one solid neighbour
      for (let pass = 0; pass < 2; pass++) {
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          const i = y * w + x;
          if (!breakable(mat[i])) continue;
          const n = SOLID[mat[i - 1]] + SOLID[mat[i + 1]] + SOLID[mat[i - w]] + SOLID[mat[i + w]];
          if (n <= 1) crumb(i);
        }
      }
      // then whole pieces smaller than MIN. A fill stops at MIN cells, so the rest of a big
      // piece is met again from another side: touching dirt already counted means "part of
      // something bigger", not a small piece.
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const i = y * w + x;
        if (!breakable(mat[i]) || seenAt[i] === st) continue;
        const piece = [i], q = [i];
        seenAt[i] = st;
        let joined = false;
        while (q.length && piece.length < MIN && !joined) {
          const j = q.pop();
          for (const k of [j - 1, j + 1, j - w, j + w]) {
            if (!breakable(mat[k])) continue;
            if (seenAt[k] !== st) { seenAt[k] = st; piece.push(k); q.push(k); }
            else if (!piece.includes(k)) { joined = true; break; }
          }
        }
        if (piece.length < MIN && !q.length && !joined) for (const k of piece) crumb(k);
      }
    }

    // Dirt that formed where magma cooled is checked for crumbs, a few chunks at a time.
    settle() {
      if (!this.cooled.length) return;
      const cs = this.cs, done = new Set(), later = [];
      for (const i of this.cooled) {
        const cx = ((i % this.w) / cs) | 0, cy = ((i / this.w) / cs) | 0, k = cy * this.cw + cx;
        if (done.has(k)) continue;
        if (done.size >= 6) { later.push(i); continue; }   // the rest wait for the next call
        done.add(k);
        this.cleanup(cx * cs - 6, cy * cs - 6, (cx + 1) * cs + 6, (cy + 1) * cs + 6);
      }
      this.cooled = later;
    }

    // The Crucible: rock within r of (cx, cy) melts into (cooling) magma.
    meltRock(cx, cy, r) {
      let n = 0;
      for (let y = Math.floor(cy - r); y <= cy + r; y++) for (let x = Math.floor(cx - r); x <= cx + r; x++) {
        if (x < 8 || y < 8 || x >= this.w - 8 || y >= this.h - 8) continue; // never the world's frame
        if ((x - cx) * (x - cx) + (y - cy) * (y - cy) > r * r) continue;
        const i = y * this.w + x;
        if (this.mat[i] === M.ROCK) { this.put(i, M.MAGMA); n++; }
      }
      return n;
    }

    // Electrify the body of water touching (x,y). Returns cells charged.
    electrify(x, y, amount, maxCells) {
      const w = this.w, seen = new Set(), queue = [];
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const nx = x + dx, ny = y + dy;
        if (this.inb(nx, ny) && CONDUCT[this.mat[ny * w + nx]]) { const j = ny * w + nx; if (!seen.has(j)) { seen.add(j); queue.push(j); } }
      }
      let n = 0;
      while (queue.length && n < maxCells) {
        const i = queue.shift(); n++;
        if (this.charge[i] < amount) this.charge[i] = amount;
        const cx = i % w, cy = (i / w) | 0;
        this.wakeAt(cx, cy);
        for (const j of [i - 1, i + 1, i - w, i + w]) {
          if (j < 0 || j >= this.mat.length || seen.has(j)) continue;
          if (Math.abs((j % w) - cx) > 1) continue;
          if (CONDUCT[this.mat[j]]) { seen.add(j); queue.push(j); }
        }
      }
      return n;
    }

    // Walk from (x,y) along (dx,dy) (unit vector) until a solid cell or max.
    // Returns { x, y, hit, dist, lx, ly } where l is the last open point.
    ray(x, y, dx, dy, max, stop) {
      let lx = x, ly = y;
      for (let d = 0; d <= max; d += 0.5) {
        const px = x + dx * d, py = y + dy * d, ix = Math.floor(px), iy = Math.floor(py);
        const m = this.get(ix, iy);
        if (stop ? stop(m, ix, iy) : SOLID[m]) return { x: px, y: py, ix, iy, hit: true, dist: d, lx, ly };
        lx = px; ly = py;
      }
      return { x: lx, y: ly, ix: Math.floor(lx), iy: Math.floor(ly), hit: false, dist: max, lx, ly };
    }

    // Count materials inside a box (for actors). Returns counts per material.
    sample(x0, y0, x1, y1, out) {
      out.fill(0);
      let charged = 0;
      for (let y = Math.max(0, Math.floor(y0)); y < Math.min(this.h, Math.ceil(y1)); y++) {
        for (let x = Math.max(0, Math.floor(x0)); x < Math.min(this.w, Math.ceil(x1)); x++) {
          const i = y * this.w + x;
          out[this.mat[i]]++;
          if (this.charge[i]) charged++;
        }
      }
      return charged;
    }

    // ----- saving: only the chunks that changed since the cave was generated -----
    // Each chunk's materials and life values are run-length encoded (value, run length
    // up to 255) and stored as base64 text.
    // ----- co-op: giving another device exactly this cave -----
    // One number per chunk that changes if any cell in it differs.
    chunkHashes() {
      const { cw, ch, cs, w } = this, out = new Uint32Array(cw * ch), A = [this.mat, this.shade, this.life, this.charge];
      for (let k = 0; k < out.length; k++) {
        const x0 = (k % cw) * cs, y0 = ((k / cw) | 0) * cs; let h = 2166136261;
        for (const a of A) for (let y = 0; y < cs; y++) { let i = (y0 + y) * w + x0; for (let x = 0; x < cs; x++) h = Math.imul(h ^ a[i++], 16777619); }
        out[k] = h >>> 0;
      }
      return out;
    }
    // one chunk's cells (material, texture, life, charge) as text
    packChunk(k) {
      const { cw, cs, w } = this, x0 = (k % cw) * cs, y0 = ((k / cw) | 0) * cs; let s = '';
      for (const a of [this.mat, this.shade, this.life, this.charge]) for (let y = 0; y < cs; y++) s += String.fromCharCode.apply(null, a.subarray((y0 + y) * w + x0, (y0 + y) * w + x0 + cs));
      return btoa(s);
    }
    unpackChunk(k, text) {
      const { cw, cs, w } = this, x0 = (k % cw) * cs, y0 = ((k / cw) | 0) * cs, s = atob(text);
      if (s.length !== cs * cs * 4) return false;
      let n = 0;
      for (const a of [this.mat, this.shade, this.life, this.charge]) for (let y = 0; y < cs; y++) { let i = (y0 + y) * w + x0; for (let x = 0; x < cs; x++) a[i++] = s.charCodeAt(n++); }
      this.dirty[k] = 1; this.rev[k]++; if (this.stale) this.stale[k] = 1;
      return true;
    }
    // everything about the cave that is not a cell: where things are, and which chunks are awake or changed
    meta() {
      const b64 = a => { let s = ''; for (let i = 0; i < a.length; i += 4096) s += String.fromCharCode.apply(null, a.subarray(i, i + 4096)); return btoa(s); };
      return { spawn: this.spawn, caches: this.caches, dummySpots: this.dummySpots, hub: this.hub, lair: this.lair, nodes: this.nodes, edges: this.edges, enemyHomes: this.enemyHomes, lodestones: this.lodestones,
        broken: this.broken, cooled: this.cooled, blasts: this.blasts, bw: this.bw, lift: this.lift, act: this.act, deep: this.deep, biomeMap: b64(this.biomeMap), awake: b64(this.awake), changed: b64(this.changed) };
    }
    adopt(m) {
      const put = (a, text) => { const s = atob(text); if (s.length === a.length) for (let i = 0; i < a.length; i++) a[i] = s.charCodeAt(i); };
      for (const k of ['spawn', 'caches', 'dummySpots', 'hub', 'lair', 'nodes', 'edges', 'enemyHomes', 'lodestones', 'broken', 'cooled']) this[k] = m[k];
      this.blasts = Array.isArray(m.blasts) ? m.blasts.filter(Number.isFinite).slice(0, 48) : [];   // v1.02: gas blasts waiting to go off
      this.lift = m.lift | 0;
      put(this.biomeMap, m.biomeMap); put(this.awake, m.awake); put(this.changed, m.changed);
    }
    // both devices call this at the same moment, so the cave's clock and dice agree from here on
    syncStart(seed) { this.tick = 0; this.stamp.fill(0); this.rand = makeRng(seed); this.dirty.fill(1); }

    saveChunks() {
      // v1.05: each chunk's saved text is kept and made again only if the chunk has changed since the last save (late in a
      // cave every save re-encoded hundreds of chunks: 8 to 50 ms, a visible hitch every 20 s)
      const out = {}, cs = this.cs, kept = this._enc || (this._enc = new Map()), stale = this.stale || (this.stale = new Uint8Array(this.changed.length).fill(1));
      const enc = bytes => {
        const runs = [];
        for (let i = 0; i < bytes.length;) { let n = 1; while (i + n < bytes.length && bytes[i + n] === bytes[i] && n < 255) n++; runs.push(bytes[i], n); i += n; }
        let s = ''; for (const b of runs) s += String.fromCharCode(b);
        return btoa(s);
      };
      for (let k = 0; k < this.changed.length; k++) {
        if (!this.changed[k]) continue;
        if (!stale[k] && kept.has(k)) { out[k] = kept.get(k); continue; }
        const cx = k % this.cw, cy = (k / this.cw) | 0, m = new Uint8Array(cs * cs), l = new Uint8Array(cs * cs);
        for (let y = 0; y < cs; y++) for (let x = 0; x < cs; x++) { const i = (cy * cs + y) * this.w + cx * cs + x; m[y * cs + x] = this.mat[i]; l[y * cs + x] = this.life[i]; }
        out[k] = enc(m) + '|' + enc(l); kept.set(k, out[k]); stale[k] = 0;
      }
      return out;
    }
    loadChunks(saved) {
      const cs = this.cs;
      const dec = str => { const s = atob(str), out = []; for (let i = 0; i < s.length; i += 2) for (let n = 0; n < s.charCodeAt(i + 1); n++) out.push(s.charCodeAt(i)); return out; };
      for (const k in saved) {
        const [ms, ls] = saved[k].split('|'), m = dec(ms), l = dec(ls), cx = k % this.cw, cy = (k / this.cw) | 0;
        if (m.length !== cs * cs) continue;
        for (let y = 0; y < cs; y++) for (let x = 0; x < cs; x++) {
          const i = (cy * cs + y) * this.w + cx * cs + x, v = m[y * cs + x];
          if (v >= N) continue;
          this.mat[i] = v; this.life[i] = l[y * cs + x] || 0; this.charge[i] = 0;
        }
        this.changed[k] = 1; this.awake[k] = 3; this.dirty[k] = 1; this.rev[k]++; if (this.stale) this.stale[k] = 1;
      }
    }

    // Chunks changed since the last call (for sending to another player later).
    takeDirty() {
      const list = [];
      for (let k = 0; k < this.dirty.length; k++) if (this.dirty[k]) { list.push(k); this.dirty[k] = 0; }
      return list;
    }

    // ----- the map -----
    // A web of caves spreading in every direction from a hub: chambers joined
    // by winding tunnels (every chamber reachable, plus extra links for loops
    // and forks), unbreakable rock masses that shape the routes, three regions
    // with their own pools, dirt plugs to dig through, Lodestones, and homes
    // for the crawlers. Everything comes from the seed.
    generate() {
      const { w, h } = this, mat = this.mat, s = this.seed % 997, C = KData.cave;
      const R = makeRng(this.seed ^ 0x9e3779b9);
      const BIOMES = this.biomes;
      // v2.0: the layout (chambers, tunnels, regions, the lair) is either the old cave round a hub or the deep world;
      // everything after it (pools, features, caches, set pieces, creatures' homes, Lodestones) is shared
      const { hub, nodes, edges, lairNode } = this.deep ? this.layoutDeep(R, s) : this.layoutCave(R, s);
      const bw = this.bw;

      // 9. pools in chambers (water in the Drowned Galleries, magma in the Ember Veins)
      for (const n of nodes) {
        const B = BIOMES[n.biome];
        if (n.lair || n.arrival || !B.pool || R() < 0.25) continue;
        // poolFrom: where the surface sits, from the chamber's top (0) to its bottom (1)
        const pm = M[B.pool];
        // dig a basin into the floor, below where the tunnels join, so the pool holds
        const bx = n.x, by = n.y + n.ry * 0.85, brx = n.rx * 0.75, bry = n.ry * (pm === M.WATER ? 0.55 : 0.35);
        for (let y = Math.floor(by - bry); y <= by + bry; y++) for (let x = Math.floor(bx - brx); x <= bx + brx; x++) {
          if (x < 8 || y < 8 || x >= w - 8 || y >= h - 8) continue;
          const ex = (x - bx) / brx, ey = (y - by) / bry;
          if (ex * ex + ey * ey + (noise(x, y, 6, s + 9) - 0.5) * 0.3 < 1 && mat[y * w + x] !== M.ROCK) mat[y * w + x] = M.EMPTY;
        }
        for (let y = Math.floor(n.y + n.ry * (2 * B.poolFrom - 1)); y <= n.y + n.ry * 1.6; y++)
          for (let x = Math.floor(n.x - n.rx * 1.4); x <= n.x + n.rx * 1.4; x++) {
            if (x < 2 || y < 2 || x >= w - 2 || y >= h - 2) continue;
            const ex = (x - n.x) / n.rx, ey = (y - n.y) / n.ry;
            const bex = (x - bx) / brx, bey = (y - by) / bry;
            if ((ex * ex + ey * ey < 1.05 || bex * bex + bey * bey < 1.1) && mat[y * w + x] === M.EMPTY) { mat[y * w + x] = pm; this.life[y * w + x] = 255; }
          }
        n.pooled = true;
        // drain the pool down to its lowest opening, so it starts at rest instead of leaking for a minute
        const x0 = Math.max(2, Math.floor(n.x - n.rx * 1.5)), x1 = Math.min(w - 3, Math.ceil(n.x + n.rx * 1.5));
        const y0 = Math.max(2, Math.floor(n.y - n.ry * 1.5)), y1 = Math.min(h - 3, Math.ceil(n.y + n.ry * 1.6));
        for (let pass = 0, changed = true; changed && pass < 400; pass++) {
          changed = false;
          for (let y = y1; y >= y0; y--) for (let x = x0; x <= x1; x++) {
            const i = y * w + x;
            if (mat[i] !== pm) continue;
            if (mat[i + w] === M.EMPTY || mat[i - 1] === M.EMPTY || mat[i + 1] === M.EMPTY) { mat[i] = M.EMPTY; this.life[i] = 0; changed = true; }
          }
        }
      }

      // 10. lichen on floors and hanging from ceilings; mud patches in wet regions
      for (let y = 6; y < h - 6; y++) for (let x = 5; x < w - 5; x++) {
        const i = y * w + x;
        if (mat[i] !== M.DIRT) continue;
        const B = BIOMES[this.biomeMap[(y >> 4) * bw + (x >> 4)]];
        if (mat[i - w] === M.EMPTY) {
          if (R() < B.mud) { mat[i] = M.MUD; if (mat[i + w] === M.DIRT) mat[i + w] = M.MUD; }
          else if (R() < B.lichen) { mat[i] = M.MOSS; if (R() < 0.4 && mat[i + w] === M.DIRT) mat[i + w] = M.MOSS; }
        } else if (mat[i + w] === M.EMPTY && R() < B.hang) {
          const len = 1 + ((R() * 4) | 0);
          for (let k = 1; k <= len && mat[i + k * w] === M.EMPTY; k++) mat[i + k * w] = M.MOSS;
        }
      }
      // 10b. crystal veins in chamber walls, and a few deeper in the dirt
      const T = KData.treasure;
      const blob = (cx, cy, r, m, onlyIn) => {
        for (let y = Math.floor(cy - r); y <= cy + r; y++) for (let x = Math.floor(cx - r); x <= cx + r; x++) {
          if (x < 10 || y < 10 || x >= w - 10 || y >= h - 10) continue;
          const dx = x - cx, dy = y - cy;
          if (dx * dx + dy * dy + (noise(x, y, 3, s + 12) - 0.5) * r * 2 > r * r) continue;
          const i = y * w + x;
          if (!onlyIn || onlyIn.includes(mat[i])) mat[i] = m;
        }
      };
      const wallPoint = (n, an, extra) => {
        // walk out from the chamber's centre to its wall, then a little further
        let x = n.x, y = n.y, k = 0;
        while (k++ < 160 && mat[Math.round(y) * w + Math.round(x)] !== M.DIRT && mat[Math.round(y) * w + Math.round(x)] !== M.ROCK) { x += Math.cos(an); y += Math.sin(an); }
        return { x: x + Math.cos(an) * extra, y: y + Math.sin(an) * extra };
      };
      for (const n of nodes) {
        if (n.hub || R() > T.veinChance) continue;
        const pt = wallPoint(n, R() * Math.PI * 2, 2);
        blob(pt.x, pt.y, 3 + R() * 3, M.CRYSTAL, [M.DIRT, M.ROCK, M.MOSS]);
      }
      for (let k = 0; k < T.extraVeins; k++) {
        const x = 40 + R() * (w - 80), y = 40 + R() * (h - 80);
        if (mat[(y | 0) * w + (x | 0)] === M.DIRT) blob(x, y, 2 + R() * 3, M.CRYSTAL, [M.DIRT]);
      }

      for (let i = 0; i < mat.length; i++) this.shade[i] = (R() * 255) | 0;
      this.cleanup(0, 0, w, h, M.EMPTY); // no crumbs in the starting cave

      // 10b. what each region's chambers hold (biome.feat: the chance of each for one chamber): wooden props
      // standing in the chamber, and seams and pockets in the dirt just outside it that are found by digging
      // or set off by a spell: coal, oil, marsh gas, ice, acid.
      const seam = (bx, by, r, into) => {
        for (let yy = Math.floor(by - r); yy <= by + r; yy++) for (let xx = Math.floor(bx - r); xx <= bx + r; xx++) {
          if (xx < 12 || yy < 12 || xx >= w - 12 || yy >= h - 12) continue;
          const dd = Math.hypot(xx - bx, yy - by) + (hash(xx, yy, s + 71) - 0.5) * 3;
          if (dd < r && mat[yy * w + xx] === M.DIRT) mat[yy * w + xx] = into;
        }
      };
      for (const n of nodes) {
        if (n.hub || n.lair || n.arrival) continue;
        const F = this.biomes[n.biome].feat || {};
        const beside = r => { const an = R() * Math.PI * 2; return [n.x + Math.cos(an) * (n.rx + r * 0.7), n.y + Math.sin(an) * (n.ry + r * 0.7)]; };
        if (R() < (F.wood || 0)) {
          // a plank on two posts, or a single prop from floor to roof
          const px = Math.round(n.x + (R() - 0.5) * n.rx), fy = this.floorBelow(px, Math.round(n.y)), own = !this.deep || fy - n.y <= n.ry + 6;   // v1.40 (review): in the deep world, never on a floor found down a tunnel (it once stood in the throne hall's roof doorway)
          if (R() < 0.5) { if (own) for (let yy = fy; yy > fy - 90 && mat[yy * w + px] === M.EMPTY; yy--) for (const dx of [-1, 0, 1]) if (mat[yy * w + px + dx] === M.EMPTY) mat[yy * w + px + dx] = M.WOOD; }
          else {
            const len = 14 + Math.floor(R() * 16), top = fy - 14 - Math.floor(R() * 10);
            if (own) for (let xx = px - len; xx <= px + len; xx++) for (let t = 0; t < 3; t++) if (mat[(top + t) * w + xx] === M.EMPTY) mat[(top + t) * w + xx] = M.WOOD;
            if (own) for (const ex of [px - len + 2, px + len - 2]) for (let yy = top + 3; yy < top + 60 && mat[yy * w + ex] === M.EMPTY; yy++) { mat[yy * w + ex] = M.WOOD; if (mat[yy * w + ex + 1] === M.EMPTY) mat[yy * w + ex + 1] = M.WOOD; }
          }
        }
        if (R() < (F.coal || 0)) { const [bx, by] = beside(6); seam(bx, by, 5 + R() * 4, M.COAL); }
        if (R() < (F.oil || 0)) { const [bx, by] = beside(7); seam(bx, by, 5 + R() * 3, M.OIL); }
        if (R() < (F.gas || 0)) { const bx = n.x + (R() - 0.5) * n.rx, by = n.y - n.ry - 8 - R() * 6; seam(bx, by, 5 + R() * 4, M.GAS); }
        if (R() < (F.ice || 0)) {   // never near magma: ice and magma do not share a cave
          const [bx, by] = beside(9); let hot = false;
          for (let k = 0; k < 160 && !hot; k++) { const an = k * 2.4, rr = 8 + (k % 16) * 6; if (mat[Math.round(by + Math.sin(an) * rr) * w + Math.round(bx + Math.cos(an) * rr)] === M.MAGMA) hot = true; }
          if (!hot) seam(bx, by, 8 + R() * 7, M.ICE);
        }
        if (R() < (F.acid || 0)) { const [bx, by] = beside(7); seam(bx, by, 5 + R() * 3, M.ACID); }
      }
      // Pockets of oil, gas and acid are sealed: where one would open into the cave it keeps a skin of dirt,
      // so nothing leaks (or keeps the sand awake) until somebody breaks in.
      const skin = [];
      for (let i = w; i < mat.length - w; i++) { const m = mat[i]; if ((m === M.GAS || m === M.OIL || m === M.ACID) && (mat[i - 1] === M.EMPTY || mat[i + 1] === M.EMPTY || mat[i - w] === M.EMPTY || mat[i + w] === M.EMPTY)) skin.push(i); }
      for (const i of skin) mat[i] = M.DIRT;
      // v0.67: old works in the bigger chambers. A ruined brick wall standing on the floor, with an arched doorway
      // a golem fits through and a broken top, sometimes with a pillar beside it; and wooden truss bridges across
      // wide chambers, always with a gap broken out of them so they never close a way up or down.
      const put = (xx, yy, m) => { if (xx > 12 && yy > 12 && xx < w - 12 && yy < h - 12 && mat[yy * w + xx] === M.EMPTY) mat[yy * w + xx] = m; };
      for (const n of nodes) {
        if (n.hub || n.lair || n.arrival) continue;
        const F = this.biomes[n.biome].feat || {};
        if (n.rx >= 30 && R() < (F.ruin ?? 0.16)) {
          const px = Math.round(n.x + (R() - 0.5) * n.rx * 0.7), fy = this.floorBelow(px, Math.round(n.y));
          if (fy - n.y < n.ry + 6) {
            const half = 10 + Math.floor(R() * 9), H = 28 + Math.floor(R() * 12), dw = 6, dh = 20;
            for (let xx = px - half; xx <= px + half; xx++) {
              const cut = H - Math.floor(hash(xx >> 2, 0, s + 91) * 6) - (Math.abs(xx - px) > half - 3 ? Math.floor(R() * 8) : 0);   // a ragged, broken top
              const base = this.floorBelow(xx, fy - H);
              for (let yy = base - 1; yy >= fy - cut; yy--) {
                const dx = xx - px, up = fy - yy;
                const inDoor = Math.abs(dx) <= dw && (up <= dh - dw || dx * dx + (up - (dh - dw)) * (up - (dh - dw)) <= dw * dw);
                if (inDoor || hash(xx >> 1, yy >> 1, s + 92) < 0.04) continue;
                put(xx, yy, M.BRICK);
              }
            }
            if (R() < 0.6) {   // a pillar, with a wider foot and head
              const qx = px + (R() < 0.5 ? -1 : 1) * (half + 10 + Math.floor(R() * 16)), qf = this.floorBelow(qx, Math.round(n.y)), ph = 18 + Math.floor(R() * 22);
              if (qf - n.y < n.ry + 6) for (let yy = qf - 1; yy >= qf - ph; yy--) {
                const wide = yy >= qf - 3 || yy <= qf - ph + 2 ? 4 : 2;
                for (let xx = qx - wide; xx <= qx + wide; xx++) put(xx, yy, M.BRICK);
              }
            }
          }
        }
        if (n.rx >= 40 && R() < (F.bridge ?? 0.22)) {
          const yb = Math.round(n.y + n.ry * 0.1);
          let xl = Math.round(n.x), xr = xl;
          while (xl > n.x - 240 && mat[yb * w + xl] === M.EMPTY) xl--;
          while (xr < n.x + 240 && mat[yb * w + xr] === M.EMPTY) xr++;
          const span = xr - xl, mid = (xl + xr) >> 1;
          if (span >= 50 && span <= 230 && this.floorBelow(mid, yb + 2) - yb > 26) {
            const g0 = xl + Math.round(span * (0.3 + R() * 0.4)), g1 = g0 + 14 + Math.floor(R() * 6);   // the broken gap
            const ok = xx => xx < g0 || xx > g1;
            for (let xx = xl - 1; xx <= xr + 1; xx++) if (ok(xx)) { put(xx, yb, M.WOOD); put(xx, yb + 1, M.WOOD); }
            for (let xx = xl + 2; xx <= xr - 2; xx++) if (ok(xx)) put(xx, yb + 8, M.WOOD);     // the lower chord
            for (let k = xl + 2; k < xr - 2; k += 12) {                                        // a post, and a brace rising to the next post
              for (let t = 2; t <= 8; t++) { if (ok(k)) put(k, yb + t, M.WOOD); const bx = k + 2 * (t - 2); for (const dx of [0, 1, 2]) if (ok(bx + dx) && bx + dx < xr - 2) put(bx + dx, yb + 10 - t, M.WOOD); }   // braces in steps that touch side to side
            }
          }
        }
      }
      for (let i = 0; i < mat.length; i++) if (mat[i] === M.GAS) this.life[i] = 255;   // pocket gas does not fade

      // 10c. relic caches, sealed in by the cave (after the clean-up, so pockets stay)
      const solidAround = (x, y, r, kinds) => {
        for (let yy = y - r; yy <= y + r; yy++) for (let xx = x - r; xx <= x + r; xx++) if (!kinds.includes(this.get(xx, yy))) return false;
        return true;
      };
      const addCache = (x, y, kind, n) => this.caches.push({ id: this.caches.length, x: Math.round(x), y: Math.round(y), kind, level: this.levelAt(x, y) });
      for (const n of nodes) {
        if (n.hub || n.lair || n.arrival || R() > T.cacheChance) continue;
        const B = this.biomes[n.biome];
        const kinds = Object.keys(T.kinds).filter(k => k !== 'pool' || (B.pool && n.pooled));
        shuffle(kinds, R);
        let placed = false;
        for (const kind of kinds) {
          if (placed || R() > T.kinds[kind] * 1.6) continue;
          if (kind === 'pool') {
            // at the bottom of the chamber's basin, under the water or magma
            const y = this.floorBelow(n.x, n.y + n.ry * 0.6);
            if (mat[(y - 2) * w + Math.round(n.x)] === M[B.pool]) { addCache(n.x, y, B.pool === 'MAGMA' ? 'magma' : 'flooded', n); placed = true; }
          } else if (kind === 'high') {
            // an alcove dug into the ceiling
            let y = Math.round(n.y);
            while (y > 12 && !SOLID[mat[y * w + Math.round(n.x)]]) y--;
            if (y > 14 && solidAround(Math.round(n.x), y - 6, 4, [M.DIRT, M.MOSS, M.CRYSTAL])   /* v1.05: not rock: the alcove is not dug through rock, so the cache was sealed in */) {
              for (let yy = y - 9; yy <= y + 1; yy++) for (let xx = Math.round(n.x) - 5; xx <= n.x + 5; xx++) if (mat[yy * w + xx] !== M.ROCK) mat[yy * w + xx] = M.EMPTY;
              for (let xx = Math.round(n.x) - 6; xx <= n.x + 6; xx++) if (!SOLID[mat[(y - 2) * w + xx]]) mat[(y - 2) * w + xx] = M.DIRT; // a shelf to sit on
              addCache(n.x, y - 3, 'high', n); placed = true;
            }
          } else {
            // buried in dirt, or (rarer) encased in rock beside the chamber
            const want = kind === 'rock' ? [M.ROCK] : [M.DIRT, M.MOSS, M.CRYSTAL];
            for (let t = 0; t < 12 && !placed; t++) {
              const an = R() * Math.PI * 2, pt = wallPoint(n, an, kind === 'rock' ? 10 : 9 + R() * 10), x = Math.round(pt.x), y = Math.round(pt.y);
              if (x < 20 || y < 20 || x > w - 20 || y > h - 20 || !solidAround(x, y, 7, want)) continue;
              for (let yy = y - 4; yy <= y + 3; yy++) for (let xx = x - 5; xx <= x + 5; xx++) mat[yy * w + xx] = M.EMPTY;
              addCache(x, y + 4, kind === 'rock' ? 'rock' : 'buried', n); placed = true;
            }
          }
        }
      }
      const nearHub = new Set(nodes.filter(n => !n.hub && !n.lair && n.rx >= 34).sort((a, b) => a.dist - b.dist).slice(0, 3));
      // 10d. set pieces (v0.69): built from rules with random sizes and damage, so no two are alike. One chamber in
      // a few gets one, chosen by what suits its region. A shrine (a stepped brick plinth between pillars under a
      // lintel, often broken, with a relic cache on top), a sunken vault (a brick-lined pit in the floor, flooded,
      // with a cache at the bottom; never where there is magma), or a fallen hall (a toppled pillar, broken stubs of wall and
      // scattered brick across the floor). Nothing here is ever taller than the golem can jump or wider than a
      // spell can break, and no set piece closes a way through.
      const free = (xx, yy) => xx > 12 && yy > 12 && xx < w - 12 && yy < h - 12 && mat[yy * w + xx] === M.EMPTY;
      const brick = (xx, yy) => { if (free(xx, yy)) mat[yy * w + xx] = M.BRICK; };
      const ceilAbove = (xx, yy) => { let y2 = yy; while (y2 > 12 && !SOLID[mat[y2 * w + xx]]) y2--; return y2; };
      for (const n of nodes) {
        if (n.hub || n.lair || n.arrival || n.rx < 34) continue;
        const B = this.biomes[n.biome];
        if (R() > (nearHub.has(n) ? 1 : 0.3)) continue;   // the three chambers nearest the hub always get one: something to find early
        const pick = R(), px = Math.round(n.x + (R() - 0.5) * n.rx * 0.6), fy = this.floorBelow(px, Math.round(n.y));
        if (fy - n.y > n.ry + 6) continue;
        const room = fy - ceilAbove(px, fy - 1);
        let built = false;
        if (B.pool !== 'MAGMA' && pick < 0.3) {
          // the sunken vault
          const hw = 8 + Math.floor(R() * 6), depth = 12 + Math.floor(R() * 10);
          let px2 = px, fy2 = fy, ok = false;
          for (let t = 0; t < 6 && !ok; t++) {   // a few spots on the floor, until one has solid ground under it
            if (t) { px2 = Math.round(n.x + (R() - 0.5) * n.rx * 1.2); fy2 = this.floorBelow(px2, Math.round(n.y)); if (fy2 - n.y > n.ry + 6) continue; }
            ok = true;
            for (let yy = fy2; yy <= fy2 + depth + 6 && ok; yy += 2) for (let xx = px2 - hw - 3; xx <= px2 + hw + 3 && ok; xx += 2) { const q = mat[yy * w + xx]; if (q === M.ROCK || (yy > fy2 + 4 && (q === M.EMPTY || q === M.WATER)) || yy > h - 20) ok = false; }   // only into solid ground below its mouth, never a ledge
          }
          if (ok) {
            for (let yy = fy2; yy <= fy2 + depth + 2; yy++) for (let xx = px2 - hw - 2; xx <= px2 + hw + 2; xx++) {
              const inside = Math.abs(xx - px2) <= hw && yy <= fy2 + depth;
              mat[yy * w + xx] = inside ? (yy >= fy2 + 2 ? M.WATER : M.EMPTY) : (hash(xx >> 1, yy >> 1, s + 95) < 0.06 ? M.DIRT : M.BRICK);
            }
            // a low parapet round its mouth, broken in places
            for (const side of [-1, 1]) for (let k = 0; k < 3; k++) { const xx = px2 + side * (hw + k), up = 2 + Math.floor(hash(xx, 1, s + 97) * 4); for (let yy = fy2 - 1; yy >= fy2 - up; yy--) { const q = mat[yy * w + xx]; if (q === M.EMPTY || q === M.WATER) mat[yy * w + xx] = M.BRICK; } }
            addCache(px2, fy2 + depth + 1, 'vault', n); built = true;
          }
        }
        if (!built && pick < 0.65 && room > 46) {
          // the shrine
          const half = 11 + Math.floor(R() * 7), steps = 2 + Math.floor(R() * 2), stepH = 2 + Math.floor(R() * 2), top = fy - steps * stepH;
          for (let s2 = 0; s2 < steps; s2++) {
            const hw = half - s2 * 3, y0 = fy - (s2 + 1) * stepH;
            for (let xx = px - hw; xx <= px + hw; xx++) { const base = s2 === 0 ? this.floorBelow(xx, y0) : y0 + stepH; for (let yy = y0; yy < base; yy++) brick(xx, yy); }
          }
          const ph = 22 + Math.floor(R() * 8), broken = R();
          for (const side of [-1, 1]) {
            const qx = px + side * (half - 4), short = broken < 0.4 && side > 0 ? Math.floor(ph * (0.3 + R() * 0.4)) : ph;
            const qb = this.floorBelow(qx, top - 1);
            for (let yy = qb - 1; yy >= qb - short; yy--) for (let dx = -2; dx <= 2; dx++) if (Math.abs(dx) < 2 || yy > qb - 3 || yy < qb - ph + 2) brick(qx + dx, yy);
          }
          if (broken >= 0.4) { const ly = top - ph - 1, gap = broken < 0.7 ? px + Math.floor((R() - 0.5) * half) : 1e9; for (let xx = px - half + 1; xx <= px + half - 1; xx++) if (Math.abs(xx - gap) > 3) for (let t = 0; t < 3; t++) brick(xx, ly - t); }
          addCache(px, top, 'shrine', n); built = true;
        }
        if (!built && room > 30) {
          // the fallen hall
          const len = 16 + Math.floor(R() * 14), lx = px - (len >> 1), ly = this.floorBelow(lx + (len >> 1), fy - 4);
          for (let xx = lx; xx <= lx + len; xx++) { const b2 = this.floorBelow(xx, ly - 6), tall = xx - lx < 3 ? 6 : 4; for (let yy = b2 - 1; yy >= b2 - tall; yy--) brick(xx, yy); }   // a pillar lying along the ground, its head a little higher
          for (let k = 0; k < 2 + Math.floor(R() * 3); k++) {
            const sx = px + Math.round((R() - 0.5) * n.rx * 1.2), sb = this.floorBelow(sx, Math.round(n.y)), sw = 3 + Math.floor(R() * 4), sh = 3 + Math.floor(R() * 5);
            if (sb - n.y > n.ry + 6) continue;
            for (let xx = sx; xx < sx + sw; xx++) { const b2 = this.floorBelow(xx, sb - sh); for (let yy = b2 - 1; yy >= sb - sh + Math.floor(hash(xx, 0, s + 96) * 3); yy--) brick(xx, yy); }
          }
          for (let k = 0; k < 20; k++) { const rx2 = px + Math.round((R() - 0.5) * n.rx * 1.4), rb = this.floorBelow(rx2, Math.round(n.y)); if (rb - n.y < n.ry + 6) { brick(rx2, rb - 1); if (R() < 0.4) brick(rx2 + 1, rb - 1); } }
        }
      }

      // 10e. old works (v0.71), also built from rules with random sizes. Never in flooded regions.
      // An old mine: a straight gallery dug from a chamber wall into the dirt, timbered (a real wooden beam in
      // the roof every 16 cells; the posts under it are drawn behind, in `decor`, so they never block the way),
      // sleepers in the floor, lanterns hanging from the beams, a coal seam where the digging stopped, and a
      // cache at the end. A cold forge: a brick floor, a furnace with an open side and a broken chimney, a
      // cache inside behind its coal (burn or blast the coal to reach it), and a brick bin heaped with coal.
      this.decor = [];
      if (this._hallDecor) { this.decor.push(...this._hallDecor); delete this._hallDecor; }   // v1.39: the throne hall's pillars, banners and throne
      const diggable = q => q === M.DIRT || q === M.MOSS || q === M.EARTH || q === M.COAL || q === M.CRYSTAL || q === M.MUD;
      for (const n of nodes) {
        if (n.hub || n.lair || n.arrival || n.rx < 30) continue;
        const B = this.biomes[n.biome], wet = B.pool === 'WATER';
        const roll = R();
        if (wet && roll >= 0.13) continue;   // wet regions: flooded mines only, never a forge
        // never beside magma: it would pour into a gallery or a furnace once the cave moves
        let hot = false;
        for (let yy = Math.round(n.y - n.ry - 10); yy <= n.y + n.ry + 30 && !hot; yy += 3) for (let xx = Math.round(n.x - n.rx - 30); xx <= n.x + n.rx + 30; xx += 3) if (xx > 0 && yy > 0 && xx < w && yy < h && mat[yy * w + xx] === M.MAGMA) { hot = true; break; }
        if (hot) continue;
        if (roll < 0.13) {
          // the mine
          const dir = R() < 0.5 ? -1 : 1, H = 18, fy0 = this.floorBelow(Math.round(n.x), Math.round(n.y));
          if (fy0 - n.y > n.ry + 6) continue;
          let x = Math.round(n.x), k = 0;
          while (k++ < 260 && !SOLID[mat[(fy0 - 9) * w + x]]) x += dir;
          if (k >= 260) continue;
          const fy = this.floorBelow(x - dir * 3, fy0 - 12), want = 50 + Math.floor(R() * 70);
          if (Math.abs(fy - fy0) > 30) continue;
          let len = 0;
          while (len < want) {
            const xx = x + dir * len; let okc = xx > 24 && xx < w - 24 && fy - H > 24 && fy < h - 24;
            for (let yy = fy - H; yy <= fy && okc; yy++) { const q = mat[yy * w + xx]; if (!(diggable(q) || q === M.EMPTY)) okc = false; }
            for (let k = 1; k <= 6 && okc; k++) for (let yy = fy - H - 2; yy <= fy + 2; yy += 2) { const q = mat[yy * w + xx + dir * k]; if (q === M.MAGMA || q === M.WATER || q === M.ACID || q === M.OIL) { okc = false; break; } }   // stop well short of any liquid
            if (!okc) break; len++;
          }
          // no liquid within 10 cells above, below or beyond the gallery: shorten it until there is none
          const wetNear = L => { for (let t = -3; t < L + 8; t++) { const xx = x + dir * t; for (let yy = fy - H - 10; yy <= fy + 10; yy += 2) { const q = mat[yy * w + xx]; if (q === M.MAGMA || q === M.WATER || q === M.ACID || q === M.OIL) return true; } } return false; };
          while (len >= 36 && wetNear(len)) len -= 6;
          if (len < 36) continue;
          for (let t = -3; t < len; t++) {
            const xx = x + dir * t;
            for (let yy = fy - H; yy < fy; yy++) if (t >= 0 || mat[yy * w + xx] !== M.ROCK) mat[yy * w + xx] = M.EMPTY;
            if (t >= 0) mat[fy * w + xx] = t % 5 === 2 ? M.WOOD : M.DIRT;   // sleepers in the floor
          }
          for (let t = 8; t < len - 6; t += 16) {
            const bx = x + dir * t;
            for (let xx = bx - 4; xx <= bx + 4; xx++) { mat[(fy - H) * w + xx] = M.WOOD; mat[(fy - H + 1) * w + xx] = M.WOOD; }
            this.decor.push({ kind: 'post', x: bx - 4, y0: fy - H + 2, y1: fy - 1, hold: [bx - 4, fy - H + 1] }, { kind: 'post', x: bx + 3, y0: fy - H + 2, y1: fy - 1, hold: [bx + 3, fy - H + 1] });
            if ((t / 16 | 0) % 2 === 0) this.decor.push({ kind: 'lamp', x: bx, y: fy - H + 6, hold: [bx, fy - H + 1] });
          }
          const ex = x + dir * (len - 1);
          for (let yy = fy - H - 4; yy <= fy + 3; yy++) for (let xx = ex - 6; xx <= ex + 6; xx++) { const dd = Math.hypot(xx - ex - dir * 4, (yy - (fy - H / 2)) * 0.7); if (dd < 9 && (mat[yy * w + xx] === M.DIRT || mat[yy * w + xx] === M.MOSS)) mat[yy * w + xx] = M.COAL; }
          if (wet) {
            // flooded: a sill across the mouth keeps the water in; it stands 7 deep, over the cache
            for (let t = 0; t < 3; t++) for (let yy = fy - 8; yy < fy; yy++) mat[yy * w + x + dir * t] = M.DIRT;
            for (let t = 3; t < len; t++) for (let yy = fy - 7; yy < fy; yy++) if (mat[yy * w + x + dir * t] === M.EMPTY) mat[yy * w + x + dir * t] = M.WATER;
          }
          addCache(x + dir * (len - 8), fy, wet ? 'flooded mine' : 'mine', n);
        } else if (roll < 0.3) {
          // the forge (a few spots on the floor, until one is flat, solid and high enough)
          let px = 0, fy = 0, found = false;
          for (let t = 0; t < 4 && !found; t++) {
            px = Math.round(n.x + (R() - 0.5) * n.rx * (t ? 1 : 0.5)); fy = this.floorBelow(px, Math.round(n.y));
            if (fy - n.y > n.ry + 6 || fy - ceilAbove(px, fy - 1) < 36) continue;
            found = true;
          }
          if (!found) continue;
          const half = 22 + Math.floor(R() * 6), side = R() < 0.5 ? -1 : 1;
          let deep = true;   // on the chamber's own floor, not a floating ledge: solid ground under its whole width
          for (let xx = px - half; xx <= px + half && deep; xx += 4) { const b = this.floorBelow(xx, fy - 8); if (Math.abs(b - fy) > 10) deep = false; for (let k = 1; k <= 10 && deep; k += 3) if (!SOLID[mat[(b + k) * w + xx]]) deep = false; }
          for (let yy = fy - 40; yy <= fy + 12 && deep; yy += 3) for (let xx = px - half - 20; xx <= px + half + 20; xx += 3) if (mat[yy * w + xx] === M.MAGMA) { deep = false; break; }   // no magma near the forge
          if (!deep) continue;
          for (let xx = px - half; xx <= px + half; xx++) { const b = this.floorBelow(xx, fy - 12); if (Math.abs(b - fy) < 11) { brick(xx, b - 1); brick(xx, b - 2); } }
          // the furnace: 21 wide, 18 tall, two-brick walls, open on the side facing the middle
          const fx = px + side * (half - 11), fb = this.floorBelow(fx, fy - 14);
          for (let yy = fb - 18; yy < fb; yy++) for (let xx = fx - 10; xx <= fx + 10; xx++) {
            const wall = Math.abs(xx - fx) >= 9 || yy < fb - 16 || (yy < fb - 13 && Math.abs(xx - fx) >= 9 - (fb - 13 - yy));
            const mouth = (xx - fx) * side >= 9 && yy >= fb - 11;
            if (wall && !mouth) brick(xx, yy);
            else if (!wall && yy >= fb - 6) { if (free(xx, yy)) mat[yy * w + xx] = M.COAL; }
          }
          const ch = 8 + Math.floor(R() * 14);
          for (let yy = fb - 19; yy >= fb - 18 - ch; yy--) for (let xx = fx - 2; xx <= fx + 2; xx++) if (hash(xx, yy, s + 98) > 0.05) brick(xx, yy);
          addCache(fx, fb - 1, 'forge', n);
          // the coal bin at the other end
          const cx = px - side * (half - 8), cb = this.floorBelow(cx, fy - 14);
          for (let yy = cb - 9; yy < cb; yy++) for (let xx = cx - 8; xx <= cx + 8; xx++) {
            if (Math.abs(xx - cx) >= 7 || yy >= cb - 1) brick(xx, yy);
            else if (yy >= cb - 7 - Math.round(3 * (1 - Math.abs(xx - cx) / 7))) { if (free(xx, yy)) mat[yy * w + xx] = M.COAL; }
          }
          this.decor.push({ kind: 'lamp', x: cx + side * 11, y: cb - 5, hold: null });
        }
      }

      // Hidden grottos (v0.74): a round pocket behind a chamber wall, lined with crystal, with a cache on its floor.
      // The only sign is a little crystal in the chamber's own wall in front of it; you dig through to find it.
      const solidDirt = q => q === M.DIRT || q === M.MOSS || q === M.EARTH || q === M.COAL || q === M.CRYSTAL;
      for (const n of nodes) {
        if (n.hub || n.lair || n.arrival || R() > 0.05) continue;
        for (let t = 0; t < 6; t++) {
          const an = R() * Math.PI * 2, r = 14 + Math.floor(R() * 5), pt = wallPoint(n, an, r + 6), gx = Math.round(pt.x), gy = Math.round(pt.y);
          if (gx < r + 20 || gy < r + 20 || gx > w - r - 20 || gy > h - r - 20) continue;
          let ok = true;
          for (let yy = gy - r - 4; yy <= gy + r + 4 && ok; yy += 2) for (let xx = gx - r - 4; xx <= gx + r + 4 && ok; xx += 2) if (Math.hypot(xx - gx, yy - gy) <= r + 4 && !solidDirt(mat[yy * w + xx])) ok = false;
          if (!ok) continue;
          for (let yy = gy - r - 3; yy <= gy + r + 3; yy++) for (let xx = gx - r - 3; xx <= gx + r + 3; xx++) {
            const d = Math.hypot(xx - gx, (yy - gy) * 1.15) + (noise(xx, yy, 4, s + 105) - 0.5) * 3;
            const i = yy * w + xx;
            if (d < r && yy < gy + r * 0.55) mat[i] = M.EMPTY;                                         // the pocket, with a flat-ish floor
            else if (d < r + 2.5 && hash(xx >> 1, yy >> 1, s + 106) < 0.4) mat[i] = M.CRYSTAL;         // crystal clusters round its walls
          }
          const fy = this.floorBelow(gx, gy);
          addCache(gx, fy, 'grotto', n);
          const cl = wallPoint(n, an, 1);   // the sign: a few crystals in the chamber's wall, facing in
          for (let yy = Math.round(cl.y) - 2; yy <= Math.round(cl.y) + 2; yy++) for (let xx = Math.round(cl.x) - 2; xx <= Math.round(cl.x) + 2; xx++) if (solidDirt(mat[yy * w + xx]) && hash(xx, yy, s + 107) < 0.5) mat[yy * w + xx] = M.CRYSTAL;
          break;
        }
      }

      // the generated cave starts at rest (pools drained, crumbs removed): nothing needs
      // simulating until something touches it, which wakes its chunk
      this.awake.fill(0);
      this.dirty.fill(1);
      this.explored = new Uint8Array(this.cw * this.ch);

      // 11. where things start
      this.nodes = nodes; this.edges = edges; this.hub = hub;
      const spotIn = (n, tries, head, centreFirst = true) => {
        for (let k = 0; k < tries; k++) {
          const sp = this.standSpot(n.x + (k || !centreFirst ? (R() - 0.5) * n.rx * 1.2 : 0), n.y - n.ry * 0.3, head);
          if (sp && sp.y < n.y + n.ry * 1.5) return sp;
        }
        return null;
      };
      this.spawn = spotIn(hub, 120, 22);
      // fallback: search the hub on a grid for any spot with headroom
      for (let gy = hub.y - hub.ry; !this.spawn && gy <= hub.y + hub.ry; gy += 6)
        for (let gx = hub.x - hub.rx; !this.spawn && gx <= hub.x + hub.rx; gx += 6) this.spawn = this.standSpot(gx, gy, 20);
      if (!this.spawn) this.spawn = { x: hub.x, y: this.floorBelow(hub.x, hub.y) };
      this.dummySpots = [];
      for (let k = 0; k < 40 && this.dummySpots.length < 2; k++) {
        const sp = spotIn(hub, 1, 16, false);
        if (sp && Math.abs(sp.x - this.spawn.x) > 24 && this.dummySpots.every(d => Math.abs(d.x - sp.x) > 20)) this.dummySpots.push(sp);
      }
      // enemies: a few per chamber (more further out), chosen by region and level
      this.enemyHomes = [];
      const EN = KData.enemies;
      for (const n of nodes) {
        if (n.hub || n.lair || n.arrival) continue;
        const level = this.levelAt(n.x, n.y);
        const count = this.deep ? Math.min(4, 1 + Math.floor((n.y - this.bandTop(n.band)) / KData.deep.band * 2.6) + (R() < 0.5 ? 1 : 0)) : Math.min(4, 1 + Math.floor(n.dist / 420) + (R() < 0.5 ? 1 : 0));
        let wardens = 0;
        for (let k = 0; k < count; k++) {
          const pool = Object.keys(EN).filter(id => EN[id].spawn.from <= level && !(id === 'warden' && wardens));
          const total = pool.reduce((t, id) => t + EN[id].spawn.weights[n.biome % 3], 0);
          let r = R() * total, kind = pool[0];
          for (const id of pool) { r -= EN[id].spawn.weights[n.biome % 3]; if (r <= 0) { kind = id; break; } }
          let home = null;
          if (kind === 'moth') {
            // somewhere open in the upper part of the chamber
            for (let t = 0; t < 10 && !home; t++) {
              const x = Math.round(n.x + (R() - 0.5) * n.rx), y = Math.round(n.y - n.ry * (0.1 + R() * 0.4));
              let clear = true;
              for (let yy = y - 8; yy <= y + 8 && clear; yy += 2) for (let xx = x - 8; xx <= x + 8; xx += 2) if (SOLID[this.get(xx, yy)] || this.get(xx, yy) === M.WATER) { clear = false; break; }
              if (clear) home = { x, y };
            }
          } else if (kind === 'spitter') {
            // set into a side wall, facing into the chamber
            const side = R() < 0.5 ? 1 : -1, an = (side > 0 ? 0 : Math.PI) + (R() - 0.5) * 0.6;
            let x = n.x, y = n.y, t = 0;
            while (t++ < 200 && !SOLID[this.get(Math.round(x), Math.round(y))]) { x += Math.cos(an); y += Math.sin(an); }
            if (t < 200 && this.get(Math.round(x), Math.round(y)) !== M.WATER) home = { x: Math.round(x + side * 2), y: Math.round(y + 5), face: -side };
          } else {
            home = spotIn(n, 8, kind === 'warden' ? 18 : 10);
            if (home && this.get(home.x, home.y - 2) !== M.EMPTY) home = null;
          }
          if (!home) continue;
          if (kind === 'warden') wardens++;
          this.enemyHomes.push({ ...home, level, kind, biome: n.biome });
        }
      }
      const far = nodes.filter(n => !n.hub && n.dist > 220);
      for (let i = far.length - 1; i > 0; i--) { const j = (R() * (i + 1)) | 0; [far[i], far[j]] = [far[j], far[i]]; }
      // Lodestones: one in the hub next to where you start, the rest spread through the cave
      this.lodestones = [];
      // v1.05: a Lodestone never stands in or under magma, acid or oil, and always on a floor
      const dry = sp => { for (let yy = sp.y - 20; yy <= sp.y; yy += 2) for (let xx = sp.x - 10; xx <= sp.x + 10; xx += 2) { const q = mat[yy * w + xx]; if (q === M.MAGMA || q === M.ACID || q === M.OIL) return false; } return true; };
      const stoneIn = (n, tries, head) => { for (let k = 0; k < tries; k++) { const sp = spotIn(n, 1, head, k === 0); if (sp && dry(sp)) return sp; } return null; };
      let hubStone = null;
      for (const dx of [-18, 18, -10, 10, -26, 26, 0]) { const sp = this.standSpot(this.spawn.x + dx, this.spawn.y - 4, 16); if (sp && Math.abs(sp.y - this.spawn.y) < 24 && dry(sp)) { hubStone = sp; break; } }
      if (!hubStone) hubStone = { x: this.spawn.x, y: this.floorBelow(this.spawn.x, this.spawn.y - 4) };
      this.lodestones.push({ id: 0, x: hubStone.x, y: hubStone.y, hub: true });
      if (lairNode) {
        // the chamber nearest the lair always gets a Lodestone
        // the nearest chamber to the lair with room for one gets a Lodestone
        const byDist = nodes.filter(n => !n.hub && !n.lair).sort((a, b) => Math.hypot(a.x - lairNode.x, a.y - lairNode.y) - Math.hypot(b.x - lairNode.x, b.y - lairNode.y));
        for (const near of byDist.slice(0, 4)) {
          const sp = stoneIn(near, 30, 16);
          if (sp) { this.lodestones.push({ id: this.lodestones.length, x: sp.x, y: sp.y, nearLair: true }); break; }
        }
      }
      if (this.deep) this.placeDeepStones(nodes, stoneIn, dry);
      else for (const n of far) {
        if (n.lair) continue;
        if (this.lodestones.length >= C.lodestones) break;
        if (this.lodestones.some(l => Math.hypot(l.x - n.x, l.y - n.y) < 260)) continue;
        const sp = stoneIn(n, 12, 16);
        if (sp) this.lodestones.push({ id: this.lodestones.length, x: sp.x, y: sp.y });
      }
      for (const l of this.lodestones) { l.region = this.biomes[this.biomeAt(l.x, l.y - 8)].name; l.level = this.levelAt(l.x, l.y); }
      // The waking hall (v0.73): the hub is what is left of an old hall. Brick paving round where the golem wakes,
      // and behind it (world.decor, drawn only on the back wall, never solid) columns with lanterns and torn
      // banners hanging from the roof. Every hall is laid out from the seed, so no two are the same.
      {
        const Hh = this.hall, sx = (Hh.x0 + Hh.x1) >> 1, sy = Hh.floor, half = (Hh.x1 - Hh.x0) >> 1;
        for (let xx = Hh.x0 + 4; xx <= Hh.x1 - 4; xx++) {
          const b = this.floorBelow(xx, sy - 20);
          if (Math.abs(b - sy) > 3) continue;
          for (let k = 0; k < 2; k++) { const q = mat[(b + k) * w + xx]; if (q === M.DIRT || q === M.MOSS || q === M.EARTH) mat[(b + k) * w + xx] = M.BRICK; }
        }
        const gap = 30 + Math.floor(R() * 8);
        for (let k = -3; k <= 3; k++) {
          if (!k) continue;
          const cx = sx + k * gap, fb = this.floorBelow(cx, sy - 20);
          if (Math.abs(cx - sx) > half - 6 || Math.abs(fb - sy) > 3) continue;
          const top = Math.max(ceilAbove(cx, sy - 20) + 1, fb - 64);
          if (fb - top < 24) continue;
          const broken = R() < 0.35 ? Math.floor((fb - top) * (0.35 + R() * 0.3)) : 0;
          this.decor.push({ kind: 'column', x: cx - 4, w: 9, y0: top + broken, y1: fb - 1, cap: !broken });
          if (!broken && R() < 0.7) this.decor.push({ kind: 'lamp', x: cx, y: fb - 24, hold: null });
          if (Math.abs(k) < 3 && R() < 0.6) {
            const bx = cx + Math.round(gap / 2), roof = ceilAbove(bx, fb - 1);
            if (fb - roof > 40) this.decor.push({ kind: 'banner', x: bx - 3, y0: roof + 1, len: 16 + Math.floor(R() * 12), col: R() < 0.5 ? [120, 46, 52] : [52, 60, 110], seed: Math.floor(R() * 1000) });
          }
        }
      }

      // v1.05: last of all, once every later step has had its say:
      // the lair's lake is sealed all round and underneath with rock (tunnels, seams and set pieces made after the lake could
      // leave gaps under it, and it drained for ever)
      for (const L of this.deep ? this.lairs : this.lair ? [this.lair] : []) {
        const x0 = Math.max(12, Math.floor(L.x - L.rx * 1.2) - 6), x1 = Math.min(w - 13, Math.ceil(L.x + L.rx * 1.2) + 6), y0 = L.surface, y1 = Math.min(h - 13, Math.ceil(L.y + L.ry * 1.75) + 6);
        const seal = [];
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          const i = y * w + x, m = mat[i];
          if (m === M.MAGMA || m === M.ROCK || HARD[m]) continue;
          let near = false;
          for (let dy = -4; dy <= 4 && !near; dy++) for (let dx = -4; dx <= 4; dx++) if (mat[i + dy * w + dx] === M.MAGMA && this.life[i + dy * w + dx] === 255) { near = true; break; }
          if (near) seal.push(i);
        }
        for (const i of seal) { mat[i] = M.ROCK; this.life[i] = 0; }
      }
      // v1.36 (plan step 1, hand-made pieces where tunnels meet): in the deep world, chambers joined to two or more
      // tunnels may hold a piece of the diggers' work: a camp, an ossuary, a flooded stair, a broken lift, and on
      // the way down, a carved marker pointing on. Built from a random stream of their own (nothing else moves),
      // only on open floor in chambers nothing else was built in, never higher than a golem can climb with a spell,
      // and never across a way through. Pictures (bones, picks, arrows, a winch) are `decor` art, drawn on the back
      // wall only; everything that can be stood on or broken is real material.
      if (this.deep) {
        const R4 = makeRng(this.seed ^ 0x4a17c0de), deg = new Map(), art = (name, x, y) => this.decor.push({ kind: 'art', name, x: Math.round(x), y: Math.round(y) });
        for (const e of edges) for (const k of [e.a, e.b]) deg.set(k, (deg.get(k) || 0) + 1);
        const wood = (xx, yy) => { if (free(xx, yy)) mat[yy * w + xx] = M.WOOD; };
        const hang = d => { if (mat[d.hold[1] * w + d.hold[0]] === M.WOOD) this.decor.push(d); };   // a post or lamp only where what it hangs from became wood (review, v1.36)
        // creatures' homes were chosen before the rooms: any a room is built over is dropped afterwards
        const body = hm => { const e = KData.enemies[hm.kind] || KData.enemies.crawler; let c = 0; for (let yy = Math.floor(hm.y - e.h); yy < hm.y; yy++) for (let xx = Math.floor(hm.x - e.w / 2); xx < hm.x + e.w / 2; xx++) if (SOLID[this.get(xx, yy)]) c++; return c; }, homesBefore = this.enemyHomes.map(body);
        const busy = n => { for (let yy = Math.round(n.y - n.ry - 6); yy <= n.y + n.ry + 12; yy += 2) for (let xx = Math.round(n.x - n.rx - 6); xx <= n.x + n.rx + 6; xx += 2) { const q = this.get(xx, yy); if (q === M.BRICK || q === M.WOOD || q === M.SLAB || q === M.MAGMA || q === M.BEDROCK) return true; } return false; };
        // a level footing, as the diggers would have laid: bumps of soft ground above the line are cut away, hollows
        // under it are filled with brick down to the ground (false, and nothing changed, where rock or a drop is in the way)
        const flat = (x, half, fy) => {
          for (let xx = x - half; xx <= x + half; xx++) { const f = this.floorBelow(xx, fy - 10); if (f - fy > 10 || f < fy - 8) return false; for (let yy = fy - 12; yy < fy; yy++) { const q = mat[yy * w + xx]; if (q === M.ROCK || q === M.BEDROCK || q === M.SLAB) return false; } }
          for (let xx = x - half; xx <= x + half; xx++) {
            for (let yy = fy - 12; yy < fy; yy++) { const q = mat[yy * w + xx]; if (SOLID[q] && q !== M.BRICK && q !== M.WOOD) mat[yy * w + xx] = M.EMPTY; }
            let g = fy; while (g < fy + 12 && !SOLID[mat[g * w + xx]]) g++;
            const fill = mat[g * w + xx] === M.ROCK ? M.ROCK : M.BRICK;   // on rock, rock: a strip of brick on rock would be a loose piece and crumble (review, v1.36)
            for (let yy = fy; yy < g; yy++) mat[yy * w + xx] = fill;
          }
          return true;
        };
        this.junctions = [];
        nodes.forEach((n, k) => {
          if ((deg.get(k) || 0) < 2 || n.hub || n.lair || n.arrival || n.rx < 34) return;
          if (this.lodestones.some(l => Math.hypot(l.x - n.x, l.y - n.y) < 120) || busy(n)) return;
          const lair = this.lairs && this.lairs.find(L => L.band === n.band);
          const px = Math.round(n.x + (R4() - 0.5) * n.rx * 0.4), fy = this.floorBelow(px, Math.round(n.y));
          if (fy - n.y > n.ry + 6 || fy > h - 40) return;
          const room = fy - ceilAbove(px, fy - 1), B = this.biomes[n.biome], wet = B.pool === 'WATER';
          // the diggers' marks: on the way down, a stone plaque with an arrow towards the band's arena
          if (n.way === 0 && lair && R4() < 0.7) {
            const dx = lair.x - n.x, dir = Math.abs(dx) > 160 ? (dx > 0 ? 'arrowR' : 'arrowL') : 'arrowD', ax = Math.round(n.x + (R4() < 0.5 ? -1 : 1) * n.rx * 0.45);
            const ay = this.floorBelow(ax, Math.round(n.y)); if (ay - n.y <= n.ry + 6) { art(dir, ax - 4, ay - 16); this.junctions.push({ k, kind: 'marker' }); }
          }
          const stair = () => {
            if (!wet) return false;
            // the flooded stair: brick steps down into a brick-lined basin of still water, a cache on the bottom step
            const steps = 4, sw = 5, depth = steps * 3 + 4, x0 = px - 12;
            let ok = true; for (let yy = fy; yy <= fy + depth + 4 && ok; yy += 2) for (let xx = x0 - 3; xx <= x0 + steps * sw + 12 && ok; xx += 2) { const q = mat[yy * w + xx]; if (q === M.ROCK || q === M.EMPTY || q === M.MAGMA) ok = false; }
            if (!ok || !flat(px, 10, fy)) return false;
            for (let yy = fy; yy <= fy + depth + 2; yy++) for (let xx = x0 - 2; xx <= x0 + steps * sw + 10; xx++) {
              const t = Math.floor((xx - x0) / sw), stepTop = fy + 3 * (t + 1), inside = xx >= x0 && xx <= x0 + steps * sw + 8 && yy <= fy + depth;
              mat[yy * w + xx] = !inside ? M.BRICK : (t < steps && yy >= stepTop) ? M.BRICK : (yy >= fy + 2 ? M.WATER : M.EMPTY);
            }
            addCache(x0 + steps * sw + 4, fy + depth + 1, 'flooded stair', n); this.junctions.push({ k, kind: 'stair' }); return true;
                    };
          const camp = () => {
            if (!(!wet && room > 44 && flat(px, 20, fy))) return false;
            // the diggers' camp: a laid brick floor, a timber roof beam on posts with two lamps hanging from it, two bunks
            // of planks on legs, a brick hearth with its coal gone cold, picks and a skull on the wall
            const top = fy - Math.min(30, room - 8);
            for (let xx = px - 20; xx <= px + 20; xx++) { mat[fy * w + xx] = M.BRICK; mat[(fy + 1) * w + xx] = M.BRICK; }
            for (let xx = px - 20; xx <= px + 20; xx++) for (let yy = top; yy < top + 3; yy++) wood(xx, yy);
            for (const bx of [px - 19, px + 18]) hang({ kind: 'post', x: bx, y0: top + 3, y1: fy - 1, hold: [bx, top + 2] });
            for (const lx of [px - 9, px + 9]) hang({ kind: 'lamp', x: lx, y: top + 8, hold: [lx, top + 2] });
            for (const side of [-1, 1]) { const b0 = px + side * 13 - 5; for (let xx = b0; xx <= b0 + 10; xx++) { wood(xx, fy - 5); wood(xx, fy - 6); } for (const lx of [b0, b0 + 10]) for (let yy = fy - 4; yy < fy; yy++) wood(lx, yy); }
            for (let xx = px - 3; xx <= px + 3; xx++) { brick(xx, fy - 1); if (Math.abs(xx - px) === 3) { brick(xx, fy - 2); brick(xx, fy - 3); } else if (free(xx, fy - 2)) mat[(fy - 2) * w + xx] = M.COAL; }
            art('picks', px - 5, top + 5); art('skull', px + 2, fy - 12);
            addCache(px + 13, fy - 6, 'camp', n); this.junctions.push({ k, kind: 'camp' }); return true;
          };
          const ossuary = () => {
            if (!(room > 34)) return false;
            // the ossuary: a brick face against the chamber's wall, with niches of bones and one with a cache
            const side = R4() < 0.5 ? -1 : 1; let wx = px, t = 0;
            while (t++ < 200 && !SOLID[mat[(fy - 8) * w + wx]]) wx += side;
            if (t >= 200 || Math.abs(wx - n.x) > n.rx + 40) return false;
            for (let yy = fy - 28; yy < fy; yy++) { let d = -6; while (d <= 8 && !SOLID[mat[yy * w + wx + side * d]]) d++; if (d > 8) return false; }   // the wall must run the face's whole height: a tunnel's mouth there would be shut by it
            const face = wx - side, x0 = Math.min(face, face - side * 36), x1 = Math.max(face, face - side * 36);
            if (!flat(Math.round((x0 + x1) / 2), 14, fy)) return false;
            const near = side > 0 ? 0 : 2, open = (xx, yy) => yy >= fy - 13 && Math.floor((xx - x0) / 12) === near && (side > 0 ? xx - x0 <= 10 : xx - x0 >= 25);   // (review, v1.36: every niche was sealed) the lower niche at the chamber end reaches the floor and opens to the chamber
            for (let yy = fy - 26; yy < fy; yy++) for (let xx = x0; xx <= x1; xx++) { const niche = (yy >= fy - 22 && yy <= fy - 17 || yy >= fy - 13 && yy <= fy - 8) && (xx - x0) % 12 >= 1 && (xx - x0) % 12 <= 10; if (!niche && !open(xx, yy)) brick(xx, yy); }
            for (let c = 0; c < 3; c++) for (const yy of [fy - 22, fy - 13]) { const nx = x0 + c * 12 + 1; if (c === near && yy === fy - 13) continue; art(R4() < 0.5 ? 'bones' : 'skull', nx + (R4() < 0.5 ? 0 : 2), yy + 1); }
            addCache(side > 0 ? x0 + 6 : x1 - 6, fy, 'ossuary', n); this.junctions.push({ k, kind: 'ossuary' }); return true;
                    };
          const lift = () => {
            let lo = 0, hi = h; for (let xx = px - 16; xx <= px + 16; xx++) { const c = ceilAbove(xx, fy - 1); lo = Math.max(lo, c); hi = Math.min(hi, c); }   // the roof across its whole width (review, v1.36: one column could be a tunnel going up)
            if (!(fy - lo > 60 && fy - lo < 110 && lo - hi <= 8 && flat(px, 16, fy))) return false;
            // the broken lift: brick columns either side up to the roof, a beam across under the roof with the winch and
            // a lamp, and the cage floor left hanging on its ropes halfway up, a cache on it
            const top = lo, py = fy - Math.min(28, Math.round((fy - lo) * 0.42)), bt = top + 1;
            for (let xx = px - 14; xx <= px + 14; xx++) for (let yy = bt; yy < bt + 3; yy++) wood(xx, yy);
            for (const cx of [px - 16, px + 10]) this.decor.push({ kind: 'column', x: cx, y0: bt, y1: fy - 1, w: 7, cap: true });
            for (let xx = px - 10; xx <= px + 10; xx++) for (let yy = py; yy < py + 3; yy++) wood(xx, yy);
            for (const rx of [px - 9, px + 8]) hang({ kind: 'post', x: rx, y0: bt + 3, y1: py - 1, hold: [rx, bt + 2] });
            art('wheel', px - 4, bt + 4); hang({ kind: 'lamp', x: px + 5, y: bt + 9, hold: [px + 5, bt + 2] });
            addCache(px, py, 'lift', n); this.junctions.push({ k, kind: 'lift' }); return true;
          };
          if (R4() > 0.8) return;
          const order = [stair, camp, ossuary, lift]; shuffle(order, R4);
          for (const f of order) if (f()) return;
        });
        this.enemyHomes = this.enemyHomes.filter((hm, i) => hm.kind === 'spitter' || body(hm) <= homesBefore[i]);
      }
      // v1.37 (plan step 2, keys and locks): the diggers' sealed places, each opened by one power (KData.powers).
      // A vault beside a chamber, walled all round in hardstone (Delver's claws dig it; nothing else breaks it, and Blink
      // stops at it), and a well sunk in a chamber's floor, walled in bedrock and full of magma that never cools away
      // (the Ember heart wades it; without it, water cools only a crust at a time). Each holds a sealed cache: the best
      // grade, three times the shards and always a tome. Three vaults and two wells a band; in the first band two of the
      // vaults lie in its upper half, so a player passes the lock before Deepjaw gives the key. Built only into solid
      // ground away from tunnels, so no barrier ever stands across a way through (world-shape checks it).
      this.barriers = [];
      if (this.deep) {
        const R5 = makeRng(this.seed ^ 0x10c4ed), jset = new Set((this.junctions || []).map(j => j.k)), boxes = [], wellBoxes = [];
        // solid ground for the whole box: small pockets of air are allowed (they are filled), never liquid, built work or
        // fixed stone, and never as much open space as a tunnel crossing it would make (3% of the box)
        const solidBox = (x0, y0, x1, y1) => { let open = 0; const lim = 0.03 * (x1 - x0 + 1) * (y1 - y0 + 1); for (let yy = y0; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) { if (xx < 8 || yy < 8 || xx >= w - 8 || yy >= h - 8) return false; const q = mat[yy * w + xx]; if (FIXED[q] || q === M.BRICK || q === M.WOOD || q === M.WATER || q === M.MAGMA || q === M.ACID || q === M.OIL) return false; if (!SOLID[q] && ++open > lim) return false; } return true; };
        let gap = 60;   // (how far a lock keeps from another)
        const clearOf = (x, y) => !this.lodestones.some(l => Math.hypot(l.x - x, l.y - y) < 170) && !(this.lairs || []).some(L => Math.hypot(L.x - x, (L.y - y) * 1.6) < L.rx + 140) && !boxes.some(B => x > B[0] - gap && x < B[2] + gap && y > B[1] - gap && y < B[3] + gap);
        // v1.46 (plan step 6): the same room in four kinds. Its walls (`wall`) and the face toward the chamber (`door`):
        // hardstone throughout for the claws; dressed stone with a rune door for the crown; bedrock with a crystal pane
        // for the mirror (the room shows through it); bedrock with a wall of living thorn for the graft
        const KINDS = { hardstone: { power: 'claws', wall: M.HARDSTONE, door: M.HARDSTONE, name: 'sealed' }, rune: { power: 'crown', wall: M.SLAB, door: M.RUNE, name: 'rune vault' },
          pane: { power: 'mirror', wall: M.BEDROCK, door: M.PANE, name: 'crystal vault' }, thorn: { power: 'graft', wall: M.BEDROCK, door: M.THORN, name: 'thorn vault' } };
        const vault = (n, small, kind = 'hardstone', off = 0) => {   // (off: start that far along the chamber's floor from its middle)
          const K = KINDS[kind], sx0 = Math.round(n.x + off);
          const fy = this.floorBelow(sx0, Math.round(n.y)); if (fy - n.y > n.ry + 6) return false;
          const IW = small ? (kind === 'hardstone' ? 20 : 16) : 24, IH = small && kind === 'hardstone' ? 14 : 16, S = small ? (kind === 'hardstone' ? 5 : 4) : 6;   // (v1.46: a small door's room still fits a golem, 15 tall)
          for (const side of R5() < 0.5 ? [-1, 1] : [1, -1]) {
            let wx = sx0, t = 0; const my = fy - 8;
            while (t++ < 220 && !SOLID[mat[my * w + wx]]) wx += side;
            if (t >= 220) continue;
            const xa = wx, xb = wx + side * (2 * S + IW), x0 = Math.min(xa, xb), x1 = Math.max(xa, xb), y0 = fy - IH - S, y1 = fy + S - 1;
            if (!clearOf((x0 + x1) / 2, (y0 + y1) / 2) || !solidBox(x0, y0, x1, y1)) continue;
            if (K.door !== K.wall) {   // (v1.52, review: Blink enters a pane only from ground at its own floor, so a pane without it gets a ledge (a rune or thorn door is reached by lifting up to it); and no pool beside a door)
              let ok = 0, wet = false; for (let k = 1; k <= 12; k++) { const x = xa - side * k, q = mat[fy * w + x]; if (SOLID[q] && this.floorBelow(x, fy - 8) >= fy - 2) ok++; }
              for (let yy = fy - IH - 4; yy <= fy; yy++) for (let k = 1; k <= 16; k++) if (STATE[mat[yy * w + xa - side * k]] === ST.liquid) wet = true;
              if (wet) continue;
              if (ok < 12 && K.door === M.PANE) for (let k = 1; k <= 12; k++) { const x = xa - side * k; for (let yy = fy; yy < fy + 3; yy++) if (!SOLID[mat[yy * w + x]] && !FIXED[mat[yy * w + x]]) mat[yy * w + x] = M.ROCK; for (let yy = fy - IH; yy < fy; yy++) if (SOLID[mat[yy * w + x]] && !FIXED[mat[yy * w + x]]) mat[yy * w + x] = M.EMPTY; }   // (a pane with no ground at its floor gets a ledge of stone before it to blink from)
            }
            for (let yy = y0; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) mat[yy * w + xx] = K.wall;
            if (kind === 'hardstone') { for (let yy = y0; yy <= y1; yy++) { let xx = xa - side, k = 0; while (k++ < 14 && SOLID[mat[yy * w + xx]] && !FIXED[mat[yy * w + xx]]) { mat[yy * w + xx] = M.HARDSTONE; xx -= side; } } }   // the seal shows on the chamber's side
            else for (let yy = fy - IH; yy < fy; yy++) { let xx = xa - side, k = 0; while (k++ < 14 && SOLID[mat[yy * w + xx]] && !FIXED[mat[yy * w + xx]]) { mat[yy * w + xx] = M.EMPTY; xx -= side; } }   // (a door: the chamber's wall is cut back to it, so it shows)
            const cells = [];
            if (K.door !== K.wall) for (let yy = fy - IH; yy < fy; yy++) for (let k = 0; k < S; k++) { const i = yy * w + xa + side * k; mat[i] = K.door; cells.push(i); }
            const ix0 = Math.min(xa + side * S, xb - side * S), ix1 = Math.max(xa + side * S, xb - side * S);
            for (let yy = fy - IH; yy < fy; yy++) for (let xx = ix0; xx <= ix1; xx++) mat[yy * w + xx] = M.EMPTY;
            addCache((ix0 + ix1) >> 1, fy, K.name, n); this.caches[this.caches.length - 1].sealed = K.power;
            boxes.push([x0 - 14, y0, x1 + 14, y1]);
            const B = { kind, power: K.power, x: xa, y: fy - IH / 2, band: n.band, cache: this.caches.length - 1 }; if (cells.length) B.cells = cells;
            this.barriers.push(B);
            return true;
          }
          return false;
        };
        const well = (n, small, kind = 'magma') => {   // (v1.46: or a tide well: the same, full of water with a current up it, for the Tide stone)
          const IW = small ? 10 : 12, D = small ? 24 : 30, L = 4;
          for (let t = 0; t < 10; t++) {
            const px = Math.round(n.x + (R5() - 0.5) * n.rx * 1.2), fy = this.floorBelow(px, Math.round(n.y)); if (fy - n.y > n.ry + 6) continue;
            const x0 = px - IW / 2 - L, x1 = px + IW / 2 + L, y1 = fy + D + L;
            if (n.band < 2 && y1 > this.bandTop(n.band + 1) - KData.deep.floor - 30) continue;
            if (!clearOf(px, fy + D / 2) || !solidBox(x0, fy, x1, y1)) continue;
            let level = true; for (let xx = x0 - 3; xx <= x1 + 3; xx++) if (Math.abs(this.floorBelow(xx, fy - 10) - fy) > (small ? 5 : 3)) level = false;
            if (!level) continue;
            let wet = false; for (let yy = fy - 16; yy < fy; yy++) for (let xx = x0 - 3; xx <= x1 + 3; xx++) { const q = mat[yy * w + xx]; if (STATE[q] === ST.liquid) wet = true; }   // (v1.46: never under a pool, which pours in: a tide well under magma boiled away)
            if (wet) continue;
            const fill = kind === 'tide' ? M.WATER : M.MAGMA;
            for (let yy = fy; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) { const inside = xx > x0 + L - 1 && xx < x1 - L + 1 && yy < fy + D; const i = yy * w + xx; if (inside) { mat[i] = yy < fy + 2 ? M.EMPTY : fill; this.life[i] = yy < fy + 2 || fill === M.WATER ? 0 : 255; } else { mat[i] = M.BEDROCK; this.life[i] = 0; } }
            for (let yy = fy - 8; yy < fy; yy++) for (let xx = x0 + L; xx <= x1 - L; xx++) { const q = mat[yy * w + xx]; if (SOLID[q] && !FIXED[q]) mat[yy * w + xx] = M.EMPTY; }   // (v1.46: nothing overhangs its mouth; a lip of dirt caught a golem's head)
            for (const sx of [x0 - 2, x1 - 1]) for (let xx = sx; xx < sx + 4; xx++) for (let yy = fy - 3; yy < fy; yy++) if (!SOLID[mat[yy * w + xx]]) mat[yy * w + xx] = M.BEDROCK;   // a low kerb either side of the mouth, of the lining's stone (v1.38: brick this small crumbled)
            addCache(px, fy + D, kind === 'tide' ? 'tide well' : 'magma well', n); this.caches[this.caches.length - 1].sealed = kind === 'tide' ? 'tide' : 'ember';
            boxes.push([x0, fy, x1, y1]); wellBoxes.push([x0, fy, x1, y1]);
            const B = { kind, power: kind === 'tide' ? 'tide' : 'ember', x: px, y: fy + 4, band: n.band, cache: this.caches.length - 1 };
            if (kind === 'tide') B.box = [x0 + L, fy - 6, x1 - L, fy + D];   // where the current runs
            this.barriers.push(B);
            return true;
          }
          return false;
        };
        for (let b = 0; b < 3; b++) {
          const top = this.bandTop(b), half = top + KData.deep.band / 2, list = nodes.map((n, k) => ({ n, k })).filter(({ n, k }) => n.band === b && !n.hub && !n.lair && !n.arrival && n.rx >= 30 && !jset.has(k));
          shuffle(list, R5);
          let vaults = 0, wells = 0;
          const more = nodes.map((n2, k) => ({ n: n2, k })).filter(({ n: n2, k }) => n2.band === b && !n2.hub && !n2.lair && !n2.arrival && (jset.has(k) || n2.rx < 30) && n2.rx >= 22);   // a second pass: chambers with rooms, and smaller ones
          if (b === 0) for (const { n } of list) if (vaults < 2 && n.y < half && vault(n)) vaults++;
          if (b === 0) for (const { n } of more) if (vaults < 2 && n.y < half && vault(n)) vaults++;
          if (b === 0) for (const { n } of list.concat(more)) if (vaults < 2 && n.y < half && vault(n, true)) vaults++;   // (v1.45: with rooms, then smaller, when the upper half's chambers have no room for one)
          for (const { n } of list) if (vaults < 3 && vault(n)) vaults++;
          if (vaults < 3) for (const { n } of more) if (vaults < 3 && vault(n)) vaults++;
          if (vaults < 3) for (const { n } of list.concat(more)) if (vaults < 3 && vault(n, true)) vaults++;   // and last, a smaller vault
          for (const { n } of list) if (wells < 2 && well(n)) wells++;
          if (wells < 2) for (const { n } of more) if (wells < 2 && well(n)) wells++;
          if (wells < 2) for (const { n } of list.concat(more)) if (wells < 2 && well(n, true)) wells++;   // and last, a smaller well (v1.39: the hall moved the rooms, and two worlds lost their first band's wells)
          // v1.46 (plan step 6): two of each of the other four locks a band (every band holds all six), the same way
          // (in turns, one of each kind a round, so a band short of room is short evenly; then, if any kind still has fewer
          // than two, a last pass that lets a lock stand closer to the others)
          const got = { rune: 0, pane: 0, thorn: 0 }, tryOne = (kind, pool, small) => { for (const { n } of pool) if (vault(n, small, kind)) { got[kind]++; return true; } return false; };
          for (let round = 0; round < 2; round++) for (const kind of ['rune', 'pane', 'thorn']) if (got[kind] <= round) tryOne(kind, list, false) || tryOne(kind, more, false) || tryOne(kind, list.concat(more), true);
          const tryOff = kind => { for (const { n } of list.concat(more)) for (const f of [-0.5, 0.5]) if (vault(n, true, kind, f * n.rx)) { got[kind]++; return true; } return false; };
          for (const kind of ['rune', 'pane', 'thorn']) if (got[kind] < 2) { gap = 24; while (got[kind] < 2 && (tryOne(kind, list.concat(more), true) || tryOff(kind))); gap = 60; }
          { let k = 0; for (const { n } of list) if (k < 2 && well(n, false, 'tide')) k++;
            if (k < 2) for (const { n } of more) if (k < 2 && well(n, false, 'tide')) k++;
            if (k < 2) for (const { n } of list.concat(more)) if (k < 2 && well(n, true, 'tide')) k++;
            if (k < 2) { gap = 24; for (const { n } of list.concat(more)) if (k < 2 && well(n, true, 'tide')) k++; gap = 60; } }
        }
        // a creature's home the stone or magma now covers is dropped (only those: one beside a vault, in the open, stays)
        const inBox = (x, y) => boxes.some(B => x >= B[0] - 4 && x <= B[2] + 4 && y >= B[1] - 4 && y <= B[3] + 4), covered = (x, y) => { const q = this.get(Math.round(x), Math.round(y) - 3); return q === M.HARDSTONE || q === M.BEDROCK || q === M.MAGMA || q === M.SLAB || q === M.RUNE || q === M.PANE || q === M.THORN || q === M.WATER; };
        this.enemyHomes = this.enemyHomes.filter(hm => !(inBox(hm.x, hm.y) && covered(hm.x, hm.y)) && !wellBoxes.some(B => hm.x >= B[0] - 8 && hm.x <= B[2] + 8 && hm.y >= B[1] - 10 && hm.y <= B[3]));   // v1.38 (review): and none over a well's mouth, where its creature would fall in
      }
      // specks left by the last steps (shelves under high caches are 13 cells and stay)
      { const keep = World.MIN_PIECE; World.MIN_PIECE = 10; this.cleanup(0, 0, w, h, M.EMPTY, true); World.MIN_PIECE = keep; }
      // v1.43 (plan step 5): the diggers' remains, eight a band, each where a digger fell: on a chamber's floor, dead ends
      // first (they reward the curious), never in a chamber that holds a room, a vault or a well, nor near a Lodestone.
      // Each speaks once, the next of its band's lines (KData.story.echoes). Drawn only (`art` 'remains').
      this.echoes = [];
      if (this.deep) {
        const R6 = makeRng(this.seed ^ 0x3c40e5), deg = new Map(), jset = new Set((this.junctions || []).map(j => j.k));
        for (const e of edges) for (const k of [e.a, e.b]) deg.set(k, (deg.get(k) || 0) + 1);
        const nearBarrier = n => (this.barriers || []).some(B => Math.abs(B.x - n.x) < n.rx + 60 && Math.abs(B.y - n.y) < n.ry + 60);
        for (let b = 0; b < 3; b++) {
          const list = nodes.map((n, k) => ({ n, k })).filter(({ n, k }) => n.band === b && !n.hub && !n.lair && !n.arrival && !jset.has(k) && !nearBarrier(n) && !this.lodestones.some(l => Math.hypot(l.x - n.x, l.y - n.y) < 110));
          shuffle(list, R6); list.sort((p, q) => ((deg.get(q.k) || 0) === 1 ? 1 : 0) - ((deg.get(p.k) || 0) === 1 ? 1 : 0));
          let placed = 0;
          const all = nodes.map((n, k) => ({ n, k })).filter(({ n }) => n.band === b && !n.hub && !n.lair && !n.arrival);
          // passes, looser each time, until the band holds eight: as above; then a step less level and closer together;
          // then any chamber of the band (one with a room, a vault or a well, or near a Lodestone)
          for (const [pool, tol, gap, wet] of [[list, 2, 140], [list, 4, 100], [all, 5, 80], [all, 5, 80, true]]) for (const { n } of pool) {   // (v1.46, review: dry floor first; only a last pass may use the bed of a pool)
            if (placed >= 8) break;
            const x = Math.round(n.x + (R6() - 0.5) * n.rx * 0.6), fy = this.floorBelow(x, Math.round(n.y));
            if (fy - n.y > n.ry + 6 || this.solid(x, fy - 1) || this.echoes.some(e => Math.hypot(e.x - x, e.y - fy) < gap) || this.lodestones.some(l => Math.abs(l.x - x) < 40 && Math.abs(l.y - fy) < 40)) continue;
            let flat = true; for (let xx = x - 6; xx <= x + 6; xx++) if (Math.abs(this.floorBelow(xx, fy - 6) - fy) > tol || (!wet && (this.get(xx, fy - 1) !== M.EMPTY || this.get(xx, fy - 6) !== M.EMPTY))) flat = false;
            if (!flat) continue;
            this.echoes.push({ id: this.echoes.length, x, y: fy, band: b });
            this.decor.push({ kind: 'art', name: 'remains', x: x - 6, y: fy - 5 });
            placed++;
          }
        }
      }
      // v1.36 (plan step 1, "every dead end pays"; done last, after everything that digs): in the deep world each dead-end chamber that drew no cache gets one,
      // from a random stream of its own so nothing else in the cave moves. Lodestones, champions and tablets come later
      // and may land in a dead end too; a cache there as well does no harm.
      if (this.deep) {
        const R3 = makeRng(this.seed ^ 0x5eedde4d), deg = new Map();
        for (const e of edges) for (const k of [e.a, e.b]) deg.set(k, (deg.get(k) || 0) + 1);
        this.deadEnds = [];
        nodes.forEach((n, k) => {
          if (deg.get(k) !== 1 || n.hub || n.lair || n.arrival) return;
          this.deadEnds.push(k);
          if (this.caches.some(c => !c.sealed && Math.abs(c.x - n.x) < n.rx + 40 && Math.abs(c.y - n.y) < n.ry + 60)) return;   // (v1.38: a sealed cache does not pay a dead end until its power)
          const soft = [M.DIRT, M.EARTH, M.MOSS, M.CRYSTAL];
          for (let t = 0; t < 40; t++) {   // dug into the chamber's wall, its floor most often
            const an = t < 20 ? Math.PI * (0.25 + R3() * 0.5) : R3() * Math.PI * 2, pt = wallPoint(n, an, 9 + R3() * 8), x = Math.round(pt.x), y = Math.round(pt.y);
            if (x < 20 || y < 20 || x > w - 20 || y > h - 20 || Math.abs(x - n.x) > n.rx + 30 || Math.abs(y - n.y) > n.ry + 40 || !solidAround(x, y, 6, soft)) continue;   // (in this chamber's own wall, not down a tunnel leading off it)
            for (let yy = y - 4; yy <= y + 3; yy++) for (let xx = x - 5; xx <= x + 5; xx++) mat[yy * w + xx] = M.EMPTY;
            addCache(x, y + 4, 'buried', n); this.caches[this.caches.length - 1].dead = k; return;
          }
          // walls of rock, or nothing soft close by: search the chamber's own box for the solid cell beside its open space
          // that lies lowest and nearest its middle, lay earth round it (rock cannot be dug by hand, and a dead end's
          // cache must not need a spell) and dig the pocket there
          let best = null, bestS = Infinity;
          const x0 = Math.round(n.x - n.rx - 16), x1 = Math.round(n.x + n.rx + 16), y0 = Math.round(n.y - n.ry - 10), y1 = Math.round(n.y + n.ry + 36);
          for (let y = Math.max(24, y0); y <= Math.min(h - 24, y1); y += 2) for (let x = Math.max(24, x0); x <= Math.min(w - 24, x1); x += 2) {
            const m = mat[y * w + x]; const up = mat[(y - 6) * w + x]; if (!(m === M.ROCK || soft.includes(m)) || SOLID[up] || up === M.MAGMA || up === M.ACID || !solidAround(x, y + 8, 7, [M.ROCK, ...soft])) continue;   // (review, v1.36: ground all round where the pocket goes, never a thin shelf over a cavity or magma)   // solid, with the chamber's air (or its pool of water) just above
            const s = Math.abs(x - n.x) * 0.6 + Math.abs(y - (n.y + n.ry)); if (s < bestS) { bestS = s; best = [x, y + 8]; }
          }
          if (!best) return;   // (counted by world-shape)
          const [px, py] = best;
          for (let yy = py - 14; yy <= py + 8; yy++) for (let xx = px - 8; xx <= px + 8; xx++) { const i = yy * w + xx; if (mat[i] === M.ROCK) mat[i] = M.DIRT; }
          for (let yy = py - 4; yy <= py + 3; yy++) for (let xx = px - 5; xx <= px + 5; xx++) if (mat[yy * w + xx] !== M.BEDROCK && mat[yy * w + xx] !== M.SLAB) mat[yy * w + xx] = M.EMPTY;
          addCache(px, py + 4, 'buried', n); this.caches[this.caches.length - 1].dead = k;
        });
      }
      // v1.34 (Jaisah: a rock beside the hall's floor stopped him going down, and rock on both sides could shut a new
      // golem in): round the waking hall, solid rock becomes earth, so every way out of it can be dug by hand
      if (this.deep && this.hall) { const Hh = this.hall;
        for (let y = Math.max(0, Hh.floor - 90); y < Math.min(h, Hh.floor + 110); y++) for (let x = Math.max(3, Hh.x0 - 70); x <= Math.min(w - 4, Hh.x1 + 70); x++) { const i = y * w + x; if (mat[i] === M.ROCK) mat[i] = M.DIRT; } }
      this.stampStones(false);
      // v1.05: and each Lodestone stands on the floor as it now is (after the specks have gone)
      for (const l of this.lodestones) { const sp = this.standSpot(l.x, l.y - 2, 0); if (sp) l.y = sp.y; }
      // v1.45 (review): no creature lives in the Heartroot's chamber but the heart itself
      for (const L of this.lairs || []) if (L.chamber) { const C = L.chamber; this.enemyHomes = this.enemyHomes.filter(hm => !(hm.x > C.x0 - 8 && hm.x < C.x1 + 8 && hm.y > C.top - 8 && hm.y < C.floor + 4)); }
      if (this.deep) this.buildChampionLairs();   // v1.47 (plan step 6)
      if (this.deep) this.buildLandmarks();   // v1.50 (plan step 8)
      if (this.deep) this.buildSurprises();   // v1.51 (plan step 8)
      if (this.deep) this.layBedrock();   // v2.0: last, so nothing made after it can cut through
      if (this.hallPiers) { this.decor.push(...this.hallPiers); delete this.hallPiers; }
      this.changed = new Uint8Array(this.cw * this.ch); // chunks changed since generation (for saving)
      this.broken.length = 0;   // crystal crumbled while the cave was made gives no shards
    }

    // The old cave (v0.24 to v1.27): chambers round a hub in the middle, difficulty by distance from it.
    layoutCave(R, s) {
      const { w, h } = this, mat = this.mat, C = KData.cave;

      // 1. dirt everywhere, with large rock masses
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const n = noise(x, y, 95, s + 1) * 0.65 + noise(x, y, 24, s + 2) * 0.35;
        mat[y * w + x] = n > 0.66 ? M.ROCK : M.DIRT;
      }

      // 2. chambers: the hub in the middle, the rest spread around it
      const hub = { x: w >> 1, y: h >> 1, rx: 84, ry: 42, hub: true };
      this.hub = hub;
      const nodes = [hub];
      for (let tries = 0; tries < 4000 && nodes.length < C.chambers; tries++) {
        const x = 100 + R() * (w - 200), y = 80 + R() * (h - 160);
        if (nodes.some(n => Math.hypot(n.x - x, (n.y - y) * 1.3) < C.spacing)) continue;
        nodes.push({ x, y, rx: 30 + R() * 40, ry: 20 + R() * 20 });
      }
      for (const n of nodes) n.dist = Math.hypot(n.x - hub.x, n.y - hub.y);

      // 3. links: a tree that reaches every chamber, then extra links for loops
      const edges = [], inTree = new Set([0]), key = (a, b) => a < b ? a + ',' + b : b + ',' + a, have = new Set();
      const dd = (a, b) => Math.hypot(nodes[a].x - nodes[b].x, (nodes[a].y - nodes[b].y) * 1.2);
      while (inTree.size < nodes.length) {
        let best = null;
        for (const a of inTree) for (let b = 0; b < nodes.length; b++) {
          if (inTree.has(b)) continue;
          const d = dd(a, b);
          if (!best || d < best.d) best = { a, b, d };
        }
        inTree.add(best.b); edges.push(best); have.add(key(best.a, best.b));
      }
      for (let a = 0; a < nodes.length; a++) {
        const near = nodes.map((_, b) => b).filter(b => b !== a).sort((p, q) => dd(a, p) - dd(a, q)).slice(0, 3);
        for (const b of near) if (!have.has(key(a, b)) && dd(a, b) < 330 && R() < C.loopChance * 0.6) { edges.push({ a, b, d: dd(a, b) }); have.add(key(a, b)); }
      }

      const disc = (cx, cy, r, m) => {
        for (let y = Math.floor(cy - r); y <= cy + r; y++) for (let x = Math.floor(cx - r); x <= cx + r; x++) {
          if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) continue;
          const dx = x - cx, dy = y - cy;
          if (dx * dx + dy * dy <= r * r) mat[y * w + x] = m;
        }
      };
      // 4. tunnels: winding, of varying width
      for (const e of edges) {
        const A = nodes[e.a], B = nodes[e.b], len = Math.hypot(B.x - A.x, B.y - A.y);
        const nx = -(B.y - A.y) / len, ny = (B.x - A.x) / len;
        const amp = Math.min(45, len * 0.18) * (R() - 0.5) * 2, waves = 1 + ((R() * 2) | 0), ph = R() * 6;
        const rad = C.tunnel[0] + R() * (C.tunnel[1] - C.tunnel[0]);
        e.path = [];
        for (let d = 0; d <= len; d += 3) {
          const t = d / len, off = amp * Math.sin(t * Math.PI) * Math.sin(t * Math.PI * waves + ph);
          const x = A.x + (B.x - A.x) * t + nx * off, y = A.y + (B.y - A.y) * t + ny * off;
          const r = rad + (noise(x, y, 17, s + 4) - 0.5) * 7;
          disc(x, y, r, M.EMPTY);
          e.path.push([x, y, r]);
        }
      }
      // 5. chambers: noisy ellipses, with floating ledges in the big ones
      for (const n of nodes) {
        for (let y = Math.floor(n.y - n.ry * 1.4); y <= n.y + n.ry * 1.4; y++) for (let x = Math.floor(n.x - n.rx * 1.4); x <= n.x + n.rx * 1.4; x++) {
          if (x < 2 || y < 2 || x >= w - 2 || y >= h - 2) continue;
          const ex = (x - n.x) / n.rx, ey = (y - n.y) / n.ry;
          if (ex * ex + ey * ey + (noise(x, y, 11, s + 3) - 0.5) * 0.6 < 1) mat[y * w + x] = M.EMPTY;
        }
        if (n.rx > 50 || n.hub) {
          const count = n.hub ? 2 : 1 + (R() < 0.5);
          for (let k = 0; k < count; k++) {
            const lx = n.x + (R() - 0.5) * n.rx * 1.1, ly = n.y + (R() - 0.2) * n.ry * 0.6, lrx = 12 + R() * 10, lry = 3 + R() * 1.5;
            for (let y = Math.floor(ly - lry - 2); y <= ly + lry + 2; y++) for (let x = Math.floor(lx - lrx - 3); x <= lx + lrx + 3; x++) {
              const ex = (x - lx) / lrx, ey = (y - ly) / lry;
              if (ex * ex + ey * ey + (noise(x, y, 4, s + 7) - 0.5) * 0.5 < 1 && mat[y * w + x] === M.EMPTY) mat[y * w + x] = M.DIRT;
            }
          }
        }
      }
      // 6. dirt plugs: some tunnels are blocked midway and must be dug through
      for (const e of edges) {
        if (nodes[e.a].hub || nodes[e.b].hub || R() > C.plugChance || e.path.length < 30) continue;
        const mid = e.path.length >> 1;
        for (let k = mid - 3; k <= mid + 3; k++) { const [x, y, r] = e.path[k]; disc(x, y, r + 2, M.DIRT); }
        e.plugged = true;
      }
      // 7. rock frame around the world
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        if (x > 14 && x < w - 15 && y > 14 && y < h - 15) { x = w - 16; continue; }
        const n = noise(x, y, 7, s + 11) * 6;
        if (x < 6 + n || x > w - 7 - n || y < 6 + n || y > h - 7 - n) mat[y * w + x] = M.ROCK;
      }

      // 7b. the waking hall (v0.73): the hub is shaped into a hall, a level floor and a vaulted roof, before anything
      // is placed in it. Rock that reaches into it stays; everything else inside is cleared, and the floor is filled.
      {
        const half = Math.round(Math.min(120, Math.max(70, hub.rx * 0.85))), hf = Math.round(hub.y + hub.ry * 0.35), hx = Math.round(hub.x);
        for (let xx = hx - half; xx <= hx + half; xx++) {
          const f = (xx - hx) / half, roof = Math.round(38 + 24 * Math.sqrt(Math.max(0, 1 - f * f)) + (noise(xx, 0, 9, s + 104) - 0.5) * 6);
          for (let yy = hf - roof; yy < hf; yy++) if (mat[yy * w + xx] !== M.ROCK) mat[yy * w + xx] = M.EMPTY;
          for (let yy = hf; yy < hf + 24; yy++) if (mat[yy * w + xx] === M.EMPTY) mat[yy * w + xx] = M.DIRT;
        }
        this.hall = { x0: hx - half, x1: hx + half, floor: hf };
      }

      // 8. regions: rose around the hub; further out, the nearest region seed
      const seeds = [], turn = R() * Math.PI * 2;
      for (let k = 0; k < 6; k++) {
        const an = turn + k / 6 * Math.PI * 2;
        seeds.push({ x: hub.x + Math.cos(an) * C.regionDistance, y: hub.y + Math.sin(an) * C.regionDistance * 0.5, b: 1 + (k % 2) });
      }
      for (const n of nodes) {
        if (n.dist < C.hubRadius) { n.biome = 0; continue; }
        let best = 1e9; for (const sd of seeds) { const d = Math.hypot(sd.x - n.x, sd.y - n.y); if (d < best) { best = d; n.biome = sd.b; } }
      }
      const bw = w >> 4, bh = h >> 4;
      this.biomeMap = new Uint8Array(bw * bh);
      for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
        const x = bx * 16 + 8, y = by * 16 + 8;
        let best = 1e9, b = 0;
        for (const n of nodes) { const d = Math.hypot((n.x - x) / (n.rx + 60), (n.y - y) / (n.ry + 60)); if (d < best) { best = d; b = n.biome; } }
        this.biomeMap[by * bw + bx] = b;
      }
      this.bw = bw;

      // 8b. the Emberwyrm's lair: the biggest far Ember chamber becomes a great hall with a magma lake
      const lairNode = nodes.filter(n => n.biome === 2 && n.dist > 750).sort((a, b) => b.rx * b.ry - a.rx * a.ry)[0];
      this.lair = null;
      if (lairNode) this.lair = this.buildLair(lairNode, s, KData.acts[this.act].boss);
      return { hub, nodes, edges, lairNode };
    }

    // A boss's lair (v0.40, made a function in v2.0 so the deep world's three arenas use it): a great hall with a magma
    // lake, a rock rim round the lake, and ledges to fight from.
    buildLair(n, s, boss) {
      const { w, h } = this, mat = this.mat;
        n.lair = true; n.rx = Math.max(n.rx, 185); n.ry = Math.max(n.ry, 82);
      n.x = Math.max(n.rx + 30, Math.min(w - n.rx - 30, n.x)); n.y = Math.max(n.ry + 40, Math.min(h - n.ry * 2 - 30, n.y));
      for (let y = Math.floor(n.y - n.ry * 1.2); y <= n.y + n.ry * 1.9; y++) for (let x = Math.floor(n.x - n.rx * 1.2); x <= n.x + n.rx * 1.2; x++) {
        if (x < 12 || y < 12 || x >= w - 12 || y >= h - 12) continue;
        const ex = (x - n.x) / n.rx, ey = (y - n.y) / n.ry;
        const bey = (y - (n.y + n.ry * 0.8)) / (n.ry * 0.9), bex = (x - n.x) / (n.rx * 0.9);
        if (ex * ex + ey * ey + (noise(x, y, 11, s + 3) - 0.5) * 0.3 < 1 || bex * bex + bey * bey < 1) mat[y * w + x] = M.EMPTY;
      }
      // the lake: every open cell below the chamber's middle, inside a box
      const lx0 = Math.max(12, Math.floor(n.x - n.rx * 1.2)), lx1 = Math.min(w - 13, Math.ceil(n.x + n.rx * 1.2));
      const ly0 = Math.floor(n.y + n.ry * 0.15), ly1 = Math.min(h - 13, Math.ceil(n.y + n.ry * 1.75));
      for (let y = ly0; y <= ly1; y++) for (let x = lx0; x <= lx1; x++) {
        const i = y * w + x;
        if (mat[i] === M.EMPTY) { mat[i] = M.MAGMA; this.life[i] = 255; }
      }
      // a rock rim 3 cells thick around the magma (so digging cannot drain it), and
      // tunnel mouths at the box's edge sealed with rock
      for (let y = ly0 - 3; y <= ly1 + 3; y++) for (let x = lx0 - 3; x <= lx1 + 3; x++) {
        const i = y * w + x;
        if (mat[i] !== M.DIRT && mat[i] !== M.MOSS && mat[i] !== M.EMPTY) continue;
        if (mat[i] === M.EMPTY && y < ly0) continue;
        let nearMagma = false;
        for (let k = 1; k <= 3 && !nearMagma; k++) for (const [dx, dy] of [[k, 0], [-k, 0], [0, k], [0, -k]]) if (mat[i + dy * w + dx] === M.MAGMA) { nearMagma = true; break; }
        if (nearMagma) mat[i] = M.ROCK;
      }
      // ledges above the lake to fight from
      for (const [fx, fy, fr] of [[-0.72, -0.2, 16], [-0.4, -0.5, 17], [0, -0.25, 18], [0.4, -0.5, 17], [0.72, -0.2, 16], [0, -0.72, 15], [-0.2, -0.06, 7], [0.2, -0.06, 7], [-0.55, -0.02, 7], [0.55, -0.02, 7]]) {
        const lx = n.x + fx * n.rx, ly = n.y + fy * n.ry;
        for (let y = Math.floor(ly - 4); y <= ly + 4; y++) for (let x = Math.floor(lx - fr - 2); x <= lx + fr + 2; x++) {
          const ex = (x - lx) / fr, ey = (y - ly) / 3.5;
          if (ex * ex + ey * ey < 1 && mat[y * w + x] === M.EMPTY) mat[y * w + x] = M.DIRT;
        }
      }
      const L = { x: n.x, y: n.y, rx: n.rx, ry: n.ry, surface: Math.floor(n.y + n.ry * 0.15), level: this.levelAt(n.x, n.y), boss };
      if (this.deep && boss === 'emberwyrm') L.forge = this.buildForge(L, s);   // v1.42: the Emberwyrm's lake is the diggers' drowned forge
      return L;
          }

    // v1.39 (plan step 3): the Hollow King's throne hall, in place of a lake. A long brick hall the diggers built for
    // him, the size of any arena: a paved floor (L.surface), a vaulted roof, brick stairs up to the doors at both ends
    // (the gate's passage leaves at the stairs' top), a dais of three steps in the middle with his throne on it, pillars
    // and banners behind, and six lamps hanging on chains (their places in L.lamps; whether each burns is the fight's).
    buildThroneHall(n, s) {
      const { w } = this, mat = this.mat;
      n.lair = true; n.rx = Math.max(n.rx, 185); n.ry = Math.max(n.ry, 82);
      n.x = Math.max(n.rx + 30, Math.min(w - n.rx - 30, n.x)); n.y = Math.max(n.ry + 40, Math.min(this.h - n.ry * 2 - 30, n.y));
      const cx = Math.round(n.x), half = Math.round(n.rx * 0.97), floor = Math.round(n.y + n.ry * 0.6), x0 = cx - half, x1 = cx + half;
      const roof = x => { const f = (x - cx) / half; return Math.round(floor - 112 - 40 * Math.sqrt(Math.max(0, 1 - f * f))); };
      // where the tunnels (dug before the arenas) cross the hall's outer brickwork: kept open as doorways
      const doors = [];
      for (let x = x0; x <= x1; x++) for (let y = roof(x) - 3; y < roof(x); y++) if (mat[y * w + x] === M.EMPTY) doors.push(y * w + x);
      for (let y = roof(x0) - 3; y < floor; y++) for (let k = 1; k <= 3; k++) for (const x of [x0 - k, x1 + k]) if (mat[y * w + x] === M.EMPTY) doors.push(y * w + x);
      for (let x = x0; x <= x1; x++) {
        for (let y = roof(x); y < floor; y++) { const i = y * w + x; mat[i] = M.EMPTY; this.life[i] = 0; }
        for (let y = floor; y < floor + 4; y++) mat[y * w + x] = M.BRICK;                                  // the paving
        for (let y = roof(x) - 3; y < roof(x); y++) mat[y * w + x] = M.BRICK;                            // the vault's courses
      }
      for (let y = roof(x0) - 3; y < floor; y++) for (let k = 1; k <= 3; k++) { mat[y * w + x0 - k] = M.BRICK; mat[y * w + x1 + k] = M.BRICK; }   // the end walls
      for (const i of doors) mat[i] = M.EMPTY;
      // stairs up to the doors at both ends: three steps of six, the top level with the gate's sill (surface - 18)
      for (const side of [-1, 1]) for (let st = 0; st < 3; st++) {
        const hgt = 18 - st * 6;
        for (let k = 0; k < 11; k++) { const x = side < 0 ? x0 + st * 11 + k : x1 - st * 11 - k; for (let y = floor - hgt; y < floor; y++) mat[y * w + x] = M.BRICK; }
      }
      // the dais: three steps, 46, 32 and 18 wide, each three high
      for (let st = 0; st < 3; st++) { const hw = 23 - st * 7; for (let x = cx - hw; x <= cx + hw; x++) for (let y = floor - 3 * (st + 1); y < floor - 3 * st; y++) mat[y * w + x] = M.BRICK; }
      const deco = this._hallDecor = this._hallDecor || [];   // (added to `decor` after the cave's own works, which start that list afresh)
      deco.push({ kind: 'art', name: 'throne', x: cx - 7, y: floor - 9 - 22 });
      for (let x = x0 + 46; x < x1 - 40; x += 46) if (Math.abs(x - cx) > 30) deco.push({ kind: 'column', x: x - 3, y0: roof(x) + 1, y1: floor - 1, w: 7, cap: true });
      for (let x = x0 + 69; x < x1 - 40; x += 92) if (Math.abs(x - cx) > 30) deco.push({ kind: 'banner', x: x - 3, y0: roof(x) + 2, len: 30 + ((x * 7) % 11), seed: x, col: [92, 40, 120] });
      // a lamp never hangs under a doorway in the roof: moved along until there is roof over it
      const roofed = x => SOLID[mat[(roof(x) - 1) * w + x]] && SOLID[mat[(roof(x) - 2) * w + x]];
      const lamps = [-0.75, -0.45, -0.15, 0.15, 0.45, 0.75].map(f => { let x = Math.round(cx + f * half); for (let d = 0; d < 40 && !roofed(x); d++) x += f < 0 ? -1 : 1; return { x, top: roof(x), y: floor - 72 - Math.round(Math.abs(f) * 14) }; });
      return { x: n.x, y: n.y, rx: n.rx, ry: n.ry, surface: floor, level: this.levelAt(n.x, n.y), boss: 'hollowking', hall: { x0, x1, floor, roofMid: roof(cx) }, lamps };   // (World.hallRoof(hall, x) gives the roof's first open row)
    }

    // v1.42 (plan step 4): the drowned forge round the Emberwyrm's lake. Three brick cisterns of water hang from the roof
    // over the lake, clear of the ledges (break one and its water cools a patch of the lake to stone the wyrm can be
    // stranded on); chains hang from the roof; furnace mouths stand at the lake's ends (the forge spits from them later
    // in the fight) and an anvil on the middle ledge. Built only of brick and water on the lake's own outline.
    buildForge(L, s) {
      const { w } = this, mat = this.mat, cisterns = [], mouths = [];
      const ceilAt = x => { let y = Math.round(L.y - L.ry * 0.84); while (y > L.y - L.ry * 1.6 && !SOLID[mat[y * w + x]]) y--; return y; };   // (v1.44: from above the highest ledge, which it took for the roof)
      for (const f0 of [-0.56, 0.2, 0.56]) {
        // a real roof over the whole cistern (v1.44, review: one column could be the entrance tunnel going up): the lowest
        // of its two ends and middle, each within 12 of the lake hall's own outline there; moved along until one is found
        let x = 0, cy = 0;
        for (const df of [0, 0.05, -0.05, 0.1, -0.1, 0.15, -0.15, 0.2, -0.2, 0.25, -0.25]) {
          const f = f0 + df, xx = Math.round(L.x + f * L.rx), line = L.y - L.ry * Math.sqrt(Math.max(0, 1 - f * f));
          const c3 = [ceilAt(xx - 11), ceilAt(xx), ceilAt(xx + 11)];
          if (c3.some(c => Math.abs(c - line) > 18 || c <= L.y - L.ry * 1.6 + 1) || Math.max(...c3) - Math.min(...c3) > 10) continue;
          x = xx; cy = Math.max(...c3); break;
        }
        if (!cy) continue;
        for (let yy = cy - 2; yy <= cy + 9; yy++) for (let xx = x - 11; xx <= x + 11; xx++) {
          const wall = Math.abs(xx - x) >= 10 || yy >= cy + 8 || yy <= cy;
          mat[yy * w + xx] = wall ? M.BRICK : M.WATER; this.life[yy * w + xx] = 0;
        }
        cisterns.push({ x, y: cy + 4 });
      }
      const deco = this._hallDecor = this._hallDecor || [];
      for (const f of [-0.85, -0.3, 0.38, 0.86]) { const x = Math.round(L.x + f * L.rx), cy = ceilAt(x); deco.push({ kind: 'chain', x, y0: cy + 1, y1: cy + 18 + ((x * 13) % 19) }); }
      for (const side of [-1, 1]) { const x = Math.round(L.x + side * L.rx * 0.93); mouths.push({ x, y: L.surface - 6 }); deco.push({ kind: 'art', name: 'furnace', x: x - 8, y: L.surface - 12 }); }   // (v1.44, review: on the lake's edge, below the gate's doorway)
      const ax = Math.round(L.x); let ay = Math.round(L.y - L.ry * 0.25) - 4; while (ay < L.surface && !SOLID[mat[(ay + 1) * w + ax]]) ay++;
      deco.push({ kind: 'art', name: 'anvil', x: ax - 6, y: ay - 5 });
      return { cisterns, mouths };
    }

    // v1.41 (plan step 4): the Heartroot's chamber, in place of a lake. A shaft 300 high, as wide as any arena, its walls
    // veined with living wood and roots behind; three wooden floors one above another (L.chamber.tiers), each with a
    // heart node set in a wall above it behind a ball of bark (L.nodes, with the bark's cells, which grow back); at the
    // bottom a floor of rock, stairs of rock up to the gate's sill at both ends, and in the middle a pit of magma that
    // never cools away, over which the heart itself hangs.
    buildHeartChamber(n, s) {
      const { w } = this, mat = this.mat;
      n.lair = true; n.rx = Math.max(n.rx, 185); n.ry = Math.max(n.ry, 82);
      n.x = Math.max(n.rx + 30, Math.min(w - n.rx - 30, n.x)); n.y = Math.max(n.ry + 40, Math.min(this.h - n.ry * 2 - 30, n.y));
      const cx = Math.round(n.x), half = Math.round(n.rx * 0.97), floor = Math.round(n.y + n.ry * 0.6), top = floor - 300, x0 = cx - half, x1 = cx + half;
      const doors = [];   // where the tunnels (dug before the arenas) meet its walls and roof: kept open
      for (let x = x0 - 4; x <= x1 + 4; x++) for (let y = top - 4; y < top; y++) if (mat[y * w + x] === M.EMPTY) doors.push(y * w + x);
      for (let y = top; y < floor; y++) for (let k = 1; k <= 4; k++) for (const x of [x0 - k, x1 + k]) if (mat[y * w + x] === M.EMPTY) doors.push(y * w + x);
      for (let x = x0; x <= x1; x++) for (let y = top; y < floor; y++) { const i = y * w + x; mat[i] = M.EMPTY; this.life[i] = 0; }
      for (let x = x0 - 4; x <= x1 + 4; x++) for (let y = floor; y < floor + 12; y++) { mat[y * w + x] = M.ROCK; this.life[y * w + x] = 0; }
      // living wood in veins over the walls and roof
      for (let y = top; y < floor - 20; y++) for (const [a, b2] of [[x0, x0 + 7], [x1 - 7, x1]]) for (let x = a; x <= b2; x++) if (noise(x, y, 7, s + 411) > 0.48) mat[y * w + x] = M.WOOD;
      for (let x = x0; x <= x1; x++) for (let y = top; y < top + 5; y++) if (noise(x, y, 7, s + 412) > 0.42) mat[y * w + x] = M.WOOD;
      for (const i of doors) mat[i] = M.EMPTY;
      // the pit of magma under the heart, and stairs of rock up to the gate's sill at both ends
      for (let x = cx - 60; x <= cx + 60; x++) for (let y = floor; y < floor + 8; y++) { const i = y * w + x; mat[i] = M.MAGMA; this.life[i] = 255; }
      for (const side of [-1, 1]) for (let st = 0; st < 3; st++) { const hgt = 18 - st * 6; for (let k = 0; k < 11; k++) { const x = side < 0 ? x0 + st * 11 + k : x1 - st * 11 - k; for (let y = floor - hgt; y < floor; y++) mat[y * w + x] = M.ROCK; } }
      // three floors of planks, and a node over each in the wall (sides in turn), in a ball of bark
      const tiers = [floor - 240, floor - 160, floor - 80], nodes = [];
      tiers.forEach((ty, i) => {
        for (let x = x0; x <= x1; x++) for (let y = ty; y < ty + 4; y++) mat[y * w + x] = M.WOOD;
        // v1.45 (review): never in front of a tunnel. Its side in turn and 30 over its floor, unless a tunnel meets that
        // wall at those rows; then the other side, or a little higher or lower
        const s0 = i % 2 ? 1 : -1, sideRows = sd => doors.filter(j => ((j / w) | 0) >= top && (sd < 0 ? j % w < x0 : j % w > x1)).map(j => (j / w) | 0);
        const pick = [[s0, 30], [-s0, 30], [s0, 46], [-s0, 46], [s0, 18], [-s0, 18]].find(([sd, up]) => sideRows(sd).every(y => Math.abs(y - (ty - up)) > 13)) || [s0, 30];
        const side = pick[0], nx = side < 0 ? x0 + 7 : x1 - 7, ny = ty - pick[1], bark = [];
        for (let y = ny - 11; y <= ny + 11; y++) for (let x = nx - 11; x <= nx + 11; x++) {
          const d = Math.hypot(x - nx, y - ny); if (d > 11 || x < x0 || x > x1) continue;   // (v1.45, review: only inside the shaft, so it never fills a doorway)
          const i2 = y * w + x;
          if (d <= 2.5) { mat[i2] = M.EMPTY; continue; }
          mat[i2] = M.WOOD; bark.push(i2);
        }
        nodes.push({ x: nx, y: ny, side, tier: i, bark });
      });
      // v1.45 (review: the chamber's own wood sealed 7 of 13 seeds' doorways): each doorway is carried through the veins
      // of wood on the wall and roof, so a tunnel that meets the shaft opens into it (bark and planks stay)
      { const bk = new Set(nodes.flatMap(nd => nd.bark)), plank = y => tiers.some(ty => y >= ty && y < ty + 4);
        for (const i of doors) { const x = i % w, y = (i / w) | 0;
          if (y < top) { for (let yy = top; yy < top + 6; yy++) { const j = yy * w + x; if (mat[j] === M.WOOD && !bk.has(j)) mat[j] = M.EMPTY; } }
          else for (let k = 0; k <= (plank(y) ? 11 : 8); k++) { const j = y * w + (x < x0 ? x0 + k : x1 - k); if (mat[j] === M.WOOD && !bk.has(j)) mat[j] = M.EMPTY; } } }   // (and where a tunnel meets a floor of planks, the floor stops short of the wall)
      const deco = this._hallDecor = this._hallDecor || [];
      for (let k = 0; k < 7; k++) deco.push({ kind: 'vine', x: Math.round(x0 + 30 + k * (half * 2 - 60) / 6), y0: top + 4, y1: floor - 2, seed: s + k * 31, w: 5 + (k % 3) * 2 });
      return { x: n.x, y: n.y, rx: n.rx, ry: n.ry, surface: floor, level: this.levelAt(n.x, n.y), boss: 'heartroot', chamber: { x0, x1, floor, top, tiers }, nodes };
    }

    // v1.47 (plan step 6): the champions are chosen when the cave is made (the game chose them, by the same rule: three a
    // band, one in each of its regions where it can, 450 apart, 300 from the arena and 150 from any Lodestone, in the
    // band's lower half), so each can be given a lair: its chamber, with one thing in it that turns the fight.
    chooseChampions() {
      const H = this.enemyHomes, picked = [], out = [], taken = new Set();
      for (let band = 0; band < 3; band++) {
        const L = this.lairs[band];
        KData.acts[band].order.forEach((kind, local) => {
          const biome = band * 3 + local, room = new Map(), fits = k => { if (!room.has(k)) room.set(k, this.lairRoomOK(H[k], band)); return room.get(k); };
          const ok0 = k => !taken.has(k) && this.bandAt(H[k].y) === band && Math.hypot(L.x - H[k].x, L.y - H[k].y) > 300 && this.lodestones.every(l => Math.hypot(l.x - H[k].x, l.y - H[k].y) > 150) && !picked.some(o => Math.hypot(H[o].x - H[k].x, H[o].y - H[k].y) < 450);
          const ok = k => ok0(k) && fits(k);   // (v1.47: and where its lair fits; if nowhere does, as before without one)
          const ground = k => { const t = H[k].kind || 'crawler'; return t === 'crawler' || t === 'warden'; };
          const rank = (a, b) => H[b].level - H[a].level || a - b, all = H.map((h, k) => k), deep = k => H[k].level >= 8 * band + 5;
          let i = all.filter(k => H[k].biome === biome && deep(k) && ok(k) && ground(k)).sort(rank)[0];
          if (i == null) i = all.filter(k => H[k].biome === biome && deep(k) && ok(k)).sort(rank)[0];
          if (i == null) i = all.filter(k => deep(k) && ok(k) && ground(k)).sort((a, b) => (H[a].biome % 3 === local ? 0 : 1) - (H[b].biome % 3 === local ? 0 : 1) || rank(a, b))[0];
          if (i == null) i = all.filter(k => ok(k)).sort(rank)[0];
          if (i == null) i = all.filter(k => H[k].biome === biome && deep(k) && ok0(k) && ground(k)).sort(rank)[0];
          if (i == null) i = all.filter(k => ok0(k)).sort(rank)[0];
          if (i == null) i = all.filter(k => !taken.has(k) && this.bandAt(H[k].y) === band).sort(rank)[0];
          if (i != null) { picked.push(i); taken.add(i); out.push({ i, kind, band, room: fits(i) }); }
        });
      }
      return out;
    }
    // Each lair is a room carved round the champion's home (about 190 across and 66 high, an arch over a level floor), at a
    // home chosen where such a room fits clear of every lock, cache, the diggers' remains, a Lodestone's hall, an arena and
    // the bedrock; then the one thing in it. What each does is in game.lairTick.
    lairRoomOK(hm, b) {
      const { w, mat } = this, D = KData.deep, hx = Math.round(hm.x), fy = this.floorBelow(hx, Math.round(hm.y) - 6), x0 = hx - 104, x1 = hx + 104, y0 = fy - 78, y1 = fy + 46;
      if (x0 < 40 || x1 > w - 40 || y0 < this.bandTop(b) + 30 || y1 > this.bandTop(b) + D.band - D.floor - 30 || fy - hm.y > 60) return false;
      if (this.hall && x1 > this.hall.x0 - 60 && x0 < this.hall.x1 + 60 && y0 < this.hall.floor + 120) return false;
      for (const L of this.lairs) { if (Math.abs(L.x - hx) < L.rx * 1.3 + 140 && fy > L.y - (L.chamber ? 420 : L.ry * 2.4) - 60 && y0 < L.y + L.ry * 2 + 40) return false; }
      if ((this.barriers || []).some(q => q.x > x0 - 30 && q.x < x1 + 30 && q.y > y0 - 30 && q.y < y1 + 30)) return false;   // (caches and remains in it are set down on its floor)
      if ([...this.caches, ...(this.echoes || [])].some(q => q.x > x0 - 8 && q.x < x1 + 8 && q.y > fy + 2 && q.y < y1 + 10)) return false;   // (but nothing under its floor, where its pit or pool is dug)
      if (this.lodestones.some(l => Math.abs(l.x - hx) < 104 + 110 && l.y > y0 - 90 && l.y < y1 + 60)) return false;
      for (let y = y0; y <= y1; y += 2) for (let x = x0; x <= x1; x += 2) if (FIXED[mat[y * w + x]] || mat[y * w + x] === M.BRICK) return false;
      return true;
    }
    buildChampionLairs() {
      const { w, mat } = this, R = makeRng(this.seed ^ 0x1a1125);
      this.champions = this.chooseChampions(); this.champLairs = [];
      const at = (x, y) => mat[y * w + x];
      const put = (x, y, m) => { const i = y * w + x; mat[i] = m; this.life[i] = 0; return i; };
      const fill = (x0, y0, x1, y1) => { for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (!FIXED[at(x, y)]) put(x, y, M.DIRT); };   // ground made sound under a feature
      const air = (x0, y0, x1, y1) => { let solid = 0; for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const q = at(x, y); if (FIXED[q]) return false; if (SOLID[q]) solid++; } return solid <= 0.06 * (x1 - x0 + 1) * (y1 - y0 + 1); };
      for (const c of this.champions) {
        const hm = this.enemyHomes[c.i], hx = Math.round(hm.x);
        if (!c.room) { this.champLairs.push({ kind: c.kind, band: c.band, i: c.i, x: hx, y: Math.round(hm.y), lx: hx, rx: hx, ok: false }); continue; }
        const fy = this.floorBelow(hx, Math.round(hm.y) - 6);
        // the room: an arch 98 either side and 66 high over a level floor 8 deep
        for (let y = fy - 70; y < fy; y++) for (let x = hx - 100; x <= hx + 100; x++) { const ex = (x - hx) / 98, ey = (y - (fy - 4)) / 66; if (ex * ex + ey * ey < 1 && !FIXED[at(x, y)]) put(x, y, M.EMPTY); }
        for (let y = fy; y < fy + 8; y++) for (let x = hx - 96; x <= hx + 96; x++) if (!SOLID[at(x, y)] && !FIXED[at(x, y)]) put(x, y, M.DIRT);
        const nearC = this.caches.filter(q => Math.abs(q.x - hx) < 132 && q.y > fy - 100 && q.y < fy + 66);
        for (let y = fy - 84; y <= fy + 50; y++) for (let x = hx - 116; x <= hx + 116; x++) if (STATE[at(x, y)] === ST.liquid) put(x, y, nearC.some(q => Math.abs(q.x - x) < 14 && y > q.y - 20 && y < q.y + 6) ? M.DIRT : M.ROCK);   // (a pool beside it would pour in: it is stone now; earth by a cache, v1.52, review: rock sealed one)
        hm.y = fy;
        // caches and the diggers' remains the room took the ground from are set down on its floor
        const inRoom = q => Math.abs(q.x - hx) < 100 && q.y > fy - 72 && q.y <= fy + 2;
        for (const q of this.caches) if (inRoom(q) && !q.sealed) q.y = this.floorBelow(q.x, q.y - 4 < fy - 70 ? fy - 70 : Math.min(q.y, fy) - 2);
        for (const e of this.echoes || []) if (inRoom(e)) { const d = this.decor.find(o => o.name === 'remains' && o.x === e.x - 6 && o.y === e.y - 5); e.y = this.floorBelow(e.x, Math.min(e.y, fy) - 2); if (d) d.y = e.y - 5; }
        const lx = hx - 90, rx = hx + 90;
        const L = { kind: c.kind, band: c.band, i: c.i, x: hx, y: fy, lx, rx };
        const spots = (n, gap) => { const out = []; for (let k = 0; k < n; k++) out.push(Math.round(hx + (k - (n - 1) / 2) * gap)); return out.filter(x => x > lx + 10 && x < rx - 10); };
        if (c.kind === 'warden') {   // a quarry: slabs of rock held up on wooden props; burn a prop and the slab comes down
          L.slabs = [];
          for (const sx of [hx - 46, hx + 46, hx - 70, hx + 70, hx - 30, hx + 30]) {
            if (L.slabs.length >= 2) break;
            const x0 = sx - 12, x1 = sx + 12; if (x0 < lx + 2 || x1 > rx - 2 || L.slabs.some(S => x0 < S.x1 + 8 && x1 > S.x0 - 8) || !air(x0 - 2, fy - 46, x1 + 2, fy - 1)) continue;
            const S = { x0, x1, y0: fy - 40, y1: fy - 36, props: [] };
            for (let y = fy - 40; y <= fy - 36; y++) for (let x = x0; x <= x1; x++) put(x, y, M.ROCK);
            for (const px of [x0 + 1, x1 - 3]) for (let y = fy - 35; y < fy; y++) for (let x = px; x < px + 3; x++) S.props.push(put(x, y, M.WOOD));
            L.slabs.push(S);
          }
          L.ok = L.slabs.length > 0;
        } else if (c.kind === 'moth') {   // a gallery of old lamps: she hides among them; douse them to find her
          L.lamps = [];
          for (const x of spots(5, Math.max(24, Math.min(46, (rx - lx - 30) / 4)))) {
            let y = fy - 12; while (y > fy - 110 && !SOLID[at(x, y)]) y--;
            if (y <= fy - 110 || FIXED[at(x, y)] || y > fy - 30) continue;
            for (let k = -1; k <= 1; k++) if (SOLID[at(x + k, y)] && !FIXED[at(x + k, y)]) put(x + k, y, M.WOOD);
            const d = { kind: 'lamp', x, y: y + 10, hold: [x, y], lit: 1, lairLamp: true }; this.decor.push(d); L.lamps.push(d);
          }
          L.ok = L.lamps.length >= 3;
        } else if (c.kind === 'delver') {   // a pit of loose earth in a ring of hardstone: water turns it to mud, and she cannot swim mud
          const x0 = hx - 28, x1 = hx + 28, D = 20;
          { for (let y = fy; y <= fy + D + 4; y++) for (let x = x0 - 4; x <= x1 + 4; x++) if (!FIXED[at(x, y)]) put(x, y, x >= x0 && x <= x1 && y < fy + D ? M.EARTH : M.HARDSTONE);
            L.pit = { x0, x1, y0: fy, y1: fy + D }; hm.y = fy + 12; L.ok = true;
          }
        } else if (c.kind === 'shade') {   // a hall of crystal: it steps out of reflections; break them and it has fewer places to come from
          L.mirrors = [];
          for (const x of spots(6, Math.max(22, Math.min(40, (rx - lx - 24) / 5)))) {
            if (Math.abs(x - hx) < 12 || !air(x - 4, fy - 12, x + 4, fy - 1)) continue;
            const cells = []; for (let y = fy - 10; y < fy; y++) { const hw = Math.round(1 + (y - (fy - 10)) * 0.35); for (let xx = x - hw; xx <= x + hw; xx++) if (at(xx, y) === M.EMPTY) cells.push(put(xx, y, M.CRYSTAL)); }
            L.mirrors.push({ x, y: fy - 5, cells });
          }
          L.ok = L.mirrors.length >= 3;
        } else if (c.kind === 'urchin') {   // a flooded gallery: lightning into the water finds it wherever it is
          const x0 = hx - 36, x1 = hx + 36, D = 18;
          { for (let y = fy; y <= fy + D + 3; y++) for (let x = x0 - 3; x <= x1 + 3; x++) if (!FIXED[at(x, y)]) put(x, y, x >= x0 && x <= x1 && y < fy + D ? M.WATER : M.ROCK);
            L.pool = { x0, x1, y0: fy, y1: fy + D }; hm.y = fy + 14; L.ok = true;
          }
        } else if (c.kind === 'wraith') {   // an ash furnace: light its coal and it can no longer hide in the walls
          const x0 = hx - 26, x1 = hx + 26;
          { fill(x0, fy, x1, fy + 8);
            L.bed = []; for (let y = fy; y < fy + 6; y++) for (let x = x0; x <= x1; x++) L.bed.push(put(x, y, M.COAL));
            for (const [a, b] of [[x0 - 5, x0 - 1], [x1 + 1, x1 + 5]]) for (let y = fy - 4; y < fy; y++) for (let x = a; x <= b; x++) put(x, y, M.BRICK);
            this.decor.push({ kind: 'art', name: 'furnace', x: hx - 8, y: fy - 22 });
            L.ok = true;
          }
        } else if (c.kind === 'boar') {   // a drop spanned by a wooden bridge: burn it under the Tusk as it charges
          const x0 = hx - 30, x1 = hx + 30, D = 30;
          { for (let y = fy; y <= fy + D + 6; y++) for (let x = x0 - 3; x <= x1 + 3; x++) if (!FIXED[at(x, y)]) put(x, y, y < fy + 4 ? M.WOOD : x >= x0 && x <= x1 && y < fy + D + 4 ? M.EMPTY : M.ROCK);
            L.drop = { x0, x1, y0: fy + 4, y1: fy + D + 4 }; L.ok = true;
            // (v1.53, audit: what was set down over the drop stood on the bridge and hung in the air once it burned: it goes to the floor beside it)
            const off = q => q.x >= x0 - 6 && q.x <= x1 + 6 && q.y >= fy - 2 && q.y <= fy + 2;
            for (const q of this.caches) if (off(q) && !q.sealed) { q.x = q.x < hx ? x0 - 10 : x1 + 10; q.y = this.floorBelow(q.x, fy - 4); }
            for (const e of this.echoes || []) if (off(e)) { const d = this.decor.find(o => o.name === 'remains' && o.x === e.x - 6 && o.y === e.y - 5); e.x = e.x < hx ? x0 - 16 : x1 + 16; e.y = this.floorBelow(e.x, fy - 4); if (d) { d.x = e.x - 6; d.y = e.y - 5; } }
          }
        } else if (c.kind === 'lasher') {   // a thicket that grows back: burn it back to reach the Strangler
          L.thicket = [];
          for (const x of [hx - 18, hx + 18, hx - 34, hx + 34, hx - 50, hx + 50]) {
            if (x < lx + 6 || x > rx - 6) continue;
            const tall = 24 + Math.floor(R() * 12); if (!air(x - 2, fy - tall, x + 3, fy - 1)) continue;
            for (let y = fy - tall; y < fy; y++) { const sw = Math.round(Math.sin(y * 0.4 + x) * 1.2); for (let xx = x - 1 + sw; xx <= x + 2 + sw; xx++) if (at(xx, y) === M.EMPTY) L.thicket.push(put(xx, y, M.WOOD)); }
          }
          L.ok = L.thicket.length > 150;
        } else if (c.kind === 'mender') {   // a garden of glowing beds: the Gardener heals from them; flood or burn them
          L.beds = [];
          for (const x of spots(3, 40)) { fill(x - 9, fy, x + 9, fy + 6); const cells = []; for (let y = fy; y < fy + 4; y++) for (let xx = x - 9; xx <= x + 9; xx++) cells.push(put(xx, y, M.MOSS)); L.beds.push({ x, y: fy, cells }); }
          L.ok = L.beds.length >= 2;
        }
        this.champLairs.push(L);
      }
    }

    // v1.50 (plan step 8): one great landmark a band. The diggers' town (houses of brick in the chambers round the waking
    // hall), the Sunless Sea (a lake in the second band, the King's two sunken rooms on its floor,
    // reached only with the Tide stone), the Bone Orchard (giant ribcages overgrown with roots in the third band). Each is
    // built on a chamber's floor where it fits clear of every lock, Lodestone, arena, lair and the bedrock. (The lake is 280
    // across and 50 deep, the orchard 220 across.)
    siteOK(x, fy, b, half, up, down, dry) {   // (dry: no remains anywhere in it: a lake would put them under water)
      const { w, mat } = this, D = KData.deep, x0 = x - half - 6, x1 = x + half + 6, y0 = fy - up - 8, y1 = fy + down + 8;
      if (x0 < 40 || x1 > w - 40 || y0 < this.bandTop(b) + 30 || y1 > this.bandTop(b) + D.band - D.floor - 30) return false;
      if (this.hall && x1 > this.hall.x0 - 40 && x0 < this.hall.x1 + 40 && y0 < this.hall.floor + 60 && y1 > this.hall.floor - 160) return false;
      for (const L of this.lairs) if (Math.abs(L.x - x) < L.rx * 1.3 + half + 60 && fy + down > L.y - (L.chamber ? 420 : L.ry * 2.4) - 60 && y0 < L.y + L.ry * 2 + 40) return false;
      if ((this.barriers || []).some(q => q.x > x0 - 30 && q.x < x1 + 30 && q.y > y0 - 30 && q.y < y1 + 30)) return false;
      if ([...this.caches, ...(this.echoes || [])].some(q => q.x > x0 - 8 && q.x < x1 + 8 && q.y > fy + 3 && q.y < y1 + 10)) return false;   // (one under its floor; those above are set down on it)
      if (dry && (this.echoes || []).some(q => Math.abs(q.x - x) < half + 12 && q.y > y0 - 8 && q.y < y1 + 10)) return false;
      if (this.lodestones.some(l => Math.abs(l.x - x) < half + 110 && l.y > y0 - 90 && l.y < y1 + 60)) return false;
      if ((this.champLairs || []).some(L => L.ok && Math.abs(L.x - x) < half + 130 && L.y > y0 - 100 && L.y < y1 + 100)) return false;
      if ((this.landmarks || []).some(L => Math.abs(L.x - x) < half + L.half + 40 && Math.abs(L.y - fy) < up + 120)) return false;
      for (let y = y0; y <= y1; y += 2) for (let xx = x0; xx <= x1; xx += 2) if (FIXED[mat[y * w + xx]] || mat[y * w + xx] === M.BRICK) return false;
      return true;
    }
    // caches and the diggers' remains a room took the ground from are set down on its floor
    reseat(x, fy, half, up) { for (const q of this.caches) if (Math.abs(q.x - x) < half + 4 && q.y > fy - up - 4 && q.y <= fy + 2 && !q.sealed) q.y = this.floorBelow(q.x, Math.min(q.y, fy) - 2);
      for (const e of this.echoes || []) if (Math.abs(e.x - x) < half + 4 && e.y > fy - up - 4 && e.y <= fy + 2) { const d = this.decor.find(o => o.name === 'remains' && o.x === e.x - 6 && o.y === e.y - 5); e.y = this.floorBelow(e.x, Math.min(e.y, fy) - 2); if (d) d.y = e.y - 5; } }
    buildLandmarks() {
      const { w, mat } = this, nodes = this.nodes, R = makeRng(this.seed ^ 0x1a2d3a);
      this.landmarks = [];
      const at = (x, y) => mat[y * w + x], put = (x, y, m) => { const i = y * w + x; if (FIXED[mat[i]]) return i; mat[i] = m; this.life[i] = 0; return i; };
      const arch = (x, fy, rx, ry) => { for (let y = fy - ry - 8; y < fy + 2; y++) for (let xx = x - rx - 8; xx <= x + rx + 8; xx++) { const ex = (xx - x) / rx, ey = (y - fy) / ry, d = ex * ex + ey * ey; if (d < 1) { if (y < fy) put(xx, y, M.EMPTY); } else if (d < 1.3 && STATE[at(xx, y)] === ST.liquid) put(xx, y, M.ROCK); } };   // (v1.53: a pool the arch cuts would pour in: its edge is stone)
      const floor = (x, fy, half, d) => { for (let y = fy; y < fy + d; y++) for (let xx = x - half; xx <= x + half; xx++) if (!SOLID[at(xx, y)]) put(xx, y, M.DIRT); };
      const reseat = (x, fy, half, up) => this.reseat(x, fy, half, up);
      const cand = (b, lo, hi, minR) => nodes.filter(n => n.band === b && !n.hub && !n.lair && n.rx >= minR && n.y > this.bandTop(b) + lo && n.y < this.bandTop(b) + hi);
      const D = KData.deep;
      // 1. the diggers' town: three houses of brick, each with two doors and a lamp, in the chambers nearest the waking hall
      { const hub = this.hub, houses = [];
        const list = cand(0, 40, D.band * 0.5, 26).map(n => ({ n, d: Math.hypot(n.x - hub.x, n.y - hub.y) })).filter(o => o.d > 200 && o.d < 900).sort((a, c) => a.d - c.d);
        for (const { n } of list) {
          if (houses.length >= 3) break;
          const x = Math.round(n.x), fy = this.floorBelow(x, Math.round(n.y));
          if (fy - n.y > n.ry + 8 || !this.siteOK(x, fy, 0, 24, 34, 4)) continue;
          arch(x, fy, 30, 34); floor(x, fy, 22, 4); reseat(x, fy, 30, 34);
          const x0 = x - 17, x1 = x + 17, top = fy - 26;
          for (let y = top; y < fy; y++) for (let xx = x0; xx <= x1; xx++) { const wall = xx <= x0 + 1 || xx >= x1 - 1, roof = y <= top + 2; if (roof || (wall && y < fy - 18)) put(xx, y, M.BRICK); else put(xx, y, M.EMPTY); }
          for (let xx = x0 - 3; xx <= x1 + 3; xx++) put(xx, top, M.BRICK);   // the eaves
          this.decor.push({ kind: 'lamp', x, y: top + 9, hold: [x, top + 2] }); put(x, top + 2, M.WOOD);
          this.decor.push({ kind: 'banner', x: x0 - 1, y0: top + 3, len: 12, col: [120, 46, 52], seed: x });
          houses.push({ x, y: fy });
        }
        if (houses.length) this.landmarks.push({ kind: 'town', band: 0, x: houses[0].x, y: houses[0].y, half: 30, houses }); }
      // 2. the Sunless Sea: a lake under a high arch; its two sunken rooms are tide wells' caches (a current up them)
      { for (const list of [cand(1, 100, D.band * 0.75, 22), cand(1, 60, D.band * 0.9, 14)]) for (const [RX, UP, DN] of [[140, 58, 50], [110, 52, 44], [80, 46, 36]]) for (const n of list.sort((a, c) => (c.rx * c.ry) - (a.rx * a.ry))) {   // (a smaller lake where the larger fits nowhere; v1.53: then smaller chambers, deeper in the band)
          if (this.landmarks.some(L => L.kind === 'sea')) break;
          const x = Math.round(n.x), fy = this.floorBelow(x, Math.round(n.y));
          if (fy - n.y > n.ry + 8 || !this.siteOK(x, fy, 1, RX, UP, DN, true)) continue;
          arch(x, fy, RX, UP); reseat(x, fy, RX, UP);
          for (let y = fy; y < fy + DN + 8; y++) for (let xx = x - RX - 8; xx <= x + RX + 8; xx++) {   // the basin: water inside, sound stone round it (a tunnel that met it below the water is closed there)
            const ex = (xx - x) / RX, ey = (y - fy) / DN, d = ex * ex + ey * ey;
            if (d < 1) put(xx, y, M.WATER); else if (d < 1.18 && !SOLID[at(xx, y)]) put(xx, y, M.ROCK); else if (d < 1.18 && STATE[at(xx, y)] === ST.liquid) put(xx, y, M.ROCK);
          }
          const rooms = [];
          for (const f of [-0.45, 0.4]) {
            const cx = Math.round(x + f * RX), bot = this.floorBelow(cx, fy + 2);
            for (let y = bot - 19; y < bot; y++) for (const sx of [cx - 14, cx + 13]) for (let xx = sx; xx < sx + 2; xx++) put(xx, y, M.BRICK);   // a sunken room: two brick piers and a lintel, room for a golem between
            for (let xx = cx - 16; xx <= cx + 16; xx++) for (let y = bot - 21; y < bot - 19; y++) put(xx, y, M.BRICK);
            const ci = this.caches.length; this.caches.push({ id: ci, x: cx, y: bot, kind: 'sunken room', level: this.levelAt(cx, bot), sealed: 'tide' });
            this.barriers.push({ kind: 'tide', power: 'tide', x: cx, y: bot - 8, band: 1, cache: ci, box: [cx - 12, fy - 2, cx + 12, bot], sea: true });
            rooms.push({ x: cx, y: bot });
          }
          this.landmarks.push({ kind: 'sea', band: 1, x, y: fy, half: RX, rooms });
          break;
        } }
      // 3. the Bone Orchard: three giant ribcages over a level floor, roots grown through them
      { for (const n of cand(2, 100, D.band * 0.75, 22).sort((a, c) => (c.rx - a.rx))) {
          const x = Math.round(n.x), fy = this.floorBelow(x, Math.round(n.y)), RX = 110, UP = 66;
          if (fy - n.y > n.ry + 8 || !this.siteOK(x, fy, 2, RX, UP, 6)) continue;
          arch(x, fy, RX, UP); floor(x, fy, RX - 4, 6); reseat(x, fy, RX, UP);
          for (const off of [-66, 0, 66]) {
            const cx = x + off, sy = fy - 48;
            for (let xx = cx - 28; xx <= cx + 28; xx++) for (let y = sy - 1; y <= sy + 1; y++) put(xx, y + Math.round(Math.sin((xx - cx) / 9) * 1.5), M.BONE);   // the spine
            for (let k = 0; k < 6; k++) { const rx = cx - 24 + k * 9 + (k > 2 ? 4 : 0); for (let t = 0; t <= 26; t++) { const xx = rx + Math.round(Math.sin(t / 26 * Math.PI) * 5), y = sy + 1 + t; put(xx, y, M.BONE); put(xx + 1, y, M.BONE); } }   // ribs, bowed, ending well above a golem's head
            for (let y = sy - 6; y <= sy + 4; y++) for (let xx = cx + 28; xx <= cx + 38; xx++) if (Math.hypot(xx - cx - 33, y - sy + 1) < 5.5) put(xx, y, M.BONE);   // the skull
            for (let r = 0; r < 2; r++) { let rx = cx - 20 + R() * 40, ry = sy - 2; for (let s = 0; s < 40; s++) { rx += (R() - 0.5) * 3; ry += 0.6 + R() * 0.5; const xx = Math.round(rx), y = Math.round(ry); if (y >= fy - 1) break; if (at(xx, y) === M.EMPTY) put(xx, y, M.WOOD); if (at(xx + 1, y) === M.EMPTY) put(xx + 1, y, M.WOOD); } }   // roots
          }
          this.landmarks.push({ kind: 'orchard', band: 2, x, y: fy, half: RX });
          break;
        } }
    }

    // v1.51 (plan step 8): the planned surprises (what each does is in game.surprisesTick and openCache).
    //   The bait (first band): a rich cache in a dead end under a heap of loose earth held up on a plank. Opening it pulls
    //     the plank away and the earth comes down.
    //   The dam (first band): a room of water held back by a brick dam; a cache stands on the dam, and opening it breaks
    //     the dam and floods the way beyond, for good.
    //   The dark (second band): a chamber hung with lamps; the first time a golem comes in, every one goes out at once.
    //   The Burrower (first and second bands, two places each): something huge moves through the earth there. A golem who
    //     stays in one is hunted: the ground shakes where it stands, then the thing bursts up through it. Standing on or
    //     against hardstone, which it cannot pass, is safe; each place has two patches of it in its floor.
    buildSurprises() {
      const { w, mat } = this, R = makeRng(this.seed ^ 0x5b7a15), D = KData.deep;
      const at = (x, y) => mat[y * w + x], put = (x, y, m) => { const i = y * w + x; if (FIXED[mat[i]]) return i; mat[i] = m; this.life[i] = 0; return i; };
      this.surprises = { bait: null, dam: null, dark: null, burrows: [] };
      // the bait: a dead end of the first band, its cache under a plank with earth piled on it to the roof
      for (const c of this.caches.filter(q => !q.sealed && !q.dam && this.bandAt(q.y) === 0 && q.y > this.bandTop(0) + 200).sort((a, b) => (a.dead != null ? 0 : 1) - (b.dead != null ? 0 : 1) || a.id - b.id)) {   // (a dead end's first)
        const x0 = c.x - 15, x1 = c.x + 15, py = c.y - 20;
        let clear = true; for (let y = py - 50; y < c.y; y++) for (let x = x0 - 2; x <= x1 + 2; x++) if (FIXED[at(x, y)] || STATE[at(x, y)] === ST.liquid) clear = false;
        let roof = py - 1; while (roof > py - 60 && !SOLID[at(c.x, roof)]) roof--;
        if ((this.echoes || []).some(e => e.x > x0 - 12 && e.x < x1 + 12 && e.y > py - 64 && e.y < c.y + 4)) clear = false;   // (never over the diggers' remains)
        if (!clear || roof <= py - 60 || roof > py - 6) continue;
        const plank = []; for (let x = x0; x <= x1; x++) for (let y = py; y < py + 3; y++) plank.push(put(x, y, M.WOOD));
        for (let y = roof + 1; y < py; y++) for (let x = x0; x <= x1; x++) if (at(x, y) === M.EMPTY) put(x, y, M.EARTH);
        for (let y = py + 3; y < c.y; y++) for (let x = c.x - 6; x <= c.x + 6; x++) if (SOLID[at(x, y)] && !FIXED[at(x, y)]) put(x, y, M.EMPTY);   // room under it
        c.bait = true; c.level += 3; this.surprises.bait = { cache: c.id, plank, x: c.x, y: py };
        break;
      }
      // the dam: a room in the first band's lower half, water to the left of a brick wall, a cache on the wall
      const S = this.surprises, baitIn = (x, fy, half, up) => S.bait && Math.abs(S.bait.x - x) < half + 24 && S.bait.y > fy - up - 70 && S.bait.y < fy + 40;   // (v1.53: a room never carves the bait away)
      for (const [lo, minR] of [[0.4, 26], [0.25, 22], [0.12, 16]]) { if (S.dam) break;   // (v1.53: a looser second pass where the first finds no room)
      for (const n of this.nodes.filter(q => q.band === 0 && !q.hub && !q.lair && q.rx >= minR && q.y > this.bandTop(0) + D.band * lo).sort((a, b) => (b.rx - a.rx) || (a.x - b.x))) {
        const x = Math.round(n.x), fy = this.floorBelow(x, Math.round(n.y));
        if (fy - n.y > n.ry + 8 || !this.siteOK(x, fy, 0, 64, 44, 4, true) || baitIn(x, fy, 64, 44)) continue;
        for (let y = fy - 46; y < fy; y++) for (let xx = x - 66; xx <= x + 66; xx++) { const ex = (xx - x) / 64, ey = (y - fy) / 44; if (ex * ex + ey * ey < 1) put(xx, y, M.EMPTY); }
        for (let y = fy; y < fy + 6; y++) for (let xx = x - 62; xx <= x + 62; xx++) if (!SOLID[at(xx, y)]) put(xx, y, M.ROCK);
        for (let y = fy - 30; y < fy + 4; y++) for (let xx = x - 80; xx < x + 18; xx++) { const ex = (xx - x) / 64, ey = Math.min(0, y - fy) / 44, d = ex * ex + ey * ey; if ((d >= 1 || y >= fy) && d < 1.45 && !SOLID[at(xx, y)]) put(xx, y, M.DIRT); }   // (v1.53, audit: the water side is lined, so it stays behind the dam until it breaks; earth, so no way is sealed)
        this.reseat(x, fy, 64, 44);
        const dx = x + 18, top = fy - 26, dam = [];
        for (let y = top; y < fy; y++) for (let xx = dx; xx < dx + 5; xx++) dam.push(put(xx, y, M.BRICK));
        for (let y = top + 3; y < fy; y++) for (let xx = x - 64; xx < dx; xx++) { const ex = (xx - x) / 64, ey = (y - fy) / 44; if (ex * ex + ey * ey < 1 && at(xx, y) === M.EMPTY) put(xx, y, M.WATER); }
        const ci = this.caches.length; this.caches.push({ id: ci, x: dx + 2, y: top, kind: 'dam', level: this.levelAt(dx, top) + 2, dam: true });
        this.surprises.dam = { cache: ci, cells: dam, x: dx + 2, y: top };
        this.landmarks.push({ kind: 'dam', band: 0, x, y: fy, half: 64 });
        break;
      } }
      // the dark: a chamber of the second band hung with four to six lamps (six are tried; one with no roof in reach is left out)
      for (const [minR, hi] of [[34, 0.7], [28, 0.85]]) { if (S.dark) break;
      for (const n of this.nodes.filter(q => q.band === 1 && !q.hub && !q.lair && q.rx >= minR && q.y > this.bandTop(1) + 150 && q.y < this.bandTop(1) + D.band * hi).sort((a, b) => b.rx - a.rx)) {
        const x = Math.round(n.x), fy = this.floorBelow(x, Math.round(n.y));
        if (fy - n.y > n.ry + 8 || !this.siteOK(x, fy, 1, 50, 30, 4)) continue;
        const lamps = [];
        for (let k = -2.5; k <= 2.5; k += 1) { const lx = Math.round(x + k * Math.min(22, n.rx * 0.35)); let y = fy - 12; while (y > fy - 90 && !SOLID[at(lx, y)]) y--; if (y <= fy - 90 || y > fy - 26 || FIXED[at(lx, y)]) continue; put(lx, y, M.WOOD); const d = { kind: 'lamp', x: lx, y: y + 9, hold: [lx, y], lit: 1, darkLamp: true }; this.decor.push(d); lamps.push(d); }
        if (lamps.length < 4) continue;
        this.surprises.dark = { x, y: fy, r: Math.max(60, n.rx + 30), lamps };
        break;
      } }
      // the other golem (second band): a room of its own, where it stands as if asleep
      for (const [lo, hi, minR, far] of [[0.3, 0.8, 24, 300], [0.15, 0.9, 16, 200]]) { if (S.golem) break;   // (v1.53, audit: it was missing from about one world in eight; a looser second pass)
      for (const n of this.nodes.filter(q => q.band === 1 && !q.hub && !q.lair && q.rx >= minR && q.y > this.bandTop(1) + D.band * lo && q.y < this.bandTop(1) + D.band * hi).sort((a, b) => b.rx - a.rx)) {
        const x = Math.round(n.x), fy = this.floorBelow(x, Math.round(n.y));
        if (fy - n.y > n.ry + 8 || !this.siteOK(x, fy, 1, 70, 44, 4) || (this.champLairs || []).some(L => Math.hypot(L.x - x, L.y - fy) < far)) continue;
        if (S.dark && Math.hypot(S.dark.x - x, S.dark.y - fy) < S.dark.r + 90) continue;   // (never over the dark's lamps)
        for (let y = fy - 46; y < fy; y++) for (let xx = x - 72; xx <= x + 72; xx++) { const ex = (xx - x) / 70, ey = (y - fy) / 44; if (ex * ex + ey * ey < 1) put(xx, y, M.EMPTY); }
        for (let y = fy; y < fy + 6; y++) for (let xx = x - 68; xx <= x + 68; xx++) if (!SOLID[at(xx, y)]) put(xx, y, M.SLAB);
        this.reseat(x, fy, 70, 44);
        this.enemyHomes.push({ x, y: fy, kind: 'hollow', level: this.levelAt(x, fy) + 1, biome: this.regionAt(x, fy, this.seed), hollow: true });
        this.surprises.golem = { x, y: fy };
        break;
      } }
      // the Burrower's grounds: two in each of the first two bands, in the middle of the band, in soft ground
      for (let b = 0; b < 2; b++) {
        let made = 0;
        for (const [lo, hi] of [[0.25, 0.75], [0.12, 0.88]]) for (const n of this.nodes.filter(q => q.band === b && !q.hub && !q.lair && !q.arrival && q.y > this.bandTop(b) + D.band * lo && q.y < this.bandTop(b) + D.band * hi).sort((a, c) => ((a.x * 13 + a.y * 7) % 101) - ((c.x * 13 + c.y * 7) % 101))) {   // (v1.53: a wider window where the middle has too little room)
          if (made >= 2) break;
          if (this.burrowsNear(n.x, n.y, 500) || this.lodestones.some(l => Math.hypot(l.x - n.x, l.y - n.y) < 220) || (this.champLairs || []).some(L => L.ok && Math.hypot(L.x - n.x, L.y - n.y) < 250)) continue;
          if (!this.burrowClear(Math.round(n.x), this.floorBelow(Math.round(n.x), Math.round(n.y)))) continue;   // (v1.53, audit: it hunted golems in the other golem's hall, the dark, the landmarks and an arena)
          let soft = 0, all = 0; for (let y = n.y - 80; y < n.y + 80; y += 4) for (let x = n.x - 120; x < n.x + 120; x += 4) { const q = at(Math.round(x), Math.round(y)); if (SOLID[q]) { all++; if (q === M.DIRT || q === M.EARTH) soft++; } }
          if (!all || soft < all * 0.6) continue;
          // and a seam of hardstone in its floor here and there, to stand against
          const fy = this.floorBelow(Math.round(n.x), Math.round(n.y));
          for (const ox of [-60, 60]) { const sx = Math.round(n.x + ox), sy = this.floorBelow(sx, fy - 30); if (Math.abs(sy - fy) > 40) continue; for (let y = sy; y < sy + 4; y++) for (let x = sx - 7; x <= sx + 7; x++) if (SOLID[at(x, y)] && !FIXED[at(x, y)]) put(x, y, M.HARDSTONE); }   // (a patch of floor to stand on)
          this.surprises.burrows.push({ x: Math.round(n.x), y: fy, r: 170, band: b }); made++;
        }
      }
    }
    // a Burrower ground (radius 170) keeps clear of every other planned place
    burrowClear(x, y) {
      const S = this.surprises, R = 170;
      if (S.golem && Math.hypot(S.golem.x - x, S.golem.y - y) < R + 110) return false;
      if (S.dark && Math.hypot(S.dark.x - x, S.dark.y - y) < R + S.dark.r + 20) return false;
      if (S.bait && Math.hypot(S.bait.x - x, S.bait.y - y) < R + 30) return false;
      for (const L of this.landmarks || []) for (const q of L.houses || [L]) if (Math.abs(q.x - x) < R + (L.houses ? 30 : L.half) + 20 && Math.abs(q.y - y) < R + 70) return false;
      for (const L of this.lairs) if (Math.abs(L.x - x) < R + L.rx * 1.3 && Math.abs(L.y - y) < R + L.ry * 2.4) return false;
      return true;
    }
    burrowsNear(x, y, d) { return this.surprises && this.surprises.burrows.some(B => Math.hypot(B.x - x, B.y - y) < d); }

    // ---------- the deep world (v2.0, DESIGN.md "The deep world: plan") ----------
    // Lodestones, eight a band: band 1's first is the waking hall's; then where each band is entered, one by each arena's
    // door, and the rest along the main ways and through the band, 250 apart, never near the arena or the floor.
    placeDeepStones(nodes, stoneIn, dry) {
      if (this.lodestones[0]) this.lodestones[0].band = 0;
      const D = KData.deep, far = (b, sp) => this.lodestones.every(l => Math.hypot(l.x - sp.x, l.y - sp.y) >= 250);
      const ok = (b, sp) => sp && sp.y < this.bandTop(b) + D.band - D.floor - 90 && !this.lairs.some(L => Math.abs(sp.x - L.x) < L.rx * 1.2 + 120 && sp.y > L.y - L.ry * 2.4 && sp.y < L.y + L.ry * 2.4)
        && !this.lairs.some(L => L.chamber && sp.x > L.chamber.x0 - 70 && sp.x < L.chamber.x1 + 70 && sp.y > L.chamber.top - 50 && sp.y < L.chamber.floor + 30) && far(b, sp);   // (v1.41: nor in the Heartroot's tall shaft)
      for (let b = 0; b < 3; b++) {
        const L = this.lairs[b], mine = n => n.band === b && !n.hub && !n.lair, toL = n => Math.hypot(n.x - L.x, n.y - L.y);
        const order = [...nodes.filter(n => mine(n) && n.arrival), ...nodes.filter(n => mine(n) && n.way != null).sort((p, q) => toL(p) - toL(q)).slice(0, 3),
          ...nodes.filter(n => mine(n) && n.way != null).sort((p, q) => p.y - q.y), ...nodes.filter(n => mine(n) && n.way == null && !n.arrival).sort((p, q) => (p.x * 7 + p.y * 13) % 97 - (q.x * 7 + q.y * 13) % 97)];
        let door = false;
        for (const n of order) {
          if (this.lodestones.filter(l => l.band === b).length >= D.lodestones) break;
          let sp = stoneIn(n, n.arrival ? 40 : 14, n.arrival ? 12 : 16);
          if (n.arrival && !ok(b, sp)) sp = { x: Math.round(n.x), y: this.floorBelow(n.x, n.y) };   // where a band is entered always has one (its pavilion clears the room)
          if (!n.arrival && !ok(b, sp)) continue;
          const l = { id: this.lodestones.length, x: sp.x, y: sp.y, band: b };
          if (n.arrival) l.arrival = true; else if (!door && n.way != null && toL(n) < 700) { l.door = true; door = true; }
          this.lodestones.push(l);
        }
        if (!door) { const near = this.lodestones.filter(l => l.band === b && !l.arrival).sort((p, q) => toL(p) - toL(q))[0]; if (near && toL(near) < 800) near.door = true; }   // v1.41: when no stone on the main way lies near (the Heartroot's tall shaft keeps them off), the band's nearest
      }
      if (this.lodestones[0]) this.lodestones[0].band = 0;
    }
    bandAt(y) { const D = KData.deep; return Math.max(0, Math.min(2, Math.floor((y - D.top) / D.band))); }
    bandTop(b) { return KData.deep.top + b * KData.deep.band; }
    // which of the nine regions: the band by depth, then its three in depth order, with a wavy boundary
    regionAt(x, y, s) {
      const D = KData.deep; if (y < D.top) return 0;
      const b = this.bandAt(y), t = (y - this.bandTop(b)) / D.band + (noise(x, y, 150, s + 31) - 0.5) * 0.16 + (noise(x, y, 40, s + 32) - 0.5) * 0.05;
      return b * 3 + (t < D.breaks[0] ? 0 : t < D.breaks[1] ? 1 : 2);
    }
    // Three bands one under another, each from its own stream of chance (so tuning one does not reshuffle another).
    // In each, two main ways wander down from where the band is entered to its arena, swinging from side to side;
    // chambers fill the width; tunnels join them in a tree that never goes through the arena, with loops.
    layoutDeep(R, s) {
      const { w, h } = this, mat = this.mat, C = KData.cave, D = KData.deep, A = D.arena;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const n = noise(x, y, 95, s + 1) * 0.65 + noise(x, y, 24, s + 2) * 0.35;
        mat[y * w + x] = n > 0.66 ? M.ROCK : M.DIRT;
      }
      const bw = w >> 4, bh = h >> 4; this.bw = bw; this.biomeMap = new Uint8Array(bw * bh);
      for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) this.biomeMap[by * bw + bx] = this.regionAt(bx * 16 + 8, by * 16 + 8, s);
      const disc = (cx, cy, r, m) => {
        for (let y = Math.floor(cy - r); y <= cy + r; y++) for (let x = Math.floor(cx - r); x <= cx + r; x++) {
          if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) continue;
          const dx = x - cx, dy = y - cy; if (dx * dx + dy * dy <= r * r) mat[y * w + x] = m;
        }
      };
      const hub = { x: w >> 1, y: D.top + 74, rx: 110, ry: 44, hub: true, band: 0 };
      this.hub = hub;
      const nodes = [hub], edges = [];
      this.lairs = []; this.gates = [];
      let entry = hub;
      for (let b = 0; b < 3; b++) {
        const Rb = makeRng((this.seed ^ Math.imul(b + 1, 0x51ed270b)) >>> 0), y0 = this.bandTop(b), yFloor = y0 + D.band - D.floor;
        const ar = { x: Math.round(w * 0.28 + Rb() * w * 0.44), y: Math.round(yFloor - A.ry * 1.9 - 16), rx: A.rx, ry: A.ry, lair: true, band: b };
        const band = [entry];
        if (entry !== hub) nodes.push(entry);
        const up = KData.acts[b].boss === 'heartroot' ? 330 : ar.ry * 2.2;   // (v1.45, review: the Heartroot's shaft is 300 tall, and swallowed the chambers made where it stands)
        const keepOut = (x, y) => (Math.abs(x - ar.x) < ar.rx * 1.7 && y > ar.y - up) || (b === 0 && Math.abs(x - hub.x) < 220 && y < hub.y + 100) || (b > 0 && Math.hypot(x - entry.x, y - entry.y) < 140);
        const idx = n => nodes.indexOf(n), have = new Set(), key = (a, c) => a < c ? a + ',' + c : c + ',' + a;
        const dd = (p, q) => Math.hypot(p.x - q.x, (p.y - q.y) * 1.2);
        const link = (p, q, main) => { const a = idx(p), c = idx(q), k = key(a, c); if (have.has(k)) return; have.add(k); edges.push({ a, b: c, d: dd(p, q), main, band: b }); };
        if (D.layout === 'web') this.webBand(b, Rb, entry, ar, band, nodes, edges, keepOut, link, dd);
        else {
          const ways = [[], []];
          ways.forEach((way, k) => {
            for (let i = 1; i <= 6; i++) {
              const left = (i + k) % 2 === 0, y = entry.y + (ar.y - 70 - entry.y) * i / 7 + (Rb() - 0.5) * 50;
              const x = left ? 150 + Rb() * (w * 0.4 - 150) : w * 0.6 + Rb() * (w * 0.4 - 150);
              const n = { x, y, rx: 34 + Rb() * 34, ry: 20 + Rb() * 16, band: b, way: k };
              way.push(n); nodes.push(n); band.push(n);
            }
          });
          nodes.push(ar); band.push(ar);
          for (let tries = 0; tries < 8000 && band.length < D.chambers; tries++) {
            const x = 110 + Rb() * (w - 220), y = y0 + 60 + Rb() * (yFloor - 110 - y0 - 60);
            if (keepOut(x, y) || band.some(n => Math.hypot(n.x - x, (n.y - y) * 1.3) < D.spacing)) continue;
            const n = { x, y, rx: 30 + Rb() * 40, ry: 20 + Rb() * 20, band: b }; nodes.push(n); band.push(n);
          }
          for (const way of ways) { let prev = entry; for (const n of way) { link(prev, n, true); prev = n; } link(prev, ar, true); }
          link(ways[0][2], ways[1][2], true); link(ways[0][4], ways[1][4], true);   // the two ways meet twice
          const inTree = new Set([entry, ...ways[0], ...ways[1], ar]);
          while (inTree.size < band.length) {
            let best = null;
            for (const p of inTree) { if (p === ar) continue; for (const q of band) { if (inTree.has(q)) continue; const d = dd(p, q); if (!best || d < best.d) best = { p, q, d }; } }
            inTree.add(best.q); link(best.p, best.q, false);
          }
          for (const p of band) {
            if (p === ar || p === entry) continue;
            const near = band.filter(q => q !== p && q !== ar && q !== entry).sort((q1, q2) => dd(p, q1) - dd(p, q2) || idx(q1) - idx(q2)).slice(0, 3);
            for (const q of near) if (dd(p, q) < 330 && Rb() < C.loopChance * 0.6) link(p, q, false);
          }
        }
        // carve this band: tunnels, then chambers with ledges in the big ones, then dirt plugs in a few tunnels
        for (const e of edges) {
          if (e.band !== b) continue;
          const P = nodes[e.a], Q = nodes[e.b], len = Math.hypot(Q.x - P.x, Q.y - P.y), nx = -(Q.y - P.y) / len, ny = (Q.x - P.x) / len;
          const amp = Math.min(45, len * 0.18) * (Rb() - 0.5) * 2, waves = 1 + ((Rb() * 2) | 0), ph = Rb() * 6, rad = C.tunnel[0] + Rb() * (C.tunnel[1] - C.tunnel[0]);
          e.path = [];
          for (let d = 0; d <= len; d += 3) {
            const f = d / len, off = amp * Math.sin(f * Math.PI) * Math.sin(f * Math.PI * waves + ph);
            const x = P.x + (Q.x - P.x) * f + nx * off, y = P.y + (Q.y - P.y) * f + ny * off, r = rad + (noise(x, y, 17, s + 4) - 0.5) * 7;
            disc(x, y, r, M.EMPTY); e.path.push([x, y, r]);
          }
        }
        for (const n of band) {
          if (n.lair) continue;
          for (let y = Math.floor(n.y - n.ry * 1.4); y <= n.y + n.ry * 1.4; y++) for (let x = Math.floor(n.x - n.rx * 1.4); x <= n.x + n.rx * 1.4; x++) {
            if (x < 2 || y < 2 || x >= w - 2 || y >= h - 2) continue;
            const ex = (x - n.x) / n.rx, ey = (y - n.y) / n.ry;
            if (ex * ex + ey * ey + (noise(x, y, 11, s + 3) - 0.5) * 0.6 < 1) mat[y * w + x] = M.EMPTY;
          }
          if (n.rx > 50 && !n.hub && !n.arrival) {
            const count = 1 + (Rb() < 0.5);
            for (let k = 0; k < count; k++) {
              const lx = n.x + (Rb() - 0.5) * n.rx * 1.1, ly = n.y + (Rb() - 0.2) * n.ry * 0.6, lrx = 12 + Rb() * 10, lry = 3 + Rb() * 1.5;
              for (let y = Math.floor(ly - lry - 2); y <= ly + lry + 2; y++) for (let x = Math.floor(lx - lrx - 3); x <= lx + lrx + 3; x++) {
                const ex = (x - lx) / lrx, ey = (y - ly) / lry;
                if (ex * ex + ey * ey + (noise(x, y, 4, s + 7) - 0.5) * 0.5 < 1 && mat[y * w + x] === M.EMPTY) mat[y * w + x] = M.DIRT;
              }
            }
          }
        }
        for (const e of edges) {
          if (e.band !== b) continue;
          const P = nodes[e.a], Q = nodes[e.b];
          if (P.hub || Q.hub || P.lair || Q.lair || P.arrival || Q.arrival || Rb() > C.plugChance || e.path.length < 30) continue;
          const mid = e.path.length >> 1;
          for (let k = mid - 3; k <= mid + 3; k++) { const [x, y, r] = e.path[k]; disc(x, y, r + 2, M.DIRT); }
          e.plugged = true;
        }
        this.lairs.push(ar);
        // the way on: from the arena's far side, a passage down through the floor (made with the bedrock, layBedrock)
        const side = ar.x < w / 2 ? -1 : 1;
        const gx = Math.round(ar.x + side * (ar.rx * 1.2 + A.shell + 34));
        this.gates.push({ band: b, side, x: gx });
        if (b < 2) entry = { x: gx, y: this.bandTop(b + 1) + 80, rx: 64, ry: 30, band: b + 1, arrival: true };
      }
      // a frame of rock round the whole world
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        if (x > 14 && x < w - 15 && y > 14 && y < h - 15) { x = w - 16; continue; }
        const n = noise(x, y, 7, s + 11) * 6;
        if (x < 6 + n || x > w - 7 - n || y < 6 + n || y > h - 7 - n) mat[y * w + x] = M.ROCK;
      }
      // the waking hall: the same shape in every world
      {
        const half = 94, hf = Math.round(hub.y + hub.ry * 0.35), hx = Math.round(hub.x);
        for (let xx = hx - half; xx <= hx + half; xx++) {
          const f = (xx - hx) / half, roof = Math.round(38 + 24 * Math.sqrt(Math.max(0, 1 - f * f)) + (noise(xx, 0, 9, 104) - 0.5) * 6);
          for (let yy = hf - roof; yy < hf; yy++) mat[yy * w + xx] = M.EMPTY;
          // v1.32 (Jaisah: no perfect blocks of dirt): the floor is a course of laid brick, on the ground the hall was cut
          // into; where that ground was open, a ragged underside of earth and rubble, never a rectangle
          for (let yy = hf; yy < hf + 4; yy++) mat[yy * w + xx] = M.BRICK;
          const under = 5 + Math.round(9 * noise(xx, 0, 23, 105) + 5 * noise(xx, 0, 6, 106));
          for (let yy = hf + 4; yy < hf + 4 + under; yy++) if (mat[yy * w + xx] === M.EMPTY) mat[yy * w + xx] = M.DIRT;
        }
        // where the floor spans open cave, brick piers carry it down to the ground below
        for (let px = hx - half + 18; px <= hx + half - 18; px += 42) {
          let foot = hf + 4; while (foot < hf + 120 && mat[foot * w + px] !== M.EMPTY) foot++;
          if (foot >= hf + 120) continue;
          let y = foot; while (y < hf + 140 && mat[y * w + px] === M.EMPTY) y++;
          if (y >= hf + 140) continue;
          this.hallPiers = this.hallPiers || []; this.hallPiers.push({ kind: 'column', x: px - 3, y0: hf + 4, y1: y, w: 7, cap: false });   // drawn behind, never in the way (as a Lodestone's)
        }
        this.hall = { x0: hx - half, x1: hx + half, floor: hf };
      }
      for (const n of nodes) { n.dist = Math.hypot(n.x - hub.x, n.y - hub.y); n.biome = this.regionAt(n.x, n.y, s); }
      // the arenas: a lair each, at the size the fights were tuned in
      this.lairs = this.lairs.map(n => Object.assign(KData.acts[n.band].boss === 'hollowking' ? this.buildThroneHall(n, s) : KData.acts[n.band].boss === 'heartroot' ? this.buildHeartChamber(n, s) : this.buildLair(n, s, KData.acts[n.band].boss), { band: n.band }));   // v1.39: the Hollow King in his throne hall
      this.lair = this.lairs[0];
      return { hub, nodes, edges, lairNode: null };
    }
    // v2.0 (in trial, KData.deep.layout 'web'): a band as a web of short tunnels, not two highways. Chambers in layers
    // down the band; the shortest set of links that joins them all (so the leaves are dead ends); some extra links for
    // loops, never crossing another; the arena reached only from the last layer. Then the route check: the best way from
    // the band's top to its arena is found and taken out, and if no second way is left, links are added until there is.
    webBand(b, Rb, entry, ar, band, nodes, edges, keepOut, link, dd) {
      const D = KData.deep, W = D.web, w = this.w, y0 = this.bandTop(b), top = y0 + 60, bot = ar.y - 40;
      for (let li = 0; li < W.layers; li++) {
        const ly0 = top + (bot - top) * li / W.layers, ly1 = top + (bot - top) * (li + 1) / W.layers;
        let placed = 0;
        for (let tries = 0; tries < 1500 && placed < W.perLayer; tries++) {
          const x = 110 + Rb() * (w - 220), y = ly0 + Rb() * (ly1 - ly0);
          if (keepOut(x, y) || band.some(n => Math.hypot(n.x - x, (n.y - y) * 1.3) < D.spacing)) continue;
          const n = { x, y, rx: 26 + Rb() * 44, ry: 18 + Rb() * 22, band: b, layer: li }; nodes.push(n); band.push(n); placed++;
        }
      }
      nodes.push(ar); band.push(ar);
      const last = W.layers - 1, okPair = (p, q) => (p !== ar && q !== ar) || (p === ar ? q : p).layer >= last - 1;
      const cand = [];
      for (let i = 0; i < band.length; i++) for (let j = i + 1; j < band.length; j++) { const p = band[i], q = band[j], big = (p === ar || q === ar ? ar.rx : 0) + (p.hub || q.hub ? 110 : 0), d = dd(p, q), reach = W.maxLen + big * 0.9; if (d < reach && okPair(p, q)) cand.push({ p, q, d: d - big * 0.6 }); }   // to the arena and the hall, measured from their edges
      cand.sort((A, B) => A.d - B.d || nodes.indexOf(A.p) - nodes.indexOf(B.p) || nodes.indexOf(A.q) - nodes.indexOf(B.q));
      const crosses = (p, q, list) => list.some(e => { if (e.p === p || e.p === q || e.q === p || e.q === q) return false; const o = (a, b2, c) => Math.sign((b2.x - a.x) * (c.y - a.y) - (b2.y - a.y) * (c.x - a.x)); return o(p, q, e.p) !== o(p, q, e.q) && o(e.p, e.q, p) !== o(e.p, e.q, q); });
      // the shortest set that joins every chamber
      const root = new Map(band.map(n => [n, n])), find = n => { while (root.get(n) !== n) n = root.get(n); return n; };
      const chosen = [], deg = new Map(band.map(n => [n, 0]));
      const take = e => { chosen.push(e); deg.set(e.p, deg.get(e.p) + 1); deg.set(e.q, deg.get(e.q) + 1); };
      for (const e of cand) { if ((e.p === ar || e.q === ar) && deg.get(ar) >= 1) continue; const a = find(e.p), c = find(e.q); if (a !== c && !crosses(e.p, e.q, chosen)) { root.set(a, c); take(e); } }
      // the band's top gets a second tunnel out (the arena keeps one way in: Jaisah, finding it is part of the labyrinth)
      for (const end of [entry]) { const e2 = cand.find(e => !chosen.includes(e) && (e.p === end || e.q === end) && !crosses(e.p, e.q, chosen)); if (e2 && deg.get(end) < 2) take(e2); }
      // loops
      for (const e of cand) { if (chosen.includes(e) || (e.p === ar || e.q === ar)) continue; if (deg.get(e.p) >= 4 || deg.get(e.q) >= 4 || Rb() > W.loops || crosses(e.p, e.q, chosen)) continue; take(e); }
      const res = {}, added = 0;   // (v1.33 trial: one way to the arena is enough, Jaisah; the joining step above already guarantees it)
      // for drawing and for placing Lodestones along them: the shortest way, then the shortest that shares none of its tunnels
      const route = without => { const dist = new Map([[entry, 0]]), prev = new Map(), open = [entry], done = new Set();
        while (open.length) { open.sort((A, B) => dist.get(A) - dist.get(B)); const n = open.shift(); if (done.has(n)) continue; done.add(n); if (n === ar) break;
          for (const e of chosen) { if (without && without.has(e)) continue; const m = e.p === n ? e.q : e.q === n ? e.p : null; if (!m || done.has(m)) continue; const d = dist.get(n) + e.d; if (!dist.has(m) || d < dist.get(m)) { dist.set(m, d); prev.set(m, e); open.push(m); } } }
        if (!dist.has(ar)) return null; const es = []; for (let n = ar; n !== entry;) { const e = prev.get(n); es.push(e); n = e.p === n ? e.q : e.p; } return es; };
      const first = route(null), second = null;
      if (first) for (const e of first) for (const n of [e.p, e.q]) if (n !== ar && n !== entry && n.way == null) n.way = 0;
      if (second) for (const e of second) for (const n of [e.p, e.q]) if (n !== ar && n !== entry && n.way == null) n.way = 1;
      for (const e of chosen) link(e.p, e.q, !!(first && first.includes(e)) || !!(second && second.includes(e)));
      this.webStats = this.webStats || [];
      const leaves = band.filter(n => n !== ar && n !== entry && deg.get(n) === 1).length, len = es => es ? Math.round(es.reduce((s, e) => s + e.d, 0)) : 0;
      this.webStats[b] = { chambers: band.length, links: chosen.length, loops: chosen.length - band.length + 1, deadEnds: leaves, routes: first ? 1 : 0, added, routeLen: len(first), drop: Math.round(ar.y - entry.y), winding: first ? +(len(first) / (ar.y - entry.y)).toFixed(2) : 0 };
    }
    // Last of all: the floors between the bands, each arena's walls, and the passages down with their gates. They are
    // bedrock, which nothing changes once the world is made. A gate opens when its boss falls (openGate).
    layBedrock() {
      const { w, h, mat } = this, D = KData.deep, A = D.arena, G = D.gate;
      const set = (x, y, m) => { if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) return; const i = y * w + x; mat[i] = m; this.life[i] = 0; };
      const permMagma = i => mat[i] === M.MAGMA && this.life[i] === 255;
      // arenas (v1.32: hugging the arena's own outline, not its bounding box, which showed as a black rectangle): every
      // cell within `shell` of the hall or the lake becomes bedrock if it is solid, and below the lake's surface even if
      // it is open (so nothing reaches the lake from beneath); the ledges inside and the ways in above the lake stay
      for (const L of this.lairs) {
        const S = A.shell, x0 = Math.floor(L.x - L.rx * 1.2 - S - 2), x1 = Math.ceil(L.x + L.rx * 1.2 + S + 2), y0 = Math.floor(Math.min(L.y - L.ry * 1.2, L.chamber ? L.chamber.top : 1e9) - S - 6), y1 = Math.ceil(L.y + L.ry * 1.9 + S + 2);   // (v1.41: up to the chamber's roof)
        const HB = L.hall || L.chamber;   // (v1.41: the Heartroot's chamber is shelled the same way)
        const inside = HB ? (x, y) => x >= HB.x0 - 3 && x <= HB.x1 + 3 && y >= World.hallRoof(HB, x) - 3 && y < HB.floor + 4   // v1.39: the throne hall's own outline, its vault, end walls and paving included (v1.40, review: it was a box, which left the vault and stairs unshelled)
          : (x, y) => { const ex = (x - L.x) / L.rx, ey = (y - L.y) / L.ry, bex = (x - L.x) / (L.rx * 0.9), bey = (y - (L.y + L.ry * 0.8)) / (L.ry * 0.9); return ex * ex + ey * ey < 1.12 || bex * bex + bey * bey < 1.05; };
        const bw = x1 - x0 + 1, bh = y1 - y0 + 1, core = new Uint8Array(bw * bh), near = new Uint8Array(bw * bh);
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const i = y * w + x; if (inside(x, y) && (HB || mat[i] === M.EMPTY || permMagma(i))) core[(y - y0) * bw + x - x0] = 1; }   // (a hall: all of it, brickwork too, so the shell wraps the brick)
        // grow the hall's open space outwards by `shell` cells, with a ragged edge
        for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
          if (!core[y * bw + x]) continue;
          for (let dy = -S; dy <= S; dy++) for (let dx = -S; dx <= S; dx++) { const yy = y + dy, xx = x + dx; if (yy < 0 || xx < 0 || yy >= bh || xx >= bw) continue; if (dx * dx + dy * dy <= S * S) near[yy * bw + xx] = 1; }
        }
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          if (x < 2 || y < 2 || x >= w - 2 || y >= h - 2 || !near[(y - y0) * bw + x - x0]) continue;
          const i = y * w + x, m = mat[i];
          if (L.chamber && m !== M.EMPTY && !SOLID[m] && this.life[i] === 255 && !(x >= L.chamber.x0 && x <= L.chamber.x1 && y >= L.chamber.top)) { set(x, y, M.BEDROCK); continue; }   // (v1.45, review: a permanent pool beside the shaft is sealed off, not left behind wood that burns)
          if (permMagma(i) || ((L.hall || L.forge) && m === M.BRICK) || (L.chamber && (m === M.WOOD || m === M.ROCK) && inside(x, y))) continue;   // (v1.39: the hall's brickwork stays brick)
          if (y >= L.surface - 1) { if (!inside(x, y) || m === M.ROCK) set(x, y, M.BEDROCK); continue; }
          if (!inside(x, y) && SOLID[m]) set(x, y, M.BEDROCK);
        }
      }
      // floors (v1.32: ragged above and below, never thinner than 22): only the band's arena passage goes through
      for (let b = 0; b < 3; b++) {
        const y1 = this.bandTop(b) + D.band;
        for (let x = 0; x < w; x++) {
          const up = Math.round(D.floor + 6 * noise(x, b, 37, 211) + 5 * noise(x, b, 9, 212)), down = Math.round(3 + 6 * noise(x, b, 41, 213) + 3 * noise(x, b, 8, 214));
          for (let y = y1 - up; y < Math.min(h, y1 + down); y++) { const i = y * w + x; mat[i] = M.BEDROCK; this.life[i] = 0; }
        }
      }
      for (let y = 0; y < h; y++) for (const x of [0, 1, 2, w - 3, w - 2, w - 1]) { const i = y * w + x; mat[i] = M.BEDROCK; this.life[i] = 0; }   // and the world's sides
      // passages: out of the arena's far wall above the lake, across, and down through the floor to the next band's first chamber
      this.gateCells = [];
      for (const g of this.gates) {
        if (g.band >= 2) continue;
        const L = this.lairs[g.band], sill = L.surface - 6 - G.above, top = sill - G.height,   /* v1.40 (review): it was G.width (14), and a golem is 15 tall */ wall = Math.round(L.x + g.side * L.rx * 0.95);
        const bottom = this.bandTop(g.band + 1) + 80;   // (the floor's underside reaches at most 12 into the band below)
        const open = [];
        const inner = wall - g.side * 30;   // (reaching 30 back into the arena: its wall there can be dirt, and the lining must not seal the way in)
        for (let x = Math.min(inner, g.x - G.width); x <= Math.max(inner, g.x + G.width); x++) for (let y = top; y < sill; y++) open.push([x, y]);
        for (let y = top; y <= bottom; y++) for (let x = g.x - (G.width >> 1); x <= g.x + (G.width >> 1); x++) open.push([x, y]);
        // the sump: a pit just past the gate, so whatever spills through it stops there
        const sx = wall + g.side * 24; for (let y = sill; y < sill + 10; y++) for (let x = sx - 8; x <= sx + 8; x++) open.push([x, y]);
        const key = new Set(open.map(([x, y]) => y * w + x));
        for (const [x, y] of open) for (let dy = -G.lining; dy <= G.lining; dy++) for (let dx = -G.lining; dx <= G.lining; dx++) {
          const xx = x + dx, yy = y + dy; if (key.has(yy * w + xx) || yy > bottom - 6 || g.side * (xx - wall) < 0) continue;   // no lining on the arena's side of its wall
          const i = yy * w + xx; if (!permMagma(i) && !(yy < sill && Math.abs(xx - L.x) < L.rx * 0.95 && mat[i] === M.EMPTY)) set(xx, yy, M.BEDROCK);
        }
        for (const [x, y] of open) set(x, y, M.EMPTY);
        // the gate: bedrock across the passage just outside the arena's wall
        g.cells = [];
        for (let k = 0; k < 8; k++) { const x = wall + g.side * (A.shell + 2 + k); for (let y = top - 1; y <= sill; y++) { set(x, y, M.BEDROCK); g.cells.push(y * w + x); } }
        g.y = sill; g.top = top; g.wall = wall;
      }
    }
    // A boss has fallen: its gate opens (and a world built again from its seed is opened by the game the same way)
    openGate(band) {
      const g = this.gates && this.gates[band]; if (!g || !g.cells || g.open) return;
      g.open = true; this.building = true;
      for (const i of g.cells) if (this.mat[i] === M.BEDROCK) { this.put(i, M.EMPTY); this.wakeAt(i % this.w, (i / this.w) | 0); }   // (v1.53: only what is still bedrock: a co-op guest's world already holds the host's cells there, settled)
      this.building = false;
    }

    // A place to stand near (x, y): climb out of anything solid, drop to the
    // floor, and check there is headroom (returns null if there is not).
    standSpot(x, y, head = 20) {
      x = Math.round(x); y = Math.round(y);
      for (let k = 0; k < 60 && SOLID[this.get(x, y)]; k++) y--;
      y = this.floorBelow(x, y);
      for (let k = 1; k <= head; k++) for (const dx of [-6, -3, 0, 3, 6]) if (SOLID[this.get(x + dx, y - k)]) return null;
      return { x, y };
    }

    // First solid cell at or below (x, y): where something standing there rests.
    floorBelow(x, y) {
      x = Math.max(1, Math.min(this.w - 2, Math.round(x))); y = Math.max(1, Math.round(y));
      while (y < this.h - 2 && !SOLID[this.get(x, y)]) y++;
      return y;
    }
    biomeAt(x, y) { return this.biomeMap[(Math.max(0, Math.min(this.h - 1, y | 0)) >> 4) * this.bw + (Math.max(0, Math.min(this.w - 1, x | 0)) >> 4)]; }
    levelAt(x, y) {
      if (this.deep) {   // v2.0: by depth: 1 to 8 in the first band, 9 to 16 in the second, 17 to 24 in the third, one more at the far sides
        const D = KData.deep; if (y < D.top) return 1;
        const b = this.bandAt(y); let L = 1 + 8 * b + Math.min(7, Math.floor(8 * (y - this.bandTop(b)) / D.band));
        if ((x < this.w * D.edge || x > this.w * (1 - D.edge)) && L < 8 * b + 8) L++;
        return L;
      }
      return 1 + this.lift + Math.floor(Math.hypot(x - this.hub.x, y - this.hub.y) / KData.cave.levelEvery); }
    // kept for tests: the first floor below the first open cell from the top
    surfaceAt(x) {
      let y = 6;
      while (y < this.h - 6 && this.mat[y * this.w + x] !== M.EMPTY) y++;
      return this.floorBelow(x, y);
    }
  }

  World.REACH_X = 14; World.REACH_Y = 15;   // chunks either side of a golem that are simulated (448 x 416 cells: past the edge of any screen)
  // v1.40: the throne hall's roof, from its numbers alone (the first open row under the vault's bricks at x)
  World.hallRoof = (H, x) => { if (H.top != null) return H.top; const cx = (H.x0 + H.x1) / 2, half = (H.x1 - H.x0) / 2, f = (Math.max(H.x0, Math.min(H.x1, x)) - cx) / half; return Math.round(H.floor - 112 - 40 * Math.sqrt(Math.max(0, 1 - f * f))); };
  World.MIN_PIECE = 48;   // a loose piece of dirt smaller than this (about 8 x 6) crumbles
  World.STONE_HALF = 36;   // half the width of a Lodestone's platform
  return { World, makeRng, ST, STATE, SOLID, CONDUCT };
})();
