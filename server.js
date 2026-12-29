'use strict';
/*
 * 夸克 / UC 网盘分享解析（网站版）
 * 纯 Node 内置模块，无第三方依赖。
 *
 * 为什么需要后端：夸克/UC 的分享接口会做来源校验与 CORS 限制，浏览器从任意网页
 * 直接请求会被拦截；由服务端带官方 UA / Referer 转发即可正常访问。下载仍由浏览器
 * 直连 CDN，后端只在必要时提供备用流式下载。
 *
 * 环境变量：
 *   PORT  监听端口，默认 3000
 *   HOST  监听地址，默认 0.0.0.0
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { Readable } = require('stream');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

// Vercel 函数实例之间不共享内存，所以百度登录态、扫码状态和下载 token
// 都不再保存在进程内存里：登录态和扫码状态放进加密 Cookie，下载 token 放进加密查询参数。
// 生产环境必须设置 SESSION_SECRET；本地开发允许回退到固定的开发密钥。
const REQUIRE_SESSION_SECRET = Boolean(
  process.env.VERCEL || process.env.RENDER || process.env.NODE_ENV === 'production'
);
const SESSION_SECRET = process.env.SESSION_SECRET ||
  (REQUIRE_SESSION_SECRET ? '' : 'quark-uc-web-local-dev-only');
const SESSION_KEY = SESSION_SECRET
  ? crypto.createHash('sha256').update(SESSION_SECRET).digest()
  : null;

const QUARK_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const UC_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) uc-cloud-drive/2.5.20 Chrome/100.0.4896.160 ' +
  'Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch';

const REQUEST_TIMEOUT = 15000;
const TOKEN_TTL = 10 * 60 * 1000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status || 200;
    this.code = code || '';
  }
}

/* ------------------------------ 通用工具 ------------------------------ */

function json(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  res.writeHead(status, headers);
  res.end(body);
}

function getCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return '';
}

function isSecureRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0].trim().toLowerCase();
  return proto === 'https' || !!(req.socket && req.socket.encrypted);
}

function cookieHeader(req, name, value, maxAgeSeconds) {
  let line = name + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' +
    Math.max(0, Math.floor(maxAgeSeconds));
  if (isSecureRequest(req)) line += '; Secure';
  return line;
}

function clearCookieHeader(req, name) {
  return cookieHeader(req, name, '', 0);
}

function sealState(obj) {
  if (!SESSION_KEY) throw new Error('SESSION_SECRET 未配置');
  const raw = zlib.deflateRawSync(Buffer.from(JSON.stringify(obj), 'utf8'));
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', SESSION_KEY, iv);
  const enc = Buffer.concat([cipher.update(raw), cipher.final()]);
  return 'v1.' + Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64url');
}

function unsealState(token) {
  if (!SESSION_KEY) return null;
  try {
    const s = String(token || '');
    if (s.slice(0, 3) !== 'v1.') return null;
    const buf = Buffer.from(s.slice(3), 'base64url');
    if (buf.length < 29) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', SESSION_KEY, buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    const raw = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]);
    return JSON.parse(zlib.inflateRawSync(raw).toString('utf8'));
  } catch (e) {
    return null;
  }
}

function readJsonBody(req, limit) {
  const max = limit || 16384;
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) {
        reject(new ApiError('请求体过大', 413));
        try { req.destroy(); } catch (e) {}
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (e) {
        reject(new ApiError('请求格式错误', 400));
      }
    });
    req.on('error', () => reject(new ApiError('读取请求失败', 400)));
  });
}

