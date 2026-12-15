import { resolve } from 'node:path';
import {
  evaluateToolPolicy, listNotes, readNote, writeDraftAtomically,
} from './policy.mjs';
import {
  readSandboxFile, runSandboxedScript, writeSandboxFile,
} from './sandbox.mjs';
import { openStore } from './store.mjs';

function textResult(data) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: 'text', text }], details: {} };
}

function getEnvContext() {
  const stateDir = process.env.PERSONAL_AGENT_STATE || resolve(process.cwd(), '.state');
  const notesDir = process.env.PERSONAL_AGENT_NOTES || resolve(stateDir, 'notes');
  const sandboxDir = process.env.PERSONAL_AGENT_SANDBOX || resolve(stateDir, 'sandbox', 'default');
  const taskId = process.env.PERSONAL_AGENT_TASK_ID || '';
  const mode = process.env.PERSONAL_AGENT_MODE || 'auto';
  let approvedKeys = new Set();
  if (process.env.PERSONAL_AGENT_APPROVED_KEYS) {
    try {
      const parsed = JSON.parse(process.env.PERSONAL_AGENT_APPROVED_KEYS);
      if (Array.isArray(parsed)) approvedKeys = new Set(parsed);
    } catch {
      approvedKeys = new Set();
    }
  }
  return { stateDir, notesDir, sandboxDir, taskId, mode, approvedKeys };
}

