# 夸克 / UC / 百度网盘解析（网页版）

把油猴脚本做成了网站：粘贴分享链接或整段分享文本，获取文件列表与下载直链。

> 线上部署：<https://pan.三言.中国>（备用：<https://rushing-quartz-p6nekvr-sanyans-projects-357bfde9.vercel.app>）

- 夸克、UC：全程匿名，不需要登录
- 百度：浏览目录匿名可用，**下载需要登录态**——页面里支持扫码登录自动获取 Cookie，也支持手动粘贴（详见下文）

## 功能

- 支持夸克（`pan.quark.cn/s/...`）、UC（`drive.uc.cn/s/...`、`fast.uc.cn/s/...`）、百度（`pan.baidu.com/s/1...`、`pan.baidu.com/share/init?surl=...`）
- 自动识别链接里的 `?pwd=` 以及文本中的「提取码：xxxx」
- 文件夹逐层浏览（百度目录按路径解析）
- 下载：
  - 夸克 / UC：普通浏览器走 CDN 直链（带 `filename` 参数，浏览器保存为正确文件名）；QQ / UC / 夸克等自带下载器会带本站 Referer，夸克 CDN 会返回 403，此时主下载按钮自动改用服务器代理（4 线程），仍可用「复制」取直链
  - 百度：由服务器带正确 UA / Cookie 转发下载，文件名在响应头写入
- 复制直链：夸克/UC 复制 CDN 直链；百度复制真实 dlink（下载器需把 UA 设为 `pan.baidu.com`），另提供「代理」按钮复制经服务器的下载地址（2 小时内有效）
- 多线程下载：夸克/UC 提供「多线程」按钮，经服务器用 Range 多连接转发；百度下载默认走服务器多线程（默认 4 连接）。上游不支持 Range 时自动回退单连接
- 百度登录后可查看 / 复制当前登录态的 Cookie（敏感，可一键隐藏清空）
- 最近记录、链接参数可收藏/分享
- 可按 PWA 添加到主屏幕（需要 HTTPS 或 localhost）

## 为什么必须带一个后端

夸克 / UC 的分享接口做来源校验和 CORS 限制，网页脚本从任意域名直接请求会被浏览器拦截——这正是原油猴脚本必须跳到官方分享页同源解析的原因。

百度的限制更多：

1. 分享目录可以用 `share/wxlist` 匿名读取（实测可用）；
2. 但签发下载直链的 `api/sharedownload` **必须登录态**，匿名调用会返回 `errno=9019 need verify`；
3. 下发的直链绑定账号，并要求 `User-Agent: pan.baidu.com`，浏览器直连很容易被 403，所以由服务端代取。

网站的做法是：后端带上合适的 UA / Referer（和百度场景下的用户 Cookie）转发官方接口，返回统一 JSON；前端只负责界面。夸克 / UC 默认由浏览器直连 CDN，点「多线程」时改走 `/api/stream`；百度下载固定走 `/api/stream`。

## 百度登录态怎么用

### 方式一：扫码登录（推荐，自动提取 Cookie）

1. 解析一个百度分享链接，页面顶部会出现「百度网盘登录态」面板并**自动生成二维码**；
2. 用手机**百度网盘 App** 扫码并确认登录（二维码过期后点「刷新二维码」）；
   - 如果只有一台手机，可以点「保存二维码」，然后在百度网盘 App 的「扫一扫 → 相册」里识别这张图；
3. 页面会轮询扫码状态，确认后自动换取 `BDUSS` / `STOKEN` 并保存，状态变为「已连接（用户名）」，之后就能点下载；
4. 登录成功后页面会自动展开「当前登录 Cookie」，可以复制或点「隐藏」清空；也可以随时点顶部的「查看 Cookie」再次打开。

实现走的是百度 passport 的二维码登录链路：`getqrcode` → `channel/unicast` 轮询 → `qrbdusslogin` 换取 Cookie。**全程不需要输入账号密码**，密码只在你手机 App 里完成校验；二维码约 2 分钟有效，过期点「刷新二维码」。

### 为什么没有手机号登录

