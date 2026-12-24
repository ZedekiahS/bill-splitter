# 自建后端与国内部署

当前运行链路：浏览器 → 同源 Node.js API → PostgreSQL。正常登录、账本、邀请、还款和收据不再调用 Firebase、Rosefire 或 Google CDN。保留原有前端与中英切换。此文说明部署配置；仓库更新不会自动部署到公网。

## 本地启动

需要 Node.js 22+（本机使用 24）、PostgreSQL（本机验证 18）。首次 `npm ci`，复制 `.env.example` 为 `.env`，填写数据库连接，然后：

```powershell
npm run db:migrate
npm start
```

打开 `http://127.0.0.1:2801/index.html` 注册。账号、账本和文件存在数据库，浏览器只保留会话 Cookie 和界面偏好。`?demo=1` 是独立的本地体验数据，不能跨设备共享，也不会自动导入账号。

此工作站日常使用 `scripts/start-local.ps1`，已有的 `.local/start.cmd` 也会调用它。拉取更新后再次运行，同一提交会复用 `2801` 上的服务，旧提交会在原端口被替换。遇到无法确认归属的进程时，启动器会报错并保留该进程。可运行以下命令核对当前目录与运行中服务的提交号。

```powershell
git rev-parse HEAD
$listener = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 2801 -State Listen
(Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)").CommandLine
```

进程命令行中的 `--expected-revision` 是启动时核实的提交号。公开的 `/api/health` 只检查数据库连接。

本工作站为本项目创建了独立集群 `.local/postgres`，仅监听 `127.0.0.1:55432`；未修改原有 5432 服务。数据库为 `bill_splitter` 和 `bill_splitter_test`。连接保存在被 Git 忽略的 `.env` / `.env.test`，不要上传。若重启电脑后数据库未运行，在仓库目录执行：

```powershell
& 'C:\Program Files\PostgreSQL\18\bin\pg_ctl.exe' -D '.local/postgres' -l '.local/postgres.log' -o '-p 55432 -h 127.0.0.1' start
```

## 服务器配置

### 手机局域网验收（无需公网部署）

手机和电脑连接同一个可互访的 Wi-Fi，使用独立 `_test` 数据库。在仓库终端运行：

```powershell
$env:LAN_HOST='192.168.0.130' # 替换为电脑当前 Wi-Fi IPv4
node --env-file=.env.test scripts/lan-preview.mjs
```

手机打开终端打印的 `http://电脑IP:2807`。使用专门的测试账号、密码和合成账目；
临时 HTTP 入口没有传输加密。电脑须保持开机、服务运行，测试结束按 Ctrl+C。
服务只绑定指定局域网地址，数据库仍只监听回环地址；不需要路由器端口映射。
两个设备用不同账号加入同一账本，依次验证新增账单、确认收款和断线后恢复同步。
在手机测试期间不要运行 `test:api`，因为它会清空同一个测试数据库。

打不开时先确认地址/Wi-Fi、访客网络隔离和 VPN 路由，再检查 Windows 防火墙
是否允许当前子网访问 TCP 2807。无需关闭整个防火墙或扩大数据库访问范围。

前端 UUID 统一使用密码学随机数：支持时用 `randomUUID`，局域网 HTTP 使用
`getRandomValues` 生成同样的 UUID v4，避免保存草稿或记账时报错。
浏览器上下文限制见 [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Crypto/getRandomValues)。

### 公网部署

免费试运行（Render + Neon）见[分步说明](deploy-render-neon.md)，以下是自管服务器的做法。

部署在国内云主机和同区域 PostgreSQL 即可，运行时不依赖境外身份服务。域名、云主机和数据库需要实际开通；本次未开通付费资源，也未执行公网发布。

1. 使用独立数据库和非超级用户的应用账号，只允许应用服务器连接；数据库不直接开放公网。托管数据库按厂商要求启用 TLS、校验证书，不关闭证书校验。
2. 安装 Node.js 24 LTS，上传代码，执行 `npm ci --omit=dev`。配置由服务器私密环境文件或密钥管理服务提供，文件权限只给运行账号。
3. 设置 `NODE_ENV=production`、`PUBLIC_ORIGINS=https://实际域名`、`TZ=Asia/Shanghai`、`HOST=127.0.0.1`、`PORT=2801` 和 `DATABASE_URL`。生产模式拒绝 HTTP 的公开来源。
4. 执行 `npm run db:migrate`，用 systemd 等进程管理器运行 `node server/start.mjs`，配置开机启动和故障重启。环境变量需要传入进程，不能只留在交互终端。
5. 用 Caddy/Nginx 提供 HTTPS；`deploy/Caddyfile` 是同机 Caddy 示例。Caddy 环境变量 `APP_DOMAIN` 填实际域名。数据库和 2801 端口保持内网/回环访问，只公开反向代理的 80/443。
6. 若要恢复真实客户端 IP，`TRUST_PROXY` 只填写实际受信代理地址/网段，例如同机代理 `127.0.0.1`，不可设置成信任任意来源。限流依赖此 IP。
7. 公网开放前配置并实测邮件验证码投递，补齐服务条款和隐私告知，并按实际运营主体、域名、地区与业务核对备案等上线要求。当前不把“具备部署代码”当作“已可无条件公开运营”。

