# 照 · 识神变更记录

这里只记对使用者和开发者有意义的变化：每个版本解决什么真实问题、改了什么、边界在哪。更细的字段说明见 `README.md` 与 `docs/DETAIL.md`。

## 0.9.0 — 验证识别更准，失败能看出是谁挂的，等价目录归一

- **能认出更多真实的测试/检查命令**：识别表改为结构化规则 `{label, runner, regex}`，覆盖 `npx`/`pnpm exec`/`yarn dlx`/`bunx` 包装、`.venv/bin/…` 与 Windows 路径前缀，以及 tox、nox、hatch、rspec、phpunit、mix、swift、flutter、zig、bazel、meson、ctest、playwright、cypress、ava、go build、dotnet build、gradle build/check、mvn package/verify、ruff check、black --check、prettier --check、cargo fmt --check、golangci-lint、rubocop、stylelint、shellcheck、yamllint 等。
- **收敛假通过**：只是改写文件的调用不再算检查通过（`prettier --write`、`black .`、`isort .`、`ruff format .`、`cargo fmt`、`go fmt`、`npm run format` 等）；空跑、只列举、只编译不运行、watch 驻留的调用不再算验证（如 `go test -run '^$'`、`go test -skip` 全匹配、`go test -n`、`mvn -DskipTests`、`gradle test -x test`、`gradle -m`、`tox --notest`/`-l`、`nox -l`、`ctest -N`、`vitest list`、`pytest --collect-only/--setup-plan`、`mocha --dry-run`、`npm test -- --passWithNoTests`、`tsc -w` 等）；显式 `=false` / `--watch=false` 等真跑写法仍保留为证据。
- **失败归属可见**：`[ERR]` 变为 `[ERR] <label>(<runner>) exit=<code>: <tail>`，例如 `[ERR] test(npm) exit=1: …`、`[ERR] lint(eslint) …`。`runner` 只取识别表内的固定小写短词，不含参数、路径或选择器；旧记录与畸形值退回旧形 `[ERR] <label> exit=…`。
- **等价目录归一**：Windows 路径分隔符、尾分隔符、`.`、大小写、`C:\sub\..` 等写法归一到同一个验证 scope；根路径与 UNC 根保留分隔符；`workdir` 不再被 trim。
- **测试**：新增 `test/verify-recognition.test.mjs`，识别矩阵 148 条、不识别 27 条、空跑/非证据 244 条逐条断言；全量 186 项离线单测 + smoke 通过。残余边界（如 `go test -run TestDoesNotExist` 这类选择器碰巧不匹配、`[ERR]` 在极紧预算下可能被硬截断）已在测试与文档中披露。

## 0.8.0 — 验证证据分得清、抹不掉、跟得上磁盘

- **未决失败按类保留**：`verify=` 带固定五类标签 `verify=pass(test)`、`verify=fail(lint,test)`、`verify=stale(test)`、`verify=prior:pass(test)`、`verify=prior:fail(test)`，`verify=unknown` 不带标签。每类最多保留最新一条未决失败（总共最多 5 条）并另存最近一次 pass；任何未决失败压过其他类的 pass，`[ERR]`/`[DIAG]` 始终来自最新的未决失败。`npm run lint` 通过不再抹掉失败的 `npm test`。
- **只有同一条调用再次通过才清除**：scope = shell 工具名 + 解析后的有效工作目录 + 整条命令折叠空白后的文本，取 SHA-256 全 64 位十六进制，只存会话内存、不显示、不落盘。换 shell 工具、`workdir`、前段 `cd`/环境变量、runner、参数、过滤选择器或路径通过，只更新“最近一次通过”，不会清掉失败。
- **外部磁盘改动也算数**：被跟踪的代码文件另存一份独立于 lint 缓存的文本见证哈希（JS 语法解析被推迟也保留；ts/py/go 等 lint 不解析的代码同样读盘见证）。文件被外部格式化、生成器改写、删除或重新出现，各计一次代码变更，旧 `verify=pass` 变 `stale`。观察到验证命令结果时先做一次有界刷新再快照，所以“先格式化、后测试通过”不会误报 stale。非代码文档/数据、未跟踪或超限文件不计。
- **测试**：新增 `test/verify-evidence.test.mjs` 16 项，覆盖按类保留、同调用清除、跨目录不互清、外部改动恰好计一次、先改后测不误报等；全量 176 项离线单测 + smoke。

