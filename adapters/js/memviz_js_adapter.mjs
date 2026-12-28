#!/usr/bin/env node
// MemViz JavaScript adapter (basic) — Node.js Inspector line stepping.
//
//   node adapters/js/memviz_js_adapter.mjs --source samples/js/traverse_demo.js \
//       --out out/trace-js-traverse.json [--max-steps 400] [--timeout 12] [--verbose]
//
// Spawns `node --inspect-brk` on the source file, attaches over the Chrome
// DevTools Protocol (WebSocket), steps line-by-line (skipping internal frames)
// and builds the language-neutral trace JSON. Values are read through the
// debugger scope chain; strings / objects / arrays / Set / Map / functions are
// encoded by an in-page helper with stable logical IDs (WeakMap + Map).
//
// Basic limits: single CommonJS-style script, main thread, line-level stepping;
// functions are shown as heap objects (closure environments are engine-internal
// and not inspectable through the standard inspector protocol); Map object keys
// use logical IDs; getter properties are skipped; module-scope values become the
// GLOBAL region (statics), values inside functions are locals.

import { spawn, execFileSync } from 'node:child_process';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import net from 'node:net';
import v8 from 'node:v8';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const args = { source: '', out: '', maxSteps: 400, timeout: 12, verbose: false };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--source') args.source = process.argv[++i];
  else if (a === '--out') args.out = process.argv[++i];
  else if (a === '--max-steps') args.maxSteps = Math.max(1, Number(process.argv[++i]) || 400);
  else if (a === '--timeout') args.timeout = Math.max(1, Number(process.argv[++i]) || 12);
  else if (a === '--verbose') args.verbose = true;
  else if (a === '--help' || a === '-h') {
    console.log('usage: node memviz_js_adapter.mjs --source file.js --out trace.json [--max-steps 400] [--timeout 12]');
    process.exit(0);
  }
}
if (!args.source || !args.out) {
  console.error('usage: node memviz_js_adapter.mjs --source file.js --out trace.json');
  process.exit(2);
}

const sourcePath = path.resolve(args.source);
const outPath = path.resolve(args.out);
let source;
try { source = await readFile(sourcePath, 'utf8'); }
catch (e) { console.error('source not found: ' + sourcePath); process.exit(2); }
const moduleName = path.basename(sourcePath);
const fileUrl = pathToFileURL(sourcePath).href;

// ---------------------------------------------------------------- in-page encoder