function safeDownloadName(name) {
  let s = String(name == null ? '' : name)
    .replace(/[\\/:*?"<>|\r\n\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  if (!s) s = 'download';
  return s.length > 180 ? s.slice(-180) : s;
}

function friendlyError(resp, fallback) {
  const code = resp && resp.code;
  const msg = (resp && resp.message) || '';
  if (code === 41006 || /不存在|失效|过期|取消/.test(msg)) return '分享不存在或已失效';
  if (/提取码|密码|passcode/i.test(msg)) return '提取码错误，请检查后重试';
  if (/频繁|limit/i.test(msg)) return '请求太频繁（限流），请稍后再试';
  if (/require login/i.test(msg)) return '该文件直链需要登录才能获取，游客通道不可用';
  return msg ? fallback + '：' + msg : fallback;
}

function isVideo(name) {
  return /\.(mp4|mkv|ts|iso|rmvb|avi|mov|mpeg|mpg|wmv|3gp|asf|m4v|flv|vob|strm|tp|f4v|webm|m2ts|ogv)$/i
    .test(name || '');
}

/* ------------------------------ 客户端配置 ------------------------------ */

function makeClient(platform, pwdId, passcode) {
  const c = { platform, pwdId, passcode: passcode || '', stoken: '' };
  if (platform === 'uc') {
    c.base = 'https://pc-api.uc.cn/1/clouddrive';
    c.query = 'pr=UCBrowser&fr=pc';
    c.queryDl = 'pr=UCBrowser&fr=wechat';
    c.ua = UC_UA;
    c.referer = 'https://drive.uc.cn/';
  } else {
    c.base = 'https://drive-pc.quark.cn/1/clouddrive';
    c.query = 'pr=ucpro&fr=pc';
    c.queryDl = 'pr=ucpro&fr=wechat';
    c.ua = QUARK_UA;
    c.referer = 'https://pan.quark.cn/';
  }
  return c;
}

/* ------------------------------ 官方接口请求 ------------------------------ */

async function rawRequest({ method = 'GET', url, headers = {}, body, signal }) {
  const res = await fetch(url, {
    method,
    headers,
    body,
    redirect: 'follow',
    signal: signal || AbortSignal.timeout(REQUEST_TIMEOUT)
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* 非 JSON */ }
  return { status: res.status, data, text };
}

async function requestJson(client, method, url, body) {
  const headers = {
    'User-Agent': client.ua,
    'Referer': client.referer,
    'Accept': 'application/json, text/plain, */*'
  };
  let payload = null;
  if (body) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const r = await rawRequest({ method, url, headers, body: payload });
  const resp = r.data;
  if (!resp) throw new ApiError('网络失败（HTTP ' + r.status + '），请重试');
  const status = typeof resp.status === 'number' ? resp.status : r.status;
  if (status >= 400 && !resp.data) throw new ApiError(friendlyError(resp, '请求失败'));
  return resp;
}

/* ------------------------------ 令牌 / 文件列表 ------------------------------ */

const tokenCache = new Map();

function tokenCacheGet(key) {
  const hit = tokenCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.stoken;
  if (hit) tokenCache.delete(key);
  return '';
}

function tokenCacheSet(key, stoken) {
  tokenCache.set(key, { stoken, exp: Date.now() + TOKEN_TTL });
  if (tokenCache.size > 1000) {
    const now = Date.now();
    for (const [k, v] of tokenCache) {
      if (v.exp <= now) tokenCache.delete(k);
    }
    if (tokenCache.size > 1000) tokenCache.clear();
  }
}

async function fetchToken(client) {
  const key = client.platform + '|' + client.pwdId + '|' + client.passcode;
  const cached = tokenCacheGet(key);
  if (cached) {
    client.stoken = cached;
    return;
  }
  const resp = await requestJson(client, 'POST',
    client.base + '/share/sharepage/token?' + client.query,
    { pwd_id: client.pwdId, passcode: client.passcode });
  const stoken = resp.data && resp.data.stoken;
  if (!stoken) throw new ApiError(friendlyError(resp, '解析失败'));
  client.stoken = stoken;
  tokenCacheSet(key, stoken);
}

async function fetchDetail(client, pdirFid) {
  const out = [];
  let page = 1;
  let total = Infinity;
  while (out.length < total && page <= 20) {
    const url = client.base + '/share/sharepage/detail?' + client.query +
      '&pwd_id=' + encodeURIComponent(client.pwdId) +
      '&stoken=' + encodeURIComponent(client.stoken) +
      '&pdir_fid=' + encodeURIComponent(pdirFid) +
      '&force=0&_page=' + page + '&_size=100' +
      '&_fetch_banner=0&_fetch_share=0&_fetch_total=1' +
      '&_sort=' + encodeURIComponent('file_type:asc,file_name:asc');
    const resp = await requestJson(client, 'GET', url, null);
    const data = resp.data || {};
    const list = data.list;
    if (!list) throw new ApiError(friendlyError(resp, '获取文件列表失败'));
    const meta = data.metadata || resp.metadata || {};
    total = typeof meta._total === 'number' ? meta._total : list.length;
    for (const o of list) {
      if (!o || !o.fid) continue;
      out.push({
        fid: o.fid,
        token: o.share_fid_token || '',
        name: o.file_name || '未命名',
        size: typeof o.size === 'number' ? o.size : -1,
        dir: !!o.dir || o.file_type === 0
      });
    }
    if (!list.length) break;
    page++;
  }
  return out;
}

/* ------------------------------ 直链获取 ------------------------------ */

async function previewJson(url, site) {
  try {
    const r = await rawRequest({
      method: 'GET',
      url,
      headers: {
        'User-Agent': QUARK_UA,
        'Accept': 'application/json, text/plain, */*',
        'Referer': site + '/',
        'Origin': site,
        'x-clouddrive-st': 'null'
      }
    });
    return r.data;
  } catch (e) {
    return null;
  }
}

async function quarkRichPreview(client, f) {
  const url = 'https://drive.quark.cn/1/clouddrive/share/sharepage/rich_text/preview' +
    '?fid=' + encodeURIComponent(f.fid) + '&fid_token=' + encodeURIComponent(f.token) +
    '&fr=h5&pr=ucpro&pwd_id=' + encodeURIComponent(client.pwdId) +
    '&stoken=' + encodeURIComponent(client.stoken);
  const resp = await previewJson(url, 'https://vt.quark.cn');
  if (!resp || resp.code !== 0) return '';
  return (resp.data && resp.data.download_url) || '';
}

function collectUrls(o, out) {
  if (typeof o === 'string') {
    if (o.indexOf('http') === 0) out.push(o);
  } else if (Array.isArray(o)) {
    o.forEach((v) => collectUrls(v, out));
  } else if (o && typeof o === 'object') {
    Object.keys(o).forEach((k) => collectUrls(o[k], out));
  }
}

async function quarkVideoPreview(client, f) {
  const attempts = [
    ['https://drive.quark.cn/1/clouddrive', 'h5', 'https://vt.quark.cn'],
    ['https://drive.quark.cn/1/clouddrive', 'pc', 'https://pan.quark.cn'],
    ['https://drive-h.quark.cn/1/clouddrive', 'h5', 'https://pan.quark.cn']
  ];
  let m3u8 = '';
  for (const a of attempts) {
    const url = a[0] + '/share/sharepage/video/preview' +
      '?fid=' + encodeURIComponent(f.fid) + '&fid_token=' + encodeURIComponent(f.token) +
      '&fr=' + a[1] + '&pr=ucpro&pwd_id=' + encodeURIComponent(client.pwdId) +
      '&stoken=' + encodeURIComponent(client.stoken) +
      '&resolution=' + encodeURIComponent('low,normal,high,super,2k,4k') +
      '&supports=' + encodeURIComponent('fmp4,m3u8,dolby_vision');
    const resp = await previewJson(url, a[2]);
    if (resp && resp.code === 0) {
      const urls = [];
      collectUrls(resp.data, urls);
      for (const u of urls) {
        if (u.indexOf('drive.quark.cn') < 0 && u.indexOf('dl-c-') < 0) continue;
        if (u.toLowerCase().indexOf('.m3u8') < 0) return u;
        if (!m3u8) m3u8 = u;
      }
    }
  }
  return m3u8;
}

async function fileDownloadUrl(client, f) {
  const body = {
    fids: [f.fid],
    fids_token: [f.token],
    pwd_id: client.pwdId,
    stoken: client.stoken,
    speedup_session: ''
  };
  const queries = [client.queryDl, client.query];
  let lastErr = null;
  for (const q of queries) {
    try {
      const resp = await requestJson(client, 'POST', client.base + '/file/download?' + q, body);
      const data = resp.data;
      let url = '';
      if (Array.isArray(data) && data.length) url = data[0].download_url || '';
      else if (data && typeof data === 'object') url = data.download_url || '';
      if (url) return url;
      lastErr = new ApiError(friendlyError(resp, '获取下载链接失败，文件可能已失效'));
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new ApiError('获取下载链接失败，文件可能已失效');
}

async function resolveDownload(client, f) {
  let url = '';
  if (client.platform === 'quark') {
    url = await quarkRichPreview(client, f);
    if (!url && isVideo(f.name)) url = await quarkVideoPreview(client, f);
  }
  if (!url) url = await fileDownloadUrl(client, f);
  return url;
}

/* ------------------------------ 下载文件名处理 ------------------------------ */

function hasDispositionFilename(url) {
  return /[?&](?:response-content-disposition|filename)=/i.test(String(url || ''));
}

function isOssDirectHost(url) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch (e) { return false; }
  return /\.pds\.[a-z0-9.-]*quark\.cn$/i.test(host) || /\.pds\.[a-z0-9.-]*uc\.cn$/i.test(host) ||
    /(^|\.)pds\.[a-z0-9.-]*quark\.cn$/i.test(host) || /(^|\.)pds\.[a-z0-9.-]*uc\.cn$/i.test(host);
}

function isDriveDirectHost(url) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch (e) { return false; }
  return /(^|\.)drive\.(quark|uc)\.cn$/.test(host);
}

function withDispositionName(url, filename) {
  const n = safeDownloadName(filename);
  const val = "attachment; filename*=UTF-8''" + encodeURIComponent(n);
  return url + (url.indexOf('?') >= 0 ? '&' : '?') +
    'response-content-disposition=' + encodeURIComponent(val);
}

function withFilenameParam(url, filename) {
  const n = safeDownloadName(filename);
  return url + (url.indexOf('?') >= 0 ? '&' : '?') + 'filename=' + encodeURIComponent(n);
}

function namedDirectUrl(url, filename) {
  if (hasDispositionFilename(url)) return url;
  if (isDriveDirectHost(url)) return withFilenameParam(url, filename);
  if (isOssDirectHost(url)) return withDispositionName(url, filename);
  return '';
}


/* ------------------------------ 参数校验 ------------------------------ */

function readShareParams(q) {
  const platform = q.get('platform');
  if (platform !== 'quark' && platform !== 'uc' && platform !== 'baidu') {
    throw new ApiError('平台参数错误', 400);
  }
  const pwdId = q.get('pwd_id') || '';
  if (!/^[0-9A-Za-z_-]{2,128}$/.test(pwdId)) throw new ApiError('分享 ID 格式错误', 400);
  const passcode = (q.get('passcode') || '').trim();
  if (passcode && !/^[0-9A-Za-z]{1,16}$/.test(passcode)) {
    throw new ApiError('提取码格式错误', 400);
  }
  return { platform, pwdId, passcode };
}

// 百度的目录用绝对路径（可能含中文/空格），夸克/UC 用 fid。
function validDirParam(platform, value) {
  if (!value) return true;
  if (platform === 'baidu') {
    return value.length <= 1024 && !/[\u0000-\u001f]/.test(value);
  }
  return /^[0-9A-Za-z_-]{1,128}$/.test(value);
}

function readFileParams(q) {
  const share = readShareParams(q);
  const fid = q.get('fid') || '';
  if (!/^[0-9A-Za-z_-]{1,128}$/.test(fid)) throw new ApiError('文件 ID 格式错误', 400);
  const fidToken = q.get('fid_token') || '';
  if (fidToken.length > 1024 || /[\u0000-\u001f]/.test(fidToken)) {
    throw new ApiError('文件令牌格式错误', 400);
  }
  const pdirFid = q.get('pdir_fid') || '';
  if (pdirFid && !validDirParam(share.platform, pdirFid)) {
    throw new ApiError('目录 ID 格式错误', 400);
  }
  return {
    share,
    fid,
    fidToken,
    pdirFid,
    name: safeDownloadName(q.get('name') || 'download')
  };
}

// 页面停留太久时文件 token 可能过期（报 “token校验异常”）。失败后重新拉一次
// 所在目录拿到新 token 再取直链；stoken 本身过期时强制刷新后再试。
async function resolveWithRefresh(client, f, pdirFid) {
  try {
    return await resolveDownload(client, f);
  } catch (err) {
    if (!pdirFid) throw err;
    try {
      let files;
      try {
        files = await fetchDetail(client, pdirFid);
      } catch (e1) {
        const key = client.platform + '|' + client.pwdId + '|' + client.passcode;
        tokenCache.delete(key);
        await fetchToken(client);
        files = await fetchDetail(client, pdirFid);
      }
      const hit = files.find((x) => x.fid === f.fid);
      if (!hit || !hit.token) throw err;
      return await resolveDownload(client, { fid: hit.fid, token: hit.token, name: f.name });
    } catch (e2) {
      throw err;
    }
  }
}

/* ------------------------------ 百度网盘 ------------------------------ */

// 百度分享：列目录可以匿名（share/wxlist），但签发下载直链必须带登录 Cookie
// （BDUSS/STOKEN），匿名调用 api/sharedownload 会返回 errno=9019 need verify。
// 登录 Cookie 只保存在本机服务内存（按浏览器会话），不写文件、不打印日志。
const BAIDU_BASE = 'https://pan.baidu.com';
const BAIDU_API_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const BAIDU_WXLIST_UA = 'netdisk';
const BAIDU_DL_UA = 'pan.baidu.com';
// 转存到个人网盘后，filemetas 返回的 dlink 需要百度客户端 UA。
const BAIDU_OWN_DL_UA = 'netdisk;12.24.6;piano;android-android;16;JSbridge4.4.0;jointBridge;1.1.0';
const BAIDU_TRANSFER_DIR = '/来自分享';
const BAIDU_SESSION_TTL = 2 * 60 * 60 * 1000;
const STREAM_TOKEN_TTL = 2 * 60 * 60 * 1000;
const BAIDU_SESSION_COOKIE = 'pansess';
const BAIDU_QR_COOKIE = 'panqr';

function baiduToken(pwdId) {
  const t = String(pwdId || '').trim();
  if (!t) throw new ApiError('百度分享 ID 缺失', 400);
  return t.startsWith('1') ? t : '1' + t;
}

function baiduDir(pdirFid) {
  let d = String(pdirFid || '').trim();
  if (!d || d === '0' || d === '/') return '';
  if (d[0] !== '/') d = '/' + d;
  return d;
}

function baiduSetCookieValue(cookie, name, value) {
  const kept = [];
  for (const part of String(cookie || '').split(';')) {
    const t = part.trim();
    if (!t) continue;
    const idx = t.indexOf('=');
    if (idx > 0 && t.slice(0, idx).trim() === name) continue;
    kept.push(t);
  }
  if (value !== '' && value != null) kept.push(name + '=' + value);
  return kept.join('; ');
}

function baiduMergeCookies(base, extra) {
  let out = String(base || '');
  for (const part of String(extra || '').split(';')) {
    const t = part.trim();
    const idx = t.indexOf('=');
    if (idx > 0) out = baiduSetCookieValue(out, t.slice(0, idx).trim(), t.slice(idx + 1));
  }
  return out;
}

function baiduCookieValue(cookie, name) {
  for (const part of String(cookie || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0 && part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return '';
}

function baiduLogid(cookie) {
  const v = baiduCookieValue(cookie, 'BAIDUID') || baiduCookieValue(cookie, 'BAIDUID_BFESS');
  if (!v) return '';
  try {
    return Buffer.from(v, 'utf8').toString('base64');
  } catch (e) {
    return '';
  }
}

function normalizeBaiduCookie(raw) {
  let c = String(raw || '').replace(/[\r\n]+/g, ' ').trim();
  if (!c) throw new ApiError('请先粘贴百度 Cookie（BDUSS）', 400);
  if (c.indexOf('=') < 0) c = 'BDUSS=' + c;
  if (c.length > 8192) throw new ApiError('Cookie 太长', 400);
  if (/[\u0000-\u001f]/.test(c)) throw new ApiError('Cookie 含非法字符', 400);
  if (!/(?:^|;\s*)(BDUSS|BDUSS_BFESS)=/.test(c)) {
    throw new ApiError('Cookie 里没有找到 BDUSS，请确认复制的是完整的 BDUSS=... 字段', 400);
  }
  return c;
}

function baiduErrorText(data) {
  if (!data) return '';
  return [data.errmsg, data.show_msg, data.msg, data.err_msg, data.info, data.message]
    .filter((x) => typeof x === 'string' && x.trim())
    .join(' ')
    .trim();
}

function isBaiduLoginError(data) {
  const errno = data && data.errno;
  if ([9019, -6, 31045, 31064, 31066].indexOf(errno) >= 0) return true;
  const text = baiduErrorText(data).toLowerCase();
  return /need verify|not login|登录|auth fail|cookie|会话/.test(text);
}

function baiduLoginError(message) {
  return new ApiError(message || '百度网盘登录态无效或已过期，请重新粘贴 Cookie',
    401, 'BAIDU_LOGIN');
}

function baiduListError(data, passcode) {
  if (isBaiduLoginError(data)) {
    return baiduLoginError('百度网盘需要登录后才能继续，请粘贴你的 BDUSS/STOKEN');
  }
  const errno = data && data.errno;
  const errtype = String((data && data.errtype) || '');
  const text = baiduErrorText(data);
  if (errtype === 'mispwd-9' || errno === -9) {
    return new ApiError(passcode
      ? '百度网盘提取码错误，请检查后重试'
      : '该百度网盘分享需要提取码，请输入提取码后重试');
  }
  if (errno === -12) return new ApiError('该百度网盘分享需要提取码，请输入提取码后重试');
  if (errno === -21 || /取消/.test(text)) return new ApiError('该百度网盘分享已被取消');
  if (errtype === 'mis_105' || /不存在/.test(text)) return new ApiError('分享链接不存在或已失效');
  if (errtype === '10' || errtype === 'expired' || /过期/.test(text)) {
    return new ApiError('该百度网盘分享已过期');
  }
  if (errno === -130) return new ApiError('百度网盘分享不存在、已失效或已被取消');
  if (errno === 2) return new ApiError('百度返回「链接出错了」，分享链接可能无效或接口已变更');
  if (/违规|侵权|和谐/.test(text)) return new ApiError('分享内容不可用：' + text);
  if (text) return new ApiError('百度网盘解析失败：' + text);
  return new ApiError('百度网盘解析失败（errno=' + errno + '）');
}

async function baiduWxlistPage(token, passcode, dir, page, cookie) {
  const form = new URLSearchParams({
    shorturl: token,
    dir: dir || '',
    root: dir ? '0' : '1',
    pwd: passcode || '',
    page: String(page),
    num: '1000',
    order: 'time'
  });
  const headers = {
    'User-Agent': BAIDU_WXLIST_UA,
    'Referer': BAIDU_BASE + '/disk/home',
    'Content-Type': 'application/x-www-form-urlencoded',
    'Accept': 'application/json, text/plain, */*'
  };
  // 百度现在对部分分享的目录接口也要求登录态；有会话时必须带上 Cookie。
  if (cookie) headers['Cookie'] = cookie;
  const res = await fetch(BAIDU_BASE +
    '/share/wxlist?channel=weixin&version=2.2.2&clienttype=25&web=1', {
    method: 'POST',
    headers,
    body: form.toString(),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT)
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new ApiError('百度接口返回异常（HTTP ' + res.status + '），请稍后重试');
  }
  let cookieAdd = '';
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie() : [];
  for (const line of setCookies) {
    const m = /^([^=]+)=([^;]*)/.exec(line);
    if (m) cookieAdd = baiduSetCookieValue(cookieAdd, m[1].trim(), m[2]);
  }
  return { data, cookieAdd };
}

async function baiduWxlistAll(token, passcode, dir, cookie) {
  let info = {};
  let cookieAdd = '';
  const rows = [];
  for (let page = 1; page <= 20; page++) {
    const r = await baiduWxlistPage(token, passcode, dir, page, cookie);
    const data = r.data;
    if (data.errno != null && data.errno !== 0) throw baiduListError(data, passcode);
    const node = data.data || {};
    if (page === 1) info = node;
    const batch = Array.isArray(node.list) ? node.list : [];
    rows.push(...batch);
    if (r.cookieAdd) cookieAdd = r.cookieAdd;
    const hasMore = node.has_more;
    const more = hasMore != null
      ? String(hasMore) === '1' || String(hasMore) === 'true'
      : batch.length >= 1000;
    if (!more || !batch.length) break;
  }
  return { info, rows, cookieAdd };
}

function decodeBaiduSeckey(value) {
  return String(value || '').replace(/-/g, '+').replace(/~/g, '=').replace(/_/g, '/');
}

function baiduRowsToFiles(rows, parentDir) {
  const out = [];
  for (const item of rows) {
    if (!item || typeof item !== 'object') continue;
    const name = item.server_filename || item.name || '';
    const fsId = item.fs_id;
    if (!name || fsId == null) continue;
    const isDir = String(item.isdir) === '1' || item.isdir === 1 || item.isdir === true;
    let path = String(item.path || '');
    if (isDir && !path) path = (parentDir || '') + '/' + name;
    out.push({
      fid: isDir ? path : String(fsId),
      token: '',
      name,
      size: typeof item.size === 'number' ? item.size : (Number(item.size) || -1),
      dir: isDir
    });
  }
  return out;
}

async function baiduList(token, passcode, dir, cookie) {
  const r = await baiduWxlistAll(token, passcode, dir, cookie);
  const info = r.info || {};
  return {
    files: baiduRowsToFiles(r.rows, dir),
    shareid: String(info.shareid || ''),
    uk: String(info.uk || ''),
    seckey: decodeBaiduSeckey(info.seckey || ''),
    title: String(info.title || '').replace(/^\/+/, ''),
    cookieAdd: r.cookieAdd
  };
}

async function baiduWhoami(cookie) {
  try {
    const r = await rawRequest({
      url: BAIDU_BASE + '/api/whoami?t=' + Date.now(),
      headers: {
        'Cookie': cookie,
        'User-Agent': BAIDU_API_UA,
        'Referer': BAIDU_BASE + '/disk/home',
        'Accept': 'application/json, text/plain, */*'
      }
    });
    const d = r.data && (r.data.data || r.data);
    if (!d) return '';
    return String(d.baidu_name || d.netdisk_name || d.name || '');
  } catch (e) {
    return '';
  }
}

// 校验百度登录态并取 bdstoken。
// 主路径：抓 pan.baidu.com/disk/home 首页 HTML（能拿到 bdstoken 就说明对网盘有效）。
// gettemplatevariable 对扫码换来的 Cookie 有时会返回 errno=-6，不能当唯一判据，只做兜底。
async function baiduSessionInfo(cookie) {
  let homeHtml = '';
  let homeUrl = '';
  try {
    const res = await fetch(BAIDU_BASE + '/disk/home', {
      headers: {
        'Cookie': cookie,
        'User-Agent': BAIDU_API_UA,
        'Referer': BAIDU_BASE + '/',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT)
    });
    homeUrl = res.url || '';
    homeHtml = await res.text();
    const btMatch = homeHtml.match(/bdstoken\s*["']?\s*[:=]\s*["']?([0-9a-fA-F]{32})/);
    if (btMatch) {
      const um = homeHtml.match(/"username"\s*:\s*"([^"]+)"/);
      const nickname = (um && um[1]) || await baiduWhoami(cookie);
      return { bdstoken: btMatch[1], username: nickname || '', loginstate: 1 };
    }
    let isPassport = false;
    try { isPassport = /passport\.baidu\.com$/i.test(new URL(homeUrl).hostname); } catch (e) {}
    if (isPassport ||
        /请登录|登录百度账号|扫码登录|短信登录|账号登录/i.test(homeHtml)) {
      throw baiduLoginError('百度 Cookie 无效或已过期，请重新登录');
    }
  } catch (e) {
    if (e && e.code === 'BAIDU_LOGIN') throw e;
    // 网络或解析异常，继续走接口兜底
  }

  // 兜底：gettemplatevariable
  const url = BAIDU_BASE + '/api/gettemplatevariable?' + new URLSearchParams({
    channel: 'chunlei',
    web: '1',
    app_id: '250528',
    clienttype: '0',
    fields: JSON.stringify(['bdstoken', 'username', 'loginstate'])
  }).toString();
  const r = await rawRequest({
    url,
    headers: {
      'Cookie': cookie,
      'User-Agent': BAIDU_API_UA,
      'Referer': BAIDU_BASE + '/disk/home',
      'Accept': 'application/json, text/plain, */*'
    }
  });
  const data = r.data;
  if (!data) throw new ApiError('百度登录态校验失败（HTTP ' + r.status + '）');
  if (data.errno != null && data.errno !== 0) {
    if (isBaiduLoginError(data)) {
      throw baiduLoginError('百度 Cookie 无效或已过期，请重新登录');
    }
    throw new ApiError('百度登录态校验失败：' + (baiduErrorText(data) || ('errno=' + data.errno)));
  }
  const result = data.result || {};
  if (result.loginstate != null && String(result.loginstate) !== '1') {
    throw baiduLoginError('百度 Cookie 不是有效的登录态，请重新登录');
  }
  const bt = String(result.bdstoken || '');
  if (!bt) throw baiduLoginError('没能确认百度登录态，请重新登录');
  return {
    bdstoken: bt,
    username: String(result.username || await baiduWhoami(cookie) || ''),
    loginstate: 1
  };
}

async function baiduSign(token, bdstoken, cookie, shareid, uk) {
  const attempts = [
    { surl: token, fields: 'sign,timestamp', view_mode: '1' },
    { shareid: shareid, uk: uk, fields: 'sign,timestamp' }
  ];
  for (const extra of attempts) {
    const params = {
      channel: 'chunlei',
      web: '1',
      app_id: '250528',
      clienttype: '0'
    };
    for (const k of Object.keys(extra)) {
      if (extra[k] != null && extra[k] !== '') params[k] = extra[k];
    }
    if (bdstoken) params.bdstoken = bdstoken;
    const logid = baiduLogid(cookie);
    if (logid) params.logid = logid;
    const url = BAIDU_BASE + '/share/tplconfig?' + new URLSearchParams(params).toString();
    try {
      const r = await rawRequest({
        url,
        headers: {
          'Cookie': cookie,
          'User-Agent': BAIDU_API_UA,
          'Referer': BAIDU_BASE + '/s/' + token,
          'Accept': 'application/json, text/plain, */*'
        }
      });
      const data = r.data;
      if (data && isBaiduLoginError(data)) {
        throw baiduLoginError('百度网盘登录态已失效，请重新粘贴 Cookie');
      }
      if (data && data.errno === 0 && data.data && data.data.sign && data.data.timestamp) {
        return { sign: String(data.data.sign), timestamp: Number(data.data.timestamp) };
      }
    } catch (e) {
      if (e && e.code === 'BAIDU_LOGIN') throw e;
      // 换下一套参数再试
    }
  }
  throw new ApiError('没能取得百度网盘下载签名，请重新解析分享链接后再试');
}

function baiduDownloadError(data) {
  if (isBaiduLoginError(data)) {
    return baiduLoginError('百度网盘直链签发需要有效登录态，请重新粘贴 Cookie');
  }
  const errno = data && data.errno;
  const text = baiduErrorText(data);
  if (errno === -20) return new ApiError('百度触发了风控验证码，请稍后再试，或先在浏览器里完成验证');
  if (errno === 112) return new ApiError('百度下载签名已过期，请重新解析分享链接后再试');
  if (errno === 118) return new ApiError('百度返回「没有下载权限」（118），提取码或登录态可能不对，请重新解析');
  if (errno === -9) return new ApiError('百度返回「文件不存在」，分享可能已失效');
  if (errno === -1) return new ApiError('百度返回「文件违规」，该内容无法下载');
  if (errno === 121) return new ApiError('一次选择的文件过多，请减少数量后再试');
  if (errno === 116) return new ApiError('百度返回「分享不存在」');
  if (errno === 2) return new ApiError('百度返回「下载失败」，请稍后重试');
  if (errno === 113) return new ApiError('百度返回「传参错误」，接口字段可能已变更');
  if (errno === 31045 || errno === 31064 || errno === 31066) {
    return baiduLoginError('百度网盘登录态已失效，请重新粘贴 Cookie');
  }
  return new ApiError('百度网盘签发直链失败（errno=' + errno + (text ? '，' + text : '') + '）');
}

async function baiduSharedownload(opts) {
  const { token, passcode, cookie, fsId, shareId, uk, bdstoken } = opts;
  let seckey = opts.seckey;
  let signInfo = await baiduSign(token, bdstoken, cookie, shareId, uk);
  let refreshedSign = false;
  let refreshedSeckey = false;
  const variants = [
    { clienttype: '0', ua: 'netdisk;', withType: false },
    { clienttype: '12', ua: BAIDU_API_UA, withType: true },
    { clienttype: '12', ua: 'netdisk;', withType: true }
  ];
  let variantIndex = 0;
  let last = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const v = variants[variantIndex];
    const params = {
      app_id: '250528',
      channel: 'chunlei',
      web: '1',
      clienttype: v.clienttype,
      sign: signInfo.sign,
      timestamp: String(signInfo.timestamp)
    };
    if (bdstoken) params.bdstoken = bdstoken;
    const logid = baiduLogid(cookie);
    if (logid) params.logid = logid;
    const numericId = /^\d+$/.test(String(fsId));
    const body = new URLSearchParams({
      encrypt: '0',
      fid_list: numericId ? '[' + Number(fsId) + ']' : JSON.stringify([String(fsId)]),
      primaryid: String(shareId),
      uk: String(uk),
      product: 'share'
    });
    if (v.withType) body.set('type', 'nolimit');
    if (seckey) body.set('extra', JSON.stringify({ sekey: seckey }));
    const r = await rawRequest({
      method: 'POST',
      url: BAIDU_BASE + '/api/sharedownload?' + new URLSearchParams(params).toString(),
      headers: {
        'Cookie': cookie,
        'User-Agent': v.ua,
        'Referer': BAIDU_BASE + '/disk/home',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json, text/plain, */*'
      },
      body: body.toString()
    });
    const data = r.data;
    if (!data) throw new ApiError('百度下载接口返回异常（HTTP ' + r.status + '）');
    last = data;
    const list = data.list;
    const entry = Array.isArray(list) ? list[0] : null;
    if ((data.errno == null || data.errno === 0) && entry) {
      let dlink = entry.dlink;
      if (Array.isArray(dlink)) {
        const first = dlink[0];
        dlink = first && first.dlink ? first.dlink : first;
      }
      dlink = String(dlink || '').trim().replace(/&amp;/g, '&');
      if (dlink) {
        if (dlink.startsWith('//')) dlink = 'https:' + dlink;
        return dlink;
      }
    }
    if (isBaiduLoginError(data)) throw baiduDownloadError(data);
    const errno = data.errno;
    if (errno === 112 && !refreshedSign) {
      refreshedSign = true;
      signInfo = await baiduSign(token, bdstoken, cookie, shareId, uk);
      continue;
    }
    if (errno === 118 && !refreshedSeckey) {
      refreshedSeckey = true;
      const fresh = await baiduList(token, passcode, '', cookie);
      seckey = fresh.seckey || seckey;
      continue;
    }
    if ((errno === 2 || errno === 113) && variantIndex + 1 < variants.length) {
      variantIndex++;
      continue;
    }
    if ((errno == null || errno === 0) && !entry) {
      if (typeof list === 'string') {
        throw new ApiError('该文件过大或受限制，百度要求先转存到网盘后再下载',
          200, 'BAIDU_NEED_TRANSFER');
      }
      throw new ApiError('百度没有返回下载直链，请稍后重试或重新解析');
    }
    throw baiduDownloadError(data);
  }
  throw baiduDownloadError(last || {});
}

function baiduOwnApiHeaders(cookie, referer, contentType) {
  const headers = {
    'Cookie': cookie,
    'User-Agent': BAIDU_API_UA,
    'Referer': referer || (BAIDU_BASE + '/disk/main'),
    'Accept': 'application/json, text/plain, */*'
  };
  if (contentType) headers['Content-Type'] = contentType;
  return headers;
}

async function baiduEnsureFolder(cookie, bdstoken, folderPath) {
  if (!bdstoken) return false;
  const body = new URLSearchParams({
    path: folderPath,
    isdir: '1',
    size: '',
    block_list: '[]',
    rtype: '3',
    method: 'post',
    dataType: 'json'
  });
  const query = new URLSearchParams({
    a: 'commit',
    channel: 'chunlei',
    web: '1',
    app_id: '250528',
    clienttype: '0',
    bdstoken
  });
  const r = await rawRequest({
    method: 'POST',
    url: BAIDU_BASE + '/api/create?' + query.toString(),
    headers: baiduOwnApiHeaders(cookie, BAIDU_BASE + '/disk/main',
      'application/x-www-form-urlencoded; charset=UTF-8'),
    body: body.toString()
  });
  const data = r.data;
  const errno = data && Number(data.errno);
  return !!data && (errno === 0 || errno === -8);
}

async function baiduOwnList(dir, cookie, bdstoken) {
  const params = new URLSearchParams({
    clienttype: '0',
    app_id: '250528',
    web: '1',
    order: 'time',
    desc: '1',
    showempty: '0',
    page: '1',
    num: '1000',
    dir
  });
  if (bdstoken) params.set('bdstoken', bdstoken);
  const r = await rawRequest({
    url: BAIDU_BASE + '/api/list?' + params.toString(),
    headers: baiduOwnApiHeaders(cookie, BAIDU_BASE + '/disk/main')
  });
  const data = r.data;
  if (!data || Number(data.errno) !== 0) return [];
  return Array.isArray(data.list) ? data.list : [];
}

async function baiduVerifyRandsk(token, passcode, bdstoken, cookie) {
  const raw = String(token || '');
  const surl = raw.startsWith('1') ? raw.slice(1) : raw;
  const params = new URLSearchParams({
    surl,
    bdstoken: String(bdstoken || ''),
    t: String(Date.now()),
    channel: 'chunlei',
    web: '1',
    app_id: '250528',
    clienttype: '0'
  });
  const logid = baiduLogid(cookie);
  if (logid) params.set('logid', logid);
  const body = new URLSearchParams({
    pwd: passcode || '',
    vcode: '',
    vcode_str: ''
  });
  const r = await rawRequest({
    method: 'POST',
    url: BAIDU_BASE + '/share/verify?' + params.toString(),
    headers: {
      'Cookie': cookie,
      'User-Agent': BAIDU_API_UA,
      'Referer': BAIDU_BASE + '/share/init?surl=' + surl,
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'Accept': 'application/json, text/plain, */*'
    },
    body: body.toString()
  });
  const data = r.data;
  if (!data) throw new ApiError('百度提取码校验接口返回异常（HTTP ' + r.status + '）');
  if (data.errno != null && Number(data.errno) !== 0) {
    if (isBaiduLoginError(data)) {
      throw baiduLoginError('百度网盘登录态已失效，请重新登录后再试');
    }
    const errno = Number(data.errno);
    const text = baiduErrorText(data);
    if (errno === -9 || errno === -12) {
      throw new ApiError('百度提取码校验失败，请确认提取码后重试');
    }
    if (errno === 105 || errno === -62 || /风控|限流|验证码/.test(text)) {
      throw new ApiError('百度提取码校验触发风控/验证码，请过几分钟再试');
    }
    throw new ApiError('百度提取码校验失败（errno=' + data.errno +
      (text ? '，' + text : '') + '）');
  }
  const randsk = String(data.randsk || '').trim();
  if (!randsk) throw new ApiError('百度未返回分享校验信息，请重新解析分享链接');
  try { return decodeURIComponent(randsk); } catch (e) { return randsk; }
}

async function baiduTransferShareFile(opts) {
  const { cookie, bdstoken, shareId, uk, seckey, fsId, toDir } = opts;
  let authCookie = cookie;
  if (seckey && !baiduCookieValue(authCookie, 'BDCLND')) {
    authCookie = baiduSetCookieValue(authCookie, 'BDCLND', seckey);
  }
  const query = new URLSearchParams({
    shareid: String(shareId),
    from: String(uk),
    channel: 'chunlei',
    sekey: seckey || '',
    ondup: 'newcopy',
    web: '1',
    app_id: '250528',
    bdstoken: String(bdstoken || ''),
    clienttype: '0'
  });
  const body = new URLSearchParams({
    fsidlist: JSON.stringify([String(fsId)]),
    path: toDir
  });
  const r = await rawRequest({
    method: 'POST',
    url: BAIDU_BASE + '/share/transfer?' + query.toString(),
    headers: Object.assign(baiduOwnApiHeaders(authCookie, BAIDU_BASE + '/s/',
      'application/x-www-form-urlencoded; charset=UTF-8'), { 'Origin': BAIDU_BASE }),
    body: body.toString()
  });
  const data = r.data;
  if (!data) throw new ApiError('百度转存接口返回异常（HTTP ' + r.status + '）');
  if (data.errno != null && Number(data.errno) !== 0) {
    if (isBaiduLoginError(data)) {
      throw baiduLoginError('百度网盘登录态已失效，请重新登录后再试');
    }
    const text = baiduErrorText(data);
    const errno = Number(data.errno);
    if (errno === 105 || /风控|限流/.test(text)) {
      throw new ApiError('百度自动转存触发风控限流，请过几分钟再试');
    }
    if (errno === 12) {
      throw new ApiError('百度要求完成验证后才能转存，请稍后重试或先在百度网盘网页完成验证');
    }
    if (errno === -8) {
      throw new ApiError('自动转存失败：目标目录已有同名文件');
    }
    throw new ApiError('自动转存到百度网盘失败（errno=' + data.errno +
      (text ? '，' + text : '') + '）');
  }
  const list = (data.extra && Array.isArray(data.extra.list)) ? data.extra.list
    : (Array.isArray(data.list) ? data.list : (Array.isArray(data.info) ? data.info : []));
  const first = list[0] || {};
  const newFsId = String(first.to_fs_id || first.to_fsid || first.fs_id || first.toFsid || '').trim();
  const to = String(first.to || first.path || '').trim();
  return { fsId: newFsId, to };
}

async function baiduOwnDlink(fsId, cookie, bdstoken) {
  const params = new URLSearchParams({
    dlink: '1',
    fsids: JSON.stringify([String(fsId)]),
    clienttype: '0',
    app_id: '250528',
    web: '1'
  });
  if (bdstoken) params.set('bdstoken', bdstoken);
  const r = await rawRequest({
    url: BAIDU_BASE + '/api/filemetas?' + params.toString(),
    headers: baiduOwnApiHeaders(cookie, BAIDU_BASE + '/disk/main')
  });
  const data = r.data;
  if (!data) throw new ApiError('百度文件信息接口返回异常（HTTP ' + r.status + '）');
  if (data.errno != null && Number(data.errno) !== 0) {
    if (isBaiduLoginError(data)) {
      throw baiduLoginError('百度网盘登录态已失效，请重新登录后再试');
    }
    const text = baiduErrorText(data);
    throw new ApiError('获取转存文件下载地址失败（errno=' + data.errno +
      (text ? '，' + text : '') + '）');
  }
  const info = Array.isArray(data.info) ? data.info
    : (Array.isArray(data.list) ? data.list : []);
  let dlink = info[0] && info[0].dlink;
  if (Array.isArray(dlink)) {
    const first = dlink[0];
    dlink = first && first.dlink ? first.dlink : first;
  }
  dlink = String(dlink || '').trim().replace(/&amp;/g, '&');
  if (!dlink) throw new ApiError('百度没有返回转存文件的下载地址，请稍后再试');
  if (dlink.startsWith('//')) dlink = 'https:' + dlink;
  return dlink;
}

async function baiduTransferAndDlink(opts) {
  const { cookie, shareCookie, bdstoken, token, passcode, shareId, uk,
    seckey, fsId, name, size } = opts;
  let authCookie = shareCookie;
  let transferSeckey = seckey;
  if (passcode) {
    // 转存必须使用 /share/verify 返回的 randsk 作为 BDCLND（旧值必须先移除）。
    const verifyCookie = baiduSetCookieValue(shareCookie, 'BDCLND', '');
    const randsk = await baiduVerifyRandsk(token, passcode, bdstoken, verifyCookie);
    authCookie = baiduSetCookieValue(shareCookie, 'BDCLND', randsk);
    transferSeckey = randsk;
  }
  let toDir = BAIDU_TRANSFER_DIR;
  let transferDir = toDir;
  let folderOk = false;
  try {
    folderOk = await baiduEnsureFolder(cookie, bdstoken, toDir);
  } catch (e) {
    folderOk = false;
  }
  if (!folderOk) {
    toDir = '/';
    transferDir = '/';
  }
  const transferred = await baiduTransferShareFile({
    cookie: authCookie,
    bdstoken,
    shareId,
    uk,
    seckey: transferSeckey,
    fsId,
    toDir
  });
  let newFsId = transferred.fsId;
  if (!newFsId) {
    const rows = await baiduOwnList(toDir, cookie, bdstoken);
    const match = rows.find((row) => {
      if (!row || String(row.isdir) === '1') return false;
      if (transferred.to && String(row.path || '') === transferred.to) return true;
      if (String(row.server_filename || '') !== String(name || '')) return false;
      if (Number.isFinite(size) && size >= 0 && Number(row.size) !== size) return false;
      return true;
    });
    if (!match) {
      throw new ApiError('已提交转存，但未找到转存后的文件，请重新点击下载');
    }
    newFsId = String(match.fs_id || '');
  }
  if (!newFsId) {
    throw new ApiError('已提交转存，但未找到转存后的文件，请重新点击下载');
  }
  const dlink = await baiduOwnDlink(newFsId, cookie, bdstoken);
  return { url: dlink, fsId: newFsId, transferDir };
}

async function resolveBaiduDownload(opts) {
  const { pwdId, passcode, pdirFid, fsId, cookie } = opts;
  const token = baiduToken(pwdId);
  const dir = baiduDir(pdirFid);
  const listing = await baiduList(token, passcode, dir, cookie);
  const fsKey = String(fsId);
  const target = listing.files.find((f) => !f.dir && f.fid === fsKey);
  if (!target) {
    throw new ApiError('文件不存在或分享内容已变化，请重新解析后再试');
  }
  const tpl = await baiduSessionInfo(cookie);
  const shareCookie = baiduMergeCookies(cookie, listing.cookieAdd);
  try {
    const dlink = await baiduSharedownload({
      token,
      passcode,
      cookie: shareCookie,
      fsId: fsKey,
      shareId: listing.shareid,
      uk: listing.uk,
      seckey: listing.seckey,
      bdstoken: tpl.bdstoken
    });
    return { url: dlink, username: tpl.username, ua: BAIDU_DL_UA, transferred: false };
  } catch (e) {
    if (!(e && e.code === 'BAIDU_NEED_TRANSFER')) throw e;
    const result = await baiduTransferAndDlink({
      cookie,
      shareCookie,
      bdstoken: tpl.bdstoken,
      token,
      passcode,
      shareId: listing.shareid,
      uk: listing.uk,
      seckey: listing.seckey,
      fsId: fsKey,
      name: target.name,
      size: target.size
    });
    return {
      url: result.url,
      username: tpl.username,
      ua: BAIDU_OWN_DL_UA,
      transferred: true,
      transferDir: result.transferDir
    };
  }
}

function baiduSessionFromReq(req) {
  const token = getCookie(req, BAIDU_SESSION_COOKIE);
  if (!token) return null;
  const data = unsealState(token);
  if (!data || data.kind !== 'baidu-session' || !data.cookie ||
      !Number.isFinite(data.exp) || data.exp <= Date.now()) return null;
  return { cookie: data.cookie, username: data.username || '', exp: data.exp };
}

function baiduSessionCookie(req, cookie, username) {
  const exp = Date.now() + BAIDU_SESSION_TTL;
  const token = sealState({
    kind: 'baidu-session',
    cookie,
    username: username || '',
    exp
  });
  return cookieHeader(req, BAIDU_SESSION_COOKIE, token, BAIDU_SESSION_TTL / 1000);
}

function requireBaiduSession(req) {
  const sess = baiduSessionFromReq(req);
  if (!sess) {
    throw baiduLoginError('百度网盘下载需要登录：请先扫码登录或粘贴你的 BDUSS/STOKEN 登录态');
  }
  return sess;
}

/* ------------------------------ 百度扫码登录 ------------------------------ */
// 链路：
//   1. getqrcode 取二维码 + sign（channel_id），同时保留它下发的 BAIDUID 会话
//   2. unicast 长轮询扫码状态，确认后拿到临时凭证 v
//   3. qrbdusslogin 用 v 换 BDUSS/STOKEN（逐跳收集 Set-Cookie），再访问网盘激活
// 二维码的中间状态放在加密的 panqr Cookie 里，登录成功后换发 pansess Cookie。
// 这样即使 Vercel 把请求分到不同函数实例，扫码流程也不会丢状态。

function baiduQrStateFromReq(req) {
  const token = getCookie(req, BAIDU_QR_COOKIE);
  if (!token) return null;
  const data = unsealState(token);
  if (!data || data.kind !== 'baidu-qr' || !data.token) return null;
  const qr = {
    token: String(data.token),
    gid: data.gid || '',
    jar: new Map(Array.isArray(data.jar) ? data.jar : []),
    createdAt: Number(data.createdAt) || 0,
    expiresIn: Number(data.expiresIn) || 120,
    imgUrl: '',
    busy: false
  };
  if (Date.now() - qr.createdAt > qr.expiresIn * 1000 + 5000) return null;
  return qr;
}

function baiduQrCookie(req, qr) {
  const payload = {
    kind: 'baidu-qr',
    token: qr.token,
    gid: qr.gid || '',
    jar: Array.from(qr.jar.entries()),
    createdAt: qr.createdAt,
    expiresIn: qr.expiresIn
  };
  const remaining = Math.ceil((qr.createdAt + (qr.expiresIn + 5) * 1000 - Date.now()) / 1000);
  return cookieHeader(req, BAIDU_QR_COOKIE, sealState(payload), Math.max(0, remaining));
}

function collectSetCookies(res, jar) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const line of list) {
    const m = /^([^=]+)=([^;]*)/.exec(line);
    if (m) jar.set(m[1].trim(), m[2]);
  }
}

function jarToCookie(jar) {
  return Array.from(jar.entries()).map(([k, v]) => k + '=' + v).join('; ');
}

function parseBaiduJsonp(text) {
  let s = String(text || '').trim();
  s = s.replace(/'([^'\\\n\r]*)'\s*:/g, '"$1":');
  if (s.charAt(0) === '{') {
    try { return JSON.parse(s); } catch (e) { /* fallthrough */ }
  }
  const i = s.indexOf('(');
  const j = s.lastIndexOf(')');
  if (i >= 0 && j > i) {
    try { return JSON.parse(s.slice(i + 1, j)); } catch (e) { /* fallthrough */ }
  }
  try { return JSON.parse(s); } catch (e) { return null; }
}

function asObject(v) {
  if (v && typeof v === 'string') {
    try { return JSON.parse(v); } catch (e) { return null; }
  }
  return v && typeof v === 'object' ? v : null;
}

async function baiduQrStart() {
  const gid = crypto.randomUUID().toUpperCase();
  const url = 'https://passport.baidu.com/v2/api/getqrcode?lp=pc&qrloginfrom=pc' +
    '&gid=' + encodeURIComponent(gid) +
    '&apiver=v3&tpl=netdisk&callback=tangram_guid_callback&tt=' + Date.now();
  const res = await fetch(url, {
    headers: { 'User-Agent': BAIDU_API_UA, 'Referer': 'https://passport.baidu.com/' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT)
  });
  const jar = new Map();
  collectSetCookies(res, jar);
  const json = parseBaiduJsonp(await res.text());
  const data = (json && json.data) || json;
  let imgUrl = data && data.imgurl;
  const token = data && data.sign;
  if (!imgUrl || !token) throw new ApiError('获取百度登录二维码失败，请稍后重试');
  imgUrl = String(imgUrl);
  if (!/^https?:\/\//i.test(imgUrl)) imgUrl = 'https://' + imgUrl.replace(/^\/+/, '');
  return {
    token: String(token),
    gid,
    jar,
    imgUrl,
    createdAt: Date.now(),
    expiresIn: 120,
    busy: false
  };
}

async function baiduQrImageDataUrl(qr) {
  try {
    const res = await fetch(qr.imgUrl, {
      headers: {
        'User-Agent': BAIDU_API_UA,
        'Referer': 'https://passport.baidu.com/',
        'Cookie': jarToCookie(qr.jar)
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT)
    });
    if (!res.ok) return '';
    const type = (res.headers.get('content-type') || 'image/png').split(';')[0];
    if (!/^image\//.test(type)) return '';
    const buf = Buffer.from(await res.arrayBuffer());
    return 'data:' + type + ';base64,' + buf.toString('base64');
  } catch (e) {
    return '';
  }
}

async function baiduActivatePan(jar) {
  try {
    let current = BAIDU_BASE + '/disk/home';
    for (let i = 0; i < 5; i++) {
      const cookieHeader = jarToCookie(jar);
      const res = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': BAIDU_API_UA,
          'Referer': BAIDU_BASE + '/',
          ...(cookieHeader ? { 'Cookie': cookieHeader } : {})
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT)
      });
      collectSetCookies(res, jar);
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        current = new URL(loc, current).toString();
        continue;
      }
      break;
    }
  } catch (e) { /* 激活失败不阻断 */ }
}

async function baiduQrExchange(qr, v) {
  const raw = String(v || '').trim();
  if (!raw) throw new Error('扫码凭证为空，请重新扫码');
  let target;
  if (/^https?:\/\//i.test(raw)) {
    target = raw;
  } else {
    const now = Date.now();
    target = 'https://passport.baidu.com/v3/login/main/qrbdusslogin' +
      '?v=' + now +
      '&bduss=' + encodeURIComponent(raw) +
      '&u=' + encodeURIComponent(BAIDU_BASE + '/disk/home') +
      '&loginVersion=v4&qrcode=1&tpl=netdisk&apiver=v3&tt=' + now +
      '&traceid=&time=' + Math.floor(now / 1000) + '&alg=v3';
  }

  const jar = new Map(qr.jar);
  let body = '';
  let current = target;
  for (let i = 0; i < 6; i++) {
    const cookieHeader = jarToCookie(jar);
    const res = await fetch(current, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': BAIDU_API_UA,
        'Referer': 'https://passport.baidu.com/',
        ...(cookieHeader ? { 'Cookie': cookieHeader } : {})
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT)
    });
    collectSetCookies(res, jar);
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      current = new URL(loc, current).toString();
      continue;
    }
    body = await res.text();
    break;
  }

  let parsed = null;
  try { parsed = parseBaiduJsonp(body); } catch (e) {}
  const sess = parsed && parsed.data && parsed.data.session;
  if (sess) {
    if (sess.bduss && !jar.has('BDUSS')) jar.set('BDUSS', sess.bduss);
    if (sess.stoken && !jar.has('STOKEN')) jar.set('STOKEN', sess.stoken);
    if (sess.ptoken && !jar.has('PTOKEN')) jar.set('PTOKEN', sess.ptoken);
  }
  if (!jar.has('BDUSS')) {
    const no = parsed && parsed.errInfo && parsed.errInfo.no;
    const msg = parsed && parsed.errInfo && parsed.errInfo.msg;
    throw new Error('百度登录兑换失败' + (no ? '（' + no + (msg ? '：' + msg : '') + '）' : '') +
      '，请重新扫码');
  }
  await baiduActivatePan(jar);
  qr.jar = jar;
  return jarToCookie(jar);
}

