'use strict';
/* Cast in Stone — save.js
   One ongoing world, saved in this browser (localStorage). A save holds the
   seed (which rebuilds the starting cave exactly), only the chunks that have
   changed since then (compressed), the golem's progress, and which Lodestones
   have been found. Saves are checked before they are stored (readable, complete), so a
   broken save never replaces a good one. */

const KSave = (() => {
  const KEY = KData.deepMode ? 'castinstone.save.v32' : 'castinstone.save.v14';   // v1.53: audit fixes (v1.52: v31, review fixes; v1.51: v30, surprises; v1.50: v29, landmarks; v1.47 to v1.49: v28, champion lairs; v1.46: v27, the other four locks; v1.45: v26, heart chamber fixes; v1.44: v25, forge fixes; v1.43: v24, the story in the cave; v1.42: v23, the drowned forge; v1.41: v22, the heart chamber; v1.40: v21; v1.39: v20, the throne hall; v1.38: v19; v1.37: v18, vaults and wells; v1.36: v17, rooms and dead ends; v1.35: v16, the labyrinth; v1.31 to v1.34: v15); v1.31: the deep world's saves; a game saved in the old caves stays under v14, played with ?cave   // a new key whenever cave generation changes (v14: v1.05); older saves do not fit
  const VERSION = 1;

  // a golem's progress (also what a guest brings to a co-op game, and takes home)
  function packPlayer(p) {
    return {
      x: Math.round(p.x), y: Math.round(p.y), hp: Math.round(p.hp), mana: Math.round(p.mana),
      level: p.level, xp: p.xp, points: p.points, alloc: p.alloc, queue: p.queue, known: p.known, skin: p.skin,
      runes: p.runes || null, inventory: p.inventory || null, shards: p.shards || 0, bought: p.bought || 0,
      mxp: p.mxp, rank: p.rank, fork: p.fork,   // v1.48: element mastery
      hollow: !!p.hollow,   // v1.51: the Hollow finish
    };
  }
  function serialize(game) {
    const p = game.players[0], w = game.world;
    return {
      v: VERSION, gen: 5, seed: game.seed, depth: game.depth, deep: game.world.deep ? 1 : 0, at: Date.now(),   // gen: which version of the Lodestones' pavilions the cave was saved with (4 since v1.24; older ones are rebuilt on load). First: a cave whose Lodestones have their platforms (v1.18)
      found: [...game.found], checkpoint: game.checkpoint,
      explored: btoa(String.fromCharCode(...packBits(w.explored))),
      chunks: w.saveChunks(),
      player: packPlayer(p),
      extra: game.saveExtra ? game.saveExtra() : null,
      loot: game.loot.map(L => ({ x: Math.round(L.x), y: Math.round(L.y), rune: L.rune })),
    };
  }

  function packBits(arr) {
    const out = new Uint8Array(Math.ceil(arr.length / 8));
    for (let i = 0; i < arr.length; i++) if (arr[i]) out[i >> 3] |= 1 << (i & 7);
    return out;
  }
  function unpackBits(str, n) {
    const s = atob(str), out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = (s.charCodeAt(i >> 3) >> (i & 7)) & 1;
    return out;
  }

  // Rebuild a game from a save. Returns the game, or null if the save is unusable.
  function applyPlayer(game, p, s) {
    const num = (v, lo, hi, d) => Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d;
    p.level = num(s.level, 1, 999, 1); p.xp = num(s.xp, 0, 1e7, 0); p.points = num(s.points, 0, 9999, 0);
    p.alloc = {};
    for (const st of KData.progression.stats) if (s.alloc && Number.isFinite(s.alloc[st.id])) p.alloc[st.id] = num(s.alloc[st.id], 0, 999, 0);
    for (const el of KData.elementOrder) if (s.alloc && Number.isFinite(s.alloc[el])) p.points += num(s.alloc[el], 0, 999, 0);   // v1.48: points once spent on an element come back to spend again
    for (const el of KData.elementOrder) {   // v1.48: element mastery
      p.mxp[el] = num(s.mxp && s.mxp[el], 0, 1e8, 0); p.rank[el] = Math.round(num(s.rank && s.rank[el], 0, 5, 0));
      const f = s.fork && Array.isArray(s.fork[el]) ? s.fork[el] : [0, 0]; p.fork[el] = [f[0] === 1 ? 1 : 0, f[1] === 1 ? 1 : 0];
    }
    const q = Array.isArray(s.queue) ? s.queue : Array.isArray(s.slots) ? s.slots : [];   // slots: saves from before recipes
    p.queue = q.filter(e => typeof e === 'string' && Object.prototype.hasOwnProperty.call(KData.elements, e)).slice(0, KData.recipe.max);   // v1.02: own names only ('constructor' passed and froze the save)
    if (Array.isArray(s.known)) p.known = [...new Set(s.known.filter(k => typeof k === 'string' && Object.prototype.hasOwnProperty.call(KData.specials, k)))];
    if (Number.isInteger(s.skin)) p.skin = num(s.skin, 0, KData.golems.length - 1, 0);
    p.hollow = s.hollow === true;
    const RU = KData.runes;
    const okRune = r => r && typeof r.type === 'string' && Object.prototype.hasOwnProperty.call(RU.types, r.type) && Number.isInteger(r.tier) && r.tier >= 0 && r.tier < RU.tiers.length && Number.isFinite(r.level)
      ? Object.assign({ id: String(r.id || ''), type: r.type, tier: r.tier, level: num(r.level, 1, 99, 1) }, r.fresh ? { fresh: 1 } : null) : null;
    if (s.runes) for (const slot of RU.slots) { const r = okRune(s.runes[slot]); p.runes[slot] = r && RU.types[r.type].slot === slot ? r : null; }
    if (Array.isArray(s.inventory)) p.inventory = s.inventory.map(okRune).filter(Boolean).slice(0, RU.bag);
    p.shards = num(s.shards, 0, 1e7, 0); p.bought = num(s.bought, 0, 999, 0);
    game.applyStats(p);
    p.hp = num(s.hp, 1, p.maxHp, p.maxHp); p.mana = num(s.mana, 0, p.maxMana, p.maxMana);
  }
  const okRuneOf = r => { const RU = KData.runes; return r && typeof r.type === 'string' && Object.prototype.hasOwnProperty.call(RU.types, r.type) && Number.isInteger(r.tier) && r.tier >= 0 && r.tier < RU.tiers.length && Number.isFinite(r.level) ? { id: String(r.id || ''), type: r.type, tier: r.tier, level: Math.max(1, Math.min(99, r.level)) } : null; };

  // world: in co-op, a cave already built (the host's), used as it is
  function restore(data, world) {
    if (!data || data.v !== VERSION || !Number.isFinite(data.seed)) return null;
    const game = new KGame.Game(data.seed, world, data.deep ? undefined : data.depth);
    const w = game.world, p = game.players[0], s = data.player || {};
    if (!world) { w.loadChunks(data.chunks || {}); if ((data.gen | 0) < 5) w.stampStones(true); }   // a cave saved before v1.18: its Lodestones gain their platforms
    if (data.explored) { const e = unpackBits(data.explored, w.explored.length); w.explored.set(e); }
    game.found = new Set((data.found || [0]).filter(id => id >= 0 && id < w.lodestones.length));
    game.found.add(0);
    game.checkpoint = game.found.has(data.checkpoint) ? data.checkpoint : 0;
    applyPlayer(game, p, s);
    const num = (v, lo, hi, d) => Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d;
    // stand where the golem was, if that is still a free spot; otherwise at the checkpoint
    if (Number.isFinite(s.x) && Number.isFinite(s.y) && s.x > 8 && s.y > 8 && s.x < w.w - 8 && s.y < w.h - 8) {
      p.x = s.x; p.y = s.y;
      if (game.collides(p, p.x, p.y)) game.respawn(p);
    } else game.respawn(p);
    if (game.loadExtra && data.extra) game.loadExtra(data.extra);
    // v1.02: health and mana as saved, set once the cave's gifts are known (set before, a reload healed you)
    p.hp = num(s.hp, 1, p.maxHp, p.maxHp); p.mana = num(s.mana, 0, p.maxMana, p.maxMana);
    // runestones lying in the cave
    if (Array.isArray(data.loot)) for (const L of data.loot.slice(0, 60)) { const r = okRuneOf(L.rune); if (r && Number.isFinite(L.x) && Number.isFinite(L.y)) game.loot.push({ x: L.x, y: L.y, vx: 0, vy: 0, rune: r, t: 1 }); }
    return game;
  }

  function valid(d, light) {
    if (!d || d.v !== VERSION || !Number.isFinite(d.seed) || !d.player || !Number.isFinite(d.player.level)) return false;
    if (light) { for (const k in d.chunks) if (typeof d.chunks[k] !== 'string' || d.chunks[k].indexOf('|') < 1) return false; return true; }   // v1.05: the text was just made here
    for (const k in d.chunks) { const parts = d.chunks[k].split('|'); if (parts.length !== 2) return false; atob(parts[0]); atob(parts[1]); }
    return true;
  }

  function store(game) {
    try {
      const data = serialize(game);
      const text = JSON.stringify(data);
      // check before storing (cheaply: rebuilding the cave would freeze the game)
      if (!valid(data, true)) return false;
      localStorage.setItem(KEY, text);
      return text.length;
    } catch (e) { return false; }
  }
  // v1.02: a save that is there but cannot be read is kept aside (castinstone.save.bad) before anything replaces it, and
  // `unreadable` says so; saves from older versions of the cave, which nothing can load, are removed so they do not fill the
  // browser's storage (it is shared with the rest of jza.app)
  let unreadable = false;
  function load() {
    let t = null;
    try { t = localStorage.getItem(KEY); } catch (e) { return null; }
    try { for (let v = 1; v < 14; v++) localStorage.removeItem('castinstone.save.v' + v); localStorage.removeItem('castinstone.save.v15'); localStorage.removeItem('castinstone.save.v31'); localStorage.removeItem('castinstone.save.v16'); localStorage.removeItem('castinstone.save.v17'); localStorage.removeItem('castinstone.save.v18'); localStorage.removeItem('castinstone.save.v19'); localStorage.removeItem('castinstone.save.v20'); localStorage.removeItem('castinstone.save.v21'); localStorage.removeItem('castinstone.save.v22'); localStorage.removeItem('castinstone.save.v23'); localStorage.removeItem('castinstone.save.v24'); localStorage.removeItem('castinstone.save.v25'); localStorage.removeItem('castinstone.save.v26'); localStorage.removeItem('castinstone.save.v27'); localStorage.removeItem('castinstone.save.v28'); localStorage.removeItem('castinstone.save.v29'); localStorage.removeItem('castinstone.save.v30'); } catch (e) {}
    if (!t) return null;
    let g = null;
    try { g = restore(JSON.parse(t)); } catch (e) { g = null; }
    if (!g) { unreadable = true; try { localStorage.setItem('castinstone.save.bad', t); } catch (e) {} }
    return g;
  }
  function exists() { try { return !!localStorage.getItem(KEY); } catch (e) { return false; } }
  function clear() { try { localStorage.removeItem(KEY); } catch (e) {} }

  // After co-op as a guest: put the golem's progress into this device's own save, leaving its own cave
  // (and where the golem stood in it) as they were. With no save yet, a new cave is started for it.
  function storeGuest(p) {
    try {
      const mine = packPlayer(p); delete mine.x; delete mine.y;
      let data = null;
      try { data = JSON.parse(localStorage.getItem(KEY)); } catch (e) {}
      if (!data || data.v !== VERSION || !Number.isFinite(data.seed)) data = { v: VERSION, seed: (Math.random() * 1e9) | 0, at: Date.now(), found: [0], checkpoint: 0, chunks: {}, player: {}, extra: null, loot: [] };
      data.player = Object.assign(mine, Number.isFinite(data.player && data.player.x) ? { x: data.player.x, y: data.player.y } : {});
      data.at = Date.now();
      localStorage.setItem(KEY, JSON.stringify(data));
      return true;
    } catch (e) { return false; }
  }

  return { serialize, restore, store, load, exists, clear, KEY, packPlayer, applyPlayer, storeGuest, get unreadable() { return unreadable; } };
})();
