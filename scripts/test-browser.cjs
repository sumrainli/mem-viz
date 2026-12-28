// Optional local smoke test. Requires Playwright and its Chromium, or a local
// Chromium executable via MEMVIZ_BROWSER. No user code is executed by the IDE.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');

const offline = name => pathToFileURL(resolve(__dirname,'../out/',name)).href;
const upload = (page,name,content) => page.setInputFiles('#file',{
  name, mimeType:'application/json',
  buffer:Buffer.from(typeof content==='string'?content:JSON.stringify(content))
});

async function testRecordedSteps(page,previews){
  const Memory=require('../web/memory.js');
  let total=0;
  for(const [file,html] of Object.entries(previews)){
    const model=Memory.create(JSON.parse(readFileSync(resolve(__dirname,'../out/',file),'utf8')));
    const expected=model.states.map(s=>[
      model.capacity,s.used,model.capacity-s.used,s.refs.size,s.parts.filter(p=>p.target!==null).length
    ]);
    await page.goto(offline(html));
    const actual=await page.evaluate(()=>{
      const slider=document.querySelector('#slider');
      const count=selector=>document.querySelectorAll(selector).length;
      const steps=[];
      for(let i=0;i<=Number(slider.max);i++){
        slider.value=i;
        slider.dispatchEvent(new Event('input',{bubbles:true}));
        const wires=Array.from(document.querySelectorAll('#wires .wire'));
        steps.push([
          count('#bytes .cell'),count('.chunk:not(.reserved):not(.free) .cell'),
          count('.reserved .cell')+count('.free .cell'),new Set(wires.map(w=>w.dataset.target)).size,wires.length
        ]);
      }
      return steps;
    });
    assert.deepEqual(actual,expected,html);
    total+=actual.length;
  }
  console.log('OK:',total,'rendered steps agree with the byte model and reference targets');
}

async function testAddressAndZoom(page) {
  await page.goto(offline('preview.html')+'#step=11');
  const zoom=()=>page.textContent('#zoom');
  for(const key of ['ctrlKey','metaKey']) {
    await page.click('#recenter');
    const fitted=await zoom();
    await page.dispatchEvent('#surface','wheel',{[key]:true,deltaY:-100,clientX:620,clientY:320});
    const changed=await zoom();
    assert(parseInt(changed)>parseInt(fitted));
    await page.click('#next');
    assert.equal(await zoom(),changed);
    await page.click('#prev');
    await page.click('[data-mode=bytes]');
    assert.equal(await zoom(),changed);
    await page.click('#recenter');
    assert.equal(await zoom(),fitted);
    await page.click('[data-mode=names]');
  }
  await page.click('#zoomIn');
  const viaButton=await zoom();
  await page.click('#next');
  assert.equal(await zoom(),viaButton);
  await page.click('#prev');
  await page.click('#recenter');
  const checkRange=async (offset,match)=>{
    await page.locator('#bytes [data-offset="'+offset+'"]').evaluate(el=>el.click());
    assert.match(await page.textContent('#toast'),match);
  };
  for(const width of [1280,390]){
    await page.setViewportSize({width,height:844});
    await page.waitForFunction(n=>document.querySelector('#columns').childElementCount===n,width===390?8:16);
    await checkRange(112,/空闲区间 0x70–0x7F · 16 B/);
    await checkRange(32,/堆已预留、尚未写入 0x20–0x2F · 16 B/);
    await checkRange(128,/栈已预留、尚未写入 0x80–0x97 · 24 B/);
    const counts=await page.evaluate(()=>{
      const count=selector=>document.querySelectorAll('#bytes '+selector+' .cell').length;
      const [used,reserved]=Array.from(document.querySelectorAll('#used b'),e=>parseInt(e.textContent));
      return [used,reserved,count('.free'),count('.reserved'),count('.chunk:not(.reserved):not(.free)')];
    });
    assert.equal(counts[0],counts[4]);
    assert.equal(counts[1],counts[3]);
    assert.equal(counts[0]+counts[1]+counts[2],192);
  }
  await page.setViewportSize({width:1280,height:900});
  await upload(page,'no-heap.json',{meta:{mainClass:'no-heap'},steps:[
    {}, {statics:{x:{kind:'primitive',type:'int',value:'14'}}}
  ]});
  await page.waitForFunction(()=>document.querySelector('#title').textContent==='no-heap');
  await checkRange(0,/0x00–0xBF · 192 B/);
  await page.click('#next');
  await checkRange(4,/0x04–0xBF · 188 B/);
  console.log('OK: free spans exclude reservations across row breaks, manual zoom persists until reset');
}

