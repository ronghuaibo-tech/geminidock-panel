#!/usr/bin/env node
/**
 * M0-5 helper: summarise which hosts actually fire the SessionStart hook.
 *
 * Reads PLUGIN_DATA/hook-observations.jsonl (sanitised: key names + booleans)
 * and prints a surface × session-kind breakdown with the skip reasons. After
 * you have exercised new / resumed / subagent / CLI / IDE sessions, copy the
 * evidenced entries into `HOOK_SCOPE.verified` in lib/hook-scope.mjs and set
 * `status: "verified"`.
 */
import { OBSERVATION_MAX_ENTRIES, readObservations } from "../lib/hook-scope.mjs";
import { resolvePluginDataDir } from "../lib/paths.mjs";

const dataDir = resolvePluginDataDir(process.env);
const rows = await readObservations(dataDir, { limit: 1000 });

if (rows.length === 0) {
  console.log(`No hook observations yet (${dataDir}).`);
  console.log("Enable the plugin, then start new / resumed / subagent / CLI / IDE sessions and re-run.");
  process.exit(0);
}

const groups = new Map();
const keyUnion = new Set();
const nestedUnion = new Map();
const envUnion = new Map();
for (const r of rows) {
  const k = `${r.event ?? "SessionStart"}\t${r.surface}\t${r.kind}\t${r.subagent ? "subagent" : "main"}\t${r.decided}\t${r.reason}`;
  groups.set(k, (groups.get(k) ?? 0) + 1);
  for (const key of r.payloadKeys ?? []) keyUnion.add(key);
  for (const [container, keys] of Object.entries(r.nestedKeys ?? {})) {
    if (!nestedUnion.has(container)) nestedUnion.set(container, new Set());
    for (const key of keys) nestedUnion.get(container).add(key);
  }
  for (const [k, v] of Object.entries(r.envFlags ?? {})) {
    if (!envUnion.has(k)) envUnion.set(k, new Set());
    envUnion.get(k).add(String(Boolean(v)));
  }
}

const times = rows.map((r) => r.at).sort();
console.log(`Observations: ${rows.length} (log keeps the last ${OBSERVATION_MAX_ENTRIES})  ${times[0]} → ${times[times.length - 1]}`);
console.log("");
console.log("event\tsurface\tkind\tcontext\tdecided\treason\tcount");
for (const [k, n] of [...groups.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`${k}\t${n}`);
}
console.log("");
console.log(`Payload keys seen: ${[...keyUnion].sort().join(", ") || "(none)"}`);
for (const [c, s] of nestedUnion) console.log(`  ${c}: ${[...s].sort().join(", ")}`);
console.log("");
console.log("Host env flags (true/false observed):");
for (const [k, s] of envUnion) console.log(`  ${k}: ${[...s].join("/")}`);
console.log("");
console.log("Evidence-based scope candidates (main-agent sessions only):");
const candidates = new Set(
  rows
    .filter((r) => (r.event ?? "SessionStart") === "SessionStart" && !r.subagent && r.surface !== "unknown")
    .map((r) => `{ surface: "${r.surface}", sessionKinds: ["${r.kind}"] }`)
);
for (const c of candidates) console.log(`  ${c}`);
if (candidates.size === 0) console.log("  (none yet — unknown surface/kind is never injected)");
