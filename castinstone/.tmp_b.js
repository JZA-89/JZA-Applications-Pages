const { chromium } = require('playwright');
(async () => { const b = await chromium.launch(); const pg = await b.newPage();
  await pg.goto('http://localhost:8791/cast-in-stone/'); await pg.waitForFunction(() => typeof KGame !== 'undefined');
  console.log(await pg.evaluate(() => { const M=KData.M; const g = new KGame.Game(5), w = g.world; const names={}; for (const k in M) names[M[k]]=k;
    const ch = m => m===M.EMPTY?' ':m===M.MAGMA?'~':m===M.BEDROCK?'#':m===M.WATER?'w':m===M.ROCK?'R':m===M.DIRT?'d':m===M.EARTH?'e':m===M.BRICK?'b':m===M.HARDSTONE?'H':'?';
    const rows=[]; for (let y=730;y<850;y+=2){ let s=(y+'').padStart(4)+' '; for(let x=440;x<590;x+=2) s+=ch(w.get(x,y)); rows.push(s);} return rows.join('\n'); }));
  await b.close(); })();
