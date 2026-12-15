import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { workOnce } from './runner.mjs';
import {
  getSteps, listSchedules, openStore, reclaimExpiredCount,
  resolveWaitingTask, submit, triggerDueSchedules, upsertSchedule,
} from './store.mjs';

const MAX_BODY_BYTES = 256 * 1024;
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

function parseJsonSafe(text, fallback = null) {
  if (text === null || text === undefined) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function formatTask(row) {
  if (!row) return null;
  return {
    ...row,
    inputs: parseJsonSafe(row.inputs, []),
    plan: parseJsonSafe(row.plan_json, null),
    pendingAction: parseJsonSafe(row.pending_action, null),
  };
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('请求体超出 256 KB 上限');
        err.statusCode = 413;
        rejectBody(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolveBody({});
      try {
        resolveBody(JSON.parse(raw));
      } catch {
        const err = new Error('无效的 JSON 请求体');
        err.statusCode = 400;
        rejectBody(err);
      }
    });
    req.on('error', rejectBody);
  });
}

function sendJson(res, statusCode, data) {
  if (res.writableEnded) return;
  const payload = JSON.stringify(data, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function writeSse(res, eventName, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * 启动 OpenCode 风格的本地常驻 Bot 服务，提供 REST API、SSE 事件流与自主任务调度。
 */
export async function startDaemon({
  stateDir,
  notesDir,
  piEntry,
  host = '127.0.0.1',
  port = 4318,
  pollMs = 200,
  enableTools = true,
  enableMcp = false,
  timeout = 180_000,
} = {}) {
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(notesDir, { recursive: true });
  const db = openStore(resolve(stateDir, 'agent.sqlite'));
  const reclaimedOnStart = reclaimExpiredCount(db);

  const sseSubscribers = new Map();
  const shutdownController = new AbortController();
  let stopping = false;
  let wakeTimer = null;
  let wakeResolve = null;

  function broadcast(taskId, event) {
    const set = sseSubscribers.get(taskId);
    if (!set) return;
    for (const res of set) {
      writeSse(res, event.type || 'message', event);
    }
  }

  function wake() {
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
    if (wakeResolve) {
      const resolveFn = wakeResolve;
      wakeResolve = null;
      resolveFn();
    }
  }

  function sleepUntilWake(ms) {
    if (stopping) return Promise.resolve();
    return new Promise(resolveWait => {
      wakeResolve = resolveWait;
      wakeTimer = setTimeout(() => {
        wakeTimer = null;
        wakeResolve = null;
        resolveWait();
      }, ms);
      wakeTimer.unref();
    });
  }

  const loopPromise = (async () => {
    while (!stopping) {
      try {
        const triggered = triggerDueSchedules(db);
        for (const taskId of triggered) {
          broadcast(taskId, { type: 'task_submitted', taskId, source: 'schedule', timestamp: Date.now() });
        }
        const worked = await workOnce(db, {
          stateDir,
          notesDir,
          piEntry,
          signal: shutdownController.signal,
          enableTools,
          enableMcp,
          timeout,
          onEvent: event => broadcast(event.taskId, event),
        });
        if (worked && !stopping) continue;
      } catch (error) {
        console.error('Daemon 调度循环异常:', error.message);
      }
      if (!stopping) await sleepUntilWake(pollMs);
    }
  })();

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${host}`);
      const segments = url.pathname.split('/').filter(Boolean).map(s => decodeURIComponent(s));

      if (req.method === 'GET' && segments.length === 1 && segments[0] === 'health') {
        const pendingRow = db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE status IN ('queued','running')").get();
        return sendJson(res, 200, {
          ok: true,
          reclaimedOnStart,
          pendingTasks: pendingRow?.count ?? 0,
        });
      }

      if (req.method === 'GET' && segments.length === 1 && segments[0] === 'tasks') {
        const rows = db.prepare('SELECT * FROM tasks ORDER BY seq DESC LIMIT 50').all();
        return sendJson(res, 200, { tasks: rows.map(formatTask) });
      }

      if (req.method === 'POST' && segments.length === 1 && segments[0] === 'tasks') {
        const body = await readJsonBody(req);
        if (body.id !== undefined && !ID_PATTERN.test(body.id)) {
          return sendJson(res, 400, { error: '任务 ID 格式无效' });
        }
        const request = typeof body.request === 'string' ? body.request.trim() : '';
        if (!request || request.length > 12_000) {
          return sendJson(res, 400, { error: '请输入有效任务，最多 12,000 字符' });
        }
        const inputs = Array.isArray(body.inputs) ? body.inputs : [];
        if (inputs.length > 16) {
          return sendJson(res, 400, { error: '单次最多附带 16 份笔记' });
        }
        const mode = body.mode === 'plan' ? 'plan' : 'auto';
        const maxSteps = Number.isInteger(body.maxSteps) && body.maxSteps > 0 ? Math.min(body.maxSteps, 50) : 12;
        const id = submit(db, {
          id: body.id,
          session: body.session || 'default',
          request,
          inputs,
          mode,
          maxSteps,
          source: body.source || 'http',
        });
        broadcast(id, { type: 'task_submitted', taskId: id, timestamp: Date.now() });
        wake();
        return sendJson(res, 201, { id });
      }

      if (segments.length >= 2 && segments[0] === 'tasks') {
        const taskId = segments[1];
        if (!ID_PATTERN.test(taskId)) {
          return sendJson(res, 400, { error: '任务 ID 格式无效' });
        }

        if (req.method === 'GET' && segments.length === 2) {
          const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
          if (!row) return sendJson(res, 404, { error: '任务不存在' });
          return sendJson(res, 200, formatTask(row));
        }

        if (req.method === 'GET' && segments.length === 3 && segments[2] === 'steps') {
          const row = db.prepare('SELECT id FROM tasks WHERE id = ?').get(taskId);
          if (!row) return sendJson(res, 404, { error: '任务不存在' });
          return sendJson(res, 200, { taskId, steps: getSteps(db, taskId) });
        }

        if (req.method === 'GET' && segments.length === 3 && segments[2] === 'events') {
          const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
          if (!row) return sendJson(res, 404, { error: '任务不存在' });

          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          if (!sseSubscribers.has(taskId)) sseSubscribers.set(taskId, new Set());
          const set = sseSubscribers.get(taskId);
          set.add(res);

          req.on('close', () => {
            set.delete(res);
            if (set.size === 0) sseSubscribers.delete(taskId);
          });

          writeSse(res, 'snapshot', {
            task: formatTask(row),
            steps: getSteps(db, taskId),
          });
          return;
        }

        if (req.method === 'POST' && segments.length === 3 && ['approve', 'reject', 'reply'].includes(segments[2])) {
          const action = segments[2];
          const body = await readJsonBody(req);
          const updated = resolveWaitingTask(db, taskId, {
            action,
            note: typeof body.note === 'string' ? body.note : (typeof body.message === 'string' ? body.message : ''),
            skipUncertain: Boolean(body.skipUncertain),
            continueOnReject: Boolean(body.continueOnReject),
          });
          broadcast(taskId, { type: `task_${action}d`, taskId, status: updated.status, timestamp: Date.now() });
          if (updated.status === 'queued') wake();
          return sendJson(res, 200, formatTask(updated));
        }
      }

      if (segments.length === 1 && segments[0] === 'schedules') {
        if (req.method === 'GET') {
          return sendJson(res, 200, { schedules: listSchedules(db) });
        }
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          const schedule = upsertSchedule(db, {
            id: body.id,
            session: body.session || 'default',
            request: body.request,
            mode: body.mode === 'plan' ? 'plan' : 'auto',
            intervalMs: Number(body.intervalMs),
            enabled: body.enabled !== false,
          });
          return sendJson(res, 201, schedule);
        }
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (error) {
      const code = error.statusCode || (/不存在/.test(error.message) ? 404 : /不同请求|无法|无效|必须/.test(error.message) ? 400 : 500);
      sendJson(res, code, { error: error.message });
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const baseUrl = `http://${host}:${actualPort}`;

  async function close() {
    stopping = true;
    shutdownController.abort();
    wake();
    await loopPromise;
    for (const set of sseSubscribers.values()) {
      for (const res of set) {
        try {
          res.end();
        } catch {
          // Ignore already closed SSE response.
        }
      }
    }
    sseSubscribers.clear();
    await new Promise(resolveClose => server.close(() => resolveClose()));
    db.close();
  }

  return { server, port: actualPort, url: baseUrl, close };
}
