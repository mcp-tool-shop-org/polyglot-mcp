import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { expect, it } from "vitest";

// Keep stdin open. Closing it would also let a mistakenly started server exit.
async function invoke(args: string[]) {
  const child = spawn(process.execPath, [resolve("dist/index.js"), ...args], { timeout: 10_000 });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const [status, signal] = await once(child, "close");
  expect(signal).toBeNull();
  return { status, stdout, stderr };
}

it.each(["--help", "-h"])("answers %s without waiting for EOF", async (flag) => {
  const result = await invoke([flag]);
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain("Usage: polyglot-mcp");
  expect(result.stdout).toContain("compass --help");
}, 15_000);

it.each(["--bad-flag", "compas", ""])("rejects %j before starting stdio", async (arg) => {
  const result = await invoke([arg]);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Usage: polyglot-mcp");
}, 15_000);

it("rejects extra arguments even after a recognized option", async () => {
  expect((await invoke(["--version", "extra"])).status).toBe(1);
}, 15_000);
