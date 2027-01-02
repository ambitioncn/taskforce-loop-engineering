# 本机 Loop 项目范围扩展 v1

入口仍为工作区 scripts/loops/openclaw-loop.mjs。现有用户定时器调用 scheduler-tick；对话仍走 route 和四个必填来源字段，禁止直接 enqueue 或用 run-queue 绕过。entry.mjs 基于原生成入口，保留官方路由、调度、重试、Gate、通知和 main dispatcher。独立队列使用 runtime/loops/.scope-v1/ 下按需从 agent-tasks 派生的配置，历史在 runtime/loops/scope-<路径摘要前24位>/，不搬运旧任务。项目状态查询请写明路径，默认状态和 run-once 指共享队列。来源消息去重绑定只作路由，不构成授权。内部 relay、ITEM 和 CHANGE 留在原共享流程。

## 版本与安装

支持 Linux、Node 24 和 npm 全局安装的 0.16.38、0.16.39、0.16.40、0.16.41、0.16.42、0.16.43、0.16.44、0.16.45、0.16.46、0.16.47、0.16.48、0.16.49、0.16.50、0.16.51、0.16.52 和 0.16.53。默认前缀是 `$HOME/.npm-global`。使用其他路径时，在可信的安装、调度、派发及诊断环境中统一设置 `LOOP_SCOPE_NPM_PREFIX` 为 `npm prefix -g` 对应的绝对路径。入口、Doctor、观察工具和预检都从同一前缀加载，并校验版本和源码摘要：0.16.44 及以前核对固定的几个文件，之后的版本核对 CLI 和 lib/ 下的全部模块，多出、缺少或改动任何一个都会停止。安装器核对英文或中文原生入口模板，只允许已校验的 CLI 绝对路径变化。

中英文指令均可用。“只入队”“只排队”“暂不执行”“不立即执行”只阻止本次即时派发，后续调度仍按原队列策略运行。追加或替换时，若指定项目与会话中现有队列不符，或项目路径有歧义，入口会拒绝变更。请先核对任务归属。

## 边界与运行成本

- 识别明确的 ./projects/<单段ASCII目录>、projects/<单段ASCII目录> 或对应工作区绝对路径；项目父目录和项目必须本用户拥有、非全局可写、非链接，含可信 README.md、包清单或仓库标记。歧义、未识别或不可信回退 agent-tasks，不给新权限；已绑定目录失信时停止该项目调度。不从名称猜测权限。文本识别不是语义证明，目录同名重建可能复用历史。
- 路由和写执行分锁。Linux flock 单写者，所有路径保守视作冲突（包括独立项目），无并行写吞吐保证；共享暂停阻止新项目运行，保留原生队列锁。锁忙待定时器重试，旧锁须原生恢复；不要删锁。不能约束外部编辑器、绕开入口的 CLI 或逃逸子进程。
- Node 24 --import 在执行和人工通知 CLI 内按哈希和匹配次数适配官方代码，计划附加边界提示。非 Git 默认工作区和项目执行用 256 KiB 分块 SHA-256；共享 Git 或定制 progress 缺少此双清单适配，停止而不降级。上限 30 万文件、32 GiB，失败不作为变更证明。任务目录按 run 留 .scope-before.json、.scope-N.after.json、.diff.json 和 .preflight.json；仅项目内受观察文件可申报，越界差异进入原生 review，预检不等于验收。保留原生有效证据、时钟、文件声明和人工门禁。
- 范围检查是前后内容差异，不是写入沙箱，无法撤销写入。工作区外、根 runtime、.git、node_modules、.cache、.next、空目录、权限变化、临时改后恢复不覆盖；不跟随链接。范围内 runtime/evidence 和非显式 dist 仅作独立产物核验，不计源码进度。并发外部改动可能导致保守拒绝。全量扫描有磁盘、内存和时间成本，历史和摘要不自动清理，注意容量和路径隐私。

## 验证、升级与回滚

在仓库根目录运行示例首页的四条 CI 命令，覆盖中英文安装、26 项回归、Gate、Doctor 和示例测试。在工作区根目录用本机 Node 24 运行 node scripts/loop-scope/test.mjs。测试在临时目录使用实际 npm CLI 和替身 dispatcher/通知，打印证据目录，不发消息、不接真实业务。使用 TMPDIR 指向工作区时必须放在根 runtime 下。真实 Gate 另用 node scripts/loops/openclaw-loop-gate.mjs --self-test。
安装前在工作区外设置全新的私有备份目录 `LOOP_BACKUP_DIR`，保存入口及摘要。

```sh
A=${LOOP_BACKUP_DIR:?}
f=scripts/loops/openclaw-loop.mjs
mkdir -p "$A/original/loops" && cp -p "$f" "$A/original/loops/" &&
sha256sum "$f" > "$A/original/sha256" &&
node scripts/loop-scope/install.mjs --apply && sha256sum "$f" > "$A/installed.sha256"
```

