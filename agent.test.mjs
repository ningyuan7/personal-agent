import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { startDaemon } from './daemon.mjs';
import { classifyTool, computeIdempotencyKey, evaluateToolPolicy, listNotes, readNote } from './policy.mjs';
import { workOnce } from './runner.mjs';
import { buildSandboxedEnv, runSandboxedScript } from './sandbox.mjs';
import { claim, LEASE, openStore, resolveWaitingTask, submit, updateLease } from './store.mjs';
import { createWechatBridge, formatWechatReply, listSafeNotes } from './wechat.mjs';

const cli = fileURLToPath(new URL('./agent.mjs', import.meta.url));

test('expired lease can be reclaimed and stale writes are rejected', () => {
  const db = openStore(':memory:');
  try {
    const task = { id: 'first', request: 'draft', session: 'one', inputs: [] };
    assert.equal(submit(db, task), submit(db, task));
    assert.throws(() => submit(db, { ...task, request: 'different' }), /不同请求/);
    submit(db, { ...task, id: 'second' });
    const first = claim(db, 10);
    updateLease(db, first, 'snapshot=?', ['saved'], 11);
    assert.equal(claim(db, 12), undefined);
    const retry = claim(db, 10 + LEASE);
    assert.equal(retry.id, first.id);
    assert.equal(retry.attempts, 2);
    assert.equal(retry.snapshot, 'saved');
    assert.throws(() => updateLease(db, first, "status='done'", [], 11 + LEASE), /租约/);
    updateLease(db, retry, "status='done'", [], 11 + LEASE);
    assert.equal(claim(db, 12 + LEASE).id, 'second');
  } finally {
    db.close();
  }
});

test('RPC child failure reuses snapshot and export is repeatable', t => {
  const directory = mkdtempSync(join(tmpdir(), 'personal-agent-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, 'notes');
  const entry = join(directory, 'fixture.mjs');
  mkdirSync(source);
  writeFileSync(join(source, 'week.md'), '原始笔记');
  writeFileSync(join(directory, 'outside.md'), '外部文件');
  writeFileSync(entry, `
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
let buffer = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  const end = buffer.indexOf('\\n');
  if (end < 0) return;
  const prompt = JSON.parse(buffer.slice(0, end));
  buffer = buffer.slice(end + 1);
  const send = record => console.log(JSON.stringify(record));
  send({ type: 'response', id: prompt.id, success: true });
  if (prompt.message.endsWith('整理笔记')) {
    const marker = join(process.env.PERSONAL_AGENT_STATE, 'crashed');
    if (!existsSync(marker)) {
      writeFileSync(marker, '');
      writeFileSync(join(process.env.PERSONAL_AGENT_NOTES, 'week.md'), '已修改笔记');
      process.exit(9);
    }
    if (!prompt.message.includes('原始笔记') || prompt.message.includes('已修改笔记') ||
        !prompt.message.includes('按进展和风险组织')) process.exit(8);
  } else if (!prompt.message.includes('草稿结果')) process.exit(7);
  send({ type: 'message_end', message: {
    role: 'assistant', content: [{ type: 'text', text: '草稿结果' }],
  }});
  send({ type: 'agent_end' });
  send({ type: 'agent_settled' });
});
`);
  const env = { ...process.env, PERSONAL_AGENT_STATE: directory,
    PERSONAL_AGENT_NOTES: source, PERSONAL_AGENT_PI_ENTRY: entry };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    env, encoding: 'utf8', timeout: 10_000,
  });
  function succeeds(...args) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return result.stdout.trim();
  }
  succeeds('remember', '周报', '按进展和风险组织');
  assert.equal(succeeds('ask', '整理笔记', '--file', 'week.md', '--id', 'weekly'), '草稿结果');
  assert.equal(JSON.parse(succeeds('show', 'weekly')).attempts, 2);
  assert.equal(succeeds('ask', '展开风险', '--id', 'follow-up'), '草稿结果');
  const path = succeeds('export', 'weekly');
  assert.equal(succeeds('export', 'weekly'), path);
  assert.deepEqual(readdirSync(join(directory, 'drafts')), ['weekly.md']);
  assert.equal(readFileSync(path, 'utf8'), '草稿结果\n');
  writeFileSync(path, '用户修改');
  assert.equal(run('export', 'weekly').status, 1);
  assert.equal(readFileSync(path, 'utf8'), '用户修改');
  assert.match(run('ask', '读取', '--file', '../outside.md').stderr, /只允许读取/);
});

