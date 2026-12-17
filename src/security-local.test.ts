// Isolated regression cases. No databases, external clients, cryptographic keys or network listeners.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { handleRest, mapPgError, type RestRequest } from "./rest.js";
import { redirectAllowed, validSite, validRedirect } from "./redirects.js";
import { StorageService, signedObjectId } from "./storage.js";
import { listenHost } from "./platform.js";
import { ProjectAdmin } from "./admin-sql.js";
import { Members } from "./members.js";
import { UsageService, logPath } from "./usage.js";
import { AiAssistant } from "./ai/assistant.js";
import { ControlPlane } from "./control.js";
import { activeSessions, AuthService } from "./authsvc.js";
import { validEnv, migrateFunctionEnv, openEnv } from "./function-env.js";
import { RealtimeHub } from "./realtime.js";
import { mountBaseBackupRoutes, dashboardProject } from "./api.js";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiskStore } from "./blobs.js";
import { runFunction, checkSyntax } from "./sandbox.js";
import { FunctionService } from "./functions.js";
import { PitrService } from "./pitr.js";
import { PoolManager } from "./pools.js";
import { Readable } from "node:stream";
import pg from "pg";
import { BackupService } from "./backup.js";

const admin = { orgId: "org", role: "owner", tokenId: "actor" } as const;
const fake = (value: unknown) => value as never;

test("H8 maintenance contention skips work and releases the lock session on errors", async t => {
  let available = false, held = false, closed = 0, calls = 0;
  t.mock.method(pg.Client.prototype, "connect", async () => {});
  t.mock.method(pg.Client.prototype, "query", async (sql: string, args: string[]) => {
    if (sql.includes("restore_journal")) return { rowCount: Number(held) };
    assert.match(sql, /pg_try_advisory_lock/);
    assert.deepEqual(args, ["project"]);
    return { rows: [{ ok: available }] };
  });
  t.mock.method(pg.Client.prototype, "end", async () => { closed++; });
  const svc = new BackupService(fake({}), { dir: ".", controlUrl: "postgres://invalid.local/db", blobs: fake({}) });
  const run = () => svc.exclusive("project", async () => { calls++; throw new Error("cancelled"); });
  await assert.rejects(run(), { status: 409 });
  assert.equal(calls, 0);
  available = true;
  held = true;
  await assert.rejects(run(), /unfinished restore/);
  assert.equal(calls, 0);
  held = false;
  await assert.rejects(run(), /cancelled/);
  assert.equal(calls, 1);
  assert.equal(closed, 3);
});

test("H4 an unverified provider address cannot reach account linking", async () => {
  const auth = Object.create(AuthService.prototype) as AuthService;
  await assert.rejects(auth["oauthUser"]("project", fake({}), "fixture",
    fake({ email: "demo@example.invalid", emailVerified: false })), /Verify the address/);
});

test("H5 concurrent invocations and version reuse get their own source", async () => {
  const invoke = (label: string) => runFunction({ source: "export default () => new Response(" + JSON.stringify(label) + ")",
    name: "greeting", ref: "project", version: 1, method: "GET", url: "https://example.invalid/",
    headers: {}, body: Buffer.alloc(0), env: {}, timeoutMs: 5000, egress: { mode: "public" } });
  assert.equal(await checkSyntax("export default () => new Response()"), null);
  const responses = await Promise.all(["first", "second"].map(invoke));
  assert.deepEqual(responses.map(r => r.body.toString()), ["first", "second"]);
  assert.equal((await invoke("recreated")).body.toString(), "recreated");
});

test("H9 failed external cleanup leaves the purge retryable", async () => {
  let queries = 0;
  const ctl = Object.assign(Object.create(ControlPlane.prototype), { pool: {
    query: async () => { queries++; return { rows: [{ ref: "fixture", org_id: "org" }] }; },
  } }) as ControlPlane;
  await assert.rejects(ctl.purgeDeleted(0, async () => { throw new Error("offline"); }), /offline/);
  assert.equal(queries, 1);
});

test("H10 conflicting archive writes are rejected, identical retries are idempotent", async () => {
  let image: Buffer | undefined, digest: Buffer | undefined, writes = 0;
  const pitr = Object.assign(Object.create(PitrService.prototype), {
    control: { pool: { query: async (_sql: string, values: [string, string, Buffer]) => {
      digest ??= values[2];
      return { rowCount: Number(digest.equals(values[2])) };
    } } },
    store: {
      get: async () => image && { size: image.length, stream: Readable.from([image]) },
      put: async (_key: string, bytes: Buffer) => { image = bytes; writes++; },
    },
  }) as PitrService;
  const publish = (data: string) => pitr["publishWal"]("main", "fixture", Buffer.from(data));
  const pair = await Promise.allSettled([publish("abc"), publish("def")]);
  assert.deepEqual(pair.map(r => r.status), ["fulfilled", "rejected"]);
  await publish("abc");
  await assert.rejects(publish("def"), { status: 409 });
  assert.equal(writes, 1);
});

