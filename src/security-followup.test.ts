// Local-only tests. No listeners, credentials, network clients or running database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { migrate } from "./migrate.js";
import { ControlPlane } from "./control.js";
import { AuthService } from "./authsvc.js";
import { inspectorActive } from "./api.js";
import { RealtimeHub } from "./realtime.js";
import { invocationInput } from "./functions.js";
import { AiAssistant } from "./ai/assistant.js";
import { BackupService, verifyStoredBackup } from "./backup.js";
import { ClusterMover } from "./clusters.js";
import { PitrService, verifyRecoveryFile } from "./pitr.js";
import { PoolManager } from "./pools.js";
import { corsHeadersFor } from "./gateway.js";
import { DiskStore, PgStore } from "./blobs.js";
import { StorageService } from "./storage.js";
import { UsageService, logPath } from "./usage.js";
import { Members } from "./members.js";
import { handleRest } from "./rest.js";
import { redirectAllowed } from "./redirects.js";

const stub = (object: unknown) => object as never;
const ref = "p".repeat(20);
const actor = { role: "admin", tokenId: "actor", orgId: "org" } as const;
const fixture = "postgres://invalid.local/db";

test("H1 migration failure rolls back before recording success and retires a failed unlock", async () => {
  const existing = (await readdir(new URL("../migrations", import.meta.url))).filter(n => !n.startsWith("017_"));
  const calls: string[] = [];
  let retired = false;
  const c = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      calls.push(sql);
      if (sql.includes("pg_advisory_unlock")) throw new Error("offline");
      if (sql.includes("SELECT name FROM schema_migrations")) return { rows: existing.map(name => ({ name })) };
      if (sql.includes("SELECT s.ref")) return { rows: [{ ref, env: { LABEL: "synthetic" } }] };
      return { rows: [] };
    },
    release(broken: boolean) { retired = broken; },
  });
  await assert.rejects(migrate(stub({ connect: async () => c })), { message: "migration 017_function_env.sql failed" });
  assert.ok(calls.includes("ROLLBACK"));
  assert.ok(!calls.some(q => q.startsWith("INSERT INTO schema_migrations") || q === "COMMIT"));
  assert.ok(retired);
  assert.throws(() => ControlPlane.require(stub({ role: "unknown" }), "admin"), { status: 403 });
});