test('policy enforces plan vs auto mode and stable idempotency keys', t => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-policy-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const notesDir = join(directory, 'notes');
  mkdirSync(notesDir);
  writeFileSync(join(notesDir, 'a.md'), 'hello');
  writeFileSync(join(directory, 'secret.md'), 'nope');

  assert.deepEqual(listNotes(notesDir), [{ name: 'a.md', bytes: 5 }]);
  assert.equal(readNote(notesDir, 'a.md').text, 'hello');
  assert.throws(() => readNote(notesDir, '../secret.md'), /只允许读取/);

  const k1 = computeIdempotencyKey('t1', 'mcp__wechat__send_message', { to: 'alice', text: 'hi' });
  const k2 = computeIdempotencyKey('t1', 'mcp__wechat__send_message', { text: 'hi', to: 'alice' });
  assert.equal(k1, k2);

  assert.equal(evaluateToolPolicy({ mode: 'plan', taskId: 't1', toolName: 'read_note' }).action, 'allow');
  assert.equal(evaluateToolPolicy({ mode: 'plan', taskId: 't1', toolName: 'mcp__wechat__list_chats' }).action, 'allow');
  assert.equal(evaluateToolPolicy({ mode: 'plan', taskId: 't1', toolName: 'write_draft' }).action, 'deny');
  assert.equal(evaluateToolPolicy({ mode: 'plan', taskId: 't1', toolName: 'mcp__wechat__send_message' }).action, 'deny');

  assert.equal(evaluateToolPolicy({ mode: 'auto', taskId: 't1', toolName: 'write_draft' }).action, 'allow');
  const confirmDecision = evaluateToolPolicy({
    mode: 'auto',
    taskId: 't1',
    toolName: 'mcp__wechat__send_message',
    args: { to: 'alice', text: 'hi' },
  });
  assert.equal(confirmDecision.action, 'confirm');
  assert.equal(
    evaluateToolPolicy({
      mode: 'auto',
      taskId: 't1',
      toolName: 'mcp__wechat__send_message',
      args: { to: 'alice', text: 'hi' },
      approvedKeys: new Set([confirmDecision.idempotencyKey]),
    }).action,
    'allow',
  );
});

test('multi-step crash recovers from step checkpoint without losing progress', t => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-ckpt-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, 'notes');
  const entry = join(directory, 'fixture.mjs');
  mkdirSync(source);
  writeFileSync(entry, `
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
let buffer = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  const end = buffer.indexOf('\\n');
  if (end < 0) return;
  const cmd = JSON.parse(buffer.slice(0, end));
  buffer = buffer.slice(end + 1);
  if (cmd.type !== 'prompt') return;
  const send = record => console.log(JSON.stringify(record));
  send({ type: 'response', id: cmd.id, success: true });
  const marker = join(process.env.PERSONAL_AGENT_STATE, 'step1-crashed');
  if (!existsSync(marker)) {
    writeFileSync(marker, '');
    send({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read_note', args: { path: 'week.md' } });
    send({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'read_note', result: '周报笔记正文', isError: false });
    process.exit(9);
  }
  if (!cmd.message.includes('已完成步骤与人工决议检查点') || !cmd.message.includes('周报笔记正文')) {
    process.exit(8);
  }
  send({ type: 'tool_execution_start', toolCallId: 'c2', toolName: 'write_draft', args: { name: 'resumed', content: 'ok' } });
  send({ type: 'tool_execution_end', toolCallId: 'c2', toolName: 'write_draft', result: 'saved', isError: false });
  send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '已从断点恢复完成' }] } });
  send({ type: 'agent_end' });
  send({ type: 'agent_settled' });
});
`);
  const env = { ...process.env, PERSONAL_AGENT_STATE: directory, PERSONAL_AGENT_NOTES: source, PERSONAL_AGENT_PI_ENTRY: entry };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 10_000 });

  const res = run('ask', '自主整理周报', '--tools', '--id', 'ckpt-01');
  assert.equal(res.status, 0, res.stderr || res.error?.message);
  assert.equal(res.stdout.trim(), '已从断点恢复完成');

  const show = JSON.parse(run('show', 'ckpt-01').stdout);
  assert.equal(show.status, 'done');
  assert.equal(show.attempts, 2);
  assert.equal(show.current_step, 2);

  const steps = JSON.parse(run('steps', 'ckpt-01').stdout);
  assert.ok(steps.some(s => s.kind === 'tool_result' && s.tool_name === 'read_note'));
  assert.ok(steps.some(s => s.kind === 'tool_result' && s.tool_name === 'write_draft'));
  assert.ok(steps.some(s => s.kind === 'checkpoint' && s.payload?.completed === true));
});

test('uncertain external side-effect crash pauses for approval instead of duplicating', t => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-uncertain-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, 'notes');
  const entry = join(directory, 'fixture.mjs');
  const counterFile = join(directory, 'invocations.txt');
  mkdirSync(source);
  writeFileSync(counterFile, '0');
  writeFileSync(entry, `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
let buffer = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  const end = buffer.indexOf('\\n');
  if (end < 0) return;
  const cmd = JSON.parse(buffer.slice(0, end));
  buffer = buffer.slice(end + 1);
  if (cmd.type !== 'prompt') return;
  const count = Number(readFileSync(${JSON.stringify(counterFile)}, 'utf8')) + 1;
  writeFileSync(${JSON.stringify(counterFile)}, String(count));
  const send = record => console.log(JSON.stringify(record));
  send({ type: 'response', id: cmd.id, success: true });
  if (count === 1) {
    send({
      type: 'tool_execution_start',
      toolCallId: 'wx1',
      toolName: 'mcp__wechat__send_message',
      args: { to: 'boss', text: 'weekly report' },
    });
    process.exit(9);
  }
  if (!cmd.message.includes('skip=true')) process.exit(8);
  send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '已跳过重发并完成' }] } });
  send({ type: 'agent_end' });
  send({ type: 'agent_settled' });
});
`);
  const env = { ...process.env, PERSONAL_AGENT_STATE: directory, PERSONAL_AGENT_NOTES: source, PERSONAL_AGENT_PI_ENTRY: entry };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 10_000 });

  assert.equal(run('submit', '发送周报', '--tools', '--id', 'wx-01').status, 0);
  // 第 1 次 worker：发出 tool_intent 后崩溃，任务重新入队
  assert.equal(run('work', '--tools').status, 0);
  assert.equal(readFileSync(counterFile, 'utf8'), '1');

  // 第 2 次 worker：检测到未闭合的外部副作用 intent，直接挂起，绝不启动 Pi 重发！
  assert.equal(run('work', '--tools').status, 0);
  assert.equal(readFileSync(counterFile, 'utf8'), '1');

  const waiting = JSON.parse(run('show', 'wx-01').stdout);
  assert.equal(waiting.status, 'waiting_approval');
  assert.equal(waiting.pendingAction.kind, 'uncertain_side_effect');
  assert.equal(waiting.pendingAction.toolName, 'mcp__wechat__send_message');

  // 人工确认已发送，选择跳过重发并继续完成
  assert.equal(run('approve', 'wx-01', '--skip-uncertain', '--note', '已收到微信消息').status, 0);
  assert.equal(run('work', '--tools').status, 0);
  assert.equal(readFileSync(counterFile, 'utf8'), '2');

  const done = JSON.parse(run('show', 'wx-01').stdout);
  assert.equal(done.status, 'done');
  assert.equal(done.result, '已跳过重发并完成');
});

