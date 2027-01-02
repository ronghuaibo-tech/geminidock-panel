import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";

function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

// Lamport's bakery algorithm, with one unique row per attempt. Symlink targets
// publish each row atomically. A live choosing row causes a quick retry. Dead
// rows can be removed safely because their random names are never reused.
// The directory remains in place, so cleanup cannot remove another owner's lock.
export async function withProcessLock(dataDir, name, fn) {
  const directory = path.join(dataDir, `.${name}.lock`);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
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
        const value = await fs.readlink(file);
        const ticket = Number(value);
        entries.push({ row: entry, ticket: Number.isSafeInteger(ticket) && ticket > 0 ? ticket : null });
      } catch (err) {
        // A disappearing row is finished. Any other unreadable live row must
        // conservatively block entry, including transient readlink errors.
        if (err?.code !== "ENOENT") entries.push({ row: entry, ticket: null });
      }
    }
    return entries;
  };
  await fs.symlink("choosing", rowPath);
  try {
    const current = await rows();
    const ticket = current.reduce((maximum, entry) => Math.max(maximum, entry.ticket || 0), 0) + 1;
    if (!Number.isSafeInteger(ticket)) return { acquired: false };
    await fs.symlink(String(ticket), pendingPath);
    await fs.rename(pendingPath, rowPath);
    const contenders = await rows();
    if (contenders.some((entry) => entry.row !== row &&
      (entry.ticket === null || entry.ticket < ticket || (entry.ticket === ticket && entry.row < row)))) {
      return { acquired: false };
    }
    return { acquired: true, value: await fn() };
  } finally {
    await fs.unlink(pendingPath).catch(() => {});
    await fs.unlink(rowPath).catch(() => {});
  }
}
