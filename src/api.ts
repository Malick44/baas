import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type { ProjectAdmin } from "./admin-sql.js";
import { stageSnapshot } from "./snapshot.js";
import type { AiAssistant } from "./ai/assistant.js";
import type { BackupService } from "./backup.js";
import type { PitrService } from "./pitr.js";
import type { ClusterMover } from "./clusters.js";
import type { Coordinator } from "./coordinator.js";
import type { Limits } from "./limits.js";
import type { MigrationReport } from "./storage-migrate.js";
import { ControlPlane, HttpError, type Principal, type ProjectRow, type Role } from "./control.js";
import type { AuthService } from "./authsvc.js";
import type { ExtensionService } from "./extensions.js";
import type { FunctionService } from "./functions.js";
import type { PipelineService } from "./pipelines.js";
import { DEFAULT_TEMPLATES } from "./mailer.js";
import { Members } from "./members.js";
import { PROVIDERS } from "./oauth.js";
import { PLANS, planOf } from "./plans.js";
import type { Mailer } from "./mailer.js";
import type { UsageService } from "./usage.js";
import type { Vault } from "./vault.js";
import type { PoolManager } from "./pools.js";
import type { StorageService } from "./storage.js";
import type { RealtimeHub } from "./realtime.js";
import type { ProjectCtx } from "./gateway.js";
import { handleRest, ident, type RestRequest } from "./rest.js";

/** Optional platform services the management API exposes. Each route group is mounted only if its service is given. */
export type ApiOps = {
  storage?: StorageService;
  realtime?: RealtimeHub;
  projectPool?: PoolManager;
  admin?: ProjectAdmin;
  usage?: UsageService;
  backups?: BackupService;
  pitr?: PitrService;
  mover?: ClusterMover;
  coordinator?: Coordinator;
  /** Copy files from the old storage directory into the S3 bucket (only when S3 is the backend). */
  storageMigrate?: () => Promise<MigrationReport>;
  /** Failed-attempt counters shared by every node. */
  limits?: Limits;
  functions?: FunctionService;
  ai?: AiAssistant;
  pipelines?: PipelineService;
  extensions?: ExtensionService;
  auth?: AuthService;
  /** Where the data plane listens, so clients can build <ref>.<domain> URLs. */
  gateway?: { domain: string; scheme: string; port: number | null };
  /** Hostname the dashboard is served on behind a proxy; certificates may be issued for it too. */
  dashboardHost?: string;
  /** For sealing authenticator secrets. */
  vault?: Vault;
  /** Sends members' password reset emails. */
  mailer?: Mailer;
  /** Public address of the dashboard, for links in emails (for example https://baas.example.com). */
  dashboardUrl?: string;
  /** Directory holding the dashboard's static files. */
  dashboardDir?: string;
};

const ROLES: Role[] = ["developer", "admin", "owner"];

const view = (p: ProjectRow) => ({
  ref: p.ref, name: p.name, status: p.status, plan: p.plan, cluster: p.cluster_id, created_at: p.created_at, updated_at: p.updated_at,
});

function body(req: FastifyRequest): Record<string, unknown> {
  const b = req.body;
  if (b === null || typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "expected a JSON object body");
  return b as Record<string, unknown>;
}

function text(v: unknown, field: string, max = 80): string {
  if (typeof v !== "string" || !v.trim() || v.length > max) throw new HttpError(400, `${field} must be a non-empty string up to ${max} chars`);
  return v.trim();
}

/** Keep the legacy denial and the operator-only action together. */
export function mountBaseBackupRoutes(app: FastifyInstance, pitr: Pick<PitrService, "takeBaseBackup">,
  projectAccess: (req: FastifyRequest) => Promise<unknown>, operator: (req: FastifyRequest) => void) {
  app.post("/v1/projects/:ref/pitr/base-backup", async req => {
    await projectAccess(req);
    throw new HttpError(403, "Cluster base backups require a platform operator");
  });
  app.post<{ Params: { id: string } }>("/v1/admin/clusters/:id/pitr/base-backup", async (req, reply) => {
    await operator(req);
    return reply.code(201).send(await pitr.takeBaseBackup(req.params.id));
  });
}

