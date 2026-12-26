# PostgreSQL for Nyala Studio

Run **Nyala: Add PostgreSQL Connection** or right-click in Connections. Enter a host, port, database, user and password for a read-only role.

Use **verify-full** for a server with a trusted TLS certificate matching its hostname. For local tests only, **disable** is available on 127.0.0.1 and ::1.

Expand a schema to browse its tables, views and indexes. Right-click a table or view and choose **Generate SELECT**. Check the connection name before running one statement with Ctrl+Enter or Cmd+Enter.

The built-in extension controls availability. Nyala Studio manages credentials through Secret Storage and uses its Rust runtime for database access.

Type a schema or table alias followed by a dot to see names from the current query connection. Use **Nyala: Explain Query** to inspect the estimated plan for the selection or current statement. This command does not enable ANALYZE.

Use **Export CSV** or **Export JSON** in SQL Results to save the complete retained PostgreSQL result to a new local file. The preview accepts up to 10,000 rows and 16 MiB per result. Handles expire after five minutes. CSV protects formula-like text with a leading apostrophe. JSON preserves column order and tagged values, including exact numeric text.