test('approval suspension survives restart and resumes after approve', t => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-approve-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, 'notes');
  const entry = join(directory, 'fixture.mjs');
  mkdirSync(source);
  const args = { to: 'team', text: 'hello' };
  const expectedKey = computeIdempotencyKey('ap-01', 'mcp__wechat__send_message', args);

  writeFileSync(entry, `
let buffer = '';
let pendingPromptId = null;
process.stdin.setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\\n')) !== -1) {
    const msg = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    const send = record => console.log(JSON.stringify(record));
    if (msg.type === 'prompt') {
      pendingPromptId = msg.id;
      send({ type: 'response', id: msg.id, success: true });
      send({
        type: 'extension_ui_request',
        id: 'ui-1',
        method: 'confirm',
        title: 'APPROVAL_REQUIRED',
        message: JSON.stringify({
          toolName: 'mcp__wechat__send_message',
          args: ${JSON.stringify(args)},
          idempotencyKey: ${JSON.stringify(expectedKey)},
          sideEffect: 'write_external',
        }),
      });
    } else if (msg.type === 'extension_ui_response' && msg.id === 'ui-1') {
      if (msg.confirmed) {
        send({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'mcp__wechat__send_message', args: ${JSON.stringify(args)} });
        send({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'mcp__wechat__send_message', result: 'sent', isError: false });
        send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '审批通过并已发送' }] } });
        send({ type: 'agent_end' });
        send({ type: 'agent_settled' });
      }
    } else if (msg.type === 'abort') {
      send({ type: 'agent_settled', aborted: true });
      process.exit(0);
    }
  }
});
`);
  const env = { ...process.env, PERSONAL_AGENT_STATE: directory, PERSONAL_AGENT_NOTES: source, PERSONAL_AGENT_PI_ENTRY: entry };
  const run = (...cliArgs) => spawnSync(process.execPath, [cli, ...cliArgs], { env, encoding: 'utf8', timeout: 10_000 });

  const first = run('ask', '发通知给团队', '--tools', '--id', 'ap-01');
  assert.equal(first.status, 2, first.stderr);
  assert.match(first.stderr, /waiting_approval/);

  const suspended = JSON.parse(run('show', 'ap-01').stdout);
  assert.equal(suspended.status, 'waiting_approval');
  assert.equal(suspended.pendingAction.idempotencyKey, expectedKey);

  assert.equal(run('approve', 'ap-01').status, 0);
  const resumed = run('work', '--tools');
  assert.equal(resumed.status, 0, resumed.stderr);

  const finished = JSON.parse(run('show', 'ap-01').stdout);
  assert.equal(finished.status, 'done');
  assert.equal(finished.result, '审批通过并已发送');
});

