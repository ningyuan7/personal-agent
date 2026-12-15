import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, readSync, realpathSync, renameSync,
  statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { isSensitiveFilename, scanSensitiveContent } from './sandbox.mjs';

export const MAX_NOTES_BYTES = 96_000;
const ALLOWED_NOTE_EXTS = new Set(['.md', '.txt']);
const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

const READ_TOOLS = new Set([
  'list_notes', 'read_note', 'read_memory', 'update_plan', 'ask_user', 'read_sandbox_file',
  'read', 'ls', 'find', 'grep', 'tool_search',
]);

const WRITE_LOCAL_TOOLS = new Set([
  'write_draft', 'save_memory', 'write_sandbox_file', 'run_sandbox_script',
  'write', 'edit',
]);

const READONLY_MCP_PATTERN = /^mcp__[^_]+__(get|list|read|search|fetch)_/i;

function readFileBounded(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const count = readSync(fd, buffer, offset, buffer.length - offset, null);
    if (!count) break;
    offset += count;
  }
  return offset;
}

function resolveNotePath(root, input) {
  const path = realpathSync(resolve(root, input));
  const location = relative(root, path);
  if (
    isAbsolute(input) || !location || isAbsolute(location) ||
    location === '..' || location.startsWith('..' + sep)
  ) {
    throw new Error('只允许读取笔记目录中的 .md 和 .txt 文件');
  }
  if (isSensitiveFilename(input) || isSensitiveFilename(location)) {
    throw new Error('禁止读取敏感文件');
  }
  if (!ALLOWED_NOTE_EXTS.has(extname(path).toLowerCase())) {
    throw new Error('只允许读取笔记目录中的 .md 和 .txt 文件');
  }
  return path;
}

/**
 * 安全读取笔记目录下指定的多个 .md / .txt 文件并生成 UTF-8 快照。
 */
export function snapshotInputs(notesDir, inputs) {
  if (!inputs.length) return [];
  const root = realpathSync(notesDir);
  let total = 0;
  return inputs.map(input => {
    const path = resolveNotePath(root, input);
    const stat = statSync(path);
    if (!stat.isFile() || total + stat.size > MAX_NOTES_BYTES) {
      throw new Error('笔记必须是普通文件，总大小上限为 96 KB');
    }
    const fd = openSync(path, 'r');
    try {
      const buffer = Buffer.alloc(MAX_NOTES_BYTES + 1 - total);
      const bytes = readFileBounded(fd, buffer);
      total += bytes;
      if (total > MAX_NOTES_BYTES) throw new Error('笔记总大小上限为 96 KB');
      return {
        name: input,
        text: new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytes)),
      };
    } finally {
      closeSync(fd);
    }
  });
}

/**
 * 列出笔记目录中所有安全可读的 .md / .txt 文件。
 */
export function listNotes(notesDir) {
  mkdirSync(notesDir, { recursive: true });
  const root = realpathSync(notesDir);
  const results = [];

  function walk(currentDir, prefix) {
    const entries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const candidate = resolve(currentDir, entry.name);
      let real;
      try {
        real = realpathSync(candidate);
      } catch {
        continue;
      }
      const location = relative(root, real);
      if (!location || isAbsolute(location) || location === '..' || location.startsWith('..' + sep)) {
        continue;
      }
      if (isSensitiveFilename(rel) || isSensitiveFilename(location)) {
        continue;
      }
      let stat;
      try {
        stat = statSync(real);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(real, rel);
      } else if (stat.isFile() && ALLOWED_NOTE_EXTS.has(extname(real).toLowerCase())) {
        results.push({ name: rel, bytes: stat.size });
      }
    }
  }

  walk(root, '');
  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}

/**
 * 读取笔记目录中的单个 .md / .txt 文件。
 */
export function readNote(notesDir, relPath) {
  return snapshotInputs(notesDir, [relPath])[0];
}

/**
 * 原子写出草稿文件。默认不允许覆盖已有不同内容的导出文件。
 */
export function writeDraftAtomically(draftsDir, name, content, { allowOverwrite = false } = {}) {
  if (!NAME_PATTERN.test(name)) throw new Error('任务 ID 格式无效');
  mkdirSync(draftsDir, { recursive: true });
  const destination = resolve(draftsDir, `${name}.md`);
  const temporary = resolve(draftsDir, `.${randomUUID()}.tmp`);
  const text = content.endsWith('\n') ? content : `${content}\n`;
  const bytes = Buffer.from(text, 'utf8');
  const fd = openSync(temporary, 'wx');
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (allowOverwrite) {
      renameSync(temporary, destination);
    } else {
      try {
        linkSync(temporary, destination);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (!lstatSync(destination).isFile() || !readFileSync(destination).equals(bytes)) {
          throw new Error('目标已存在且内容不同，已停止导出');
        }
      }
    }
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      // renameSync succeeded or temp was not created.
    }
  }
  return destination;
}

/**
 * 递归按字典序稳定序列化 JSON，用于计算幂等键。
 */
export function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => canonicalStringify(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  const entries = keys
    .filter(k => value[k] !== undefined)
    .map(k => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`);
  return `{${entries.join(',')}}`;
}

/**
 * 根据任务 ID、工具名与规范化参数生成稳定的 16 位幂等键。
 */
export function computeIdempotencyKey(taskId, toolName, args = {}) {
  const payload = `${taskId}:${toolName}:${canonicalStringify(args)}`;
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/**
 * 将工具按副作用等级分类为 read / write_local / write_external。
 */
export function classifyTool(toolName) {
  if (READ_TOOLS.has(toolName) || READONLY_MCP_PATTERN.test(toolName)) return 'read';
  if (WRITE_LOCAL_TOOLS.has(toolName)) return 'write_local';
  return 'write_external';
}

/**
 * 评估当前模式下的工具调用权限与审批要求。
 */
export function evaluateToolPolicy({ mode = 'auto', taskId, toolName, args = {}, approvedKeys = new Set() }) {
  const sideEffect = classifyTool(toolName);
  const idempotencyKey = computeIdempotencyKey(taskId ?? 'no-task', toolName, args);

  if (mode === 'plan' && sideEffect !== 'read') {
    return {
      action: 'deny',
      reason: 'Plan 模式仅允许只读操作',
      sideEffect,
      idempotencyKey,
    };
  }
  if (sideEffect === 'write_external') {
    const dlp = scanSensitiveContent(canonicalStringify(args));
    if (dlp.leaked) {
      return {
        action: 'deny',
        reason: `检测到外发内容包含疑似敏感凭据（${dlp.findings.join(', ')}），已由防泄密沙箱拦截`,
        sideEffect,
        idempotencyKey,
      };
    }
    if (approvedKeys.has(idempotencyKey)) {
      return { action: 'allow', sideEffect, idempotencyKey };
    }
    return {
      action: 'confirm',
      reason: '外部副作用操作需要人工确认',
      sideEffect,
      idempotencyKey,
    };
  }
  return { action: 'allow', sideEffect, idempotencyKey };
}
