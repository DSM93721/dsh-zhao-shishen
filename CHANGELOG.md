# 照 · 识神变更记录

## 0.3.0 — 身份闸门、自动层复活与手册迁移

重大修复，兼容原有四个工具名和五个模块导出；业务状态边界不变。

- **新增只读身份闸门**：`lib/identity.js` 导出 `./identity`，固定 generation-2 元数据与原始 persona SHA-256。五个 `apply` 入口在任何注册前核验元神经由 `@dsm93721/dsh-zhao-agent/package.json` 导出的 `yuanshen.json`；失败关闭。即使同时篡改 persona 与契约里的哈希，固定身份不匹配仍拒绝。
- **恢复真实上下文注入**：`zhao-env-context`、`zhao-work-state`、`zhao-metabolism` 注册从 `required:false` 改为 `required:true`。0.2.0 的提供者只注册为可选动态上下文，而元神 preset 的 persona 设了 `includeRuntimeContext:false`，因此三者从未进入模型；本版与元神 0.3.0 的 `includeRuntimeContext:true` 构成双层保障。仍只对 `zhao-shishen`、非子代理且有会话时产文。
- **迁入操作手册技能**：新增 `skills/zhao-playbook/SKILL.md`，改写为照的识神机制与真实卡片名称；包 manifest 将 `skills` 打入发布树并导出 `./playbook`；由元神预设仅发现本受管包的技能目录。补回旧代工程包已有而 0.2.0 漏迁的模型操作说明。
- **收敛 `code:check` 临时副作用**：生成式检查的私有 `sop-*` 目录统一在 `finally` 删除，语法失败/受信任执行/超时也不残留；`file` 字段只返回逻辑名并标注已清理，但语法工具 stderr 文本可能包含该已清理临时路径。`run:true`/`vectors` 的受信代码执行能力与安全说明不变。静态 JS/Python 语法检查仍会调用本机工具进程，不宣称零子进程。
- **测试升级**：新增 `test/identity.test.mjs` 8 项，覆盖真实契约、篡改字节、连带改哈希、名称/代际/frozen/assets/路径、七项声明逐项 true、缺失/畸形、五个入口 fail-closed；`verify.test.mjs` 增加 scratch 清理回归；三个上下文测试改断言 required。共 106 单测 + smoke。
- **文档/本地化重写**：README、DETAIL、中英文 locale 与操作技能写明 v0.3.0 的真实能力、身份关系与边界。公开仓库按包名 `dsh-zhao-shishen` 发布；安装目录名不参与身份计算。

## 0.2.0

- 识神变为受元神管理的组件包：空补丁，五模块作为元神预设子插件；新增 `zhao_mirror` 与当前预设解析。
- 该版迁入了旧工程模块却没有手工迁移旧操作手册，且 `required:false` 的三个上下文被元神的 `includeRuntimeContext:false` 静默过滤；离线测试只验证注册值和渲染函数，未发现集成失效。
