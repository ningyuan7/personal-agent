import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, realpathSync,
  statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export const MAX_SANDBOX_FILE_BYTES = 256 * 1024;
export const MAX_SANDBOX_SCRIPT_BYTES = 64 * 1024;

const SYSTEM_ENV_ALLOWLIST = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP',
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH',
  'TERM', 'LANG', 'LC_ALL', 'NO_COLOR', 'TZ', 'NODE_EXTRA_CA_CERTS',
]);

const SCRIPT_ENV_ALLOWLIST = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP',
]);

const SENSITIVE_DIRS = new Set(['.git', '.ssh', '.aws', '.gnupg']);

const SENSITIVE_SEGMENT_PATTERNS = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|jks|kdbx)$/i,
  /^id_(rsa|ed25519|ecdsa)(\.pub)?$/i,
  /^agent\.sqlite(-wal|-shm)?$/i,
  /(^|[._-])(secret|secrets|credential|credentials|password|passwd|private[_-]?key)([._-]|$)/i,
];

const SECRET_CONTENT_RULES = [
  ['openai_key', /\bsk-[A-Za-z0-9_-]{16,}\b/],
  ['github_token', /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
  ['google_api_key', /\bAIza[0-9A-Za-z_-]{20,}\b/],
  ['aws_access_key', /\bAKIA[0-9A-Z]{16}\b/],
  ['private_key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ['bearer_token', /\bBearer\s+[A-Za-z0-9._-]{20,}\b/],
];

function isInsideRoot(root, target) {
  const loc = relative(root, target);
  return Boolean(loc) && !isAbsolute(loc) && loc !== '..' && !loc.startsWith('..' + sep);
}

/**
 * 为指定会话准备并校验独立的沙箱工作目录。
 */
export function prepareSandboxDir(stateDir, piSessionId) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(piSessionId)) {
    throw new Error('会话沙箱 ID 格式无效');
  }
  const target = resolve(stateDir, 'sandbox', piSessionId);
  mkdirSync(target, { recursive: true });
  return realpathSync(target);
}

/**
 * 构建隔离后的子进程环境变量，剥离未授权的宿主机密钥。
 */
export function buildSandboxedEnv(baseEnv = process.env, extraEnv = {}, { passthrough = [] } = {}) {
  const passthroughRaw = [
    ...(baseEnv.PERSONAL_AGENT_PASSTHROUGH_ENV || '').split(','),
    ...passthrough,
  ]
    .map(name => name.trim())
    .filter(Boolean);
  const allowExact = new Set(passthroughRaw);
  const allowUpper = new Set(passthroughRaw.map(name => name.toUpperCase()));

  const result = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      SYSTEM_ENV_ALLOWLIST.has(upper) ||
      upper.startsWith('PERSONAL_AGENT_') ||
      upper.startsWith('PI_') ||
      allowExact.has(key) ||
      allowUpper.has(upper)
    ) {
      result[key] = value;
    }
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

/**
 * 判断相对路径或文件名是否命中敏感文件/目录黑名单。
 */
export function isSensitiveFilename(filePath) {
  const segments = String(filePath).replace(/\\/g, '/').split('/').filter(Boolean);
  for (const seg of segments) {
    if (SENSITIVE_DIRS.has(seg.toLowerCase())) return true;
    if (SENSITIVE_SEGMENT_PATTERNS.some(pattern => pattern.test(seg))) return true;
  }
  return false;
}

/**
 * 解析并校验会话沙箱工作区内的相对路径，阻止越权与敏感文件读写。
 */
export function resolveSandboxPath(sandboxDir, relPath, { forWrite = false } = {}) {
  if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\0') || isAbsolute(relPath)) {
    throw new Error('沙箱文件路径无效，仅允许使用相对路径');
  }
  if (isSensitiveFilename(relPath)) {
    throw new Error('禁止在沙箱中访问或写入敏感文件名');
  }

  mkdirSync(sandboxDir, { recursive: true });
  const root = realpathSync(sandboxDir);
  const candidate = resolve(root, relPath);
  if (!isInsideRoot(root, candidate)) {
    throw new Error('路径越权：禁止访问沙箱目录之外的文件');
  }

  // 逐级检查已存在的祖先目录是否通过软链接跳出沙箱根目录。
  let probe = dirname(candidate);
  while (probe && probe !== root) {
    if (existsSync(probe)) {
      const realProbe = realpathSync(probe);
      if (realProbe !== root && !isInsideRoot(root, realProbe)) {
        throw new Error('路径越权：检测到逃逸沙箱的符号链接');
      }
      break;
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  if (forWrite) {
    const parentDir = dirname(candidate);
    mkdirSync(parentDir, { recursive: true });
    const realParent = realpathSync(parentDir);
    if (realParent !== root && !isInsideRoot(root, realParent)) {
      throw new Error('路径越权：父目录超出沙箱范围');
    }
    if (existsSync(candidate)) {
      if (lstatSync(candidate).isSymbolicLink()) {
        throw new Error('路径越权：禁止通过符号链接写入文件');
      }
      const realTarget = realpathSync(candidate);
      if (!isInsideRoot(root, realTarget)) {
        throw new Error('路径越权：目标文件超出沙箱范围');
      }
    }
    return candidate;
  }

  const realTarget = realpathSync(candidate);
  if (!isInsideRoot(root, realTarget)) {
    throw new Error('路径越权：禁止访问沙箱目录之外的文件');
  }
  return realTarget;
}

/**
 * 安全读取沙箱工作区内的文本文件（上限 256 KB）。
 */
export function readSandboxFile(sandboxDir, relPath) {
  const path = resolveSandboxPath(sandboxDir, relPath, { forWrite: false });
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > MAX_SANDBOX_FILE_BYTES) {
    throw new Error('沙箱文件必须是普通文件，且大小不得超过 256 KB');
  }
  return {
    path: relPath,
    text: new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)),
  };
}