## 0.7.0 — 锚点卡自解释、有寿命、丢失有提示

- **`[ANCHOR]` 显示摘录**：每条从只有 `id[status/state→by]` 变为带登记原文摘录，最多 48 个 Unicode 码点，空间紧时依次缩到 32/24/16 并以 `…` 截短；按码点切分不拆 emoji；移除 ANSI 转义，清洗控制/格式/零宽/双向/孤立代理/行段分隔字符，双引号变单引号，整行单行且 well-formed、硬上限 640 字符。摘录只是显式登记文本的回显，仍标 `recorded, not verified`。
- **先显示现役锚点**：最多 6 条，优先最近 `active`，空位才给最近被推翻的；头部给全量 `count/active/overturned` 与 `next-expiry≈…` 最近到期剩余时间。
- **过期与淘汰可见**：自上次 `clear` 起累计 `expired=`（到期）与 `evicted=`（超过 16 条上限被挤掉，淘汰最久未显式触达者）；最后一个锚点过期后短暂显示不含旧文本的 `anchors no longer tracked` 墓碑（至多 `min(TTL, 5 分钟)`），随后消失。
- **关系自洽**：`resolve` 清除陈旧箭头；`overturn` 省略 `by` 清除箭头，非法或自指的 `by`、非字符串 `reason` 整个拒绝且不改条目；重新 `mark` 已有 id 会清除其它条目指向旧记录的入站箭头，除非新记录显式 `supersedes` 重建。`status` 新增结构化 `expired`/`evicted` 字段，模型可见文本同样清洗并加引号。
- **测试**：新增 `test/anchor-card.test.mjs` 10 项；全量 160 项离线单测 + smoke。

## 0.6.0 — 静态体检跟得上磁盘，旧债不再静默消失

- **`[LINT]` 从磁盘复核**：在观察到文件操作后、`[WORK]` 渲染前、收尾债务判定前重读已跟踪文件。非 Markdown 已检查且解码文本哈希未变不重跑；变了或上次语法检查被跳过才重算；Markdown 每次重算相对断链（外部创建/删除链接目标、同一补丁后加入目标都会更新结果）；不可读/缺失/超限清空旧结论并标 `skipped`，恢复可读后再查。
- **JS 语法检查有预算且不饿死**：每次刷新最多对 2 个条目启动只解析的 `node --check`，子进程累计墙钟达 300ms 后不再启动下一个（在途可超出；单次 400ms 超时）；预算用尽的条目 `deferred` 并下次重试，起点每轮轮转。
- **旧债有界保留**：被挤出最近 8 个文件窗口但仍带 issue 的记录进入同会话内存 `retired`（硬上限 64，超出丢最旧），继续计入 `lint=issues:N`、`[LINT]` 明细与收尾提醒，直到重写、删除或磁盘确认修复；暂时不可读保留为未确认。观察到删除代码文件、或 `apply_patch` Move 的源是代码文件，都让旧 `verify=pass` 变 `stale`；Move 不再在源路径留下幽灵条目。
- **口径披露**：刷新只复用写时已有的只读 lint 传感器，不运行项目测试/类型检查/构建、不调用 `zhao_check`、不阻断、不写盘；若把“不自动执行任何检查”理解为最窄义，可配置 `lint: false` 关闭。
- **测试**：新增 `test/lint-freshness.test.mjs` 16 项；全量 150 项离线单测 + smoke。

## 0.5.0 — 去掉假警报，收敛弱成功，提前看见疤痕

