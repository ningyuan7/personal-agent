import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';

const BASE = 'https://ilinkai.weixin.qq.com';
const CDN_UPLOAD = 'https://novac2c.cdn.weixin.qq.com/c2c/upload';
const APP_HEADERS = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': '132104' };
const BASE_INFO = { channel_version: '2.4.8', bot_agent: 'PersonalAgent/2.0.0' };

function origin(value) {
  const url = new URL(value);
  if (
    url.protocol !== 'https:' || url.username || url.password || url.port ||
    !/(^|\.)weixin\.qq\.com$/i.test(url.hostname) ||
    url.pathname !== '/' || url.search || url.hash
  ) {
    throw new Error('微信接口地址不在受信任的域名范围内');
  }
  return url.origin;
}

function credentials(data) {
  if (![data.owner, data.botId, data.token].every(value => typeof value === 'string' && value.trim())) {
    throw new Error('微信绑定凭证不完整，请重新执行 wechat-login');
  }
  return { ...data, base: origin(data.base) };
}

async function request(base, path, { body, token, timeout = 15_000, signal } = {}) {
  const headers = { ...APP_HEADERS };
  if (body) {
    headers['Content-Type'] = 'application/json';
    headers.AuthorizationType = 'ilink_bot_token';
    headers['X-WECHAT-UIN'] = Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64');
  }
  if (token) headers.Authorization = 'Bearer ' + token;
  const deadline = AbortSignal.timeout(timeout);
  const response = await fetch(base + '/ilink/bot/' + path, {
    method: body ? 'POST' : 'GET',
    headers,
    redirect: 'error',
    body: body && JSON.stringify(token ? { ...body, base_info: BASE_INFO } : body),
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  if (!response.ok) {
    throw Object.assign(new Error('微信接口 HTTP ' + response.status), {
      code: 'WECHAT_HTTP',
      status: response.status,
    });
  }
  // iLink message IDs may exceed Number.MAX_SAFE_INTEGER.
  return JSON.parse(await response.text(), (key, value, context) => (
    key === 'message_id' && typeof value === 'number' ? context.source : value
  ));
}

function assertSuccess(response) {
  if (response.errcode === -14 || response.ret === -14) {
    const error = new Error('微信会话已过期，请重新执行 wechat-login');
    error.code = 'WECHAT_EXPIRED';
    throw error;
  }
  if ((response.ret ?? 0) !== 0 || (response.errcode ?? 0) !== 0) {
    throw new Error('微信接口返回错误 ' + String(response.errcode || response.ret));
  }
}

/**
 * 通过腾讯 iLink 协议展示二维码并完成手机微信扫码绑定。
 */
export async function loginWechat(stateDir) {
  const { default: QRCode } = await import('qrcode');
  const file = resolve(stateDir, 'wechat-account.json');
  let previous;
  try {
    previous = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const body = { local_token_list: previous?.token ? [previous.token] : [] };
  const qr = await request(BASE, 'get_bot_qrcode?bot_type=3', { body });
  assertSuccess(qr);
  if (!qr.qrcode || !qr.qrcode_img_content) throw new Error('微信没有返回可用的登录二维码');
  const image = resolve(stateDir, 'wechat-login.png');
  await QRCode.toFile(image, qr.qrcode_img_content, { width: 320 });
  console.log(await QRCode.toString(qr.qrcode_img_content, { type: 'terminal', small: true }));
  console.log('请使用自己的微信扫码确认。二维码图片 ' + image);

  let base = BASE;
  let pin;
  const deadline = Date.now() + 4 * 60_000;
  while (Date.now() < deadline) {
    const query = new URLSearchParams({ qrcode: qr.qrcode });
    if (pin) query.set('verify_code', pin);
    let result;
    try {
      result = await request(base, 'get_qrcode_status?' + query, { timeout: 35_000 });
    } catch (error) {
      if (!['TimeoutError', 'TypeError'].includes(error.name)) throw error;
      await delay(500);
      continue;
    }
    if (result.status === 'confirmed') {
      const account = credentials({
        owner: result.ilink_user_id,
        botId: result.ilink_bot_id,
        token: result.bot_token,
        base: result.baseurl || base,
      });
      const temporary = file + '.' + randomBytes(8).toString('hex') + '.tmp';
      await writeFile(temporary, JSON.stringify(account), { flag: 'wx', mode: 0o600 });
      await rename(temporary, file);
      console.log('微信绑定成功');
      return;
    }
    if (result.status?.includes('need_verifycode')) {
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      try {
        pin = (await terminal.question('请输入手机显示的验证码 ')).trim();
      } finally {
        terminal.close();
      }
    } else if (result.status === 'scaned_but_redirect' && result.redirect_host) {
      base = origin('https://' + result.redirect_host);
    } else if (result.status === 'scaned') {
      pin = undefined;
    } else if (['expired', 'verify_code_blocked', 'binded_redirect'].includes(result.status)) {
      throw new Error('本次扫码未获得可用凭证，请在微信确认绑定状态后重新运行 wechat-login');
    }
    await delay(300);
  }
  throw new Error('微信扫码超时，请重新执行 wechat-login');
}

/**
 * 加载并校验本地已保存的微信绑定凭证。
 */
export async function loadWechatAccount(stateDir) {
  let data;
  try {
    data = JSON.parse(await readFile(resolve(stateDir, 'wechat-account.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('请先执行 wechat-login，用手机微信扫码绑定');
    throw error;
  }
  return credentials(data);
}

/**
 * 创建微信 iLink 长轮询与消息/图片发送客户端。
 */
export function createWechatClient(account, signal) {
  async function call(path, body, timeout) {
    const answer = await request(account.base, path, { body, token: account.token, timeout, signal });
    assertSuccess(answer);
    return answer;
  }

  function sendItem(clientId, item, token) {
    return call('sendmessage', {
      msg: {
        from_user_id: '',
        to_user_id: account.owner,
        client_id: clientId,
        context_token: token,
        message_type: 2,
        message_state: 2,
        item_list: [item],
      },
    });
  }

  async function sendImage(clientId, image, token, beforeDispatch) {
    const filekey = randomBytes(16).toString('hex');
    const key = randomBytes(16);
    const cipher = createCipheriv('aes-128-ecb', key, null);
    const encrypted = Buffer.concat([cipher.update(image), cipher.final()]);
    const upload = await call('getuploadurl', {
      filekey,
      media_type: 1,
      to_user_id: account.owner,
      rawsize: image.length,
      rawfilemd5: createHash('md5').update(image).digest('hex'),
      filesize: encrypted.length,
      aeskey: key.toString('hex'),
      no_need_thumb: true,
    });
    const target = new URL(upload.upload_full_url?.trim() || CDN_UPLOAD);
    if (
      target.protocol !== 'https:' || target.username || target.password || target.port ||
      !/(^|\.)weixin\.qq\.com$/i.test(target.hostname)
    ) {
      throw new Error('微信图片上传地址无效。');
    }
    if (!upload.upload_full_url?.trim()) {
      if (!upload.upload_param) throw new Error('微信没有返回图片上传凭据。');
      target.searchParams.set('encrypted_query_param', upload.upload_param);
      target.searchParams.set('filekey', filekey);
    }
    const deadline = AbortSignal.timeout(60_000);
    const response = await fetch(target, {
      method: 'POST',
      redirect: 'error',
      body: encrypted,
      headers: { 'Content-Type': 'application/octet-stream' },
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    const media = response.headers.get('x-encrypted-param');
    await response.body?.cancel().catch(() => {});
    if (response.status !== 200 || !media) throw new Error('微信图片上传未得到有效回执。');
    beforeDispatch?.();
    return sendItem(clientId, {
      type: 2,
      image_item: {
        media: {
          encrypt_query_param: media,
          aes_key: Buffer.from(key.toString('hex')).toString('base64'),
          encrypt_type: 1,
        },
        mid_size: encrypted.length,
      },
    }, token);
  }

  return {
    start: () => call('msg/notifystart', {}),
    updates: cursor => call('getupdates', { get_updates_buf: cursor }, 42_000),
    send: (clientId, text, token) => sendItem(clientId, { type: 1, text_item: { text } }, token),
    sendImage,
  };
}
