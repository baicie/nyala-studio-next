# MySQL for Nyala Studio

Use **Nyala: Add MySQL Connection** or the Connections context menu. Supply the host, TCP port (normally 3306), database, username and password of a read-only MySQL account.

Keep **verify-full** for certificate and hostname verification. Local test servers on 127.0.0.1 or ::1 can use **disable** explicitly. Credentials use the workbench Secret Storage service. This built-in extension declares availability only. Database access belongs to the Rust runtime.

Expand a database to inspect tables, views, indexes and columns. Right-click a table or view and choose **Generate SELECT**. Confirm the target before pressing Ctrl+Enter or Cmd+Enter. The preview runs a single read-only statement at a time. It does not enable scripts, writes, execution plans or full result export for MySQL.
