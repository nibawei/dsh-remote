# dsh-remote

把本机的 DeepSeek Harness 接到任何地方。

装一个插件，在 dsh 的**设置 → 远程访问**里填一台服务器（或者什么都不填，用 Cloudflare），手机就能在任何网络下打开 dsh 本身——同一份工作区、同一份聊天记录，不是第二份副本。

公网入口可以再加一层：`worker/` 里有一个 Cloudflare Worker，给你一个**固定的地址**和一个**用户名 / 密码登录页**，隧道换域名也不用重新发给手机。

<p align="center">
  <img src="docs/mobile-chat.png" width="300" alt="手机上打开 dsh：聊天界面">
  <img src="docs/mobile-sidebar.png" width="300" alt="工作区与会话列表">
</p>

手机浏览器（390×844）实测截图。左边是展开的工作区与会话列表，右边是聊天。界面就是 dsh 自己的 Web GUI，插件没有另造一层。

> **English**: a dsh plugin that makes this machine reachable from anywhere. Configure a relay (SSH reverse tunnel, or a zero-config Cloudflare tunnel) from dsh's own Settings page, optionally fronted by a Cloudflare Worker that gives you one stable address and a username/password login; your phone then opens the real dsh web GUI — the same runtime, the same workspaces and transcripts, not a second view of them. `dsh plugin --profile desktop add github:nibawei/dsh-remote`

---

## 安装

**方式一：从 GitHub 装（推荐）**

```sh
dsh plugin --profile desktop add github:nibawei/dsh-remote
```

装完重启一次 dsh。

**方式二：本地目录装**

```sh
git clone https://github.com/nibawei/dsh-remote.git ~/dsh-remote
dsh plugin --profile desktop add ~/dsh-remote
```

也可以在 dsh 的插件页面里，用「安装 bundle」指向这个目录。

**要求**：Node ≥ 22.15（用到内置的 zstd 解压）。云隧道模式首次会自动下载 `cloudflared` 到 `~/.dsh-remote/bin/`，不需要 brew，也不需要账号。

---

## 配置

重启后打开 **设置 → 远程访问**（跟语言、外观并列的那一页）。这一页按四块排，从上到下就是你会问的顺序：

**手机入口**——公网地址（配了 Worker）或隧道地址，配一个二维码。局域网地址收在折叠区里（配了 Worker 时隧道地址也收进去）：一台机器装了 VPN 就有好几个 IPv4，只有第一个是真能从手机连上的，所以只给它画码，其余按地址列出来。

**项目**——侧边栏漏掉的那些目录（见下一节）。

**运行状态**——网关、中继隧道、配对三行，加「换一把密钥」「手动填配对码」。边缘视角和访问密钥原文收在「诊断」里，平时不占地方。

**中继服务器**——八项配置，默认折叠，改完点保存即可：

| 字段 | 说明 |
|---|---|
| 方式 | `关闭` / `SSH 反向隧道` / `Cloudflare 隧道` |
| 服务器地址 | SSH 方式必填，域名或 IP |
| 用户名 | SSH 方式必填 |
| 密码 | 只在首次用于装公钥；装完自动从磁盘清掉，之后走密钥 |
| SSH 端口 | 默认 22 |
| 服务器上暴露的端口 | 默认跟网关同端口 |
| Cloudflare Worker 地址 | 可选。填了就有固定的公网登录入口 |
| Worker 注册密钥 | 可选。隧道地址上报给 Worker 时用它认证；留空表示不改动已存的 |

### 配对：远端说密钥不行了，这边自己弹窗

配对码显示在远端那一页（Worker 登录页后面），但它要换的密钥在这台机器上，所以流程是反的——**远端说，这边填**：

1. 插件每次上线**先立刻发一次心跳**，之后每 30 秒一次。
2. 远端发现自己没有可用的访问密钥（压根没配过，或者 180 天到期了），就在回复里回一条 `pair-required` 指令，`reason` 区分这两种情况。**连接刚建立时的问候里也带**——那正是"本地首次连上远端"的时刻，也是弹窗该出现的原因。
3. 插件收到后把状态挂上，GUI 里**弹出一个 6 位数字输入框**——不管当时停在哪一页。**每 10 分钟最多弹 2 次**。
4. 填满 6 位自动提交。密钥用 PBKDF2（SHA-256，100 000 轮）从这个码派生出的 AES-GCM 密钥封起来再发，明文密钥永远不上线。
5. 远端解开封套、接管密钥、作废这个码，回 `paired`；插件清掉指令，**弹窗自己关掉**。

