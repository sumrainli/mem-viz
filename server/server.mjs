#!/usr/bin/env node
// MemViz local / self-hosted online IDE server (zero npm dependencies).
//   node server/server.mjs            # default http://127.0.0.1:8787
// Env: PORT, HOST, MEMVIZ_SANDBOX=docker|local, MEMVIZ_PY_IMAGE, MEMVIZ_JAVA_IMAGE

import { preview } from '../viewer/template.mjs';
import http from 'node:http';
import crypto from 'node:crypto';
import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runAdapter, sandboxMode, DEFAULT_IMAGES, DATA_ROOT } from './sandbox.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TRACES = path.join(DATA_ROOT, 'traces');
const WORK = path.join(DATA_ROOT, 'work');

const MAX_BODY = 160 * 1024;
const MAX_SOURCE = 80 * 1024;
const MAX_CONCURRENT = Math.max(1, Number(process.env.MEMVIZ_MAX_CONCURRENCY) || 2);
const RATE_LIMIT = 30; // runs per minute per client IP

let activeRuns = 0;
const rateBuckets = new Map();

const EXAMPLES = [
  { id: 'py-traverse', language: 'python', file: 'samples/python/traverse_demo.py', name: 'Python · 列表遍历', desc: 'list 创建 + for 遍历，游标 i 在元素格间移动' },
  { id: 'py-recursion', language: 'python', file: 'samples/python/recursion_demo.py', name: 'Python · 递归 fact(4)', desc: '6 帧逐层压栈、逐帧弹栈' },
  { id: 'py-reference', language: 'python', file: 'samples/python/reference_demo.py', name: 'Python · 对象与引用', desc: 'User 对象、别名引用、改字段、置 None' },
  { id: 'py-closure', language: 'python', file: 'samples/python/closure_demo.py', name: 'Python · 闭包 cell', desc: '两个闭包函数各自的 cell count 共享更新' },
  { id: 'py-class', language: 'python', file: 'samples/python/class_demo.py', name: 'Python · 类属性 / dict / set', desc: 'Counter.total 进静态区、__slots__、dict 键、set 元素' },
  { id: 'java-reference', language: 'java', file: 'samples/ReferenceDemo.java', name: 'Java · 引用与字段', desc: '构造器、别名引用、字段修改、静态计数' },
  { id: 'java-array', language: 'java', file: 'samples/ArrayDemo.java', name: 'Java · 数组与方法传参', desc: 'new int[3]、逐格写入、传入方法与遍历' },
  { id: 'java-traverse', language: 'java', file: 'samples/TraverseDemo.java', name: 'Java · 数组遍历', desc: '求最大值与和的 for 遍历与游标 i' },
  { id: 'java-recursion', language: 'java', file: 'samples/RecursionDemo.java', name: 'Java · 递归', desc: 'fact(4) 逐层压栈、逐层弹栈' },
  { id: 'java-size', language: 'java', file: 'samples/SizeDemo.java', name: 'Java · 基本类型与对象大小', desc: '比较基本类型、对象头和引用的字节数' },
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(body);
}

function sendFile(res, file, status = 200) {
  const type = MIME[path.extname(file)] || 'application/octet-stream';
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  createReadStream(file).pipe(res);
}

function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}

