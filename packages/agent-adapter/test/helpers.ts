import { afterEach } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
export function cleanup(fn: () => void) { cleanups.push(fn); }

export function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "thechat-agent-"));
  cleanup(() => rmSync(cwd, { force: true, recursive: true }));
  copyFileSync(join(import.meta.dir, "claude.mjs"), join(cwd, "claude"));
  chmodSync(join(cwd, "claude"), 0o700);
  const file = join(cwd, "calls");
  const calls = () => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  return { cwd, calls };
}

export async function until<T>(probe: () => T | Promise<T>, timeout = 5000) {
  const end = Date.now() + timeout;
  do {
    const result = await probe();
    if (result) return result;
    await Bun.sleep(25);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${probe}`);
}