几个刻意的选择：

- **一条指令只弹一次，关掉就是关掉**：同一条指令在宿主那边记了"已出示"，刷新页面不会再顶出来。「填配对码」是手动按的，不受这条限制。
- **弹窗是一支外置脚本，不是组件**：`/remote/pair-prompt.js`，自带样式。两条路加载它——宿主塞进文档的 `<script>`，以及插件浏览器半边在 `apply` 里补的那一个。两条都要，因为每条都会单独失效：**窗口的首个文档是在插件挂上 HTML tap 之前取走的**（dsh 起来约 6 秒插件才 apply，窗口不到 1 秒就请求了 index），那份文档里没有内联脚本；而挂在插槽上的组件又可能一直不挂载（第一版就是这么消失的）。脚本自带全局闩锁，谁先到谁生效。
- **每次连上都算一条新指令**：远端在这一刻报的是它刚刚接受的这条链路的状态，而这正是弹窗存在的理由——所以 `dsh` 重启、链路重连之后它会再弹一次。
- **配额留着这边**：自动弹窗 10 分钟内最多 2 次。指令是远端发的，配额不能也交给远端，否则它就有权决定多久打断你一次；链路抖动时也不会变成闪窗。额度记在宿主进程里、不在标签页里。
- **额度的扣法是"出示"，不是"回答"**：只有真把弹窗交到页面手上才扣一次。心跳重复、轮询、刷新都不扣——早一版按"回答 yes"扣，两次页面加载就能把额度用完，然后十分钟内一个弹窗都出不来。超配额的那条指令不会丢，等窗口滑过去、有位置了就补弹一次。
- **诊断只能看，不能拿**：`/remote/api/pair-state?peek=1` 报"该不该弹"而不扣额度，免得一个检查动作把要检查的东西吃掉。
- 弹窗只在**这台机器**上弹。配对码显示在手机上，从手机再弹一个输入框没有意义。
- 错过或关掉了也不丢：设置页顶部一直挂着那条提醒和「填配对码」按钮。
- 没填 Worker（没有远端）时这套流程不启动。

「换一把密钥」会让所有已配对设备立刻失效，远端下一次心跳就会要求重新配对——弹窗自己会出现，不用去手机页面看。

### 三种方式怎么选

**Cloudflare 隧道**——零配置，不用服务器、不用开端口、不要账号。`cloudflared` 从你机器**主动出站**连到 Cloudflare 边缘，换回一个 `*.trycloudflare.com` 的临时 HTTPS 域名。代价：流量过 Cloudflare 边缘，域名每次重连都换；边缘通常就近接入，但如果你本机挂了全局代理出国，它会绕远，首次加载 GUI 可能要等一分钟（那 3.9 MB 的插件包要过一遍中继，之后就吃浏览器缓存了）。

**SSH 反向隧道**——用你自己的服务器，延迟低。需要两件事：服务器 `sshd_config` 里 `GatewayPorts clientspecified`（否则转发的端口只绑 relay 的 `127.0.0.1`，外面连不上），以及云平台安全组放行那个端口。

**关闭**——只在局域网可用。手机和电脑同一个 WiFi 时仍然能访问。

### SSH 那步插件会替你做什么

填了密码点保存之后：`ssh-copy-id` 把本机公钥装到服务器 → 验证密钥能登录 → **把密码从磁盘清掉** → 建立 `ssh -R` 隧道并保持（断线后退避重拨，见「断线之后」）。密码只在第一次用一次。

---

## Cloudflare Worker：不再需要隧道

`worker/` 里的 Worker 取代了 cloudflared，而不是配合它。**这台机器不再接受任何入站连接**——插件主动向外连出一条 WebSocket，Worker 把手机的请求顺着这条连接送进来：

```
手机 ⇄ Worker（签名会话 cookie）⇄ GatewayLink（Durable Object）⇄ 一条常驻 WSS ⇄ 插件 ⇄ 本机 dsh
```

