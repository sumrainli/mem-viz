#!/usr/bin/env node
// Integration smoke test for the online IDE server.
//   node server/test.mjs                       # local sandbox (no Docker needed; CI friendly)
//   MEMVIZ_SANDBOX=docker node server/test.mjs # real Docker sandbox (requires python image)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { readFile, readdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

if (!process.env.MEMVIZ_SANDBOX) process.env.MEMVIZ_SANDBOX = 'local';
// Exercise the real disk paths without reading or deleting existing shares.
const data = await mkdtemp(path.join(tmpdir(), 'memviz-server-test-'));
process.env.MEMVIZ_DATA_DIR = data;
process.env.MEMVIZ_MAX_CONCURRENCY = '2';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createServer, cleanupShares } = await import('./server.mjs');
const { DEFAULT_IMAGES, timeoutMessage } = await import('./sandbox.mjs');

function hasDockerImage(image) {
  if (process.env.MEMVIZ_SANDBOX !== 'docker') return true; // local mode uses host JDK
  try { execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }); return true; } catch { return false; }
}

const server = createServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
let passed = 0;
function ok(name) { passed++; console.log('  ok', name); }

async function run(language, source) {
  const response = await fetch(base + '/api/run', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ language, source }),
  });
  return { status: response.status, body: await response.json() };
}

async function testPythonResults() {
  const shares = () => readdir(path.join(data,'traces'));
  for (const [value,exit] of [['None',0],['0',0],['2',2],['"bad input"',1],['256',256]]) {
    const before = await shares();
    const {status,body} = await run('python', 'print(42)\nraise SystemExit('+value+')');
    assert.equal(body.stdout,'42');
    assert.equal(body.exitCode, exit, JSON.stringify(body));
    assert.equal(status, exit ? 422 : 200);
    if (exit) {
      assert.match(body.error, exit === 1 ? /bad input/ : new RegExp('退出码 '+exit));
      assert.equal(body.shareUrl, undefined);
      assert.deepEqual(await shares(), before);
    } else {
      assert.equal((await fetch(base + body.shareUrl)).status,200);
    }
  }
  ok('Python SystemExit distinguishes success, numeric failures and diagnostics without publishing failed runs');
  const {body} = await run('python', 'print("  /work/manual")\nprint("https://example.invalid/workshop  ")');
  assert.equal(body.stdout.replace(/\r\n/g,'\n'),'  /work/manual\nhttps://example.invalid/workshop  ');
  const long = await run('python', 'print("汉" * 18000)');
  assert.equal(long.body.stdout,'汉'.repeat(16000)+'\n…（输出已截断）');
  const invalid = await run('python', 'bad syntax here');
  assert.match(invalid.body.error,/main.py:1: SyntaxError/);
  assert(!invalid.body.error.includes(data) && !invalid.body.error.includes('/work/'));
  ok('stdout keeps literal paths, whitespace and UTF-8 while diagnostics hide work paths and output stays bounded');
  const limit = await run('python', 'a=[[[0] for _ in range(20)] for _ in range(20)]\nprint(a[-1][-1])');
  assert.equal(limit.status,200);
  assert.equal(limit.body.truncationReason,'max-objects');
  assert.equal(limit.body.truncated,true);
  assert.equal(limit.body.stdout,'[0]');
  assert.equal(limit.body.exitCode,0);
  ok('partial object graphs return a truncation reason without interrupting execution');
}

async function testRequestSizes() {
  const sourceLimit = 80 * 1024;
  const bodyLimit = 160 * 1024;
  for (const delta of [-1,0,1]) {
    const prefix = 'print(42)\n#字';
    const source = prefix+'a'.repeat(sourceLimit + delta - Buffer.byteLength(prefix));
    const {status,body} = await run('python',source);
    assert.equal(status,delta > 0 ? 413 : 200);
    if (delta > 0) assert.match(body.error,/代码过长/);
    else assert.equal(body.stdout,'42');
  }
  const payload = JSON.stringify({language:'python',source:'print(42)'});
  async function* chunks(text) {
    for (let i=0; i<text.length; i+=16384) yield text.slice(i,i+16384);
  }
  for (const [delta,chunked] of [[-1,false],[0,true],[1,false],[1024,true]]) {
    const text = payload.padEnd(bodyLimit+delta,' ');
    const res = await fetch(base+'/api/run',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:chunked ? chunks(text) : text, duplex:'half'
    });
    const reply = await res.json();
    assert.equal(res.status, delta > 0 ? 413 : 200,JSON.stringify(reply));
    if (delta > 0) {
      assert.match(reply.error,/请求体过大/);
      assert.equal(reply.shareUrl,undefined);
    } else assert.equal(reply.stdout,'42');
  }
  ok('byte-precise source and request limits return readable JSON for fixed and chunked bodies');
}