const HELPER_SOURCE = `(function () {
  if (globalThis.__memviz && globalThis.__memviz.encode) return globalThis.__memviz;
  var objIds = new WeakMap();
  var strIds = new Map();
  var nativeTypes = globalThis.process.getBuiltinModule?.('node:util')?.types;
  function isProxy(v) { return nativeTypes && nativeTypes.isProxy(v); }
  var nextId = 1;
  function alloc() { return String(nextId++); }
  function getId(o) { var id = objIds.get(o); if (!id) { id = alloc(); objIds.set(o, id); } return id; }
  function getStrId(s) { var id = strIds.get(s); if (!id) { id = alloc(); strIds.set(s, id); } return id; }
  function keyLabel(k) {
    // Never coerce an object key: toString/valueOf can run arbitrary user code.
    var t = typeof k;
    if (t === 'string') return k.startsWith('[') ? '[' + k : k;
    if (k === null) return '[null]';
    if (t === 'object' || t === 'function') return '[' + t + '#' + getId(k) + ']';
    if (t === 'symbol') return '[symbol#' + getStrId(k) + ']';
    return '[' + t + ':' + String(k) + ']';
  }
  function ownString(v, k, fallback) {
    if (!v || isProxy(v)) return fallback;
    var d = Object.getOwnPropertyDescriptor(v, k);
    return d && typeof d.value === 'string' ? d.value : fallback;
  }
  // All locals and globals at the same pause share one budget. The records
  // contain only encoded data, never strong references to the observed objects.
  var MAX = 200, currentPause, records, order;
  function encodeRoot(root, pause) {
    if (pause !== currentPause) {
      currentPause = pause;
      records = Object.create(null);
      order = [];
    }
    var start = order.length, omitted = false;
    function omit() {
      omitted = true;
      return { kind: 'primitive', type: 'omitted', value: '…' };
    }
    function ref(type, id, display) {
      var r = { kind: 'ref', type: type, id: id };
      if (display !== undefined) r.display = display;
      return r;
    }
    function enc(v) {
      if (v === null) return { kind: 'null' };
      var t = typeof v;
      if (t === 'undefined') return { kind: 'primitive', type: 'undefined', value: 'undefined' };
      if (t === 'boolean') return { kind: 'primitive', type: 'boolean', value: v ? 'true' : 'false' };
      if (t === 'number') {
        if (Number.isInteger(v)) return { kind: 'primitive', type: 'int', value: String(v) };
        return { kind: 'primitive', type: 'float', value: Number.isFinite(v) ? String(v) : String(v) };
      }
      if (t === 'bigint') return { kind: 'primitive', type: 'bigint', value: String(v) };
      if (t === 'symbol') return { kind: 'primitive', type: 'symbol', value: String(v) };
      if (t === 'string') {
        var sid = getStrId(v);
        if (!records[sid]) {
          if (order.length >= MAX) return omit();
          records[sid] = { id: sid, type: 'string', kind: 'string', display: JSON.stringify(v) };
          order.push(sid);
        }
        return ref('string', sid, JSON.stringify(v));
      }
      // Reflection on a Proxy (including instanceof) can execute its traps.
      // Retain identity for aliases, without inspecting its target or handler.
      if (isProxy(v)) {
        var pid = getId(v);
        if (!records[pid]) {
          if (order.length >= MAX) return omit();
          records[pid] = { id: pid, type: 'Proxy', kind: 'object', fields: [] };
          order.push(pid);
        }
        return ref('Proxy', pid);
      }
      if (t === 'function') {
        var fid = getId(v);
        var fname = ownString(v, 'name', 'anonymous') || 'anonymous';
        if (records[fid]) return ref('function', fid, fname + '()');
        if (order.length >= MAX) return omit();
        records[fid] = { id: fid, type: 'function ' + fname, kind: 'object', fields: [] };
        order.push(fid);
        try {
          Object.keys(v).slice(0, 20).forEach(function (k) {
            var d = Object.getOwnPropertyDescriptor(v, k);
            if (d && 'value' in d) records[fid].fields.push({ name: k, value: enc(d.value) });
          });
        } catch (e) {}
        return ref('function', fid, fname + '()');
      }
      if (t === 'object') {
        var oid = getId(v);
        if (records[oid]) return ref(records[oid].kind === 'array' ? 'Array' : records[oid].type, oid);
        if (order.length >= MAX) return omit();
        if (Array.isArray(v)) {
          var arr = { id: oid, type: 'Array', kind: 'array', length: v.length, elements: [] };
          records[oid] = arr; order.push(oid);
          var n = Math.min(v.length, 100);
          for (var i = 0; i < n; i++) {
            // Reading v[i] can run a getter, even a prototype getter in a hole.
            var item = Object.getOwnPropertyDescriptor(v, i);
            if (!item) arr.elements.push({ kind: 'primitive', type: 'hole', value: '<empty>' });
            else if ('value' in item) arr.elements.push(enc(item.value));
            else arr.elements.push({ kind: 'primitive', type: 'accessor', value: '<accessor>' });
          }
          return ref('Array', oid);
        }
        if (nativeTypes ? nativeTypes.isSet(v) : v instanceof Set) {
          var size = Object.getOwnPropertyDescriptor(Set.prototype, 'size').get.call(v);
          var sr = { id: oid, type: 'Set', kind: 'set', length: size, elements: [] };
          records[oid] = sr; order.push(oid);
          var si = 0;
          for (var se of Set.prototype.values.call(v)) {
            if (si++ >= 100) break;
            sr.elements.push(enc(se));
          }
          return ref('Set', oid);
        }
        if (nativeTypes ? nativeTypes.isMap(v) : v instanceof Map) {
          var mr = { id: oid, type: 'Map', kind: 'object', fields: [] };
          records[oid] = mr; order.push(oid);
          var mi = 0;
          for (var entry of Map.prototype.entries.call(v)) {
            if (mi++ >= 40) break;
            mr.fields.push({ name: keyLabel(entry[0]), value: enc(entry[1]) });
          }
          return ref('Map', oid);
        }
        if (nativeTypes ? nativeTypes.isDate(v) : v instanceof Date) {
          records[oid] = { id: oid, type: 'Date', kind: 'object', fields: [] };
          order.push(oid);
          return ref('Date', oid, isNaN(Date.prototype.getTime.call(v)) ? 'Invalid Date' : Date.prototype.toISOString.call(v));
        }
        if (nativeTypes ? nativeTypes.isRegExp(v) : v instanceof RegExp) {
          records[oid] = { id: oid, type: 'RegExp', kind: 'object', fields: [] };
          order.push(oid);
          var source = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source').get.call(v);
          var flags = '';
          for (var pair of [['hasIndices','d'],['global','g'],['ignoreCase','i'],['multiline','m'],
                            ['dotAll','s'],['unicode','u'],['unicodeSets','v'],['sticky','y']]) {
            var prop = Object.getOwnPropertyDescriptor(RegExp.prototype, pair[0]);
            if (prop && prop.get.call(v)) flags += pair[1];
          }
          return ref('RegExp', oid, '/' + source + '/' + flags);
        }
        if (nativeTypes ? nativeTypes.isNativeError(v) : v instanceof Error) {
          var en = ownString(v, 'name', ownString(Object.getPrototypeOf(v), 'name', 'Error'));
          var er = { id: oid, type: en, kind: 'object', fields: [] };
          records[oid] = er; order.push(oid);
          er.fields.push({ name: 'message', value: enc(ownString(v, 'message', '')) });
          return ref(en, oid);
        }
        var typeName = 'Object';
        try {
          var proto = Object.getPrototypeOf(v);
          var ctor = proto && !isProxy(proto) && Object.getOwnPropertyDescriptor(proto, 'constructor');
          if (ctor && typeof ctor.value === 'function') typeName = ownString(ctor.value, 'name', typeName);
        } catch (e) {}
        var obj = { id: oid, type: typeName, kind: 'object', fields: [] };
        records[oid] = obj; order.push(oid);
        var keys = [];
        try { keys = Object.keys(v); } catch (e) {}
        for (var ki = 0; ki < keys.length && ki < 40; ki++) {
          var key = keys[ki];
          var desc;
          try { desc = Object.getOwnPropertyDescriptor(v, key); } catch (e) { continue; }
          if (!desc || !('value' in desc)) continue;
          obj.fields.push({ name: key, value: enc(desc.value) });
        }
        return ref(typeName, oid);
      }
      return { kind: 'primitive', type: t, value: String(v) };
    }
    try {
      var value = enc(root);
      return { value: value, omitted: omitted, heap: order.slice(start).map(function (id) { return records[id]; }) };
    } catch (err) {
      // A skipped root must not leave behind ids which were never sent to CDP.
      while (order.length > start) delete records[order.pop()];
      throw err;
    }
  }
  globalThis.__memviz = { encode: encodeRoot };
  return globalThis.__memviz;
})()`;