百度网页登录目前主要提供扫码、账号密码、第三方登录，**没有稳定的短信验证码登录入口**；2026 年的 BaiduPCS-Go 等第三方客户端也把短信登录标记为「当前不可用」。账号密码登录则需要把百度密码交给本站服务，还要处理图形验证码和登录风控，既不安全也不稳定，所以本站不提供。建议使用扫码（同一台手机可先保存二维码到相册识别）或手动粘贴 Cookie。

### 方式二：手动粘贴 Cookie

1. 在**你自己信任的电脑浏览器**登录 `pan.baidu.com`；
2. 按 F12 打开开发者工具 → Application（存储）→ Cookies → `https://pan.baidu.com`；
3. 复制 `BDUSS`（建议同时复制 `STOKEN`），拼成 `BDUSS=...; STOKEN=...`；
4. 切换到「粘贴 Cookie」标签，粘贴后点「保存并验证」。

存储方式与风险：

- 扫码或粘贴得到的 Cookie 会以**加密 Cookie**的形式保存在浏览器里（`HttpOnly`，服务端用 `SESSION_SECRET` 加密），不写入服务器磁盘、不打印日志；服务重启或函数实例切换不会导致登录态丢失，默认 2 小时有效。
- 浏览器页面不会把 BDUSS 写进 `localStorage`（验证成功后输入框会清空）；但登录态会由浏览器 Cookie 保存，公共设备上用完请「清除登录态」。登录后「查看 Cookie」会把完整 Cookie 显示在页面上，公共设备上用完请点「隐藏」清空。
- **BDUSS 等同于你的百度账号登录凭证**：只能登录到你自己运行的服务里；不要把本站交给不可信的人 / 公共实例。公开部署时应当让每个用户各自扫码或填自己的登录态。
- 扫码登录时 Cookie 仍会到达你的服务器（用于后续调用网盘接口），并不代表「Cookie 留在手机」。服务器不可信时不要用。
- 高频或异常使用可能触发百度风控（`errno=-20`）；部署在云服务器 / 异地 IP 时也可能触发额外验证，请适度使用。

已知限制：

- 匿名只能列目录；未登录时点下载会提示去扫码或填 Cookie。
- 部分超大文件百度会要求先转存到自己网盘再下载（接口不回 dlink），当前版本不会自动转存。
- 百度接口变动时可能失效，需要更新 `server.js` 里的参数或接口。

## 本地运行

需要 Node.js ≥ 20，**没有第三方运行时依赖**。

```bash
cd quark-uc-web
node server.js
# 或指定端口
PORT=8080 node server.js
```

然后打开 <http://127.0.0.1:3000>。手机上的浏览器访问 `127.0.0.1:3000` 即可；同一局域网其他设备可用 `http://<本机IP>:3000`。

环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址，仅本机用可设为 `127.0.0.1` |
| `SESSION_SECRET` | 本地开发密钥 | 用于加密百度登录态、二维码状态和下载 token。**生产环境（Vercel / Render / `NODE_ENV=production`）必须设置为强随机字符串**，否则接口会报错；本仓库的 `render.yaml` 会自动生成该值 |
| `BAIDU_STREAM_THREADS` | `4` | 百度下载默认并发连接数（1-8）；设为 `1` 可关闭多线程 |
| `STREAM_CHUNK_BYTES` | `4194304` | 多线程分片大小（字节，一般不用改） |

## 部署到网站（Vercel / Render）

> **GitHub Pages 不能运行本项目**：本项目包含 Node 后端（官方接口代理、百度扫码登录、下载/多线程转发），GitHub Pages 只能托管静态文件，直接打开页面无法正常解析。

### 部署到 Vercel

仓库已经适配 Vercel Functions：静态页在 `public/`，API 在 `api/`，`vercel.json` 已配置 Node.js 运行时和 300 秒函数时长。通过 Vercel 的 GitHub 集成导入仓库即可：