test("H2/M7 storage management paths stay project scoped and legacy automatic key calls are absent", async () => {
  const { storagePath } = await import(new URL("../dashboard/session.js", import.meta.url).href);
  assert.equal(storagePath(ref, "/storage/v1/object/files/report%201"), "/v1/projects/" + ref + "/storage/v1/object/files/report%201");
  assert.throws(() => storagePath(ref, "/other"));
  assert.throws(() => storagePath("", "/storage/v1/bucket"));
  const source = await (await import("node:fs/promises")).readFile(new URL("../dashboard/app.js", import.meta.url), "utf8");
  assert.equal(source.match(/await serviceKey\(/g)?.length, 1);
  assert.ok(source.includes("copyable(await serviceKey("));
});

test("H2/H3/M11 inspector ties access to the actor, project and cluster and stops on revocation", async () => {
  let valid = true;
  const ctl = stub({ pool: { query: async (sql: string, args: string[]) => {
    assert.deepEqual(args, ["actor", "org", ref, "main"]);
    assert.match(sql, /revoked_at IS NULL/);
    assert.match(sql, /must_change_password/);
    return { rowCount: Number(valid) };
  } } });
  const hub = new RealtimeHub(stub({}), { maxConnsPerProject: 1 });
  hub["subscribe"] = async conn => {
    conn.subs.set("inspector", { id: "inspector", table: "notes", events: new Set(["DELETE"]) });
  };
  const inspect = () => hub.inspect(ref, "notes", () => inspectorActive(ctl, actor, ref, "main"));
  const stream = inspect();
  assert.throws(inspect, { status: 429 });
  const feed = hub["feeds"].get(ref)!;
  const conn = [...feed.conns][0]!;
  const send = () => hub["deliver"](conn, conn.subs.get("inspector")!,
    { id: "1", table_name: "notes", schema_name: "public", op: "DELETE", pk: { id: 1 } });
  await send();
  assert.equal(JSON.parse(stream.read().toString()).event, "DELETE");
  valid = false;
  const closed = once(stream, "close");
  await send();
  await closed;
  assert.equal(stream.read(), null);
  assert.equal(hub["feeds"].size, 0);
  await hub.close();
});

test("H3 expired refresh handling commits family revocation without issuing another session", async () => {
  const queries: string[] = [];
  const auth = Object.assign(Object.create(AuthService.prototype), {
    ensure: async () => {}, db: async (_ref: string, run: Function) => {
      const result = await run({ query: async (sql: string) => {
        queries.push(sql);
        return { rows: [{ session_id: "family" }], rowCount: 0 };
      } });
      queries.push("commit");
      return result;
    },
  }) as AuthService;
  await assert.rejects(auth.refresh(ref, stub({}), {}), { errorCode: "refresh_token_not_found" });
  assert.match(queries[0]!, /FOR UPDATE OF u/);
  assert.match(queries[1]!, /7 days[\s\S]*30 days/);
  assert.match(queries[2]!, /WHERE session_id/);
  assert.equal(queries[3], "commit");
});

test("H4 stale email verification cannot issue a session after the address changes", async () => {
  const queries: string[] = [];
  let transactions = 0;
  const auth = Object.assign(Object.create(AuthService.prototype), {
    ensure: async () => {}, db: async (_ref: string, run: Function) => {
      transactions++;
      return run({ query: async (sql: string) => {
        queries.push(sql);
        if (sql.startsWith("SELECT u.id")) return { rows: [{ id: "user" }] };
        if (sql.startsWith("UPDATE auth.one_time")) return { rows: [{ user_id: "user", recipient: "former@example.invalid" }] };
        return { rows: [] };
      } });
    },
  }) as AuthService;
  await assert.rejects(auth.verify(ref, stub({}), { token: "unusable_fixture_input" }), { errorCode: "otp_expired" });
  assert.equal(transactions, 1);
  assert.match(queries[0]!, /recipient=u.email.*FOR UPDATE OF u/);
  assert.match(queries[1]!, /clock_timestamp/);
  assert.match(queries[2]!, /AND email =/);
  assert.equal(queries.length, 3);
});

test("H5 function inputs omit upstream authority and preserve ordinary caller headers", () => {
  const input = { Cookie: "sample", apikey: "sample", Authorization: "sample", "x-bootstrap-token": "sample", Accept: "text/plain" };
  const request = invocationInput("https://example.invalid/path?apikey=sample&lang=en", input, "service_role");
  assert.deepEqual(request, { url: "https://example.invalid/path?lang=en", headers: { accept: "text/plain" } });
  assert.equal(invocationInput(request.url, input, "authenticated").headers.authorization, "sample");
});

test("H6 enabling the reader does not silently select it", async () => {
  const ai = new AiAssistant(stub({}), stub({}), undefined);
  const resolve = (as: unknown, allowed: boolean) => ai["resolveIdentity"](stub({ ref, clusterId: "main" }), as, allowed);
  assert.equal((await resolve(undefined, true)).role, "anon");
  assert.equal((await resolve({ type: "service" }, true)).role, "baas_ai_reader");
  await assert.rejects(resolve({ type: "service" }, false), { status: 403 });
});

test("H7 unexpected database identities are retired before role selection or tenant work", async () => {
  let retired = false, ran = false;
  const queries: string[] = [];
  const c = Object.assign(new EventEmitter(), {
    async query(sql: string, args?: string[]) {
      queries.push(sql);
      if (sql.includes("pg_roles")) {
        assert.deepEqual(args!.slice(1), ["authenticator_" + ref, "proj_" + ref]);
        assert.match(sql, /rolsuper.*rolbypassrls/);
      }
      return { rowCount: 0 };
    }, release(discard: boolean) { retired = discard; },
  });
  const pm = Object.assign(Object.create(PoolManager.prototype), { pool: async () => ({ pool: { connect: async () => c } }) }) as PoolManager;
  await assert.rejects(pm.withRole(ref, { role: "anon", claims: {} }, async () => { ran = true; }), { status: 503 });
  assert.ok(retired && !ran);
  assert.ok(!queries.some(q => q.startsWith("SET LOCAL ROLE")));
  assert.equal(queries.at(-1), "ROLLBACK");
});

test("H8 an unavailable move lock cannot publish or clean up a destination", async () => {
  let claimed = false;
  const lock = { async query(sql: string) {
    assert.match(sql, /move_cleanup IS NULL/);
    claimed = true;
    throw new Error("lock unavailable");
  } };
  const mover = new ClusterMover(stub({ list: async () => [{ id: "new", status: "active", max_projects: null }], adminUrl: async () => fixture }),
    stub({ query: async () => ({ rows: [{ cluster_id: "main", status: "active", db_password_enc: "fixture" }] }) }),
    stub({ open: () => undefined }), stub({ exclusive: async (_r: string, work: Function) => work(lock) }), ".", async () => {}, () => {});
  await assert.rejects(mover.move(ref, "new"), /lock unavailable/);
  assert.ok(claimed);
});

test("H10 missing and mismatched archive digests fail before recovery", async t => {
  const root = await mkdtemp(join(tmpdir(), "baas-integrity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "fixture");
  await writeFile(path, "sample");
  const expected = createHash("sha256").update("sample").digest();
  await verifyRecoveryFile(path, expected);
  await assert.rejects(verifyRecoveryFile(path, null), { status: 409 });
  await writeFile(path, "changed");
  await assert.rejects(verifyRecoveryFile(path, expected), { status: 409 });
});

test("H11/M1 origin lookup failures withhold browser access and restrict caching by origin", async () => {
  const headers = { host: ref + ".example.invalid", origin: "https://site.example" };
  const opts = { domain: "example.invalid", settingsFor: async () => { throw new Error("offline"); } };
  const denied = await corsHeadersFor({ headers }, opts);
  assert.equal(denied["access-control-allow-origin"], undefined);
  assert.equal(denied.vary, "Origin");
  const allowed = await corsHeadersFor({ headers }, { ...opts, settingsFor: async () => ({ cors_origins: [headers.origin] }) });
  assert.equal(allowed["access-control-allow-origin"], headers.origin);
  assert.match(allowed["access-control-expose-headers"]!, /x-request-id/);
});

test("M2 delayed disk readers keep their original bytes after retirement", async t => {
  const root = await mkdtemp(join(tmpdir(), "baas-reader-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new DiskStore(root);
  await store.put("project/item", Buffer.from("original"));
  const file = await store.get("project/item");
  assert.ok(file);
  await store.delete("project/item");
  assert.equal(await store.get("project/item"), null);
  let result = "";
  for await (const chunk of file.stream) result += chunk;
  assert.equal(result, "original");
});

test("M2 incomplete chunk streams report failure", async () => {
  const pg = new PgStore(stub({ query: async (sql: string) => ({ rows: sql.includes("SELECT size") ? [{ size: "4" }] : [] }) }));
  const file = await pg.get("fixture");
  assert.ok(file);
  await assert.rejects(async () => { for await (const _chunk of file.stream) assert.fail("unexpected data"); }, /incomplete/);
});

test("M3 destination size and MIME restrictions apply before byte publication", async () => {
  const storage = new StorageService(stub({}), { blobs: stub({}) });
  const limits = { fileSize: 100, totalBytes: 500 };
  const c = stub({ query: async (sql: string) => {
    if (sql.includes("storage.buckets")) assert.match(sql, /FOR SHARE/);
    return { rows: [{ file_size_limit: 5, allowed_mime_types: ["text/plain"] }] };
  } });
  await assert.rejects(storage["checkQuota"](c, limits, "docs", 6, "text/plain"), { status: 413 });
  await assert.rejects(storage["checkQuota"](c, limits, "docs", NaN, "text/plain"), { status: 409 });
  await assert.rejects(storage["checkQuota"](c, limits, "docs", 3, "image/png"), { status: 415 });
});

test("M4/M5 a failed commit does not return the tentative representation or driver message", async () => {
  const pm = stub({ withRole: async (_ref: string, _ctx: unknown, work: Function) => {
    await work({ query: async () => ({ rows: [{ n: 1, body: '[{"value":"tentative"}]' }] }) });
    throw { code: "23505", message: "driver fixture" };
  } });
  const out = await handleRest(pm, { ref, role: "anon", method: "POST", path: "items", claims: {}, query: {},
    body: Buffer.from('{"value":"sample"}'), headers: { prefer: "return=representation", accept: "application/vnd.pgrst.object+json" } });
  assert.equal(out.status, 409);
  assert.doesNotMatch(out.body, /tentative|fixture/);
});

test("M8 competing owner removals re-evaluate the committed member list", async () => {
  const owners = new Set(["a", "b"]);
  let queue = Promise.resolve();
  const pool = { connect: async () => {
    let unlock: (() => void) | undefined;
    return Object.assign(new EventEmitter(), {
      release() {},
      async query(sql: string, args: string[]) {
        if (sql.includes("FROM organizations") && sql.includes("FOR UPDATE")) {
          const previous = queue;
          queue = new Promise<void>(resolve => { unlock = resolve; });
          await previous;
        }
        if (sql.includes("FROM members") && sql.startsWith("SELECT")) {
          assert.ok(unlock);
          return { rows: [...owners].map(id => ({ id, role: "owner" })) };
        }
        if (sql.startsWith("DELETE FROM members")) owners.delete(args[0]!);
        if (sql === "COMMIT" || sql === "ROLLBACK") unlock?.();
        return { rows: [] };
      },
    });
  } };
  const members = new Members(stub({ pool }));
  const results = await Promise.allSettled([...owners].map(id => members.remove({ ...actor, role: "owner" }, id)));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(owners.size, 1);
});

test("M9 exact callback ownership and site URL changes are applied on every check", () => {
  const config = { redirect_urls: ["app://login/callback"], site_url: "https://site.example" };
  assert.ok(redirectAllowed(config, "app://login/callback"));
  assert.ok(!redirectAllowed(config, "app://login/callback/other"));
  assert.ok(redirectAllowed(config, "https://site.example/signin"));
  config.site_url = "https://new.example";
  assert.ok(!redirectAllowed(config, "https://site.example/signin"));
});

test("M10 cached leases and daily blocks do not survive a plan downgrade", async () => {
  const calls: string[] = [];
  const usage = new UsageService(stub({ pool: { async query(sql: string) {
    calls.push(sql); return { rows: [{ n: 2 }] };
  } } }), fixture, undefined, () => 1);
  for (const plan of ["pro", "free"]) await usage.admit(ref, stub({ plan }), stub({ method: "GET" }));
  assert.equal(calls.length, 4);
});

test("M6/M12 a failed scheduled backup is redacted and other enabled clusters proceed", async () => {
  const taken: string[] = [];
  const pitr = Object.assign(Object.create(PitrService.prototype), {
    opts: { baseEveryHours: 24 },
    control: { pool: { query: async (sql: string) => ({ rows: sql.includes("FROM clusters")
      ? ["offline", "disabled", "ready"].map(id => ({ id })) : [{ t: null }] }) } },
    status: async (id: string) => ({ enabled: id !== "disabled" }),
    takeBaseBackup: async (id: string) => {
      if (id === "offline") throw new Error("untrusted diagnostic");
      taken.push(id);
    },
    prune: async () => ({ removedBackups: 0 }),
  }) as PitrService;
  await assert.rejects(pitr.runScheduled(), err => {
    assert.doesNotMatch(String(err), /untrusted diagnostic/);
    assert.match(String(err), /scheduled backup failed/);
    return true;
  });
  assert.deepEqual(taken, ["ready"]);
  assert.equal(logPath("/auth/v1/admin/users/sample"), "/auth/v1");
});

test("M10/M12 a stale schedule is checked again after the lock is held", async () => {
  const svc = new BackupService(stub({ pool: { query: async (sql: string) => {
    assert.match(sql, /FROM backups/);
    return { rowCount: 1 };
  } } }), { controlUrl: fixture, dir: ".", blobs: stub({}) });
  await assert.rejects(svc.createWhileLocked(ref, "scheduled"), { status: 409 });
});

test("H9 purge excludes projects held for move cleanup and restore review", async () => {
  const ctl = Object.assign(Object.create(ControlPlane.prototype), { pool: { query: async (sql: string) => {
    assert.match(sql, /move_cleanup IS NULL/);
    assert.match(sql, /NOT EXISTS .*restore_journal/);
    return { rows: [] };
  } } });
  assert.deepEqual(await ctl.purgeDeleted(0, () => assert.fail()), []);
});

test("H10 stored backup readback detects changed or missing bytes", async t => {
  const root = await mkdtemp(join(tmpdir(), "baas-readback-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new DiskStore(root);
  const digest = createHash("sha256").update("original").digest();
  await assert.rejects(verifyStoredBackup(store, "test/item", digest), { status: 503 });
  await store.put("test/item", Buffer.from("original"));
  await verifyStoredBackup(store, "test/item", digest);
  await store.put("test/item", Buffer.from("changed"));
  await assert.rejects(verifyStoredBackup(store, "test/item", digest), { status: 503 });
});

test("M10 secondary management writer uses the shared database size", async () => {
  const usage = new UsageService(stub({ pool: { query: async (sql: string) =>
    ({ rows: [sql.includes("usage_current") ? { db_bytes: "99999999999" } : { n: 1 }] }) } }), fixture);
  await assert.rejects(usage.admit(ref, stub({ plan: "free" }), stub({
    method: "POST", url: "/v1/projects/" + ref + "/storage/v1/object",
  })), { status: 402 });
});

test("M13 installed direct runtime package versions match the lockfile", async () => {
  const { readFile } = await import("node:fs/promises");
  const read = async (path: string) => JSON.parse(await readFile(new URL("../" + path, import.meta.url), "utf8"));
  const { packages } = await read("package-lock.json");
  for (const name of Object.keys((await read("package.json")).dependencies)) {
    const path = "node_modules/" + name;
    assert.equal((await read(path + "/package.json")).version, packages[path].version, name);
  }
});

test("H3 dashboard QR byte matrices match independent Model 2 M references", async () => {
  const { qrMatrix, enrollmentQr } = await import(new URL("../dashboard/qr.js", import.meta.url).href);
  // Reference matrices for plain text with masks 1, 2 and 0, respectively.
  for (const [length, expected] of [
    [13, "7d7855563fcb15031827f991882d99f3d13fba216a3ced1074ac0d363f5ce4a1"],
    [140, "3f5714c640f7249598ee7e68aec046b252720d6a8c23785f5c64fed07ed57b61"],
    [230, "99b4e60cf19fca2ff5194648f6b5693739a86e82d534b8e362c68bc3a005dc84"],
  ] as const) {
    const matrix: number[][] = qrMatrix("x".repeat(length));
    assert.equal(createHash("sha256").update(matrix.map(row => row.join("")).join("\n")).digest("hex"), expected);
  }
  assert.throws(() => qrMatrix("x".repeat(2332)), RangeError);
  assert.throws(() => enrollmentQr("unrelated"), /Unsupported/);
});

test("H10/M11 missing backup executable leaves no live deadline behind", async t => {
  const root = await mkdtemp(join(tmpdir(), "baas-no-tool-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new BackupService(stub({}), { controlUrl: fixture, dir: root, pgBinDir: root });
  const timers = () => process.getActiveResourcesInfo().filter(resource => resource === "Timeout").length;
  const before = timers();
  await assert.rejects(service.runTool("pg_dump", [], "postgresql://example.invalid/"), /could not start/);
  assert.ok(timers() <= before, "failed spawn must not keep the process running");
});
