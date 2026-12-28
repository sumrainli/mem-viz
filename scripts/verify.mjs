import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { previews, checkPreview } from './previews.mjs';
import './test-memory.mjs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'out');

const expected = {
  'trace.json': { steps: 16, source: 'ReferenceDemo' },
  'trace-ArrayDemo.json': { steps: 17, source: 'ArrayDemo' },
  'trace-SizeDemo.json': { steps: 14, source: 'SizeDemo' },
  'trace-SizeDemo-nooops.json': { steps: 14, source: 'SizeDemo', compressedOops: false },
  'trace-RecursionDemo.json': { steps: 15, source: 'RecursionDemo' },
  'trace-TraverseDemo.json': { steps: 16, source: 'TraverseDemo' },
  'trace-py-traverse.json': { steps: 19, source: 'traverse_demo.py', language: 'python', adapter: 'python-settrace', objectHeaderBytes: 16, referenceBytes: 8 },
  'trace-py-recursion.json': { steps: 19, source: 'recursion_demo.py', language: 'python', adapter: 'python-settrace', objectHeaderBytes: 16, referenceBytes: 8 },
  'trace-py-reference.json': { steps: 18, source: 'reference_demo.py', language: 'python', adapter: 'python-settrace', objectHeaderBytes: 16, referenceBytes: 8 },
  'trace-py-closure.json': { steps: 26, source: 'closure_demo.py', language: 'python', adapter: 'python-settrace', objectHeaderBytes: 16, referenceBytes: 8 },
  'trace-py-class.json': { steps: 24, source: 'class_demo.py', language: 'python', adapter: 'python-settrace', objectHeaderBytes: 16, referenceBytes: 8 },
  'trace-c-traverse.json': { stepsMin: 15, stepsMax: 30, source: 'traverse_demo.c', language: 'c', adapter: 'c-lldb', objectHeaderBytes: 16, referenceBytes: 8, staticTag: 'DATA' },
  'trace-c-reference.json': { stepsMin: 8, stepsMax: 20, source: 'reference_demo.c', language: 'c', adapter: 'c-lldb', objectHeaderBytes: 16, referenceBytes: 8, staticTag: 'DATA' },
  'trace-js-traverse.json': { stepsMin: 16, stepsMax: 34, source: 'traverse_demo.js', language: 'javascript', adapter: 'js-inspector', objectHeaderBytes: 16, referenceBytes: 8, staticTag: 'GLOBAL' },
  'trace-js-reference.json': { stepsMin: 9, stepsMax: 22, source: 'reference_demo.js', language: 'javascript', adapter: 'js-inspector', objectHeaderBytes: 16, referenceBytes: 8, staticTag: 'GLOBAL' },
};

function fail(msg) {
  console.error('FAIL:', msg);
  process.exit(1);
}