test("M6 historical function diagnostics are reduced to safe categories", async () => {
  const fn = new FunctionService(fake({ pool: { query: async () => ({
    rows: [{ at: new Date(0), name: "demo", note: "fixture message" }],
  }) } }), fake({}));
  assert.equal((await fn.logsFor("project"))[0]?.note, "function error");
});

test("H7/M11 pooled connections reset after rollback and are discarded after deadline", async () => {
  let destroyed = false;
  const queries: string[] = [];
  const c = Object.assign(new EventEmitter(), { query: async (sql: string) => { queries.push(sql); return { rowCount: 1 }; },
    release: (broken: boolean) => { destroyed = broken; } });
  const pm = Object.assign(Object.create(PoolManager.prototype), { opts: {}, cancel: async () => {},
    pool: async () => ({ pool: { connect: async () => c } }),
  }) as PoolManager;
  const role = { role: "anon", claims: {} } as const;
  await assert.rejects(pm.withRole("fixture", role, async () => { throw new Error("abort"); }), /abort/);
  assert.deepEqual(queries.slice(-2), ["ROLLBACK", "DISCARD ALL"]);
  assert.equal(destroyed, false);
  await assert.rejects(pm.withRole("fixture", { ...role, timeoutMs: 1 },
    async () => new Promise(resolve => setTimeout(resolve, 20))), { status: 408 });
  assert.equal(destroyed, true);
});
const req: RestRequest = { ref: "project", role: "anon", claims: {}, query: {}, method: "POST", path: "items",
  headers: { accept: "application/vnd.pgrst.object+json", prefer: "return=representation" }, body: Buffer.from('{"n":1}') };

for (const method of ["POST", "PATCH", "DELETE", "RPC"]) {
  test("M4 " + method + " checks cardinality before commit", async () => {
    let committed = 0;
    let rows = 2;
    const pool = { async withRole(_ref: string, _role: unknown, fn: Function) {
      const out = await fn({ query: async (sql: string) => ({ rows: [sql.includes("aclexplode") ? { ok: true } : { body: '[{"n":1}]', n: rows }] }) });
      committed++;
      return out;
    } };
    const call = () => handleRest(fake(pool), { ...req, method: method === "RPC" ? "POST" : method,
      path: method === "RPC" ? "rpc/example" : "items", query: { id: "eq.1" } });
    assert.equal((await call()).status, 406);
    rows = 0;
    assert.equal((await call()).status, 406);
    assert.equal(committed, 0);
    rows = 1;
    assert.ok((await call()).status < 300);
    assert.equal(committed, 1);
  });
}

test("M5 error mapping preserves status and suppresses internal fields", () => {
  for (const [code, status] of Object.entries({ "23505": 409, "42501": 401, "42P01": 404, "22001": 400, "P0001": 400, other: 500 })) {
    const e = mapPgError({ code, message: "fixture", detail: "fixture", hint: "fixture" }, "anon");
    assert.equal(e.status, status);
    assert.equal(e.details, null);
    assert.equal(e.hint, null);
    assert.doesNotMatch(e.message, /fixture/);
  }
});

test("M9 canonical web origins, scoped paths, explicit app callbacks and transport", () => {
  const settings = { site_url: "https://site.example/home", redirect_urls: ["https://preview.example/team/*", "myapp://callback"] };
  for (const yes of ["https://site.example/account", "https://preview.example/team/page", "myapp://callback"])
    assert.ok(redirectAllowed(settings, yes));
  for (const no of ["https://preview.example/other", "http://site.example", "myapp://other", "https://site.example:9999"])
    assert.ok(!redirectAllowed(settings, no));
  assert.ok(validSite("http://localhost:3000"));
  assert.ok(!validSite("http://site.example"));
  assert.ok(!validRedirect("https://preview.example*"));
  assert.ok(!validRedirect("myapp://callback/*"));
});

test("H1/H2 settings validation and privileged key read authorization", async () => {
  assert.equal(validEnv({ A: null }), false);
  assert.equal(validEnv({ A: null }, true), true);
  const events: string[] = [];
  const ctl = Object.assign(Object.create(ControlPlane.prototype), {
    getProject: async () => ({}), pool: { query: async () => ({ rows: [{ anon_key: "public" }] }) },
    audit: async (_a: string, _o: string, action: string) => { events.push(action); },
    vault: { open: () => "fixture" },
  }) as ControlPlane;
  assert.deepEqual(await ctl.apiKeys(admin, "project"), { anon: "public" });
  await assert.rejects(ctl.apiKeys({ ...admin, role: "developer" }, "project", true), /admin/);
  assert.equal(events.length, 0);
  await ctl.apiKeys(admin, "project", true);
  assert.deepEqual(events, ["project.service_key.read"]);
});