- **不再误报合法 ESM 的 `.js` 语法错**：`checkJsSyntax` 对 `.js` 先按 CommonJS 检查；失败且可读（≤1 MiB）时用同一份磁盘字节经 `node --input-type=module --check` 重试，任一目标通过即不报 `js-syntax`，两者皆失败才报错并给模块目标的出错行/token。`.mjs` 只按模块、`.cjs` 只按 CommonJS。只解析不执行、不写临时文件；消除无 `type:module` 目录中的假 `lint=issues` 假债。
- **网页便签统一并让弱成功收敛**：新增 `lib/web-memo.js`，`[ENV]` 与 `[ENV-SUB]` 共用分类/计数/老化。`ok` 只表示最近一次 `web_fetch` 没报错，并在最后一次成功后约 5 分钟自动消失；失败类（`timeout/403/429/login/404/err`）保留 30 分钟；新失败立即替换旧 `ok`。仍只存 hostname/粗类/时间/连续计数，不存 URL path、query 或页面内容；`web_search` 不进入便签。
- **`[ENV] scar=`**：新增只读桥 `lib/scar-sense.js`。只有同工具同参失败达到免疫阈值或正处于封禁期时出现，如 `scar=blocked:read(87s)`、`scar=struck:zhao_check`、`scar=2[blocked:bash(87s),struck:read,+1]`，整行 ≤96 字符；只含数量、工具名、是否会被拦、剩余秒数，不含参数、参数哈希、错误码或报错正文。不自动豁免、不额外阻断。
- **测试**：新增 `test/senses.test.mjs` 7 项；全量 134 项离线单测 + smoke。

## 0.4.4 — 线索的新鲜度、历史与预算透明

- **`check=` 标旧**：同一 turn 里检查之后又发生成功的文件改动，旧结果前加 `prior:`（只表示时间顺序，不判断检查是否覆盖该文件）；之后的新检查恢复为当前。`turn/start` 清空。
- **早先的坏消息不被无关好消息抹掉**：同 turn 被新检查取代的显式不利 verdict 与 `inconclusive` 累计成行末 ` earlier=fail×1` 这样的历史计数（最多三类 + `other=N`，不含执行错误/通过/纯计算）；只是历史，不是“当前稿仍未决”的断言。
- **跨 turn 标旧**：旧 turn 的 pass/fail 显示 `verify=prior:pass` / `verify=prior:fail`，债务语义不变。
- **验证识别更严**：只采信命令最后一个顶层段的退出码（`npm test || true`、管道接 `tail`、`; echo ok`、后台 `&` 不再假通过）；引号、注释、here-doc、PowerShell here-string 里的文字不当命令；`2>&1` 等重定向不算后台分隔符；扩面到 `uv/poetry/pdm/pipenv run`、`hatch run`、`python -m unittest`、`pnpm -r`、`yarn workspaces run`、`mvn -q clean test`、`mvnw`/`gradlew` 等；信息型参数（`--version/--help/--collect-only` 等）不算执行。
- **预算透明**：`[ENV]` 对被预算跳过的非空已知信号报 `evicted=<keys>` 或计数；取消、审批拒绝与免疫拦截不计入工具错误率。
- **测试**：全量 127 项离线单测 + smoke。

## 0.4.3 — `zhao_check` 统一结果摘要，全部 20 个 op 进入 `[WORK] check=`

- 新增纯函数 `lib/check-feedback.js`。`zhao_check` 成功返回附带 `feedback: {schema: 'zhao.check-feedback/v1', scope, op, kind, outcome[, counts]}`，批量每工项一条并给顶层聚合计数。`v`、`ok`、`text` 保持原样，模型直接看到的工具文本不增加 token。
- `outcome` 只来自该 op 自己明确给出的判定：`claim:gate` → `pass/fail/inconclusive`；`risk:audit` → `pass/fail/profile_only`；`numeric:check` 带 `passed` → `pass/fail`；`logic:syllogism` → `valid/invalid/premises-contradiction`；`cipher:substitution` → `consistent/inconsistent/underdetermined`；`logic:check` → `valid/invalid/premises-contradiction`；`inference:check` → `well_formed/ill_formed`；`cite:check` → `supported/weak/unsupported/mixed`；`code:check` 只在显式子项失败时给 `fail`，否则 `result`；纯计算 op 只给 `result`，从不冒充 `pass`。
- `[WORK] check=` 优先读 `feedback`，显示如 `check=result(math:eval)`、`check=invalid(logic:check)`、`check=inconclusive(claim:gate)`、`check=mixed(cite:check)`、`check=consistent(cipher:substitution)`、`check=ill_formed(inference:check)`，批量给 `check=jobs:N[error=..,fail=..,pass=..,result=..]` 计数；旧载荷回退到 `verdict → passed → ran`。批量中 `numeric:check` 的 `passed:false`、`logic:check` 的 `INVALID`、`cite:check` 的 `mixed` 等不再被吞成笼统的 `ran`。
- 测试：新增 `test/feedback.test.mjs` 5 项；全量 117 项离线单测 + smoke。

