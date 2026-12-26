# 免费上线：Render + Neon

程序放在 Render 免费版（美西 Oregon），数据放在 Neon 免费版（同在美西），每月 0 美元。
仓库根目录的 `render.yaml` 已写好全部配置，你只需要注册两个账号并粘贴一次数据库连接。
按钮名称以 2026 年 12 月的官方文档为准，界面可能略有变化。

## 第一步：在 Neon 建数据库

1. 打开 <https://console.neon.tech>，注册并登录（可以直接用 GitHub 登录）。
2. 点 **New Project**，项目名填 `bill-splitter`，**Region** 选 **AWS US West (Oregon)**。
   区域以后不能改，其余保持默认，点 **Create project**。
3. 点 **Connect**，把 **Connection pooling** 开关**关掉**，再复制连接字符串。
   它以 `postgresql://` 开头，地址里不应出现 `-pooler`。

连接字符串里有数据库密码。只粘贴到 Render，不要发给任何人，也不要写进代码或聊天。

## 第二步：在 Render 上线

先确认 `render.yaml` 已经合并到 `main`。

1. 打开 <https://dashboard.render.com>，用 GitHub 账号注册，并允许它访问 `bill-splitter` 仓库。
2. 点 **New > Blueprint**，在 `bill-splitter` 旁边点 **Connect**。
3. 名称随意，分支选 `main`。页面要求填写 `DATABASE_URL` 时，粘贴第一步复制的连接字符串。
4. 确认实例类型是 **Free**，点 **Deploy Blueprint**，等几分钟到状态变成 **Live**。
5. 打开服务页面顶部的 `https://….onrender.com` 地址，就是你的网站。

以后合并到 `main` 的更新，会在自动测试通过后自动部署，数据库结构也会一起更新。

## 第三步：上线后检查

1. 用电脑注册账号，建一个测试账本，记一笔账并上传一张小票。
2. 在「我的账号」里点「设置恢复码」，生成并保存恢复码。配置邮件（第五步）之前，忘记密码只能靠它找回，请提醒朋友也保存。
3. 用手机打开邀请链接，换一个账号加入，确认两边都能看到新账单。
4. 请国内朋友分别用 Wi-Fi 和手机流量各打开一次，记下能否打开、大概多久。

朋友都注册完后，可以在 Render 的 **Environment** 里新增 `ALLOW_REGISTRATION`，值填 `false`，
这样陌生人即使知道网址也不能注册。

## 第四步：定期备份

Neon 免费版只能恢复最近 6 小时的数据，建议每周备份一次，大改动前也备份一次。
在电脑的 PowerShell 里运行，按提示粘贴 Neon 连接字符串：

```powershell
$env:BS_DB = Read-Host 'Neon connection string'
& 'C:\Program Files\PostgreSQL\18\bin\pg_dump.exe' --format=custom --exclude-table-data=public.bs_sessions --exclude-table-data=public.bs_statement_links --exclude-table-data=public.bs_email_tokens "--file=bill-splitter-$(Get-Date -Format yyyyMMdd).dump" "--dbname=$env:BS_DB"
Remove-Item Env:BS_DB
```