两边从不直接互连，`GatewayLink` 是它们之间唯一的通路。它必须是一个 Durable Object：普通 Worker 调用在请求结束后什么都不留，握不住插件那条 socket。

好处是顺带解决了 quick tunnel 的两个死穴：地址固定（`https://dsh.niweizhuan.cloudns.be`），而且不再有那个「一签发就进证书透明度日志」的公网域名——外面根本连不上这台机器。

### 两道门，各挡各的

| | 谁在挡 | 挡的是 |
|---|---|---|
| 用户名 + 密码 | Worker | 拿到地址但没有密码的人 |
| 访问密钥 | 网关自己 | 即便摸到中继流，没有它仍然不通 |

Worker 把访问密钥放在 `X-DSH-Remote-Key` 头里，**不用 `?k=`**：网关对查询串里的密钥会回一个 303 把它从 URL 里摘掉，而 303 会把 POST 改写成 GET——GUI 的每个 RPC 调用都会因此坏掉。

### 免费计划的账算得住吗

算得住，但**必须用休眠 API**：

| 免费额度 | 本设计 |
|---|---|
| DO 时长 13,000 GB-s/天 | 常驻要 11,059 GB-s/天（吃掉 85%）；休眠后约 2 GB-s/天 |
| DO 请求 100,000/天 | 30 秒一次心跳（WebSocket 消息按 20:1 计）≈ 144/天 |
| 行写入 100,000/天 | `lastSeen` 存内存，每 120 秒才落一次 ≈ 720/天 |
| Worker CPU 10ms/请求 | body 走**二进制帧**，绝不 base64 进 JSON |

**没有 KV**：会话是 HMAC 签名 cookie，验证不读任何存储；「机器在不在线」看的是对象手里有没有 socket。所以请求路径上的存储操作是 **0**。

### 心跳与超时

插件连上就先发一次心跳（不等第一个 30 秒），之后每 **30 秒**一次，回复里捎带交互信号——信号搭车，不额外发请求。今天只有一条，就是上面那条配对指令。**5 分钟**没有任何消息即判定离线，中继请求直接 503，不挂着。

### 断线之后：退避，但不是放弃

一条连不上的链路过去每 **5 秒**拨一次，不停——一天 17,280 次，为一个没人站在旁边的机器。现在是这样：

| 第几次失败 | 1 | 2 | 3 | 4 | 5 | 6 | … |
|---|---|---|---|---|---|---|---|
| 等多久 | 5 秒 | 10 秒 | 20 秒 | 40 秒 | 80 秒 | 160 秒 | 之后一直 5 分钟 |

最坏情况一天 **288 次**拨号，而恢复仍然快：第一次重试就是 5 秒。

三个刻意的选择：

- **重置点是"真的连上了"，不是"连上了"**：链路的重置点是收到 Worker 的 `welcome` 问候，SSH 是进程活过 2.5 秒，cloudflared 是拿到域名。一个接受 socket 又立刻关掉的边缘还是坏的，按 `open` 重置会把它变成永不退却的 5 秒循环。
- **有人来看就立刻重拨一次**：打开设置页、点手机上的悬浮球、按诊断、以及任何经由网关进来的请求（含带 `?k=` 的那次 303），都会把下一次拨号提前到现在。这是「下一次打开再激活」那一半——但退避本身不会被它取消：这类催促 **20 秒最多一次**，所以开着的设置页不会把退避又变回 5 秒轮询。
- **封顶是 5 分钟，不能是"停下"**：这条链路是单向出站的，**外面没有任何东西能唤醒一台已经停止拨号的机器**。真的停到"下次打开"，就得有人手动重启 dsh。所以它永远保留一个很慢的探针。

顺带修掉的一个死锁：拨号根本没连上时（`ECONNREFUSED`、域名不解析）Node 只发 `error`、**不发 `close`**，socket 卡在 CONNECTING 里——原来的重拨逻辑挂在 `close` 上，于是这种断线**一次都不会重试**，状态会永远停在「拨号中」。现在 `error` 走同一条下线路径。

状态不再只说「断开，重试中」，下面还会写清等多久：`link closed · 5 分钟后重试`。

### 部署

细节在 [`worker/README.md`](worker/README.md)，一条命令：

```sh
cd worker
npx wrangler deploy --secrets-file .secrets.production
```