for (const [file, exp] of Object.entries(expected)) {
  const trace = JSON.parse(fs.readFileSync(path.join(out, file), 'utf8'));
  const minSteps = exp.stepsMin !== undefined ? exp.stepsMin : exp.steps;
  const maxSteps = exp.stepsMax !== undefined ? exp.stepsMax : exp.steps;
  if (trace.meta.stepCount !== trace.steps.length
      || trace.steps.length < minSteps || trace.steps.length > maxSteps) {
    fail(`${file}: expected ${minSteps === maxSteps ? minSteps : minSteps + '-' + maxSteps} steps, got meta=${trace.meta.stepCount} steps=${trace.steps.length}`);
  }
  if (!trace.steps.length || !(trace.steps[0].events || []).some((e) => e.type === 'start')) {
    fail(`${file}: missing start event / empty steps`);
  }
  if (trace.meta.mainClass !== exp.source) fail(`${file}: mainClass=${trace.meta.mainClass}`);
  if (trace.meta.truncated) fail(`${file}: unexpectedly truncated`);
  if (exp.language !== undefined && trace.meta.language !== exp.language) fail(`${file}: language=${trace.meta.language}`);
  if (exp.adapter !== undefined && trace.meta.adapter !== exp.adapter) fail(`${file}: adapter=${trace.meta.adapter}`);
  const cfg = trace.meta.config;
  if (cfg.cellUnit !== '页') fail(`${file}: cellUnit=${cfg.cellUnit}`);
  const pageBytes = Number(cfg.pageBytes);
  if (!(pageBytes >= 4096) || cfg.cellBytes !== pageBytes) fail(`${file}: cellBytes=${cfg.cellBytes} pageBytes=${cfg.pageBytes}`);
  const regs = trace.meta.regions;
  if (!Array.isArray(regs) || !regs.length) fail(`${file}: meta.regions missing/empty`);
  const VALID_KINDS = new Set(['frames', 'objects', 'bindings']);
  regs.forEach((r, i) => {
    if (!r.slot) fail(`${file}: region[${i}] missing slot`);
    if (!VALID_KINDS.has(r.kind)) fail(`${file}: region[${i}] invalid kind=${r.kind}`);
    if (!r.tag || !r.name) fail(`${file}: region[${i}] missing tag/name`);
    if (!(r.cols >= 1)) fail(`${file}: region[${i}] invalid cols`);
    if (r.baseCells !== undefined) fail(`${file}: region[${i}] fixed baseCells must not be declared (capacity is dynamic)`);
    if (r.color !== undefined && !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(r.color)) fail(`${file}: region[${i}] invalid color=${r.color}`);
  });
  if (!regs.some((r) => r.kind === 'frames')) fail(`${file}: no frames region`);
  if (!regs.some((r) => r.kind === 'objects')) fail(`${file}: no objects region`);
  const mem = trace.meta.memory;
  if (!mem || !(Number(mem.maxBytes) > 0)) fail(`${file}: meta.memory.maxBytes missing/invalid`);
  if (!mem.source) fail(`${file}: meta.memory.source missing`);
  if (exp.staticTag !== undefined) {
    const st = regs.find((r) => r.kind === 'bindings');
    if (!st || st.tag !== exp.staticTag) fail(`${file}: bindings region tag=${st ? st.tag : 'missing'}`);
  }
  if (exp.compressedOops !== undefined && cfg.compressedOops !== exp.compressedOops) {
    fail(`${file}: compressedOops=${cfg.compressedOops}`);
  }
  if (trace.meta.language === 'java') {
    const word = Number(cfg.arch) / 8;
    assert([4,8].includes(word),file+' invalid word size');
    assert.equal(typeof cfg.compressedOops,'boolean',file);
    assert.equal(typeof cfg.compressedClassPointers,'boolean',file);
    const klass = cfg.compressedClassPointers ? 4 : word;
    assert.equal(cfg.klassBytes, klass,file);
    assert.equal(cfg.referenceBytes, cfg.compressedOops ? 4 : word,file);
    assert.equal(cfg.objectHeaderBytes, word + klass,file);
    assert.equal(cfg.arrayHeaderBytes, word + klass + 4,file);
  }
  if (exp.objectHeaderBytes !== undefined && cfg.objectHeaderBytes !== exp.objectHeaderBytes) {
    fail(`${file}: objectHeaderBytes=${cfg.objectHeaderBytes}`);
  }
  if (exp.referenceBytes !== undefined && cfg.referenceBytes !== exp.referenceBytes) {
    fail(`${file}: referenceBytes=${cfg.referenceBytes}`);
  }

  const previewPath = path.join(out, previews[file]);
  const html = fs.readFileSync(previewPath, 'utf8');
  checkPreview(previews[file], trace, html);
  if (html.includes('>/*__TRACE_DATA__*/<')) fail(`${previews[file]}: trace placeholder not replaced`);
  const m = html.match(/<script id="trace-data"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) fail(`${previews[file]}: embedded trace-data script missing`);
  const embedded = JSON.parse(m[1]);
  assert.deepEqual(embedded,trace,previews[file]+' differs from trace');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]);
  try {
    for (const script of scripts) new vm.Script(script);
  } catch (e) {
    fail(`${previews[file]}: inline script syntax error: ${e.message}`);
  }
}

// Sanity-check the viewer template itself too (before trace embedding).
const template = fs.readFileSync(path.join(root, 'viewer', 'index.html'), 'utf8');
for (const [, file] of template.matchAll(/<script src="\.\.\/web\/(\w+\.js)">/g)) {
  new vm.Script(fs.readFileSync(path.join(root, 'web', file), 'utf8'));
}
// The viewer must stay region-agnostic: no fixed zone classes / fixed stack-heap-static DOM ids.
for (const banned of ['.zone.stack', '.zone.heap', '.zone.static', '.r-stack', '.r-heap', '.r-static', "id=\"frames\"", "id=\"objs\"", "id=\"statics\""]) {
  if (template.includes(banned)) fail(`viewer template still hardcodes ${banned}`);
}

console.log(`OK: ${Object.keys(expected).length} traces and ${Object.keys(previews).length} previews verified`);