// ---------------------------------------------------------------- CDP plumbing

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
});

let child, ws, childExited = false, exitInfo = null;
let stderrText = '';
let timedOut = false;
let fatalError = null;
const debugLines = /^(Debugger listening|For help, see:|Debugger attached|Debugger ending|Waiting for the debugger)/;

const port = await freePort();
try {
  child = spawn(process.execPath, ['--inspect-brk=127.0.0.1:' + port, sourcePath], {
    cwd: path.dirname(sourcePath), stdio: ['ignore', 'pipe', 'pipe'],
  });
} catch (e) {
  console.error('failed to start node: ' + e.message);
  process.exit(1);
}
child.stdout.on('data', (d) => process.stdout.write(d));
child.stderr.on('data', (d) => {
  const text = d.toString();
  for (const line of text.split('\n')) {
    if (line.trim() && !debugLines.test(line.trim())) stderrText += line + '\n';
  }
});
child.on('close', (code, signal) => { childExited = true; exitInfo = { code, signal }; });

const hardTimer = setTimeout(() => {
  timedOut = true;
  try { child.kill('SIGKILL'); } catch {}
}, Math.max(2000, args.timeout * 1000));

let target = null;
for (let i = 0; i < 120 && !target && !childExited; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    target = list.find((t) => t.webSocketDebuggerUrl && (t.type === 'node' || t.type === 'page')) || list[0];
  } catch {}
  if (!target) await sleep(50);
}
if (!target) {
  clearTimeout(hardTimer);
  const msg = stderrText.trim() || '无法连接到 Node inspector（脚本可能编译失败）';
  console.error(msg);
  process.exit(1);
}

ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', () => reject(new Error('inspector websocket error')), { once: true });
});