## 0.4.2 — `check=` 从“没跑”扩展为最近一次结构化结果

- 同一 turn 中执行过 `zhao_check` 后，`[WORK]` 行末显示最近一次检查的轻量结果（单调用如 `check=pass(claim:gate)`、`check=inconclusive(claim:gate)`、`check=invalid(logic:syllogism)`、`check=fail(numeric:check)`；批量如 `check=jobs:N[err=..,fail=..,pass=..,ran=..]`），无论是否写了文件、写的是文档还是代码。
- 失败的调用（`isError`、结构化 `ok:false`、批量全部工项失败）不算执行，不清除 `check=notrun`；批量部分成功计入已执行并保留 `err` 计数。
- 只回显工具返回的结构化字段，不解析自由文本；`check=ran` 不表示通过；仍是会话内每 turn 线索，不进债务、不阻断。`checkHint: false` 可关闭全部 `check=` 提示。
- 测试：全量 112 项离线单测 + smoke。

## 0.4.1 — 写作后的 `check=notrun` 提示；`claim:gate` 可选严格声明

- 本 turn 成功写过 `.md`/`.tex` 文档、而尚未观察到一次成功的 `zhao_check` 调用时，`[WORK]` 行末出现 `check=notrun`；观察到成功调用后消失，失败的调用不清除，`turn/start` 重置，只写代码/配置不触发。它只是在场线索，不阻断、不自动运行检查、不进债务。
- `claim:gate` 新增可选 `strict: true`：必须自报 `scope{quantifier ∈ forall|exists|none, domain}` 与 `source{kind ∈ proved-here|cited|assumed|unknown}`（可附 `assumptions`），缺项或非法时不能给 `PASS`，只能 `INCONCLUSIVE` 并给 `metadataBlockers`；已有必选判据为 `FAIL` 时仍 `FAIL`。字段原样回显，只防漏写，不验证声明真伪；不传 `strict` 的旧调用完全不变。
- 测试：全量 111 项离线单测 + smoke。

## 0.4.0 — 剥离模式身份，成为元神模式内的独立工具与感知插件