test("H3 session ownership rejects a mismatched subject and missing records", async () => {
  const claims = { sub: "user", session_id: "00000000-0000-0000-0000-000000000001" };
  const check = await activeSessions(fake({ query: async () => ({ rows: [{ session_id: claims.session_id, user_id: claims.sub }] }) }), [claims]);
  assert.ok(check(claims));
  assert.ok(!check({ ...claims, sub: "another" }));
  assert.ok(!check({ sub: claims.sub }));
  assert.ok(!(await activeSessions(fake({ query: async () => ({ rows: [] }) }), [claims]))(claims));
});

test("H6 proposal planning retains the selected role, peer cluster and read-only mode", async () => {
  let role;
  const pm = { withRole: async (_r: string, ctx: any, fn: Function) => {
    role = ctx.role;
    assert.ok(ctx.readOnly);
    return fn({ query: async () => { throw { code: "42501", message: "fixture" }; } }, { clusterId: "local" });
  } };
  const ai = new AiAssistant(fake({ pool: { query: async () => ({ rowCount: 1 }) } }), fake(pm), undefined);
  const result = await ai["validate"]("project", { type: "anon", role: "anon", label: "visitor", claims: {}, clusterId: "local" }, "select 1");
  assert.equal(role, "anon");
  assert.equal(result.status, "unchecked");
  assert.doesNotMatch(JSON.stringify(result), /fixture/);
});

test("H7 implicit RPC grant rejection stops before invocation", async () => {
  let calls = 0;
  const pm = { withRole: async (_ref: string, _ctx: unknown, fn: Function) => fn({
    query: async () => { calls++; return { rows: [{ ok: false }] }; },
  }) };
  assert.equal((await handleRest(fake(pm), { ...req, path: "rpc/item" })).status, 404);
  assert.equal(calls, 1);
});

test("M8 last owner check follows the organization lock and rolls back", async () => {
  const calls: string[] = [];
  const c = Object.assign(new EventEmitter(), { release() {}, async query(sql: string) {
    calls.push(sql);
    return { rows: [{ id: "only", role: "owner" }] };
  } });
  const members = new Members(fake({ pool: { connect: async () => c } }));
  await assert.rejects(members.remove(admin, "only"), /one owner/);
  await assert.rejects(members.setRole(admin, "only", "admin"), /one owner/);
  assert.match(calls[1]!, /organizations.*FOR UPDATE/);
  assert.match(calls[2]!, /members.*FOR UPDATE/);
  assert.equal(calls.filter(x => x === "ROLLBACK").length, 2);
  assert.ok(!calls.some(x => /^(DELETE|UPDATE)/.test(x)));
});

test("M10 simultaneous admissions spend one shared lease and daily block", async () => {
  const calls: string[] = [];
  const usage = new UsageService(fake({ pool: { async query(sql: string) {
    calls.push(sql);
    return { rows: [{ n: 2 }] };
  } } }), "postgres://invalid.local/db", undefined, () => 100);
  const admit = () => usage.admit("project", fake({ plan: "free" }), fake({}));
  await Promise.all([admit(), admit()]);
  assert.equal(calls.length, 2);
  assert.match(calls[0]!, /baas_take_tokens/);
  assert.match(calls[1]!, /baas_claim_day/);
  await admit();
  assert.equal(calls.length, 4);
});

test("M10 admission fails closed when the shared ledger is unavailable", async () => {
  const usage = Object.assign(Object.create(UsageService.prototype), {
    takeShared: async () => { throw new Error("unavailable"); },
  }) as UsageService;
  await assert.rejects(usage.admit("project", fake({ plan: "free" }), fake({})), { status: 503 });
});

const oldId = "00000000-0000-0000-0000-000000000001", nextId = "00000000-0000-0000-0000-000000000002";
const ctx = fake({ ref: "project", project: {}, who: { role: "authenticated", claims: { sub: "user" } } });
function storage(total = 5, fail = false) {
  const events: string[] = [];
  const c = { async query(sql: string) {
    events.push(sql);
    if (sql.includes("storage.buckets")) return { rows: [{ id: "bucket" }] };
    if (sql.includes("sum(size)")) return { rows: [{ n: total }] };
    return { rows: [{ id: sql.includes("INSERT") ? nextId : oldId, size: "5" }] };
  } };
  const pm = { withRole: async (_r: string, _ctx: unknown, work: Function) => {
    const result = await work(c);
    if (fail && result?.id === nextId) throw new Error("commit failed");
    return result;
  } };
  const blobs = { put: async (key: string) => events.push("put " + key), delete: async (key: string) => events.push("delete " + key),
    get: async () => ({ stream: "fixture" }) };
  const svc = new StorageService(fake(pm), { blobs: fake(blobs), limits: () => ({ totalBytes: 5, fileSize: 5 }) });
  return { events, svc };
}