let seq = 0;
const pending = new Map();
const pausedQueue = [];
let pausedWaiter = null;
const scriptIds = new Set();
let scriptUrlById = new Map();

ws.addEventListener('close', () => {
  for (const {reject} of pending.values()) reject(new Error('Inspector disconnected'));
  pending.clear();
  pausedWaiter?.(null);
});

function send(method, params = {}) {
  if (ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Inspector disconnected'));
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

ws.addEventListener('message', (ev) => {
  let m;
  try { m = JSON.parse(ev.data); } catch { return; }
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message || JSON.stringify(m.error)));
    else p.resolve(m.result || {});
    return;
  }
  if (m.method === 'Debugger.scriptParsed') {
    const u = (m.params && m.params.url) || '';
    if (u && (u === fileUrl || u.endsWith('/' + moduleName) || u.endsWith(moduleName))) {
      scriptIds.add(m.params.scriptId);
      scriptUrlById.set(m.params.scriptId, u);
    }
  } else if (m.method === 'Debugger.paused') {
    if (pausedWaiter) { const w = pausedWaiter; pausedWaiter = null; w(m.params); }
    else pausedQueue.push(m.params);
  } else if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params && m.params.exceptionDetails;
    if (d) {
      const desc = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'JS exception';
      if (!fatalError) fatalError = String(desc).split('\n')[0];
    }
  }
});

function waitPaused(timeoutMs = 4000) {
  if (pausedQueue.length) return Promise.resolve(pausedQueue.shift());
  if (ws.readyState !== WebSocket.OPEN) return Promise.resolve(null);
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); if (pausedWaiter === wrapped) pausedWaiter = null; resolve(v); } };
    const wrapped = (p) => finish(p);
    pausedWaiter = wrapped;
    const timer = setTimeout(() => finish(null), timeoutMs);
  });
}

let boxObjectId = null;
async function callOnBox(fnDecl, argsList) {
  const r = await send('Runtime.callFunctionOn', {
    objectId: boxObjectId,
    functionDeclaration: fnDecl,
    arguments: argsList,
    returnByValue: true,
    silent: true,
  });
  if (r.exceptionDetails) throw new Error('encode helper failed: ' + (r.exceptionDetails.text || ''));
  return r.result && r.result.value;
}

async function injectHelper() {
  const ev = await send('Runtime.evaluate', { expression: HELPER_SOURCE + ';globalThis.__memvizBox = {};', returnByValue: false });
  if (ev.exceptionDetails) throw new Error('无法注入 JS 堆编码器：' + (ev.exceptionDetails.text || ''));
  boxObjectId = ev.result && ev.result.objectId;
}

