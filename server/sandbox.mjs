// Sandboxed execution for MemViz online runs.
//
// Default mode: Docker with network disabled, read-only rootfs, dropped caps,
// non-root user, memory / CPU / pid limits, tmpfs /tmp and a timeout.
// `MEMVIZ_SANDBOX=local` is a development fallback that runs the adapter on the
// host without container isolation - never use it for untrusted public traffic.

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import { readdir, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_ROOT = process.env.MEMVIZ_DATA_DIR
  ? path.resolve(process.env.MEMVIZ_DATA_DIR) : path.join(ROOT, 'server', 'data');
const WORK_ROOT = path.join(DATA_ROOT, 'work');
const PY_ADAPTER = path.join(ROOT, 'adapters', 'python', 'memviz_py_adapter.py');
const JAVA_ADAPTER_SRC = path.join(ROOT, 'adapters', 'java', 'src');
const MAX_OUTPUT = 16000;
// Docker compiles the adapter and user source in one container. A software
// emulator may need more time for javac. Only the operator sets this budget.
const javaDockerMs = Number(process.env.MEMVIZ_DOCKER_JAVA_TIMEOUT_MS ?? 22000);
if (!Number.isSafeInteger(javaDockerMs) || javaDockerMs < 1000 || javaDockerMs > 300000) {
  throw new Error('MEMVIZ_DOCKER_JAVA_TIMEOUT_MS 应为 1000 到 300000 之间的整数');
}

export const DEFAULT_IMAGES = {
  python: process.env.MEMVIZ_PY_IMAGE || 'python:3.13-slim',
  java: process.env.MEMVIZ_JAVA_IMAGE || 'eclipse-temurin:21-jdk-alpine',
};

export function sandboxMode() {
  const mode = (process.env.MEMVIZ_SANDBOX || 'docker').toLowerCase();
  return mode === 'local' ? 'local' : 'docker';
}

function clip(text, limit = MAX_OUTPUT) {
  const s = String(text || '');
  return s.length > limit ? s.slice(0, limit) + '\n…（输出已截断）' : s;
}

export function detectJavaClass(source) {
  const m = /public\s+(?:final\s+|abstract\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(source);
  if (m && /public\s+static\s+void\s+main\s*\(/.test(source)) return m[1];
  return 'Main';
}

function redactWorkdir(text, dir) {
  // The host work directory is unique to this invocation. A literal "/work"
  // in program output, on the other hand, may just be part of a word or URL.
  return text.replaceAll(dir + path.sep, '').replaceAll(dir, '');
}

function diagnostic(text, dir) {
  let result = redactWorkdir(text, dir);
  if (sandboxMode() === 'docker') {
    result = result.replace(/(^|[\s"'(=])\/work(?:\/|(?=$|[\s"'):]))/gm, '$1');
  }
  return clip(result).trim();
}

// The local tracer is a parent of the JVM running the submitted program. Stop
// this run's tree while its root still exists, never all processes named java.
async function stopLocalTree(child) {
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot, 'System32', 'taskkill.exe');
    await promisify(execFile)(taskkill, ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, timeout: 5000 });
  } else {
    // detached starts a new process group on POSIX. The parent server and
    // concurrently running programs are in different groups.
    process.kill(-child.pid, 'SIGKILL');
  }
}

function spawnCapture(cmd, args, opts = {}) {
  const { timeoutMs = 15000, phase, cwd, env, onTimeout, localTree = false } = opts;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd, env: env || process.env, stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true, detached: localTree && process.platform !== 'win32',
      });
    } catch (err) {
      resolve({ code: null, stdout: '', stderr: String(err), timedOut: false, spawnError: err.code || String(err) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let termination;
    let spawnError;
    child.stdout.setEncoding('utf8').on('data', (d) => { if (stdout.length < MAX_OUTPUT * 2) stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { if (stderr.length < MAX_OUTPUT * 2) stderr += d; });
    async function terminate() {
      try {
        if (localTree) await stopLocalTree(child);
        else {
          if (onTimeout) await onTimeout();
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
        return true;
      } catch (err) {
        console.warn('[run termination]', phase, err.code || 'failed');
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        return false;
      }
    }
    const timer = setTimeout(() => { termination = terminate(); }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      spawnError = err.code || String(err);
      stderr += String(err);
    });
    child.on('close', async (code, signal) => {
      clearTimeout(timer);
      // close can race the tree killer (and docker kill). Do not release the
      // run directory or concurrency slot until that command has finished.
      const terminated = await termination;
      resolve({ code, signal, stdout, stderr, timedOut: !!termination, terminated, phase, timeoutMs, spawnError });
    });
  });
}

async function prepareWorkdir() {
  await mkdir(WORK_ROOT, { recursive: true });
  const dir = await mkdtemp(path.join(WORK_ROOT, 'run-'));
  await chmod(dir, 0o777);
  return dir;
}

function outPath(dir) {
  return path.join(dir, 'trace.json');
}

export function timeoutMessage({phase, timeoutMs, terminated = true}) {
  return phase + '超时（限制 ' + timeoutMs / 1000 + ' 秒），' +
    (terminated ? '已终止。' : '无法确认所有进程已终止，请检查运行环境。');
}

async function stopContainer(name) {
  const result = await spawnCapture('docker', ['kill', name], { timeoutMs: 3000 });
  if (result.code !== 0) throw new Error('docker kill failed');
}

async function collectResult(language, dir, res, started) {
  const durationMs = Math.round(performance.now() - started);
  const stdout = clip(redactWorkdir(res.stdout, dir)).replace(/\r?\n$/, '');
  const stderr = diagnostic(res.stderr, dir);
  let rawTrace = null;
  try { rawTrace = JSON.parse(await readFile(outPath(dir), 'utf8')); } catch {}

  if (res.spawnError === 'ENOENT') {
    if (sandboxMode() === 'local') return { ok:false, durationMs, error:language==='java'
      ? '未找到 JDK，请配置 JAVA_HOME 或将 javac、java 加入 PATH。'
      : '未找到 Python，请通过 MEMVIZ_PYTHON 指定解释器。' };
    return { ok: false, durationMs, stdout: '', error: '找不到 docker 命令；请安装 Docker，或以 MEMVIZ_SANDBOX=local 仅在本机调试运行。' };
  }
  if (res.timedOut) {
    return { ok: false, durationMs, stdout, error: timeoutMessage(res) };
  }
  if (res.code === 0 && rawTrace && rawTrace.steps) {
    const noise = /^(traced\s+\S+:\s+\d+\s+steps|steps=\d+)/;
    const cleanErr = stderr.split('\n').filter((l) => l.trim() && !noise.test(l.trim())).join('\n').trim();
    return { ok: true, durationMs, stdout, stderr: cleanErr, trace: rawTrace };
  }

  let message = stderr || stdout || '运行失败（sandbox exit ' + res.code + '）';
  if (/Unable to find image|manifest unknown|pull access denied|No such image/i.test(message)) {
    message = `沙箱镜像不可用（${DEFAULT_IMAGES[language] || language}）。请先执行 docker pull ${DEFAULT_IMAGES[language] || ''} 或通过环境变量指定本地镜像。\n\n` + message;
  }
  if (rawTrace?.steps && res.code !== 0) {
    return { ok: false, durationMs, stdout, stderr: message, error: message, exitCode: rawTrace.meta?.exitCode, partialTrace: rawTrace };
  }
  return { ok: false, durationMs, stdout, stderr: message, error: message };
}

export async function runAdapter({ language, source }) {
  const mode = sandboxMode();
  const started = performance.now();
  const dir = await prepareWorkdir();
  const name = 'memviz_' + crypto.randomBytes(5).toString('hex');
  try {
    if (language === 'python') {
      await writeFile(path.join(dir, 'main.py'), source, { encoding: 'utf8', mode: 0o644 });
      let res;
      if (mode === 'local') {
        res = await spawnCapture(process.env.MEMVIZ_PYTHON || (process.platform==='win32'?'python':'python3'), [
          PY_ADAPTER, '--source', path.join(dir, 'main.py'), '--out', outPath(dir),
          '--max-steps', '400', '--timeout', '8',
        ], { cwd: dir, localTree: true, phase: '本地 Python 追踪', timeoutMs: 12000, env: { ...process.env, PYTHONIOENCODING:'utf-8' } });
      } else {
        const image = DEFAULT_IMAGES.python;
        res = await spawnCapture('docker', [
          'run', '--rm', '--name', name,
          '--network=none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
          '--pids-limit', '64', '--memory', '256m', '--memory-swap', '256m', '--cpus', '0.5',
          '--user', '65534:65534',
          '--tmpfs', '/tmp:rw,nosuid,nodev,size=32m',
          '-v', `${dir}:/work:rw`,
          '-v', `${PY_ADAPTER}:/adapter/adapter.py:ro`,
          '-e', 'PYTHONDONTWRITEBYTECODE=1',
          '-w', '/work', image,
          'python3', '-I', '/adapter/adapter.py',
          '--source', '/work/main.py', '--out', '/work/trace.json',
          '--max-steps', '400', '--timeout', '8',
        ], {
          phase: 'Python 容器运行', timeoutMs: 14000,
          onTimeout: () => stopContainer(name),
        });
      }
      return await collectResult('python', dir, res, started);
    }

    if (language === 'java') {
      const cls = detectJavaClass(source);
      await writeFile(path.join(dir, cls + '.java'), source, { encoding: 'utf8', mode: 0o644 });
      let res;
      if (mode === 'local') {
        const bin = cmd => process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME,'bin',cmd) : cmd;
        const sources = path.join(JAVA_ADAPTER_SRC,'memviz');
        const files = (await readdir(sources)).filter(f=>f.endsWith('.java')).map(f=>path.join(sources,f));
        const modules = ['--add-modules','jdk.jdi'];
        res = await spawnCapture(bin('javac'), [...modules,'-encoding','UTF-8','-d','adapter',...files],
          { cwd:dir, localTree:true, phase:'本地 Java 适配器编译', timeoutMs:12000 });
        if (res.code===0 && !res.timedOut) {
          res = await spawnCapture(bin('java'), [...modules,'-Dfile.encoding=UTF-8','-Dstdout.encoding=UTF-8','-Dstderr.encoding=UTF-8','-Djava.io.tmpdir='+dir,
            '-cp','adapter','memviz.Tracer','--source',cls+'.java','--out','trace.json','--max-steps','400'],
            { cwd:dir, localTree:true, phase:'本地 Java 追踪', timeoutMs:20000 });
        }
      } else {
        const image = DEFAULT_IMAGES.java;
        res = await spawnCapture('docker', [
          'run', '--rm', '--name', name,
          '--network=none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
          '--pids-limit', '128', '--memory', '512m', '--memory-swap', '512m', '--cpus', '1',
          '--user', '65534:65534',
          '--tmpfs', '/tmp:rw,nosuid,nodev,size=128m',
          '-v', `${dir}:/work:rw`,
          '-v', `${JAVA_ADAPTER_SRC}:/adapter-src:ro`,
          '-w', '/work', image,
          'sh', '-c',
          // javac creates nested directories owned by uid 65534. Keep them
          // on the container tmpfs so an unprivileged host can remove /work.
          `set -e
mkdir -p /tmp/adapter
javac --add-modules jdk.jdi -encoding UTF-8 -d /tmp/adapter $(find /adapter-src -name '*.java')
java --add-modules jdk.jdi -cp /tmp/adapter memviz.Tracer --source /work/${cls}.java --out /work/trace.json --max-steps 400`,
        ], {
          phase: 'Java 容器编译和运行', timeoutMs: javaDockerMs,
          onTimeout: () => stopContainer(name),
        });
      }
      return await collectResult('java', dir, res, started);
    }

    return { ok: false, error: '不支持的语言（当前支持 python / java）', durationMs: Math.round(performance.now() - started) };
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
      .catch(err => console.warn('[work cleanup]', path.basename(dir), err.code || 'failed'));
  }
}