然后把 `https://dsh.niweizhuan.cloudns.be` 和注册密钥填进 **设置 → 远程访问**。密码本身不存，只存 SHA-512 摘要；两个密钥在 `wrangler.jsonc` 里声明成 required，缺了直接部署失败，而不是部署成功但谁也登不进去。

---

## 手机上怎么用

**扫码，不用输任何东西。**设置页和配置页给每个入口画了二维码——公网那条、隧道那条、以及局域网里**第一个**（也就是能连上的那个）网卡。手机相机对着扫就直接打开。

打开之后，Safari / Chrome 里「添加到主屏幕」，之后就是一个全屏 app：没有地址栏，图标是你自己的。这一步靠 manifest 和 `apple-touch-icon` 完成，图标是插件自带的 PNG（180/192/512 三档，iOS 不认 SVG）。

手上有密钥也可以手动拼地址：

```
https://xxx.trycloudflare.com/?k=<access-key>
```

第一次带 `?k=` 会换成一个 HttpOnly cookie（30 天），之后地址栏是干净的。

**局域网那条最快**，但**地址是路由器分配的，换网络或隔久了会变**。变了一扫码就是新的，不用管旧链接。

**访问密钥是源站的门禁**：32 字节随机值，没有它任何请求都是 401，连 `/api` 的 WebSocket 升级也会被拒。本机 loopback 免密钥——能在本机发请求的进程本来就有文件系统权限。换密钥就在设置页上，一按所有已配对设备立刻失效。

它前面还可以再站一道 **Cloudflare Worker 登录**（见下一节），那时手机上先输用户名密码，Worker 带着访问密钥去敲源站。两道门都过得去才进得来。

手机上看到的就是 dsh 自己的界面：左上角"打开侧边栏"进出工作区和会话，右边是聊天。我只在它上面加了三件它自己不会做的事——图标栏按钮的触摸高度、刘海/底部安全区的 padding，以及那个**悬浮球**。**横向一指不碰**：曾经试着把侧栏改成浮层，实测把对话面板的定位搞坏了（面板变成 x=320、宽 390），所以布局留给 dsh 自己。这些样式只在小屏生效，同一个网关下桌面浏览器看到的是原样；悬浮球是例外，它是浮的，笔记本通过隧道打开时同样需要那两个答案。

### 悬浮球：这一页到底连到了哪儿

右下角一颗小球，右上角的点就是状态灯（灰＝还没查过，绿＝通，黄＝中继断了，红＝连不上）。**点开**是一个贴在底部的面板：

| 行 | 内容 |
|---|---|
| 链路 | `已连接 · 42 ms` —— 状态加上这一次往返的实测延迟 |
| 入口 | `中继 · dsh.example.com` / `局域网 · 192.168.1.5:8787` / `隧道 · xxx.trycloudflare.com` |
| 密钥 / 登录 | 走中转时是访问密钥的剩余天数；局域网/隧道时是这台设备的 cookie 还能记多久 |
| 按钮 | `刷新`、`退出登录` |

几件事是刻意这么设计的：

- **只在打开面板时查一次，不轮询。**手机上每个请求都要穿过中继、唤醒 Durable Object，定时轮询等于按秒计费买一个没人看的状态。状态灯平时是灰的，点开才变。
- **球可以拖，位置记在 localStorage 里。**默认落在右下角、比输入框高 72px——正对角的那个位置是发送按钮，压上去就点不到了。拖走之后位置记住，转屏或地址栏收起时会重新夹回屏幕内（没拖过的球交给 CSS 的 corner 定位，不掺和）。拖动靠 `pointer` 事件，**所以球上的 `touch-action` 必须是 `none`**：同文件里那条给图标栏按钮放宽手势的 `button[aria-label]{touch-action:manipulation}` 一度把球也匹配上了（球也是个带 `aria-label` 的 `button`），特异性还更高，于是手指一按就被判成翻页手势、浏览器发 `pointercancel` 把拖动截断——鼠标照样能拖，只有手指不行。现在那条规则带了 `:not(.dshrb-ball)`，`npm test` 里有一条级联断言盯着这件事。
- **退出登录只有一个地址：`/__logout`，POST。**Worker 自己就答这个路径（清会话、跳登录页），网关也注册了同一个路径（清插件自己的 cookie）——一颗按钮不用去猜自己站在哪道门后面，猜错的后果是"以为退出了其实没退"。表单 POST 而不是链接，否则任何页面用一个 `<img>` 就能把人踢下线。
- **本机（`127.0.0.1`）不挂球。**那台机器上一个窗口就到设置页，浮个控件在桌面 app 上是碍事。