- **模式身份归还元神**：模式/预设归属为「元神」（`id: zhao-yuanshen`，由 `@dsm93721/dsh-zhao-agent@0.4.0` 声明）；识神不再自称预设，也不再是模式名，只是元神模式里可替换、可修改的工具与感知插件。
- **移除身份闸门与硬编码模式 id**：删除 `lib/identity.js`、`./identity` 导出与对应测试；六个模块的 `apply` 不再读取 `yuanshen.json`、`persona.md` 或任何契约哈希，也不依赖 `DSH_ZHAO_YUANSHEN_DIR`。各模块默认 `presets: []`，表示跟随其被装配的模式；空过滤返回匹配，显式非空 `presets` 仍按原语义过滤。模式 id 由元神预设配置显式传入，识神运行时代码不含该 id。
- **新增 `zhao_claims` 与 `[ANCHOR]`**：会话内主张锚点 `mark/overturn/resolve/status/clear`；显式登记 claim id、文本、状态 `source/team/inference/unknown`、来源、被谁取代。WeakMap 会话隔离、最多 16 条、TTL 60 分钟、可 clear、重启即失；输出恒标 `recorded, not verified`，不扫描正文、不验证真实性。
- **`[ENV]` 新增 `web=` 主机可达性便签**：观察 `web_fetch` 的调用与结果，在会话内存保留最多 8 个主机、TTL 30 分钟的粗类 `ok/err/timeout/403/429/login/404`；只存规范化 hostname、粗类、最近时间与连续同类计数，不存 URL path/query、页面内容、凭据或原始错误。只占可选预算，不阻断、不改变网络探测或失败疤痕。
- **`zhao_check` 新增 `numeric:check`（op 总数 19→20）**：对 ≤6×6 的有理数/小数矩阵做精确有理消元，返回 rank/nullity/invertible、方阵 determinant、首个零空间向量，并可用 `expectRank`/`expectNullity`/`expectInvertible`/`witness`/`expectWitnessZero` 核对给定数字；只对调用者输入负责，不是证明器。
- **子代理感知三档**：`includeSubagents` 支持 `false` / `'perception'` / `true`。`'perception'` 是“能力覆盖、身份不覆盖”：子代理得到自己的 `[WORK]/[ERR]/[DIAG]/[LINT]` 与 `[META]`（按 session 隔离，不触发根会话式 finish-check）、自己的 `[ENV-SUB]`；免疫阻断默认不覆盖子代理。`true` 才是完整共享，一般不建议。
- **合并子代理感官**：原独立插件 `@local/zhao-sub-sense` 迁入本包 `lib/sub-sense.js`，作为 `./zhao-sub-sense` 导出；只对当前模式的子代理注入 `[ENV-SUB] role=subagent`（turn/ctx/window/usage/hw、工具调用/错误、`web_fetch` 主机粗类便签、workspace），不含 `preset=`/`route=` 身份与主会话全局态势；主会话与其他预设返回空。状态按 session 隔离、只在内存。独立插件已弃用，不要同时安装，否则会重复注入。
- **挂载注入修复**：`tool-zhao` 的 `inject` 改为 `['tools', 'systemPrompt']`；此前在部分 DSH 版本下注册 `[ANCHOR]` 上下文会因未注入 `systemPrompt` 导致整个模式激活失败。
- **测试与文档**：默认配置断言改为空预设列表；新增“空过滤跟随挂载模式”“显式过滤仍生效”“运行时代码不含模式 id”等回归断言；共 108 项离线单测 + `test/smoke.mjs`。

## 0.3.0 — 身份闸门、自动层复活与手册迁移

重大修复，兼容原有四个工具名和五个模块导出；业务状态边界不变。

- **新增只读身份闸门**（0.3.4 起已移除，见 0.4.0）：固定元数据与原始 persona SHA-256，五个入口在任何注册前核验身份，失败关闭。
- **恢复真实上下文注入**：`zhao-env-context`、`zhao-work-state`、`zhao-metabolism` 注册从 `required:false` 改为 `required:true`，不会再被 persona 的静态运行时开关静默过滤。
- **迁入操作手册技能**：新增 `skills/zhao-playbook/SKILL.md`；包 manifest 将 `skills` 打入发布树并导出 `./playbook`；由元神预设只发现本受管包的技能目录。
- **收敛 `code:check` 临时副作用**：私有 `sop-*` 目录统一在 `finally` 删除，语法失败/受信执行/超时也不残留；`run:true`/`vectors` 的受信代码执行能力与安全说明不变。静态 JS/Python 语法检查仍会调用本机工具进程，不宣称零子进程。
- **测试升级**：共 106 项单测 + smoke；`verify.test.mjs` 增加 scratch 清理回归；三个上下文测试改断言 required。
- **文档/本地化重写**：README、DETAIL、中英文 locale 与操作技能写明真实能力、身份关系与边界。

## 0.2.0

- 识神变为受元神管理的组件包：空补丁，五模块作为元神预设子插件；新增 `zhao_mirror` 与当前预设解析。
- 该版迁入了旧工程模块却没有手工迁移旧操作手册，且 `required:false` 的三个上下文被元神的 `includeRuntimeContext:false` 静默过滤；离线测试只验证注册值和渲染函数，未发现集成失效。