1. 登录 [Vercel](https://vercel.com/new)，选择 Import Git Repository，授权并选择 `sanyanla/quark-uc-web`；
2. 在 Environment Variables 中添加 `SESSION_SECRET`，值用一段足够长的随机字符串（例如 32 字节 hex）；这是加密百度登录态和下载 token 必需的；
3. Framework Preset 选 **Other**，Output Directory 使用 `public`（`vercel.json` 已指定），Build Command 留空；
4. 点击 Deploy，完成后访问 Vercel 给出的地址。

公开访问前请知道：

- Vercel Hobby 计划函数最长运行 **300 秒**（Pro 可到 800/1800 秒）。百度下载必须经过服务端代理，超大文件可能触发 504；夸克/UC 的浏览器直链下载通常不受影响。
- 云端 IP 访问百度/夸克可能触发风控，扫码登录可能要求额外验证；百度风控报错时请重试或换网络。
- `vercel deploy --temporary` 可以免登录得到临时 URL，但未认领的临时部署约 **1 小时**后会过期；长期使用需要登录 Vercel 并认领。
- Vercel Hobby 计划仅适合个人/非商业用途。

### 部署到 Render（完整 Node 服务）

如果你需要不受函数时长限制的完整 Node 服务（尤其是百度大文件代理下载），可以用仓库里的 `render.yaml` 走 Render Blueprint：

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/sanyanla/quark-uc-web)

点击按钮后需要先用 GitHub 登录 Render，并确认创建 Blueprint。也可以手动操作：

