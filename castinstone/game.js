'use strict';
/* Cast in Stone — game.js
   The rules: players, training dummies, spells, projectiles, particles and
   actor physics. game.step(actions) advances everything by one fixed step,
   where actions[i] is player i's action object from input.js (or, later,
   from the network). Nothing here reads a device or draws anything. */

const KGame = (() => {
  const Math = KMath;   // the same arithmetic on every device (dmath.js)
  const { M, spells, spellKey, player: PD, dummy: DD, step: DT } = KData;
  const FIXED_M = m => m === M.BEDROCK || m === M.SLAB || m === M.HARDSTONE || m === M.RUNE || m === M.PANE || m === M.THORN;   // (v1.46: and the other locks)   // v2.0: what nothing passes through or changes (v1.37: and hardstone, or Blink would step past a vault's seal)
  const { World, makeRng, STATE, SOLID, ST } = KWorld;
  const counts = new Int32Array(KData.materials.length);
  const UI_CALLS = new Set(['takeRank', 'swapFork', 'spendPoint', 'equip', 'unequip', 'buyPoint', 'levelUpRune', 'breakRune', 'travel', 'setRegen', 'seeRune']);
  // water: how much of the weight it carries when fully under, the extra for things that float, drag, and splashes
  const WATER = { lift: 0.72, floatLift: 1.1, dragX: 2.5, dragY: 3, shotDrag: 4, entry: 0.45, paddle: 22, splashFrom: 45, splashMax: 14 };
  const MUD_COAT = 2.5;     // seconds a mud hit keeps slowing
  // what stops spells: anything solid, and mud (you can wade through mud, spells cannot)
  const BLOCKS = m => SOLID[m] === 1 || m === M.MUD;
  const MUD_SLOW = 0.35;    // enemy speed while in mud or coated

  class Game {
    constructor(seed, world, depth) { this.seed = seed; this.found = new Set(); this.opened = new Set(); this.defeated = new Set(); this.cores = new Set(); this.checkpoint = 0; this.events = []; this.depth = Math.max(0, depth | 0); this.act = this.depth % KData.acts.length; this.deep = world ? !!world.deep : depth === undefined && !!KData.deepMode; /* v1.31: a depth given means an old cave */ this.played = 0; this.deaths = 0; this.kills = 0; this.regen = true; this.reset(false, world); }

    // Build (or rebuild) the cave from the seed. keepPlayers keeps the golems'
    // progress (levels, stats, runestones) and puts them at their checkpoint.
    reset(keepPlayers, world) {
      const kept = keepPlayers ? this.players : null, explored = keepPlayers && this.world ? this.world.explored : null;
      this.world = world || (this.deep ? new World(this.seed, 0, 0, { deep: true }) : new World(this.seed, this.depth * KData.cave.depthLevels, this.act));   // co-op hands over a cave already built
      if (explored) this.world.explored.set(explored);
      if (this.world.surprises) for (const B of this.world.surprises.burrows) { B.t = 0; B.warn = null; }   // (v1.53: the Burrower starts afresh on every build, so a co-op host and guest keep in step)
      this.rand = makeRng(this.seed + 17);
      this.time = 0;
      this.projectiles = [];
      this.parts = [];
      this.fx = [];
      this.growths = [];
      this._special = {};
      this.storms = [];   // special spells that last a while (never saved)
      this.loot = [];
      this.sounds = [];   // [name, x, y, volume], played and cleared by main.js
      this.hitStop = 0;   // a brief freeze on heavy blows (main.js)
      this.shake = 0;
      this.players = kept || [this.makePlayer(0)];
      if (kept) for (const p of kept) this.respawn(p);
      else { this.found = new Set([0]); this.opened = new Set(); this.defeated = new Set(); this.cores = new Set(); this.checkpoint = 0; this.heard = new Set(); }
      this.makeBoss();
      this.syncGates();
      this.bits = [];   // shards flying to a player
      this.dummies = this.world.dummySpots.map((s, i) => this.makeDummy(s, i));
      this.waves = [];   // the wardens' ground waves (never saved)
      const champs = this.championHomes();
      this.enemies = this.world.enemyHomes.map((home, i) => this.makeEnemy(home, i, champs.get(i)));
      this.makeChampions(champs);
      if (this.world.echoes) for (const e of this.world.echoes) {   // v1.46 (review): the remains stand on what is there once a champion has cleared its ground
        const w = this.world; if (w.solid(e.x, e.y) && !w.solid(e.x, e.y - 1)) continue;
        const d = w.decor.find(q => q.name === 'remains' && q.x === e.x - 6 && q.y === e.y - 5);
        let fy = w.floorBelow(e.x, e.y); for (let k = 0; k < 8 && w.solid(e.x, fy - 1); k++) fy--;
        e.y = fy; if (d) d.y = fy - 5;
      }
      if (this.defeated) for (const e of this.enemies) if (e.champion && this.defeated.has('champ:' + e.kind)) { e.dead = true; e.hp = 0; }   // v1.01: Reset the cave brought them back, with their rewards
      this.makeTablets();
      this.placeSpells();
    }

    // Rune tablets: carved stones, each teaching one special spell of up to its
    // level's tier (the best you do not know). They stand where creatures live,
    // spread through the cave, chosen from the seed without touching the cave's
    // own generation. Read ones are saved.
    makeTablets() {
      const T = KData.treasure, w = this.world, R = makeRng(this.seed ^ 0x7ab1e7);
      this.tablets = []; this.read = this.read || new Set();
      const homes = this.enemies.filter(e => ((e.home.kind || 'crawler') === 'crawler' || e.home.kind === 'warden') && !e.champion).map(e => e.home);
      for (let i = homes.length - 1; i > 0; i--) { const j = (R() * (i + 1)) | 0; [homes[i], homes[j]] = [homes[j], homes[i]]; }
      // the three deepest spots are tried first, so every cave has tablets that can teach the highest circles
      const deep = homes.slice().sort((a, b) => b.level - a.level).slice(0, 12);
      let fromDeep = 0;
      if (w.deep) return this.makeDeepTablets(homes, R);
      for (const [k, h] of deep.concat(homes).entries()) {
        if (this.tablets.length >= T.tablets) break;
        if (k < deep.length && fromDeep >= 3) continue;
        if (h.level < 2 || this.tablets.some(t => Math.hypot(t.x - h.x, t.y - h.y) < T.tabletApart)) continue;
        if (w.lodestones.some(l => Math.hypot(l.x - h.x, l.y - h.y) < 60) || w.caches.some(c => Math.hypot(c.x - h.x, c.y - h.y) < 40)) continue;
        // beside the creature's home, wherever there is room to stand a slab
        let sp = null;
        for (const dx of [16, -16, 8, -8, 26, -26, 0]) { sp = w.standSpot(h.x + dx, h.y - 4, 12) || w.standSpot(h.x + dx, h.y - 14, 12); if (sp) break; }
        if (sp && !this.tablets.some(t => Math.hypot(t.x - sp.x, t.y - sp.y) < T.tabletApart)) { this.tablets.push({ id: this.tablets.length, x: sp.x, y: sp.y, level: h.level }); if (k < deep.length) fromDeep++; }
      }
    }
    // v1.49 (plan step 7): in the deep world every special spell has a place, nine a band: the first and part of the second
    // circle in the first band, the rest of the second and the third in the second, the fourth and fifth in the third. In
    // each band the lowest circles are on four of its rune tablets (the shallowest), the next two behind two of its locks
    // (those its own powers open: hardstone and magma, tide and crystal, thorn and rune), and the highest with its three
    // champions (the strongest last). Which spell goes where within that is chosen from the seed. Nothing else teaches
    // one there (a cache or tablet without one gives shards; the bosses give their powers), except typing it.
    placeSpells() {
      const w = this.world; this.spellAt = new Map(); this.spellBand = {};
      if (!w.deep) return;
      const S = KData.specials, R = makeRng(this.seed ^ 0x5be115), mix = a => { for (let i = a.length - 1; i > 0; i--) { const j = (R() * (i + 1)) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };
      const tier = t => mix(Object.keys(S).filter(k => S[k].tier === t)), t2 = tier(2);
      const sets = [[...tier(1), ...t2.slice(0, 3)], [...t2.slice(3), ...tier(3)], [...tier(4), ...tier(5)]];
      const own = [['hardstone', 'magma'], ['tide', 'pane'], ['thorn', 'rune']];
      for (let b = 0; b < 3; b++) {
        const list = sets[b].slice().sort((p, q) => S[p].tier - S[q].tier);
        const tabs = this.tablets.filter(t => w.bandAt(t.y) === b).sort((p, q) => p.level - q.level || p.id - q.id).slice(0, 4).map(t => 'tab:' + t.id);
        const locks = own[b].map(k => (w.barriers || []).find(B => B.band === b && B.kind === k)).filter(Boolean).map(B => 'cache:' + B.cache);
        const champs = this.enemies.filter(e => e.champion && e.band === b).sort((p, q) => p.level - q.level || p.id - q.id).map(e => 'champ:' + e.kind);
        const src = [...tabs, ...locks, ...champs];
        list.forEach((id, k) => { this.spellBand[id] = b; if (src[k]) this.spellAt.set(src[k], id); });
      }
    }
    // v2.0: six a band in the deep world, in its lower two thirds, one of them among the band's deepest homes
    makeDeepTablets(homes, R) {
      const T = KData.treasure, w = this.world, per = 6;
      for (let band = 0; band < 3; band++) {
        const mine = homes.filter(h => w.bandAt(h.y) === band && h.level >= 8 * band + 3), deepest = mine.slice().sort((a, b) => b.level - a.level).slice(0, 6);
        let n = 0;
        for (const h of deepest.slice(0, 1).concat(mine)) {
          if (n >= per) break;
          if (this.tablets.some(t => Math.hypot(t.x - h.x, t.y - h.y) < T.tabletApart * 0.8)) continue;
          if (w.lodestones.some(l => Math.hypot(l.x - h.x, l.y - h.y) < 60) || w.caches.some(c => Math.hypot(c.x - h.x, c.y - h.y) < 40)) continue;
          let sp = null;
          for (const dx of [16, -16, 8, -8, 26, -26, 0]) { sp = w.standSpot(h.x + dx, h.y - 4, 12) || w.standSpot(h.x + dx, h.y - 14, 12); if (sp) break; }
          if (sp && !this.tablets.some(t => Math.hypot(t.x - sp.x, t.y - sp.y) < T.tabletApart * 0.8)) { this.tablets.push({ id: this.tablets.length, x: sp.x, y: sp.y, level: h.level }); n++; }
        }
      }
    }
    tabletsTick() {
      for (const t of this.tablets) {
        if (this.read.has(t.id)) { const sp = this.spellAt && this.spellAt.get('tab:' + t.id); if (sp) for (const p of this.players) if (!p.dead && Math.abs(p.x - t.x) <= 10 && Math.abs(p.y - t.y) <= 14 && !p.known.includes(sp)) this.tome(p, sp); continue; }   // (v1.52, review: in co-op the other golem can still learn it here)
        for (const p of this.players) {
          if (p.dead || Math.abs(p.x - t.x) > 10 || Math.abs(p.y - t.y) > 14) continue;
          this.read.add(t.id); this.applyStats(p);
          const placed = this.spellAt && this.spellAt.get('tab:' + t.id), got = placed && p.known.includes(placed) ? null : this.tome(p, placed || null, KData.treasure.tierFor(t.level), true);
          if (!got) { const n = 20 * t.level; p.shards = (p.shards || 0) + n; this.events.push({ p: p.id, type: 'toast', kind: 'shard', text: `${placed ? 'A rune tablet you can already read' : 'A rune tablet of old words'} · ${n} shards` }); }
          this.sfx('cache', t.x, t.y); this.gainXp(p, KData.treasure.tabletXp(t.level), 'tablet');
          this.events.push({ type: 'toast', kind: 'stone', text: `Rune tablet read · +${KData.treasure.boons.tablet.mana} maximum mana while you are in ${this.world.deep ? 'this band' : 'this cave'}` });
          this.fx.push({ kind: 'flash', x: t.x, y: t.y - 6, r: 30, t: 0, T: 0.5, color: [150, 240, 230] });
          this.events.push({ type: 'save' });
          break;
        }
      }
    }

    // The highest-level warden, moth and delver become champions (see KData.champions).
    // which homes hold the champions: chosen from the cave's own list, before any home changes kind
    // One champion in each region: at that region's highest-level piece of floor, away from the others and from the lair.
    championHomes() {
      const CH = KData.champions, H = this.world.enemyHomes, picked = [], out = new Map();
      if (this.world.deep) return this.deepChampionHomes();
      const L = this.world.lair;
      KData.acts[this.act].order.forEach((kind, biome) => {
        const far = k => !picked.some(o => Math.hypot(H[o].x - H[k].x, H[o].y - H[k].y) < CH.apart) && !(L && Math.hypot(L.x - H[k].x, L.y - H[k].y) < 320) ;
        const ground = k => { const t = H[k].kind || 'crawler'; return t === 'crawler' || t === 'warden'; };
        // the region's highest-level floor, and of those the furthest from the hub (the first region surrounds the hub, so its champion must not be on the doorstep)
        const hub = this.world.hub, out2 = k => Math.hypot(hub.x - H[k].x, hub.y - H[k].y);
        const best = ok => H.map((h, k) => k).filter(k => H[k].biome === biome && !out.has(k) && ok(k)).sort((a, b) => H[b].level - H[a].level || out2(b) - out2(a) || a - b)[0];
        // v1.05: always three: if the region has no ground home clear of the others, any home clear of them, then any home at all
        // v1.06 (Jaisah saw one within shot of where a new game starts): never within 600 cells of the hub, more than a
        // screen and a half away. If the region has nothing that far, the champion goes to the furthest home there is.
        const away = k => out2(k) >= 600;
        let i = best(k => ground(k) && far(k) && away(k)); if (i == null) i = best(k => far(k) && away(k));
        if (i == null) i = H.map((h, k) => k).filter(k => !out.has(k) && far(k) && away(k)).sort((a, b) => (H[b].biome === biome) - (H[a].biome === biome) || H[b].level - H[a].level || a - b)[0];
        if (i == null) i = H.map((h, k) => k).filter(k => !out.has(k)).sort((a, b) => out2(b) - out2(a) || a - b)[0];
        if (i != null) { picked.push(i); out.set(i, kind); }
      });
      return out;
    }
    // v2.0, the deep world: three champions in each band, one in each of its regions where it can, 450 apart and 300
    // from the band's arena, the highest-level home first. Each holds a seal on that band's boss.
    deepChampionHomes() {
      if (this.world.champions) return new Map(this.world.champions.map(c => [c.i, c.kind]));   // v1.47: chosen when the cave was made
      const H = this.world.enemyHomes, w = this.world, picked = [], out = new Map();
      for (let band = 0; band < 3; band++) {
        const L = w.lairs[band];
        KData.acts[band].order.forEach((kind, local) => {
          const biome = band * 3 + local, ok = k => !out.has(k) && w.bandAt(H[k].y) === band && Math.hypot(L.x - H[k].x, L.y - H[k].y) > 300 && w.lodestones.every(l => Math.hypot(l.x - H[k].x, l.y - H[k].y) > 150) && !picked.some(o => Math.hypot(H[o].x - H[k].x, H[o].y - H[k].y) < 450);
          const ground = k => { const t = H[k].kind || 'crawler'; return t === 'crawler' || t === 'warden'; };
          const rank = (a, b) => H[b].level - H[a].level || a - b;
          const all = H.map((h, k) => k);
          // in the band's lower half (levels 5 to 8 of it), in the champion's own region where it reaches that deep
          const deep = k => H[k].level >= 8 * band + 5;
          let i = all.filter(k => H[k].biome === biome && deep(k) && ok(k) && ground(k)).sort(rank)[0];
          if (i == null) i = all.filter(k => H[k].biome === biome && deep(k) && ok(k)).sort(rank)[0];
          if (i == null) i = all.filter(k => deep(k) && ok(k) && ground(k)).sort((a, b) => (H[a].biome % 3 === local ? 0 : 1) - (H[b].biome % 3 === local ? 0 : 1) || rank(a, b))[0];
          if (i == null) i = all.filter(k => ok(k)).sort(rank)[0];
          if (i == null) i = all.filter(k => !out.has(k) && w.bandAt(H[k].y) === band).sort(rank)[0];
          if (i != null) { picked.push(i); out.set(i, kind); }
        });
      }
      return out;
    }
    // Some crawler and moth homes hold a different creature, by region and level (KData.remix).
    // The choice comes from the home's number and the seed, not the random stream, so nothing else shifts.
    kindFor(home, i) {
      const band = this.world.deep ? Math.floor(home.biome / 3) : this.act, base = home.kind || 'crawler', rules = KData.acts[band].remix[base];
      if (!rules) return base;
      let roll = (Math.imul(i + 1, 0x9E3779B1) ^ this.seed) >>> 0;
      roll = Math.imul(roll ^ (roll >>> 16), 0x85EBCA6B); roll = Math.imul(roll ^ (roll >>> 13), 0xC2B2AE35); roll = ((roll ^ (roll >>> 16)) >>> 0) % 100;
      for (const [kind, from, share] of rules[home.biome % 3] || []) { if (home.level >= from && roll < share) return kind; roll -= share; }
      return base;
    }
    makeChampions(champs) {
      const CH = KData.champions;
      for (const [i, kind] of champs) {
        const c = this.enemies[i];
        if (!c) continue;
        const E = KData.enemies[kind];
        const band = this.world.deep ? this.world.bandAt(c.home.y) : 0; c.champion = KData.acts[this.world.deep ? band : this.act].champions[kind]; c.elite = false; c.band = band;
        const lair = (this.world.champLairs || []).find(L => L.i === i); if (lair && lair.ok) c.lair = lair;   // v1.47: its lair
        c.w = Math.round(E.w * CH.size); c.h = Math.round(E.h * CH.size);
        if (kind === 'warden') {
          // it needs room to stand
          // it needs room to stand: clear a space its size above the floor it stands on
          const w = this.world, fy = w.floorBelow(c.home.x, c.home.y - 6);
          for (let y = fy - c.h - 6; y <= fy; y++) for (let x = Math.round(c.home.x - c.w / 2 - 6); x <= c.home.x + c.w / 2 + 6; x++)
            if (x > 10 && y > 10 && x < w.w - 10 && y < w.h - 10 && w.get(x, y) !== M.EMPTY) w.set(x, y, M.EMPTY);
          c.home = { ...c.home, y: fy }; c.y = fy;
        }
        if (kind === 'moth' || kind === 'wraith' || kind === 'mender') { c.home = { ...c.home, y: c.home.y - 34 }; c.y = c.home.y; }   // she hangs in the air above the floor
        c.maxHp = c.hp = Math.round(E.hp * (1 + E.perLevel.hp * (c.level - 1)) * CH.hp[kind]);
        c.stats.attack = (E.attack + E.perLevel.attack * (c.level - 1)) * CH.attack;
      }
    }
    // a champion that has noticed a player (for the health bar at the top)
    championNear(p) {
      for (const e of this.enemies) if (e.champion && !e.dead && !e.asleep && this.time - e.lastSeen < 6 && Math.hypot(e.x - p.x, e.y - p.y) < 260) return e;
      return null;
    }

    get actors() { const a = this.players.concat(this.dummies, this.enemies); for (const b of this.bosses) if (b && !b.dead) { a.push(b); if (b.parts && b.engaged) for (const q of b.parts) if (!q.dead && !q.falling) a.push(q); } return a; }   // v1.39: and a boss's parts (the King's lamps and strings)
    // the boss shown and heard: the one of the band this device's golem is in (v2.0; the old cave has one)
    get boss() { const bs = this.bosses || []; if (!this.world || !this.world.deep) return bs[0] || null; const p = this.players && this.players[this.me || 0]; return bs[p ? this.world.bandAt(p.y) : 0] || null; }

    // ---------- co-op ----------
    // A second golem joins: its progress comes from its own save (data), and it stands beside the first.
    addPlayer(data) {
      const p = this.makePlayer(this.players.length), host = this.players[0];
      KSave.applyPlayer(this, p, data || {});
      Object.assign(p, { x: host.x, y: host.y, checkpoint: this.checkpoint, calmT: 5 });
      this.players.push(p);
      return p;
    }
    // One number for the state of play. Both devices work it out on the same step; if they differ, they have drifted apart.
    checksum() {
      let h = 2166136261; const mix = v => { h = Math.imul(h ^ (v | 0), 16777619); }, w = this.world;
      mix(w.tick); mix(this.projectiles.length); mix(this.parts.length); mix(this.loot.length);
      for (const p of this.players) {
        mix(p.x * 16); mix(p.y * 16); mix(p.hp * 4); mix(p.mana * 4); mix(p.xp); mix(p.level); mix(p.shards || 0);
        const cx = p.x >> w.shift, cy = p.y >> w.shift;
        for (let y = Math.max(0, cy - 1) * w.cs; y < Math.min(w.ch, cy + 2) * w.cs; y++) for (let x = Math.max(0, cx - 1) * w.cs, i = y * w.w + x; x < Math.min(w.cw, cx + 2) * w.cs; x++) h = Math.imul(h ^ w.mat[i++], 16777619);
      }
      for (const e of this.enemies) if (!e.asleep) { mix(e.x * 16); mix(e.y * 16); mix(e.hp * 4); }
      for (const b of this.bosses) if (b) { mix(b.x * 16); mix(b.hp); }
      for (let k = 0; k < w.awake.length; k++) mix(w.awake[k]);
      return h >>> 0;
    }
    get coop() { return this.players.length > 1; }
    breakRune(p, index) {
      const r = p.inventory[index];
      if (!r) return false;
      p.inventory.splice(index, 1); p.shards = (p.shards || 0) + Math.round((3 + 2 * r.level) * [1, 2.5, 6, 15][r.tier]);
      return true;
    }
    // experience for a kill: the golem that landed it, and in co-op any other golem close by
    shareXp(a, p, amount, why) {
      this.gainXp(p, amount, why);
      for (const q of this.players) if (q !== p && !q.dead && Math.hypot(q.x - a.x, q.y - a.y) < 420) this.gainXp(q, amount, why);
    }

    makePlayer(id) {
      const s = this.world.spawn;
      const chips = [];
      for (let i = 0; i < 64; i++) chips.push(i);
      for (let i = chips.length - 1; i > 0; i--) { const j = (this.rand() * (i + 1)) | 0; [chips[i], chips[j]] = [chips[j], chips[i]]; }
      return {
        kind: 'player', id, x: s.x, y: s.y, vx: 0, vy: 0, w: PD.w, h: PD.h,
        hp: PD.hp, maxHp: PD.hp, grounded: false, facing: 1, aim: 0,
        slots: [null, null], queue: [], known: [], cds: {}, lock: 0, mana: PD.mana, maxMana: PD.mana, manaWait: 0, manaFlash: 0,
        stats: KData.baseStats(), skin: 0,
        coyote: 0, jumpBuf: 0, jumpHeld: false, rising: false, castHeld: false,
        channels: { shot: null, burst: null, lift: null, move: null }, dashT: 0, dashVX: 0, dashVY: 0, dashHit: null,
        dead: false, respawnT: 0, lastHurt: -9, flash: 0, slotFlash: 0, lastSpell: null,
        chips, inWater: false, inMud: false, hurtBy: {},
        level: 1, xp: 0, points: 0, alloc: {}, regenMul: 1,
        mxp: { fire: 0, water: 0, earth: 0, lightning: 0 }, rank: { fire: 0, water: 0, earth: 0, lightning: 0 }, fork: { fire: [0, 0], water: [0, 0], earth: [0, 0], lightning: [0, 0] },   // v1.48: element mastery
        runes: { head: null, core: null, arms: null, legs: null }, inventory: [], traits: new Set(), shotCount: 0, shards: 0, speedMul: 1,
      };
    }

    // ---------- getting stronger ----------
    // Stats come from points spent (alloc); derived values are rebuilt from them.
    applyStats(p) {
      // points spent plus what the equipped runestones add
      const a = { ...p.alloc }, RU = KData.runes;
      p.traits = new Set();
      for (const slot of RU.slots) {
        const r = p.runes && p.runes[slot];
        if (!r || !RU.types[r.type]) continue;
        const T = RU.types[r.type];
        for (const k in T.stats) a[k] = (a[k] || 0) + RU.value(T.stats[k], r.tier, r.level);
        if (T.trait) p.traits.add(T.trait);
      }
      for (const id of this.powersHeld()) p.traits.add(KData.powers[id].trait);   // v1.37: powers, from what the cave has seen fall
      const v = id => a[id] || 0;
      p.speedMul = 1 + 0.05 * v('speed');
      p.stats.attack = 10 + v('attack');
      p.stats.defence = 10 + v('defence');
      for (const el of KData.elementOrder) p.stats.power[el] = 1 + 0.06 * v(el) + this.masteryPower(p, el);   // v1.48: runestones' element bonus, and mastery
      for (const id of this.masteryNodes(p)) p.traits.add('m:' + id);
      const hpFrac = p.hp / p.maxHp, mFrac = p.mana / p.maxMana;
      const B = this.boons(p);
      p.maxHp = PD.hp + 10 * v('vitality') + B.hp;
      p.maxMana = PD.mana + 6 * v('mana') + B.mana;   // v1.01: 6 a point, as the Stats screen says and v0.47 decided (it gave 10)
      p.hp = Math.min(p.maxHp, Math.max(1, hpFrac * p.maxHp));
      p.mana = Math.min(p.maxMana, mFrac * p.maxMana);
      p.regenMul = 1 + 0.08 * v('focus') + B.regen;
    }
    // v1.37 (plan step 2): the powers held, from the falls recorded in `defeated` (KData.powers), so they are saved and
    // shared in co-op with no state of their own. defeat(id) records a fall and announces any power it gives.
    powersHeld() { const out = []; if (this.defeated) for (const id in KData.powers) if (this.defeated.has(KData.powers[id].from)) out.push(id); return out; }
    defeat(id) {
      const before = new Set(this.powersHeld());
      this.defeated.add(id);
      if (this.world && this.world.deep) for (const k of this.powersHeld()) if (!before.has(k)) { const P = KData.powers[k]; this.events.push({ type: 'toast', kind: 'big', text: `${P.name} · ${P.desc}` }); this.events.push({ type: 'power', id: k }); }
      for (const pl of this.players) this.applyStats(pl);
    }
    // Lasting gifts from the cave: each boss core, each champion beaten and each
    // rune tablet read makes the golem a little greater for good (KData.treasure.boons).
    // p (v2.0): in the deep world a champion's and a tablet's gifts count in their own band, as they counted in their own
    // cave before, so every boss meets the strength its fight was tuned for; boss cores count everywhere
    boons(p) {
      const T = KData.treasure.boons, cores = this.cores ? this.cores.size : 0, w = this.world, band = w && w.deep && p ? w.bandAt(p.y) : null;
      const inBand = y => band == null || w.bandAt(y) === band;
      let tabs = 0; if (this.read) for (const id of this.read) { const t = this.tablets && this.tablets[id]; if (!t || inBand(t.y)) tabs++; }
      let champs = 0; if (this.defeated) for (const d of this.defeated) if (String(d).startsWith('champ:')) { const e = band == null ? null : this.enemies.find(q => q.champion && 'champ:' + q.kind === d); if (!e || e.band === band) champs++; }
      return { mana: T.core.mana * cores + T.champion.mana * champs + T.tablet.mana * tabs, hp: T.champion.hp * champs, regen: T.core.regen * cores, cores, champs, tabs };
    }
    // ---------- runestones ----------
    makeRune(level, opts = {}) {
      const RU = KData.runes, R = this.rand;
      const pool = Object.keys(RU.types).filter(k => opts.type ? k === opts.type : !RU.types[k].rare);
      const type = pool[(R() * pool.length) | 0];
      const tier = opts.tier ?? RU.tierFor(level, R());
      return { id: ((R() * 1e9) | 0).toString(36), type, tier, level: Math.max(1, level | 0) };
    }
    dropRune(x, y, rune) {
      this.loot.push({ x, y, vx: (this.rand() - 0.5) * 60, vy: -90, rune, t: 0 });
    }
    // loose runestones fall, rest, and are picked up by touch
    lootTick() {
      const w = this.world, RU = KData.runes;
      for (const L of this.loot) {
        L.t += DT;
        // runestones float on water and magma (so a drop is never lost at the bottom of a lake)
        const inLiquid = KWorld.STATE[w.get(Math.round(L.x), Math.round(L.y))] === KWorld.ST.liquid;
        if (inLiquid && !L.wet && L.vy > 0 && w.get(Math.round(L.x), Math.round(L.y)) === M.WATER) this.splash(L.x, L.y, L.vy * 0.8, null, 4);
        L.wet = inLiquid;
        L.vy = inLiquid ? Math.max(L.vy - 600 * DT, -40) : Math.min(L.vy + 300 * DT, 200);
        const nx = L.x + L.vx * DT, ny = L.y + L.vy * DT;
        if (!SOLID[w.get(Math.round(nx), Math.round(ny))]) { L.x = nx; L.y = ny; }
        else { L.vx *= -0.3; L.vy = 0; if (!SOLID[w.get(Math.round(L.x), Math.round(L.y) + 1)]) L.y += 0.5; }
        L.vx *= Math.exp(-2 * DT);
        if (L.t < 0.4) continue;
        for (const p of this.players) {
          if (p.dead || Math.abs(p.x - L.x) > 10 || Math.abs((p.y - p.h / 2) - L.y) > 14) continue;
          if (p.inventory.length >= RU.bag) { if (!L.fullWarned) { this.events.push({ p: p.id, type: 'toast', text: 'Your bag of runestones is full. Break some at a Lodestone.' }); L.fullWarned = true; } continue; }
          L.rune.fresh = 1; p.inventory.push(L.rune); L.taken = true; this.sfx('rune', L.x, L.y);
          const T = RU.types[L.rune.type];
          this.events.push({ p: p.id, type: 'toast', kind: 'loot', text: `Found: ${T.name} · ${RU.tiers[L.rune.tier].name} · level ${L.rune.level}` });
          this.events.push({ type: 'save' });
          break;
        }
      }
      this.loot = this.loot.filter(L => !L.taken);
    }
    // ---------- treasure: shards from crystal, relic caches ----------
    treasureTick() {
      const w = this.world, T = KData.treasure;
      // each broken crystal cell throws out a shard that flies to the nearest player
      // (at most 400 in flight; the rest wait their turn instead of being lost)
      let k = 0;
      for (; k < w.broken.length && this.bits.length < 400; k += 2) this.bits.push({ x: w.broken[k] + 0.5, y: w.broken[k + 1] + 0.5, vx: (this.rand() - 0.5) * 120, vy: -40 - this.rand() * 80, t: 0 });
      w.broken.splice(0, k);
      for (const b of this.bits) {
        b.t += DT;
        let tgt = null, best = 160;
        for (const p of this.players) { if (p.dead) continue; const d = Math.hypot(p.x - b.x, p.y - p.h / 2 - b.y); if (d < best) { best = d; tgt = p; } }
        if (tgt && b.t > 0.25) {
          const dx = tgt.x - b.x, dy = tgt.y - tgt.h / 2 - b.y, d = Math.hypot(dx, dy) || 1, a = 900;
          b.vx += dx / d * a * DT; b.vy += dy / d * a * DT;
          b.vx *= Math.exp(-2 * DT); b.vy *= Math.exp(-2 * DT);
          if (d < 6) { tgt.shards = (tgt.shards || 0) + 1; b.done = true; this.events.push({ p: tgt.id, type: 'shard' }); if (this.time - (this.shardSndAt || -1) > 0.05) { this.shardSndAt = this.time; this.sfx('shard', b.x, b.y, 0.7); } }
        } else { b.vy += 200 * DT; b.vx *= Math.exp(-3 * DT); }
        b.x += b.vx * DT; b.y += b.vy * DT;
        if (b.t > 6) b.done = true;
      }
      this.bits = this.bits.filter(b => !b.done);
      // caches open at a touch
      const held = this.powersHeld();
      for (const c of w.caches) {
        if (c.sealed && !held.includes(c.sealed)) continue;
        if (this.opened.has(c.id)) { const sp = this.spellAt && this.spellAt.get('cache:' + c.id); if (sp) for (const p of this.players) if (!p.dead && Math.abs(p.x - c.x) <= 9 && Math.abs(p.y - c.y) <= 10 && !p.known.includes(sp)) this.tome(p, sp); continue; }   // (v1.52, review: and here)   // v1.38 (review): a sealed cache opens only for its power; diving into a well and out again, or cooling and digging down, no longer takes it
        for (const p of this.players) {
          if (p.dead || Math.abs(p.x - c.x) > 9 || Math.abs(p.y - c.y) > 10) continue;
          this.openCache(p, c);
          break;
        }
      }
    }
    openCache(p, c) {
      const T = KData.treasure, RU = KData.runes;
      this.opened.add(c.id);
      const SU = this.world.surprises;   // v1.51: the bait's plank is pulled away; the dam breaks
      if (SU && SU.bait && SU.bait.cache === c.id) { const w = this.world; w.building = true; for (const i of SU.bait.plank) if (w.mat[i] === M.WOOD) { w.put(i, M.EMPTY); } w.building = false; this.sfx('crumble', c.x, c.y - 20, 1.3); this.shake = Math.max(this.shake, 4); }
      if (SU && SU.dam && SU.dam.cache === c.id) { const w = this.world; w.building = true; for (const i of SU.dam.cells) if (w.mat[i] === M.BRICK) w.put(i, M.EMPTY); w.building = false; this.sfx('crumble', c.x, c.y, 1.5); this.sfx('splash', c.x, c.y, 1.2); this.shake = Math.max(this.shake, 6); }
      const shards = T.shards(c.level) * (c.sealed ? 3 : 1);   // v1.37: behind a barrier, three times the shards, the best grade and always a tome
      p.shards = (p.shards || 0) + shards;
      // a runestone a grade better than a drop would usually be; deep caches may hold the Crucible
      const crucible = this.rand() < T.crucibleChance(c.level) && !this.hasRune(p, 'crucible');
      const rune = crucible ? this.makeRune(c.level, { type: 'crucible', tier: 2 }) : this.makeRune(c.level, { tier: c.sealed ? 2 : Math.min(2, RU.tierFor(c.level, this.rand()) + 1) });
      if (p.inventory.length < RU.bag) { rune.fresh = 1; p.inventory.push(rune); } else this.dropRune(c.x, c.y - 6, rune);
      this.events.push({ p: p.id, type: 'toast', kind: 'loot', text: `Relic cache opened · ${RU.types[rune.type].name} (${RU.tiers[rune.tier].name}) · ${shards} shards` });
      { const placed = this.spellAt && this.spellAt.get('cache:' + c.id);   // v1.49: in the deep world a cache teaches only the spell placed in it
        if (placed) { if (!p.known.includes(placed)) this.tome(p, placed); }
        else if (!this.world.deep && (c.sealed || this.rand() < KData.treasure.tomeChance)) this.tome(p, null, KData.treasure.tierFor(c.level)); }
      this.gainXp(p, T.xp(c.level), 'cache');
      this.sfx('cache', c.x, c.y);
      this.burst(c.x, c.y - 4, 24, [[255, 211, 122], [255, 240, 200]], 120);
      this.fx.push({ kind: 'flash', x: c.x, y: c.y - 4, r: 30, t: 0, T: 0.4, color: [255, 211, 122] });
      this.events.push({ type: 'save' });
    }
    // ---------- special spells ----------
    learn(p, id, how) {
      if (p.known.includes(id)) return false;
      p.known.push(id);
      this.events.push({ p: p.id, type: 'learn', id, how });
      this.events.push({ type: 'save' });
      return true;
    }
    // a tome teaches one special spell you do not know: one of the three cheapest, or a named one
    // A tome (or tablet) teaches one special spell you do not know, of at most
    // the given tier: the lowest tier you have not finished, so the cave
    // teaches the simple ones first. best: prefer the highest tier allowed
    // (tablets and champions). Returns the spell's id, or null if none is left.
    tome(p, id, maxTier = 5, best = false) {
      const S = KData.specials;
      if (!id || p.known.includes(id)) {
        const left = Object.keys(S).filter(k => !p.known.includes(k) && S[k].tier <= maxTier && !(this.spellBand && this.spellBand[k] != null));   // (v1.49: never one placed somewhere else)
        if (!left.length) return null;
        const t = best ? Math.max(...left.map(k => S[k].tier)) : Math.min(...left.map(k => S[k].tier));
        const pool = left.filter(k => S[k].tier === t);
        id = pool[(this.rand() * pool.length) | 0];
      }
      this.learn(p, id, 'tome');
      return id;
    }
    meteor(p, S, x, y) {
      const w = this.world;
      let sy = y;
      for (let k = 0; k < 150 && sy > 4 && !BLOCKS(w.get(Math.round(x), Math.round(sy - 1))); k++) sy--;
      const sp = { radius: S.radius, power: S.power, knock: 300, ignite: 0.6, color: [255, 150, 52], vis: 2.3 };
      this.projectiles.push({ kind: 'fireball', sp, key: 'earth+fire', owner: p, x, y: sy + 3, vx: (this.rand() - 0.5) * 16, vy: 230, g: 220, age: 0 });
      this.fx.push({ kind: 'flash', x, y: sy + 3, r: 20, t: 0, T: 0.25, color: [255, 150, 60] });
    }
    // Where an aimed special spell lands: at the pointer, no further than the
    // spell's range, and never through a wall (it stops at the first one on the
    // way). Geyser, Meteor and Cataclysm then drop to the ground below that
    // point. Phase is the exception: it goes through walls, to the open spot
    // nearest the pointer along the line. Returns { x, y, r } or null.
    specialTarget(p, id) {
      const S = KData.specials[id], w = this.world;
      if (!S || !(S.range || S.dist)) return null;
      const c = this.chest(p), dx = Math.cos(p.aim), dy = Math.sin(p.aim);
      if (id === 'phase') {
        // v2.0: it goes through walls, but never through bedrock or a footing (the deep world's floors would be no floor)
        const fx = w.ray(p.x, p.y - p.h / 2, dx, dy, S.dist + 2, m => FIXED_M(m)), lim = fx.hit ? Math.max(0, fx.dist - 2) : 1e9;
        for (let d = Math.min(S.dist, Math.max(8, p.aimDist), lim); d >= 6; d -= 1) {
          const x = p.x + dx * d, y = p.y + dy * d;
          if (x > 8 && y > 20 && x < w.w - 8 && y < w.h - 8 && !this.collides(p, x, y)) return { x, y, r: 8, feet: true };
        }
        return null;
      }
      const h = w.ray(c.x, c.y, dx, dy, Math.min(S.range, Math.max(10, p.aimDist)));
      const t = { x: h.hit ? h.lx - dx : h.x, y: h.hit ? h.ly - dy : h.y, r: S.radius || 10 };
      if (!S.air) for (let k = 0; k < 140 && !SOLID[w.get(Math.round(t.x), Math.round(t.y + 1))]; k++) t.y++;
      return t;
    }
    castSpecial(p, id) {
      const S = KData.specials[id], w = this.world, R = this.rand;
      this.learn(p, id, 'typed');
      const c = this.chest(p), dx = Math.cos(p.aim), dy = Math.sin(p.aim);
      const aimAt = () => this.specialTarget(p, id);
      const ring = (x, y, r, color) => { this.fx.push({ kind: 'ring', x, y, r0: 3, r1: r, t: 0, T: 0.3, color }); this.fx.push({ kind: 'flash', x, y, r: r + 10, t: 0, T: 0.2, color }); };
      if (id === 'geyser') {
        const t = aimAt(), gy = t.y;
        this.hitRadius(t.x, gy - 8, S.radius, S.power, 0, p, p, 'water+fire');
        for (const o of this.actors) if (o !== p && !o.dead && Math.abs(o.x - t.x) < S.radius && Math.abs(o.y - gy) < S.radius + 6) o.vy = Math.min(o.vy, -300);
        for (let k = 0; k < 60; k++) this.parts.push({ x: t.x + (R() - 0.5) * 8, y: gy - 1, vx: (R() - 0.5) * 60, vy: -200 - R() * 220, g: 380, mat: R() < 0.7 ? M.WATER : M.STEAM, life: 3, owner: p });
        for (let k = 0; k < 40; k++) { const x = Math.round(t.x + (R() - 0.5) * 8), y = Math.round(gy - R() * 40); if (w.get(x, y) === M.EMPTY) w.set(x, y, M.STEAM); }
        ring(t.x, gy - 6, S.radius, [200, 220, 255]);
        this.sfx('splash', t.x, gy, 1.2); this.sfx('whoosh', t.x, gy, 1);
        this.shake = Math.max(this.shake, 2);
      } else if (id === 'haste') {
        p.hasteT = S.time;
        ring(p.x, p.y - 8, 20, [255, 220, 140]); this.sfx('blink', p.x, p.y, 1);
      } else if (id === 'phase') {
        const c0 = { x: p.x, y: p.y - p.h / 2 };
        const t = this.specialTarget(p, id);
        if (t) { p.x = t.x; p.y = t.y; }
        p.vx *= 0.2; p.vy = 0; p.safeT = 0.6;
        this.fx.push({ kind: 'bolt', pts: this.jagged(c0.x, c0.y, p.x, p.y - p.h / 2), t: 0, T: 0.25, color: [200, 196, 255] });
        ring(p.x, p.y - 8, 16, [200, 196, 255]); this.sfx('blink', p.x, p.y, 1);
      } else if (id === 'meteor') {
        const t = aimAt();
        this.meteor(p, S, t.x, t.y); this.sfx('whoosh', t.x, t.y, 1);
      } else if (id === 'cataclysm') {
        const t = aimAt();
        this.storms.push({ kind: 'meteors', x: t.x, y: t.y, t: S.count * 0.4 + 0.3, next: 0, left: S.count, owner: p });
        this.sfx('stirs', p.x, p.y, 1);
      } else if (id === 'quake') {
        for (const o of this.actors) {
          if (o === p || o.dead || o.kind === 'player') continue;
          const d = Math.hypot(o.x - p.x, o.y - p.y);
          if (d > S.radius) continue;
          this.hurt(o, S.power * (1 - d / S.radius * 0.5), Math.sign(o.x - p.x) * 60, -170, 'quake', p, 'earth+earth+earth+water');
          o.slowT = Math.max(o.slowT || 0, 2.5);
        }
        for (let k = 0; k < 14; k++) {
          const x = p.x + (R() - 0.5) * 2 * S.radius;
          let y = p.y - 12, n = 0;
          while (n++ < 90 && !KWorld.SOLID[w.get(Math.round(x), Math.round(y))]) y--;
          if (n < 90 && n > 6) for (let j = 0; j < 6; j++) this.parts.push({ x: x + (R() - 0.5) * 8, y: y + 2, vx: (R() - 0.5) * 30, vy: R() * 40, g: 380, mat: M.EARTH, life: 4, owner: p });
        }
        ring(p.x, p.y - 4, 60, [196, 152, 136]);
        this.sfx('bigboom', p.x, p.y, 1); this.sfx('rumble', p.x, p.y, 1);
        this.shake = Math.max(this.shake, 6);
      } else if (id === 'stoneskin') {
        p.skinT = S.time;
        ring(p.x, p.y - 8, 18, [190, 196, 210]); this.sfx('earth', p.x, p.y, 1);
      } else if (id === 'thunderstorm') {
        const t = aimAt();
        this.storms.push({ kind: 'storm', S, x: t.x, y: t.y, t: S.time, next: 0.2, owner: p });
        this.sfx('stirs', t.x, t.y, 0.8);
      } else if (id === 'maelstrom') {
        this.storms.push({ kind: 'storm', S, follow: true, x: p.x, y: p.y - 10, t: S.time, next: 0.2, owner: p });
        this.sfx('stirs', p.x, p.y, 1); this.sfx('roar', p.x, p.y, 0.6);
      } else if (id === 'mend') {
        p.mendT = S.time;
        ring(p.x, p.y - 8, 20, [150, 230, 170]); this.sfx('splash', p.x, p.y, 0.8); this.sfx('stone', p.x, p.y, 0.6);
      } else if (id === 'lantern') {
        const cs = w.cs;
        for (let cy = Math.floor((p.y - S.radius * 0.6) / cs); cy <= (p.y + S.radius * 0.6) / cs; cy++) for (let cx = Math.floor((p.x - S.radius) / cs); cx <= (p.x + S.radius) / cs; cx++)
          if (cx >= 0 && cy >= 0 && cx < w.cw && cy < w.ch) w.explored[cy * w.cw + cx] = 1;
        this.fx.push({ kind: 'flash', x: p.x, y: p.y - 10, r: 150, t: 0, T: 0.9, color: [255, 240, 190] });
        this.fx.push({ kind: 'ring', x: p.x, y: p.y - 10, r0: 6, r1: 150, t: 0, T: 0.7, color: [255, 240, 190] });
        this.sfx('blink', p.x, p.y, 1); this.sfx('stone', p.x, p.y, 0.8);
      } else if (id === 'bridge') {
        // from your feet towards the pointer, at most a gentle slope
        const dir = dx >= 0 ? 1 : -1, slope = Math.max(-0.5, Math.min(0.5, dy / (Math.abs(dx) || 0.01)));
        for (let k = 0; k < S.length; k++) {
          const x = Math.round(p.x + dir * (k - 4)), y0 = Math.round(p.y + 1 + slope * Math.max(0, k - 4));
          for (let t2 = 0; t2 < S.thick; t2++) { const m = w.get(x, y0 + t2); if (w.inb(x, y0 + t2) && !SOLID[m] && !this.actorAt(x, y0 + t2, p)) w.set(x, y0 + t2, M.DIRT); }
          if (k % 6 === 0) this.burst(x, y0, 2, [[184, 140, 128], [132, 84, 100]], 40);
        }
        this.sfx('rumble', p.x, p.y, 1); this.sfx('earth', p.x, p.y, 0.8);
      } else if (id === 'chain') {
        // the first enemy along the aim, then on to the nearest not yet hit
        let cur = null, from = { x: c.x, y: c.y };
        for (let d = 4; d <= S.range && !cur; d += 2) { const x = c.x + dx * d, y = c.y + dy * d; if (BLOCKS(w.get(Math.floor(x), Math.floor(y)))) break; const a = this.actorAt(x, y, p, 3); if (a && a.kind !== 'player') cur = a; }
        if (!cur) {
          // nothing on the line: the enemy nearest your pointer, if you can see it
          const t = { x: c.x + dx * Math.min(S.range, p.aimDist), y: c.y + dy * Math.min(S.range, p.aimDist) };
          let bd = 60;
          for (const o of this.actors) { if (o.dead || o.kind === 'player') continue; const d = Math.hypot(o.x - t.x, o.y - o.h / 2 - t.y), L2 = Math.hypot(o.x - c.x, o.y - o.h / 2 - c.y) || 1;
            if (d < bd && L2 <= S.range && !w.ray(c.x, c.y, (o.x - c.x) / L2, (o.y - o.h / 2 - c.y) / L2, L2 - 4).hit) { bd = d; cur = o; } }
        }
        const hit = new Set();
        if (!cur) { this.fx.push({ kind: 'bolt', pts: this.jagged(c.x, c.y, c.x + dx * 60, c.y + dy * 60), t: 0, T: 0.16, color: [190, 230, 255], wide: 1.6 }); }
        for (let n = 0; cur && n < S.hops; n++) {
          hit.add(cur);
          this.fx.push({ kind: 'bolt', pts: this.jagged(from.x, from.y, cur.x, cur.y - cur.h / 2), t: 0, T: 0.2 + n * 0.02, color: [190, 230, 255], wide: 1.8 });
          this.hurt(cur, S.power, 0, -30, 'bolt', p, 'lightning+lightning+water');
          from = { x: cur.x, y: cur.y - cur.h / 2 };
          let best = null, bd = S.hop;
          for (const o of this.actors) { if (hit.has(o) || o.dead || o.kind === 'player') continue; const d = Math.hypot(o.x - from.x, o.y - o.h / 2 - from.y); if (d < bd) { bd = d; best = o; } }
          cur = best;
        }
        this.sfx('bolt', c.x, c.y, 1); this.sfx('shock', c.x, c.y, 0.8);
      } else if (id === 'firewall') {
        const t = aimAt();
        this.storms.push({ kind: 'firewall', S, x: t.x, y: t.y, t: S.time, next: 0, owner: p });
        this.sfx('nova', t.x, t.y, 1);
      } else if (id === 'deluge') {
        const t = aimAt();
        this.storms.push({ kind: 'rain', S, x: t.x, y: t.y, t: S.time, next: 0, owner: p });
        this.sfx('splash', t.x, t.y, 1.2);
      } else if (id === 'well') {
        const t = aimAt();
        this.storms.push({ kind: 'well', S, x: t.x, y: t.y, t: S.time, next: 0, owner: p });
        this.sfx('stirs', t.x, t.y, 0.7); this.sfx('shock', t.x, t.y, 0.8);
      } else if (id === 'inferno') {
        this.storms.push({ kind: 'inferno', S, follow: true, x: p.x, y: p.y - 8, t: 1.1, next: 0, n: 0, owner: p });
        p.safeT = 2;
      } else if (id === 'sanctuary') {
        this.storms.push({ kind: 'sanct', S, x: p.x, y: p.y - 8, t: S.time, next: 0, owner: p });
        this.sfx('stone', p.x, p.y, 1.2);
      } else if (id === 'tunnel') {
        const hitSet = new Set([p]);
        for (let d = 8; d <= S.length; d += 4) {
          const x = c.x + dx * d, y = c.y + dy * d;
          if (x < 14 || y < 14 || x > w.w - 14 || y > w.h - 14) break;
          w.explode(x, y, S.radius);
          for (const o of this.actors) if (!hitSet.has(o) && !o.dead && Math.hypot(o.x - x, o.y - o.h / 2 - y) < S.radius + 4) { hitSet.add(o); this.hurt(o, S.power, dx * 200, dy * 200 - 40, 'spear', p, 'earth+lightning+earth'); }
          if (d % 24 === 8) this.burst(x, y, 4, [[184, 140, 128], [132, 84, 100]], 90);
        }
        this.fx.push({ kind: 'beam', x0: c.x, y0: c.y, x1: c.x + dx * S.length, y1: c.y + dy * S.length, t: 0, T: 0.25, color: [200, 196, 210], wide: 2.4 });
        this.sfx('bigboom', c.x, c.y, 0.9); this.sfx('rumble', c.x, c.y, 1); this.shake = Math.max(this.shake, 4);
      } else if (id === 'prism') {
        p.prismT = S.time;
        for (const [k, col] of [[0, [255, 122, 47]], [1, [63, 169, 255]], [2, [200, 154, 74]], [3, [255, 242, 122]]]) this.fx.push({ kind: 'ring', x: p.x, y: p.y - 8, r0: 2, r1: 14 + k * 7, t: 0, T: 0.35 + k * 0.08, color: col });
        this.sfx('rune', p.x, p.y, 1.2);
      } else if (id === 'avalanche') {
        const t = aimAt();
        this.storms.push({ kind: 'rocks', S, x: t.x, y: t.y, t: S.count * 0.3 + 0.2, next: 0, left: S.count, owner: p });
        this.sfx('rumble', t.x, t.y, 1.4);
      } else if (id === 'phoenix') {
        p.phoenixT = S.time;
        ring(p.x, p.y - 8, 26, [255, 170, 70]); this.sfx('nova', p.x, p.y, 1); this.sfx('rune', p.x, p.y, 0.8);
      } else if (id === 'titan') {
        p.titanT = S.time;
        ring(p.x, p.y - 8, 26, [255, 211, 122]); this.sfx('slam', p.x, p.y, 0.8); this.shake = Math.max(this.shake, 3);
      } else if (id === 'judgement') {
        const t = aimAt();
        let top = t.y; for (let n = 0; n < 220 && !BLOCKS(w.get(Math.round(t.x), Math.round(top - 1))); n++) top--;
        for (const o of [-3, 0, 3]) this.fx.push({ kind: 'bolt', pts: this.jagged(t.x + o, top, t.x, t.y), t: 0, T: 0.45, color: [255, 246, 170], wide: 2.6 });
        this.fx.push({ kind: 'flash', x: t.x, y: t.y - 6, r: 120, t: 0, T: 0.6, color: [255, 250, 210] });
        this.fx.push({ kind: 'ring', x: t.x, y: t.y - 4, r0: 6, r1: S.chainRadius, t: 0, T: 0.5, color: [255, 246, 170] });
        w.explode(t.x, t.y - 2, 14, { fire: 0.5, boil: 1 });
        for (const o of this.actors) {
          if (o === p || o.dead || o.kind === 'player') continue;
          const d = Math.hypot(o.x - t.x, o.y - o.h / 2 - t.y);
          if (d < S.radius + o.w / 2) this.hurt(o, S.power, Math.sign(o.x - t.x) * 200, -260, 'bolt', p, 'lightning+lightning+fire');
          else if (d < S.chainRadius) { this.hurt(o, S.chainPower, 0, -60, 'bolt', p, 'lightning+lightning+fire'); this.fx.push({ kind: 'bolt', pts: this.jagged(t.x, t.y - 4, o.x, o.y - o.h / 2), t: 0, T: 0.3, color: [255, 246, 170], wide: 1.4 }); }
        }
        this.sfx('bigboom', t.x, t.y, 1.6); this.sfx('bolt', t.x, t.y, 1.4); this.shake = Math.max(this.shake, 9); this.hitStop = Math.max(this.hitStop || 0, 0.12);
      } else if (id === 'meltdown') {
        // at the pointer, or the face of the first wall on the way: the rock there melts
        const t = aimAt(), x = t.x + dx * 6, y = t.y + dy * 6;
        const n = w.meltRock(x, y, S.radius);
        this.hitRadius(x, y, S.radius + 4, S.power, 160, p, p, 'fire+earth+fire');
        p.safeT = Math.max(p.safeT || 0, 1.5);
        this.fx.push({ kind: 'ring', x, y, r0: 3, r1: S.radius + 2, t: 0, T: 0.4, color: [255, 150, 60] });
        this.fx.push({ kind: 'flash', x, y, r: 46, t: 0, T: 0.5, color: [255, 150, 60] });
        this.burst(x, y, 26, [[255, 190, 90], [255, 120, 40]], 130);
        if (!n) this.events.push({ p: p.id, type: 'toast', text: 'Meltdown found no rock to melt there' });
        this.sfx('bigboom', x, y, 1); this.sfx('magma', x, y, 1.2); this.shake = Math.max(this.shake, 5);
      } else if (id === 'worldbreaker') {
        for (const o of this.actors) {
          if (o === p || o.dead || o.kind === 'player') continue;
          const d = Math.hypot(o.x - p.x, o.y - p.y);
          if (d > S.radius) continue;
          this.hurt(o, S.power * (1 - d / S.radius * 0.5), Math.sign(o.x - p.x) * 160, -260, 'quake', p, 'earth+earth+lightning+fire');
          o.slowT = Math.max(o.slowT || 0, 4);
        }
        // the dirt around you is torn open (never right under your feet)
        for (let k = 0; k < 34; k++) {
          const an = R() * Math.PI * 2, d = 26 + R() * 110, x = p.x + Math.cos(an) * d, y = p.y - 10 + Math.sin(an) * d * 0.7;
          if (Math.abs(x - p.x) < 20 && y > p.y - 4) continue;
          w.explode(x, y, 6 + R() * 6, { fire: 0.15 });
        }
        for (let k = 0; k < 40; k++) this.parts.push({ x: p.x + (R() - 0.5) * 240, y: p.y - 40 - R() * 60, vx: (R() - 0.5) * 80, vy: R() * 60, g: 380, mat: M.EARTH, life: 4, owner: p });
        for (const r1 of [60, 130, 220]) this.fx.push({ kind: 'ring', x: p.x, y: p.y - 6, r0: 6, r1, t: 0, T: 0.35 + r1 / 400, color: [220, 180, 140] });
        this.fx.push({ kind: 'flash', x: p.x, y: p.y - 6, r: 140, t: 0, T: 0.5, color: [255, 200, 140] });
        p.safeT = 2;
        this.sfx('bigboom', p.x, p.y, 1.6); this.sfx('slam', p.x, p.y, 1.4); this.sfx('rumble', p.x, p.y, 1.4);
        this.shake = Math.max(this.shake, 12); this.hitStop = Math.max(this.hitStop || 0, 0.15);
      } else if (id === 'stillness') {
        this.stillT = S.time;
        for (const o of this.actors) if (o.kind !== 'player') { o.vx = 0; if (o.flying) o.vy = 0; }
        this.fx.push({ kind: 'ring', x: p.x, y: p.y - 8, r0: 6, r1: 200, t: 0, T: 0.9, color: [200, 210, 255] });
        this.fx.push({ kind: 'flash', x: p.x, y: p.y - 8, r: 160, t: 0, T: 0.8, color: [190, 200, 255] });
        this.sfx('stone', p.x, p.y, 1.4); this.sfx('blink', p.x, p.y, 1);
      }
    }
    // Special spells that last: storms, walls of fire, rain, the pull, rings of
    // fire, sanctuaries, and showers of meteors and boulders.
    updateStorms() {
      if (!this.storms.length) return;
      const w = this.world, R = this.rand, SP = KData.specials;
      const foes = (x, y, r) => this.actors.filter(o => !o.dead && o.kind !== 'player' && Math.hypot(o.x - x, o.y - o.h / 2 - y) < r);
      for (const s of this.storms) {
        const S = s.S || SP.thunderstorm, p = s.owner;
        s.t -= DT; s.next -= DT;
        if (s.follow && p && !p.dead) { s.x = p.x; s.y = p.y - 10; }
        if (s.kind === 'meteors') {
          if (s.next <= 0 && s.left > 0) { s.left--; s.next = 0.4; this.meteor(p, SP.cataclysm, s.x + (R() - 0.5) * 2 * SP.cataclysm.spread, s.y); this.sfx('whoosh', s.x, s.y, 0.8); }
        } else if (s.kind === 'rocks') {
          if (s.next <= 0 && s.left > 0) {
            s.left--; s.next = 0.3;
            const x = s.x + (R() - 0.5) * 2 * S.spread;
            let sy = s.y; for (let k = 0; k < 160 && sy > 4 && !BLOCKS(w.get(Math.round(x), Math.round(sy - 1))); k++) sy--;
            this.projectiles.push({ kind: 'boulder', sp: { power: S.power, knock: 320, dig: 11, rubble: 12, vis: 2.2, splash: 20 }, key: 'earth+earth', owner: p, x, y: sy + 4, vx: (R() - 0.5) * 30, vy: 200, g: 380, age: 0 });
            this.sfx('earth', x, sy, 0.8);
          }
        } else if (s.kind === 'firewall') {
          for (let k = 0; k < 6; k++) {
            const x = Math.round(s.x + (R() - 0.5) * 2 * S.width);
            let gy = Math.round(s.y); for (let n = 0; n < 24 && SOLID[w.get(x, gy)]; n++) gy--; for (let n = 0; n < 24 && !SOLID[w.get(x, gy + 1)]; n++) gy++;
            const y = gy - Math.floor(R() * S.height * (0.4 + 0.6 * R()));
            if (w.get(x, y) === M.EMPTY) w.set(x, y, M.FIRE);
          }
          for (const o of this.actors) if (!o.dead && o.kind !== 'player' && Math.abs(o.x - s.x) < S.width + o.w / 2 && Math.abs(o.y - s.y) < S.height + 8) this.hurt(o, S.power * DT, 0, 0, 'burn', p, 'fire+earth');
        } else if (s.kind === 'rain') {
          for (let k = 0; k < S.perTick; k++) this.parts.push({ x: s.x + (R() - 0.5) * 2 * S.spread, y: s.y + (R() - 0.5) * 6, vx: (R() - 0.5) * 30, vy: 60 + R() * 60, g: 260, mat: M.WATER, life: 4, owner: p });
          if (s.next <= 0) { s.next = 0.5; this.fx.push({ kind: 'ring', x: s.x, y: s.y, r0: 3, r1: S.spread, t: 0, T: 0.4, color: [110, 170, 255] }); }
        } else if (s.kind === 'well') {
          for (const o of foes(s.x, s.y, S.radius)) {
            if (o.kind === 'boss' || o.anchored) { this.hurt(o, S.power * DT, 0, 0, 'shock', p, 'lightning+earth'); continue; }
            const ddx = s.x - o.x, ddy = s.y - (o.y - o.h / 2), d = Math.hypot(ddx, ddy) || 1, pull = (o.champion ? 300 : 900) * DT;
            o.vx += ddx / d * pull; o.vy += ddy / d * pull * (o.flying ? 1 : 0.8) - (o.flying ? 0 : 200 * DT);
            this.hurt(o, S.power * DT, 0, 0, 'shock', p, 'lightning+earth');
          }
          if (s.next <= 0) { s.next = 0.35; this.fx.push({ kind: 'ring', x: s.x, y: s.y, r0: S.radius, r1: 4, t: 0, T: 0.35, color: [200, 196, 255] }); }
        } else if (s.kind === 'inferno') {
          if (s.next <= 0 && s.n < S.radii.length) {
            const r = S.radii[s.n++]; s.next = 0.34;
            this.hitRadius(s.x, s.y, r, S.power, 260, p, p, 'fire+fire+lightning');
            this.fx.push({ kind: 'ring', x: s.x, y: s.y, r0: Math.max(3, r - 26), r1: r, t: 0, T: 0.3, color: [255, 150, 60] });
            this.fx.push({ kind: 'flash', x: s.x, y: s.y, r: r + 20, t: 0, T: 0.25, color: [255, 150, 60] });
            for (let k = 0; k < 26; k++) { const an = R() * Math.PI * 2, x = Math.round(s.x + Math.cos(an) * r * (0.8 + R() * 0.2)), y = Math.round(s.y + Math.sin(an) * r * (0.8 + R() * 0.2)); if (w.get(x, y) === M.EMPTY) w.set(x, y, M.FIRE); }
            if (p) p.safeT = Math.max(p.safeT || 0, 1.5);
            this.sfx('nova', s.x, s.y, 1 + s.n * 0.15); this.shake = Math.max(this.shake, 2 + s.n);
          }
        } else if (s.kind === 'sanct') {
          for (const q of this.players) if (!q.dead && Math.hypot(q.x - s.x, q.y - 8 - s.y) < S.radius) q.hp = Math.min(q.maxHp, q.hp + q.maxHp * S.heal * DT);
          for (const o of foes(s.x, s.y, S.radius)) o.slowT = Math.max(o.slowT || 0, 0.4);
          if (s.next <= 0) { s.next = 0.7; this.fx.push({ kind: 'ring', x: s.x, y: s.y, r0: S.radius - 1, r1: S.radius, t: 0, T: 0.7, color: [150, 230, 170] }); this.burst(s.x + (R() - 0.5) * S.radius, s.y + 6, 2, [[150, 230, 170], [200, 250, 220]], 30); }
        } else {
          // a storm: rain, and a bolt onto an enemy under it (or the ground)
          for (let k = 0; k < 2; k++) {
            const x = s.x + (R() - 0.5) * 2 * S.radius;
            let y = s.y; for (let n = 0; n < 60 && !BLOCKS(w.get(Math.round(x), Math.round(y - 1))); n++) y--;
            this.parts.push({ x, y: y + 1, vx: 0, vy: 160, g: 200, mat: M.WATER, life: 3, owner: p });
          }
          if (s.next > 0) continue;
          s.next = S.every;
          const near = foes(s.x, s.y, S.radius);
          let tx, ty, target = null;
          if (near.length) { target = near[(R() * near.length) | 0]; tx = target.x; ty = target.y - target.h / 2; }
          else { tx = s.x + (R() - 0.5) * 2 * S.radius; ty = s.y; for (let n = 0; n < 60 && !BLOCKS(w.get(Math.round(tx), Math.round(ty + 1))); n++) ty++; }
          let top = ty; for (let n = 0; n < 90 && !BLOCKS(w.get(Math.round(tx), Math.round(top - 1))); n++) top--;
          this.fx.push({ kind: 'bolt', pts: this.jagged(tx + (R() - 0.5) * 10, top, tx, ty), t: 0, T: 0.18, color: [190, 230, 255] });
          this.fx.push({ kind: 'flash', x: tx, y: ty, r: 16, t: 0, T: 0.15, color: [190, 230, 255] });
          if (target) { target.wetT = KData.statuses.wet.time; this.hurt(target, S.power, 0, -30, 'bolt', p, 'lightning+water'); }
          this.sfx('bolt', tx, ty, 0.8);
        }
      }
      this.storms = this.storms.filter(s => s.t > 0);
    }

    hasRune(p, type) { return Object.values(p.runes).some(r => r && r.type === type) || p.inventory.some(r => r.type === type); }
    describeTreasure(wx, wy) {
      for (const t of this.tablets) if (Math.abs(wx - t.x) < 5 && wy > t.y - 12 && wy < t.y + 1)
        return this.read.has(t.id) ? ['Rune tablet (read)', 'You have learned what it had to teach.'] : [`Rune tablet · Level ${t.level}`, 'Runes cut into a standing slab. Touch it to learn a special spell.'];
      for (const c of this.world.caches) if (Math.abs(wx - c.x) < 6 && wy > c.y - 7 && wy < c.y + 1) {
        const how = { buried: 'Buried in the dirt. Dig to it.', rock: 'Sealed inside rock. Only fire that melts rock reaches it.', magma: 'At the bottom of a magma pool. Wade, or cool the magma with water and dig.', flooded: 'At the bottom of a flooded basin. Swim down to it.', shrine: 'On an old shrine, in plain sight.', vault: 'At the bottom of a sunken vault. Swim down to it.', mine: 'At the end of an old mine.', 'flooded mine': 'At the flooded end of an old mine. Swim to it.', grotto: 'In a hidden grotto behind a chamber wall. Look for crystal in the wall.', forge: 'Inside a cold forge, behind its coal.', high: 'High in the ceiling. Fly, climb or build up to it.', camp: 'On a bunk in an old diggers\' camp.', ossuary: 'In a niche of an ossuary, among the bones.', 'flooded stair': 'At the foot of a flooded stair. Swim down to it.', lift: 'On a broken lift, left hanging under its winch.', sealed: 'In a vault sealed with hardstone. It opens for Delver\'s claws.', 'magma well': 'At the bottom of a well of magma. It opens for the Ember heart.' }[c.kind];
        return this.opened.has(c.id) ? ['Relic cache (empty)', 'Already opened.'] : [`Relic cache · Level ${c.level}`, `${how} Touch it to open it.`];
      }
      return null;
    }
    treasureDots(dot, pk) {
      const w = this.world;
      for (const t of this.tablets) if (!this.read.has(t.id) && w.explored[(t.y >> 5) * w.cw + (t.x >> 5)]) dot(t.x, t.y - 4, pk(150, 240, 230), true);
      for (const c of w.caches) if (!this.opened.has(c.id) && w.explored[(c.y >> 5) * w.cw + (c.x >> 5)]) dot(c.x, c.y - 3, pk(255, 211, 122), true);
    }
    // the Forge: shards buy stat points and raise a worn runestone's level
    buyPoint(p) {
      const cost = KData.treasure.pointCost(p.bought || 0);
      if ((p.shards || 0) < cost) return false;
      p.shards -= cost; p.bought = (p.bought || 0) + 1; p.points++;
      return true;
    }
    levelUpRune(p, slot) {
      const r = p.runes[slot], T = KData.treasure;
      if (!r || r.level >= T.maxRuneLevel) return false;
      const cost = T.levelUpCost(r);
      if ((p.shards || 0) < cost) return false;
      p.shards -= cost; r.level++;
      this.applyStats(p);
      return true;
    }
    saveExtra() { return { opened: [...this.opened], defeated: [...this.defeated], cores: [...this.cores], read: [...this.read], heard: [...(this.heard || [])], metKing: !!this.metKing, ended: !!this.ended, darkDone: !!this.darkDone, lairs: (this.world.champLairs || []).map(L => [(L.lamps || []).map(d => d.lit > 0 ? 1 : 0), (L.beds || []).map(b => b.dead ? 1 : 0), (L.slabs || []).map(S => S.down ? 1 : 0)]), nodes: this.bosses.flatMap(b => b && b.parts ? b.parts.filter(q => q.node && q.dead).map(q => b.band * 10 + q.i) : []), played: Math.round(this.played), deaths: this.deaths, kills: this.kills, regen: this.regen,
      slain: this.enemies.filter(e => e.dead && !e.champion).map(e => [e.id, Math.round(e.backT ?? KData.cave.returnAfter)]) }; }   // the dead and how long until each comes back
    // Easy or hard: whether health comes back by itself (the pause page's switch). One setting for the cave, shared in co-op.
    setRegen(p, on) { this.regen = !!on; }
    // ---------- the goal ----------
    // Three champions hold the seals on the Emberwyrm's lair. While any stands, the wyrm sleeps under
    // its magma and nothing wakes or harms it. When it falls the cave is won, and a deeper one opens.
    // band: in the deep world each band's champions hold its own boss's seals
    sealsLeft(band) { let n = 0; for (const e of this.enemies) if (e.champion && !this.defeated.has('champ:' + e.kind) && (band == null || !this.world.deep || e.band === band)) n++; return n; }
    get won() { if (this.world.deep) return this.defeated.has(KData.acts[2].boss); return !!this.world.lair && this.defeated.has(this.world.lair.boss); }
    // v2.0: a band's gate is open once its boss has fallen, every time the world is built again (reset, load, co-op)
    syncGates() { if (!this.world.deep) return; for (let b = 0; b < 2; b++) if (this.defeated.has(KData.acts[b].boss)) this.world.openGate(b); }
    loadExtra(x) {
      if (!x) return;
      if (typeof x.regen === 'boolean') this.regen = x.regen;
      if (Array.isArray(x.slain)) for (const s of x.slain) { const e = Array.isArray(s) && this.enemies[s[0]]; if (e && e.id === s[0] && !e.champion && Number.isFinite(s[1])) { e.dead = true; e.hp = 0; e.backT = Math.max(0, Math.min(KData.cave.returnAfter * (1 + KData.cave.returnJitter), s[1])); } }
      if (Array.isArray(x.opened)) this.opened = new Set(x.opened.filter(Number.isInteger));
      if (Array.isArray(x.read)) this.read = new Set(x.read.filter(Number.isInteger));
      this.heard = new Set(Array.isArray(x.heard) ? x.heard.filter(id => Number.isInteger(id) && this.world.echoes && this.world.echoes[id]) : []);
      if (Array.isArray(x.defeated)) this.defeated = new Set(x.defeated.filter(id => KData.bosses[id] || (typeof id === 'string' && (id.startsWith('champ:') || id === 'golem:hollow'))));
      for (const e of this.enemies) if (e.kind === 'hollow' && this.defeated.has('golem:hollow')) { e.dead = true; e.hp = 0; e.gone = true; }
      for (const e of this.enemies) if (e.champion && this.defeated.has('champ:' + e.kind)) { e.dead = true; e.hp = 0; }
      this.metKing = x.metKing === true; this.ended = x.ended === true; this.darkDone = x.darkDone === true;
      if (Array.isArray(x.lairs)) (this.world.champLairs || []).forEach((L, k) => { const s = x.lairs[k]; if (!Array.isArray(s)) return; (L.lamps || []).forEach((d, j) => { if (s[0] && s[0][j] === 0) d.lit = 0; }); (L.beds || []).forEach((b, j) => { if (s[1] && s[1][j] === 1) b.dead = true; }); (L.slabs || []).forEach((S, j) => { if (s[2] && s[2][j] === 1) S.down = true; }); });   // v1.52 (review): lamps out, beds dead and slabs down stay so   // v1.46 (review): the King met (his Lodestone lines stop), and the ending watched
      this.nodesDown = new Set(Array.isArray(x.nodes) ? x.nodes.filter(Number.isInteger) : []);   // v1.45 (review): a fallen node stays fallen after a reload or a co-op rebuild (its floor is gone)
      for (const b of this.bosses) if (b && b.parts) for (const q of b.parts) if (q.node && this.nodesDown.has(b.band * 10 + q.i)) { q.dead = q.done = true; q.hp = 0; }
      if (Array.isArray(x.cores)) this.cores = new Set(x.cores.filter(c => typeof c === 'string'));
      this.bosses = this.bosses.map(b => b && this.defeated.has(b.type) ? null : b); this.syncGates();
      for (const k of ['played', 'deaths', 'kills']) if (Number.isFinite(x[k]) && x[k] >= 0) this[k] = x[k];
      for (const pl of this.players) this.applyStats(pl);
    }

    // ---------- the Emberwyrm ----------
    makeBoss() {
      const w = this.world, lairs = w.deep ? w.lairs : w.lair ? [w.lair] : [];
      this.bosses = lairs.map((L, band) => this.bossFor(L, band));
    }
    bossFor(L, band) {
      if (!L || this.defeated.has(L.boss)) return null;
      // the wyrm is the cave's last fight: a level above anything else in it (v2.0: in the deep world, one above its band: 9, 17, 25)
      const level = this.world.deep ? 9 + 8 * band : Math.max(L.level, 1 + this.world.enemyHomes.reduce((m, h) => Math.max(m, h.level), 0));
      const B = KData.bosses[L.boss], lv = level - 1, stats = KData.baseStats();
      stats.attack = B.attack + B.perLevel.attack * lv; stats.defence = B.defence + B.perLevel.defence * lv;
      const hp = Math.round(B.hp * (1 + B.perLevel.hp * lv));
      if (L.boss !== 'emberwyrm') {   // the King and the Heartroot hang in the air over the lake; x, y are their middle
        const x = L.x, y = L.surface - (L.chamber ? 30 : 44);   // (v1.41: the heart low over its pit)
        return { kind: 'boss', type: L.boss, boss: true, band, lair: L, level, x, y, vx: 0, vy: 0, w: 30, h: 36, segR: 16, home: { x, y }, hp, maxHp: hp, stats, dead: false, state: 'idle', t: 0, flash: 0,
          engaged: false, shut: L.boss === 'heartroot', awayT: 0, touchT: 0, cd: 2, n: 0, strikes: [], trail: [{ x, y }], facing: 1, lastHurt: -9 };
      }
      const x = L.x, y = L.surface + 18;
      return { kind: 'boss', type: L.boss, boss: true, band, lair: L, level, x, y, vx: 0, vy: 0, w: 18, h: 12, segR: 6,
        hp, maxHp: hp, stats, dead: false, state: 'swim', t: 0, flash: 0, engaged: false, awayT: 0, raged: false, touchT: 0,
        trail: Array.from({ length: 80 }, (_, i) => ({ x: x - i * 2, y })), facing: 1, lastHurt: -9 };
    }
    // distance from (x, y) to the nearest part of the wyrm
    bossNearest(b, x, y) {
      let best = { x: b.x, y: b.y - 6, d: Math.hypot(b.x - x, b.y - 6 - y) };
      for (let i = 4; i < b.trail.length; i += 5) { const s = b.trail[i], d = Math.hypot(s.x - x, s.y - y); if (d < best.d) best = { x: s.x, y: s.y, d }; }
      return best;
    }
    bossNear(b, x, y) { return this.bossNearest(b, x, y).d; }
    lakeTop(x, L = this._lair || this.world.lair) {
      // the highest magma cell in this column of the lair
      const w = this.world;
      for (let y = Math.floor(L.y - L.ry); y < L.y + L.ry * 2; y++) if (w.get(Math.round(x), y) === M.MAGMA) return y;
      return null;
    }
    // open lake below (x, y): the first thing straight down is magma
    openLakeBelow(x, y) {
      const w = this.world;
      for (let yy = Math.round(y); yy < w.h - 2; yy++) { const m = w.get(Math.round(x), yy); if (m === M.MAGMA) return yy; if (SOLID[m]) return null; }
      return null;
    }
    bossTick() { for (const b of this.bosses) if (b && !b.dead) { this._lair = b.lair; this.oneBossTick(b); } this._lair = null; }
    oneBossTick(b) {
      if (b.type === 'hollowking') return b.lair.hall ? this.hallKingTick(b) : this.kingTick(b);
      if (b.type === 'heartroot' && b.lair.chamber) return this.chamberHeartTick(b);
      if (b.type === 'heartroot') return this.heartTick(b);
      const B = KData.bosses[b.type], L = b.lair, w = this.world;
      b.flash = Math.max(0, b.flash - DT); b.t += DT; b.touchT = Math.max(0, b.touchT - DT);
      if (b.wetT > 0) b.wetT -= DT;
      if (b.slowT > 0) b.slowT -= DT;
      if (b.burnT > 0) b.burnT -= DT;
      const inLair = q => { const ax = (q.x - L.x) / (L.rx * 1.15), ay = (q.y - L.y) / (L.ry * 2); return ax * ax + ay * ay < 1; };   // v1.01: down to the lake's floor
      let p = null, best = 1e9;
      for (const q of this.players) if (!q.dead && inLair(q)) { const d = Math.hypot(q.x - b.x, q.y - b.y); if (d < best) { best = d; p = q; } }
      if (!p) {
        b.awayT += DT;
        if (b.engaged && b.awayT > B.reset) {
          // calm again: heals, and returns to the deepest magma in its lair
          b.engaged = false; b.raged = false; b.hp = b.maxHp; b.state = 'swim'; b.stranded = false; b.bellows = b.overflow = false; b.riseN = b.meltT = b.furnT = b.riseT = b.furnN = 0;   // (v1.44, review: the forge's phases too)
          if (w.get(Math.round(b.x), Math.round(b.y - 6)) !== M.MAGMA) {
            let best = null;
            for (let x = Math.floor(L.x - L.rx); x <= L.x + L.rx && !best; x += 3) for (let y = Math.floor(L.y + L.ry * 1.6); y > L.surface; y -= 2) if (w.get(x, y) === M.MAGMA && w.get(x, y - 6) === M.MAGMA) { best = { x, y }; break; }
            if (best) { b.x = best.x; b.y = best.y + 6; b.trail.forEach(s => { s.x = best.x; s.y = best.y; }); }
          }
        }
      } else {
        b.awayT = 0;
        const seals = this.sealsLeft(b.band);
        if (seals > 0) {   // still sealed: it sleeps, and says so now and then
          if (this.time - (b.sealSaid ?? -99) > 25) { b.sealSaid = this.time; this.events.push({ type: 'toast', kind: 'big', text: `${B.name} sleeps under its seals. ${seals === 1 ? 'One champion still stands' : seals + ' champions still stand'}.` }); }
          return;
        }
        if (!b.engaged) { b.engaged = true; this.events.push({ type: 'toast', kind: 'big', text: `${B.name} stirs in the magma` }); this.sfx('stirs', b.x, b.y, 1.4); }
      }
      const set = s => { b.state = s; b.t = 0; };
      const headIn = () => w.get(Math.round(b.x), Math.round(b.y - 6));
      const swimTo = (tx, ty, speed) => {
        const dx = tx - b.x, dy = ty - (b.y - 6), d = Math.hypot(dx, dy);
        if (d < 1) return;
        const sx = dx / d * speed * DT, sy = dy / d * speed * DT;
        const ok = (x, y) => w.get(Math.round(x), Math.round(y - 6)) === M.MAGMA;
        if (ok(b.x + sx, b.y + sy)) { b.x += sx; b.y += sy; }
        else if (ok(b.x + sx, b.y)) b.x += sx;
        else if (ok(b.x, b.y + sy)) b.y += sy;
        b.facing = sx >= 0 ? 1 : -1;
      };
      // below half health the lake rises once and it strikes more often
      if (b.engaged && !b.raged && b.hp < b.maxHp * B.rageAt) {
        b.raged = true;
        for (let x = Math.floor(L.x - L.rx * 1.1); x <= L.x + L.rx * 1.1; x++) {
          const top = this.lakeTop(x);
          if (top == null) continue;
          for (let k = 1; k <= B.rise; k++) if (w.get(x, top - k) === M.EMPTY && !(L.forge && top - k < L.surface - 6 - KData.deep.gate.above + 4)) { w.set(x, top - k, M.MAGMA); w.life[(top - k) * w.w + x] = 255; }
        }
        this.events.push({ type: 'toast', kind: 'big', text: 'The magma lake rises' });
        this.sfx('bigboom', b.x, b.y, 1.3);
        this.shake = Math.max(this.shake, 3);
      }
      if (!b.engaged || (!p && b.state !== 'breach' && b.state !== 'stranded')) {
        // nobody in the lair: it circles under the surface
        if (b.state !== 'swim' && b.state !== 'stranded') set('swim');
        if (headIn() === M.MAGMA) swimTo(L.x + Math.sin(this.time * 0.3) * L.rx * 0.5, L.surface + 20, B.swim * 0.4);
        else b.y += 60 * DT;
      } else switch (b.state) {
        case 'swim': {
          // cooled all round: stranded
          if (headIn() !== M.MAGMA) {
            // just above the surface (after spitting): sink back in; no magma anywhere near (the lake cooled): stranded
            let near = false;
            for (let dy = 0; dy <= 14 && !near; dy += 2) for (let dx = -8; dx <= 8; dx += 4) if (w.get(Math.round(b.x + dx), Math.round(b.y - 6 + dy)) === M.MAGMA) { near = true; break; }
            if (near) { b.y += 80 * DT; break; }
            b.strandFor = B.strand; set('stranded'); b.stranded = true; b.vy = 0; this.events.push({ type: 'toast', text: `${B.name} is stranded` }); break;
          }
          const top = this.lakeTop(p.x) ?? L.surface;
          swimTo(p.x, top + 14, B.swim);
          if (b.t > (b.raged ? 1.3 : 2.1)) {
            // pick where to come up: beside you, with nothing between that spot and you
            const spot = (offsets) => {
              for (const o of offsets) {
                const tx = p.x + p.vx * 0.3 + o, tt = this.lakeTop(tx);
                if (tt == null) continue;
                const dx = p.x - tx, dy = (p.y - p.h - 2) - (tt - 4), d = Math.hypot(dx, dy) || 1;
                if (!w.ray(tx, tt - 4, dx / d, dy / d, d).hit) return { x: tx, y: tt };
              }
              return null;
            };
            if (this.rand() < 0.62) {
              const t = spot([26, -26, 40, -40, 14, -14, 56, -56, 0]);
              if (t) { b.target = t; set('bubble'); this.sfx('bubble', t.x, t.y, 1.2); } else set('spit');
            } else {
              // spitting lobs over edges, so it only needs some distance from you
              b.target = null;
              for (const o of [70, -70, 90, -90, 55, -55, 110, -110]) { const tt = this.lakeTop(p.x + o); if (tt != null) { b.target = { x: p.x + o, y: tt }; break; } }
              set('spit');
            }
          }
          break;
        }
        case 'bubble': {
          // the warning: the magma bubbles where it will breach
          swimTo(b.target.x, b.target.y + 10, B.swim * 1.6);
          if (this.rand() < 0.5) this.burst(b.target.x + (this.rand() - 0.5) * 16, b.target.y - 1, 1, [[255, 196, 96], [255, 120, 40]], 60);
          if (b.t > B.bubble) {
            // a leap sized to reach just above you (not the ceiling)
            const rise = Math.max(24, (b.y - 6) - (p.y - p.h / 2) + 14);
            b.vy = -Math.min(B.breachUp, Math.sqrt(2 * B.gravity * rise));
            const tApex = -b.vy / B.gravity;
            b.vx = Math.max(-B.breach, Math.min(B.breach, (p.x - b.x) / (tApex * 1.15)));
            b.hitDone = false;
            this.burst(b.x, b.y - 6, 26, [[255, 196, 96], [255, 120, 40]], 160);
            this.shake = Math.max(this.shake, 2);
            this.sfx('roar', b.x, b.y, 1.3);
            set('breach');
          }
          break;
        }
        case 'breach': {
          b.vy += B.gravity * DT;
          // past the top of its leap it steers back towards the lake
          if (b.vy > 0) {
            let tx = null;
            for (let d = 0; d < 160 && tx == null; d += 4) for (const s of [Math.sign(b.vx) || 1, -(Math.sign(b.vx) || 1)]) if (this.openLakeBelow(b.x + s * d, b.y - 6) != null) { tx = b.x + s * d; break; }
            if (tx != null) b.vx += Math.sign(tx - b.x) * Math.min(Math.abs(tx - b.x) * 6, 600) * DT;
          }
          b.x += b.vx * DT; b.y += b.vy * DT;
          b.facing = b.vx >= 0 ? 1 : -1;
          // bonk on a ceiling or a wall on the way up
          if (b.vy < 0 && SOLID[headIn()]) { b.y -= b.vy * DT; b.vy = 30; }
          const m = headIn();
          if (b.vy > 0 && m === M.MAGMA && b.t > 0.3) { this.burst(b.x, b.y - 6, 20, [[255, 196, 96], [255, 120, 40]], 140); set('swim'); }
          else if (b.vy > 0 && SOLID[m]) {
            // landed on something that is not magma
            for (let k = 0; k < 20 && SOLID[w.get(Math.round(b.x), Math.round(b.y - 6))]; k++) b.y--;
            // magma close by: it is only stunned for a moment; none (the lake cooled): truly stranded
            let near = false;
            for (let d = -40; d <= 40 && !near; d += 4) { const top = this.lakeTop(b.x + d); if (top != null && top - b.y < 70 && top - b.y > -30) near = true; }
            b.strandFor = near ? 1.1 : B.strand;
            b.stranded = true; this.shake = Math.max(this.shake, 3);
            if (!near) this.events.push({ type: 'toast', text: `${B.name} is stranded` });
            set('stranded');
          }
          if (b.y > w.h - 20 || b.t > 4) { b.strandFor = 1.1; b.stranded = true; set('stranded'); }
          break;
        }
        case 'stranded': {
          // flops on the ground; after a while wriggles towards the lake and drops back in
          const below = w.get(Math.round(b.x), Math.round(b.y - 5 + 6));
          if (!SOLID[below] && below !== M.MAGMA) b.y += 110 * DT;
          if (headIn() === M.MAGMA && b.t > 0.5) { b.stranded = false; set('swim'); break; }
          if (b.t > (b.strandFor || B.strand)) {
            let tx = null;
            for (let d = 4; d < 400 && tx == null; d += 3) for (const s of [1, -1]) if (this.openLakeBelow(b.x + s * d, b.y - 4) != null) { tx = b.x + s * d; break; }
            if (tx == null) tx = L.x;
            b.x += Math.sign(tx - b.x) * 34 * DT; b.facing = Math.sign(tx - b.x) || 1;
            // can't go on: slip down through whatever is underneath
            if (b.t > (b.strandFor || B.strand) + 6) b.y += 40 * DT;
          }
          break;
        }
        case 'spit': {
          // swims to a spot with a clear line to you, rises and spits a volley of magma
          if (b.t < 0.05) b.goT = 0;
          if (b.target && Math.abs(b.target.x - b.x) > 4 && (b.goT += DT) < 1.6) { swimTo(b.target.x, b.target.y + 10, B.swim * 1.8); b.t = 0.06; break; }
          const top = this.lakeTop(b.x) ?? L.surface;
          b.y += ((top + 2) - b.y) * Math.min(1, 4 * DT);
          b.facing = Math.sign(p.x - b.x) || 1;
          const n = b.raged ? B.spitCountRage : B.spitCount;
          b.spat = b.spat || 0;
          if (b.t > 0.6 + b.spat * 0.3 && b.spat < n) {
            b.spat++;
            const mx = b.x + b.facing * 9, my = b.y - 10, dx = p.x + (this.rand() - 0.5) * 24 - mx, dy = (p.y - 6) - my, g = 380, v = 230;
            const lob = this.lobAt(mx, my, mx + dx, my + dy, v, g);   // v1.01: the shared arc (its own copy had the height's sign wrong)
            this.sfx('magma', mx, my, 0.9);
            this.projectiles.push({ kind: 'blob', sp: { power: B.globPower, count: B.glob, mat: 'MAGMA' }, key: 'earth+fire', owner: b, x: mx, y: my, vx: lob.vx, vy: lob.vy, g, age: 0 });
          }
          if (b.spat >= n && b.t > 0.6 + n * 0.3 + 0.4) { b.spat = 0; set('swim'); }
          break;
        }
      }
      // v1.42 (plan step 4): the drowned forge. Below bellowsAt the forge roars: the stone the lake was cooled to melts back,
      // a little at a time, and the furnace mouths spit at you; below overflowAt the lake rises a row at a time.
      if (L.forge && b.engaged) {
        const F = B.forge, x0 = Math.floor(L.x - L.rx * 1.2), x1 = Math.ceil(L.x + L.rx * 1.2), y1 = Math.floor(L.y + L.ry * 1.7);
        if (b.hp < b.maxHp * F.bellowsAt) {
          if (!b.bellows) { b.bellows = true; this.events.push({ type: 'toast', kind: 'big', text: 'The forge roars' }); this.sfx('bigboom', b.x, b.y, 1.1); }
          b.meltT = (b.meltT || 0) + DT;
          if (b.meltT >= F.meltEvery) {
            b.meltT = 0; let melted = 0;
            // the lake's top rows, from a place along it chosen afresh each time, so the melting moves about
            const span = x1 - x0 + 1, start = (this.rand() * span) | 0, rows = 18 + (b.riseN || 0);
            for (let k = 0; k < span && melted < F.meltCells; k++) { const x = x0 + (start + k) % span; for (let y = L.surface - 3 - B.rise - F.riseMax; y < L.surface + rows && melted < F.meltCells; y++) {   /* (v1.44, review: from as high as the lake can ever rise; it missed the rage rise's rows) */
              if (w.get(x, y) === M.DIRT && (w.get(x, y + 1) === M.MAGMA || w.get(x - 1, y) === M.MAGMA || w.get(x + 1, y) === M.MAGMA)) { w.set(x, y, M.MAGMA); w.life[y * w.w + x] = 255; melted++; }
            } }
          }
          b.furnT = (b.furnT || 0) + DT;
          if (p && b.furnT >= F.furnaceEvery && L.forge.mouths.length) {   // (v1.44, review: never at nobody: it threw when the golem died or left)
            b.furnT = 0;
            const mo = L.forge.mouths[(b.furnN = (b.furnN || 0) + 1) % L.forge.mouths.length], lob = this.lobAt(mo.x, mo.y, p.x + (this.rand() - 0.5) * 20, p.y - 6, 240, 380);
            this.projectiles.push({ kind: 'blob', sp: { power: B.globPower, count: B.glob, mat: 'MAGMA' }, key: 'earth+fire', owner: b, x: mo.x, y: mo.y, vx: lob.vx, vy: lob.vy, g: 380, age: 0 });
            this.burst(mo.x, mo.y, 10, [[255, 190, 90], [255, 120, 40]], 90); this.sfx('magma', mo.x, mo.y, 0.9);
          }
        }
        if (b.hp < b.maxHp * F.overflowAt && (b.riseN || 0) < F.riseMax) {
          if (!b.overflow) { b.overflow = true; this.events.push({ type: 'toast', kind: 'big', text: 'The forge overflows' }); }
          b.riseT = (b.riseT || 0) + DT;
          if (b.riseT >= F.riseEvery) {
            b.riseT = 0; b.riseN = (b.riseN || 0) + 1;
            const cap = L.surface - 6 - KData.deep.gate.above + 4;   // v1.44 (review): never within 4 rows of the gate passage's sill, or the lake poured down the way to the next band
            for (let x = x0; x <= x1; x++) { const top = this.lakeTop(x); if (top == null || top < L.surface - B.rise - b.riseN - 3 || top - 1 < cap) continue; if (w.get(x, top - 1) === M.EMPTY) { w.set(x, top - 1, M.MAGMA); w.life[(top - 1) * w.w + x] = 255; } }
            this.shake = Math.max(this.shake, 2);
          }
        }
      }
      // never below the bottom of its lair
      b.y = Math.min(b.y, L.y + L.ry * 1.9);
      // the body follows the head
      const h0 = b.trail[0];
      if (Math.hypot(b.x - h0.x, b.y - 6 - h0.y) > 1.5) { b.trail.unshift({ x: b.x, y: b.y - 6 }); b.trail.length = 80; }
      // touching any part of it hurts
      if (b.engaged && !b.touchT) for (const q of this.players) {
        if (q.dead) continue;
        const n = this.bossNearest(b, q.x, q.y - q.h / 2);
        if (n.d < b.segR + 6) { this.hurt(q, B.contact, Math.sign(q.x - n.x || 1) * B.knock, -B.knock * 0.6, 'wyrm', b, null); b.touchT = B.touchCd; this.hitStop = Math.max(this.hitStop, 0.08); }
      }
    }
    bossDefeated(b) {
      const B = KData.bosses[b.type], RU = KData.runes, p = b.lastHitBy && !b.lastHitBy.dead ? b.lastHitBy : this.players[0];
      b.dead = true; b.hp = 0;
      if (b.lair && b.lair.hall) {   // v1.39: his court goes with him, his lamps stay as they are, and he says his last
        for (const e of this.enemies) if (e.court) e.dead = true;
        this.enemies = this.enemies.filter(e => !e.court);
        this.events.push({ type: 'toast', kind: 'big', text: `${B.name}: “${B.hall.lines.fall}”` });
      }
      const last = !this.world.deep || b.band === 2;
      if (last) this.events.push({ type: 'ending' });
      else { this.world.openGate(b.band); this.events.push({ type: 'gate', band: b.band }); }
      this.cores.add(B.region); this.defeat(b.type);
      this.gainXp(p, KData.progression.killXp(b.level, 'crawler', false) * B.xpMul, 'boss');
      p.shards = (p.shards || 0) + B.shardsMul * b.level;
      // each cave's last fight teaches something: the best of the fourth circle, then Cataclysm, then the best you do not yet know
      const step = this.world.deep ? b.band : this.depth;   // the fourth circle's best, then Cataclysm, then the fifth's
      if (!this.world.deep) { if (step === 1) this.tome(p, 'cataclysm'); else this.tome(p, null, step ? 5 : 4, true); }   // (v1.49: in the deep world its gift is a power; every spell has its own place)
      const first = this.hasRune(p, 'crucible') ? this.makeRune(b.level + 1, { tier: 3 }) : this.makeRune(b.level + 1, { type: 'crucible', tier: 3 });
      const second = this.makeRune(b.level + 1, { tier: 2 + (this.rand() < 0.4 ? 1 : 0) });
      // straight into the bag (it usually dies under the magma); dropped beside you only if the bag is full
      for (const r of [first, second]) {
        if (p.inventory.length < RU.bag) { r.fresh = 1; p.inventory.push(r); this.events.push({ type: 'toast', kind: 'loot', text: `Found: ${RU.types[r.type].name} · ${RU.tiers[r.tier].name} · level ${r.level}` }); }
        else this.dropRune(p.x, p.y - 10, r);
      }
      for (const s of b.trail.filter((_, i) => i % 6 === 0)) this.burst(s.x, s.y, 8, [[255, 140, 50], [90, 40, 36], [255, 220, 140]], 160);
      this.fx.push({ kind: 'flash', x: b.x, y: b.y - 6, r: 60, t: 0, T: 0.6, color: [255, 160, 70] });
      this.shake = Math.max(this.shake, 4); this.hitStop = 0.25;
      this.sfx('bigboom', b.x, b.y, 1.5); this.sfx('level', b.x, b.y);
      this.events.push({ type: 'toast', kind: 'big', text: `${B.name} falls · ${B.core} claimed · ${B.shardsMul * b.level} shards` });
      this.events.push({ type: 'toast', kind: 'big', text: `The ${B.core} beats in your chest: +${KData.treasure.boons.core.mana} maximum mana, and mana refills faster` });
      this.events.push({ type: 'save' });
    }

    equip(p, index) {
      const r = p.inventory[index];
      if (!r || !KData.runes.types[r.type]) return;
      const slot = KData.runes.types[r.type].slot;
      p.inventory.splice(index, 1); delete r.fresh;
      if (p.runes[slot]) p.inventory.push(p.runes[slot]);
      p.runes[slot] = r;
      this.applyStats(p);
    }
    // a found runestone is new until it has been looked at in the Runestones tab (v1.12)
    seeRune(p, index) { const r = p.inventory[index]; if (r) delete r.fresh; }
    unequip(p, slot) {
      if (!p.runes[slot] || p.inventory.length >= KData.runes.bag) return;
      p.inventory.push(p.runes[slot]); p.runes[slot] = null;
      this.applyStats(p);
    }
    has(a, trait) { return !!(a && a.traits && a.traits.has(trait)); }
    sfx(name, x, y, vol = 1) { if (this.sounds.length < 40) this.sounds.push([name, x, y, vol]); }

    // ---------- v1.48 (plan step 7): element mastery (KData.mastery) ----------
    masteryNeed(rank) {   // the mastery in all that rank `rank` (1 to 5) needs
      const MS = KData.mastery, P = KData.progression, L = MS.needAt[rank - 1]; let s = 0; for (let l = 1; l < L; l++) s += P.xpFor(l); return Math.round(s * MS.share);
    }
    masteryNodes(p) {   // the nodes a golem holds: every rank taken, the fork's choice at II and IV
      const out = [], T = KData.mastery.trees; if (!p.rank) return out;
      for (const el of KData.elementOrder) for (let r = 1; r <= (p.rank[el] || 0); r++) { const n = T[el][r - 1]; out.push(Array.isArray(n) ? n[(p.fork[el] || [0, 0])[r === 2 ? 0 : 1] ? 1 : 0].id : n.id); }
      return out;
    }
    masteryPower(p, el) { const r = (p.rank && p.rank[el]) || 0; return KData.mastery.perRank * r + (r >= 3 ? KData.mastery.perRank : 0); }   // (III: 8% again)
    masteryReady(p, el) { const r = (p.rank && p.rank[el]) || 0; return r < 5 && (p.mxp[el] || 0) >= this.masteryNeed(r + 1); }
    gainMastery(p, el, amount) {
      if (!p.mxp || !(amount > 0)) return;
      const was = this.masteryReady(p, el); p.mxp[el] = (p.mxp[el] || 0) + amount;
      if (!was && this.masteryReady(p, el)) this.events.push({ p: p.id, type: 'mastery', el, rank: p.rank[el] + 1 });
    }
    takeRank(p, el, choice) {   // at a Lodestone (from the rest page, through act())
      if (!KData.mastery.trees[el] || !this.masteryReady(p, el)) return false;
      const r = p.rank[el] + 1, node = KData.mastery.trees[el][r - 1];
      if (Array.isArray(node)) { if (choice !== 0 && choice !== 1) return false; p.fork[el][r === 2 ? 0 : 1] = choice; }
      p.rank[el] = r; this.applyStats(p); this.sfx('level', p.x, p.y, 0.7);
      return true;
    }
    swapFork(p, el, tier, choice) {   // change a fork already taken, for shards
      const MS = KData.mastery; if (!MS.trees[el] || (tier !== 2 && tier !== 4) || (choice !== 0 && choice !== 1)) return false;
      if ((p.rank[el] || 0) < tier || p.fork[el][tier === 2 ? 0 : 1] === choice || (p.shards || 0) < MS.swapCost) return false;
      p.shards -= MS.swapCost; p.fork[el][tier === 2 ? 0 : 1] = choice; this.applyStats(p);
      return true;
    }
    // what a golem's mastery does when its spell hits a creature (amount: the damage before it lands; returns it changed)
    masteryHit(a, src, spell, amount, kn, raw) {
      const T = (a.mProcAt = a.mProcAt || {}), proc = this.time - (T[src.id] ?? -9) >= 0.25; if (proc) T[src.id] = this.time;   // (v1.52, review: what triggers something does so at most four times a second a creature; a held spell hit every frame)
      const stun = t => { if (proc && !a.champion) a.stunT = Math.max(a.stunT || 0, t); };   // (and champions, as bosses, are not stunned)
      raw = raw == null ? amount : raw;
      const h = id => this.has(src, 'm:' + id), q = KRecipe.parse(spell).q, has = el => q.includes(el), near = (r, f) => this.enemies.filter(o => o !== a && !o.dead && !o.asleep && Math.hypot(o.x - a.x, (o.y - o.h / 2) - (a.y - a.h / 2)) < r && (!f || f(o)));
      const burning = a.burnT > 0, wet = a.wetT > 0;
      if (has('fire')) {
        if (h('cinders') && burning) amount *= 1.25;
        if (h('kiln') && burning && proc) src.mana = Math.min(src.maxMana, src.mana + 2);
        if (h('kindling') && proc) { a.burnT = Math.max(a.burnT || 0, 2); a.burnBy = src; }
      }
      if (has('water')) {
        if (h('soak')) a.wetT = Math.max(a.wetT || 0, KData.statuses.wet.time * 2);
        if (h('undertow')) a.slowT = Math.max(a.slowT || 0, 1.5);
        if (h('pressure')) { kn.x *= 1.5; kn.y *= 1.5; }
        if (h('frost') && wet) stun(0.8);
        if (h('deluge') && proc) for (const o of near(50, o => o.wetT > 0)) this.hurt(o, raw / 3, 0, 0, 'chain', src, 'water');
      }
      if (has('earth')) {
        if (h('heft')) { kn.x *= 1.33; kn.y *= 1.33; }
        if (h('shatter') && proc) for (const o of near(30)) this.hurt(o, raw / 4, 0, 0, 'chain', src, 'earth');
        if (h('bulwark')) src.bulwarkT = 3;
        if (h('quake')) stun(0.6);
      }
      if (has('lightning')) {
        if (h('spark') && proc && this.rand() < 1 / 6) stun(0.5);
        if (h('overcharge') && !near(60).length) amount *= 1.3;
        const jumps = (h('chain') ? 1 : 0) + (h('storm') ? 2 : 0);
        if (jumps && proc) { const list = near(50).sort((p1, p2) => Math.hypot(p1.x - a.x, p1.y - a.y) - Math.hypot(p2.x - a.x, p2.y - a.y)).slice(0, jumps);
          for (const o of list) { this.hurt(o, raw / 2, 0, 0, 'chain', src, 'lightning'); this.fx.push({ kind: 'bolt', pts: this.jagged(a.x, a.y - a.h / 2, o.x, o.y - o.h / 2), t: 0, T: 0.15, color: [255, 246, 170] }); } }
        if (h('conductor') && wet && proc) for (const o of near(80, o => o.wetT > 0)) this.hurt(o, raw / 2, 0, 0, 'chain', src, 'lightning');
        if (h('thunderhead') && proc && (src.lnHits = (src.lnHits || 0) + 1) % 5 === 0) { amount *= 2; src.mana = Math.min(src.maxMana, src.mana + 10); }
      }
      return amount;
    }

    spendPoint(p, id) {
      if (p.points <= 0 || !KData.progression.stats.some(s => s.id === id)) return false;
      p.points--; p.alloc[id] = (p.alloc[id] || 0) + 1;
      this.applyStats(p);
      return true;
    }
    gainXp(p, amount, why) {
      const P = KData.progression;
      p.xp += amount;
      this.events.push({ p: p.id, type: 'xp', amount, why });
      while (p.xp >= P.xpFor(p.level)) {
        p.xp -= P.xpFor(p.level); p.level++; p.points += P.pointsPerLevel;
        p.hp = p.maxHp; p.mana = p.maxMana;
        this.events.push({ p: p.id, type: 'level', level: p.level, points: p.points });
        this.sfx('level', p.x, p.y);
      }
    }

    // ---------- Lodestones ----------
    // Touching one: found (first time, experience), checkpoint, and full repair
    // while you stand by it. W (or up) on the ground next to it opens the rest panel.
    // v1.43: a golem that reaches a digger's remains hears the next of its band's lines (story order, whichever is found)
    // v1.46 (plan step 6): the locks that act. A tide well's current carries up and out whoever lacks the Tide stone; a
    // rune door opens, for good, when one wearing the Hollow crown comes to it; living thorn parts before one with the
    // Root graft and closes behind once nobody is in the way. (Hardstone, magma wells and crystal panes need no tick.)
    locksTick() {
      const B = this.world.barriers; if (!B || !B.length) return;
      const w = this.world, live = this.players.filter(p => !p.dead);
      for (const b of B) {
        if (b.kind === 'tide') {
          const [x0, y0, x1, y1] = b.box;
          for (const p of live) if (p.x > x0 - 2 && p.x < x1 + 2 && p.y > y0 && p.y - p.h < y1 && p.inWater && !this.has(p, 'tide')) { p.vy = Math.min(p.vy, -110); p.vx *= Math.exp(-3 * DT); }   // (rising at least 110 a second: an added push was eaten by the water's drag)
          if (this.rand() < 0.25 && live.some(p => Math.abs(p.x - b.x) < 260 && Math.abs(p.y - b.y) < 200)) this.burst(x0 + this.rand() * (x1 - x0), y1 - this.rand() * (y1 - y0) * 0.9, 1, [[200, 225, 255], [170, 210, 255]], 50);
        } else if (b.kind === 'rune' && !b.open) {
          if (w.mat[b.cells[0]] !== M.RUNE) { b.open = true; continue; }   // (opened before this world was built again)
          const p = live.find(q => this.has(q, 'crown') && Math.abs(q.x - b.x) < 16 && Math.abs(q.y - 8 - b.y) < 20); if (!p) continue;
          b.open = true; w.building = true; for (const i of b.cells) { const x = i % w.w, y = (i / w.w) | 0; w.set(x, y, M.EMPTY); w.wakeAt(x, y); } w.building = false;
          this.burst(b.x, b.y, 40, [[150, 160, 255], [255, 220, 140]], 120); this.sfx('stirs', b.x, b.y, 0.9); this.sfx('stone', b.x, b.y, 1.2); this.shake = Math.max(this.shake, 3);
        } else if (b.kind === 'thorn') {
          // (v1.52, review: the times are kept on the game, never saved, and any open cell of the wall that nobody stands in
          // grows back, so a reloaded game and both co-op devices behave alike; liquid in a gap is grown over)
          const P = this.parted || (this.parted = new Map());
          const near = live.filter(q => Math.abs(q.x - b.x) < 60 && Math.abs(q.y - b.y) < 50);
          if (!near.length && b.cells.every(i => w.mat[i] === M.THORN)) continue;
          const T = this.time;
          for (const p of near) if (this.has(p, 'graft')) for (const i of b.cells) {   // it parts round you, a little ahead of where you walk
            const x = i % w.w, y = (i / w.w) | 0; if (w.mat[i] !== M.THORN || Math.abs(x + 0.5 - p.x) > p.w / 2 + 4 || y < p.y - p.h - 2 || y > p.y + 1) continue;
            w.building = true; w.set(x, y, M.EMPTY); w.building = false; P.set(i, T);
            if (this.rand() < 0.2) this.burst(x, y, 1, [[96, 140, 70], [150, 110, 70]], 40);
          }
          for (const i of b.cells) {   // and closes behind you
            const q = w.mat[i]; if (q === M.THORN) { P.delete(i); continue; }
            const t0 = P.get(i); if (t0 !== undefined && T - t0 < 1.2) continue;
            const x = i % w.w, y = (i / w.w) | 0;
            if (this.actors.some(a => !a.dead && a.kind !== 'part' && Math.abs(x + 0.5 - a.x) < a.w / 2 + 2 && y >= a.y - a.h - 2 && y <= a.y + 1)) { P.set(i, T - 0.9); continue; }
            if (KWorld.SOLID[q]) { P.set(i, T - 0.9); continue; }   // dirt or rubble in the way: again shortly
            w.building = true; w.set(x, y, M.THORN); w.building = false; P.delete(i);
          }
        }
      }
    }
    // v1.51 (plan step 8): the dark, and the Burrower (world.buildSurprises). The bait and the dam act in openCache.
    surprisesTick() {
      const S = this.world.surprises; if (!S) return;
      const live = this.players.filter(p => !p.dead);
      if (S.dark && !this.darkDone && live.some(p => Math.hypot(p.x - S.dark.x, p.y - S.dark.y) < S.dark.r)) {
        this.darkDone = true; for (const d of S.dark.lamps) d.lit = 0;
        this.sfx('stirs', S.dark.x, S.dark.y, 1.2); this.shake = Math.max(this.shake, 2);
        for (const d of S.dark.lamps) this.burst(d.x, d.y, 4, [[70, 70, 80], [40, 40, 50]], 30);
      }
      if (this.darkDone && S.dark) for (const d of S.dark.lamps) d.lit = 0;
      for (const B of S.burrows) {
        const inside = live.filter(p => Math.hypot(p.x - B.x, p.y - B.y) < B.r);
        if (!inside.length) { B.t = 0; B.warn = null; continue; }
        B.t = (B.t || 0) + DT;
        if (!B.warn && B.t > 7) {   // it has noticed: the ground shakes where one of you stands
          const q = inside[(this.rand() * inside.length) | 0];
          B.warn = { x: q.x, y: this.world.floorBelow(Math.round(q.x), Math.round(q.y - 6)), t: 0 };
          this.sfx('stirs', q.x, q.y, 1.4);
        }
        if (B.warn) {
          const W = B.warn; W.t += DT; this.shake = Math.max(this.shake, 1 + W.t * 2);
          if (this.rand() < 0.5) this.burst(W.x + (this.rand() - 0.5) * 40, W.y, 2, [[184, 140, 128], [132, 84, 100]], 80);
          if (live.some(p => this.has(p, 'crown')) && ((W.t * 6) | 0) !== (((W.t - DT) * 6) | 0)) this.fx.push({ kind: 'ring', x: W.x, y: W.y - 6, r0: 30, r1: 30, t: 0, T: 0.18, color: [180, 170, 255] });   // the Hollow crown shows where
          if (W.t > 2.4) {
            const w = this.world, hardBy = p => { for (let y = Math.round(p.y - p.h); y <= p.y + 1; y++) for (let x = Math.round(p.x - p.w / 2 - 3); x <= p.x + p.w / 2 + 3; x++) if (w.get(x, y) === M.HARDSTONE) return true; return false; };
            w.explode(W.x, W.y - 2, 12);
            this.fx.push({ kind: 'ring', x: W.x, y: W.y - 6, r0: 6, r1: 36, t: 0, T: 0.35, color: [220, 180, 150] });
            this.burst(W.x, W.y - 6, 40, [[184, 140, 128], [132, 84, 100], [90, 70, 80]], 220);
            for (const p of live) if (Math.hypot(p.x - W.x, (p.y - p.h / 2) - (W.y - 6)) < 30 && !hardBy(p)) this.hurt(p, p.maxHp * 0.4, Math.sign(p.x - W.x || 1) * 220, -320, 'slam');
            this.sfx('explosion', W.x, W.y, 1.3); this.shake = Math.max(this.shake, 8);
            B.warn = null; B.t = 0;
          }
        }
      }
    }
    echoesTick() {
      const E = this.world.echoes; if (!E || !E.length) return;
      if (!this.heard) this.heard = new Set();
      for (const e of E) {
        if (this.heard.has(e.id)) continue;
        if (!this.players.some(p => !p.dead && Math.abs(p.x - e.x) < 16 && Math.abs(p.y - e.y) < 18)) continue;
        const k = E.filter(q => q.band === e.band && this.heard.has(q.id)).length, line = KData.story.echoes[e.band][k];
        this.heard.add(e.id);
        if (line) { this.events.push({ type: 'toast', kind: 'echo', text: `“${line}”` }); this.sfx('stirs', e.x, e.y, 0.35); this.events.push({ type: 'save' }); }
      }
    }
    lodestonesTick() {
      const C = KData.cave;
      // every Lodestone stands on a base of rock that cannot be dug away (checked every 2 s,
      // so one whose ground was dug out before this, or melted, gets its base back)
      if ((this._baseT = (this._baseT || 0) - DT) <= 0) {
        this._baseT = 2;
        const w = this.world;
        for (const l of w.lodestones) for (let y = Math.round(l.y) + 1; y <= Math.round(l.y) + 3; y++) for (let x = Math.round(l.x) - 6; x <= Math.round(l.x) + 6; x++)
          if (w.inb(x, y) && w.get(x, y) !== M.ROCK) w.set(x, y, M.ROCK);
      }
      for (const p of this.players) {
        const was = p.nearStone;
        p.nearStone = null;
        if (p.dead) continue;
        for (const l of this.world.lodestones) {
          if (Math.abs(p.x - l.x) < C.stoneReach && p.y - l.y < C.stoneDown && l.y - p.y < C.stoneUp) { p.nearStone = l; break; }
        }
        const l = p.nearStone;
        if (!l) continue;
        if (!this.found.has(l.id)) {
          this.found.add(l.id);
          this.events.push({ type: 'found', stone: l });
          // v1.43: in the second band, before he is met, the King speaks at each Lodestone found there, in order
          if (this.world.deep && l.band === 1 && !this.metKing && !this.defeated.has('hollowking')) { const n = this.world.lodestones.filter(q => q.band === 1 && this.found.has(q.id)).length - 1, K = KData.story.king; if (n >= 0 && n < K.length) this.events.push({ type: 'toast', kind: 'big', text: `${KData.bosses.hollowking.name}: “${K[n]}”` }); }
          this.sfx('stone', l.x, l.y);
          this.gainXp(p, KData.progression.lodestoneXp, 'Lodestone found');
        }
        if ((p.id ? p.checkpoint : this.checkpoint) !== l.id) { if (p.id) p.checkpoint = l.id; else this.checkpoint = l.id; this.events.push({ p: p.id, type: 'checkpoint', stone: l }); }
        if (was !== l) this.events.push({ type: 'save' });
        p.hp = Math.min(p.maxHp, p.hp + C.stoneRepair * DT);
        p.mana = Math.min(p.maxMana, p.mana + C.stoneRepair * DT);

      }
    }
    travel(p, id) {
      const l = this.world.lodestones[id];
      if (!l || !this.found.has(id)) return;
      Object.assign(p, { ...this.stoneSpot(l), vx: 0, vy: 0, safeT: 2.5 });
      if (p.id) p.checkpoint = id; else this.checkpoint = id;
      p.calmT = 5;
      for (const e of this.enemies) e.lastSeen = -9;
    }

    makeDummy(s, i) {
      return { kind: 'dummy', id: i, home: { x: s.x, y: s.y }, x: s.x, y: s.y, vx: 0, vy: 0, w: DD.w, h: DD.h,
        hp: DD.hp, maxHp: DD.hp, grounded: false, dead: false, respawnT: 0, lastHurt: -9, flash: 0, facing: 1,
        stats: KData.baseStats() };
    }

    // An enemy lives in one chamber (its home) and is tougher further from the hub.
    // A few are elites: tougher, gold-eyed, and always drop a runestone.
    makeEnemy(home, i, champion) {
      const kind = champion || this.kindFor(home, i), E = KData.enemies[kind], L = home.level - 1, EL = KData.elites;
      const elite = home.level >= EL.from && this.rand() < EL.chance;
      const stats = KData.baseStats();
      stats.attack = (E.attack + E.perLevel.attack * L) * (elite ? EL.attack : 1);
      stats.defence = E.defence + E.perLevel.defence * L;
      const hp = Math.round(E.hp * (1 + E.perLevel.hp * L) * (elite ? EL.hp : 1));
      return { kind, id: i, home, level: home.level, elite, x: home.x, y: home.y, vx: 0, vy: 0, w: E.w, h: E.h,
        flying: kind === 'moth' || kind === 'wisp' || kind === 'wraith' || kind === 'mender' || kind === 'bladder', noclip: kind === 'wraith', anchored: kind === 'spitter' || kind === 'geode', ghost: kind === 'delver', face: home.face || 1, fireT: 1 + this.rand() * 2,
        hp, maxHp: hp, stats, grounded: false, dead: false, respawnT: 0, lastHurt: -9, flash: 0, asleep: true,
        facing: i % 2 ? 1 : -1, dir: i % 2 ? 1 : -1, state: 'patrol', t: 0, lastSeen: -9, hit: false };
    }

    // ---------- one fixed step ----------
    step(actions) {
      this.time += DT; this.played += DT;
      if (this.world.deep) for (const p of this.players) { const b = this.world.bandAt(p.y); if (p.band !== b) { p.band = b; if (!p.dead) this.applyStats(p); } }   // v2.0: a band's gifts follow you into it
      for (const p of this.players) this.control(p, actions[p.id] || { move: 0, events: [], aim: p.aim });
      this.world.step(this.players.map(p => [p.x, p.y]));
      this.blastsTick();
      this.returnTick();
      this.updateGrowths();
      this.updateWaves();
      if ((this._settleT = (this._settleT || 0) - DT) <= 0) { this._settleT = 0.5; this.world.settle(); }
      this.updateStorms();
      this.updateParticles();
      this.updateProjectiles();
      if (!(this.stillT > 0)) for (const e of this.enemies) this.enemyTick(e);
      this.locksTick();
      for (const a of this.actors) if (!a.asleep) this.physics(a);
      if (this.stillT > 0) this.stillT -= DT; else this.bossTick();
      this.tabletsTick();
      this.lodestonesTick();
      this.echoesTick();
      this.surprisesTick();
      this.lootTick();
      this.treasureTick();
      for (const d of this.dummies) this.dummyTick(d);
      for (const f of this.fx) f.t += DT;
      this.fx = this.fx.filter(f => f.t < f.T);
      this.shake = Math.max(0, this.shake - DT * 12);
    }

    // ---------- player control ----------
    control(p, a) {
      p.away = !!a.away; p.tilt = Number.isFinite(a.tilt) ? Math.max(-1, Math.min(1, a.tilt)) : null;   // in a menu during co-op: nothing can hurt this golem
      p.flash = Math.max(0, p.flash - DT);
      p.slotFlash = Math.max(0, p.slotFlash - DT);
      p.manaFlash = Math.max(0, p.manaFlash - DT);
      if (p.dead) {
        p.respawnT -= DT;
        if (p.respawnT <= 0) this.respawn(p);
        return;
      }
      for (const e of a.events) {
        // the recipe: type elements onto the end (no slots; mana is the limit)
        // Once a recipe has been cast (or tried without the mana), the next
        // element starts a new recipe, so you are never stuck with a full one.
        if (e.type === 'load') {
          if (p.used) { p.queue = [e.el]; p.used = false; }
          else if (p.queue.length < KData.recipe.max) p.queue.push(e.el);
          else p.slotFlash = 0.35;
        } else if (e.type === 'clear') { p.queue = []; p.used = false; }
        else if (e.type === 'undo') { p.queue.pop(); p.used = false; }
        // a menu choice (spend a point, wear a runestone, travel): in co-op these arrive with the button presses, so both devices make them on the same step
        else if (e.type === 'ui' && UI_CALLS.has(e.name)) { this[e.name](p, ...(Array.isArray(e.args) ? e.args : [])); this.events.push({ p: p.id, type: 'ui' }); }
      }
      const RC = KRecipe.resolve(p.queue);
      p.recipe = RC;
      p.slots = RC ? [RC.form, RC.second] : [null, null];   // the golem's two colours: form and strongest modifier
      for (const t of ['hasteT', 'skinT', 'guardT', 'mendT', 'prismT', 'phoenixT', 'titanT', 'calmT']) if (p[t] > 0) p[t] -= DT;
      if (p.mendT > 0) p.hp = Math.min(p.maxHp, p.hp + p.maxHp * KData.specials.mend.heal / KData.specials.mend.time * DT);
      p.aim = a.aim;
      p.aimDist = Number.isFinite(a.aimDist) ? a.aimDist : 90;
      const ax = Math.cos(p.aim);
      if (Math.abs(ax) > 0.15) p.facing = ax > 0 ? 1 : -1;
      p.moveX = a.move || 0; p.moveY = a.moveY || 0;
      if (p.moveX) p.lastMoveX = Math.sign(p.moveX);

      for (const k in p.cds) if (p.cds[k] > 0) p.cds[k] -= DT;
      p.lock = Math.max(0, p.lock - DT);

      // run
      if (p.slowT > 0) p.slowT -= DT;
      const muddy = (p.inMud || p.slowT > 0) && !this.has(p, 'diver');
      const slow = muddy ? KData.materials[M.MUD].slows : 1;
      const run = PD.run * slow * (p.speedMul || 1) * (p.hasteT > 0 ? KData.specials.haste.speed : 1);
      const target = p.moveX * run;
      if (p.dashT <= 0) {
        const acc = (p.grounded ? PD.accel : PD.airAccel) * (muddy ? 0.5 : 1);
        if (p.moveX !== 0) {
          if (Math.abs(p.vx) <= run || Math.sign(p.moveX) !== Math.sign(p.vx)) {
            const dv = target - p.vx;
            p.vx += Math.sign(dv) * Math.min(Math.abs(dv), acc * DT);
          }
        } else if (p.grounded) p.vx *= Math.exp(-PD.friction * DT);
      }

      // jump: Space, and only ever a jump (the Move has its own key, Shift)
      const jumpPressed = a.jump && !p.jumpHeld;
      if (jumpPressed) p.jumpBuf = PD.buffer;
      if (p.grounded) p.coyote = PD.coyote; else p.coyote = Math.max(0, p.coyote - DT);
      p.jumpBuf = Math.max(0, p.jumpBuf - DT);
      let jumpedNow = false;
      if (p.jumpBuf > 0 && p.coyote > 0 && p.dashT <= 0) {
        p.vy = -PD.jump * (muddy ? 0.55 : 1) * (this.has(p, 'spring') ? 1.3 : 1) * (p.hasteT > 0 ? 1.15 : 1);
        p.jumpBuf = 0; p.coyote = 0; p.rising = true; p.grounded = false;
        p.jumpT = this.time; jumpedNow = true;
      }
      if (p.inWater && p.moveY > 0) p.vy += 320 * DT;   // push down to dive
      if (p.inWater && a.jump && p.dashT <= 0 && !p.channels.move) p.vy = Math.max(p.vy - (this.has(p, 'diver') ? 900 : 520) * DT, this.has(p, 'diver') ? -160 : -95);
      if (!a.jump && p.rising && p.vy < 0) { p.vy *= 0.5; p.rising = false; }
      if (p.vy >= 0) p.rising = false;
      p.jumpHeld = a.jump;
      // Lift: holding Space in the air. It starts when you press Space while
      // already in the air, or when a held jump reaches its top (so a full
      // jump is still just a jump).
      if (!a.jump) p.liftArmed = false;
      else if ((jumpPressed && !jumpedNow && !p.grounded) || (!p.grounded && p.vy > -40)) p.liftArmed = true;
      const moveActive = !!a.moveSpell, movePressed = moveActive && !p.moveWas;
      p.moveWas = moveActive;
      if (p.safeT > 0) p.safeT -= DT;
      if (p.flameT > 0) p.flameT -= DT;
      if (p.bulwarkT > 0) p.bulwarkT -= DT; if (p.hideT > 0) p.hideT -= DT;   // v1.48
      for (const e of a.events) if (e.type === 'interact' && p.nearStone) { this.events.push({ p: p.id, type: 'rest', stone: p.nearStone }); p.calmT = 5; }   // resting heals; it does not bring creatures back (v0.70)

      // mana refills on its own, faster on the ground
      if (p.manaWait > 0) p.manaWait -= DT;
      else p.mana = Math.min(p.maxMana, p.mana + (p.grounded ? PD.manaGroundRegen : PD.manaRegen) * (p.regenMul || 1) * (p.inWater && this.has(p, 'm:wellspring') ? 1.25 : 1) * DT);

      // health comes back slowly once nothing has hurt you for a while, unless the cave is set to hard
      if (this.regen && p.hp < p.maxHp && this.time - p.lastHurt > PD.regenDelay) p.hp = Math.min(p.maxHp, p.hp + PD.regen * DT);

      // the three ways to cast
      const key = RC ? RC.key : null;
      const input = {
        shot: { held: a.cast, pressed: a.cast && !p.castHeld },
        burst: { held: !!a.burst, pressed: !!a.burst && !p.burstHeld },
        move: { held: moveActive, pressed: movePressed },
      };
      p.castHeld = a.cast; p.burstHeld = !!a.burst;
      this.liftTick(p, a, key);
      for (const mode of KData.modes) {
        if (mode === 'lift') continue;
        const { held, pressed } = input[mode];
        const ch = p.channels[mode];
        if (ch) {
          if (held && ch === key && p.mana > 0) this.channelTick(p, mode);
          else this.endChannel(p, mode);
          continue;
        }
        if (!held) continue;
        if (!key) { if (pressed && mode !== 'move') p.slotFlash = 0.35; continue; }
        const sp = this.spec(p, mode), cdKey = key + ':' + mode;
        p.used = true;
        if ((p.cds[cdKey] || 0) > 0) continue;
        if (sp.drain) {
          if (p.mana < sp.min) { if (pressed) { p.manaFlash = 0.35; this.sfx('nomana', p.x, p.y); this.tooBig(p, sp.min); } continue; }
          p.channels[mode] = key;
          if (mode !== 'shot') p.safeT = 0.8;
          this.alert(p, p.x, p.y, KData.enemies.crawler.hearing);
          this.channelTick(p, mode);
          continue;
        }
        if (mode === 'move' && sp.kind === 'slam' && (p.slam || p.grounded)) continue; // a slam needs air under you, one at a time
        if (mode === 'move' && !pressed && !sp.drain) continue;                      // one-shot moves: once per press
        if (mode !== 'move' && p.lock > 0) continue;
        let cost = sp.cost;
        if (this.has(p, 'swift') && (sp.kind === 'blink' || sp.kind === 'dash' || sp.kind === 'blastdash')) cost *= 0.5;
        if (p.mana < (p.prismT > 0 ? cost * 0.5 : cost)) { if (pressed) { p.manaFlash = 0.35; this.sfx('nomana', p.x, p.y); this.tooBig(p, cost); } continue; }
        if (mode === 'shot' && !sp.special && this.has(p, 'thrifty') && ++p.shotCount % 4 === 0) cost = 0;   // v1.01: never a special spell
        p.cds[cdKey] = sp.cd;
        if (mode !== 'move') p.lock = 0.12;
        this.spend(p, cost); p.calmT = 0;   // casting ends the calm after a rest
        this.alert(p, p.x, p.y, KData.enemies.crawler.hearing);
        if (mode !== 'shot') p.safeT = 0.8;   // your own Moves and Bursts never burn you
        this.cast(p, key, mode, sp);
        if (mode === 'burst' && sp.mods) { const r = (sp.radius || sp.reach || 20) * 0.7; this.landing(p.x - r, p.y - 6, sp, p); this.landing(p.x + r, p.y - 6, sp, p); }
        if (mode === 'burst' && this.has(p, 'mudburst')) this.mireAround(p, 20, 1);
      }
    }

    // Trying a spell that costs more than your whole mana bar clears the
    // recipe at once: you could never cast it. (Only short of mana for now?
    // It stays loaded, so you can cast it when the bar refills.)
    tooBig(p, cost) {
      if (cost <= p.maxMana) return;
      p.queue = []; p.used = false; p.slotFlash = 0.35;
    }

    // The spell a way of casting gives right now. An exact special sequence
    // takes over the Shot once your mana bar could hold its cost.
    spec(p, mode) {
      const RC = p.recipe;
      if (!RC) return null;
      if (mode === 'shot' && RC.special) {
        const S = KData.specials[RC.special];
        if (p.maxMana >= S.cost) return this._special[RC.special] || (this._special[RC.special] = { kind: 'special', id: RC.special, name: S.name, cost: S.cost, cd: S.cd, special: true });
      }
      return RC[mode];
    }

    // What a Shot or Burst's modifier elements do where it lands:
    // fire scatters flames, water splashes, earth digs and throws rubble,
    // lightning electrifies water. (What they do to whoever is hit is in hurt().)
    landing(x, y, sp, owner) {
      const m = sp.mods;
      if (!m || !(m.fire || m.water || m.earth || m.lightning)) return;
      const w = this.world, R = this.rand, ix = Math.round(x), iy = Math.round(y);
      if (m.earth) {
        w.explode(x, y, Math.min(9, 2 + 1.5 * m.earth));
        for (let k = 0; k < Math.min(20, 5 * m.earth); k++) this.parts.push({ x: x + (R() - 0.5) * 6, y: y - 2, vx: (R() - 0.5) * 120, vy: -60 - R() * 90, g: 380, mat: M.EARTH, life: 3, owner });
      }
      if (m.fire) {
        const r = 3 + 2 * Math.min(4, m.fire);
        for (let k = 0; k < Math.min(30, 7 * m.fire); k++) { const fx = ix + ((R() - 0.5) * 2 * r | 0), fy = iy + ((R() - 0.5) * 2 * r | 0); if (w.get(fx, fy) === M.EMPTY) w.set(fx, fy, M.FIRE); }
      }
      if (m.water) for (let k = 0; k < Math.min(36, 9 * m.water); k++) this.parts.push({ x: x + (R() - 0.5) * 6, y: y - 2, vx: (R() - 0.5) * 150, vy: -40 - R() * 110, g: 300, mat: M.WATER, life: 3, owner });
      if (m.lightning) {
        this.fx.push({ kind: 'flash', x, y, r: 10 + 4 * m.lightning, t: 0, T: 0.15, color: [255, 246, 170] });
        for (let dy = -6; dy <= 6; dy += 3) for (let dx = -6; dx <= 6; dx += 3) if (w.get(ix + dx, iy + dy) === M.WATER) { w.electrify(ix + dx, iy + dy, 40 + 15 * m.lightning, 800); dy = 99; break; }
      }
    }

    // turn the top of the ground around p into mud (not under p's own feet)
    mireAround(p, radius, depth) {
      const w = this.world;
      for (let x = Math.round(p.x - radius); x <= p.x + radius; x++) {
        if (Math.abs(x - p.x) < p.w / 2 + 2) continue;
        let y = Math.floor(p.y - 12);
        while (y < p.y + 20 && !KWorld.SOLID[w.get(x, y)]) y++;
        for (let k = 0; k < depth; k++) { const m = w.get(x, y + k); if (m === M.DIRT || m === M.EARTH || m === M.MOSS) w.set(x, y + k, M.MUD); }
      }
    }

    spend(p, amount) {
      if (this.has(p, 'm:stonehide') && p.queue && p.queue.includes('earth')) p.hideT = 2;   // v1.48: Stonehide
      if (p.prismT > 0) amount *= 0.5;   // Prism: every spell costs half
      p.mana -= amount;
      p.castT = this.time; p.castX = p.x; p.castY = p.y;   // for culprit(): who set off what happens next nearby
      if (p.mana <= 0) { p.mana = 0; p.manaWait = PD.manaEmptyDelay; }
      else p.manaWait = Math.max(p.manaWait, PD.manaDelay);
    }

    chest(p) { return { x: p.x, y: p.y - p.h * 0.55 }; }

    // Direction for a Move: the keys held, or the spell's default.
    moveDir(p, sp) {
      let x = p.moveX || 0, y = p.moveY || 0;
      if (!x && !y) { if (sp.dir === 'down') y = 1; else if (sp.dir === 'facing') x = p.facing; else y = -1; }
      const l = Math.hypot(x, y);
      return { x: x / l, y: y / l };
    }

    cast(p, key, mode, sp) {
      const SND = { projectile: 'fireball', boulder: 'earth', lob: 'magma', spear: 'spear', spray: 'mud', bolt: 'bolt', lance: 'lance', nova: 'nova', wave: 'splash',
        shell: 'earth', field: 'shock', cloud: 'whoosh', eruption: 'rumble', mire: 'mud', storm: 'bolt', spikes: 'earth', flare: 'nova',
        blink: 'blink', slam: 'whoosh', dash: 'whoosh', blastdash: 'nova' };
      if (SND[sp.kind]) this.sfx(SND[sp.kind], p.x, p.y - 8, mode === 'burst' ? 1 : 0.8);
      const dx = Math.cos(p.aim), dy = Math.sin(p.aim);
      const c = this.chest(p), ox = c.x + dx * 6, oy = c.y + dy * 6;
      const R = this.rand, w = this.world;
      const md = mode === 'move' ? this.moveDir(p, sp) : null;
      switch (sp.kind) {
        case 'special': this.castSpecial(p, sp.id); break;
        // ----- shots -----
        case 'projectile':
          this.projectiles.push({ kind: 'fireball', sp, key, owner: p, x: ox, y: oy, vx: dx * sp.speed, vy: dy * sp.speed, g: sp.gravity, age: 0 });
          break;
        case 'boulder':
          this.projectiles.push({ kind: 'boulder', sp, key, owner: p, x: ox, y: oy, vx: dx * sp.speed + p.vx * 0.3, vy: dy * sp.speed + p.vy * 0.2, g: sp.gravity, age: 0 });
          break;
        case 'lob':
          this.projectiles.push({ kind: 'blob', sp, key, owner: p, x: ox, y: oy, vx: dx * sp.speed + p.vx * 0.3, vy: dy * sp.speed + p.vy * 0.2, g: sp.gravity, age: 0 });
          break;
        case 'spear':
          { const j = (this.rand() - 0.5) * 2 * (sp.spread || 0), c = Math.cos(j), s2 = Math.sin(j), ax = dx * c - dy * s2, ay = dx * s2 + dy * c;   // a little spread
            this.projectiles.push({ kind: 'spear', sp, key, owner: p, x: ox, y: oy, vx: ax * sp.speed, vy: ay * sp.speed, g: sp.gravity || 0, age: 0, bore: sp.boreLength, travelled: 0 }); }
          break;
        case 'spray':
          for (let i = 0; i < sp.count; i++) {
            const an = p.aim + (R() - 0.5) * 2 * sp.spread, s = sp.speed * (0.7 + R() * 0.5);
            this.parts.push({ x: ox, y: oy, vx: Math.cos(an) * s, vy: Math.sin(an) * s, g: sp.gravity, mat: M[sp.mat], life: 3, owner: p });
          }
          break;
        case 'bolt': this.castBolt(p, sp, key, c, dx, dy); break;
        case 'lance': this.castLance(p, sp, key, c, dx, dy); break;
        // ----- bursts (around you) -----
        case 'nova': {
          this.hitRadius(c.x, c.y, sp.radius, sp.power, sp.knock, p, p, key);
          for (let k = 0; k < 90; k++) {
            const an = k / 90 * Math.PI * 2, r = sp.radius - 3 + R() * 4;
            const x = Math.round(c.x + Math.cos(an) * r), y = Math.round(c.y + Math.sin(an) * r), m = w.get(x, y);
            if (m === M.EMPTY && R() < 0.7) w.set(x, y, M.FIRE);
            else if (m === M.MOSS) w.set(x, y, M.FIRE);
          }
          if (this.has(p, 'melt')) w.meltRock(c.x, c.y, sp.radius);
          this.fx.push({ kind: 'ring', x: c.x, y: c.y, r0: 4, r1: sp.radius, t: 0, T: 0.25, color: sp.color });
          this.fx.push({ kind: 'flash', x: c.x, y: c.y, r: sp.radius * 2, t: 0, T: 0.2, color: sp.color });
          this.shake = Math.max(this.shake, 2);
          break;
        }
        case 'wave': {
          for (let i = 0; i < sp.count; i++) {
            const side = i % 2 ? 1 : -1;
            this.parts.push({ x: p.x + side * 6, y: p.y - 3 - R() * 6, vx: side * (150 + R() * 120), vy: -40 - R() * 90, g: 300, mat: M.WATER, life: 3, owner: p, push: 0.02 });
          }
          for (const o of this.actors) {
            if (o === p || o.dead) continue;
            const ddx = o.x - p.x, ddy = (o.y - o.h / 2) - c.y;
            if (Math.abs(ddx) < sp.reach && Math.abs(ddy) < 22) this.hurt(o, sp.power, Math.sign(ddx || 1) * sp.knock, -90, 'wave', p, key);
          }
          this.fx.push({ kind: 'ring', x: c.x, y: p.y - 4, r0: 4, r1: sp.reach * 0.6, t: 0, T: 0.25, color: [120, 180, 255] });
          break;
        }
        case 'shell': {
          for (let k = 0; k < 160; k++) {
            const an = k / 160 * Math.PI * 2;
            for (let r = sp.radius; r < sp.radius + sp.thick + 0.5; r += 0.7) {
              const x = Math.round(c.x + Math.cos(an) * r), y = Math.round(c.y + Math.sin(an) * r);
              if (!KWorld.SOLID[w.get(x, y)] && !this.actorAt(x + 0.5, y + 0.5)) w.set(x, y, M.DIRT);
            }
          }
          for (const o of this.actors) {
            if (o === p || o.dead) continue;
            const ddx = o.x - c.x, ddy = (o.y - o.h / 2) - c.y, d = Math.hypot(ddx, ddy);
            if (d < sp.radius + 8) { o.vx += ddx / (d || 1) * sp.knock; o.vy += ddy / (d || 1) * sp.knock - 40; }
          }
          this.burst(c.x, c.y, 18, [[184, 140, 128], [132, 84, 100]], 90);
          break;
        }
        case 'field': {
          let water = null;
          for (const o of this.actors) {
            if (o === p || o.dead) continue;
            const oc = { x: o.x, y: o.y - o.h / 2 }, d = Math.hypot(oc.x - c.x, oc.y - c.y);
            if (d > sp.radius) continue;
            this.hurt(o, sp.power, (oc.x - c.x) / (d || 1) * sp.knock, -40, 'shock', p, key);
            this.fx.push({ kind: 'bolt', pts: this.jagged(c.x, c.y, oc.x, oc.y), t: 0, T: 0.18, color: sp.color });
          }
          for (let k = 0; k < 5; k++) {
            const an = R() * Math.PI * 2, r = sp.radius * (0.5 + R() * 0.5);
            this.fx.push({ kind: 'bolt', pts: this.jagged(c.x, c.y, c.x + Math.cos(an) * r, c.y + Math.sin(an) * r), t: 0, T: 0.14, color: sp.color });
          }
          for (let y = -sp.radius; y <= sp.radius && !water; y += 2) for (let x = -sp.radius; x <= sp.radius; x += 2) {
            if (x * x + y * y > sp.radius * sp.radius) continue;
            if (w.get(Math.round(c.x + x), Math.round(c.y + y)) === M.WATER) { water = [Math.round(c.x + x), Math.round(c.y + y)]; break; }
          }
          if (water) w.electrify(water[0], water[1], sp.charge, 1500);
          this.fx.push({ kind: 'flash', x: c.x, y: c.y, r: sp.radius * 1.4, t: 0, T: 0.2, color: sp.color });
          break;
        }
        case 'cloud': {
          for (let y = -sp.radius; y <= sp.radius; y++) for (let x = -sp.radius; x <= sp.radius; x++) {
            if (x * x + y * y > sp.radius * sp.radius || R() > sp.fill) continue;
            const cx = Math.round(c.x + x), cy = Math.round(c.y + y);
            if (w.get(cx, cy) === M.EMPTY) w.set(cx, cy, M.STEAM);
          }
          this.hitRadius(c.x, c.y, sp.radius, sp.power, 40, p, p, key);
          break;
        }
        case 'eruption': {
          for (let i = 0; i < sp.count; i++) {
            // the magma bursts out of the ground around you and falls away from you, never on you
            const side = i % 2 ? 1 : -1, x = p.x + side * (p.w / 2 + 6 + R() * (sp.reach - p.w / 2 - 6));
            let y = Math.floor(p.y - 10);
            while (y < p.y + 24 && !KWorld.SOLID[w.get(Math.round(x), y)]) y++;
            this.parts.push({ x, y: y - 1, vx: side * (30 + R() * 50), vy: -120 - R() * 110, g: 380, mat: M.MAGMA, life: 3, owner: p });
          }
          for (const o of this.actors) {
            if (o === p || o.dead) continue;
            if (Math.abs(o.x - p.x) < sp.reach && Math.abs(o.y - p.y) < 26) this.hurt(o, sp.power, Math.sign(o.x - p.x || 1) * 80, -sp.knock, 'magma', p, key);
          }
          this.fx.push({ kind: 'flash', x: p.x, y: p.y - 4, r: sp.reach * 1.6, t: 0, T: 0.25, color: [255, 120, 40] });
          this.shake = Math.max(this.shake, 2);
          break;
        }
        case 'mire': {
          for (let x = Math.round(p.x - sp.radius); x <= p.x + sp.radius; x++) {
            if (Math.abs(x - p.x) < p.w / 2 + 2) continue; // not under your own feet
            let y = Math.floor(p.y - 12);
            while (y < p.y + 20 && !KWorld.SOLID[w.get(x, y)]) y++;
            for (let k = 0; k < sp.depth; k++) { const m = w.get(x, y + k); if (m === M.DIRT || m === M.EARTH || m === M.MOSS) w.set(x, y + k, M.MUD); }
          }
          this.burst(p.x, p.y, 14, [[96, 84, 104], [104, 92, 112]], 70);
          break;
        }
        case 'storm': {
          let n = 0;
          for (const o of this.actors) {
            if (o === p || o.dead || o.kind === 'player') continue;
            const oc = { x: o.x, y: o.y - o.h / 2 }, d = Math.hypot(oc.x - c.x, oc.y - c.y);
            if (d > sp.range || w.ray(c.x, c.y, (oc.x - c.x) / d, (oc.y - c.y) / d, d).hit) continue;
            this.hurt(o, sp.power, (oc.x - c.x) / d * sp.knock, -40, 'shock', p, key);
            this.fx.push({ kind: 'bolt', pts: this.jagged(c.x, c.y, oc.x, oc.y), t: 0, T: 0.2, color: sp.color });
            n++;
          }
          if (!n) for (let k = 0; k < 4; k++) { const an = R() * Math.PI * 2; this.fx.push({ kind: 'bolt', pts: this.jagged(c.x, c.y, c.x + Math.cos(an) * 30, c.y + Math.sin(an) * 30), t: 0, T: 0.14, color: sp.color }); }
          this.fx.push({ kind: 'flash', x: c.x, y: c.y, r: 30, t: 0, T: 0.18, color: sp.color });
          break;
        }
        case 'spikes': {
          for (let x = Math.round(p.x - sp.reach); x <= p.x + sp.reach; x += 4) {
            if (Math.abs(x - p.x) < p.w / 2 + 3) continue;
            let y = Math.floor(p.y - 12);
            while (y < p.y + 20 && !KWorld.SOLID[w.get(x, y)]) y++;
            if (y >= p.y + 20) continue;
            for (let k = 1; k <= sp.height; k++) {
              const half = k < sp.height - 2 ? 1 : 0;
              for (let ox2 = -half; ox2 <= half; ox2++) if (!KWorld.SOLID[w.get(x + ox2, y - k)] && !this.actorAt(x + ox2 + 0.5, y - k + 0.5)) w.set(x + ox2, y - k, M.DIRT);
            }
            for (const o of this.actors) if (o !== p && !o.dead && Math.abs(o.x - x) < o.w / 2 + 2 && Math.abs(o.y - y) < 10) {
              if (!o._spiked) { o._spiked = true; this.hurt(o, sp.power, 0, -sp.knock, 'spikes', p, key); }
            }
          }
          for (const o of this.actors) o._spiked = false;
          this.burst(p.x, p.y, 14, [[184, 140, 128], [132, 84, 100]], 80);
          break;
        }
        case 'flare': {
          this.hitRadius(c.x, c.y, sp.radius, sp.power, sp.knock, p, p, key);
          if (this.has(p, 'melt')) w.meltRock(c.x, c.y, sp.radius * 0.8);
          for (let k = 0; k < 40; k++) {
            const an = R() * Math.PI * 2, r = sp.radius * (0.6 + R() * 0.5);
            const x = Math.round(c.x + Math.cos(an) * r), y = Math.round(c.y + Math.sin(an) * r), m = w.get(x, y);
            if (m === M.MOSS || (m === M.EMPTY && R() < sp.ignite)) w.set(x, y, M.FIRE);
          }
          this.fx.push({ kind: 'ring', x: c.x, y: c.y, r0: 4, r1: sp.radius + 3, t: 0, T: 0.22, color: sp.color });
          this.fx.push({ kind: 'flash', x: c.x, y: c.y, r: 34, t: 0, T: 0.16, color: sp.color });
          this.burst(c.x, c.y, 18, [[255, 220, 140], [255, 160, 60]], 130);
          this.shake = Math.max(this.shake, 2);
          break;
        }
        // ----- moves (in the direction you press) -----
        case 'blink': {
          const c0 = { x: p.x, y: p.y - p.h / 2 };
          let tx = p.x, ty = p.y;
          const mir = this.has(p, 'mirror'), fx = w.ray(c0.x, c0.y, md.x, md.y, sp.dist + 2, m => FIXED_M(m) && !(mir && m === M.PANE)), lim = fx.hit ? Math.max(0, fx.dist - 2) : sp.dist;   // v2.0: never through bedrock (v1.46: but through a crystal pane with the Mirror shard)
          for (let d = Math.min(sp.dist, lim); d > 0; d -= 1) {
            const x = p.x + md.x * d, y = p.y + md.y * d;
            if (!this.collides(p, x, y) && !w.ray(c0.x, c0.y, md.x, md.y, d, mir ? m => KData.materials[m].solid && m !== M.PANE : undefined).hit) { tx = x; ty = y; break; }
            if (!this.collides(p, x, y) && d < sp.dist * 0.5) { tx = x; ty = y; break; }
          }
          p.x = tx; p.y = ty; p.vx *= 0.3; p.vy = Math.min(p.vy, 0) * 0.3;
          this.fx.push({ kind: 'bolt', pts: this.jagged(c0.x, c0.y, p.x, p.y - p.h / 2), t: 0, T: 0.2, color: [255, 246, 170] });
          this.fx.push({ kind: 'flash', x: p.x, y: p.y - p.h / 2, r: 18, t: 0, T: 0.15, color: [255, 246, 170] });
          break;
        }
        case 'slam': {
          p.vx = md.x * sp.speed; p.vy = md.y * sp.speed; p.slam = { sp, key, t: 0 };
          p.rising = false;
          break;
        }
        case 'dash': {
          this.world.sample(p.x - p.w / 2, p.y - p.h, p.x + p.w / 2, p.y, counts);
          const wet = counts[M.WATER] > 6 || p.inWater;
          p.dashT = wet ? sp.waterTime : sp.time;
          p.dashVX = md.x * sp.speed; p.dashVY = md.y * sp.speed;
          p.dashHit = new Set(); p.dashSp = sp; p.dashKey = key;
          p.rising = false;
          if (sp.trail) this.sfx(sp.trail === 'FIRE' ? 'fireball' : sp.trail === 'WATER' ? 'splash' : 'whoosh', p.x, p.y - 8, 0.7);
          else if (sp.dig) this.sfx('earth', p.x, p.y - 8, 0.8);
          else this.sfx('bolt', p.x, p.y - 8, 0.7);
          if (sp.cloud) for (let k = 0; k < sp.cloud * 12; k++) {
            const an = R() * Math.PI * 2, d = Math.sqrt(R()) * sp.cloud, x = Math.round(c.x + Math.cos(an) * d), y = Math.round(c.y + Math.sin(an) * d);
            if (w.get(x, y) === M.EMPTY) w.set(x, y, M.STEAM);
          }
          const TC = { FIRE: [255, 170, 80], WATER: [120, 170, 255], STEAM: [220, 222, 240] };
          this.fx.push({ kind: 'trail', pts: [{ x: c.x, y: c.y }], owner: p, t: 0, T: 0.45, color: TC[sp.trail] || (sp.dig ? [196, 152, 136] : [255, 246, 170]) });
          break;
        }
        case 'blastdash': {
          p.vx = md.x * sp.speed; p.vy = md.y * sp.speed - (md.y === 0 ? 40 : 0);
          p.grounded = false; p.rising = false;
          const bx = c.x - md.x * 8, by = c.y - md.y * 8;
          this.hitRadius(bx, by, 14, sp.power, 200, p, p, key);
          for (let k = 0; k < 14; k++) { const x = Math.round(bx + (R() - 0.5) * 8), y = Math.round(by + (R() - 0.5) * 8); if (w.get(x, y) === M.EMPTY) w.set(x, y, M.FIRE); }
          this.fx.push({ kind: 'flash', x: bx, y: by, r: 22, t: 0, T: 0.15, color: [255, 200, 120] });
          this.burst(bx, by, 12, [[255, 220, 140], [255, 160, 60]], 120);
          break;
        }
      }
    }

    // Lift: hold Space in the air. Each pair lifts differently (data.js
    // spells[pair].lift): thrust (Flame jet, Steam flight, Plasma thrust),
    // a slow cheap rise (Water jet), steps you build and jump off (Stone and
    // Cinder spray), a mud column that carries you (Mud tower), extra hops
    // (Spark hops), a slow glide (Storm glide) and floating above the ground
    // (Magnet float). Lifts never hurt you.
    liftTick(p, a, key) {
      const sp = key && p.recipe.lift;
      if (p.grounded) p.hops = 0;
      const ok = sp && a.jump && p.liftArmed && !p.dead && !p.inWater && p.dashT <= 0 && !p.slam && !p.channels.move &&
        (!p.grounded || sp.kind === 'lcolumn');
      if (!ok) { p.channels.lift = null; p.liftNoMana = false; return; }
      p.used = true;
      const R = this.rand, w = this.world, kind = sp.kind;
      const noMana = () => { if (!p.liftNoMana) { p.liftNoMana = true; p.manaFlash = 0.35; this.sfx('nomana', p.x, p.y); this.tooBig(p, sp.drain ? sp.min : sp.cost); } };
      if (sp.drain) {
        if (!p.channels.lift) {
          if (p.mana < sp.min) return noMana();
          p.channels.lift = key;
          this.alert(p, p.x, p.y, KData.enemies.crawler.hearing);
        }
        if (p.mana <= 0) { p.channels.lift = null; p.liftArmed = false; return; }
      }
      p.flameT = Math.max(p.flameT || 0, 0.4);   // v1.01: a Lift keeps your own flames off you, not magma or acid
      if (sp.guard) { p.guard = sp.guard; p.guardT = 0.2; }
      p.rising = false; p.coyote = 0;
      const steer = (speed, acc) => { const tx = (p.moveX || 0) * speed; p.vx += Math.sign(tx - p.vx) * Math.min(Math.abs(tx - p.vx), acc * DT); };
      const free = this.has(p, 'tidal') && this.nearWater(p) && (kind === 'lthrust' || kind === 'lhover' || kind === 'lglide');
      if (kind === 'lthrust') {
        // a jet straight down pushes you up; Plasma thrust trades height for speed when you steer
        const side = p.moveX || 0, top = sp.emit === 'SPARK' && side ? sp.maxSpeed * 0.45 : sp.maxSpeed;
        if (p.moveY <= 0) p.vy = Math.max(p.vy - sp.accel * DT, Math.min(p.vy, -top));
        steer(sp.sideSpeed, sp.sideAccel);
        if (sp.emit === 'STEAM') for (let i = 0; i < 3; i++) {
          const x = Math.round(p.x + (R() - 0.5) * 6), y = Math.round(p.y + 2 + R() * 8);
          if (w.get(x, y) === M.EMPTY) w.set(x, y, M.STEAM);
        } else if (sp.emit === 'FIRE') {
          for (let i = 0; i < 2; i++) {
            const x = Math.round(p.x + (R() - 0.5) * 6), y = Math.round(p.y + 3 + R() * 10);
            if (w.get(x, y) === M.EMPTY) w.set(x, y, M.FIRE);
          }
          for (const o of this.actors) {
            if (o === p || o.dead || o.kind === 'player') continue;
            const top = o.y - o.h;
            if (Math.abs(o.x - p.x) < 5 + o.w / 2 && top > p.y - 4 && top - p.y < sp.reach) this.hurt(o, sp.power * DT, 0, 50, 'burn', p, key);
          }
        } else if (R() < 0.6) this.burst(p.x - side * 3, p.y + 2, 1, [[255, 220, 140], [255, 246, 170]], 70);
      } else if (kind === 'lhover') {
        const target = p.moveY > 0 ? 60 : -sp.rise;
        p.vy += Math.sign(target - p.vy) * Math.min(Math.abs(target - p.vy), 1100 * DT);
        steer(sp.sideSpeed, 500);
        // a spray straight down from the feet: water, or loose earth for the Earth lifts (it lands and stays as a heap)
        for (let i = 0; i < sp.perTick; i++) this.parts.push({ x: p.x + (R() - 0.5) * 6, y: p.y, vx: (R() - 0.5) * (sp.emit ? 56 : 30), vy: 120 + R() * 60, g: 200, mat: M[sp.emit] || M.WATER, life: 2, owner: p });
        if (sp.emit && R() < 0.5) this.burst(p.x + (R() - 0.5) * 6, p.y + 3, 1, [[184, 140, 128], [132, 84, 100]], 55);   // dust round the spray
        if (sp.hot) {   // Cinder spray: the earth is glowing, and burns whatever is under you
          if (R() < 0.3) { const x = Math.round(p.x + (R() - 0.5) * 6), y = Math.round(p.y + 3 + R() * 8); if (w.get(x, y) === M.EMPTY) w.set(x, y, M.FIRE); }
          for (const o of this.actors) { if (o === p || o.dead || o.kind === 'player') continue; const top = o.y - o.h; if (Math.abs(o.x - p.x) < 5 + o.w / 2 && top > p.y - 4 && top - p.y < sp.reach) this.hurt(o, sp.power * DT, 0, 50, 'burn', p, key); }
        }
      } else if (kind === 'lcolumn') {
        // a column of packed mud grows under your feet and lifts you
        p.noGravity = true;
        p.vy = -sp.rise;
        const half = sp.width >> 1, y0 = Math.round(p.y) + 1;
        for (let y = 0; y < 2; y++) for (let x = -half; x <= half; x++) {
          const cx = Math.round(p.x + x), cy = y0 + y, m = w.get(cx, cy);
          if ((m === M.EMPTY || m === M.STEAM || m === M.FIRE) && !this.actorAt(cx, cy, p)) w.set(cx, cy, M.DIRT);
        }
        if (R() < 0.3) this.burst(p.x + (R() - 0.5) * sp.width, p.y + 2, 1, [[150, 110, 96], [120, 86, 80]], 40);
      } else if (kind === 'lhops') {
        // up to three extra jumps before you land, each off a crack of lightning
        if (p.vy > -20 && (p.hops || 0) < sp.hops && this.time - (p.hopT || -9) > 0.15) {
          if (p.mana < sp.cost) return noMana();
          this.spend(p, sp.cost);
          p.hops = (p.hops || 0) + 1; p.hopT = this.time;
          p.vy = -sp.jump * (this.has(p, 'spring') ? 1.15 : 1);
          if (p.moveX) p.vx = p.moveX * sp.side;
          this.hitRadius(p.x, p.y + 6, sp.radius, sp.power, 90, p, p, key);
          this.fx.push({ kind: 'bolt', pts: this.jagged(p.x, p.y, p.x + (R() - 0.5) * 10, p.y + 14), t: 0, T: 0.15, color: [255, 246, 170] });
          this.fx.push({ kind: 'ring', x: p.x, y: p.y + 2, r0: 2, r1: sp.radius, t: 0, T: 0.18, color: [255, 246, 170] });
          this.sfx('shock', p.x, p.y, 0.7);
          this.alert(p, p.x, p.y, KData.enemies.crawler.hearing);
        }
      } else if (kind === 'lglide') {
        // a slow fall, fast sideways, striking enemies below
        if (p.vy > sp.fall) p.vy = Math.max(sp.fall, p.vy - 1400 * DT);
        if (p.moveX) steer(sp.side, 600);
        p.glideT = (p.glideT || 0) - DT;
        if (p.glideT <= 0) {
          let best = null, bd = sp.range;
          for (const o of this.actors) {
            if (o === p || o.dead || o.kind === 'player' || o.y < p.y) continue;
            const d = Math.hypot(o.x - p.x, o.y - o.h / 2 - p.y);
            if (d < bd && Math.abs(o.x - p.x) < d * 0.8 + 6 && !w.ray(p.x, p.y, (o.x - p.x) / d, (o.y - o.h / 2 - p.y) / d, d - 3).hit) { best = o; bd = d; }
          }
          if (best) {
            this.hurt(best, sp.power, 0, -30, 'shock', p, key);
            this.fx.push({ kind: 'bolt', pts: this.jagged(p.x, p.y, best.x, best.y - best.h / 2), t: 0, T: 0.15, color: [190, 230, 255] });
            this.sfx('bolt', best.x, best.y, 0.5);
            p.glideT = sp.every;
          } else p.glideT = 0.1;
        }
        if (R() < 0.4) this.burst(p.x + (R() - 0.5) * 10, p.y - 2, 1, [[190, 230, 255], [140, 180, 255]], 30);
      } else if (kind === 'lmagnet') {
        // pushed off the surface below: ground, water or magma
        p.noGravity = true;
        let ground = -1;
        for (let d = 1; d <= sp.range && ground < 0; d++) for (const ox of [-4, 0, 4]) {
          const m = w.get(Math.round(p.x + ox), Math.round(p.y + d));
          if (KWorld.SOLID[m] || m === M.WATER || m === M.MAGMA) { ground = d; break; }
        }
        const want = ground < 0 ? sp.sink : Math.max(-90, Math.min(90, (ground - sp.height) * 6));
        p.vy += Math.sign(want - p.vy) * Math.min(Math.abs(want - p.vy), 900 * DT);
        steer(sp.side, 800);
        if (ground >= 0 && R() < 0.35) this.fx.push({ kind: 'bolt', pts: this.jagged(p.x, p.y, p.x + (R() - 0.5) * 8, p.y + ground), t: 0, T: 0.08, color: [200, 210, 255] });
      }
      if (sp.drain && !free) this.spend(p, sp.drain * DT);
    }

    // Held spells: water jet and scald (shots); wall climb and drill (moves).
    channelTick(p, mode) {
      const key = p.channels[mode], sp = this.spec(p, mode), R = this.rand, w = this.world;
      const dx = Math.cos(p.aim), dy = Math.sin(p.aim), c = this.chest(p);
      let drain = sp.drain;
      if (mode === 'move') p.flameT = Math.max(p.flameT || 0, 0.4);
      if (sp.kind === 'jet') {
        for (let i = 0; i < sp.perTick; i++) {
          const an = p.aim + (R() - 0.5) * 2 * sp.spread, s = sp.speed * (0.85 + R() * 0.3);
          this.parts.push({ x: c.x + dx * 6, y: c.y + dy * 6, vx: Math.cos(an) * s, vy: Math.sin(an) * s, g: 170, mat: M.WATER, life: 3, owner: p, push: sp.push, dmg: (sp.power || 0) / (sp.perTick * 60), key });
        }
        if (!p.grounded) { p.vx -= dx * sp.recoil * DT; p.vy -= dy * sp.recoil * DT; }
      } else if (sp.kind === 'cone') {
        for (let i = 0; i < sp.perTick; i++) {
          const an = p.aim + (R() - 0.5) * 2 * sp.spread, d = 6 + R() * sp.range;
          const x = Math.round(c.x + Math.cos(an) * d), y = Math.round(c.y + Math.sin(an) * d);
          if (w.get(x, y) === M.EMPTY && R() < 0.6) w.set(x, y, M.STEAM);
        }
        for (const o of this.actors) {
          if (o === p || o.dead) continue;
          const ox = o.x - c.x, oy = (o.y - o.h / 2) - c.y, d = Math.hypot(ox, oy);
          let da = Math.atan2(oy, ox) - p.aim; da = Math.atan2(Math.sin(da), Math.cos(da));
          if (d < sp.range + o.w / 2 && Math.abs(da) < sp.spread + 0.15) this.hurt(o, sp.power * DT, ox / (d || 1) * 4, 0, 'scald', p, key);
        }
      } else if (sp.kind === 'climb') {
        const touching = this.collides(p, p.x + 1.5, p.y) || this.collides(p, p.x - 1.5, p.y);
        if (touching) {
          p.noGravity = true;
          p.vy = p.moveY > 0 ? sp.speed : -sp.speed;
          if (R() < 0.3) this.burst(p.x, p.y - 4, 1, [[96, 84, 104]], 20);
        } else drain = 0; // only costs mana while clinging
      } else if (sp.kind === 'drill') {
        const md = this.moveDir(p, sp);
        p.noGravity = true;
        p.vx = md.x * sp.speed; p.vy = md.y * sp.speed;
        const bx = p.x + md.x * 6, by = p.y - p.h / 2 + md.y * 8;
        w.explode(bx, by, sp.radius);
        if (R() < 0.4) this.burst(bx + md.x * 6, by + md.y * 6, 2, [[184, 140, 128], [132, 84, 100]], 60);
        for (const o of this.actors) if (o !== p && !o.dead && Math.hypot(o.x - bx, (o.y - o.h / 2) - by) < sp.radius) {
          if (!o._drillT || this.time - o._drillT > 0.3) { o._drillT = this.time; this.hurt(o, 12, md.x * 120, md.y * 120 - 40, 'drill', p, key); }
        }
      }
      if (drain) this.spend(p, drain * DT);
      if (p.mana <= 0) this.endChannel(p, mode);
    }
    // in water, or water within a dozen cells under the feet
    nearWater(p) {
      if (p.inWater) return true;
      const w = this.world;
      for (let k = 0; k < 14; k++) for (const dx of [-3, 0, 3]) if (w.get(Math.round(p.x + dx), Math.round(p.y + k)) === M.WATER) return true;
      return false;
    }
    endChannel(p, mode) {
      const key = p.channels[mode];
      if (key && mode !== 'lift') p.cds[key + ':' + mode] = KRecipe.resolve(key.split('+'))[mode].cd || 0;
      p.channels[mode] = null;
    }
    endAllChannels(p) { for (const m of KData.modes) this.endChannel(p, m); p.liftArmed = false; }

    // Magma slam lands
    slamImpact(p) {
      const { sp, key } = p.slam;
      p.slam = null;
      // the magma splashes out to either side, not where you land
      this.fillBlob(Math.round(p.x - p.w), Math.round(p.y) - 1, M.MAGMA, sp.count >> 1);
      this.fillBlob(Math.round(p.x + p.w), Math.round(p.y) - 1, M.MAGMA, sp.count >> 1);
      p.safeT = 1;
      this.hitRadius(p.x, p.y - 4, sp.radius, sp.power, sp.knock, p, p, key);
      this.fx.push({ kind: 'ring', x: p.x, y: p.y - 2, r0: 3, r1: sp.radius, t: 0, T: 0.25, color: [255, 140, 50] });
      this.fx.push({ kind: 'flash', x: p.x, y: p.y - 2, r: 34, t: 0, T: 0.2, color: [255, 120, 40] });
      this.burst(p.x, p.y - 2, 20, [[255, 168, 64], [255, 120, 40], [184, 140, 128]], 140);
      this.shake = Math.max(this.shake, 3);
    }

    castPillar(p, sp, c, dx, dy, underSelf) {
      const w = this.world;
      const hit = w.ray(c.x, c.y, dx, dy, sp.range);
      const snap = Math.round(Math.atan2(-dy, -dx) / (Math.PI / 4)) * (Math.PI / 4);
      const gx = Math.round(Math.cos(snap)), gy = Math.round(Math.sin(snap));
      if (!hit.hit && underSelf) {
        // nothing below: a slab right under your feet to stand on
        for (let y = 0; y <= 2; y++) for (let x = -6; x <= 6; x++) {
          const cx = Math.round(p.x + x), cy = Math.round(p.y + 1 + y);
          if (w.get(cx, cy) === M.EMPTY) w.set(cx, cy, M.DIRT);
        }
        p.vy = Math.min(p.vy, 0);
        this.burst(p.x, p.y + 2, 10, [[184, 140, 128]], 50);
        return;
      }
      if (!hit.hit) {
        // nothing in range: a small slab where the ray ended
        for (let y = -1; y <= 1; y++) for (let x = -5; x <= 5; x++) {
          const cx = Math.round(hit.x + x), cy = Math.round(hit.y + y);
          if (w.get(cx, cy) === M.EMPTY && !this.actorAt(cx, cy)) w.set(cx, cy, M.DIRT);
        }
        this.burst(hit.x, hit.y, 8, [[184, 140, 128]], 40);
        return;
      }
      // start in the open cell next to the surface
      let sx = Math.floor(hit.lx), sy = Math.floor(hit.ly);
      if (gx === 0 && gy === -1) sy = Math.floor(hit.y) - 1;
      this.growths.push({ x: sx + 0.5, y: sy + 0.5, gx, gy, left: sp.length, acc: 0, rate: sp.growRate, half: (sp.width - 1) / 2 });
      this.burst(hit.x, hit.y, 10, [[184, 140, 128], [132, 84, 100]], 60);
    }

    updateGrowths() {
      const w = this.world;
      for (const g of this.growths) {
        g.acc += g.rate * DT;
        while (g.acc >= 1 && g.left > 0) {
          g.acc -= 1; g.left--;
          const px = -g.gy, py = g.gx;
          let blocked = true;
          const pushed = new Set();
          for (let o = -g.half; o <= g.half; o++) {
            const cx = Math.round(g.x + px * o - 0.5), cy = Math.round(g.y + py * o - 0.5);
            const m = w.get(cx, cy);
            if (m === M.ROCK || FIXED_M(m)) continue;   // v2.0: nor bedrock
            if (!w.inb(cx, cy)) continue;
            blocked = false;
            if (!SOLID[m]) {
              for (const a of this.actors) if (!a.dead && !pushed.has(a) && this.inBox(a, cx + 0.5, cy + 0.5)) { pushed.add(a); this.pushActor(a, g.gx, g.gy, g.rate); }
              w.set(cx, cy, M.DIRT);
              if (g.gx && g.gy) { const ex = cx - g.gx; if (w.get(ex, cy) === M.EMPTY) w.set(ex, cy, M.DIRT); }
            }
          }
          if (blocked) { g.left = 0; break; }
          g.x += g.gx; g.y += g.gy;
        }
      }
      this.growths = this.growths.filter(g => g.left > 0);
    }

    pushActor(a, gx, gy, rate) {
      if (a.kind === 'part') return;   // v1.40 (review): the King's lamps and strings hang in place
      a.x += gx; a.y += gy;
      if (gy < 0) { a.vy = Math.min(a.vy, 0); a.grounded = true; }
      if (gx) a.vx = gx * Math.max(Math.abs(a.vx), rate * 0.6);
    }

    // Bolt and Arc: an instant line that stops at the first enemy, water or
    // solid. It then jumps to up to sp.chains more targets within sp.chainRange.
    castBolt(p, sp, key, c, dx, dy) {
      const w = this.world;
      let ex = c.x, ey = c.y, target = null, water = null;
      for (let d = 3; d <= sp.range; d += 1) {
        const x = c.x + dx * d, y = c.y + dy * d, ix = Math.floor(x), iy = Math.floor(y);
        const m = w.get(ix, iy);
        ex = x; ey = y;
        const a = this.actorAt(x, y, p);
        if (a) { target = a; break; }
        if (m === M.WATER) { water = { x: ix, y: iy }; break; }
        if (BLOCKS(m)) {
          if (m === M.MOSS && this.rand() < 0.8) w.set(ix, iy, M.FIRE);
          break;
        }
      }
      this.fx.push({ kind: 'bolt', pts: this.jagged(c.x + dx * 3, c.y + dy * 3, ex, ey), t: 0, T: 0.16, color: sp.color, wide: sp.vis });
      if (target) { this._at = { a: target, x: ex, y: ey, dx, dy }; this.hurt(target, sp.power, dx * sp.knock, dy * sp.knock - 30, 'bolt', p, key); }
      this.landing(ex - dx * 2, ey - dy * 2, sp, p);
      if (water) {
        const n = w.electrify(water.x, water.y, sp.charge, sp.chargeCells);
        this.fx.push({ kind: 'flash', x: ex, y: ey, r: 18 + Math.min(40, n / 30), t: 0, T: 0.2, color: [180, 220, 255] });
      }
      // jump on to nearby targets
      const hitSet = new Set([p, target]);
      let lx = ex, ly = ey;
      const chains = (sp.chains || 0) + (this.has(p, 'chain') ? 1 : 0);
      for (let k = 0; k < chains && !water; k++) {
        let next = null, best = sp.chainRange;
        for (const a of this.actors) {
          if (hitSet.has(a) || a.dead) continue;
          const d = Math.hypot(a.x - lx, a.y - a.h / 2 - ly);
          if (d < best && !w.ray(lx, ly, (a.x - lx) / d, (a.y - a.h / 2 - ly) / d, d).hit) { best = d; next = a; }
        }
        if (!next) break;
        hitSet.add(next);
        this.hurt(next, sp.power * 0.7, (next.x - lx) / best * sp.knock * 0.5, -20, 'bolt', p, key);
        this.fx.push({ kind: 'bolt', pts: this.jagged(lx, ly, next.x, next.y - next.h / 2), t: 0, T: 0.18, color: sp.color });
        lx = next.x; ly = next.y - next.h / 2;
      }
      this.fx.push({ kind: 'flash', x: ex, y: ey, r: 14, t: 0, T: 0.1, color: sp.color });
      this.burst(ex, ey, 6, [[255, 246, 170], [255, 255, 255]], 90);
    }

    // Ember lance: a straight burning beam that passes through enemies.
    castLance(p, sp, key, c, dx, dy) {
      const w = this.world, hit = new Set([p]);
      let ex = c.x, ey = c.y;
      for (let d = 3; d <= sp.range; d += 1) {
        const x = c.x + dx * d, y = c.y + dy * d, ix = Math.floor(x), iy = Math.floor(y);
        ex = x; ey = y;
        const a = this.actorAt(x, y, null);
        if (a && !hit.has(a)) { hit.add(a); this._at = { a, x, y, dx, dy }; this.hurt(a, sp.power, dx * sp.knock, dy * sp.knock - 20, 'lance', p, key); }
        const m = w.get(ix, iy);
        if (m === M.WATER) { w.set(ix, iy, M.STEAM); break; }
        if (BLOCKS(m)) {
          if (m === M.ROCK && this.has(p, 'melt')) w.meltRock(ix, iy, 5);
          for (let k = 0; k < 6; k++) { const fx = ix + ((this.rand() - 0.5) * 6 | 0), fy = iy + ((this.rand() - 0.5) * 6 | 0), fm = w.get(fx, fy); if (fm === M.MOSS || (fm === M.EMPTY && this.rand() < 0.5)) w.set(fx, fy, M.FIRE); }
          break;
        }
      }
      this.landing(ex - dx * 2, ey - dy * 2, sp, p);
      this.fx.push({ kind: 'beam', x0: c.x + dx * 4, y0: c.y + dy * 4, x1: ex, y1: ey, t: 0, T: 0.14, color: sp.color, wide: sp.vis });
      this.fx.push({ kind: 'flash', x: ex, y: ey, r: 12, t: 0, T: 0.12, color: sp.color });
    }

    jagged(x0, y0, x1, y1) {
      const len = Math.hypot(x1 - x0, y1 - y0), n = Math.max(2, Math.round(len / 6));
      const nx = -(y1 - y0) / (len || 1), ny = (x1 - x0) / (len || 1), pts = [];
      for (let i = 0; i <= n; i++) {
        const t = i / n, off = (i === 0 || i === n) ? 0 : (this.rand() - 0.5) * 6;
        pts.push({ x: x0 + (x1 - x0) * t + nx * off, y: y0 + (y1 - y0) * t + ny * off });
      }
      return pts;
    }

    // ---------- projectiles ----------
    updateProjectiles() {
      const w = this.world;
      for (const pr of this.projectiles) {
        pr.age += DT;
        pr.vy += pr.g * DT;
        const sp = Math.hypot(pr.vx, pr.vy), n = Math.max(1, Math.ceil(sp * DT / 0.75));
        for (let s = 0; s < n && !pr.dead; s++) {
          const px = pr.x, py = pr.y;
          pr.x += pr.vx * DT / n; pr.y += pr.vy * DT / n;
          const ix = Math.floor(pr.x), iy = Math.floor(pr.y);
          if (!w.inb(ix, iy)) { pr.dead = true; break; }
          const m = w.mat[iy * w.w + ix];
          // into water: a splash where it goes in, and the water slows it (a fireball is put out, below)
          if (m === M.WATER && pr.kind !== 'fireball') {
            if (!pr.wet) { pr.wet = true; this.splash(pr.x, pr.y, sp * 0.45, pr.owner, 4); }
            const k = Math.exp(-WATER.shotDrag * DT / n); pr.vx *= k; pr.vy *= k; if (!pr.g) pr.vy += 60 * DT / n;   // a spent shard sinks
          } else if (pr.wet && m === M.EMPTY) pr.wet = false;
          // your own projectiles can hit you after a moment; an enemy's never hit itself
          let hit = this.actorAt(pr.x, pr.y, pr.age < 0.15 || pr.owner.kind !== 'player' ? pr.owner : null, 1);
          if (hit && pr.owner.kind !== 'player' && hit.kind !== 'player') hit = null;   // creatures never hit each other
          if (pr.kind === 'spear') {
            pr.travelled += sp * DT / n;
            if (hit) { this._at = { a: hit, x: pr.x, y: pr.y, dx: pr.vx, dy: pr.vy }; this.hurt(hit, pr.sp.power * (1 - (pr.sp.falloff || 0) * Math.min(1, pr.travelled / pr.sp.range)), pr.vx / sp * pr.sp.knock, pr.vy / sp * pr.sp.knock - 30, 'spear', pr.owner, pr.key); this.spark(pr.x, pr.y); pr.dead = true; break; }
            if (m === M.ROCK || FIXED_M(m)) { this.spark(pr.x, pr.y); pr.dead = true; break; }   // v2.0: a spear stops at bedrock too
            if (BLOCKS(m)) {
              w.explode(pr.x, pr.y, pr.sp.bore);
              pr.bore -= sp * DT / n;
              if (this.rand() < 0.25) this.burst(pr.x, pr.y, 1, [[184, 140, 128]], 40);
              if (pr.bore <= 0) { pr.dead = true; break; }
            }
            if (pr.travelled > pr.sp.range) pr.dead = true;
            continue;
          }
          if (pr.kind === 'fireball' && m === M.WATER) {
            for (let k = 0; k < 18; k++) { const x = ix + ((this.rand() - 0.5) * 8 | 0), y = iy - 1 - ((this.rand() * 5) | 0); if (w.get(x, y) === M.EMPTY) w.set(x, y, M.STEAM); }
            this.fx.push({ kind: 'ring', x: pr.x, y: pr.y, r0: 2, r1: 7, t: 0, T: 0.2, color: [220, 230, 240] });
            pr.dead = true; break;
          }
          if (hit || BLOCKS(m)) {
            this.impact(pr, px, py, hit);
            pr.dead = true; break;
          }
        }
        if (pr.age > 6) pr.dead = true;
      }
      this.projectiles = this.projectiles.filter(p => !p.dead);
    }

    impact(pr, px, py, hit) {
      if (hit) this._at = { a: hit, x: pr.x, y: pr.y, dx: pr.vx, dy: pr.vy };   // where on its body the shot landed (for the weak spot)
      const w = this.world, sp = pr.sp;
      if (!pr.mini) this.landing(px, py, sp, pr.owner);
      if (pr.kind === 'fireball') {
        const x = pr.x, y = pr.y;
        w.explode(x, y, sp.radius * 0.78 * (pr.mini ? 0.55 : 1), { fire: sp.ignite, boil: 0.5, melt: this.has(pr.owner, 'melt') });
        if (!pr.mini && this.has(pr.owner, 'split')) for (const an of [-2.2, -1.57, -0.9]) {
          this.projectiles.push({ kind: 'fireball', mini: true, sp, key: pr.key, owner: pr.owner, x: px, y: py, vx: Math.cos(an) * 150, vy: Math.sin(an) * 150, g: 260, age: 0.2 });
        }
        this.hitRadius(x, y, (sp.radius + 6) * (pr.mini ? 0.6 : 1), sp.power * (pr.mini ? 0.4 : 1), sp.knock * (pr.mini ? 0.5 : 1), null, pr.owner, pr.key);
        this.fx.push({ kind: 'ring', x, y, r0: 3, r1: sp.radius + 4, t: 0, T: 0.25, color: [255, 190, 90] });
        this.fx.push({ kind: 'flash', x, y, r: 34, t: 0, T: 0.18, color: [255, 160, 70] });
        this.burst(x, y, 26, [[184, 140, 128], [132, 84, 100], [255, 170, 70]], 150);
        this.sfx('explosion', x, y, pr.mini ? 0.5 : 1);
        this.shake = Math.max(this.shake, 3);
      } else if (pr.kind === 'blob') {
        if (sp.chill) {
          // frost (a rime crawler): it chills whoever it hits or lands beside, and water round it freezes solid
          if (hit) this.hurt(hit, sp.power, pr.vx * 0.2, -30, 'ice', pr.owner, pr.key);
          for (const q of this.players) if (!q.dead && Math.hypot(q.x - px, (q.y - q.h / 2) - py) < 14) q.slowT = Math.max(q.slowT || 0, sp.chill);
          const w = this.world, R2 = sp.freeze * sp.freeze;
          for (let y = Math.floor(py - sp.freeze); y <= py + sp.freeze; y++) for (let x = Math.floor(px - sp.freeze); x <= px + sp.freeze; x++) if ((x - px) * (x - px) + (y - py) * (y - py) <= R2 && w.get(x, y) === M.WATER && !this.players.some(q => !q.dead && Math.abs(x - q.x) <= q.w / 2 + 1 && y >= q.y - q.h - 1 && y <= q.y + 1)) w.set(x, y, M.ICE);   // never round a golem's own body: it would be stuck, then broken free
          this.fillBlob(Math.floor(px), Math.floor(py), M.ICE, sp.count);   // no clean-up here: frozen water is a block standing in liquid, meant to stay, and plainly seen
          this.burst(px, py, 10, [[206, 232, 250], [150, 200, 240]], 70);
          this.sfx('splash', px, py, 0.6);
        } else {
        if (hit) this.hurt(hit, sp.power, pr.vx * 0.3, -40, 'magma', pr.owner, pr.key);
        this.fillBlob(Math.floor(px), Math.floor(py), M[sp.mat], sp.count);
        this.burst(px, py, 8, [[255, 168, 64], [255, 120, 40]], 70);
        this.sfx('magma', px, py, 0.7);
        }
      } else if (pr.kind === 'boulder') {
        const s = Math.hypot(pr.vx, pr.vy) || 1;
        if (sp.splash) this.hitRadius(pr.x, pr.y, sp.splash, sp.power, sp.knock, pr.owner, pr.owner, pr.key);   // Avalanche: each boulder shatters
        else if (hit) this.hurt(hit, sp.power, pr.vx / s * sp.knock, pr.vy / s * sp.knock - 60, 'boulder', pr.owner, pr.key);
        else if (pr.owner.kind === 'player') this.hitRadius(pr.x, pr.y, 8, sp.power * 0.5, sp.knock * 0.5, null, pr.owner, pr.key);
        else for (const q of this.players) if (!q.dead && Math.hypot(q.x - pr.x, q.y - q.h / 2 - pr.y) < 11) this.hurt(q, sp.power * 0.5, Math.sign(q.x - pr.x) * sp.knock * 0.5, -40, 'boulder', pr.owner, pr.key);
        w.explode(pr.x, pr.y, sp.dig);
        this.fillBlob(Math.floor(px), Math.floor(py), M.EARTH, sp.rubble);
        this.sfx('earth', px, py);
        this.burst(px, py, 14, [[184, 140, 128], [150, 143, 138], [96, 90, 94]], 100);
        this.shake = Math.max(this.shake, 2);
      }
    }

    // Fill up to count empty cells around (x,y), nearest first.
    fillBlob(x, y, m, count) {
      const w = this.world, seen = new Set([y * w.w + x]), q = [[x, y]];
      let placed = 0;
      while (q.length && placed < count) {
        const [cx, cy] = q.shift();
        if (Math.hypot(cx - x, cy - y) > 6) continue;
        const here = w.get(cx, cy);
        if (here === M.EMPTY) { w.set(cx, cy, m); placed++; }
        else if (SOLID[here]) continue;
        for (const [nx, ny] of [[cx, cy - 1], [cx - 1, cy], [cx + 1, cy], [cx, cy + 1]]) {
          const k = ny * w.w + nx;
          if (!seen.has(k) && w.inb(nx, ny)) { seen.add(k); q.push([nx, ny]); }
        }
      }
    }

    // ---------- particles ----------
    // Material particles fly freely and become a cell when they land.
    // Visual particles (mat -1) are only drawn.
    updateParticles() {
      const w = this.world;
      for (const pt of this.parts) {
        pt.life -= DT;
        pt.vy += pt.g * DT;
        const n = Math.max(1, Math.ceil(Math.max(Math.abs(pt.vx), Math.abs(pt.vy)) * DT));
        for (let s = 0; s < n; s++) {
          const ox = pt.x, oy = pt.y;
          pt.x += pt.vx * DT / n; pt.y += pt.vy * DT / n;
          const ix = Math.floor(pt.x), iy = Math.floor(pt.y);
          if (!w.inb(ix, iy)) { pt.life = 0; break; }
          const m = w.mat[iy * w.w + ix];
          if (pt.mat < 0) {
            if (SOLID[m]) { pt.x = ox; pt.y = oy; pt.vx *= -0.3; pt.vy *= -0.3; }
            continue;
          }
          if (pt.push && !pt.pushed) {
            const a = this.actorAt(pt.x, pt.y, pt.owner);
            if (a) { a.vx += pt.vx * pt.push; a.vy += pt.vy * pt.push * 0.6; pt.pushed = true; pt.vx *= 0.3; if (pt.dmg) this.hurt(a, pt.dmg, 0, 0, 'jet', pt.owner, pt.key); }
          }
          // v1.11: thrown water does not stop at the flames: it puts out the embers behind them too (world.douse)
          if (pt.mat === M.WATER && m === M.FIRE) { w.set(ix, iy, M.STEAM); w.douse(iy * w.w + ix); pt.life = 0; break; }
          if (pt.mat === M.WATER && m === M.EMBER) { w.set(ix, iy, M.COAL); w.douse(iy * w.w + ix); pt.life = 0; pt.landed = true; break; }
          if (pt.mat === M.MUD) {
            // mud that hits someone coats them and slows them for a while
            const a = this.actorAt(pt.x, pt.y, pt.owner);
            if (a) { a.slowT = Math.max(a.slowT || 0, MUD_COAT); pt.life = 0; pt.landed = true; break; }
          }
          if (m !== M.EMPTY) {
            const lx = Math.floor(ox), ly = Math.floor(oy);
            if (w.get(lx, ly) === M.EMPTY) w.set(lx, ly, pt.mat);
            else if (w.get(lx, ly - 1) === M.EMPTY) w.set(lx, ly - 1, pt.mat);
            pt.life = 0; pt.landed = true; break;
          }
        }
        if (pt.life <= 0 && pt.mat >= 0 && !pt.landed) {
          // timed out in the air: drop it where it is
          const ix = Math.floor(pt.x), iy = Math.floor(pt.y);
          if (w.get(ix, iy) === M.EMPTY) w.set(ix, iy, pt.mat);
          pt.landed = true;
        }
      }
      this.parts = this.parts.filter(p => p.life > 0);
      if (this.parts.length > 2500) this.parts.splice(0, this.parts.length - 2500);
    }

    burst(x, y, n, colors, speed) {
      const R = this.rand;
      for (let i = 0; i < n; i++) {
        const an = R() * Math.PI * 2, s = speed * (0.3 + R() * 0.7);
        this.parts.push({ x, y, vx: Math.cos(an) * s, vy: Math.sin(an) * s - speed * 0.3, g: 300, mat: -1, life: 0.4 + R() * 0.5, color: colors[(R() * colors.length) | 0] });
      }
    }
    spark(x, y) { this.burst(x, y, 8, [[255, 246, 170], [200, 205, 215]], 110); }

    // ---------- actors ----------
    inBox(a, x, y, pad = 0) {
      if (a.kind === 'boss') return this.bossNear(a, x, y) < a.segR + pad;
      return x >= a.x - a.w / 2 - pad && x <= a.x + a.w / 2 + pad && y >= a.y - a.h - pad && y <= a.y + pad; }
    actorAt(x, y, except, pad = 0) {
      for (const a of this.actors) if (a !== except && !a.dead && this.inBox(a, x, y, pad)) return a;
      return null;
    }

    hitRadius(x, y, r, dmg, knock, except, src, spell) {
      const at = this._at;
      for (const a of this.actors) {
        if (a.dead || a === except) continue;
        let cx = a.x, cy = a.y - a.h / 2, d = Math.hypot(cx - x, cy - y);
        if (a.kind === 'boss') { const n = this.bossNearest(a, x, y); cx = n.x; cy = n.y; d = Math.max(0, n.d - a.segR); }
        if (d > r) continue;
        const f = 1 - (d / r) * 0.6, nx = (cx - x) / (d || 1), ny = (cy - y) / (d || 1);
        this._at = at && at.a === a ? at : null;   // v1.01: the weak-spot mark goes to the one struck (it was lost if anyone else was in the blast)
        this.hurt(a, dmg * f, nx * knock * f, ny * knock * f - 60 * f, 'blast', src, spell);
      }
      this._at = null;
    }

    // Damage from stats. base: the spell's power (or a hazard's rate).
    // src: who cast it (null for hazards). spell: the spell key, whose two
    // elements (the whole recipe, averaged) set which element powers apply.
    //   damage = base x element power x 2A/(A+D) x modifiers
    // With equal attack and defence the middle term is 1, so base is the damage.
    damage(src, target, base, spell) {
      const ts = target.stats || KData.baseStats();
      const atk = src && src.stats ? src.stats.attack : ts.defence;
      let pow = 1;
      const els = spell ? KRecipe.parse(spell).q : null;
      if (src && src.stats && els) { pow = 0; for (const e of els) pow += src.stats.power[e] || 1; pow /= els.length; }
      // the target's element affinity (averaged over the spell's two elements) and status combos
      let mods = 1;
      if (spell) {
        const S = KData.statuses;
        mods = 0; for (const e of els) mods += this.affinity(target, e); mods /= els.length;
        this._aff = mods;   // how the target takes these elements, for the mark on the damage number
        if (target.wetT > 0 && els.includes(S.wet.boosts)) mods *= S.wet.by;
        if (target.stranded) mods *= KData.bosses[target.type].strandMul;
        if ((target.slowT > 0 || target.inMud) && els.includes(S.muddy.boosts)) mods *= S.muddy.by;
        if (target.burnT > 0 && els.includes(S.burning.boosts)) mods *= S.burning.by;
      }
      const def = src && els && els.includes('earth') && this.has(src, 'm:mountain') ? ts.defence * 0.5 : ts.defence;   // v1.48: Mountain
      return base * pow * (2 * atk / (atk + def)) * mods;
    }
    affinity(a, el) { if (a.kind === 'part') return a.aff && a.aff[el] != null ? a.aff[el] : 1; const E = a.kind === 'boss' ? KData.bosses[a.type] : KData.enemies[a.kind]; return E && E.affinity && E.affinity[el] != null ? E.affinity[el] : 1; }
    statusText(a) {
      const t = [];
      if (a.wetT > 0) t.push('Wet: lightning hits it 50% harder.');
      if (a.slowT > 0 || a.inMud) t.push('Muddy: slowed, and fire hits it 40% harder.');
      if (a.burnT > 0) t.push('Burning: water hits it 40% harder.');
      if (a.stranded) t.push('Stranded: takes double damage.');
      return t.length ? ' ' + t.join(' ') : '';
    }

    hurt(a, amount, kx, ky, kind, src, spell) {
      if (a.dead || amount <= 0 || a.away) return;
      if (a.kind === 'boss' && (this.sealsLeft(a.band) > 0 || !a.engaged)) return;   // sealed, or (v1.01) not yet woken: it could be killed from outside its lair, where it never fights back
      if (a.kind === 'part') {   // v1.39: a lamp or a root string of the King's: only while he fights; water puts a lamp out instead of hurting it
        const o = a.owner; if (!o || o.dead || !o.engaged) return;
        if (a.node && this.barkLeft(a) > KData.bosses.heartroot.chamber.barkLeft) { if (this.time - (a.markAt ?? -9) > 0.8) { a.markAt = this.time; this.fx.push({ kind: 'num', x: a.x, y: a.y - a.h - 2, val: 0, t: 0, T: 0.8, color: [150, 150, 170] }); } return; }   // v1.41: still in its bark
        if (a.lamp && spell && spell.includes('water')) { if (a.lit) { a.lit = false; this.burst(a.x, a.y - 5, 8, [[220, 226, 240], [170, 180, 200]], 50); this.sfx('splash', a.x, a.y, 0.6); } return; }
      }
      if (a.kind === 'boss' && a.shut) amount *= KData.bosses[a.type].shut;   // the Heartroot, closed
      if (a.kind === 'player' && src && src.kind === 'player' && src !== a) amount *= 0.3;   // co-op: a friend's spell hurts, but much less
      if (src && src.kind === 'player') { a.lastHitBy = src; a.lastHitAt = this.time; const o = a.kind === 'part' ? a.owner : a.kind === 'boss' ? a : null; if (o) { o.hitBy = src; o.hitAt = this.time; } }
      if (spell && spell.includes('earth') && this.has(src, 'quarry')) { kx = (kx || 0) * 1.6; ky = (ky || 0) * 1.6; }
      if (this.has(a, 'anchor')) { kx = (kx || 0) * 0.25; ky = (ky || 0) * 0.25; }
      if (kind !== 'burn' && spell && spell.includes('fire') && this.has(src, 'burn') && a !== src) { a.burnT = 3; a.burnBy = src; }
      // what a recipe's modifier elements do to whoever is hit
      let chain = 0;
      const raw = amount;
      if (spell && src && src.kind === 'player' && a !== src && kind !== 'chain' && kind !== 'burn') {
        const o = KRecipe.parse(spell).other, RC = KData.recipe;
        if (o.fire) { a.burnT = Math.max(a.burnT || 0, RC.burn + o.fire - 1); a.burnBy = src; }
        if (o.earth) { kx = (kx || 0) * (1 + RC.knock * o.earth); ky = (ky || 0) * (1 + RC.knock * o.earth); }
        chain = o.lightning;
      }
      this._aff = 1;
      amount = this.damage(src || null, a, amount, spell);
      if (a.champion && a.lair) amount *= this.lairMul(a);   // v1.47: what its lair does for it, or against it
      if (a.kind === 'boss' && a.lair && (a.lair.hall || a.lair.chamber)) { const hm = a.lair.hall ? this.hallMul(a) : this.chamberMul(a); if (!hm) { if (this.time - (a.markAt ?? -9) > 0.8) { a.markAt = this.time; this.fx.push({ kind: 'num', x: a.x, y: a.y - a.h / 2 - 4, val: 0, t: 0, T: 0.8, color: [150, 150, 170] }); } return; } amount *= hm; }   // v1.39: the lamps shield him
      // an aimed shot that lands on a creature's weak spot does half as much again
      const at = this._at; this._at = null; this._spot = false;
      if (at && at.a === a && src && src.kind === 'player' && a.kind !== 'player' && a.kind !== 'dummy' && amount > 0 && this.onWeakSpot(a, at.x, at.y, at.dx, at.dy)) { amount *= KData.weakSpot.mul; this._spot = true; this.sfx('spot', a.x, a.y, 0.8); }
      // a golem's spell on a creature: was it weak to it, did it resist, or is it immune?
      const aff = spell && src && src.kind === 'player' && a.kind !== 'player' && a.kind !== 'dummy' ? this._aff : 1;
      const mark = aff <= 0.05 ? 'immune' : aff >= 1.2 ? 'weak' : aff <= 0.8 ? 'resist' : null;
      this._mark = mark;
      if (mark === 'immune') {
        if (this.time - (a.markAt ?? -9) > 0.8) { a.markAt = this.time; this.fx.push({ kind: 'num', x: a.x, y: a.y - a.h - 2, val: 0, t: 0, T: 0.8, color: [150, 150, 170] }); }
        return;
      }
      if (spell && src && src.kind === 'player' && src.rank && a.kind !== 'player' && a.kind !== 'dummy' && a.kind !== 'part' && kind !== 'chain' && kind !== 'burn') { const kn = { x: kx || 0, y: ky || 0 }; amount = this.masteryHit(a, src, spell, amount, kn, raw); kx = kn.x; ky = kn.y; }   // v1.48: mastery (v1.52, review: after the shield and immune returns)
      if (a.kind === 'player') { if (a.bulwarkT > 0) amount *= 0.85; if (a.hideT > 0) amount *= 0.8;   /* v1.48: Bulwark, Stonehide */ if (a.skinT > 0) amount *= 1 - KData.specials.stoneskin.reduce; if (a.guardT > 0) amount *= 1 - (a.guard || 0); if (a.titanT > 0) { amount *= 1 - KData.specials.titan.reduce; kx = (kx || 0) * 0.2; ky = (ky || 0) * 0.2; } }
      if (src && src.titanT > 0 && a !== src) amount *= KData.specials.titan.damage;
      this.showDamage(a, amount, kind, src);
      if (spell && src && src.kind === 'player' && a.kind !== 'player' && a.kind !== 'dummy' && a.kind !== 'part' && amount > 0) { const q = KRecipe.parse(spell).q, m = (a.elDmg = a.elDmg || {})[src.id] = a.elDmg[src.id] || {}; for (const el of q) m[el] = (m[el] || 0) + amount / q.length; }   // v1.48: which elements hurt it, for mastery
      if (chain) {
        // lightning jumps on to one more enemy per copy, for a share of the damage (held spells: in pulses)
        a._chainAcc = (a._chainAcc || 0) + raw;
        if (this.time - (a._chainAt || -9) > 0.3) {
          const share = a._chainAcc * KData.recipe.chainShare; a._chainAcc = 0; a._chainAt = this.time;
          const near = this.actors.filter(o => o !== a && o !== src && !o.dead && o.kind !== 'player' && Math.hypot(o.x - a.x, o.y - a.y) < KData.recipe.chainRange)
            .sort((u, v) => Math.hypot(u.x - a.x, u.y - a.y) - Math.hypot(v.x - a.x, v.y - a.y)).slice(0, chain);
          for (const o of near) {
            this.fx.push({ kind: 'bolt', pts: this.jagged(a.x, a.y - a.h / 2, o.x, o.y - o.h / 2), t: 0, T: 0.14, color: [255, 246, 170] });
            this.hurt(o, share, 0, -20, 'chain', src, 'lightning');
          }
          if (near.length) this.sfx('shock', a.x, a.y, 0.4);
        }
      }
      if (spell && spell.includes('water')) { if (a.burnT > 0) { a.burnT = 0; this.burst(a.x, a.y - a.h / 2, 6, [[204, 206, 230]], 50); } a.wetT = Math.max(a.wetT || 0, KData.statuses.wet.time); }   // (v1.52, review: Soak's longer time stays)
      a.hp -= amount; a.lastHurt = this.time;
      a.vx += kx || 0; a.vy += ky || 0;
      if (amount >= 4) {
        a.flash = 0.1;
        const col = a.kind === 'player' ? [[240, 228, 206], [198, 178, 160]] : a.kind === 'crawler' ? [[78, 72, 94], [112, 104, 128]] : [[150, 140, 165], [200, 194, 214]];
        this.burst(a.x, a.y - a.h / 2, Math.min(14, 2 + amount / 5), col, 80);
      }
      if (a.kind !== 'player' && a.kind !== 'dummy' && src && src.kind === 'player') { a.lastSeen = this.time; a.knownX = src.x; }
      if (a.kind === 'crawler' && amount >= KData.enemies.crawler.staggerAt && a.hp > 0) { a.state = 'stagger'; a.t = 0; }
      if (a.kind === 'moth' && amount >= 10 && a.hp > 0 && a.state === 'windup') { a.state = 'recover'; a.t = 0; }
      if (a.kind === 'warden' && amount >= 40 && a.hp > 0 && a.state === 'windup') { a.state = 'recover'; a.t = 0; }
      if (a.hp <= 0 && a.kind === 'player' && a.phoenixT > 0) {
        // Phoenix: the blow that would break you restores you instead, once
        const S = KData.specials.phoenix;
        a.phoenixT = 0; a.hp = a.maxHp * 0.5; a.safeT = 1.5; a.burnT = 0;
        this.hitRadius(a.x, a.y - 8, S.radius, S.power, 320, a, a, 'fire+fire');
        this.fx.push({ kind: 'ring', x: a.x, y: a.y - 8, r0: 4, r1: S.radius, t: 0, T: 0.4, color: [255, 190, 90] });
        this.fx.push({ kind: 'flash', x: a.x, y: a.y - 8, r: 80, t: 0, T: 0.5, color: [255, 170, 70] });
        this.burst(a.x, a.y - 8, 40, [[255, 220, 140], [255, 150, 60]], 180);
        this.sfx('bigboom', a.x, a.y, 1); this.shake = Math.max(this.shake, 5);
        this.events.push({ p: a.id, type: 'toast', kind: 'big', text: 'The Phoenix flame restores you' });
      }
      if (a.hp <= 0) this.kill(a);
    }

    // Damage numbers, hit sounds and the hit-stop. Damage over time adds up
    // and shows every 4 points or so.
    showDamage(a, amount, kind, src) {
      if (amount <= 0) return;
      const dot = kind === 'fire' || kind === 'magma' || kind === 'shock' || kind === 'burn' || kind === 'scald' || kind === 'drill';
      let show = amount;
      if (dot) { a.dotAcc = (a.dotAcc || 0) + amount; if (a.dotAcc < 4) return; show = a.dotAcc; a.dotAcc = 0; }
      const mark = this._mark, spot = this._spot;
      const color = a.kind === 'player' ? [255, 110, 100] : spot ? [255, 236, 150] : mark === 'weak' ? [140, 255, 150] : mark === 'resist' ? [150, 150, 170] : a.elite || a.kind === 'boss' ? [255, 211, 122] : [240, 236, 228];
      const n = this.bossNearest && a.kind === 'boss' ? this.bossNearest(a, a.x, a.y) : { x: a.x, y: a.y - a.h };
      this.fx.push({ kind: 'num', x: n.x + (this.rand() - 0.5) * 6, y: (a.kind === 'boss' ? n.y - 8 : a.y - a.h - 2), val: Math.max(1, Math.round(show)), t: 0, T: 0.8, color });
      if (dot) return;
      const now = this.time;
      if (now - (a.sndAt || -1) > 0.06) { a.sndAt = now; this.sfx(a.kind === 'player' ? 'hurt' : 'hit', a.x, a.y - a.h / 2, Math.min(1, 0.4 + amount / 40)); }
      if (a.kind === 'player' && amount >= 15) this.hitStop = Math.max(this.hitStop, 0.06);
      else if (src && src.kind === 'player' && amount >= 30) this.hitStop = Math.max(this.hitStop, 0.045);
    }

    kill(a) {
      if (a.kind === 'boss') return this.bossDefeated(a);
      if (a.kind === 'part') { a.dead = true; a.hp = 0; if (a.lamp) { a.falling = true; a.lit = false; a.vy = 0; } this.sfx('crumble', a.x, a.y - a.h / 2, 0.7); return; }   // v1.39: a lamp's chain breaks (it falls), or a root string is cut
      if (a.court) { a.dead = true; a.hp = 0; this.sfx('crumble', a.x, a.y - a.h / 2, 0.8); this.burst(a.x, a.y - a.h / 2, 24, [[78, 72, 94], [112, 104, 128], [90, 70, 130]], 120); return; }   // v1.40 (review): the King's court is part of his fight: no experience, runestones or kill count (it could be farmed)
      if (a.kind === 'bladder') this.bladderBurst(a);   // popped or burst, it splashes acid
      if (a.kind === 'tinder') {                         // it goes up in flame
        const w = this.world, cx = Math.round(a.x), cy = Math.round(a.y - 3), E = KData.enemies.tinder;
        for (let k = 0; k < 30; k++) { const an = this.rand() * Math.PI * 2, r = this.rand() * 8, x = Math.round(cx + Math.cos(an) * r), y = Math.round(cy + Math.sin(an) * r); if (w.get(x, y) === M.EMPTY) w.set(x, y, M.FIRE); }
        for (const q of this.players) { if (q.dead) continue; const d = Math.hypot(q.x - cx, (q.y - q.h / 2) - cy); if (d < 16) this.hurt(q, E.burst * (1 - d / 32), Math.sign(q.x - cx || 1) * 100, -50, 'fire', a, null); }
        this.burst(cx, cy, 14, [[255, 200, 120], [255, 130, 50]], 110);
      }
      this.sfx('crumble', a.x, a.y - a.h / 2, a.kind === 'player' ? 1.2 : 0.8);
      a.dead = true; a.hp = 0;
      if (a.kind === 'hollow') a.gone = true;   // (v1.51: the other golem does not come back)
      if (a.kind !== 'player' && a.kind !== 'dummy') a.backT = Math.round(KData.cave.returnAfter * (1 + (this.rand() - 0.5) * 2 * KData.cave.returnJitter));   // 6 to 10 minutes
      if (a.champion && !(a.lastHitBy && !a.lastHitBy.dead)) {   // v1.52 (review): its lair's slab, drop or charged water killed it: the nearest golem takes the credit
        let q = null, best = 1e9; for (const o of this.players) { if (o.dead) continue; const d = Math.hypot(o.x - a.x, o.y - a.y); if (d < best) { best = d; q = o; } }
        if (q) { a.lastHitBy = q; a.lastHitAt = this.time; }
      }
      // experience to whoever hit it last (hazards a player caused count for 8 s)
      if (a.kind !== 'player' && a.kind !== 'dummy' && a.lastHitBy && this.time - a.lastHitAt < 8 && !a.lastHitBy.dead)
        this.shareXp(a, a.lastHitBy, Math.max(1, Math.round(KData.progression.killXp(a.level || 1, a.kind, a.elite) * (a.champion ? KData.champions.xp : 1) * KData.progression.underLevel(a.lastHitBy.level - (a.level || 1)))), 'kill');
      if (a.kind !== 'player' && a.kind !== 'dummy' && a.elDmg) {   // v1.48: mastery, from what each golem's elements did to it
        for (const p of this.players) { const m = a.elDmg[p.id]; if (!m || p.dead) continue; let tot = 0; for (const el in m) tot += m[el]; if (!(tot > 0)) continue;
          const xp = KData.progression.killXp(a.level || 1, a.kind, a.elite) * (a.champion ? KData.champions.xp : 1) * KData.progression.underLevel(p.level - (a.level || 1));
          for (const el in m) this.gainMastery(p, el, xp * m[el] / tot); }
        a.elDmg = null;
      }
      if (a.kind !== 'player' && a.burnT > 0 && a.burnBy && a.burnBy.kind === 'player') {
        const by = a.burnBy;
        if (this.has(by, 'm:wildfire')) { let o = null, d = 60; for (const e of this.enemies) if (e !== a && !e.dead && !e.asleep) { const dd = Math.hypot(e.x - a.x, e.y - a.y); if (dd < d) { d = dd; o = e; } } if (o) { o.burnT = Math.max(o.burnT || 0, 3); o.burnBy = by; } }
        if (this.has(by, 'm:pyre')) { const w = this.world; for (let k = 0; k < 40; k++) { const an = k / 40 * Math.PI * 2, x = Math.round(a.x + Math.cos(an) * (6 + (k % 3) * 3)), y = Math.round(a.y - a.h / 2 + Math.sin(an) * (6 + (k % 3) * 3)); if (w.get(x, y) === M.EMPTY) w.set(x, y, M.FIRE); } this.sfx('fireball', a.x, a.y, 0.8); }
      }
      if (a.kind === 'hollow' && !this.defeated.has('golem:hollow')) {   // v1.51: the other golem: its look, and a Legendary runestone
        this.defeated.add('golem:hollow'); const q = a.lastHitBy || this.players[0], RU = KData.runes, r = this.makeRune(a.level + 1, { tier: 3 });
        if (q.inventory.length < RU.bag) { r.fresh = 1; q.inventory.push(r); } else this.dropRune(a.x, a.y - a.h / 2, r);
        this.events.push({ type: 'toast', kind: 'big', text: `The hollow golem falls still · ${RU.types[r.type].name} (Legendary) · its look is yours` }); this.events.push({ type: 'hollow' }); this.events.push({ type: 'save' });
      }
      if (a.champion) this.defeat('champ:' + a.kind);   // v1.01: however it fell
      if (a.champion) {
        // a champion falls for good: a Legendary runestone, a tome and shards
        const q = a.lastHitBy || this.players.find(o => !o.dead) || this.players[0], RU = KData.runes, r = this.makeRune(a.level + 1, { tier: 3 });
        q.shards = (q.shards || 0) + KData.champions.shards * a.level;
        if (q.inventory.length < RU.bag) { r.fresh = 1; q.inventory.push(r); } else this.dropRune(a.x, a.y - a.h / 2, r);
        this.events.push({ type: 'toast', kind: 'big', text: `${a.champion} has fallen · ${RU.types[r.type].name} (Legendary) · ${KData.champions.shards * a.level} shards` });
        this.events.push({ type: 'toast', kind: 'stone', text: `You are greater for it: +${KData.treasure.boons.champion.hp} maximum health and mana while you are in ${this.world.deep ? 'this band' : 'this cave'}` });
        { const placed = this.spellAt && this.spellAt.get('champ:' + a.kind); if (placed) { for (const o of this.players) if (!o.known.includes(placed)) this.tome(o, placed); /* (v1.52, review: every golem) */ } else if (!this.world.deep) this.tome(q, null, Math.min(4, KData.treasure.tierFor(a.level) + 1), true); }   // (v1.49: its placed spell)
        this.sfx('level', a.x, a.y, 1.2); this.shake = Math.max(this.shake, 5);
        this.events.push({ type: 'save' });
      }
      if (a.kind === 'player') { this.deaths++; this.events.push({ p: a.id, type: 'died' }); } else if (a.kind !== 'dummy') this.kills++;
      if (a.champion) { const n = this.sealsLeft(a.band), L = this.world.deep ? this.world.lairs[a.band] : this.world.lair; this.events.push({ type: 'toast', kind: 'big', text: n ? `A seal breaks. ${n === 1 ? 'One remains' : n + ' remain'}.` : `The last seal breaks. ${L ? KData.bosses[L.boss].name : 'The last one'} can be woken.` }); }
      if (a.kind === 'player') ;
      else if (a.kind !== 'dummy' && a.lastHitBy && (a.elite || a.boss || this.rand() < KData.runes.dropChance)) {
        const n = a.boss ? 2 : 1;
        for (let k = 0; k < n; k++) this.dropRune(a.x, a.y - a.h / 2, this.makeRune(a.level || 1, a.boss ? { tier: Math.min(3, 2 + k) } : a.elite ? { tier: Math.max(1, KData.runes.tierFor(a.level, this.rand())) } : {}));
      }
      a.respawnT = a.kind === 'player' ? PD.respawn : KData.enemies[a.kind] ? KData.enemies[a.kind].respawn : DD.respawn;
      const col = a.kind === 'player' ? [[240, 228, 206], [198, 178, 160], [44, 28, 36]] : a.kind === 'dummy' ? [[150, 140, 165], [200, 194, 214], [74, 58, 48]] : [[78, 72, 94], [112, 104, 128], [255, 70, 160]];
      if (a.kind === 'crawler' || a.kind === 'warden' || a.kind === 'delver') {
        // it crumbles into loose earth
        const w = this.world;
        for (let k = 0; k < 14; k++) {
          const x = Math.round(a.x + (this.rand() - 0.5) * 8), y = Math.round(a.y - 1 - this.rand() * 5);
          if (w.get(x, y) === M.EMPTY) w.set(x, y, M.EARTH);
        }
      }
      this.burst(a.x, a.y - a.h / 2, 40, col, 140);
      if (a.kind === 'player') { this.endAllChannels(a); a.slam = null; a.dashT = 0; this.shake = Math.max(this.shake, 3); }
    }

    // ---------- enemies ----------
    // Shared by every kind: sleeping when far away, coming back after death,
    // noticing players. Then each kind's own behaviour.
    enemyTick(e) {
      const E = KData.enemies[e.kind];
      e.flash = Math.max(0, e.flash - DT);
      if (e.wetT > 0) e.wetT -= DT;
      if ((e.anchored || e.noclip || e.ghost) && e.burnT > 0) e.burnT -= DT;   // v1.01: these skip physics, where burning is counted down
      e.asleep = !e.dead && !this.players.some(q => Math.abs(q.x - e.x) < E.awake && Math.abs(q.y - e.y) < E.awake * 0.7);
      if (e.asleep) return;
      if (e.stunT > 0) { e.stunT -= DT; e.vx *= Math.exp(-25 * DT); if (e.flying) e.vy *= Math.exp(-25 * DT); if (this.rand() < 0.2) this.burst(e.x, e.y - e.h, 1, [[255, 246, 170], [200, 220, 255]], 30); return; }   // v1.48: stunned (Spark, Quake, Frost)
      if (e.dead) return;   // the dead stay dead until their time is up (returnTick)
      // just risen at a Lodestone, or just left one: nothing hunts you for a few seconds unless you hurt it
      if (this.time - (e.lastHurt ?? -9) > 2 && this.players.every(q => q.dead || q.calmT > 0)) { e.lastSeen = -9; if (!e.flying) e.vx *= 0.9; return; }
      const g0 = e.grounded;   // on the ground before it chose this step's move (hazardGuard)
      if (e.kind === 'crawler') { this.crawlerTick(e); this.packAlarm(e); this.dodgeTick(e, KData.enemies.crawler, g0); return this.hazardGuard(e, g0); }
      e.t = (e.t || 0) + DT;
      const w = this.world;
      let p = null, best = 1e9;
      for (const q of this.players) if (!q.dead) { const dd = Math.hypot(q.x - e.x, q.y - e.y); if (dd < best) { best = dd; p = q; } }
      let see = false;
      if (p) {
        // look from the eyes (a spitter's mouth sticks out of its wall)
        const ex = e.x + (e.kind === 'spitter' ? e.face * 7 : 0), ey = e.y - (e.kind === 'spitter' ? 7 : e.h / 2);
        const dx = p.x - ex, dy = (p.y - p.h / 2) - ey, dist = Math.hypot(dx, dy);
        if (dist < E.sight + (e.kind === 'spitter' ? 60 : 0)) see = !w.ray(ex, ey, dx / dist, dy / dist, dist).hit;
        // delvers feel footsteps through the ground
        if (see || dist < E.sense || (e.kind === 'delver' && dist < 150)) { e.lastSeen = this.time; e.knownX = p.x; }
      }
      const aware = p && this.time - (e.lastSeen ?? -9) < E.forget;
      const set = s => { e.state = s; e.t = 0; };
      if (!e.state || e.state === 'patrol') e.state = aware ? 'chase' : 'idle';
      if (e.slowT > 0) e.slowT -= DT;
      const slow = (e.inMud || e.slowT > 0) ? 0.35 : 1;
      if (e.champion && e.lair) this.lairTick(e, p);
      if (e.champion && this.championTick(e, p, aware, set, w)) return this.hazardGuard(e, g0);
      this['tick_' + e.kind](e, E, p, aware, see, set, slow, w);
      if (see) this.packAlarm(e, p);
      this.dodgeTick(e, E, g0);
      this.hazardGuard(e, g0);
    }
    // v0.80: a creature that sees a golem tells those near it (within 140 across, 90 up or down), so a fight starts
    // as a group, not one at a time. At most every 1.5 s each.
    packAlarm(e, p) {
      if (!p) { p = this.players.find(q => !q.dead && this.time - (e.lastSeen ?? -9) < 0.1); if (!p) return; }
      if (this.time - (e.alarmAt ?? -9) < 1.5) return;
      e.alarmAt = this.time;
      for (const o of this.enemies) if (o !== e && !o.dead && !o.asleep && !o.champion && Math.abs(o.x - e.x) < 140 && Math.abs(o.y - e.y) < 90 && this.time - (o.lastSeen ?? -9) > 1) { o.lastSeen = this.time; o.knownX = p.x; }
    }
    // v0.80: creatures that can (crawlers, mirehoppers, slingers, tinder beetles, rime crawlers) sometimes jump clear of
    // a golem's spell flying straight at them: about one time in three, at most every 1.6 s, only from the ground.
    dodgeTick(e, E, g0) {
      if (!E.dodge || !g0 || e.dead || this.time - (e.dodgeAt ?? -9) < 1.6 || (e.state !== 'chase' && e.state !== 'idle' && e.state !== 'patrol')) return;
      const cx = e.x, cy = e.y - e.h / 2;
      for (const pr of this.projectiles) {
        if (!pr.owner || pr.owner.kind !== 'player') continue;
        const dx = cx - pr.x, dy = cy - pr.y, d = Math.hypot(dx, dy), v = Math.hypot(pr.vx, pr.vy) || 1;
        if (d > 64 || dx * pr.vx + dy * pr.vy <= 0) continue;                 // far, or flying away
        const off = (dx * pr.vy - dy * pr.vx) / v;                            // how far off its line the creature stands
        if (Math.abs(off) > 12 || this.rand() > 0.035) continue;
        e.vy = -150; e.vx = (Math.sign(dx) || 1) * 60; e.grounded = false; e.dodgeAt = this.time;   // a hop up and away from it
        return;
      }
    }

    // ---------- v0.80: the new creatures ----------
    // Tinder beetle: scrapes up sparks (the warning), then charges, leaving fire behind it; bursts into flame when it dies.
    tick_tinder(e, E, p, aware, see, set, slow, w) {
      e.fireT = (e.fireT ?? 1) - DT * slow;
      switch (e.state) {
        case 'idle': if (e.grounded) e.vx *= Math.exp(-10 * DT); if (aware) set('chase'); break;
        case 'chase':
          if (!aware || !p) { set('idle'); break; }
          e.dir = Math.sign((see ? p.x : e.knownX ?? p.x) - e.x) || 1;
          if (e.grounded) {
            e.vx += (e.dir * E.walk * slow - e.vx) * Math.min(1, 5 * DT);
            const fx = Math.round(e.x + e.dir * (e.w / 2 + 1));
            if (SOLID[w.get(fx, Math.round(e.y - 3))] && this.time - (e.jumpedAt || -9) > 0.5) { e.vy = -160; e.jumpedAt = this.time; }
          }
          if (see && e.grounded && e.fireT <= 0 && Math.abs(p.y - e.y) < 20 && Math.abs(p.x - e.x) < E.see) { set('windup'); this.sfx('warnSpitter', e.x, e.y, 0.7); }
          break;
        case 'windup':
          e.vx *= Math.exp(-12 * DT);
          if (this.rand() < 0.5) this.burst(e.x - e.dir * 4, e.y - 2, 1, [[255, 210, 120], [255, 140, 50]], 60);
          if (e.t > E.scrape / Math.sqrt(slow)) { e.hit = false; set('lunge'); }
          break;
        case 'lunge': {
          this.contactHit(e, E);
          if (e.grounded) e.vx = e.dir * E.run * slow;
          const bx = Math.round(e.x - e.dir * (e.w / 2 + 1)), by = Math.round(e.y - 1);
          if (w.get(bx, by) === M.EMPTY && this.rand() < 0.6) w.set(bx, by, M.FIRE);
          if (e.t > E.chargeTime || (e.t > 0.25 && Math.abs(e.vx) < 10)) { e.fireT = E.every; set('chase'); }
          break;
        }
        default: set('idle');
      }
      e.facing = e.dir || 1;
    }
    // Rime crawler: keeps its distance, rears up (the warning), and spits frost on an arc.
    tick_rime(e, E, p, aware, see, set, slow, w) {
      e.fireT = (e.fireT ?? 1.2) - DT * slow;
      switch (e.state) {
        case 'idle': if (e.grounded) e.vx *= Math.exp(-10 * DT); if (aware) set('chase'); break;
        case 'chase': {
          if (!aware || !p) { set('idle'); break; }
          const dx = p.x - e.x, d = Math.abs(dx); e.dir = Math.sign(dx) || 1;
          const want = d < E.near ? -e.dir : d > E.far ? e.dir : 0;
          if (e.grounded) {
            e.vx += (want * E.walk * slow - e.vx) * Math.min(1, 6 * DT);
            const fx = Math.round(e.x + (want || e.dir) * (e.w / 2 + 1));
            if (want && SOLID[w.get(fx, Math.round(e.y - 3))] && this.time - (e.jumpedAt || -9) > 0.6) { e.vy = -160; e.jumpedAt = this.time; }
          }
          if (see && e.fireT <= 0 && Math.hypot(dx, p.y - e.y) < E.range) { set('windup'); this.sfx('warnSpitter', e.x, e.y, 0.6); }
          break;
        }
        case 'windup':
          e.vx *= Math.exp(-12 * DT);
          if (e.t > E.windup / Math.sqrt(slow)) {
            if (p) {
              const mx = e.x + e.dir * 6, my = e.y - e.h + 1, v = this.lobAt(mx, my, p.x, p.y - 6, E.speed, 380, p);
              this.projectiles.push({ kind: 'blob', sp: { power: E.power, count: 7, mat: 'ICE', chill: E.chill, freeze: E.freeze }, key: 'water+water', owner: e, x: mx, y: my, vx: v.vx, vy: v.vy, g: 380, age: 0 });
              this.sfx('splash', mx, my, 0.6);
            }
            e.fireT = E.every; set('chase');
          }
          break;
        default: set('idle');
      }
      e.facing = e.dir || 1;
    }
    // Blight bladder: drifts towards you, swells (the warning) when close, and bursts into acid; popping it bursts it too.
    tick_bladder(e, E, p, aware, see, set, slow, w) {
      const steer = (tx, ty, speed, rate) => { const dx = tx - e.x, dy = ty - e.y, d = Math.hypot(dx, dy) || 1; e.vx += (dx / d * speed - e.vx) * Math.min(1, rate * DT); e.vy += (dy / d * speed - e.vy) * Math.min(1, rate * DT); };
      switch (e.state) {
        case 'chase':
          if (!aware || !p) { set('idle'); break; }
          steer(p.x, p.y - p.h / 2 - 4, E.fly * slow, 1.5);
          if (Math.hypot(p.x - e.x, (p.y - p.h / 2) - (e.y - e.h / 2)) < E.trigger) { set('windup'); this.sfx('warnSpitter', e.x, e.y, 0.8); }
          break;
        case 'windup':
          e.vx *= Math.exp(-6 * DT); e.vy *= Math.exp(-6 * DT);
          if (e.t > E.swell) { e.lastHitBy = null; this.kill(e); }
          break;
        default:
          steer(e.home.x + Math.sin(this.time * 0.5 + e.id) * 18, e.home.y + Math.cos(this.time * 0.7 + e.id) * 8, E.fly * 0.4, 2);
          if (aware) set('chase');
      }
      e.facing = p ? (Math.sign(p.x - e.x) || 1) : 1;
    }
    // a bladder bursting: acid splashed round it, and whoever is close is burnt
    bladderBurst(e) {
      const E = KData.enemies.bladder, w = this.world, cx = Math.round(e.x), cy = Math.round(e.y - e.h / 2);
      for (let k = 0; k < E.acid; k++) { const an = this.rand() * Math.PI * 2, r = 2 + this.rand() * 9, x = Math.round(cx + Math.cos(an) * r), y = Math.round(cy + Math.sin(an) * r); if (w.get(x, y) === M.EMPTY) w.set(x, y, M.ACID); }
      for (const q of this.players) { if (q.dead) continue; const d = Math.hypot(q.x - cx, (q.y - q.h / 2) - cy); if (d < 32) this.hurt(q, E.power * (1 - d / 32 * 0.5), Math.sign(q.x - cx || 1) * 120, -60, "acid", e, null); }   // it bursts 26 away: the splash reaches past that
      this.burst(cx, cy, 18, [[170, 244, 80], [214, 255, 150]], 120); this.sfx('splash', cx, cy, 1);
    }
    // v0.73: creatures on foot keep out of what hurts them. With fire, embers, magma or acid just ahead of
    // their feet they stop at the edge (one on patrol turns round); standing in it, they step out towards
    // the cleaner side. Fire-proof creatures ignore fire. For 0.4 s after a hit it is off, so a creature can
    // still be knocked into a hazard on purpose.
    hazardGuard(e, g0) {
      if (e.dead || e.flying || e.noclip || e.anchored || !g0 || this.time - (e.lastHurt ?? -9) < 0.4) return;   // already in the air: a leap over it is its own choice
      const w = this.world, hot = this.affinity(e, 'fire') > 0;
      const bad = m => m === M.ACID || (hot && (m === M.FIRE || m === M.EMBER || m === M.MAGMA));
      const y0 = Math.round(e.y) - 3, y1 = Math.round(e.y) + 2;
      const look = (x0, x1) => { let n = 0; for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) if (bad(w.get(x, y))) n++; return n; };
      const xl = Math.floor(e.x - e.w / 2), xr = Math.ceil(e.x + e.w / 2);
      const under = look(xl, xr);
      if (under) {
        const left = look(xl - 8, xl - 1), right = look(xr + 1, xr + 8);
        const dir = left < right ? -1 : left > right ? 1 : (e.facing || 1);
        e.vx = dir * Math.max(Math.abs(e.vx), 45);
        return;
      }
      // hazard ahead: no step and no jump that way (embers are solid, so they read as a step to climb)
      const stop = () => { e.vx = 0; if (e.vy < 0) { e.vy = 0; e.grounded = true; } };
      if (e.vx > 0 && look(xr + 1, xr + 6)) { stop(); if (e.dir > 0) e.dir = -1; }
      else if (e.vx < 0 && look(xl - 6, xl - 1)) { stop(); if (e.dir < 0) e.dir = 1; }
    }

    // ---------- the second cave's creatures ----------
    // a shard an enemy fires in a straight line
    shard(e, x, y, an, speed, power, reach) {
      this.projectiles.push({ kind: 'spear', sp: { power, knock: 110, range: reach, vis: 0.7 }, key: 'earth+earth', owner: e, x, y, vx: Math.cos(an) * speed, vy: Math.sin(an) * speed, g: 0, age: 0, bore: 0, travelled: 0 });
    }
    // Shade: fades, steps out of the air behind you (a shimmer shows where), then slashes.
    tick_shade(e, E, p, aware, see, set, slow, w) {
      e.blinkT = (e.blinkT ?? 1.5) - DT * slow;
      switch (e.state) {
        case 'idle': if (e.grounded) e.vx *= Math.exp(-10 * DT); if (aware) set('chase'); break;
        case 'chase': {
          if (!aware || !p) { set('idle'); break; }
          e.dir = Math.sign(p.x - e.x) || 1;
          if (e.grounded) e.vx += (e.dir * E.walk * slow - e.vx) * Math.min(1, 6 * DT);
          const d = Math.hypot(p.x - e.x, p.y - e.y);
          if (d < 16 && e.t > 0.3) { set('windup'); break; }
          if (see && e.blinkT <= 0 && d < 190 && d > 30) {
            const sp = w.standSpot(p.x - (p.facing || 1) * E.behind, p.y - 4, e.h + 2) || w.standSpot(p.x + (p.facing || 1) * E.behind, p.y - 4, e.h + 2);
            e.blinkT = E.blinkEvery * (e.champion ? 0.6 : 1);
            if (sp) { e.to = sp; set('fade'); this.sfx('whoosh', e.x, e.y, 0.6); }
          }
          break;
        }
        case 'fade':
          e.vx *= Math.exp(-10 * DT);
          if (this.rand() < 0.5) this.burst(e.to.x, e.to.y - 6, 1, [[190, 150, 255], [120, 90, 200]], 40);
          if (e.t > E.fade) { e.x = e.to.x; e.y = e.to.y; e.vx = e.vy = 0; set('windup'); }
          break;
        case 'windup':
          e.vx *= Math.exp(-10 * DT);
          if (p) e.dir = Math.sign(p.x - e.x) || e.dir;
          if (e.t > 0.3 / Math.sqrt(slow)) { e.hit = false; e.vx = e.dir * 150; set('lunge'); }
          break;
        case 'lunge': this.contactHit(e, E); if (e.t > 0.22) set('recover'); break;
        case 'recover': e.vx *= Math.exp(-8 * DT); if (e.t > 0.5) set('chase'); break;
        default: set('idle');
      }
      e.facing = e.dir || 1;
    }
    // Glass urchin: rolls towards you, swells (the warning), and throws spines all round.
    tick_urchin(e, E, p, aware, see, set, slow, w) {
      e.fireT = (e.fireT ?? 1) - DT * slow;
      switch (e.state) {
        case 'idle': if (e.grounded) e.vx *= Math.exp(-10 * DT); if (aware) set('chase'); break;
        case 'chase':
          if (!aware || !p) { set('idle'); break; }
          e.dir = Math.sign(p.x - e.x) || 1;
          if (e.grounded) e.vx += (e.dir * E.roll * slow - e.vx) * Math.min(1, 4 * DT);
          if (see && e.fireT <= 0 && Math.hypot(p.x - e.x, p.y - e.y) < E.trigger * (e.champion ? 1.6 : 1)) { set('windup'); this.sfx('warnSpitter', e.x, e.y, 0.8); }
          break;
        case 'windup':
          e.vx *= Math.exp(-10 * DT);
          if (e.t > E.swell / Math.sqrt(slow)) {
            const n = E.spikes + (e.champion ? 4 : 0), turn = (e.volley = (e.volley || 0) + 1) * 0.2;
            for (let k = 0; k < n; k++) { const a = turn + k * Math.PI * 2 / n; this.shard(e, e.x + Math.cos(a) * (e.w / 2 + 1), e.y - e.h / 2 + Math.sin(a) * (e.h / 2 + 1), a, E.speed, E.power, E.reach * (e.champion ? 1.3 : 1)); }
            this.sfx('spear', e.x, e.y, 0.8);
            e.fireT = E.every * (e.champion ? 0.8 : 1); set('chase');
          }
          break;
        default: set('idle');
      }
      e.facing = e.dir || 1;
    }
    // Ash wraith: drifts straight through rock at you and burns on touch.
    tick_wraith(e, E, p, aware, see, set, slow, w) {
      const steer = (tx, ty, speed) => { const dx = tx - e.x, dy = ty - e.y, d = Math.hypot(dx, dy) || 1; e.vx += (dx / d * speed - e.vx) * Math.min(1, 2 * DT); e.vy += (dy / d * speed - e.vy) * Math.min(1, 2 * DT); };
      e.touchT = Math.max(0, (e.touchT || 0) - DT);
      if (!aware || !p) { e.state = 'idle'; steer(e.home.x + Math.sin(this.time * 0.5 + e.id) * 20, e.home.y + Math.cos(this.time * 0.7 + e.id) * 10, E.fly * 0.5); e.facing = e.vx < 0 ? -1 : 1; return; }
      e.state = 'chase';
      steer(p.x, p.y - p.h / 2 + e.h / 2, E.fly * slow * (e.champion ? 1.8 : 1));
      if (e.touchT <= 0) for (const q of this.players) {
        if (q.dead || Math.abs(q.x - e.x) > (q.w + e.w) / 2 || Math.abs((q.y - q.h / 2) - (e.y - e.h / 2)) > (q.h + e.h) / 2) continue;
        this.hurt(q, E.power, Math.sign(q.x - e.x || 1) * E.knock, -60, 'burn', e, 'fire+fire'); e.touchT = E.touchCd;
        e.vx = -Math.sign(q.x - e.x || 1) * 60; e.vy = -30;
      }
      e.facing = p.x < e.x ? -1 : 1;
    }
    // Geode: set in a wall; it glows (the warning), then fires a fan of three shards.
    tick_geode(e, E, p, aware, see, set, slow, w) {
      e.fireT -= DT * slow;
      const mx = e.x + e.face * 6, my = e.y - 6;
      if (!p || !see) { e.charging = false; return; }
      if (!e.charging && e.fireT <= 0 && Math.hypot(p.x - mx, p.y - my) < E.range) { e.charging = true; e.t = 0; e.aimA = Math.atan2(p.y - p.h / 2 - my, p.x - mx); this.sfx('warnSpitter', e.x, e.y, 0.7); }
      if (e.charging && e.t > E.glow) {
        for (const k of [-1, 0, 1]) this.shard(e, mx, my, e.aimA + k * E.spread, E.speed, E.power, E.range);
        this.sfx('spear', mx, my, 0.7); e.charging = false; e.fireT = E.every;
      }
    }

    // ---------- the third cave's creatures ----------
    // Rootboar: paws the ground (the warning), then charges flat out until it hits something; a wall dazes it.
    tick_boar(e, E, p, aware, see, set, slow, w) {
      e.fireT = (e.fireT ?? 1) - DT * slow;
      switch (e.state) {
        case 'idle': if (e.grounded) e.vx *= Math.exp(-10 * DT); if (aware) set('chase'); break;
        case 'chase':
          if (!aware || !p) { set('idle'); break; }
          e.dir = Math.sign(p.x - e.x) || 1;
          if (e.grounded) e.vx += (e.dir * E.walk * slow - e.vx) * Math.min(1, 5 * DT);
          if (see && e.grounded && e.fireT <= 0 && Math.abs(p.y - e.y) < 18 && Math.abs(p.x - e.x) < E.see) { set('windup'); this.sfx('warnWarden', e.x, e.y, 0.8); }
          break;
        case 'windup':
          e.vx *= Math.exp(-12 * DT);
          if (this.rand() < 0.3) this.burst(e.x - e.dir * 5, e.y, 1, [[184, 140, 128]], 50);
          if (e.t > E.paw / Math.sqrt(slow)) { e.hit = false; e.vx = e.dir * E.charge * slow; set('lunge'); }
          break;
        case 'lunge':
          this.contactHit(e, E);
          if (e.grounded) e.vx = e.dir * E.charge * slow;
          if (e.t > 0.12 && Math.abs(e.vx) < 60 || SOLID[w.get(Math.round(e.x + e.dir * (e.w / 2 + 2)), Math.round(e.y - 4))]) {
            // it has run into something: dirt gives way a little, and it is dazed either way
            w.explode(e.x + e.dir * (e.w / 2 + 2), e.y - 5, 5); this.shake = Math.max(this.shake, 2.5); this.sfx('earth', e.x, e.y, 0.7);
            e.vx = -e.dir * 40; e.vy = -70; e.fireT = E.every; set('recover');
          } else if (e.t > E.chargeTime) { e.fireT = E.every; set('chase'); }
          break;
        case 'recover': e.vx *= Math.exp(-6 * DT); if (e.t > E.daze) set('chase'); break;
        default: set('idle');
      }
      e.facing = e.dir || 1;
    }
    // Bloomwisp: keeps its distance and mends the most hurt creature near it. (The Gardener, its champion, also shoots.)
    tick_mender(e, E, p, aware, see, set, slow, w) {
      const steer = (tx, ty, speed) => { const dx = tx - e.x, dy = ty - e.y, d = Math.hypot(dx, dy) || 1; e.vx += (dx / d * speed - e.vx) * Math.min(1, 2.5 * DT); e.vy += (dy / d * speed - e.vy) * Math.min(1, 2.5 * DT); };
      let ally = null, worst = 0.999;
      for (const o of this.enemies) if (o !== e && !o.dead && !o.asleep && o.hp < o.maxHp && Math.hypot(o.x - e.x, o.y - e.y) < E.reach) { const f = o.hp / o.maxHp; if (f < worst) { worst = f; ally = o; } }
      if (ally) {
        ally.hp = Math.min(ally.maxHp, ally.hp + ally.maxHp * E.mend * DT * (ally.champion ? 0.25 : 1));
        if (((this.time * 7) | 0) !== (((this.time - DT) * 7) | 0)) this.fx.push({ kind: 'beam', x0: e.x, y0: e.y - e.h / 2, x1: ally.x, y1: ally.y - ally.h / 2, t: 0, T: 0.16, color: [130, 240, 150], wide: 0.7 });
      }
      e.state = aware && p ? 'chase' : 'idle';
      if (!aware || !p) { steer(e.home.x + Math.sin(this.time * 0.6 + e.id) * 22, e.home.y + Math.cos(this.time * 0.8 + e.id) * 10, E.fly * 0.5); return; }
      const dx = e.x - p.x, d = Math.hypot(dx, e.y - p.y) || 1;
      // away from you, towards whoever it is mending, and off the floor
      const tx = d < E.keep ? e.x + dx / d * 40 : ally ? ally.x : e.x, ty = Math.min(p.y - 44, ally ? ally.y - 30 : e.y);
      steer(tx, ty, E.fly * slow);
      if (e.champion && see) { e.fireT = (e.fireT ?? 1) - DT * slow; if (e.fireT <= 0) { e.fireT = E.shotEvery; this.shard(e, e.x, e.y - e.h / 2, Math.atan2(p.y - p.h / 2 - (e.y - e.h / 2), p.x - e.x), 170, E.shot, 240); this.sfx('spear', e.x, e.y, 0.5); } }
      e.facing = p.x < e.x ? -1 : 1;
    }
    // Lasher: throws out a vine (the warning: it rears) and drags you to its mouth.
    tick_lasher(e, E, p, aware, see, set, slow, w) {
      e.fireT = (e.fireT ?? 1) - DT * slow;
      const my = e.y - e.h * 0.7;
      switch (e.state) {
        case 'idle': if (e.grounded) e.vx *= Math.exp(-10 * DT); if (aware) set('chase'); break;
        case 'chase': {
          if (!aware || !p) { set('idle'); break; }
          e.dir = Math.sign(p.x - e.x) || 1;
          if (e.grounded) e.vx += (e.dir * E.walk * slow - e.vx) * Math.min(1, 5 * DT);
          if (see && e.fireT <= 0 && Math.hypot(p.x - e.x, p.y - e.y) < E.reach) { set('windup'); this.sfx('warnCrawler', e.x, e.y, 0.9); }
          break;
        }
        case 'windup': e.vx *= Math.exp(-12 * DT); if (e.t > E.wind / Math.sqrt(slow)) { e.target = p; set('pull'); this.sfx('whoosh', e.x, e.y, 0.7); } break;
        case 'pull': {
          const q = e.target; e.vx *= Math.exp(-12 * DT);
          if (!q || q.dead || !see || e.t > E.pullTime) { e.fireT = E.every; set('chase'); break; }
          const dx = e.x - q.x, dy = my - (q.y - q.h / 2), d = Math.hypot(dx, dy) || 1;
          q.vx += dx / d * E.pull * DT; if (!q.grounded) q.vy += dy / d * E.pull * 0.5 * DT;
          if (((e.t * 12) | 0) !== (((e.t - DT) * 12) | 0)) this.fx.push({ kind: 'beam', x0: e.x, y0: my, x1: q.x, y1: q.y - q.h / 2, t: 0, T: 0.1, color: [110, 200, 110], wide: 0.9 });
          if (d < 15) { this.hurt(q, E.power, -Math.sign(dx || 1) * E.knock, -90, 'bite', e, null); e.fireT = E.every; set('recover'); }
          break;
        }
        case 'recover': e.vx *= Math.exp(-8 * DT); if (e.t > 0.6) set('chase'); break;
        default: set('idle');
      }
      e.facing = e.dir || 1;
    }

    // ---------- the Heartroot (the third cave's last fight) ----------
    // It hangs over its lake, shut: shut, it takes under a third of any damage. It uses three attacks in
    // turn, each shown first: seeds lobbed to burst round you; a vine that lashes the whole width of the
    // lair at the height it marks (jump it, or be elsewhere); and a pulse that throws everyone near it
    // away. After each attack it opens for a few seconds, and that is when it can really be hurt.
    // v1.41 (plan step 4): the Heartroot in its chamber (KData.bosses.heartroot.chamber). While any of its three nodes
    // lives it cannot be hurt; a node is reached by burning or breaking its bark (which grows back); a node's fall brings
    // down the floor of planks under it, so the fight goes down; with two down the walls weep oil; with all three down
    // the heart beats, open for a moment on each beat. Its seeds, lash and pulse go on throughout, reaching up the shaft.
    chamberParts(b) {
      const H = KData.bosses.heartroot.chamber;
      const down = this.nodesDown || new Set();
      return b.lair.nodes.map((n, i) => { const gone = down.has(b.band * 10 + i);
        return { kind: 'part', node: true, name: 'Node', i, owner: b, x: n.x, y: n.y + 3, w: 6, h: 7, vx: 0, vy: 0,
          hp: gone ? 0 : Math.round(b.maxHp * H.nodeHp), maxHp: Math.round(b.maxHp * H.nodeHp), level: b.level, stats: KData.baseStats(), dead: gone, done: gone, lastHurt: -9, aff: { fire: 1.5 } }; });
    }
    barkLeft(node) {   // the bark still round a node (wood, wood still burning, or wood doused to coal)
      const w = this.world, n = node.owner.lair.nodes[node.i]; let c = 0;
      for (const i of n.bark) { const m = w.mat[i]; if (m === M.WOOD || m === M.EMBER || m === M.COAL) c++;   /* (v1.45, review: doused bark is coal, still bark) */ }
      return c;
    }
    chamberMul(b) { return (b.parts || []).some(q => q.node && !q.dead) ? 0 : 1; }
    chamberHeartTick(b) {
      const B = KData.bosses[b.type], H = B.chamber, L = b.lair, C = L.chamber, w = this.world;
      if (!b.parts) b.parts = this.chamberParts(b);
      b.flash = Math.max(0, b.flash - DT); b.t += DT; b.touchT = Math.max(0, b.touchT - DT);
      for (const k of ['wetT', 'slowT', 'burnT']) if (b[k] > 0) b[k] -= DT;
      for (const q of b.parts) { if (q.dead) continue; for (const k of ['wetT', 'slowT']) if (q[k] > 0) q[k] -= DT; if (q.burnT > 0) { q.burnT -= DT; if (b.engaged) this.hurt(q, 6 * DT, 0, 0, 'burn', q.burnBy && !q.burnBy.dead ? q.burnBy : null, 'fire+fire'); } }
      // the bark grows back round every living node, whoever is in the chamber (v1.45, review: bark burnt from outside it
      // stayed burnt)
      b.growT = (b.growT || 0) + DT;
      if (b.growT >= H.regrowEvery) {
        b.growT = 0;
        for (const q of b.parts) if (q.node && !q.dead) { const bark = L.nodes[q.i].bark; for (let k = 0; k < H.regrowCells; k++) { const i = bark[(this.rand() * bark.length) | 0], x = i % w.w, y = (i / w.w) | 0; if (w.mat[i] === M.EMPTY && !this.players.some(pl => !pl.dead && this.inBox(pl, x + 0.5, y + 0.5, 1))) w.set(x, y, M.WOOD); } }
      }
      const inside = q => (q.x > C.x0 - 6 && q.x < C.x1 + 6 && q.y > C.top - 20 && q.y <= C.floor + 2) || (b.hitBy === q && this.time - (b.hitAt ?? -9) < 1.5);
      const near = this.players.filter(q => !q.dead && inside(q));
      let p = null, best = 1e9;
      for (const q of near) { const d = Math.hypot(q.x - b.x, q.y - b.y); if (d < best) { best = d; p = q; } }
      if (!p) { b.awayT += DT; if (b.engaged && b.awayT > B.reset) { b.engaged = false; b.hp = b.maxHp; b.state = 'idle'; b.shut = true; b.lash = null; } return; }   // (a node once fallen stays fallen: its floor is gone)
      b.awayT = 0;
      const seals = this.sealsLeft(b.band);
      if (seals > 0) { if (this.time - (b.sealSaid ?? -99) > 25) { b.sealSaid = this.time; this.events.push({ type: 'toast', kind: 'big', text: `${B.name} sleeps under its seals. ${seals === 1 ? 'One champion still stands' : seals + ' champions still stand'}.` }); } return; }
      const set = s => { b.state = s; b.t = 0; };
      if (!b.engaged) { b.engaged = true; b.shut = true; this.events.push({ type: 'toast', kind: 'big', text: `${B.name} begins to beat` }); this.sfx('stirs', b.x, b.y, 1.4); set('hover'); b.cd = 1.8; }
      // a node's fall brings its floor down
      let down = 0;
      for (const q of b.parts) if (q.node && q.dead) {
        down++;
        if (q.done) continue;
        q.done = true; const ty = C.tiers[L.nodes[q.i].tier];
        for (let x = C.x0; x <= C.x1; x++) for (let y = ty; y < ty + 4; y++) if (w.get(x, y) === M.WOOD) w.set(x, y, this.rand() < 0.25 ? M.FIRE : M.EMPTY);
        this.burst(q.x, q.y, 30, [[255, 120, 110], [150, 60, 50]], 160); this.sfx('crumble', L.x, ty, 1.4); this.sfx('stirs', b.x, b.y, 1.2); this.shake = Math.max(this.shake, 8);
      }
      // two down: the walls weep oil
      if (down >= 2) { b.sapT = (b.sapT || 0) + DT; if (b.sapT >= H.sapEvery) { b.sapT = 0; for (let k = 0; k < 6; k++) { const side = this.rand() < 0.5, x = side ? C.x0 + 1 + ((this.rand() * 4) | 0) : C.x1 - 1 - ((this.rand() * 4) | 0), y = Math.round(C.floor - 150 + this.rand() * 120); for (let d = 0; d < 14; d++) { const xx = side ? x + d : x - d; if (w.get(xx, y) === M.EMPTY) { w.set(xx, y, M.OIL); break; } } } } }   // (v1.52: from the first open cell in from the wall; the wall's own veins of wood had held most of it back)
      // all three down: it beats, open for a moment on each beat
      const rage = b.hp < b.maxHp * B.rageAt;
      if (down >= b.parts.filter(q => q.node).length) {
        const cyc = rage ? H.beatRage : H.beat, was = b.shut;
        b.beatT = ((b.beatT || 0) + DT) % cyc; b.shut = b.beatT > H.open;
        if (was && !b.shut) { this.fx.push({ kind: 'ring', x: b.x, y: b.y, r0: 6, r1: 40, t: 0, T: 0.3, color: [255, 120, 110] }); this.sfx('stirs', b.x, b.y, 0.6); }
      } else b.shut = true;
      b.facing = 1;
      b.y = b.home.y + KMath.sin(this.time * 1.4) * 3;
      switch (b.state) {
        case 'hover': if ((b.cd -= DT) <= 0) { b.n++; const far = Math.hypot(p.x - b.x, p.y - b.y) > B.pulseRadius * 1.3; set(far && b.n % 3 === 2 ? 'lash' : ['seeds', 'lash', 'pulse'][b.n % 3]); b.sent = 0; this.sfx('warnWarden', b.x, b.y, 1.1); } break;
        case 'seeds': {
          const n = B.seeds + (rage ? 3 : 0);
          if (b.sent < n && b.t > 0.5 + b.sent * 0.28) {
            b.sent++; const q = near[b.sent % near.length] || p, tx = q.x + (this.rand() - 0.5) * 70 + q.vx * 0.4, up = Math.max(0, b.y - q.y), v = this.lobAt(b.x, b.y, tx, q.y - 4, Math.max(190, Math.sqrt(2 * 380 * (up + 30)) * 1.15), 380);
            this.projectiles.push({ kind: 'boulder', sp: { power: B.seedPower, knock: 180, dig: 3, rubble: 0, vis: 1, splash: 14 }, key: 'earth+fire', owner: b, x: b.x, y: b.y, vx: v.vx, vy: v.vy, g: 380, age: 0 });
            this.sfx('earth', b.x, b.y, 0.5);
          }
          if (b.sent >= n && b.t > 0.5 + n * 0.28 + 0.6) { b.cd = rage ? 1.0 : 1.6; set('hover'); }
          break;
        }
        case 'lash': {
          const count = rage ? 3 : 2;
          if (!b.lash && b.sent < count) { b.lash = { y: p.y - 6, t: B.lashWarn }; b.sent++; }
          if (b.lash) {
            const s = b.lash, x0 = C.x0, x1 = C.x1; s.t -= DT;
            if (s.t > 0) { if (((s.t * 12) | 0) !== (((s.t + DT) * 12) | 0)) this.fx.push({ kind: 'beam', x0, y0: s.y, x1, y1: s.y, t: 0, T: 0.12, color: [110, 200, 110], wide: 0.6 }); }
            else {
              this.fx.push({ kind: 'beam', x0, y0: s.y, x1, y1: s.y, t: 0, T: 0.22, color: [200, 255, 190], wide: 2.6 });
              for (const q of near) if (Math.abs((q.y - q.h / 2) - s.y) < B.lashHalf + q.h / 2) this.hurt(q, B.lashPower, Math.sign(q.x - b.x || 1) * 200, -120, 'slam', b, 'earth+earth');
              this.sfx('whoosh', b.x, s.y, 1); this.shake = Math.max(this.shake, 4); b.lash = null;
            }
          } else if (b.sent >= count) { b.cd = rage ? 1.0 : 1.6; set('hover'); }
          break;
        }
        case 'pulse': {
          const R = B.pulseRadius * (rage ? 1.25 : 1);
          if (((b.t * 6) | 0) !== (((b.t - DT) * 6) | 0)) this.fx.push({ kind: 'ring', x: b.x, y: b.y, r0: R, r1: R, t: 0, T: 0.2, color: [255, 120, 110] });
          if (b.t > B.pulseWind) {
            for (const q of this.players) { if (q.dead) continue; const dx = q.x - b.x, dy = (q.y - q.h / 2) - b.y, d = Math.hypot(dx, dy) || 1; if (d < R) this.hurt(q, B.pulsePower, dx / d * B.pulseKnock, dy / d * B.pulseKnock * 0.6, 'blast', b); }
            this.fx.push({ kind: 'ring', x: b.x, y: b.y, r0: 8, r1: R, t: 0, T: 0.3, color: [255, 170, 150] });
            this.sfx('explosion', b.x, b.y, 1); this.shake = Math.max(this.shake, 5);
            b.cd = rage ? 1.0 : 1.6; set('hover');
          }
          break;
        }
        default: set('hover');
      }
      b.trail[0].x = b.x; b.trail[0].y = b.y;
      if (b.touchT <= 0) for (const q of this.players) if (!q.dead && Math.abs(q.x - b.x) < (q.w + b.w) / 2 - 3 && Math.abs((q.y - q.h / 2) - b.y) < (q.h + b.h) / 2 - 3) { this.hurt(q, B.contact, Math.sign(q.x - b.x || 1) * B.knock, -120, 'touch', b); b.touchT = B.touchCd; }
    }
    heartTick(b) {
      const B = KData.bosses[b.type], L = b.lair, w = this.world;
      b.flash = Math.max(0, b.flash - DT); b.t += DT; b.touchT = Math.max(0, b.touchT - DT);
      for (const k of ['wetT', 'slowT', 'burnT']) if (b[k] > 0) b[k] -= DT;
      const inLair = q => { const ax = (q.x - L.x) / (L.rx * 1.15), ay = (q.y - L.y) / (L.ry * 2); return ax * ax + ay * ay < 1; };   // v1.01: down to the lake's floor
      const near = this.players.filter(q => !q.dead && inLair(q));
      let p = null, best = 1e9;
      for (const q of near) { const d = Math.hypot(q.x - b.x, q.y - b.y); if (d < best) { best = d; p = q; } }
      if (!p) { b.awayT += DT; if (b.engaged && b.awayT > B.reset) { b.engaged = false; b.hp = b.maxHp; b.state = 'idle'; b.shut = true; b.lash = null; } return; }
      b.awayT = 0;
      const seals = this.sealsLeft(b.band);
      if (seals > 0) { if (this.time - (b.sealSaid ?? -99) > 25) { b.sealSaid = this.time; this.events.push({ type: 'toast', kind: 'big', text: `${B.name} sleeps under its seals. ${seals === 1 ? 'One champion still stands' : seals + ' champions still stand'}.` }); } return; }
      const set = s => { b.state = s; b.t = 0; };
      if (!b.engaged) { b.engaged = true; b.shut = true; this.events.push({ type: 'toast', kind: 'big', text: `${B.name} begins to beat` }); this.sfx('stirs', b.x, b.y, 1.4); set('hover'); b.cd = 1.8; }
      const rage = b.hp < b.maxHp * B.rageAt;
      b.facing = 1;
      b.y = b.home.y + Math.sin(this.time * 1.4) * 3;
      const open = () => { b.shut = false; set('open'); this.sfx('whoosh', b.x, b.y, 0.8); };
      switch (b.state) {
        case 'hover': b.shut = true; if ((b.cd -= DT) <= 0) { b.n++; set(['seeds', 'lash', 'pulse'][b.n % 3]); b.sent = 0; this.sfx('warnWarden', b.x, b.y, 1.1); } break;
        case 'seeds': {
          const n = B.seeds + (rage ? 3 : 0);
          if (b.sent < n && b.t > 0.5 + b.sent * 0.28) {
            b.sent++; const q = near[b.sent % near.length] || p, tx = q.x + (this.rand() - 0.5) * 70 + q.vx * 0.4, v = this.lobAt(b.x, b.y, tx, q.y - 4, 190, 380);
            this.projectiles.push({ kind: 'boulder', sp: { power: B.seedPower, knock: 180, dig: 3, rubble: 0, vis: 1, splash: 14 }, key: 'earth+fire', owner: b, x: b.x, y: b.y, vx: v.vx, vy: v.vy, g: 380, age: 0 });
            this.sfx('earth', b.x, b.y, 0.5);
          }
          if (b.sent >= n && b.t > 0.5 + n * 0.28 + 0.6) open();
          break;
        }
        case 'lash': {
          // the vine: a line right across the lair at the height of whoever it is fighting, then it strikes
          const count = rage ? 3 : 2;
          if (!b.lash && b.sent < count) { b.lash = { y: p.y - 6, t: B.lashWarn }; b.sent++; }
          if (b.lash) {
            const s = b.lash, x0 = L.x - L.rx * 1.1, x1 = L.x + L.rx * 1.1; s.t -= DT;
            if (s.t > 0) { if (((s.t * 12) | 0) !== (((s.t + DT) * 12) | 0)) this.fx.push({ kind: 'beam', x0, y0: s.y, x1, y1: s.y, t: 0, T: 0.12, color: [110, 200, 110], wide: 0.6 }); }
            else {
              this.fx.push({ kind: 'beam', x0, y0: s.y, x1, y1: s.y, t: 0, T: 0.22, color: [200, 255, 190], wide: 2.6 });
              for (const q of near) if (Math.abs((q.y - q.h / 2) - s.y) < B.lashHalf + q.h / 2) this.hurt(q, B.lashPower, Math.sign(q.x - b.x || 1) * 200, -120, 'slam', b, 'earth+earth');
              this.sfx('whoosh', b.x, s.y, 1); this.shake = Math.max(this.shake, 4); b.lash = null; b.lashGap = 0.35;
            }
          } else if (b.sent >= count) open();
          break;
        }
        case 'pulse': {
          const R = B.pulseRadius * (rage ? 1.25 : 1);
          if (((b.t * 6) | 0) !== (((b.t - DT) * 6) | 0)) this.fx.push({ kind: 'ring', x: b.x, y: b.y, r0: R, r1: R, t: 0, T: 0.2, color: [255, 120, 110] });
          if (b.t > B.pulseWind) {
            for (const q of this.players) { if (q.dead) continue; const dx = q.x - b.x, dy = (q.y - q.h / 2) - b.y, d = Math.hypot(dx, dy) || 1; if (d < R) this.hurt(q, B.pulsePower, dx / d * B.pulseKnock, dy / d * B.pulseKnock * 0.5 - 120, 'explosion', b, 'fire+fire'); }
            this.fx.push({ kind: 'ring', x: b.x, y: b.y, r0: 8, r1: R, t: 0, T: 0.3, color: [255, 170, 150] });
            this.sfx('explosion', b.x, b.y, 1); this.shake = Math.max(this.shake, 5);
            open();
          }
          break;
        }
        case 'open': if (b.t > B.openTime * (rage ? 0.75 : 1)) { b.shut = true; b.cd = rage ? 0.8 : 1.4; set('hover'); } break;
        default: set('hover');
      }
      b.trail[0].x = b.x; b.trail[0].y = b.y;
      if (b.touchT <= 0) for (const q of this.players) if (!q.dead && Math.abs(q.x - b.x) < (q.w + b.w) / 2 - 3 && Math.abs((q.y - q.h / 2) - b.y) < (q.h + b.h) / 2 - 3) { this.hurt(q, B.contact, Math.sign(q.x - b.x || 1) * B.knock, -120, 'bite', b, null); b.touchT = B.touchCd; }
    }

    // ---------- the Hollow King (the second cave's last fight) ----------
    // It hangs in the air over its lake and uses three attacks in turn, each shown before it lands:
    // a fan of shards; a pull towards it that ends in a blast (get out of the ring); and lightning
    // that falls where a column of light marks the ground. Below half health there is more of each.
    // v1.39 (plan step 3): the Hollow King in his throne hall (KData.bosses.hollowking.hall). Three phases: the lamps (while
    // any burns he cannot be hurt; water puts one out, a hit to its chain brings it down for good, burning, and he relights
    // a doused one), the dark (every lamp out: he can be hurt, and his court steps out of the dark), and the puppet (below
    // puppetAt the root holds him on strings: cut them and he falls, open, until it takes him up again). His fan, well and
    // rain go on throughout. Lamps and strings are `parts` (kind 'part'): anything that can hit a creature can hit them.
    hallParts(b) {
      const H = KData.bosses.hollowking.hall;
      return b.lair.lamps.map((l, i) => ({ kind: 'part', lamp: true, name: 'Lamp', i, owner: b, x: l.x, y: l.y + 5, y0: l.y + 5, top: l.top, w: 7, h: 10, vx: 0, vy: 0,
        hp: Math.round(b.maxHp * H.lampHp), maxHp: Math.round(b.maxHp * H.lampHp), level: b.level, stats: KData.baseStats(), dead: false, lit: true, fallen: false, falling: false, lastHurt: -9 }));
    }
    hallStrings(b) {
      const H = KData.bosses.hollowking.hall;
      return Array.from({ length: H.strings }, (_, k) => ({ kind: 'part', string: true, name: 'Root', k, owner: b, x: b.x, y: b.y, w: 5, h: 20, vx: 0, vy: 0, aff: { fire: H.stringFire },
        hp: Math.round(b.maxHp * H.stringHp), maxHp: Math.round(b.maxHp * H.stringHp), level: b.level, stats: KData.baseStats(), dead: false, lastHurt: -9 }));
    }
    hallReset(b) {
      b.engaged = false; b.hp = b.maxHp; b.state = 'idle'; b.x = b.home.x; b.y = b.home.y; b.vx = b.vy = 0; b.strikes = [];
      b.parts = this.hallParts(b); b.puppet = false; b.dark = false; b.said = {}; b.courtT = 0;
      for (const e of this.enemies) if (e.court) e.dead = true;
      this.enemies = this.enemies.filter(e => !e.court);
    }
    hallMul(b) {   // what a hit on the King is worth: 0 while a lamp burns (before the puppet), less while the root holds him, more when he has fallen
      const H = KData.bosses.hollowking.hall;
      if (b.state === 'fallen') return H.fallMul;
      if (b.puppet) return (b.parts || []).some(q => q.string && !q.dead) ? H.heldMul : 1;
      return (b.parts || []).some(q => q.lamp && q.lit && !q.dead) ? 0 : 1;
    }
    hallKingTick(b) {
      const B = KData.bosses[b.type], H = B.hall, L = b.lair, Hl = L.hall, w = this.world;
      if (!b.parts) b.parts = this.hallParts(b);
      b.flash = Math.max(0, b.flash - DT); b.t += DT; b.touchT = Math.max(0, b.touchT - DT);
      for (const k of ['wetT', 'slowT', 'burnT']) if (b[k] > 0) b[k] -= DT;
      for (const q of b.parts) { if (q.dead || q.falling) continue; for (const k of ['wetT', 'slowT']) if (q[k] > 0) q[k] -= DT; if (q.burnT > 0) { q.burnT -= DT; if (b.engaged) this.hurt(q, 6 * DT, 0, 0, 'burn', q.burnBy && !q.burnBy.dead ? q.burnBy : null, 'fire+fire'); } }   // v1.40 (review): a lamp's or string's statuses wear off, and burning burns
      const inHall = q => (q.x > Hl.x0 - 6 && q.x < Hl.x1 + 6 && q.y > Hl.floor - 230 && q.y <= Hl.floor + 2) || (b.hitBy === q && this.time - (b.hitAt ?? -9) < 1.5);   // v1.40 (review): and anyone who has just hurt him or his parts, so nobody shoots him from a perch outside while he waits
      const near = this.players.filter(q => !q.dead && inHall(q));
      let p = null, best = 1e9;
      for (const q of near) { const d = Math.hypot(q.x - b.x, q.y - b.y); if (d < best) { best = d; p = q; } }
      if (!p) {
        b.awayT += DT;
        if (b.engaged && b.awayT > B.reset) this.hallReset(b);
        b.trail[0].x = b.x; b.trail[0].y = b.y;
        return;
      }
      b.awayT = 0;
      const seals = this.sealsLeft(b.band);
      if (seals > 0) {
        if (this.time - (b.sealSaid ?? -99) > 25) { b.sealSaid = this.time; this.events.push({ type: 'toast', kind: 'big', text: `${B.name} sleeps under its seals. ${seals === 1 ? 'One champion still stands' : seals + ' champions still stand'}.` }); }
        return;
      }
      const say = key => { b.said = b.said || {}; if (b.said[key]) return; b.said[key] = true; this.events.push({ type: 'toast', kind: 'big', text: `${B.name}: “${H.lines[key]}”` }); };
      const set = s => { b.state = s; b.t = 0; };
      if (!b.engaged) { b.engaged = true; this.metKing = true; this.events.push({ type: 'toast', kind: 'big', text: `${B.name} opens its eyes` }); this.sfx('stirs', b.x, b.y, 1.4); set('hover'); b.cd = 2.5; say('wake'); }
      // the lamps: falling ones land and spill burning oil; water puts a lit one out
      const counts = this._hallCounts || (this._hallCounts = new Uint32Array(64));
      for (const l of b.parts) {
        if (!l.lamp) continue;
        if (l.falling) {
          l.vy += 480 * DT; l.y += l.vy * DT;
          if (w.solid(Math.round(l.x), Math.round(l.y + 1)) || l.y >= Hl.floor - 1) {
            l.falling = false; l.fallen = true; l.y = Math.min(l.y, Hl.floor - 1);
            for (let k = 0; k < 46; k++) { const x = Math.round(l.x + (this.rand() - 0.5) * 22), y = Math.round(l.y - this.rand() * 4); if (w.get(x, y) === M.EMPTY) w.set(x, y, k < 14 ? M.FIRE : M.OIL); }
            this.burst(l.x, l.y - 3, 16, [[255, 190, 90], [255, 120, 40]], 120); this.sfx('explosion', l.x, l.y, 0.6); this.shake = Math.max(this.shake, 3);
          }
          continue;
        }
        if (l.lit && !l.dead) {
          counts.fill(0); w.sample(l.x - 5, l.y - l.h - 3, l.x + 5, l.y + 2, counts);
          if (counts[M.WATER] || counts[M.STEAM] > 2) { l.lit = false; this.burst(l.x, l.y - 5, 8, [[220, 226, 240], [170, 180, 200]], 50); this.sfx('splash', l.x, l.y, 0.6); }
        }
      }
      const lit = b.parts.filter(q => q.lamp && q.lit && !q.dead).length;
      // the puppet: below puppetAt the root comes up through the throne and takes him
      if (!b.puppet && b.hp < b.maxHp * H.puppetAt) {
        b.puppet = true; say('puppet');
        for (const l of b.parts) if (l.lamp) l.lit = false;
        b.parts.push(...this.hallStrings(b));
        this.burst(L.x, Hl.floor - 12, 30, [[150, 60, 50], [90, 40, 40]], 160); this.sfx('stirs', L.x, Hl.floor, 1.5); this.shake = Math.max(this.shake, 8);
      }
      b.dark = b.puppet || lit === 0;
      if (b.dark && !b.puppet) say('dark');
      // his court steps out of the dark: shades, a few at a time (not saved: they go when the fight ends)
      if (b.dark && !b.puppet) {
        b.courtT = (b.courtT || 0) + DT;
        const court = this.enemies.filter(e => e.court && !e.dead).length;
        if (b.courtT >= H.courtEvery && court < H.courtMax) {
          b.courtT = 0;
          const mid = (Hl.x0 + Hl.x1) / 2, r = this.rand() * 2 - 1, x = Math.round(mid + (r < 0 ? -1 : 1) * (29 + Math.abs(r) * ((Hl.x1 - Hl.x0) / 2 - 69))), y = Hl.floor - 1;   // (v1.40, review: never on the dais)
          const e = this.makeEnemy({ x, y, level: b.level - 1, kind: 'shade', biome: 3 }, 100000 + Math.round(this.time * 60), 'shade');
          e.court = true; e.elite = false; e.asleep = false; e.lastSeen = this.time; e.knownX = p.x; this.enemies.push(e);
          this.burst(x, y - 6, 10, [[90, 70, 130], [40, 30, 60]], 60);
        }
      }
      this.enemies = this.enemies.filter(e => !(e.court && e.dead));
      // the strings follow him, from the roof to his crown
      const roofAt = x => { let y = Math.round(b.y - b.h / 2); while (y > Hl.floor - 170 && !w.solid(Math.round(x), y)) y--; return y; };
      for (const s of b.parts) if (s.string && !s.dead) { s.x = b.x + (s.k - 1) * 9; const r = roofAt(s.x); s.y = b.y - b.h / 2; s.h = Math.max(8, s.y - r); s.top = r; }
      const held = b.parts.some(q => q.string && !q.dead);
      const rage = b.hp < b.maxHp * B.rageAt, slow = b.slowT > 0 ? 0.5 : 1;
      b.facing = p.x < b.x ? -1 : 1;
      const drift = (tx, ty, speed) => { b.vx += ((tx - b.x) * 1.2 - b.vx) * Math.min(1, 2 * DT); b.vy += ((ty - b.y) * 1.2 - b.vy) * Math.min(1, 2 * DT); const v = Math.hypot(b.vx, b.vy); if (v > speed) { b.vx *= speed / v; b.vy *= speed / v; } };
      const vault = x => Math.max(KWorld.World.hallRoof(Hl, x - b.w / 2), KWorld.World.hallRoof(Hl, x + b.w / 2)) + b.h / 2 + 3;   // v1.40 (review): never into the vault's bricks near the ends
      const hoverX = Math.max(Hl.x0 + 40, Math.min(Hl.x1 - 40, p.x + KMath.sin(this.time * 0.7) * 90)), hoverY = Math.max(vault(hoverX), Math.min(Hl.floor - 46, p.y - 52));
      if (b.puppet && !held && b.state !== 'fallen') { set('fallen'); b.vx = 0; this.sfx('crumble', b.x, b.y, 1.2); }
      switch (b.state) {
        case 'hover':
          drift(hoverX, hoverY, B.speed * (rage ? 1.35 : 1) * slow * (b.puppet ? 0.6 : 1));
          if ((b.cd -= DT * slow) <= 0) {
            const dim = b.puppet ? null : b.parts.find(q => q.lamp && !q.lit && !q.dead && !q.falling);
            if (dim && this.rand() < 0.6) { set('kindle'); b.kl = dim; this.sfx('warnWarden', b.x, b.y, 0.9); break; }
            b.n++; set(['fan', 'well', 'rain'][b.n % 3]); b.aim = Math.atan2(p.y - 8 - b.y, p.x - b.x); b.vol = 0; b.sent = 0; this.sfx('warnWarden', b.x, b.y, 1.1);
          }
          break;
        case 'kindle': {
          b.vx *= Math.exp(-4 * DT); b.vy *= Math.exp(-4 * DT);
          const l = b.kl;
          if (!l || l.dead || l.falling || b.puppet) { b.cd = 1; set('hover'); break; }
          if (((b.t * 10) | 0) !== (((b.t - DT) * 10) | 0)) this.fx.push({ kind: 'bolt', pts: this.jagged(b.x, b.y, l.x, l.y - 5), t: 0, T: 0.08, color: [170, 150, 255], wide: 0.5 });
          if (b.t > H.kindleWind) { l.lit = true; this.fx.push({ kind: 'bolt', pts: this.jagged(b.x, b.y, l.x, l.y - 5), t: 0, T: 0.25, color: [230, 220, 255], wide: 1.6 }); this.sfx('bolt', l.x, l.y, 0.8); b.cd = H.kindleCd; set('hover'); }
          break;
        }
        case 'fallen':
          b.vy = Math.min(260, b.vy + 480 * DT); b.vx *= Math.exp(-6 * DT);
          if (b.y + b.h / 2 >= Hl.floor - 1) { b.y = Hl.floor - 1 - b.h / 2; b.vy = 0; }
          if (b.t > H.fallTime) { b.parts = b.parts.filter(q => !q.string); b.parts.push(...this.hallStrings(b)); b.cd = 1.5; set('hover'); this.sfx('stirs', b.x, b.y, 1); }
          break;
        case 'fan':
          b.vx *= Math.exp(-5 * DT); b.vy *= Math.exp(-5 * DT);
          if (b.t > B.fanWind) {
            const n = rage ? 9 : 5;
            for (let k = 0; k < n; k++) this.shard(b, b.x, b.y, b.aim + (k - (n - 1) / 2) * B.fanSpread, B.fanSpeed, B.fanPower, 280);
            this.sfx('spear', b.x, b.y, 1);
            if (rage && ++b.vol < 2) { b.t = B.fanWind - 0.4; b.aim = Math.atan2(p.y - 8 - b.y, p.x - b.x); }
            else { b.cd = rage ? 1.3 : 2.1; set('hover'); }
          }
          break;
        case 'well': {
          b.vx *= Math.exp(-5 * DT); b.vy *= Math.exp(-5 * DT);
          const R = B.blast * (rage ? 1.25 : 1);
          for (const q of near) { const dx = b.x - q.x, dy = b.y - (q.y - q.h / 2), d = Math.hypot(dx, dy) || 1; q.vx += dx / d * B.pull * DT; if (!q.grounded) q.vy += dy / d * B.pull * 0.4 * DT; }
          if (((b.t * 5) | 0) !== (((b.t - DT) * 5) | 0)) this.fx.push({ kind: 'ring', x: b.x, y: b.y, r0: R, r1: R, t: 0, T: 0.22, color: [200, 170, 255] });
          if (b.t > B.wellTime) {
            for (const q of this.players) { if (q.dead) continue; const dx = q.x - b.x, dy = (q.y - q.h / 2) - b.y, d = Math.hypot(dx, dy) || 1; if (d < R) this.hurt(q, B.blastPower * (1 - d / R * 0.5), dx / d * 280, dy / d * 200, 'blast', b); }
            this.fx.push({ kind: 'ring', x: b.x, y: b.y, r0: 6, r1: R, t: 0, T: 0.3, color: [230, 210, 255] });
            this.fx.push({ kind: 'flash', x: b.x, y: b.y, r: R + 20, t: 0, T: 0.25, color: [210, 190, 255] });
            this.sfx('explosion', b.x, b.y, 1.1); this.shake = Math.max(this.shake, 6);
            b.cd = rage ? 1.3 : 2.1; set('hover');
          }
          break;
        }
        case 'rain': {
          drift(hoverX, hoverY, B.speed * 0.5 * slow);
          const count = B.rainCount + (rage ? 3 : 0);
          if (b.sent < count && b.t > b.sent * B.rainGap) { b.sent++; const q = near[b.sent % near.length] || p; b.strikes.push({ x: q.x + q.vx * 0.35, t: B.rainWarn }); }
          if (b.sent >= count && !b.strikes.length) { b.cd = rage ? 1.3 : 2.1; set('hover'); }
          break;
        }
        default: set('hover');
      }
      for (const s of b.strikes) {
        const top = Math.round(w.ray(s.x, Hl.floor - 20, 0, -1, 160).ly), hit = w.ray(s.x, top, 0, 1, 200), fy = hit.hit ? hit.y : Hl.floor;   // (v1.40, review: from the roof's underside; from floor - 160 it began inside the roof and never reached anyone)
        s.t -= DT;
        if (s.t > 0) { if (((s.t * 12) | 0) !== (((s.t + DT) * 12) | 0)) this.fx.push({ kind: 'beam', x0: s.x, y0: top, x1: s.x, y1: fy, t: 0, T: 0.12, color: [140, 130, 255], wide: 0.6 }); continue; }
        this.fx.push({ kind: 'bolt', pts: this.jagged(s.x, top, s.x, fy), t: 0, T: 0.22, color: [225, 215, 255], wide: 1.8 });
        this.fx.push({ kind: 'flash', x: s.x, y: fy, r: 18, t: 0, T: 0.18, color: [225, 215, 255] });
        for (const q of this.players) if (!q.dead && Math.abs(q.x - s.x) < 9 && q.y <= fy + 4) this.hurt(q, B.rainPower, 0, -90, 'bolt', b, 'lightning+lightning');
        this.sfx('bolt', s.x, fy, 0.9);
      }
      b.strikes = b.strikes.filter(s => s.t > 0);
      b.x += b.vx * DT; b.y += b.vy * DT;
      b.x = Math.max(Hl.x0 + 20, Math.min(Hl.x1 - 20, b.x)); b.y = Math.max(vault(b.x), Math.min(Hl.floor - 1 - b.h / 2, b.y));
      b.trail[0].x = b.x; b.trail[0].y = b.y;
      if (b.touchT <= 0) for (const q of this.players) if (!q.dead && Math.abs(q.x - b.x) < (q.w + b.w) / 2 - 3 && Math.abs((q.y - q.h / 2) - b.y) < (q.h + b.h) / 2 - 3) { this.hurt(q, B.contact, Math.sign(q.x - b.x || 1) * B.knock, -120, 'touch', b); b.touchT = B.touchCd; }
    }
    kingTick(b) {
      const B = KData.bosses[b.type], L = b.lair, w = this.world;
      b.flash = Math.max(0, b.flash - DT); b.t += DT; b.touchT = Math.max(0, b.touchT - DT);
      for (const k of ['wetT', 'slowT', 'burnT']) if (b[k] > 0) b[k] -= DT;
      const inLair = q => { const ax = (q.x - L.x) / (L.rx * 1.15), ay = (q.y - L.y) / (L.ry * 2); return ax * ax + ay * ay < 1; };   // v1.01: down to the lake's floor
      const near = this.players.filter(q => !q.dead && inLair(q));
      let p = null, best = 1e9;
      for (const q of near) { const d = Math.hypot(q.x - b.x, q.y - b.y); if (d < best) { best = d; p = q; } }
      if (!p) {
        b.awayT += DT;
        if (b.engaged && b.awayT > B.reset) { b.engaged = false; b.hp = b.maxHp; b.state = 'idle'; b.x = b.home.x; b.y = b.home.y; b.vx = b.vy = 0; b.strikes = []; }
        b.trail[0].x = b.x; b.trail[0].y = b.y;
        return;
      }
      b.awayT = 0;
      const seals = this.sealsLeft(b.band);
      if (seals > 0) {
        if (this.time - (b.sealSaid ?? -99) > 25) { b.sealSaid = this.time; this.events.push({ type: 'toast', kind: 'big', text: `${B.name} sleeps under its seals. ${seals === 1 ? 'One champion still stands' : seals + ' champions still stand'}.` }); }
        return;
      }
      const set = s => { b.state = s; b.t = 0; };
      if (!b.engaged) { b.engaged = true; this.events.push({ type: 'toast', kind: 'big', text: `${B.name} opens its eyes` }); this.sfx('stirs', b.x, b.y, 1.4); set('hover'); b.cd = 2; }
      const rage = b.hp < b.maxHp * B.rageAt, slow = b.slowT > 0 ? 0.5 : 1;
      b.facing = p.x < b.x ? -1 : 1;
      const drift = (tx, ty, speed) => { b.vx += ((tx - b.x) * 1.2 - b.vx) * Math.min(1, 2 * DT); b.vy += ((ty - b.y) * 1.2 - b.vy) * Math.min(1, 2 * DT); const v = Math.hypot(b.vx, b.vy); if (v > speed) { b.vx *= speed / v; b.vy *= speed / v; } };
      const hoverX = Math.max(L.x - L.rx * 0.8, Math.min(L.x + L.rx * 0.8, p.x + Math.sin(this.time * 0.7) * 90)), hoverY = Math.min(L.surface - 30, p.y - 52);
      switch (b.state) {
        case 'hover':
          drift(hoverX, hoverY, B.speed * (rage ? 1.35 : 1) * slow);
          if ((b.cd -= DT * slow) <= 0) { b.n++; set(['fan', 'well', 'rain'][b.n % 3]); b.aim = Math.atan2(p.y - 8 - b.y, p.x - b.x); b.vol = 0; b.sent = 0; this.sfx('warnWarden', b.x, b.y, 1.1); }
          break;
        case 'fan':
          b.vx *= Math.exp(-5 * DT); b.vy *= Math.exp(-5 * DT);
          if (b.t > B.fanWind) {
            const n = rage ? 9 : 5;
            for (let k = 0; k < n; k++) this.shard(b, b.x, b.y, b.aim + (k - (n - 1) / 2) * B.fanSpread, B.fanSpeed, B.fanPower, 280);
            this.sfx('spear', b.x, b.y, 1);
            if (rage && ++b.vol < 2) { b.t = B.fanWind - 0.4; b.aim = Math.atan2(p.y - 8 - b.y, p.x - b.x); }
            else { b.cd = rage ? 1.3 : 2.1; set('hover'); }
          }
          break;
        case 'well': {
          b.vx *= Math.exp(-5 * DT); b.vy *= Math.exp(-5 * DT);
          const R = B.blast * (rage ? 1.25 : 1);
          for (const q of near) { const dx = b.x - q.x, dy = b.y - (q.y - q.h / 2), d = Math.hypot(dx, dy) || 1; q.vx += dx / d * B.pull * DT; if (!q.grounded) q.vy += dy / d * B.pull * 0.4 * DT; }
          if (((b.t * 5) | 0) !== (((b.t - DT) * 5) | 0)) this.fx.push({ kind: 'ring', x: b.x, y: b.y, r0: R, r1: R, t: 0, T: 0.22, color: [200, 170, 255] });
          if (b.t > B.wellTime) {
            for (const q of this.players) { if (q.dead) continue; const dx = q.x - b.x, dy = (q.y - q.h / 2) - b.y, d = Math.hypot(dx, dy) || 1; if (d < R) this.hurt(q, B.blastPower * (1 - d / R * 0.5), dx / d * 280, dy / d * 200 - 80, 'explosion', b, 'lightning+lightning'); }
            this.fx.push({ kind: 'ring', x: b.x, y: b.y, r0: 6, r1: R, t: 0, T: 0.3, color: [230, 210, 255] });
            this.fx.push({ kind: 'flash', x: b.x, y: b.y, r: R + 20, t: 0, T: 0.25, color: [210, 190, 255] });
            this.sfx('explosion', b.x, b.y, 1.1); this.shake = Math.max(this.shake, 6);
            b.cd = rage ? 1.3 : 2.1; set('hover');
          }
          break;
        }
        case 'rain': {
          drift(hoverX, hoverY, B.speed * 0.5 * slow);
          const count = B.rainCount + (rage ? 3 : 0);
          if (b.sent < count && b.t > b.sent * B.rainGap) { b.sent++; const q = near[b.sent % near.length] || p; b.strikes.push({ x: q.x + q.vx * 0.35, t: B.rainWarn }); }
          if (b.sent >= count && !b.strikes.length) { b.cd = rage ? 1.3 : 2.1; set('hover'); }
          break;
        }
        default: set('hover');
      }
      // lightning marked on the ground, then falling
      for (const s of b.strikes) {
        const top = L.y - L.ry * 1.5, hit = w.ray(s.x, top, 0, 1, L.ry * 3.4), fy = hit.hit ? hit.y : top + L.ry * 3.4;
        s.t -= DT;
        if (s.t > 0) { if (((s.t * 12) | 0) !== (((s.t + DT) * 12) | 0)) this.fx.push({ kind: 'beam', x0: s.x, y0: top, x1: s.x, y1: fy, t: 0, T: 0.12, color: [140, 130, 255], wide: 0.6 }); continue; }
        this.fx.push({ kind: 'bolt', pts: this.jagged(s.x, top, s.x, fy), t: 0, T: 0.22, color: [225, 215, 255], wide: 1.8 });
        this.fx.push({ kind: 'flash', x: s.x, y: fy, r: 18, t: 0, T: 0.18, color: [225, 215, 255] });
        for (const q of this.players) if (!q.dead && Math.abs(q.x - s.x) < 9 && q.y <= fy + 4) this.hurt(q, B.rainPower, 0, -90, 'bolt', b, 'lightning+lightning');
        this.sfx('bolt', s.x, fy, 0.9);
      }
      b.strikes = b.strikes.filter(s => s.t > 0);
      b.x += b.vx * DT; b.y += b.vy * DT; b.trail[0].x = b.x; b.trail[0].y = b.y;
      if (b.touchT <= 0) for (const q of this.players) if (!q.dead && Math.abs(q.x - b.x) < (q.w + b.w) / 2 - 3 && Math.abs((q.y - q.h / 2) - b.y) < (q.h + b.h) / 2 - 3) { this.hurt(q, B.contact, Math.sign(q.x - b.x || 1) * B.knock, -120, 'bite', b, null); b.touchT = B.touchCd; }
    }

    // ---------- the three seal-holders' own attacks ----------
    // Each champion fights as its kind does, and every few seconds stops for an attack only it has. All
    // three show what is coming before it lands. Returns true while one is under way.
    // v1.47 (plan step 6): the champions' lairs (world.buildChampionLairs). Each has one thing that turns the fight:
    //   Slate Colossus: slabs on wooden props; a prop burnt through brings its slab down, and the slab crushes what is under it
    //   Lantern Queen: lamps; near a lit one she is veiled (30% of the damage); water puts a lamp out for good
    //   Deepjaw: a pit of loose earth; where water has made it mud she cannot swim, and she is thrown up, open, for 3 s
    //   The Mirror: crystals; it steps out of the one nearest you, and while any stands it takes half; with none, half again
    //   Thousand Spines: a pool; while the water round it is charged, it takes 12% of its health a second
    //   Pale Regent: a furnace bed of coal; unlit it hides in the walls (half the damage); lit, it cannot pass rock and takes more
    //   The Tusk: a bridge over a drop; falling in hurts it (a quarter of its health) and leaves it open for 3 s
    //   The Strangler: a thicket that grows back (up to 40 cells a second); while half of it stands, 35% of the damage
    //   The Gardener: beds of glowing lichen; within reach of a live one it heals 1.2% a second; flooded or burnt, a bed dies
    lairMul(e) {
      const L = e.lair;
      if (e.kind === 'moth') return e.veiled ? 0.3 : 1;
      if (e.kind === 'shade') return (e.mirrors || L.mirrors).length ? 0.5 : 1.5;
      if (e.kind === 'wraith') return e.lit ? 1.3 : 0.5;
      if (e.kind === 'lasher') return (e.thick ?? 1) >= 0.5 ? 0.35 : 1;
      if (e.kind === 'delver') return e.mudT > 0 ? 1.5 : 1;
      return 1;
    }
    lairTick(e, p) {
      const L = e.lair, w = this.world, frac = (cells, m) => { let n = 0; for (const i of cells) if (w.mat[i] === m) n++; return cells.length ? n / cells.length : 0; };
      if (e.kind === 'warden') {
        for (const S of L.slabs) {
          if (S.down) continue;
          if (frac(S.props, M.WOOD) > 0.4) continue;
          S.down = true; let fell = 0; w.building = true; for (let y = S.y0; y <= S.y1; y++) for (let x = S.x0; x <= S.x1; x++) if (w.get(x, y) === M.ROCK) { w.set(x, y, M.EARTH); fell++; } w.building = false;
          if (!fell) continue;   // (it came down before this world was built again)
          this.burst((S.x0 + S.x1) / 2, S.y1, 24, [[150, 143, 138], [200, 190, 180]], 120); this.sfx('crumble', (S.x0 + S.x1) / 2, S.y1, 1.3); this.shake = Math.max(this.shake, 6);
          const under = a => a.x > S.x0 - 6 && a.x < S.x1 + 6 && a.y > S.y1 && a.y - a.h < S.y1 + 50;
          if (!e.dead && under(e)) { this.hurt(e, e.maxHp * 0.2, 0, -60, 'crush', e.lastHitBy || null, 'earth+earth'); e.sig = null; e.open = 2.5; }
          for (const q of this.players) if (!q.dead && under(q)) this.hurt(q, 20, 0, 0, 'crush');
        }
      } else if (e.kind === 'moth') {
        let near = null, best = 1e9;
        for (const d of L.lamps) {
          if (!(d.lit > 0)) continue;
          let wet = false; for (let y = d.y - 3; y <= d.y + 3 && !wet; y++) for (let x = d.x - 3; x <= d.x + 3; x++) { const m = w.get(x, y); if (m === M.WATER || m === M.STEAM) { wet = true; break; } }
          if (wet || w.get(d.hold[0], d.hold[1]) !== M.WOOD) { d.lit = 0; this.burst(d.x, d.y, 10, [[220, 225, 235], [170, 180, 200]], 50); this.sfx('splash', d.x, d.y, 0.6); continue; }
          const dd = Math.hypot(d.x - e.x, d.y - (e.y - e.h / 2)); if (dd < best) { best = dd; near = d; }
        }
        e.veiled = !!near && best < 34;
        if (near && (e.lampT = (e.lampT || 0) - DT) <= 0) { e.lampT = 4; const q = p || e; let to = near, tb = 1e9; for (const d of L.lamps) if (d.lit > 0) { const dd = Math.hypot(d.x - q.x, d.y - q.y); if (dd < tb) { tb = dd; to = d; } } e.home = { ...e.home, x: to.x, y: to.y + 14 }; }
      } else if (e.kind === 'delver') {
        if (e.mudT > 0) e.mudT -= DT; if (e.mudCd > 0) e.mudCd -= DT;
        const P = L.pit; if (!P || e.mudT > 0 || e.mudCd > 0 || e.x < P.x0 - 4 || e.x > P.x1 + 4 || e.y < P.y0 - 4) return;   // (v1.52, review: once in 8 s, or she was pinned for good)
        let mud = 0, all = 0; for (let y = Math.round(e.y - e.h); y < e.y; y++) for (let x = Math.round(e.x - e.w / 2); x < e.x + e.w / 2; x++) { all++; if (w.get(x, y) === M.MUD) mud++; }
        if (all && mud > all * 0.25) { e.mudT = 3; e.mudCd = 8; e.ghost = false; e.sig = null; e.open = 3; e.vy = -90; this.burst(e.x, e.y - e.h / 2, 14, [[110, 90, 80], [150, 120, 100]], 90); this.sfx('splash', e.x, e.y, 0.8); }
      } else if (e.kind === 'shade') {
        e.mirrors = L.mirrors.filter(m => frac(m.cells, M.CRYSTAL) >= 0.4);
      } else if (e.kind === 'urchin') {
        if (!e.inWater) return;
        if (w.sample(e.x - e.w / 2, e.y - e.h, e.x + e.w / 2, e.y, counts)) { this.hurt(e, e.maxHp * 0.12 * DT, 0, 0, 'shock', e.lastHitBy || null, 'lightning+water'); if (this.rand() < 0.3) this.burst(e.x, e.y - e.h / 2, 2, [[255, 246, 170], [200, 220, 255]], 70); }
      } else if (e.kind === 'wraith') {
        let hot = 0; for (const i of L.bed) { const m = w.mat[i]; if (m === M.EMBER || m === M.FIRE) hot++; }
        e.lit = hot >= L.bed.length * 0.15; e.noclip = !e.lit;
        if (e.lit && this.collides(e, e.x, e.y)) { e.noclip = true; e.vx += (L.x - e.x > 0 ? 1 : -1) * 120 * DT; e.vy += (L.y - 20 - e.y > 0 ? 1 : -1) * 120 * DT; }   // (v1.52, review: lit while it is in rock, it comes out to the room)
        if ((e.coalT = (e.coalT || 0) - DT) <= 0) { e.coalT = 0.25; let n = 0;   // (v1.52, review) the furnace's coal comes back where it burnt away
          for (let k = 0; k < 40 && n < 6; k++) { const i = L.bed[(this.rand() * L.bed.length) | 0]; if (w.mat[i] !== M.EMPTY) continue; const x = i % w.w, y = (i / w.w) | 0;
            if (this.actors.some(a => !a.dead && Math.abs(x + 0.5 - a.x) < a.w / 2 + 1 && y >= a.y - a.h - 1 && y <= a.y)) continue; w.set(x, y, M.COAL); n++; } }
      } else if (e.kind === 'boar') {
        const D = L.drop; if (!D) return;
        if (e.climbT > 0) { e.climbT -= DT; e.vx = e.climbDir * 90; if (e.grounded && e.y < D.y0) e.climbT = 0; }   // (carried over the edge, whatever it would rather do)
        if (e.y < D.y0) e.fell = false;
        else if (!e.fell && e.y > D.y0 + 10 && e.x > D.x0 - 2 && e.x < D.x1 + 2) { e.fell = true; if (!e.dropHurt) { e.dropHurt = true; this.hurt(e, e.maxHp * 0.25, 0, 0, 'crush', e.lastHitBy || null, 'earth+earth'); } e.sig = null; e.open = 3; this.sfx('crumble', e.x, e.y, 1.1); this.shake = Math.max(this.shake, 5); }
        else if (e.fell && e.grounded && !(e.open > 0) && !e.sig && e.y > D.y0 + 10) {   // (v1.52, review) its open moment over, it scrambles out on your side
          const side = (p ? p.x : e.x) < (D.x0 + D.x1) / 2 ? -1 : 1, G = KData.player.gravity;
          w.building = true; for (let y = D.y0 - 6; y < D.y0; y++) for (let x = Math.round(e.x - e.w / 2 - 4); x <= e.x + e.w / 2 + 4; x++) if (w.get(x, y) === M.WOOD) w.set(x, y, M.EMPTY); w.building = false;   // it smashes up through what is left of its bridge
          this.burst(e.x, D.y0 - 3, 14, [[136, 96, 60], [108, 74, 46]], 120); this.sfx('crumble', e.x, D.y0, 0.9);
          e.dir = side; e.vy = -Math.sqrt(2 * G * (e.y - D.y0 + 22)); e.vx = side * 90; e.grounded = false; e.climbT = 1.2; e.climbDir = side;
        }
      } else if (e.kind === 'lasher') {
        e.thick = frac(L.thicket, M.WOOD);
        if ((e.growT = (e.growT || 0) - DT) <= 0) { e.growT = 0.25; let n = 0;
          for (let k = 0; k < 60 && n < 10; k++) { const i = L.thicket[(this.rand() * L.thicket.length) | 0]; if (w.mat[i] !== M.EMPTY) continue; const x = i % w.w, y = (i / w.w) | 0;
            if (this.actors.some(a => !a.dead && Math.abs(x + 0.5 - a.x) < a.w / 2 + 1 && y >= a.y - a.h - 1 && y <= a.y)) continue; w.set(x, y, M.WOOD); n++; } }
      } else if (e.kind === 'mender') {
        let live = false;
        for (const b of L.beds) { if (b.dead) continue;
          let wet = 0; for (let x = b.x - 9; x <= b.x + 9; x++) { const m = w.get(x, b.y - 1); if (m === M.WATER) wet++; }
          if (frac(b.cells, M.MOSS) < 0.4 || wet > 9) { b.dead = true; this.burst(b.x, b.y - 2, 12, [[90, 120, 100], [60, 70, 66]], 50); continue; }
          if (Math.hypot(b.x - e.x, b.y - e.y) < 90) live = true; }
        if (live && !e.dead && e.hp < e.maxHp) { e.hp = Math.min(e.maxHp, e.hp + e.maxHp * 0.012 * DT); if (this.rand() < 0.15) this.burst(e.x, e.y - e.h / 2, 1, [[130, 240, 150]], 30); }
      }
    }
    championTick(e, p, aware, set, w) {
      const S = KData.champions.sig[e.kind];
      if (!S) return false;
      // after its attack it is spent for a moment: it stands (or hangs) still, and this is when to hit it
      if (e.open > 0) { e.open -= DT; e.vx *= Math.exp(-8 * DT); if (e.flying) e.vy *= Math.exp(-8 * DT); if (e.kind === 'delver') e.ghost = false; return true; }
      if (!e.sig) {
        if (!p || !aware) return false;
        e.sigT = (e.sigT ?? S.every * 0.6) - DT;
        if (e.sigT > 0 || ['windup', 'lunge', 'swoop', 'throw', 'leap'].includes(e.state)) return false;
        e.sig = { t: 0, left: e.hp < e.maxHp * S.rage ? S.rageCount : S.count, next: S.wind, an: Math.atan2(p.y - e.y, p.x - e.x), x: p.x, y: w.floorBelow(Math.round(p.x), Math.round(p.y - 6)) };
        set('windup'); this.sfx('stirs', e.x, e.y, 1.1); this.shake = Math.max(this.shake, 3);
      }
      const g = e.sig; g.t += DT; e.t += DT;
      e.vx *= Math.exp(-8 * DT); if (e.flying) e.vy *= Math.exp(-8 * DT);
      const done = () => { e.sig = null; e.sigT = S.every; e.open = S.open || 0; set('recover'); };
      if (e.kind === 'warden') {
        // Rockfall: it roars, then boulders drop from the roof round whoever it is fighting
        if (g.t < g.next) { if (this.rand() < 0.3) this.burst(e.x + (this.rand() - 0.5) * 30, e.y - e.h, 2, [[200, 190, 180], [150, 143, 138]], 80); return true; }
        const q = p || e, x = q.x + (this.rand() - 0.5) * S.spread, hit = w.ray(x, q.y - 12, 0, -1, 150), y = (hit.hit ? hit.y : q.y - 150) + 4;
        this.burst(x, y, 6, [[200, 190, 180], [150, 143, 138]], 60);
        this.projectiles.push({ kind: 'boulder', sp: { power: S.power, knock: 200, dig: 3, rubble: 5, vis: 1.2 }, key: 'earth+earth', owner: e, x, y, vx: 0, vy: 40, g: 380, age: 0 });
        this.sfx('earth', x, y, 0.6);
        g.next = g.t + S.gap; if (--g.left <= 0) done();
        return true;
      }
      if (e.kind === 'moth') {
        // Lantern burst: lines of light show where the lightning will go, then it goes
        const n = g.left, len = S.range, ends = [];
        for (let k = 0; k < n; k++) { const a = g.an + k * Math.PI * 2 / n, dx = Math.cos(a), dy = Math.sin(a), hit = w.ray(e.x, e.y - e.h / 2, dx, dy, len); ends.push([dx, dy, hit.hit ? hit.dist : len]); }
        if (g.t < g.next) {
          if (((g.t * 16) | 0) !== (((g.t - DT) * 16) | 0)) for (const [dx, dy, d] of ends) this.fx.push({ kind: 'beam', x0: e.x, y0: e.y - e.h / 2, x1: e.x + dx * d, y1: e.y - e.h / 2 + dy * d, t: 0, T: 0.1, color: [150 + 100 * g.t / S.wind, 150 + 80 * g.t / S.wind, 255], wide: 0.7 });
          return true;
        }
        for (const [dx, dy, d] of ends) {
          this.fx.push({ kind: 'bolt', pts: this.jagged(e.x, e.y - e.h / 2, e.x + dx * d, e.y - e.h / 2 + dy * d), t: 0, T: 0.22, color: [220, 200, 255], wide: 1.6 });
          for (const q of this.players) { if (q.dead) continue; const rx = q.x - e.x, ry = (q.y - q.h / 2) - (e.y - e.h / 2), along = rx * dx + ry * dy, off = Math.abs(rx * dy - ry * dx); if (along > 0 && along < d + 4 && off < 8) this.hurt(q, S.power, dx * 140, dy * 140 - 30, 'bolt', e, 'lightning+lightning'); }
        }
        this.sfx('bolt', e.x, e.y, 1); this.shake = Math.max(this.shake, 3);
        done();
        return true;
      }
      if (e.kind === 'delver') {
        // Eruption: the floor where you stood shakes, then it bursts up through it
        if (g.t < g.next) { if (this.rand() < 0.6) this.burst(g.x + (this.rand() - 0.5) * S.radius, g.y, 2, [[184, 140, 128], [132, 84, 100]], 90); this.shake = Math.max(this.shake, 1.5); return true; }
        e.x = g.x; e.y = g.y - 2; e.vx = 0; e.vy = -210; e.ghost = false; e.grounded = false;
        w.explode(g.x, g.y - 4, 10);
        this.fx.push({ kind: 'ring', x: g.x, y: g.y - 4, r0: 4, r1: S.radius, t: 0, T: 0.3, color: [220, 180, 150] });
        for (const q of this.players) { if (q.dead) continue; const d = Math.hypot(q.x - g.x, (q.y - q.h / 2) - (g.y - 6)); if (d < S.radius) this.hurt(q, S.power, Math.sign(q.x - g.x || 1) * 160, -230, 'slam', e, 'earth+earth'); }
        for (const a of [-2.5, -2.0, -1.57, -1.14, -0.64]) this.projectiles.push({ kind: 'boulder', sp: { power: 14, knock: 120, dig: 2, rubble: 3, vis: 0.8 }, key: 'earth+earth', owner: e, x: g.x, y: g.y - 10, vx: Math.cos(a) * 130, vy: Math.sin(a) * 190, g: 380, age: 0 });
        this.sfx('explosion', g.x, g.y, 0.9); this.shake = Math.max(this.shake, 5);
        if (--g.left <= 0) { done(); return true; }
        const q = p || e; g.x = q.x; g.y = w.floorBelow(Math.round(q.x), Math.round(q.y - 6)); g.next = g.t + S.gap;
        return true;
      }
      if (e.kind === 'boar') {
        // Stampede: it paws, charges, turns and charges again
        if (g.t < g.next) { if (g.run > 0) { g.run -= DT; e.vx = e.dir * S.speed; if (!e.hit) for (const q of this.players) if (!q.dead && Math.abs(q.x - e.x) < (q.w + e.w) / 2 && Math.abs((q.y - q.h / 2) - (e.y - e.h / 2)) < (q.h + e.h) / 2) { this.hurt(q, S.power, e.dir * 260, -110, 'bite', e, null); e.hit = true; } } else e.state = 'windup'; return true; }
        if (g.left <= 0) { done(); return true; }
        const q = p || e; e.dir = Math.sign(q.x - e.x) || e.dir || 1; e.hit = false; g.run = S.time; e.state = 'lunge'; this.sfx('whoosh', e.x, e.y, 0.8);
        g.left--; g.next = g.t + S.time + S.gap;
        return true;
      }
      if (e.kind === 'lasher') {
        // Thrash: a line shows where the vine will strike, then it strikes; several in a row
        const my = e.y - e.h * 0.7;
        if (!g.line) { const q = p || e, dx = q.x - e.x, dy = (q.y - q.h / 2) - my, d = Math.hypot(dx, dy) || 1; g.line = [dx / d, dy / d]; }
        const [dx, dy] = g.line, hit = w.ray(e.x, my, dx, dy, S.range), len = hit.hit ? hit.dist : S.range;
        if (g.t < g.next) { if (((g.t * 16) | 0) !== (((g.t - DT) * 16) | 0)) this.fx.push({ kind: 'beam', x0: e.x, y0: my, x1: e.x + dx * len, y1: my + dy * len, t: 0, T: 0.1, color: [110, 200, 110], wide: 0.6 }); return true; }
        this.fx.push({ kind: 'beam', x0: e.x, y0: my, x1: e.x + dx * len, y1: my + dy * len, t: 0, T: 0.18, color: [200, 255, 190], wide: 2.2 });
        for (const q of this.players) { if (q.dead) continue; const rx = q.x - e.x, ry = (q.y - q.h / 2) - my, along = rx * dx + ry * dy, off = Math.abs(rx * dy - ry * dx); if (along > 0 && along < len + 4 && off < 8) this.hurt(q, S.power, dx * 170, dy * 120 - 60, 'slam', e, 'earth+earth'); }
        this.sfx('whoosh', e.x, e.y, 0.9);
        g.line = null; g.next = g.t + S.gap + S.wind * 0.6; if (--g.left <= 0) done();
        return true;
      }
      if (e.kind === 'mender') {
        // Bloom: it gathers itself for a while, mending. Hurt it enough in that time and it breaks off, dazed; if not, it bursts
        const cy = e.y - e.h / 2;
        if (g.hp0 == null) g.hp0 = e.hp;
        if (g.hp0 - e.hp > e.maxHp * S.breakAt) { this.burst(e.x, cy, 14, [[130, 240, 150], [255, 255, 255]], 120); this.sfx('crumble', e.x, e.y, 0.8); e.sig = null; e.sigT = S.every; e.open = S.open; set('recover'); return true; }
        if (g.t < g.next) {
          e.hp = Math.min(e.maxHp, e.hp + e.maxHp * S.heal / S.wind * DT); g.hp0 = Math.min(e.maxHp, g.hp0 + e.maxHp * S.heal / S.wind * DT);
          if (((g.t * 6) | 0) !== (((g.t - DT) * 6) | 0)) this.fx.push({ kind: 'ring', x: e.x, y: cy, r0: S.radius, r1: S.radius * (1 - g.t / S.wind) + 6, t: 0, T: 0.2, color: [130, 240, 150] });
          return true;
        }
        for (const q of this.players) { if (q.dead) continue; const dx = q.x - e.x, dy = (q.y - q.h / 2) - cy, d = Math.hypot(dx, dy) || 1; if (d < S.radius) this.hurt(q, S.power, dx / d * 220, dy / d * 150 - 60, 'explosion', e, 'earth+earth'); }
        this.fx.push({ kind: 'ring', x: e.x, y: cy, r0: 6, r1: S.radius, t: 0, T: 0.3, color: [190, 255, 200] });
        this.sfx('explosion', e.x, e.y, 0.8); this.shake = Math.max(this.shake, 4);
        e.sig = null; e.sigT = S.every; set('recover');
        return true;
      }
      if (e.kind === 'shade') {
        // Reflections: a shimmer beside you, it is there, it slashes; and again from the other side
        if (g.t < g.next) { if (g.to && this.rand() < 0.6) this.burst(g.to.x, g.to.y - 6, 1, [[190, 150, 255], [120, 90, 200]], 40); if (!g.to && e.lair && e.mirrors && e.mirrors.length) { const q = p || e; let m = e.mirrors[0]; for (const o of e.mirrors) if (Math.hypot(o.x - q.x, o.y - q.y) < Math.hypot(m.x - q.x, m.y - q.y)) m = o; g.to = w.standSpot(m.x + (q.x > m.x ? 8 : -8), m.y - 2, e.h + 2) || { x: m.x, y: m.y + 5 }; }   // v1.47: out of a crystal in its hall
          if (!g.to) { const q = p || e, side = g.left % 2 ? 1 : -1; g.to = w.standSpot(q.x + side * 15, q.y - 4, e.h + 2) || w.standSpot(q.x - side * 15, q.y - 4, e.h + 2) || { x: e.x, y: e.y }; e.state = 'fade'; } return true; }
        e.x = g.to.x; e.y = g.to.y; e.vx = e.vy = 0; e.state = 'windup'; g.to = null;
        for (const q of this.players) if (!q.dead && Math.abs(q.x - e.x) < 20 && Math.abs(q.y - e.y) < 18) this.hurt(q, S.power, Math.sign(q.x - e.x || 1) * 150, -70, 'bite', e, null);
        this.sfx('whoosh', e.x, e.y, 0.7);
        g.next = g.t + S.gap; if (--g.left <= 0) done();
        return true;
      }
      if (e.kind === 'urchin') {
        // Spiral: it swells, then throws ring after ring of spines, each turned a little from the last
        if (g.t < g.next) return true;
        const E = KData.enemies.urchin;
        for (let k = 0; k < S.spikes; k++) { const a = g.left * 0.26 + k * Math.PI * 2 / S.spikes; this.shard(e, e.x + Math.cos(a) * (e.w / 2 + 1), e.y - e.h / 2 + Math.sin(a) * (e.h / 2 + 1), a, E.speed, S.power, 170); }
        this.sfx('spear', e.x, e.y, 0.9);
        g.next = g.t + S.gap; if (--g.left <= 0) done();
        return true;
      }
      if (e.kind === 'wraith') {
        // Ash bloom: a ring of embers shows how far it will reach, then everything inside burns
        const cy = e.y - e.h / 2;
        if (g.t < g.next) { if (((g.t * 6) | 0) !== (((g.t - DT) * 6) | 0)) this.fx.push({ kind: 'ring', x: e.x, y: cy, r0: S.radius, r1: S.radius, t: 0, T: 0.2, color: [255, 150, 70] }); return true; }
        for (const q of this.players) { if (q.dead) continue; const dx = q.x - e.x, dy = (q.y - q.h / 2) - cy, d = Math.hypot(dx, dy) || 1; if (d < S.radius) this.hurt(q, S.power, dx / d * 200, dy / d * 140 - 60, 'burn', e, 'fire+fire'); }
        this.fx.push({ kind: 'ring', x: e.x, y: cy, r0: 6, r1: S.radius, t: 0, T: 0.3, color: [255, 190, 110] });
        this.fx.push({ kind: 'flash', x: e.x, y: cy, r: S.radius + 14, t: 0, T: 0.22, color: [255, 160, 80] });
        this.burst(e.x, cy, 26, [[255, 200, 120], [200, 190, 180]], 150);
        this.sfx('explosion', e.x, e.y, 0.9); this.shake = Math.max(this.shake, 4);
        g.next = g.t + S.gap; if (--g.left <= 0) done();
        return true;
      }
      return false;
    }

    // v1.51 (plan step 8): the other golem. It keeps about 70 from you, faces you, and every 1.5 s its eyes flare for
    // half a second (the warning), then it casts: a fan of three stone shards at you, or a lobbed boulder, in turn. It
    // jumps what it cannot walk over. Beaten, it gives a Legendary runestone and its look (the Hollow finish) for good.
    tick_hollow(e, E, p, aware, see, set, slow, w) {
      e.t += DT;
      if (!p || !aware) { e.vx *= Math.exp(-6 * DT); return; }
      const dx = p.x - e.x, d = Math.abs(dx); e.facing = Math.sign(dx) || e.facing;
      const want = d > E.keep + 20 ? Math.sign(dx) : d < E.keep - 20 ? -Math.sign(dx) : 0;
      e.vx += (want * E.walk * slow - e.vx) * Math.min(1, 6 * DT);
      if (want && e.grounded && this.collides(e, e.x + want * 3, e.y - 1)) e.vy = -230;
      if (e.state !== 'windup' && e.t > E.every) { set('windup'); e.cast = (e.cast || 0) + 1; this.sfx('warnWarden', e.x, e.y, 0.7); }
      if (e.state === 'windup' && e.t > E.wind) {
        const cy = e.y - e.h * 0.6, an = Math.atan2((p.y - p.h / 2) - cy, dx);
        if (e.cast % 2) { for (const k of [-0.18, 0, 0.18]) this.shard(e, e.x + e.facing * 5, cy, an + k, E.shardSpeed, E.power, 220); this.sfx('spear', e.x, e.y, 0.8); }
        else { const v = this.lobAt(e.x, cy, p.x, p.y - 4, 200, 380); this.projectiles.push({ kind: 'boulder', sp: { power: E.power * 1.3, knock: 180, dig: 3, rubble: 2, vis: 1 }, key: 'earth+earth', owner: e, x: e.x, y: cy, vx: v.vx, vy: v.vy, g: 380, age: 0 }); this.sfx('earth', e.x, e.y, 0.7); }
        set('patrol'); e.t = 0;
      }
    }
    // Glowmoth: drifts near home; aware, it hovers off to one side above you,
    // glows (the warning), swoops, then flutters away.
    tick_moth(e, E, p, aware, see, set, slow, w) {
      const steer = (tx, ty, speed, rate) => {
        const dx = tx - e.x, dy = ty - e.y, d = Math.hypot(dx, dy) || 1;
        e.vx += (dx / d * speed - e.vx) * Math.min(1, rate * DT); e.vy += (dy / d * speed - e.vy) * Math.min(1, rate * DT);
      };
      switch (e.state) {
        case 'idle':
          steer(e.home.x + Math.sin(this.time * 0.7 + e.id) * 20, e.home.y + Math.cos(this.time * 0.9 + e.id) * 10, E.fly * 0.5 * slow, 2);
          if (aware) set('chase');
          break;
        case 'chase': {
          if (!aware) { set('idle'); break; }
          const side = e.x < p.x ? -1 : 1, tx = p.x + side * 40, ty = p.y - p.h - 28;
          steer(tx, ty, E.fly * slow, 3);
          if (see && Math.hypot(e.x - tx, e.y - ty) < 16 && e.t > 0.6) { set('windup'); this.sfx('warnMoth', e.x, e.y); }
          break;
        }
        case 'windup':
          if (!p) { set('recover'); break; }
          e.vx *= Math.exp(-6 * DT); e.vy *= Math.exp(-6 * DT);
          if (e.t > E.windup / Math.sqrt(slow)) {
            const dx = p.x - e.x, dy = (p.y - p.h / 2) - e.y, d = Math.hypot(dx, dy) || 1;
            e.vx = dx / d * E.swoop * Math.sqrt(slow); e.vy = dy / d * E.swoop * Math.sqrt(slow); e.hit = false; set('swoop');
          }
          break;
        case 'swoop':
          this.contactHit(e, E);
          if (e.t > E.swoopTime) set('recover');
          break;
        case 'recover':
          steer(e.x + (e.x < (p ? p.x : e.x) ? -30 : 30), e.y - 40, E.fly * slow, 2.5);
          if (e.t > E.recover) set(aware ? 'chase' : 'idle');
          break;
        default: set('idle');
      }
      e.facing = e.vx >= 0 ? 1 : -1;
    }

    // Delver: inside dirt it swims towards you (no collision); close by it
    // bursts out, winds up and bites, then dives back into the ground.
    tick_delver(e, E, p, aware, see, set, slow, w) {
      const inDirt = this.inDiggable(e);
      switch (e.state) {
        case 'idle':
        case 'chase': {
          // only a delver inside the ground swims through it; above ground it walks until it can dive
          if (!inDirt && e.t > 0.6) { e.ghost = false; set('out'); break; }   // (0.6 s to sink in after a dive)
          e.ghost = true;
          if (!aware) { e.vx *= 0.9; e.vy *= 0.9; break; }
          // head for a spot just under the ground beside you, on the side it is coming from
          const side = e.x < (e.knownX ?? p.x) ? -1 : 1;
          const tx = (e.knownX ?? p.x) + side * 26, ty = p.y + 7, dx = tx - e.x, dy = ty - e.y, d = Math.hypot(dx, dy) || 1;
          let vx = dx / d * E.dig * slow, vy = dy / d * E.dig * slow;
          // stay inside the ground until close
          const nx = e.x + vx * DT * 4, ny = e.y + vy * DT * 4;
          if (!this.diggableAt(nx, ny - e.h / 2) && d > E.emergeRange) { vx *= 0.2; vy = this.diggableAt(e.x, e.y - e.h / 2 + 4) ? 20 : vy; }
          e.vx = vx; e.vy = vy;
          if (d < 10 && p && Math.abs(p.x - e.x) < E.emergeRange + 10) { set('emerge'); this.sfx('warnDelver', e.x, e.y); }

          break;
        }
        case 'emerge': {
          // burst up out of the ground and stand on it
          w.explode(e.x, e.y - e.h / 2, 7);
          let y = Math.round(e.y);
          for (let k = 0; k < 30 && this.collides(e, e.x, y); k++) y--;
          e.y = y;
          this.burst(e.x, e.y - e.h / 2, 16, [[184, 140, 128], [132, 84, 100]], 120);
          e.ghost = false; e.vx = 0; e.vy = -80; this.shake = Math.max(this.shake, 1.5);
          set('windup');
          break;
        }
        case 'windup':
          e.vx *= Math.exp(-10 * DT);
          if (p && e.t > E.windup / Math.sqrt(slow)) {
            const dx = p.x - e.x, dy = (p.y - p.h / 2) - (e.y - e.h / 2), d = Math.hypot(dx, dy) || 1;
            e.dir = Math.sign(dx) || 1; e.vx = dx / d * E.lunge * Math.sqrt(slow); e.vy = Math.min(-90, dy / d * E.lunge); e.hit = false; set('lunge');
          }
          break;
        case 'lunge':
          this.contactHit(e, E);
          if (e.t > 0.45) set('out');
          break;
        case 'out':
          // above ground: head down into the nearest dirt and dive back in
          e.ghost = false;
          if (e.grounded && this.diggableAt(e.x, e.y + 3)) { if (e.t > E.surface) { e.ghost = true; e.vy = 40; set('chase'); } }
          else if (e.grounded && p) e.vx = Math.sign(p.x - e.x) * 30 * slow;
          if (e.t > 6 && this.diggableAt(e.x, e.y + 3)) { e.ghost = true; e.vy = 40; set('chase'); }
          break;
        default: set('chase');
      }
      e.facing = e.vx >= 0 ? 1 : -1;
    }
    diggableAt(x, y) { const m = this.world.get(Math.round(x), Math.round(y)); return m === M.DIRT || m === M.EARTH || m === M.MOSS || m === M.MUD || m === M.CRYSTAL; }
    inDiggable(e) { return this.diggableAt(e.x, e.y - e.h / 2) || this.diggableAt(e.x - 4, e.y - 2) || this.diggableAt(e.x + 4, e.y - 2); }

    // Cinder spitter: set in a wall; when it sees you in range it glows, then
    // lobs a glob of magma on an arc that lands on you. If its wall is dug
    // away, it falls.
    tick_spitter(e, E, p, aware, see, set, slow, w) {
      if (e.anchored) {
        e.vx = e.vy = 0;
        let held = false;
        for (let k = -6; k <= 6 && !held; k += 2) if (SOLID[w.get(Math.round(e.x - e.face * 7), Math.round(e.y - 5 + k))] || SOLID[w.get(Math.round(e.x), Math.round(e.y + 1))]) held = true;
        if (!held) e.anchored = false;
      }
      if (p) e.face = Math.sign(p.x - e.x) || e.face;
      e.fireT -= DT * slow;
      const wasCharging = e.charging;
      e.charging = e.fireT < 0.5;
      if (e.charging && !wasCharging && see) this.sfx('warnSpitter', e.x, e.y);
      if (e.fireT <= 0) {
        e.fireT = E.every;
        if (!p || !see || Math.hypot(p.x - e.x, p.y - e.y) > E.range) return;
        const mx = e.x + e.face * 5, my = e.y - 7;
        const g = 380, { vx, vy } = this.lobAt(mx, my, p.x, p.y - 6, E.speed, g, p);   // reaches, and leads you if you are moving
        const sp = { power: E.power, count: E.glob, mat: 'MAGMA' };
        this.projectiles.push({ kind: 'blob', sp, key: 'earth+fire', owner: e, x: mx, y: my, vx, vy, g, age: 0 });
        this.sfx('magma', mx, my, 0.6);
        this.burst(mx, my, 6, [[255, 168, 64], [255, 120, 40]], 60);
      }
    }

    // Slate warden: walks to you, raises its arms (the warning), slams the
    // ground: a shockwave around it. Big hits barely stagger it.
    tick_warden(e, E, p, aware, see, set, slow, w) {
      const toward = (v, target, rate) => v + Math.sign(target - v) * Math.min(Math.abs(target - v), rate * DT);
      switch (e.state) {
        case 'idle':
          if (e.grounded) e.vx = toward(e.vx, 0, 200);
          if (aware) set('chase');
          break;
        case 'chase':
          if (!aware) { set('idle'); break; }
          e.dir = Math.sign((e.knownX ?? p.x) - e.x) || 1;
          if (e.grounded) {
            e.vx = toward(e.vx, e.dir * E.walk * slow, 300);
            const fx = Math.round(e.x + e.dir * (e.w / 2 + 1));
            if (SOLID[w.get(fx, Math.round(e.y - 3))] && SOLID[w.get(fx, Math.round(e.y - 6))] && this.time - (e.jumpedAt || -9) > 0.6) { e.vy = -150; e.jumpedAt = this.time; }
          }
          if (p && e.grounded && Math.abs(p.x - e.x) < E.slamRange && Math.abs(p.y - e.y) < 24) { set('windup'); this.sfx('warnWarden', e.x, e.y); }
          else if (p && see && e.grounded && (e.throwT = (e.throwT ?? 1.5) - DT) <= 0) {
            // at range it hurls a boulder instead of walking into your spells
            const d = Math.hypot(p.x - e.x, p.y - e.y);
            if (d > E.throwNear && d < E.throwFar) { set('throw'); this.sfx('warnWarden', e.x, e.y, 0.7); }
          }
          break;
        case 'throw':
          e.vx *= Math.exp(-10 * DT);
          if (p) e.dir = Math.sign(p.x - e.x) || e.dir;
          if (e.t > E.throwWind / Math.sqrt(slow)) {
            if (p) {
              const v = this.lobAt(e.x + e.dir * 6, e.y - e.h, p.x, p.y - 6, E.throwSpeed, 380, p);
              this.projectiles.push({ kind: 'boulder', sp: { power: E.throwPower, knock: 220, dig: 4, rubble: 8, vis: 1.3 * (e.champion ? 1.5 : 1) }, key: 'earth+earth', owner: e, x: e.x + e.dir * 6, y: e.y - e.h, vx: v.vx, vy: v.vy, g: 380, age: 0 });
              this.sfx('earth', e.x, e.y, 0.8);
            }
            e.throwT = E.throwEvery; set('recover');
          }
          break;
        case 'windup':
          e.vx *= Math.exp(-10 * DT);
          if (e.t > E.windup / Math.sqrt(slow)) {
            // the slam
            for (const a of this.actors) {
              if (a === e || a.dead || a.kind !== 'player') continue;
              const d = Math.hypot(a.x - e.x, (a.y - a.h / 2) - (e.y - 4));
              if (d < E.radius) this.hurt(a, E.power * (1 - d / E.radius * 0.5), Math.sign(a.x - e.x) * E.knock * 0.6, -E.knock, 'slam', e, 'earth+earth');
            }
            w.explode(e.x, e.y + 2, 4);
            this.sfx('slam', e.x, e.y);
            this.fx.push({ kind: 'ring', x: e.x, y: e.y - 2, r0: 4, r1: E.radius, t: 0, T: 0.3, color: [200, 190, 180] });
            this.burst(e.x, e.y - 2, 20, [[150, 143, 138], [184, 140, 128]], 140);
            this.shake = Math.max(this.shake, 3);
            // and a wave runs out along the floor both ways: jump it
            for (const dir of [-1, 1]) this.waves.push({ x: e.x + dir * 10, y: e.y, dir, t: E.waveTime, owner: e, power: E.wavePower, speed: E.waveSpeed, hit: new Set() });
            set('recover');
          }
          break;
        case 'recover':
          e.vx *= Math.exp(-8 * DT);
          if (e.t > E.recover) set(aware ? 'chase' : 'idle');
          break;
        default: set('idle');
      }
      e.facing = e.dir || 1;
    }

    // the velocity that throws something from (x, y) to land on (tx, ty) at speed v under gravity g:
    // the lower of the two arcs that reach, or 45 degrees if it is out of reach
    // A throw on a falling arc from (x, y) to (tx, ty), on the lower of the two arcs that reach it. v.0.80: when
    // the target is out of reach at speed v it throws just hard enough to get there (it used to fall short past about
    // v²/g), and given q (who it is thrown at) it aims where q will be when the throw lands.
    lobAt(x, y, tx, ty, v, g, q) {
      const solve = (TX, TY) => {
        const dx = TX - x, dy = TY - y, need = Math.sqrt(Math.max(1, g * (-dy + Math.hypot(dx, dy)))) * 1.06;
        const V = Math.max(v, need), disc = V * V * V * V - g * (g * dx * dx - 2 * dy * V * V);   // dy is downwards here; the formula wants height upwards (it had the wrong sign before v0.80)
        // a target well above is reached on the high arc, coming down onto it, not rising into the ledge it stands on
        const hi = dy < -16 ? 1 : -1, an = disc >= 0 ? Math.atan2(V * V + hi * Math.sqrt(disc), g * Math.abs(dx)) : Math.PI / 4;
        const vx = Math.cos(an) * V * Math.sign(dx || 1), vy = -Math.sin(an) * V;
        return { vx, vy, t: Math.abs(dx) / Math.max(20, Math.abs(vx)) };
      };
      let s = solve(tx, ty);
      if (q) for (let k = 0; k < 2; k++) { const lead = Math.min(1.2, s.t); s = solve(tx + (q.vx || 0) * lead, ty + (q.grounded ? 0 : (q.vy || 0) * lead * 0.5)); }
      return s;
    }
    // a warden's ground wave: it follows the floor and hits a golem standing in its way
    updateWaves() {
      if (!this.waves.length) return;
      const w = this.world;
      for (const s of this.waves) {
        s.t -= DT; s.x += s.dir * s.speed * DT;
        let y = Math.round(s.y); for (let k = 0; k < 6 && SOLID[w.get(Math.round(s.x), y)]; k++) y--; for (let k = 0; k < 8 && !SOLID[w.get(Math.round(s.x), y + 1)]; k++) y++;
        if (SOLID[w.get(Math.round(s.x), y)] || !SOLID[w.get(Math.round(s.x), y + 1)]) { s.t = 0; continue; }   // a wall or a drop ends it
        s.y = y;
        if (this.rand() < 0.7) this.burst(s.x, s.y, 2, [[200, 190, 180], [150, 143, 138]], 70);
        for (const q of this.players) if (!q.dead && !s.hit.has(q) && q.grounded && Math.abs(q.x - s.x) < 7 && Math.abs(q.y - s.y) < 8) { s.hit.add(q); this.hurt(q, s.power, s.dir * 90, -170, 'slam', s.owner, 'earth+earth'); }
      }
      this.waves = this.waves.filter(s => s.t > 0);
    }

    // Shard slinger: keeps a middle distance, backing off if you close in, and hurls a stone shard
    // on an arc after raising its arm (the warning).
    tick_slinger(e, E, p, aware, see, set, slow, w) {
      const toward = (v, target, rate) => v + Math.sign(target - v) * Math.min(Math.abs(target - v), rate * DT);
      e.fireT = (e.fireT ?? 1) - DT * slow;
      switch (e.state) {
        case 'idle': if (e.grounded) e.vx = toward(e.vx, 0, 200); if (aware) set('chase'); break;
        case 'chase': {
          if (!aware || !p) { set('idle'); break; }
          const dx = p.x - e.x, d = Math.abs(dx);
          e.dir = Math.sign(dx) || 1;
          let want = d > E.far ? e.dir : d < E.near ? -e.dir : 0;
          // never back off a ledge or into a wall
          if (want) { const fx = Math.round(e.x + want * (e.w / 2 + 2)); if (SOLID[w.get(fx, Math.round(e.y - 4))] || !SOLID[w.get(fx, Math.round(e.y + 6))] && !SOLID[w.get(fx, Math.round(e.y + 2))]) want = 0; }
          if (e.grounded) e.vx = toward(e.vx, want * E.walk * slow, 300);
          if (see && e.fireT <= 0 && Math.hypot(dx, p.y - e.y) < E.range) { set('windup'); this.sfx('warnSpitter', e.x, e.y, 0.7); }
          break;
        }
        case 'windup':
          e.vx *= Math.exp(-10 * DT);
          if (p) e.dir = Math.sign(p.x - e.x) || e.dir;
          if (e.t > E.windup / Math.sqrt(slow)) {
            if (p) {
              const mx = e.x + e.dir * 5, my = e.y - e.h, v = this.lobAt(mx, my, p.x, p.y - 6, E.speed, 380, p);
              this.projectiles.push({ kind: 'boulder', sp: { power: E.power, knock: E.knock, dig: 2, rubble: 0, vis: 0.7 }, key: 'earth+earth', owner: e, x: mx, y: my, vx: v.vx, vy: v.vy, g: 380, age: 0 });
              this.sfx('spear', mx, my, 0.6);
            }
            e.fireT = E.every; set('chase');
          }
          break;
        default: set('idle');
      }
      e.facing = e.dir || 1;
    }

    // Stormwisp: hovers to one side out of reach; takes aim along a line you can see (the
    // warning), then fires lightning down that line. It does not track you while it aims.
    tick_wisp(e, E, p, aware, see, set, slow, w) {
      const steer = (tx, ty, speed, rate) => { const dx = tx - e.x, dy = ty - e.y, d = Math.hypot(dx, dy) || 1; e.vx += (dx / d * speed - e.vx) * Math.min(1, rate * DT); e.vy += (dy / d * speed - e.vy) * Math.min(1, rate * DT); };
      e.fireT = (e.fireT ?? 1.5) - DT * slow;
      switch (e.state) {
        case 'idle':
          steer(e.home.x + Math.sin(this.time * 0.6 + e.id) * 24, e.home.y + Math.cos(this.time * 0.8 + e.id) * 12, E.fly * 0.5 * slow, 2);
          if (aware) set('chase');
          break;
        case 'chase': {
          if (!aware || !p) { set('idle'); break; }
          const side = e.x < p.x ? -1 : 1;
          steer(p.x + side * E.keep + Math.sin(this.time * 1.3 + e.id) * 18, p.y - p.h - 30 + Math.cos(this.time * 1.7 + e.id) * 12, E.fly * slow, 2.5);
          if (see && e.fireT <= 0 && Math.hypot(p.x - e.x, p.y - e.y) < E.range) {
            const dx = p.x - e.x, dy = (p.y - p.h / 2) - e.y, d = Math.hypot(dx, dy) || 1;
            e.aimX = dx / d; e.aimY = dy / d; set('windup'); this.sfx('warnMoth', e.x, e.y, 0.8);
          }
          break;
        }
        case 'windup': {
          e.vx *= Math.exp(-6 * DT); e.vy *= Math.exp(-6 * DT);
          const hit = w.ray(e.x, e.y, e.aimX, e.aimY, E.range), ex = hit.hit ? hit.x : e.x + e.aimX * E.range, ey = hit.hit ? hit.y : e.y + e.aimY * E.range;
          // the line it will fire down, brightening as it charges
          if (((e.t * 20) | 0) !== (((e.t - DT) * 20) | 0)) this.fx.push({ kind: 'beam', x0: e.x, y0: e.y, x1: ex, y1: ey, t: 0, T: 0.09, color: [90 + 120 * Math.min(1, e.t / E.aim), 120 + 100 * Math.min(1, e.t / E.aim), 255], wide: 0.6 });
          if (e.t > E.aim / Math.sqrt(slow)) {
            this.fx.push({ kind: 'bolt', pts: this.jagged(e.x, e.y, ex, ey), t: 0, T: 0.2, color: [190, 230, 255], wide: 1.5 });
            this.fx.push({ kind: 'flash', x: ex, y: ey, r: 14, t: 0, T: 0.15, color: [190, 230, 255] });
            const len = Math.hypot(ex - e.x, ey - e.y);
            for (const q of this.players) {
              if (q.dead) continue;
              const rx = q.x - e.x, ry = (q.y - q.h / 2) - e.y, along = rx * e.aimX + ry * e.aimY, off = Math.abs(rx * e.aimY - ry * e.aimX);
              if (along > 0 && along < len + 4 && off < 7) this.hurt(q, E.power, e.aimX * E.knock, e.aimY * E.knock - 30, 'bolt', e, 'lightning+lightning');
            }
            this.sfx('bolt', e.x, e.y, 0.8);
            e.fireT = E.every; set('chase');
          }
          break;
        }
        default: set('idle');
      }
      e.facing = p && p.x < e.x ? -1 : 1;
    }

    // Mirehopper: crouches (the warning), leaps at you in an arc, bites if it lands on you, and
    // spatters mud where it comes down.
    tick_frog(e, E, p, aware, see, set, slow, w) {
      switch (e.state) {
        case 'idle': if (e.grounded) e.vx *= Math.exp(-10 * DT); if (aware) set('chase'); break;
        case 'chase':
          if (!aware || !p) { set('idle'); break; }
          if (e.grounded) { e.vx *= Math.exp(-12 * DT); e.dir = Math.sign(p.x - e.x) || 1; if (e.t > E.rest / slow) { set('windup'); if (see) this.sfx('warnCrawler', e.x, e.y, 0.8); } }
          break;
        case 'windup':
          e.vx *= Math.exp(-12 * DT);
          if (e.t > E.crouch) {
            const d = p ? Math.abs(p.x - e.x) : 60, up = p ? Math.max(0, e.y - p.y) : 0;
            e.vx = e.dir * Math.min(E.hop * 1.5, Math.max(E.hop * 0.6, d * 1.6)) * slow; e.vy = -(E.lift + Math.min(90, up * 1.4)) * Math.sqrt(slow);
            e.grounded = false; e.hit = false; set('leap');
          }
          break;
        case 'leap':
          this.contactHit(e, E);
          if (e.grounded && e.t > 0.15) {
            for (let k = 0; k < E.mud; k++) this.parts.push({ x: e.x + (this.rand() - 0.5) * 8, y: e.y - 2, vx: (this.rand() - 0.5) * 130, vy: -50 - this.rand() * 70, g: 300, mat: M.MUD, life: 2, owner: e });
            this.sfx('mud', e.x, e.y, 0.6);
            set('chase');
          } else if (e.t > 2.5) set('chase');
          break;
        default: set('idle');
      }
      e.facing = e.dir || 1;
    }

    // Cinder imp: runs straight at you, hopping over steps; in reach it flares for a moment (the
    // warning) and bursts, leaving fire. It is gone either way.
    tick_imp(e, E, p, aware, see, set, slow, w) {
      switch (e.state) {
        case 'idle': if (e.grounded) e.vx *= Math.exp(-10 * DT); if (aware) set('chase'); break;
        case 'chase': {
          if (!aware || !p) { set('idle'); break; }
          e.dir = Math.sign((see ? p.x : e.knownX ?? p.x) - e.x) || 1;
          if (e.grounded) {
            e.vx += (e.dir * E.run * slow - e.vx) * Math.min(1, 8 * DT);
            const fx = Math.round(e.x + e.dir * (e.w / 2 + 1));
            if (SOLID[w.get(fx, Math.round(e.y - 3))] && this.time - (e.jumpedAt || -9) > 0.4) { e.vy = -165; e.jumpedAt = this.time; }
            else if (p.y < e.y - 14 && Math.abs(p.x - e.x) < 40 && this.time - (e.jumpedAt || -9) > 0.7) { e.vy = -175; e.jumpedAt = this.time; }
          }
          if (Math.hypot(p.x - e.x, (p.y - p.h / 2) - (e.y - e.h / 2)) < E.fuseRange) { set('windup'); this.sfx('warnSpitter', e.x, e.y); }
          break;
        }
        case 'windup':
          e.vx *= Math.exp(-6 * DT);
          if (e.t > E.fuse) {
            for (const q of this.players) { if (q.dead) continue; const d = Math.hypot(q.x - e.x, (q.y - q.h / 2) - (e.y - e.h / 2)); if (d < E.radius) this.hurt(q, E.power * (1 - d / E.radius * 0.5), Math.sign(q.x - e.x) * E.knock * 0.7, -E.knock * 0.6, 'explosion', e, 'fire+fire'); }
            w.explode(e.x, e.y - 4, 7, { fire: 0.5 });
            this.fx.push({ kind: 'ring', x: e.x, y: e.y - 4, r0: 3, r1: E.radius, t: 0, T: 0.25, color: [255, 170, 80] });
            this.fx.push({ kind: 'flash', x: e.x, y: e.y - 4, r: 36, t: 0, T: 0.2, color: [255, 150, 60] });
            this.burst(e.x, e.y - 4, 22, [[255, 200, 120], [255, 130, 50]], 150);
            this.sfx('explosion', e.x, e.y, 0.9); this.shake = Math.max(this.shake, 3);
            e.lastHitBy = null; this.kill(e);
          }
          break;
        default: set('idle');
      }
      e.facing = e.dir || 1;
    }

    // Something hits or leaves the water: drops are thrown up from the surface (real water, lifted out
    // and falling back, so none is made or lost), a ring spreads, and it is heard. `speed` sets the size.
    splash(x, y, speed, by, width = 6) {
      if (speed < WATER.splashFrom) return;
      const w = this.world, ix = Math.round(x), n = Math.min(WATER.splashMax, Math.floor(speed / 20)), half = Math.max(3, Math.round(width / 2) + 2);
      let sy = Math.round(y);
      for (let k = 0; k < 30 && w.get(ix, sy) !== M.WATER; k++) sy++;
      for (let k = 0; k < 40 && w.get(ix, sy - 1) === M.WATER; k++) sy--;
      if (w.get(ix, sy) !== M.WATER) return;
      let took = 0;
      for (let k = 0; k <= half * 2 && took < n; k++) {
        const dx = (k % 2 ? 1 : -1) * Math.ceil(k / 2), cx = ix + dx; let cy = sy - 2;
        while (cy < sy + 3 && w.get(cx, cy) !== M.WATER) cy++;
        if (w.get(cx, cy) !== M.WATER || w.get(cx, cy - 1) !== M.EMPTY) continue;
        w.set(cx, cy, M.EMPTY);
        this.parts.push({ x: cx + 0.5, y: cy - 1, vx: dx * 10 + (this.rand() - 0.5) * 34, vy: -speed * (0.3 + this.rand() * 0.4), g: 380, mat: M.WATER, life: 3, owner: by });
        took++;
      }
      this.burst(x, sy, Math.min(10, 2 + n), [[150, 200, 255], [220, 240, 255]], Math.min(150, 30 + speed * 0.5));
      this.fx.push({ kind: 'ring', x, y: sy, r0: 2, r1: 4 + Math.min(6, speed * 0.02), t: 0, T: 0.3, color: [170, 210, 255] });
      this.sfx('splash', x, sy, Math.max(0.25, Math.min(1, speed / 240)));
    }

    // Where each creature is soft (KData.weakSpot): the head of anything upright, the front of anything
    // that goes on all fours or burrows, the middle of anything round. Nothing marks it: you learn it.
    onWeakSpot(a, x, y, dx, dy) {
      const W = KData.weakSpot;
      if (a.kind === 'boss') {
        if (a.type === 'emberwyrm') return Math.hypot(x - a.x, y - a.y) < a.segR + 2;                  // its head, not its coils
        if (a.type === 'heartroot') return !a.shut && Math.hypot(x - a.x, y - a.y) < a.h * 0.22;       // the open core
        return y < a.y - a.h / 6;                                                                       // the King's skull
      }
      const fx0 = (x - (a.x - a.w / 2)) / a.w, fy = (y - (a.y - a.h)) / a.h, fx = (a.anchored ? a.face : a.facing) < 0 ? 1 - fx0 : fx0;
      if (W.top.includes(a.kind)) return fy < W.topPart;
      if (W.front.includes(a.kind)) return fx > 1 - W.frontPart;
      // the middle: a shot stops at the edge of a body, so what counts is whether its line passes close to the centre
      const cx = a.x, cy = a.y - a.h / 2, L = dx * dx + dy * dy;
      if (!L) return false;
      const t = ((cx - x) * dx + (cy - y) * dy) / L;
      return Math.hypot(cx - (x + dx * t), cy - (y + dy * t)) < Math.max(2.5, W.corePart * Math.max(a.w, a.h));
    }

    // Marsh gas going off: each place the cave reports becomes a small explosion that breaks dirt and wood,
    // hurts whatever is close (golems and creatures alike) and spreads the fire. A few a step at most.
    // Who caused a fire, an explosion or a spill here: the golem that cast a spell most recently within 320 cells,
    // in the last 12 s. A creature killed by it gives that golem the experience, as if its spell had done it.
    culprit(x, y) {
      let best = null, bt = -1;
      for (const p of this.players) if (!p.dead && p.castT != null && this.time - p.castT < 12 && p.castT > bt && Math.hypot(p.castX - x, p.castY - y) < 320) { best = p; bt = p.castT; }
      return best;
    }
    blastsTick() {
      const B = this.world.blasts;
      if (!B.length) return;
      for (let k = 0; k < B.length && k < 8; k += 2) {
        const x = B[k], y = B[k + 1];
        this.world.explode(x, y, 6, { fire: 0.35 });
        this.hitRadius(x, y, 15, 16, 150, null, this.culprit(x, y), null);
        this.fx.push({ kind: 'flash', x, y, r: 26, t: 0, T: 0.18, color: [255, 190, 110] });
        this.burst(x, y, 10, [[255, 200, 120], [255, 130, 50]], 130);
        this.sfx('explosion', x, y, 0.7); this.shake = Math.max(this.shake, 2.5);
      }
      B.length = 0;
    }

    // one touch hit during a swoop or a lunge
    contactHit(e, E) {
      if (e.hit) return;
      for (const q of this.players) {
        if (q.dead) continue;
        if (Math.abs(q.x - e.x) < (q.w + e.w) / 2 && Math.abs((q.y - q.h / 2) - (e.y - e.h / 2)) < (q.h + e.h) / 2) {
          this.hurt(q, E.power, Math.sign(q.x - e.x || 1) * E.knock, -80, 'bite', e, null);
          e.hit = true;
        }
      }
    }

    // ---------- Shale crawler ----------
    crawlerTick(e) {
      const E = KData.enemies.crawler, w = this.world;
      e.t += DT;
      const set = s => { e.state = s; e.t = 0; };
      if (e.slowT > 0) e.slowT -= DT;
      const slow = (e.inMud || e.slowT > 0) ? MUD_SLOW : 1;
      // nearest living player, and whether it can be seen
      let p = null, best = 1e9;
      for (const q of this.players) if (!q.dead) { const dd = Math.hypot(q.x - e.x, q.y - e.y); if (dd < best) { best = dd; p = q; } }
      let see = false, dx = 0, dy = 0;
      if (p) {
        dx = p.x - e.x; dy = (p.y - p.h / 2) - (e.y - e.h / 2);
        const dist = Math.hypot(dx, dy);
        if (dist < E.sight) see = !w.ray(e.x, e.y - e.h + 1, dx / dist, dy / dist, dist).hit;
      }
      // it notices you by sight, by being close, by being hurt or by hearing a spell (alert())
      if (see || (p && Math.hypot(dx, dy) < E.sense)) { e.lastSeen = this.time; e.knownX = p.x; }
      const aware = this.time - e.lastSeen < E.forget;
      if (p && aware && !see) dx = (e.knownX ?? p.x) - e.x;
      const fx = dir => Math.round(e.x + dir * (e.w / 2 + 1));
      const wallAhead = dir => w.solid(fx(dir), Math.round(e.y - 2)) && w.solid(fx(dir), Math.round(e.y - 4));
      const ledgeAhead = dir => !w.solid(fx(dir), Math.round(e.y + 1)) && !w.solid(fx(dir), Math.round(e.y + 5));
      const toward = (v, target, rate) => v + Math.sign(target - v) * Math.min(Math.abs(target - v), rate * DT);
      switch (e.state) {
        case 'stagger':
          if (e.t > E.stagger) set(see ? 'chase' : 'patrol');
          break;
        case 'patrol':
          if (e.grounded) {
            if (ledgeAhead(e.dir) || (wallAhead(e.dir) && e.stuckT >= 1)) { e.dir = -e.dir; e.stuckT = 0; }
            else if (wallAhead(e.dir)) this.crawlerJump(e, 1);
            e.vx = toward(e.vx, e.dir * E.walk * slow, 300 * slow);
          }
          this.crawlerStuck(e, true);
          if (aware) set('chase');
          break;
        case 'chase': {
          if (!p || !aware) { set('patrol'); break; }
          if (Math.abs(dx) > 2) e.dir = Math.sign(dx);
          // you are above it and something is overhead: walk out to the side first
          const above = dy < -14;
          const roof = above && w.ray(e.x, e.y - e.h, 0, -1, Math.min(60, -dy + 6)).hit;
          if (roof && e.grounded && !(e.flankT > 0)) { e.flankT = 1.1; e.flankDir = Math.abs(dx) < 4 ? e.dir : -Math.sign(dx); }
          let moveDir = e.dir;
          if (e.flankT > 0) { e.flankT -= DT; moveDir = e.flankDir; if (!roof) e.flankT = 0; }
          if (e.grounded) {
            e.vx = toward(e.vx, moveDir * E.run * slow, 500 * slow);
            // jump at walls, onto ledges you stand on, and across gaps towards you
            // (after a second of no progress it stops jumping and chews instead)
            if (e.stuckT >= 1) { /* chewing: see crawlerStuck */ }
            else if (wallAhead(moveDir)) this.crawlerJump(e, 1);
            else if (above && !roof && Math.abs(dx) < 70) this.crawlerJump(e, Math.min(1.4, Math.sqrt(2 * PD.gravity * (-dy + 10)) / E.jump));
            else if (ledgeAhead(moveDir) && Math.abs(dx) > 16 && dy < 30) this.crawlerJump(e, 0.9);
          } else {
            e.vx = toward(e.vx, e.dir * E.run * slow, 160 * slow); // steer a little in the air
          }
          this.crawlerStuck(e, false);
          if (see && e.grounded && Math.abs(dx) < E.lungeRange && Math.abs(dy) < 18) { set('windup'); this.sfx('warnCrawler', e.x, e.y); }
          break;
        }
        case 'windup':
          // the warning: it stops, rears up and its eyes flare
          e.vx *= Math.exp(-12 * DT);
          if (p && Math.abs(dx) > 2) e.dir = Math.sign(dx);
          if (e.t > E.windup / Math.sqrt(slow)) { set('lunge'); e.vx = e.dir * E.lungeSpeed * Math.sqrt(slow); e.vy = -E.lungeLift * Math.sqrt(slow); e.grounded = false; e.hit = false; }
          break;
        case 'lunge':
          if (!e.hit) for (const q of this.players) {
            if (q.dead) continue;
            if (Math.abs(q.x - e.x) < (q.w + e.w) / 2 && Math.abs((q.y - q.h / 2) - (e.y - e.h / 2)) < (q.h + e.h) / 2) {
              this.hurt(q, E.power, e.dir * E.knock, -80, 'bite', e, null);
              e.hit = true;
            }
          }
          if ((e.t > 0.1 && e.grounded) || e.t > E.lungeTime + 0.6) set('recover');
          break;
        case 'recover':
          if (e.grounded) e.vx *= Math.exp(-8 * DT);
          if (e.t > E.recover) set(see ? 'chase' : 'patrol');
          break;
      }
      e.facing = e.dir;
    }

    crawlerJump(e, k) {
      if (!e.grounded || this.time - (e.jumpedAt || -9) < 0.35) return;
      const slow = (e.inMud || e.slowT > 0) ? 0.7 : 1;
      e.vy = -KData.enemies.crawler.jump * k * slow; e.grounded = false; e.jumpedAt = this.time;
    }

    // Trying to get somewhere but not making progress (jumps included):
    // after half a second jump high, after one second chew through dirt.
    crawlerStuck(e, patrolling) {
      e.progT = (e.progT || 0) + DT;
      if (e.progX === undefined) e.progX = e.x;
      if (e.progT >= 0.5) {
        if (Math.abs(e.x - e.progX) < 3) e.stuckT = (e.stuckT || 0) + e.progT; else e.stuckT = 0;
        e.progT = 0; e.progX = e.x;
      }
      if (!e.stuckT) return;
      if (e.stuckT >= 0.5 && e.stuckT < 1) this.crawlerJump(e, 1.35);
      if (!patrolling && e.stuckT >= 1 && e.grounded) {
        // chew the dirt in front (never rock)
        const w = this.world, x0 = Math.round(e.x + e.dir * (e.w / 2 + 1));
        let chewed = 0;
        for (let cx = x0; cx !== x0 + e.dir * 3; cx += e.dir)
          for (let cy = Math.floor(e.y - e.h); cy < e.y; cy++) {
            const m = w.get(cx, cy);
            if (KWorld.SOLID[m] && !w.isHard(m) && this.rand() < 0.35) { if (m === M.CRYSTAL) w.broken.push(cx, cy); w.set(cx, cy, M.EMPTY); chewed++; }
          }
        if (chewed) w.cleanup(x0 - 4, e.y - e.h - 4, x0 + 4, e.y + 2);
        if (chewed && this.rand() < 0.5) this.burst(x0, e.y - 4, 2, [[132, 84, 100], [184, 140, 128]], 50);
        if (e.stuckT > 5) { e.dir = -e.dir; e.stuckT = 0; } // rock or worse: try the other way
      }
    }

    // Something drew the enemies' attention to player p (a hit, or a spell nearby).
    alert(p, x, y, radius) {
      for (const e of this.enemies) if (!e.dead && Math.hypot(e.x - x, e.y - y) < radius) { e.lastSeen = this.time; e.knownX = p.x; }
    }

    // Resting at a Lodestone (or dying) brings the cave's creatures back,
    // except any close enough to see appear. Nothing comes back on its own.
    // When a golem dies, whatever was hunting it goes home and forgets it (in co-op, not what is fighting the other golem).
    calmEnemies(by) {
      const busy = (x, y) => this.players.some(q => q !== by && !q.dead && Math.hypot(q.x - x, q.y - y) < 420);
      // the living go home, and forget you: nothing that was chasing you is waiting at the Lodestone
      for (const e of this.enemies) if (!e.dead && !e.champion && !busy(e.x, e.y) && this.time - (e.lastSeen ?? -9) < 12) { this.respawnCrawler(e); }
    }
    // Once a second: every killed creature counts down (returnAfter, 8 minutes of play) and comes back at its home
    // when the time is up, but only while no golem is within returnClear of it, so nothing appears in sight.
    returnTick() {
      if ((this._backT = (this._backT || 0) - DT) > 0) return;
      this._backT = 1;
      const far = (x, y) => this.players.every(p => p.dead || Math.abs(p.x - x) > KData.cave.returnClear || Math.abs(p.y - y) > KData.cave.returnClear);
      for (const e of this.enemies) {
        if (!e.dead || e.champion || e.gone) continue;   // (v1.51: nor the other golem)
        if (e.backT == null) e.backT = KData.cave.returnAfter;
        if (e.backT > 0) e.backT -= 1;
        if (e.backT <= 0 && far(e.home.x, e.home.y)) { this.respawnCrawler(e); e.backT = null; }
      }
    }
    respawnCrawler(e) {
      const y = e.flying || e.anchored || e.kind === 'delver' ? e.home.y : this.world.floorBelow(e.home.x, e.home.y - 6);
      Object.assign(e, { x: e.home.x, y, vx: 0, vy: 0, hp: e.maxHp, dead: false, backT: null, state: e.kind === 'crawler' ? 'patrol' : 'idle', t: 0, lastHurt: -9, lastSeen: -9, slowT: 0, burnT: 0, wetT: 0, lastHitBy: null,
        anchored: e.kind === 'spitter' || e.kind === 'geode', ghost: e.kind === 'delver' });
    }

    // v1.01: where a golem appears at a Lodestone: on the stone's own ledge, never in magma, acid or fire and never down a
    // drop. (It was always 14 cells to the right, wherever the floor was: sometimes the bottom of a magma lake, for ever.)
    stoneSpot(l) {
      const w = this.world, bad = (x, y) => { for (let yy = y - 16; yy <= y; yy += 3) for (let xx = x - 6; xx <= x + 6; xx += 3) { const m = w.get(xx, yy); if (m === M.MAGMA || m === M.ACID || m === M.FIRE || m === M.EMBER) return true; } return false; };
      let best = null, score = 1e9;
      for (const dx of [14, -14, 8, -8, 20, -20, 26, -26, 0, 34, -34, 44, -44]) {
        const s = w.standSpot(l.x + dx, l.y - 4, 16);
        if (!s || bad(s.x, s.y)) continue;
        const sc = Math.abs(s.y - l.y) * 3 + Math.abs(dx);   // level with the stone first, then near it
        if (sc < score) { score = sc; best = s; }
        if (Math.abs(s.y - l.y) <= 6) break;
      }
      return best || { x: l.x, y: w.floorBelow(l.x, l.y - 10) };
    }

    respawn(p) {
      // back at the last Lodestone touched (the hub's at first)
      const l = this.world.lodestones[p.id ? p.checkpoint ?? this.checkpoint : this.checkpoint] || this.world.lodestones[0];
      const s = l ? this.stoneSpot(l) : this.world.spawn;
      Object.assign(p, { x: s.x, y: s.y, vx: 0, vy: 0, safeT: 2.5, hp: p.maxHp, dead: false, mana: p.maxMana, manaWait: 0, dashT: 0, slam: null, lastHurt: -9, burnT: 0, slowT: 0 });
      this.endAllChannels(p);
      p.calmT = 5;
      this.calmEnemies(p);   // v0.72: dying does not bring the dead back, only time does (returnTick)
    }

    dummyTick(d) {
      d.flash = Math.max(0, d.flash - DT);
      if (d.wetT > 0) d.wetT -= DT;
      if (d.slowT > 0) d.slowT -= DT;
      if (d.dead) {
        d.respawnT -= DT;
        if (d.respawnT <= 0) {
          Object.assign(d, { x: d.home.x, y: this.world.floorBelow(d.home.x, d.home.y - 10), vx: 0, vy: 0, hp: d.maxHp, dead: false, lastHurt: -9, wetT: 0, slowT: 0, burnT: 0 });
        }
        return;
      }
      if (this.time - d.lastHurt > DD.regenDelay) d.hp = Math.min(d.maxHp, d.hp + 60 * DT);
    }

    // One stroke of digging: clears dirt, lichen and loose earth just ahead of the golem, as tall
    // as its body plus a little. Holding jump as well digs a step higher each stroke, which makes
    // a ramp upwards. Crystal breaks into shards. Only rock stops it. Returns whether anything was dug.
    // The tunnel slopes the way you point: `slope` is cells down (or, negative, up) per cell forward,
    // from level to 45 degrees. With the mouse or right stick it comes from the aim; on touch from how
    // far the run stick is pushed up or down (a.tilt). Holding jump still tips it upward. Upward it
    // leaves a stair of one-cell steps, which is as steep as the golem can walk.
    digSlope(a, dir) {
      let s = 0;
      if (a.tilt != null) s = a.tilt;
      else { const c = Math.cos(a.aim) * dir, v = Math.sin(a.aim); s = c > 0.2 ? v / c : Math.abs(v) > 0.7 ? Math.sign(v) : 0; }
      if (a.jumpHeld) s = Math.min(s, -0.5);
      return Math.max(-PD.dig.maxUp, Math.min(1, s));   // it can walk down any ramp it digs, but can only climb a gentle one
    }
    clawDig(a, dir) {
      const w = this.world, D = PD.dig, slope = this.digSlope(a, dir), claws = this.has(a, 'claws');
      const top0 = Math.floor(a.y - a.h) - D.room, bottom0 = Math.floor(a.y - 0.001);
      let dug = 0, x0 = 1e9, x1 = -1e9, top = top0, bottom = bottom0;
      for (let k = 0; k < D.depth; k++) {
        const cx = dir > 0 ? Math.floor(a.x + a.w / 2) + k : Math.floor(a.x - a.w / 2 - 0.001) - k;
        if (cx < 10 || cx > w.w - 10) break;
        let rock = false, hard = false;
        // down: the floor ahead goes too; up: the whole opening rises, leaving a step
        const off = Math.round(slope * (k + 1)), ct = top0 + Math.min(0, off), cb = bottom0 + off;
        top = Math.min(top, ct); bottom = Math.max(bottom, cb);
        for (let cy = ct; cy <= cb; cy++) {
          let m = w.get(cx, cy);
          if (m === M.HARDSTONE && claws) {   // v1.37: Delver's claws dig hardstone, one column a stroke (dirt goes several at once)
            hard = true;
            w.building = true; w.set(cx, cy, M.EMPTY); w.building = false; dug++; x0 = Math.min(x0, cx); x1 = Math.max(x1, cx);
            if (this.rand() < 0.2) this.parts.push({ x: cx + 0.5, y: cy, vx: -dir * (20 + this.rand() * 50), vy: -30 - this.rand() * 50, g: 380, mat: M.EARTH, life: 2, owner: a });
            continue;
          }
          if (m === M.DIRT || m === M.MOSS || m === M.EARTH || m === M.CRYSTAL) {
            if (m === M.CRYSTAL) w.broken.push(cx, cy);   // crystal breaks into shards, as it does for a digging spell
            w.set(cx, cy, M.EMPTY); dug++; x0 = Math.min(x0, cx); x1 = Math.max(x1, cx);
            if (this.rand() < 0.12) this.parts.push({ x: cx + 0.5, y: cy, vx: -dir * (20 + this.rand() * 50), vy: -30 - this.rand() * 50, g: 380, mat: M.EARTH, life: 2, owner: a });
          } else if (SOLID[m] && cy >= ct + D.room) rock = true;   // v1.38 (review): rock only in the headroom above the body does not stop a stroke
        }
        if (rock || hard) break;   // something it cannot dig is in the way, or a column of hardstone was dug: no further this stroke
      }
      // The golem is wider than one cell, so a sloping tunnel also needs room over its head (going up)
      // or the ground taken from under it (going down), across its own width.
      const lean = Math.round(slope * D.depth * D.lean);
      if (lean) {
        const bx0 = Math.floor(a.x - a.w / 2), bx1 = Math.floor(a.x + a.w / 2);
        const r0 = lean < 0 ? top0 + lean : bottom0 + 1, r1 = lean < 0 ? top0 - 1 : bottom0 + lean;
        for (let cx = bx0; cx <= bx1; cx++) for (let cy = r0; cy <= r1; cy++) {
          const m = w.get(cx, cy);
          if (m === M.DIRT || m === M.MOSS || m === M.EARTH || m === M.CRYSTAL) { if (m === M.CRYSTAL) w.broken.push(cx, cy); w.set(cx, cy, M.EMPTY); dug++; x0 = Math.min(x0, cx); x1 = Math.max(x1, cx); }
        }
        top = Math.min(top, r0); bottom = Math.max(bottom, r1);
      }
      if (!dug) return false;
      w.cleanup(x0 - 6, top - 6, x1 + 6, bottom + 6);
      this.burst(a.x + dir * (a.w / 2 + 2), a.y - a.h / 2, 3, [[184, 140, 128], [132, 84, 100]], 60);
      this.sfx('earth', a.x, a.y, 0.3);
      this.alert(a, a.x, a.y, 70);
      return true;
    }

    // Walking into loose earth pushes through it: if everything in the way
    // (the column just ahead, the golem's height) is loose earth, it is thrown
    // aside. Dirt, rock and crystal still block.
    plough(a, dir) {
      const w = this.world, cx = Math.floor(a.x + dir * (a.w / 2 + 0.6)), cells = [];
      for (let cy = Math.floor(a.y - a.h); cy <= Math.floor(a.y - 0.001); cy++) {
        const m = w.get(cx, cy);
        if (m === M.EARTH) cells.push(cy); else if (SOLID[m]) return false;
      }
      if (!cells.length) return false;
      for (const cy of cells) {
        w.set(cx, cy, M.EMPTY);
        if (this.rand() < 0.5) this.parts.push({ x: cx + 0.5, y: cy, vx: -dir * (30 + this.rand() * 60), vy: -50 - this.rand() * 60, g: 380, mat: M.EARTH, life: 2, owner: a });
      }
      return true;
    }

    collides(a, x, y) {
      const w = this.world;
      const x0 = Math.floor(x - a.w / 2), x1 = Math.floor(x + a.w / 2 - 0.001);
      const y0 = Math.floor(y - a.h), y1 = Math.floor(y - 0.001);
      for (let cy = y0; cy <= y1; cy++) for (let cx = x0; cx <= x1; cx++) if (w.solid(cx, cy)) return true;
      return false;
    }

    // v1.20 (Jaisah: "I still get stuck just from some stupid little bit of dirt touching the tip of my head"): when the
    // only thing stopping a golem's step, on the level or up a step of one to three, is a little soft ground against the
    // top of its body (dirt, loose earth, mud or moss; at most 14 cells, in its top five rows), that ground crumbles and
    // the golem goes on. Rock, brick and anything lower down still stop it (walking into those is digging, as before).
    headClear(a, sx) {
      const w = this.world;
      for (let k = 0; k <= 3; k++) {
        const x = a.x + sx, y = a.y - k, x0 = Math.floor(x - a.w / 2), x1 = Math.floor(x + a.w / 2 - 0.001), y0 = Math.floor(y - a.h), y1 = Math.floor(y - 0.001);
        const cells = []; let ok = true;
        for (let cy = y0; cy <= y1 && ok; cy++) for (let cx = x0; cx <= x1; cx++) {
          const m = w.get(cx, cy); if (!SOLID[m]) continue;
          if (cy > y0 + 4 || !(m === M.DIRT || m === M.EARTH || m === M.MUD || m === M.MOSS) || cells.length >= 28) { ok = false; break; }
          cells.push(cx, cy);
        }
        if (!ok || !cells.length) continue;
        for (let i = 0; i < cells.length; i += 2) w.set(cells[i], cells[i + 1], M.EMPTY);
        this.burst(cells[0] + 0.5, cells[1] + 0.5, 4, [[176, 132, 120], [132, 84, 100]], 40);
        w.cleanup(x0 - 3, y0 - 4, x1 + 3, y0 + 6);
        a.x += sx; a.y -= k;
        return true;
      }
      return false;
    }

    unstick(a) {
      if (!this.collides(a, a.x, a.y)) return;
      for (let k = 1; k <= 5; k++) if (!this.collides(a, a.x, a.y - k)) { a.y -= k; return; }
      for (let k = 1; k <= 4; k++) for (const s of [1, -1]) if (!this.collides(a, a.x + s * k, a.y)) { a.x += s * k; return; }
      // last resort: break what is inside the body (never rock)
      const w = this.world;
      for (let cy = Math.floor(a.y - a.h); cy < a.y; cy++) for (let cx = Math.floor(a.x - a.w / 2); cx < a.x + a.w / 2; cx++) {
        const m = w.get(cx, cy);
        if (SOLID[m] && !w.isHard(m)) w.set(cx, cy, M.EMPTY);
      }
      w.cleanup(a.x - a.w, a.y - a.h - 3, a.x + a.w, a.y + 3);
      if (this.collides(a, a.x, a.y)) a.y -= 1;
    }

    physics(a) {
      if (a.dead || a.kind === 'boss' || a.kind === 'part') return;
      const w = this.world;
      if (a.anchored) return;                 // a spitter in its wall
      if (a.noclip) { a.x = Math.max(12, Math.min(w.w - 12, a.x + a.vx * DT)); a.y = Math.max(20, Math.min(w.h - 12, a.y + a.vy * DT)); return; }   // a wraith: rock is nothing to it
      if (a.ghost) {                          // a delver inside the ground: no collision
        a.x += a.vx * DT; a.y += a.vy * DT;
        a.x = Math.max(12, Math.min(w.w - 12, a.x)); a.y = Math.max(20, Math.min(w.h - 12, a.y));
        if (this.rand() < 0.15) this.burst(a.x + (this.rand() - 0.5) * a.w, a.y - this.rand() * a.h, 1, [[184, 140, 128]], 20);
        return;
      }
      this.unstick(a);
      const charged = w.sample(a.x - a.w / 2, a.y - a.h, a.x + a.w / 2, a.y, counts);
      const area = a.w * a.h;
      // how much of it is under water (0 to 1), and the moment it goes in or comes out
      const sub = Math.min(1, counts[M.WATER] / area), was = a.sub || 0;
      a.sub = sub; a.inWater = sub > 0.3;
      if (sub > 0.3 !== was > 0.3 && !a.flying) this.splash(a.x, a.y - (sub > 0.3 ? 0 : a.h), Math.hypot(a.vx * 0.5, a.vy) * (sub > 0.3 ? 1 : 0.6), a, a.w);
      if (sub > 0.3 && was <= 0.3 && a.vy > 0) a.vy *= WATER.entry;   // the surface takes most of a fall
      a.inMud = counts[M.MUD] > 4;
      const proof = this.has(a, 'magmaproof') || a.safeT > 0;
      const by = a.kind !== 'player' && (counts[M.FIRE] || counts[M.EMBER] || counts[M.ACID]) ? this.culprit(a.x, a.y) : null;   // a creature burnt or dissolved: whose doing
      const fireMul = proof ? 0 : this.affinity(a, 'fire') * (this.has(a, 'cinderskin') ? 0.5 : 1), flameMul = a.flameT > 0 ? 0 : fireMul;   // flameT: your own held spell's flames
      if (counts[M.FIRE] && flameMul) { this.hurt(a, PD.hurt.fire * fireMul * DT * Math.min(1, counts[M.FIRE] / 4), 0, 0, 'fire', by); if (a.kind !== 'player') a.burnT = Math.max(a.burnT || 0, 1.5); }
      if (counts[M.MAGMA] && fireMul) this.hurt(a, PD.hurt.magma * fireMul * DT * Math.min(1, counts[M.MAGMA] / 4), 0, 0, 'magma');
      if (counts[M.EMBER] && flameMul) this.hurt(a, PD.hurt.ember * fireMul * DT * Math.min(1, counts[M.EMBER] / 3), 0, 0, 'fire', by);
      if (counts[M.ACID] && !(a.safeT > 0) && !a.flying) this.hurt(a, PD.hurt.acid * DT * Math.min(1, counts[M.ACID] / 4), 0, 0, 'acid', by);
      if (a.inWater) { a.wetT = KData.statuses.wet.time; a.burnT = 0; }
      if (a.burnT > 0) {
        // burning (Ember visor): 6 a second for 3 s, from whoever set it
        a.burnT -= DT;
        this.hurt(a, 6 * DT * (this.has(a, 'cinderskin') ? 0.5 : 1) * (a.kind !== 'player' && a.burnBy && this.has(a.burnBy, 'm:inferno') ? 2 : 1), 0, 0, 'burn', a.burnBy && !a.burnBy.dead ? a.burnBy : null, 'fire+fire');   // (v1.48: Inferno)
        if (a.dead) return;
        if (this.rand() < 0.3) this.burst(a.x + (this.rand() - 0.5) * a.w, a.y - this.rand() * a.h, 1, [[255, 150, 52], [255, 214, 120]], 30);
      }
      if (charged) this.hurt(a, PD.hurt.charged * DT, 0, 0, 'shock');
      if (a.dead) return;

      if (a.kind === 'player' && a.dashT > 0) {
        a.dashT -= DT;
        a.vx = a.dashVX; a.vy = a.dashVY;
        const ds = a.dashSp, R = this.rand;
        if (ds.dig) w.explode(a.x + Math.sign(a.dashVX) * 7, a.y - a.h / 2, ds.dig);
        if (ds.trail) for (let k = 0; k < 4; k++) {
          const x = Math.round(a.x - Math.sign(a.dashVX) * (4 + R() * 6)), y = Math.round(a.y - 1 - R() * (a.h - 2));
          if (w.get(x, y) !== M.EMPTY) continue;
          if (ds.trail === 'WATER') { if (R() < 0.5) w.set(x, y, M.WATER); }
          else if (R() < 0.7) w.set(x, y, M[ds.trail]);
        }
        for (const o of this.actors) {
          if (o === a || o.dead || a.dashHit.has(o)) continue;
          if (Math.abs(o.x - a.x) < (o.w + a.w) / 2 && Math.abs((o.y - o.h / 2) - (a.y - a.h / 2)) < (o.h + a.h) / 2) {
            a.dashHit.add(o);
            this.hurt(o, a.dashSp.power, a.dashVX * 0.4, a.dashVY * 0.4 - 40, 'dash', a, a.dashKey);
          }
        }
        const tr = this.fx.find(f => f.kind === 'trail' && f.owner === a);
        if (tr) { tr.pts.push({ x: a.x, y: a.y - a.h / 2 }); tr.t = 0; }
        if (a.dashT <= 0) { a.vx *= 0.4; a.vy *= 0.4; }
      } else {
        // Water: the deeper in, the more it carries the weight and the more it drags. What floats
        // (`float` above 0) rises until it sits part out of the water and bobs there; the golem and most
        // creatures are stone and sink slowly; the heavy ones sink faster.
        const sub = a.flying ? 0 : a.sub || 0, fl = a.kind === 'player' ? 0 : a.kind === 'dummy' ? 1 : (KData.enemies[a.kind] || {}).float || 0;
        if (a.flying) { a.vx *= Math.exp(-0.8 * DT); a.vy *= Math.exp(-0.8 * DT); }
        const tide = a.kind === 'player' && this.has(a, 'tide'), wsub = tide ? sub * 0.12 : sub;   // v1.46: the Tide stone: water hardly holds you up or slows you, so you sink and walk the bottom
        if (!a.flying && !a.noGravity) a.vy += PD.gravity * DT * (1 - wsub * (WATER.lift + fl * WATER.floatLift));
        if (sub > 0 && !this.has(a, 'diver')) { a.vx *= Math.exp(-WATER.dragX * wsub * DT); a.vy *= Math.exp(-WATER.dragY * wsub * DT); }
        if (sub > 0.3) {
          // creatures paddle after what they are chasing; a wake and bubbles show anything moving under water
          if (a.kind !== 'player' && a.kind !== 'dummy' && !a.grounded && a.state === 'chase' && a.dir) { const sw = (KData.enemies[a.kind] || {}).swim || WATER.paddle; a.vx += (a.dir * sw - a.vx) * Math.min(1, 2 * DT); }
          const v = Math.hypot(a.vx, a.vy);
          if (v > 28 && this.rand() < v * 0.004) this.burst(a.x - Math.sign(a.vx) * a.w / 2, a.y - a.h * this.rand(), 1, [[170, 210, 255], [225, 240, 255]], 26);
          if (sub > 0.9 && this.rand() < 0.04) this.burst(a.x + (this.rand() - 0.5) * a.w, a.y - a.h, 1, [[200, 225, 255]], 14);   // a bubble now and then
          if (a.kind === 'imp') { this.hurt(a, 40 * DT, 0, 0, 'water'); if (this.rand() < 0.2) this.burst(a.x, a.y - a.h, 1, [[230, 235, 240]], 30); }   // water snuffs a cinder imp
        }
        if (a.inMud && !this.has(a, 'diver')) { a.vx *= Math.exp(-7 * DT); a.vy *= Math.exp(-5 * DT); }
        if (!a.grounded && a.kind === 'player') a.vx *= Math.exp(-0.6 * DT);
        if ((a.kind === 'dummy' || (a.kind === 'spitter' && !a.anchored)) && a.grounded) a.vx *= Math.exp(-10 * DT);
        if (!a.slam) a.vy = Math.min(a.vy, PD.maxFall);
      }

      // move in steps of at most one cell
      const mx = a.vx * DT, my = a.vy * DT;
      const n = Math.max(1, Math.ceil(Math.max(Math.abs(mx), Math.abs(my))));
      a.grounded = false;
      for (let s = 0; s < n; s++) {
        const sx = mx / n, sy = my / n;
        if (sx) {
          if (!this.collides(a, a.x + sx, a.y)) a.x += sx;
          else {
            let up = 0;
            for (let k = 1; k <= 3; k++) if (!this.collides(a, a.x + sx, a.y - k)) { up = k; break; }
            if (up && a.vy >= -40) { a.x += sx; a.y -= up; }
            else if (a.kind === 'player' && this.headClear(a, sx)) a.vx *= 0.9;   // a little dirt against its head crumbles
            else if (a.kind === 'player' && this.plough(a, Math.sign(sx))) a.vx *= 0.8;   // loose earth gives way
            else { if (a.kind === 'player') a.pushDir = Math.sign(sx); a.vx = a.kind === 'dummy' ? -a.vx * 0.3 : 0; if (a.dashT > 0) a.dashVX = 0; }
          }
        }
        if (sy) {
          if (!this.collides(a, a.x, a.y + sy)) a.y += sy;
          else {
            if (sy > 0) {
              const ty = Math.floor(a.y + sy);
              if (ty > a.y && !this.collides(a, a.x, ty)) a.y = ty;
              a.grounded = true;
            }
            a.vy = 0; if (a.dashT > 0) a.dashVY = 0;
          }
        }
      }
      if (!a.grounded && this.collides(a, a.x, a.y + 0.6)) a.grounded = true;
      // Digging: keep walking into dirt and the golem claws through it (free, slow, never rock).
      if (a.kind === 'player') {
        if (a.pushDir && (a.moveX || 0) * a.pushDir > 0.5 && a.dashT <= 0 && !a.slam) {
          a.digDir = a.pushDir; a.digT = (a.digT || 0) + DT;
          if (a.digT >= PD.dig.wait) {
            if (this.clawDig(a, a.pushDir)) a.digT = PD.dig.wait - PD.dig.every;
            else {
              // nothing it can dig: sparks at whatever is in the way (rock), so you can see what blocks you
              a.digT = PD.dig.wait - 0.5;
              const w2 = this.world, cx = a.pushDir > 0 ? Math.floor(a.x + a.w / 2 + 0.6) : Math.floor(a.x - a.w / 2 - 0.6);
              for (let cy = Math.floor(a.y - a.h); cy <= Math.floor(a.y - 0.001); cy++) if (SOLID[w2.get(cx, cy)]) {
                this.burst(cx + 0.5, cy + 0.5, 5, [[255, 240, 200], [150, 156, 190]], 70);
                this.fx.push({ kind: 'flash', x: cx + 0.5, y: cy + 0.5, r: 7, t: 0, T: 0.18, color: [200, 206, 255] });
                this.sfx('hit', cx, cy, 0.3);
                break;
              }
            }
          }
        } else if (!((a.moveX || 0) * (a.digDir || 0) > 0.5)) a.digT = 0;   // it keeps its rhythm while you keep pushing the same way
        a.pushDir = 0;
      }
      a.noGravity = false; // climbing and drilling set it again each step
      if (a.slam) { a.slam.t += DT; if (a.grounded || a.slam.t > 1.5) this.slamImpact(a); }
      if (a.grounded && a.vy > 0) a.vy = 0;
      a.x = Math.max(4, Math.min(w.w - 4, a.x));

      if (a.y > w.h + 20) this.kill(a);
    }
  }

  return { Game };
})();
