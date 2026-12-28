import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const dir=mkdtempSync(join(tmpdir(),'memviz-js-'));
try {
  const source=join(dir,'sample.js'), out=join(dir,'trace.json');
  writeFileSync(source,[
    'let calls = 0;',
    'const list = [42];',
    'Object.defineProperty(list, 1, {get(){ calls++; return 7; }});',
    'const obj = { get constructor(){ calls++; return null; } };',
    'const value = list[0];',
    'console.log(calls, value);'
  ].join('\n'));
  const adapter=fileURLToPath(new URL('../adapters/js/memviz_js_adapter.mjs',import.meta.url));
  const stdout=execFileSync(process.execPath,[adapter,'--source',source,'--out',out],{encoding:'utf8',timeout:25000});
  assert.equal(stdout.trim(),'0 42');
  const trace=JSON.parse(readFileSync(out,'utf8'));
  assert(!trace.meta.truncated);
  const list=trace.steps.flatMap(s=>s.heap).find(o=>o.elements?.[1]?.type==='accessor');
  assert.equal(list.elements[0].value,'42');
  console.log('OK: JS Inspector preserves array values without calling getters');

  writeFileSync(source,[
    'let calls=0;',
    'const key={toString(){calls++;return "k";}};',
    'class CustomMap extends Map { [Symbol.iterator](){ calls++; return super[Symbol.iterator](); } }',
    'const m=new CustomMap([[key,1],["k",2],[1,3],["1",4],[{},5]]);',
    'm.set(key,6);',
    'console.log(calls);',
  ].join('\n'));
  const native=execFileSync(process.execPath,[source],{encoding:'utf8'});
  const traced=execFileSync(process.execPath,[adapter,'--source',source,'--out',out],{encoding:'utf8',timeout:25000});
  assert.equal(traced,native);
  const maps=JSON.parse(readFileSync(out,'utf8')).steps.flatMap(s=>s.heap).filter(o=>o.type==='Map');
  assert(maps.length>=2);
  assert.equal(new Set(maps[0].fields.map(f=>f.name)).size,5);
  assert.equal(maps[0].fields[0].name,maps.at(-1).fields[0].name);
  assert.equal(maps.at(-1).fields[0].value.value,'6');
  console.log('OK: Map keys stay distinct and stable without user coercion or iteration');

  if (process.getBuiltinModule) {
    writeFileSync(source,[
      'let reads = 0;',
      'const p = new Proxy({}, {',
      '  getPrototypeOf(t){ reads++; return Reflect.getPrototypeOf(t); },',
      '  ownKeys(t){ reads++; return Reflect.ownKeys(t); },',
      '  getOwnPropertyDescriptor(t,k){ reads++; return Reflect.getOwnPropertyDescriptor(t,k); }',
      '});',
      'const alias = p;',
      'const map = new Map([[p, 1]]);',
      'const box = Object.create(p);',
      'console.log(reads);'
    ].join('\n'));
    const plain=execFileSync(process.execPath,[source],{encoding:'utf8'});
    const observed=execFileSync(process.execPath,[adapter,'--source',source,'--out',out],{encoding:'utf8',timeout:25000});
    assert.equal(observed,plain);
    const last=JSON.parse(readFileSync(out,'utf8')).steps.at(-1);
    assert.equal(last.statics.p.type,'Proxy');
    assert.equal(last.statics.p.id,last.statics.alias.id);
    console.log('OK: opaque Proxy aliases do not trigger user reflection traps');
  }

  writeFileSync(source,[
    'const a=Array.from({length:100},Object);',
    'const b=Array.from({length:98},Object);',
    'const alias=a;',
    'b.push(b);',
    'const extra="one more";',
    'b.push({});',
    'console.log(alias.length+b.length);',
  ].join('\n'));
  const printed=execFileSync(process.execPath,[adapter,'--source',source,'--out',out],{encoding:'utf8',timeout:25000});
  assert.equal(printed.trim(),'200');
  const budget=JSON.parse(readFileSync(out,'utf8'));
  assert.equal(budget.meta.truncationReason,'max-objects');
  assert.equal(budget.meta.truncated,true);
  const exact=budget.steps.find(s=>s.line===5);
  assert.equal(exact.heap.length,200);
  assert(!exact.objectsOmitted);
  assert.equal(exact.statics.alias.id,exact.statics.a.id);
  assert.equal(exact.heap.find(o=>o.id===exact.statics.b.id).elements.at(-1).id,exact.statics.b.id);
  assert.equal(budget.steps.at(-1).statics.extra.type,'omitted');
  for (const s of budget.steps) {
    const ids=new Set(s.heap.map(o=>o.id));
    assert.equal(ids.size,s.heap.length);
    assert(ids.size<=200);
    for (const v of [...Object.values(s.statics), ...s.heap.flatMap(o=>o.elements||[])]) {
      if (v.kind==='ref') assert(ids.has(v.id),'unresolved JS ref '+v.id);
    }
    if (s.objectsOmitted) assert(!s.events.some(e=>e.type==='gc'));
  }
  console.log('OK: Inspector shares one object budget across roots, strings, cycles and aliases');
} finally {
  rmSync(dir,{recursive:true,force:true});
}
