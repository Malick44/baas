import type { FastifyInstance, FastifyRequest } from "fastify";
import { HttpError } from "./control.js";
import type { ControlPlane } from "./control.js";
import { type Helpers, type Mountable } from "./gateway.js";
import { FunctionError, runFunction } from "./sandbox.js";

export type LogEntry = { at: string; name: string; status: number; ms: number; note?: string };
export type FunctionOptions = {
  /** Public origin of a project, e.g. http://<ref>.localhost:8081, given to functions as SUPABASE_URL. */
  publicUrl: (ref: string) => string;
  timeoutMs?: number;
  /** What functions may reach over the network: "public" (default) refuses private and local addresses, "open" does not restrict. A project's own URL is always allowed. */
  egress?: "public" | "open" | "off";
  /** Extra host:port destinations functions may reach even if they are on a private network. */
  egressAllow?: string[];
  perProject?: number;
  global?: number;
};

const SKIP_REQ_HEADERS = new Set(["host", "connection", "content-length", "transfer-encoding", "expect", "upgrade",
  "cookie", "proxy-authorization", "x-bootstrap-token", "x-archive-token", "apikey"]);
export function invocationInput(url: string, input: Record<string, string | string[] | undefined>, role: string) {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    const name = key.toLowerCase();
    if (value === undefined || SKIP_REQ_HEADERS.has(name) || (name === "authorization" && role === "service_role")) continue;
    headers[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  const target = new URL(url);
  for (const key of [...target.searchParams.keys()]) if (key.toLowerCase() === "apikey") target.searchParams.delete(key);
  return { headers, url: target.href };
}
const SKIP_RES_HEADERS = new Set(["connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "set-cookie"]);
const FAILURE_NOTES: Record<FunctionError["kind"], string> = {
  timeout: "function timed out", crash: "function crashed", output: "function output too large",
};

export class FunctionService implements Mountable {
  private running = new Map<string, number>();
  private total = 0;
  /** Writes in flight, in order, so a read right after an invocation sees it. */
  private writes: Promise<unknown> = Promise.resolve();
  private written = 0;

  constructor(private control: ControlPlane, private opts: FunctionOptions) {}

  /** The newest 200 invocations, from every node (oldest first). */
  async logsFor(ref: string, name?: string): Promise<LogEntry[]> {
    await this.writes;
    const r = await this.control.pool.query<{ at: Date; name: string; status: number | null; ms: number | null; note: string | null }>(
      `SELECT at, name, status, ms, note FROM function_logs WHERE ref = $1 AND ($2::text IS NULL OR name = $2) ORDER BY id DESC LIMIT 200`, [ref, name ?? null]);
    // Older records can include tenant-controlled stderr. Only display known failure categories.
    return r.rows.reverse().map((x) => ({
      at: x.at.toISOString(), name: x.name, status: x.status ?? 0, ms: x.ms ?? 0,
      ...(x.note ? { note: Object.values(FAILURE_NOTES).includes(x.note) ? x.note : "function error" } : {}),
    }));
  }

  private log(ref: string, e: Omit<LogEntry, "at">) {
    const at = new Date();
    this.writes = this.writes.then(async () => {
      await this.control.pool.query(`INSERT INTO function_logs (ref, at, name, status, ms, note)
        SELECT ref, $2, $3, $4, $5, $6 FROM projects WHERE ref=$1 AND status='active' FOR SHARE`, [ref, at, e.name, e.status, Math.round(e.ms), e.note ?? null]);
      if (++this.written % 25 === 0) await this.control.pool.query(`DELETE FROM function_logs WHERE ref = $1 AND id <= (SELECT id FROM function_logs WHERE ref = $1 ORDER BY id DESC OFFSET 200 LIMIT 1)`, [ref]);
    }).catch(() => {});
  }

  mount(app: FastifyInstance, { authenticate }: Helpers): void {
    const handler = async (req: FastifyRequest, reply: import("fastify").FastifyReply) => {
      const name = (req.params as { name: string }).name;
      const ref = req.projectRef!;
      const fn = /^[a-z0-9][a-z0-9-]{0,39}$/.test(name) ? await this.control.functionSource(ref, name) : null;
      // Authenticate first only when the project exists; unknown functions 404 either way.
      const ctx = await authenticate(req, { anonymous: fn ? !fn.verify_jwt : true });
      if (!fn) throw new HttpError(404, "function not found");
      if (fn.verify_jwt && ctx.who.role === "anon" && !req.headers.authorization && !req.headers.apikey) throw new HttpError(401, "missing authorization");

      const limit = this.opts.perProject ?? 4;
      if ((this.running.get(ref) ?? 0) >= limit || this.total >= (this.opts.global ?? 16)) throw new HttpError(429, "too many concurrent function invocations");
      this.running.set(ref, (this.running.get(ref) ?? 0) + 1);
      this.total++;
      const t0 = Date.now();
      try {
        const env: Record<string, string> = {
          ...fn.environment(),
          SUPABASE_URL: this.opts.publicUrl(ref),
          SUPABASE_ANON_KEY: ctx.project.secrets.anonKey,
        };
        // Also suppress any legacy override of the old platform-provided variable.
        delete env.SUPABASE_SERVICE_ROLE_KEY;
        const { headers, url } = invocationInput(`${this.opts.publicUrl(ref)}${req.url}`, req.headers, ctx.who.role);
        const out = await runFunction({
          ref, name, version: fn.version, source: fn.source, method: req.method, url, headers,
          body: (req.body as Buffer | undefined) ?? Buffer.alloc(0), env, timeoutMs: this.opts.timeoutMs ?? 10_000,
          egress: { mode: this.opts.egress ?? "public", allow: [new URL(this.opts.publicUrl(ref)).host, ...(this.opts.egressAllow ?? [])] },
        });
        for (const [k, v] of out.headers) if (!SKIP_RES_HEADERS.has(k.toLowerCase())) reply.header(k, v);
        this.log(ref, { name, status: out.status, ms: Date.now() - t0 });
        return reply.code(out.status).send(out.body);
      } catch (err) {
        if (err instanceof FunctionError) {
          this.log(ref, { name, status: err.kind === "timeout" ? 504 : 500, ms: Date.now() - t0, note: FAILURE_NOTES[err.kind] });
          throw new HttpError(err.kind === "timeout" ? 504 : 500, err.kind === "timeout" ? "function timed out" : "function error");
        }
        throw err;
      } finally {
        const left = (this.running.get(ref) ?? 1) - 1;
        if (left) this.running.set(ref, left);
        else this.running.delete(ref);
        this.total--;
      }
    };
    app.all("/functions/v1/:name", handler);
    app.all("/functions/v1/:name/*", handler);
  }
}