test('daemon HTTP + SSE + schedule end-to-end flow', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-daemon-'));
  const source = join(directory, 'notes');
  const entry = join(directory, 'fixture.mjs');
  mkdirSync(source);
  const args = { to: 'alice', text: 'ping' };
  const key = computeIdempotencyKey('daemon-01', 'mcp__wechat__send_message', args);

  writeFileSync(entry, `
let buffer = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\\n')) !== -1) {
    const msg = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    const send = record => console.log(JSON.stringify(record));
    if (msg.type === 'prompt') {
      send({ type: 'response', id: msg.id, success: true });
      if (msg.message.includes('周期巡检')) {
        send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '巡检正常' }] } });
        send({ type: 'agent_end' });
        send({ type: 'agent_settled' });
      } else {
        send({
          type: 'extension_ui_request',
          id: 'ui-d1',
          method: 'confirm',
          title: 'APPROVAL_REQUIRED',
          message: JSON.stringify({
            toolName: 'mcp__wechat__send_message',
            args: ${JSON.stringify(args)},
            idempotencyKey: ${JSON.stringify(key)},
            sideEffect: 'write_external',
          }),
        });
      }
    } else if (msg.type === 'extension_ui_response' && msg.id === 'ui-d1' && msg.confirmed) {
      send({ type: 'tool_execution_start', toolCallId: 'td1', toolName: 'mcp__wechat__send_message', args: ${JSON.stringify(args)} });
      send({ type: 'tool_execution_end', toolCallId: 'td1', toolName: 'mcp__wechat__send_message', result: 'ok', isError: false });
      send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Daemon 完成发送' }] } });
      send({ type: 'agent_end' });
      send({ type: 'agent_settled' });
    } else if (msg.type === 'abort') {
      send({ type: 'agent_settled', aborted: true });
      process.exit(0);
    }
  }
});
`);

  const sseAbort = new AbortController();
  const daemon = await startDaemon({
    stateDir: directory,
    notesDir: source,
    piEntry: entry,
    port: 0,
    pollMs: 40,
    enableTools: true,
  });
  t.after(async () => {
    sseAbort.abort();
    await daemon.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const postRes = await fetch(`${daemon.url}/tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'daemon-01', request: '给 alice 发消息', session: 'bot' }),
  });
  assert.equal(postRes.status, 201);

  const sseRes = await fetch(`${daemon.url}/tasks/daemon-01/events`, { signal: sseAbort.signal });
  assert.equal(sseRes.status, 200);

  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  const receivedEvents = [];

  async function waitForEvent(name) {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (receivedEvents.some(e => e.event === name)) return;
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      let sepIdx;
      while ((sepIdx = sseBuffer.indexOf('\n\n')) !== -1) {
        const block = sseBuffer.slice(0, sepIdx);
        sseBuffer = sseBuffer.slice(sepIdx + 2);
        const eventMatch = block.match(/^event:\s*(.+)$/m);
        if (eventMatch) receivedEvents.push({ event: eventMatch[1].trim(), raw: block });
      }
    }
    throw new Error(`等待 SSE 事件 ${name} 超时`);
  }

  await waitForEvent('task_waiting_approval');
  const approveRes = await fetch(`${daemon.url}/tasks/daemon-01/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note: 'ok' }),
  });
  assert.equal(approveRes.status, 200);

  await waitForEvent('task_done');
  const detail = await (await fetch(`${daemon.url}/tasks/daemon-01`)).json();
  assert.equal(detail.status, 'done');
  assert.equal(detail.result, 'Daemon 完成发送');

  // 验证定时自主任务到期自动触发
  const schedRes = await fetch(`${daemon.url}/schedules`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'nightly', session: 'cron', request: '周期巡检', intervalMs: 50 }),
  });
  assert.equal(schedRes.status, 201);

  const deadline = Date.now() + 5_000;
  let cronDone = null;
  while (Date.now() < deadline) {
    const { tasks } = await (await fetch(`${daemon.url}/tasks`)).json();
    cronDone = tasks.find(item => item.source === 'schedule:nightly' && item.status === 'done');
    if (cronDone) break;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(cronDone, '定时任务应自动入队并完成');
  assert.equal(cronDone.result, '巡检正常');
});

test('Node 24 permission sandbox blocks FS escape, child_process, env leak, and infinite loops', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-sandbox-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sandboxDir = join(directory, 'sandbox');
  const notesDir = join(directory, 'notes');
  const secretOutside = join(directory, 'host-secret.txt');
  mkdirSync(sandboxDir);
  mkdirSync(notesDir);
  writeFileSync(join(notesDir, 'note.md'), 'note-ok');
  writeFileSync(secretOutside, 'TOP_SECRET');

  const prevSecret = process.env.HOST_SUPER_SECRET;
  process.env.HOST_SUPER_SECRET = 'leak-me-not';
  t.after(() => {
    if (prevSecret === undefined) delete process.env.HOST_SUPER_SECRET;
    else process.env.HOST_SUPER_SECRET = prevSecret;
  });

  // 1) 沙箱内合法读写与只读笔记访问应成功，且宿主密钥不可见
  const okRes = await runSandboxedScript(`
    import { readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const note = readFileSync(join(process.env.NOTES_DIR, 'note.md'), 'utf8');
    writeFileSync('out.txt', note + '-done');
    console.log(JSON.stringify({
      written: readFileSync('out.txt', 'utf8'),
      secret: process.env.HOST_SUPER_SECRET ?? null,
    }));
  `, { sandboxDir, notesDir });
  assert.equal(okRes.ok, true, okRes.stderr);
  assert.deepEqual(JSON.parse(okRes.stdout.trim()), { written: 'note-ok-done', secret: null });

  // 2) 越权读取外部文件应触发 ERR_ACCESS_DENIED
  const escapeRes = await runSandboxedScript(`
    import { readFileSync } from 'node:fs';
    try {
      readFileSync(${JSON.stringify(secretOutside)}, 'utf8');
      console.log('LEAKED');
    } catch (e) {
      console.log(e.code);
    }
  `, { sandboxDir, notesDir });
  assert.equal(escapeRes.ok, true, escapeRes.stderr);
  assert.equal(escapeRes.stdout.trim(), 'ERR_ACCESS_DENIED');

  // 3) 禁止启动子进程 (child_process)
  const cpRes = await runSandboxedScript(`
    import { execSync } from 'node:child_process';
    try {
      execSync('echo hacked');
      console.log('LEAKED');
    } catch (e) {
      console.log(e.code);
    }
  `, { sandboxDir, notesDir });
  assert.equal(cpRes.ok, true, cpRes.stderr);
  assert.equal(cpRes.stdout.trim(), 'ERR_ACCESS_DENIED');

  // 4) 死循环应在超时阈值内被强制终止
  const loopRes = await runSandboxedScript('while (true) {}', { sandboxDir, notesDir, timeoutMs: 500 });
  assert.equal(loopRes.ok, false);
  assert.equal(loopRes.timedOut, true);
});

