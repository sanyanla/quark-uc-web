'use strict';
/* 前端冒烟测试：用 jsdom 模拟接口，验证解析 -> 列表 -> 进入文件夹 -> 触发下载。
 * 覆盖夸克（直链下载 + 备用）与百度（匿名列表 + 登录态面板 + 代理下载）。
 * 运行：npm i --no-save jsdom && node test/smoke.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
let html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
html = html.replace(/<script src="\/app\.js[^"]*"><\/script>/, '');

const dom = new JSDOM(html, {
  url: 'http://localhost/',
  runScripts: 'outside-only',
  pretendToBeVisual: true
});
const w = dom.window;

w.__clicked = [];
w.__sessionLogin = false;
w.HTMLAnchorElement.prototype.click = function () {
  w.__clicked.push({
    href: this.href,
    download: this.download,
    referrerPolicy: this.referrerPolicy
  });
};
Object.defineProperty(w.navigator, 'clipboard', {
  value: { writeText: async (text) => { w.__copied = text; } },
  configurable: true
});

let calls = [];
w.fetch = async (url, opts) => {
  const u = new URL(url, 'http://localhost');
  const method = (opts && opts.method) || 'GET';
  calls.push({ url: String(url), method });
  let payload;
  if (u.pathname === '/api/list') {
    if (u.searchParams.get('platform') === 'baidu') {
      if (u.searchParams.get('pdir_fid') === '0') {
        payload = {
          ok: true,
          title: '百度测试分享',
          files: [
            { fid: '/测试目录', token: '', name: '测试目录', size: -1, dir: true },
            { fid: '999', token: '', name: '百度文件.mp4', size: 123, dir: false }
          ]
        };
      } else {
        payload = {
          ok: true,
          title: '百度测试分享',
          files: [{ fid: '1000', token: '', name: '子文件.txt', size: 10, dir: false }]
        };
      }
    } else {
      const dir = u.searchParams.get('pdir_fid');
      payload = dir === '0'
        ? {
            ok: true,
            files: [
              { fid: 'd1', token: '', name: '子目录', size: 0, dir: true },
              { fid: 'f1', token: 't1', name: '测试.epub', size: 1024, dir: false }
            ]
          }
        : {
            ok: true,
            files: [{ fid: 'f2', token: 't2', name: '内部.mp4', size: 2048, dir: false }]
          };
    }
  } else if (u.pathname === '/api/link') {
    if (u.searchParams.get('platform') === 'baidu') {
      payload = {
        ok: true,
        url: 'https://d.pcs.baidu.com/file',
        namedUrl: 'https://d.pcs.baidu.com/file',
        named: false,
        useStream: true,
        streamPath: '/api/stream?t=btok',
        copyUrl: 'https://d.pcs.baidu.com/file?x=1',
        proxyUrl: '/api/stream?t=btok',
        name: u.searchParams.get('name')
      };
    } else {
      payload = {
        ok: true,
        url: 'https://example.com/direct',
        namedUrl: 'https://example.com/direct?filename=x',
        named: true,
        streamPath: '/api/stream?t=qtok',
        copyUrl: 'https://example.com/direct',
        name: '测试.epub'
      };
    }
  } else if (u.pathname === '/api/baidu/session') {
    if (method === 'POST') {
      const body = JSON.parse(opts.body || '{}');
      w.__cookiePosted = body.cookie;
      w.__sessionLogin = true;
      payload = { ok: true, login: true, username: 'tester' };
    } else if (method === 'DELETE') {
      w.__sessionLogin = false;
      payload = { ok: true };
    } else {
      payload = {
        ok: true,
        login: !!w.__sessionLogin,
        username: w.__sessionLogin ? 'tester' : ''
      };
    }
  } else if (u.pathname === '/api/baidu/qr/start') {
    payload = {
      ok: true,
      status: 'waiting',
      image: 'data:image/png;base64,iVBORw0KGgo=',
      imgUrl: 'https://passport.baidu.com/qr',
      expiresIn: 120,
      message: '请扫码'
    };
  } else if (u.pathname === '/api/baidu/qr/poll') {
    w.__qrPolled = true;
    w.__sessionLogin = true;
    payload = {
      ok: true,
      status: 'success',
      login: true,
      username: 'qr-user',
      message: '登录成功：qr-user'
    };
  } else if (u.pathname === '/api/baidu/qr/cancel') {
    payload = { ok: true };
  } else if (u.pathname === '/api/baidu/cookie') {
    payload = {
      ok: true,
      cookie: 'BDUSS=fake-cookie; STOKEN=fake-stoken; BAIDUID=fake',
      username: 'qr-user'
    };
  } else {
    payload = { ok: false, error: 'unknown' };
  }
  return { status: 200, json: async () => payload };
};

w.eval(fs.readFileSync(path.join(root, 'public/app.js'), 'utf8'));

const wait = () => new Promise((r) => setTimeout(r, 40));
const lastCall = (p) => calls.filter((c) => c.url.includes(p)).slice(-1)[0];

(async () => {
  /* ---------------- 夸克 ---------------- */
  // 1) 整段分享文本 + 提取码识别
  w.document.getElementById('shareInput').value =
    '链接：https://pan.quark.cn/s/7c6121a9b681 提取码：y5kg';
  w.document.getElementById('parseBtn').click();
  await wait();

  let rows = w.document.querySelectorAll('.file-row');
  assert.strictEqual(rows.length, 2, '夸克根目录应渲染 2 行');
  assert.ok(
    calls.some((c) => c.url.includes('/api/list') && c.url.includes('passcode=y5kg')),
    '应把识别到的提取码传给后端'
  );
  assert.ok(w.document.getElementById('status').textContent.includes('共 2 项'), '状态栏应显示数量');

  // 2) 点击文件夹进入
  rows[0].click();
  await wait();
  rows = w.document.querySelectorAll('.file-row');
  assert.strictEqual(rows.length, 1, '子目录应渲染 1 行');
  assert.strictEqual(
    w.document.querySelector('.crumb .current').textContent, '子目录', '面包屑应显示子目录'
  );
  assert.ok(w.document.querySelector('.file-name').textContent.includes('内部.mp4'));

  // 3) 点击下载 -> 应触发指向命名直链的 anchor
  w.document.querySelector('.file-row .act.primary').click();
  await wait();
  assert.strictEqual(w.__clicked.length, 1, '应触发一次下载');
  assert.ok(
    w.__clicked[0].href.startsWith('https://example.com/direct?filename='),
    '下载应使用带 filename 参数的直链，实际：' + w.__clicked[0].href
  );
  assert.strictEqual(w.__clicked[0].referrerPolicy, 'no-referrer', '下载链接必须设置 no-referrer');
  assert.ok(
    (() => {
      const c = lastCall('/api/link');
      return new URL(c.url, 'http://localhost').searchParams.get('pdir_fid') === 'd1';
    })(),
    '取直链时应带当前目录 pdir_fid'
  );

  // 4) 多线程下载 -> 走服务端流式接口并带 threads=4
  assert.strictEqual(
    w.document.querySelectorAll('.file-row .act')[2].textContent, '多线程', '第三个按钮应为多线程'
  );
  w.document.querySelectorAll('.file-row .act')[2].click();
  await wait();
  assert.strictEqual(w.__clicked.length, 2, '多线程下载应触发第二次下载');
  assert.ok(w.__clicked[1].href.includes('/api/stream?'), '多线程下载应指向 /api/stream');
  assert.ok(w.__clicked[1].href.includes('threads=4'), '多线程下载应带 threads=4');

  /* ---------------- 百度 ---------------- */
  // 5) 识别 /share/init?surl= 并自动补 1 前缀；自动打开登录态面板
  w.document.getElementById('shareInput').value =
    'https://pan.baidu.com/share/init?surl=ImEx1jY5Cffzyhik_WZlaA 提取码：dngc';
  w.document.getElementById('parseBtn').click();
  await wait();

  const listCalls = calls.filter((c) => c.url.includes('/api/list'));
  const baiduList = new URL(listCalls[listCalls.length - 1].url, 'http://localhost');
  assert.strictEqual(baiduList.searchParams.get('platform'), 'baidu');
  assert.strictEqual(
    baiduList.searchParams.get('pwd_id'), '1ImEx1jY5Cffzyhik_WZlaA',
    'surl 缺少 1 前缀时应自动补全'
  );

  rows = w.document.querySelectorAll('.file-row');
  assert.strictEqual(rows.length, 2, '百度根目录应渲染 2 行');
  assert.strictEqual(
    w.document.querySelector('.crumb .current').textContent, '百度测试分享',
    '根目录应显示分享标题'
  );
  assert.strictEqual(w.document.getElementById('baiduAuth').hidden, false, '百度应显示登录态面板');

  // 百度文件行应有「下载 / 复制直链 / 代理」三个按钮
  assert.strictEqual(
    rows[1].querySelectorAll('.act').length, 3, '百度文件应有下载、复制直链、代理三个按钮'
  );
  assert.strictEqual(
    rows[1].querySelectorAll('.act')[1].textContent, '复制直链', '复制按钮应显示为复制直链'
  );

  // 6) 扫码登录：解析后应自动生成二维码 -> 轮询成功 -> 自动连接
  assert.strictEqual(
    w.document.getElementById('baiduTabQr').classList.contains('active'), true,
    '默认应显示扫码登录页'
  );
  assert.strictEqual(w.document.getElementById('baiduQrPane').hidden, false);
  assert.strictEqual(w.document.getElementById('baiduCookiePane').hidden, true);

  await new Promise((r) => setTimeout(r, 1000));
  assert.ok(
    calls.some((c) => c.url.includes('/api/baidu/qr/start')),
    '解析百度链接后应自动生成二维码'
  );
  assert.strictEqual(w.__qrPolled, true, '应轮询扫码状态');
  assert.ok(
    w.document.getElementById('baiduQrImg').src.startsWith('data:image/png'),
    '应显示二维码图片'
  );
  assert.ok(
    w.document.getElementById('baiduAuthStatus').textContent.includes('已连接'),
    '扫码成功后应显示已连接'
  );
  assert.strictEqual(
    w.document.getElementById('baiduAuthBody').hidden, true, '扫码成功后应自动收起'
  );
  assert.strictEqual(
    w.document.getElementById('baiduQrSave').hidden, false, '应显示保存二维码按钮'
  );
  // 扫码成功后自动展示 Cookie
  assert.strictEqual(
    w.document.getElementById('baiduCookieBox').hidden, false, '扫码后应展示 Cookie'
  );
  assert.ok(
    w.document.getElementById('baiduCookieView').value.includes('BDUSS=fake-cookie'),
    'Cookie 文本框应显示完整 Cookie'
  );
  assert.strictEqual(
    w.document.getElementById('baiduRevealBtn').hidden, false, '登录后应显示查看 Cookie 按钮'
  );

  // 7) 手动粘贴 Cookie 的方式仍然保留
  w.document.getElementById('baiduAuthToggle').click();
  await wait();
  w.document.getElementById('baiduTabCookie').click();
  await wait();
  w.document.getElementById('baiduCookie').value = 'BDUSS=fake-cookie';
  w.document.getElementById('baiduSave').click();
  await wait();
  assert.strictEqual(w.__cookiePosted, 'BDUSS=fake-cookie', '应把 Cookie 提交给后端验证');
  assert.ok(
    w.document.getElementById('baiduAuthStatus').textContent.includes('已连接'),
    '保存后应显示已连接'
  );
  assert.strictEqual(w.document.getElementById('baiduAuthBody').hidden, true, '保存后应收起填写区');

  // 7) 进入百度文件夹，下载应走 /api/stream?t=...
  rows[0].click();
  await wait();
  rows = w.document.querySelectorAll('.file-row');
  assert.strictEqual(rows.length, 1, '百度子目录应渲染 1 行');
  assert.ok(
    new URL(lastCall('/api/list').url, 'http://localhost').searchParams.get('pdir_fid') === '/测试目录',
    '百度子目录应把路径作为 pdir_fid 传给后端'
  );

  w.document.querySelector('.file-row .act.primary').click();
  await wait();
  assert.strictEqual(w.__clicked.length, 3, '百度下载应触发 anchor');
  assert.ok(
    w.__clicked[2].href.includes('/api/stream?t=btok'),
    '百度下载应使用代理地址，实际：' + w.__clicked[2].href
  );
  assert.strictEqual(w.__clicked[2].referrerPolicy, 'no-referrer', '代理下载同样不带 Referer');
  assert.ok(
    new URL(lastCall('/api/link').url, 'http://localhost').searchParams.get('pdir_fid') === '/测试目录',
    '百度取直链应带所在目录路径'
  );

  // 8) 复制直链 -> 百度复制真实 dlink；代理按钮 -> 复制代理地址（绝对化）
  w.document.querySelector('.file-row .act:not(.primary)').click();
  await wait();
  assert.strictEqual(
    w.__copied, 'https://d.pcs.baidu.com/file?x=1', '百度复制应为真实直链'
  );
  w.document.querySelectorAll('.file-row .act:not(.primary)')[1].click();
  await wait();
  assert.strictEqual(
    w.__copied, 'http://localhost/api/stream?t=btok', '百度代理按钮应复制代理下载地址'
  );

  // 9) Cookie 展示框可隐藏并清空
  w.document.getElementById('baiduCookieHide').click();
  assert.strictEqual(w.document.getElementById('baiduCookieBox').hidden, true, '隐藏后应关闭 Cookie 展示');
  assert.strictEqual(w.document.getElementById('baiduCookieView').value, '', '隐藏后应清空 Cookie 内容');

  console.log('SMOKE_OK', {
    calls: calls.length,
    downloads: w.__clicked.map((x) => x.href)
  });
  dom.window.close();
})().catch((e) => {
  console.error('SMOKE_FAIL', e);
  process.exit(1);
});
