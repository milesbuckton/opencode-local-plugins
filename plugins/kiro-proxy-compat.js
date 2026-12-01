/**
 * kiro-proxy-compat
 *
 * Fixes the Kiro provider (@servoy/opencode-kiro-auth) failing to respond when the
 * billion-context plugin is active.
 *
 * How the failure happens:
 *
 *   1. The Kiro plugin registers a scoped session `http.response` hook and only handles a
 *      request when the URL matches its Kiro API pattern:
 *
 *        /^(https?:\/\/)?(q\.[a-z0-9-]+\.amazonaws\.com|runtime\.[a-z0-9-]+\.kiro\.dev)/
 *
 *   2. The billion-context plugin registers an UNSCOPED session `http.request` hook that
 *      rewrites every "model API" URL to `<bili-proxy>/bili/<original-url>`. Because the
 *      opencode host passes the (already rewritten) request to the `http.response` hook,
 *      the Kiro plugin no longer recognises its own request and bails out.
 *
 *   3. The raw OpenAI-shaped POST then reaches https://q.us-east-1.amazonaws.com/chat/completions,
 *      which answers HTTP 200 with a coral `UnknownOperationException` body. The AI SDK sees
 *      no SSE completion event, so opencode reports "upstream stream ended before a completion
 *      event" - surfaced in the UI as an empty assistant message and "Step interrupted".
 *
 * What this plugin does:
 *
 *   It repairs the request URL at `http.request` time, i.e. before the response hook runs:
 *
 *   1. unwrap billion-context's `<proxy>/bili/<url>` form back to the original upstream URL
 *   2. neutralise the path on the same host (e.g. /chat/completions -> /__kiro_openai_compat__)
 *      so billion-context does not treat the request as a generic model API call again
 *      (it matches on the path suffix, and the host name is all the Kiro plugin looks at)
 *
 *   The Kiro plugin still matches the host, so it replaces the response with its real
 *   streaming Kiro response, and the request works.
 *
 * Only requests for the `kiro` provider and Antigravity pool requests on the `google`
 * provider (see the second hook) are touched; every other provider keeps flowing through
 * the billion-context proxy unchanged.
 */

import { execFileSync } from "node:child_process"
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import tls from "node:tls"

const KIRO_HOST = /^(?:q\.[a-z0-9-]+\.amazonaws\.com|runtime\.[a-z0-9-]+\.kiro\.dev)$/i
const BILI_PROXY_FORM = /^https?:\/\/[^/]+\/bili\/(?:responses\/)?(https?:\/\/.+)$/i
const MODEL_API_PATH = /(?:^|\/)(?:v\d+\/)?(?:messages|chat\/completions|completions|responses|conversations)\/?$/i
const NEUTRAL_PATH = "/__kiro_openai_compat__"
const GOOGLE_ORIGIN = "https://generativelanguage.googleapis.com"
const ANTIGRAVITY_PLACEHOLDER_KEY = "common-auth-placeholder.google"
const BILI_SKIP_PARAM = "bili_skip"
const BILI_CA_FILE = join(homedir(), ".local/share/billion-context/ca/root-ca.pem")
const BILI_PORT_TTL_MS = 60_000
const LOG_FILE = "/tmp/kiro-proxy-compat.log"
const LOG_MAX_BYTES = 512 * 1024

