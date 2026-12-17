import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { validRedirect, validSite } from "./redirects.js";
import { isProvider } from "./oauth.js";
import { PLANS } from "./plans.js";
import { ClusterRegistry } from "./clusters.js";
import { openEnv, sealEnv, validEnv } from "./function-env.js";
import { checkSyntax } from "./sandbox.js";
import { dbNameOf, dropProject, newRef, provisionProject, setProjectAccess, type Project } from "./provision.js";
import type { Vault } from "./vault.js";

export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly headers?: Record<string, string>, readonly code?: string) {
    super(message);
  }
}

export type Role = "developer" | "admin" | "owner";
const RANK: Record<Role, number> = { developer: 1, admin: 2, owner: 3 };

export type Principal = { tokenId: string; orgId: string; role: Role; /** Set when the token is a signed-in member's session. */ memberId?: string; mustChangePassword?: boolean };
export const RANKS = RANK;

export type ProjectRow = {
  ref: string;
  org_id: string;
  name: string;
  status: "provisioning" | "active" | "paused" | "failed" | "deleted" | "purged";
  db_name: string;
  plan: string;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
  cluster_id: string;
  moving_to: string | null;
};

export type ProjectSecrets = { jwtSecret: string; serviceKey: string; anonKey: string; dbPassword: string };

const TEMPLATE_KINDS = ["confirmation", "recovery", "magic_link"];
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

const isIssuer = (s: string) => {
  try { const u = new URL(s); return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password && !u.search && !u.hash; } catch { return false; }
};

/** Browsers send an exact origin: scheme and host (and port), nothing else. Plain http is only for localhost. */
const isOrigin = (s: string) => {
  try { const u = new URL(s); return u.origin === s && (u.protocol === "https:" || (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname.endsWith(".localhost")))); } catch { return false; }
};