function allowRate(req) {
  const ip = clientIp(req);
  const now = Date.now();
  const arr = (rateBuckets.get(ip) || []).filter((t) => now - t < 60000);
  if (arr.length >= RATE_LIMIT) {
    rateBuckets.set(ip, arr);
    return false;
  }
  arr.push(now);
  rateBuckets.set(ip, arr);
  if (rateBuckets.size > 2000) {
    for (const [k, v] of rateBuckets) if (!v.some((t) => now - t < 60000)) rateBuckets.delete(k);
  }
  return true;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    function collect(chunk) {
      size += chunk.length;
      if (size > MAX_BODY) {
        // Stop retaining bytes. Destroying the socket here would also discard
        // the HTTP 413 that handleRun is about to send.
        chunks.length = 0;
        req.off('data', collect);
        req.resume();
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    }
    req.on('data', collect);
    req.on('end', () => {
      if (size <= MAX_BODY) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

function safeJoin(base, rel) {
  const full = path.resolve(base, rel);
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

async function loadExamples() {
  const out = [];
  for (const ex of EXAMPLES) {
    try {
      const source = await readFile(path.join(ROOT, ex.file), 'utf8');
      out.push({ id: ex.id, language: ex.language, name: ex.name, description: ex.desc, source });
    } catch {}
  }
  return out;
}

// Only records issued with an explicit expiry participate in cleanup. Legacy
// shares and installations opting out keep their original lifetime.
const shareDays = Number(process.env.MEMVIZ_SHARE_TTL_DAYS ?? 30);
if (!Number.isFinite(shareDays) || shareDays < 0 || shareDays > 36500) {
  throw new Error('MEMVIZ_SHARE_TTL_DAYS 应在 0 到 36500 天之间');
}

function expired(entry, now) {
  return typeof entry.expiresAt === 'string' && Date.parse(entry.expiresAt) <= now;
}

async function readShare(id) {
  const entry = JSON.parse(await readFile(path.join(TRACES, id + '.json'), 'utf8'));
  return expired(entry, Date.now()) ? null : entry;
}

export async function cleanupShares(dir, now = Date.now()) {
  for (const item of await readdir(dir, {withFileTypes:true})) {
    if (!item.isFile() || !/^[a-f0-9]{12}\.json$/.test(item.name)) continue;
    const file = path.join(dir, item.name);
    try {
      const entry = JSON.parse(await readFile(file, 'utf8'));
      if (entry.id + '.json' === item.name && expired(entry, now)) await rm(file);
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn('[share cleanup]', item.name, err.message);
    }
  }
}

async function renderSharePage(id) {
  if (!/^[a-f0-9]{12}$/.test(id)) return null;
  try {
    const entry = await readShare(id);
    return entry ? preview(entry.trace) : null;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function handleRun(req, res) {
  if (sandboxMode() === 'local' && (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.host || '') ||
      req.headers['sec-fetch-site'] === 'cross-site' ||
      !/^application\/json\b/i.test(req.headers['content-type'] || '') ||
      (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host))) {
    sendJson(res,403,{ok:false,error:'本机运行仅接受同源 JSON 请求'});
    return;
  }
  if (!allowRate(req)) {
    sendJson(res, 429, { ok: false, error: '运行太频繁，请稍后再试（每分钟最多 ' + RATE_LIMIT + ' 次）。' });
    return;
  }
  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    if (res.destroyed) return;
    if (err.status === 413) res.setHeader('Connection', 'close');
    sendJson(res, err.status || 400, { ok: false, error: err.message || '读取请求失败' });
    return;
  }
  let payload;
  try {
    payload = JSON.parse(body || '{}');
  } catch {
    sendJson(res, 400, { ok: false, error: '请求体必须是 JSON' });
    return;
  }
  const language = String(payload?.language || '').toLowerCase();
  const source = String(payload?.source || '');
  if (language !== 'python' && language !== 'java') {
    sendJson(res, 400, { ok: false, error: '目前在线运行支持 python / java 两种语言' });
    return;
  }
  if (!source.trim()) {
    sendJson(res, 400, { ok: false, error: '代码不能为空' });
    return;
  }
  if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE) {
    sendJson(res, 413, { ok: false, error: '代码过长（上限 80 KB）' });
    return;
  }
  if (activeRuns >= MAX_CONCURRENT) {
    sendJson(res, 429, { ok: false, error: '当前运行队列已满，请稍后再试。' });
    return;
  }

  activeRuns += 1;
  try {
    const result = await runAdapter({ language, source });
    if (!result.ok || !result.trace) {
      sendJson(res, 422, {
        ok: false,
        error: result.error || '运行失败',
        exitCode: result.exitCode,
        stdout: result.stdout || '',
        stderr: result.stderr || result.error || '',
        durationMs: result.durationMs || 0,
      });
      return;
    }
    await mkdir(TRACES, { recursive: true });
    const id = crypto.randomBytes(6).toString('hex');
    const now = Date.now();
    const expiresAt = shareDays ? new Date(now + shareDays * 86400000).toISOString() : null;
    const entry = {
      id, language, createdAt: new Date(now).toISOString(), expiresAt,
      trace: result.trace, stdout: result.stdout || '', stderr: result.stderr || '',
    };
    await writeFile(path.join(TRACES, id + '.json'), JSON.stringify(entry), 'utf8');
    sendJson(res, 200, {
      ok: true,
      id,
      shareUrl: '/s/' + id, expiresAt,
      language,
      steps: result.trace.meta.stepCount,
      exitCode: result.trace.meta.exitCode,
      truncationReason: result.trace.meta.truncationReason,
      truncated: !!result.trace.meta.truncated,
      stdout: result.stdout || '',
      stderr: result.stderr || '',
      durationMs: result.durationMs || 0,
    });
  } catch (err) {
    console.error('[run error]', err);
    sendJson(res, 500, { ok: false, error: '服务端运行出错，请稍后重试。' });
  } finally {
    activeRuns -= 1;
  }
}

export function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const p = decodeURIComponent(url.pathname);
      if (req.method === 'GET' && p === '/api/health') {
        sendJson(res, 200, { ok: true, sandbox: sandboxMode(), images: DEFAULT_IMAGES, node: process.version });
        return;
      }
      if (req.method === 'GET' && p === '/api/examples') {
        sendJson(res, 200, { examples: await loadExamples() });
        return;
      }
      if (req.method === 'POST' && p === '/api/run') {
        await handleRun(req, res);
        return;
      }
      if (req.method === 'GET' && p.startsWith('/api/traces/')) {
        const id = p.split('/').pop();
        if (!/^[a-f0-9]{12}$/.test(id)) return sendJson(res, 400, { ok: false, error: 'bad id' });
        try {
          const entry = await readShare(id);
          if (!entry) return sendJson(res, 404, { ok: false, error: 'trace expired' });
          sendJson(res, 200, { ok: true, id, language: entry.language, createdAt: entry.createdAt,
            expiresAt: entry.expiresAt || null, trace: entry.trace });
        } catch {
          sendJson(res, 404, { ok: false, error: 'trace not found' });
        }
        return;
      }
      if (req.method === 'GET' && p.startsWith('/s/')) {
        const id = p.slice(3);
        const html = await renderSharePage(id);
        if (!html) return sendText(res, 404, '分享链接不存在或已过期', 'text/plain; charset=utf-8');
        sendText(res, 200, html, 'text/html; charset=utf-8');
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendText(res, 405, 'Method Not Allowed');
        return;
      }

      let file = null;
      if (p === '/web/index.html' || p === '/web/ide.html') {
        res.writeHead(302, { Location:p.slice(4) });
        return res.end();
      }
      if (p === '/' || p === '/index.html') file = path.join(ROOT, 'web', 'index.html');
      else if (p === '/ide' || p === '/ide.html') file = path.join(ROOT, 'web', 'ide.html');
      else if (['/ui.js','/memory.js','/replay.js','/home.js','/hero.js','/app.css'].includes(p))
        file = path.join(ROOT,'web',p.slice(1));
      else if (p === '/viewer/pages.html') file = path.join(ROOT,'viewer','pages.html');
      else if (p === '/screenshot.svg') file = path.join(ROOT, 'docs', 'preview.svg');
      else if (p.startsWith('/out/')) file = safeJoin(path.join(ROOT, 'out'), p.slice(5));
      else if (/^\/preview[\w.-]*\.html$/.test(p)) file = safeJoin(path.join(ROOT, 'out'), p.slice(1));
      if (!file) {
        sendText(res, 404, 'Not Found');
        return;
      }
      if (!fsFileExists(file)) {
        sendText(res, 404, 'Not Found');
        return;
      }
      sendFile(res, file);
    } catch (err) {
      console.error('[server error]', err);
      sendJson(res, 500, { ok: false, error: 'internal error' });
    }
  });
}