async function baiduQrPoll(qr) {
  if (!qr || !qr.token) return { status: 'idle', message: '请先生成二维码' };
  if (Date.now() - qr.createdAt > qr.expiresIn * 1000 + 5000) {
    return { status: 'expired', message: '二维码已过期，请点击刷新' };
  }
  if (qr.busy) return { status: 'waiting', message: '等待扫码…' };
  qr.busy = true;
  try {
    // unicast 是长轮询（约 30s），超时必须大于 30s，否则扫码瞬间状态会丢
    const cb = 'tangram_guid_' + Date.now();
    const url = 'https://passport.baidu.com/channel/unicast?channel_id=' +
      encodeURIComponent(qr.token) +
      '&tpl=netdisk&gid=' + encodeURIComponent(qr.gid || '') +
      '&callback=' + cb + '&apiver=v3&tt=' + Date.now() + '&_=' + (Date.now() + 2);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 32000);
    let json = null;
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': BAIDU_API_UA,
          'Referer': 'https://passport.baidu.com/',
          'Cookie': jarToCookie(qr.jar)
        },
        signal: ctl.signal
      });
      collectSetCookies(res, qr.jar);
      json = parseBaiduJsonp(await res.text());
    } catch (e) {
      return { status: 'waiting', message: '等待扫码…' };
    } finally {
      clearTimeout(timer);
    }

    const cv = asObject(json && json.channel_v);
    if (!cv || !cv.v) {
      return {
        status: 'waiting',
        message: cv && cv.status ? '已扫描，请在手机上确认登录…' : '等待扫码…'
      };
    }

    try {
      const cookie = await baiduQrExchange(qr, cv.v);
      const info = await baiduSessionInfo(cookie);
      return { status: 'success', message: '登录成功', cookie, username: info.username || '' };
    } catch (e) {
      return { status: 'error', message: (e && e.message) || '百度登录失败，请重新扫码' };
    }
  } finally {
    qr.busy = false;
  }
}

