import { createHash, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { isSensitiveFilename, scanSensitiveContent } from './sandbox.mjs';
import { ensureSession, getSteps, resolveWaitingTask, setSessionMode, submit } from './store.mjs';

const FILE_PATTERN = /\[文件[:：]([^\]\r\n]+)\]/gu;
const SEND_LEASE_MS = 120_000;
const MAX_SEND_ATTEMPTS = 3;

const CANCEL_WORDS = new Set(['取消', '不用了', '算了', '终止', '放弃', 'cancel']);
const APPROVE_WORDS = new Set(['同意', '确认', '批准', '通过', '可以', '好', '好的', '行', 'ok', 'yes', 'y']);
const REJECT_WORDS = new Set(['拒绝', '不同意', '取消', '算了', '不要', '不发', '终止', 'no', 'n']);

const PLAN_SWITCH_PATTERNS = [
  /^(?:请|帮我)?(?:切换|切到|切为|切入|进入|开启|打开|改成|改为|设为|启用)(?:成|为|到)?(?:只读|规划|plan)(?:模式)?$/u,
  /^(?:只读模式|规划模式|plan模式|plan\s*mode)$/u,
];
const AUTO_SWITCH_PATTERNS = [
  /^(?:请|帮我)?(?:切换|切回|切到|切为|恢复|回到|改成|改为|设为|启用)(?:成|为|到)?(?:自动|正常|执行|读写|默认|auto)(?:模式)?$/u,
  /^(?:请|帮我)?(?:退出|关闭|取消)(?:只读|规划|plan)(?:模式)?$/u,
  /^(?:自动模式|正常模式|读写模式|auto模式|auto\s*mode)$/u,
];
const QUERY_MODE_PATTERNS = [
  /^(?:现在|当前|目前)?(?:是)?(?:什么|哪个)模式$/u,
  /^(?:查看|查一下|看看)?当前模式$/u,
];
const FILES_PATTERNS = [
  /^(?:查看|查一下|看看|列出)?(?:授权目录里?)?(?:有)?(?:哪些|什么)(?:笔记|文件)$/u,
  /^(?:笔记列表|文件列表)$/u,
];
const HELP_PATTERNS = [
  /^(?:帮助|怎么用|使用说明|指令列表|支持哪些操作)$/u,
];

function normalizeIntentWord(text) {
  return String(text || '').trim().replace(/[。！？!.,，\s]+$/u, '').toLowerCase();
}

function parseNaturalCommand(text) {
  const word = normalizeIntentWord(text);
  if (!word) return null;
  if (PLAN_SWITCH_PATTERNS.some(re => re.test(word))) return { type: 'set_mode', mode: 'plan' };
  if (AUTO_SWITCH_PATTERNS.some(re => re.test(word))) return { type: 'set_mode', mode: 'auto' };
  if (QUERY_MODE_PATTERNS.some(re => re.test(word))) return { type: 'query_mode' };
  if (FILES_PATTERNS.some(re => re.test(word))) return { type: 'files' };
  if (HELP_PATTERNS.some(re => re.test(word))) return { type: 'help' };
  return null;
}

function formatModeSwitchReply(mode) {
  return mode === 'plan'
    ? '已切换为只读 plan 模式：仅允许读取与分析，禁止写入草稿、记忆或外部操作。想恢复直接说「切回正常模式」即可。'
    : '已切回正常 auto 模式：可读写草稿、记忆与运行沙箱脚本，外部副作用仍需你确认。';
}

function formatCurrentModeReply(mode) {
  const desc = mode === 'plan' ? '只读 plan 模式（仅读取与分析）' : '正常 auto 模式（可读写本地与执行脚本）';
  return `当前模式：${desc}。\n可随时说「切换只读模式」或「切回正常模式」。`;
}

