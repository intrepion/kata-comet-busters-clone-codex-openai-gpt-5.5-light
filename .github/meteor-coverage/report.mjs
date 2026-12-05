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
  page.on('pageerror', error=>errors.push(error.message));
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  assert.equal((await page.goto(origin+'/app.html')).status(),200);
  const snapshot=()=>page.evaluate(()=>window.__meteorBreakersTest.getSnapshot());
  const load=name=>page.evaluate(name=>window.__meteorBreakersTest.loadScenario(name),name);
  const step=input=>page.evaluate(input=>window.__meteorBreakersTest.step(input,1/60),input);
  const fire=()=>page.evaluate(()=>window.__meteorBreakersTest.fireAtThreat(0));
  await page.locator('#mute').click();
  assert.equal(await page.locator('#mute').getAttribute('aria-pressed'),'true');
  await page.locator('#start').click();
  await page.keyboard.down('ArrowUp');
  await page.waitForTimeout(180);
  await page.keyboard.up('ArrowUp');
  await load('single-large-shot');
  const initial=await snapshot();await fire();const hit=await snapshot();
  assert.ok(hit.score>initial.score);
  await load('collision');await step({});
  assert.equal((await snapshot()).lives,2);
  await load('clear-wave');await fire();
  assert.ok((await snapshot()).wave>1);
  await load('near-miss');await step({});
  assert.match(await page.locator('#overdrive').innerText(),/10%/);
  await load('overdrive-ready');await step({overdrive:true});await step({fire:true});
  assert.match(await page.locator('#overdrive').innerText(),/active/);
  await load('core-comet');
  for(let i=0;i<30 && (await snapshot()).wave<=8;i++)await fire();
  assert.ok((await snapshot()).wave>8);
  assert.match(await page.locator('#victory').innerText(),/First Victory complete/);
  await page.locator('#restart').click();
  assert.equal((await snapshot()).wave,1);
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
    const earned=mergeProgress(partial,{score:70,wave:8,firstVictory:true});
    saveLocalRecord(earned);
    return {corrupt,partial,stored:loadLocalRecord()};
  });
  assert.deepEqual(records,{corrupt:{bestScore:0,bestWave:1,muted:false,firstVictory:false},partial:{bestScore:45,bestWave:1,muted:true,firstVictory:false},stored:{bestScore:70,bestWave:8,muted:true,firstVictory:true}});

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

  assert.deepEqual(errors,[]);
  if(!shipped){
    const raw=await page.evaluate(()=>window.__coverage__);
    for(const [name,value] of Object.entries(raw)) {
      assert.ok(files.includes(name));
      for(const key of ['statementMap','fnMap','branchMap'])assert.deepEqual(value[key],layouts[name][key]);
    }
    merged.merge(raw);
    console.log(JSON.stringify({files,metrics:merged.getCoverageSummary().toJSON(),byFile:Object.fromEntries(files.map(file=>[file,merged.fileCoverageFor(file).toSummary().toJSON()]))},null,2));
  }else console.log('Uninstrumented localhost scenarios passed.');
} finally { await browser?.close();await server.close(); }