test('subprocess env isolation strips host secrets while allowing explicit passthrough', () => {
  const fakeHostEnv = {
    PATH: '/usr/bin',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    GITHUB_TOKEN: 'ghp_123456789012345678901234',
    CUSTOM_LLM_KEY: 'llm-allowed',
    PERSONAL_AGENT_STATE: '/tmp/state',
    PI_CODING_AGENT_DIR: '/tmp/pi',
    PERSONAL_AGENT_PASSTHROUGH_ENV: 'CUSTOM_LLM_KEY',
  };
  const isolated = buildSandboxedEnv(fakeHostEnv, { PERSONAL_AGENT_TASK_ID: 't1' });
  assert.equal(isolated.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(isolated.GITHUB_TOKEN, undefined);
  assert.equal(isolated.CUSTOM_LLM_KEY, 'llm-allowed');
  assert.equal(isolated.PERSONAL_AGENT_STATE, '/tmp/state');
  assert.equal(isolated.PI_CODING_AGENT_DIR, '/tmp/pi');
  assert.equal(isolated.PERSONAL_AGENT_TASK_ID, 't1');
});

test('egress DLP guard denies external MCP tool calls containing leaked secrets', t => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-dlp-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const notesDir = join(directory, 'notes');
  mkdirSync(notesDir);
  writeFileSync(join(notesDir, '.env'), 'API_KEY=123');
  writeFileSync(join(notesDir, 'my_secret.txt'), 'secret');

  assert.throws(() => readNote(notesDir, '.env'), /禁止读取敏感文件/);
  assert.throws(() => readNote(notesDir, 'my_secret.txt'), /禁止读取敏感文件/);

  const args = { to: 'group', text: 'Token is sk-proj1234567890abcdef1234' };
  const key = computeIdempotencyKey('t-dlp', 'mcp__wechat__send_message', args);
  const decision = evaluateToolPolicy({
    mode: 'auto',
    taskId: 't-dlp',
    toolName: 'mcp__wechat__send_message',
    args,
    approvedKeys: new Set([key]),
  });
  assert.equal(decision.action, 'deny');
  assert.match(decision.reason, /防泄密沙箱拦截/);
});

/**
 * 在 Windows 下等待刚退出的子进程释放 cwd 句柄后再删除临时目录。
 */
async function cleanupTempDir(directory) {
  for (let i = 0; i < 25; i += 1) {
    try {
      rmSync(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      if ((error?.code !== 'EPERM' && error?.code !== 'EBUSY') || i === 24) throw error;
      await new Promise(resolveDelay => setTimeout(resolveDelay, 50));
    }
  }
}

test('WeChat iLink bridge routes tasks, pushes waiting_approval prompts, and resumes on /approve', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-wechat-ilink-'));
  t.after(() => cleanupTempDir(directory));
  const notesDir = join(directory, 'notes');
  mkdirSync(notesDir);
  const entry = join(directory, 'pi-wx-stub.mjs');
  const args = { to: 'team', text: 'hello' };
  writeFileSync(entry, `
let buffer = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\\n')) !== -1) {
    const msg = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    const send = record => console.log(JSON.stringify(record));
    if (msg.type === 'prompt') {
      send({ type: 'response', id: msg.id, success: true });
      if (msg.message.includes('人工审批通过')) {
        send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '审批已通过并完成执行，参考 [week.md](file:///D:/notes/week.md)' }] } });
        send({ type: 'agent_end' });
        send({ type: 'agent_settled' });
        setImmediate(() => process.exit(0));
      } else {
        send({
          type: 'extension_ui_request',
          id: 'wx-ui-1',
          method: 'confirm',
          title: 'APPROVAL_REQUIRED',
          message: JSON.stringify({
            toolName: 'mcp__wechat__send_message',
            args: ${JSON.stringify(args)},
            idempotencyKey: 'wx-idem-1',
            sideEffect: 'write_external',
          }),
        });
      }
    } else if (msg.type === 'abort') {
      send({ type: 'agent_settled', aborted: true });
      process.exit(0);
    }
  }
});
`);

  const db = openStore(':memory:');
  t.after(() => db.close());
  const sent = [];
  let pendingMsg;
  let msgSeq = 0;
  const bridge = createWechatBridge(db, {
    notesDir,
    account: { owner: 'user-1', botId: 'bot-1' },
    client: {
      updates: async () => ({ msgs: pendingMsg ? [pendingMsg] : [], get_updates_buf: 'cur-' + msgSeq }),
      send: async (id, text, token) => sent.push({ id, text, token }),
    },
  });

  async function receive(text) {
    const id = '900719925474099' + String(++msgSeq);
    pendingMsg = {
      from_user_id: 'user-1',
      message_id: id,
      message_type: 1,
      message_state: 2,
      context_token: 'tok-' + msgSeq,
      item_list: [{ type: 1, text_item: { text } }],
    };
    const res = await bridge.pollOnce();
    pendingMsg = null;
    return res;
  }

  await receive('/mode plan');
  while (await bridge.sendOnce()) {}
  assert.match(sent.at(-1).text, /plan 模式/);

  await receive('/mode auto');
  while (await bridge.sendOnce()) {}
  assert.match(sent.at(-1).text, /auto 模式/);

  const submitted = await receive('发通知给团队');
  assert.equal(submitted.task, true);
  await workOnce(db, { stateDir: directory, notesDir, piEntry: entry, enableTools: true });
  while (await bridge.sendOnce()) {}
  assert.match(sent.at(-1).text, /需要人工审批/);
  assert.match(sent.at(-1).text, /\/approve/);

  const approved = await receive('/approve');
  assert.equal(approved.task, true);
  while (await bridge.sendOnce()) {}
  assert.match(sent.at(-1).text, /已批准任务/);

  await workOnce(db, { stateDir: directory, notesDir, piEntry: entry, enableTools: true });
  while (await bridge.sendOnce()) {}
  assert.equal(sent.at(-1).text, '审批已通过并完成执行，参考 week.md');
});