test("M1 shared object response always disables caching", async () => {
  const { svc } = storage();
  const headers = new Map();
  const reply = { header(k: string, v: string) { headers.set(k,v); return this; }, send() {} };
  await svc.download(ctx, fake(reply), "bucket", "item");
  assert.equal(headers.get("cache-control"), "private, no-store");
});

test("M2 cleanup protects committed objects and retries failed blob deletion", async () => {
  const deleted: string[] = [], forgotten: string[] = [];
  const cleanup = { async query(sql: string, args: [string, string[]]) {
    if (sql.startsWith("DELETE")) forgotten.push(...args[1]);
    return { rows: [oldId, nextId].map(object_id => ({ ref: "project", object_id })) };
  } };
  const pm = { withRole: async (_ref: string, _ctx: unknown, work: Function) => work({
    query: async (_sql: string, args?: string[]) => ({ rowCount: args?.[0] === oldId ? 1 : 0 }),
  }) };
  const blobs = { async delete(key: string) {
    deleted.push(key);
    if (deleted.length === 1) throw new Error("offline");
  } };
  const svc = new StorageService(fake(pm), { cleanup: fake(cleanup), blobs: fake(blobs) });
  await svc.reconcile();
  assert.deepEqual(forgotten, [oldId]);
  await svc.reconcile();
  assert.deepEqual(deleted, Array(2).fill(svc.key("project", nextId)));
  assert.ok(forgotten.includes(nextId));
});

test("M2 failed replacement leaves previous bytes alone", async () => {
  const { events, svc } = storage(5, true);
  await assert.rejects(svc.upload(ctx, "bucket", "item", Buffer.from("12345"), "text/plain", true), /commit failed/);
  assert.ok(events.some(e => e.startsWith("put ") && e.endsWith(nextId)));
  assert.ok(!events.some(e => e.startsWith("delete ") || e.endsWith(oldId)));
});

test("M3 checks the new total under a transaction lock before publishing", async () => {
  for (const total of [5, 6]) {
    const { events, svc } = storage(total);
    const upload = svc.upload(ctx, "bucket", "item", Buffer.from("12345"), "text/plain", true);
    if (total === 5) assert.equal((await upload).Id, nextId);
    else await assert.rejects(upload, { status: 413 });
    const lock = events.findIndex(e => e.includes("advisory_xact_lock"));
    assert.ok(lock >= 0 && lock < events.findIndex(e => e.includes("INSERT")));
    assert.equal(events.some(e => e.startsWith("put ")), total === 5);
  }
});

test("H1 migration validates the vault first and binds each write to both project and name", async () => {
  const memory = new Map<string, string>();
  const vault = fake({
    seal(value: string, scope: string) { memory.set(scope, value); return scope; },
    open(handle: string, scope: string) {
      if (handle !== scope) throw new Error("wrong context");
      return memory.get(scope);
    },
  });
  let rows = [{ ref: "a", jwt_secret_enc: "wrong", env: { LABEL: "sample", BLANK: "" } }];
  let saved: Record<string, string> | undefined, validated = false;
  const client = fake({ async query(sql: string, args: string[]) {
    if (sql.includes("function_env_enc =")) { saved = JSON.parse(args[1]!); rows = []; }
    if (sql.includes("VALIDATE CONSTRAINT")) validated = true;
    return { rows };
  } });
  await assert.rejects(migrateFunctionEnv(client, vault), /wrong context/);
  assert.equal(saved, undefined);
  assert.equal(validated, false);
  rows[0]!.jwt_secret_enc = "a";
  await migrateFunctionEnv(client, vault);
  assert.ok(validated);
  const env = saved as unknown as Record<string, string>;
  assert.deepEqual(openEnv(vault, "a", env), { LABEL: "sample", BLANK: "" });
  assert.throws(() => openEnv(vault, "b", env), /wrong context/);
  assert.throws(() => openEnv(vault, "a", { OTHER: env.LABEL! }), /wrong context/);
  const ctl = Object.create(ControlPlane.prototype) as ControlPlane;
  const row = { settings: { function_env: {}, function_env_enc: env, function_env_patch: {} }, env_names: ["LABEL"] };
  assert.deepEqual(ctl["publicSettings"](admin, row), { function_env_keys: ["LABEL"] });
  assert.deepEqual(ctl["publicSettings"]({ ...admin, role: "developer" }, row), {});
});

test("H2 ordinary project resolution excludes service key material", async () => {
  const ctl = Object.assign(Object.create(ControlPlane.prototype), {
    clusters: { adminUrl: async () => "" }, vault: { open: () => "fixture" },
    pool: { async query(sql: string) {
      assert.doesNotMatch(sql, /service_key/);
      return { rows: [{ status: "active", jwt_secret_enc: "fixture" }] };
    } },
  }) as ControlPlane;
  const project = await ctl.resolve("a".repeat(20));
  assert.deepEqual(Object.keys(project!.secrets!).sort(), ["anonKey", "dbPassword", "jwtSecret"]);
});