提供 Dockerfile 作为替代打包方式：构建 `docker build -t bill-splitter .`，先用同一镜像运行 `node server/migrate.mjs`，再启动服务。生产环境变量从部署系统注入；宿主机只映射 `127.0.0.1:2801:2801`，容器内 `HOST=0.0.0.0`。容器的数据库主机名应指向可达的内网数据库，不能直接照抄宿主机回环地址。本次未在此 Windows 工作站执行容器构建或公网 HTTPS 部署。

从已提交的源码构建镜像时可使用 `docker build --build-arg APP_REVISION=$(git rev-parse HEAD) -t bill-splitter .` 将提交号写入镜像。运行 `docker run --rm bill-splitter node server/revision.mjs` 可核对镜像提交号。发布包缺少有效提交号时，该命令以非零状态退出。

## 身份、事务与文件

- 邮箱 + 密码为第一阶段登录方式。密码用带随机盐的 scrypt 保存；服务端保存会话令牌摘要，浏览器 Cookie 为 HttpOnly、SameSite=Lax，生产加 Secure 与 `__Host-` 前缀。会话七天到期，退出会立即撤销。
- 注册不强制验证邮箱，未验证时 `verified=false`。支持在账号设置中凭当前密码生成一次性恢复码，摘要存储；找回后撤销全部会话，恢复码作废。
- 配置邮件后（见 `.env.example` 的 `MAIL_TRANSPORT`、`SMTP_*`、`MAIL_FROM`），可以用 6 位邮箱验证码验证邮箱或重设密码。验证码以加盐 scrypt 摘要存储，10 分钟内有效，只能用一次，输错 5 次作废；同一邮箱 60 秒内只能发一次，每天最多 10 次。重设成功后标记邮箱已验证，撤销全部会话，原恢复码作废。未配置邮件时只能用恢复码找回。
- 不按邮箱或昵称自动合并任何账号。
- 内部用户 UUID 与 `bs_identities` 的登录身份分开。后续微信、QQ、+86 登录需要真实提供方配置、回调校验与已登录账号的绑定验证；当前没有空壳第三方按钮，也没有假定绑定已完成。
- 服务端从 Cookie 取得身份，不接受客户端自报的 owner UID。成员审批、收款人权限、分摊计算及日期校验都在服务端执行。
- 每个账本是一个 JSONB 事务单元，修改时锁定对应行；独立的成员索引用于查找访问范围。适合当前小组账本规模，大账本需要测量后再分页/拆表。
- 写操作带幂等键，服务端存储结果；同一次请求重试不会重复记账。记账、账单更正及模板提交会把请求键与相同内容的签名保存在本地草稿中，重开后重试相同提交仍沿用原键，不自动重试金钱记录。浏览器存储不可用时无法保证草稿持久化，应先核对账本再重新录入。
- 收据二进制存放在私有数据库表，只有账本成员可下载，不生成公开文件链接。每份最多 2 MiB、每笔最多三份。备份数据库即包含附件；后续可迁移到国内私有对象存储。
- 周期账单仍在打开/刷新账本时计算待确认项，不是后台自动扣款。前后端使用账本 `timeZone`；旧账本缺失时兼容 Asia/Shanghai，新账本采用创建设备时区，现任管理员可修改；普通新账单和收款的默认发生日期使用操作设备的本地日历，已保存的日期不随时区改变。

## 备份与维护

启动入口默认输出 JSON 结构日志，可用 `LOG_LEVEL` 调整级别。每次请求由服务端生成
请求编号，并通过 `X-Request-Id` 响应头返回；完成记录包含路由模板、方法、状态码和
耗时，5xx 额外记录异常类型、允许的错误代码及应用代码位置。日志不记录完整 URL、
查询参数、请求/响应内容、Cookie、授权头或原始异常消息。不要另外开启会记录这些
内容的代理或应用调试日志。生产环境应限制日志读取权限并由进程管理器配置轮转、
保留时间和异常告警；本仓库没有替部署环境建立完整监控或备份调度。

