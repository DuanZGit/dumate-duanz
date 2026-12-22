import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DuMatePlugin, _internal } from "../index.mjs"
import { importLiveModels, importModels, loadModels } from "../models.mjs"

// Deterministic PRNG so failures reproduce exactly.
function rng(seed) {
  let x = seed >>> 0
  return () => {
    x ^= x << 13; x >>>= 0
    x ^= x >> 17
    x ^= x << 5; x >>>= 0
    return x / 0x100000000
  }
}

test("invariant: buildCookieHeader includes only host-matching cookies and preserves values", () => {
  const rand = rng(0xc0ffee)
  const hosts = ["console.bce.baidu.com", "baidu.com", "evil.com", "notbaidu.com"]
  const domains = [undefined, ".baidu.com", "baidu.com", ".console.bce.baidu.com", ".evil.com"]
  const values = ["plain", "with space", "a=b", "q;r", "quote|pipe", '"already-quoted"']
  for (let i = 0; i < 200; i++) {
    const cookies = Array.from({ length: 1 + Math.floor(rand() * 6) }, (_, j) => ({
      name: `c${j}`,
      value: values[Math.floor(rand() * values.length)],
      domain: domains[Math.floor(rand() * domains.length)],
    }))
    const host = hosts[Math.floor(rand() * hosts.length)]
    const header = _internal.buildCookieHeader(cookies, host)
    for (const c of cookies) {
      const d = c.domain?.replace(/^\./, "")
      const matches = !c.domain || host === d || host.endsWith("." + d)
      const present = new RegExp(`(?:^|; )${c.name}=`).test(header)
      assert.equal(present, matches, `host=${host} domain=${c.domain}`)
      if (matches) {
        const m = header.match(new RegExp(`(?:^|; )${c.name}=("([^"]*)"|([^;]*))`))
        const raw = c.value.replace(/^["']+|["']+$/g, "")
        assert.equal(m?.[2] ?? m?.[3], raw)
        if (/[:|;=\s]/.test(raw)) assert.ok(m?.[2] !== undefined, "special chars must be quoted")
      }
    }
  }
})

test("invariant: parseCookieString round-trips simple tokens and requires bce-sessionid format", () => {
  const rand = rng(0xbeef)
  for (let i = 0; i < 100; i++) {
    const entries = Array.from({ length: 1 + Math.floor(rand() * 5) }, (_, j) => [
      `k${j}`, `v${Math.floor(rand() * 1e6)}`,
    ])
    const parsed = _internal.parseCookieString(entries.map(([k, v]) => `${k}=${v}`).join("; "))
    assert.equal(parsed.length, entries.length)
    for (let j = 0; j < entries.length; j++) {
      assert.equal(parsed[j].name, entries[j][0])
      assert.equal(parsed[j].value, entries[j][1])
      assert.equal(parsed[j].domain, ".baidu.com")
    }
  }
  const token = _internal.extractCsrfToken([
    { name: "bce-user-info", value: '"tok-123"', domain: ".baidu.com" },
  ], "console.bce.baidu.com")
  assert.equal(token, "tok-123")
  assert.equal(_internal.extractCsrfToken([
    { name: "bce-user-info", value: "tok", domain: ".evil.com" },
  ], "console.bce.baidu.com"), "")
})

test("invariant: importModels never emits malformed or colliding entries", () => {
  const rand = rng(0x5eed)
  const keys = ["deepseek-v41-flash", "model-text", "model-other", "qwen3-embedding-4b", "llm-mock", "dumate-image-x", "bad id", "GLM-53"]
  for (let i = 0; i < 100; i++) {
    const source = {}
    for (const k of keys) {
      if (rand() < 0.4) continue
      const context = [0, -1, 1000, 1_000_000][Math.floor(rand() * 4)]
      const output = [0, 384_000][Math.floor(rand() * 2)]
      const input = [["text"], ["image"], ["text", "image"], ["audio"]][Math.floor(rand() * 4)]
      source[k] = {
        id: rand() < 0.2 ? "deepseek-v41-flash" : k,
        limit: { context, output },
        modalities: { input },
        reasoning: rand() < 0.5,
      }
    }
    let catalog
    try { catalog = importModels({ provider: { QianfanPersonalQuota: { models: source } } }) } catch { continue }
    for (const [key, m] of Object.entries(catalog.models)) {
      assert.match(key, /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,159}$/)
      assert.ok(m.limit.context > 0 && m.limit.output > 0)
      assert.ok(m.modalities.input.includes("text"))
      assert.ok(!/^llm-mock$/i.test(key))
    }
  }
})

test("invariant: inlineRemoteImages downloads concurrently, dedupes URLs and leaves failures untouched", async () => {
  const originalFetch = globalThis.fetch
  const png = Buffer.from("89504e470d0a1a0a", "hex")
  let inFlight = 0
  let maxInFlight = 0
  const fetched = new Map()
  try {
    globalThis.fetch = async (url) => {
      const u = String(url)
      fetched.set(u, (fetched.get(u) ?? 0) + 1)
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 30))
      inFlight--
      if (u.endsWith("/dead.png")) return new Response("nope", { status: 403 })
      return new Response(png, { status: 200, headers: { "content-type": "image/png" } })
    }
    const body = JSON.stringify({
      messages: [
        { role: "user", content: [
          { type: "image_url", image_url: { url: "https://a.example.invalid/1.png" } },
          { type: "image_url", image_url: { url: "https://b.example.invalid/2.png" } },
          { type: "image_url", image_url: { url: "https://a.example.invalid/1.png" } },
          { type: "image_url", image_url: { url: "https://dead.example.invalid/dead.png" } },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
          { type: "text", text: "hi" },
        ] },
      ],
    })
    const out = JSON.parse(await _internal.inlineRemoteImages(body))
    const parts = out.messages[0].content
    assert.match(parts[0].image_url.url, /^data:image\/png;base64,/)
    assert.match(parts[1].image_url.url, /^data:image\/png;base64,/)
    assert.equal(parts[2].image_url.url, parts[0].image_url.url)
    assert.equal(parts[3].image_url.url, "https://dead.example.invalid/dead.png")
    assert.equal(parts[4].image_url.url, "data:image/png;base64,AAAA")
    assert.equal(fetched.get("https://a.example.invalid/1.png"), 1)
    assert.ok(maxInFlight >= 2, "distinct images must download concurrently")
    assert.equal(await _internal.inlineRemoteImages("not-json"), "not-json")
  } finally { globalThis.fetch = originalFetch }
})