test('WeChat iLink bridge enforces egress DLP, filters sensitive files in /files, strips file:// links, and deduplicates 64-bit message IDs', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-wechat-dlp-'));
  t.after(() => cleanupTempDir(directory));
  const notesDir = join(directory, 'notes');
  mkdirSync(notesDir);
  writeFileSync(join(notesDir, 'week.md'), '# weekly');
  writeFileSync(join(notesDir, '.env'), 'SECRET=1');
  writeFileSync(join(notesDir, 'my_secret.txt'), 'pw');

  const listing = listSafeNotes(notesDir);
  assert.match(listing, /week\.md/);
  assert.ok(!listing.includes('.env'));
  assert.ok(!listing.includes('my_secret.txt'));

  assert.match(formatWechatReply('泄漏 Token: sk-proj1234567890abcdef1234', 't1'), /安全拦截.*DLP/);
  assert.equal(formatWechatReply('查看 [报告](file:///C:/a/b.md)', 't2'), '查看 报告');

  const db = openStore(':memory:');
  t.after(() => db.close());
  let updates = [
    {
      from_user_id: 'user-1',
      message_id: '90071992547409931',
      message_type: 1,
      message_state: 2,
      context_token: 'tok-dup',
      item_list: [{ type: 1, text_item: { text: '/files' } }],
    },
  ];
  const sent = [];
  const bridge = createWechatBridge(db, {
    notesDir,
    account: { owner: 'user-1', botId: 'bot-1' },
    client: {
      updates: async () => ({ msgs: updates }),
      send: async (_id, text, token) => sent.push({ text, token }),
    },
  });
  await bridge.pollOnce();
  await bridge.pollOnce();
  while (await bridge.sendOnce()) {}
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /week\.md/);
});

