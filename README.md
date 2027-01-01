# 照 · 识神（Zhao · Shishen）

> 给 DeepSeek Harness 里的 AI 助手一副仪表盘和六件小工具：该算的算、该记的记、该拦的拦一下；多个子代理并行时，还能在同一棵树上留一张看得清进退的交接单。

`@dsm93721/dsh-zhao-shishen` · **v0.12.0** · MIT · 需要 Node.js ≥ 20 和 DeepSeek Harness `^0.4.0-rc.2`

**English (plain):** Shishen is a helper plugin for an AI assistant running on DeepSeek Harness (DSH). It adds a small dashboard the model sees on every step — what it just changed, what was verified, what failed, which notes it pinned — plus six tools: deterministic checks, short-lived image recall, a reflection card, pinned claims, a shared handoff board for one subagent tree (independent-first by default), and a "don't retry the same failing call" brake. Everything lives in session memory; nothing is written across sessions. It does nothing on its own: it is mounted by the companion "Yuanshen" (元神) mode from [`@dsm93721/dsh-zhao-agent`](https://github.com/DSM93721/dsh-zhao-agent).

## 它解决什么问题

和 AI 助手一起干长活时，你大概见过这些场面：

- 它刚跑过测试，几轮之后上下文被压缩，它不记得结果，甚至又去改同一个文件；
- 测试明明挂了，它顺手跑了个代码风格检查通过，就宣布“检查通过”；
- 同一个命令报错，它换个说法再试，其实参数一模一样；
- 它心算一个数字，算错了还说得很有把握；
- 主代理带一队子代理并行干活，却不知道谁领了什么、谁卡住了、谁交了什么。

这些多半不是模型“笨”，而是它每走一步只能看见眼前被压缩过的上下文，多个成员之间也缺少一份轻量的交接记录。识神不替它思考，也不替它下结论。它只做三件事：

1. **每走一步，把现状重新摆回它眼前**：刚改了什么、什么验证过、什么还挂着、哪个结果是旧的。
2. **给它几件老实的小工具**：该算的算，该记的记，该拦的拦一下。
3. **让同一棵子代理树上的成员留下一句交代**：谁在做、谁做完了、谁卡住了、改过哪些文件；只记录自报，不替谁判断。

## 装上之后，实际多了什么

模型看到的东西分两种：**自动卡片**（不用调用，每一步自己出现）和**工具**（模型主动调用）。

### 自动卡片

| 卡片 | 什么时候出现 | 用一句人话说 |
|---|---|---|
| `[ENV]` | 每一步 | 我现在在哪、上下文有多满、网络怎么样、最近抓哪个网站不顺、有没有哪个工具马上要被我重复调用撞墙 |
| `[WORK]` | 写过文件或跑过命令之后 | 这轮改了哪些文件；测试、类型检查、lint 最后是过、是挂、还是“旧结果已经过期”；失败的最后几行 |
| `[ERR]` `[DIAG]` `[LINT]` | 跟着 `[WORK]` | 失败命令的报错尾巴（已脱敏）；类型检查器给出的真实诊断；对被改文件的有限静态体检 |
| `[ANCHOR]` | 只有模型主动登记过结论 | 它自己钉过的关键结论：原文、出自哪里、推断还是未知、有没有被推翻、还有多久过期 |
| `[HANDOFF]` | 对你可见的看板上有人贴过交接单 | 树内成员自己报的进度：谁在做、谁做完了、谁卡住了、谁失败了；只报不查。默认独立先行：主代理看到全部，子代理只看到自己的回执与主代理的回执；最多显示 6 条，闲置 60 分钟过期 |
| `[META]` | 用量观察足够时 | 下一步大概会烧多少上下文的区间估计。只看不拦，不代表真实计费 |
| `[ENV-SUB]` | 只有子代理看得到 | 子代理自己的环境摘要，不含主会话的全局信息 |
| `[zhao finish check]` | 准备收尾但还挂着失败/问题时 | 一句软提醒：“还有没清的事”。每轮最多提醒两次，不强迫 |

一段真实的 `[WORK]` 大概长这样（示意，实际字段更少或更多取决于动作）：

```text
[WORK] wrote=2 edited=1 verify=fail(test) lint=ok files=3 recent=src/app.js,src/app.test.js
[ERR] test(npm) exit=1: AssertionError: expected 3 to equal 4
```

翻译：改过 2 个文件、编辑过 1 个；最近一次**测试没过**；静态体检没发现问题；涉及 3 个文件；最近碰的是这两个；报错来自 npm test，退出码 1，最后一行说 3 不等于 4。

这里最值钱的一条规矩是：**`lint` 通过抹不掉 `test` 的失败**。卡片仍然会写着 `verify=fail(test)`，报错尾巴也还在，直到原来那条测试命令重新跑过并通过。改了代码没重跑，旧结果会变成 `stale`（已过期），不会再冒充新鲜证据。

### 多代理并行时：`[HANDOFF]` 交接单

主代理带一队子代理干活时，主代理和子代理都可以用 `zhao_handoff` 往同一块板上贴自己的回执，下一步就会出现在卡片里，不用谁挨个去问。下面是主代理看到的示意（它能总览全树）：

```text
[HANDOFF] self-reported, not verified; count=2 members=2 working=0 done=1 blocked=1 failed=0; w1[blocked/lead/reviewer] "需要 fixture 的路径"; i1[done/lead/impl] "三个用例已修" verify=pass
```

头部那句 `self-reported, not verified` 要当真：这是成员自己说的，不是系统替他验证过的结论。它省的是“现在到底谁做到哪了”的互相打听，不替代测试与独立复核。

几条使用时要记住的语义：

- **独立先行是默认视野**：主代理（树根）看到全树回执；普通子代理只看到自己的回执和主代理的回执，看不到同伴的摘要。这样主代理仍能总览全局，而同伴的 `done` 答案不会在子代理独立作业时先跑进它的上下文。需要小组互看时，可在 `tool-zhao` 配置里写 `handoff: { visibility: all }`。视野只决定卡片、`status` 与 `post` 反馈显示什么，不是访问控制或保密隔离；树根的回执对全体可见，所以主代理不要在成员独立作业时把最终答案提前写进去。
- **回执是自报，`ended` 是宿主事实，两者都不是验收**：`state` 里的 `working` / `done` / `blocked` / `failed` 与自报 `verify` 只供调度和发现。0.12.0 起，若 DSH 宿主报告某成员的这一轮子代理运行已结束（`completed` / `aborted` / `error` / `max-tokens` / `refusal`），而它的回执还写着 `working` 或 `blocked`，卡片会追加 `ended=<stopReason>`，提醒主代理这条回执可能陈旧。它不改自报状态，不代表任务成功、验证通过或成员永久消失；成员下次更新该回执或开始新运行后标注消失。
- **更新是合并，id 各用各的**：再次 `post` 同一个 `id`，只改给了的字段；没给的 `task` / `files` / `verify` / `next` 保留，传 `null` 才清除。每个成员都有自己的 id 命名空间，不同子代理都可以叫 `w1`，互不覆盖；每人默认最多留 8 条，每树最多 24 条，先回收自己的旧回执。
- **写集重叠只是提示，不是锁**：`post` 带 `files` 时，会规范化比较不同成员自报的路径，相同或祖先/子目录关系算重叠，在 `overlap=N`、`post.overlaps`、`status` 里标出。它不读磁盘、不阻止、不回滚写入，也不保证查全。默认独立视野下，隐藏同伴只贡献数量（`hiddenOverlapCount`、`hiddenEvictedCount`），不列 id、名称或路径；**只有你自己的回执**若有隐藏命中会写成 `overlap=N(hidden=H)`，方便请主代理协调。计数仍可能被相减或逐路径提交推算出隐藏同伴的自报写集关系，所以不要把交接单当保密通道或传敏感路径；详情见 [`docs/DETAIL.md`](docs/DETAIL.md)。

整块板按子代理树隔离，只在当前进程内存里，闲置 60 分钟过期，重启即散。它不派活、不发消息、不唤醒谁、不验证，也不替代 DSH 原生团队任务板或测试。

### 六件工具

| 工具 | 人话 | 典型用途 |
|---|---|---|
| `zhao_check` | 20 种确定性计算与检查，不联网、不调用模型 | 让它精确算数、查逻辑有没有反例、核对引用、求小矩阵的秩、算贝叶斯区间、做代码静态检查……而不是心算和拍脑袋 |
| `zhao_watch` | 五分钟内的短期看图记忆 | 刚看过的截图/图片被上下文挤掉了，可以按需回看最近 1–6 帧；只存附件引用，不复制图片、不落盘 |
| `zhao_mirror` | 一次不落痕的“反观” | 把“本来要做什么、实际差在哪、下一步最小动作是什么”整理成一张短卡；不保存、不联网、不是验证 |
| `zhao_claims` | 会话内的主张看板 | 把关键结论钉在卡片上，标清是原文、推断、团队结论还是未知，并能标记“已被谁推翻”；最多 16 条，60 分钟自动过期 |
| `zhao_handoff` | 同一子代理树里的共享交接单 | 主代理和子代理各贴各的进度、任务、改动文件、自报验证与下一步；默认独立先行视野，更新合并，写集重叠只提示，成员运行结束后可标注陈旧回执。只共享记录，不派活、不传话、不验证 |
| `zhao_scar` | 重复失败的刹车 | 同一个工具、完全相同的参数连续失败两次后，下一次相同调用会被直接拦下；可以查看疤痕，也可以明确豁免 |

`zhao_check` 的 20 个检查分四组：

- **概率与校准**：`bayes:update`、`calibration:score`
- **数学**：`math:eval`（精确算术）、`math:stats`、`math:unit`、`math:int`、`math:hash`、`math:date`
- **逻辑、文本与代码**：`logic:check`、`logic:syllogism`、`cipher:substitution`、`numeric:check`、`cite:check`、`code:check`
- **审计辅助**：`claim:gate`、`risk:audit`、`team:plan`、`inference:check`、`change:lens`、`change:diff`

它只对**你交给它的输入**负责：能告诉你“按这些前提推出来的结论长这样”“这个矩阵的秩是 2”“这个引用列表缺了第 3 条”，不会替你证明前提是真的，也不会替任务宣布成功。

## 两个包是什么关系

| 包 | 角色 | 管什么 |
|---|---|---|
| [`@dsm93721/dsh-zhao-agent`](https://github.com/DSM93721/dsh-zhao-agent) | **元神 · 模式** | 身份、固定人格、声明“元神”这个预设，并决定要不要装入识神 |
| `@dsm93721/dsh-zhao-shishen`（本仓库） | **识神 · 能力** | 工具、自动卡片、免疫刹车、视觉记忆、同树交接单、操作手册 |

**只装识神不会发生任何事**：它自己不声明预设、不注册全局入口，是空补丁；只有先装元神包，并在新会话里选择「元神」预设，识神才会被装进那个会话。识神运行时不读取元神包的任何文件，也不校验身份；把两个包分开，是为了让工具和感知这部分可以独立修改、独立测试、随时替换。

## 自动卡片与工具如何进入模型

不需要你配置。元神模式按自己的预设配置把识神作为子插件装入，识神通过 DeepSeek Harness 的标准扩展点注册：模型主动调用的工具走 `ctx.tools.register`；自动卡片走 `systemPrompt.context`（`[ENV]`、`[WORK]`、`[META]`、`[ENV-SUB]` 是必需上下文，`[ANCHOR]`、`[HANDOFF]` 可选，没有内容就不出现）；免疫刹车挂在 `tools/pre-execute`；视觉补帧与收尾提醒分别经 `agent.inject`、`agent.steer` 进入会话。

这些反馈只在被装配的「元神」会话里生效，不会跑到你的其他预设里去。子代理拿到自己的感官卡，但不继承主会话的全局态势，也不会被免疫刹车拦住；并行时它们和主代理共享同一块按树隔离的 `[HANDOFF]` 交接单板。

`tool-zhao` 的可选 `handoff` 配置块可调 `visibility`（默认 `independent`，可设 `all`）、`ttlMs`、`maxReceipts`、`maxPerOwner`、`maxBoards`、`maxRenderEntries`、`maxChars`；不写就用默认值。

## 安装

前置：DeepSeek Harness `^0.4.0-rc.2`、Node.js ≥ 20，以及姊妹仓库 [`dsh-zhao-agent`](https://github.com/DSM93721/dsh-zhao-agent)（元神）。

```powershell
git clone https://github.com/DSM93721/dsh-zhao-agent.git
git clone https://github.com/DSM93721/dsh-zhao-shishen.git
```

1. 在 DeepSeek Harness 里把两个目录分别作为 bundle 安装（`plugin_manager` 的 `install_bundle`，或界面里的 **Plugins → Add plugin**）。先装本包、再装元神主包最稳妥；两个包要在同一个 profile 里能被解析到。
2. **新开一个会话**，选择预设「元神」。旧会话保留的是旧快照，不能代表新挂载。
3. 验收：工具列表里能看到 `zhao_check`、`zhao_watch`、`zhao_mirror`、`zhao_claims`、`zhao_handoff`、`zhao_scar`；技能里有 `zhao-playbook`；对话上方能看到 `[ENV]`、`[META]`，写入文件或跑命令后出现 `[WORK]`。
4. 卸载：在 Plugins 里停用或移除本包即可。它不会改你的默认预设、模型或凭据。

## 它不做什么（边界，请当真）

- **不跨会话记忆。** 所有状态都在当前进程/会话内存里，有上限，重启或会话结束就散。它帮模型记住“这一趟里刚发生的事”，不是长期记忆库。
- **不写盘、不建档案、不存凭据。** 唯一的临时文件来自 `zhao_check` 的代码检查（私有临时目录，返回前清理）；唯一的后台网络是 `[ENV]` 的 TCP 延迟探针（默认开启，可在预设配置里设 `network: false` 关闭，只测连接延迟，不调模型接口）。
- **不替模型宣布正确。** `verify=pass(test)` 只说明“被识别为测试的那条命令退出码是 0”；它不解析测试输出、不知道跑了几个用例、不保证覆盖充分。`[LINT]` 只是有限规则体检，不是编译器的类型检查。`[META]` 只是估计。
- **不自动运行测试、不自动改代码、不阻断工具**——唯一的例外是免疫刹车：同工具同参数连续失败两次后，短时间拦下第三次相同调用，默认冷却 120 秒，可随时用 `zhao_scar` 豁免。
- **交接单不替成员传话、不派活、不验证。** `zhao_handoff` 只是同一棵子代理树的内存共享板：回执是成员自报，不改变原生任务状态，不进收尾债务；`ended` 只回显宿主报告的一轮运行已结束，不判断任务是否完成。视野与隐藏计数不是安全边界，写集重叠不是文件锁；不要用它传敏感路径。
- **不改默认模型、路由、权限、审批。** 它只是背景里的提示层。
- 它的卡片是写给模型省 token 的电报体，不是给人看的界面。这份 README 才是给人看的说明；更细的字段字典在 [`skills/zhao-playbook/SKILL.md`](skills/zhao-playbook/SKILL.md) 与 [`docs/DETAIL.md`](docs/DETAIL.md)。

## 现在的成色（实话）

- 版本 **0.12.0**。`npm test` 跑 **215 项离线单测 + 一个静态/行为冒烟测试**，全部通过。覆盖自动卡片与六个工具的主要语义、边界条件、失败归属、防假通过，以及交接单的树内共享、跨树隔离、独立先行视野、每成员命名空间与配额、合并更新、写集重叠提示、隐藏信息脱敏、宿主生命周期标注与清理。测试不需要安装 DSH，也不联网。
- **0.12.0 的新协同代码只做了离线测试与插件事件接线测试**。宿主的 `subagent/start`、`subagent/end` 是否在重载后的真实多代理会话中按预期送达，`ended` 标注是否及时出现，仍待真实运行时确认；之前版本在真实 DSH 多子代理会话中观察到卡片注入、独立先行视野、隐藏重叠只报数量与合并更新，也观察到“成员已结束、回执还显示 working”的陈旧状态，这正是 0.12.0 要补的缺口。
- **还没有效果数字**。目前没有真实模型的对照实验证明独立先行比全员可见产出更好，也不能宣称多代理并行一定比单代理更划算，或 `ended` 标注已经改善主代理的等待与汇总。默认 `independent` 是依据独立作业原则做的设计选择，不是已被实验证明最优。
- 这个包的大量工作花在“别报假喜讯、别记假债”上：例如把 `go test -run '^$'`、`mvn -DskipTests`、`gradle test -x test` 这类根本没跑测试的空跑排除出验证证据；把 `prettier --write` 这种只是改写文件的命令排除出检查通过；把合法 ESM 的 `.js` 不再误报成语法错。设计上刻意不做跨会话记忆、向量库、自动改写正文、扫描用户内容下结论或把提示变成硬门禁。

## 细节文档

- [`skills/zhao-playbook/SKILL.md`](skills/zhao-playbook/SKILL.md)：模型的现场操作手册——每个卡片 token 的含义、六个工具的正确用法、哪些事容易读错（最细的一份）。
- [`docs/DETAIL.md`](docs/DETAIL.md)：给开发者的实现说明——模块装配、配置项、状态上限、真实副作用清单、测试结构。
- [`CHANGELOG.md`](CHANGELOG.md)：每个版本改了什么、为什么改。

## 开发与测试

只需要 Node.js（≥ 20），没有第三方运行时依赖：

```powershell
npm test
```

测试全离线：临时目录、内存桩、真实的本机 `node` 做语法解析；不安装元神包也能跑。离线测试不能替代真实挂载，最终验收以新会话里实际出现的卡片为准。

## 许可与致谢

- 本包代码与文档为 **MIT**，见 [`LICENSE`](LICENSE)。
- `lib/taihe/verify/vendor/` 下的 9 个确定性核验内核取自 [`@dsm93721/dsh-superop`](https://github.com/DSM93721/dsh-superop) 0.24.0（MIT），保留原许可，详见 [`lib/taihe/verify/NOTICE.md`](lib/taihe/verify/NOTICE.md) 与 `LICENSE-superop.txt`。运行本包不需要安装 superop。

姊妹仓库：[照 · 元神 `dsh-zhao-agent`](https://github.com/DSM93721/dsh-zhao-agent)

**搜索关键词：** 照、识神、Zhao、Shishen、DeepSeek Harness、DSH 插件、DSH bundle、AI agent 工具、确定性核验、zhao_check、zhao_watch、zhao_mirror、zhao_claims、zhao_handoff、zhao_scar、zhao-playbook、agent observability、runtime context、bounded memory、immune reflex、claim anchor、subagent sense、handoff board、independent-first、write-set overlap。