async function encodeRemote(remote, ctx) {
  if (!remote) return { kind: 'null' };
  if (remote.type === 'undefined') return { kind: 'primitive', type: 'undefined', value: 'undefined' };
  if (remote.subtype === 'null') return { kind: 'null' };
  if (remote.type === 'boolean') return { kind: 'primitive', type: 'boolean', value: remote.value ? 'true' : 'false' };
  if (remote.type === 'number') {
    const isInt = typeof remote.value === 'number' && Number.isInteger(remote.value);
    return { kind: 'primitive', type: isInt ? 'int' : 'float', value: remote.value !== undefined ? String(remote.value) : (remote.description || 'NaN') };
  }
  if (remote.type === 'bigint') {
    const val = (remote.unserializableValue || remote.description || '0').replace(/n$/, '');
    return { kind: 'primitive', type: 'bigint', value: val };
  }
  if (remote.type !== 'string' && !remote.objectId) {
    return { kind: 'primitive', type: remote.type || 'unknown', value: remote.description || '' };
  }
  const arg = remote.type === 'string' ? {value:remote.value} : {objectId:remote.objectId};
  const enc = await callOnBox('function(v,pause){ return globalThis.__memviz.encode(v,pause); }',
    [arg, {value:ctx.pause}]);
  if (!enc) return { kind: 'null' };
  if (enc.omitted) ctx.objectsOmitted = true;
  for (const rec of enc.heap) ctx.heap.push(rec);
  return enc.value;
}

async function scopeVariables(scopeObjectId) {
  const res = await send('Runtime.getProperties', { objectId: scopeObjectId, ownProperties: true });
  return res.result || [];
}

const SKIP_LOCAL_NAMES = new Set(['this', 'arguments', 'exports', 'require', 'module', '__filename', '__dirname']);
const MODULE_SKIP = new Set(['exports', 'require', 'module', '__filename', '__dirname', 'arguments', 'this']);

let pauseId = 0;
async function snapshot(paused) {
  const userFrames = paused.callFrames.filter((f) => scriptIds.has(f.location.scriptId));
  if (!userFrames.length) return null;
  const ctx = {pause:++pauseId, heap:[], objectsOmitted:false};
  const frames = [];
  const statics = {};

  // The bottom-most user frame is the CommonJS module wrapper. Its bindings are the
  // module/GLOBAL scope; collect their names first so function frames do not repeat them
  // through the [[Scopes]] closure chain.
  const moduleBindings = new Set();
  const moduleFrame = userFrames[userFrames.length - 1];
  const moduleScopes = [];
  for (const sc of moduleFrame.scopeChain || []) {
    if (!['local', 'module', 'script'].includes(sc.type)) continue;
    let props;
    try { props = await scopeVariables(sc.object.objectId); } catch { continue; }
    moduleScopes.push({ type: sc.type, props });
    for (const prop of props) if (prop.name) moduleBindings.add(prop.name);
  }

  for (let fi = 0; fi < userFrames.length; fi++) {
    const cf = userFrames[fi];
    const isModule = fi === userFrames.length - 1;
    let locals = [];
    const seen = new Set();
    const scopes = [];
    if (isModule) {
      for (const ms of moduleScopes) {
        for (const prop of ms.props) scopes.push({ type: ms.type, prop });
      }
    } else {
      for (const sc of cf.scopeChain || []) {
        if (!['local', 'block', 'closure'].includes(sc.type)) continue;
        let props;
        try { props = await scopeVariables(sc.object.objectId); } catch { continue; }
        for (const prop of props) scopes.push({ type: sc.type, prop });
      }
    }
    for (const { type, prop } of scopes) {
      const name = prop.name;
      if (!name || seen.has(name)) continue;
      if (isModule ? MODULE_SKIP.has(name) : SKIP_LOCAL_NAMES.has(name)) continue;
      if (!prop.value) continue;
      if (type === 'closure' && (moduleBindings.has(name) || name === '__memviz')) continue;
      // module-scope function declarations are code, not data bindings in the GLOBAL region
      if (isModule && prop.value.type === 'function') continue;
      let val;
      try { val = await encodeRemote(prop.value, ctx); } catch { continue; }
      seen.add(name);
      if (isModule) statics[name] = val;
      else locals.push({ name, value: val });
    }
    frames.push({
      class: moduleName.replace(/\.[^.]+$/, ''),
      method: cf.functionName || '<module>',
      line: cf.location.lineNumber + 1,
      locals,
    });
  }
  const heap = ctx.heap.sort((a, b) => Number(a.id) - Number(b.id));
  return { frames, heap, statics, objectsOmitted:ctx.objectsOmitted };
}