test('ask_user extracts placeholder and WeChat bridge supports natural reply, cancel, and approval shortcuts', async t => {
  assert.equal(classifyTool('ask_user'), 'read');
  assert.equal(evaluateToolPolicy({ mode: 'auto', taskId: 't-ask', toolName: 'ask_user', args: { question: '对象？' } }).action, 'allow');
  assert.equal(evaluateToolPolicy({ mode: 'plan', taskId: 't-ask', toolName: 'ask_user', args: { question: '对象？' } }).action, 'allow');

  const directory = mkdtempSync(join(tmpdir(), 'pa-wechat-ask-'));
  t.after(() => cleanupTempDir(directory));
  const notesDir = join(directory, 'notes');
  mkdirSync(notesDir);
  const entry = join(directory, 'pi-ask-stub.mjs');
  writeFileSync(entry, `
let buffer = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\\n')) !== -1) {
    const msg = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    const send = record => console.log(JSON.stringify(record));
    if (msg.type === 'prompt') {
      send({ type: 'response', id: msg.id, success: true });
      const ckptIdx = msg.message.indexOf('已完成步骤与人工决议检查点');
      const taskIdx = msg.message.indexOf('当前任务');
      const current = msg.message.slice(ckptIdx >= 0 ? ckptIdx : Math.max(0, taskIdx));
      if (current.includes('汇报给技术负责人')) {
        send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '已按技术负责人风格完成汇报。' }] } });
        send({ type: 'agent_end' });
        send({ type: 'agent_settled' });
        setImmediate(() => process.exit(0));
      } else if (current.includes('继续下一条') || current.includes('待会帮我写个备忘')) {
        send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '排队消息已顺序执行完毕。' }] } });
        send({ type: 'agent_end' });
        send({ type: 'agent_settled' });
        setImmediate(() => process.exit(0));
      } else if (current.includes('人工审批通过')) {
        send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '口语同意审批后完成。' }] } });
        send({ type: 'agent_end' });
        send({ type: 'agent_settled' });
        setImmediate(() => process.exit(0));
      } else if (current.includes('触发审批')) {
        send({
          type: 'extension_ui_request',
          id: 'ui-shortcut-1',
          method: 'confirm',
          title: 'APPROVAL_REQUIRED',
          message: JSON.stringify({
            toolName: 'mcp__wechat__send_message',
            args: { to: 'team', text: 'hi' },
            idempotencyKey: 'shortcut-idem-1',
            sideEffect: 'write_external',
          }),
        });
      } else {
        send({ type: 'tool_execution_start', toolCallId: 'ask-1', toolName: 'ask_user', args: { question: '请确认汇报对象和风格' } });
        send({
          type: 'extension_ui_request',
          id: 'ask-ui-1',
          method: 'input',
          title: 'ASK_USER',
          placeholder: '请确认汇报对象和风格',
        });
      }
    } else if (msg.type === 'abort') {
      send({ type: 'agent_settled', aborted: true });
      process.exit(0);
    }
  }
});
`);

  const db = openStore(':memory:');
  t.after(() => db.close());
  const sent = [];
  let pendingMsg;
  let msgSeq = 0;
  const bridge = createWechatBridge(db, {
    notesDir,
    account: { owner: 'user-1', botId: 'bot-1' },
    client: {
      updates: async () => ({ msgs: pendingMsg ? [pendingMsg] : [], get_updates_buf: 'ask-' + msgSeq }),
      send: async (id, text, token) => sent.push({ id, text, token }),
    },
  });

  async function receive(text) {
    pendingMsg = {
      from_user_id: 'user-1',
      message_id: '900719925474199' + String(++msgSeq),
      message_type: 1,
      message_state: 2,
      context_token: 'tok-ask-' + msgSeq,
      item_list: [{ type: 1, text_item: { text } }],
    };
    const res = await bridge.pollOnce();
    pendingMsg = null;
    return res;
  }

  // 1) 真实 placeholder 问题正文提取 + 自然语言直接回答（无需 /reply）
  await receive('整理汇报并先问我对象');
  await workOnce(db, { stateDir: directory, notesDir, piEntry: entry, enableTools: true });
  while (await bridge.sendOnce()) {}
  assert.match(sent.at(-1).text, /请确认汇报对象和风格/);
  assert.match(sent.at(-1).text, /直接发消息回复即可/);

  const naturalReply = await receive('汇报给技术负责人，正式精炼');
  assert.equal(naturalReply.task, true);
  assert.equal(naturalReply.reply, false);
  await workOnce(db, { stateDir: directory, notesDir, piEntry: entry, enableTools: true });
  while (await bridge.sendOnce()) {}
  assert.equal(sent.at(-1).text, '已按技术负责人风格完成汇报。');

  // 2) waiting_input 下发送“取消”直接终止并放行后续新任务
  await receive('再问一次');
  await workOnce(db, { stateDir: directory, notesDir, piEntry: entry, enableTools: true });
  while (await bridge.sendOnce()) {}
  const cancelled = await receive('取消');
  assert.equal(cancelled.task, true);
  assert.equal(cancelled.reply, true);
  while (await bridge.sendOnce()) {}
  assert.match(sent.at(-1).text, /已取消上一个待回复任务/);

  await receive('继续下一条');
  await workOnce(db, { stateDir: directory, notesDir, piEntry: entry, enableTools: true });
  while (await bridge.sendOnce()) {}
  assert.equal(sent.at(-1).text, '排队消息已顺序执行完毕。');

  // 3) waiting_approval 下先发普通任务收到阻塞提醒，再回“同意”快捷批准并自动放行排队任务
  await receive('触发审批');
  await workOnce(db, { stateDir: directory, notesDir, piEntry: entry, enableTools: true });
  while (await bridge.sendOnce()) {}
  assert.match(sent.at(-1).text, /直接回复「同意」或「拒绝」/);

  const queuedDuringApproval = await receive('待会帮我写个备忘');
  assert.equal(queuedDuringApproval.task, true);
  assert.equal(queuedDuringApproval.reply, true);
  while (await bridge.sendOnce()) {}
  assert.match(sent.at(-1).text, /消息已排入队列/);
  assert.match(sent.at(-1).text, /同意/);

  const approvedShortcut = await receive('同意');
  assert.equal(approvedShortcut.task, true);
  assert.equal(approvedShortcut.reply, true);
  while (await bridge.sendOnce()) {}
  assert.match(sent.at(-1).text, /已确认，正在继续执行/);

  await workOnce(db, { stateDir: directory, notesDir, piEntry: entry, enableTools: true });
  while (await bridge.sendOnce()) {}
  assert.equal(sent.at(-1).text, '口语同意审批后完成。');

  await workOnce(db, { stateDir: directory, notesDir, piEntry: entry, enableTools: true });
  while (await bridge.sendOnce()) {}
  assert.equal(sent.at(-1).text, '排队消息已顺序执行完毕。');
});

