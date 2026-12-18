import { expect, test } from "bun:test"
import { appendFileSync, linkSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readCodex } from "./lib/readers.mjs"
import { createScanner } from "./lib/scan.mjs"

const id = "00000000-0000-4000-8000-000000000001"
const now = new Date().setHours(12, 0, 0, 0)
const tomorrow = new Date(now).setDate(new Date(now).getDate() + 1)
const line = (type, payload, time = now) => JSON.stringify({ timestamp: new Date(time).toISOString(), type, payload }) + "\n"
const legacy = time => line("event_msg", { type: "token_count", info: {
  last_token_usage: { input_tokens: 80, cached_input_tokens: 20, output_tokens: 10 },
  model_context_window: 1000,
} }, time)
const record = { thread_id: id, usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 3 } }

test("Codex prefers valid usage records, including zero, without losing context snapshots", () => {
  const log = legacy() + line("token_usage_record", { ...record, thread_id: "other" })
    + line("token_usage_record", { usage: { input_tokens: 50 } })
  expect(readCodex(log, id, { now }).tokensToday).toBe(70)
  const zero = line("token_usage_record", { usage: { input_tokens: 10, cached_input_tokens: 10, output_tokens: 0 } })
  expect(readCodex(log + zero, id, { now })).toMatchObject({ tokensToday: 0, context: 90, contextWindow: 1000 })
})

test("rotated Codex rollouts share one scan slot and one usage source per thread and day", () => {
  const root = mkdtempSync(join(tmpdir(), "office-codex-"))
  const previous = process.env.CODEX_HOME
  try {
    process.env.CODEX_HOME = root
    const scanner = createScanner({ max: 1, sources: [{ root, kind: "codex", agent: "codex", depth: 0, match: n => n.startsWith("rollout-") }] })
    function part(name, age, data, thread = id) {
      const path = join(root, `rollout-${name}-${thread}.jsonl`)
      writeFileSync(path, line("session_meta", { id: thread }) + line("event_msg", { type: "user_message", message: name }) + data)
      const stamp = new Date(now - age * 1000)
      utimesSync(path, stamp, stamp)
      return path
    }
    part("old", 3, legacy() + legacy(tomorrow))
    part("other", 2, legacy(), id.slice(0, -1) + "2")
    const latest = part("latest", 1, legacy() + legacy(tomorrow))
    const first = scanner.scan(now)
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ query: "latest", turns: 2, turnsToday: 2, tokensToday: 140 })
    appendFileSync(latest, line("token_usage_record", record))
    utimesSync(latest, new Date(now), new Date(now))
    expect(scanner.scan(now)[0].tokensToday).toBe(23)
    const next = part("next", -1, line("event_msg", { type: "token_usage_record", ...record }))
    linkSync(next, join(root, `rollout-link-${id}.jsonl`))
    expect(scanner.scan(now)[0].tokensToday).toBe(46)
    part("snapshot", -2, legacy())
    expect(scanner.scan(now)[0]).toMatchObject({ query: "snapshot", turnsToday: 4, tokensToday: 46 })
    expect(scanner.scan(now)[0].tokensToday).toBe(46)
    expect(scanner.scan(tomorrow)[0]).toMatchObject({ turnsToday: 0, tokensToday: 140 })
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    rmSync(root, { recursive: true, force: true })
  }
})
