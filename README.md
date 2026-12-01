# opencode-local-plugins

[![Lint](https://github.com/milesbuckton/opencode-local-plugins/actions/workflows/lint.yml/badge.svg)](https://github.com/milesbuckton/opencode-local-plugins/actions/workflows/lint.yml)

Local OpenCode plugins and config overrides that work around
upstream problems, plus small helpers to keep them in sync and to check whether
the upstream fix has landed.

## kiro-proxy-compat

**Problem.** The `billion-context` OpenCode plugin rewrites every model request
URL to `<bili-proxy>/bili/<original-url>` inside its *unscoped* `http.request`
hook (`createNativeRoute` →
``replaceRequestTarget(e, `${target}/bili/${url}`)`` in
`dist/agent/opencode-native.js`). The `@servoy/opencode-kiro-auth` plugin then
inspects that rewritten URL in its `http.response` hook and rejects it, because
its pattern is anchored to the host:

```js
const KIRO_API_PATTERN = /^(https?:\/\/)?(q\.[a-z0-9-]+\.amazonaws\.com|runtime\.[a-z0-9-]+\.kiro\.dev)/
```

The proxy URL does not match, so Kiro never handles the request. The raw
`POST /chat/completions` then reaches AWS and returns
`{"Output":{"__type":"com.amazon.coral.service#UnknownOperationException",...}}`,
which OpenCode reports as *"upstream stream ended before a completion event"* and
finally as the silent `Step interrupted` (empty assistant message), followed by
a storm of retries against AWS.

**Fix.** This plugin registers a Kiro-scoped `http.request` hook that restores
the upstream URL before any other hook sees it. It only touches
`providerID: "kiro"` requests to Kiro hosts, and it rewrites the model path to a
neutral one so `billion-context` does not re-proxy it.

**Status / removal criteria.** Remove this plugin once the upstream fix is in a
released `billion-context` and the Kiro plugin is updated:

- billion-context PR
  [#5626](https://github.com/ranxianglei/billion-context/pull/5626), for issue
  [#5625](https://github.com/ranxianglei/billion-context/issues/5625). It reworks
  the reverted [#4280](https://github.com/ranxianglei/billion-context/pull/4280) / [#4276](https://github.com/ranxianglei/billion-context/issues/4276) and routes model traffic at fetch time, so provider
  plugins see the original URL.
- Kiro plugin PR [#5](https://github.com/Servoy/opencode-kiro-auth/pull/5)
  (handles rewritten URLs directly)
- Kiro plugin issue
  [tickernelz/opencode-kiro-auth#133](https://github.com/tickernelz/opencode-kiro-auth/issues/133)

Run `scripts/check-upstream.sh` to see the current state of both.

## Antigravity through billion-context

**Problem.** The same unscoped `/bili/` rewrite breaks the Antigravity account
pool on the `google` provider. The antigravity-auth plugin only accepts pool
requests on the canonical origin, so a rewritten URL fails with *"Antigravity
pool requests need the default Google base URL"*. Without the rewrite, the
plugin sends the real request to `daily-cloudcode-pa.googleapis.com` over its own
TLS sockets, which billion-context's fetch-level routing never sees, so
Antigravity sessions are not compressed.

**Fix.** `kiro-proxy-compat.js` adds a `google`-scoped `http.request` hook for
pool requests only (identified by the `common-auth-placeholder.google` API key;
requests with a real Google API key keep the normal proxy route). It:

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
accepts a rewritten request URL (as the Kiro PR above does), or once
billion-context routes model traffic without rewriting hook payloads (#5626).
`scripts/check-upstream.sh` reports whether the installed antigravity-auth package
still rejects non-canonical origins.

## billion-context rate limit governor bypass

**Problem.** Free models on the `opencode` provider return HTTP 429 with
`Retry-After: ~600`. `billion-context`'s default egress governor
(`network.throttle429Enabled: true`, introduced for
[#4204](https://github.com/ranxianglei/billion-context/issues/4204)) arms on the
first 429 and honours that `Retry-After`, holding the whole `opencode.ai`
credential (every session and model) for ~10 minutes
(`bili is holding outbound sends … zero egress while held`). The streak only
resets on a success, so 429s from separate sessions add up, and after 5 the hold
turns terminal (local 424, `resend manually`). Reported as
[anomalyco/opencode#64754](https://github.com/anomalyco/opencode/issues/64754)
before being traced to billion-context.

**Fix.** `configs/billion-context.json` sets
`"network": { "throttle429Enabled": false }` in
`~/.config/billion-context/billion-context.json`, so upstream 429s pass straight
through to OpenCode's own retry handling. The free tier is still rate-limited
upstream; this only removes the account-wide local hold and the terminal state.

**Status / removal criteria.** Remove once billion-context scopes free-tier 429
holds more narrowly and resets the streak:
[#7295](https://github.com/ranxianglei/billion-context/issues/7295) (related:
[#6639](https://github.com/ranxianglei/billion-context/issues/6639),
[#5853](https://github.com/ranxianglei/billion-context/issues/5853)).

## Scripts

| Script | Purpose |
| --- | --- |
| `scripts/install.sh` | Copy `plugins/*` to `~/.config/opencode/plugins/` and `configs/*` to `~/.config/billion-context/`. `--check` verifies installed copies match. |
| `scripts/check-upstream.sh` | Report the installed `billion-context` copies, whether the `/bili/` rewrite is still present, whether the installed Kiro and Antigravity plugins still need the workaround, and the state of the tracked upstream issues/PRs. |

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
