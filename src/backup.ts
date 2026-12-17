import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { DiskStore, type BlobStore } from "./blobs.js";
import { ControlPlane, HttpError, type Principal } from "./control.js";
import { planOf } from "./plans.js";
import { AUTH_EXTRAS_SQL, dbNameOf, urlFor } from "./provision.js";

// Node's spawn timeout can stay alive on ENOENT because a failed spawn has no exit event.
export function boundBackupTool(child: ChildProcess) {
  child.once("spawn", () => {
    const deadline = setTimeout(() => child.kill("SIGKILL"), 30 * 60_000);
    deadline.unref();
    child.once("exit", () => clearTimeout(deadline));
  });
}

export type BackupOptions = {
  dir: string;
  controlUrl: string;
  /** Directory containing pg_dump and pg_restore; defaults to PATH. */
  pgBinDir?: string;
  /** Where finished dumps are kept. Defaults to files under `dir`; a shared store (S3, Postgres) lets any node restore a backup any node took. `dir` is then only scratch space. */
  blobs?: BlobStore;
};

export type BackupRow = { id: string; ref: string; kind: string; status: string; size_bytes: string | null; sha256: string | null; note: string | null; error: string | null; created_at: Date };

/** Read back the stored copy before declaring success or pruning previous backups. */
export async function verifyStoredBackup(store: BlobStore, key: string, expected: Buffer) {
  const blob = await store.get(key);
  if (!blob) throw new HttpError(503, "stored backup is unavailable");
  const hash = createHash("sha256");
  for await (const chunk of blob.stream) hash.update(chunk);
  if (!hash.digest().equals(expected)) throw new HttpError(503, "stored backup failed its integrity check");
}

/**
 * Logical backups (pg_dump custom format) of a project's database, with retention per plan and restore by
 * building a fresh database and swapping it in. For recovery to any moment, see PitrService (needs WAL archiving).
 * Stored files (Storage) are NOT part of these backups.
 */
export class BackupService {
  private busy = new Set<string>();
  private blobs: BlobStore;

  constructor(private control: ControlPlane, private opts: BackupOptions) {
    this.blobs = opts.blobs ?? new DiskStore(opts.dir);
  }

  /** Dedicated control session so long-running jobs cannot consume the shared request pool. */
  async exclusive<T>(scope: string, work: (lock: pg.Client) => Promise<T>): Promise<T> {
    const lock = new pg.Client({ connectionString: this.opts.controlUrl, connectionTimeoutMillis: 5000 });
    let lost = false;
    lock.on("error", () => { lost = true; });
    try {
      await lock.connect();
      const result = await lock.query("SELECT pg_try_advisory_lock(727004, hashtext($1)) AS ok", [scope]);
      if (!result.rows[0].ok) throw new HttpError(409, "a maintenance operation is already running");
      if ((await lock.query("SELECT 1 FROM restore_journal WHERE ref = $1", [scope])).rowCount)
        throw new HttpError(409, "unfinished restore requires operator review");
      const value = await work(lock);
      if (lost) throw new HttpError(503, "maintenance lock lost, operator review required");
      return value;
    } finally {
      await lock.end().catch(() => {});
    }
  }

  private bin(name: string) {
    return this.opts.pgBinDir ? join(this.opts.pgBinDir, name) : name;
  }

