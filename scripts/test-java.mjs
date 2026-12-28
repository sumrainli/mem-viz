// Real single-file JDI regressions. Only the private temp directory is written.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Memory from '../web/memory.js';

const dir = mkdtempSync(path.join(tmpdir(), 'memviz-java-'));
const src = fileURLToPath(new URL('../adapters/java/src/memviz/', import.meta.url));
const modules = ['--add-modules', 'jdk.jdi'];
function jdk(tool, args) {
  const bin = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', tool) : tool;
  return execFileSync(bin, args, {cwd: dir, encoding:'utf8', timeout: 30000, windowsHide:true});
}

function trace(source, args = []) {
  writeFileSync(path.join(dir,'Main.java'),source);
  const output = jdk('java', [...modules, '-Djava.io.tmpdir='+dir, '-cp', 'adapter',
    'memviz.Tracer', '--source', 'Main.java', '--out', 'trace.json', ...args]);
  const data = JSON.parse(readFileSync(path.join(dir,'trace.json'),'utf8'));
  assert.equal(data.meta.stepCount, data.steps.length);
  return {...data, stdout:output.trim().replace(/\r\n/g,'\n')};
}

try {
  const files = readdirSync(src).filter(f=>f.endsWith('.java')).map(f=>path.join(src,f));
  jdk('javac', [...modules,'-encoding','UTF-8','-d','adapter',...files]);

  const counter = trace(`class Counter {
    static int count = 3;
    static Object obj = new Object();
    static int inc() {
        count++;
        return count;
    }
}
class Holder { static Object item; }
public class Main {
    public static void main(String[] args) {
        int n = Counter.inc();
        int m = Counter.count;
        System.out.println(n + m);
        System.out.println(Counter.obj != null);
        Holder.item = Counter.obj;
        Counter.obj = null;
        System.out.println(Holder.item != null);
        Holder.item = null;
        System.out.println(Holder.item == null);
    }
}`);
  assert.equal(counter.stdout,'8\ntrue\ntrue\ntrue');
  const inCall = counter.steps.findIndex(s => s.method==='inc' && s.statics['Counter.count']?.value==='4');
  assert(inCall >= 0);
  const id = counter.steps[inCall].statics['Counter.obj'].id;
  const returned = counter.steps.slice(inCall + 1).filter(s => s.method==='main');
  assert.equal(returned[0].statics['Counter.count']?.value,'4');
  assert.equal(returned[0].statics['Counter.obj']?.id,id);
  const held = returned.find(s=>s.statics['Counter.obj']?.kind==='null' && s.statics['Holder.item']?.id===id);
  assert(held && held.heap.some(o=>o.id===id), 'a field-only class must retain its static roots');
  const releases = counter.steps.filter(s=>s.events.some(e=>e.type==='gc' && e.id===id));
  assert.equal(releases.length,1);
  assert.equal(releases[0].statics['Holder.item'].kind,'null');
  assert.equal(releases[0].statics['Counter.obj'].kind,'null');
  console.log('OK: static roots survive a return and disappear only after the final binding is cleared');

  // args + a (99 objects) + b (100 objects) = 200. Repeated references
  // still fit, while adding one new root displaces a child in the BFS.
  const budget = trace(`public class Main {
    public static void main(String[] args) {
        int[][] a = new int[98][1];
        int[][] b = new int[99][1];
        int[][] alias = b;
        int[] extra = new int[1];
        System.out.println(alias.length + a.length + extra.length);
        int[][][] big = new int[20][20][1];
        System.out.println(big[19][19][0]);
    }
}`);
  assert.equal(budget.stdout,'198\n0');
  assert.equal(budget.meta.exitCode,0);
  assert.equal(budget.meta.truncationReason,'max-objects');
  assert.equal(budget.meta.truncated,true);
  const full = budget.steps.find(s=>s.line===6);
  assert.equal(full.heap.length,200);
  assert(!full.objectsOmitted);
  const locals = Object.fromEntries(full.frames[0].locals.map(l=>[l.name,l.value]));
  assert.equal(locals.alias.id,locals.b.id);
  const over = budget.steps.find(s=>s.line===7);
  assert(over.objectsOmitted);
  assert.equal(over.heap.flatMap(o=>o.elements || []).filter(v=>v.type==='omitted').length,1);
  for (const s of Memory.create(budget).states) {
    assert(s.objects.size<=200);
    for (const target of s.refs.keys()) assert(s.objects.has(target),'unresolved reference '+target);
    if (s.step.objectsOmitted) assert(!s.step.events.some(e=>e.type==='gc'));
  }
  console.log('OK: Java object budget is per snapshot, deduplicated and keeps stdout');

  const size = readFileSync(new URL('../samples/SizeDemo.java',import.meta.url),'utf8');
  for (const flags of [[], ['-XX:-UseCompressedOops'], ['-XX:-UseCompressedOops','-XX:-UseCompressedClassPointers']]) {
    const actual = jdk('java', [...flags,'-XX:+PrintFlagsFinal','-version']);
    const enabled = flag => {
      const value = actual.match(new RegExp('\\b'+flag+'\\s*:?=\\s*(true|false)\\b'));
      assert(value,'missing JVM flag '+flag);
      return value[1]==='true';
    };
    const sample = trace(size, flags.length ? ['--jvm-args',flags.join(' ')] : []);
    const cfg = sample.meta.config;
    const word = Number(cfg.arch)/8;
    assert.equal(cfg.compressedOops,enabled('UseCompressedOops'));
    assert.equal(cfg.compressedClassPointers,enabled('UseCompressedClassPointers'));
    assert.equal(cfg.klassBytes,cfg.compressedClassPointers ? 4 : word);
    assert.equal(cfg.referenceBytes,cfg.compressedOops ? 4 : word);
    const heads = Memory.create(sample).states.at(-1).parts.filter(p=>p.head);
    assert.equal(heads.find(p=>p.label.startsWith('Point #')).size,word+cfg.klassBytes);
    assert.equal(heads.find(p=>p.label.startsWith('String[] #')).size,word+cfg.klassBytes+4);
  }
  console.log('OK: default, uncompressed oops and both disabled follow independent JVM flags');
} finally {
  rmSync(dir,{recursive:true,force:true,maxRetries:3});
}