// ---------------------------------------------------------------- diff

function valText(v) {
  if (!v || v.kind === 'null') return 'null';
  if (v.kind === 'primitive') return String(v.value);
  return v.display || ((v.type || 'object') + ' #' + v.id);
}
function ev(type, text, extra) {
  const d = { type, text };
  if (extra) for (const [k, val] of Object.entries(extra)) if (val !== undefined && val !== null) d[k] = val;
  return d;
}
function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

function diff(prev, cur) {
  const cf = cur.frames;
  if (!prev) return [ev('start', '进入 ' + (cf[0] ? cf[0].method : '<module>') + '（JS 程序）')];
  const evs = [];
  const pf = prev.frames;
  if (cf.length > pf.length) {
    const callee = cf[0];
    const args = (callee.locals || []).slice(0, 3).map((l) => l.name + '=' + valText(l.value)).join(', ');
    evs.push(ev('call', '调用 ' + callee.method + '(' + args + ')', { frame: 0 }));
  } else if (cf.length < pf.length) {
    evs.push(ev('return', '返回 ' + pf[0].method + '()'));
  }
  // pair frames across call/return so callers whose locals just changed are diffed too
  let pairs = [];
  if (cf.length > pf.length) {
    for (let i = 0; i < pf.length; i++) pairs.push([i + 1, i]);
  } else if (cf.length < pf.length) {
    for (let i = 0; i < cf.length; i++) pairs.push([i, i + 1]);
  } else {
    for (let i = 0; i < cf.length; i++) pairs.push([i, i]);
  }
  for (const [ci, pi] of pairs) {
    const nf = cf[ci], pfr = pf[pi];
    if (!nf || !pfr || nf.method !== pfr.method) continue;
    const oldMap = {};
    for (const l of pfr.locals || []) oldMap[l.name] = l.value;
    for (const l of nf.locals || []) {
      const old = oldMap[l.name];
      if (old === undefined) {
        evs.push(ev('local', '新变量 ' + l.name + ' = ' + valText(l.value), { frame: ci, name: l.name, to: valText(l.value) }));
      } else if (!same(old, l.value)) {
        const where = ci === 0 ? '' : '（' + nf.method + ' 帧）';
        evs.push(ev('local', '变量 ' + l.name + where + ': ' + valText(old) + ' → ' + valText(l.value),
          { frame: ci, name: l.name, from: valText(old), to: valText(l.value) }));
      }
    }
  }
  const prevHeap = new Map(prev.heap.map((o) => [o.id, o]));
  const curIds = new Set(cur.heap.map((o) => o.id));
  for (const o of cur.heap) {
    const p = prevHeap.get(o.id);
    if (!p) {
      if (!prev.objectsOmitted) evs.push(ev('new', '创建 ' + o.type + ' #' + o.id, { id: o.id }));
      continue;
    }
    if (o.fields && p.fields) {
      const oldFields = new Map(p.fields.map((f) => [f.name, f.value]));
      const newNames = new Set();
      for (const f of o.fields) {
        newNames.add(f.name);
        const old = oldFields.get(f.name);
        if (old === undefined) {
          evs.push(ev('field', o.type + ' #' + o.id + '.' + f.name + ' 新增: ' + valText(f.value),
            { id: o.id, field: f.name, to: valText(f.value) }));
        } else if (!same(old, f.value)) {
          evs.push(ev('field', o.type + ' #' + o.id + '.' + f.name + ': ' + valText(old) + ' → ' + valText(f.value),
            { id: o.id, field: f.name, from: valText(old), to: valText(f.value) }));
        }
      }
      for (const [name, old] of oldFields) {
        if (!newNames.has(name)) evs.push(ev('field', o.type + ' #' + o.id + '.' + name + ' 删除（原 ' + valText(old) + '）',
          { id: o.id, field: name, from: valText(old) }));
      }
    }
    if (o.elements && p.elements) {
      const n = Math.min(o.elements.length, p.elements.length);
      for (let i = 0; i < n; i++) {
        if (!same(p.elements[i], o.elements[i])) {
          evs.push(ev('field', o.type + ' #' + o.id + '[' + i + ']: ' + valText(p.elements[i]) + ' → ' + valText(o.elements[i]),
            { id: o.id, field: String(i), from: valText(p.elements[i]), to: valText(o.elements[i]) }));
        }
      }
      for (let i = n; i < o.elements.length; i++) {
        evs.push(ev('field', o.type + ' #' + o.id + ' 新增元素 [' + i + '] = ' + valText(o.elements[i]),
          { id: o.id, field: String(i), to: valText(o.elements[i]) }));
      }
      for (let i = n; i < p.elements.length; i++) {
        evs.push(ev('field', o.type + ' #' + o.id + ' 移除元素 [' + i + ']（原 ' + valText(p.elements[i]) + '）',
          { id: o.id, field: String(i), from: valText(p.elements[i]) }));
      }
    }
  }
  for (const [id, o] of prevHeap) {
    if (!cur.objectsOmitted && !curIds.has(id)) evs.push(ev('gc', '对象 ' + o.type + ' #' + id + ' 不再可达（可被回收）', { id }));
  }
  for (const [name, val] of Object.entries(cur.statics || {})) {
    const old = (prev.statics || {})[name];
    if (old === undefined) {
      evs.push(ev('static', '全局变量 ' + name + ' = ' + valText(val), { name }));
    } else if (!same(old, val)) {
      evs.push(ev('static', name + ': ' + valText(old) + ' → ' + valText(val), { name, from: valText(old), to: valText(val) }));
    }
  }
  return evs;
}

