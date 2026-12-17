# ADR 0007 · N-202 Query EditorInput 与 QueryContext

- 状态：Proposed（2026-11-03，`feat/n202-query-editor-context`，Draft PR 待审）
- 日期：2026-11-03。2026-12-16 在本地 SQLite 试用分支更新 N-206 文件保存约定。
- 决策域：一个 SQL 查询标签页的身份、文本归属、执行目标与生命周期
- 上位文档：[`docs/adr/0006-p2-workbench-runtime-bridge.md`](0006-p2-workbench-runtime-bridge.md) §4/§6.1（Profile 身份、连接尝试）、[`docs/nyala-kickoff/docs/05-workbench-integration.md`](../nyala-kickoff/docs/05-workbench-integration.md)（QueryEditor Input 身份）、[`docs/nyala-governance/06-sql-runtime-safety.md`](../nyala-governance/06-sql-runtime-safety.md)（禁止全局 `currentConnection`）

## 背景

N-201 已经把连接做成一棵真实的树，并且每个连接的身份是 `INyalaConnectionHandle`（`profileId` + `sessionId` + `sessionGeneration` + `runtimeGeneration`）。缺的是**工作台里能写 SQL 的地方**：一个原生编辑器标签页，它知道自己属于哪个查询、可以连到哪个连接，并且在运行时重启或连接断开之后不会悄悄换一个目标。

硬约束：

1. 不得从全局「当前连接」推断执行目标。两个标签页绑不同 Profile，切换激活不得改变任何一侧的绑定。
2. 不得另造编辑器 Tab 系统，也不得重写通用 `EditorService`。必须复用 `EditorInput`/`EditorPane`、`IEditorService`、文本模型、DI 与 `Disposable`。
3. 标签页 URI 不得携带路径、连接串、用户名、密码或 Token。
4. 关闭标签页要释放监听器与编辑器资源。

## 决策

### 1. 三个对象，三种身份

| 对象 | 回答的问题 | 身份 | 生命周期 |
|---|---|---|---|
| `NyalaQueryEditorInput` | 「这是哪个查询标签页？」 | `queryId`（uuid） | 标签页存在期间；`dispose` 时释放对共享文档的引用 |
| `NyalaQueryDocument` | 「这个查询的文本与执行目标归谁？」 | `queryId`（每个查询恰好一个） | 第一个 Input 打开时创建；引用计数归零时销毁模型并释放上下文 |
| `NyalaQueryContext` | 「这个查询能对哪个会话执行？」 | 无独立 id；每个 `queryId` 恰好一个 | 与 Document 同生命周期，由 `INyalaQueryContextService` 创建与释放 |
| `NyalaQueryEditorPane` | 「怎么显示与编辑？」 | 每个编辑器组一个实例 | 由工作台按组创建与释放；只观察上下文，不拥有它 |

- `queryId` 是 EditorInput 身份，也是文本模型的 URI 键（`nyala-query://local/<queryId>`）。**同一个 `queryId` 的所有 Input 共享同一个 `NyalaQueryDocument`**（因而共享模型、脏状态与上下文）；不同 `queryId` 的模型与上下文完全独立。
- 共享通过 `NyalaQueryDocument.acquire()/release()` 的引用计数实现：关闭两个标签页之一不会销毁另一个仍在使用的模型；只有最后一个持有者释放时才 `destroyModel` 并 `release(queryId)`。重复释放是空操作，已关闭的文档拒绝再交出模型。
- Session Handle 是运行时身份，只存在于 `NyalaQueryContext.binding` 里。它是绑定时**整体快照**的 `{profileId, profileName, sessionId, sessionGeneration, runtimeGeneration}`，绝不会由新旧字段拼接出来。
- Pane 不持有连接状态：它每次向上下文与 `INyalaConnectionService.runtimeState` 询问。

```text
QueryEditorInput (queryId) --acquire()--> NyalaQueryDocument (one per query)
                                             +-> IModelService model
                                             +-> NyalaQueryContext (one per query)
                                                   +-> binding: { profileId, sessionId, sessionGeneration, runtimeGeneration }
                                                         +-> INyalaConnectionService (N-201) -> bridge -> runtime
```

### 2. URI 只含查询 id

`nyala-query://local/<queryId>`。

