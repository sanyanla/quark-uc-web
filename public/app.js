(function () {
  'use strict';

  var SHARE_RE = /https?:\/\/(pan\.quark\.cn|drive\.uc\.cn|fast\.uc\.cn)\/s\/([0-9a-zA-Z]+)/i;
  var BAIDU_RE = /https?:\/\/pan\.baidu\.com\/s\/(1[0-9A-Za-z_-]+)/i;
  var BAIDU_INIT_RE = /https?:\/\/pan\.baidu\.com\/share\/init\?[^\s]*?surl=([0-9A-Za-z_-]+)/i;
  var PWD_RE = /(?:[?&]pwd=|passcode=|提取码\s*[:：]?\s*)([0-9a-zA-Z]{3,8})/;
  var RECENT_KEY = 'panparse_recent_v1';

  var $ = function (id) { return document.getElementById(id); };

  var shareInput = $('shareInput');
  var pwdInput = $('pwdInput');
  var parseBtn = $('parseBtn');
  var resultCard = $('resultCard');
  var crumbEl = $('crumb');
  var homeBtn = $('homeBtn');
  var noticeEl = $('notice');
  var statusEl = $('status');
  var fileListEl = $('fileList');
  var recentWrap = $('recentWrap');
  var recentList = $('recentList');
  var toastEl = $('toast');
  var baiduAuth = $('baiduAuth');
  var baiduAuthStatus = $('baiduAuthStatus');
  var baiduAuthToggle = $('baiduAuthToggle');
  var baiduAuthBody = $('baiduAuthBody');
  var baiduCookie = $('baiduCookie');
  var baiduSave = $('baiduSave');
  var baiduClear = $('baiduClear');
  var baiduTabQr = $('baiduTabQr');
  var baiduTabCookie = $('baiduTabCookie');
  var baiduQrPane = $('baiduQrPane');
  var baiduCookiePane = $('baiduCookiePane');
  var baiduQrImg = $('baiduQrImg');
  var baiduQrPlaceholder = $('baiduQrPlaceholder');
  var baiduQrStatus = $('baiduQrStatus');
  var baiduQrStartBtn = $('baiduQrStart');
  var baiduQrSaveBtn = $('baiduQrSave');
  var baiduRevealBtn = $('baiduRevealBtn');
  var baiduCookieBox = $('baiduCookieBox');
  var baiduCookieView = $('baiduCookieView');
  var baiduCookieCopy = $('baiduCookieCopy');
  var baiduCookieHide = $('baiduCookieHide');

  var qrRunId = 0;
  var qrActive = false;
  var qrAbort = null;

  var state = null;
  var toastTimer = null;

  /* ------------------------------ 小工具 ------------------------------ */

  function humanSize(size) {
    if (size == null || size < 0) return '未知大小';
    if (size < 1024) return size + ' B';
    if (size < 1048576) return (size / 1024).toFixed(1) + ' KB';
    if (size < 1073741824) return (size / 1048576).toFixed(1) + ' MB';
    return (size / 1073741824).toFixed(2) + ' GB';
  }

  function fileEmoji(f) {
    if (f.dir) return '📁';
    var n = (f.name || '').toLowerCase();
    if (/\.(mp4|mkv|mov|avi|rmvb|wmv|flv|webm|ts|m4v|3gp)$/.test(n)) return '🎬';
    if (/\.(mp3|flac|wav|aac|m4a|ogg|ape)$/.test(n)) return '🎵';
    if (/\.(jpg|jpeg|png|gif|webp|bmp|heic)$/.test(n)) return '🖼️';
    if (/\.(zip|rar|7z|tar|gz)$/.test(n)) return '🗜️';
    if (/\.(pdf|doc|docx|xls|xlsx|ppt|pptx|txt|epub)$/.test(n)) return '📘';
    if (/\.(apk|exe|msi|dmg)$/.test(n)) return '📦';
    return '📄';
  }

  function platformLabel(p) {
    return p === 'quark' ? '夸克' : (p === 'uc' ? 'UC' : '百度');
  }

  function toast(msg) {
    if (!msg) return;
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('show'); }, 2200);
  }

  function showNotice(msg) {
    if (!msg) { noticeEl.hidden = true; noticeEl.textContent = ''; return; }
    noticeEl.hidden = false;
    noticeEl.textContent = msg;
  }

  function showStatus(msg, ok) {
    if (!msg) { statusEl.hidden = true; statusEl.textContent = ''; return; }
    statusEl.hidden = false;
    statusEl.textContent = msg;
    statusEl.className = 'status' + (ok ? ' ok' : '');
  }

  function parseInput(text) {
    text = String(text || '').trim();
    if (!text) return null;
    var pwdMatch = text.match(/[?&]pwd=([0-9a-zA-Z]{3,8})/) || text.match(PWD_RE);
    var passcode = pwdMatch ? pwdMatch[1] : '';
    var m = text.match(SHARE_RE);
    if (m) {
      var host = m[1].toLowerCase();
      return {
        platform: host === 'pan.quark.cn' ? 'quark' : 'uc',
        pwdId: m[2],
        passcode: passcode
      };
    }
    var b = text.match(BAIDU_RE);
    if (b) {
      return { platform: 'baidu', pwdId: b[1], passcode: passcode };
    }
    var bi = text.match(BAIDU_INIT_RE);
    if (bi) {
      var token = bi[1];
      if (token.charAt(0) !== '1') token = '1' + token;
      return { platform: 'baidu', pwdId: token, passcode: passcode };
    }
    return null;
  }

  function api(path, params) {
    return fetch(path + '?' + new URLSearchParams(params).toString(), {
      headers: { 'Accept': 'application/json' }
    }).then(function (res) {
      return res.json().catch(function () {
        throw new Error('服务器返回异常（HTTP ' + res.status + '）');
      }).then(function (data) {
        if (!data || !data.ok) {
          var err = new Error((data && data.error) || '请求失败');
          err.code = (data && data.code) || '';
          throw err;
        }
        return data;
      });
    });
  }

  function triggerDownload(url, name) {
    var a = document.createElement('a');
    a.href = url;
    if (name) a.download = name;
    // 夸克/UC 的 CDN 有 Referer ACL：带本网站来源会被 403（denied by Referer ACL），
    // 必须不带 Referer 才能直连下载；页面 <meta name="referrer"> 也一并设为 no-referrer。
    a.referrerPolicy = 'no-referrer';
    a.rel = 'noopener noreferrer';
    a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    try { a.click(); } catch (e) {}
    setTimeout(function () { try { a.remove(); } catch (e) {} }, 1000);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; },
        function () { return legacyCopy(text); });
    }
    return Promise.resolve(legacyCopy(text));
  }

  function legacyCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      (document.body || document.documentElement).appendChild(ta);
      ta.select();
      var ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (e) {
      return false;
    }
  }

  /* ------------------------------ 最近记录 ------------------------------ */

  function readRecent() {
    try {
      var arr = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function saveRecent(item) {
    var arr = readRecent().filter(function (x) { return x.text !== item.text; });
    arr.unshift(item);
    arr = arr.slice(0, 6);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(arr)); } catch (e) {}
    renderRecent();
  }

  function renderRecent() {
    var arr = readRecent();
    recentWrap.hidden = !arr.length;
    recentList.innerHTML = '';
    arr.forEach(function (item) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'recent-chip';
      btn.textContent = platformLabel(item.platform) + ' ' + item.pwdId;
      btn.title = item.text;
      btn.onclick = function () {
        shareInput.value = item.text;
        pwdInput.value = item.passcode || '';
        startParse();
      };
      recentList.appendChild(btn);
    });
  }

  /* ------------------------------ 解析流程 ------------------------------ */

  function linkParams(file) {
    var cur = state.stack[state.stack.length - 1];
    return {
      platform: state.platform,
      pwd_id: state.pwdId,
      passcode: state.passcode || '',
      pdir_fid: cur ? cur.fid : '0',
      fid: file.fid,
      fid_token: file.token || '',
      name: file.name
    };
  }

  function syncUrl() {
    try {
      var sp = new URLSearchParams();
      if (state) {
        var base = state.platform === 'quark'
          ? 'https://pan.quark.cn/s/'
          : (state.platform === 'uc' ? 'https://drive.uc.cn/s/' : 'https://pan.baidu.com/s/');
        sp.set('s', base + state.pwdId);
        if (state.passcode) sp.set('p', state.passcode);
      }
      var qs = sp.toString();
      history.replaceState(null, '', location.pathname + (qs ? '?' + qs : ''));
    } catch (e) {}
  }

  function startParse() {
    var parsed = parseInput(shareInput.value);
    if (!parsed) {
      showNotice('没有识别到夸克/UC/百度分享链接，请检查后重试。');
      toast('未识别到分享链接');
      shareInput.focus();
      return;
    }
    var typedPwd = (pwdInput.value || '').trim();
    parsed.passcode = typedPwd || parsed.passcode;
    state = {
      platform: parsed.platform,
      pwdId: parsed.pwdId,
      passcode: parsed.passcode,
      stack: [{ fid: '0', name: '根目录' }]
    };
    showNotice('');
    showStatus('解析中…');
    resultCard.hidden = false;
    homeBtn.hidden = false;
    fileListEl.innerHTML = '';
    if (parsed.platform === 'baidu') {
      stopBaiduQr(true);
      hideBaiduCookie();
      showBaiduTab('qr');
      baiduAuth.hidden = false;
      baiduAuthBody.hidden = true;
      baiduAuthToggle.textContent = '填写';
      refreshBaiduAuth(true);
    } else {
      stopBaiduQr(true);
      hideBaiduCookie();
      baiduAuth.hidden = true;
      baiduAuthBody.hidden = true;
      baiduAuthToggle.textContent = '填写';
    }
    renderCrumb();
    saveRecent({
      text: shareInput.value.trim(),
      platform: parsed.platform,
      pwdId: parsed.pwdId,
      passcode: parsed.passcode,
      ts: Date.now()
    });
    syncUrl();
    parseBtn.disabled = true;
    loadDir('0', '根目录').finally(function () { parseBtn.disabled = false; });
  }

  function loadDir(fid, name) {
    var cur = state.stack[state.stack.length - 1];
    state.stack[state.stack.length - 1] = { fid: fid, name: name || cur.name };
    renderCrumb();
    showNotice('');
    showStatus('加载中…');
    fileListEl.innerHTML = '';
    return api('/api/list', {
      platform: state.platform,
      pwd_id: state.pwdId,
      passcode: state.passcode || '',
      pdir_fid: fid
    }).then(function (data) {
      if (state.platform === 'baidu' && data.title &&
          state.stack.length === 1 && state.stack[0].fid === '0') {
        state.stack[0].name = data.title;
        renderCrumb();
      }
      renderFiles(data.files || []);
    }).catch(function (e) {
      var msg = e && e.message ? e.message : '解析失败';
      if (/提取码/.test(msg)) {
        msg += '，可在上方填写提取码后重新解析';
        pwdInput.focus();
      }
      showNotice(msg);
      showStatus('');
    });
  }

  function renderCrumb() {
    crumbEl.innerHTML = '';
    state.stack.forEach(function (item, idx) {
      if (idx > 0) {
        var sep = document.createElement('span');
        sep.className = 'sep';
        sep.textContent = '/';
        crumbEl.appendChild(sep);
      }
      var last = idx === state.stack.length - 1;
      if (last) {
        var span = document.createElement('span');
        span.className = 'current';
        span.textContent = item.name || '根目录';
        crumbEl.appendChild(span);
      } else {
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = item.name || '根目录';
        b.onclick = function () {
          state.stack = state.stack.slice(0, idx + 1);
          loadDir(item.fid, item.name);
        };
        crumbEl.appendChild(b);
      }
    });
  }

  function renderFiles(files) {
    fileListEl.innerHTML = '';
    if (!files.length) {
      showStatus('');
      var empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '（空文件夹）';
      fileListEl.appendChild(empty);
      return;
    }
    var hint = state.platform === 'baidu'
      ? '；大文件/受限文件会自动转存到网盘后再下载；下载默认多线程经服务器转发' : '';
    showStatus('共 ' + files.length + ' 项，点文件夹进入，点文件下载' + hint, true);
    files.forEach(function (f) {
      var row = document.createElement('div');
      row.className = 'file-row' + (f.dir ? ' dir' : '');

      var icon = document.createElement('div');
      icon.className = 'file-icon';
      icon.textContent = fileEmoji(f);
      row.appendChild(icon);

      var main = document.createElement('div');
      main.className = 'file-main';
      var nm = document.createElement('div');
      nm.className = 'file-name';
      nm.textContent = f.name;
      main.appendChild(nm);
      var meta = document.createElement('div');
      meta.className = 'file-meta';
      meta.textContent = f.dir ? '文件夹' : humanSize(f.size);
      main.appendChild(meta);
      row.appendChild(main);

      if (f.dir) {
        row.title = '进入文件夹';
        row.onclick = function () {
          state.stack.push({ fid: f.fid, name: f.name });
          loadDir(f.fid, f.name);
        };
      } else {
        var actions = document.createElement('div');
        actions.className = 'file-actions';

        var dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'act primary';
        dlBtn.textContent = '下载';
        dlBtn.title = state.platform === 'baidu'
          ? '经服务器多线程转发（需要百度登录态）' : '下载';
        dlBtn.onclick = function () { handleDownload(f, dlBtn); };

        var cpBtn = document.createElement('button');
        cpBtn.type = 'button';
        cpBtn.className = 'act';
        cpBtn.textContent = state.platform === 'baidu' ? '复制直链' : '复制';
        cpBtn.title = '复制直链';
        cpBtn.onclick = function () { handleCopy(f, cpBtn); };

        var mtBtn = document.createElement('button');
        mtBtn.type = 'button';
        mtBtn.className = 'act';
        mtBtn.textContent = '多线程';
        mtBtn.title = '经服务器多线程转发下载（直连慢或失败时使用）';
        mtBtn.onclick = function () { handleMultiThread(f, mtBtn); };

        var proxyBtn = document.createElement('button');
        proxyBtn.type = 'button';
        proxyBtn.className = 'act';
        proxyBtn.textContent = '代理';
        proxyBtn.title = '复制服务器代理下载地址（需本服务在线，2 小时内有效）';
        proxyBtn.onclick = function () { handleCopyProxy(f, proxyBtn); };

        actions.appendChild(dlBtn);
        actions.appendChild(cpBtn);
        if (state.platform === 'baidu') actions.appendChild(proxyBtn);
        else actions.appendChild(mtBtn);
        row.appendChild(actions);
      }
      fileListEl.appendChild(row);
    });
  }

  function handleDownload(f, btn) {
    if (btn.disabled) return;
    var old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '获取中…';
    api('/api/link', linkParams(f)).then(function (data) {
      if (data.useStream) {
        triggerDownload(data.streamPath, data.name || f.name);
        var transferNote = data.transferred
          ? '已转存到你的网盘' + (data.transferDir ? '（' + data.transferDir + '）' : '') + '，'
          : '';
        toast(transferNote + '已开始下载（服务器多线程转发）：' + (data.name || f.name));
      } else {
        triggerDownload(data.namedUrl || data.url, data.name || f.name);
        toast('已开始下载：' + (data.name || f.name));
      }
    }).catch(function (e) {
      toast((e && e.message) || '获取下载链接失败');
      if (e && e.code === 'BAIDU_LOGIN') openBaiduAuth();
    }).finally(function () {
      btn.disabled = false;
      btn.textContent = old;
    });
  }

  function handleCopy(f, btn) {
    if (btn.disabled) return;
    var old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '获取中…';
    api('/api/link', linkParams(f)).then(function (data) {
      var target = data.copyUrl || data.url;
      var isProxy = target.charAt(0) === '/';
      if (isProxy) target = location.origin + target;
      return copyText(target).then(function (ok) {
        var msg;
        if (isProxy) {
          msg = '已复制代理下载地址（需本服务在线，2 小时内有效）';
        } else if (state.platform === 'baidu') {
          msg = (data.transferred ? '已转存到网盘；' : '') +
            '百度直链已复制（下载器 UA 需设为 ' + (data.copyUa || 'pan.baidu.com') + '，有时效）';
        } else {
          msg = '直链已复制（有时效，尽快使用）';
        }
        toast(ok ? msg : '复制失败，请手动复制：' + target);
      });
    }).catch(function (e) {
      toast((e && e.message) || '获取下载链接失败');
      if (e && e.code === 'BAIDU_LOGIN') openBaiduAuth();
    }).finally(function () {
      btn.disabled = false;
      btn.textContent = old;
    });
  }

  function handleCopyProxy(f, btn) {
    if (btn.disabled) return;
    var old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '获取中…';
    api('/api/link', linkParams(f)).then(function (data) {
      var target = data.proxyUrl || data.streamPath;
      if (target.charAt(0) === '/') target = location.origin + target;
      return copyText(target).then(function (ok) {
        toast(ok
          ? (data.transferred ? '已转存到网盘；' : '') +
            '代理下载地址已复制（需本服务在线，2 小时内有效）'
          : '复制失败，请手动复制：' + target);
      });
    }).catch(function (e) {
      toast((e && e.message) || '获取下载链接失败');
      if (e && e.code === 'BAIDU_LOGIN') openBaiduAuth();
    }).finally(function () {
      btn.disabled = false;
      btn.textContent = old;
    });
  }

  function handleMultiThread(f, btn) {
    if (btn && btn.disabled) return;
    var old = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '获取中…'; }
    api('/api/link', linkParams(f)).then(function (data) {
      var url = data.streamPath + (data.streamPath.indexOf('?') >= 0 ? '&' : '?') + 'threads=4';
      triggerDownload(url, data.name || f.name);
      toast('多线程下载已开始（经服务器转发）');
    }).catch(function (e) {
      toast((e && e.message) || '获取下载链接失败');
      if (e && e.code === 'BAIDU_LOGIN') openBaiduAuth();
    }).finally(function () {
      if (btn) { btn.disabled = false; btn.textContent = old; }
    });
  }

  /* ------------------------------ 百度登录态 ------------------------------ */

  function openBaiduAuth(autoQr) {
    if (!baiduAuth) return;
    baiduAuth.hidden = false;
    baiduAuthBody.hidden = false;
    baiduAuthToggle.textContent = '收起';
    try { baiduAuth.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) {}
    if (autoQr && baiduQrPane && !baiduQrPane.hidden && !qrActive) startBaiduQr();
  }

  function setBaiduAuthStatus(login, username) {
    if (!baiduAuthStatus) return;
    if (login) {
      baiduAuthStatus.textContent = '已连接' + (username ? '（' + username + '）' : '');
      baiduAuthStatus.className = 'auth-status on';
      if (baiduRevealBtn) baiduRevealBtn.hidden = false;
    } else {
      baiduAuthStatus.textContent = '未连接';
      baiduAuthStatus.className = 'auth-status off';
      if (baiduRevealBtn) baiduRevealBtn.hidden = true;
      hideBaiduCookie();
    }
  }

  function hideBaiduCookie() {
    if (!baiduCookieBox) return;
    baiduCookieBox.hidden = true;
    if (baiduCookieView) baiduCookieView.value = '';
  }

  function showBaiduCookie() {
    return fetch('/api/baidu/cookie', { headers: { 'Accept': 'application/json' } })
      .then(function (res) { return res.json(); })
      .then(function (d) {
        if (!d || !d.ok) throw new Error((d && d.error) || '获取 Cookie 失败');
        if (baiduCookieView) baiduCookieView.value = d.cookie || '';
        if (baiduCookieBox) baiduCookieBox.hidden = false;
        setBaiduAuthStatus(true, d.username);
        return d;
      })
      .catch(function (e) {
        toast((e && e.message) || '获取 Cookie 失败');
      });
  }

  function refreshBaiduAuth(autoOpen) {
    return fetch('/api/baidu/session', { headers: { 'Accept': 'application/json' } })
      .then(function (res) {
        return res.json().catch(function () { return { ok: false }; });
      })
      .then(function (data) {
        var login = !!(data && data.login);
        setBaiduAuthStatus(login, data && data.username);
        if (!login && autoOpen) openBaiduAuth(true);
        return login;
      })
      .catch(function () { return false; });
  }

  function showBaiduTab(tab) {
    var isQr = tab !== 'cookie';
    if (baiduTabQr) baiduTabQr.classList.toggle('active', isQr);
    if (baiduTabCookie) baiduTabCookie.classList.toggle('active', !isQr);
    if (baiduQrPane) baiduQrPane.hidden = !isQr;
    if (baiduCookiePane) baiduCookiePane.hidden = isQr;
    if (!isQr) stopBaiduQr(true);
  }

  function stopBaiduQr(cancelOnServer) {
    qrRunId++;
    if (qrAbort) {
      try { qrAbort.abort(); } catch (e) {}
      qrAbort = null;
    }
    var wasActive = qrActive;
    qrActive = false;
    if (cancelOnServer && wasActive) {
      fetch('/api/baidu/qr/cancel', { method: 'POST', headers: { 'Accept': 'application/json' } })
        .catch(function () {});
    }
  }

  function pollBaiduQr(runId) {
    if (runId !== qrRunId) return;
    var ctl = new AbortController();
    qrAbort = ctl;
    fetch('/api/baidu/qr/poll', {
      headers: { 'Accept': 'application/json' },
      signal: ctl.signal
    }).then(function (res) {
      return res.json().catch(function () { throw new Error('服务器返回异常'); });
    }).then(function (d) {
      if (runId !== qrRunId) return;
      qrAbort = null;
      if (!d || !d.ok) throw new Error((d && d.error) || '扫码状态检查失败');
      if (d.status === 'success') {
        qrRunId++;
        qrActive = false;
        baiduQrStartBtn.disabled = false;
        baiduQrStartBtn.textContent = '生成二维码';
        setBaiduAuthStatus(true, d.username);
        showBaiduCookie();
        baiduQrStatus.textContent = d.message || '登录成功';
        toast('百度登录成功' + (d.username ? '：' + d.username : ''));
        setTimeout(function () {
          baiduAuthBody.hidden = true;
          baiduAuthToggle.textContent = '填写';
        }, 900);
        return;
      }
      if (d.status === 'expired' || d.status === 'error') {
        qrActive = false;
        baiduQrStartBtn.disabled = false;
        baiduQrStartBtn.textContent = '刷新二维码';
        baiduQrStatus.textContent = d.message || '二维码已过期，请刷新';
        return;
      }
      baiduQrStatus.textContent = d.message || '等待扫码…';
      setTimeout(function () { pollBaiduQr(runId); }, 700);
    }).catch(function (e) {
      if (runId !== qrRunId) return;
      if (e && e.name === 'AbortError') return;
      qrAbort = null;
      baiduQrStatus.textContent = '网络异常，重试中…';
      setTimeout(function () { pollBaiduQr(runId); }, 2000);
    });
  }

  function startBaiduQr() {
    if (baiduQrStartBtn.disabled) return;
    qrRunId++;
    if (qrAbort) {
      try { qrAbort.abort(); } catch (e) {}
      qrAbort = null;
    }
    qrActive = false;
    var myRun = qrRunId;
    baiduQrStartBtn.disabled = true;
    baiduQrStartBtn.textContent = '生成中…';
    baiduQrStatus.textContent = '正在获取二维码…';
    baiduQrImg.hidden = true;
    baiduQrImg.removeAttribute('src');
    if (baiduQrSaveBtn) baiduQrSaveBtn.hidden = true;
    baiduQrPlaceholder.hidden = false;
    baiduQrPlaceholder.textContent = '正在获取二维码…';
    fetch('/api/baidu/qr/start', {
      method: 'POST',
      headers: { 'Accept': 'application/json' }
    }).then(function (res) {
      return res.json();
    }).then(function (d) {
      if (myRun !== qrRunId) return;
      if (!d || !d.ok) throw new Error((d && d.error) || '获取二维码失败');
      baiduQrStartBtn.disabled = false;
      baiduQrStartBtn.textContent = '刷新二维码';
      var src = d.image || d.imgUrl || '';
      if (!src) throw new Error('服务器没有返回二维码图片');
      baiduQrImg.src = src;
      baiduQrImg.hidden = false;
      baiduQrPlaceholder.hidden = true;
      if (baiduQrSaveBtn) baiduQrSaveBtn.hidden = false;
      baiduQrStatus.textContent = d.message || '请用百度网盘 App 扫码并确认登录';
      qrActive = true;
      pollBaiduQr(myRun);
    }).catch(function (e) {
      if (myRun !== qrRunId) return;
      baiduQrStartBtn.disabled = false;
      baiduQrStartBtn.textContent = '生成二维码';
      baiduQrPlaceholder.hidden = false;
      baiduQrPlaceholder.textContent = '获取二维码失败，请重试';
      baiduQrStatus.textContent = (e && e.message) || '获取二维码失败';
    });
  }

  function saveBaiduQr() {
    var src = baiduQrImg && baiduQrImg.getAttribute('src');
    if (!src) { toast('请先生成二维码'); return; }
    triggerDownload(src, 'baidu-login-qr.png');
    toast('二维码已保存，可在百度 App「扫一扫 → 相册」里识别');
  }

  function saveBaiduCookie() {
    stopBaiduQr(true);
    var cookie = (baiduCookie.value || '').trim();
    if (!cookie) { toast('请先粘贴 BDUSS'); baiduCookie.focus(); return; }
    var old = baiduSave.textContent;
    baiduSave.disabled = true;
    baiduSave.textContent = '验证中…';
    fetch('/api/baidu/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ cookie: cookie })
    }).then(function (res) {
      return res.json().then(function (d) { return { d: d, status: res.status }; });
    }).then(function (o) {
      if (!o.d || !o.d.ok) throw new Error((o.d && o.d.error) || '验证失败');
      // 验证通过后清掉页面里的明文 Cookie，只留在服务端内存会话中
      baiduCookie.value = '';
      baiduAuthBody.hidden = true;
      baiduAuthToggle.textContent = '填写';
      setBaiduAuthStatus(true, o.d.username);
      showBaiduCookie();
      toast('百度登录态已保存' + (o.d.username ? '：' + o.d.username : ''));
    }).catch(function (e) {
      toast((e && e.message) || '验证失败');
    }).finally(function () {
      baiduSave.disabled = false;
      baiduSave.textContent = old;
    });
  }

  function clearBaiduCookie() {
    stopBaiduQr(true);
    fetch('/api/baidu/session', { method: 'DELETE', headers: { 'Accept': 'application/json' } })
      .then(function (res) { return res.json().catch(function () { return {}; }); })
      .then(function () {
        setBaiduAuthStatus(false);
        baiduCookie.value = '';
        baiduAuthBody.hidden = true;
        baiduAuthToggle.textContent = '填写';
        toast('已清除百度登录态');
      })
      .catch(function (e) { toast((e && e.message) || '清除失败'); });
  }

  /* ------------------------------ 事件绑定 ------------------------------ */

  parseBtn.onclick = startParse;

  homeBtn.onclick = function () {
    state = null;
    resultCard.hidden = true;
    showNotice('');
    showStatus('');
    fileListEl.innerHTML = '';
    homeBtn.hidden = true;
    stopBaiduQr(true);
    hideBaiduCookie();
    baiduAuth.hidden = true;
    baiduAuthBody.hidden = true;
    baiduAuthToggle.textContent = '填写';
    syncUrl();
    shareInput.focus();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  if (baiduAuthToggle) {
    baiduAuthToggle.onclick = function () {
      var opening = baiduAuthBody.hidden;
      baiduAuthBody.hidden = !opening;
      baiduAuthToggle.textContent = opening ? '收起' : '填写';
      if (!opening) {
        stopBaiduQr(true);
        hideBaiduCookie();
      } else if (baiduCookiePane && !baiduCookiePane.hidden) {
        baiduCookie.focus();
      }
    };
  }
  if (baiduTabQr) baiduTabQr.onclick = function () { showBaiduTab('qr'); };
  if (baiduTabCookie) baiduTabCookie.onclick = function () { showBaiduTab('cookie'); };
  if (baiduQrStartBtn) baiduQrStartBtn.onclick = startBaiduQr;
  if (baiduQrSaveBtn) baiduQrSaveBtn.onclick = saveBaiduQr;
  if (baiduQrImg) {
    baiduQrImg.addEventListener('error', function () {
      baiduQrImg.hidden = true;
      baiduQrPlaceholder.hidden = false;
      baiduQrPlaceholder.textContent = '二维码图片加载失败，请点「刷新二维码」';
    });
  }
  if (baiduRevealBtn) baiduRevealBtn.onclick = showBaiduCookie;
  if (baiduCookieHide) baiduCookieHide.onclick = hideBaiduCookie;
  if (baiduCookieCopy) {
    baiduCookieCopy.onclick = function () {
      var v = (baiduCookieView && baiduCookieView.value) || '';
      if (!v) { toast('请先查看 Cookie'); return; }
      copyText(v).then(function (ok) {
        toast(ok ? 'Cookie 已复制（含 BDUSS，请妥善保管）' : '复制失败，请手动全选复制');
      });
    };
  }
  if (baiduSave) baiduSave.onclick = saveBaiduCookie;
  if (baiduClear) baiduClear.onclick = clearBaiduCookie;

  shareInput.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      startParse();
    }
  });

  pwdInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      startParse();
    }
  });

  /* ------------------------------ 初始化 ------------------------------ */

  function init() {
    renderRecent();
    var q = new URLSearchParams(location.search);
    var s = q.get('s');
    if (s) {
      shareInput.value = s;
      pwdInput.value = q.get('p') || '';
      startParse();
    }
  }

  init();
})();