// ---------------------------------------------------------------- main loop

const steps = [];
let truncated = false;
let truncationReason = null;
const started = performance.now();

try {
  await send('Debugger.enable');
  await send('Debugger.setBlackboxPatterns', { patterns: ['^node:'] });
  await send('Runtime.enable');
  await send('Runtime.runIfWaitingForDebugger');
  let paused = await waitPaused(5000);
  if (!paused && childExited) throw new Error(stderrText.trim() || '脚本在启动阶段退出');

  // fallback: if scriptParsed URL did not match, treat the first paused user frame as the script
  if (!scriptIds.size && paused && paused.callFrames && paused.callFrames[0]) {
    scriptIds.add(paused.callFrames[0].location.scriptId);
  }
  await injectHelper();

  let internalSkips = 0;
  while (paused) {
    // A user frame can still be on the stack while Node handles console output.
    // Step out of internal code instead of repeatedly snapshotting its caller.
    const top = paused.callFrames?.[0];
    if (!top || !scriptIds.has(top.location.scriptId)) {
      if (++internalSkips > 40) break;
      await send('Debugger.stepOut').catch(() => {});
      paused = await waitPaused(2500);
      continue;
    }
    internalSkips = 0;
    const snap = await snapshot(paused);
    if (snap) {
      const prev = steps.length ? steps[steps.length - 1] : null;
      const line = snap.frames[0].line;
      if (!(prev && prev.line === line && same(prev.frames, snap.frames) && same(prev.heap, snap.heap) && same(prev.statics, snap.statics))) {
        if (steps.length >= args.maxSteps) {
          truncated = true;
          truncationReason = 'max-steps';
          break;
        }
        const cur = { index: steps.length, line, cls: snap.frames[0].class, method: snap.frames[0].method,
          frames: snap.frames, heap: snap.heap, statics: snap.statics };
        if (snap.objectsOmitted) {
          cur.objectsOmitted = true;
          truncated = true;
          truncationReason = 'max-objects';
        }
        cur.events = diff(prev, cur);
        steps.push(cur);
        if (args.verbose) {
          console.error(`#${cur.index} L${cur.line} ${cur.method} frames=${cur.frames.length} heap=${cur.heap.length}`);
        }
      }
    }
    if (timedOut) {
      truncated = true;
      truncationReason = 'timeout';
      break;
    }
    await send('Debugger.stepInto').catch(() => {});
    paused = await waitPaused(2500);
  }
} catch (e) {
  if (!fatalError) fatalError = e.message;
}