function makeStreamToken(info) {
  const payload = Object.assign({ kind: 'stream' }, info, {
    exp: Date.now() + STREAM_TOKEN_TTL
  });
  return '/api/stream?t=' + sealState(payload);
}

/* ------------------------------ 流式下载（单连接 / 多线程 Range） ------------------------------ */

const STREAM_MAX_THREADS = 8;
const BAIDU_STREAM_THREADS = Math.max(1, Math.min(STREAM_MAX_THREADS,
  Number(process.env.BAIDU_STREAM_THREADS) || 4));
const STREAM_CHUNK_BYTES = Math.max(64 * 1024,
  Number(process.env.STREAM_CHUNK_BYTES) || 4 * 1024 * 1024);

function streamBaseHeaders(item) {
  const headers = {
    'User-Agent': item.ua,
    'Referer': item.referer,
    'Accept': '*/*',
    'Accept-Encoding': 'identity'
  };
  if (item.cookie) headers['Cookie'] = item.cookie;
  return headers;
}

async function preflightRange(item, signal) {
  const headers = streamBaseHeaders(item);
  headers['Range'] = 'bytes=0-0';
  const res = await fetch(item.url, { headers, signal, redirect: 'follow' });
  const contentType = res.headers.get('content-type') || 'application/octet-stream';
  let supported = false;
  let total = -1;
  if (res.status === 206) {
    const cr = res.headers.get('content-range') || '';
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(cr.trim());
    if (m && m[3] !== '*') {
      total = Number(m[3]);
      supported = Number.isFinite(total) && total >= 0;
    }
  }
  try {
    if (res.body && typeof res.body.cancel === 'function') await res.body.cancel();
  } catch (e) { /* ignore */ }
  return { supported, total, contentType };
}