状态从 `/remote/api/status` 来，答案由**服务端**决定：只有它看得见请求是从哪个 socket 来的。走中转的那一跳是从 loopback 上来的、Host 被剥掉了，`src/link.mjs` 会在头里盖一个 `x-dsh-remote-via: edge` 做标记——不然它和"本机浏览器"长得一模一样。这个响应带 `no-store`，而且 Worker 现在只缓存**没被标成不可缓存**的 200（以前它会把任何 200 都按一年 immutable 写进边缘缓存，那样"链路通不通"这个答案会被冻在第一次读到的时刻）。**旧部署也能用**：球每次请求都带一个时间戳查询参数，边缘缓存键自然换新。

> 这一条改了 `worker/src/index.ts`，所以要重新 `npx wrangler deploy` 一次才会生效。插件这一半不等它：时间戳让状态在旧 Worker 上也是实时的。

### 打不开应用的时候：`/status`

球只有在应用打开了才看得见。应用打不开时——网关离线、密钥过期、外壳加载到一半——远端还有一页：**`https://<你的地址>/status`**。

![远端状态页](docs/status-page.png)

它先过密码会话（和其它所有页面一样），然后给一张卡片：链路在线/离线、最后心跳在多久之前、访问密钥还能用几天、边缘正在发的外壳版本、落到了哪个边缘机房、你用的是哪个地址。**十秒自己刷一次，切到后台就停**，所以"机器回来了"不用手动刷新。

关键在于它**完全不碰网关**：只读一次中继对象的内存态（"在线"就是"它还握着 socket 吗"）和边缘缓存里的外壳版本。链路真的断了的时候，它反而是唯一还能说真话的页面——这也正是它存在的理由，因为外壳没有活着的链路就渲染不出来。想给脚本用，`/status?format=json` 出同样的字段；机器接口 `/__status` 保持不变（仍旧只认 `REGISTER_SECRET`）。

---

## 项目：侧边栏漏掉的那些

**这是这个插件存在的最实际的理由。**

dsh 的侧边栏列的是**工作区**，不是"有历史记录的目录"。这两个概念是分开的：注册表里没登记过的目录，历史再多也不显示。实测这台机器上 `~/.dsh/sessions` 里有 5 个目录，而侧边栏只有 3 个——`dsh`（4 个会话）和 `moneymoney`（2 个会话）**完全看不见**，连进去的办法都没有。

设置页里那张项目卡把两边的差集算出来给你看，一个按钮补齐。它用的是 dsh 自己的 API，不是猜的：

- `sessionQuery.listSessions()` —— 每个会话头都带 `cwd`，这是"磁盘上到底有哪些项目"的权威答案
- `workspaceRegistry.list()` —— 已登记的工作区
- 两者的差集就是要补的

补齐调 `workspaceRegistry.create()`，它会走 `realpath` 且**幂等**，所以已登记的路径是无操作、目录已删的自己会报错。**会话不需要一个个挂上去**：`Workspace.sessionIds` 是按 canonical cwd 自动过滤的，所以注册目录之后历史会话自己就归属过去了。

卡上还会标出**目录已经不存在**的工作区（`status()` 返回 `missing-dir`）。

**默认不自动执行**——它写的是你的持久工作区注册表。想要启动时自动补，卡片上有个开关，打开后启动 5 秒跑一次。**手上有密钥的人也不会因为它而被改数据**：那个按钮在设置页里，不在公网可达的那一页上。

---

## 它是怎么做到的

**同一个运行时，不是镜像。** 插件在 dsh 进程里再起一个绑 `0.0.0.0` 的 HTTP 服务，把请求代理到 dsh 自己那个只绑 loopback 的端口。所以手机上看到的每个工作区、每条消息都是同一个 `~/.dsh`、同一个进程——不是同步、不是缓存、不是第二份副本。

