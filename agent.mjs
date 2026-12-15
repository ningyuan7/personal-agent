import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { startDaemon } from './daemon.mjs';
import { writeDraftAtomically } from './policy.mjs';
import { workOnce } from './runner.mjs';
import {
  getSteps, listSchedules, openStore, resolveWaitingTask,
  submit, triggerDueSchedules, upsertSchedule,
} from './store.mjs';
import { createWechatClient, loadWechatAccount, loginWechat } from './wechat-client.mjs';
import { createWechatBridge } from './wechat.mjs';

const project = dirname(fileURLToPath(import.meta.url));
const state = resolve(process.env.PERSONAL_AGENT_STATE || resolve(project, '.state'));
const notes = resolve(process.env.PERSONAL_AGENT_NOTES || resolve(state, 'notes'));

function publish(db, id) {
  const task = db.prepare("SELECT result FROM tasks WHERE id=? AND status='done'").get(id);
  if (!task) throw new Error('该任务没有可导出的结果');
  const destination = writeDraftAtomically(resolve(state, 'drafts'), id, task.result, {
    allowOverwrite: false,
  });
  console.log(destination);
}

function parseJsonSafe(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const help = `Personal Agent
  npm run agent -- ask "整理这周的笔记" --file week.md [--session work] [--id weekly-01] [--mode auto|plan] [--tools] [--mcp]
  npm run agent -- submit "整理这周的笔记" [--file week.md] [--mode auto|plan]
  npm run agent -- work [--watch] [--tools] [--mcp]
  npm run agent -- daemon [--port 4318] [--tools] [--mcp]
  npm run agent -- wechat-login
  npm run agent -- wechat-run [--tools] [--mcp] [--mode auto|plan] [--max-steps 12]
  npm run agent -- list
  npm run agent -- show <任务ID>
  npm run agent -- steps <任务ID>
  npm run agent -- approve <任务ID> [--skip-uncertain] [--note <说明>] [--run] [--tools] [--mcp]
  npm run agent -- reject <任务ID> [--note <说明>] [--continue]
  npm run agent -- reply <任务ID> <回复内容> [--run] [--tools] [--mcp]
  npm run agent -- schedule <定时ID> <间隔秒数> <任务描述> [--session work] [--mode auto|plan]
  npm run agent -- export <任务ID>
  npm run agent -- remember <键> <偏好>
  npm run agent -- memory
  npm run agent -- forget <键>`;

async function runUntilSettled(db, taskId, options) {
  for (;;) {
    const task = db.prepare('SELECT status,result,error,pending_action FROM tasks WHERE id=?').get(taskId);
    if (task.status === 'done') return console.log(task.result);
    if (task.status === 'failed' || task.status === 'cancelled') {
      throw new Error(task.error || '任务已终止');
    }
    if (task.status === 'waiting_approval' || task.status === 'waiting_input') {
      console.error(`任务 ${taskId} 已暂停（${task.status}）：${task.pending_action}`);
      console.error(
        task.status === 'waiting_approval'
          ? `请确认后执行: npm run agent -- approve ${taskId} （或 reject ${taskId}）`
          : `请补充输入后执行: npm run agent -- reply ${taskId} "<内容>"`,
      );
      process.exitCode = 2;
      return;
    }
    if (!await workOnce(db, options)) await delay(500);
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ['help', '--help'].includes(command)) return console.log(help);
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      file: { type: 'string', multiple: true },
      session: { type: 'string' },
      id: { type: 'string' },
      watch: { type: 'boolean' },
      mode: { type: 'string' },
      'max-steps': { type: 'string' },
      tools: { type: 'boolean' },
      mcp: { type: 'boolean' },
      port: { type: 'string' },
      note: { type: 'string' },
      'skip-uncertain': { type: 'boolean' },
      continue: { type: 'boolean' },
      run: { type: 'boolean' },
    },
  });

  const [first, second, ...rest] = positionals;
  const idCommands = ['show', 'export', 'steps', 'approve', 'reject', 'reply'];
  const id = values.id ?? (idCommands.includes(command) ? first : undefined);
  if (id !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id)) {
    throw new Error('任务 ID 格式无效');
  }
  if (!id && idCommands.includes(command)) throw new Error('请提供任务 ID');

  const mode = values.mode === 'plan' ? 'plan' : 'auto';
  const maxSteps = values['max-steps'] ? Number(values['max-steps']) : 12;
  if (!Number.isInteger(maxSteps) || maxSteps <= 0 || maxSteps > 50) {
    throw new Error('--max-steps 必须为 1 到 50 之间的整数');
  }
  const enableMcp = Boolean(values.mcp);
  const enableTools = Boolean(values.tools || enableMcp);

  mkdirSync(state, { recursive: true });
  mkdirSync(notes, { recursive: true });

  if (command === 'wechat-login') {
    await loginWechat(state);
    return;
  }

  if (command === 'daemon') {
    const port = values.port ? Number(values.port) : 4318;
    const daemon = await startDaemon({
      stateDir: state,
      notesDir: notes,
      port,
      enableTools: values.tools !== false ? true : false,
      enableMcp,
    });
    console.log(`Personal Agent Daemon 已启动: ${daemon.url}`);
    await new Promise(resolveStop => {
      const stop = () => {
        daemon.close().finally(resolveStop);
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    return;
  }

  const db = openStore(resolve(state, 'agent.sqlite'));
  const workerOptions = { stateDir: state, notesDir: notes, enableTools, enableMcp };

  try {
    switch (command) {
      case 'ask':
      case 'submit': {
        const request = positionals.join(' ').trim();
        if (!request || request.length > 12_000 || (values.file?.length ?? 0) > 16) {
          throw new Error('请输入任务，最多 12,000 字符和 16 份笔记');
        }
        const taskId = submit(db, {
          id,
          session: values.session || 'default',
          request,
          inputs: values.file ?? [],
          mode,
          maxSteps,
          source: 'cli',
        });
        console.error(`任务 ${taskId}`);
        if (command === 'submit') return console.log(taskId);
        await runUntilSettled(db, taskId, workerOptions);
        break;
      }
      case 'work':
        do {
          triggerDueSchedules(db);
          if (!await workOnce(db, workerOptions)) {
            if (!values.watch) return;
            await delay(500);
          }
        } while (values.watch);
        break;
      case 'wechat-run': {
        const account = await loadWechatAccount(state);
        const controller = new AbortController();
        const client = createWechatClient(account, controller.signal);
        const wakeup = () => {
          const listeners = new Set();
          return {
            notify: () => { for (const fn of listeners) fn(); },
            wait: ms => new Promise(resolveWait => {
              const timer = setTimeout(() => { listeners.delete(done); resolveWait(); }, ms);
              const done = () => { clearTimeout(timer); listeners.delete(done); resolveWait(); };
              listeners.add(done);
            }),
          };
        };
        const taskWake = wakeup();
        const replyWake = wakeup();
        const bridge = createWechatBridge(db, {
          notesDir: notes,
          account,
          client,
          defaultMode: mode,
          maxSteps,
          onReceive: ({ task, reply }) => {
            if (task) taskWake.notify();
            if (reply) replyWake.notify();
          },
        });
        await client.start();
        const wechatWorkerOptions = {
          ...workerOptions,
          enableTools: values.tools !== false,
          signal: controller.signal,
          onEvent: event => {
            if (['task_completed', 'task_failed', 'task_waiting_approval', 'task_waiting_input'].includes(event.type)) {
              replyWake.notify();
            }
          },
        };
        console.error(`微信已开始监听（会话 ${bridge.session}，默认模式 ${mode}，授权目录 ${notes}）`);

        const onStop = () => controller.abort();
        process.once('SIGINT', onStop);
        process.once('SIGTERM', onStop);

        const pollLoop = (async () => {
          while (!controller.signal.aborted) {
            try {
              await bridge.pollOnce();
            } catch (error) {
              if (controller.signal.aborted) break;
              if (error.code === 'WECHAT_EXPIRED') throw error;
              const retryable = error.name === 'TimeoutError' ||
                (error instanceof TypeError && error.message === 'fetch failed') ||
                (error.code === 'WECHAT_HTTP' && (error.status === 408 || error.status === 429 || error.status >= 500));
              if (!retryable) throw error;
              await delay(1500, undefined, { signal: controller.signal }).catch(() => {});
            }
          }
        })();

        const sendLoop = (async () => {
          while (!controller.signal.aborted) {
            try {
              while (!controller.signal.aborted && await bridge.sendOnce()) {
                // Drain ready replies.
              }
            } catch (error) {
              if (controller.signal.aborted) break;
              if (error.code === 'WECHAT_EXPIRED') throw error;
              console.error(error.message);
            }
            if (!controller.signal.aborted) await replyWake.wait(500);
          }
        })();

        const workLoop = (async () => {
          while (!controller.signal.aborted) {
            try {
              triggerDueSchedules(db);
              while (!controller.signal.aborted && await workOnce(db, wechatWorkerOptions)) {
                triggerDueSchedules(db);
              }
            } catch (error) {
              if (controller.signal.aborted) break;
              console.error(error.message);
            }
            if (!controller.signal.aborted) await taskWake.wait(500);
          }
        })();

        try {
          await Promise.race([pollLoop, sendLoop, workLoop]);
        } finally {
          controller.abort();
          process.removeListener('SIGINT', onStop);
          process.removeListener('SIGTERM', onStop);
          await Promise.allSettled([pollLoop, sendLoop, workLoop]);
        }
        break;
      }
      case 'list':
        console.table(
          db.prepare('SELECT id,session,mode,status,current_step,attempts,error FROM tasks ORDER BY seq DESC LIMIT 30')
            .all(),
        );
        break;
      case 'show': {
        const task = db.prepare(
          'SELECT id,session,mode,status,current_step,max_steps,attempts,plan_json,pending_action,result,error FROM tasks WHERE id=?',
        ).get(id);
        if (!task) throw new Error('任务不存在');
        const formatted = {
          ...task,
          plan: parseJsonSafe(task.plan_json),
          pendingAction: parseJsonSafe(task.pending_action),
        };
        delete formatted.plan_json;
        delete formatted.pending_action;
        console.log(JSON.stringify(formatted, null, 2));
        break;
      }
      case 'steps': {
        const exists = db.prepare('SELECT id FROM tasks WHERE id=?').get(id);
        if (!exists) throw new Error('任务不存在');
        console.log(JSON.stringify(getSteps(db, id), null, 2));
        break;
      }
      case 'approve': {
        const updated = resolveWaitingTask(db, id, {
          action: 'approve',
          note: values.note || '',
          skipUncertain: Boolean(values['skip-uncertain']),
        });
        if (values.run) {
          await runUntilSettled(db, id, workerOptions);
        } else {
          console.log(JSON.stringify({ id: updated.id, status: updated.status }, null, 2));
        }
        break;
      }
      case 'reject': {
        const updated = resolveWaitingTask(db, id, {
          action: 'reject',
          note: values.note || '',
          continueOnReject: Boolean(values.continue),
        });
        if (values.run && updated.status === 'queued') {
          await runUntilSettled(db, id, workerOptions);
        } else {
          console.log(JSON.stringify({ id: updated.id, status: updated.status }, null, 2));
        }
        break;
      }
      case 'reply': {
        const message = [second, ...rest].filter(Boolean).join(' ').trim();
        if (!message) throw new Error('请提供回复内容');
        const updated = resolveWaitingTask(db, id, { action: 'reply', note: message });
        if (values.run) {
          await runUntilSettled(db, id, workerOptions);
        } else {
          console.log(JSON.stringify({ id: updated.id, status: updated.status }, null, 2));
        }
        break;
      }
      case 'schedule': {
        if (!first) {
          console.table(listSchedules(db));
          break;
        }
        const intervalSec = Number(second);
        const request = rest.join(' ').trim();
        const created = upsertSchedule(db, {
          id: first,
          session: values.session || 'default',
          request,
          mode,
          intervalMs: intervalSec * 1000,
        });
        console.log(JSON.stringify(created, null, 2));
        break;
      }
      case 'export':
        publish(db, id);
        break;
      case 'remember':
        if (!first?.trim() || !second?.trim() || first.length > 120 || second.length > 1500) {
          throw new Error('请提供偏好键和值，长度上限分别为 120 和 1,500 字符');
        }
        db.prepare('INSERT INTO memory VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
          .run(first, second);
        console.log('已保存偏好');
        break;
      case 'memory':
        console.table(db.prepare('SELECT key,value FROM memory ORDER BY key').all());
        break;
      case 'forget':
        if (!first) throw new Error('请提供偏好键');
        console.log(db.prepare('DELETE FROM memory WHERE key=?').run(first).changes ? '已删除偏好' : '偏好不存在');
        break;
      default:
        throw new Error(help);
    }
  } finally {
    db.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