function fsFileExists(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

async function cleanupWork() {
  try {
    const entries = await readdir(WORK);
    const cutoff = Date.now() - 3600 * 1000;
    for (const name of entries) {
      if (!name.startsWith('run-')) continue;
      const full = path.join(WORK, name);
      try {
        const st = await stat(full);
        if (st.mtimeMs < cutoff) await rm(full, { recursive: true, force: true });
      } catch {}
    }
  } catch {}
}

async function main() {
  await mkdir(TRACES, { recursive: true });
  await mkdir(WORK, { recursive: true });
  await cleanupWork();
  const sweep = () => cleanupShares(TRACES).catch(err => console.warn('[share cleanup]', err.message));
  await sweep();
  setInterval(sweep, 3600000).unref();
  const host = sandboxMode()==='local' ? '127.0.0.1' : process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 8787);
  const server = createServer();
  server.listen(port, host, () => {
    console.log(`MemViz online server: http://${host}:${port}/ide.html`);
    console.log(`sandbox: ${sandboxMode()}${sandboxMode() === 'local' ? '  (仅本地调试，勿暴露公网)' : ''}`);
    if (sandboxMode() === 'docker') {
      console.log(`images: python=${DEFAULT_IMAGES.python} java=${DEFAULT_IMAGES.java}`);
    }
  });
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main();
}