**绕过两道门。** dsh 拒绝 `--host 0.0.0.0`（源码里写明"会把远程代码执行暴露到网络"），所以插件不动它，自己开一个 listener。它的 `/api` 信任围栏只接受 loopback 或已声明的 authority，并要求 `Origin` 与 `Host` 一致，所以代理转发时把两者一起改写成 loopback authority，并注入一张自己签的 cookie——签名密钥持久存在 `~/.dsh/.credentials.yaml`，插件读它就能签出合法 cookie，不需要去抓进程启动时打印的 launch token。

**WebSocket 要单独照顾。** dsh 的 RPC 全走 `/api/remote.mux` 的 WebSocket。`Connection: Upgrade` 和 `Upgrade` 是 hop-by-hop 头，正常转发时会被丢掉——丢了以后升级请求退化成普通 GET，上游永远不触发 upgrade 事件，客户端只看到 socket 挂死（dsh 自己的 GUI 会每 5 秒重连一次 `[connection] connection lost`）。所以升级路径要显式重建这两个头，socket 到 socket 直通。

**HTML 不能当纯文本改。** dsh 的 index 是 gzip 出去的。不先解压就注入、又留着 `content-encoding`，浏览器直接 `ERR_CONTENT_DECODING_FAILED` 白屏。注入前解码、注入后删掉该头。另外中间如果隔着 Cloudflare，它会给 HTML 注入 `email-decode.min.js` 之类的脚本，打乱 ES module 的加载顺序——加 `Cache-Control: no-transform` 挡掉。

---

## 万一不用插件

> **这一段是遗留路径，功能已被插件模式完全覆盖。**它需要在 dsh 之外再跑一个进程、自己管一个 listener，而且它读会话的方式是直接解析 `~/.dsh/sessions` 里的 zstd 日志文件——插件模式下这件事由 `sessionQuery` 一句 API 完成，不需要自己啃文件格式。保留它只是为了在 dsh 装不上的时候还能用。

同一个目录也能当独立网关跑，不依赖 dsh 的插件体系：

```sh
./start.sh              # 前台，打印配对链接
./start.sh --daemon     # 后台，日志在 ~/.dsh-remote/remote.log
./start.sh --status     # 看状态 + 重新打印链接
./start.sh --stop
```

它额外带一个 `/remote` 索引页：直接读 `~/.dsh/sessions` 列出所有项目和会话，包括 GUI 从来没打开过、因而不在侧边栏里的那些。会话日志是每次落盘追加一个独立 zstd 帧的串联，Node 的流式解压器遇到第二帧就报 `Unknown frame descriptor`，`src/zstd-frames.mjs` 按帧结构走一遍定位边界再逐帧解压。（插件模式不碰这些：`sessionQuery.listSessions()` 直接给出答案。）

---

## 开发

**改完 host 那一半必须重启 dsh。**这不是建议。Node 缓存 ES 模块，所以 `index.js` 的任何改动——新路由、新的注入标签、改了响应头——**在进程重启前完全不可见**，而所有症状都长得像"代码没生效"或者更糟，像"插件坏了"。我在这个坑里待了五轮：新路由一直 404，我以为注册写错了；`curl` 一直返回旧内容，我以为缓存没清。**实际上是没重启。**

两个命令分清楚：

```sh
npm test          # 280+ 条用例。断言代码对不对，全部走真实代码路径，不需要运行中的 dsh
npm run verify    # 20 个探针。断言运行中的进程加载了哪个版本
npm run test:touch  # 8 条：真 Chrome + 真触摸事件，验证悬浮球能被手指拖走
```

第三条不在 `npm test` 里，因为它要本机装 Chrome（`CHROME_PATH` 可覆盖）。球是"手指能不能拖"这种只有真浏览器才答得准的事：单元测试能证明样式层叠选出了 `touch-action: none`，但证明不了手势真的没被浏览器抢走——所以要真按一下。

（条数会浮动十几条：链路相关的几段是等真实事件的，快的时候多做几条检查，慢的时候少做几条；**失败数必须是 0**，这个不浮动。）

**这两个问题不一样，而且会分叉**：`npm test` 全绿的同时 `npm run verify` 可以报 0/20——那说明代码是对的、但进程还在跑旧版本。`verify` 会把进程启动时间跟最后一次提交对一下，直接告诉你该不该重启。它探的最后一个路由（`/remote/api/pair-state?peek=1`）是这一版才有的：那个 404 就是「还没重启」的最短证据；用 `peek` 而不是真接口，是因为真的那一下会把弹窗领走，检查动作本身就成了"弹窗没出现"的原因。