test("H3 Realtime closes missing and expired sessions and fails closed on lookup errors", async () => {
  const closed: number[] = [];
  let pings = 0, offline = false;
  const id = "00000000-0000-0000-0000-000000000001";
  const hub = Object.assign(Object.create(RealtimeHub.prototype), {
    pm: { active: async () => true, withRole: async (_ref: string, _ctx: unknown, fn: Function) => {
      if (offline) throw new Error("unavailable");
      return fn({ query: async () => ({ rows: [{ session_id: id, user_id: "live" }] }) });
    } },
    feeds: new Map([["p", { ref: "p", conns: ["live", "missing", "expired"].map(sub => ({
      role: "authenticated", claims: { sub, session_id: id, exp: sub === "expired" ? 0 : Number.MAX_SAFE_INTEGER },
      alive: true, ws: { close: (code: number) => closed.push(code), ping: () => pings++ },
    })) }]]),
  }) as RealtimeHub;
  await hub["sweep"]();
  assert.deepEqual(closed, [4001, 4001]);
  assert.equal(pings, 1);
  offline = true;
  await hub["sweep"]();
  assert.equal(closed.length, 5);
});

test("H6 withdrawn service approval stops before acquiring a project connection", async () => {
  let opened = false;
  const ai = new AiAssistant(fake({ pool: { query: async (_sql: string, args: unknown[]) => {
    assert.deepEqual(args, ["p", "main", true]);
    return { rowCount: 0 };
  } } }), fake({ withRole() { opened = true; } }), undefined);
  await assert.rejects(ai.schemaText("p", { type: "service", role: "baas_ai_reader", claims: {}, label: "fixture", clusterId: "main" }), { status: 409 });
  assert.equal(opened, false);
});

for (const outcome of ["success", "lost acknowledgement", "restore error"]) {
  test("H8 journal and retained copies on " + outcome, async t => {
    const events: string[] = [];
    const url = "postgres://invalid.local/db";
    t.mock.method(pg.Client.prototype, "connect", async () => {});
    t.mock.method(pg.Client.prototype, "end", async () => {});
    t.mock.method(pg.Client.prototype, "query", async function (this: pg.Client, sql: string) {
      const main = this.database === "db";
      events.push((main ? "admin " : "stage ") + sql);
      if (main && sql === "COMMIT" && outcome === "lost acknowledgement") throw new Error("offline");
      if (sql.startsWith("SELECT datname")) return { rows: [{ datname: "proj_p", oid: 1 }, { datname: "proj_p_restore", oid: 2 }] };
      return { rows: [{ oid: 1, ok: true }], rowCount: 0 };
    });
    const ctl = fake({ query: async (sql: string, args: unknown[]) => {
      events.push(sql);
      if (sql.includes("previous_oid")) assert.deepEqual(args, ["p", 1, 2]);
      return { rowCount: 1 };
    } });
    const backup = new BackupService(fake({ clusters: { adminUrl: async () => url }, audit: async () => {} }),
      { dir: ".", controlUrl: url, blobs: fake({}) });
    backup["run"] = async () => { if (outcome === "restore error") throw new Error("aborted"); };
    const run = () => backup.swapIn("p", "unused", admin, "backup.restore", {}, "main", ctl);
    if (outcome === "success") await run();
    else await assert.rejects(run(), outcome === "restore error" ? /before publication/ : /uncertain/);
    const pos = (prefix: string) => events.findIndex(s => s.startsWith(prefix));
    assert.ok(pos("INSERT INTO restore_journal") >= 0 && pos("INSERT INTO restore_journal") < pos("admin CREATE DATABASE"));
    if (outcome !== "restore error") {
      assert.ok(pos("stage TRUNCATE auth.refresh_tokens") > 0);
      assert.ok(pos("UPDATE restore_journal SET phase='publishing'") > pos("stage TRUNCATE auth.refresh_tokens"));
      assert.ok(pos("admin COMMIT") > pos("UPDATE restore_journal SET phase='publishing'"));
    }
    if (outcome === "lost acknowledgement") {
      assert.equal(pos("admin DROP DATABASE"), -1);
      assert.equal(pos("DELETE FROM restore_journal"), -1);
    } else {
      assert.ok(pos("admin DROP DATABASE") >= 0);
      assert.ok(pos("DELETE FROM restore_journal") > pos("admin DROP DATABASE"));
    }
  });
}

test("H10 an acknowledged write with missing bytes cannot count as archived", async () => {
  const pitr = Object.assign(Object.create(PitrService.prototype), {
    control: { pool: { query: async () => ({ rowCount: 1 }) } },
    store: { get: async () => null, put: async () => {} },
  }) as PitrService;
  await assert.rejects(pitr["publishWal"]("main", "fixture", Buffer.from("sample")), { status: 503 });
});