/**
 * 安全写入沙箱工作区内的文本文件（上限 256 KB）。
 */
export function writeSandboxFile(sandboxDir, relPath, content) {
  if (typeof content !== 'string') throw new Error('文件内容必须是字符串');
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length > MAX_SANDBOX_FILE_BYTES) {
    throw new Error('沙箱文件大小不得超过 256 KB');
  }
  const path = resolveSandboxPath(sandboxDir, relPath, { forWrite: true });
  writeFileSync(path, bytes);
  return { saved: true, path: relPath, bytes: bytes.length };
}

/**
 * 使用 Node.js 24 原生 --permission 模型在隔离沙箱中执行临时 ESM 脚本。
 */
export async function runSandboxedScript(code, {
  sandboxDir,
  notesDir,
  timeoutMs = 5_000,
  maxOutputBytes = 32_000,
} = {}) {
  if (typeof code !== 'string' || !code.trim()) {
    throw new Error('沙箱脚本内容不能为空');
  }
  if (Buffer.byteLength(code, 'utf8') > MAX_SANDBOX_SCRIPT_BYTES) {
    throw new Error('沙箱脚本大小不能超过 64 KB');
  }
  const clampedTimeout = Math.min(15_000, Math.max(500, Number(timeoutMs) || 5_000));

  mkdirSync(sandboxDir, { recursive: true });
  const realSandbox = realpathSync(sandboxDir);
  const realNotes = notesDir && existsSync(notesDir) ? realpathSync(notesDir) : null;

  const scriptName = `.sandbox-run-${randomUUID()}.mjs`;
  const scriptPath = resolve(realSandbox, scriptName);
  writeFileSync(scriptPath, code, 'utf8');

  const scriptEnv = { SANDBOX_DIR: realSandbox };
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && SCRIPT_ENV_ALLOWLIST.has(key.toUpperCase())) {
      scriptEnv[key] = value;
    }
  }
  if (realNotes) scriptEnv.NOTES_DIR = realNotes;

  const args = [
    '--permission',
    '--max-old-space-size=128',
    `--allow-fs-read=${realSandbox}`,
    `--allow-fs-write=${realSandbox}`,
  ];
  if (realNotes) args.push(`--allow-fs-read=${realNotes}`);
  args.push(scriptPath);

  const startedAt = Date.now();
  try {
    return await new Promise(resolveRun => {
      const child = spawn(process.execPath, args, {
        cwd: realSandbox,
        env: scriptEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const appendBounded = (prev, chunk) => {
        if (prev.length >= maxOutputBytes) return prev;
        return (prev + chunk).slice(0, maxOutputBytes);
      };

      child.stdout.setEncoding('utf8').on('data', chunk => {
        stdout = appendBounded(stdout, chunk);
      });
      child.stderr.setEncoding('utf8').on('data', chunk => {
        stderr = appendBounded(stderr, chunk);
      });

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, clampedTimeout);
      timer.unref();

      child.on('error', err => {
        clearTimeout(timer);
        resolveRun({
          ok: false,
          exitCode: 1,
          timedOut,
          stdout,
          stderr: appendBounded(stderr, err.message),
          durationMs: Date.now() - startedAt,
        });
      });

      child.on('close', code => {
        clearTimeout(timer);
        resolveRun({
          ok: code === 0 && !timedOut,
          exitCode: code ?? (timedOut ? 1 : 0),
          timedOut,
          stdout,
          stderr,
          durationMs: Date.now() - startedAt,
        });
      });
    });
  } finally {
    try {
      unlinkSync(scriptPath);
    } catch {
      // Ignore cleanup error if file was removed inside sandbox.
    }
  }
}

/**
 * 扫描外发参数或文本中的疑似凭据泄密模式，仅返回类别名不回显明文。
 */
export function scanSensitiveContent(text) {
  const source = typeof text === 'string' ? text : String(text ?? '');
  const findings = [];
  for (const [label, pattern] of SECRET_CONTENT_RULES) {
    if (pattern.test(source)) findings.push(label);
  }
  return { leaked: findings.length > 0, findings };
}
