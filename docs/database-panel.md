# The Database panel

Look at the databases a workspace works with, next to its terminal: tables, rows, structure, and a statement with its result. Agents get the same through `ghostdev db`. Connections only read until you allow writes on one.

## What it needs

| Database | Needs on the server |
|---|---|
| SQLite | Node 22.16 or later (the server's own, or any `node` on the `PATH`), or the `sqlite3` program 3.37 or later |
| PostgreSQL | Nothing: ghostdev speaks its protocol |
| MySQL, MariaDB | The `mysql` or `mariadb` client on the `PATH` |

Only what the server can do is offered; the dialog says what is missing for the rest. ghostdev installs nothing. A server on Node 20 without `sqlite3` offers no SQLite.

## Connections

**Add a connection** in the panel. The connections of a project are shared by all its workspaces; a workspace without a project has its own.

- **SQLite**: a file, relative to the workspace (each workspace then opens its own copy) or a full path in an [allowed folder](SECURITY.md#allowed-folders). Files found in the workspace are suggested. A new database file cannot be created here.
- **PostgreSQL, MySQL, MariaDB**: server, port, database name, user, password, encryption. For PostgreSQL the server may also be the folder of a Unix socket (`/var/run/postgresql`).
- **Encryption**: "when the server offers it" and "always" do not check who the server is; "always, and check the certificate" does. Over an unencrypted connection to another machine ghostdev refuses to send a PostgreSQL password in clear text.
- **Allow writes** is off at first. **Agents may use it** is on at first.

**Test** tries the connection without saving it. The password is kept on the server, outside the project, and never shown again. Changing the server, port, user or encryption asks for it again. Removing a connection, its workspace or its project deletes the password.

## Tables

Choose a table to see its rows, 100 at a time, in the order of its primary key. Press a heading to sort by it, again to turn the order, and again to go back. **Structure** shows columns and indexes. Without a primary key and without a chosen order, the database may repeat or skip rows between pages.

`NULL` is shown in italics, binary values in hexadecimal, and long values cut (their size is in the tooltip).

## Statements

One statement at a time, run with **Run** or `Ctrl`+`Enter`. **Cancel**, or closing the panel, ends it. With writes allowed, a statement takes effect at once: there is no transaction to roll back.

| Limit | Default | Variable |
|---|---|---|
| Time for a statement | 15 s | `GHOSTDEV_DB_TIMEOUT` |
| Rows of a result | 1000 | `GHOSTDEV_DB_MAX_ROWS` |
| Size of a result | 4 MB | `GHOSTDEV_DB_MAX_MB` |
| Rows of an export | 50000 (and 32 MB) | `GHOSTDEV_DB_EXPORT_ROWS` |
| Statements at once, on the whole server | 4 | |

**Export as CSV** runs the statement again, always read only, with whole values. Values are written exactly as they are: one that begins with `=` is a formula to a spreadsheet.

**Send to agent** puts a table's structure, or the first 30 rows of a result, in the input of the workspace's agent, without pressing Enter. Whatever is in those rows goes to the agent's provider.

`GHOSTDEV_DB=off` turns all of this off.

## Agents

```
ghostdev db list
ghostdev db schema shop
ghostdev db schema shop items
ghostdev db query shop "SELECT name, price FROM items ORDER BY price DESC LIMIT 5"
ghostdev db query shop - --json < report.sql
```

An agent sees only the connections with **Agents may use it**, never their password or user. `query` returns up to 100 rows (`--max N`), and only reads. It writes only with `--write` *and* on a connection where you allowed writes.

`list` and `schema` run without asking. `query` follows the session's permission mode, like any other command: in an asking mode Claude Code shows you the statement first.

## What "read only" means

The database enforces it; ghostdev does not guess from the text of a statement. What that leaves open, and how to close it, is in [SECURITY.md](SECURITY.md#databases). For a database that matters, give ghostdev an account that can only `SELECT`.

## Not there

Editing cells, creating databases, foreign keys in the structure, row counts, connection addresses pasted as one URL, SSH tunnels, client certificates, connections that ask for the password every time. Databases of [another machine](machines.md) are not reached through this one.

## What was tested

SQLite for real, with Node 22 and 24; PostgreSQL against a real 17 server started for the tests. **MySQL and MariaDB only against a stand-in client, and the `sqlite3` program only as a stand-in**: neither was at hand. Not run: Windows, a real phone, a real agent.

`scripts/ui-db-check.mjs` uses the panel in a browser on a SQLite file, on a throwaway server. The server tests use `GHOSTDEV_TEST_SQLITE_NODE` and `GHOSTDEV_TEST_PG_BIN` to find a Node with SQLite and the PostgreSQL programs, and skip what they cannot find.
