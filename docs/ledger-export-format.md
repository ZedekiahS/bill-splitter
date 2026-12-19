# 账本导出格式 v1

账本使用固定数据结构，名称和用途由用户自定。每本账只使用一种币种，
不跨币种合并余额。`schemaVersion: 1` 标识本规范；破坏兼容的修改须升级版本。

## 三种下载

- CSV：单独下载 `expenses.csv`，适合浏览账单明细。
- JSON：单独下载 `ledger.json`，包含结构化记录，附件只有元数据和相对路径。
- ZIP：包含下列全部文件和实际附件；账本成员可下载，归档后仍可下载。

| ZIP 文件                   | 内容与主要字段                                                                                                          |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `ledger.json`              | `schemaVersion`, `exportedAt`, `ledger`, `members`, `expenses`, `payments`, `templates`, `occurrences`                  |
| `expenses.csv`             | `expense_id,date,title,currency,amount_cents,payer_id,payer_name,status,note,created_by,created_at,version,attachments` |
| `shares.csv`               | `expense_id,member_id,member_name,share_cents,repaid_cents,is_payer`                                                    |
| `items.csv`                | `expense_id,item_number,title,amount_cents,participant_ids`                                                             |
| `payments.csv`             | `payment_id,expense_id,date,from_member,to_member,amount_cents,type,reverses_id,reversed_by,note,created_by,created_at` |
| `members.csv`              | `member_id,name,balance_cents`                                                                                          |
| `history.csv`              | `expense_id,event_id,event_type,actor_uid,actor_name,at,reason,amount_cents,from_member,to_member,before,after`         |
| `ledger-status.csv`        | `status,actor_uid,actor_name,at`，归档/恢复记录                                                                         |
| `attachments.csv`          | `path,original_name,mime,bytes,receipt_id`                                                                              |
| `attachments/00001.png` 等 | 当前及历史版本引用的附件，同一文件只打包一次                                                                            |
| `README.txt`               | 导出时间、格式版本、单位和读取说明                                                                                      |

## 字段规则

- JSON 的 `ledger` 含 `id,title,currency,createdAt,ownerUid,status,archivedAt,statusHistory`；
  `members` 含 `id,name,uid,createdAt`。旧数据没有的可选字段可能省略。
- 账单、还款、模板、已处理期次保留已有业务字段和稳定 ID。
  账单历史的 `before`/`after` 保留更正前后内容；CSV 将它们编码为 JSON 字符串。
- 金额为整数分：`80000` 表示 800.00 元/美元。CSV 的金额列都以 `_cents`
  结尾。成员 `balance_cents` 正数为应收，负数为应付。
- `shares.csv` 列出全部消费份额，包括垫付人自付部分。参与人 ID 和附件路径
  的多值列用分号分隔，具体成员和附件信息用对应表连接。
- `date` 是 `YYYY-MM-DD` 的业务日期；`createdAt`、`at` 和 `exportedAt`
  是带时区的时间戳。导出时不修改原始业务日期。
- 撤销账单仍保留在导出里，不能把所有账单金额直接求和当累计支出。
  还款及其撤销保留原始关联，不把撤销记录当作新的实际付款。
- 归档只改变账本可写状态，不改变债务。恢复不会自动支付或生成已记账开销。
- 附件 JSON 字段为 `id,name,type,size,path`，不含浏览器地址或内嵌数据。
  `path` 相对于 ZIP 根目录，编号避免不同原文件名重名或形成危险路径。
- CSV 使用 UTF-8 BOM、CRLF 和双引号转义，适合中文表格软件。文本若以
  公式触发字符开头，前置单引号防止被解释成公式；JSON 保留精确原文。

## 边界

导出包含已经保存的账单、更正、还款、历史附件、模板和已处理期次；尚未
确认的未来期次可依据模板计算。本地未提交草稿不包含在内。邀请链接、
邀请密钥、会话和密码不导出。可从账本选项导入为独立账本；该文件不是账号或数据库的完整备份，也不会发起转账。

## 导入与可选字段