clearTimeout(hardTimer);
try { ws.close(); } catch {}
try { child.kill('SIGKILL'); } catch {}
await sleep(60).catch(() => {});

if (steps.length === 0) {
  const msg = (fatalError || stderrText.trim() || 'JS 脚本没有产生任何步骤').split('\n').slice(0, 8).join('\n');
  console.error(msg);
  process.exit(1);
}
if (timedOut) { truncated = true; truncationReason = 'timeout'; }

function detectPageSize() {
  try {
    const v = parseInt(execFileSync('getconf', ['PAGESIZE'], { encoding: 'utf8' }).trim(), 10);
    if (v >= 4096 && v <= (1 << 20)) return v;
  } catch {}
  return 4096;
}
const pageSize = detectPageSize();

const trace = {
  meta: {
    mainClass: moduleName,
    language: 'javascript',
    adapter: 'js-inspector',
    runtime: 'Node.js ' + process.version,
    stepCount: steps.length,
    truncated,
    truncationReason,
    elapsedMs: Math.round(performance.now() - started),
    source,
    generatedAt: new Date().toISOString(),
    config: {
      cellBytes: pageSize,
      cellUnit: '页',
      pageBytes: pageSize,
      arch: '64',
      endianness: 'little',
      compressedOops: false,
      referenceBytes: 8,
      objectHeaderBytes: 16,
      arrayHeaderBytes: 32,
      frameHeaderBytes: 16,
      objectAlignment: 8,
      typeBytes: { int: 8, float: 8, boolean: 4, undefined: 4, bigint: 8, symbol: 4 },
      runtime: 'Node.js ' + process.version,
      note: 'teaching approximation: byte view uses 1B cells; page view uses simulated pages; JS number 64-bit; objects 16B header; Array 32B header; strings shown as heap string boxes; module-scope bindings go to the GLOBAL region',
    },
    regions: [
      { slot: 'stack', kind: 'frames', tag: 'STACK', name: '调用栈', cols: 3 },
      { slot: 'heap', kind: 'objects', tag: 'HEAP', name: '堆', cols: 4 },
      { slot: 'static', kind: 'bindings', tag: 'GLOBAL', name: '全局环境', cols: 1 },
    ],
    memory: (() => {
      const limit = Number(v8.getHeapStatistics().heap_size_limit) || 0;
      return limit > 0 ? { maxBytes: limit, source: 'Node / V8 堆上限（heap_size_limit）' } : undefined;
    })(),
  },
  steps,
};
await mkdir(path.dirname(outPath), { recursive: true });
await writeFile(outPath, JSON.stringify(trace), 'utf8');
console.error(`traced ${moduleName}: ${steps.length} steps${truncated ? ' (truncated)' : ''}`);