  private run(cmd: string, args: string[], adminUrl: string): Promise<void> {
    const u = new URL(adminUrl);
    const full = ["-h", u.hostname, "-p", u.port || "5432", "-U", decodeURIComponent(u.username), ...args];
    return new Promise((resolve, reject) => {
      const p = spawn(this.bin(cmd), full, { env: { PGPASSWORD: decodeURIComponent(u.password), PATH: process.env.PATH ?? "" }, stdio: ["ignore", "ignore", "ignore"] });
      boundBackupTool(p);
      p.on("error", (e) => reject(new Error(`${cmd} could not start: ${e.message}`)));
      p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} failed (${code})`))));
    });
  }

  /** Run pg_dump / pg_restore (or another client tool) against a cluster. */
  runTool(cmd: string, args: string[], adminUrl: string): Promise<void> {
    return this.run(cmd, args, adminUrl);
  }

  private key(ref: string, id: string) {
    return `${ref}/${id}.dump`;
  }

  /** A scratch file for one dump or restore. */
  private scratch(id: string) {
    return join(this.opts.dir, "tmp", `${id}.dump`);
  }

  async create(p: Principal | null, ref: string, kind: "manual" | "scheduled", note?: string): Promise<BackupRow> {
    if (p) {
      ControlPlane.require(p, "admin");
      await this.control.getProject(p, ref);
    }
    return this.exclusive(ref, () => this.createWhileLocked(ref, kind, note));
  }

  async createWhileLocked(ref: string, kind: "manual" | "scheduled", note?: string): Promise<BackupRow> {
    if (kind === "scheduled") {
      const recent = await this.control.pool.query(`SELECT 1 FROM backups WHERE ref=$1
        AND status IN ('complete','running') AND created_at > now() - interval '24 hours' LIMIT 1`, [ref]);
      if (recent.rowCount) throw new HttpError(409, "recent backup already recorded");
    }
    const active = await this.control.pool.query("SELECT 1 FROM projects WHERE ref = $1 AND status = 'active' AND moving_to IS NULL", [ref]);
    if (!active.rowCount) throw new HttpError(409, "project unavailable for backup");
    if (this.busy.has(ref)) throw new HttpError(409, "a backup or restore is already running for this project");
    this.busy.add(ref);
    const id = randomUUID();
    const path = this.scratch(id);
    const pool = this.control.pool;
    let publishing = false;
    try {
      await pool.query(`INSERT INTO backups (id, ref, kind, status, path, note) VALUES ($1, $2, $3, 'running', $4, $5)`, [id, ref, kind, this.key(ref, id), note ?? null]);
      await mkdir(join(this.opts.dir, "tmp"), { recursive: true, mode: 0o700 });
      await this.run("pg_dump", ["-Fc", "-f", path, "-d", dbNameOf(ref)], await this.control.adminUrlFor(ref));
      const size = (await stat(path)).size;
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      await this.blobs.putFile(this.key(ref, id), path);
      const digest = hash.digest();
      await verifyStoredBackup(this.blobs, this.key(ref, id), digest);
      publishing = true;
      const row = (await pool.query<BackupRow>(`UPDATE backups SET status = 'complete', size_bytes = $2, sha256 = $3 WHERE id = $1 AND status='running' RETURNING id, ref, kind, status, size_bytes, sha256, note, error, created_at`, [id, size, digest.toString("hex")])).rows[0];
      if (!row) throw new Error("backup state changed");
      // Retention failures must never delete the newly completed backup.
      await this.prune(ref).catch(() => console.error("Backup retention failed"));
      return row;
    } catch (err) {
      if (publishing) throw new HttpError(503, "backup publication uncertain, operator review required");
      await rm(path, { force: true });
      await this.blobs.delete(this.key(ref, id)).catch(() => {});
      await pool.query(`UPDATE backups SET status = 'failed', error = 'backup failed', path = NULL WHERE id = $1`, [id]);
      throw new HttpError(500, "backup failed");
    } finally {
      this.busy.delete(ref);
      await rm(path, { force: true }).catch(() => console.error("Backup scratch cleanup failed"));
    }
  }

  private async prune(ref: string) {
    const plan = planOf((await this.control.pool.query(`SELECT plan FROM projects WHERE ref = $1`, [ref])).rows[0]?.plan);
    const old = (await this.control.pool.query<{ id: string }>(
      `SELECT id FROM backups WHERE ref = $1 AND status = 'complete' ORDER BY created_at DESC OFFSET $2`, [ref, plan.backupsKept])).rows;
    for (const { id } of old) await this.remove(ref, id);
  }

  async list(p: Principal, ref: string): Promise<BackupRow[]> {
    await this.control.getProject(p, ref);
    return (await this.control.pool.query<BackupRow>(
      `SELECT id, ref, kind, status, size_bytes, sha256, note, CASE WHEN error IS NOT NULL THEN 'backup failed' END AS error, created_at FROM backups WHERE ref = $1 ORDER BY created_at DESC LIMIT 100`, [ref])).rows;
  }

  private async remove(ref: string, id: string) {
    await this.blobs.delete(this.key(ref, id));
    await this.control.pool.query(`DELETE FROM backups WHERE id = $1 AND ref = $2`, [id, ref]);
  }

  async delete(p: Principal, ref: string, id: string) {
    ControlPlane.require(p, "admin");
    await this.control.getProject(p, ref);
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new HttpError(404, "backup not found");
    const n = (await this.control.pool.query(`SELECT 1 FROM backups WHERE id = $1 AND ref = $2`, [id, ref])).rowCount;
    if (!n) throw new HttpError(404, "backup not found");
    await this.exclusive(ref, () => this.remove(ref, id));
    await this.control.audit(p.tokenId, p.orgId, "backup.delete", ref, { id });
  }

  /**
   * Replace the project's database with the contents of a backup. The database is rebuilt beside the live one and
   * swapped in by rename, so a failed restore leaves the project as it was. Access is cut during the swap.
   */
  async restore(p: Principal, ref: string, id: string): Promise<void> {
    ControlPlane.require(p, "owner");
    await this.control.getProject(p, ref);
    return this.exclusive(ref, lock => this.restoreLocked(p, ref, id, lock));
  }

  private async restoreLocked(p: Principal, ref: string, id: string, lock: pg.Client) {
    const project = await this.control.getProject(p, ref);
    if (project.status !== "active") throw new HttpError(409, `cannot restore a project that is ${project.status}`);
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new HttpError(404, "backup not found");
    const b = (await this.control.pool.query<{ sha256: string }>(`SELECT sha256 FROM backups WHERE id = $1 AND ref = $2 AND status = 'complete'`, [id, ref])).rows[0];
    if (!b) throw new HttpError(404, "backup not found");
    const file = this.scratch(`restore-${id}`);
    try {
      await mkdir(join(this.opts.dir, "tmp"), { recursive: true, mode: 0o700 });
      const found = await this.blobs.getToFile(this.key(ref, id), file).catch(() => false);
      if (!found) throw new HttpError(500, "backup file is missing");
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      if (hash.digest("hex") !== b.sha256) throw new HttpError(500, "backup file failed its integrity check");
      await this.swapIn(ref, file, p, "backup.restore", { id }, project.cluster_id, lock);
    } finally {
      await rm(file, { force: true });
    }
  }

  /** Both logical and point-in-time restores publish through this path. */
  async swapIn(ref: string, dumpPath: string, p: Principal, action: string, meta: object, clusterId: string, ctl: pg.Client): Promise<void> {
    const live = dbNameOf(ref);
    const fresh = `${live}_restore`;
    const old = `${live}_old`;
    const adminUrl = await this.control.clusters.adminUrl(clusterId);
    if (this.busy.has(ref)) throw new HttpError(409, "a backup or restore is already running for this project");
    this.busy.add(ref);
    const admin = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 5000 });
    admin.on("error", () => {});
    let created = false;
    let committing = false;
    let published = false;
    try {
      await admin.connect();
      const locked = await admin.query("SELECT pg_try_advisory_lock(727002, hashtext($1)) AS ok", [ref]);
      if (!locked.rows[0].ok) throw new HttpError(409, "another restore is running");
      // A prior interrupted restore can leave the only good copy under a temporary name.
      const pending = await admin.query("SELECT 1 FROM pg_database WHERE datname IN ($1, $2)", [fresh, old]);
      if (pending.rowCount) throw new HttpError(409, "existing restore databases require operator review");
      await this.control.audit(p.tokenId, p.orgId, action + ".started", ref, { ...meta, clusterId });
      const started = await ctl.query(`INSERT INTO restore_journal(ref, cluster_id, operation, phase)
        SELECT ref, cluster_id, $3, 'staging' FROM projects WHERE ref=$1 AND cluster_id=$2
          AND org_id=$4 AND status='active' AND moving_to IS NULL FOR UPDATE`, [ref, clusterId, action, p.orgId]);
      if (!started.rowCount) throw new HttpError(409, "project is unavailable or placement changed");
      await admin.query(`CREATE DATABASE "${fresh}"`);
      created = true;
      await admin.query(`REVOKE ALL ON DATABASE "${fresh}" FROM PUBLIC`);
      await this.run("pg_restore", ["--exit-on-error", "-d", fresh, dumpPath], adminUrl);

      // Revoke restored credentials before granting access. Some older backups predate MFA and OTP tables.
      const staging = new pg.Client({ connectionString: urlFor(adminUrl, fresh), connectionTimeoutMillis: 5000 });
      staging.on("error", () => {});
      try {
        await staging.connect();
        await staging.query("BEGIN");
        await staging.query("SET LOCAL search_path = pg_catalog");
        // Other nodes may already cache this project as upgraded.
        await staging.query(AUTH_EXTRAS_SQL);
        await staging.query("SET LOCAL ROLE service_role");
        await staging.query("TRUNCATE auth.refresh_tokens");
        for (const table of ["one_time_tokens", "phone_codes", "mfa_challenges", "passkey_challenges"]) {
          if ((await staging.query("SELECT to_regclass($1) AS oid", [`auth.${table}`])).rows[0].oid)
            await staging.query(`TRUNCATE auth."${table}"`);
        }
        await staging.query("COMMIT");
      } finally {
        await staging.end().catch(() => {});
      }

      // Serialize publication against lifecycle changes without holding a project lock during pg_restore.
      const copies = await admin.query<{ datname: string; oid: number }>(
        "SELECT datname, oid FROM pg_database WHERE datname IN ($1,$2)", [live, fresh]);
      const previous = copies.rows.find(r => r.datname === live)?.oid;
      const staged = copies.rows.find(r => r.datname === fresh)?.oid;
      if (!previous || !staged) throw new HttpError(409, "restore database inventory changed");
      // Persist the intent before the remote commit. Use the session that holds the maintenance lock.
      const saved = await ctl.query(`UPDATE restore_journal SET phase='publishing', previous_oid=$2, staged_oid=$3,
        updated_at=now() WHERE ref=$1 AND phase='staging'`, [ref, previous, staged]);
      if (!saved.rowCount) throw new HttpError(409, "restore journal changed");
      try {
        await ctl.query("BEGIN");
        const current = await ctl.query(`SELECT 1 FROM projects WHERE ref = $1 AND org_id = $2
          AND cluster_id = $3 AND status = 'active' AND moving_to IS NULL FOR UPDATE NOWAIT`, [ref, p.orgId, clusterId]);
        if (!current.rowCount) throw new HttpError(409, "project is unavailable or placement changed");
        await admin.query("BEGIN");
        await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1", [live]);
        // Both renames and the grants commit together. A disconnect rolls back the entire switch.
        await admin.query(`ALTER DATABASE "${live}" RENAME TO "${old}"`);
        await admin.query(`ALTER DATABASE "${old}" ALLOW_CONNECTIONS false`);
        await admin.query(`ALTER DATABASE "${fresh}" RENAME TO "${live}"`);
        await admin.query(`GRANT CONNECT ON DATABASE "${live}" TO "authenticator_${ref}"`);
        await admin.query(`GRANT CREATE ON DATABASE "${live}" TO service_role`);
        committing = true;
        await admin.query("COMMIT");
        published = true;
      } finally {
        // This transaction only holds the row lock.
        await ctl.query("ROLLBACK");
      }
      await ctl.query("UPDATE restore_journal SET phase='cleanup', updated_at=now() WHERE ref=$1", [ref]);
      await this.control.audit(p.tokenId, p.orgId, action, ref, meta);
      await admin.query(`DROP DATABASE "${old}" WITH (FORCE)`);
      await ctl.query("DELETE FROM restore_journal WHERE ref=$1 AND phase='cleanup'", [ref]);
    } catch (err) {
      if (published) throw new HttpError(500, "restore completed but audit or cleanup requires operator review");
      if (committing) throw new HttpError(500, "restore outcome uncertain, operator review required before retry");
      if (created) {
        await admin.query("ROLLBACK").catch(() => {});
        try {
          await admin.query(`DROP DATABASE IF EXISTS "${fresh}" WITH (FORCE)`);
          await ctl.query("DELETE FROM restore_journal WHERE ref=$1 AND phase IN ('staging','publishing')", [ref]);
        } catch {
          throw new HttpError(500, "restore cleanup requires operator review");
        }
      }
      if (err instanceof HttpError) throw err;
      if ((err as { code?: string }).code === "55P03") throw new HttpError(409, "project is busy");
      throw new HttpError(500, "restore failed before publication");
    } finally {
      await admin.end().catch(() => {});
      this.busy.delete(ref);
    }
  }

  /** Delete all backups of a purged project. */
  async purgeProject(ref: string) {
    await this.blobs.deletePrefix(ref);
    await this.control.pool.query(`DELETE FROM backups WHERE ref = $1`, [ref]);
  }

  /** Take a backup for every active project on a plan with scheduled backups that has none in the last 24 hours. */
  async runScheduled(): Promise<string[]> {
    const done: string[] = [];
    const due = (await this.control.pool.query<{ ref: string; plan: string }>(
      `SELECT p.ref, p.plan FROM projects p WHERE p.status = 'active' AND NOT EXISTS
         (SELECT 1 FROM backups b WHERE b.ref = p.ref AND b.status IN ('complete', 'running') AND b.created_at > now() - interval '24 hours')`)).rows;
    for (const { ref, plan } of due) {
      if (!planOf(plan).scheduledBackups) continue;
      try {
        await this.create(null, ref, "scheduled");
        done.push(ref);
      } catch {
        /* recorded as a failed backup row */
      }
    }
    return done;
  }
}

export { urlFor };