async function testLocalTimeout() {
  // Record the *target* pid and a marker outside the per-run directory.
  // Killing only the tracer would let this JVM write the marker after the 422.
  const tmp = JSON.stringify(data.replaceAll('\\', '/'));
  const slow = run('java', `import java.nio.file.*;
public class Main {
  public static void main(String[] args) throws Exception {
    Path dir = Path.of(${tmp});
    Files.writeString(dir.resolve("target"), ProcessHandle.current().pid() + " " + System.currentTimeMillis());
    Thread.sleep(23000);
    Files.writeString(dir.resolve("late"), "unexpected");
  }
}`);
  const other = delay(16000).then(() => run('java', `public class Main {
  public static void main(String[] args) throws Exception {
    Thread.sleep(4500);
    System.out.println("still running");
  }
}`));
  const [a,b] = await Promise.all([slow, other]);
  assert.equal(a.status, 422);
  assert.match(a.body.error, /本地 Java 追踪超时.*20 秒.*已终止/);
  assert.doesNotMatch(a.body.error, /无法确认/);
  assert.equal(a.body.shareUrl, undefined);
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.equal(b.body.stdout, 'still running');
  assert.equal(b.body.exitCode, 0);
  assert.equal((await fetch(base + b.body.shareUrl)).status, 200);
  const [pid, start] = (await readFile(path.join(data,'target'),'utf8')).split(' ').map(Number);
  assert(pid > 0 && Number.isFinite(start));
  await delay(Math.max(0, start + 24000 - Date.now()));
  assert.throws(() => process.kill(pid, 0), { code:'ESRCH' });
  assert(! (await readdir(data)).includes('late'));
  assert.deepEqual(await readdir(path.join(data,'work')), []);
  ok('Java timeout stops the target JVM and cleans its directory without killing another run');
}

