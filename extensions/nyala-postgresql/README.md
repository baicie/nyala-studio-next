# PostgreSQL for Nyala Studio

Run **Nyala: Add PostgreSQL Connection** or right-click in Connections. Enter a host, port, database, user and password for a read-only role.

Use **verify-full** for a server with a trusted TLS certificate matching its hostname. For local tests only, **disable** is available on 127.0.0.1 and ::1.

Expand a schema to browse its tables, views and indexes. Right-click a table or view and choose **Generate SELECT**. Check the connection name before running one statement with Ctrl+Enter or Cmd+Enter.

The built-in extension controls availability. Nyala Studio manages credentials through Secret Storage and uses its Rust runtime for database access.