async function fetchChunkBuffer(item, start, end, signal) {
  const need = end - start + 1;
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const headers = streamBaseHeaders(item);
      headers['Range'] = 'bytes=' + start + '-' + end;
      const r = await fetch(item.url, { headers, signal, redirect: 'follow' });
      if (r.status !== 206) {
        try {
          if (r.body && typeof r.body.cancel === 'function') await r.body.cancel();
        } catch (e2) { /* ignore */ }
        throw new Error('HTTP ' + r.status);
      }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length !== need) throw new Error('分片长度不符');
      return buf;
    } catch (e) {
      if (signal && signal.aborted) throw e;
      lastErr = e;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  throw lastErr || new Error('分片下载失败');
}

// 返回 true 表示已经写完响应；返回 false 表示上游不支持 Range，交给单连接逻辑
async function streamMultiThread(req, res, item, threads, ac) {
  const pre = await preflightRange(item, ac.signal);
  if (!pre.supported) return false;
  const total = pre.total;
  if (!(total > 0)) return false;

  let start = 0;
  let end = total - 1;
  let isRange = false;
  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    const m = /^bytes=(\d+)-(\d*)$/i.exec(String(rangeHeader).trim());
    if (!m) return false; // 多段 Range 退回单连接
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
    if (!Number.isFinite(start) || start > end || start >= total) {
      res.writeHead(416, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Range': 'bytes */' + total
      });
      res.end('Range Not Satisfiable');
      return true;
    }
    isRange = true;
  }

  const outHeaders = {
    'Content-Type': pre.contentType,
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(item.name),
    'Cache-Control': 'no-store',
    'Accept-Ranges': 'bytes',
    'Content-Length': String(end - start + 1)
  };
  if (isRange) outHeaders['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total;
  res.writeHead(isRange ? 206 : 200, outHeaders);

  let nextStart = start;
  let inFlight = 0;
  const queue = new Map();

  function fill() {
    while (inFlight < threads && nextStart <= end) {
      const s = nextStart;
      const e = Math.min(end, s + STREAM_CHUNK_BYTES - 1);
      nextStart = e + 1;
      inFlight++;
      const p = fetchChunkBuffer(item, s, e, ac.signal)
        .finally(() => { inFlight--; });
      p.catch(() => {});
      queue.set(s, p);
    }
  }

  function writeChunk(buf) {
    return new Promise((resolve) => {
      if (res.destroyed) { resolve(); return; }
      const ok = res.write(buf);
      if (ok) resolve();
      else res.once('drain', resolve);
    });
  }

  try {
    let pos = start;
    while (pos <= end) {
      fill();
      const pending = queue.get(pos);
      if (!pending) throw new Error('分片调度失败');
      const buf = await pending;
      queue.delete(pos);
      if (res.destroyed || ac.signal.aborted) return true;
      await writeChunk(buf);
      pos += buf.length;
    }
    res.end();
    return true;
  } catch (e) {
    try { ac.abort(); } catch (e2) { /* ignore */ }
    if (!res.destroyed) {
      try { res.destroy(); } catch (e2) { /* ignore */ }
    }
    return true;
  }
}