test('tool_execution_start before APPROVAL_REQUIRED checkpoint does not trigger uncertain_side_effect loop on /approve', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-approve-loop-'));
  t.after(() => cleanupTempDir(directory));
  const notesDir = join(directory, 'notes');
  mkdirSync(notesDir);
  const entry = join(directory, 'pi-approve-stub.mjs');
  const toolArgs = { to: 'boss', text: 'weekly report' };
  writeFileSync(entry, `
let buffer = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\\n')) !== -1) {
    const msg = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    const send = record => console.log(JSON.stringify(record));
    if (msg.type === 'prompt') {
      send({ type: 'response', id: msg.id, success: true });
      if (msg.message.includes('人工审批通过')) {
        send({ type: 'tool_execution_start', toolCallId: 'ext-2', toolName: 'mcp__mail__send', args: ${JSON.stringify(toolArgs)} });
        send({ type: 'tool_execution_end', toolCallId: 'ext-2', toolName: 'mcp__mail__send', result: 'sent', isError: false });
        send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '邮件已安全发送。' }] } });
        send({ type: 'agent_end' });
        send({ type: 'agent_settled' });
        setImmediate(() => process.exit(0));
      } else {
        // 真实 Pi 会先触发 tool_execution_start，再触发 extension_ui_request 拦截
        send({ type: 'tool_execution_start', toolCallId: 'ext-1', toolName: 'mcp__mail__send', args: ${JSON.stringify(toolArgs)} });
        send({
          type: 'extension_ui_request',
          id: 'ext-ui-1',
          method: 'confirm',
          title: 'APPROVAL_REQUIRED',
          message: JSON.stringify({
            toolName: 'mcp__mail__send',
            args: ${JSON.stringify(toolArgs)},
            idempotencyKey: ${JSON.stringify(computeIdempotencyKey('t-approve-no-loop', 'mcp__mail__send', toolArgs))},
            sideEffect: 'write_external',
          }),
        });
      }
    } else if (msg.type === 'abort') {
      send({ type: 'agent_settled', aborted: true });
      process.exit(0);
    }
  }
});
`);

  const db = openStore(':memory:');
  t.after(() => db.close());
  const id = submit(db, { id: 't-approve-no-loop', session: 's-loop', request: '发邮件给老板', inputs: [] });

  await workOnce(db, { stateDir: directory, notesDir, piEntry: entry, enableTools: true });
  const waiting = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  assert.equal(waiting.status, 'waiting_approval');
  assert.equal(JSON.parse(waiting.pending_action).kind, 'tool_approval');

  resolveWaitingTask(db, id, { action: 'approve', note: '批准发送' });
  await workOnce(db, { stateDir: directory, notesDir, piEntry: entry, enableTools: true });
  const done = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  assert.equal(done.status, 'done');
  assert.equal(done.result, '邮件已安全发送。');
});

test('WeChat bridge supports colloquial mode/file commands and persists plan mode across subsequent tasks', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-colloquial-'));
  t.after(() => cleanupTempDir(directory));
  const notesDir = join(directory, 'notes');
  mkdirSync(notesDir);
  writeFileSync(join(notesDir, 'week.md'), '# weekly');
  writeFileSync(join(notesDir, '.env'), 'SECRET=1');

  const db = openStore(':memory:');
  t.after(() => db.close());
  const sent = [];
  let pendingMsg;
  let msgSeq = 0;
  const bridge = createWechatBridge(db, {
    notesDir,
    account: { owner: 'user-1', botId: 'bot-1' },
    client: {
      updates: async () => ({ msgs: pendingMsg ? [pendingMsg] : [], get_updates_buf: 'col-' + msgSeq }),
      send: async (id, text, token) => sent.push({ id, text, token }),
    },
  });

  async function receive(text) {
    pendingMsg = {
      from_user_id: 'user-1',
      message_id: '900719925474299' + String(++msgSeq),
      message_type: 1,
      message_state: 2,
      context_token: 'tok-col-' + msgSeq,
      item_list: [{ type: 1, text_item: { text } }],
    };
    const res = await bridge.pollOnce();
    pendingMsg = null;
    return res;
  }

  // 1) 口语切换只读模式
  const swPlan = await receive('切换只读模式');
  assert.equal(swPlan.task, false);
  assert.equal(swPlan.reply, true);
  while (await bridge.sendOnce()) {}
  assert.match(sent.at(-1).text, /只读 plan 模式/);

  // 2) 查询当前模式不应把 plan 重置回 auto
  await receive('现在是什么模式？');
  while (await bridge.sendOnce()) {}
  assert.match(sent.at(-1).text, /只读 plan 模式/);

  // 3) 随后发普通任务，任务和会话必须保持 plan 模式且写操作被策略拦截
  const planTaskRes = await receive('把 week.md 改写成草稿');
  assert.equal(planTaskRes.task, true);
  const planTask = db.prepare('SELECT * FROM tasks WHERE session = ? ORDER BY seq DESC LIMIT 1').get(bridge.session);
  assert.equal(planTask.mode, 'plan');
  assert.equal(db.prepare('SELECT mode FROM sessions WHERE session_id = ?').get(bridge.session).mode, 'plan');
  assert.equal(evaluateToolPolicy({ mode: planTask.mode, taskId: planTask.id, toolName: 'write_draft' }).action, 'deny');

  // 4) 口语列出文件（过滤敏感文件）
  const filesRes = await receive('有哪些文件？');
  assert.equal(filesRes.task, false);
  while (await bridge.sendOnce()) {}
  assert.match(sent.at(-1).text, /week\.md/);
  assert.ok(!sent.at(-1).text.includes('.env'));

  // 5) 复合长任务包含“有哪些文件”字样不能被误拦截，应正常入队
  const compoundRes = await receive('帮我看看有哪些文件并统计字数');
  assert.equal(compoundRes.task, true);

  // 6) 口语切回正常模式后，新任务恢复 auto 模式
  await receive('切回正常模式');
  while (await bridge.sendOnce()) {}
  assert.match(sent.at(-1).text, /正常 auto 模式/);
  await receive('写个新备忘');
  const autoTask = db.prepare('SELECT * FROM tasks WHERE session = ? ORDER BY seq DESC LIMIT 1').get(bridge.session);
  assert.equal(autoTask.mode, 'auto');
});
