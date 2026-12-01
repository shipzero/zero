# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com), and this project adheres to [Calendar Versioning](https://calver.org) (`vYYYY.M.D`).

## [Unreleased]

## [v2026.12.1]

### Security

- **Remote crash without authentication** — a request with a malformed percent-encoding in a webhook URL (`POST /webhooks/%`) threw inside the request handler and ended the zero process, taking the proxy and every app's routing down with it. Malformed URLs are answered with `400`, request and upgrade handlers no longer let an exception escape, and errors after startup are logged instead of ending the process
- **Forwarding headers on upgrade requests** — a request with an `Upgrade` header was tunnelled to the app as raw bytes, with the client's own `X-Real-IP` / `X-Forwarded-For` / `X-Forwarded-Proto` left intact, and further requests on that connection reached the app without passing the proxy at all. Upgrade requests now carry the same proxy-set headers as every other request, and the tunnel only opens after the app answered `101 Switching Protocols`. WebSockets on `--host-port` apps are routed to their app instead of by `Host` header
- **Secrets readable by local users** — `state.json` (env vars, registry passwords, webhook secrets), TLS private keys, compose `.env` files and the generated Docker `config.json` were written world-readable. They are now owner-only (`0600`, certificate directory `0700`); existing files are tightened on startup. The CLI's `.zero/config.json` is written `0600` as well
- **Names are validated** — app names, preview labels, webhook tags and domains must be plain identifiers / hostnames. They are used as directory names (removed recursively on `zero remove`), certificate file names and container names, and previously accepted values such as `../..`. Names like `__proto__` or `constructor` no longer resolve to an app
- **Webhook endpoint** — the signature header is checked before the body is read, bodies are limited to 1 MB (API bodies to 10 MB) instead of `MAX_BODY_SIZE`, and internal error messages are no longer returned to unauthenticated callers
- **Rate limiting of failed logins** counted every caller as `127.0.0.1` because the API sits behind zero's own proxy, so anyone could exhaust the shared limit; it now counts per client address
- **Auth fails closed** — a server started with `TOKEN` but without `JWT_SECRET` (only possible outside production mode) accepted tokens signed with an empty secret
- **CLI: `zero login` no longer downgrades to HTTP** when the server has HTTPS configured but the HTTPS connection fails; it warns when a server is only reachable over plain HTTP
- **CLI: SSH target is validated** — the `ssh` value stored in `.zero/config.json` is passed to `ssh` on every token refresh; a config file from an untrusted repository could inject ssh options (`-oProxyCommand=…`) and run commands locally
- **CLI install / upgrade** no longer stage the binary at the fixed path `/tmp/zero`
- **MCP** — `create_app` only accepts named volumes (no host paths), `get_app` no longer returns the webhook secret, and log output is marked as untrusted data
- **Release workflow** — GitHub Actions are pinned to commit SHAs

## [v2026.10.15.1]

Replaces v2026.10.15, which was published without a server image (its tag cannot be reused: releases are immutable).

### Added

- **Wildcard domains** — `zero domain add myapp '*.myapp.com'` routes every host one label below the wildcard to the app (an exact domain still wins). Each host gets its own Let's Encrypt certificate on its first TLS handshake (on-demand TLS over HTTP-01) and renews like any other certificate
  - On-demand issuance is guarded: optional approval endpoint `ON_DEMAND_TLS_ASK` (`GET <url>?domain=<host>`, 2xx = issue, 4xx = deny, anything else = retry in a minute), at most `ON_DEMAND_TLS_PER_HOUR` (default 20) new certificates per hour, and no retry within an hour for a host that failed or was denied
  - Exact domains always win and renew without the approval check, even below a wildcard; `preview-*` hosts are never covered by a wildcard
  - A wildcard cannot be an app's primary domain, not on deploy and not by removing the primary domain, and malformed wildcards (`*.com`, `a.*.myapp.com`) are rejected

### Fixed

- **Docker image build** — the image is built from `package-lock.json` with `npm ci`. `npm install` without a lockfile started to crash (`Cannot read properties of null (reading 'edgesOut')`), so v2026.10.15 shipped CLI binaries but no `ghcr.io/shipzero/zero` image and `zero upgrade --server` failed
- **Releases without an image** — a GitHub release is only published after its Docker image was pushed

## [v2026.7.9]

### Added

- **Config updates on redeploy** — redeploying an existing app now updates its stored configuration instead of silently ignoring it. Works for both app types with the same mechanic: `--compose` replaces the stored compose file, and `--service`, `--image-prefix`, `--port`, `--command`, `--volume`, `--health-path`, and `--health-timeout` overwrite their stored values when provided; omitted flags keep their current value. The CLI reports the change (`Config updated (composeFile, ...)`)
  - Preview deploys never modify the stored config — they deploy with it as-is
  - Redeploying a single-container app with `--compose` is rejected instead of corrupting the app
  - A compose file update is rejected if the entry service is missing from the new file
- **Hourly image garbage collection** — the server prunes dangling images every hour and once at startup, so leftover layers can no longer fill up the disk between deploys

### Fixed

