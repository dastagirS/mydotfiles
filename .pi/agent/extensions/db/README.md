# Pi database tool

Codemode-only `db` tool for PostgreSQL, MySQL/MariaDB, SQLite, and Redis. Requires Node.js with `node:sqlite` support.

## Install

```sh
cd ~/.pi/agent/extensions/db
npm install
```

Add the extension to `~/.pi/agent/settings.json`:

```json
{
  "extensions": ["./extensions/db"]
}
```

## Configuration

Global config: `~/.pi/agent/db/config.json`, mode `0600`.
Project config: `<cwd>/.pi/db/config.json`, only loaded for trusted projects, no inline secrets.

```json
{
  "sshProfiles": {
    "bastion": {
      "host": "bastion.example.com",
      "port": 22,
      "username": "deploy",
      "auth": {
        "type": "privateKey",
        "privateKeyPath": "/home/me/.ssh/id_ed25519",
        "passphrase": "${SSH_KEY_PASSPHRASE}"
      },
      "hostKey": "SHA256:8fzuB9msGeoeEnYQp1sxKhFMfYuLXEWVV83EKo9ZXso",
      "connectTimeoutMs": 15000,
      "keepaliveIntervalMs": 30000
    }
  },
  "profiles": {
    "prod": {
      "url": "postgresql://app_user:${PROD_DB_PASSWORD}@db.internal:5432/app?ssl=true",
      "readOnly": true,
      "sshProfile": "bastion",
      "idleTimeoutMinutes": 5,
      "tls": {
        "caFile": "/etc/ssl/private-ca.pem",
        "certFile": "/etc/ssl/client.crt",
        "keyFile": "/etc/ssl/client.key",
        "serverName": "db.internal"
      }
    },
    "bastion-db": {
      "url": "postgresql://app_user:${PROD_DB_PASSWORD}@127.0.0.1:5432/app",
      "readOnly": true,
      "sshProfile": "bastion",
      "idleTimeoutMinutes": 5
    },
    "local": {
      "url": "sqlite:///home/me/app/data.sqlite",
      "readOnly": false,
      "idleTimeoutMinutes": 2
    }
  }
}
```

- `url` is required. Supported schemes: `postgresql://`, `postgres://`, `mysql://`, `mariadb://`, `redis://`, `rediss://`, and `sqlite:///`. A `jdbc:` prefix is accepted.
- URL usernames, passwords, and database names are percent-decoded by the extension.
- The only query parameter is `ssl=true|false`. `rediss://` implies TLS. Unknown parameters are rejected.
- `${ENV_VAR}` resolves environment values; `passwordFile`, `passphraseFile`, and `privateKeyPath` read mode-0600 files.
- A URL password and `passwordFile` cannot both be set. Project config may use `${ENV_VAR}` or `passwordFile`; inline project passwords are rejected.
- `tls` is optional. Without it, plaintext is allowed only for loopback hosts or profiles with an `sshProfile`. Direct non-loopback TCP still requires TLS.
- `tls: {}` uses system CAs. `ssl=true` without a `tls` object is equivalent to `tls: {}`.
- SQLite URLs must contain an absolute path and cannot include host, port, credentials, TLS, SSH, or query parameters.
- `readOnly` defaults to `true`.
- `idleTimeoutMinutes` must be 2–5; default is 5.
- SSH uses one bastion. Host keys are pinned in `~/.pi/agent/db/known_hosts.json`; the first unknown key requires an approval prompt. Mismatches fail closed.
- Unknown config keys fail validation. Local profiles may reference global SSH profiles.

## Tool

The tool is exposed only to `codemode`:

```js
const page = await tools.db({
  action: "query",
  profile: "prod",
  sql: "select id, email from users order by id",
  page: 1,
});
```

### Actions

`query` runs one read statement and returns a fixed 200-row page. SQL scripts with more than one statement are rejected. Redis accepts one read command. `SELECT`, `WITH`, and `VALUES` are paginated in SQL. Other read statements (`SHOW`, `EXPLAIN` without `ANALYZE`, `DESCRIBE`, read-only `PRAGMA`) are paged in memory and capped at 10,000 source rows. `EXPLAIN ANALYZE` is treated as a write.

`execute` runs a SQL script. Any write requires a Pi modal showing the complete script with syntax highlighting. The modal defaults to Deny and times out after 5 minutes with a timeout error, not a deny or allow. Read-only profiles reject writes before the modal. Scripts classified as read-only run inside a database-enforced read-only transaction (SQLite uses `PRAGMA query_only`). Redis commands use an explicit read allowlist; denied, stateful, and scripting commands never run.

`export` runs one read statement and writes a fixed 1,000-row page. `format` is `csv` or `json`. `path` defaults to `pi-db-<profile>-page-<n>.<format>` in the current directory. Any absolute path is accepted; files are created mode `0600`, existing files are not replaced unless `overwrite: true`, and final symlinks are refused.

`inspect` lists `schemas`, `tables`, `columns`, `indexes`, or Redis `keys`. Results are capped at 200 objects. Redis keys use `SCAN` with `pattern` and `cursor`.

There is no `limit` or `offset` parameter. Page size is fixed by the action.

## Commands

```
/db list
/db status
/db disconnect <profile>
```

## Verification

```sh
npm run typecheck
node --test test/*.test.ts
PI_DB_INTEGRATION=1 node --test test/integration.test.ts
PI_DB_SECURITY=1 node --test test/security.integration.test.ts
PI_DB_TLS_SSH=1 node --test test/tls-ssh.integration.test.ts
```

`npm run typecheck` and the tests need the running Pi packages resolvable as `node_modules/@earendil-works/*` (Pi, `pi-tui`, and their dependencies). Link them from the active Pi installation before running either; `npm install` alone installs only the database drivers. Integration tests start disposable Docker containers. TLS/SSH tests require `openssl`, `ssh-keygen`, and Docker.