async function testTouch(browser,errors) {
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  page.setDefaultTimeout(5000);
  page.on('pageerror',e=>errors.push(e.message));
  try {
    await page.goto(offline('preview-py-recursion.html')+'#step=11');
    await page.waitForSelector('.chunk.stack');
    const cdp=await page.context().newCDPSession(page);
    const touch=(type,x,y)=>cdp.send('Input.dispatchTouchEvent',{
      type,touchPoints:type==='touchEnd'?[]:[{x,y}]
    });
    const swipe=async(x,y,distance)=>{
      await touch('touchStart',x,y);
      for(let i=1;i<=20;i++)await touch('touchMove',x,y-distance*i/20);
      await touch('touchEnd');
    };
    const offset=()=>page.locator('.board').evaluate(el=>parseFloat(el.style.getPropertyValue('--y')));
    const surface=await page.locator('#surface').boundingBox();
    const start=await offset();
    assert(start>100);
    await swipe(120,surface.y+surface.height-60,200);
    assert(Math.abs(start-(await offset())-200)<3);
    assert.equal(await page.evaluate(()=>scrollY),0);
    await swipe(120,surface.y+surface.height-60,200);
    assert.equal(await page.locator('.chunk.selected').count(),0);
    const tap=await page.evaluate(()=>{
      const surface=document.querySelector('#surface').getBoundingClientRect();
      for(const cell of [...document.querySelectorAll('.chunk.stack:not(.reserved)')].reverse()){
        const box=cell.getBoundingClientRect(), x=box.x+box.width/2,y=box.y+box.height/2;
        if(y>surface.top && y<surface.bottom && cell.contains(document.elementFromPoint(x,y)))return {x,y};
      }
    });
    assert(tap,'the lower stack should be in view after panning');
    await page.touchscreen.tap(tap.x,tap.y);
    await page.waitForSelector('#details:visible');
    await page.click('#close');
    await page.click('#foldCode');
    await page.evaluate(()=>scrollTo(0,0));
    const title=await page.locator('.source .panelHead').boundingBox();
    await swipe(100,title.y+title.height/2,95);
    await page.waitForFunction(()=>scrollY>20);
    console.log('OK: a touch drag pans the board, taps inspect the stack and the page still scrolls outside');
  } finally {
    await page.close();
  }
}

