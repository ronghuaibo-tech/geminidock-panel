import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applySettingsPatch,
  defaultSettings,
  isRiskAcknowledged,
  loadSettings,
  saveSettingsPatch,
  settingsFilePath,
  summarizeSettings
} from "../lib/settings.mjs";

async function tmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), "gdp-settings-"));
}

test("missing settings file yields defaults with the hint off", async () => {
  const dir = await tmpDir();
  try {
    const res = await loadSettings(dir);
    assert.equal(res.ok, true);
    assert.equal(res.source, "default");
    assert.deepEqual(res.settings, defaultSettings());
    assert.equal(res.settings.autoDelegateHint, false);
    assert.equal(isRiskAcknowledged(res.settings), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("enabling the hint requires a current risk acknowledgement", () => {
  const base = defaultSettings();
  assert.deepEqual(applySettingsPatch(base, { autoDelegateHint: true }), { ok: false, reason: "risk_ack_required" });
  const ok = applySettingsPatch(base, { autoDelegateHint: true, acknowledgeRisk: true }, { nowIso: () => "2026-12-29T10:00:00.000Z" });
  assert.equal(ok.ok, true);
  assert.equal(ok.settings.autoDelegateHint, true);
  assert.equal(ok.settings.riskAcknowledgedAt, "2026-12-29T10:00:00.000Z");
  assert.equal(isRiskAcknowledged(ok.settings), true);
});

test("revoking the acknowledgement also turns the hint off", () => {
  const enabled = { ...defaultSettings(), autoDelegateHint: true, riskAcknowledgedAt: "2026-12-29T10:00:00.000Z" };
  const res = applySettingsPatch(enabled, { revokeRiskAcknowledgement: true });
  assert.equal(res.ok, true);
  assert.equal(res.settings.autoDelegateHint, false);
  assert.equal(res.settings.riskAcknowledgedAt, null);
});

test("unknown fields and invalid model values are rejected", () => {
  const base = defaultSettings();
  assert.deepEqual(applySettingsPatch(base, { schemaVersion: 2 }), { ok: false, reason: "unknown_field" });
  assert.deepEqual(applySettingsPatch(base, { evil: true }), { ok: false, reason: "unknown_field" });
  assert.deepEqual(applySettingsPatch(base, { requestedModel: "Magpie" }), { ok: false, reason: "invalid_model" });
  assert.deepEqual(applySettingsPatch(base, { autoDelegateHint: "yes" }), { ok: false, reason: "invalid_request" });
  assert.deepEqual(applySettingsPatch(base, { resetToDefaults: true, requestedModel: "Neon" }), { ok: false, reason: "invalid_request" });
});

test("save → reload roundtrip persists and writes 0600", async () => {
  const dir = await tmpDir();
  try {
    const saved = await saveSettingsPatch(dir, { requestedModel: "Helium", acknowledgeRisk: true, autoDelegateHint: true });
    assert.equal(saved.ok, true);
    const st = await fs.stat(settingsFilePath(dir));
    assert.equal(st.mode & 0o777, 0o600);
    const loaded = await loadSettings(dir);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.source, "file");
    assert.equal(loaded.settings.requestedModel, "Helium");
    assert.equal(loaded.settings.autoDelegateHint, true);
    assert.equal(summarizeSettings(loaded).riskAcknowledged, true);
    assert.ok(!JSON.stringify(summarizeSettings(loaded)).includes(dir), "summary must not include paths");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("corrupt JSON is reported, never silently overwritten; resetToDefaults recovers", async () => {
  const dir = await tmpDir();
  try {
    await fs.writeFile(settingsFilePath(dir), "{ not json");
    const loaded = await loadSettings(dir);
    assert.equal(loaded.ok, false);
    assert.equal(loaded.reason, "corrupt");
    assert.equal(summarizeSettings(loaded).readable, false);

    const refused = await saveSettingsPatch(dir, { requestedModel: "Neon" });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, "corrupt");
    assert.equal(await fs.readFile(settingsFilePath(dir), "utf8"), "{ not json");

    const reset = await saveSettingsPatch(dir, { resetToDefaults: true });
    assert.equal(reset.ok, true);
    assert.deepEqual((await loadSettings(dir)).settings, defaultSettings());
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("unknown schemaVersion is incompatible and is not migrated", async () => {
  const dir = await tmpDir();
  try {
    const future = { ...defaultSettings(), schemaVersion: 99 };
    await fs.writeFile(settingsFilePath(dir), JSON.stringify(future));
    const loaded = await loadSettings(dir);
    assert.equal(loaded.ok, false);
    assert.equal(loaded.reason, "incompatible_schema");
    assert.equal(await fs.readFile(settingsFilePath(dir), "utf8"), JSON.stringify(future));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("unknown field on disk is rejected on load", async () => {
  const dir = await tmpDir();
  try {
    await fs.writeFile(settingsFilePath(dir), JSON.stringify({ ...defaultSettings(), extra: 1 }));
    const loaded = await loadSettings(dir);
    assert.equal(loaded.ok, false);
    assert.equal(loaded.reason, "unknown_field");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("consent to an older notice keeps the switch on but no longer counts as confirmed", async () => {
  const dir = await tmpDir();
  try {
    const old = {
      ...defaultSettings(), requestedModel: "Helium", autoDelegateHint: true,
      riskAcknowledgementVersion: 1, riskAcknowledgedAt: "2026-12-29T10:00:00.000Z"
    };
    await fs.writeFile(settingsFilePath(dir), JSON.stringify(old));
    const loaded = await loadSettings(dir);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.settings.autoDelegateHint, true, "an update must not switch delegation off");
    assert.equal(loaded.settings.requestedModel, "Helium");
    assert.equal(isRiskAcknowledged(loaded.settings), false);
    assert.equal(summarizeSettings(loaded).riskAckOutdated, true);
    assert.equal(await fs.readFile(settingsFilePath(dir), "utf8"), JSON.stringify(old), "loading never rewrites the file");
    assert.equal((await saveSettingsPatch(dir, { autoDelegateHint: true })).reason, "risk_ack_required");
    const switched = await saveSettingsPatch(dir, { requestedModel: "Neon" });
    assert.equal(switched.ok, true, "the model stays switchable");
    assert.equal(switched.settings.autoDelegateHint, true, "switching the model never turns delegation off");
    assert.equal(summarizeSettings(switched).riskAckOutdated, true);
    assert.equal(summarizeSettings(switched).riskAcknowledged, false);
    const onDisk = JSON.parse(await fs.readFile(settingsFilePath(dir), "utf8"));
    assert.deepEqual([onDisk.autoDelegateHint, onDisk.riskAcknowledgementVersion], [true, 1], "an old consent is never upgraded silently");
    const renewed = await saveSettingsPatch(dir, { autoDelegateHint: true, acknowledgeRisk: true });
    assert.equal(renewed.settings.autoDelegateHint, true);
    assert.equal(summarizeSettings(await loadSettings(dir)).riskAckOutdated, false);
    await fs.writeFile(settingsFilePath(dir), JSON.stringify({ ...old, riskAcknowledgementVersion: 99 }));
    assert.equal((await loadSettings(dir)).reason, "invalid");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("rapid concurrent patches serialise without losing updates", async () => {
  const dir = await tmpDir();
  try {
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => saveSettingsPatch(dir, { requestedModel: i % 2 ? "Neon" : "Helium" }))
    );
    assert.ok(results.every((r) => r.ok));
    const final = await loadSettings(dir);
    assert.equal(final.ok, true);
    assert.ok(["Neon", "Helium"].includes(final.settings.requestedModel));
    // No temp files left behind.
    const names = await fs.readdir(dir);
    assert.deepEqual(names.filter((n) => n.endsWith(".tmp")), []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
