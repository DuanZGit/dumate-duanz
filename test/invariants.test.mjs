import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { _internal } from "../index.mjs"
import { importModels, loadModels } from "../models.mjs"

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

test("invariant: importModels never emits non-chat, malformed or colliding entries", () => {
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
      assert.ok(!/(?:embedding|reranker|ocr|^llm-mock$|^dumate-image)/i.test(key))
      assert.ok(!key.startsWith("model-") || key === "model-text")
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