- **Preview images leaked on expiry** — expired or manually removed previews deleted the container but never the image, filling up the disk until deploys failed with `no space left on device`. Preview images are now removed on cleanup (compose previews via `docker compose down --rmi all`), unless another deployment or preview still references them
- **App removal leaked images** — `zero remove <app>` now deletes the images of all recorded deployments (compose stacks included), keeping images still referenced elsewhere

## [v2026.6.26]

### Fixed

- **Host domain certificate renewal** — the host domain (`DOMAIN`) was routed but never included in the automatic renewal sweep, so its Let's Encrypt certificate expired after 90 days while app certificates kept renewing. `DOMAIN` is now part of the managed set and renews automatically

## [v2026.5.18]

### Added

- **Claude / MCP integration** — chat with your zero instance from Claude Code, Claude Desktop, or any MCP-compatible AI client. Inspect, deploy, roll back, and manage apps from a chat prompt
- **`zero mcp add` / `zero mcp remove`** — register or unregister the MCP server in both Claude Code (project `.mcp.json`) and Claude Desktop (system config) in one step; `rm` works as alias for `remove`
- **19 MCP tools** covering the full lifecycle:
  - Inspect: `list_apps`, `get_app`, `get_deployments`, `get_logs`, `get_metrics`, `get_version`, `get_status`
  - App lifecycle: `create_app` (new from image), `deploy_app` (redeploy existing), `start_app`, `stop_app`, `rollback_app`, `remove_app`
  - Previews: `deploy_preview`, `remove_preview` (`get_logs` and `get_metrics` also accept a `preview` label)
  - Domains: `add_domain`, `remove_domain`
  - Environment variables: `set_env`, `unset_env`
- **Schema-level safety guards** — every state-changing MCP tool requires an explicit `confirm: true` parameter, enforced at schema validation before the call reaches the server. Standard MCP annotations (`readOnlyHint`, `destructiveHint`) let clients render appropriate UI affordances
- **JWT auto-refresh in MCP server** — uses the same SSH-based token mint as the CLI, so MCP sessions never need a manual relogin

## [v2026.5.6]

### Changed

- **Reverse proxy timeouts** — defaults raised to `5m` request, `30s` headers, `30m` WebSocket idle (previously `60s`, `10s`, `5m`); now configurable via `PROXY_REQUEST_TIMEOUT`, `PROXY_HEADERS_TIMEOUT`, `PROXY_WS_IDLE_TIMEOUT` (duration strings, e.g. `10m`, `1h`)

## [v2026.4.8]

### Added

- **Automatic image cleanup** — old container images are removed automatically when they fall out of the rollback retention window (last 10 deployments per app)
- **Compose dangling image cleanup** — compose deploys prune dangling images after each successful update, freeing disk space when rolling tags are repulled

### Fixed

- **Self-upgrade resilience** — `zero upgrade --server` now pulls the `docker:cli` helper image automatically if missing, instead of failing with a 404
- **Install script** — skip Let's Encrypt email prompt when the server domain is an IP address or `localhost`

## [v2026.4.1] — Initial Release

### Added

- **One-command deploys** — deploy any Docker image with `zero deploy <image>`
- **Automatic HTTPS** — TLS certificates via Let's Encrypt, provisioned and renewed automatically
- **Zero-downtime deployments** — health-checked container swaps with automatic rollback on failure
- **Preview deployments** — `--preview <label>` creates a temporary environment with its own URL
- **Webhooks** — HMAC-SHA256 verified; push to your registry, zero deploys automatically
- **Docker Compose support** — multi-container apps via `--compose`
- **Built-in reverse proxy** — Host-based routing, TLS termination, security headers
- **Live metrics** — CPU, memory, and network usage streamed to the terminal
- **One-command rollback** — `zero rollback <app>`
- **Environment variables** — inline via `--env` or managed with `zero env`
- **Volume support** — persistent storage via `--volume`
- **Multiple domains per app** — `zero domain add/remove/list`
- **Private registry support** — `zero registry login/logout/list`
- **SSH-based authentication** — if you can SSH in, you can deploy
- **Self-upgrade** — `zero upgrade --server` updates zero remotely
- **CLI binaries** — prebuilt for Linux, macOS, and Windows

[Unreleased]: https://github.com/shipzero/zero/compare/v2026.12.1...HEAD
[v2026.12.1]: https://github.com/shipzero/zero/compare/v2026.10.15.1...v2026.12.1
[v2026.10.15.1]: https://github.com/shipzero/zero/compare/v2026.7.9...v2026.10.15.1
[v2026.7.9]: https://github.com/shipzero/zero/compare/v2026.6.26...v2026.7.9
[v2026.6.26]: https://github.com/shipzero/zero/compare/v2026.5.18...v2026.6.26
[v2026.5.18]: https://github.com/shipzero/zero/compare/v2026.5.6...v2026.5.18
[v2026.5.6]: https://github.com/shipzero/zero/compare/v2026.4.8...v2026.5.6
[v2026.4.8]: https://github.com/shipzero/zero/compare/v2026.4.1...v2026.4.8
[v2026.4.1]: https://github.com/shipzero/zero/releases/tag/v2026.4.1