调用位置先移除完整异常消息（包括多行），再匹配应用内已存在的源码文件；无法
可靠识别堆栈边界时省略位置。ZIP 等流式响应的失败或提前断开记录为
`request.failed`，`outcome` 分别为 `failed` 或 `aborted`，包含请求编号、路由模板、
方法、耗时、当时状态码及安全诊断。响应头已经发出时状态码可能仍为 200，应同时
查看 `outcome`；中断不会记为 `request.completed`。完成记录表示服务端响应写完，
不代表用户已把文件保存到设备。

流错误按来源分类：附件查询或 ZIP 数据源报错（包括 `ECONNRESET`）为 `failed`；
响应连接提前断开为 `aborted`。错误代码不能单独证明用户取消了下载，`aborted`
也可能是下游网络断开，不代表已确认用户主动取消。

静态文件权限在 `@fastify/static` 解析后的请求及最终文件路径上判断，HTML 仅允许
`index.html` 和 `app.html`，旧 HTML 的编码路径也被拒绝。历史源码仍在仓库中。

### 整库备份和恢复

使用数据库服务的自动备份，或为自管 PostgreSQL 制作自定义格式的逻辑备份。通过 libpq 环境变量或密码文件指定源库。备份含个人资料、密码摘要、账单和收据，应加密并限制访问。新备份可在导出时直接排除登录会话和访客分享链接的数据。

```powershell
pg_dump --format=custom --exclude-table-data=public.bs_sessions --exclude-table-data=public.bs_statement_links --exclude-table-data=public.bs_email_tokens --file=backup.dump
```

恢复时，在 `PATH` 中提供与备份兼容的 `pg_restore`、`createdb` 和 `psql`，并配置目标 PostgreSQL 的 `PGHOST`、`PGPORT`、`PGUSER` 和密码文件。使用有建库权限的账号，并给目标库起一个全新名称。下面的命令从仓库目录还原到新库 `bill_splitter_restored`。

```powershell
node scripts/restore-database.mjs backup.dump bill_splitter_restored
```

