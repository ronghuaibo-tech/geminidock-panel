/**
 * Read the active Gemini.app account alias from its AccountManagerConfig
 * protobuf (`account_config`). Mirrors ax_helper.swift's field-4 parsing:
 *   file: ~/Library/Application Support/com.google.GeminiMacOS/account_config
 *   env override: GEMINI_APP_RUN_ACCOUNT_CONFIG
 *
 * The alias ("user1", "user2", …) keys Gemini.app's per-account connected
 * folders, so a change means the old conversation-slot pool is stale.
 */
import fs from "node:fs/promises";
import { stateDirectory } from "./platform.mjs";
import { desktop, windowsProfile } from "./windows-native.mjs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { nonEmptyString, readBufferFileSafe, readJsonFileSafe } from "./paths.mjs";

export const ACCOUNT_CONFIG_MAX_BYTES = 256 * 1024;

export function accountConfigPath(home = os.homedir(), env = process.env) {
  const custom = nonEmptyString(env?.GEMINI_APP_RUN_ACCOUNT_CONFIG);
  if (custom) return custom;
  return path.join(home, "Library", "Application Support", "com.google.GeminiMacOS", "account_config");
}

/** Minimal top-level protobuf walk; returns field 4 (active_user_alias) or null. */
export function parseAccountConfigAlias(buf) {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) return null;
  const data = Buffer.from(buf);
  let i = 0;
  const readVarint = () => {
    let result = 0n;
    let shift = 0n;
    while (i < data.length && shift <= 63n) {
      const b = data[i++];
      result |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return result;
      shift += 7n;
    }
    return null;
  };
  while (i < data.length) {
    const tag = readVarint();
    if (tag === null) return null;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (wire === 0) {
      if (readVarint() === null) return null;
    } else if (wire === 2) {
      const len = readVarint();
      if (len === null || i + Number(len) > data.length) return null;
      const bytes = data.subarray(i, i + Number(len));
      i += Number(len);
      if (field === 4) {
        const s = bytes.toString("utf8");
        return /^[A-Za-z0-9._-]{1,64}$/.test(s) ? s : null;
      }
    } else if (wire === 1) {
      i += 8;
    } else if (wire === 5) {
      i += 4;
    } else {
      return null;
    }
  }
  return null;
}

let accountAliasCache = { filePath: null, meta: null, alias: null };

export async function readActiveAccountAlias({ home = os.homedir(), env = process.env, refresh = false, stateDir } = {}) {
  if (process.platform === "win32" && !env.GEMINI_APP_RUN_ACCOUNT_CONFIG) {
    const root = stateDir || stateDirectory(env, { home });
    const file = path.join(root, "active-account.json");
    // Sidecar polling must remain file-only. A hook/manual sync refreshes the
    // pseudonym from the actual signed-in account, never from the OS username.
    if (refresh && (await fs.lstat(windowsProfile(home, env)).catch(() => null))?.isFile()) {
      const { account } = await desktop("account", {}, { home, env });
      if (!/^win-[0-9a-f]{24}$/.test(account)) throw new Error("account_unverified");
      await fs.mkdir(root, { recursive: true });
      const temp = `${file}.${randomUUID()}.tmp`;
      await fs.writeFile(temp, JSON.stringify({ account }), { flag: "wx" });
      await fs.rename(temp, file);
      return account;
    }
    const saved = await readJsonFileSafe(file, { maxBytes: 1024 });
    return saved.ok && /^win-[0-9a-f]{24}$/.test(saved.value?.account) ? saved.value.account : null;
  }
  const filePath = accountConfigPath(home, env);
  let meta = null;
  try {
    const st = await fs.stat(filePath);
    if (st.isFile()) meta = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
  } catch {
    meta = null;
  }
  if (accountAliasCache.filePath === filePath && sameAccountMeta(accountAliasCache.meta, meta)) return accountAliasCache.alias;
  const result = await readBufferFileSafe(filePath, { maxBytes: ACCOUNT_CONFIG_MAX_BYTES });
  const alias = result.ok ? parseAccountConfigAlias(result.bytes) : null;
  accountAliasCache = { filePath, meta: result.meta ?? meta, alias };
  return alias;
}

function sameAccountMeta(a, b) {
  return Boolean(a && b && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino);
}

/** Encode a minimal AccountManagerConfig for tests: field 4 = alias. */
export function encodeAccountConfigAlias(alias) {
  const bytes = Buffer.from(String(alias), "utf8");
  const len = [];
  let n = bytes.length;
  do {
    let b = n & 0x7f;
    n >>= 7;
    if (n > 0) b |= 0x80;
    len.push(b);
  } while (n > 0);
  return Buffer.concat([Buffer.from([(4 << 3) | 2, ...len]), bytes]);
}