升级前排空写者，在隔离环境比较生成入口与 entry.mjs、审查 hook.mjs 的绑定点和新版原生门禁（adapter.mjs 会在 lib/core.mjs 和 lib/core/ 的所有文件中查找绑定点，并核对总匹配次数），审查后更新固定摘要并重跑正反例。摘要漂移会停止 runner；生成器重写入口则可能移除扩展，需核对入口并在通过测试后运行 node scripts/loop-scope/install.mjs --apply。不可仅替换哈希强行放行。

回滚前确认没有运行中写者、待处理的独立任务或未送达通知，并在维护窗口避免新任务进入。以下只还原本次入口；如入口已有其他变更应先人工合并。不要删除扩展、注册表或历史，回滚后独立队列不再轮询。未改 unit、Gateway 或 npm，无须重启。

```sh
A=$LOOP_BACKUP_DIR
f=scripts/loops/openclaw-loop.mjs
sha256sum -c "$A/installed.sha256" &&
test "$(sha256sum "$A/original/loops/openclaw-loop.mjs" | cut -d ' ' -f1)" = "$(cut -d ' ' -f1 "$A/original/sha256")" &&
tmp=$(mktemp scripts/loops/rollback.XXXXXXXX) &&
cp -p "$A/original/loops/openclaw-loop.mjs" "$tmp" &&
mv -T "$tmp" "$f" && sha256sum -c "$A/original/sha256"
```

### 证据预检（返工版）

检查点必须是普通文件，最多 1 MiB（1,048,576 字节）。独立预检、派发回执和正式评审使用同一上限。人工等待仅豁免成功验证证据要求。扩展派发的检查点若超限或归属不符，必须返工。通知前还会核对封存时的运行标识和文件摘要。

共享和项目 dev_plan 的 supplemental_instructions 都要求额外运行 `node scripts/loop-scope/evidence-preflight.mjs <本轮检查点文件> <本轮run-id>`（Node 24，工作区根目录）。只读加载固定摘要的上游 core，在该进程内导出原生 validVerification，不改安装文件。返回 0 表示证据规则通过或人工阻塞状态豁免，1 表示证据不合格，2 表示输入、身份或加载异常。仍须另跑官方 checkpoint-preflight；二者均不代替最终验收。调度后自动 guard 同样报告从零开始的无效索引；流式观察路径另存 preflight 回执。旧进程不热更新。

verification 应为非空成功核验字符串数组；含失败计数、非零退出码、失败描述的字符串可导致整体拒绝。保留原始日志，将真实未解决项写入 risks 或 blockers；必需检查未满足不得提交就绪。升级需复核 installation.mjs 的版本摘要、入口路径和 hook.mjs 的适配位置。示例要求检查点包含本轮 LOOP_RUN_ID 对应的 loop_run_id。自动回执与正式评审使用派发前固定的任务、检查点、文件名和运行标识。只读预检从当前计划和 checkpoint-fence 的预留记录重建相同约束。

固定版本实测：原生计数器识别 `0 failures`、`no failures`，不识别英文单词 `zero failures` 中的 zero；孤立的 `fails` 也不保证被识别。预检只能验证原生规则，不能证明测试通过。全局 doctor 会把既有 `.scope-v1` 注册目录误作非法 loop id；不要在运行中移动锁目录。

### Local Doctor compatibility
Optionally link the executable bin/loop-engineering here into the user PATH. Preserve its executable bit when copying from npm. Only doctor and summarize load the pinned in-memory discovery adapter; direct npm binary calls bypass it. Hidden directories are never valid loop IDs. Explicit names still use upstream validation. Run node scripts/loop-scope/doctor-test.mjs after upgrades; review changed core before repinning. To revert, unlink only that user symlink after verifying its target. Never move the registry or locks.

### 精确变更清单 v2

本机入口的 begin 在派发前对源文件、产物、范围外文件分别留存指纹。finish 在每次派发后重扫，同时核对两份前快照和 runner 内存，guard 在正式 review 前拒绝不一致。只读 CLI 核对任务、计划、运行标识和两份磁盘基线，不能替代内存绑定。旧进程的无版本快照只读结果标注 legacy source only，产物差异为 null，不能据此证明没有产物变化；新版提交要求 v2。不要从事后文件重建历史。

- files_changed 必须恰好等于输出的相对路径集合，增、删、改均列入，重命名为删加。无源码差异填 []。不接受绝对、别名、重复、说明性路径。
- productDelta 按相对路径列出变更。每项新增或修改须在 artifact_evidence 列 {path,sha256}（原始文件 SHA-256 小写十六进制，非快照指纹，普通文件最大 2 GiB）；删除列 {path,deleted:true,before_fingerprint}，值取该项 before。可引用未变化的合法产物，引用不算变更。根 runtime 的调度记录不纳入差异，只允许引用本任务 evidence/ 下的文件；用清单绑定批量报告。预检不自动改写声明。
- 仅回退此版本：在停写窗口核对任务 evidence/pins 与 before.tar、确认无后续改动，另存当前文件，将新增 changes.mjs 移出，恢复归档中的 observe.mjs、evidence-preflight.mjs、test.mjs、README.md，逐字节比对；不还原任务历史、安装包、锁或队列。演练在副本中进行。