test("M12 project roles cannot start a cluster backup and operator approval precedes work", async () => {
  const routes = new Map<string, Function>();
  const jobs: string[] = [];
  let approved = false;
  mountBaseBackupRoutes(fake({ post: (url: string, handler: Function) => routes.set(url, handler) }),
    fake({ takeBaseBackup: async (id: string) => { jobs.push(id); } }), async req => req,
    () => { if (!approved) throw new Error("operator required"); });
  const [project, cluster] = [...routes.values()];
  for (const role of ["owner", "admin", "developer"]) {
    await assert.rejects(project!({ role }), { status: 403 });
    await assert.rejects(cluster!({ role }), /operator required/);
  }
  assert.deepEqual(jobs, []);
  approved = true;
  await cluster!({ params: { id: "main" } }, { code: (n: number) => { assert.equal(n, 201); return { send() {} }; } });
  assert.deepEqual(jobs, ["main"]);
});

test("M6 request categories omit object paths, account IDs and query details on repeated reads", () => {
  for (const url of ["/storage/v1/object/bucket/sample", "/auth/v1/admin/users/sample", "/rest/v1/items?q=sample", "/other/sample"]) {
    assert.doesNotMatch(logPath(url), /sample/);
    assert.equal(logPath(logPath(url)), logPath(url));
  }
});

test("M13 direct package versions match the lock and registry entries carry integrity metadata", async () => {
  const read = async (file: string) => JSON.parse(await readFile(new URL("../" + file, import.meta.url), "utf8"));
  const manifest = await read("package.json"), lock = await read("package-lock.json");
  for (const group of ["dependencies", "devDependencies"]) {
    assert.deepEqual(manifest[group], lock.packages[""][group]);
    for (const [name, version] of Object.entries(manifest[group]))
      assert.equal(version, lock.packages["node_modules/" + name].version, name);
  }
  for (const [name, item] of Object.entries<{ integrity?: string }>(lock.packages))
    if (name) assert.match(item.integrity ?? "", /^sha512-/, name);
});

test("H4 changing a managed email clears prior confirmation and unused links", async () => {
  const statements: string[] = [];
  const svc = Object.assign(Object.create(AuthService.prototype), {
    db: async (_ref: string, work: Function) => work({ query: async (sql: string) => {
      statements.push(sql);
      return { rows: [{ tokens: true, id: "person", email: "new@example.invalid" }] };
    } }),
  }) as AuthService;
  await svc.adminUpdate("p", oldId, { email: "new@example.invalid" });
  assert.match(statements[0]!, /email_confirmed_at = CASE/);
  assert.ok(statements.some(s => s.startsWith("UPDATE auth.one_time_tokens")));
  assert.ok(statements.some(s => s.startsWith("UPDATE auth.refresh_tokens")));
});

test("H7 successful transactions discard the connection if session reset fails", async () => {
  const released: boolean[] = [];
  const c = Object.assign(new EventEmitter(), {
    async query(sql: string) { if (sql === "DISCARD ALL") throw new Error("reset failed"); return { rowCount: 1 }; },
    release: (discard: boolean) => released.push(discard),
  });
  const pm = Object.assign(Object.create(PoolManager.prototype), { opts: {},
    pool: async () => ({ pool: { connect: async () => c } }),
  }) as PoolManager;
  assert.equal(await pm.withRole("p", { role: "authenticated", claims: {} }, async () => 1), 1);
  assert.deepEqual(released, [true]);
});

test("H9 a stale purge candidate is skipped under the maintenance lock", async () => {
  let locked = false, removed = false;
  const ctl = Object.assign(Object.create(ControlPlane.prototype), { pool: {
    query: async (sql: string) => {
      if (sql.startsWith("SELECT 1")) { assert.ok(locked); return { rowCount: 0 }; }
      assert.match(sql, /restore_journal/);
      return { rows: [{ ref: "fixture", org_id: "org" }] };
    },
  } }) as ControlPlane;
  assert.deepEqual(await ctl.purgeDeleted(0, async () => { removed = true; }, async (_ref, work) => {
    locked = true;
    await work();
  }), []);
  assert.equal(removed, false);
});

test("H11 bare listener defaults to loopback even with blank configuration", () => {
  for (const host of [undefined, "", " "]) assert.equal(listenHost(host), "127.0.0.1");
  assert.equal(listenHost("::1"), "::1");
});

test("M1 signed downloads require a matching path and object version", () => {
  const claim = { role: "storage_signed", url: "docs/file", object_id: oldId };
  assert.equal(signedObjectId(claim, "docs", "file"), oldId);
  assert.throws(() => signedObjectId(claim, "other", "file"), { status: 400 });
  assert.throws(() => signedObjectId({ ...claim, object_id: undefined }, "docs", "file"), { status: 400 });
  assert.throws(() => signedObjectId(null, "docs", "file"), { status: 400 });
});

