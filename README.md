# opencode-local-plugins

[![Lint](https://github.com/milesbuckton/opencode-local-plugins/actions/workflows/lint.yml/badge.svg)](https://github.com/milesbuckton/opencode-local-plugins/actions/workflows/lint.yml)

Local OpenCode plugins and config overrides that work around
upstream problems, plus small helpers to keep them in sync and to check whether
the upstream fix has landed.

## Antigravity through billion-context

**Problem.** The `billion-context` OpenCode plugin rewrites every model request
URL to `<bili-proxy>/bili/<original-url>` inside its *unscoped* `http.request`
hook (`createNativeRoute` →
``replaceRequestTarget(e, `${target}/bili/${url}`)`` in
`dist/agent/opencode-native.js`). That unscoped `/bili/` rewrite breaks the
Antigravity account pool on the `google` provider: the antigravity-auth plugin
only accepts pool requests on the canonical origin, so a rewritten URL fails
with *"Antigravity pool requests need the default Google base URL"*. Without the
rewrite, the plugin sends the real request to `daily-cloudcode-pa.googleapis.com`
over its own TLS sockets, which billion-context's fetch-level routing never
sees, so Antigravity sessions are not compressed.

**Fix.** `plugins/antigravity-proxy-compat.js` adds a `google`-scoped
`http.request` hook for pool requests only (identified by the
`common-auth-placeholder.google` API key; requests with a real Google API key
keep the normal proxy route). It:

- appends `bili_skip=/__bili/` to the URL, which billion-context leaves alone and
  the Antigravity plugin ignores;
- sets `HTTPS_PROXY` to the billion-context proxy the OpenCode server started
  (`BILLION_CONTEXT_PROXY` first, then the server's own child proxy, then any
  running billion-context proxy). It leaves a non-loopback `HTTPS_PROXY` alone;
- adds billion-context's root CA (`~/.local/share/billion-context/ca/root-ca.pem`)
  to the process's default CA list.

`configs/billion-context.json` adds `daily-cloudcode-pa.googleapis.com` and
`cloudcode-pa.googleapis.com` to `mitm.domains`, so billion-context terminates the
TLS and compresses the requests instead of relaying a blind tunnel. Restart
OpenCode (or OpenChamber) after installing. `bili.log` then shows
`forward POST → https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent`
instead of `tunnel … (blind TCP, not decrypted)`.

`HTTPS_PROXY` and the extra CA apply to the whole OpenCode server process.
OpenCode's own `fetch` ignores `HTTPS_PROXY`; other code that reads it goes
through billion-context too.

**Status / removal criteria.** Remove the Antigravity hook once the plugin
accepts a rewritten request URL (as
[Servoy/opencode-kiro-auth#5](https://github.com/Servoy/opencode-kiro-auth/pull/5)
did for Kiro), or once billion-context routes model traffic without rewriting
hook payloads
([#5626](https://github.com/ranxianglei/billion-context/pull/5626) / issue
[#5625](https://github.com/ranxianglei/billion-context/issues/5625)).
`scripts/check-upstream.sh` reports whether the installed antigravity-auth package
still rejects non-canonical origins.

## billion-context rate limit governor bypass

**Problem.** Free models on the `opencode` provider return HTTP 429 with
`Retry-After: ~600`. `billion-context`'s default egress governor
(`network.throttle429Enabled: true`, introduced for
[#4204](https://github.com/ranxianglei/billion-context/issues/4204)) armed on
the first 429 and honoured that `Retry-After`, holding the whole `opencode.ai`
credential (every session and model) for ~10 minutes
(`bili is holding outbound sends … zero egress while held`). The streak only
reset on a success, so 429s from separate sessions added up, and after 5 the
hold turned terminal (local 424, `resend manually`). Reported as
[anomalyco/opencode#64754](https://github.com/anomalyco/opencode/issues/64754)
before being traced to billion-context.

**Fix.** `configs/billion-context.json` sets
`"network": { "throttle429Enabled": false }` in
`~/.config/billion-context/billion-context.json`, so upstream 429s pass straight
through to OpenCode's own retry handling. The free tier is still rate-limited
upstream; this only removes the account-wide local hold and the terminal state.

**Status / removal criteria.** Fixed upstream in
[#7476](https://github.com/ranxianglei/billion-context/pull/7476) (closing
[#7295](https://github.com/ranxianglei/billion-context/issues/7295), shipped in
[`v0.1.217`](https://github.com/ranxianglei/billion-context/releases/tag/v0.1.217)),
which turns the 429 governor off by default. Remove the `"network"` override
from `configs/billion-context.json` once your installed `billion-context` copy
is `>= 0.1.217` (verified by `scripts/check-upstream.sh`).

## Scripts

| Script | Purpose |
| --- | --- |
| `scripts/install.sh` | Copy `plugins/*` to `~/.config/opencode/plugins/` and `configs/*` to `~/.config/billion-context/`. `--check` verifies installed copies match. |
| `scripts/check-upstream.sh` | Report the installed `billion-context` copies (whether `/bili/` rewrite is still present and whether the `429` governor is off by default), whether the installed Antigravity plugin still needs the workaround, and the state of the tracked upstream issues/PRs. |

### Paths

The scripts default to the layout below. Override any path with its environment
variable.

| Variable | Default | Used by |
| --- | --- | --- |
| `OPENCODE_PLUGIN_DIR` | `~/.config/opencode/plugins` | `install.sh`, `check-upstream.sh` |
| `BILI_CONFIG_DIR` | `~/.config/billion-context` | `install.sh` |

## Linting

CI runs [ShellCheck](https://www.shellcheck.net/) on `scripts/*.sh` and
[Biome](https://biomejs.dev/) on `plugins/`. To run the same checks locally:

```bash
shellcheck scripts/*.sh
npx @biomejs/biome@2.6.8 lint plugins
```

## Contributing

This is a personal repository and does not accept issues or pull requests. See
[docs/CONTRIBUTING.md](docs/CONTRIBUTING.md).

## License

[MIT](LICENSE)