- `authority` 固定为 `local`，`path` 只有 uuid，没有 query、没有 fragment。
- 需要「哪个数据库」时**不**从 URI 读取：它来自上下文里的 Profile（标题与状态行走 `displayName` 与 `target.path`）。查询 URI 和布局中不会写入数据库路径或凭据。
- 打开时 `IEditorResolverService` 以 `RegisteredEditorPriority.exclusive` 注册 `nyala-query://local/**`，`createEditorInput` 只从 URI 里取 `queryId`，别的一律不接受。
- 显示名由窗口内的 `NyalaQueryDocumentService` 在创建共享文档时分配。空白查询使用递增编号，生成 SELECT 时通过编辑器的 `label` 传入表名或视图名。名称冲突时跳过已用编号或追加数字后缀，分屏复用同一名称。显示名与 SQL 均不进入 URI 或序列化布局，重载后恢复的空白查询重新编号。

### 3. 绑定指定的连接及其失效条件

- 修改当前标签页的目标时，用 `Nyala: Change Query Connection` 选中 Profile，再调用 `INyalaQueryContextService.bind(context, profileId)`。工具栏和命令面板的空白查询仍从未绑定状态开始。
- 从连接树右键选 `New Query` 或 `Generate SELECT` 时，用户已指定行所属的 Profile。新标签页打开后，核对返回的 Input 与新生成的 queryId，只绑定这个 Input。已有标签页保持原绑定。生成 SELECT 只填充编辑器，对象名按 SQLite 的双引号规则转义，执行仍需用户明确触发。
- `bind` 若目标 Profile 已有会话就采用它，没有就先 `connect`；`await` 之后重新读取该行，用**读到的** handle 整体绑定，避免把 `await` 之前的旧字段带进来。
- 变更是单向的：`NyalaQueryContextService` 订阅 `onDidChangeConnections` 与 `onDidChangeRuntime`，只要出现以下任一情况就 `unbind`，绝不自动改绑：
  - runtime 换代（`generation` 变化）→ `runtime-restarted`；
  - runtime `failed`/`stopped` → `runtime-unavailable`；
  - Profile 断开或行消失 → `connection-closed`；
  - Profile 在标签页背后被重连（同一 Profile、新的 `sessionId`）→ `connection-closed`。这条最重要：新会话不是用户为**这个**标签页选的。
- **切换连接期间没有执行目标。** 已绑定 A 的用户显式选择 B 时，`bind()` 在打开 B 之前就调用 `context.beginSwitch(B)`：清空 binding、状态置为 `switching`。因此：
  - `switching` 期间 `canExecute()` 恒为 `false`，`getExecutionBinding()` 返回 `undefined`，标签页与状态行显示「正在连接 B」，不会继续用 A 执行；
  - B 成功后只绑定 B，状态回到 `idle`；
  - B 失败后**不恢复 A**：状态回到 `idle`、无绑定，理由为 `connection-failed`。用户已经表示要离开 A，把 A 悄悄接回来正是本 ADR 要禁止的隐式改绑；
  - 重新选择**当前已绑定**的同一 Profile 不算切换：不经过 `switching`，失败时保留原绑定（一次失败的刷新不该让用户丢掉可用的连接）；
  - A/B 乱序返回由 per-query intent 决定：只有最新 intent 能提交或结束切换，迟到的回复既不绑定也不改变 `switching`/`idle` 状态；
  - 标签页关闭、runtime 换代或不可用、Session 失效都会结束切换（`release` 直接丢弃 context；runtime 事件把 `switching` 收束为 `unbound` 并保留原因），所以不会停留在「永远正在连接」。
- Pane 的执行判定是 `context.canExecute(runtimeState)`，它同时要求「状态为 `idle`」「有 binding」「runtime ready 且代际相同」。因此即使行状态尚未传到，runtime 先换代的那一刻标签页就已经拒绝执行。
- 没有绑定的标签页**照常编辑**（文本、光标、选区、撤销都是普通 Monaco 行为），只是没有执行目标。`getExecutionBinding()` 返回 `undefined`。
- 标题与状态行都从共享 Document 的绑定事件派生：`NyalaQueryDocument` 把 context 的 `onDidChangeBinding` 转成自己的 `onDidChangeBinding`，每个 Input 据此触发 `onDidChangeLabel`，Pane 据此刷新状态行。因此同一 `queryId` 的两个标签页在连接、重绑、切换或断开时都会刷新，而不是只有当前激活的那个。

### 4. 复用，而不是重写