/* ------------------------------ API 处理 ------------------------------ */

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const q = url.searchParams;

  if (pathname === '/api/health') {
    return json(res, 200, { ok: true, service: 'quark-uc-web' });
  }

  if (pathname === '/api/baidu/qr/start') {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: '方法不允许' });
    const qr = await baiduQrStart();
    const image = await baiduQrImageDataUrl(qr);
    return json(res, 200, {
      ok: true,
      status: 'waiting',
      image: image || '',
      imgUrl: qr.imgUrl,
      expiresIn: qr.expiresIn,
      message: '请用百度网盘 App 扫码并确认登录'
    }, { 'Set-Cookie': baiduQrCookie(req, qr) });
  }

  if (pathname === '/api/baidu/qr/poll') {
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: '方法不允许' });
    const qr = baiduQrStateFromReq(req);
    if (!qr) {
      return json(res, 200, { ok: true, status: 'idle', message: '请先生成二维码' });
    }
    const r = await baiduQrPoll(qr);
    if (r.status === 'success') {
      return json(res, 200, {
        ok: true,
        status: 'success',
        login: true,
        username: r.username || '',
        message: '登录成功' + (r.username ? '：' + r.username : '')
      }, {
        'Set-Cookie': [
          baiduSessionCookie(req, r.cookie, r.username),
          clearCookieHeader(req, BAIDU_QR_COOKIE)
        ]
      });
    }
    if (r.status === 'waiting') {
      // 长轮询期间百度可能更新 Cookie，要把新的二维码状态写回浏览器
      return json(res, 200, Object.assign({ ok: true }, r), {
        'Set-Cookie': baiduQrCookie(req, qr)
      });
    }
    return json(res, 200, Object.assign({ ok: true }, r), {
      'Set-Cookie': clearCookieHeader(req, BAIDU_QR_COOKIE)
    });
  }

  if (pathname === '/api/baidu/qr/cancel') {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: '方法不允许' });
    return json(res, 200, { ok: true }, {
      'Set-Cookie': clearCookieHeader(req, BAIDU_QR_COOKIE)
    });
  }

  if (pathname === '/api/baidu/cookie') {
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: '方法不允许' });
    const sess = baiduSessionFromReq(req);
    if (!sess) {
      throw baiduLoginError('百度网盘尚未登录，请先扫码登录或粘贴 Cookie');
    }
    return json(res, 200, {
      ok: true,
      cookie: sess.cookie,
      username: sess.username || ''
    });
  }

  if (pathname === '/api/baidu/session') {
    if (req.method === 'GET') {
      const sess = baiduSessionFromReq(req);
      return json(res, 200, {
        ok: true,
        login: !!sess,
        username: sess ? sess.username : ''
      });
    }
    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      const cookie = normalizeBaiduCookie(body && body.cookie);
      const info = await baiduSessionInfo(cookie);
      return json(res, 200, {
        ok: true,
        login: true,
        username: info.username
      }, {
        'Set-Cookie': [
          baiduSessionCookie(req, cookie, info.username),
          clearCookieHeader(req, BAIDU_QR_COOKIE)
        ]
      });
    }
    if (req.method === 'DELETE') {
      return json(res, 200, { ok: true }, {
        'Set-Cookie': [
          clearCookieHeader(req, BAIDU_SESSION_COOKIE),
          clearCookieHeader(req, BAIDU_QR_COOKIE)
        ]
      });
    }
    return json(res, 405, { ok: false, error: '方法不允许' });
  }

  if (pathname === '/api/list') {
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: '方法不允许' });
    const sp = readShareParams(q);
    const pdirFid = q.get('pdir_fid') || '0';
    if (!validDirParam(sp.platform, pdirFid)) {
      return json(res, 400, { ok: false, error: '目录 ID 格式错误' });
    }
    if (sp.platform === 'baidu') {
      const sess = baiduSessionFromReq(req);
      const listing = await baiduList(
        baiduToken(sp.pwdId), sp.passcode, baiduDir(pdirFid), sess ? sess.cookie : ''
      );
      return json(res, 200, { ok: true, files: listing.files, title: listing.title });
    }
    const client = makeClient(sp.platform, sp.pwdId, sp.passcode);
    await fetchToken(client);
    const files = await fetchDetail(client, pdirFid);
    return json(res, 200, { ok: true, files });
  }

  if (pathname === '/api/link') {
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: '方法不允许' });
    const p = readFileParams(q);

    if (p.share.platform === 'baidu') {
      const sess = requireBaiduSession(req);
      const resolved = await resolveBaiduDownload({
        pwdId: p.share.pwdId,
        passcode: p.share.passcode,
        pdirFid: p.pdirFid,
        fsId: p.fid,
        cookie: sess.cookie
      });
      // 百度 dlink 绑定账号且要求特定 UA，浏览器直连会失败，统一走服务器代理；
      // 代理地址用一次性 token，不暴露 Cookie / dlink。
      const streamUa = resolved.ua || BAIDU_DL_UA;
      const streamPath = makeStreamToken({
        url: resolved.url,
        name: p.name,
        platform: 'baidu',
        ua: streamUa,
        referer: BAIDU_BASE + '/',
        cookie: sess.cookie
      });
      // 百度对服务端并发的 Range 分片较敏感，主下载与“代理”统一单连接转发。
      const downloadStreamPath = streamPath +
        (streamPath.indexOf('?') >= 0 ? '&' : '?') + 'threads=1';
      return json(res, 200, {
        ok: true,
        url: resolved.url,
        namedUrl: resolved.url,
        named: false,
        useStream: true,
        streamPath: downloadStreamPath,
        copyUrl: resolved.url,
        copyUa: streamUa,
        transferred: !!resolved.transferred,
        transferDir: resolved.transferDir || '',
        proxyUrl: downloadStreamPath,
        name: p.name
      });
    }

    const client = makeClient(p.share.platform, p.share.pwdId, p.share.passcode);
    await fetchToken(client);
    const rawUrl = await resolveWithRefresh(client,
      { fid: p.fid, token: p.fidToken, name: p.name }, p.pdirFid);
    const namedUrl = namedDirectUrl(rawUrl, p.name);
    const streamPath = makeStreamToken({
      url: rawUrl,
      name: p.name,
      platform: p.share.platform,
      ua: client.ua,
      referer: client.referer,
      cookie: ''
    });
    // 主“下载”按钮与“多线程”按钮共用同一套服务器多线程流。
    const downloadStreamPath = streamPath +
      (streamPath.indexOf('?') >= 0 ? '&' : '?') + 'threads=4';
    return json(res, 200, {
      ok: true,
      url: rawUrl,
      namedUrl: namedUrl || rawUrl,
      named: !!namedUrl,
      useStream: true,
      streamPath: downloadStreamPath,
      copyUrl: rawUrl,
      proxyUrl: downloadStreamPath,
      name: p.name
    });
  }

  if (pathname === '/api/stream') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return json(res, 405, { ok: false, error: '方法不允许' });
    }
    const token = q.get('t') || '';
    const item = unsealState(token);
    if (!item || item.kind !== 'stream' || !item.url || !Number.isFinite(item.exp) ||
        item.exp <= Date.now()) {
      res.writeHead(410, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(req.method === 'HEAD' ? '' : '下载地址已过期，请回到页面重新点击下载');
      return;
    }

    // 浏览器下载管理器常先发 HEAD 获取文件名和大小。这里返回与 GET 一致的
    // 头信息，但不传输正文，避免下载任务一直停在 0B。
    if (req.method === 'HEAD') {
      const headers = streamBaseHeaders(item);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
      try {
        let up = null;
        try {
          up = await fetch(item.url, {
            method: 'HEAD',
            headers,
            redirect: 'follow',
            signal: controller.signal
          });
        } catch (e) {
          up = null;
        }
        let usedRange = false;
        if (!up || !up.ok) {
          usedRange = true;
          up = await fetch(item.url, {
            headers: Object.assign({}, headers, { Range: 'bytes=0-0' }),
            redirect: 'follow',
            signal: controller.signal
          });
        }
        if (!up || (!up.ok && up.status !== 206)) {
          res.writeHead(up ? up.status : 502, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store'
          });
          res.end();
          return;
        }
        let length = '';
        if (usedRange && up.status === 206) {
          const m = /\/(\d+)\s*$/.exec(up.headers.get('content-range') || '');
          if (m) length = m[1];
        }
        if (!length) length = up.headers.get('content-length') || '';
        const outHeaders = {
          'Content-Type': up.headers.get('content-type') || 'application/octet-stream',
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(item.name),
          'Cache-Control': 'no-store',
          'Accept-Ranges': 'bytes'
        };
        if (length) outHeaders['Content-Length'] = length;
        res.writeHead(usedRange ? 200 : up.status, outHeaders);
        res.end();
        if (usedRange && up.body) {
          try { await up.body.cancel(); } catch (e) { /* ignore */ }
        }
      } catch (e) {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end();
        }
      } finally {
        clearTimeout(timer);
      }
      return;
    }

    const ac = new AbortController();
    res.on('close', () => ac.abort());

    const threadsRaw = Number(q.get('threads'));
    const defaultThreads = item.platform === 'baidu' ? BAIDU_STREAM_THREADS : 1;
    let threads = Number.isFinite(threadsRaw) && threadsRaw >= 1
      ? Math.floor(threadsRaw) : defaultThreads;
    threads = Math.max(1, Math.min(STREAM_MAX_THREADS, threads));
    // 百度 CDN 对服务端并发 Range 分片不稳定；无论旧代理地址里带了几个
    // threads 参数，百度文件都统一切回单连接，保证能真正下载。
    if (item.platform === 'baidu') threads = 1;

    if (threads > 1) {
      try {
        const handled = await streamMultiThread(req, res, item, threads, ac);
        if (handled) return;
      } catch (e) {
        if (res.headersSent || res.destroyed || ac.signal.aborted) {
          if (!res.destroyed) {
            try { res.destroy(); } catch (e2) { /* ignore */ }
          }
          return;
        }
        // 预检失败（例如网络异常）：回退到单连接逻辑
      }
    }

    const headers = streamBaseHeaders(item);
    if (req.headers.range) headers['Range'] = req.headers.range;

    const up = await fetch(item.url, { headers, signal: ac.signal, redirect: 'follow' });
    if (!up.ok && up.status !== 206) {
      const text = (await up.text().catch(() => '')).slice(0, 200);
      res.writeHead(up.status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('上游下载失败（HTTP ' + up.status + '）' + (text ? '：' + text : ''));
      return;
    }

    const outHeaders = {
      'Content-Type': up.headers.get('content-type') || 'application/octet-stream',
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(item.name),
      'Cache-Control': 'no-store'
    };
    for (const h of ['content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
      const v = up.headers.get(h);
      if (v) outHeaders[h] = v;
    }
    res.writeHead(up.status, outHeaders);
    if (!up.body) { res.end(); return; }
    const stream = Readable.fromWeb(up.body);
    stream.on('error', () => { try { res.destroy(); } catch (e) {} });
    stream.pipe(res);
    return;
  }

  return json(res, 404, { ok: false, error: '接口不存在' });
}