入口会新建数据库，跳过会话、个人分享链接和一次性邮件凭证，并撤销备份时仍开放的成员邀请。旧邀请上的待审申请也无法再获批，已经批准的成员身份和历史记录继续保留。该流程适用于以前包含有效凭证的完整备份。账本、附件和历史请求的幂等记录随数据恢复。只有脚本成功并核对账目、附件后，才将应用的 `DATABASE_URL` 指向新库并重启。脚本以恢复账号创建对象。如果应用连接使用另一角色，请先按原部署重新授予所需权限。[PostgreSQL 归档恢复说明](https://www.postgresql.org/docs/18/app-pgrestore.html)

如果创建目标库之后出错，该库会留在原处供排查，脚本会报告库名。已有目标库会被拒绝覆盖。保持失败的库离线，修复报错后使用另一个全新库名重试。

采用托管服务的物理快照时，先在隔离实例还原并完成迁移。在接入应用前，对还原的数据库执行同一份凭证清理 SQL。以下命令将会话、分享和邀请的失效操作放在同一事务里。

```powershell
psql --no-psqlrc --set=ON_ERROR_STOP=1 --single-transaction --dbname=bill_splitter_restored --file=scripts/expire-restored-access.sql
```

切换后，所有用户需要重新登录，有需要的成员重新生成分享链接，管理员重新发出成员邀请。密码、成员权限、恢复码及账目仍以备份时点为准，应核对快照之后发生的账号与成员变更。

在安装了 PostgreSQL 工具的非 root 账号下，`node --test tests/database-restore.integration.mjs` 会用随机端口和临时集群验证旧会话、分享链接和开放邀请全部失效，已加入的成员仍有访问权，新签发的链接可用，账本及附件完整，历史请求重试有效。演练也覆盖已有目标和中途失败后的重试。

迁移前先备份。`db:migrate` 创建缺失表、补齐同步修订号、一次性恢复码摘要字段，并将附件限制迁至 2 MiB；事务内执行，不清空业务数据。已有部署更新后也需执行迁移。定期清理过期 `bs_sessions` 和 `bs_auth_limits`；不要随意删除 `bs_requests`，否则失去对应历史请求的防重保障。

旧 Firebase 数据和浏览器体验数据均未自动迁移。旧代码、规则保留供历史参考；主服务不提供旧 HTML 页面和 Firebase Hosting 配置入口。若之后需要导入旧账单，先导出、确认账号映射并单独验证导入，不按昵称猜测归属。

附件移除是从当前账单移除，操作历史仍保留旧文件；备份和容量规划应包含历史附件。修改历史随账单保存在 PostgreSQL，不可通过客户端改写。未加版本号的前端资源使用 `Cache-Control: no-cache` 重新校验，避免更新后继续执行过时脚本。

本地草稿保存在各设备的 IndexedDB，按账号和账本隔离，不进入服务器数据库备份，也不跨设备同步。清除站点数据会删除草稿。完整导出接口 `GET /api/ledgers/:id/export` 校验当前登录者的账本成员资格，以 ZIP 返回已保存的账单、分摊、还款、历史、周期数据和当前/历史附件；它不包含账号、会话、邀请密钥或本地草稿，不能替代数据库备份。格式见 [导出规范](ledger-export-format.md)。

账本归档由现任管理员操作，服务端事务锁内阻止后续写入，不清除欠款。成员仍能读取、下载附件和导出。恢复后未确认周期继续出现，包括归档期间到期的期次。本次使用现有账本 JSONB 字段保存归档状态和记录，无额外表迁移。

导入接口会创建隔离的新账本，不恢复其他人的账号访问。ZIP/JSON 的限制及验证见导出规范。恢复码不能替代邮箱验证；没有配置邮件时，未提前保存恢复码且忘记密码的账号不能自助找回。上线前需实际测试邮件能否送达。

## Backup uploads (November 7)

The current app sends ZIP/JSON directly as `application/octet-stream` to
`/api/ledger-import/upload`, then commits an account-bound preview token. Do not
configure a proxy-wide 20 MiB body limit for this route. Allow streaming request
bodies and up to five minutes for an upload; provision temporary disk for the
uploaded ZIP plus its extracted receipts. Authentication, Origin and custom-header
checks run before reading the stream. Other mutation routes still require JSON.

Metadata is limited to 64 MiB consistently at export/import; receipts remain
2 MiB each. Imports enforce a free-disk reserve and bounded concurrent staging.
Temporary files use OS temporary directories and server-generated paths; restrict
that directory to the service account. Normal completion/expiry/shutdown cleans
staged files. After a process crash, an operator can remove stale directories
whose names begin `bill-splitter-import-` after confirming no live importer owns
them. Upload tokens are memory-local: with multiple instances, route upload and
commit to the same instance; restarting it requires reselecting the file. A lost
successful commit response is recoverable using the same idempotency key even
when its staged files have been removed.

## Mobile app shell (Capacitor)

The server can serve a packaged app (Capacitor, or any WebView shell) that bundles
`public/` and calls the hosted API.

1. On the server, set `APP_ORIGINS` to the shell's origins, for example
   `APP_ORIGINS=capacitor://localhost,https://localhost` (iOS and Android defaults).
   Those origins get CORS responses without credentials; they authenticate with a
   bearer session token instead of the cookie. Browser pages keep using the cookie.
2. In the bundled `app.html` and `index.html`, add
   `<meta name="bill-splitter-api-base" content="https://your-domain">` and
   `<meta name="bill-splitter-public-base" content="https://your-domain">`.
   The first sends API calls to the server; the second keeps invitation and
   statement links pointing at the website rather than the app's local origin.
3. Allow the API host in the shell's Content-Security-Policy `connect-src`.

In the shell, the session token is kept in `localStorage`; private receipt images
and downloads are fetched with the token and shown through `blob:` URLs. Opening
invitation links directly in the app (Universal Links / App Links) is a separate
store-configuration step.

## Receipt files in object storage (optional)

By default receipts are stored in PostgreSQL. To keep the database small, set
`RECEIPT_STORAGE=s3` and the `S3_*` variables in `.env.example` for any
S3-compatible service (AWS S3, Cloudflare R2, Aliyun OSS, MinIO). New receipts are
then uploaded to the bucket and the database keeps only their metadata. Run
`node --env-file=.env scripts/move-receipts-to-object-storage.mjs --dry-run`, then
without `--dry-run`, to move existing receipts; each one is read back and compared
before its database copy is cleared. Keep the bucket private and back it up
alongside the database: a database backup alone no longer contains the files.

## Error reporting and restore drills (optional)

Set `SENTRY_DSN` to send server errors (HTTP 5xx and unhandled rejections) to
Sentry or a compatible service such as GlitchTip. Reports contain only what the
logs already allow: error type, database error code, application source
locations, the route pattern and the release commit. Messages, URLs, headers,
request bodies and account data are never sent. At most 30 reports are sent per
ten minutes.

Run a restore drill regularly, for example monthly, to prove that backups can be
restored:

```powershell
node scripts/backup-drill.mjs
```

With `DATABASE_URL` and the libpq variables from the restore section set, it
dumps the live database, restores it into a new scratch database with
`scripts/restore-database.mjs`, compares users, ledgers, receipts and every
ledger's member balances, and then drops the scratch database (`--keep` keeps it).
Receipts kept in object storage are not part of the database dump; back up the
bucket separately.

## 收款码和提醒（可选）

**收款码**：每个人在「我的账号 → 我的收款码」上传微信、支付宝或其他收款码截图（PNG/JPG/WebP，1 MB 以内，浏览器会自动压缩大图）。同一账本的现有成员在结算页给对方转账时，会看到「看收款码」按钮。图片存在 `bs_payment_codes` 表，导出个人数据时一并导出，注销账号时删除。应用只展示图片，不经手资金。

**提醒**：服务器每 30 分钟检查一次开启了提醒的人，发送新的待处理事项：

- 有人申请认领成员（发给账本管理员）
- 周期账单到期待确认（发给管理员或模板创建人）
- 自己的欠款超过设定天数（默认 7 天，每周最多提醒一次）

每件事只发一次（记录在 `bs_reminders_sent`，90 天后清理）；按用户所在时区，晚 9 点到早 9 点不发送。多个服务器实例同时运行时，用数据库 advisory lock 保证只有一个实例发送。

渠道：

- **Web Push**：运行一次 `npx web-push generate-vapid-keys`，把生成的公钥和私钥填到 `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`，`VAPID_SUBJECT` 填一个联系邮箱（`mailto:...`）。用户在「我的账号 → 提醒设置」里为每台设备单独开启。iPhone 需要 iOS 16.4 以上，并先把网页「添加到主屏幕」再从桌面图标打开。Capacitor 打包的 App 不走 Web Push，以后需要接原生推送。
- **邮件**：需要已配置 SMTP，且用户已验证邮箱，在提醒设置里勾选「邮件提醒」。

## 智能记账：一句话记账和拍小票（可选 AI）

记账页的「智能记账」按钮可以：

- **一句话记账**：输入「昨晚火锅 368 我付的 四个人平分」，识别金额、日期、付款人、人数和分类，打开预先填好的记账表单，由用户核对后保存。不配置 AI 时用内置规则（`public/scripts/quick-entry.mjs`），本地演示模式也能用。
- **拍小票**：在智能记账里选择照片，识别结果填入草稿，保存时同时附上原图。Windows OCR 支持英文印刷小票，核对小费和实付；Anthropic 也可提取日期、商家等信息。金额无法核实时，请对照票面填写。

Windows 主机可设置 `RECEIPT_OCR=windows`，安装 Windows 英文 OCR 语言包后重启服务。拍照识别使用本机 Windows PowerShell 5.1 和 Windows OCR，无需 API 密钥；原图不发给外部服务。拍摄一张清晰的印刷凭条，核对币种、已付小费与最终实付后保存。建议小费、难辨的手写数字或不一致的总额需要人工确认。为朋友部署时需保持主机在线，通过 HTTPS 提供访问。Linux 容器无法使用此 Windows 识别器。

配置 `ANTHROPIC_API_KEY` 后启用 AI（默认模型 `claude-opus-5-5`，可用 `ASSIST_MODEL` 覆盖）。服务器在 Render 等海外机房时可以直接访问；部署在国内的服务器通常无法访问 Anthropic API。请求使用结构化输出（JSON Schema），模型拒绝时自动切换到 Anthropic 推荐的备用模型；AI 出错时一句话记账会退回内置规则。每个账号 15 分钟最多 30 次 AI 识别。

隐私：使用 Anthropic 识别时，相应的照片或文字会发送给 Anthropic 处理，界面里有提示。识别结果只用于填表，不会自动保存。

## 结算链接回复（免登录）

个人结算链接默认只读，7 天内有效，签发人可随时撤销。签发时勾选「允许持有人确认账目和申报已转账」后，访客可以确认金额或申报一笔已转账款。升级前生成的链接保持只读。收款码仅登录后的同账本成员可查看。

这些回复存在 `bs_statement_responses`，**不会改动账目**：还是由收款人或管理员在应用里确认收款。从通知记录部分收款时会带入该次申报的金额。确认成功后，该条通知关闭，其余欠款继续显示。每个链接每天最多 20 条回复。
