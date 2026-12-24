[← driftnet](../README.md) · **English** · [繁體中文](zh-TW/cloud.md)

# Running driftnet cloud (operators)

driftnet cloud is the multi-account server: people sign up, and each account gets its own catalogue at
`<handle>.<your-domain>`. Each account is a separate folder with its own SQLite file, so one account's
queries cannot reach another's, and deleting an account deletes a folder.

> **Status.** The code is in `main` and covered by tests, but no public instance has been run from it
> yet. Treat a first deployment as a trial with a few people. Self-hosting for yourself needs none of
> this: see [Putting it online](online.md).

## What it needs

| Need | Why |
|---|---|
| A domain and its wildcard, `example.com` and `*.example.com` | The sign-in page lives on the apex, every catalogue on a subdomain. Nothing else may be served under `*.example.com`: the session cookie is sent to every subdomain. |
| A TLS proxy on the **same machine**, reaching the server over `127.0.0.1` | The server speaks plain HTTP. It believes `X-Forwarded-For` only from a loopback peer, so a proxy on another host (or another container network) makes every visitor look like one address, and the per-address sign-in limits then apply to everyone at once. |
| A wildcard certificate | One certificate per account would run into the certificate authority's weekly limits. Wildcards need a DNS challenge: Caddy with your DNS provider's plugin, or Cloudflare in front with `DRIFTNET_TRUST_PROXY=cloudflare`. |
| A persistent disk | Everything is files under `DRIFTNET_CLOUD_DATA`. A platform that gives the process a fresh disk on each deploy will lose every account. |
| A second place for backups | See [Backups](#backups). |

One process serves everything, so run exactly one instance: two would open the same SQLite files.

## Run it

From source (Node 22.19 or newer, pnpm):

```bash
pnpm install
DRIFTNET_CLOUD_DOMAIN=example.com DRIFTNET_CLOUD_DATA=/var/lib/driftnet-cloud pnpm cloud
```

As a container, built from the repository root:

```bash
docker build -f deploy/cloud/Dockerfile -t driftnet-cloud .
docker run -d --name driftnet-cloud --network host --restart unless-stopped \
  -v driftnet_cloud:/data -v /mnt/backups/driftnet:/backups \
  --env-file /etc/driftnet-cloud.env driftnet-cloud
```

With that command, set `DRIFTNET_CLOUD_BACKUP_DIR=/backups` in the env file, and make the host folder
writable by the container's user (uid 1000). `--network host` (Linux) keeps the proxy on loopback, as the table above requires; the server still
listens on `127.0.0.1:8790` only. To try it on your own computer without a domain:

```bash
DRIFTNET_CLOUD_DOMAIN=localhost:8790 DRIFTNET_CLOUD_SCHEME=http DRIFTNET_CLOUD_DATA=./data/cloud pnpm cloud
```

Sign-in links are printed in the terminal until mail is set up. `/healthz` on the apex answers `ok`.

A Caddy site for it looks like this; the `tls` block depends on your DNS provider, so take that part
from Caddy's documentation rather than from here:

```caddyfile
example.com, *.example.com {
	tls { dns <your-provider> <credentials> }
	reverse_proxy 127.0.0.1:8790
}
```

## Settings

Set these in the server's environment. Keep secrets in the host's secret store or an env file readable
only by the service account, never in the repository.

| Variable | What it does |
|---|---|
| `DRIFTNET_CLOUD_DOMAIN` | **Required.** The domain browsers use (add `:port` for local runs). |
| `DRIFTNET_CLOUD_DATA` | **Required.** Folder for `control.db` (accounts, sessions, plans) and `tenants/<id>/` (each catalogue). The container sets `/data`. |
| `DRIFTNET_CLOUD_MEDIA_SECRET` | Signs picture links. Set a long random value, or the links change at every restart. |
| `RESEND_API_KEY`, `DRIFTNET_CLOUD_MAIL_FROM` | Email sign-in links through Resend. Without both, links are only printed in the log. |
| `DRIFTNET_CLOUD_BACKUP_DIR` | Where snapshots go. Unset means **no backups**. |
| `DRIFTNET_CLOUD_BACKUP_HOURS`, `DRIFTNET_CLOUD_BACKUP_KEEP` | Hours between snapshots (default 24) and how many to keep (default 7). |
| `DRIFTNET_CLOUD_SCHEME` | `https` (default) or `http` for local development. |
| `DRIFTNET_CLOUD_HOST`, `PORT` | Listen address (default `127.0.0.1`) and port (default `8790`). |
| `DRIFTNET_CLOUD_MAX_OPEN` | Catalogues kept open at once (default 50). |
| `DRIFTNET_CLOUD_MEDIA_MB` | Picture cache per account, in MB (default 100). |
| `DRIFTNET_TRUST_PROXY` | `cloudflare` when Cloudflare is in front, so its visitor address is believed. |
| `DRIFTNET_CLOUD_GOOGLE_CLIENT_ID` / `_SECRET` | "Continue with Google". Callback: `https://<domain>/auth/google/callback`. |
| `DRIFTNET_CLOUD_GITHUB_CLIENT_ID` / `_SECRET` | "Continue with GitHub". Callback: `https://<domain>/auth/github/callback`. |
| `DRIFTNET_CLOUD_TELEGRAM_TOKEN` | One shared Telegram bot for every account; people link a chat with `/link`. |
| `DRIFTNET_CLOUD_PADDLE_API_KEY`, `_PRICE_ID`, `_WEBHOOK_SECRET`, `_CLIENT_TOKEN` | Payments through Paddle: all four or none. Webhook: `https://<domain>/billing/paddle/webhook`. `DRIFTNET_CLOUD_PADDLE_SANDBOX=1` uses the sandbox. |
| `DRIFTNET_CLOUD_AI_DAILY`, `DRIFTNET_CLOUD_PRO_AI_DAILY` | Model calls a day for a new account (default 0: no AI without a plan) and for a paid one (default 200). |

The model and its key come from the usual `DRIFTNET_LLM_*` variables (`DRIFTNET_LLM_PROVIDER`, `DRIFTNET_LLM_MODEL`,
`DRIFTNET_LLM_API_KEY`; see [Models](models.md); `AWS_*`, `GOOGLE_*` and `XAI_API_KEY` do not reach the accounts) and are shared by every account that has an allowance. The server refuses to
start with settings that would reach this machine from an account, such as `DRIFTNET_PLUGINS` or
`DRIFTNET_ALLOW_PRIVATE_URLS`.

## Backups

With `DRIFTNET_CLOUD_BACKUP_DIR` set, the server writes a snapshot on a timer:

```text
<backup dir>/2026-12-22T03-00-00Z/control.db
                                 /tenants/<id>/driftnet.db
                                 /tenants/<id>/.env
```

Each database is copied with SQLite's `VACUUM INTO`, so a snapshot is consistent while the server keeps
running. A folder is renamed into place only when it is complete. Older snapshots beyond the kept number
are deleted. Picture caches are not included; they are fetched again when needed. Each run is logged as
`cloud_backup_done` (or `cloud_backup_failed`); an account whose catalogue cannot be read is logged as
`cloud_backup_tenant_failed` and skipped.

**Snapshots on the same disk do not survive losing that disk.** Point `DRIFTNET_CLOUD_BACKUP_DIR` at
other storage, or copy it off the machine on a schedule (restic, rclone, your host's volume snapshots).
A snapshot holds every account's data, and its `control.db` holds the password of every catalogue: keep it as
private as the live data.

To restore: stop the server, then put a snapshot's `control.db` and `tenants/` in place of the ones in
`DRIFTNET_CLOUD_DATA` (remove any `-wal` and `-shm` files next to the databases you replace), and start
it again. Practise this once before you rely on it.

## Before letting people in

- Mail is set up, and a sign-in link arrives.
- A second account cannot open the first one's catalogue.
- A snapshot exists somewhere other than the data disk, and you have restored from one.
- Paddle's webhook reaches the server, if you charge.
- A privacy policy and terms are published, and you know how you will delete an account on request.