/* ------------------------------ 限流 ------------------------------ */

const rateMap = new Map();
const RATE_LIMIT = 240;
const RATE_WINDOW = 60000;

function rateLimited(ip) {
  const now = Date.now();
  let hit = rateMap.get(ip);
  if (!hit || hit.reset <= now) {
    hit = { count: 0, reset: now + RATE_WINDOW };
    rateMap.set(ip, hit);
  }
  hit.count++;
  if (rateMap.size > 5000) {
    for (const [k, v] of rateMap) if (v.reset <= now) rateMap.delete(k);
  }
  return hit.count > RATE_LIMIT;
}

function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || (req.socket && req.socket.remoteAddress) || 'unknown';
}

/* ------------------------------ 静态资源 ------------------------------ */

function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size
    };
    if (ext === '.html' || ext === '.js' || ext === '.css' || ext === '.webmanifest') {
      headers['Cache-Control'] = 'no-cache';
    }
    res.writeHead(200, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(filePath).pipe(res);
  });
}

/* ------------------------------ API 入口（本地与 Vercel 共用） ------------------------------ */

async function handleApiHttp(req, res, urlOrPath) {
  let url;
  try {
    if (urlOrPath instanceof URL) {
      url = urlOrPath;
    } else {
      url = new URL(req.url || '/', 'http://localhost');
      if (typeof urlOrPath === 'string') url.pathname = urlOrPath;
    }
    // Vercel 的 Node 函数有时会额外提供 req.query，作为查询串的兜底
    if (req.query && typeof req.query === 'object') {
      for (const [key, value] of Object.entries(req.query)) {
        if (!url.searchParams.has(key)) {
          url.searchParams.set(key, Array.isArray(value) ? String(value[0]) : String(value));
        }
      }
    }
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  if (!SESSION_KEY) {
    json(res, 500, {
      ok: false,
      error: '服务端未配置 SESSION_SECRET 环境变量，请在生产环境变量里添加'
    });
    return;
  }

  if (rateLimited(clientIp(req))) {
    json(res, 429, { ok: false, error: '请求过于频繁，请稍后再试' });
    return;
  }
  try {
    await handleApi(req, res, url);
  } catch (e) {
    if (res.headersSent) {
      try { res.destroy(); } catch (err) { /* ignore */ }
      return;
    }
    const status = e instanceof ApiError && e.status && e.status >= 400 ? e.status : 200;
    const message = e && e.message ? e.message : '服务器错误';
    const payload = { ok: false, error: message };
    if (e && e.code) payload.code = e.code;
    json(res, status, payload);
  }
}

/* ------------------------------ 本地服务器 ------------------------------ */

if (require.main === module && !process.env.VERCEL) {
  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      await handleApiHttp(req, res, url);
      return;
    }

    serveStatic(req, res, url);
  });

  server.listen(PORT, HOST, () => {
    console.log('夸克/UC 网盘解析已启动：http://' + (HOST === '0.0.0.0' ? 'localhost' : HOST) + ':' + PORT);
    console.log('按 Ctrl+C 停止');
  });
}

process.on('unhandledRejection', (e) => {
  console.error('[unhandledRejection]', e && e.message ? e.message : e);
});

module.exports = { handleApiHttp, sealState, unsealState };