test("invariant: check-in POST carries the desktop client shape", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dumate-checkin-"))
  const originalFetch = globalThis.fetch
  const calls = []
  let infoCalls = 0
  try {
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url)
      const method = String(init.method ?? "GET").toUpperCase()
      calls.push({ url: u, method, headers: init.headers ?? {} })
      if (u.includes("/api/dumate/points/loginBonusInfo")) {
        infoCalls++
        const hasIssued = infoCalls > 1
        return new Response(
          JSON.stringify({ code: 0, success: true, result: { hasIssued, totalPoints: hasIssued ? "1500" : "1000", totalTimes: 20 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (u.includes("/api/dumate/points/loginBonus")) {
        return new Response(
          JSON.stringify({ code: 0, success: true, result: true }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("{}", { status: 404 })
    }
    const plugin = await DuMatePlugin({ directory: dir })
    const auth = {
      type: "oauth",
      accountId: "acct-1",
      cookies: [
        { name: "bce-sessionid", value: "sess", domain: ".baidu.com" },
        { name: "bce-user-info", value: "csrf-tok", domain: ".baidu.com" },
      ],
    }
    const result = await plugin.auth.checkin(async () => auth)
    assert.equal(result.outcome, "claimed")
    assert.equal(result.credit, 500)
    const post = calls.find((c) => c.method === "POST")
    assert.ok(post, "check-in must POST")
    const h = post.headers
    assert.equal(h["X-Dumate-Client-Type"], "desktop")
    assert.equal(h["X-Requested-With"], "XMLHttpRequest")
    assert.equal(h["dumate-version"], "1.0.103")
    assert.match(h["User-Agent"], /qianfan-desktop-app\/1\.0\.103/)
    assert.match(h["X-Dumate-Device-Id"], /^1\|windows\.[0-9a-f]{64}$/)
    assert.equal(h.csrftoken, "csrf-tok")
  } finally {
    globalThis.fetch = originalFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test("invariant: device id is per-account and persisted", () => {
  const dir = mkdtempSync(join(tmpdir(), "dumate-device-"))
  try {
    const a1 = _internal.deviceIdFor("acct-a", dir)
    const a1Again = _internal.deviceIdFor("acct-a", dir)
    const b1 = _internal.deviceIdFor("acct-b", dir)
    assert.equal(a1, a1Again)
    assert.notEqual(a1, b1)
    assert.match(a1, /^1\|windows\.[0-9a-f]{64}$/)
    assert.equal(_internal.deriveDeviceId("guid-1"), _internal.deriveDeviceId("guid-1"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("invariant: importLiveModels keeps chat, embedding, rerank and internal ids and maps thinking to reasoning", () => {
  const models = importLiveModels({ data: [
    { id: "model-routing", limit: { input: 1000, output: 100 } },
    { id: "model-text", limit: { input: 1000, output: 100 }, modalities: { input: ["text", "image"] }, thinking: { mode: "never" } },
    { id: "kimi-k31", limit: { input: 100000, output: 10000 }, modalities: { input: ["text", "image", "video"] }, thinking: { mode: "switchable" } },
    { id: "qwen3-embedding-4b", limit: { input: 1000, output: 100 } },
    { id: "qwen3-reranker-4b", limit: { input: 1000, output: 100 } },
    { id: "llm-mock", limit: { input: 1000, output: 100 } },
    { id: "no-limit" },
  ] })
  assert.deepEqual(Object.keys(models).sort(), ["kimi-k31", "model-routing", "model-text", "qwen3-embedding-4b", "qwen3-reranker-4b"])
  assert.equal(models["kimi-k31"].reasoning, true)
  assert.equal(models["kimi-k31"].attachment, true)
  assert.equal(models["kimi-k31"].limit.context, 100000)
  assert.equal(models["model-text"].reasoning, false)
})

test("invariant: loadModels cache is reused for identical files and invalidated on change", () => {
  const dir = mkdtempSync(join(tmpdir(), "dumate-cache-"))
  try {
    const sourcePath = join(dir, "opencode.json")
    const snapshotPath = join(dir, "snapshot.json")
    const model = (ctx) => ({ provider: { QianfanPersonalQuota: { models: {
      "deepseek-v41-flash": { id: "deepseek-v41-flash", limit: { context: ctx, output: 384000 }, modalities: { input: ["text"] } },
    } } } })
    writeFileSync(sourcePath, JSON.stringify(model(1000)))
    const first = loadModels({ sourcePath, snapshotPath })
    const second = loadModels({ sourcePath, snapshotPath })
    assert.equal(first, second)
    writeFileSync(sourcePath, JSON.stringify(model(20000)))
    const third = loadModels({ sourcePath, snapshotPath })
    assert.notEqual(third, first)
    assert.equal(third["deepseek-v41-flash"].limit.context, 20000)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