try {
  for (const [phase,timeoutMs] of [['本地 Java 追踪',20000],['Python 容器运行',14000]]) {
    const message = timeoutMessage({phase, timeoutMs});
    assert(message.includes(phase) && message.includes(String(timeoutMs / 1000)));
  }
  ok('timeout messages report the stage and its own deadline');
  const dir = await mkdtemp(path.join(tmpdir(),'memviz-expiry-'));
  try {
    const now = Date.now();
    const dates = [new Date(now).toISOString(), new Date(now + 1000).toISOString(), null, undefined];
    for (const [index, expiresAt] of dates.entries()) {
      const id = String(index).padStart(12,'0');
      await writeFile(path.join(dir, id+'.json'),JSON.stringify({id,expiresAt}));
    }
    await cleanupShares(dir,now);
    assert.deepEqual((await readdir(dir)).sort(),['000000000001.json','000000000002.json','000000000003.json']);
    ok('cleanup preserves active, permanent and legacy shares');
  } finally {
    await rm(dir, {recursive:true,force:true});
  }

  let r = await fetch(base + '/api/health');
  assert.equal(r.status, 200);
  let j = await r.json();
  assert.equal(j.sandbox, process.env.MEMVIZ_SANDBOX);
  ok('health reports sandbox=' + j.sandbox);

  r = await fetch(base + '/api/examples');
  assert.equal(r.status, 200);
  j = await r.json();
  assert.ok(j.examples.some((e) => e.id === 'py-traverse' && e.source.includes('def main')));
  const traverse = j.examples.find((e) => e.id === 'py-traverse');
  ok('examples include py-traverse');

  r = await fetch(base + '/ide.html');
  assert.equal(r.status, 200);
  assert.ok((await r.text()).includes('在线编程'));
  ok('ide page served');

  r = await fetch(base + '/api/run', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ language: 'python', source: traverse.source }),
  });
  j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  assert.equal(j.ok, true);
  assert.equal(j.steps, 19);
  assert.match(j.shareUrl, /^\/s\/[a-f0-9]{12}$/);
  ok('POST /api/run traces Python example (19 steps)');

  r = await fetch(base + j.shareUrl);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.ok(html.includes('id="trace-data"') && html.includes('python-settrace'));
  assert.ok(!html.includes('>/*__TRACE_DATA__*/<'));
  ok('share page embeds trace into viewer');

  r = await fetch(base + '/api/traces/' + j.id);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).trace.steps.length, 19);
  ok('GET /api/traces/:id returns stored trace');
  const storedFile = path.join(data,'traces',j.id+'.json');
  const entry = JSON.parse(await readFile(storedFile,'utf8'));
  assert.equal(entry.expiresAt,j.expiresAt);
  entry.expiresAt = new Date(0).toISOString();
  await writeFile(storedFile,JSON.stringify(entry));
  assert.equal((await fetch(base+j.shareUrl)).status,404);
  assert.equal((await fetch(base+'/api/traces/'+j.id)).status,404);
  ok('expired traces disappear from share and JSON routes before cleanup');

  r = await fetch(base + '/api/run', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({language:'python',source:'n = 21\nprint("结果", n * 2)\n'}),
  });
  j = await r.json();
  assert.equal(r.status,200,JSON.stringify(j));
  assert.equal(j.stdout,'结果 42');
  assert.equal(j.steps,2);
  ok('custom Python source produces its own output and trace');

  // Java goes through the same run endpoint (local: host JDK; docker: JDK image).
  if (hasDockerImage(DEFAULT_IMAGES.java)) {
    const javaSource = await readFile(path.join(ROOT, 'samples', 'ReferenceDemo.java'), 'utf8');
    r = await fetch(base + '/api/run', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'java', source: javaSource }),
    });
    j = await r.json();
    assert.equal(r.status, 200, JSON.stringify(j));
    assert.equal(j.ok, true);
    assert.equal(j.steps, 16);
    assert.match(j.stdout,/Jerry age=21 count=3 created=1/);
    ok('POST /api/run traces Java example (16 steps)');
    r = await fetch(base + '/api/run', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({language:'java',source:'public class Main { public static void main(String[] args) { System.out.println("Hello"); throw new RuntimeException("测试异常"); } }'}),
    });
    j = await r.json();
    assert.equal(r.status,422,JSON.stringify(j));
    assert.equal(j.stdout,'Hello');
    assert.match(j.error,/测试异常/);
    assert.equal(j.exitCode,1);
    assert.equal(j.shareUrl,undefined);
    ok('Java runtime failure returns stdout, error and target exit code');
    r = await fetch(base + '/api/run', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({language:'java',source:'public class Main { public static void main(String[] args) {\nint[] a = new int[1000000];\na[0] = 7;\nSystem.out.println(a[0]);\n} }'}),
    });
    j = await r.json();
    assert.equal(r.status,200,JSON.stringify(j));
    const stored = await (await fetch(base + '/api/traces/'+j.id)).json();
    const large = stored.trace.steps.flatMap(s => s.heap).find(o => o.length===1000000);
    assert.equal(large.elements.length,100);
    assert.equal(j.stdout,'7');
    ok('Java preserves array length and reads at most 100 elements');
    assert.deepEqual(await readdir(path.join(data,'work')), []);
    ok('Java runs and failed programs leave no compiler directories on the host');
  } else {
    console.log('  skip Java run test (docker image missing: ' + DEFAULT_IMAGES.java + ')');
  }

  r = await fetch(base + '/api/run', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ language: 'python', source: 'def main(:\n    pass\nmain()\n' }),
  });
  j = await r.json();
  assert.equal(r.status, 422);
  assert.equal(j.ok, false);
  assert.match(j.error, /SyntaxError/);
  ok('syntax error returns 422 with message');

  r = await fetch(base + '/api/run', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ language: 'ruby', source: 'puts 1' }),
  });
  assert.equal(r.status, 400);
  ok('unsupported language rejected');

  r = await fetch(base + '/api/run', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ language: 'python', source: 'x = 1\n' + 'a'.repeat(90 * 1024) }),
  });
  assert.equal(r.status, 413);
  ok('oversized source rejected');

  r = await fetch(base + '/s/000000000000');
  assert.equal(r.status, 404);
  ok('unknown share id returns 404');

  r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.ok((await r.text()).includes('MemViz'));
  ok('landing page served');

  await testPythonResults();
  await testRequestSizes();
  if (process.env.MEMVIZ_SANDBOX === 'local') await testLocalTimeout();
} finally {
  await new Promise((resolve) => server.close(resolve));
  await rm(data, { recursive:true, force:true, maxRetries:3 });
}
console.log(`OK: ${passed} checks passed (sandbox=${process.env.MEMVIZ_SANDBOX})`);