const HELP_TEXT = [
  'Personal Agent 微信口语使用指南：',
  '- 直接发文字交代任务，或用 [文件:相对路径.md] 引用笔记',
  '- 查看文件：直接说「有哪些文件」或「文件列表」',
  '- 切换模式：说「切换只读模式」/「切回正常模式」/「现在是什么模式」',
  '- 遇到追问：直接回复内容即可；说「取消」可终止当前任务',
  '- 遇到审批：直接回复「同意」或「拒绝」即可',
  '（向下兼容斜杠指令：/files、/mode、/cancel、/approve、/reject、/reply、/steps、/result）',
].join('\n');

function digest(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function parseJsonSafe(text, fallback = null) {
  if (!text) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function parseTaskRequest(text) {
  const inputs = [];
  const request = text.replace(FILE_PATTERN, (_, name) => {
    const path = name.trim().replaceAll('\\', '/');
    if (
      !/\.(md|txt)$/iu.test(path) ||
      /[:*?<>|"\p{Cc}]/u.test(path) ||
      path.split('/').some(part => !part || part.startsWith('.') || /[. ]$/.test(part)) ||
      isSensitiveFilename(path)
    ) {
      throw new Error('请使用授权目录下的安全 .md 或 .txt 相对路径，例如 [文件:周报/本周.md]。');
    }
    inputs.push(path);
    return `「${path}」`;
  }).trim();
  if (!request || request.length > 12_000 || inputs.length > 16 || /\[文件[:：]/u.test(request)) {
    throw new Error('输入无效。请发送 12,000 字符以内的任务，或发送 /help 查看说明。');
  }
  return { request, inputs: [...new Set(inputs)] };
}

/**
 * 列出授权笔记目录下的可用 .md / .txt 文件，自动跳过隐藏目录与敏感文件名。
 */
export function listSafeNotes(notesDir) {
  const files = [];
  const pending = [{ path: '', depth: 0 }];
  let directories = 0;
  while (pending.length && files.length < 40 && directories++ < 40) {
    const { path, depth } = pending.shift();
    for (const item of readdirSync(resolve(notesDir, path), { withFileTypes: true })) {
      if (item.name.startsWith('.') || item.isSymbolicLink()) continue;
      const next = path ? `${path}/${item.name}` : item.name;
      if (isSensitiveFilename(next)) continue;
      if (item.isDirectory() && depth < 3 && pending.length < 40) {
        pending.push({ path: next, depth: depth + 1 });
      }
      if (item.isFile() && /\.(md|txt)$/iu.test(item.name)) {
        files.push(next);
      }
      if (files.length >= 40) break;
    }
  }
  return files.length ? `可用文件（最多列出 40 项）\n${files.sort().join('\n')}` : '授权目录里还没有可用 .md 或 .txt 文件。';
}

/**
 * 清洗微信回复文本并执行外发防泄密扫描（DLP）。
 */
export function formatWechatReply(text, taskId) {
  const raw = typeof text === 'string' ? text : String(text ?? '');
  const dlp = scanSensitiveContent(raw);
  if (dlp.leaked) {
    return '【安全拦截】回复内容触发外发 DLP 防泄密规则（疑似包含凭据/密钥），已阻止发送至微信，请在电脑端检查。';
  }
  const cleaned = raw
    .replace(/\[([^\]]+)\]\(file:\/\/\/[^)]+\)/gu, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const chars = Array.from(cleaned);
  if (chars.length <= 1800) return cleaned || '任务已完成。';
  const tail = taskId
    ? `\n\n完整结果可在电脑端运行 npm run agent -- show ${taskId} 查看。`
    : '\n\n内容较长，已截取。';
  return chars.slice(0, 1700).join('') + tail;
}

function formatApprovalPrompt(task) {
  const pending = parseJsonSafe(task.pending_action, {});
  const isUncertain = pending?.kind === 'uncertain_side_effect';
  const lines = [
    isUncertain ? '【中断恢复确认】' : '【需要人工审批】',
    `任务 ID：${task.id}`,
    `工具/操作：${pending?.toolName || '外部操作'}`,
    ...(pending?.reason ? [`说明：${pending.reason}`] : []),
    '直接回复「同意」或「拒绝」即可（也支持 /approve、/reject）。',
  ];
  if (isUncertain) {
    lines.push(`如确认外部已执行勿重复发送，请回复：/approve ${task.id} --skip-uncertain`);
  }
  return lines.join('\n');
}

function formatInputPrompt(task) {
  const pending = parseJsonSafe(task.pending_action, {});
  const lines = [
    '【需要你的补充信息】',
    pending?.question || '请补充继续执行所需的信息。',
    '直接发消息回复即可（回复「取消」可终止当前任务）。',
    `任务 ID：${task.id}`,
  ];
  return lines.join('\n');
}

function formatTaskResult(task, taskId) {
  if (!task) return '当前微信会话中未找到该任务。';
  if (task.status === 'waiting_approval') return formatApprovalPrompt(task);
  if (task.status === 'waiting_input') return formatInputPrompt(task);
  if (task.status === 'done') return formatWechatReply(task.result || '任务已完成。', taskId);
  if (task.status === 'failed' || task.status === 'cancelled') {
    return formatWechatReply(`任务未完成：${task.error || '执行已终止'}\n任务 ID：${taskId}`, taskId);
  }
  return `任务仍在处理中（${task.status}）。任务 ID：${taskId}`;
}

function formatStepsForWechat(steps, taskId) {
  if (!steps.length) return `任务 ${taskId} 暂无步骤记录。`;
  const recent = steps.slice(-8).map(step => {
    const label = step.tool_name ? `${step.kind}:${step.tool_name}` : step.kind;
    return `#${step.step_index} ${label}`;
  });
  return `任务 ${taskId} 最近步骤：\n${recent.join('\n')}`;
}

/**
 * 创建面向新版安全运行时与审批状态机的腾讯 iLink 微信桥接器。
 */
export function createWechatBridge(db, {
  notesDir,
  account,
  client,
  defaultMode = 'auto',
  maxSteps = 12,
  onReceive,
} = {}) {
  const binding = digest(account.botId, account.owner);
  const session = `wx-${binding.slice(0, 40)}`;

  const insertReply = db.prepare(
    'INSERT OR IGNORE INTO wechat_replies(id,binding,context_token,task_id,text,created_at) VALUES(?,?,?,?,?,?)',
  );
  const queueText = (id, token, taskId, text, now = Date.now()) =>
    insertReply.run(id, binding, token, taskId, text, now);
  const hasReply = db.prepare('SELECT 1 FROM wechat_replies WHERE id=?');
  const findTask = db.prepare('SELECT * FROM tasks WHERE id=? AND session=?');
  const findLatestWaiting = db.prepare(
    'SELECT * FROM tasks WHERE session=? AND status=? ORDER BY seq DESC LIMIT 1',
  );
  const findBlockingWaiting = db.prepare(
    "SELECT id, status FROM tasks WHERE session=? AND status IN ('waiting_approval','waiting_input') ORDER BY seq ASC LIMIT 1",
  );

  function resolveTargetTask(status, candidateId) {
    if (candidateId) {
      const explicit = findTask.get(candidateId, session);
      if (explicit && explicit.status === status) return explicit;
    }
    return findLatestWaiting.get(session, status) ?? null;
  }

  function receive(message) {
    if (
      message?.from_user_id !== account.owner ||
      message.group_id ||
      message.message_type !== 1 ||
      (message.message_state !== undefined && message.message_state !== 2) ||
      typeof message.context_token !== 'string' ||
      !message.context_token
    ) {
      return null;
    }
    const rawId = message.message_id && message.message_id !== '0' ? message.message_id : message.client_id;
    if (typeof rawId !== 'string' || !rawId || !Array.isArray(message.item_list)) return null;
    const text = message.item_list
      .filter(item => item?.type === 1 && typeof item.text_item?.text === 'string')
      .map(item => item.text_item.text)
      .join('\n')
      .trim();
    if (!text) return null;

    const msgKey = digest(binding, rawId).slice(0, 48);
    const taskId = `wx-${msgKey}`;
    if (hasReply.get(taskId) || hasReply.get(`${taskId}-ack`)) return null;

    let immediateReply = null;
    try {
      if (text === '/help') {
        immediateReply = HELP_TEXT;
      } else if (text === '/files') {
        immediateReply = listSafeNotes(notesDir);
      } else if (text === '/mode' || text.startsWith('/mode ')) {
        const arg = text.slice('/mode'.length).trim().toLowerCase();
        if (!arg) {
          const current = ensureSession(db, session, defaultMode);
          immediateReply = formatCurrentModeReply(current.mode);
        } else if (arg === 'plan' || arg === 'auto') {
          setSessionMode(db, session, arg);
          immediateReply = formatModeSwitchReply(arg);
        } else {
          immediateReply = '仅支持切换为只读（plan）或正常（auto）模式。';
        }
      } else if (text.startsWith('/steps ')) {
        const ref = text.slice('/steps '.length).trim();
        const task = findTask.get(ref, session);
        immediateReply = task ? formatStepsForWechat(getSteps(db, ref), ref) : '当前微信会话中未找到该任务。';
      } else if (text.startsWith('/result ')) {
        const ref = text.slice('/result '.length).trim();
        const task = findTask.get(ref, session);
        immediateReply = formatTaskResult(task, ref);
      } else if (text === '/approve' || text.startsWith('/approve ')) {
        const tokens = text.slice('/approve'.length).trim().split(/\s+/).filter(Boolean);
        const skipUncertain = tokens.includes('--skip-uncertain');
        const pos = tokens.filter(tok => tok !== '--skip-uncertain');
        const target = resolveTargetTask('waiting_approval', pos[0]);
        if (!target) {
          immediateReply = '当前没有等待审批的任务。';
        } else {
          const note = (pos[0] === target.id ? pos.slice(1) : pos).join(' ').trim();
          resolveWaitingTask(db, target.id, { action: 'approve', note, skipUncertain });
          queueText(`${target.id}-res-${msgKey.slice(0, 12)}`, message.context_token, target.id, null);
          immediateReply = `已批准任务 ${target.id}，正在继续执行。`;
          queueText(`${taskId}-ack`, message.context_token, null, immediateReply);
          return { task: true, reply: true };
        }
      } else if (text === '/reject' || text.startsWith('/reject ')) {
        const tokens = text.slice('/reject'.length).trim().split(/\s+/).filter(Boolean);
        const continueOnReject = tokens.includes('--continue');
        const pos = tokens.filter(tok => tok !== '--continue');
        const target = resolveTargetTask('waiting_approval', pos[0]);
        if (!target) {
          immediateReply = '当前没有等待审批的任务。';
        } else {
          const note = (pos[0] === target.id ? pos.slice(1) : pos).join(' ').trim();
          const updated = resolveWaitingTask(db, target.id, {
            action: 'reject', note, continueOnReject,
          });
          if (updated.status === 'queued') {
            queueText(`${target.id}-res-${msgKey.slice(0, 12)}`, message.context_token, target.id, null);
            immediateReply = `已拒绝该操作，任务 ${target.id} 将调整方案继续。`;
            queueText(`${taskId}-ack`, message.context_token, null, immediateReply);
            return { task: true, reply: true };
          }
          immediateReply = `已拒绝并终止任务 ${target.id}。`;
          queueText(`${taskId}-ack`, message.context_token, null, immediateReply);
          return { task: true, reply: true };
        }
      } else if (text === '/cancel' || text.startsWith('/cancel ')) {
        const ref = text.slice('/cancel'.length).trim();
        const explicit = ref ? findTask.get(ref, session) : null;
        const target = explicit && (explicit.status === 'waiting_approval' || explicit.status === 'waiting_input')
          ? explicit
          : findBlockingWaiting.get(session);
        if (!target) {
          immediateReply = '当前没有等待处理的挂起任务。';
        } else {
          resolveWaitingTask(db, target.id, { action: 'cancel', note: '用户主动取消' });
          queueText(`${taskId}-ack`, message.context_token, null, `已取消任务 ${target.id}。`);
          return { task: true, reply: true };
        }
      } else if (text.startsWith('/reply ')) {
        const body = text.slice('/reply '.length).trim();
        const parts = body.split(/\s+/);
        const firstToken = parts[0];
        const explicitTask = firstToken ? findTask.get(firstToken, session) : null;
        const target = explicitTask?.status === 'waiting_input'
          ? explicitTask
          : findLatestWaiting.get(session, 'waiting_input');
        if (!target) {
          immediateReply = '当前没有等待补充输入的任务。';
        } else {
          const replyBody = explicitTask?.status === 'waiting_input'
            ? body.slice(firstToken.length).trim()
            : body;
          if (!replyBody) {
            immediateReply = `请提供回复内容，例如：/reply ${target.id} 按周报格式输出`;
          } else {
            resolveWaitingTask(db, target.id, { action: 'reply', note: replyBody });
            queueText(`${target.id}-res-${msgKey.slice(0, 12)}`, message.context_token, target.id, null);
            immediateReply = `已收到补充信息，任务 ${target.id} 继续执行。`;
            queueText(`${taskId}-ack`, message.context_token, null, immediateReply);
            return { task: true, reply: true };
          }
        }
      } else {
        const blocking = findBlockingWaiting.get(session);
        const word = normalizeIntentWord(text);

        if (blocking?.status === 'waiting_input') {
          if (CANCEL_WORDS.has(word)) {
            resolveWaitingTask(db, blocking.id, { action: 'cancel', note: text });
            queueText(`${taskId}-ack`, message.context_token, null, '已取消上一个待回复任务。');
            return { task: true, reply: true };
          }
          resolveWaitingTask(db, blocking.id, { action: 'reply', note: text });
          queueText(`${blocking.id}-res-${msgKey.slice(0, 12)}`, message.context_token, blocking.id, null);
          return { task: true, reply: false };
        }

        if (blocking?.status === 'waiting_approval') {
          if (APPROVE_WORDS.has(word)) {
            resolveWaitingTask(db, blocking.id, { action: 'approve', note: text });
            queueText(`${blocking.id}-res-${msgKey.slice(0, 12)}`, message.context_token, blocking.id, null);
            queueText(`${taskId}-ack`, message.context_token, null, '已确认，正在继续执行。');
            return { task: true, reply: true };
          }
          if (REJECT_WORDS.has(word)) {
            resolveWaitingTask(db, blocking.id, { action: 'reject', note: text });
            queueText(`${taskId}-ack`, message.context_token, null, '已拒绝并终止上一个待审批任务。');
            return { task: true, reply: true };
          }
        }

        const naturalCmd = !blocking ? parseNaturalCommand(text) : null;
        if (naturalCmd?.type === 'set_mode') {
          setSessionMode(db, session, naturalCmd.mode);
          immediateReply = formatModeSwitchReply(naturalCmd.mode);
        } else if (naturalCmd?.type === 'query_mode') {
          const current = ensureSession(db, session, defaultMode);
          immediateReply = formatCurrentModeReply(current.mode);
        } else if (naturalCmd?.type === 'files') {
          immediateReply = listSafeNotes(notesDir);
        } else if (naturalCmd?.type === 'help') {
          immediateReply = HELP_TEXT;
        } else {
          const parsed = parseTaskRequest(text);
          const sessionInfo = ensureSession(db, session, defaultMode);
          submit(db, {
            id: taskId,
            session,
            request: parsed.request,
            inputs: parsed.inputs,
            mode: sessionInfo.mode || defaultMode,
            maxSteps,
            source: 'wechat',
          });
          queueText(taskId, message.context_token, taskId, null);
          if (blocking) {
            queueText(
              `${taskId}-ack`,
              message.context_token,
              null,
              `消息已排入队列，当前前置任务 ${blocking.id} 正等待人工审批，处理完后会自动继续。\n请直接回复「同意」或「拒绝」（也可发 /approve 或 /reject）。`,
            );
            return { task: true, reply: true };
          }
          return { task: true, reply: false };
        }
      }
    } catch (error) {
      immediateReply = error.message;
    }

    if (immediateReply !== null) {
      queueText(`${taskId}-ack`, message.context_token, null, formatWechatReply(immediateReply, taskId));
      return { task: false, reply: true };
    }
    return null;
  }

  async function pollOnce() {
    const cursor = db.prepare('SELECT cursor FROM wechat_cursors WHERE binding=?').get(binding)?.cursor ?? '';
    const update = await client.updates(cursor);
    const events = { task: false, reply: false };
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const message of Array.isArray(update.msgs) ? update.msgs : []) {
        const res = receive(message);
        if (res?.task) events.task = true;
        if (res?.reply) events.reply = true;
      }
      if (typeof update.get_updates_buf === 'string' && update.get_updates_buf) {
        db.prepare('INSERT INTO wechat_cursors VALUES(?,?) ON CONFLICT(binding) DO UPDATE SET cursor=excluded.cursor')
          .run(binding, update.get_updates_buf);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (events.task || events.reply) onReceive?.(events);
    return events;
  }

  const claimReply = db.prepare(
    "UPDATE wechat_replies SET status='sending', lease_token=?, lease_until=?, attempts=attempts+1, dispatch_started=0 " +
    'WHERE id=(SELECT r.id FROM wechat_replies r LEFT JOIN tasks t ON t.id=r.task_id ' +
    "WHERE r.binding=? AND r.status='waiting' " +
    "AND (r.task_id IS NULL OR t.status IN ('done','failed','cancelled','waiting_approval','waiting_input')) " +
    'ORDER BY r.task_id IS NOT NULL, r.rowid LIMIT 1) RETURNING *',
  );
  const finishReply = db.prepare(
    'UPDATE wechat_replies SET status=?, lease_token=NULL, lease_until=NULL ' +
    "WHERE id=? AND status='sending' AND lease_token=? AND lease_until>?",
  );
  const markDispatch = db.prepare(
    "UPDATE wechat_replies SET dispatch_started=1 WHERE id=? AND status='sending' AND lease_token=? AND lease_until>?",
  );
  const recoverExpired = db.prepare(
    "UPDATE wechat_replies SET status=CASE WHEN attempts<? THEN 'waiting' ELSE 'unknown' END, " +
    "lease_token=NULL, lease_until=NULL " +
    "WHERE binding=? AND status='sending' AND (lease_until IS NULL OR lease_until<=?) RETURNING id, task_id, status, context_token",
  );

  function recoverReplies(now) {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of recoverExpired.all(MAX_SEND_ATTEMPTS, binding, now)) {
        if (item.status === 'unknown' && !item.id.endsWith('-status') && !item.id.endsWith('-ack')) {
          const hint = item.task_id ? `可发送 /result ${item.task_id} 重取。` : '请重试原消息。';
          queueText(`${item.id}-status`, item.context_token, null, `消息回传状态未确认。${hint}`, now);
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  async function sendOnce() {
    const now = Date.now();
    recoverReplies(now);
    const reply = claimReply.get(randomUUID(), now + SEND_LEASE_MS, binding);
    if (!reply) return false;
    const task = reply.task_id ? findTask.get(reply.task_id, session) : null;
    const outboundText = reply.text ?? formatTaskResult(task, reply.task_id);
    try {
      if (!markDispatch.run(reply.id, reply.lease_token, Date.now()).changes) {
        return true;
      }
      await client.send(reply.id, outboundText, reply.context_token);
      finishReply.run('accepted', reply.id, reply.lease_token, Date.now());
    } catch (error) {
      if (error.code === 'WECHAT_EXPIRED') throw error;
      finishReply.run('unknown', reply.id, reply.lease_token, Date.now());
      console.error(`微信回传状态未知，可用 /result ${reply.task_id || reply.id} 查询`);
    }
    return true;
  }

  return { session, pollOnce, sendOnce };
}
