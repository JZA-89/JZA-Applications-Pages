// intro.js — the opening (v1.16). About a minute that tells how the cave came to be, played in the game's own
// graphics: a set built from real cave cells (so digging, bricks, water and magma are the real thing), the game's
// lighting, its golems and creatures, and a few figures of its own (the diggers, the king while he lived).
// It ends in the real cave, on the player's golem, with no cut. Nothing here touches the rules or the save.
const KIntro = (() => {
  const { M } = KData;
  const SW = 1600, SH = 1536, FLOOR = 180;   // the set's size, and the floor of the diggers' hall
  const SHAFT1 = 640, SHAFT2 = 570;          // the diggers' shaft, and the golems'
  const END = 66.4, PRE = 4.2;   // PRE: seconds before the story's own clock starts (the winter outside); times below are the story's
  const hash = (i, j, s) => { let h = (Math.imul(i | 0, 374761393) + Math.imul(j | 0, 668265263) + Math.imul(s | 0, 1442695041)) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
  const noise = (x, y, sc, s) => { x /= sc; y /= sc; const i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j, u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy), a = hash(i, j, s), b = hash(i + 1, j, s), c = hash(i, j + 1, s), d = hash(i + 1, j + 1, s); return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v; };
  const clamp01 = v => Math.max(0, Math.min(1, v)), ease = k => { k = clamp01(k); return k * k * (3 - 2 * k); }, lerp = (a, b, k) => a + (b - a) * k;
  const span = (t, a, b) => clamp01((t - a) / (b - a));
  const $ = id => document.getElementById(id);

  // ---------- the words ----------
  // [from, to, text]; a class of its own for the forge's four words and the last two lines
  const LINES = [
    [-3.5, -0.5, 'One winter, the snow did not stop.'],
    [0.6, 4.3, 'They came under the mountain for warmth.'],
    [5.5, 8.0, 'They dug. They built.'],
    [8.3, 11.5, 'For a hundred years the stone was kind.'],
    [12.4, 15.2, 'Their king wanted what lay under it.'],
    [15.6, 19.0, 'At the bottom of the world, something alive held the stone together.'],
    [20.4, 24.3, 'No one could dig that deep.'],
    [25.4, 27.3, 'So he made diggers out of stone.'],
    [27.5, 32.6, '', 'els'],
    [36.0, 40.4, 'They did not tire. They did not stop.'],
    [43.7, 45.6, 'The root woke.'],
    [46.1, 47.7, 'It took the mine.'],
    [48.7, 50.2, 'It took the king.'],
    [50.7, 53.4, 'The diggers sealed the doors behind them.'],
    [53.9, 56.5, 'They left what they had made.'],
    [63.2, 65.0, 'Fire, water, earth, lightning.', 'last'],
    [65.2, 68.4, 'And stone.', 'last stone'],
  ];
  const STRIKES = [['fire', 27.6], ['water', 28.7], ['earth', 29.8], ['lightning', 30.9]];

  // ---------- figures ----------
  const DIGGER = [
    ['..kkk..', '.khhhk.', 'khhhhhk', 'khfffhk', '.kfefk.', '.kccck.', 'kcccccl', 'kcccccL', '.kcck..', '.k..k..'],
    ['..kkk..', '.khhhk.', 'khhhhhk', 'khfffhk', '.kfefk.', '.kccck.', 'kcccccl', 'kcccccL', '.kcck..', '..kk...'],
  ];
  const HOODS = [[128, 88, 62], [72, 100, 116], [116, 72, 96], [96, 104, 70]];
  // the king while he lived: the Hollow King's crown and robe, with a face where the skull will be
  const KING = [[
    '...g...g.g...g...', '...g..ggggg..g...', '...ggggggggggg...', '...gkgggkgggkg...', '..kkkkkkkkkkkkk..', '.kfffffffffffffk.', '.kffkkfffffkkffk.', '.kffwefffffewffk.',
    '.kffffffsffffffk.', '.kffhhhhhhhhhffk.', '..khhhhkkkhhhhk..', '...kkhhhhhhhkk...', '..krrkkhhhkkrrk..', '.krrrrrrorrrrrrk.', 'krrrkrroooorkrrrk', 'krrk.krrorrk.krrk',
    'kfk..krrrrrk..kfk', '.....krrkrrk.....', '....krrk.krrk....', '....kr.....rk....',
  ]];
  const KING_PAL = { k: [16, 12, 20], g: [255, 211, 122], f: [226, 178, 146], w: [246, 240, 230], e: [40, 30, 40], s: [190, 140, 116], h: [206, 202, 196], r: [124, 58, 150], o: [255, 211, 122] };

  let S = null;   // everything about a showing; null when none is on

  // ---------- the set ----------
  function buildSet() {
    const w = new KWorld.World(7, 0, 0, { w: SW, h: SH }), mat = w.mat;
    const biome = id => { for (const a of KData.acts) for (const b of a.biomes) if (b.id === id) return b; return KData.acts[0].biomes[0]; };
    w.biomes = ['rose', 'drowned', 'ember', 'sunless', 'heartwood'].map(biome);
    w.biomes.push({ ...w.biomes[0], id: 'outside', name: 'Outside', bg: [34, 44, 74], crust: [214, 222, 236], dark: 0.4 });   // the cold outside: night sky, snow on the ground
    for (let by = 0; by < SH >> 4; by++) for (let bx = 0; bx < w.bw; bx++) { const y = by * 16 + 8 + (noise(bx * 16, 0, 90, 5) - 0.5) * 60; w.biomeMap[by * w.bw + bx] = bx * 16 < 330 && by * 16 < FLOOR + 30 ? 5 : y < 430 ? 0 : y < 760 ? 1 : y < 1040 ? 2 : y < 1290 ? 3 : 4; }
    // the mountain: dirt, with seams of rock below the diggers' level
    for (let y = 0; y < SH; y++) for (let x = 0; x < SW; x++) {
      const edge = x < 4 || y < 4 || x >= SW - 4 || y >= SH - 4, seam = y > 250 && noise(x, y * 1.5, 70, 1) * 0.6 + noise(x, y, 19, 2) * 0.4 > 0.64;
      mat[y * SW + x] = edge || seam ? M.ROCK : M.DIRT;
    }
    const disc = (cx, cy, r, m, perm) => { for (let y = Math.floor(cy - r - 2); y <= cy + r + 2; y++) for (let x = Math.floor(cx - r - 2); x <= cx + r + 2; x++) { const d = Math.hypot(x - cx, (y - cy)) + (noise(x, y, 6, 9) - 0.5) * 4; if (d <= r && w.inb(x, y)) { mat[y * SW + x] = m; if (perm) w.life[y * SW + x] = 255; } } };
    // outside: open air above the snow, left of the mountain's side
    for (let y = 0; y < FLOOR + Math.round(2 * noise(0, 0, 1, 1)); y++) for (let x = 0; x < 420; x++) if (x < FACE(y) + (noise(x, y, 11, 12) - 0.5) * 7 && y < FLOOR - Math.round(3 * noise(x, 0, 30, 15))) mat[y * SW + x] = M.EMPTY;
    // water in the drowned rock, magma in the ember rock, black water below
    disc(SHAFT2 + 60, 760, 19, M.WATER); disc(SHAFT2 - 58, 812, 15, M.WATER); disc(SHAFT1 + 46, 768, 22, M.MAGMA, true); disc(SHAFT2 - 56, 962, 15, M.MAGMA, true);
    // the wyrm's lair: a hollow with a lake of magma
    for (let y = 880; y < 990; y++) for (let x = 630; x < 900; x++) { const e = Math.hypot((x - 765) / 122, (y - 932) / 46) + (noise(x, y, 14, 13) - 0.5) * 0.18; if (e < 1) { mat[y * SW + x] = y > 940 ? M.MAGMA : M.EMPTY; if (y > 940) w.life[y * SW + x] = 255; } }
    // the root's chamber, at the bottom of everything
    for (let y = 1350; y < 1500; y++) for (let x = 440; x < 840; x++) { const e = Math.hypot((x - 640) / 172, (y - 1430) / 62) + (noise(x, y, 16, 14) - 0.5) * 0.2; if (e < 1) mat[y * SW + x] = M.EMPTY; }
    return w;
  }
  // Cells of a shape, in the order they would be dug from a starting point (so a hollow grows outwards from it and
  // ends exactly the shape asked for).
  function cellsOf(test, x0, y0, x1, y1, from) {
    const out = [];
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (test(x, y)) out.push([x, y, Math.hypot(x - from[0], y - from[1]) + noise(x, y, 9, 21) * 14]);
    out.sort((a, b) => a[2] - b[2]); return out;
  }
  const along = (pts, r) => {   // a tunnel along a line of points; cells in the order the line is walked
    const out = [], seen = new Set(); let base = 0;
    for (let i = 1; i < pts.length; i++) { const [ax, ay] = pts[i - 1], [bx, by] = pts[i], len = Math.hypot(bx - ax, by - ay), n = Math.ceil(len);
      for (let k = 0; k <= n; k++) { const cx = ax + (bx - ax) * k / n, cy = ay + (by - ay) * k / n;
        for (let y = Math.floor(cy - r - 1); y <= cy + r + 1; y++) for (let x = Math.floor(cx - r - 1); x <= cx + r + 1; x++) { const key = y * SW + x; if (seen.has(key)) continue; if (Math.hypot(x - cx, y - cy) + (noise(x, y, 5, 22) - 0.5) * 2.4 <= r) { seen.add(key); out.push([x, y, base + k]); } } }
      base += n; }
    return out;
  };
  // a way down that a digger could walk: ramps, a little to one side and then the other
  const zig = (x, y0, y1, amp, step) => { const p = [[x, y0]]; let k = 0; for (let y = y0 + step; y < y1 - step * 0.5; y += step) p.push([x + (k++ % 2 ? amp : -amp), y]); p.push([x, y1]); return p; };
  const pathAt = (pts, f) => { let len = 0; const seg = []; for (let i = 1; i < pts.length; i++) { const d = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); seg.push(d); len += d; }
    let d = clamp01(f) * len; for (let i = 0; i < seg.length; i++) { if (d <= seg[i]) { const k = d / seg[i]; return { x: lerp(pts[i][0], pts[i + 1][0], k), y: lerp(pts[i][1], pts[i + 1][1], k) }; } d -= seg[i]; } const e = pts[pts.length - 1]; return { x: e[0], y: e[1] }; };
  const P1 = zig(SHAFT1, FLOOR - 2, 806, 13, 62), P2 = zig(SHAFT2, FLOOR - 2, 1340, 19, 78), P2cut = P2.findIndex(p => p[1] > 700), P2a = P2.slice(0, P2cut + 1), P2b = P2.slice(P2cut);
  const FACE = y => 332 + Math.max(0, FLOOR - y) * 0.5;   // the mountain's side, where the diggers went in
  const rect = (x0, y0, x1, y1) => { const out = []; for (let y = y1; y >= y0; y--) for (let x = x0; x <= x1; x++) out.push([x, y, 0]); return out; };   // bottom row first: how a wall goes up
  const hallTest = (x, y) => { const f = (x - 650) / 150; if (Math.abs(f) > 1 || y >= FLOOR) return false; return y >= FLOOR - (30 + 26 * Math.sqrt(1 - f * f) + (noise(x, 0, 9, 31) - 0.5) * 5); };

  // A job puts a material into a list of cells between two times (digging is putting in nothing).
  function job(cells, t0, t1, m, o = {}) { S.jobs.push({ cells, t0, t1, m, i: 0, ...o }); }
  function runJobs(t) {
    const w = S.set;
    for (const j of S.jobs) {
      if (t < j.t0 || j.i >= j.cells.length) continue;
      const to = Math.min(j.cells.length, Math.ceil(j.cells.length * (j.ease ? ease(span(t, j.t0, j.t1)) : span(t, j.t0, j.t1))));
      for (; j.i < to; j.i++) {
        const [x, y] = j.cells[j.i], i = y * SW + x, was = w.mat[i];
        if (j.only != null && was !== j.only) continue;
        let m = j.m;
        if (m === M.EMPTY && j.rubble && was === M.DIRT && hash(x, y, 41) < j.rubble) m = M.EARTH;
        if (was !== m) { w.put(i, m); w.wakeAt(x, y); if (j.m === M.MAGMA) w.life[i] = 255; }
        if (j.dust && hash(x, y, 42) < j.dust && S.parts.length < 500) S.parts.push({ x, y, vx: (hash(x, y, 43) - 0.5) * 30, vy: -10 - hash(x, y, 44) * 30, mat: -1, color: [176, 132, 120], life: 0.4 + hash(x, y, 45) * 0.5, g: 90 });
      }
      j.front = j.cells[Math.max(0, j.i - 1)];
    }
  }

  // ---------- starting ----------
  function start(o) {
    stop(true);
    const set = buildSet();
    S = { o, t: -PRE, set, jobs: [], parts: [], fx: [], cues: new Set(), acc: 0, black: 1, cam: { x: 556, y: 160 }, real: false, hint: 0, done: false,
      diggers: [], specks: [], golems: [], roots: [], lamps: [], king: null, enemies: [], boss: null, heart: null, shake: 0, sock: 0, quiet: !!o.quiet };
    S.scene = { world: set, players: [{ x: 0, y: 0, dead: true, id: 0, slots: [null, null], facing: 1, aim: 0, skin: 0, hp: 1, maxHp: 1, chips: [], channels: {} }], me: 0, enemies: S.enemies, dummies: [], boss: null,
      time: 0, shake: 0, loot: [], bits: [], projectiles: [], parts: S.parts, fx: S.fx, tablets: [], found: new Set(), opened: new Set(), read: new Set() };
    plan();
    const el = $('intro'); el.hidden = false; el.className = 'intro' + (o.reduced ? ' still' : '');
    $('inSocks').innerHTML = STRIKES.map(([e]) => `<i class="in-sock" data-el="${e}" style="--c:${KData.elements[e].css}">${window.KIcon ? KIcon(e) : ''}</i>`).join('');
    $('inSkip').textContent = ''; $('inLine').textContent = '';
    o.R.motes.length = 0;
    sound('mood', 'intro');
  }
  // v1.43 (plan step 5): the ending, played on the same set as the opening: outside the mountain at night in falling
  // snow; the snow stops, the light comes, the snow on the ground goes back to water and the ground greens, and the
  // diggers walk home to the mountain; the lines are KData.story.ending. A press asks, a second skips, as the opening.
  function startEnding(o) {
    stop(true);
    const set = buildSet();
    const out = set.biomes.find(B => B.id === 'outside'); if (out) { out.bg = [88, 66, 70]; out.crust = [226, 230, 238]; }   // a sky the dawn can warm (dark at night all the same)
    S = { o, mode: 'ending', lines: KData.story.ending, t: -1.2, t0: -1.2, set, jobs: [], parts: [], fx: [], cues: new Set(), acc: 0, black: 1, cam: { x: 214, y: FLOOR - 46 }, real: false, hint: 0, done: false,
      diggers: [], specks: [], golems: [], roots: [], lamps: [], columns: [], banners: [], king: null, enemies: [], boss: null, heart: null, shake: 0, sock: 0, quiet: !!o.quiet, day: 0, snow: [], green: [] };
    S.scene = { world: set, players: [{ x: 0, y: 0, dead: true, id: 0, slots: [null, null], facing: 1, aim: 0, skin: 0, hp: 1, maxHp: 1, chips: [], channels: {} }], me: 0, enemies: S.enemies, dummies: [], bosses: [], champs: [],
      time: 0, shake: 0, loot: [], bits: [], projectiles: [], parts: S.parts, fx: S.fx, tablets: [], found: new Set(), opened: new Set(), read: new Set() };
    // snow lying on the ground outside, and the ground under it that will green
    for (let x = 6; x < FACE(FLOOR) - 4; x++) { let y = FLOOR - 60; while (y < FLOOR + 10 && !set.solid(x, y)) y++; if (y >= FLOOR + 10) continue;
      for (const dy of [1, 2]) if (set.get(x, y - dy) === M.EMPTY) { set.put((y - dy) * SW + x, M.ICE); S.snow.push((y - dy) * SW + x); }
      if (set.get(x, y) === M.DIRT) S.green.push(y * SW + x); }
    for (let k = 0; k < 7; k++) digger(-30 - k * 26, FLOOR - 1, { home: 318 - k * 14 - (k % 2) * 4, vx: 0 });
    const el = $('intro'); el.hidden = false; el.className = 'intro' + (o.reduced ? ' still' : '');
    $('inSocks').innerHTML = ''; $('inSkip').textContent = ''; $('inLine').textContent = '';
    o.R.motes.length = 0;
    sound('mood', 'intro');
  }
  function endingUpdate(dt) {
    const t = S.t, w = S.set;
    S.black = t < 1 ? 1 - ease(span(t, -1.2, 1)) : ease(span(t, 27.4, 28.8));
    S.day = ease(span(t, 8.6, 19));
    if (S.parts.length < 420 && t < 11) for (let k = 0; k < (t < 6 ? 2 : 1); k++) if (Math.random() < 1 - span(t, 4, 11)) { const x = Math.random() * 400, y = S.cam.y - 130 + (S.parts.length < 60 ? Math.random() * 180 : 0); if (x < FACE(y) - 6) S.parts.push({ x, y, vx: -8 + Math.random() * 10, vy: 26 + Math.random() * 22, mat: -1, color: [226, 232, 246], life: 9, g: 0, snow: true }); }
    // the snow goes back to water, then the ground greens, from the mountain outwards
    const melt = Math.floor(S.snow.length * span(t, 13.4, 18));
    for (let k = S.melted || 0; k < melt; k++) { const i = S.snow[S.snow.length - 1 - k]; if (w.mat[i] === M.ICE) { w.put(i, M.WATER); w.wakeAt(i % SW, (i / SW) | 0); } }
    S.melted = melt;
    const grow = Math.floor(S.green.length * span(t, 15.5, 22));
    for (let k = S.greened || 0; k < grow; k++) { const i = S.green[S.green.length - 1 - k]; if (w.mat[i] === M.DIRT) { w.put(i, M.MOSS); w.wakeAt(i % SW, (i / SW) | 0); } }
    S.greened = grow;
    // they come home
    for (const d of S.diggers) {
      const tx = lerp(-30 - S.diggers.indexOf(d) * 26, d.home, ease(span(t, 17.4, 25.2)));
      d.vx = tx > d.x + 0.05 ? 1 : 0; d.x = tx; d.face = 1;
      let y = FLOOR + 8; while (y > FLOOR - 28 && w.solid(Math.round(d.x), y - 1)) y--; d.y = y;
    }
    S.cam.x = lerp(214, 262, ease(span(t, 14, 26)));
    if (t >= 28.8) { finish(); return; }
  }
  const lamp = (x, y, at) => { const d = { kind: 'lamp', x, y, lit: 0, at }; S.set.decor.push(d); S.lamps.push(d); return d; };
  const digger = (x, y, o = {}) => { const d = { x, y, face: 1, hood: HOODS[S.diggers.length % HOODS.length], lit: 1, swing: 0, vx: 0, bow: 0, gone: false, ...o }; S.diggers.push(d); return d; };

  // Everything the set does, laid out once: what is dug and built and when. (The figures are moved in update.)
  function plan() {
    const w = S.set;
    // 1. the hall grows out of the first pocket; tunnels, a pit and its bridge, the door's frame, the king's dais
    job(cellsOf((x, y) => x >= 326 && x <= 562 && y < FLOOR && y >= FLOOR - 24 + Math.round(3 * noise(x, 0, 14, 11)), 326, FLOOR - 28, 562, FLOOR - 1, [330, FLOOR - 8]), 3.5, 5.3, M.EMPTY, { dust: 0.04, id: 'way' });
    job(cellsOf(hallTest, 500, FLOOR - 60, 800, FLOOR - 1, [562, FLOOR - 8]), 5.2, 8.8, M.EMPTY, { dust: 0.03, ease: true });
    job(along([[540, FLOOR - 4], [486, 232], [446, 300]], 7), 6.0, 8.4, M.EMPTY, { dust: 0.03 });
    job(along([[764, FLOOR - 4], [822, 240], [858, 312]], 7), 6.6, 9.0, M.EMPTY, { dust: 0.03 });
    job(along([[446, 300], [520, 280], [620, 286], [706, 268], [822, 240]], 8), 8.0, 10.6, M.EMPTY, { dust: 0.03 });
    job(cellsOf((x, y) => Math.hypot((x - 610) / 22, (y - 300) / 34) < 1, 588, 286, 632, 334, [610, 290]), 9.4, 10.4, M.EMPTY, {});
    job(rect(586, 293, 634, 294), 10.5, 11.1, M.WOOD);
    job([...rect(496, FLOOR - 30, 500, FLOOR - 1), ...rect(517, FLOOR - 30, 521, FLOOR - 1), ...rect(496, FLOOR - 34, 521, FLOOR - 31)].sort((a, b) => b[1] - a[1]), 6.6, 7.8, M.BRICK);
    job(rect(728, FLOOR - 6, 782, FLOOR - 1), 8.6, 9.5, M.BRICK);
    for (const [x, y, at] of [[572, 150, 5.8], [612, 138, 5.4], [668, 132, 6.2], [724, 138, 7.0], [778, 152, 7.7], [506, 214, 7.3], [468, 268, 8.2], [800, 214, 8.0], [846, 280, 8.9], [548, 268, 9.3], [664, 266, 9.9], [756, 250, 10.4]]) lamp(x, y, at);
    S.columns = [[560, 8.9], [640, 9.2], [706, 9.5]].map(([x, at]) => { const d = { kind: 'column', x: x - 3, y0: FLOOR, y1: FLOOR - 1, w: 7, cap: true, at, top: FLOOR - 40 }; w.decor.push(d); return d; });
    S.banners = [[598, 10.0, [150, 60, 70]], [676, 10.3, [70, 80, 150]], [750, 10.6, [150, 60, 70]]].map(([x, at, col]) => { const d = { kind: 'banner', x: x - 3, y0: FLOOR - 50, len: 0, col, seed: x, at }; w.decor.push(d); return d; });
    // where the diggers go about their work: every way starts at the mouth of the cave, so nobody appears from nowhere
    const IN = [330, FLOOR - 1];
    S.tracks = [[IN, [560, FLOOR - 1], [640, FLOOR - 1], [770, FLOOR - 1]], [IN, [540, FLOOR - 1], [486, 236], [446, 304]], [IN, [764, FLOOR - 1], [822, 244], [858, 316]], [IN, [540, FLOOR - 1], [486, 236], [446, 306], [520, 286], [600, 291], [706, 274], [822, 246]]];
    for (let k = 0; k < 11; k++) S.specks.push({ tr: k % 4, at: 6.1 + k * 0.42, ph: 0, sp: 1.7 + hash(k, 0, 52) * 1.1, lit: 1, hood: HOODS[k % HOODS.length] });   // more arrive over the years
    // 3. the diggers' shaft, and the magma that ends it
    job(along(P1, 7), 19.3, 22.5, M.EMPTY, { rubble: 0.02, id: 'shaft1' });
    job(along([[SHAFT1 + 4, 792], [SHAFT1 + 28, 780]], 6), 22.5, 22.8, M.EMPTY, {});
    job(along(P1, 8).filter(c => c[1] > 630).sort((a, b) => b[1] - a[1]), 22.75, 24.9, M.MAGMA, { only: M.EMPTY });   // and it rises up the shaft after them
    for (let k = 1; k < P1.length - 1; k += 2) lamp(P1[k][0] + 2, P1[k][1] - 4, 19.3 + (P1[k][1] - FLOOR) / 626 * 3.2).shaft = true;
    // 4. the forge and the hall of golems (dug while the picture is elsewhere), the furnace, the block of stone
    job(cellsOf((x, y) => x >= 800 && x <= 1430 && y < FLOOR && y >= FLOOR - (x < 852 ? 22 : x < 964 ? 44 : 36) - Math.round(3 * noise(x, 0, 12, 61)), 800, FLOOR - 50, 1430, FLOOR - 1, [800, FLOOR - 8]), 11.6, 11.7, M.EMPTY);
    job([...rect(930, FLOOR - 28, 958, FLOOR - 25), ...rect(954, FLOOR - 24, 958, FLOOR - 1), ...rect(930, FLOOR - 4, 953, FLOOR - 1), ...rect(944, FLOOR - 44, 949, FLOOR - 29)], 11.7, 11.8, M.BRICK);
    job(rect(934, FLOOR - 9, 951, FLOOR - 5), 11.8, 11.9, M.COAL);
    job(rect(884, FLOOR - 13, 898, FLOOR - 1), 11.8, 11.9, M.ROCK, { id: 'block' });
    for (const x of [876, 1000, 1090, 1170, 1240, 1310, 1380]) lamp(x, FLOOR - 28, 11.9);
    for (let k = 0; k < 8; k++) S.golems.push({ x: 1180 + k * 30, y: FLOOR, skin: [1, 2, 3, 0, 2, 1, 3, 0][k], flip: true, eyes: 0, asleep: 0.02, at: 0, seed: 21 + k, row: true });
    // 5. the golems' shaft (its top is there when the picture arrives), and what it passes
    job(along(P2a, 11), 34.9, 35.0, M.EMPTY);
    job(along(P2b, 11), 35.2, 41.6, M.EMPTY, { rubble: 0.012, dust: 0.02, id: 'shaft2' });
    job(along([[SHAFT2, 1338], [SHAFT2 + 22, 1366], [SHAFT2 + 40, 1380]], 12), 41.7, 42.1, M.EMPTY, { dust: 0.05 });
    // 7. the door
    job(rect(501, FLOOR - 30, 516, FLOOR - 1), 52.0, 53.4, M.BRICK, { id: 'door' });
  }

  // ---------- sound ----------
  function sound(name, a, b) {
    if (!S || S.quiet || !window.KAudio) return;
    if (name === 'mood') KAudio.setMood(a); else KAudio.cue(name, a == null ? 1 : a, b || 0);
  }
  // do something once when the time passes t
  function at(t, key, fn) { if (S.t >= t && !S.cues.has(key)) { S.cues.add(key); fn(); } }
  const flash = (x, y, r, color, T = 0.5) => S.fx.push({ kind: 'flash', x, y, r, color, t: 0, T });
  const burst = (x, y, n, color, sp = 60, life = 0.7, g = 120) => { for (let k = 0; k < n && S.parts.length < 600; k++) { const an = Math.random() * Math.PI * 2, v = sp * (0.3 + Math.random()); S.parts.push({ x, y, vx: Math.cos(an) * v, vy: Math.sin(an) * v - sp * 0.3, mat: -1, color, life: life * (0.5 + Math.random()), g }); } };
  // a root: a wandering line that grows from a point towards another
  function root(x0, y0, x1, y1, t0, t1, wig = 9) {
    const pts = [], n = Math.ceil(Math.hypot(x1 - x0, y1 - y0)), sd = S.roots.length * 13;
    for (let k = 0; k <= n; k++) { const f = k / n, px = -(y1 - y0) / n, py = (x1 - x0) / n, o = (noise(k, sd, 14, 71) - 0.5) * 2 * wig * Math.sin(f * Math.PI); pts.push([Math.round(x0 + (x1 - x0) * f + px * o), Math.round(y0 + (y1 - y0) * f + py * o)]); }
    const r = { pts, t0, t1, n: 0 }; S.roots.push(r); return r;
  }

  // ---------- the story, moment by moment ----------
  function update(dt) {
    if (S.mode === 'ending') { endingUpdate(dt); if (S && !S.done) settle(dt); return; }   // (v1.46, review: the ending's snow hung still)
    const t = S.t, w = S.set, sc = S.scene;
    S.shake = Math.max(0, S.shake - dt * 9);
    if (!S.real) runJobs(t);
    // lamps kindle; columns rise; banners unroll
    for (const d of S.lamps) if (d.at != null && t >= d.at && !d.out) { if (d.lit === 0 && Math.abs(t - d.at) < 0.2 && t > 2.2) sound('kindle', 0.5); d.lit = Math.min(1, d.lit + dt * 4); }
    for (const d of S.columns) if (t >= d.at) d.y0 = Math.round(lerp(FLOOR - 1, d.top, ease(span(t, d.at, d.at + 0.6))));
    for (const d of S.banners) if (t >= d.at) d.len = Math.round(26 * ease(span(t, d.at, d.at + 0.8)));

    // ----- 0. they came under the mountain: the cold outside, the first strike, the way in -----
    if (t < 5.6) {
      if (!S.first) { S.day = 1; for (let k = 0; k < 5; k++) digger(318 - k * 15 - (k % 2) * 4, FLOOR - 1, { came: k }); S.first = S.diggers[0]; }
      const j = S.jobs.find(q => q.id === 'way'), fx = j.front ? Math.max(326, j.front[0]) : 326;
      for (const d of S.diggers) if (d.came != null) {
        const x0 = 318 - d.came * 15 - (d.came % 2) * 4 - 290, stand = 318 - d.came * 15 - (d.came % 2) * 4;
        if (t < 1.9) { d.x = lerp(x0, stand, span(t, -1.9, 1.9)); d.vx = 1; } else if (t < 3.6) { d.x = stand; d.vx = 0; } else { const tx = Math.max(stand, fx - 12 - d.came * 13); d.vx = tx > d.x + 0.5 ? 1 : 0; d.x = Math.min(tx, d.x + 150 * dt); }
        let y = FLOOR + 8; while (y > FLOOR - 28 && w.solid(Math.round(d.x), y - 1)) y--; d.y = y;   // the ground under its feet (not the roof of the way in)
      }
      for (const [k, st] of [[0, 2.0], [1, 2.5], [2, 3.0], [3, 3.4]]) at(st, 'pick' + k, () => { S.first.swing = 0.22; sound('pick', 0.9); flash(330, FLOOR - 9, 10, [255, 220, 150], 0.18); burst(330, FLOOR - 9, 7, [255, 214, 150], 50, 0.3); });
      S.cam.x = lerp(286, 556, ease(span(t, 3.7, 5.6))); S.cam.y = lerp(146, 160, ease(span(t, 3.7, 5.6))); S.black = 1 - ease(span(t, 0.1 - PRE, 1.3 - PRE));
      for (const [k, st] of [[0, -3.9], [1, -2.3], [2, -0.8], [3, 0.9]]) at(st, 'wind' + k, () => sound('whoosh', 0.35, k % 2 ? 0.5 : -0.5));
      const beat = Math.floor(t * 6); if (beat !== S.beat && t > 3.6) { S.beat = beat; sound('pick', 0.3, 0.3); }
    }
    // snow, wherever the outside is in the picture
    if (!S.real && S.cam.x < 640 && S.cam.y < 320 && S.parts.length < 420) for (let k = 0; k < (t < 0 ? 5 : 2); k++) { const x = Math.random() * 400, y = S.cam.y - 130 + (S.parts.length < 60 ? Math.random() * 180 : 0); if (x < FACE(y) - 6) S.parts.push({ x, y, vx: (t < 0 ? -34 : -8) + Math.random() * 10, vy: 26 + Math.random() * 22, mat: -1, color: [226, 232, 246], life: 9, g: 0, snow: true }); }
    // ----- 1. a hundred years in a few seconds -----
    if (t >= 5.6 && t < 12.6) {
      at(5.6, 'in', () => { S.day = 0.35;   // the five who came go on about their work: no one vanishes
        S.diggers.forEach((d, k) => { d.gone = true; const tr = k % 4, pts = S.tracks[tr]; let len = 0; for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); S.specks.push({ tr, at: 5.6, ph: clamp01((d.x - 330) / len), sp: 1.6 + k * 0.25, lit: 1, hood: d.hood }); }); });
      S.cam.x = lerp(556, 650, ease(span(t, 5.6, 10.5))); S.cam.y = lerp(160, 206, ease(span(t, 5.6, 10.5)));
      const beat = Math.floor(t * (3 + span(t, 4, 9) * 5)); if (beat !== S.beat && t < 11.2) { S.beat = beat; sound('pick', 0.25 + 0.2 * Math.random(), (Math.random() - 0.5) * 1.2); }
      if (t > 11.5) { S.cam.x = lerp(650, 706, ease(span(t, 11.5, 12.6))); S.cam.y = lerp(206, 150, ease(span(t, 11.5, 12.6))); }
    }
    // ----- 2. the king, and what he wanted -----
    if (t >= 11.6 && t < 19.3) {
      if (!S.king) {
        S.king = { kind: 'boss', type: 'hollowking', boss: true, art: KING, pal: KING_PAL, scale: 1, x: 756, y: FLOOR - 6, facing: -1, state: 'idle', id: 3, point: 0, alive: 1, lit: 0 };
        // those in the hall gather before him (walking from wherever their work had them); the rest stay at theirs
        const here = S.specks.filter(s => s.tr === 0 || s.tr === 1).slice(0, 6); S.specks = S.specks.filter(s => !here.includes(s));
        for (let k = 0; k < 6; k++) { const q = here[k] && speck(here[k]), from = q && Math.abs(q.y - FLOOR) < 4 ? q.x : (k % 2 ? 520 - k * 12 : 800 + k * 10); digger(from, FLOOR, { face: 1, court: true, from, to: 610 + k * 17 + (k % 2) * 3, hood: here[k] ? here[k].hood : HOODS[k % 4] }); }
      }
      for (const d of S.diggers) if (d.court) { const k = ease(span(t, 11.6, 12.9)); d.x = lerp(d.from, d.to, k); d.vx = k < 1 ? 1 : 0; d.face = k < 1 ? Math.sign(d.to - d.from) || 1 : 1; }
      S.king.point = ease(span(t, 13.1, 13.6));
      for (const d of S.diggers) if (d.court) d.bow = span(t, 13.7 + (d.x % 5) * 0.04, 14.0 + (d.x % 5) * 0.04);
      if (t >= 12.6) {   // the picture sinks through the mountain to what lies at the bottom
        const k = ease(span(t, 14.7, 18.0)); S.cam.x = lerp(706, 640, k); S.cam.y = lerp(150, 1404, k * k * (3 - 2 * k) * 0.35 + k * 0.65);
        S.gaze = span(t, 14.7, 15.2) * (1 - span(t, 17.6, 18.2));
      }
      if (!S.heart) S.heart = { kind: 'boss', type: 'heartroot', boss: true, scale: 2, shut: true, x: 640, y: 1432, facing: 1, state: 'idle', id: 4, glow: 0.3 };
      at(11.7, 'anchors', () => { for (const [x, y] of [[520, 1384], [590, 1366], [640, 1362], [700, 1368], [770, 1388], [486, 1440], [800, 1444], [560, 1486], [716, 1488]]) root(640, 1410, x, y, -2, -1, 7); });   // the roots that hold the chamber
      for (const [k, st] of [[0, 16.6], [1, 17.5], [2, 18.4]]) at(st, 'hb' + k, () => { sound('beat', 0.5 + k * 0.2); S.heart.pulse = 1; });
      S.black = Math.max(span(t, 18.9, 19.25), 0);
    }
    // ----- 3. no one could dig that deep -----
    if (t >= 19.25 && t < 25.2) {
      at(19.25, 'cut3', () => { S.o.R.motes.length = 0; for (const d of S.diggers) d.gone = true; S.king.hide = true; for (let k = 0; k < 4; k++) S.specks.push({ shaft: true, off: k * 16, lit: 1 }); });
      const f1 = span(t, 19.3, 22.5), fy = pathAt(P1, f1).y;
      const flee = span(t, 22.8, 24.8);
      S.cam.x = SHAFT1 + 6; S.cam.y = t < 22.8 ? Math.max(206, fy - 36) : lerp(772, 700, ease(flee));
      S.black = Math.max(1 - span(t, 19.25, 19.6), span(t, 24.75, 25.1));
      const beat = Math.floor(t * 7); if (beat !== S.beat && t < 22.4) { S.beat = beat; sound('pick', 0.3, 0.2); }
      at(22.55, 'magma', () => { sound('explosion', 0.9); sound('rumble', 1); S.shake = 5; flash(SHAFT1 + 14, 786, 30, [255, 150, 60], 0.6); });
      for (const s of S.specks) if (s.shaft) { const q = pathAt(P1, f1 - 0.012 - s.off / 640 - Math.max(0, t - 22.7) * (0.24 + s.off / 400)); s.x = Math.round(q.x); s.y = Math.round(q.y) + 5; s.lit = 1 - span(t, 24.2, 24.7); }
      for (const d of S.lamps) if (d.shaft) { const out = 23.0 + (800 - d.y) / 600 * 1.6; if (t > out) { d.out = true; d.lit = Math.max(0, d.lit - dt * 5); } }
    }
    // ----- 4. the forge -----
    if (t >= 25.1 && t < 35.1) {
      at(25.1, 'cut4', () => { S.o.R.motes.length = 0; S.specks.length = 0; S.king.hide = false; S.king.x = 866; S.king.y = FLOOR; S.king.facing = 1; S.king.point = 0; S.smith = digger(918, FLOOR, { face: -1 }); });
      // the furnace burns
      if (Math.random() < 0.8) for (let k = 0; k < 3; k++) { const x = 934 + (Math.random() * 18 | 0), y = FLOOR - 10 - (Math.random() * 3 | 0); if (w.get(x, y) === M.EMPTY) { w.set(x, y, M.FIRE); w.life[y * SW + x] = 10 + Math.random() * 14; w.wakeAt(x, y); } }
      S.black = Math.max(1 - span(t, 25.1, 25.5), span(t, 34.7, 35.05));
      S.cam.x = lerp(905, 1285, ease(span(t, 33.0, 34.9))); S.cam.y = 152;
      S.sock = span(t, 27.2, 27.6) * (1 - span(t, 32.6, 33.2));
      const B = [891, FLOOR - 7];
      STRIKES.forEach(([el, st], k) => at(st, 'strike' + k, () => {
        const col = KData.elements[el].color; S.struck = k + 1; flash(B[0], B[1], 34, col, 0.55); S.shake = 2.5; burst(B[0], B[1] - 4, 26, col, 80, 0.8);
        if (el === 'fire') { sound('fireball', 1); for (let i = 0; i < 26; i++) { const x = 882 + (Math.random() * 18 | 0), y = FLOOR - 15 - (Math.random() * 4 | 0); if (w.get(x, y) === M.EMPTY) { w.set(x, y, M.FIRE); w.life[y * SW + x] = 16 + Math.random() * 16; w.wakeAt(x, y); } } }
        if (el === 'water') { sound('splash', 1); for (let i = 0; i < 46; i++) { const x = 880 + (Math.random() * 22 | 0), y = FLOOR - 34 - (Math.random() * 8 | 0); if (w.get(x, y) === M.EMPTY) { w.set(x, y, M.WATER); w.wakeAt(x, y); } } }
        if (el === 'earth') { sound('earth', 1); for (let i = 0; i < 40; i++) { const x = 880 + (Math.random() * 22 | 0), y = FLOOR - 36 - (Math.random() * 10 | 0); if (w.get(x, y) === M.EMPTY) { w.set(x, y, M.EARTH); w.wakeAt(x, y); } } }
        if (el === 'lightning') { sound('bolt', 1); const pts = []; for (let i = 0; i <= 7; i++) pts.push({ x: B[0] + (i && i < 7 ? (Math.random() - 0.5) * 12 : 0), y: FLOOR - 46 + i * 5 }); S.fx.push({ kind: 'bolt', pts, color: col, wide: 2, t: 0, T: 0.35 }); }
      }));
      // the four gather round the stone and it comes apart into a ring of pieces, which close into a golem
      at(31.25, 'gather', () => { for (let y = FLOOR - 40; y < FLOOR; y++) for (let x = 874; x <= 908; x++) { const m = w.get(x, y); if (m !== M.EMPTY && m !== M.BRICK && m !== M.DIRT) w.set(x, y, M.EMPTY); }
        S.shards = []; for (let k = 0; k < 54; k++) S.shards.push({ a: Math.random() * 6.283, r: 5 + Math.random() * 8, R: 20 + Math.random() * 16, h: Math.random(), sp: 5 + Math.random() * 4 });
        sound('whoosh', 1); sound('rune', 0.8); S.shake = 2; });
      S.form = t >= 31.25 && t < 32.25 ? span(t, 31.25, 32.2) : 0;
      at(32.2, 'stand', () => {   // and it stands
        S.shards = null; S.fx.push({ kind: 'ring', x: 891, y: FLOOR - 9, r0: 4, r1: 46, color: [255, 226, 160], t: 0, T: 0.6 });
        for (let y = FLOOR - 40; y < FLOOR; y++) for (let x = 874; x <= 908; x++) { const m = w.get(x, y); if (m !== M.EMPTY && m !== M.BRICK && m !== M.DIRT) { w.set(x, y, M.EMPTY); } }
        S.golems.push(S.made = { x: 891, y: FLOOR, skin: 0, flip: false, eyes: 0, asleep: 0.02, born: 32.2, seed: 3 });
        flash(891, FLOOR - 9, 40, [255, 240, 210], 0.6); burst(891, FLOOR - 6, 34, [176, 170, 160], 70, 0.7); sound('slam', 0.8); S.shake = 4;
      });
      at(32.75, 'eyes', () => { S.made.at = 32.75; sound('stone', 1); });
      for (const g of S.golems) if (g.row && !g.at && S.cam.x > g.x - 96) { g.at = t; sound('kindle', 0.6 + (g.x - 1180) / 600, (g.x - S.cam.x) / 200); }
    }
    for (const g of S.golems) if (g.at) g.eyes = g.dark ? Math.max(0, g.eyes - dt * 3) : Math.min(1, (t - g.at) * 3);
    // ----- 5. they did not tire -----
    if (t >= 35.05 && t < 42.2) {
      at(35.05, 'cut5', () => { S.o.R.motes.length = 0; for (const d of S.diggers) d.gone = true; S.king.hide = true; S.golems = S.golems.filter(g => g.row);
        for (let k = 0; k < 3; k++) S.golems.push({ x: SHAFT2 + [0, -5, 5][k], y: 0, skin: [0, 2, 3][k], flip: k === 1, eyes: 1, at: 1, asleep: 0, dig: true, up: k * 26, seed: 31 + k }); });
      const f2 = span(t, 35.2, 41.6), fr = pathAt(P2b, f2 - 0.012), fy = fr.y;
      for (const g of S.golems) if (g.dig) { const q = pathAt(P2b, f2 - 0.012 - g.up / 660); g.x = q.x; g.y = q.y + 9; g.flip = pathAt(P2b, f2 - g.up / 660).x < q.x; }
      S.cam.x = SHAFT2 + 46; S.cam.y = Math.min(1320, fy) - 22;
      S.black = 1 - span(t, 35.05, 35.4);
      [36.0, 37.2, 38.3, 39.3, 40.2, 40.9, 41.5].forEach((st, k) => at(st, 'hb5' + k, () => sound('beat', 0.35 + k * 0.1)));
      const beat = Math.floor(t * 9); if (beat !== S.beat && t < 41.6) { S.beat = beat; sound('earth', 0.22, 0); }
      at(41.7, 'through', () => { sound('crumble', 1); S.shake = 4; });
      if (t > 41.7) { const k = ease(span(t, 41.7, 42.6)); S.cam.x = lerp(SHAFT2 + 46, 640, k); S.cam.y = lerp(1318, 1408, k); }
    }
    // ----- 6. the root woke -----
    if (t >= 42.2 && t < 50.4) {
      const H = S.heart;
      if (t < 46.9) {
        const k = ease(span(t, 44.2, 46.2)); S.cam.x = lerp(640, 668, k); S.cam.y = lerp(1408, 926, k);
        at(43.4, 'open', () => { H.shut = false; H.glow = 1; H.pulse = 1.6; sound('stirs', 1); sound('roar', 0.7); sound('beat', 1); S.shake = 6; flash(640, 1410, 90, [255, 110, 100], 0.9); sound('mood', 'boss');
          root(640, 1396, SHAFT2 + 36, 1376, 43.5, 44.0, 6); root(SHAFT2 + 36, 1376, SHAFT2, 1340, 43.9, 44.3, 4);
          { const up = P2b.filter(p => p[1] > 860).reverse(), n = up.length - 1; for (let i = 0; i < n; i++) for (const o of [-5, 5]) root(up[i][0] + o, up[i][1], up[i + 1][0] + o, up[i + 1][1], 44.3 + i / n * 1.7, 44.3 + (i + 1) / n * 1.7 + 0.05, 3); }
          root(640, 1400, 520, 1440, 43.5, 44.4, 12); root(640, 1400, 770, 1436, 43.5, 44.4, 12); root(SHAFT2 + 8, 960, 640, 930, 45.5, 45.9, 4); root(640, 930, 720, 944, 45.8, 46.3, 6); });
        for (const g of S.golems) if (g.dig && t > 44.1 + g.up / 200) { g.dark = true; g.asleep = Math.min(0.5, (g.asleep || 0) + dt); }
        at(45.9, 'wyrm', () => { S.boss = sc.boss = { type: 'emberwyrm', x: 760, y: 950, trail: [], facing: -1, state: 'swim', flash: 0, stranded: false, dead: false, t0: 45.9 }; sound('roar', 1); S.shake = 3;
          for (const [x, y] of [[700, 900], [812, 906], [752, 890]]) S.enemies.push({ kind: 'moth', x, y, w: 13, h: 6, facing: -1, flying: true, state: 'idle', id: S.enemies.length, ghost: true, born: 45.9 + S.enemies.length * 0.25, hp: 1, maxHp: 1, by: y }); });
        S.black = span(t, 46.7, 46.95);
      } else {   // the king goes down alone
        at(46.95, 'cut6', () => { S.o.R.motes.length = 0; S.boss = sc.boss = null; S.enemies.length = 0; S.golems = S.golems.filter(g => g.row); const K = S.king; K.hide = false; K.x = 756; K.y = FLOOR - 6; K.facing = -1; K.point = 0;
          for (const d of S.lamps) if (d.y < FLOOR && d.x < 800) { d.out = true; d.lit = 0.55; }
          // up out of the two ways down, across the floor of his hall, and from the walls
          root(SHAFT2, FLOOR + 40, SHAFT2 + 4, FLOOR - 2, 47.1, 47.5, 3); root(SHAFT2 + 4, FLOOR - 2, 726, FLOOR - 2, 47.5, 48.5, 2); root(SHAFT1, FLOOR + 40, SHAFT1 + 3, FLOOR - 2, 47.3, 47.7, 3); root(SHAFT1 + 3, FLOOR - 2, 728, FLOOR - 3, 47.7, 48.4, 2);
          root(800, FLOOR - 30, 784, FLOOR - 8, 47.9, 48.6, 5); root(700, FLOOR - 56, 742, FLOOR - 30, 48.0, 48.7, 6); root(726, FLOOR - 2, 748, FLOOR - 16, 48.5, 48.95, 3); root(784, FLOOR - 8, 764, FLOOR - 20, 48.6, 49.0, 3); root(742, FLOOR - 30, 754, FLOOR - 24, 48.7, 49.0, 2); sound('warnDelver', 0.8); });
        const K = S.king;
        at(48.5, 'creak', () => { sound('rumble', 0.7); S.shake = 2; });
        at(49.1, 'hollow', () => { K.alive = 0; K.art = null; K.pal = null; K.flashT = 0.25; sound('hollow', 1); sound('beat', 0.9); S.shake = 3; flash(K.x, K.y - 20, 46, [170, 130, 255], 0.9); });
        for (const d of S.lamps) if (d.y < FLOOR && d.x < 800 && t > 49.1) d.lit = Math.max(0.12, d.lit - dt * 0.6);
        S.cam.x = 716; S.cam.y = 150;
        S.black = Math.max(1 - span(t, 46.95, 47.3), span(t, 50.05, 50.4));
      }
      if (S.boss) { const b = S.boss, q = t - b.t0; b.x = 760 - q * 46 + Math.sin(q * 3) * 8; b.y = 950 - Math.sin(Math.min(Math.PI, q * 2.2)) * 44; b.facing = -1; b.trail.unshift({ x: b.x, y: b.y }); b.trail.unshift({ x: b.x, y: b.y }); if (b.trail.length > 90) b.trail.length = 90; }
      for (const e of S.enemies) { e.ghost = t < e.born + 0.5; e.y = e.by + Math.sin(t * 5 + e.id) * 3; e.asleep = t < e.born; }
    }
    // ----- 7. the doors, and what was left behind -----
    if (t >= 50.4 && t < 56.9) {
      at(50.4, 'cut7', () => { S.o.R.motes.length = 0; S.king.hide = true; S.roots.length = 0; S.diggers = S.diggers.filter(d => false);
        for (let k = 0; k < 6; k++) digger(566 + k * 22, FLOOR, { face: -1, run: 58 + (k % 3) * 6, lit: 1 }); for (const d of S.lamps) if (d.y < FLOOR && d.x < 800) { d.out = true; } });
      if (t < 53.75) {
          S.cam.x = 470; S.cam.y = 152;
        for (const d of S.diggers) if (d.run) { d.x -= d.run * dt; if (d.x < 236) d.gone = true; }
        for (const d of S.lamps) if (d.out && d.x < 800 && d.y < FLOOR) d.lit = Math.max(0, d.lit - dt * 1.2);
        const beat = Math.floor(t * 12); if (beat !== S.beat && t > 52.0 && t < 53.4) { S.beat = beat; sound('brick', 0.7, -0.3); }
        at(53.42, 'shut', () => { sound('door', 1); S.shake = 4; });
        S.day = 1;
        S.black = Math.max(1 - span(t, 50.4, 50.75), span(t, 53.5, 53.75));
      } else {
        at(53.75, 'cut7b', () => { S.o.R.motes.length = 0; for (const d of S.diggers) d.gone = true; S.day = 0; for (const g of S.golems) { g.eyes = 1; g.at = 1; } });
        S.cam.x = 1285; S.cam.y = 152;
        for (const g of S.golems) if (g.row && !g.dark && t > 54.3 + (1390 - g.x) / 210 * 1.5) { g.dark = true; sound('kindle', 0.3, (g.x - S.cam.x) / 200); }
        for (const d of S.lamps) if (d.x > 960) { d.out = true; d.lit = Math.max(0.0, 1 - span(t, 55.4, 56.4)); }
        S.black = Math.max(1 - span(t, 53.75, 54.1), span(t, 56.3, 56.8));
      }
    }
    // ----- 8 and 9. years; then one of them wakes -----
    if (t >= 56.85) {
      at(56.85, 'real', () => enterReal());
      const R = S.realState;
      R.lichen = ease(span(t, 57.2, 60.2)); R.root = span(t, 57.5, 60.4); R.amb = lerp(0.1, 0.3, span(t, 60.4, 63.4));
      S.black = Math.max(1 - span(t, 56.9, 57.6), S.o.replay ? span(t, END - 0.7, END - 0.05) : 0);
      at(60.42, 'touch', () => { sound('stone', 1); sound('beat', 0.7); R.stone = true; });
      R.flick = t > 60.42 && (t < 60.5 || (t > 60.62 && t < 60.7) || t > 60.8);
      for (const d of R.lamps) { const st = 61.0 + d.dist / 130 * 1.2; if (t > st) { if (!d.lit) sound('kindle', 0.5, (d.x - R.me.x) / 200); d.lit = Math.min(1, (d.lit || 0) + dt * 3); if (!d.lit) d.lit = 0.01; } }
      at(62.6, 'wake', () => { sound('wake', 1); S.shake = 2; R.woke = t; const p = R.me; flash(p.x, p.y - 9, 44, [255, 240, 210], 0.8); burst(p.x, p.y - 10, 30, [70, 104, 84], 46, 0.9, 160); });
      if (t >= END) { finish(); return; }
    }

    settle(dt);
  }
  // loose bits and flashes, and the set's own sand and water: every moment of the opening and the ending
  function settle(dt) {
    const t = S.t, w = S.set;
    for (const p of S.parts) { p.vy += (p.g || 0) * dt; p.x += p.vx * dt; p.y += p.vy * dt; p.life -= dt; if (p.snow && !S.real && S.set.solid(p.x | 0, p.y | 0)) p.life = 0; }
    for (let i = S.parts.length - 1; i >= 0; i--) if (S.parts[i].life <= 0) S.parts.splice(i, 1);
    for (const f of S.fx) f.t += dt;
    for (let i = S.fx.length - 1; i >= 0; i--) if (S.fx[i].t >= S.fx[i].T) S.fx.splice(i, 1);
    for (const d of S.diggers) d.swing = Math.max(0, d.swing - dt);
    for (const r of S.roots) r.n = Math.floor(r.pts.length * span(t, r.t0, r.t1));
    if (S.heart) S.heart.pulse = Math.max(0, (S.heart.pulse || 0) - dt * 1.6);
    if (S.king && S.king.flashT > 0) S.king.flashT -= dt;
    // the set's sand, water and magma move for real
    if (!S.real) { S.acc = Math.min(S.acc + dt, 0.05); while (S.acc >= 1 / 60) { S.acc -= 1 / 60; w.step([[Math.round(S.cam.x), Math.round(S.cam.y)]]); } }
  }

  // The last part is played in the real cave: the hall the player is about to stand in, dark, its golems asleep.
  function enterReal() {
    const g = S.o.game, p = S.o.me, w = g.world, l = w.lodestones[0];
    S.real = true; S.o.R.motes.length = 0; S.parts.length = 0; S.fx.length = 0; S.o.R.setWorld(w);
    const at0 = S.o.replay ? w.spawn : p, lamps = (w.decor || []).filter(d => d.kind === 'lamp' && Math.abs(d.x - at0.x) < 320 && Math.abs(d.y - at0.y) < 160);
    for (const d of lamps) { d.lit = 0; d.dist = Math.hypot(d.x - (l ? l.x : p.x), d.y - (l ? l.y : p.y)); }
    const me = Object.create(p), view = Object.create(g);
    if (S.o.replay) { me.x = w.spawn.x; me.y = w.spawn.y; me.facing = 1; me.dead = false; me.hp = me.maxHp; me.slots = [null, null]; }   // watched again later: the hall, not wherever the golem has got to
    view.players = [me]; view.me = 0; view.parts = S.parts; view.fx = S.fx; view.found = new Set(); view.shake = 0;
    S.realState = { lamps, me, view, lichen: 0, root: 0, amb: 0.1, stone: false, flick: false, woke: 0 };
    sound('mood', 'intro');
  }
  function restoreReal() { if (S && S.realState) for (const d of S.realState.lamps) { delete d.lit; delete d.dist; } }

  // ---------- drawing ----------
  function plotRows(R, rows, pal, x, y, flip, dim = 1) {
    const Wd = rows[0].length, ox = Math.round(x - R.cam.x) - (Wd >> 1), oy = Math.round(y - R.cam.y) - rows.length;
    for (let j = 0; j < rows.length; j++) for (let i = 0; i < Wd; i++) { const c = pal[rows[j][i]]; if (c) R.plot(ox + (flip ? Wd - 1 - i : i), oy + j, c[0] * dim, c[1] * dim, c[2] * dim); }
  }
  // the wood outside: pines under snow and a few bare trunks, standing on whatever the ground is there
  const PINE = ['.....w.....', '....wgw....', '....ggg....', '...wgggw...', '...ggggg...', '..wgggggw..', '..ggggggg..', '.wgggggggw.', '.ggggggggg.', 'wgggggggggw', '....ttt....', '....ttt....'];
  const BARE = ['..t...t..', '.t.t.t...', '..tt.t..t', '...ttt.t.', '....tttt.', '....tt...', '....tt...', '....tt...', '....tt...'];
  const TREES = [[18, 2, 0], [44, 1, 1], [66, 2, 0], [96, 1, 0], [118, 2, 1], [146, 1, 0], [168, 2, 0], [196, 1, 1], [222, 1, 0], [250, 2, 0], [276, 1, 0]];
  function trees(R) {
    if (S.real || S.cam.x > 640 || S.cam.y > 330) return;
    const C = { g: [30, 58, 56], w: [206, 216, 234], t: [64, 48, 46] };
    for (const [x, sc, kind] of TREES) { let y = FLOOR - 20; while (y < FLOOR + 6 && !S.set.solid(x, y)) y++;
      const rows = kind ? BARE : PINE, Wd = rows[0].length, ox = x - R.cam.x - ((Wd * sc) >> 1), oy = y - R.cam.y - rows.length * sc;
      for (let j = 0; j < rows.length; j++) for (let i = 0; i < Wd; i++) { const c = C[rows[j][i]]; if (c) for (let a = 0; a < sc; a++) for (let b = 0; b < sc; b++) R.plot(ox + i * sc + a, oy + j * sc + b, c[0], c[1], c[2]); } }
  }
  function actors(R) {
    const t = S.t; trees(R);
    for (const s of S.specks) { const q = speck(s); if (!q || s.lit <= 0.05) continue;
      const hood = s.hood || HOODS[0]; plotRows(R, DIGGER[Math.floor(t * 12 + s.sp * 9) & 1], { k: [22, 18, 28], h: hood, f: [226, 178, 146], e: [40, 30, 40], c: hood.map(v => v * 0.72), l: [255, 214, 130], L: [255, 170, 80] }, q.x, q.y + 1, q.dir < 0); }
    for (const d of S.diggers) {
      if (d.gone) continue;
      const moving = d.run || d.vx, rows = DIGGER[moving ? Math.floor(t * 9 + d.x * 0.1) & 1 : 0], lit = d.lit > 0.05;
      const pal = { k: [22, 18, 28], h: d.hood, f: [226, 178, 146], e: [40, 30, 40], c: d.hood.map(v => v * 0.72), l: lit ? [255, 214, 130] : [50, 44, 40], L: lit ? [255, 170, 80] : [40, 34, 32] };
      plotRows(R, rows, pal, d.x, d.y + (d.bow > 0.5 ? 1 : 0), d.face < 0);
      if (d.swing > 0 || d === S.first) { const up = d.swing > 0.1, hx = d.x - R.cam.x + d.face * 3, hy = d.y - R.cam.y - 6; R.line(hx, hy, hx + d.face * 5, hy + (up ? -6 : -1), [124, 92, 64]); R.plot(hx + d.face * 5, hy + (up ? -7 : -2), 206, 206, 216); R.plot(hx + d.face * 6, hy + (up ? -6 : -1), 206, 206, 216); }
    }
    const K = S.king;
    if (K && !K.hide) {
      if (K.flashT > 0) K.flash = 1; else K.flash = 0;
      if (K.walk && K.alive) K.vx = 30; else K.vx = 0;
      R.drawEnemy(K, t);
      // his sceptre: held upright, then pointed at the ground
      if (K.alive) { const hx = K.x - R.cam.x + K.facing * 8, hy = K.y - R.cam.y - 6, a = K.point; R.line(hx, hy - 2, hx + K.facing * Math.round(a * 9), hy - 14 + Math.round(a * 18), [255, 211, 122]); }
    }
    if (S.heart && !S.real) R.drawEnemy(S.heart, t);
    for (const r of S.roots) for (let i = 0; i < r.n; i++) { const [x, y] = r.pts[i], c = hash(x, y, 81) < 0.35 ? [214, 84, 92] : [150, 50, 62]; R.plot(x - R.cam.x, y - R.cam.y, c[0], c[1], c[2]); R.plot(x + 1 - R.cam.x, y - R.cam.y, 104, 34, 48); if (i < r.n * 0.6) R.plot(x - 1 - R.cam.x, y - R.cam.y, 104, 34, 48); }
    if (S.shards) { const f = S.form, cx = 891 - R.cam.x, cy = FLOOR - 9 - R.cam.y;
      for (const s of S.shards) { const out = Math.sin(Math.min(1, f * 2.2) * Math.PI / 2), back = ease(span(f, 0.45, 1)), r = lerp(s.r, s.R, out) * (1 - back * 0.94), a = s.a + f * s.sp, v = 96 + s.h * 90;
        const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r * 0.62 - out * 6 * (1 - back); R.plot(x, y, v, v * 0.96, v * 0.92); R.plot(x + 1, y, v * 0.7, v * 0.68, v * 0.7); if (s.h > 0.5) R.plot(x, y + 1, v * 0.6, v * 0.58, v * 0.6); } }
    for (const g of S.golems) {
      if (g.row && t < 32.7) continue;   // the others are not made yet
      const Sk = KRender.SKINS[g.skin], rise = g.born != null ? Math.round(7 * (1 - ease(span(t, g.born, g.born + 0.45)))) : 0;
      const sw = g.dig && !g.dark ? Math.sin(t * 24 + g.seed) > 0 : null;
      R.plotGolem(g.skin, Math.round(g.x - R.cam.x) - (Sk.W >> 1), Math.round(g.y - R.cam.y) - Sk.H + rise, g.flip, [null, null],
        { asleep: g.eyes > 0.4 ? 0 : Math.max(0.02, g.asleep || 0.02), seed: g.seed, flashSlots: g.eyes > 0.4 ? [255, 236, 196] : null, pose: sw == null ? null : { body: sw ? 0 : -1, legL: 0, legR: 0, armL: sw ? -1 : 1, armR: sw ? 1 : -1, lean: 0 } });
    }
  }
  function speck(s) {
    const t = S.t;
    if (s.shaft) return s.y > FLOOR - 30 ? { x: s.x, y: s.y, dir: s.off & 16 ? -1 : 1 } : null;
    if (t < s.at) return null;
    const tr = S.tracks[s.tr]; let len = 0; const seg = []; for (let i = 1; i < tr.length; i++) { const d = Math.hypot(tr[i][0] - tr[i - 1][0], tr[i][1] - tr[i - 1][1]); seg.push(d); len += d; }
    let f = (s.ph + (t - s.at) * s.sp * 40 / len) % 2; const dir0 = f > 1 ? -1 : 1; if (f > 1) f = 2 - f;
    let d = f * len; for (let i = 0; i < seg.length; i++) { if (d <= seg[i]) { const k = d / seg[i], x = Math.round(lerp(tr[i][0], tr[i + 1][0], k)), y = Math.round(lerp(tr[i][1], tr[i + 1][1], k)); return S.set.get(x, y - 3) === M.EMPTY ? { x, y, dir: dir0 * (Math.sign(tr[i + 1][0] - tr[i][0]) || 1) } : null; } d -= seg[i]; }
    return null;
  }
  function glow(R) {
    const t = S.t;
    if (S.real) return;
    for (const s of S.specks) { const q = speck(s); if (q && s.lit > 0.05) R.light(q.x, q.y - 3, s.shaft ? 9 : 14, [255, 190, 110], 0.55 * s.lit); }
    for (const d of S.diggers) if (!d.gone && d.lit > 0.02) R.light(d.x + d.face * 3, d.y - 3, 17, [255, 186, 110], 0.62 * d.lit * (0.94 + 0.06 * Math.sin(t * 9 + d.x)));
    const K = S.king;
    if (K && !K.hide) {  if (K.dropped) R.light(K.dropped.x, K.dropped.y, 14, [255, 186, 110], K.lit * 0.7); if (!K.alive) R.light(K.x, K.y - 26, 16, [170, 130, 255], 0.6); else if (!K.walk) R.light(K.x, K.y - 22, 20, [255, 220, 170], 0.22); }
    if (S.gaze > 0.02) R.light(S.cam.x, S.cam.y, 64, [200, 186, 230], 0.42 * S.gaze);
    const H = S.heart;
    if (H) { const a = (H.glow || 0.3) * (0.55 + 0.25 * Math.sin(t * 2.4)) + (H.pulse || 0) * 0.5; R.light(H.x, H.y - 16, 34 + (H.pulse || 0) * 26, [255, 110, 100], Math.min(1, a)); if (!H.shut) R.light(H.x, H.y - 16, 70, [255, 120, 110], 0.4); }
    for (const r of S.roots) { if (r.n > 0 && r.n < r.pts.length) { const p = r.pts[r.n - 1]; R.light(p[0], p[1], 11, [255, 110, 110], 0.75); }
      if (r.t0 > 0) for (let i = 10; i < r.n; i += 26) R.light(r.pts[i][0], r.pts[i][1], 8, [255, 90, 100], 0.2 + 0.1 * Math.sin(t * 5 + i)); }
    for (const g of S.golems) if (g.eyes > 0.05 && !(g.row && t < 32.7)) { R.light(g.x, g.y - 14, 7, [255, 232, 190], 0.6 * g.eyes); R.light(g.x, g.y - 10, 15, [255, 214, 160], 0.3 * g.eyes); }

    if (S.struck && t < 32.6) R.light(891, FLOOR - 8, 16, [255, 236, 200], 0.2 + 0.1 * S.struck);
    if (S.shards) { const f = S.form, back = ease(span(f, 0.45, 1));   // four lights, one of each element, wind in round the pieces
      STRIKES.forEach(([el], k) => { for (let i = 0; i < 5; i++) { const a = k * Math.PI / 2 + f * 9 - i * 0.22, r = (30 - 26 * back) * (1 - i * 0.04); R.light(891 + Math.cos(a) * r, FLOOR - 9 + Math.sin(a) * r * 0.62, 7 - i, KData.elements[el].color, 0.75 - i * 0.13); } });
      R.light(891, FLOOR - 9, 14 + 26 * back, [255, 240, 214], 0.25 + 0.6 * back); }
    if (S.day && S.cam.x < 760) { R.light(120, FLOOR - 120, 190, [150, 176, 240], 0.5 * S.day); R.light(250, FLOOR - 40, 110, [170, 192, 246], 0.45 * S.day); }
    if (S.mode === 'ending' && S.day) { R.light(60, FLOOR - 150, 260, [255, 206, 150], 0.5 * S.day); R.light(200, FLOOR - 20, 150, [255, 226, 180], 0.3 * S.day); }   // v1.43: the sun comes up on the ending
  }

  function draw() {
    const R = S.o.R, t = S.t;
    if (!S.real) {
      const sc = S.scene, c = sc.players[0];
      c.x = S.cam.x; c.y = S.cam.y + 8; sc.time = t; sc.shake = S.o.reduced ? 0 : S.shake;
      R.draw(sc, { cam: S.cam, sight: 1e5, dt: 1 / 60, reduced: S.o.reduced, actors, glow, amb: 0.17 });
    } else {
      const Q = S.realState, v = Q.view, me = Q.me, w = t - Q.woke;
      v.time = t; v.shake = S.shake; v.found = Q.stone && Q.flick ? S.o.game.found : EMPTY;
      me.asleep = Q.woke ? Math.max(0, 1 - w * 4) || 0 : Math.max(0.02, Q.lichen); me.eyes = Q.woke && w < 2.6 ? [255, 236, 196] : null; me.glow = Q.woke ? Math.min(1, w * 1.2) : 0; if (!Q.woke) me.asleep = Math.max(0.02, Q.lichen);
      R.draw(v, { lookX: 0.5, lookY: 0.5, sight: 1e5, dt: 1 / 60, reduced: S.o.reduced, sleep: { lichen: Q.lichen, root: Q.root }, amb: Q.amb });
    }
    // the words, the four sockets, the dark between scenes
    const line = $('inLine'); let cur = null;
    for (const L of (S.lines || LINES)) if (t >= L[0] && t < L[1] + 0.05) cur = L;
    if (cur !== S.line) { S.line = cur; line.className = 'in-line ' + (cur && cur[3] || '');
      line.innerHTML = !cur ? '' : cur[3] === 'els' ? STRIKES.map(([e]) => `<b data-el="${e}" style="color:${KData.elements[e].css}">${KData.elements[e].name}.</b>`).join(' ') : cur[2]; }
    if (cur) { line.style.opacity = Math.min(span(t, cur[0], cur[0] + 0.45), 1 - span(t, cur[1] - 0.45, cur[1])).toFixed(3);
      if (cur[3] === 'els') line.querySelectorAll('b').forEach((b, k) => { b.style.opacity = t >= STRIKES[k][1] ? '1' : '0'; }); }
    else line.style.opacity = '0';
    $('inSocks').style.opacity = (S.sock || 0).toFixed(3);
    document.querySelectorAll('#inSocks .in-sock').forEach((e, k) => e.classList.toggle('on', (S.struck || 0) > k));
    $('inBlack').style.opacity = clamp01(S.black).toFixed(3);
  }
  const EMPTY = new Set();

  // ---------- running it ----------
  function frame(dt) {
    if (!S) return;
    dt = Math.max(0, Math.min(0.05, dt));
    if (S.hint > 0) { S.hint -= dt; if (S.hint <= 0) $('inSkip').classList.remove('on'); }   // counted in time, and with reduced motion too
    if (S.hold) return draw();   // (tests) a held moment
    if (S.o.reduced) return still(dt);
    S.t += dt; update(dt);
    if (S) draw();
  }
  // Reduced motion: the words alone, one after another over the dark, then the hall.
  function still(dt) {
    S.t += dt;
    const lines = (S.lines || LINES).filter(L => L[3] !== 'els'), k = Math.floor((S.t - (S.t0 ?? -PRE)) / 2.6), line = $('inLine');
    if (k >= lines.length) return finish();
    if (k !== S.line) { S.line = k; line.className = 'in-line ' + (lines[k][3] || ''); line.textContent = lines[k][2]; }
    line.style.opacity = '1'; $('inBlack').style.opacity = '1';
  }
  function finish() {
    if (!S || S.done) return;
    S.done = true; restoreReal();
    const o = S.o, line = $('inLine'), el0 = $('intro');
    // the last words stay a moment over the first seconds of play
    el0.classList.add('leaving'); $('inBlack').style.opacity = '0'; $('inSocks').style.opacity = '0'; $('inSkip').classList.remove('on');
    if (document.body.classList.contains('band')) line.textContent = '';
    const el = $('intro'); el.classList.add('leaving'); setTimeout(() => { if (!S) { el.hidden = true; el.classList.remove('leaving'); line.textContent = ''; } }, 2400);
    S = null;
    if (o.onDone) o.onDone();
  }
  function stop(silent) { if (!S) return; restoreReal(); S = null; const el = $('intro'); el.hidden = true; if (!silent && window.KAudio) KAudio.setMood('cave'); }
  // A press: the first asks, the second (within three seconds) skips.
  function press() {
    if (!S) return;
    if (S.hint > 0) { const el = $('intro'); $('inLine').textContent = ''; finish(); el.hidden = true; el.classList.remove('leaving'); return; }
    S.hint = 3; const h = $('inSkip'); h.textContent = document.body.dataset.device === 'touch' ? 'Tap again to skip' : 'Press again to skip'; h.classList.add('on');
  }
  // for tests and for looking at a moment: run forward to a time without drawing or sound
  function seek(T) { if (!S) return; const q = S.quiet; S.quiet = true; while (S && S.t < T) { S.t += 1 / 30; update(1 / 30); } if (S) { S.quiet = q; draw(); } }

  return { start, startEnding, frame, press, seek, END, get on() { return !!S; }, get state() { return S; } };
})();