/** Management API. `bootstrapToken` is the platform-operator secret that creates organisations. */
export function buildApi(control: ControlPlane, bootstrapToken: string, ops: ApiOps = {}): FastifyInstance {
  if (bootstrapToken.length < 24) throw new Error("bootstrap token must be at least 24 characters");
  const app = Fastify({ logger: false, requestTimeout: 120_000, keepAliveTimeout: 10_000 });

  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-request-id", req.id);
    if (req.url.startsWith("/v1/")) reply.header("cache-control", "private, no-store");
  });
  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) return reply.code(err.statusCode).send({ error: "invalid request" });
    return reply.code(500).send({ error: "internal error" });
  });

  const members = new Members(control, { limits: ops.limits, vault: ops.vault, mailer: ops.mailer, dashboardUrl: ops.dashboardUrl });

  const bearer = (req: FastifyRequest) => /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];

  async function principal(req: FastifyRequest, allowPasswordChange = false): Promise<Principal> {
    const t = bearer(req);
    const p = t ? await control.authenticate(t) : null;
    if (!p) throw new HttpError(401, "missing or invalid token");
    if (!allowPasswordChange) ControlPlane.requireReady(p);
    return p;
  }

  /** The platform operator's secret: needed to create organisations and to manage infrastructure (clusters, placement). */
  const operator = (req: FastifyRequest) => {
    const given = Buffer.from(String(req.headers["x-bootstrap-token"] ?? ""));
    const want = Buffer.from(bootstrapToken);
    if (given.length !== want.length || !timingSafeEqual(given, want)) throw new HttpError(401, "invalid bootstrap token");
  };

  app.post("/v1/organizations", async (req, reply) => {
    operator(req);
    const b = body(req);
    const { org, ownerToken } = await control.createOrg(text(b.name, "name"), text(b.slug, "slug", 40));
    // Optionally create the first owner's dashboard account in the same call.
    const owner = b.owner_email !== undefined ? await members.bootstrapOwner(org.id, b.owner_email, b.owner_password, b.owner_name) : undefined;
    return reply.code(201).send({ organization: org, owner_token: ownerToken, ...(owner ? { owner } : {}) });
  });

  if (ops.storageMigrate) {
    const migrate = ops.storageMigrate;
    app.post("/v1/admin/storage/migrate", async (req) => {
      operator(req);
      const r = await migrate();
      await control.audit("operator", null, "storage.migrate", null, r);
      return r;
    });
  }

  // ---- nodes (operator only) ----

  if (ops.coordinator) {
    const nodes = ops.coordinator;
    app.get("/v1/admin/nodes", async (req) => { operator(req); return nodes.list(); });
  }

  // ---- clusters (operator only) ----

  app.get("/v1/admin/clusters", async (req) => { operator(req); return control.clusters.list(); });
  app.post("/v1/admin/clusters", async (req, reply) => {
    operator(req);
    const cluster = await control.clusters.add(body(req));
    await control.audit("operator", null, "cluster.add", cluster.id, { host: cluster.host });
    return reply.code(201).send(cluster);
  });
  app.patch<{ Params: { id: string } }>("/v1/admin/clusters/:id", async (req) => {
    operator(req);
    const cluster = await control.clusters.update(req.params.id, body(req));
    await control.audit("operator", null, "cluster.update", req.params.id, { keys: Object.keys(body(req)) });
    return cluster;
  });
  app.delete<{ Params: { id: string } }>("/v1/admin/clusters/:id", async (req, reply) => {
    operator(req);
    await control.clusters.remove(req.params.id);
    await ops.pitr?.forgetCluster(req.params.id);
    await control.audit("operator", null, "cluster.remove", req.params.id);
    return reply.code(204).send();
  });
  if (ops.mover) {
    const mover = ops.mover;
    app.get("/v1/admin/moves", async req => {
      operator(req);
      return (await control.pool.query(`SELECT ref, cluster_id, moving_to, move_cleanup, updated_at
        FROM projects WHERE moving_to IS NOT NULL OR move_cleanup IS NOT NULL ORDER BY updated_at`)).rows;
    });
    app.post<{ Params: { ref: string } }>("/v1/admin/projects/:ref/move", async (req) => {
      operator(req);
      const to = body(req).cluster;
      if (typeof to !== "string") throw new HttpError(400, "cluster is required");
      return mover.move(req.params.ref, to);
    });
  }

  // ---- dashboard accounts ----

  app.post("/v1/auth/login", async (req) => {
    const b = body(req);
    return members.login(b.email, b.password);
  });
  app.post("/v1/auth/mfa", async (req) => {
    const b = body(req);
    return members.loginMfa(b.mfa_token, b.code);
  });
  app.post("/v1/auth/forgot", async (req, reply) => {
    await members.forgotPassword(body(req).email);
    return reply.code(202).send({});
  });
  app.post("/v1/auth/reset", async (req, reply) => {
    const b = body(req);
    await members.resetWithToken(b.token, b.password);
    return reply.code(204).send();
  });
  app.post("/v1/me/mfa/enroll", async (req) => members.mfaEnroll(await principal(req)));
  app.post("/v1/me/mfa/verify", async (req) => members.mfaVerify(await principal(req), body(req).code));
  app.post("/v1/me/mfa/disable", async (req, reply) => {
    const b = body(req);
    await members.mfaDisable(await principal(req), b.password, b.code);
    return reply.code(204).send();
  });
  app.delete<{ Params: { id: string } }>("/v1/members/:id/mfa", async (req, reply) => {
    await members.removeMfaFor(await principal(req), req.params.id);
    return reply.code(204).send();
  });
  app.post("/v1/auth/logout", async (req, reply) => {
    await members.logout(await principal(req, true));
    return reply.code(204).send();
  });
  app.post("/v1/auth/accept-invite", async (req, reply) => {
    const b = body(req);
    return reply.code(201).send(await members.acceptInvite(b.token, b.password, b.name));
  });
  app.post("/v1/me/password", async (req, reply) => {
    const b = body(req);
    await members.changePassword(await principal(req, true), b.current_password, b.new_password);
    return reply.code(204).send();
  });
  app.get("/v1/members", async (req) => members.list(await principal(req)));
  app.post("/v1/members/invites", async (req, reply) => {
    const b = body(req);
    return reply.code(201).send(await members.invite(await principal(req), b.email, b.role));
  });
  app.delete<{ Params: { id: string } }>("/v1/members/invites/:id", async (req, reply) => {
    await members.revokeInvite(await principal(req), req.params.id);
    return reply.code(204).send();
  });
  app.patch<{ Params: { id: string } }>("/v1/members/:id", async (req, reply) => {
    await members.setRole(await principal(req), req.params.id, body(req).role);
    return reply.code(204).send();
  });
  app.delete<{ Params: { id: string } }>("/v1/members/:id", async (req, reply) => {
    await members.remove(await principal(req), req.params.id);
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string } }>("/v1/members/:id/password", async (req, reply) => {
    await members.setPasswordFor(await principal(req), req.params.id, body(req).password);
    return reply.code(204).send();
  });

  app.post("/v1/tokens", async (req, reply) => {
    const p = await principal(req);
    const b = body(req);
    const role = b.role as Role;
    if (!ROLES.includes(role)) throw new HttpError(400, `role must be one of ${ROLES.join(", ")}`);
    return reply.code(201).send({ token: await control.createToken(p, text(b.name, "name"), role) });
  });

  app.delete<{ Params: { id: string } }>("/v1/tokens/:id", async (req, reply) => {
    await control.revokeToken(await principal(req), req.params.id);
    return reply.code(204).send();
  });

  app.post("/v1/projects", async (req, reply) => {
    const p = await principal(req);
    return reply.code(201).send(view(await control.createProject(p, text(body(req).name, "name"))));
  });

  app.get("/v1/projects", async (req) => (await control.listProjects(await principal(req))).map(view));

  app.get<{ Params: { ref: string } }>("/v1/projects/:ref", async (req) => view(await control.getProject(await principal(req), req.params.ref)));

  app.post<{ Params: { ref: string } }>("/v1/projects/:ref/pause", async (req) => view(await control.pauseProject(await principal(req), req.params.ref)));
  app.post<{ Params: { ref: string } }>("/v1/projects/:ref/resume", async (req) => view(await control.resumeProject(await principal(req), req.params.ref)));

  app.delete<{ Params: { ref: string } }>("/v1/projects/:ref", async (req) => view(await control.deleteProject(await principal(req), req.params.ref)));

  app.get<{ Params: { ref: string } }>("/v1/projects/:ref/api-keys", async (req) => control.apiKeys(await principal(req), req.params.ref));
  app.post<{ Params: { ref: string } }>("/v1/projects/:ref/api-keys/service", async (req, reply) => {
    reply.header("cache-control", "private, no-store");
    return control.apiKeys(await principal(req), req.params.ref, true);
  });

  app.get<{ Params: { ref: string } }>("/v1/projects/:ref/settings", async (req) => control.getSettings(await principal(req), req.params.ref));
  app.patch<{ Params: { ref: string } }>("/v1/projects/:ref/settings", async (req) => {
    const b = body(req);
    if (b.email_confirm === true && ops.auth && !ops.auth.emailConfigured)
      throw new HttpError(400, "Email delivery is not configured on this server, so confirmation emails cannot be sent. Ask the operator to set SMTP_URL.");
    return control.updateSettings(await principal(req), req.params.ref, b);
  });

  /** Everything the dashboard's Authentication settings need in one call. */
  app.get<{ Params: { ref: string } }>("/v1/projects/:ref/auth-config", async (req) => {
    const p = await principal(req);
    const settings = await control.getSettings(p, req.params.ref);
    const g = ops.gateway;
    const base = g ? `${g.scheme}://${req.params.ref}.${g.domain}${g.port ? `:${g.port}` : ""}` : null;
    const given = (settings.auth_providers ?? {}) as Record<string, { enabled?: boolean; client_id?: string; secret_set?: boolean }>;
    return {
      email_delivery: ops.auth ? ops.auth.emailConfigured : false,
      sms_delivery: ops.auth ? ops.auth.smsConfigured : false,
      callback_url: base ? `${base}/auth/v1/callback` : null,
      custom_providers: Object.entries((settings.oidc_providers ?? {}) as Record<string, Record<string, unknown>>).map(([id, v]) => ({ id, label: v.label ?? id, enabled: v.enabled === true, issuer: v.issuer ?? "", client_id: v.client_id ?? "", scopes: v.scopes ?? "openid email profile", secret_set: v.secret_set === true })),
      providers: Object.entries(PROVIDERS).map(([id, v]) => ({ id, label: v.label, enabled: given[id]?.enabled === true, client_id: given[id]?.client_id ?? "", secret_set: given[id]?.secret_set === true })),
      templates: DEFAULT_TEMPLATES,
      settings,
    };
  });

  app.get("/v1/audit-log", async (req) => control.auditLog(await principal(req)));

  app.get("/healthz", async () => ({ ok: true }));

  /**
   * Lets a TLS proxy (Caddy's on-demand certificates) ask "is this a hostname I should get a certificate for?" before it asks Let's Encrypt.
   * Answers 200 only for the dashboard host and for <ref>.<domain> of a project that exists, so strangers cannot make the proxy
   * request certificates for arbitrary names. It reveals only whether a name is served, which the name itself already shows.
   */
  app.get("/v1/tls-check", async (req, reply) => {
    const host = String((req.query as Record<string, string>).domain ?? "").toLowerCase();
    const g = ops.gateway;
    if (host && ops.dashboardHost && host === ops.dashboardHost.toLowerCase()) return reply.code(200).send({ ok: true });
    const m = g ? new RegExp(`^([a-z0-9]{20})\\.${g.domain.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`).exec(host) : null;
    const project = m ? await control.resolve(m[1]!) : null;
    if (project && project.status !== "deleted" && project.status !== "purged") return reply.code(200).send({ ok: true });
    return reply.code(404).send({ ok: false });
  });

  const refParam = (req: FastifyRequest) => (req.params as { ref: string }).ref;
  /** Authenticate and confirm the project belongs to the caller's organisation and is usable. */
  const owned = async (req: FastifyRequest, min: Role = "developer") => {
    const p = await principal(req);
    ControlPlane.require(p, min);
    const project = await control.getProject(p, refParam(req));
    return { p, project, ref: project.ref };
  };

  app.get("/v1/me", async (req) => {
    const p = await principal(req, true);
    return { ...(await control.whoami(p)), member: await members.me(p) };
  });
  app.get("/v1/plans", async () => Object.fromEntries(Object.entries(PLANS)));

  app.patch<{ Params: { ref: string } }>("/v1/projects/:ref", async (req) => {
    const p = await principal(req);
    return view(await control.setPlan(p, refParam(req), text(body(req).plan, "plan", 20)));
  });

  // ---- functions ----
  app.get<{ Params: { ref: string } }>("/v1/projects/:ref/functions", async (req) => control.listFunctions(await principal(req), refParam(req)));
  app.get<{ Params: { ref: string; name: string } }>("/v1/projects/:ref/functions/:name", async (req) => control.getFunction(await principal(req), refParam(req), req.params.name));
  app.put<{ Params: { ref: string; name: string } }>("/v1/projects/:ref/functions/:name", async (req) => {
    const b = body(req);
    return control.deployFunction(await principal(req), refParam(req), req.params.name, b.source as string, b.verify_jwt !== false);
  });
  app.delete<{ Params: { ref: string; name: string } }>("/v1/projects/:ref/functions/:name", async (req, reply) => {
    await control.deleteFunction(await principal(req), refParam(req), req.params.name);
    return reply.code(204).send();
  });
  if (ops.functions) {
    app.get<{ Params: { ref: string; name: string } }>("/v1/projects/:ref/functions/:name/logs", async (req) => {
      const { ref } = await owned(req, "admin");
      return (await ops.functions!.logsFor(ref, req.params.name)).reverse();
    });
  }

  // ---- database access for admins ----
  if (ops.projectPool && ops.usage) {
    const pm = ops.projectPool, usage = ops.usage;
    const admitted = new WeakMap<FastifyRequest, { ref: string; started: number }>();
    app.addHook("onResponse", async (req, reply) => {
      const record = admitted.get(req);
      if (record) usage.done(record.ref, req, reply.statusCode, Number(reply.getHeader("content-length") ?? 0), Date.now() - record.started);
    });
    const dashboard = async (req: FastifyRequest, action: string, actor?: Principal) => {
      actor ??= await principal(req);
      const current = await dashboardProject(control, pm, actor, refParam(req));
      await usage.admit(current.ref, current, req);
      admitted.set(req, { ref: current.ref, started: Date.now() });
      await control.audit(actor.tokenId, actor.orgId, action, current.ref, { method: req.method });
      return current;
    };
    if (ops.admin) {
      app.post<{ Params: { ref: string } }>("/v1/projects/:ref/snapshot", {
        bodyLimit: 16 * 1024 * 1024,
        onRequest: async req => { await dashboard(req, "project.snapshot.stage"); },
      }, async req => {
        const actor = await principal(req);
        const target = await dashboardProject(control, pm, actor, refParam(req));
        const totals = await stageSnapshot(pm, target, req.body);
        await control.audit(actor.tokenId, actor.orgId, "project.snapshot.verified", target.ref, totals);
        return totals;
      });
    }
    if (ops.storage) {
      const storage = ops.storage;
      app.register(async scoped => {
        // Storage expects raw bytes even for JSON files. Keep this parser local to the plugin.
        scoped.removeAllContentTypeParsers();
        scoped.addContentTypeParser(/.*/, { parseAs: "buffer", bodyLimit: 52_428_800 }, (_req, data, done) => done(null, data));
        scoped.addHook("onRoute", route => {
          route.bodyLimit = route.url.endsWith("/object/:bucket/*") && route.method === "POST" ? 52_428_800 : 1_048_576;
        });
        scoped.addHook("onRequest", async req => {
          await dashboard(req, "project.storage");
        });
        scoped.addHook("onSend", async (_req, reply, payload) => {
          if (reply.hasHeader("content-security-policy")) {
            // Never serve a tenant-supplied active media type on the dashboard origin.
            reply.header("content-disposition", "attachment").header("content-type", "application/octet-stream");
          }
          return payload;
        });
        const authenticate = async (req: FastifyRequest): Promise<ProjectCtx> => {
          const project = await dashboardProject(control, pm, await principal(req), refParam(req));
          return { ref: project.ref, project, who: { role: "service_role", claims: { role: "service_role", exp: Math.floor(Date.now()/1000) + 60 } } };
        };
        storage.mount(scoped, { authenticate, withCtx: async (req, _reply, fn) => fn(await authenticate(req)) });
      }, { prefix: "/v1/projects/:ref" });
    }
    if (ops.realtime) {
      const realtime = ops.realtime;
      app.get<{ Params: { ref: string; table: string } }>("/v1/projects/:ref/inspect/:table", async (req, reply) => {
        ident(req.params.table, "table");
        const actor = await principal(req);
        const project = await dashboard(req, "project.inspect", actor);
        const stream = realtime.inspect(project.ref, req.params.table, () =>
          inspectorActive(control, actor, project.ref, project.clusterId));
        reply.raw.once("close", () => stream.destroy());
        return reply.type("application/x-ndjson").header("x-accel-buffering", "no").send(stream);
      });
    }
    app.route<{ Params: { ref: string; table: string } }>({
      method: ["GET", "POST", "PATCH", "DELETE"], url: "/v1/projects/:ref/rows/:table",
      handler: async (req, reply) => {
        const table = req.params.table;
        ident(table, "table");
        const { ref } = await dashboard(req, "project.rows");
        const out = await handleRest(pm, {
          ref, role: "service_role", claims: { role: "service_role" }, method: req.method,
          path: table, query: req.query as RestRequest["query"], headers: { prefer: "count=exact" },
          body: req.body === undefined ? undefined : Buffer.from(JSON.stringify(req.body)),
        });
        return reply.code(out.status).headers(out.headers).send(out.body);
      },
    });
    if (ops.auth) {
      const auth = ops.auth;
      const users = "/v1/projects/:ref/auth-users";
      app.get(users, async req => {
        const project = await dashboard(req, "project.users.list");
        return auth.adminList(project.ref, project, 1, 100);
      });
      app.post(users, async (req, reply) => {
        const { ref } = await dashboard(req, "project.users.create");
        const { email, password, email_confirm } = body(req);
        return reply.code(201).send(await auth.adminCreate(ref, { email, password, email_confirm: email_confirm === true }));
      });
      app.put<{ Params: { id: string } }>(users + "/:id", async req => {
        const { ref } = await dashboard(req, "project.users.update");
        const { email_confirm, ban_duration } = body(req);
        if (email_confirm === true) return auth.adminUpdate(ref, req.params.id, { email_confirm });
        if (ban_duration === "none" || ban_duration === "876000h") return auth.adminUpdate(ref, req.params.id, { ban_duration });
        throw new HttpError(400, "unsupported user update");
      });
      app.delete<{ Params: { id: string } }>(users + "/:id", async (req, reply) => {
        const { ref } = await dashboard(req, "project.users.delete");
        await auth.adminDelete(ref, req.params.id);
        return reply.code(204).send();
      });
      app.delete<{ Params: { id: string } }>(users + "/:id/factors", async (req, reply) => {
        const project = await dashboard(req, "project.users.remove_factors");
        await auth.adminRemoveFactors(project.ref, project, req.params.id);
        return reply.code(204).send();
      });
    }
  }
  if (ops.admin) {
    app.post<{ Params: { ref: string } }>("/v1/projects/:ref/sql", async (req) => {
      const { p, ref } = await owned(req, "admin");
      const q = body(req).query;
      const results = await ops.admin!.run(ref, q as string);
      // Even a short SQL excerpt can contain credentials or personal data.
      await control.audit(p.tokenId, p.orgId, "project.sql", ref, {
        result_count: results.length, truncated: results.some((r) => r.truncated),
      });
      return { results };
    });
    app.post<{ Params: { ref: string } }>("/v1/projects/:ref/policy-test", async (req) => {
      const { ref } = await owned(req, "admin");
      const b = body(req);
      return ops.admin!.testAccess(ref, b.table, b.as);
    });
    app.get<{ Params: { ref: string } }>("/v1/projects/:ref/tables", async (req) => ops.admin!.tables((await owned(req)).ref));
  }

  // ---- AI assistant ----
  if (ops.ai) {
    const ai = ops.ai;
    app.get<{ Params: { ref: string } }>("/v1/projects/:ref/ai", async (req) => ai.status(await principal(req), refParam(req)));
    app.post<{ Params: { ref: string } }>("/v1/projects/:ref/ai/enable", async (req) => ai.setEnabled(await principal(req), refParam(req), true));
    app.post<{ Params: { ref: string } }>("/v1/projects/:ref/ai/disable", async (req) => ai.setEnabled(await principal(req), refParam(req), false));
    app.post<{ Params: { ref: string } }>("/v1/projects/:ref/ai/ask", async (req) => {
      const b = body(req);
      return ai.ask(await principal(req), refParam(req), b.question, b.history, b.as);
    });
    app.put<{ Params: { ref: string } }>("/v1/projects/:ref/ai/config", async (req) => {
      const b = body(req);
      if (typeof b.allowBypassRls !== "boolean") throw new HttpError(400, "allowBypassRls must be true or false");
      return ai.setAllowBypass(await principal(req), refParam(req), b.allowBypassRls);
    });
    app.get<{ Params: { ref: string } }>("/v1/projects/:ref/ai/users", async (req) => ai.listUsers(await principal(req), refParam(req), String((req.query as Record<string, string>).q ?? "")));
  }

  // ---- pipelines (row changes to a webhook) ----
  if (ops.pipelines) {
    const pl = ops.pipelines;
    const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
    app.get("/v1/projects/:ref/pipelines", async (req) => pl.list(await principal(req), refParam(req)));
    app.post("/v1/projects/:ref/pipelines", async (req, reply) => reply.code(201).send(await pl.create(await principal(req), refParam(req), body(req))));
    app.patch("/v1/projects/:ref/pipelines/:id", async (req) => pl.update(await principal(req), refParam(req), idOf(req), body(req)));
    app.delete("/v1/projects/:ref/pipelines/:id", async (req, reply) => {
      await pl.remove(await principal(req), refParam(req), idOf(req));
      return reply.code(204).send();
    });
    app.post("/v1/projects/:ref/pipelines/:id/rotate-secret", async (req) => pl.rotateSecret(await principal(req), refParam(req), idOf(req)));
    app.post("/v1/projects/:ref/pipelines/:id/test", async (req) => pl.test(await principal(req), refParam(req), idOf(req)));
    app.post("/v1/projects/:ref/pipelines/:id/run", async (req) => pl.run(await principal(req), refParam(req), idOf(req)));
    app.get("/v1/projects/:ref/pipelines/:id/deliveries", async (req) => pl.deliveries(await principal(req), refParam(req), idOf(req)));
  }

  // ---- postgres extensions ----
  if (ops.extensions) {
    const ex = ops.extensions;
    app.get("/v1/projects/:ref/extensions", async (req) => ex.list(await principal(req), refParam(req)));
    app.post("/v1/projects/:ref/extensions", async (req) => {
      const b = body(req);
      return ex.set(await principal(req), refParam(req), b.name, b.install);
    });
  }

  // ---- usage and logs ----
  if (ops.usage) {
    app.get<{ Params: { ref: string } }>("/v1/projects/:ref/usage", async (req) => {
      const { ref, project } = await owned(req);
      const plan = planOf(project.plan);
      return { plan: project.plan, limits: plan, ...(await ops.usage!.report(ref, Number((req.query as Record<string, string>).days) || 30)) };
    });
    app.get<{ Params: { ref: string } }>("/v1/projects/:ref/metrics", async (req) => ops.usage!.metrics((await owned(req)).ref, Number((req.query as Record<string, string>).hours) || 24));
    app.get<{ Params: { ref: string } }>("/v1/projects/:ref/logs", async (req) => ops.usage!.logsFor((await owned(req, "admin")).ref));
  }

  // ---- point-in-time recovery ----
  if (ops.pitr) {
    const pitr = ops.pitr;
    app.get<{ Params: { ref: string } }>("/v1/projects/:ref/pitr", async (req) => {
      const p = await principal(req);
      const project = await control.getProject(p, refParam(req));
      return { ...(await pitr.status(project.cluster_id)), plan_allows: planOf(project.plan).pitr };
    });
    app.post<{ Params: { ref: string } }>("/v1/projects/:ref/pitr/restore", async (req) => {
      const to = body(req).to;
      if (typeof to !== "string" || !/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(to)) throw new HttpError(400, "to must be an ISO date and time, like 2026-10-02T14:30:00Z");
      return pitr.restore(await principal(req), refParam(req), new Date(to));
    });
    mountBaseBackupRoutes(app, pitr, owned, operator);
    // Operator-only cluster management. WAL uploads use a separate per-cluster credential.
    if (pitr.sharedStore) {
      // Where a cluster's archive_command sends WAL when the archive is kept in the shared store. The token is the credential, so no operator secret leaves baas.
      app.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: 256 * 1024 * 1024 }, (_req, body, done) => done(null, body));
      app.put<{ Params: { cluster: string; file: string } }>("/v1/pitr/wal/:cluster/:file", { bodyLimit: 256 * 1024 * 1024 }, async (req, reply) => {
        const token = req.headers["x-archive-token"];
        await pitr.ingestWal(req.params.cluster, req.params.file, typeof token === "string" ? token : "", Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
        return reply.code(200).send({ archived: req.params.file });
      });
      app.get<{ Params: { id: string }; Querystring: { url?: string } }>("/v1/admin/clusters/:id/pitr/archive-command", async (req) => {
        operator(req);
        await control.clusters.adminUrl(req.params.id); // 500s for a cluster that does not exist
        const base = req.query.url ?? `${req.protocol}://${req.headers.host}`;
        return pitr.archiveCommand(req.params.id, base);
      });
    }
    app.get<{ Params: { id: string } }>("/v1/admin/clusters/:id/pitr", async (req) => { operator(req); return pitr.status(req.params.id); });
  } else {
    app.get<{ Params: { ref: string } }>("/v1/projects/:ref/pitr", async (req) => {
      await control.getProject(await principal(req), refParam(req));
      return { enabled: false, archive_mode: "unknown", retention_days: 0, archiver: null, window: null, base_backups: [], plan_allows: false, configured: false };
    });
  }

  // ---- backups ----
  if (ops.backups) {
    app.get("/v1/admin/restores", async req => {
      operator(req);
      return (await control.pool.query(`SELECT ref, cluster_id, operation, phase, previous_oid, staged_oid, updated_at
        FROM restore_journal ORDER BY updated_at`)).rows;
    });
    app.get<{ Params: { ref: string } }>("/v1/projects/:ref/backups", async (req) => ops.backups!.list(await principal(req), refParam(req)));
    app.post<{ Params: { ref: string } }>("/v1/projects/:ref/backups", async (req, reply) => {
      const b = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
      const row = await ops.backups!.create(await principal(req), refParam(req), "manual", typeof b.note === "string" ? b.note.slice(0, 200) : undefined);
      return reply.code(201).send(row);
    });
    app.post<{ Params: { ref: string; id: string } }>("/v1/projects/:ref/backups/:id/restore", async (req) => {
      await ops.backups!.restore(await principal(req), refParam(req), req.params.id);
      return { restored: true };
    });
    app.delete<{ Params: { ref: string; id: string } }>("/v1/projects/:ref/backups/:id", async (req, reply) => {
      await ops.backups!.delete(await principal(req), refParam(req), req.params.id);
      return reply.code(204).send();
    });
  }

  // ---- dashboard ----
  app.get("/v1/config", async () => ({ gateway: ops.gateway ?? null, member_email_reset: members.emailResetAvailable }));
  if (ops.dashboardDir) {
    const dir = ops.dashboardDir;
    const types: Record<string, string> = { "index.html": "text/html; charset=utf-8", "app.js": "text/javascript; charset=utf-8", "qr.js": "text/javascript; charset=utf-8", "session.js": "text/javascript; charset=utf-8", "style.css": "text/css; charset=utf-8" };
    // Snapshot the whole module graph once. Relative imports like ./qr.js inherit
    // the same versioned directory as app.js, even behind a caching proxy.
    const assets = new Map<string, Buffer>();
    let version: string;
    app.addHook("onReady", async () => {
      const hash = createHash("sha256");
      for (const file of Object.keys(types)) {
        const data = await readFile(`${dir}/${file}`);
        hash.update(`${file}:${data.length}:`).update(data);
        assets.set(file, data);
      }
      version = hash.digest("hex").slice(0, 24);
      const html = assets.get("index.html")!.toString("utf8");
      assets.set("index.html", Buffer.from(html.replaceAll("/dashboard/", `/dashboard/${version}/`)));
    });
    const serve = (file: string, reply: import("fastify").FastifyReply, requested?: string) => {
      const data = assets.get(file);
      if (!data || (requested !== undefined && (requested !== version || file === "index.html")))
        throw new HttpError(404, "not found");
      return reply
        .header("content-type", types[file]!)
        .header("cache-control", requested ? "public, max-age=31536000, immutable" : "no-store")
        .header("x-content-type-options", "nosniff")
        .header("x-frame-options", "DENY")
        .header("content-security-policy", "default-src 'self'; connect-src *; img-src 'self' data:; style-src 'self'; frame-ancestors 'none'")
        .send(data);
    };
    app.get("/", (_req, reply) => serve("index.html", reply));
    app.get<{ Params: { file: string } }>("/dashboard/:file", (req, reply) => serve(req.params.file, reply));
    app.get<{ Params: { version: string; file: string } }>("/dashboard/:version/:file",
      (req, reply) => serve(req.params.file, reply, req.params.version));
  }
  return app;
}