const SETTINGS_KEYS = {
  email_confirm: (v: unknown) => typeof v === "boolean",
  mailer_from_name: (v: unknown) => typeof v === "string" && v.length <= 60 && !/[\r\n<>"]/.test(v),
  password_min_length: (v: unknown) => Number.isInteger(v) && (v as number) >= 6 && (v as number) <= 64,
  email_templates: (v: unknown) =>
    isObj(v) && Object.entries(v).every(([k, x]) => TEMPLATE_KINDS.includes(k) && isObj(x) && Object.entries(x).every(([f, t]) =>
      (f === "subject" && typeof t === "string" && t.length <= 200 && !/[\r\n]/.test(t)) || (f === "body" && typeof t === "string" && t.length <= 5000))),
  auth_providers: (v: unknown) =>
    isObj(v) && Object.entries(v).every(([k, x]) => isProvider(k) && isObj(x) && Object.entries(x).every(([f, t]) =>
      (f === "enabled" && typeof t === "boolean") || (f === "client_id" && typeof t === "string" && t.length <= 300) || (f === "secret" && typeof t === "string" && t.length <= 2000))),
  oidc_providers: (v: unknown) =>
    isObj(v) && Object.keys(v).length <= 5 && Object.entries(v).every(([k, x]) => /^[a-z][a-z0-9-]{1,30}$/.test(k) && !isProvider(k) && (x === null || (isObj(x) && Object.entries(x).every(([f, t]) =>
      (f === "enabled" && typeof t === "boolean") || (f === "label" && typeof t === "string" && t.length <= 60 && !/[\r\n<>]/.test(t)) ||
      (f === "issuer" && typeof t === "string" && t.length <= 300 && isIssuer(t)) || (f === "client_id" && typeof t === "string" && t.length <= 300) ||
      (f === "secret" && typeof t === "string" && t.length <= 2000) || (f === "scopes" && typeof t === "string" && t.length <= 300 && /^[\x21\x23-\x5b\x5d-\x7e]+( [\x21\x23-\x5b\x5d-\x7e]+)*$/.test(t) && t.split(" ").includes("openid")))))),
  webauthn: (v: unknown) =>
    isObj(v) && Object.entries(v).every(([f, t]) =>
      (f === "rp_id" && typeof t === "string" && /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(t) && !/^\d+(\.\d+){3}$/.test(t)) ||
      (f === "rp_name" && typeof t === "string" && t.length >= 1 && t.length <= 60 && !/[\r\n<>]/.test(t)) ||
      (f === "require_user_verification" && typeof t === "boolean") || (f === "passwordless" && typeof t === "boolean") ||
      (f === "origins" && Array.isArray(t) && t.length <= 20 && t.every((o) => typeof o === "string" && isOrigin(o)))),
  sms_template: (v: unknown) => typeof v === "string" && v.length <= 160 && v.includes("{{ .Token }}") && !/[\r\n]/.test(v),
  site_url: validSite,
  redirect_urls: (v: unknown) => Array.isArray(v) && v.length <= 100 && v.every(validRedirect),
  cors_origins: (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string"),
  jwt_expiry: (v: unknown) => Number.isInteger(v) && (v as number) >= 60 && (v as number) <= 604800,
  disable_signup: (v: unknown) => typeof v === "boolean",
  function_env: (v: unknown) => validEnv(v),
  function_env_patch: (v: unknown) => validEnv(v, true),
} as const;

export type Resolved = {
  ref: string;
  status: ProjectRow["status"];
  plan: string;
  orgId: string;
  dbName: string;
  /** Which Postgres cluster the project's database lives on, and how to reach it as an administrator. */
  clusterId: string;
  adminUrl: string;
  settings: Record<string, unknown>;
  /** Present only while the project is active. */
  secrets?: Omit<ProjectSecrets, "serviceKey">;
};

const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");

export class ControlPlane {
  /** Where projects live: the main cluster (`adminUrl`) and any added later. */
  readonly clusters: ClusterRegistry;

  constructor(
    readonly pool: pg.Pool,
    /** The main cluster. Project-specific code asks `adminUrlFor(ref)` instead. */
    readonly adminUrl: string,
    private readonly vault: Vault,
    /** Injectable so tests can simulate a failing provision. */
    private readonly provision: (adminUrl: string, ref: string) => Promise<Project> = provisionProject,
  ) {
    this.clusters = new ClusterRegistry(pool, vault, adminUrl);
  }

  /** Admin connection URL for the cluster this project's database is on. */
  adminUrlFor(ref: string): Promise<string> {
    return this.clusters.adminUrlOfProject(ref);
  }

  static require(p: Principal, min: Role): void {
    ControlPlane.requireReady(p);
    if (!Object.hasOwn(RANK, p.role) || RANK[p.role] < RANK[min]) throw new HttpError(403, `requires ${min} role`);
  }

  static requireReady(p: Principal): void {
    if (p.mustChangePassword) throw new HttpError(403, "change your temporary password before continuing", undefined, "password_change_required");
  }

  async audit(actor: string, orgId: string | null, action: string, target: string | null, meta: object = {}) {
    await this.pool.query(`INSERT INTO audit_log (org_id, actor, action, target, meta) VALUES ($1, $2, $3, $4, $5)`, [
      orgId, actor, action, target, meta,
    ]);
  }

  // ---- organizations and tokens ----

  async createOrg(name: string, slug: string): Promise<{ org: { id: string; name: string; slug: string }; ownerToken: string }> {
    let org;
    try {
      org = (await this.pool.query(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id, name, slug`, [name, slug])).rows[0];
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "23505") throw new HttpError(409, "organization slug already taken");
      if (code === "23514") throw new HttpError(400, "slug must be 2-40 chars of a-z, 0-9, -");
      throw err;
    }
    const ownerToken = await this.mintToken(org.id, "initial owner", "owner");
    await this.audit("bootstrap", org.id, "org.create", org.id, { slug });
    return { org, ownerToken };
  }

  private async mintToken(orgId: string, name: string, role: Role): Promise<string> {
    const token = `baas_${randomBytes(32).toString("base64url")}`;
    await this.pool.query(`INSERT INTO api_tokens (org_id, name, role, token_hash) VALUES ($1, $2, $3, $4)`, [orgId, name, role, hashToken(token)]);
    return token;
  }

  async createToken(p: Principal, name: string, role: Role): Promise<string> {
    ControlPlane.require(p, "owner");
    const token = await this.mintToken(p.orgId, name, role);
    await this.audit(p.tokenId, p.orgId, "token.create", null, { name, role });
    return token;
  }

  async revokeToken(p: Principal, tokenId: string): Promise<void> {
    ControlPlane.require(p, "owner");
    const r = await this.pool.query(`UPDATE api_tokens SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL`, [tokenId, p.orgId]);
    if (!r.rowCount) throw new HttpError(404, "token not found");
    await this.audit(p.tokenId, p.orgId, "token.revoke", tokenId);
  }

  async authenticate(token: string): Promise<Principal | null> {
    // A member's session carries the member's current role, so changing or removing someone takes effect at once.
    const r = await this.pool.query<{ id: string; org_id: string; role: Role; member_id: string | null; must_change_password: boolean | null }>(
      `SELECT t.id, t.org_id, COALESCE(m.role, t.role) AS role, t.member_id, m.must_change_password
         FROM api_tokens t LEFT JOIN members m ON m.id = t.member_id
        WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > now())`,
      [hashToken(token)],
    );
    const row = r.rows[0];
    return row ? { tokenId: row.id, orgId: row.org_id, role: row.role, ...(row.member_id ? { memberId: row.member_id, mustChangePassword: row.must_change_password === true } : {}) } : null;
  }

  async whoami(p: Principal) {
    const org = (await this.pool.query(`SELECT id, name, slug FROM organizations WHERE id = $1`, [p.orgId])).rows[0];
    return { role: p.role, organization: org };
  }

  // ---- projects ----

  async createProject(p: Principal, name: string): Promise<ProjectRow> {
    ControlPlane.require(p, "admin");
    const ref = newRef();
    // Try the best cluster, and if it cannot provision (down, out of disk), the next best, so one sick cluster does not stop creation.
    const tried = new Set<string>();
    let cluster = await this.clusters.pick();
    let adminUrl = await this.clusters.adminUrl(cluster);
    try {
      await this.pool.query(`INSERT INTO projects (ref, org_id, name, status, db_name, cluster_id) VALUES ($1, $2, $3, 'provisioning', $4, $5)`, [ref, p.orgId, name, dbNameOf(ref), cluster]);
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw new HttpError(409, "a project with that name already exists");
      throw err;
    }
    let project: Project | undefined;

    for (;;) {
      try {
        project = await this.provision(adminUrl, ref);
        break;
      } catch (err) {

        await dropProject(adminUrl, ref).catch(() => {});
        tried.add(cluster); // only for this creation: one failed attempt does not mark a cluster unhealthy for everyone
        let next: string | null = null;
        try { next = await this.clusters.pick(tried); } catch { /* nothing left to try */ }
        if (!next) break;
        cluster = next;
        adminUrl = await this.clusters.adminUrl(cluster);
        await this.pool.query(`UPDATE projects SET cluster_id = $2 WHERE ref = $1`, [ref, cluster]);
      }
    }
    if (!project) {
      await this.setStatus(ref, ["provisioning"], "failed");
      await this.audit(p.tokenId, p.orgId, "project.create_failed", ref);
      throw new HttpError(500, "provisioning failed");
    }
    try {
      await this.pool.query(
        `INSERT INTO project_secrets (ref, jwt_secret_enc, service_key_enc, db_password_enc, anon_key) VALUES ($1, $2, $3, $4, $5)`,
        [ref, this.vault.seal(project.jwtSecret, ref), this.vault.seal(project.serviceKey, ref), this.vault.seal(project.authenticator.password, ref), project.anonKey],
      );
      await this.pool.query(`INSERT INTO project_settings (ref) VALUES ($1)`, [ref]);
    } catch (err) {
      // Never leave a database whose secrets we did not keep.
      await dropProject(adminUrl, ref).catch(() => {});
      await this.setStatus(ref, ["provisioning"], "failed");
      throw err;
    }
    const row = await this.setStatus(ref, ["provisioning"], "active");
    await this.audit(p.tokenId, p.orgId, "project.create", ref, { name });
    return row!;
  }

  private async setStatus(ref: string, from: ProjectRow["status"][], to: ProjectRow["status"]): Promise<ProjectRow | null> {
    const r = await this.pool.query<ProjectRow>(
      `UPDATE projects SET status = $3, updated_at = now(), deleted_at = CASE WHEN $3 = 'deleted' THEN now() ELSE deleted_at END
       WHERE ref = $1 AND status = ANY($2) AND moving_to IS NULL
       AND NOT EXISTS (SELECT 1 FROM restore_journal WHERE ref=$1) RETURNING *`,
      [ref, from, to],
    );
    return r.rows[0] ?? null;
  }

  /** Scoped to the caller's organisation; another org's project is indistinguishable from a missing one. */
  async getProject(p: Principal, ref: string): Promise<ProjectRow> {
    const r = await this.pool.query<ProjectRow>(`SELECT * FROM projects WHERE ref = $1 AND org_id = $2 AND status <> 'purged'`, [ref, p.orgId]);
    if (!r.rows[0]) throw new HttpError(404, "project not found");
    return r.rows[0];
  }

  async listProjects(p: Principal): Promise<ProjectRow[]> {
    return (await this.pool.query<ProjectRow>(`SELECT * FROM projects WHERE org_id = $1 AND status NOT IN ('deleted', 'purged') ORDER BY created_at`, [p.orgId])).rows;
  }

  private async transition(p: Principal, ref: string, min: Role, from: ProjectRow["status"][], to: ProjectRow["status"], access: boolean, action: string) {
    ControlPlane.require(p, min);
    const current = await this.getProject(p, ref);
    const row = await this.setStatus(ref, from, to);
    if (!row) throw new HttpError(409, `cannot ${action} a project that is ${current.status}`);
    try {
      await setProjectAccess(await this.adminUrlFor(ref), ref, access);
    } catch (err) {
      // Keep the recorded state truthful about what the database allows.
      await this.pool.query(`UPDATE projects SET status = $2, updated_at = now(), deleted_at = NULL WHERE ref = $1`, [ref, current.status]);
      throw err;
    }
    await this.audit(p.tokenId, p.orgId, `project.${action}`, ref);
    return row;
  }

  async setPlan(p: Principal, ref: string, plan: string) {
    ControlPlane.require(p, "owner");
    if (!Object.hasOwn(PLANS, plan)) throw new HttpError(400, `plan must be one of ${Object.keys(PLANS).join(", ")}`);
    await this.getProject(p, ref);
    const r = await this.pool.query<ProjectRow>(`UPDATE projects SET plan = $2, updated_at = now() WHERE ref = $1 RETURNING *`, [ref, plan]);
    await this.audit(p.tokenId, p.orgId, "project.plan", ref, { plan });
    return r.rows[0]!;
  }

  /** Housekeeping pause (no caller): same effect as pauseProject, recorded as done by the system. */
  async systemPause(ref: string, reason: string): Promise<boolean> {
    const row = await this.setStatus(ref, ["active"], "paused");
    if (!row) return false;
    await setProjectAccess(await this.adminUrlFor(ref), ref, false);
    await this.audit("system", row.org_id, "project.pause", ref, { reason });
    return true;
  }

  /** Active projects on plans with an idle limit that have had no requests for that long. */
  async autoPauseIdle(): Promise<string[]> {
    const paused: string[] = [];
    for (const [name, plan] of Object.entries(PLANS)) {
      if (plan.idlePauseDays === null) continue;
      const due = await this.pool.query<{ ref: string }>(
        `SELECT ref FROM projects WHERE status = 'active' AND plan = $1
         AND coalesce(last_request_at, created_at) < now() - ($2 || ' days')::interval`,
        [name, plan.idlePauseDays],
      );
      for (const { ref } of due.rows) if (await this.systemPause(ref, `no requests for ${plan.idlePauseDays} days`)) paused.push(ref);
    }
    return paused;
  }

  pauseProject = (p: Principal, ref: string) => this.transition(p, ref, "admin", ["active"], "paused", false, "pause");
  resumeProject = (p: Principal, ref: string) => this.transition(p, ref, "admin", ["paused"], "active", true, "resume");
  /** Soft delete: the database stays, unreachable, until purged. */
  deleteProject = (p: Principal, ref: string) => this.transition(p, ref, "owner", ["active", "paused", "failed"], "deleted", false, "delete");

  async apiKeys(p: Principal, ref: string, includeService = false): Promise<{ anon: string; service_role?: string }> {
    if (includeService) ControlPlane.require(p, "admin");
    await this.getProject(p, ref);
    const s = (await this.pool.query(`SELECT anon_key, CASE WHEN $2 THEN service_key_enc END AS service_key_enc
      FROM project_secrets WHERE ref = $1`, [ref, includeService])).rows[0];
    if (!s) throw new HttpError(409, "project has no keys yet");
    const keys: { anon: string; service_role?: string } = { anon: s.anon_key };
    if (includeService) {
      keys.service_role = this.vault.open(s.service_key_enc, ref);
      await this.audit(p.tokenId, p.orgId, "project.service_key.read", ref);
    }
    return keys;
  }

  /** Environment values are write-only. Only project administrators see configured names. */
  private publicSettings(p: Principal, row: { settings: Record<string, unknown>; env_names: string[] }): Record<string, unknown> {
    const out = { ...row.settings };
    delete out.function_env;
    delete out.function_env_patch;
    delete out.function_env_enc;
    delete out.function_env_keys;
    if ((p.role === "owner" || p.role === "admin") && row.env_names.length) out.function_env_keys = row.env_names.sort();
    const providers = out.auth_providers;
    if (isObj(providers))
      out.auth_providers = Object.fromEntries(Object.entries(providers).map(([k, v]) => {
        const { secret_enc, ...rest } = (v ?? {}) as Record<string, unknown>;
        return [k, { ...rest, secret_set: typeof secret_enc === "string" && secret_enc.length > 0 }];
      }));
    const oidc = out.oidc_providers;
    if (isObj(oidc))
      out.oidc_providers = Object.fromEntries(Object.entries(oidc).map(([k, v]) => {
        const { secret_enc, ...rest } = (v ?? {}) as Record<string, unknown>;
        return [k, { ...rest, secret_set: typeof secret_enc === "string" && secret_enc.length > 0 }];
      }));
    return out;
  }

  async getSettings(p: Principal, ref: string): Promise<Record<string, unknown>> {
    await this.getProject(p, ref);
    const row = (await this.pool.query(`SELECT settings, ARRAY(SELECT jsonb_object_keys(function_env_enc)) AS env_names
      FROM project_settings WHERE ref = $1`, [ref])).rows[0];
    return row ? this.publicSettings(p, row) : {};
  }

  async updateSettings(p: Principal, ref: string, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    ControlPlane.require(p, "admin");
    await this.getProject(p, ref);
    for (const [k, v] of Object.entries(patch)) {
      if (!Object.hasOwn(SETTINGS_KEYS, k)) throw new HttpError(400, `unknown setting: ${k}`);
      const ok = (SETTINGS_KEYS as Record<string, (v: unknown) => boolean>)[k]!;
      if (!ok(v)) throw new HttpError(400, `invalid value for ${k}`);
    }
    const cur = ((await this.pool.query(`SELECT settings FROM project_settings WHERE ref = $1`, [ref])).rows[0]?.settings ?? {}) as Record<string, unknown>;
    const { function_env, function_env_patch, ...next } = patch;
    if (function_env !== undefined && function_env_patch !== undefined)
      throw new HttpError(400, "choose either function_env or function_env_patch");
    const namesToRemove: string[] = [];
    const values: Record<string, string> = {};
    for (const [name, value] of Object.entries((function_env ?? function_env_patch ?? {}) as Record<string, string | null>)) {
      if (value !== null && ["SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY"].includes(name))
        throw new HttpError(400, "reserved function variable name");
      if (value === null) namesToRemove.push(name);
      else values[name] = value;
    }
    if (isObj(patch.email_templates)) {
      const merged: Record<string, unknown> = { ...(isObj(cur.email_templates) ? cur.email_templates : {}) };
      for (const [k, v] of Object.entries(patch.email_templates)) merged[k] = { ...(isObj(merged[k]) ? (merged[k] as object) : {}), ...(v as object) };
      next.email_templates = merged;
    }
    if (isObj(patch.auth_providers)) {
      const merged: Record<string, Record<string, unknown>> = { ...(isObj(cur.auth_providers) ? (cur.auth_providers as Record<string, Record<string, unknown>>) : {}) };
      for (const [name, v] of Object.entries(patch.auth_providers as Record<string, Record<string, unknown>>)) {
        const { secret, ...rest } = v;
        const entry: Record<string, unknown> = { ...(merged[name] ?? {}), ...rest };
        if (typeof secret === "string") {
          if (secret) entry.secret_enc = this.vault.seal(secret, `${ref}:oauth:${name}`);
          else delete entry.secret_enc;
        }
        // A provider cannot be switched on without both halves of its credentials.
        if (entry.enabled === true && (!entry.client_id || !entry.secret_enc)) throw new HttpError(400, `${name} needs a client id and a client secret before it can be enabled`);
        merged[name] = entry;
      }
      next.auth_providers = merged;
    }
    if (isObj(patch.oidc_providers)) {
      const merged: Record<string, Record<string, unknown>> = { ...(isObj(cur.oidc_providers) ? (cur.oidc_providers as Record<string, Record<string, unknown>>) : {}) };
      for (const [name, v] of Object.entries(patch.oidc_providers as Record<string, Record<string, unknown> | null>)) {
        if (v === null) { delete merged[name]; continue; }
        const { secret, ...rest } = v;
        const entry: Record<string, unknown> = { ...(merged[name] ?? {}), ...rest };
        if (typeof secret === "string") {
          if (secret) entry.secret_enc = this.vault.seal(secret, `${ref}:oauth:${name}`);
          else delete entry.secret_enc;
        }
        if (entry.enabled === true && (!entry.issuer || !entry.client_id || !entry.secret_enc)) throw new HttpError(400, `${name} needs an issuer, a client id and a client secret before it can be enabled`);
        merged[name] = entry;
      }
      if (Object.keys(merged).length > 5) throw new HttpError(400, "at most 5 custom providers per project");
      next.oidc_providers = merged;
    }
    // Merge only the submitted names against the current row, even with concurrent dashboard edits.
    const r = await this.pool.query(`UPDATE project_settings SET settings = settings || $2::jsonb,
        function_env_enc = ((CASE WHEN $3::boolean THEN '{}'::jsonb ELSE function_env_enc END) - $4::text[]) || $5::jsonb
      WHERE ref = $1 RETURNING settings, ARRAY(SELECT jsonb_object_keys(function_env_enc)) AS env_names`,
      [ref, JSON.stringify(next), function_env !== undefined, namesToRemove, JSON.stringify(sealEnv(this.vault, ref, values))]);
    if (!r.rows[0]) throw new HttpError(409, "project settings unavailable");
    await this.audit(p.tokenId, p.orgId, "project.settings", ref, { keys: Object.keys(patch) });
    return this.publicSettings(p, r.rows[0]);
  }

  // ---- functions ----

  async deployFunction(p: Principal, ref: string, name: string, source: string, verifyJwt = true) {
    ControlPlane.require(p, "admin");
    await this.getProject(p, ref);
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) throw new HttpError(400, "function name must be 1-40 chars of a-z, 0-9, -");
    if (typeof source !== "string" || !source.trim() || Buffer.byteLength(source) > 256 * 1024) throw new HttpError(400, "source must be a non-empty string up to 256 KB");
    const syntax = await checkSyntax(source);
    if (syntax) throw new HttpError(400, `syntax error: ${syntax}`);
    const n = Number((await this.pool.query(`SELECT count(*)::int AS n FROM functions WHERE ref = $1 AND name <> $2`, [ref, name])).rows[0].n);
    if (n >= 50) throw new HttpError(409, "function limit reached (50 per project)");
    const r = await this.pool.query(
      `INSERT INTO functions (ref, name, source, verify_jwt) VALUES ($1, $2, $3, $4)
       ON CONFLICT (ref, name) DO UPDATE SET source = EXCLUDED.source, verify_jwt = EXCLUDED.verify_jwt, version = functions.version + 1, updated_at = now()
       RETURNING name, version, verify_jwt, updated_at`,
      [ref, name, source, verifyJwt],
    );
    await this.audit(p.tokenId, p.orgId, "function.deploy", ref, { name, version: r.rows[0].version });
    return r.rows[0];
  }

  async listFunctions(p: Principal, ref: string) {
    await this.getProject(p, ref);
    return (await this.pool.query(`SELECT name, version, verify_jwt, updated_at, length(source) AS size FROM functions WHERE ref = $1 ORDER BY name`, [ref])).rows;
  }

  async getFunction(p: Principal, ref: string, name: string) {
    await this.getProject(p, ref);
    const r = (await this.pool.query(`SELECT name, version, verify_jwt, updated_at, source FROM functions WHERE ref = $1 AND name = $2`, [ref, name])).rows[0];
    if (!r) throw new HttpError(404, "function not found");
    return r;
  }

  async deleteFunction(p: Principal, ref: string, name: string) {
    ControlPlane.require(p, "admin");
    await this.getProject(p, ref);
    const r = await this.pool.query(`DELETE FROM functions WHERE ref = $1 AND name = $2`, [ref, name]);
    if (!r.rowCount) throw new HttpError(404, "function not found");
    await this.audit(p.tokenId, p.orgId, "function.delete", ref, { name });
  }

  /** For the gateway: the deployed source, no principal involved. */
  async functionSource(ref: string, name: string) {
    const row = (await this.pool.query<{ source: string; version: number; verify_jwt: boolean; function_env_enc: Record<string, string> }>(
      `SELECT f.source, f.version, f.verify_jwt, s.function_env_enc
       FROM functions f JOIN project_settings s USING (ref) WHERE f.ref = $1 AND f.name = $2`, [ref, name])).rows[0];
    if (!row) return null;
    const { function_env_enc, ...fn } = row;
    return { ...fn, environment: () => openEnv(this.vault, ref, function_env_enc) };
  }

  async auditLog(p: Principal, limit = 50) {
    ControlPlane.require(p, "admin");
    // Hide historical free-text fields too, without rewriting the stored audit trail.
    return (await this.pool.query(`SELECT id, actor, action, target,
        CASE action WHEN 'project.sql' THEN meta - 'statement' WHEN 'ai.ask' THEN meta - 'question'
          WHEN 'project.create_failed' THEN meta - 'error' WHEN 'member.remove' THEN meta - 'email'
          WHEN 'member.invite' THEN meta - 'email' ELSE meta END AS meta, at
      FROM audit_log WHERE org_id = $1 ORDER BY id DESC LIMIT $2`, [p.orgId, Math.min(limit, 200)])).rows;
  }

  // ---- internal (gateway and background jobs; never exposed through the API) ----

  /** One lookup for the data plane: status, plan, settings and (if active) decrypted secrets. Null if unknown. */
  async resolve(ref: string): Promise<Resolved | null> {
    if (!/^[a-z0-9]{20}$/.test(ref)) return null;
    const r = await this.pool.query(
      `SELECT p.status, p.plan, p.db_name, p.org_id, p.cluster_id, s.jwt_secret_enc, s.db_password_enc, s.anon_key,
              coalesce(ps.settings, '{}'::jsonb) AS settings
       FROM projects p LEFT JOIN project_secrets s ON s.ref = p.ref LEFT JOIN project_settings ps ON ps.ref = p.ref
       WHERE p.ref = $1`,
      [ref],
    );
    const row = r.rows[0];
    if (!row) return null;
    const out: Resolved = { ref, status: row.status, plan: row.plan, orgId: row.org_id, dbName: row.db_name, clusterId: row.cluster_id, adminUrl: await this.clusters.adminUrl(row.cluster_id), settings: row.settings };
    if (row.status === "active" && row.jwt_secret_enc) {
      out.secrets = {
        jwtSecret: this.vault.open(row.jwt_secret_enc, ref),
        dbPassword: this.vault.open(row.db_password_enc, ref),
        anonKey: row.anon_key,
      };
    }
    return out;
  }

  /** Decrypted secrets for a live project. The gateway (Phase 2) uses this to verify keys and reach the database. */
  async secretsFor(ref: string): Promise<ProjectSecrets | null> {
    const r = await this.pool.query(
      `SELECT s.* FROM project_secrets s JOIN projects p USING (ref) WHERE ref = $1 AND p.status = 'active'`,
      [ref],
    );
    const s = r.rows[0];
    if (!s) return null;
    return {
      jwtSecret: this.vault.open(s.jwt_secret_enc, ref),
      serviceKey: this.vault.open(s.service_key_enc, ref),
      dbPassword: this.vault.open(s.db_password_enc, ref),
      anonKey: s.anon_key,
    };
  }

  /** Permanently drop the databases of projects deleted longer than `retentionMs` ago. Returns the refs purged. */
  async purgeDeleted(retentionMs: number, removeExternal?: (ref: string) => Promise<void>,
    exclusive?: (ref: string, work: () => Promise<void>) => Promise<void>): Promise<string[]> {
    const due = (await this.pool.query<{ ref: string; org_id: string }>(
      `SELECT ref, org_id FROM projects p WHERE status = 'deleted' AND moving_to IS NULL AND move_cleanup IS NULL AND deleted_at <= now() - ($1 || ' milliseconds')::interval
       AND NOT EXISTS (SELECT 1 FROM restore_journal j WHERE j.ref=p.ref)`,
      [retentionMs],
    )).rows;
    const purged: string[] = [];
    for (const { ref, org_id } of due) {
      const purge = async () => {
        // A different leader may already have finished this candidate.
        if (exclusive && !(await this.pool.query("SELECT 1 FROM projects WHERE ref=$1 AND status='deleted' AND moving_to IS NULL AND move_cleanup IS NULL AND NOT EXISTS (SELECT 1 FROM restore_journal WHERE ref=$1)", [ref])).rowCount) return;
        await removeExternal?.(ref);
        await dropProject(await this.adminUrlFor(ref), ref);
        // One statement makes control cleanup, the tombstone and its audit record atomic.
        const result = await this.pool.query(`WITH purged AS (
          UPDATE projects SET status='purged', updated_at=now() WHERE ref=$1 AND status='deleted'
            AND move_cleanup IS NULL AND moving_to IS NULL AND NOT EXISTS (SELECT 1 FROM restore_journal WHERE ref=$1) RETURNING ref
        ), cleared_functions AS (DELETE FROM functions WHERE ref IN (SELECT ref FROM purged)),
           cleared_pipelines AS (DELETE FROM pipelines WHERE ref IN (SELECT ref FROM purged)),
           cleared_function_logs AS (DELETE FROM function_logs WHERE ref IN (SELECT ref FROM purged)),
           cleared_request_logs AS (DELETE FROM request_logs WHERE ref IN (SELECT ref FROM purged)),
           cleared_settings AS (DELETE FROM project_settings WHERE ref IN (SELECT ref FROM purged)),
           cleared_secrets AS (DELETE FROM project_secrets WHERE ref IN (SELECT ref FROM purged))
        INSERT INTO audit_log (actor,org_id,action,target,meta)
          SELECT 'system',$2,'project.purge',ref,'{}'::jsonb FROM purged`, [ref, org_id]);
        if (result.rowCount) purged.push(ref);
      };
      if (exclusive) await exclusive(ref, purge);
      else await purge();
    }
    return purged;
  }

  /** Clean up after a crash mid-provision: stuck rows become failed and any leftover database or role is dropped. */
  async reconcile(stuckForMs = 10 * 60_000): Promise<string[]> {
    const stuck = (await this.pool.query<{ ref: string; org_id: string }>(
      `SELECT ref, org_id FROM projects WHERE status = 'provisioning' AND updated_at <= now() - ($1 || ' milliseconds')::interval`,
      [stuckForMs],
    )).rows;
    for (const { ref, org_id } of stuck) {
      await dropProject(await this.adminUrlFor(ref), ref);
      await this.setStatus(ref, ["provisioning"], "failed");
      await this.audit("system", org_id, "project.reconcile", ref);
    }
    return stuck.map((r) => r.ref);
  }
}