| 需求 | 采用的既有机制 |
|---|---|
| 标签页/分组/恢复 | `EditorInput` + `IEditorService.openEditor` |
| 编辑器控件 | `AbstractTextCodeEditor`（`CodeEditorWidget`），与 `TextFileEditor`/`SearchEditor` 同层 |
| 注册 | `IEditorPaneRegistry.registerEditorPane` + `IEditorResolverService.registerEditor` + `IEditorFactoryRegistry.registerEditorSerializer` |
| 文本模型 | `IModelService.createModel` / `getModel` / `destroyModel`，language 为内置 `sql` |
| 共享所有权 | `NyalaQueryDocument` + 引用计数（Code OSS 常见的一次性资源模式），不另造模型服务 |
| 布局与主题 | Workbench 常规 CSS + `--vscode-*` 变量，未新增自定义颜色或全局选择器 |
| 释放 | 全部走 `this._register` / `DisposableStore`；Document 的 `dispose` 顺序为监听器 → 模型销毁 → 上下文释放 → 通知服务摘除注册表项 |

未保存文件的查询只序列化 `{ queryId }`，按 `[A-Za-z0-9_-]+` 校验。已保存的标签按 §6 记录本地 SQL 文件 URI。布局不写入 SQL 正文、数据库绑定、凭据或会话。

### 5. 生命周期

- `NyalaQueryEditorInput.dispose()`：清内容监听 → 释放 `NyalaQueryDocument` 的引用。它是最后一个持有者时，Document 才销毁模型并 `release(queryId)`；否则另一个标签页继续使用同一模型。
- `NyalaQueryDocumentService` 只持有注册表项，不额外 `acquire()`，因此 `get()` 不会让一个没人打开的查询永远存活；Document 自毁后服务同步摘除该 id 的条目，之后重新打开得到空模型与新上下文。服务 `dispose()` 仍会清理窗口关闭时残留的文档。
- 服务为每个存活 Document 保留一个 `onDidDispose` 订阅，存在 `DisposableMap` 里，Document 销毁时**连同订阅一起移除**：订阅数因此等于存活文档数，不会随「曾经打开过多少个查询」增长。移除时还要核对这仍是该 id 当前的订阅，避免把重新打开后新文档的订阅清掉。
- `NyalaQueryContextService` 是上下文的**所有者**：`dispose()` 释放所有仍存活的上下文（即便某个标签页从未关闭），因此窗口关闭不会留下悬空 Emitter。
- `NyalaQueryEditorPane` 在 `setInput` 切换、`clearInput`、`dispose` 三处都解除上一个上下文的 `onDidChangeBinding` 监听；`clearInput` 还把控件模型置空。Pane 不创建、不释放上下文。
- 二次 `restoreProfiles`、重复 `bind`、对已释放上下文 `bind`、重复释放文档都被拒绝或幂等（见测试）。

### 6. N-206 手动保存和重开本地 SQL

- `NyalaQueryDocument` 共享文件 URI、编码、文件版本和已保存的文本快照。执行仍只使用查询上下文里的显式绑定。文件 URI 不替换查询 URI。
- 新查询具有 `Untitled` 能力。首次保存和另存为通过 `IFileDialogService.showSaveDialog` 选择本地 `.sql` 文件，由文件选择框确认覆盖。表名只用于建议文件名，不能改变目录。后续保存写回原文件。
- `NyalaQueryDocumentService` 对窗口内的打开和写入排队，避免两个查询认领同一路径。已有查询占用目标或普通文本编辑器有未保存修改时拒绝另一个查询写入。写回原文件时向 `ITextFileService.write` 传递上次读取或写入获得的 `mtime` 和 `etag`。
- 写入前捕获正文和 Monaco 的 `getAlternativeVersionId()`。写入成功后才更新文件、标签和已保存版本。写入期间继续键入会保留修改标记，撤销回已保存版本会消除标记。`revert()` 还原最后成功读取或写入的文本。
- 取消选址、拒绝覆盖或写入失败保留原文件关联、修改、查询身份和连接。关闭标签、重载或退出时，工作台提供保存、放弃和取消选项。退出按共享文档去重，取消或保存失败会中止退出。
- `*.sql` 的本地文件默认通过查询编辑器打开，仍可用 Open With 选择普通编辑器。窗口内再次打开同一文件复用现有文档。最后一个引用释放后再打开会读盘并创建全新未绑定的查询，不连接数据库，也不执行。
- 2026-12-17 起，已保存标签按原生分组和顺序在本机布局中记录 `{ file }`，值为本地 SQL 文件 URI。显式关闭的标签留在布局之外。首次升级若旧版没有记录路径，需要用 ⌘O 打开一次。
- 反序列化只接受本地 `.sql` 文件，不使用网络主机、查询参数、片段或任意协议。以新查询身份预留路径，分屏与重复打开共享文档。首次激活时通过 `ITextFileService` 读盘，恢复编码、版本和干净状态。未成功读取前拒绝保存，避免用空内容覆盖原文件。反序列化本身不会连接或执行。工作区恢复见 §8。

