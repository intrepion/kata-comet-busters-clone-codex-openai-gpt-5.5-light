import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import instrumentation from 'istanbul-lib-instrument';
import coverage from 'istanbul-lib-coverage';

const root = fileURLToPath(new URL('../../', import.meta.url));
const files = (await fs.readdir(path.join(root, 'src'))).filter(name =>
  name.endsWith('.ts') && !name.endsWith('.d.ts') && !name.endsWith('.test.ts')).map(name => 'src/' + name).sort();
const shipped = process.argv.includes('--uninstrumented');
const layouts = {};
const output = new Map();
for (const file of files) {
  const instrumenter = instrumentation.createInstrumenter({ parserPlugins:['typescript'], esModules:true });
  output.set(file, instrumenter.instrumentSync(await fs.readFile(path.join(root,file),'utf8'),file));
  layouts[file] = instrumenter.lastFileCoverage();
}
const merged = coverage.createCoverageMap(layouts);
const server = await createServer({
  root, server:{ host:'127.0.0.1', port:0 },
  plugins: shipped ? [] : [{
    name:'meteor-authored-coverage', enforce:'pre',
    transform(_code,id) {
      const key=path.relative(root,id).split(path.sep).join('/');
      const code=output.get(key);
      if (code) return { code, map:null };
    }
  }]
});
let browser;
try {
  await server.listen();
  const origin='http://127.0.0.1:'+server.httpServer.address().port;
  browser=await chromium.launch({executablePath:process.env.METEOR_BREAKERS_CHROMIUM});
  const page=await browser.newPage();
  const errors=[];
  const combine=raw=>{
    if(shipped)return;
    for(const [name,value] of Object.entries(raw)) {
      assert.ok(files.includes(name));
      for(const key of ['statementMap','fnMap','branchMap'])assert.deepEqual(value[key],layouts[name][key]);
    }
    merged.merge(raw);
  };
  page.on('pageerror', error=>errors.push(error.message));
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  await page.clock.install();
  assert.equal((await page.goto(origin+'/app.html')).status(),200);
  const snapshot=()=>page.evaluate(()=>window.__meteorBreakersTest.getSnapshot());
  const load=name=>page.evaluate(name=>window.__meteorBreakersTest.loadScenario(name),name);
  const step=input=>page.evaluate(input=>window.__meteorBreakersTest.step(input),input);
  const fire=()=>page.evaluate(()=>window.__meteorBreakersTest.fireAtThreat());
  await page.locator('#mute').click();
  assert.equal(await page.locator('#mute').getAttribute('aria-pressed'),'true');
  await page.locator('#start').click();
  await page.keyboard.down('ArrowUp');
  await page.clock.runFor(180);
  await page.keyboard.up('ArrowUp');
  await page.keyboard.press('Tab'); // Unmapped key reaches neither gameplay handler.
  await page.evaluate(()=>window.__meteorBreakersTest.reset());
  assert.equal((await snapshot()).status,'ready');
  await step({turnLeft:true});
  const turned=await snapshot();
  await step({turnRight:true});
  assert.ok((await snapshot()).skimmer.angle>turned.skimmer.angle);
  await page.locator('#start').click();
  assert.equal((await snapshot()).status,'playing');
  await load('single-large-shot');
  const initial=await snapshot();await fire();const hit=await snapshot();
  assert.ok(hit.score>initial.score);
  await load('collision');await step({});
  assert.equal((await snapshot()).lives,2);
  await step({});
  assert.equal((await snapshot()).status,'recovering');
  await page.evaluate(()=>window.__meteorBreakersTest.step({},2));
  assert.equal((await snapshot()).status,'wave-cleared');
  await load('clear-wave');await fire();
  assert.ok((await snapshot()).wave>1);
  await load('near-miss');await step({});
  assert.match(await page.locator('#overdrive').innerText(),/10%/);
  const nearMissScore=(await snapshot()).score;
  await step({});
  assert.equal((await snapshot()).score,nearMissScore,'one near-miss award per threat');
  await step({fire:true});
  assert.deepEqual((await snapshot()).shots.map(shot=>shot.radius),[3]);
  await load('overdrive-ready');await step({overdrive:true});await step({fire:true});
  assert.match(await page.locator('#overdrive').innerText(),/active/);
  await load('first-victory');
  await step({});
  assert.equal((await snapshot()).wave,8);
  assert.equal((await snapshot()).status,'wave-cleared','wait for the inter-wave timer');
  await fire();
  assert.equal((await snapshot()).wave,9);
  await load('core-comet');
  for(let i=0;i<30 && (await snapshot()).wave<=8;i++)await fire();
  assert.ok((await snapshot()).wave>8);
  assert.match(await page.locator('#victory').innerText(),/First Victory complete/);
  await page.locator('#restart').click();
  assert.equal((await snapshot()).wave,1);
  const crashCourse=await page.evaluate(()=>{
    const game=window.__meteorBreakersTest;
    game.reset();
    const lifeChanges=[];
    let lastLives=game.getSnapshot().lives;
    for(let tick=0;tick<2200;tick++){
      // No controls: deterministic wave seeds make the comets eventually reach the idle ship.
      game.step({});
      const {lives,status}=game.getSnapshot();
      if(lives!==lastLives){
        lifeChanges.push(document.querySelector('#lives').textContent);
        lastLives=lives;
      }
      if(status==='game-over')break;
    }
    return {lifeChanges,status:document.querySelector('#status').textContent};
  });
  assert.deepEqual(crashCourse,{lifeChanges:['2 lives','1 life','0 lives'],status:'Game over'});

  const audio = await page.evaluate(async () => {
    const { ArcadeAudio } = await import('/src/audio.ts');
    const original=window.AudioContext, fallback=window.webkitAudioContext, notes=[];
    let contexts=0;
    class AudioFixture {
      constructor(){contexts++;}
      currentTime=1;
      destination={};
      createGain(){return {gain:{setValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){}};}
      createOscillator(){
        let frequency=0;
        return {frequency:{setValueAtTime(value){frequency=value;}},connect(){}, start(){notes.push([frequency,this.type]);}, stop(){}};
      }
    }
    try {
      window.AudioContext=AudioFixture;
      const sound=new ArcadeAudio(true);
      sound.blip('fire');
      sound.setMuted(false);
      for(const kind of ['fire','hit','life','wave'])sound.blip(kind);
      window.AudioContext=undefined;
      window.webkitAudioContext=AudioFixture;
      new ArcadeAudio(false).blip('wave');
      return {contexts,notes};
    } finally {
      window.AudioContext=original;
      window.webkitAudioContext=fallback;
    }
  });
  assert.deepEqual(audio, {contexts:2,notes:[[640,'triangle'],[220,'triangle'],[120,'sawtooth'],[480,'triangle'],[480,'triangle']]});
  const records=await page.evaluate(async()=>{
    const {loadLocalRecord,saveLocalRecord,mergeProgress}=await import('/src/record.ts');
    const key='meteor-breakers:local-record';
    localStorage.setItem(key,'{');
    const corrupt=loadLocalRecord();
    localStorage.setItem(key,JSON.stringify({ bestScore:45, bestWave:'bad', muted:true, firstVictory:'bad' }));
    const partial=loadLocalRecord();
    localStorage.setItem(key,JSON.stringify({bestWave:6,muted:'yes',bestScore:'invalid'}));
    const wrongTypes=loadLocalRecord();
    const earned=mergeProgress(partial,{score:70,wave:8,firstVictory:true});
    saveLocalRecord(earned);
    return {corrupt,partial,wrongTypes,stored:loadLocalRecord()};
  });
  assert.deepEqual(records,{corrupt:{bestScore:0,bestWave:1,muted:false,firstVictory:false},partial:{bestScore:45,bestWave:1,muted:true,firstVictory:false},wrongTypes:{bestScore:0,bestWave:6,muted:false,firstVictory:false},stored:{bestScore:70,bestWave:8,muted:true,firstVictory:true}});

  const loss=await page.evaluate(async()=>{
    const {createInitialState,createComet,stepGame,defaultInput}=await import('/src/game.ts');
    const state=createInitialState();
    state.lives=1;
    state.comets=[createComet(50,'large',{...state.skimmer.position},{x:0,y:0})];
    const lost=stepGame(state,defaultInput,1/60);
    const next=stepGame(lost,{...defaultInput,fire:true},0.5);
    return {before:state.lives,lives:lost.lives,status:lost.status,stopped:next.elapsed===lost.elapsed && next.shots.length===lost.shots.length};
  });
  assert.deepEqual(loss,{before:1,lives:0,status:'game-over',stopped:true});

  const waves=await page.evaluate(async()=>{
    const {createInitialState,createWaveComets,stepGame,defaultInput}=await import('/src/game.ts');
    const initial=createInitialState();
    const core=createWaveComets(initial,8);
    const unstable=createWaveComets(initial,5).find(comet=>comet.variant==='unstable');
    const next=stepGame({
      ...initial, comets:[unstable],
      shots:[{id:100,position:{...unstable.position},velocity:{x:0,y:0},ttl:1,radius:3}],
    },defaultInput,1/60);
    return {wave8:core.map(comet=>comet.tier), unstableChildren:next.comets.map(comet=>comet.tier)};
  });
  assert.deepEqual(waves,{wave8:['core'],unstableChildren:['medium','medium','medium']});

  for(const [setup,expected] of [
    ['missing-root','Missing #app'],
    ['missing-hud','Missing game surface'],
    ['missing-context','Canvas 2D is not available'],
  ]){
    const invalid=await browser.newPage();
    await invalid.addInitScript(kind=>{
      if(kind==='missing-context')HTMLCanvasElement.prototype.getContext=()=>null;
      else {
        const original=document.querySelector.bind(document);
        document.querySelector=selector=>selector===(kind==='missing-root'?'#app':'#lives')?null:original(selector);
      }
    },setup);
    const failure=invalid.waitForEvent('pageerror');
    await invalid.goto(origin+'/app.html');
    assert.equal((await failure).message,expected);
    combine(await invalid.evaluate(()=>window.__coverage__));
    await invalid.close();
  }

  assert.deepEqual(errors,[]);
  combine(await page.evaluate(()=>window.__coverage__));
  const {ArcadeAudio}=await server.ssrLoadModule('/src/audio.ts');
  assert.equal(typeof window,'undefined');
  assert.doesNotThrow(()=>new ArcadeAudio(false).blip('hit'));
  combine(globalThis.__coverage__);
  if(!shipped){
    console.log(JSON.stringify({files,metrics:merged.getCoverageSummary().toJSON(),byFile:Object.fromEntries(files.map(file=>[file,merged.fileCoverageFor(file).toSummary().toJSON()]))},null,2));
  }else console.log('Uninstrumented localhost scenarios passed.');
} finally { await browser?.close();await server.close(); }
