# ADR 0012 · MySQL 8.4 只读预览

2026-12-26 · P4.1 / N-401 · 本机预览。沿用 [Rust 运行时桥接](0006-p2-workbench-runtime-bridge.md)、[执行归属](0008-n203-query-execution.md)和[网络连接配置](0010-postgresql-readonly.md)。

## 范围

支持 MySQL 8.4 的 TCP 连接、权限范围内的数据库和关系浏览、生成查询以及单条只读查询。单独协商 mysql。后续的 MySQL 元数据补全、静态计划与完整导出见 [ADR 0013](0013-mysql-query-tools.md)。暂不启用多句脚本、手动事务、写操作、SSH 隧道、自动重连和自动重放。MariaDB 与其他 MySQL 版本需要分别实测。

## 身份与权限

内置扩展 `nyala.mysql` 声明连接器的可用性，既无激活脚本也无数据库依赖。命令面板和连接树同时检查扩展状态与 [RPC 1.3 及以上](../../nyala/rpc/README.md) 能力。禁用连接器不能影响另两个驱动。现有 SQLite 和 PostgreSQL 配置不需迁移。

工作台仅保存结构化的驱动、主机、端口、库名、用户和 TLS 选项。密码通过掩码输入及 Secret Storage 传递，每次使用前校验配置身份。端点相同但驱动不同的配置不共用凭据。新建查询时保留连接归属，切换连接或运行时重启后先前的句柄不能用于新请求。

仅 Rust 端的 SQLx MySQL 驱动接触数据库。默认 verify-full，使用系统信任链校验证书和主机名。禁用 TLS 仅限显式选择 127.0.0.1 或 ::1 的本机测试。失败不降级。不接受任意连接串、客户端选项文件或上传本地文件的参数。不要授予应用账号 FILE 或管理员权限。建议只授予目标表与视图的 SELECT，审核可调用的函数和视图定义。

## 会话和结果

一个工作台连接占用两条同账号 MySQL 连接，分别用于数据和取消。握手时检查实例标识和会话标识，数据连接设置 utf8mb4、UTC、固定 SQL 模式和只读默认值。用户输入先经 MySQL 词法与语法检查，再在独立只读事务中通过二进制预处理协议执行，完成后回滚。拒绝多句、锁定读取、写入、INTO、会话变量、执行型注释、优化器提示和未允许的函数。

服务器允许部分[注释内的 SQL](https://dev.mysql.com/doc/refman/8.4/en/comments.html)执行，且[只读事务](https://dev.mysql.com/doc/refman/8.4/en/commit.html)对临时表仍有例外，因此需要同时限制账号权限、语句形态和事务模式。

取消或超时时由运行时核验原实例、连接 ID 和执行标记后发送 [KILL QUERY](https://dev.mysql.com/doc/refman/8.4/en/kill.html)。无法确认目标或回滚状态时放弃原会话，返回未知状态，等待显式重连。SQL 文本、临时凭据和服务端原始错误不能写入日志。

结果使用现有带类型的单元格及有界分页协议。整数和定点数以精确文本传递，超过有符号 64 位范围的 UNSIGNED BIGINT 使用十进制文本。TIMESTAMP 按 UTC 显示，DATETIME 保留无时区的日历时间。二进制使用 Base64，NULL 独立编码。最多 10,000 行、16 MiB，单个二进制值最多 1 MiB。超限明确失败。翻页不重新提交查询。

## 目录

MySQL 的 database 对应现有元数据接口的 schema 层。默认数据库优先，排除系统库。按 INFORMATION_SCHEMA 返回的可见范围浏览表、视图、索引与字段，实际查询权限由服务器独立判断。索引按表名和索引名区分。生成 SELECT 时分别引用库和关系，并对内部反引号转义。生成文本后需用户明确执行。

## 验收与回退

见[驱动能力表](../nyala-kickoff/docs/09-drivers-metadata.md#mysql)和[测试矩阵](../nyala-kickoff/docs/15-testing-performance.md#mysql-只读预览验收)。用户可在扩展视图禁用 MySQL 连接器。未协商 mysql 的运行时不接收 MySQL 凭据。打包安装时保留上一版本直至基础回归通过。