test("M1 public object lookup applies visibility in one query before fetching bytes", async () => {
  let handler: Function | undefined, visible = false, reads = 0;
  const pm = { withRole: async (_ref: string, _role: unknown, run: Function) => run({ query: async (sql: string) => {
    assert.match(sql, /JOIN storage.buckets/);
    assert.match(sql, /WHERE b.public/);
    return { rows: visible ? [{ id: oldId, size: "1" }] : [] };
  } }) };
  const svc = new StorageService(fake(pm), { blobs: fake({ get: async () => { reads++; return { stream: "x" }; } }) });
  svc.mount(fake({ post() {}, put() {}, delete() {}, route() {}, get(path: string, fn: Function) {
    if (path.includes("/public/")) handler = fn;
  } }), fake({ withCtx: (_a: unknown, _b: unknown, fn: Function) => fn(ctx) }));
  const headers = new Map();
  const read = () => handler!({ params: { bucket: "docs", "*": "file" } },
    { header(k: string, v: string) { headers.set(k, v); return this; }, send() {} });
  visible = true;
  await read();
  assert.equal(headers.get("cache-control"), "private, no-store");
  visible = false;
  await assert.rejects(read(), { status: 404 });
  assert.equal(reads, 1);
});

test("M4 minimal singular responses still roll back before commit", async () => {
  let committed = 0;
  const pool = { async withRole(_ref: string, _role: unknown, run: Function) {
    const result = await run({ query: async (sql: string) => {
      assert.match(sql, /RETURNING 1/);
      return { rows: [{ n: 2, body: "[]" }] };
    } });
    committed++;
    return result;
  } };
  for (const method of ["POST", "PATCH", "DELETE"]) {
    const out = await handleRest(fake(pool), { ...req, method, query: { id: "eq.1" },
      headers: { ...req.headers, prefer: "return=minimal" } });
    assert.equal(out.status, 406);
  }
  assert.equal(committed, 0);
});

test("M5 management SQL errors expose only a code and numeric position", async () => {
  const sql = new ProjectAdmin(fake({ withRole: async () => {
    throw { code: "42703", position: "fixture", message: "private diagnostic", detail: "fixture" };
  } }));
  await assert.rejects(sql.run("p", "select 1"), { status: 400, message: "Database rejected statement (42703)" });
});

test("M7 legacy state is removed without reading it and switched sessions reject late responses", async () => {
  const { clearLegacyState, newDrafts, responseGuard } = await import(new URL("../dashboard/session.js", import.meta.url).href);
  const removed: string[] = [];
  const store = { removeItem: (name: string) => removed.push(name) };
  clearLegacyState(store, store);
  assert.deepEqual(removed, ["baas.token", "baas.sql.history", "baas.sql.prefill", "baas.ai.prefill"]);
  const state = { token: 1 };
  let drafts = newDrafts();
  const first = responseGuard(state, () => drafts);
  first();
  drafts.history.push("sample");
  drafts = newDrafts();
  assert.deepEqual(drafts.history, []);
  assert.throws(first, /session changed/);
  const second = responseGuard(state, () => drafts);
  state.token = 2;
  assert.throws(second, /session changed/);
});

test("M8 stale member authority rolls back and a broken rollback retires the client", async () => {
  let discarded = false;
  const c = Object.assign(new EventEmitter(), { release(broken: boolean) { discarded = broken; }, async query(sql: string) {
    if (sql === "ROLLBACK") throw new Error("offline");
    assert.doesNotMatch(sql, /^(DELETE|UPDATE)/);
    return { rows: [{ id: "actor", role: "developer" }, { id: "other", role: "owner" }] };
  } });
  const members = new Members(fake({ pool: { connect: async () => c } }));
  await assert.rejects(members.remove({ ...admin, memberId: "actor" }, "other"), { status: 403 });
  assert.ok(discarded);
});

test("M9 auth callback selection applies changed configuration and ignores invalid defaults", () => {
  const auth = Object.create(AuthService.prototype) as AuthService;
  const target = "https://app.example/team/done";
  const project = { settings: { site_url: "http://app.example", redirect_urls: ["https://app.example/team/*"] } };
  assert.equal(auth["redirectFor"](fake(project), undefined), null);
  assert.equal(auth["redirectFor"](fake(project), target), target);
  project.settings.redirect_urls = [];
  assert.throws(() => auth["redirectFor"](fake(project), target), { status: 400 });
});

test("M10 concurrent waiters share a failed claim and subsequent requests can recover", async () => {
  let count = 0;
  const usage = new UsageService(fake({ pool: { async query() {
    if (++count === 1) throw new Error("offline");
    return { rows: [{ n: 1 }] };
  } } }), "postgres://invalid.local/db");
  const call = () => usage.admit("p", fake({ plan: "free" }), fake({}));
  await Promise.all([call(), call(), call()].map(p => assert.rejects(p, { status: 503 })));
  assert.equal(count, 1);
  await call();
  assert.equal(count, 3);
});

