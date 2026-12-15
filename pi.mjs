import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSandboxedEnv } from './sandbox.mjs';

const installedEntry = fileURLToPath(new URL(
  './node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', import.meta.url,
));
const defaultExtension = fileURLToPath(new URL('./pi-extension.mjs', import.meta.url));

/**
 * 以 RPC 模式启动 Pi 子进程并处理持久化会话、流式事件与扩展 UI 交互。
 */
export function runPiSession(message, {
  timeout = 180_000,
  onChild,
  onEvent,
  onUiRequest,
  sessionDir,
  piSessionId,
  piEntry,
  cwd,
  sandboxEnv = true,
  signal,
  enableTools = false,
  enableMcp = false,
  extensionPath = defaultExtension,
  env = {},
} = {}) {
  const entry = piEntry || process.env.PERSONAL_AGENT_PI_ENTRY ||
    (existsSync(installedEntry) ? installedEntry : undefined);
  if (!entry && process.platform === 'win32') {
    throw new Error('未找到 Pi。请先在项目目录安装 Pi，或设置 PERSONAL_AGENT_PI_ENTRY');
  }

  const flags = ['--mode', 'rpc'];
  if (sessionDir && piSessionId) {
    mkdirSync(sessionDir, { recursive: true });
    flags.push('--session-dir', sessionDir, '--session-id', piSessionId);
  } else {
    flags.push('--no-session');
  }

  if (enableTools) {
    flags.push('-ne', '-e', extensionPath, '-nbt', '--no-skills', '--no-prompt-templates');
    if (enableMcp) {
      flags.push('-e', 'builtin:mcp');
    } else {
      flags.push('--no-mcp');
    }
  } else {
    flags.push('--no-tools', '--no-extensions', '--no-skills', '--no-prompt-templates');
  }

  if (process.env.PERSONAL_AGENT_MODEL) {
    flags.push('--model', process.env.PERSONAL_AGENT_MODEL);
  }

  return new Promise((resolve, reject) => {
    const childEnv = sandboxEnv
      ? buildSandboxedEnv(process.env, env)
      : { ...process.env, ...env };
    const child = spawn(entry ? process.execPath : 'pi', entry ? [entry, ...flags] : flags, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      cwd: cwd || undefined,
      env: childEnv,
    });

    const id = randomUUID();
    let buffer = '';
    let diagnostics = '';
    let answer;
    let accepted = false;
    let settled = false;
    let finished = false;
    let abortedByHost = false;
    let abortReason = null;
    let abortKillTimer = null;

    function writeRecord(record) {
      if (finished || child.killed || !child.stdin.writable) return false;
      try {
        child.stdin.write(`${JSON.stringify(record)}\n`);
        return true;
      } catch {
        return false;
      }
    }

    function abort(reason = 'aborted') {
      if (finished || abortedByHost) return;
      abortedByHost = true;
      abortReason = reason;
      writeRecord({ id: randomUUID(), type: 'abort' });
      abortKillTimer = setTimeout(() => {
        if (!finished) child.kill();
      }, 800);
      abortKillTimer.unref();
    }

    const controls = { abort };
    onChild?.(child, controls);

    const onSignalAbort = () => abort('shutdown');
    if (signal) {
      if (signal.aborted) {
        queueMicrotask(onSignalAbort);
      } else {
        signal.addEventListener('abort', onSignalAbort, { once: true });
      }
    }

    const timer = setTimeout(() => complete(new Error('Pi 执行超时')), timeout);

    function complete(error, payload) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (abortKillTimer) clearTimeout(abortKillTimer);
      if (signal) signal.removeEventListener('abort', onSignalAbort);
      try {
        child.stdin.end();
      } catch {
        // Ignore stdin end errors if already closed.
      }
      const cleanup = setTimeout(() => child.kill(), 1_000);
      cleanup.unref();
      child.once('close', () => clearTimeout(cleanup));
      if (error) reject(error);
      else resolve(payload);
    }

    child.on('error', err => complete(err));
    child.stdin.on('error', err => {
      if (!abortedByHost) complete(err);
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      diagnostics = (diagnostics + chunk).slice(-1500);
    });
    child.on('close', code => {
      if (abortedByHost) {
        return complete(null, {
          text: answer instanceof Error ? '' : (answer ?? ''),
          aborted: true,
          abortReason,
        });
      }
      complete(new Error(
        `Pi 提前退出（${code}）${diagnostics.trim() ? ' · ' + diagnostics.trim() : ''}`,
      ));
    });

    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (finished) return;
      buffer += chunk;
      if (buffer.length > 8_000_000) return complete(new Error('Pi RPC 输出超限'));
      let end;
      while (!finished && (end = buffer.indexOf('\n')) !== -1) {
        const rawLine = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line);
          if (event.type === 'response' && event.id === id) {
            if (!event.success) throw new Error(event.error || 'Pi 拒绝请求');
            if (event.data?.disposition === 'handled') throw new Error('Pi 将请求作为命令处理');
            accepted = true;
          } else if (event.type === 'extension_ui_request') {
            onEvent?.(event);
            if (['confirm', 'select', 'input', 'editor'].includes(event.method)) {
              const respond = payload => writeRecord({
                type: 'extension_ui_response',
                id: event.id,
                ...payload,
              });
              if (onUiRequest) {
                Promise.resolve(onUiRequest(event, respond, controls)).catch(err => complete(err));
              } else {
                respond({ cancelled: true });
              }
            }
          } else {
            onEvent?.(event);
          }

          if (event.type === 'message_end' && event.message?.role === 'assistant') {
            const reply = event.message;
            answer = reply.stopReason === 'error' || reply.stopReason === 'aborted'
              ? new Error(reply.errorMessage || '模型请求失败')
              : reply.content?.filter(block => block.type === 'text').map(block => block.text).join('');
          }
          if (event.type === 'agent_settled') settled = true;
          if (accepted && settled) {
            if (abortedByHost) {
              complete(null, {
                text: answer instanceof Error ? '' : (answer ?? ''),
                aborted: true,
                abortReason,
              });
            } else if (answer instanceof Error) {
              complete(answer);
            } else if (!answer?.trim()) {
              complete(new Error('Pi 没有返回文本'));
            } else {
              complete(null, { text: answer, aborted: false, abortReason: null });
            }
          }
        } catch (error) {
          complete(error);
        }
      }
    });

    writeRecord({ id, type: 'prompt', message });
  });
}

/**
 * 兼容旧接口：执行单次 Pi 会话并直接返回最终文本。
 */
export async function runPi(message, options = {}) {
  const result = await runPiSession(message, options);
  return result.text;
}
