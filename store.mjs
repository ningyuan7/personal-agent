import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';

export const LEASE = 15_000;
export const MAX_ATTEMPTS = 3;

const TASK_MIGRATIONS = [
  ['mode', "TEXT NOT NULL DEFAULT 'auto'"],
  ['max_steps', 'INTEGER NOT NULL DEFAULT 12'],
  ['current_step', 'INTEGER NOT NULL DEFAULT 0'],
  ['plan_json', 'TEXT'],
  ['pending_action', 'TEXT'],
  ['source', "TEXT NOT NULL DEFAULT 'cli'"],
  ['updated_at', 'INTEGER'],
];

function runInTransaction(db, fn) {
  if (db.isTransaction) {
    const sp = `sp_${randomUUID().replace(/-/g, '')}`;
    db.exec(`SAVEPOINT ${sp}`);
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // Ignore savepoint rollback errors if outer transaction closed.
      }
      throw error;
    }
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors if transaction already closed.
    }
    throw error;
  }
}

function parseJsonSafe(text, fallback = null) {
  if (text === null || text === undefined) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/**
 * 打开或初始化个人助理 SQLite 存储并执行幂等结构迁移。
 */
export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS tasks (
      seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, session TEXT NOT NULL,
      request TEXT NOT NULL, inputs TEXT NOT NULL, snapshot TEXT, context TEXT,
      status TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
      lease_token TEXT, lease_until INTEGER, result TEXT, error TEXT
    );
    CREATE TABLE IF NOT EXISTS memory (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      pi_session_id TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'auto',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_steps (
      seq INTEGER PRIMARY KEY,
      task_id TEXT NOT NULL,
      step_index INTEGER NOT NULL,
      kind TEXT NOT NULL,
      tool_name TEXT,
      side_effect TEXT,
      idempotency_key TEXT,
      payload TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_steps_task ON task_steps(task_id, seq);
    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      session TEXT NOT NULL,
      request TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'auto',
      interval_ms INTEGER NOT NULL,
      next_run_at INTEGER NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_task_id TEXT
    );
    CREATE TABLE IF NOT EXISTS wechat_cursors (
      binding TEXT PRIMARY KEY,
      cursor TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wechat_replies (
      id TEXT PRIMARY KEY,
      binding TEXT NOT NULL,
      context_token TEXT NOT NULL,
      task_id TEXT,
      text TEXT,
      status TEXT NOT NULL DEFAULT 'waiting',
      attempts INTEGER NOT NULL DEFAULT 0,
      lease_token TEXT,
      lease_until INTEGER,
      dispatch_started INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
  `);

  const existingCols = new Set(db.prepare('PRAGMA table_info(tasks)').all().map(col => col.name));
  for (const [name, definition] of TASK_MIGRATIONS) {
    if (!existingCols.has(name)) {
      db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${definition}`);
    }
  }
  return db;
}

/**
 * 将任意会话名规范化为符合 Pi --session-id 约束的稳定标识符。
 */
export function toPiSessionId(sessionId) {
  const hash = createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 12);
  const safe = String(sessionId)
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return safe ? `s-${safe}-${hash}` : `s-${hash}`;
}

/**
 * 读取或创建逻辑会话与 Pi 持久化会话 ID 的映射（不会覆写已保存的模式）。
 */
export function ensureSession(db, sessionId, defaultMode = 'auto', now = Date.now()) {
  const existing = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
  if (existing) return existing;
  const piSessionId = toPiSessionId(sessionId);
  db.prepare('INSERT INTO sessions(session_id, pi_session_id, mode, updated_at) VALUES(?,?,?,?)')
    .run(sessionId, piSessionId, defaultMode, now);
  return { session_id: sessionId, pi_session_id: piSessionId, mode: defaultMode, updated_at: now };
}

/**
 * 显式切换并持久化会话的运行模式（plan 或 auto）。
 */