1. 登录 [Render](https://render.com)，选择 New → Blueprint，连接 GitHub 仓库 `sanyanla/quark-uc-web`；
2. Render 会读取 `render.yaml` 创建 Node Web Service；
3. 部署完成后访问 Render 给你的 `https://xxx.onrender.com` 地址。

注意：

- 免费实例闲置一段时间会休眠；休眠或重启只会丢失服务端的临时缓存，百度登录态已改为加密 Cookie，会保留到 Cookie 过期（默认 2 小时）。`SESSION_SECRET` 会由 Blueprint 自动生成，不需要手动填写。
- 部署后的地址默认任何拿到链接的人都能访问，且每个用户使用自己的百度登录态；如果只想自己用，建议加访问控制或放到内网。
- 也可以用 Railway（仓库含 `Procfile`）或自己的 VPS（见下面「部署到服务器」）。

## 部署到服务器

### 方式一：直接 Node

项目拷到服务器后不需要 `npm install`，直接：

```bash
node server.js
```

配合 `deploy/quark-uc-web.service`（systemd）可开机自启，按实际路径修改 `WorkingDirectory` 即可。

### 方式二：Docker

```bash
docker build -t quark-uc-web .
docker run -d --name quark-uc-web -p 3000:3000 --restart unless-stopped quark-uc-web
```

### 方式三：HTTPS（推荐）

用 Caddy 自动申请证书，`deploy/Caddyfile` 已给出示例：

```bash
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile   # 改成你的域名
sudo systemctl reload caddy
```

> HTTPS 是「添加到主屏幕」（PWA）和剪贴板 API 正常工作的前提；HTTP 下复制功能会自动退回到兼容写法。

如果只是自己用，建议在 Caddy 里加一层访问控制，避免被陌生人当成公共解析服务；如果公开给多人用，务必让每人填写自己的百度登录态。

## 接口说明

| 路径 | 说明 |
| --- | --- |
| `GET /api/list?platform=&pwd_id=&passcode=&pdir_fid=` | 取目录列表，`platform` 为 `quark`/`uc`/`baidu`；百度 `pdir_fid` 为目录路径 |
| `GET /api/link?platform=&pwd_id=&passcode=&pdir_fid=&fid=&fid_token=&name=` | 取直链，返回 `url`、`namedUrl`、`useStream`、`streamPath`、`copyUrl`（真实直链）、`proxyUrl`（代理地址） |
| `GET /api/stream?t=&threads=` | 按加密 token 流式下载（支持 Range）；`threads` 2-8 时在服务端用多连接分片拉取，文件名由服务端写入 |
| `POST /api/baidu/qr/start` | 生成百度登录二维码（返回二维码图片 data URL 与有效期） |
| `GET /api/baidu/qr/poll` | 长轮询扫码状态；成功后换发登录 Cookie 并返回用户名 |
| `POST /api/baidu/qr/cancel` | 取消当前二维码登录 |
| `GET /api/baidu/cookie` | 返回当前会话的完整 Cookie（已登录时；页面「查看 Cookie」用的就是它） |
| `GET/POST/DELETE /api/baidu/session` | 查询 / 手动保存 / 清除百度登录态；POST 体为 `{ "cookie": "BDUSS=...; STOKEN=..." }` |
| `GET /api/health` | 健康检查 |

内置每 IP 每分钟 240 次请求的限流（实例级、尽力而为）；stoken 缓存只在当前实例内存中，登录态使用加密 Cookie，下载 token 放在加密查询参数中（2 小时有效），服务端不记录请求内容。

## 与油猴脚本的差异

| | 油猴脚本 | 网页版 |
| --- | --- | --- |
| 是否要跳官方分享页 | 必须 | 不需要 |
| 地址栏/整段文本直接粘贴 | 做不到 | 支持 |
| 支持平台 | 夸克 / UC | 夸克 / UC / 百度 |
| 百度下载 | 不支持 | 需扫码/粘贴登录态，且经服务端代理 |
| 需要服务器 | 不需要 | 需要（本机或 VPS） |
| 多线程下载 | 支持（Safari/Stay 在浏览器内拼接 Blob） | 支持（服务器 Range 多连接，夸克/UC 点「多线程」，百度默认启用） |
| 直链时效 | 有时效 | 同样有时效 |

网页版的多线程在服务端实现：用多个 Range 请求并发从 CDN 拉分片，再按顺序流式写给浏览器；不需要浏览器把整个文件放进内存，适合手机。上游不支持 Range 时会自动退回单连接。

## 注意

- 这些都不是公开 API，随时可能调整；接口一变，需要更新 `server.js` 里的路径或参数。
- 夸克 / UC 的下载 CDN 有 Referer ACL：带本站来源会返回 `403 denied by Referer ACL`，所以下载锚点必须设 `referrerpolicy="no-referrer"`（页面也加了 `<meta name="referrer">` 兜底）。改前端下载逻辑时别把这一点去掉。
- 文件列表停留太久后，文件 token 会过期（夸克 / UC 报「token校验异常」，百度用新列目录重取 seckey）。后端会自动重试。
- 百度下载必须以 `User-Agent: pan.baidu.com` 请求，并带上登录 Cookie；`/api/stream` 已处理。复制出来的百度直链也要求下载器把 User-Agent 设为 `pan.baidu.com`，否则大文件可能 403；直链有时效且绑定账号。
- 多线程只表示服务器到 CDN 之间开多条连接；浏览器到服务器仍是单条 HTTP 响应。百度普通账号开太多连接可能触发限速，默认 4，可用 `BAIDU_STREAM_THREADS` 调整或设为 1 关闭。
- 只解析官方分享链接，请确保内容来源合法并遵守平台规则。
- 公开部署等于对外提供解析服务，存在被滥用、限流和平台风控的风险，建议只给自己或小范围使用并加访问控制。

## 开发与测试

```bash
npm install        # 只装测试用的 jsdom
npm test           # 前端冒烟测试（模拟接口，覆盖夸克与百度交互）
```

## 目录结构

```
quark-uc-web/
├── server.js               # Node 后端（本地服务与 Vercel Functions 共用）
├── api/                    # Vercel Functions 路由入口
├── lib/vercel.js           # Vercel 路由适配
├── public/
│   ├── index.html          # 页面
│   ├── app.js              # 前端逻辑
│   ├── style.css           # 样式（含深色模式）
│   ├── manifest.webmanifest
│   └── icon.svg
├── test/smoke.js           # jsdom 冒烟测试
├── deploy/
│   ├── quark-uc-web.service
│   └── Caddyfile
├── Dockerfile
├── vercel.json             # Vercel 静态目录 + Functions 配置
├── render.yaml             # Render Blueprint（网站部署）
├── Procfile                # Railway / Heroku 启动命令
├── LICENSE                 # GNU AGPL-3.0
└── package.json
```

## 开源协议

本项目采用 **GNU Affero General Public License v3.0（AGPL-3.0-only）**，详见 [LICENSE](LICENSE)。

AGPL-3.0 是带有网络使用条款的强 copyleft 许可：如果你修改本项目后通过网站或其他网络服务向用户提供，需要向这些用户提供对应的完整源码。当前仓库已公开在 GitHub，部署时建议保留本仓库链接。

许可范围说明：

- 项目内第三方测试依赖 `jsdom` 采用 MIT 许可；
- 夸克 / UC / 百度等外部服务与接口归各自服务提供方所有；
- 请仅对你拥有或获得合法授权的分享链接使用本项目。

Copyright (c) 2024-2026 sanyanla