function log(message) {
  try {
    if (statSync(LOG_FILE).size > LOG_MAX_BYTES) writeFileSync(LOG_FILE, "")
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`)
  } catch {}
}

// The billion-context proxy this server started (a child process: `... start --port N`).
let biliPortCache = { port: undefined, at: 0 }
function ownBiliPort() {
  if (Date.now() - biliPortCache.at < BILI_PORT_TTL_MS) return biliPortCache.port
  let port
  try {
    const fromEnv = process.env.BILLION_CONTEXT_PROXY && new URL(process.env.BILLION_CONTEXT_PROXY)
    if (fromEnv?.port) port = Number(fromEnv.port)
  } catch {}
  try {
    // Prefer the proxy this server started; otherwise any running billion-context proxy.
    const rows = execFileSync("ps", ["-axo", "ppid=,command="], { encoding: "utf8", timeout: 2000 })
    let fallback
    for (const row of rows.split("\n")) {
      if (port) break
      const match = /^\s*(\d+)\s+(.*)$/.exec(row)
      if (!match || !/billion-context|\/bili\s/.test(match[2]) || !/\sstart\s/.test(match[2])) continue
      const portMatch = /\s--port\s+(\d+)/.exec(match[2])
      if (!portMatch) continue
      if (Number(match[1]) === process.pid) port = Number(portMatch[1])
      else fallback ??= Number(portMatch[1])
    }
    port ??= fallback
  } catch (error) {
    log(`could not find the billion-context proxy: ${error instanceof Error ? error.message : String(error)}`)
  }
  biliPortCache = { port, at: Date.now() }
  return port
}

// The Antigravity plugin sends its upstream call over its own TLS sockets, which honour
// HTTPS_PROXY (CONNECT) and the process's default CA list. Point it at billion-context's
// HTTPS proxy, which intercepts the TLS with its own root CA, so that root has to be trusted.
let biliCaTrusted = false
function routeAntigravityThroughBili() {
  const port = ownBiliPort()
  if (!port) return false
  if (!biliCaTrusted) {
    try {
      const ca = readFileSync(BILI_CA_FILE, "utf8")
      tls.setDefaultCACertificates([...tls.getCACertificates("default"), ca])
      biliCaTrusted = true
      log(`trusted billion-context root CA ${BILI_CA_FILE}`)
    } catch (error) {
      log(`could not trust billion-context root CA: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }
  const proxy = `http://127.0.0.1:${port}`
  if (process.env.HTTPS_PROXY !== proxy) {
    if (process.env.HTTPS_PROXY && !/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.HTTPS_PROXY)) {
      log(`HTTPS_PROXY is already set to ${process.env.HTTPS_PROXY}; leaving it alone`)
      return false
    }
    process.env.HTTPS_PROXY = proxy
    log(`HTTPS_PROXY=${proxy} for Antigravity upstream calls`)
  }
  return true
}

export default {
  id: "kiro-proxy-compat",
  setup: async (ctx) => {
    const registration = await ctx.session.hook(
      "http.request",
      async (event) => {
        const request = event?.request
        if (!request || typeof request.url !== "string") return

        let url = request.url
        const proxied = BILI_PROXY_FORM.exec(url)
        if (proxied) url = proxied[1]

        let parsed
        try {
          parsed = new URL(url)
        } catch {
          return
        }
        if (!KIRO_HOST.test(parsed.hostname)) return

        if (MODEL_API_PATH.test(parsed.pathname)) parsed.pathname = NEUTRAL_PATH

        const target = parsed.toString()
        if (target === request.url) return

        try {
          event.request = new Request(target, request)
        } catch (error) {
          log(`could not rewrite ${request.url}: ${error instanceof Error ? error.message : String(error)}`)
          return
        }
        log(`rewrote ${request.url} -> ${target}`)
      },
      { providerID: "kiro" },
    )

    // Antigravity (google provider, account pool): the plugin refuses any request whose
    // origin is not https://generativelanguage.googleapis.com, so billion-context's
    // <proxy>/bili/<url> wrapper breaks it with "Antigravity pool requests need the
    // default Google base URL". Keep billion-context off pool-owned requests only
    // (identified by the host's placeholder API key); real Google API-key requests keep
    // the proxy.
    const antigravityRegistration = await ctx.session.hook(
      "http.request",
      async (event) => {
        const request = event?.request
        if (!request || typeof request.url !== "string") return
        if (request.headers.get("x-goog-api-key") !== ANTIGRAVITY_PLACEHOLDER_KEY) return

        let parsed
        try {
          parsed = new URL(request.url)
        } catch {
          return
        }
        if (parsed.origin !== GOOGLE_ORIGIN || parsed.searchParams.has(BILI_SKIP_PARAM)) return

        // This hook runs before billion-context's, so the URL is still canonical here.
        // billion-context leaves any URL containing "/__bili/" alone, and the Antigravity
        // plugin only checks the origin and path, so a marker query parameter is enough.
        // Appended by hand: searchParams.set would percent-encode the slashes.
        const target = `${request.url}${parsed.search ? "&" : "?"}${BILI_SKIP_PARAM}=/__bili/`
        try {
          event.request = new Request(target, request)
        } catch (error) {
          log(`could not mark ${request.url}: ${error instanceof Error ? error.message : String(error)}`)
          return
        }
        const routed = routeAntigravityThroughBili()
        log(`marked antigravity request ${target}${routed ? "" : " (billion-context proxy unavailable, upstream goes direct)"}`)
      },
      { providerID: "google" },
    )

    log(`hook registered: ${registration ? "ok" : "no-op"}, antigravity: ${antigravityRegistration ? "ok" : "no-op"}`)
    return async () => {}
  },
}
