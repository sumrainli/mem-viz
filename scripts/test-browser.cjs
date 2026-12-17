// Optional local smoke test. Requires Playwright and its Chromium, or a local
// Chromium executable via MEMVIZ_BROWSER. No user code is executed by the IDE.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');

async function test(){
  const {createServer}=await import('../server/server.mjs');
  const browser=await chromium.launch({executablePath:process.env.MEMVIZ_BROWSER || undefined});
  const server=createServer();
  try {
    await new Promise(done=>server.listen(0,'127.0.0.1',done));
    const base='http://127.0.0.1:'+server.address().port;
    const page=await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));

    await page.goto(base+'/');
    await page.focus('#filters [data-lang="1"]');
    await page.keyboard.press('Enter');
    assert.equal(await page.getAttribute('#filters :focus','aria-pressed'),'true');
    await page.click('button[data-theme=hardware]');
    const chip=await page.locator('#art svg').elementHandle();
    await page.click('#next');
    assert(await chip.evaluate(svg=>svg.isConnected));
    assert.equal(await page.getAttribute('#art .current','data-chip'),'3');
    await page.click('button[data-theme=lab]');
    assert.equal(await page.getAttribute('#art .current','data-chip'),'3');
    console.log('OK: homepage keeps filter focus and reuses artwork during playback');

    await page.goto(pathToFileURL(resolve(__dirname,'../out/preview.html')).href);
    await page.click('#next');
    assert.equal(await page.textContent('#step'),'2');
    assert.deepEqual(await page.locator('[data-mode]').evaluateAll(nodes=>nodes.map(n=>n.dataset.mode)),
      ['names','address','bytes']);
    assert.equal(await page.locator('#pages,#page-template').count(),0);
    const model=require('../web/memory.js').create(require('../out/trace.json'));
    const index=model.states.findIndex(s=>s.parts.some(p=>p.hot && p.label==='age' && p.value?.value==='21'));
    const snapshot=model.states[index];
    const alias=snapshot.parts.find(p=>p.label==='alias');
    const head=snapshot.objects.get(alias.target).start;
    await page.locator('#slider').fill(String(index));
    const wires=page.locator('#wires .wire[data-target="'+alias.target+'"]');
    const cell=offset=>page.locator('#bytes .chunk[data-offset="'+offset+'"]');
    await wires.first().waitFor({state:'attached'});
    assert.equal(await page.isChecked('#showWires'),false);
    assert.equal(await page.locator('#wires .wire:visible').count(),0);
    await cell(alias.start).hover();
    assert.equal(await page.locator('#wires .wire:visible').count(),1);
    assert.equal(await page.locator('#wires .wire.lit').getAttribute('data-source'),String(alias.start));
    await cell(head).hover();
    assert.equal(await wires.evaluateAll(nodes=>nodes.filter(n=>n.classList.contains('lit')).length),3);
    await page.check('#showWires');
    for (const mode of ['address','bytes','names']) {
      await page.click('[data-mode='+mode+']');
      assert.equal(await page.locator('#wires .wire:visible').count(),snapshot.parts.filter(p=>p.target).length);
    }
    await page.click('button[data-theme=hardware]');
    assert.equal(await page.textContent('#step'),String(index+1));
    await page.click('#next');
    await page.click('#prev');
    assert.equal(await wires.count(),3);
    const stable=await cell(head).elementHandle();
    await page.click('#next');
    assert(await stable.evaluate(node=>node.isConnected));
    await page.click('#prev');
    await page.setViewportSize({width:390,height:844});
    await page.waitForSelector('#codebox',{state:'hidden'});
    // The grid is the whole simulated address space: every written byte has a
    // cell, and so has every reserved or unmapped address.
    assert.equal(await page.locator('#bytes .cell').count(),model.capacity);
    assert.equal(await page.locator('#bytes .chunk:not(.free):not(.reserved) .cell').count(),snapshot.used);
    await page.click('#foldCode');
    assert.equal(await page.getAttribute('#foldCode','aria-expanded'),'true');
    assert.equal(await page.textContent('#step'),String(index+1));
    await page.setViewportSize({width:1280,height:900});
    await page.waitForFunction(n=>document.querySelectorAll('#bytes .chunk:not(.free):not(.reserved) .cell').length===n,snapshot.used);
    await page.uncheck('#showWires');
    assert.equal(await page.locator('#wires .wire:visible').count(),0);
    // Panning is a transform on the board, so it works even though the
    // allocated bytes fit inside the surface and nothing overflows.
    const box=await page.locator('#surface').boundingBox();
    const centre={x:box.x+box.width/2,y:box.y+box.height/2};
    await page.mouse.move(centre.x,centre.y);
    await page.mouse.down();
    await page.mouse.move(centre.x+60,centre.y+40,{steps:4});
    await page.mouse.up();
    assert.equal(await page.evaluate(()=>getComputedStyle(document.querySelector('.board')).getPropertyValue('--x').trim()),'60px');
    assert.equal(await page.locator('#bytes .chunk.selected').count(),0);
    await page.click('#recenter');
    assert.equal(await page.evaluate(()=>getComputedStyle(document.querySelector('.board')).getPropertyValue('--y').trim()),'0px');
    const fitted=parseFloat(await page.textContent('#zoom'));
    await page.click('#zoomIn');
    // The label is rounded to whole percent, so compare with one percent of slack.
    assert.ok(Math.abs(parseFloat(await page.textContent('#zoom'))-fitted*1.25)<=1);
    await page.click('#recenter');
    assert.deepEqual(errors,[]);
    console.log('OK: offline viewer keeps three modes, reference switch, alias hover and theme changes');

    const template=readFileSync(resolve(__dirname,'../viewer/pages.html'),'utf8');
    for(const withHeap of [false,true]){
      const regions=[{slot:'r',kind:'bindings'}];
      if(withHeap)regions.push({slot:'arena',kind:'objects'});
      const steps=[1,2,3].map(n=>({line:1,regions:{r:{k:{kind:'primitive',type:'int',value:String(n)}},...(withHeap?{arena:[]}: {})}}));
      const trace={meta:{regions,config:{cellBytes:4096,pageBytes:4096}},steps};
      await page.goto('about:blank');
      await page.setContent(template.replace('/*__TRACE_DATA__*/',()=>JSON.stringify(trace)));
      await page.click('#next');
      await page.click('#next');
      assert.equal(await page.textContent('#stepLabel'),'3 / 3');
      assert.deepEqual(errors,[]);
    }
    console.log('OK: animated binding-only and binding + heap traces');

    const longTrace={meta:{source:'x = x + 1'},steps:Array.from({length:120},(_,i)=>({
      line:i+1, frames:[{method:'demo',line:i+1,locals:[{name:'x',value:{kind:'primitive',type:'int',value:String(i)}}]}]
    }))};
    await page.goto('about:blank');
    await page.setContent(template.replace('/*__TRACE_DATA__*/',()=>JSON.stringify(longTrace)));
    const local=page.locator('[data-slot="local-0-x"]');
    const before=await local.getAttribute('data-cell-addr');
    await page.keyboard.press('End');
    assert.equal(await page.textContent('#stepLabel'),'120 / 120');
    assert.equal(await local.getAttribute('data-cell-addr'),before);
    assert.deepEqual(errors,[]);
    console.log('OK: repeated assignments keep their simulated stack address');

    let release;
    const pending=new Promise(r=>{release=r});
    await page.route('**/api/run',async route=>{
      await pending;
      await route.fulfill({json:{ok:true,id:'old',shareUrl:'/s/old'}});
    });
    await page.goto(base+'/ide.html');
    await page.waitForFunction(()=>!document.querySelector('#run').disabled);
    await page.fill('#code','a = 1\nb = 2');
    const unchanged=await page.locator('#highlight .ln').first().elementHandle();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('0');
    assert(await unchanged.evaluate(node=>node.isConnected));
    assert.equal(await page.locator('#highlight .ln').last().textContent(),'b = 20');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Tab');
    assert(!(await page.locator('#code').evaluate(el=>el.matches(':focus'))));
    console.log('OK: incremental line highlighting and keyboard exit');
    await page.fill('#code','x = 1');
    await Promise.all([page.waitForRequest('**/api/run'),page.click('#run')]);
    assert(await page.isDisabled('#example'));
    assert(await page.isDisabled('#language'));
    // Model a late source change even though normal interaction is locked.
    await page.evaluate(()=>{
      const code=document.querySelector('#code');
      code.value='x = 2';
      code.dispatchEvent(new Event('input'));
    });
    release();
    await page.waitForFunction(()=>!document.querySelector('#run').disabled);
    assert.equal(await page.inputValue('#code'),'x = 2');
    assert(await page.isDisabled('#share'));
    assert.match(await page.textContent('#output'),/已修改/);
    assert.deepEqual(errors,[]);
    console.log('OK: late run response cannot replace edited source or share link');
  } finally {
    await browser.close();
    server.close();
  }
}
test().catch(e=>{console.error(e);process.exitCode=1});