测试里没有一条断言"文件里有某个字符串"。每条都调插件自己注册的路由、挂它自己的组件、跑它自己注入的脚本，所以**行为**变了才会红。

写测试时踩过的两个坑，留个记录：

- **别用 `fetch` 探这个网关。**它在这台机器上报一个不带原因的 `fetch failed`，而同一个 URL `curl` 返回 200。换成 `node:http` 之后第一轮扫描就报出了 `Content-Length can't be present with Transfer-Encoding`——**一个存在了很久、curl 一直容忍的协议违规**。
- **测试里要 `agent: false`。**Node 的 globalAgent 默认保持连接，跨用例复用 socket 会让后面的探测读到脏状态并返回 400。那不是产品的 bug。

---

## 文件

```
index.js                 Host 插件：listener、反代、隧道、设置路由
client.js                浏览器半边：设置 → 远程访问 那一页
cordis.patch.yml         bundle patch
locale/{en,zh}.json      插件卡片的标题与简介（meta.title / meta.description）
src/proxy.mjs            反代（HTTP + WebSocket，Host/Origin 改写 + cookie 注入）
src/inject.mjs           把手机外壳内联进 GUI 的 HTML
src/dsh.mjs              dsh home 布局、签名密钥、cookie 签发
src/store.mjs            插件自己的设置
src/tunnel.mjs           SSH 反向隧道（含自动重拨）
src/cloudflare.mjs       Cloudflare 快速隧道（含 cloudflared 自动下载）
src/ssh-setup.mjs        首次用密码部署公钥
src/zstd-frames.mjs      zstd 帧结构扫描与逐帧解压
src/session-store.mjs    独立模式的全量项目/会话索引
src/ui.mjs               独立模式的页面渲染
src/config-page.mjs      /remote/config 那个页面
src/link.mjs             连向 Worker 的出站链路（心跳、多路复用、帧编解码、配对封套）
src/backoff.mjs          断线重拨的退避：链路与两条隧道共用同一套节奏
src/status.mjs           悬浮球问的那一件事：这一页从哪道门进来、谁能让它出去
src/pair-state.mjs       远端那条配对指令的状态（含配额与出示记录）
public/pair-prompt.js    配对弹窗（自成一体的脚本，文档与浏览器半边都会加载）
public/remote-mobile.*   手机外壳的样式和脚本
bin/dsh-remote.mjs       独立网关入口
worker/                  Cloudflare Worker：登录页、签名会话、Durable Object 中继
worker/src/index.ts      路由 + 会话校验 + 把请求交给中继对象
worker/src/status.ts     远端 /status 那一页：链路、密钥、外壳版本、边缘机房
worker/src/theme.ts      远端自己渲染的页面共用的那张样式表（内联，无 assets）
worker/scripts/sync-theme.mjs  把 theme.ts 里的样式表刷进 public/remote-theme.css
worker/src/link.ts       GatewayLink：握住宿主 socket、多路复用 HTTP 与嵌套 WebSocket、发配对指令
worker/src/pair.ts       配对码与封套解密
worker/src/session.ts    HMAC 签名 cookie（热路径 0 次存储操作）
worker/src/auth.ts       SHA-512 摘要比对、常量时间比较
worker/src/login.ts      登录页
docs/link-protocol.md    链路帧协议（含信号与配对的时序）
```

插件这一半零运行时依赖，只用 Node 内置模块。Worker 那一半是独立的，不装它插件照常工作（局域网那条路径不经过 Worker）。

`locale/*.json` 决定「插件」页上这张卡片显示的名称与简介，格式只有一种写法：DSH 把
`locale/en.json` 当入口，同目录其它 `*.json` 按文件名当语言 id（这里就是 `zh`），每个文件
里写 `{"meta": {"title": …, "description": …}}`。`package.json` 的 `meta` 字段不参与这个
渲染；`exports` 里必须放 `./locale/*.json`，否则解析不到就静默退回包名 + 英文 description。
改完不用重启 dsh，重新打开「插件」页即可（元数据每次列表都现读）。