test("M2/H9 disk replacement survives an aborted commit and purge preserves another project", async t => {
  const root = await mkdtemp(join(tmpdir(), "baas-storage-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const blobs = new DiskStore(root);
  const candidates = new Set<string>();
  const cleanup = { async query(sql: string, args?: [string, string[]]) {
    if (sql.startsWith("INSERT")) args![1].forEach(id => candidates.add(id));
    if (sql.startsWith("DELETE")) args?.[1]?.forEach(id => candidates.delete(id));
    return { rows: [...candidates].map(object_id => ({ ref: "project", object_id })) };
  } };
  const pm = { async withRole(_ref: string, _ctx: unknown, work: Function) {
    const out = await work({ async query(sql: string, values?: unknown[]) {
      if (sql.includes("storage.buckets")) return { rows: [{}] };
      if (sql.includes("sum(size)")) return { rows: [{ n: 3 }] };
      if (sql.startsWith("SELECT 1")) return { rowCount: Number(values?.[0] === oldId) };
      return { rows: [{ id: sql.includes("INSERT") ? nextId : oldId }] };
    } });
    if (out?.id === nextId) throw new Error("commit aborted");
    return out;
  } };
  const svc = new StorageService(fake(pm), { blobs, cleanup: fake(cleanup) });
  const original = svc.key("project", oldId), candidate = svc.key("project", nextId);
  const other = svc.key("project2", oldId);
  await blobs.put(original, Buffer.from("old"));
  await blobs.copy(original, other);
  await assert.rejects(svc.upload(ctx, "docs", "file", Buffer.from("new"), "text/plain", true), /aborted/);
  assert.equal(await blobs.exists(candidate), true);
  await svc.reconcile();
  assert.equal(await blobs.exists(candidate), false);
  assert.equal(candidates.size, 0);
  const read = async (key: string) => {
    const file = await blobs.get(key);
    assert.ok(file);
    let data = "";
    for await (const chunk of file.stream) data += chunk;
    return data;
  };
  assert.equal(await read(original), "old");
  await svc.purgeProject("project");
  assert.equal(await blobs.exists(original), false);
  assert.equal(await read(other), "old");
});

test("M3 copy checks the full project quota before copying any bytes", async () => {
  let copy: Function | undefined, copied = 0, total = 6;
  const queries: string[] = [];
  const pm = { async withRole(_ref: string, _role: unknown, run: Function) {
    return run({ async query(sql: string) {
      queries.push(sql);
      if (sql.includes("sum(size)")) return { rows: [{ n: total }] };
      return { rows: [{ id: sql.includes("INSERT") ? nextId : oldId, size: "5" }] };
    } });
  } };
  const svc = new StorageService(fake(pm), { blobs: fake({ copy: async () => { copied++; } }),
    limits: () => ({ totalBytes: 5, fileSize: 5 }) });
  svc.mount(fake({ put() {}, delete() {}, route() {}, get() {}, post(path: string, fn: Function) {
    if (path.endsWith("/object/copy")) copy = fn;
  } }), fake({ withCtx: (_a: unknown, _b: unknown, fn: Function) => fn(ctx) }));
  const run = () => copy!({ body: Buffer.from(JSON.stringify({ bucketId: "docs", sourceKey: "file", destinationKey: "copy" })) }, { send() {} });
  await assert.rejects(run(), { status: 413 });
  assert.equal(copied, 0);
  assert.ok(queries.findIndex(s => s.includes("advisory_xact_lock")) >= 0);
  assert.ok(queries.indexOf("SET LOCAL ROLE service_role") > queries.findIndex(s => s.includes("INSERT")));
  total = 5;
  await run();
  assert.equal(copied, 1);
});

test("H2 scoped dashboard actions reject unrelated tenants, developers and stale project placement", async () => {
  let reads = 0;
  const project = { status: "active", org_id: "org", cluster_id: "main", moving_to: "" };
  const current = { ref: "p", orgId: "org", clusterId: "main" };
  const ctl = fake({ getProject: async () => { reads++; return project; } });
  const pm = fake({ active: async () => current });
  await assert.rejects(dashboardProject(ctl, pm, { ...admin, role: "developer" }, "p"), { status: 403 });
  assert.equal(reads, 0);
  assert.equal(await dashboardProject(ctl, pm, admin, "p"), current);
  await assert.rejects(dashboardProject(ctl, pm, { ...admin, orgId: "other" }, "p"), { status: 409 });
  current.clusterId = "moved";
  await assert.rejects(dashboardProject(ctl, pm, admin, "p"), { status: 409 });
  current.clusterId = "main";
  project.moving_to = "new";
  await assert.rejects(dashboardProject(ctl, pm, admin, "p"), { status: 409 });
});