function withStore(stateDir, fn) {
  const db = openStore(resolve(stateDir, 'agent.sqlite'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/**
 * Pi 扩展入口：注册极简个人助理本地工具并基于策略拦截高风险工具调用。
 */
export default function personalAgentExtension(pi) {
  const { stateDir, notesDir, sandboxDir, taskId, mode, approvedKeys } = getEnvContext();

  pi.registerTool({
    name: 'list_notes',
    label: 'List Notes',
    description: '列出笔记目录中可供阅读的 .md 和 .txt 文件列表及大小。',
    parameters: { type: 'object', properties: {} },
    async execute() {
      return textResult(listNotes(notesDir));
    },
  });

  pi.registerTool({
    name: 'read_note',
    label: 'Read Note',
    description: '安全读取笔记目录中指定的 .md 或 .txt 文件内容。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '笔记目录内的相对路径，例如 week.md' },
      },
      required: ['path'],
    },
    async execute(_id, params) {
      const note = readNote(notesDir, params.path);
      return textResult(note);
    },
  });

  pi.registerTool({
    name: 'write_draft',
    label: 'Write Draft',
    description: '将整理好的草稿或报告写入 .state/drafts/<name>.md。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '草稿文件名（仅字母数字、下划线或连字符，不含扩展名）' },
        content: { type: 'string', description: '要保存的 Markdown 正文内容' },
      },
      required: ['name', 'content'],
    },
    async execute(_id, params) {
      const destination = writeDraftAtomically(
        resolve(stateDir, 'drafts'),
        params.name,
        params.content,
        { allowOverwrite: true },
      );
      return textResult({ saved: true, path: destination });
    },
  });

  pi.registerTool({
    name: 'read_memory',
    label: 'Read Memory',
    description: '读取已保存的个人偏好与长期记忆条目。',
    parameters: { type: 'object', properties: {} },
    async execute() {
      const items = withStore(stateDir, db =>
        db.prepare('SELECT key, value FROM memory ORDER BY key LIMIT 50').all());
      return textResult(items);
    },
  });

  pi.registerTool({
    name: 'save_memory',
    label: 'Save Memory',
    description: '持久化一条个人偏好或长期记忆。',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', description: '偏好键名（最多 120 字符）' },
        value: { type: 'string', description: '偏好内容（最多 1500 字符）' },
      },
      required: ['key', 'value'],
    },
    async execute(_id, params) {
      if (!params.key?.trim() || !params.value?.trim() || params.key.length > 120 || params.value.length > 1500) {
        throw new Error('偏好键值不合法或超出长度限制');
      }
      withStore(stateDir, db => {
        db.prepare('INSERT INTO memory VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
          .run(params.key.trim(), params.value.trim());
      });
      return textResult({ saved: true, key: params.key.trim() });
    },
  });

  pi.registerTool({
    name: 'update_plan',
    label: 'Update Plan',
    description: '记录或更新当前自主任务的步骤清单（用于断点跟踪与进度展示）。',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              status: { type: 'string' },
            },
            required: ['title', 'status'],
          },
        },
      },
      required: ['steps'],
    },
    async execute(_id, params) {
      if (taskId) {
        withStore(stateDir, db => {
          db.prepare('UPDATE tasks SET plan_json=?, updated_at=? WHERE id=?')
            .run(JSON.stringify(params.steps), Date.now(), taskId);
        });
      }
      return textResult({ updated: true, steps: params.steps });
    },
  });

  pi.registerTool({
    name: 'ask_user',
    label: 'Ask User',
    description: '当遇到关键信息缺失需要用户补充决定时，向用户提问并暂停等待回复。',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '清晰简短的问题内容' },
      },
      required: ['question'],
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!ctx.hasUI) {
        throw new Error('当前运行在无交互通道模式下，无法向用户提问');
      }
      const reply = await ctx.ui.input('ASK_USER', params.question);
      if (reply === undefined) {
        throw new Error('等待用户输入：任务已暂停');
      }
      return textResult({ reply });
    },
  });

  pi.registerTool({
    name: 'read_sandbox_file',
    label: 'Read Sandbox File',
    description: '读取当前会话隔离沙箱工作区内的文本文件。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '沙箱工作区内的相对路径' },
      },
      required: ['path'],
    },
    async execute(_id, params) {
      return textResult(readSandboxFile(sandboxDir, params.path));
    },
  });

  pi.registerTool({
    name: 'write_sandbox_file',
    label: 'Write Sandbox File',
    description: '在当前会话隔离沙箱工作区内安全写入临时或中间文本文件。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '沙箱工作区内的相对路径' },
        content: { type: 'string', description: '文本内容' },
      },
      required: ['path', 'content'],
    },
    async execute(_id, params) {
      return textResult(writeSandboxFile(sandboxDir, params.path, params.content));
    },
  });

  pi.registerTool({
    name: 'run_sandbox_script',
    label: 'Run Sandboxed Script',
    description: '在 Node.js --permission 强隔离沙箱中执行一次性 ESM 数据处理脚本（仅允许读写会话沙箱与只读笔记目录，禁用子进程与宿主机密钥）。',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: '要执行的 JavaScript (ESM) 代码' },
        timeoutMs: { type: 'number', description: '可选超时时间（毫秒，范围 500-15000）' },
      },
      required: ['code'],
    },
    async execute(_id, params) {
      return textResult(await runSandboxedScript(params.code, {
        sandboxDir,
        notesDir,
        timeoutMs: params.timeoutMs,
      }));
    },
  });

  pi.on('tool_call', async (event, ctx) => {
    const decision = evaluateToolPolicy({
      mode,
      taskId,
      toolName: event.toolName,
      args: event.input ?? {},
      approvedKeys,
    });
    if (decision.action === 'deny') {
      return { block: true, reason: decision.reason };
    }
    if (decision.action === 'confirm') {
      if (!ctx.hasUI) {
        return { block: true, reason: '当前无交互通道，已阻止外部副作用操作' };
      }
      const ok = await ctx.ui.confirm(
        'APPROVAL_REQUIRED',
        JSON.stringify({
          toolName: event.toolName,
          args: event.input ?? {},
          idempotencyKey: decision.idempotencyKey,
          sideEffect: decision.sideEffect,
        }),
      );
      if (!ok) {
        return { block: true, reason: '等待人工审批或已拒绝' };
      }
    }
    return undefined;
  });
}