- `ledger.timeZone/timeZoneHistory` 保存账期时区；旧版本缺失时兼容 Shanghai。成员可包含 `status/nameHistory/statusHistory`。
- 汇总还款在 JSON 的逐笔分配中保留 `batchId`，撤销带 `reversesBatchId`；CSV 的已有列保持兼容，完整关联以 JSON 为准。
- 当前页面使用 `POST /api/ledger-import/upload?format=zip|json` 流式上传二进制文件；返回账号绑定的短期预览标识。`POST /api/ledger-import/commit` 带标识、本人对应成员及幂等键，在事务中创建新账本。预览包括完整日期范围、有效支出、未结总额和成员应收应付。
- 附件分别写入私有临时文件，不再将完整 ZIP/Base64/所有解压附件同时放进内存，也不受旧 20 MiB 上传、40 MiB 解压或 2000 项限制。逐份校验类型和 2 MiB 大小；路径由服务端生成，拒绝重复和不安全条目；CSV 等派生文件不解压。
- JSON 元数据上限 64 MiB，由 JSON/ZIP 导出和导入共用同一常量；超出时在导出响应开始前明确失败。当前账单记录集合不再有仅导入端存在的数量上限。
- 每账号最多一份待导入备份，30 分钟失效；最多四个同时上传、八份待处理备份，磁盘至少保留 64 MiB，上传超时五分钟。提交成功、替换文件、失败、到期清理或服务正常关闭时移除对应临时文件。预览不写入账本。服务器/代理仍需有足够空间和上传时间。
- 旧 JSON/Base64 接口保留兼容，仍有请求体/内存解包限制；新版页面不再使用。大备份必须使用上述流式路径。
- 含附件的 JSON 不允许省略文件继续恢复，须使用完整 ZIP。校验金额、还款/撤销关联、分摊与已还金额一致性、附件内容和引用；失败时整个事务回滚。
- 新账本、成员、账单、付款、模板、附件均生成新 ID。导入者明确选择本人对应的成员，其余账号绑定与邀请全部清除。历史操作人的姓名与来源信息保留；旧 UID 不授予访问权限。模板管理归导入者。
- 原账本中已退出的成员在新账本里保留历史份额。除导入者选定的身份外，这些成员默认停用，新账本管理员可以重新启用并邀请。原账号的退出记录和个人旧账查看权限只属于原账本。
- 原账本不修改；归档状态、已处理期次、账单版本和历史附件保留。本地草稿与登录信息不导入。

## 常用参与人组合

`participantGroups` 是 schemaVersion 1 的可选数组；旧备份缺省为空。每项包含
`id`、`name`、`memberIds`、`createdByUid`、`createdAt`、`updatedAt`、`version`。
JSON 和完整 ZIP 保留这些组合；恢复时为组合与成员重新分配身份，将组合管理权归导入人。
组合中的成员可以已停用，但不能引用不存在的成员。成员被移除后，组合可能为空；恢复保留
这种组合，使用前需重新选择成员。CSV 财务表不受组合变动影响。

## 分项账单的余分

新分项账单、历史快照和模板用 `itemRounding: "balanced"` 标明分摊规则。
同一组人参与的条目按首次出现的成员顺序轮流承担余分。若整单所有条目都由相同成员平分，
优惠和附加费计入后的实付总额也按这个顺序平分。不同参与组各自计算，成员顺序需随备份保留。

旧备份缺少该字段时，仍按每个条目原有顺序单独分配余分，再按原规则计算优惠和附加费。
这样原有分摊、逐项退款和还款历史保持一致。导入会重新核对记录中的分摊金额。

## 关联退款与返还

- `expenses[].refunds` 为可选数组；旧账本缺省为空。退款记录含 `id,date,amountCents,
toMemberId,itemIndex,benefits,allocations,note,status,createdByUid,createdAt`，
  撤销时另有 `reversedAt,reversedByUid,reverseReason`。`itemIndex` 从 0 开始，
  `null` 表示整笔账单；`allocations` 固定每个消费项目与成员减少的金额。
- `amountCents/shares/items` 保留原消费；`repaid` 为有效的成员到原垫付人的付款，
  可选 `returned` 为原垫付人到成员的有效返还。两种方向均有对应 `payments` 记录，
  不从退款记录凭空生成实际转账。`history` 新增 `refund/refund-reversed` 类型。
- `expenses.csv` 末尾新增 `refunded_cents,net_amount_cents`；`shares.csv` 的
  `share_cents` 为扣除有效退款后的消费份额，并新增 `returned_cents`。
  `items.csv` 仍保留原消费项目金额。
- ZIP 新增 `refunds.csv`，包含账单/退款 ID、日期、收款人、金额、状态、备注、
  受益份额、项目分配、创建人/时间与撤销时间/原因。完整字段与关联以 JSON 为准。
- 导入重映射退款和成员 ID，核对原消费容量、每次分配合计、有效累计退款以及
  两个方向的实际付款合计；失败不写入新账本。恢复预览与消费统计使用净消费。
- 新版本支持无退款的旧备份；含退款的备份应由支持退款的版本恢复，旧应用不保证可读。

个人月度预算为账号私有设置，不属于共同账本，不包含在任何账本 CSV、JSON 或 ZIP 中。完整服务器数据库备份应包含 `bs_personal_budgets` 表。

## 外币实际扣款

已核对的外币账单保留原始 `amountCents`、`fx` 和分摊，另外保存 `fxPosting.amountCents`（账本币实际总扣款）。`fxPosting.memberOrder` 保存余数相等时的分配顺序，导入后成员 ID 会随账本重映射。未登记实际扣款的旧账继续使用原金额。

每次登记在操作历史中保存 `fx-posted`、调整前后的账本币金额、原因、操作者和时间。退款记录中的可选 `postingBasisCents` 表示该退款登记时的实际扣款。恢复按该金额验证历史退款，再核对当前有效退款及真实转账。费用 CSV 的 `posted_amount_cents` 和操作历史 CSV 的 `previous_charge_cents`、`posted_charge_cents` 保留这些金额。