#### macOS 最后一个窗口

原生窗口身份决定工作台能否取得布局。关闭最后一个窗口而应用仍在运行时，点击 Dock 图标曾强制创建新工作区。仅靠编辑器反序列化无法恢复另一个工作区的布局。因此[主进程补丁](../../nyala/patch-ledger.md)在 Dock 激活且没有现存窗口时使用最后关闭的本地窗口状态，沿用 `window.restoreWindows`。无文件夹窗口复用原有备份 ID。有工作区时按上游规则重新解析文件夹或工作区。没有适用状态时打开空白窗口。显式新建、从 Finder 打开文件和正常冷启动仍走各自原有路径。

### 7. N-206 可选本地草稿

- `nyala.query.restoreDrafts` 默认关闭。采用机器级设置，不随项目配置或设置同步启用。启用后按工作区保存未关联文件的查询，SQL 以明文保存在本机。详见[存储规则](../nyala-kickoff/docs/14-storage.md)。
- `NyalaQueryDocumentService` 管理草稿生命周期，分屏沿用同一文档。布局还原后按查询 ID 填充未修改、未绑定的空文档。异常退出时布局可能还没记下该标签，这时通过原生编辑器服务补开。恢复的正文标为未保存。绑定在恢复草稿后处理，不自动执行。
- 正常退出或重载前等待写入完成。只有当前版本已安全落盘的草稿可以跳过退出保存提示。清空后、写入失败或正在编辑已有文件时仍需确认。单独关闭修改过的标签始终确认，放弃后删除该草稿。
- 没有打开文件夹时，工作台依靠备份判断异常退出后要恢复哪些窗口。在原生备份服务中为有草稿的空窗口保留无正文的 `nyala-drafts:/window` 标记，避免丢失工作区 ID。最后一份草稿移除时删除标记。

### 8. 工作区自动重连与标签绑定（2026-12-17）

- 工作台保存状态时，`NyalaWorkspaceConnections` 保存已连接的 Profile ID 和仍打开的标签所选 Profile ID，范围见[本机工作区存储](../nyala-kickoff/docs/14-storage.md)。用户断开后，不再记录该库。没有标签的活动库也会重连。
- 重新启动、重载窗口或重开同一工作区时，先确定布局中已有的查询，填充可选草稿。运行时就绪后，每个仍存在的活动 Profile 只调用一次原有的 `connect`，沿用 Rust 只读连接流程。在启动过程中用户操作过的连接行优先。
- 每次连接成功后，`bind(context, profileId, 'restore')` 只给未被用户操作的原始上下文绑定当前有效的新会话。已保存的文件按本地文件 URI 匹配，未保存的查询按查询 URI 匹配，分屏共享。关闭后新开的标签、仅从草稿捞回的正文和未绑定的标签不推断目标。
- 文件丢失或连接失败时，对应 SQL 标签保留并显示未绑定，其他库独立恢复。启动恢复只尝试一次。运行期间断开、换代和手动换库仍遵循 §3。恢复不重放 SQL、事务或结果。

## 未采纳的替代方案

1. **一个全局 `currentConnection` 或 `activeConnection` 服务**：两 Tab 串库，直接违反 `06-sql-runtime-safety.md` 第 1 条（拒）。
2. **把 `profileId`/`sessionId` 编码进 URI**（例如 `nyala-query://local/<profile>?db=...`）：路径与会话进入窗口标题与序列化布局，且让「同一查询换连接」变成换 URI，从而丢掉模型与撤销历史（拒）。
3. **让 Pane 自己 `connect`**：编辑器控件会因此持有连接生命周期，关闭标签页的时机与断开时机纠缠在一起（拒）。
4. **断开后自动重连/自动改绑**：用户会对着一个不是自己选的连接执行 SQL，而且旧标签页的事务语义不可控（拒）。
5. **自定义 `EditorInput` 序列化整个上下文**：跨 reload 的会话本就失效（ADR 0006 §4），序列化它只会制造「看起来已连接」的假象（拒）。

