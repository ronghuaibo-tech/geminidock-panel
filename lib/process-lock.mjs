import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { readUtf8FileSafe } from "./paths.mjs";

function pidIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Permission errors and inconclusive probes are not evidence of exit.
    return err?.code !== "ESRCH";
  }
}

async function readTicket(file) {
  const stat = await fs.lstat(file);
  let value;
  if (stat.isSymbolicLink()) {
    // Read the link itself, never its target. This preserves compatibility
    // with live pre-upgrade macOS processes using the original lock format.
    value = await fs.readlink(file);
  } else {
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16) return null;
    const result = await readUtf8FileSafe(file, { maxBytes: 16 });
    if (!result.ok || result.meta.ino !== stat.ino) return null;
    value = result.text;
  }
  if (!/^[1-9]\d{0,15}$/.test(value)) return null;
  const ticket = Number(value);
  return Number.isSafeInteger(ticket) ? ticket : null;
}

// Lamport's bakery algorithm. Each attempt publishes an exclusive empty
// regular file (choosing), then atomically replaces it with a complete ticket.
// No symbolic-link creation privilege or Windows Developer Mode is required.
// Unknown live rows conservatively block entry. Only confirmed dead owners
// can be reclaimed, and random row names are never reused.
export async function withProcessLock(dataDir, name, fn) {
  const directory = path.join(dataDir, `.${name}.lock`);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const directoryStat = await fs.lstat(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error("invalid_lock_directory");
  }
  const row = `${process.pid}-${randomBytes(16).toString("hex")}`;
  const rowPath = path.join(directory, row);
  const pendingPath = `${rowPath}.pending`;
  const rows = async () => {
    const entries = [];
    for (const entry of await fs.readdir(directory)) {
      const match = /^(\d+)-[a-f0-9]{32}$/.exec(entry);
      if (!match) continue;
      const file = path.join(directory, entry);
      if (!pidIsAlive(Number(match[1]))) {
        await fs.unlink(file).catch(() => {});
        await fs.unlink(`${file}.pending`).catch(() => {});
        continue;
      }
      try {
        entries.push({ row: entry, ticket: await readTicket(file) });
      } catch (err) {
        // A disappearing row is finished. An unreadable live row is busy.
        if (err?.code !== "ENOENT") entries.push({ row: entry, ticket: null });
      }
    }
    return entries;
  };
  const choosing = await fs.open(rowPath, "wx", 0o600);
  try {
    await choosing.close();
    const current = await rows();
    const ticket = current.reduce((maximum, entry) => Math.max(maximum, entry.ticket || 0), 0) + 1;
    if (!Number.isSafeInteger(ticket)) return { acquired: false };
    await fs.writeFile(pendingPath, String(ticket), { flag: "wx", mode: 0o600, encoding: "utf8" });
    await fs.rename(pendingPath, rowPath);
    const contenders = await rows();
    // Never enter if our published ticket disappeared or became unreadable.
    if (!contenders.some(entry => entry.row === row && entry.ticket === ticket)) return { acquired: false };
    if (contenders.some(entry => entry.row !== row &&
      (entry.ticket === null || entry.ticket < ticket || (entry.ticket === ticket && entry.row < row)))) {
      return { acquired: false };
    }
    return { acquired: true, value: await fn() };
  } finally {
    await choosing.close().catch(() => {});
    await fs.unlink(pendingPath).catch(() => {});
    await fs.unlink(rowPath).catch(() => {});
  }
}
