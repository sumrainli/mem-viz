'use strict';

// Both the editor and the read-only viewer use this player. Source is always
// treated as text. Only the run button can submit it to the execution service.
const ide=document.body.dataset.page==='ide';
const esc=escapeHTML;
const btn=(id,action,label,extra='')=>`<button class="icon ${extra}" id="${id}" title="${label}" aria-label="${label}">${icon(action,19)}</button>`;
const langName={python:'Python',java:'Java',javascript:'JavaScript',c:'C'};
const state={trace:null,model:null,index:0,mode:'names',selected:null,rate:1,timer:null,
  revision:0,running:false,link:null,examples:[],language:'python',file:'',dirty:false,
  // Canvas pan and zoom. `auto` keeps the board fitted to the surface width
  // until the viewer zooms manually.
  view:{x:0,y:0,z:1,auto:true}};
$('app').innerHTML=`
<header class="bar">
  <div class="row crumb">${brand}<i class="divider"></i><a href="${homeURL}#examples">${ide?'在线编程':'示例库'}</a><span>/</span>
  ${ide?'<select id="example" aria-label="选择示例"></select>':'<b id="title"></b>'}</div>
  <div class="row tools">${themes}<i class="divider"></i>
    ${ide?`<select id="language" aria-label="编程语言"><option value="python">Python</option><option value="java">Java</option></select>`:'<span id="runtime"></span>'}
    <button id="share" class="btn">${icon('share')} 分享</button>
    ${ide?`<button id="run" class="btn primary" title="Ctrl + Enter">${icon('play',16)}运行代码</button>`:
      `<a id="edit" class="btn primary" href="${ideURL}">${icon('code')}在线编程</a>`}
  </div>
</header>
<main class="work">
  <aside class="source">
    <div class="bar panelHead"><b>${icon('code',20)}<span id="filename"></span></b>
      <button id="foldCode" aria-expanded="true" aria-controls="codebox">收起源码</button>
      <details id="options"><summary title="更多操作" aria-label="更多操作">${icon('more')}</summary>
      <div class="menu"><button id="copy">复制源码</button><button id="save">下载追踪文件</button>
      <a id="download" download="MemViz.html" hidden>下载独立回放网页</a>
      <button id="open">打开追踪文件</button><input type="file" hidden accept=".json" id="file"></div></details>
    </div>
    <div id="codebox"><pre id="highlight" aria-hidden="true"></pre>
      <textarea id="code" aria-label="源代码" spellcheck="false" autocomplete="off" autocapitalize="off" wrap="off" ${ide?'':'readonly'}></textarea>
    </div>
    ${ide?`<div class="console"><small id="unitWarning" hidden>本机直接执行 · 仅运行可信代码</small><button class="bar" id="consoleToggle" aria-expanded="true"><b>${icon('terminal')}控制台</b>${icon('down')}</button>
      <pre role="status" id="output"></pre></div>`:
      '<div class="bar sourceInfo"><span>只读源码</span><span id="line"></span></div>'}
  </aside>
  <section class="memory">
    <div class="bar panelHead"><b>${icon('layers',20)}内存画布 <i class="divider"></i><small id="unit">模拟地址 · 1 B / 格</small></b>
      <div class="row viewTools">
        <label class="wireSwitch" title="开启后显示全部引用连线，关闭后仅在悬停时显示">
          引用连线<input id="showWires" type="checkbox" role="switch" aria-controls="references" autocomplete="off">
        </label>
        <div id="modes" role="group" aria-label="显示模式">
          ${[['names','变量'],['address','地址'],['bytes','字节']].map(([id,label])=>`<button data-mode="${id}">${label}</button>`).join('')}
        </div>
      </div>
    </div>
    <div class="surface" id="surface" role="region" aria-label="内存地址和分配" tabindex="0"><div class="board">
      <div class="bar legend"><div id="stats"></div><span class="writeKey">本步写入</span></div>
      <div class="bezel"><i></i><i></i><i></i><i></i><div class="pcb">
        <div class="map"><span class="addr">地址</span><div id="columns"></div><div id="rows"></div>
          <div id="network">
            <div id="bytes"></div>
            <svg id="references" aria-hidden="true">
              <defs id="arrows"></defs>
              <g id="wires"></g>
            </svg>
          </div>
        </div>
        <div class="pins"><i></i><i></i></div>
      </div></div>
      <div id="outside" hidden></div>
      <div class="bar summary"><span id="hint"></span></div>
    </div>
    <div class="canvasBar"><div id="used"></div><div class="zoomer" role="group" aria-label="画布缩放与定位">
      <button id="zoomOut" title="缩小" aria-label="缩小">−</button><b id="zoom" aria-label="缩放比例">100%</b><button id="zoomIn" title="放大" aria-label="放大">+</button>
      <button id="recenter" title="回到画布中心并适应宽度 (0)">居中</button></div></div></div>
    <div class="empty" id="empty">读取执行记录…</div>
    <div class="bar change">
      <div><b><em>${icon('spark',17)}<span id="status"></span></em><span id="event"></span></b><div id="note"></div></div>
      <button id="range" title="查看分配详情"></button>
    </div>
  </section>
  <aside class="inspector" id="details">
    <div class="bar panelHead"><b>${icon('search')}分配详情</b>${btn('close','x','收起详情')}</div>
    <div id="detail"></div>
  </aside>
</main>
<footer class="timeline">
  <div class="row keys">${btn('first','first','回到开头 (Home)')}${btn('prev','prev','上一步 (←)')}${btn('play','play','播放或暂停 (空格)','primary')}${btn('next','next','下一步 (→)')}</div>
  <i class="divider"></i><span class="step">第 <b id="step">0</b> / <span id="total">0</span> 步</span>
  <div class="track"><div id="ticks" aria-hidden="true"></div><input id="slider" type="range" min="0" max="0" value="0" aria-label="执行步骤"></div>
  <select id="rate" aria-label="播放速度">${[.5,1,1.5,2,4].map(x=>`<option ${x===1?'selected':''} value="${x}">${x.toFixed(1)}×</option>`).join('')}</select>
</footer>
<div role="status" id="toast" hidden></div>`;
mountTheme();
const code=$('code');
const stacked=matchMedia('(max-width:860px)');
function foldCode(collapse) {
  $('codebox').hidden=collapse;
  $('codebox').parentElement.classList.toggle('folded',collapse);
  $('foldCode').setAttribute('aria-expanded',String(!collapse));
  $('foldCode').textContent=collapse?'展开源码':'收起源码';
  if(!collapse)markLine();
}
$('foldCode').onclick=()=>foldCode(!$('codebox').hidden);
stacked.onchange=()=>foldCode(stacked.matches && !ide);
const hex=Memory.address;
const range=(start,n)=>hex(start)+(n>1?'–'+hex(start+n-1):'');
const numSteps=()=>state.model?.states.length||0;
const current=()=>state.model?.states[state.index];
const controlIds=['first','prev','play','next','slider','rate'];
const eventLine=()=>Math.max(0, current()?.step.line || 0);
let toastTimer;
function toast(msg){
  $('toast').textContent=msg;
  $('toast').hidden=false;
  clearTimeout(toastTimer);
  toastTimer=setTimeout(()=>$('toast').hidden=true,2900);
}
function message(msg,error=false) {
  if(!ide)return toast(msg);
  $('output').hidden=false;
  $('consoleToggle').setAttribute('aria-expanded','true');
  $('output').classList.toggle('error',error);
  $('output').textContent=msg;
}
async function copy(text,done='已复制') {
  try { await navigator.clipboard.writeText(text);toast(done) }
  catch { window.prompt('复制以下内容',text) }
}
function syntax(line) {
  const tokens=/(#.*|\/\/.*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\b(?:def|return|for|if|else|in|static|void|int|public|class|new|null|None|True|False|double|long|boolean|char|function|let|var|const|while|try|except|break|continue|import|from|struct|typedef|nonlocal|raise|pass)\b|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*(?=\s*\())/g;
  return line.split(tokens).map((s,i)=>{
    if(i%2===0)return esc(s);
    const kind=/^(#|\/\/)/.test(s)?'comment':/^["']/.test(s)?'string':/^\d/.test(s)?'literal':
      /^[A-Za-z_]\w*$/.test(s)&&line.includes(s+'(')?'func':'key';
    return '<span class="'+kind+'">'+esc(s)+'</span>';
  }).join('');
}
function syncCode() {
  $('highlight').style.transform='translate('+-code.scrollLeft+'px,'+-code.scrollTop+'px)';
}
let previousLines=[];
function highlight(){
  const next=code.value.split('\n');
  const pre=$('highlight');
  // Reuse line elements so a keystroke doesn't tokenize the entire source.
  for(let i=0;i<next.length;i++){
    if(next[i]===previousLines[i])continue;
    let line=pre.children[i];
    if(!line){
      line=document.createElement('div');
      line.className='ln';
      line.dataset.n=i+1;
      pre.append(line);
    }
    line.innerHTML=syntax(next[i])||'&#8203;';
  }
  while(pre.childElementCount>next.length)pre.lastElementChild.remove();
  previousLines=next;
  syncCode();
}
function markLine(errorLine=0) {
  const lines=$('highlight').children;
  for(const old of $('highlight').querySelectorAll('.prior,.active,.invalid'))old.className='ln';
  const prev=state.trace?.steps[state.index-1]?.line;
  if(prev)lines[prev-1]?.classList.add('prior');
  const at=errorLine||eventLine();
  const line=lines[at-1];
  if(line) {
    line.classList.add(errorLine?'invalid':'active');
    if(!$('codebox').hidden && (line.offsetTop<code.scrollTop || line.offsetTop+line.offsetHeight>code.scrollTop+code.clientHeight))
      code.scrollTop=line.offsetTop-code.clientHeight/2;
  }
  if(!ide)$('line').textContent=at?'下一行 '+at:'';
}
code.onscroll=syncCode;

function controls(){
  const n=numSteps();
  for(const id of controlIds)$(id).disabled=!n;
  $('first').disabled=$('prev').disabled=!state.index;
  $('next').disabled=state.index>=n-1;
  $('step').textContent=n?state.index+1:0;
  $('total').textContent=n;
  $('slider').max=Math.max(0,n-1);
  $('slider').value=state.index;
  $('slider').setAttribute('aria-valuetext',n?'第 '+(state.index+1)+' 步，共 '+n+' 步':'尚未运行');
  $('ticks').parentElement.style.setProperty('--progress',(n>1?100*state.index/(n-1):0)+'%');
  $('share').disabled=!state.link;
  $('download').hidden=!state.link;
  if(state.link)$('download').href=state.link;
  else {
    $('download').removeAttribute('href');
    $('share').removeAttribute('title');
  }
  $('save').disabled=!n;
  $('range').disabled=!n;
}
function pause(){
  if(!state.timer)return;
  clearTimeout(state.timer);
  state.timer=null;
  $('play').innerHTML=icon('play');
  $('play').setAttribute('aria-label','播放 (空格)');
}
function play(){
  if(!current())return;
  pause();
  if(state.index===numSteps()-1)seek(0);
  $('play').innerHTML=icon('pause');
  $('play').setAttribute('aria-label','暂停 (空格)');
  // A step with several arrivals takes longer to show; wait for it to finish.
  const hold=()=>Math.max(1100/state.rate,(state.stageMs||0)+400);
  const tick=()=>{
    seek(state.index+1);
    if(state.index>=numSteps()-1){pause();return}
    state.timer=setTimeout(tick,hold());
  };
  state.timer=setTimeout(tick,hold());
}
function seek(index,stop=false){
  if(!current())return;
  if(stop)pause();
  // One line of source can hold several changes. Walking forward one step
  // plays them in the order memory requires instead of flashing them at once.
  state.animate=index===state.index+1;
  state.index=Math.max(0,Math.min(numSteps()-1,index));
  if(state.selected && !current().lookup.has(state.selected))state.selected=null;
  if(!ide)history.replaceState(null,'','#step='+state.index);
  render();
}
$('play').onclick=()=>state.timer?pause():play();
$('first').onclick=()=>seek(0,true);
$('prev').onclick=()=>seek(state.index-1,true);
$('next').onclick=()=>seek(state.index+1,true);
$('slider').oninput=e=>seek(Number(e.target.value),true);
$('rate').onchange=e=>{state.rate=Number(e.target.value);if(state.timer)play()};
document.addEventListener('visibilitychange',()=>{if(document.hidden)pause()});
document.addEventListener('keydown',e=>{
  if(e.isComposing || e.defaultPrevented)return;
  if(e.key==='Escape' && $('options').open){
    $('options').open=false;
    $('options').querySelector('summary').focus();
    return;
  }
  if(ide&&(e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();$('run').click();return}
  if(e.target.matches('textarea,select,input')||e.ctrlKey||e.metaKey||e.altKey)return;
  if(e.key===' ' && e.target.matches('button,a,summary'))return;
  const keys={Home:0,End:numSteps()-1,ArrowLeft:state.index-1,ArrowRight:state.index+1};
  if(e.key in keys){e.preventDefault();seek(keys[e.key],true)}
  if(e.key===' '){e.preventDefault();$('play').click()}
});

// Columns adapt to the viewport; the number of rows follows real allocation.
const narrow=matchMedia('(max-width:590px)');
narrow.onchange=()=>render();
let resizeFrame;
window.addEventListener('resize',()=>{
  cancelAnimationFrame(resizeFrame);
  resizeFrame=requestAnimationFrame(()=>{markLine();fitView();paintView()});
});
const colors={stack:'栈',heap:'堆',data:'静态区',free:'空闲'};
const shade=(part)=>{
  if(!part)return 'free';
  const {kind}=part.block;
  return kind+(part.pad?' pad':part.head?' head':Math.floor(part.offset/part.size)%2?' alt':'');
};
// A reference must read the same where it is stored and on the object it
// names, so both sides take the text from one place.
const objectName=b=>b?.parts.find(q=>/^".*"$/.test(q.label))?.label??b?.name;
// Only shorten a qualified binding name. Decimal points and punctuation
// inside the displayed value or string are part of that value.
const bindingName=p=>p.block.kind==='data' && typeof p.label==='string' && ['java','python'].includes(state.model.meta.language)
  ?p.label.replace(/^[^.]+\.([^.]+)$/,'$1'):p.label;
const label=(p,name=p.label)=>name+(p.value?' '+(p.target!==null?'→ ':'')
  +(p.target!==null?(objectName(current()?.objects.get(p.target))??'#'+p.value.id):Memory.pretty(p.value)):'');
const describe=p=>[label(p),p.value?.type,range(p.start,p.size),p.size+' B'].filter(Boolean).join(' · ');
const addressRow=i=>'<span>'+hex(i)+'</span>';
function chosen(){
  return current()?.lookup.get(state.selected)||current()?.focus;
}
// Only for generated markup whose structure belongs to the renderer. Never
// compare against innerHTML: that serializes every cell on every seek.
const rendered=new WeakMap();
function updateMarkup(element,markup){
  if(rendered.get(element)===markup)return;
  if(markup)element.innerHTML=markup;
  else element.replaceChildren();
  rendered.set(element,markup);
}
// Address space of the simulated process per step, on top of what the byte
// model writes. Each region also holds space it has already asked the system
// for but has not written yet:
//  - heap: one arena above the static data that only grows, in whole rows,
//    and keeps a spare row on top the way an allocator keeps top padding;
//  - stack: fixed at the top of the address space and growing downwards, with
//    the next row below the deepest frame already mapped.
// Nothing lies between the two: that unmapped gap is what keeps the heap and
// the stack apart in a real process.
const row=16;
function addressSpace(model){
  let heapHigh=0,stackLow=Infinity,heapBase=Infinity;
  const arena=[],used=[],stack=[];
  for(const s of model.states){
    for(const p of s.parts){
      if(p.block.kind==='heap'){heapHigh=Math.max(heapHigh,p.end);heapBase=Math.min(heapBase,p.start)}
      else if(p.block.kind==='stack')stackLow=Math.min(stackLow,p.start);
    }
    const rows=heapHigh?Math.max(2,Math.ceil((heapHigh-heapBase)/row)+1):0;
    arena.push(heapHigh?heapBase+rows*row:0);
    used.push(heapHigh?heapBase+Math.ceil((heapHigh-heapBase)/row)*row:0);
    stack.push(stackLow===Infinity?model.capacity:Math.max(0,Math.floor(stackLow/row)*row-row));
  }
  return {arena,used,stack,heapBase:heapBase===Infinity?0:heapBase};
}
function drawGrid(s){
  const columns=narrow.matches?8:16,model=state.model,cap=model.capacity;
  // One cell per simulated byte address. A cell holds a written part, the
  // region that reserved it, or nothing (unmapped).
  const cells=new Array(cap).fill(null);
  for(const p of s.parts)for(let a=p.start;a<p.end;a++)cells[a]=p;
  const space=state.space,i=state.index;
  // The heap keeps its spare row only while nobody needs that address: one row
  // right above it always stays unmapped.
  const arenaTop=Math.max(space.used[i],Math.min(space.arena[i],space.stack[i]-row));
  for(let a=space.heapBase;a<arenaTop;a++)if(!cells[a])cells[a]='heap';
  for(let a=space.stack[state.index];a<cap;a++)if(!cells[a])cells[a]='stack';
  // Hit testing uses the same classifications as rendering and accounting.
  // Keep this array only for the displayed step.
  state.cells=cells;
  const rows=Math.max(1,Math.ceil(cap/columns));
  $('columns').parentElement.style.setProperty('--cols',columns);
  if($('columns').childElementCount!==columns)
    $('columns').innerHTML=Array.from({length:columns},(_,i)=>'<span>+'+i.toString(16).toUpperCase()+'</span>').join('');
  updateMarkup($('rows'),Array.from({length:rows},(_,r)=>addressRow(r*columns)).join(''));
  const html=Array(rows).fill('');
  const routes=[columns,0],effect=staging();
  let reserved=0,a=0;
  while(a<cap){
    const c=cells[a];
    let end=a+1;
    while(end<cap&&end%columns&&cells[end]===c)end++;
    const width=end-a;
    if(typeof c==='string')reserved+=width;
    // typeof null is "object": test for a part explicitly.
    html[Math.floor(a/columns)]+=c&&typeof c==='object'?partChunk(c,a,width,routes,effect(c)):spaceChunk(c,a,width);
    a=end;
  }
  if(grid.childElementCount!==rows)grid.replaceChildren(...html.map(()=>document.createElement('div')));
  const focused=grid.contains(document.activeElement)?document.activeElement.dataset.offset:null;
  html.forEach((row,i)=>updateMarkup(grid.children[i],row));
  const counts={...s.counts};
  const kinds=['stack','heap','data'].filter(k=>counts[k]);
  updateMarkup($('stats'),kinds.map(k=>`<span><i class="${k}"></i>${colors[k]} <small>${counts[k]} B</small></span>`).join('')
    +'<span class="reserveKey">浅色格 = 区域已预留、尚未写入</span>');
  updateMarkup($('used'),'<div class="meter">'+kinds.map(k=>`<i class="${k}" style="width:${counts[k]*100/cap}%"></i>`).join('')+'</div>已写入 <b>'+s.used+' B</b> · 已预留 <b>'+reserved+' B</b>');
  $('hint').textContent=!s.used?'本步尚未写入内存':state.mode==='bytes'?
    (model.meta.config?.endianness==='big'?'大端序':'小端序')+' · 实心橙色为变化字节 · ·· 未模拟':
    '每格 1 B · 堆向上、栈向下 · 两区之间为未映射的空闲地址';
  fitView();
  paintView();
  buildReferences(s);
  const signature=JSON.stringify(routes);
  if(signature!==routeSignature){
    routeSignature=signature;
    drawReferences();
  }else highlightReferences();
  if(focused!=null && !grid.contains(document.activeElement)){
    (grid.querySelector('[data-offset="'+focused+'"]')||$('surface')).focus({preventScroll:true});
    paintView();
  }
}
// A heap object has no name of its own: variables, static fields and other
// objects refer to it, and the same object can have several referrers or none.
// Caption it with whichever names point at it in this step, and fall back to
// its stable number only while nothing does. Strings read as their text.
function objectCaption(s,block){
  const owners=[...new Set((s.refs.get(block.id)||[]).map(p=>p.block.kind==='data'?bindingName(p)
    :p.block.kind==='heap'?p.block.name.replace(/ #\d+$/,'')+'.'+p.label:p.label))];
  if(!owners.length)return block.name;
  // Same shape as every other object head: type, number, then the text.
  const text=block.parts.find(q=>/^".*"$/.test(q.label))?.label;
  return block.name+(text?' '+text:'')+(owners.length?' ← '+owners.slice(0,2).join(', ')+(owners.length>2?' …':''):'');
}
// Staged reveal for the changes of one step. A reference cannot point at an
// object that does not exist yet, so new heap objects come first, then the
// frames that were pushed, then the values that were written. Only the order
// in which the final snapshot is shown is staged; nothing is invented.
const reducedMotion=matchMedia('(prefers-reduced-motion: reduce)');
let clearStaging;
function staging(){
  const now=current(),before=state.model.states[state.index-1];
  const fresh=b=>!before||!before.objects.has(b.id);
  const groups={heap:[],frame:[],value:0};
  if(before){
    for(const b of now.objects.values())if(fresh(b))groups.heap.push(b.start);
    groups.heap.sort((a,b)=>a-b);
    const seen=new Set();
    for(const p of now.parts){
      if(!p.hot)continue;
      const old=before.lookup.get(p.key),born=!old||old.start!==p.start;
      if(p.block.kind==='stack'&&born){
        if(!seen.has(p.block.key)){
          seen.add(p.block.key);
          groups.frame.push(p.block.key);
        }
      }else if(born||p.previous)groups.value++;
    }
    // The outermost new frame is pushed first.
    groups.frame.sort((a,b)=>JSON.parse(b)[0]-JSON.parse(a)[0]);
  }
  const unit=.6/Math.max(state.rate,.5);
  state.stageMs=0;
  let effect=()=>null;
  if(state.animate&&!reducedMotion.matches){
    const last=(groups.heap.length+groups.frame.length)*unit+.45;
    state.stageMs=last*1000;
    clearTimeout(clearStaging);
    // animationend does the same, but a hidden tab may never deliver it.
    clearStaging=setTimeout(()=>grid.querySelectorAll('.chunk.enter,.chunk.flash')
      .forEach(c=>c.classList.remove('enter','flash')),(last+.2)*1000);
    effect=p=>{
      const old=before?.lookup.get(p.key),born=!old||old.start!==p.start;
      let slot=-1;
      if(born&&p.block.kind==='heap')slot=groups.heap.indexOf(p.block.start);
      else if(born&&p.block.kind==='stack')slot=groups.heap.length+groups.frame.indexOf(p.block.key);
      if(slot>=0)return {cls:'enter',delay:slot*unit};
      if(p.hot&&groups.value)return {cls:'flash',delay:(groups.heap.length+groups.frame.length)*unit};
      return null;
    };
  }
  state.animate=false;
  return effect;
}
// Bytes the program has written: captioned, selectable and a port for wires.
function partChunk(p,start,width,routes,fx){
  const bytes=[],name=esc(label(p));
  for(let j=start;j<start+width;j++){
    const k=j-p.start,value=p.bytes?.[k];
    const changed=p.hot && value!=null && p.previous && value!==p.previous[k];
    const raw=value==null?'··':Memory.byte(value);
    bytes.push(`<span class="cell${state.mode==='bytes'&&changed?' modified':''}" title="${hex(j)} · ${name} ${raw}">${state.mode==='bytes'?raw:''}</span>`);
  }
  let caption='';
  if(state.mode!=='bytes'){
    caption=state.mode==='address'?hex(start)+' · '+width+' B':label(p,bindingName(p));
    if(state.mode==='names' && start>p.start)caption='↳ '+caption;
    if(state.mode==='names' && p.head && p.block.kind==='heap')caption=objectCaption(current(),p.block);
    if(width<=2 && p.value)caption=state.mode==='address'?width+'B':Memory.pretty(p.value);
  }
  // A value change in byte mode doesn't move any ports or caption obstacles.
  routes.push(start,width,caption,p.target,p.head&&p.block.id);
  const stagger=fx?` style="grid-column:span ${width};--delay:${fx.delay.toFixed(2)}s"`:` style="grid-column:span ${width}"`;
  return `<button class="chunk ${shade(p)}${p.hot?' hot':''}${fx?' '+fx.cls:''}" data-offset="${start}" data-key="${esc(p.key)}" aria-label="${esc(describe(p))}"${stagger}>
    ${bytes.join('')}${caption?'<b>'+esc(caption)+'</b>':''}</button>`;
}
// Space a region reserved but hasn't written, or unmapped addresses.
function spaceChunk(region,start,width){
  const text=region?(region==='heap'?'堆':'栈')+'已预留、尚未写入':'空闲 · 未映射';
  return `<button class="chunk ${region?region+' reserved':'free'}"${region?' data-space="'+region+'"':''} data-offset="${start}" aria-label="${text} ${range(start,width)}" title="${text}" style="grid-column:span ${width}">
    ${`<span class="cell"></span>`.repeat(width)}</button>`;
}
// Draw in grid coordinates so the overlay moves with the cells when the board scrolls.
const grid=$('bytes');
const outside=$('outside');
const wires=$('wires');
const arrows=$('arrows');
const gridNodes=new Map();
let routeSignature;
$('showWires').onchange=e=>wires.classList.toggle('show-all',e.target.checked);
// Once a change has arrived, hand its highlight back to the theme's own style.
grid.addEventListener('animationend',e=>{
  const node=e.target.closest('.chunk');
  if(node&&e.animationName!=='cells-in')node.classList.remove('enter','flash');
});

// Use first appearance in the entire trace, not the current order of the wires
// or a simulated address that can later be reused by another object.
function referenceColors(states){
  const colors=new Map();
  // Avoid green and cyan: the destination cells already use those hues.
  const hues=[216,8,336,276,36,246,306];
  for(const snapshot of states)for(const id of snapshot.objects.keys()){
    if(colors.has(id))continue;
    const index=colors.size;
    // Keep subsequent shades within 12° of their base hue.
    const round=Math.floor(index/hues.length);
    const offset=(round*137.508+12)%24-12;
    const hue=(hues[index%hues.length]+offset+360)%360;
    colors.set(id,{hue,marker:'arrow-'+index});
  }
  return colors;
}

function buildReferences(s){
  gridNodes.clear();
  for(const button of grid.querySelectorAll('.chunk')){
    const part=s.lookup.get(button.dataset.key);
    if(!part)continue;
    button.classList.toggle('selected',state.selected===part.key);
    if(!gridNodes.has(part))gridNodes.set(part,[]);
    gridNodes.get(part).push(button);
  }

  // Every allocated part is packed into the canvas now, so a reference and its
  // target are always both present. No cross-window jumps are needed.
  outside.hidden=true;
  updateMarkup(outside,'');
}

// Route over the intersections of row and column gutters. A caption can span
// several bytes, so its vertical gutters may not actually be clear.
function routingGrid(){
  // The board is scaled by the canvas zoom, so screen rectangles are divided
  // back to layout pixels: the SVG overlay shares the board's coordinate system.
  const z=state.view.z,box=grid.getBoundingClientRect(),style=getComputedStyle(grid);
  const columns=$('columns').childElementCount, rows=$('rows').childElementCount;
  const dx=parseFloat(style.columnGap), dy=parseFloat(style.rowGap);
  const width=(box.width/z+dx)/columns, height=(box.height/z+dy)/rows;
  const rect=el=>{
    const r=el.getBoundingClientRect();
    return {left:(r.left-box.left)/z,right:(r.right-box.left)/z,top:(r.top-box.top)/z,bottom:(r.bottom-box.top)/z};
  };
  const stride=columns+1;
  const nodes=Array.from({length:stride*(rows+1)},(_,i)=>({
    x:i%stride*width-dx/2, y:Math.floor(i/stride)*height-dy/2,
    blocked:false, occupied:false, segments:0
  }));
  for(const label of grid.querySelectorAll('.chunk b')){
    const r=rect(label);
    const row=Math.floor(r.top/height);
    for(let col=1;col<columns;col++){
      const node=nodes[row*stride+col];
      // Include the halo without double-counting the caption's inner padding.
      if(node.x>r.left-4 && node.x<r.right+4)node.blocked=true;
    }
  }

  // Prefer the centre of an edge facing the other allocation. A long header
  // may wrap onto several rows; only use its two outside edges. `centre` is
  // what one column off that centre costs: high for an arrow's landing spot.
  function ports(elements,other,fan=null,centre=.35){
    const first=rect(elements[0]), last=rect(elements.at(-1));
    const result=[];
    for(const [r,side] of [[first,1],[last,-1]]){
      // The top edge is the boundary above the chunk, the bottom edge the one below.
      const row=Math.round(((side===1?r.top:r.bottom)+dy/2)/height);
      const left=Math.round(r.left/width);
      const right=Math.round((r.right+dx)/width);
      const inset=right-left>1?1:0;
      let goal=(left+right)/2;
      if(fan){
        // Keep the fan near the source group, without pushing it to a corner.
        const limit=(right-left)/6;
        goal+=Math.max(-limit,Math.min(limit,fan.center-goal))+fan.offset;
      }
      for(let col=left+inset;col<=right-inset;col++){
        const offCentre=Math.abs(col-goal);
        const back=(other-row)*side>0;
        // Caption columns of the chunk itself, whichever edge is used. An arrow
        // head is drawn inside its target, so a covered column would put it on
        // the text: prefer a clear one.
        const covered=nodes[Math.floor(r.top/height)*stride+col].blocked;
        result.push({index:row*stride+col,side,covered,
          cost:offCentre*(fan ? 1.8 : centre)+(back?6:0)+(covered&&centre>1?14:0)});
      }
    }
    return result;
  }
  return {nodes,stride,ports,center:el=>(rect(el).left+rect(el).right)/2/width,top:el=>rect(el).top/height};
}

// Each intersection keeps two best arrivals (horizontal and vertical).
// A few extra cells are cheaper than a bend, a crossing or a shared segment.
function routeWire({nodes,stride},starts,ends){
  const turnCost=2.5, crossingCost=40, overlapCost=60;
  const count=nodes.length*2;
  const cost=new Float64Array(count).fill(Infinity);
  const prev=new Int32Array(count).fill(-1);
  const queue=[],queued=new Uint8Array(count);
  function relax(index,axis,score,parent){
    const k=index*2+axis;
    if(score>=cost[k])return;
    cost[k]=score;
    prev[k]=parent;
    if(!queued[k]){queue.push(k);queued[k]=1}
  }
  const startSides=new Map(starts.map(p=>[p.index,p.side]));
  const penalty=node=>node.occupied?crossingCost:0;
  for(const port of starts)relax(port.index,1,port.cost+penalty(nodes[port.index]),-1);
  for(let i=0;i<queue.length;i++){
    const k=queue[i], index=k>>1, col=index%stride;
    queued[k]=0;
    for(const delta of [-1,1,-stride,stride]){
      const next=index+delta;
      if(!nodes[next] || (delta===-1&&!col) || (delta===1&&col===stride-1))continue;
      const axis=Math.abs(delta)===1?0:1;
      const segment=nodes[Math.min(index,next)];
      if(axis && segment.blocked)continue;
      // Never leave through the source itself.
      if(axis && prev[k]===-1 && Math.sign(delta)===startSides.get(index))continue;
      const turn=axis===(k&1)?0:turnCost;
      const overlap=(segment.segments & (1<<axis))?overlapCost:0;
      relax(next,axis,cost[k]+1+turn+penalty(nodes[next])+overlap,k);
    }
  }
  let best=Infinity, end, key;
  const arrive=vertical=>{
    for(const port of ends)for(const axis of vertical?[1]:[0,1]){
      const k=port.index*2+axis;
      const score=cost[k]+port.cost+(axis?0:turnCost);
      // A vertical arrow must come in from outside the header, through its edge.
      if(axis && Math.sign(port.index-(prev[k]>>1))!==port.side)continue;
      if(prev[k]!==-1 && score<best){best=score;end=port;key=k}
    }
  };
  // An arrow enters its target straight through the edge, never sideways along
  // the gutter: a sideways arrival reads as pointing at empty space. Sideways
  // is only the last resort when captions block every straight approach.
  arrive(true);
  if(!end)arrive(false);
  const points=[nodes[key>>1]];
  while(prev[key]!==-1){
    const a=key>>1,b=prev[key]>>1;
    const axis=key&1;
    nodes[Math.min(a,b)].segments|=1<<axis;
    nodes[a].occupied=true;
    key=prev[key];
    if(prev[key]!==-1 && axis!==(key&1))points.push(nodes[b]);
  }
  const start=starts.find(p=>p.index===(key>>1));
  nodes[start.index].occupied=true;
  points.push(nodes[start.index]);
  return {points:points.reverse(),start,end};
}

// Round only the immediate corner, keeping the long runs between cells.
function wirePath({points,start,end}){
  const a=points[0],b=points.at(-1);
  // Ports sit in the gutters around a chunk. The arrow head is carried through
  // the gutter and into the object it names, so it lands inside that chunk and
  // not on the one beside it. Where a caption covers that spot it only just
  // enters, to keep the text readable.
  const depth=end.covered?6:17;
  const sy=a.y+start.side*3,ty=b.y+end.side*depth;
  let d=`M ${a.x} ${sy}`;
  if(points[1].y===a.y){
    const side=Math.sign(points[1].x-a.x);
    d+=` Q ${a.x+4*side} ${a.y} ${a.x+10*side} ${a.y}`;
  }
  for(let i=1;i<points.length-1;i++){
    const p=points[i];
    const toward=q=>[p.x+5*Math.sign(q.x-p.x),p.y+5*Math.sign(q.y-p.y)].join(' ');
    d+=` L ${toward(points[i-1])} Q ${p.x} ${p.y} ${toward(points[i+1])}`;
  }
  const before=points.at(-2);
  if(before.y===b.y){
    const side=Math.sign(before.x-b.x);
    d+=` L ${b.x+14*side} ${b.y} Q ${b.x+4*side} ${b.y} ${b.x} ${ty}`;
  }else d+=` L ${b.x} ${ty}`;
  return {d,x:a.x,y:sy};
}

function drawReferences(){
  const s=current();
  if(!s || !gridNodes.size || !s.refs.size){
    wires.replaceChildren();
    arrows.replaceChildren();
    return;
  }
  if(!grid.clientWidth)return;
  const layout=routingGrid(),edges=[],markers=[];
  for(const [id,refs] of s.refs){
    const heads=gridNodes.get(s.objects.get(id)?.parts[0]);
    if(!heads)continue;
    // Reserve left-to-right landing positions before routing the first alias.
    const visible=refs.filter(p=>gridNodes.has(p)).sort((a,b)=>
      gridNodes.get(a)[0].offsetLeft-gridNodes.get(b)[0].offsetLeft || a.start-b.start);
    if(!visible.length)continue;
    const {hue,marker}=state.referenceColors.get(id);
    markers.push(`<marker id="${marker}" style="--ref-hue:${hue}" markerUnits="userSpaceOnUse"
      markerWidth="19" markerHeight="19" refX="16.5" refY="9.5" orient="auto">
      <path d="M1.5 1.5 L17.5 9.5 L1.5 17.5 L4 9.5 Z"/>
    </marker>`);
    const center=visible.reduce((sum,p)=>sum+layout.center(gridNodes.get(p)[0]),0)/visible.length;
    for(const [i,p] of visible.entries()){
      const sources=gridNodes.get(p);
      const from=layout.top(sources[0]),to=layout.top(heads[0]);
      edges.push({p,id,distance:Math.abs(from-to),
        starts:layout.ports(sources,to),ends:layout.ports(heads,from,
          visible.length>1?{center,offset:i-(visible.length-1)/2}:null,1.2)});
    }
  }
  // Short links have less room to detour; reserve their paths first.
  edges.sort((a,b)=>a.distance-b.distance || a.p.start-b.p.start);
  arrows.innerHTML=markers.join('');
  wires.innerHTML=edges.map(({p,id,starts,ends})=>{
    const {d,x,y}=wirePath(routeWire(layout,starts,ends));
    const {hue,marker}=state.referenceColors.get(id);
    return `<g class="wire" data-source="${p.start}" data-target="${esc(id)}" style="--ref-hue:${hue}">
      <path class="halo" d="${d}"/><path class="line" d="${d}" marker-end="url(#${marker})"/>
      <circle cx="${x}" cy="${y}" r="4.5"/>
    </g>`;
  }).join('');
  highlightReferences();
}

function highlightReferences(){
  const s=current();
  if(!s)return;
  const hover=grid.querySelector('.chunk:hover')||grid.querySelector('.chunk:focus-visible');
  const part=hover?s.lookup.get(hover.dataset.key):null;
  const active=part || s.lookup.get(state.selected);
  const id=active?.target??active?.block.id;
  const source=active?.target!=null?active:null;
  const valid=id!=null&&s.objects.has(id);
  // A click pins the details, but only hover or keyboard focus reveals a wire.
  const highlight=valid && !!part;
  if(valid)grid.style.setProperty('--ref-hue',state.referenceColors.get(id).hue);
  else grid.style.removeProperty('--ref-hue');
  for(const [p,nodes] of gridNodes){
    const linked=valid&&(p.block.id===id||(source?p===source:p.target===id));
    for(const node of nodes)node.classList.toggle('linked',linked);
  }
  for(const node of outside.children)node.classList.toggle('linked',valid&&id===node.dataset.target);
  wires.classList.toggle('highlight',highlight);
  for(const line of wires.children){
    const linked=highlight&&id===line.dataset.target&&(!source||source.start===Number(line.dataset.source));
    line.classList.toggle('lit',linked);
  }
}
for(const event of ['pointerover','pointerout','focusin','focusout']){
  grid.addEventListener(event,e=>{
    if(e.target.closest('.chunk')!==e.relatedTarget?.closest?.('.chunk'))highlightReferences();
  });
}
new ResizeObserver(drawReferences).observe(grid);
outside.onclick=e=>{
  const button=e.target.closest('[data-start]');
  if(button)inspect(current().parts.find(p=>p.start===Number(button.dataset.start)));
};

function showDetails(s,p){
  const block=p?.target!==null&&p?.target!==undefined?s.objects.get(p.target)||p.block:p?.block;
  if(!block){updateMarkup($('detail'),'本步暂无分配');return}
  const refs=s.refs.get(block.id)||[];
  const squares=block.parts.map((part,i)=>{
    const count=Math.max(0,Math.min(64-part.offset,part.size));
    return ('<i class="'+shade(part)+(part.hot?' hot':'')+'"></i>').repeat(count);
  }).join('');
  const list=block.parts.map(part=>`<button data-start="${part.start}" class="partRow" title="${esc(describe(part))}">
    <i class="${shade(part)}"></i><span>${esc(label(part))}</span><small>${part.size} B</small></button>`).join('');
  updateMarkup($('detail'),`
    <div class="row"><div class="cube ${block.kind}">${icon('heap',24)}</div><div>
    <strong>${esc(block.name)}</strong><small>${range(block.start,block.size)}</small></div></div>
    <div class="bar allocation"><b>连续分配</b><b>${block.size} B</b></div>
    <div class="mini">${squares}</div>${block.size>64?'<small>仅显示前 64 B</small>':''}
    <div class="parts">${list}</div>
    ${block.kind==='heap'?`<h3>指向此对象的引用</h3><div class="refs">${refs.map(r=>
      `<button data-start="${r.start}" title="${esc(r.block.name+' · '+describe(r))}">${esc(r.label)}</button>`).join('')||'当前快照没有可见引用'}</div>`:''}
    ${refs.length>1?'<p class="explain">这些引用共用同一块堆空间。通过其中一个引用修改字段，其他引用也能读到新值。</p>':''}
    <p class="muted">地址为模拟偏移，引用按基址 0x1000 编码。布局依据追踪配置估算，未模拟的字节显示为 ··。</p>`);
}
function inspect(part) {
  pause();
  const opening=$('details').hidden;
  state.selected=part?.key||null;
  $('details').hidden=false;
  render();
  if(opening)$('close').focus();
  if(stacked.matches)$('details').scrollIntoView({block:'start'});
}
$('bytes').onclick=e=>{
  const cell=e.target.closest('[data-offset]');
  if(!cell)return;
  const offset=Number(cell.dataset.offset),cells=state.cells,region=cells[offset];
  if(region && typeof region==='object'){inspect(region);return}
  let left=offset,right=offset+1;
  while(left>0 && cells[left-1]===region)left--;
  while(right<cells.length && cells[right]===region)right++;
  const text=region?colors[region]+'已预留、尚未写入':'空闲区间';
  toast(text+' '+range(left,right-left)+' · '+(right-left)+' B');
};
$('detail').onclick=e=>{
  const b=e.target.closest('[data-start]');
  if(b)inspect(current().parts.find(p=>p.start===Number(b.dataset.start)));
};
function closeDetails(){
  const selected=grid.querySelector('.selected');
  state.selected=null;
  $('details').hidden=true;
  render();
  (selected?.isConnected?selected:$('range')).focus({preventScroll:true});
  paintView();
}
$('close').onclick=closeDetails;
$('details').onkeydown=e=>{if(e.key==='Escape')closeDetails()};
$('range').onclick=()=>inspect(chosen());

// The surface is an infinite plane of free memory cells and the board is placed
// by a transform rather than by scrolling. Panning therefore works whether or
// not the allocated bytes overflow the viewport.
const surface=$('surface'),board=surface.querySelector('.board');
const zoomLimits=[.5,3];
// The board edge may travel to the far edge of the surface, but at least this
// much of it must stay in view so it can always be dragged back.
const keepVisible=80;
function paintView(){
  const {width,height}=surface.getBoundingClientRect(),{x,y,z}=state.view;
  const reach=(size,viewport)=>Math.max(0,(size*z+viewport)/2-keepVisible);
  board.style.setProperty('--x',Math.max(-reach(board.offsetWidth,width),Math.min(reach(board.offsetWidth,width),x))+'px');
  board.style.setProperty('--y',Math.max(-reach(board.offsetHeight,height),Math.min(reach(board.offsetHeight,height),y))+'px');
  board.style.setProperty('--z',z);
  $('zoom').textContent=Math.round(z*100)+'%';
  // overflow:hidden is still a scroll container: focusing a cell must not shift it.
  surface.scrollLeft=surface.scrollTop=0;
  if(!width||surface.hidden)return;
  const style=getComputedStyle(grid),cell=parseFloat(style.gridTemplateColumns);
  const px=(cell+parseFloat(style.columnGap))*z,py=(cell+parseFloat(style.rowGap))*z;
  // Free background cells sit exactly under the allocated ones, so an allocated
  // byte reads as a dyed cell of the same grid instead of a box drawn on top.
  const g=grid.getBoundingClientRect(),s=surface.getBoundingClientRect();
  surface.style.setProperty('--pitch-x',px+'px');
  surface.style.setProperty('--pitch-y',py+'px');
  surface.style.setProperty('--grid-x',(((g.left-s.left)%px)+px)%px+'px');
  surface.style.setProperty('--grid-y',(((g.top-s.top)%py)+py)%py+'px');
}
// Until the viewer positions the canvas by hand, fit the board to the surface
// width and show its top: memory reads from low addresses down, so the rest is
// what dragging reveals.
function fitView(){
  const width=surface.clientWidth;
  if(!width)return;
  if(state.view.auto){
    const z=Math.max(zoomLimits[0],Math.min(1,(width-16)/board.offsetWidth));
    Object.assign(state.view,{z,y:Math.max(0,(board.offsetHeight*z-surface.clientHeight)/2)});
  }
  paintView();
}
// Keep the point under the pointer fixed while the scale changes.
function zoomView(factor,cx,cy){
  const box=surface.getBoundingClientRect(),view=state.view;
  const px=(cx??box.left+box.width/2)-box.left-box.width/2;
  const py=(cy??box.top+box.height/2)-box.top-box.height/2;
  const z=Math.max(zoomLimits[0],Math.min(zoomLimits[1],view.z*factor));
  const ratio=z/view.z;
  Object.assign(view,{auto:false,x:px+(view.x-px)*ratio,y:py+(view.y-py)*ratio,z});
  paintView();
}
function resetView(){
  Object.assign(state.view,{x:0,y:0,auto:true});
  fitView();
}

let drag=null,handledPointer=0;
surface.addEventListener('pointerdown',e=>{
  if(!e.isPrimary || (e.pointerType==='mouse'&&e.button!==0))return;
  handledPointer=0;
  drag={id:e.pointerId,x:e.clientX,y:e.clientY,started:performance.now()};
});
surface.addEventListener('pointermove',e=>{
  if(!drag||e.pointerId!==drag.id)return;
  const dx=e.clientX-drag.x,dy=e.clientY-drag.y;
  // A click still opens a cell: panning starts only after a real movement.
  if(!drag.on){
    if(Math.hypot(dx,dy)<4)return;
    drag.on=true;
    state.view.auto=false;
    drag.vx=state.view.x;
    drag.vy=state.view.y;
    // Capture is best effort: a pointer that is already gone must not break panning.
    try {surface.setPointerCapture(e.pointerId)} catch {}
    surface.classList.add('dragging');
  }
  state.view.x=drag.vx+dx;
  state.view.y=drag.vy+dy;
  paintView();
});
const endDrag=e=>{
  if(!drag||e.pointerId!==drag.id)return;
  // A browser may suppress the first compatibility click after a touch pan.
  // Activate a short, stationary tap directly. Never activate on cancel.
  const tap=e.type==='pointerup' && e.pointerType==='touch' && !drag.on &&
    performance.now()-drag.started<500 && e.target.closest('.chunk');
  if(drag.on||tap)handledPointer=performance.now();
  drag=null;
  surface.classList.remove('dragging');
  if(surface.hasPointerCapture?.(e.pointerId))surface.releasePointerCapture(e.pointerId);
  if(tap)tap.click();
};
surface.addEventListener('pointerup',endDrag);
surface.addEventListener('pointercancel',endDrag);
// Suppress the compatibility click for this gesture only. A new pointerdown
// resets the guard. Keyboard and programmatic clicks have detail 0.
surface.addEventListener('click',e=>{
  if(handledPointer && e.detail!==0 && performance.now()-handledPointer<400){
    e.stopPropagation();
    e.preventDefault();
    handledPointer=0;
  }
},true);

surface.addEventListener('wheel',e=>{
  e.preventDefault();
  const unit=e.deltaMode===1?16:e.deltaMode===2?100:1;
  if(e.ctrlKey||e.metaKey)zoomView(Math.exp(-e.deltaY*unit*.002),e.clientX,e.clientY);
  else{state.view.auto=false;state.view.x-=e.deltaX*unit;state.view.y-=e.deltaY*unit;paintView()}
},{passive:false});
$('zoomIn').onclick=()=>zoomView(1.25);
$('zoomOut').onclick=()=>zoomView(.8);
$('recenter').onclick=resetView;
surface.addEventListener('dblclick',e=>{if(!e.target.closest('.chunk'))resetView()});
// Only when the surface itself has focus; a focused cell keeps the arrow keys
// for stepping.
surface.addEventListener('keydown',e=>{
  if(e.target!==surface)return;
  const step={ArrowLeft:[-40,0],ArrowRight:[40,0],ArrowUp:[0,-40],ArrowDown:[0,40]}[e.key];
  if(step){e.preventDefault();state.view.auto=false;state.view.x+=step[0];state.view.y+=step[1];paintView()}
  else if(e.key==='0'||e.key==='Home'){e.preventDefault();resetView()}
});
// Cell size differs per theme, so the background grid must follow a switch.
// A theme switch, a opened details panel or a step can still resize the surface
// or the board after the observers below run, so re-align on layout as well:
// the background is derived from measured positions, never from assumptions.
new MutationObserver(()=>requestAnimationFrame(()=>{fitView();paintView()}))
  .observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
new ResizeObserver(()=>{fitView();paintView()}).observe(surface);
new ResizeObserver(paintView).observe(board);

function render(){
  controls();
  markLine();
  const s=current();
  $('empty').hidden=!!s;
  $('surface').hidden=!s;
  document.querySelectorAll('[data-mode]').forEach(b=>{
    b.disabled=!s;
    b.setAttribute('aria-pressed',b.dataset.mode===state.mode);
  });
  if(!s){
    $('event').textContent='等待执行';
    $('note').textContent='运行后在这里查看每一步的变化';
    $('status').textContent='';$('range').textContent='';
    return;
  }
  const p=chosen(), events=s.step.events||[];
  const ev=events.map(e=>e.text).filter(Boolean).join(' · ');
  const delta=s.used-(state.model.states[state.index-1]?.used||0);
  $('status').textContent=state.selected?'选中区间':s.step.objectsOmitted?'部分对象已省略':'本步变化';
  $('event').textContent=state.selected?label(p):ev||'到达第 '+eventLine()+' 行';
  $('event').title=$('event').textContent;
  const transfer=p?.target!=null?s.objects.get(p.target):null;
  $('note').textContent=state.selected?
    [p.block.name,p.value?.type,transfer?'指向 '+hex(transfer.start):''].filter(Boolean).join(' · '):
    [s.step.method,delta?'模拟用量 '+(delta>0?'+':'')+delta+' B':'模拟用量不变',p?.block.reused?'复用已释放空间':''].filter(Boolean).join(' · ');
  $('range').innerHTML=p?`<b>${range(p.start,p.size)}</b>${colors[p.block.kind]} · 连续 ${p.size} 格`:'';
  if(!$('details').hidden)showDetails(s,p);
  drawGrid(s);
}
$('modes').onclick=e=>{
  const button=e.target.closest('[data-mode]');
  if(!button || !current())return;
  pause();
  state.mode=button.dataset.mode;
  render();
};

function clearTrace(text){
  pause();
  gridNodes.clear();
  wires.replaceChildren();
  arrows.replaceChildren();
  updateMarkup(outside,'');
  grid.replaceChildren();
  Object.assign(state,{model:null,trace:null,space:null,cells:null,referenceColors:null,selected:null,index:0,link:null,
    view:{x:0,y:0,z:1,auto:true}});
  $('ticks').replaceChildren();
  $('empty').textContent=text;
  $('details').hidden=true;
  render();
}
function prepareTrace(trace) {
  const model=Memory.create(trace);
  return {trace,model,referenceColors:referenceColors(model.states),space:addressSpace(model)};
}
function loadTrace(trace,index=0,link=null) {
  applyTrace(prepareTrace(trace),index,link);
}
function truncationNotice(meta) {
  if(!meta.truncated)return '';
  if(meta.truncationReason==='max-objects')return '达到对象上限，部分对象已省略';
  if(meta.truncationReason==='timeout')return '追踪超时'+(meta.timeoutSeconds?'（限制 '+meta.timeoutSeconds+' 秒）':'')+'，已截断';
  return '追踪已截断';
}
function applyTrace(candidate,index=0,link=null) {
  const {trace,model}=candidate;
  colors.data=model.meta.language==='python'?'全局区':model.meta.language==='javascript'?'全局环境':'静态区';
  routeSignature=undefined;
  pause();
  Object.assign(state,candidate,{selected:null,link,dirty:false,
    view:{x:0,y:0,z:1,auto:true},
    index:Math.min(Math.max(0,index),trace.steps.length-1)});
  const m=model.meta,language=m.language;
  if(!ide) {
    $('filename').textContent=(m.mainClass||'source')+(language==='java'?'.java':'');
    $('title').textContent=m.mainClass||'内存回放';
    $('runtime').textContent=[langName[language]||language,m.adapter||'Trace',truncationNotice(m)].filter(Boolean).join(' · ');
    document.title='MemViz · '+$('title').textContent;
    $('edit').hidden=!['java','python'].includes(language);
  }
  code.value=m.source||'';
  highlight();
  $('details').hidden=ide||matchMedia('(max-width:1180px)').matches;
  if(!ide && stacked.matches)foldCode(true);
  const ticks=numSteps()<=60?numSteps():0;
  $('ticks').innerHTML='<i></i>'.repeat(ticks);
  render();
}
function stepFromURL(){
  return Number(location.hash.match(/step=(\d+)/)?.[1]||0);
}
function showFailure(err) {
  clearTrace('未能载入追踪记录，可从源码栏菜单打开 trace.json。');
  message(err.message||String(err),true);
}
$('copy').onclick=()=>{copy(code.value);$('options').open=false};
$('share').onclick=()=>{
  const url=new URL(state.link,location.href);
  url.hash='step='+state.index;
  copy(url.href,['127.0.0.1','localhost'].includes(url.hostname)?
    '已复制本机链接。发给其他人时，请从源码栏菜单下载独立回放网页。':'已复制当前步骤的回放链接');
};
$('open').onclick=()=>{$('options').open=false;$('file').click()};
let fileRead=0;
$('file').onchange=async e=>{
  const file=e.target.files[0];
  if(!file)return;
  e.target.value='';
  const requestId=++fileRead,revision=state.revision;
  try{
    const text=await file.text();
    if(requestId!==fileRead||revision!==state.revision||state.running)return;
    const trace=JSON.parse(text);
    if(ide&&!['java','python'].includes(trace?.meta?.language))
      throw Error('请从只读回放页打开这种语言的追踪文件。');
    // Validate and build first. Invalid input and cancelled replacements must
    // leave the language, draft, playback, selection and share URL intact.
    const candidate=prepareTrace(trace);
    if(ide){
      if(state.dirty&&!confirm('打开追踪文件会替换你的代码，继续吗？'))return;
      state.revision++;
      state.example='';
      setLanguage(trace.meta.language);
      $('example').value='';
      $('filename').textContent=file.name;
    }
    applyTrace(candidate);
    if(ide)message(['已载入 '+file.name,numSteps()+' 步',truncationNotice(trace.meta)].filter(Boolean).join(' · '));
  }catch(err){if(requestId===fileRead)toast(err.message)}
};
$('save').onclick=()=>{
  if(!state.trace)return;
  const link=document.createElement('a');
  link.download='trace.json';
  link.href=URL.createObjectURL(new Blob([JSON.stringify(state.trace)],{type:'application/json'}));
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  $('options').open=false;
};
document.addEventListener('click',e=>{
  if(!$('options').contains(e.target))$('options').open=false;
});

async function viewer(){
  const embedded=$('trace-data').textContent.trim();
  if(embedded.startsWith('{')){
    const url=localFile?null:location.href;
    loadTrace(JSON.parse(embedded),stepFromURL(),url);
  }else{
    const r=await fetch('../out/trace.json');
    if(!r.ok)throw Error('找不到默认的 trace.json');
    loadTrace(await r.json(),stepFromURL());
  }
  $('edit').onclick=e=>{
    try{
      sessionStorage.setItem('memviz.draft',JSON.stringify({source:code.value,language:state.trace.meta.language}));
    }catch{e.preventDefault();toast('浏览器无法保存草稿，请复制源码。')}
  };
  window.addEventListener('hashchange',()=>seek(stepFromURL(),true));
}

function setLanguage(lang){
  state.language=lang;
  $('language').value=lang;
  $('example').innerHTML='<option value="">自定义代码</option>'+state.examples.filter(x=>x.language===lang)
    .map(x=>`<option value="${esc(x.id)}">${esc(x.name.split('·').pop().trim())}</option>`).join('');
}
function setSource(source){
  state.revision++;
  clearTrace('运行代码后，可以在这里查看连续的内存分配。');
  code.value=source;
  state.dirty=false;
  code.scrollTop=code.scrollLeft=0;
  highlight();
  $('filename').textContent=state.language==='java'?'Main.java':'main.py';
  message('准备就绪 · Ctrl + Enter 运行');
}
// Never execute editor contents on load. Only display recordings matching the exact source.
async function recordedExample(ex){
  const files={
    'java-reference':'trace.json','java-array':'trace-ArrayDemo.json',
    'java-traverse':'trace-TraverseDemo.json','java-recursion':'trace-RecursionDemo.json',
    'java-size':'trace-SizeDemo.json'
  };
  const revision=state.revision;
  const file=files[ex.id]||'trace-'+ex.id+'.json';
  try{
    const trace=await request('/out/'+file);
    if(revision!==state.revision || state.running || state.example!==ex.id || state.trace || state.dirty ||
       trace.meta.source.replace(/\r\n/g,'\n')!==code.value)return;
    // Start at a meaningful write for the preview. New runs always start at the beginning.
    const index=trace.steps.findIndex(s=>s.events?.some(ev=>
      (ev.type==='local'||ev.type==='field') && ev.from!=null && ev.from!=='null'));
    loadTrace(trace,Math.max(0,index));
    message('示例回放 · '+numSteps()+' 步 · 点击运行代码重新追踪');
  }catch{
    // Missing recordings do not prevent editing or executing the example.
  }
}
function chooseExample(id){
  const ex=state.examples.find(x=>x.id===id);
  const initial=state.language==='java'?'public class Main {\n    public static void main(String[] args) {\n        int value = 42;\n        System.out.println(value);\n    }\n}':'value = 42\nprint(value)\n';
  $('example').value=id;
  state.example=id;
  setSource(ex?.source??initial);
  if(ex)$('filename').textContent=ex.language==='java'?
    (ex.source.match(/public\s+class\s+(\w+)/)?.[1]||'Main')+'.java':id.slice(3)+'_demo.py';
  if(ex)recordedExample(ex);
}
async function request(url,options) {
  const r=await fetch(url,options);
  const data=await r.json().catch(()=>null);
  if(!data)throw Error('无法连接运行服务，请从 MemViz 服务器打开此页面。');
  if(!r.ok||data.ok===false)throw Error([data.stdout,data.error||data.stderr||'请求失败'].filter(Boolean).join('\n'));
  return data;
}
function busy(value){
  state.running=value;
  code.readOnly=value;
  for(const id of ['run','example','language','open'])$(id).disabled=value;
  $('run').innerHTML=value?'运行中…':icon('play',16)+'运行代码';
}
async function run(){
  if(state.running||$('run').disabled)return;
  if(!code.value.trim())return message('请输入代码。',true);
  const source=code.value;
  const revision=++state.revision;
  const requestedExample=state.example;
  state.example=null;
  busy(true);
  clearTrace('正在收集执行步骤…');
  message('正在运行 '+langName[state.language]+'…');
  try{
    const result=await request('/api/run',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({language:state.language,source})});
    if(revision!==state.revision)return;
    const {trace}=await request('/api/traces/'+result.id);
    if(revision!==state.revision)return;
    if(trace.meta.source.replace(/\r\n/g,'\n')!==source)throw Error('返回的源码与本次运行不一致');
    loadTrace(trace,0,result.shareUrl);
    $('share').title=result.expiresAt?'链接有效至 '+new Date(result.expiresAt).toLocaleString():'复制分享链接';
    state.example=$('example').value;
    state.dirty=!state.example;
    if(!state.example)$('filename').textContent=state.language==='java'?trace.meta.mainClass+'.java':'main.py';
    const outcome=truncationNotice(trace.meta)||'运行成功';
    message([outcome+' · '+numSteps()+' 步 · '+(result.durationMs/1000).toFixed(2)+' s',
      result.stdout,result.stderr].filter(Boolean).join('\n'));
    if(numSteps()>1)play();
  }catch(err){
    if(revision!==state.revision)return;
    clearTrace('本次运行没有生成可回放的记录，请检查控制台。');
    message(err.message,true);
    foldCode(false);
    markLine(Number(err.message.match(/(?:main\.py:|第\s*|line\s+)(\d+)/)?.[1]||0));
  }finally{
    if(revision===state.revision)state.example=requestedExample;
    busy(false);
  }
}
async function editor(){
  $('run').disabled=true;
  $('run').onclick=run;
  $('consoleToggle').onclick=()=>{
    $('output').hidden=!$('output').hidden;
    $('consoleToggle').setAttribute('aria-expanded',String(!$('output').hidden));
  };
  $('example').onchange=()=>{
    if(state.dirty&&!confirm('加载示例会替换你的代码，继续吗？')){$('example').value=state.example;return}
    chooseExample($('example').value);
  };
  $('language').onchange=()=>{
    if(state.dirty&&!confirm('切换语言会替换你的代码，继续吗？')){$('language').value=state.language;return}
    setLanguage($('language').value);
    chooseExample(state.language==='python'?'py-traverse':'java-reference');
  };
  code.readOnly=true;
  code.oninput=()=>{
    state.revision++;
    if(!state.dirty||state.trace)clearTrace('代码已修改，请重新运行。');
    state.dirty=true;
    state.example='';
    $('example').value='';
    highlight();
    message('代码已修改 · Ctrl + Enter 运行');
  };
  // Escape followed by Tab leaves the editor without inserting spaces.
  let releaseTab=false;
  code.setAttribute('aria-description','Tab 键缩进。先按 Escape，再按 Tab 键离开编辑器。');
  code.onkeydown=e=>{
    if(e.key==='Tab' && releaseTab){releaseTab=false;return}
    releaseTab=e.key==='Escape';
    if(releaseTab){toast('按 Tab 离开编辑器');return}
    if(e.key==='Enter'&&!e.ctrlKey&&!e.metaKey&&!e.isComposing&&!code.readOnly){
      const line=code.value.slice(0,code.selectionStart).split('\n').pop();
      const indent=line.match(/^\s*/)[0]+(/[:{]\s*$/.test(line)?'    ':'');
      e.preventDefault();
      code.setRangeText('\n'+indent,code.selectionStart,code.selectionEnd,'end');
      code.oninput();
    }
    if(e.key==='Tab'&&!e.shiftKey&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!code.readOnly){
      e.preventDefault();
      code.setRangeText('    ',code.selectionStart,code.selectionEnd,'end');
      code.oninput();
    }
  };
  let draft;
  try {
    draft=JSON.parse(sessionStorage.getItem('memviz.draft'));
    sessionStorage.removeItem('memviz.draft');
  } catch {}
  let available=false;
  try{
    if(!localFile){
      const [examples,health]=await Promise.all([request('/api/examples'),request('/api/health')]);
      state.examples=examples.examples;
      available=true;
      if(health.sandbox==='local')$('unitWarning').hidden=false;
    }
  }catch{}
  const lang=draft?.language==='java'?'java':'python';
  code.readOnly=false;
  setLanguage(lang);
  if(draft){setSource(draft.source);state.dirty=true}
  else chooseExample(available?'py-traverse':'');
  if(!available){
    $('empty').innerHTML='<div>当前页面未连接运行服务。<br>请在项目目录执行 <code>node server/server.mjs</code>，再访问 <a href="http://127.0.0.1:8787/ide.html">本机编辑器</a>，或<a href="'+homeURL+'#examples">浏览已录制示例</a>。</div>';
    message('静态预览 · 在线运行需要 Node 服务',true);
    return;
  }
  $('run').disabled=false;
}
clearTrace('正在加载…');
(ide?editor():viewer()).catch(showFailure);