export function setSessionMode(db, sessionId, mode, now = Date.now()) {
  if (mode !== 'plan' && mode !== 'auto') {
    throw new Error('仅支持切换为 plan 或 auto 模式');
  }
  ensureSession(db, sessionId, mode, now);
  db.prepare('UPDATE sessions SET mode=?, updated_at=? WHERE session_id=?').run(mode, now, sessionId);
  return db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
}

/**
 * 提交幂等任务。若相同 ID 参数不一致则抛出冲突错误。
 */
export function submit(db, {
  id = randomUUID(), session, request, inputs = [],
  mode = 'auto', maxSteps = 12, source = 'cli', now = Date.now(),
}) {
  const encoded = JSON.stringify(inputs);
  db.prepare(`INSERT INTO tasks(id,session,request,inputs,mode,max_steps,source,updated_at)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
    .run(id, session, request, encoded, mode, maxSteps, source, now);
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  if (row.session !== session || row.request !== request || row.inputs !== encoded) {
    throw new Error('该任务 ID 已用于不同请求');
  }
  return id;
}

/**
 * 原子领取同一会话最早的待处理任务或已过期的运行中任务。
 */
export function claim(db, now = Date.now()) {
  db.prepare(`UPDATE tasks SET status='failed', error='重试次数耗尽',
    lease_token=NULL, lease_until=NULL, updated_at=?
    WHERE status='running' AND lease_until<=? AND attempts>=?`)
    .run(now, now, MAX_ATTEMPTS);
  return db.prepare(`UPDATE tasks SET status='running', attempts=attempts+1,
    lease_token=?, lease_until=?, updated_at=? WHERE seq=(
      SELECT t.seq FROM tasks t
      WHERE (t.status='queued' OR (t.status='running' AND t.lease_until<=?))
        AND NOT EXISTS (SELECT 1 FROM tasks p WHERE p.session=t.session AND p.seq<t.seq
          AND p.status IN ('queued','running','waiting_approval','waiting_input'))
      ORDER BY t.seq LIMIT 1
    ) RETURNING *`).get(randomUUID(), now + LEASE, now, now);
}

/**
 * 带 fencing token 的租约内原子更新，拒绝旧 worker 覆写。
 */
export function updateLease(db, task, sql, values, now = Date.now()) {
  const result = db.prepare(`UPDATE tasks SET ${sql} WHERE id=? AND lease_token=?
    AND status='running' AND lease_until>?`).run(...values, task.id, task.lease_token, now);
  if (!result.changes) throw new Error('任务租约已失效');
}

/**
 * 追加任务执行步骤或检查点记录。
 */
export function appendStep(db, {
  taskId, stepIndex = 0, kind, toolName = null,
  sideEffect = null, idempotencyKey = null, payload = null, now = Date.now(),
}) {
  const encoded = payload === null || payload === undefined ? null : JSON.stringify(payload);
  return db.prepare(`INSERT INTO task_steps(
    task_id, step_index, kind, tool_name, side_effect, idempotency_key, payload, created_at
  ) VALUES(?,?,?,?,?,?,?,?) RETURNING *`)
    .get(taskId, stepIndex, kind, toolName, sideEffect, idempotencyKey, encoded, now);
}

/**
 * 读取任务全部步骤日志（按顺序解析 payload）。
 */
export function getSteps(db, taskId) {
  return db.prepare('SELECT * FROM task_steps WHERE task_id = ? ORDER BY seq ASC')
    .all(taskId)
    .map(row => ({ ...row, payload: parseJsonSafe(row.payload, row.payload) }));
}

/**
 * 获取任务已获得人工批准的幂等键集合。
 */
export function getApprovedKeys(db, taskId) {
  const rows = db.prepare("SELECT idempotency_key FROM task_steps WHERE task_id = ? AND kind = 'approval_granted'")
    .all(taskId);
  return new Set(rows.map(r => r.idempotency_key).filter(Boolean));
}

/**
 * 检测是否存在上次崩溃遗留的“已发起意图但结果未知”的外部副作用调用。
 */
export function findUncertainExternalIntent(db, taskId) {
  const rows = db.prepare('SELECT * FROM task_steps WHERE task_id = ? ORDER BY seq ASC').all(taskId);
  const openIntents = new Map();
  for (const row of rows) {
    if (!row.idempotency_key) continue;
    if (row.kind === 'tool_intent' && row.side_effect === 'write_external') {
      openIntents.set(row.idempotency_key, row);
    } else if (
      row.kind === 'tool_result' ||
      row.kind === 'uncertain_resolved' ||
      (row.kind === 'checkpoint' && parseJsonSafe(row.payload, {})?.reason === 'waiting_approval')
    ) {
      openIntents.delete(row.idempotency_key);
    }
  }
  const latest = Array.from(openIntents.values()).at(-1);
  if (!latest) return null;
  return {
    seq: latest.seq,
    stepIndex: latest.step_index,
    toolName: latest.tool_name,
    sideEffect: latest.side_effect,
    idempotencyKey: latest.idempotency_key,
    args: parseJsonSafe(latest.payload, {}),
  };
}

/**
 * 将运行中的任务挂起为等待人工审批或补充输入，并释放租约。
 */
export function suspendTask(db, task, { status, pendingAction, now = Date.now() }) {
  if (status !== 'waiting_approval' && status !== 'waiting_input') {
    throw new Error(`无效的挂起状态: ${status}`);
  }
  updateLease(
    db,
    task,
    'status=?, pending_action=?, error=NULL, lease_token=NULL, lease_until=NULL, updated_at=?',
    [status, JSON.stringify(pendingAction), now],
    now,
  );
}

/**
 * 处理人工审批/拒绝/回复，唤醒任务重新入队或终止。
 */
export function resolveWaitingTask(db, taskId, {
  action, note = '', skipUncertain = false, continueOnReject = false, now = Date.now(),
}) {
  return runInTransaction(db, () => {
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!task) throw new Error('任务不存在');
    if (task.status !== 'waiting_approval' && task.status !== 'waiting_input') {
      throw new Error(`任务当前状态为 ${task.status}，无法执行 ${action}`);
    }
    const pending = parseJsonSafe(task.pending_action, {});

    if (action === 'approve') {
      if (task.status !== 'waiting_approval') throw new Error('该任务不在等待审批状态');
      if (pending?.kind === 'uncertain_side_effect' && pending.idempotencyKey) {
        appendStep(db, {
          taskId,
          stepIndex: task.current_step,
          kind: 'uncertain_resolved',
          toolName: pending.toolName ?? null,
          sideEffect: 'write_external',
          idempotencyKey: pending.idempotencyKey,
          payload: { skip: skipUncertain, note },
          now,
        });
        if (!skipUncertain) {
          appendStep(db, {
            taskId,
            stepIndex: task.current_step,
            kind: 'approval_granted',
            toolName: pending.toolName ?? null,
            sideEffect: 'write_external',
            idempotencyKey: pending.idempotencyKey,
            payload: { note, retryUncertain: true },
            now,
          });
        }
      } else {
        appendStep(db, {
          taskId,
          stepIndex: task.current_step,
          kind: 'approval_granted',
          toolName: pending?.toolName ?? null,
          sideEffect: pending?.sideEffect ?? 'write_external',
          idempotencyKey: pending?.idempotencyKey ?? null,
          payload: { note },
          now,
        });
      }
      db.prepare(`UPDATE tasks SET status='queued', pending_action=NULL, error=NULL,
        attempts=0, updated_at=? WHERE id=?`).run(now, taskId);
      return db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    }

    if (action === 'reject') {
      if (task.status !== 'waiting_approval') throw new Error('该任务不在等待审批状态');
      if (pending?.kind === 'uncertain_side_effect' && pending.idempotencyKey) {
        appendStep(db, {
          taskId,
          stepIndex: task.current_step,
          kind: 'uncertain_resolved',
          toolName: pending.toolName ?? null,
          sideEffect: 'write_external',
          idempotencyKey: pending.idempotencyKey,
          payload: { skip: true, rejected: true, note },
          now,
        });
      }
      appendStep(db, {
        taskId,
        stepIndex: task.current_step,
        kind: 'approval_rejected',
        toolName: pending?.toolName ?? null,
        sideEffect: pending?.sideEffect ?? 'write_external',
        idempotencyKey: pending?.idempotencyKey ?? null,
        payload: { note },
        now,
      });
      if (continueOnReject) {
        db.prepare(`UPDATE tasks SET status='queued', pending_action=NULL, error=NULL,
          attempts=0, updated_at=? WHERE id=?`).run(now, taskId);
      } else {
        db.prepare(`UPDATE tasks SET status='cancelled', pending_action=NULL,
          error=?, updated_at=? WHERE id=?`).run(note || '用户已拒绝操作', now, taskId);
      }
      return db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    }

    if (action === 'reply') {
      if (task.status !== 'waiting_input') throw new Error('该任务不在等待回复状态');
      appendStep(db, {
        taskId,
        stepIndex: task.current_step,
        kind: 'human_reply',
        payload: { message: note, question: pending?.question ?? null },
        now,
      });
      db.prepare(`UPDATE tasks SET status='queued', pending_action=NULL, error=NULL,
        attempts=0, updated_at=? WHERE id=?`).run(now, taskId);
      return db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    }

    if (action === 'cancel') {
      appendStep(db, {
        taskId,
        stepIndex: task.current_step,
        kind: 'human_cancelled',
        payload: { note },
        now,
      });
      db.prepare(`UPDATE tasks SET status='cancelled', pending_action=NULL,
        error=?, updated_at=? WHERE id=?`).run(note || '用户已取消任务', now, taskId);
      return db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    }

    throw new Error(`不支持的恢复操作: ${action}`);
  });
}

/**
 * 统计租约已过期的运行中任务数量（用于守护进程重启诊断）。
 */
export function reclaimExpiredCount(db, now = Date.now()) {
  const row = db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE status='running' AND lease_until<=?")
    .get(now);
  return row?.count ?? 0;
}

/**
 * 注册或更新周期性自主定时任务。
 */
export function upsertSchedule(db, {
  id, session = 'default', request, mode = 'auto', intervalMs, enabled = 1, now = Date.now(),
}) {
  if (!id || !request || !(intervalMs > 0)) {
    throw new Error('定时任务必须提供有效 id、request 与正整数间隔');
  }
  const nextRunAt = now + intervalMs;
  db.prepare(`INSERT INTO schedules(id, session, request, mode, interval_ms, next_run_at, enabled)
    VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      session=excluded.session,
      request=excluded.request,
      mode=excluded.mode,
      interval_ms=excluded.interval_ms,
      next_run_at=excluded.next_run_at,
      enabled=excluded.enabled`)
    .run(id, session, request, mode, intervalMs, nextRunAt, enabled ? 1 : 0);
  return db.prepare('SELECT * FROM schedules WHERE id = ?').get(id);
}

/**
 * 列出所有定时任务。
 */
export function listSchedules(db) {
  return db.prepare('SELECT * FROM schedules ORDER BY id ASC').all();
}

/**
 * 扫描并触发到期的定时任务，返回本次新入队的任务 ID 列表。
 */
export function triggerDueSchedules(db, now = Date.now()) {
  return runInTransaction(db, () => {
    const due = db.prepare('SELECT * FROM schedules WHERE enabled=1 AND next_run_at<=? ORDER BY next_run_at ASC')
      .all(now);
    const created = [];
    for (const sched of due) {
      const slot = Math.floor(sched.next_run_at / Math.max(1, sched.interval_ms));
      const taskId = `sched-${sched.id}-${slot}`;
      submit(db, {
        id: taskId,
        session: sched.session,
        request: sched.request,
        inputs: [],
        mode: sched.mode,
        source: `schedule:${sched.id}`,
        now,
      });
      const nextRunAt = now + sched.interval_ms;
      db.prepare('UPDATE schedules SET next_run_at=?, last_task_id=? WHERE id=?')
        .run(nextRunAt, taskId, sched.id);
      created.push(taskId);
    }
    return created;
  });
}