export async function dashboardProject(control: ControlPlane, pm: PoolManager, actor: Principal, ref: string) {
  ControlPlane.require(actor, "admin");
  const project = await control.getProject(actor, ref);
  if (project.status !== "active" || project.moving_to || project.org_id !== actor.orgId)
    throw new HttpError(409, "project unavailable");
  const current = await pm.active(ref);
  if (current.ref !== ref || current.clusterId !== project.cluster_id || current.orgId !== actor.orgId)
    throw new HttpError(409, "project placement changed");
  return current;
}

export async function inspectorActive(control: ControlPlane, actor: Principal, ref: string, cluster: string) {
  const result = await control.pool.query(`SELECT 1 FROM api_tokens t
    JOIN projects p ON p.org_id=t.org_id LEFT JOIN members m ON m.id=t.member_id AND m.org_id=t.org_id
    WHERE t.id=$1 AND t.org_id=$2 AND p.ref=$3 AND p.cluster_id=$4 AND p.status='active' AND p.moving_to IS NULL
      AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at>now())
      AND ((t.member_id IS NULL AND t.role IN ('owner','admin'))
        OR (m.role IN ('owner','admin') AND NOT m.must_change_password))`,
    [actor.tokenId, actor.orgId, ref, cluster]);
  return result.rowCount === 1;
}