## 后果与限制

- 正面：两个标签页的执行目标在类型上就是两个对象；URI 无敏感信息；runtime 换代与连接断开都会让标签页显式变为未绑定；编辑器是原生标签页，Split、分组、恢复、关闭确认都走工作台既有行为。
- 从工具栏新建的查询和手动重新打开的已关闭文件需通过 `Change Query Connection` 选库。同一标签保存或另存后保留原来的绑定。
- 已经关联文件的编辑需显式保存。无文件的查询可以按 §7 启用草稿恢复。

## 验证

- 2026-12-16 的[测试矩阵](../nyala-kickoff/docs/15-testing-performance.md)记录了 N-206 的 Chromium 和 macOS Electron 验证。覆盖取消、失败重试、保存中继续编辑、分屏、关闭确认、重开和手动选库执行。

### N-202 初版验证记录

- 两个标签页绑不同 Profile，各自 session 独立；重新绑定 A 不影响 B。
- 同一 Profile 上两个查询是不同对象，释放其一不影响另一。
- runtime 换代、runtime 失败、Profile 断开、Profile 被重连四种情况都会解除绑定，理由可读，且不会自动改绑。
- 切换连接：A→B 在 B 打开前就失去执行目标（`switching`、`canExecute()` 为 false）；B 成功后只绑定 B；B 失败后不恢复 A（`connection-failed`）；重复选择同一 Profile 不经过 `switching` 且失败保留绑定；两次切换乱序返回只留最后一次；切换期间关闭标签页、runtime 换代、断开旧 Profile 都不会复活旧绑定，也不影响另一个标签页。全部用 `DeferredPromise` 控制 connect 的完成时机，不依赖 timeout。
- 同一 `queryId` 的两个 Input 在绑定、切换、断开时都各自触发 `onDidChangeLabel`；切换期间两者的 `getExecutionBinding()` 均为 `undefined`，描述为「正在连接 B」，切换结束后同时变为 B。
- 反复打开并关闭 10 个查询后，服务的 Document 订阅数等于存活文档数（2），全部释放后为 0；同 id 重新打开只保留新订阅。
- 未绑定标签页不会采用别的 Profile 的连接；`getExecutionBinding()` 为 `undefined`。
- URI 断言逐字段（scheme/authority/path/query/fragment）且断言不含路径与会话；无文件查询的序列化内容断言只含 `queryId`，不含正文、`alice`、`s_a`、`private.sqlite`。
- 同一 `queryId` 的两个真实 Input 共享一个 Document、模型与上下文；关闭其一后另一个仍可编辑；两个 `queryId` 不共享；最后一个持有者释放后模型销毁、上下文释放、注册表清空；重复释放是空操作；已关闭文档拒绝交出模型。
- 两个真实 Pane 分别显示同一 `queryId` 的两个 Input：文本与绑定一致，关闭一个标签页后另一个仍可编辑。
- 每个 `queryId` 一个模型，语言为 `sql`；脏状态随 `markSaved` 变化；`revert()` 恢复打开时文本。
- 初版的 `Scratchpad` 保存限制已在 N-206 中解除，现行约定见第 6 节。
- Pane 切换输入后不再响应旧标签页的绑定变化。
- 命令注册、标题菜单条目（仅 `resourceScheme === nyala-query` 时出现）与 `Nyala: New Query` 走 `IEditorService.openEditor` 均有断言。

**NOT RUN**：桌面原生 E2E（连接→输入→执行→结果→重启）属 N-207；未在 macOS/Linux 上运行。本机尝试了最小原生 Electron smoke：Electron 43.7.7 能从本地缓存装入 `.build/electron`，但应用在创建窗口前因缺少 `@vscode/policy-watcher` 原生绑定而退出（`NativePolicyService._updatePolicyDefinitions` 的未处理拒绝使主进程 exit 1）；离线重建该模块需要本机未安装的 Spectre 缓解库（MSB8040），没有通过禁用该缓解来绕过。因此原生 smoke 记为 NOT RUN，而不是通过。
