import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Runs untrusted function code in a child Node process under the permission model:
 * no filesystem beyond the function's own file, no subprocesses, no workers, no native addons,
 * an empty environment, a heap cap and a wall-clock kill.
 *
 * Outbound network access cannot be turned off in Node 22, so egress-guard.mjs narrows it from inside the process: fetch() refuses private
 * and local addresses (pinned against DNS tricks, re-checked on redirects), and modules that open sockets are not importable. That is defence in
 * depth, not isolation: for untrusted tenants also run this on a host with no route to internal services, or replace this module with a
 * Deno/gVisor/Firecracker runner behind the same interface.
 */

const RUNNER = fileURLToPath(new URL("./function-runner.mjs", import.meta.url));
const GUARD = fileURLToPath(new URL("./egress-guard.mjs", import.meta.url));
const MAX_STDOUT = 8 * 1024 * 1024;

export type Invocation = {
  ref: string;
  name: string;
  version: number;
  source: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Buffer;
  env: Record<string, string>;
  timeoutMs: number;
  memoryMb?: number;
  /** Outbound network policy. "public" (default) refuses private and local destinations except those listed in `allow` (host:port); "open" does not restrict addresses; "off" installs no guard at all, leaving only the permission model (for testing that layer on its own). */
  egress?: { mode: "public" | "open" | "off"; allow?: string[] };
};
export type Result = { status: number; headers: [string, string][]; body: Buffer };

export class FunctionError extends Error {
  constructor(readonly kind: "timeout" | "crash" | "output", message: string, readonly stderr = "") {
    super(message);
  }
}

/** Parse-check a module without running it. Returns an error message, or null when the syntax is valid. */
export async function checkSyntax(source: string): Promise<string | null> {
  return withSource(source, (file) => new Promise<string | null>((resolve, reject) => {
    const p = spawn(process.execPath, ["--permission", `--allow-fs-read=${file}`, "--max-old-space-size=128", "--check", file],
      { env: {}, stdio: ["ignore", "ignore", "pipe"], timeout: 10_000, killSignal: "SIGKILL" });
    p.once("error", reject);
    let err = "";
    p.stderr.on("data", (d: Buffer) => { if (err.length < 4096) err += d.toString().slice(0, 4096 - err.length); });
    p.on("close", (code) => resolve(code === 0 ? null : (err.split("\n").find((l) => /Error/.test(l)) ?? "syntax error").slice(0, 300)));
  }));
}

export async function runFunction(inv: Invocation): Promise<Result> {
  return withSource(inv.source, (file) => execute(inv, file));
}

async function withSource<T>(source: string, use: (file: string) => Promise<T>): Promise<T> {
  // Versions restart after deletion. Never share a writable path between invocations.
  // Resolve the temporary base before granting access to the individual file.
  const dir = await mkdtemp(join(await realpath(tmpdir()), "baas-fn-"));
  try {
    const file = join(dir, "handler.mjs");
    await writeFile(file, source, { flag: "wx", mode: 0o400 });
    return await use(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function execute(inv: Invocation, file: string): Promise<Result> {
  const child = spawn(
    process.execPath,
    ["--permission", `--allow-fs-read=${file}`, `--allow-fs-read=${RUNNER}`, `--allow-fs-read=${GUARD}`, `--max-old-space-size=${inv.memoryMb ?? 128}`, RUNNER],
    { env: {}, stdio: ["pipe", "pipe", "pipe"] },
  );
  return new Promise<Result>((resolve, reject) => {
    const out: Buffer[] = [];
    let outLen = 0;
    let err = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new FunctionError("timeout", `function exceeded ${inv.timeoutMs}ms`)));
    }, inv.timeoutMs);
    child.stdout.on("data", (d: Buffer) => {
      outLen += d.length;
      if (outLen > MAX_STDOUT) {
        child.kill("SIGKILL");
        finish(() => reject(new FunctionError("output", "function output too large")));
      } else out.push(d);
    });
    child.stderr.on("data", (d: Buffer) => {
      if (err.length < 4096) err += d.toString().slice(0, 4096 - err.length);
    });
    child.on("error", (e) => finish(() => reject(new FunctionError("crash", e.message))));
    child.on("close", (code) =>
      finish(() => {
        if (code !== 0) return reject(new FunctionError("crash", `function exited with code ${code}`, err));
        try {
          const r = JSON.parse(Buffer.concat(out).toString("utf8")) as { status: number; headers: [string, string][]; body: string };
          resolve({ status: r.status, headers: r.headers, body: Buffer.from(r.body, "base64") });
        } catch {
          reject(new FunctionError("crash", "function produced no valid response", err));
        }
      }),
    );
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ file, method: inv.method, url: inv.url, headers: inv.headers, body: inv.body.toString("base64"), env: inv.env, egress: inv.egress ?? { mode: "public" }, egressGuard: GUARD }));
  });
}
