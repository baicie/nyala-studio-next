# 14 · 本地配置、会话恢复、持久化与迁移

## 存储职责分离

| 内容 | 位置/机制 | 安全语义 |
|---|---|---|
| 窗口布局、Workbench UI | 原生 IStorageService | 保持 VS Code 默认行为 |
| 连接树位置 | `IStorageService` 的 WORKSPACE / MACHINE | 仅本机当前工作区，按节点记忆，独立于 SQL 草稿设置 |
| Nyala ConnectionProfile | `IStorageService` 的 PROFILE / MACHINE | 只含端点和标签，凭据单独保存 |
| Password/Token/Private Key | OS Keychain / Credential Manager 等 | 不保存在普通 SQLite/JSON |
| SQL Draft | 带版本的本地草稿存储 | 可含敏感查询，应允许关闭保存/清空 |
| Query History | IStorageService 的 WORKSPACE / MACHINE | 默认关闭，支持执行信息或脱敏结构，不保存结果行 |
| Result Cache | 内存 LRU/临时加密文件（未来） | TTL/Size/明确删除 |
| 实验/执行计划报告 | 用户指定的工作区文件 | 明确导出，隐私提示 |

## Profile 结构

`profileId`, `displayName`, `driver`, `target`, `defaultDatabase`, `sslOptions`, `connectTimeoutMs`, `environmentTag`, `secretRef`, `createdAt`, `updatedAt`；任何原生完整 DSN 包含密码的情况需拆分并脱敏。

当前 `nyala.connections.profiles` 兼容已有 SQLite 平铺记录。PostgreSQL 配置保存主机、端口、库、用户、TLS 模式和只读标记，用户名与地址在本机可见。密码由 `ISecretStorageService` 管理，按配置 ID 关联，取出时核对绑定的端点、用户和 TLS 模式。配置被修改或凭据缺失时，需要重新添加连接输入密码。不会尝试其他目标或降级 TLS。

## 连接树位置

`nyala.connections.tree.v1` 保存展开节点 ID、选中节点 ID、视口顶部节点 ID 和行内像素偏移。ID 可能包含可还原的对象名和列名，按普通布局数据保存在本机。此键不存数据库路径、凭据、会话、SQL 文本、结果或目录快照。损坏的记录可忽略。展开项与重连名单分开记录，详见 [ADR 0006](../../adr/0006-p2-workbench-runtime-bridge.md)。

## 工作区连接及标签绑定

`nyala.connections.restore.v1` 使用 `IStorageService` 的 WORKSPACE / MACHINE 范围。记录已连接的 Profile ID 和打开的查询到 Profile ID 的映射。已保存标签使用本地 SQL 文件 URI，文件路径在本机可见。未关联文件的标签使用查询 URI。此键不保存数据库路径、会话句柄、凭据、SQL 正文和结果。没有活动连接时清除此键。

重开同一工作区时只匹配现有连接配置，使用新会话。旧版没有此记录时首次需手动选库。不会尝试根据文件名、SQL 或最近使用的库推断绑定。

## SQL 文件标签恢复

本机工作区的编辑器布局按标签记录已保存的本地 `.sql` 文件 URI，路径可见。恢复时读盘，手动关闭的标签不保留。无文件的查询只记录查询 ID。布局不包含 SQL 正文、连接、口令或结果。详见 [ADR 0007](../../adr/0007-n202-query-editor-context.md)。

## Draft 恢复

- 机器级设置 `nyala.query.restoreDrafts` 默认关闭。主动开启后，未关联文件的非空查询保存在本机 `User/workspaceStorage/<workspaceId>/nyala-query-drafts/<queryId>.json`。每个文档一份，分屏共享。正文为明文，SQL 中的敏感字面量也会保留。
- 文件仅含 `schemaVersion: 1`、`queryId`、`documentVersion` 和 `text`。停止输入 750 毫秒后写入，本机磁盘使用原子替换。退出前等候待写内容。异常退出只能恢复最后一次写入成功的版本。
- 恢复时校验文件名、查询 ID、格式及版本，跳过符号链接，遇到损坏或未知版本时提示并保留原文件。草稿文件只恢复正文，不记录绑定、结果或事务。工作区另外恢复之前打开的标签绑定，不会自动执行。空窗口的原生备份只含[窗口标记](../../adr/0007-n202-query-editor-context.md)。
- 保存为文件、清空正文或关闭最后一个引用后删除对应草稿。命令 `Nyala: Clear Local SQL Drafts` 取消定时写入，等正在写入的操作结束后清除当前工作区目录。再次编辑才会生成新草稿。关闭设置清除打开的工作区草稿，其他工作区可单独清空。
- 已关联 `.sql` 文件的修改仍由显式保存流程处理。历史状态与草稿恢复相互独立。

## History

[ADR 0015](../../adr/0015-query-history.md) 对应本机工作区键 `nyala.query.history.v1`。机器设置 `nyala.query.historyMode` 默认 `off`。启用 `metadata` 后保存执行时间、耗时、连接配置 ID、驱动、执行方式、状态和收藏标记。选择 `redacted` 可附加脱敏的 SQL 结构及指纹，普通未加引号的对象名可见。连接显示名根据现有配置解析。结果、错误内容、密码、会话和事务 ID 均不写入历史。

版本 1 校验结构、类型、时间和指纹。按 30 天、500 条和 1 MiB 总预算清理，收藏不例外。重载时未完成的记录标为 Interrupted，结果未知保留 Unknown。删除、清空或关闭后的迟到回执不能重建条目。降级到仅执行信息时清除 SQL 结构和指纹。工作区存储只做逻辑删除，未打开的工作区在下次加载时按当时设置处理。

## 迁移

所有业务表含 `schemaVersion`；启动迁移必须幂等、可验证、失败回滚/备份。不能因 Profile 迁移失败删除所有 SQL 草稿。每个 Release 发布前测试从至少上一稳定版本迁移。

## 单机与多窗口

- 同一个 Profile 可被多个 Workbench 窗口使用，但 Runtime 的 Session 不共享无限制全局权限。
- 如果单个 Runtime 服务于多个窗口，则每个 RPC request 要有 Window/Client ownership；否则每窗口独立 Runtime 更简单，后续根据资源成本选择。
- 数据存储并发采用 OS File Lock 或 DB Transaction，避免两个窗口同时写配置造成损坏。

## 隐私导出/清理

提供设置中的 `Clear History`、`Clear Caches`、`Forget Credential`、`Export Diagnostics (redacted)`，并明确说明“清除连接”与“清除系统钥匙串条目”是否一起执行。