async function testFileImports(page,base) {
  const py = {
    meta:{language:'python',source:'price = 3.14\nurl = "a.b"',config:{typeBytes:{float:8}}},
    steps:[{
      line:2,
      statics:{price:{kind:'primitive',type:'float',value:'3.14'},url:{kind:'ref',type:'str',id:'s'}},
      heap:[{kind:'string',id:'s',type:'str',display:'"a.b"'}],
      frames:[{method:'demo',locals:[{name:'price',value:{kind:'primitive',type:'float',value:'4.25'}}]}]
    }]
  };
  const java = require('../out/trace.json');
  const snapshot=()=>page.evaluate(()=>({
    language:document.querySelector('#language').value, example:document.querySelector('#example').value,
    filename:document.querySelector('#filename').textContent, draft:document.querySelector('#code').value,
    link:document.querySelector('#download').getAttribute('href'),share:document.querySelector('#share').disabled,
    output:document.querySelector('#output').textContent, selected:document.querySelector('.chunk.selected')?.dataset.key,
    step:document.querySelector('#step').textContent, total:document.querySelector('#total').textContent
  }));
  await page.goto(base+'/ide.html');
  await page.waitForFunction(()=>document.querySelector('#total').textContent==='19');
  const original=await snapshot();
  await upload(page,'empty-java.json',{meta:{language:'java'},steps:[]});
  await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('没有可回放'));
  assert.deepEqual(await snapshot(),original);

  // Simulate a successful custom run so there is both a draft and a live share.
  await page.route('**/api/run',route=>route.fulfill({json:{ok:true,id:'mock',shareUrl:'/s/mock',durationMs:42}}));
  await page.route('**/api/traces/mock',route=>route.fulfill({json:{ok:true,trace:py}}));
  await page.fill('#code',py.meta.source);
  await page.click('#run');
  await page.waitForSelector('#share:enabled');
  const price=page.locator('#bytes .chunk.data[data-offset="0"]');
  for(const theme of ['hardware','lab']) {
    await page.click('button[data-theme='+theme+']');
    assert.equal(await price.locator('b').textContent(),'price 3.14');
    assert.match(await price.getAttribute('aria-label'),/price 3\.14/);
    assert.match(await price.locator('.cell').first().getAttribute('title'),/price 3\.14/);
    assert.equal(await page.locator('#bytes .chunk.data[data-offset="8"] b').textContent(),'url → "a.b"');
    assert.equal(await page.locator('#bytes .chunk.stack[aria-label^="price "] b').textContent(),'price 4.25');
    await price.click();
    assert.match(await page.textContent('#detail'),/price 3\.14/);
  }
  const draft=await snapshot();
  assert.equal(draft.link,'/s/mock');
  assert(draft.selected);
  await upload(page,'invalid.json','{');
  await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('JSON'));
  assert.deepEqual(await snapshot(),draft);
  await upload(page,'broken.json',{meta:{language:'java'},steps:[{events:[null]}]});
  await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('步骤格式无效'));
  assert.deepEqual(await snapshot(),draft);
  for (const accept of [false,true]) {
    const confirmation=new Promise(resolve=>page.once('dialog',async d=>{
      const message=d.message();
      if(accept)await d.accept();else await d.dismiss();
      resolve(message);
    }));
    await upload(page,'ref-java.json',java);
    assert.match(await Promise.race([confirmation,page.waitForTimeout(2000).then(()=>null)]),/替换你的代码/);
    if(!accept)assert.deepEqual(await snapshot(),draft);
  }
  await page.waitForFunction(()=>document.querySelector('#total').textContent==='16');
  const imported=await snapshot();
  assert.equal(imported.language,'java');
  assert.equal(imported.draft,java.meta.source.replace(/\r\n/g,'\n'));
  assert.equal(imported.filename,'ref-java.json');
  assert.equal(imported.example,'');
  assert.equal(imported.link,null);
  assert(imported.share);
  assert.equal(imported.step,'1');
  assert.match(await page.locator('.chunk.data[aria-label^="ReferenceDemo.created"] b').textContent(),/^created /);
  await upload(page,'limited.json',{
    ...py, meta:{...py.meta,truncated:true,truncationReason:'max-objects'},
    steps:[{...py.steps[0],objectsOmitted:true}]
  });
  await page.waitForFunction(()=>document.querySelector('#output').textContent.includes('对象上限'));
  assert.match(await page.textContent('#status'),/部分对象已省略/);
  await page.unroute('**/api/run');
  await page.unroute('**/api/traces/mock');
  console.log('OK: imports validate before replacing a draft, labels preserve decimal and string values in both themes');
}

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
    await page.click('#more');
    const cards=await page.locator('#cards .card').evaluateAll(nodes=>nodes.map(a=>[
      new URL(a.href).pathname.split('/').pop(), a.querySelector('small').textContent
    ]));
    const {previews}=await import('./previews.mjs');
    const counts=new Map(Object.entries(previews).map(([file,html])=>[
      html,JSON.parse(readFileSync(resolve(__dirname,'../out/',file),'utf8')).steps.length
    ]));
    assert.equal(cards.length,counts.size);
    for(const [file,text] of cards) {
      assert.equal(Number(text.match(/(\d+) 步/)[1]),counts.get(file),file);
      counts.delete(file);
    }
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

    await testAddressAndZoom(page);
    await testTouch(browser,errors);
    await testRecordedSteps(page,previews);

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

    await testFileImports(page,base);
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