备份文件含有账目和个人资料，请存放在私密位置，不要放进仓库。
恢复方法见 [整库备份和恢复](self-hosting.md#整库备份和恢复)。

## 第五步：开启邮箱验证码（可选）

开启后，忘记密码时可以用邮箱收 6 位验证码重设密码，注册后也可以验证邮箱。不开启时网站照常使用。

1. 打开 <https://www.brevo.com> 注册免费账号，并按页面提示完成账号资料。
2. 在 **Settings > Senders, Domains, IPs > Senders** 点 **Add a sender**，填名称 `Bill Splitter` 和你的邮箱，
   再输入 Brevo 发到这个邮箱的 6 位数字完成确认。
3. 打开 <https://app.brevo.com/settings/keys/smtp>，在 **SMTP** 页生成一个 SMTP key，并记下页面上的登录名（Login）。
   要用 SMTP key，不能用 API key。
4. 在 Render 服务的 **Environment** 核对下面六项，只补缺少的值，保存并重新部署。旧服务可能尚未同步 `render.yaml` 的服务器地址和端口。

   | 名称             | 值                                  |
   | ---------------- | ----------------------------------- |
   | `MAIL_TRANSPORT` | `smtp`                              |
   | `SMTP_HOST`      | `smtp-relay.brevo.com`              |
   | `SMTP_PORT`      | `2525`                              |
   | `SMTP_USER`      | Brevo SMTP 页上的登录名             |
   | `SMTP_PASS`      | 刚生成的 SMTP key                   |
   | `MAIL_FROM`      | `Bill Splitter <第 2 步确认的邮箱>` |

5. 登录网站，在「我的账号 → 验证邮箱」发一封验证码。再用 QQ、163、Gmail、Outlook 各试一次，并查看垃圾邮件。

SMTP key 相当于密码，只填到 Render，不要发给任何人，也不要写进代码或聊天。

用 QQ、Gmail 等免费邮箱作发件人时，Brevo 会把发件地址换成它自己的域名，收件人可能觉得陌生，邮件也更容易进垃圾箱。
如果测试时经常收不到，再买一个域名，在 Brevo 里完成域名验证，然后把 `MAIL_FROM` 换成该域名的地址。

发不出邮件时，在 Render 的 **Logs** 里搜索 `mail.failed`：

- `EAUTH`：登录名或 SMTP key 填错；或者 Brevo 拦截了陌生 IP，在 Brevo 右上角 **Security > Authorized IPs** 里检查。
- `ETIMEDOUT`、`ESOCKET` 或 `ECONNECTION`：连不上邮件服务器，确认 `SMTP_PORT` 是 `2525`。
- `EENVELOPE` 或 `EMESSAGE`：发件地址没有在 Brevo 确认，检查 `MAIL_FROM`。

没有 `mail.failed` 但仍收不到，到 Brevo 的 **Transactional > Logs** 查看投递结果。

## 免费版的限制

- **休眠**：15 分钟没人访问就休眠，下次打开约等 1 分钟。休眠期间不会发送提醒。
- **数据库**：容量 1 GB，每月 100 CU-hours。按最小规格 0.25 CU 算，约可运行 400 小时，没人使用时自动暂停。
- **邮件**：Render 免费版封锁 25、465、587 端口，所以邮件走 Brevo 的 2525 端口。Brevo 免费版每天最多 300 封。
- **小票识别**：进入「智能记账」选择照片。默认由浏览器在本机识别，首次使用时从本站加载 [Tesseract.js](https://github.com/naptha/tesseract.js) 和所选语言模型，无需密钥。中文票面选「中英文」，票面只有 $ 或 ¥ 时请核对币种。保存前核对实付和小费，手写小费建议手动填写。
- **照片与隐私**：默认识别不会上传照片。保存后，识别出的账单字段会同步到账本。勾选「附上照片」才会将照片作为附件保存并对账本成员可见。若单独配置了服务器识别，主动切换到该方式会在识别时发送照片，即使最后没有保存。识别失败时不会自动切换。
- **绑定自己的域名后**：在 **Environment** 新增 `PUBLIC_ORIGINS`，值为 `https://你的域名,https://原来的地址.onrender.com`，否则新域名无法登录。

## 部署失败时

在 Render 的服务页面打开 **Logs**：

- `turn off "Connection pooling"`：复制了带 `-pooler` 的地址，回到第一步第 3 点重新复制。
- `password authentication failed`：连接字符串没有复制完整，或密码已重置。
- `DATABASE_URL is required`：没有填写数据库连接。

修正方法：在 **Environment** 里改 `DATABASE_URL`，保存并重新构建部署。
日志中关于 `sslmode` 的 `SECURITY WARNING` 不影响使用，当前版本会校验证书。

参考：[Render 免费版](https://render.com/docs/free)、[Brevo SMTP](https://developers.brevo.com/docs/smtp-integration)、
[Brevo 发件人要求](https://help.brevo.com/hc/en-us/articles/14925263522578)、[Render Blueprint](https://render.com/docs/infrastructure-as-code)、
[Neon 连接方式](https://neon.com/docs/connect/connection-pooling)、[Neon 免费版限制](https://neon.com/faqs/free-plan-limits-and-quotas)
