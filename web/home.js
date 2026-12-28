'use strict';
const repo='https://github.com/sumrainli/mem-viz';
$('bar').innerHTML=brand+`<nav class="nav">
  <a class="accent" href="${homeURL}">首页</a><a href="#examples">示例库</a>
  <a href="${ideURL}">在线编程</a><a href="${repo}#readme">文档</a>
</nav><div class="row">${themes}<a class="github" href="${repo}">${icon('code',21)}GitHub ${icon('ext',16)}</a></div>`;
$('actions').innerHTML=`<a class="btn primary" href="${ideURL}">在线写代码 ${icon('arrow',20)}</a>
<a class="btn" href="#examples">${icon('book')}浏览示例</a>`;

// The homepage demonstrates indexing only. Each card opens a complete recorded trace.
const items=[
  ['Python','py-traverse','列表遍历','跟着索引 i，找到列表中的最大值。',19,0],
  ['Java','recursion','递归调用','观察 fact(4) 如何逐层入栈和返回。',15,1],
  ['Java','','对象与引用','看两个变量如何指向同一个对象。',16,2],
  ['Python','py-closure','闭包与状态','比较两个计数器各自保存的值。',26,3],
  ['C','c-traverse','动态数组','跟踪 malloc 分配的数组及元素访问。',17,0],
  ['JavaScript','js-reference','对象与集合','追踪对象别名、Set 成员与模块变量。',13,2],
  ['Python','py-reference','对象别名','观察属性赋值和解除引用的过程。',18,2],
  ['Java','array','数组传参','逐个写入元素，再将数组传入方法。',17,0],
  ['Python','py-class','类与容器','查看类属性、字典和集合的变化。',24,3],
  ['Java','traverse','数组遍历','在循环中追踪最大值与累加结果。',16,0],
  ['C','c-reference','结构体与指针','追踪两个指针共享的结构体。',12,2],
  ['JavaScript','js-traverse','数组与作用域','比较函数变量与模块变量的生命周期。',23,0],
  ['Python','py-recursion','递归阶乘','跟随递归调用逐层展开栈帧。',19,1],
  ['Java','size','压缩引用','查看压缩引用和对象头的字节布局。',14,3],
  ['Java','size-nooops','关闭压缩引用','对比相同源码在另一种 JVM 配置下的布局。',14,3]
];
const filters=['全部','Python','Java','C','JavaScript'];
const tags=['all','python','java','c','js'];
const colors=['','#2259ed','#f36c2e','#098876','#c98613'];
let expanded=false;
$('filters').innerHTML=filters.map((f,i)=>`<button data-lang="${i}" aria-controls="cards">${f}</button>`).join('');
function show() {
  const lang=Math.max(0,tags.indexOf(location.hash.split('lang=')[1]));
  const list=items.filter(([name])=>!lang||name===filters[lang]);
  $('count').textContent=list.length+' 个示例';
  for(const button of $('filters').children)
    button.setAttribute('aria-pressed',Number(button.dataset.lang)===lang);
  $('cards').innerHTML=list.slice(0,expanded||lang?list.length:4).map(([name,slug,title,desc,steps,artId])=>`
    <a class="card" href="${previewBase}preview${slug?'-'+slug:''}.html">
      <div class="bar">${illustrations[artId]}${icon('ext',21)}</div>
      <strong>${title}</strong><p>${desc}</p>
      <small><i style="background:${colors[filters.indexOf(name)]}"></i>${name}　/　${steps} 步</small>
    </a>`).join('');
  $('more').hidden=!!lang;
  $('more').setAttribute('aria-expanded',String(expanded));
  $('more').innerHTML=(expanded?'收起示例':'查看全部 '+items.length+' 个示例')+icon('down');
}
$('filters').onclick=e=>{
  const b=e.target.closest('button');
  if(!b)return;
  expanded=false;
  history.replaceState(null,'','#lang='+tags[b.dataset.lang]);
  show();
};
$('more').onclick=()=>{expanded=!expanded;show();if(!expanded)$('examples').scrollIntoView()};
window.addEventListener('hashchange',show);
show();

const data=[12,7,30,18];
let at=2, timer=null;
$('transport').innerHTML=`<div class="row keys">
 <button id="prev" class="icon" aria-label="上一个元素">${icon('prev')}</button>
 <button id="play" class="icon primary" aria-label="播放列表遍历">${icon('play')}</button>
 <button id="next" class="icon" aria-label="下一个元素">${icon('next')}</button></div>
 <b id="reading"></b><div id="bars"></div><span id="counter"></span>`;
$('bars').replaceChildren(...data.map(()=>document.createElement('i')));
function paint(){
  for(const chip of $('art').querySelectorAll('[data-chip]'))
    chip.classList.toggle('current',Number(chip.dataset.chip)===at);
  const cursor=$('art').querySelector('.cursor');
  if(cursor){
    cursor.setAttribute('transform',`translate(${165+111*at} ${154-50*at})`);
    cursor.querySelector('text').textContent='i = '+at;
  }
  $('reading').textContent='data['+at+'] = '+data[at];
  Array.from($('bars').children).forEach((bar,i)=>bar.className=i===at?'here':i<at?'past':'');
  $('counter').textContent=(at+1)+' / '+data.length;
}
function advance(n){at=(at+n+data.length)%data.length;paint()}
function pause(){
  clearInterval(timer);
  timer=null;
  $('play').innerHTML=icon('play');
  $('play').setAttribute('aria-label','播放列表遍历');
}
$('prev').onclick=()=>{pause();advance(-1)};
$('next').onclick=()=>{pause();advance(1)};
$('play').onclick=()=>{
  if(timer)return pause();
  timer=setInterval(()=>advance(1),1100);
  $('play').innerHTML=icon('pause');
  $('play').setAttribute('aria-label','暂停列表遍历');
};
document.addEventListener('visibilitychange',()=>{if(document.hidden&&timer)pause()});
mountTheme(theme=>{
  $('art').innerHTML=art[theme];
  paint();
});
