import { createHmac, randomBytes, randomInt, scrypt, timingSafeEqual, createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import pg from "pg";
import { HttpError, type Resolved } from "./control.js";
import { signJwt } from "./keys.js";
import { DEFAULT_TEMPLATES, htmlFromText, NoMailer, renderTemplate, type Mailer, type TemplateKind } from "./mailer.js";
import { matchStep, newSecret, otpauthUri, stepAt } from "./totp.js";
import { isProvider, PROVIDERS, type OAuthProvider, type Profile } from "./oauth.js";
import { MemoryLimits, type Limits } from "./limits.js";
import { guardedJson, OidcClient, OidcError, profileFromClaims } from "./oidc.js";
import { NoSms, type SmsSender } from "./sms.js";
import { ALGS, newChallenge, verifyAssertion, verifyRegistration, WebAuthnError } from "./webauthn.js";
import type { PoolManager } from "./pools.js";
import { AUTH_EXTRAS_SQL, urlFor } from "./provision.js";
import type { Vault } from "./vault.js";

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export class AuthError extends HttpError {
  constructor(status: number, readonly errorCode: string, message: string) {
    super(status, message);
  }
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const h = await scryptAsync(pw, salt, 32, SCRYPT);
  return `scrypt$${salt.toString("base64url")}$${h.toString("base64url")}`;
}

export async function verifyPassword(pw: string, stored: string | null): Promise<boolean> {
  // Perform the same expensive work for missing accounts without creating a password hash at import.
  const [alg, salt, hash] = stored === null
    ? ["scrypt", Buffer.alloc(16).toString("base64url"), Buffer.alloc(32).toString("base64url")]
    : stored.split("$");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const h = await scryptAsync(pw, Buffer.from(salt, "base64url"), 32, SCRYPT);
  const want = Buffer.from(hash, "base64url");
  return h.length === want.length && timingSafeEqual(h, want) && stored !== null;
}

const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

// A rotation or MFA upgrade restarts only the idle window. Keep the original
// (spent) row for the lifetime of its family, including on older installations.
const LIVE_REFRESH = `NOT t.revoked AND t.created_at > now() - interval '7 days'
  AND NOT EXISTS (SELECT 1 FROM auth.refresh_tokens first_token
    WHERE first_token.session_id = t.session_id AND first_token.created_at <= now() - interval '30 days')`;

/** One lookup for a request or a whole Realtime feed. Only claims with an
 * active session belonging to the verified subject may retain user access. */
export async function activeSessions(c: pg.PoolClient, claims: Record<string, unknown>[]) {
  const ids = [...new Set(claims.map((x) => x.session_id).filter((id): id is string => typeof id === "string" && UUID.test(id)))];
  const owners = new Map<string, string>();
  if (ids.length) {
    const r = await c.query<{ session_id: string; user_id: string }>(
      `SELECT t.session_id, t.user_id FROM auth.refresh_tokens t JOIN auth.users u ON u.id = t.user_id
       WHERE t.session_id = ANY($1::uuid[]) AND (u.banned_until IS NULL OR u.banned_until <= now()) AND ${LIVE_REFRESH}`, [ids]);
    for (const row of r.rows) owners.set(row.session_id, row.user_id);
  }
  return (who: Record<string, unknown>) => typeof who.session_id === "string" && typeof who.sub === "string" && owners.get(who.session_id) === who.sub;
}

export async function sessionActive(pm: PoolManager, ref: string, claims: Record<string, unknown>) {
  return pm.withRole(ref, { role: "service_role", claims: { role: "service_role" }, readOnly: true },
    async (c) => (await activeSessions(c, [claims]))(claims));
}

type UserRow = {
  id: string; email: string | null; encrypted_password: string | null; email_confirmed_at: Date | null;
  raw_app_meta_data: Record<string, unknown>; raw_user_meta_data: Record<string, unknown>;
  banned_until: Date | null; created_at: Date; updated_at: Date; last_sign_in_at: Date | null;
  phone?: string | null; phone_confirmed_at?: Date | null;
};

export const publicUser = (u: UserRow) => ({
  id: u.id, aud: "authenticated", role: "authenticated", email: u.email,
  email_confirmed_at: u.email_confirmed_at, phone_confirmed_at: u.phone_confirmed_at ?? null, confirmed_at: u.email_confirmed_at ?? u.phone_confirmed_at ?? null, phone: u.phone ?? "",
  last_sign_in_at: u.last_sign_in_at, app_metadata: u.raw_app_meta_data, user_metadata: u.raw_user_meta_data,
  created_at: u.created_at, updated_at: u.updated_at, banned_until: u.banned_until,
});

/** Failed-login limiter per project+email so one project's guessing cannot lock out another's users. Shared across nodes through Limits. */
class Attempts {
  constructor(private limits: Limits) {}
  async check(key: string) {
    if ((await this.limits.count(`attempts:${key}`)) >= 10) throw new AuthError(429, "over_request_rate_limit", "Too many attempts, try again later");
  }
  async fail(key: string) {
    await this.limits.hit(`attempts:${key}`, 15 * 60_000);
  }
  async clear(key: string) {
    await this.limits.clear(`attempts:${key}`);
  }
}

/**
 * scrypt runs on the shared libuv threadpool, so one project's login storm could delay everyone's file and DNS work.
 * Bound how many password hashes may run at once per project and overall; excess callers are told to retry.
 */
class HashSlots {
  private per = new Map<string, number>();
  private total = 0;
  constructor(private maxPerProject = 3, private maxTotal = 8) {}
  async run<T>(ref: string, fn: () => Promise<T>): Promise<T> {
    if ((this.per.get(ref) ?? 0) >= this.maxPerProject || this.total >= this.maxTotal)
      throw new AuthError(429, "over_request_rate_limit", "Too many sign-in requests at once, retry shortly");
    this.per.set(ref, (this.per.get(ref) ?? 0) + 1);
    this.total++;
    try {
      return await fn();
    } finally {
      this.total--;
      const n = (this.per.get(ref) ?? 1) - 1;
      if (n <= 0) this.per.delete(ref);
      else this.per.set(ref, n);
    }
  }
}

export type AuthOptions = {
  /** Superuser connection for the cluster; lets older projects get the tables the email and provider flows need. */
  adminUrl?: string;
  vault?: Vault;
  mailer?: Mailer;
  /** The project's public URL (<ref>.<domain>), used in email links and as the OAuth callback. */
  publicUrl?: (ref: string) => string;
  /** Point a provider at a different server (a self-hosted GitHub, or a stand-in during tests). */
  providerOverrides?: Record<string, Partial<Pick<OAuthProvider, "authUrl" | "tokenUrl" | "userUrl" | "emailsUrl">>>;
  fetch?: typeof fetch;
  /** Where failed-attempt counts and send cooldowns live. In memory by default; the platform shares them across nodes. */
  limits?: Limits;
  /** Let custom OpenID Connect providers sit on private or local addresses (tests, or an identity provider inside your own network). */
  oidcAllowPrivate?: boolean;
  /** Sends the codes for phone sign-in. Without one, phone sign-in is off. */
  sms?: SmsSender;
  /** Minimum time between texts to the same number, and the most texts one project may send per hour. */
  smsCooldownMs?: number;
  maxSmsPerHour?: number;
  /** Minimum time between emails to the same address, and the most emails one project may send per hour. */
  emailCooldownMs?: number;
  maxEmailsPerHour?: number;
  secureCookies?: boolean;
  log?: (msg: string) => void;
};

/** A failed OAuth sign-in. When the app gave a safe redirect_to, the browser is sent back there with the error. */
export class OAuthFailure extends AuthError {
  constructor(status: number, errorCode: string, message: string, readonly redirectTo: string | null = null) {
    super(status, errorCode, message);
  }
}

const codeHash = (userId: string, type: string, code: string) => createHash("sha256").update(`${userId}:${type}:${code}`).digest("hex");
const MAX_CODE_TRIES = 5;
const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const TOKEN_TYPES: Record<string, "confirmation" | "recovery" | "magiclink"> = { signup: "confirmation", confirmation: "confirmation", recovery: "recovery", magiclink: "magiclink", email: "magiclink" };
const TOKEN_TTL = { confirmation: 24 * 3600_000, recovery: 3600_000, magiclink: 3600_000 };
const TEMPLATE_OF: Record<"confirmation" | "recovery" | "magiclink", TemplateKind> = { confirmation: "confirmation", recovery: "recovery", magiclink: "magic_link" };

import { redirectAllowed, validSite } from "./redirects.js";
export { redirectAllowed };

export class AuthService {
  private slots = new HashSlots();
  private attempts: Attempts;
  private limits: Limits;
  private ready = new Set<string>();
  private mailer: Mailer;
  private sms: SmsSender;
  private oidc: OidcClient;
  constructor(private pm: PoolManager, private opts: AuthOptions = {}) {
    this.mailer = opts.mailer ?? new NoMailer();
    this.limits = opts.limits ?? new MemoryLimits();
    this.attempts = new Attempts(this.limits);
    this.sms = opts.sms ?? new NoSms();
    this.oidc = new OidcClient(opts.oidcAllowPrivate === true);
  }

  get smsConfigured() {
    return this.sms.configured;
  }

  get emailConfigured() {
    return this.mailer.configured;
  }

  /** New projects have the email/provider tables from the start; older ones get them the first time they are needed. */
  private async ensure(ref: string, project: Resolved) {
    if (this.ready.has(ref) || !this.opts.adminUrl) return;
    const c = new pg.Client({ connectionString: urlFor(project.adminUrl, project.dbName) });
    c.on("error", () => {});
    await c.connect();
    try {
      await c.query(AUTH_EXTRAS_SQL);
    } finally {
      await c.end().catch(() => {});
    }
    this.ready.add(ref);
  }

  private confirmRequired(project: Resolved) {
    // A node without SMTP must still honor the project's verification policy.
    return project.settings.email_confirm === true;
  }

  /** What the client library reads to decide which sign-in options to show. */
  publicSettings(project: Resolved) {
    const providers = (project.settings.auth_providers ?? {}) as Record<string, { enabled?: boolean; client_id?: string; secret_enc?: string }>;
    const external: Record<string, boolean> = { email: true };
    for (const name of Object.keys(PROVIDERS)) external[name] = providers[name]?.enabled === true && !!providers[name]?.client_id && !!providers[name]?.secret_enc && !!this.opts.vault;
    const custom = (project.settings.oidc_providers ?? {}) as Record<string, { enabled?: boolean; client_id?: string; secret_enc?: string; issuer?: string }>;
    for (const [name, c] of Object.entries(custom)) external[name] = c?.enabled === true && !!c.client_id && !!c.secret_enc && !!c.issuer && !!this.opts.vault;
    external.phone = this.sms.configured;
    external.passkey = this.passkeyReady(project);
    return { external, disable_signup: project.settings.disable_signup === true, mailer_autoconfirm: !this.confirmRequired(project), email_delivery: this.mailer.configured, password_min_length: this.minPassword(project) };
  }

  private minPassword(project: Resolved) {
    const n = Number(project.settings.password_min_length);
    return Number.isInteger(n) && n >= 6 && n <= 64 ? n : 6;
  }

  private db<T>(ref: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    return this.pm.withRole(ref, { role: "service_role", claims: { role: "service_role" } }, (c) => fn(c));
  }

  private async session(ref: string, project: Resolved, user: UserRow, aal: "aal1" | "aal2" = "aal1") {
    await this.ensure(ref, project); // older projects get the columns this writes (aal) the first time
    return this.db(ref, async (c) => {
      // Recheck the credential snapshot after waiting for concurrent reset/ban transactions.
      const current = (await c.query<UserRow>(`SELECT * FROM auth.users WHERE id = $1 FOR UPDATE`, [user.id])).rows[0];
      if (!current || current.encrypted_password !== user.encrypted_password || current.email !== user.email ||
          (current.banned_until && current.banned_until > new Date()))
        throw new AuthError(400, "invalid_credentials", "Sign in again");
      return this.issue(c, project, current, randomUUID(), aal);
    });
  }

  /** Called with the user row locked, in the same transaction as any token being replaced. */
  private async issue(c: pg.PoolClient, project: Resolved, user: UserRow, sessionId: string, aal: "aal1" | "aal2") {
    const secret = project.secrets!.jwtSecret;
    const ttl = Number(project.settings.jwt_expiry ?? 3600);
    const now = Math.floor(Date.now() / 1000);
    const access = signJwt(
      {
        iss: "baas", aud: "authenticated", sub: user.id, role: "authenticated", email: user.email, phone: user.phone ?? "", session_id: sessionId,
        app_metadata: user.raw_app_meta_data, user_metadata: user.raw_user_meta_data, aal, iat: now, exp: now + ttl,
      },
      secret,
    );
    const refresh = randomBytes(32).toString("base64url");
    await c.query(`INSERT INTO auth.refresh_tokens (token_hash, user_id, session_id, aal) VALUES ($1, $2, $3, $4)`, [hashToken(refresh), user.id, sessionId, aal]);
    return { access_token: access, token_type: "bearer", expires_in: ttl, expires_at: now + ttl, refresh_token: refresh, user: publicUser(user) };
  }

  private validate(email: unknown, password: unknown, min = 6) {
    if (typeof email !== "string" || !EMAIL.test(email)) throw new AuthError(422, "validation_failed", "Unable to validate email address: invalid format");
    if (typeof password !== "string" || password.length < min) throw new AuthError(422, "weak_password", `Password should be at least ${min} characters`);
    if (password.length > 256) throw new AuthError(422, "weak_password", "Password is too long");
    return { email: email.toLowerCase(), password };
  }

  /** Sign up. Returns a session, or just the user when the project requires the email address to be confirmed first. */
  async signup(ref: string, project: Resolved, body: Record<string, unknown>, redirectTo?: unknown) {
    if (body.phone !== undefined && body.email === undefined) return this.phoneSignup(ref, project, body);
    if (project.settings.disable_signup === true) throw new AuthError(422, "signup_disabled", "Signups not allowed for this instance");
    const { email, password } = this.validate(body.email, body.password, this.minPassword(project));
    const meta = body.data !== null && typeof body.data === "object" && !Array.isArray(body.data) ? body.data : {};
    const confirm = this.confirmRequired(project);
    if (confirm) this.requireMail();
    const redirect = this.redirectFor(project, redirectTo ?? body.redirect_to);
    if (confirm) await this.ensure(ref, project);
    const user = await this.insertUser(ref, email, password, meta as object, {}, !confirm);
    if (!confirm) return this.session(ref, project, user);
    await this.sendToken(ref, project, user, "confirmation", redirect).catch(() => this.opts.log?.(`confirmation email failed for project ${ref}`));
    return publicUser(user);
  }

  private async insertUser(ref: string, email: string, password: string | null, meta: object, appMeta: object, confirmed = true): Promise<UserRow> {
    const hash = password === null ? null : await this.slots.run(ref, () => hashPassword(password));
    try {
      return await this.db(ref, async (c) =>
        (await c.query<UserRow>(
          `INSERT INTO auth.users (email, encrypted_password, raw_user_meta_data, raw_app_meta_data, email_confirmed_at)
           VALUES ($1, $2, $3, '{"provider":"email"}'::jsonb || $4::jsonb, CASE WHEN $5::boolean THEN now() END) RETURNING *`,
          [email, hash, JSON.stringify(meta), JSON.stringify(appMeta), confirmed],
        )).rows[0]!,
      );
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw new AuthError(422, "user_already_exists", "User already registered");
      throw err;
    }
  }

  async passwordLogin(ref: string, project: Resolved, body: Record<string, unknown>) {
    if (body.phone !== undefined && body.email === undefined) return this.phonePasswordLogin(ref, project, body);
    const email = typeof body.email === "string" ? body.email.toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const key = `${ref}:${email}`;
    await this.attempts.check(key);
    const user = await this.db(ref, async (c) => (await c.query<UserRow>(`SELECT * FROM auth.users WHERE email = $1`, [email])).rows[0]);
    const ok = await this.slots.run(ref, () => verifyPassword(password, user?.encrypted_password ?? null)); // constant work for unknown emails
    if (!user || !ok) {
      await this.attempts.fail(key);
      throw new AuthError(400, "invalid_credentials", "Invalid login credentials");
    }
    if (user.banned_until && user.banned_until > new Date()) throw new AuthError(400, "user_banned", "User is banned");
    if (!user.email_confirmed_at) throw new AuthError(400, "email_not_confirmed", "Email not confirmed");
    await this.attempts.clear(key);
    await this.db(ref, (c) => c.query(`UPDATE auth.users SET last_sign_in_at = now() WHERE id = $1`, [user.id]));
    return this.session(ref, project, user);
  }

  async refresh(ref: string, project: Resolved, body: Record<string, unknown>) {
    const token = typeof body.refresh_token === "string" ? body.refresh_token : "";
    const h = hashToken(token);
    await this.ensure(ref, project);
    const result = await this.db(ref, async (c) => {
      const user = (await c.query<UserRow & { session_id: string; aal: "aal1" | "aal2" }>(
        `SELECT u.*, t.session_id, t.aal FROM auth.users u JOIN auth.refresh_tokens t ON u.id = t.user_id
         WHERE t.token_hash = $1 FOR UPDATE OF u`, [h])).rows[0];
      if (!user) return null;
      const spent = await c.query(`UPDATE auth.refresh_tokens t SET revoked = true WHERE t.token_hash = $1 AND ${LIVE_REFRESH}`, [h]);
      if (!spent.rowCount || (user.banned_until && user.banned_until > new Date())) {
        // Commit the family revocation before reporting an expired or replayed token.
        await c.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE session_id = $1 AND NOT revoked`, [user.session_id]);
        return null;
      }
      return this.issue(c, project, user, user.session_id, user.aal);
    });
    if (!result) throw new AuthError(400, "refresh_token_not_found", "Invalid Refresh Token: Refresh Token Not Found");
    return result;
  }

  private async upgradeSession(ref: string, project: Resolved, claims: Record<string, unknown>, factorId: string) {
    return this.db(ref, async (c) => {
      const user = (await c.query<UserRow>(`SELECT * FROM auth.users WHERE id = $1 FOR UPDATE`, [claims.sub])).rows[0];
      if (!user || typeof claims.session_id !== "string" || !(await activeSessions(c, [claims]))(claims) ||
          !(await c.query(`SELECT 1 FROM auth.mfa_factors WHERE user_id = $1 AND id = $2 AND status = 'verified'`, [user.id, factorId])).rowCount)
        throw new AuthError(401, "bad_jwt", "Sign in again");
      await c.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE session_id = $1 AND NOT revoked`, [claims.session_id]);
      return this.issue(c, project, user, claims.session_id, "aal2");
    });
  }

  private async getUser(ref: string, id: string): Promise<UserRow | undefined> {
    if (!/^[0-9a-f-]{36}$/.test(id)) return undefined;
    return this.db(ref, async (c) => (await c.query<UserRow>(`SELECT * FROM auth.users WHERE id = $1`, [id])).rows[0]);
  }

  async me(ref: string, project: Resolved, claims: Record<string, unknown>) {
    const u = await this.sessionUser(ref, claims);
    await this.ensure(ref, project);
    return { ...publicUser(u), factors: await this.factorsOf(ref, u.id) };
  }

  private async sessionUser(ref: string, claims: Record<string, unknown>): Promise<UserRow> {
    if (claims.role !== "authenticated" || typeof claims.sub !== "string") throw new AuthError(401, "bad_jwt", "This endpoint requires a user session");
    const u = await this.getUser(ref, claims.sub);
    if (!u) throw new AuthError(401, "user_not_found", "User from sub claim in JWT does not exist");
    return u;
  }

  // ---- multi-factor authentication (authenticator apps) ----

  private async factorsOf(ref: string, userId: string) {
    return this.db(ref, async (c) => (await c.query(`SELECT id, friendly_name, factor_type, status, created_at, updated_at FROM auth.mfa_factors WHERE user_id = $1 ORDER BY created_at`, [userId])).rows);
  }

  /** A user with a verified factor must prove it in this session (aal2) before changing how they sign in. */
  private async requireAal2IfEnrolled(ref: string, userId: string, claims: Record<string, unknown>) {
    const n = await this.db(ref, async (c) => Number((await c.query(`SELECT count(*)::int AS n FROM auth.mfa_factors WHERE user_id = $1 AND status = 'verified'`, [userId])).rows[0].n));
    if (n > 0 && claims.aal !== "aal2") throw new AuthError(401, "insufficient_aal", "This needs a second factor: verify your authenticator code first");
  }

  async mfaEnroll(ref: string, project: Resolved, claims: Record<string, unknown>, body: Record<string, unknown>) {
    const u = await this.sessionUser(ref, claims);
    await this.ensure(ref, project);
    const factorType = body.factor_type === undefined ? "totp" : body.factor_type;
    if (factorType !== "totp" && factorType !== "webauthn") throw new AuthError(422, "validation_failed", "factor_type must be totp or webauthn");
    const name = body.friendly_name === undefined || body.friendly_name === null ? null : body.friendly_name;
    if (name !== null && (typeof name !== "string" || !name.trim() || name.length > 60)) throw new AuthError(422, "validation_failed", "friendly_name must be 1-60 characters");
    const issuer = typeof body.issuer === "string" && body.issuer.trim() && body.issuer.length <= 60 ? body.issuer.trim() : typeof project.settings.mailer_from_name === "string" && project.settings.mailer_from_name ? project.settings.mailer_from_name : "baas";
    await this.requireAal2IfEnrolled(ref, u.id, claims);
    const id = randomUUID();
    if (factorType === "webauthn") this.webauthnRp(project); // say so now, not halfway through the browser prompt
    const secret = newSecret();
    if (factorType === "totp" && !this.opts.vault) throw new AuthError(501, "not_implemented", "Multi-factor authentication needs the platform key store");
    await this.db(ref, async (c) => {
      await c.query(`DELETE FROM auth.mfa_factors WHERE user_id = $1 AND status = 'unverified' AND created_at < now() - interval '1 hour'`, [u.id]);
      const count = Number((await c.query(`SELECT count(*)::int AS n FROM auth.mfa_factors WHERE user_id = $1`, [u.id])).rows[0].n);
      if (count >= 10) throw new AuthError(422, "too_many_factors", "A user can have at most 10 factors");
      if (name && (await c.query(`SELECT 1 FROM auth.mfa_factors WHERE user_id = $1 AND friendly_name = $2`, [u.id, name.trim()])).rowCount)
        throw new AuthError(422, "mfa_factor_name_conflict", `A factor named "${name.trim()}" already exists`);
      await c.query(`INSERT INTO auth.mfa_factors (id, user_id, factor_type, friendly_name, secret_enc) VALUES ($1, $2, $3, $4, $5)`,
        [id, u.id, factorType, name?.trim() ?? null, factorType === "totp" ? this.opts.vault!.seal(secret, `${ref}:mfa:${id}`) : null]);
    });
    if (factorType === "webauthn") return { id, type: "webauthn", friendly_name: name?.trim() ?? null };
    return { id, type: "totp", friendly_name: name?.trim() ?? null, totp: { secret, uri: otpauthUri(secret, u.email ?? u.id, issuer) } };
  }

  private async ownFactor(ref: string, userId: string, factorId: string) {
    if (!/^[0-9a-f-]{36}$/.test(factorId)) throw new AuthError(404, "mfa_factor_not_found", "Factor not found");
    const f = await this.db(ref, async (c) => (await c.query<{ id: string; status: string; factor_type: "totp" | "webauthn"; secret_enc: string; last_used_step: string }>(`SELECT id, status, factor_type, secret_enc, last_used_step FROM auth.mfa_factors WHERE id = $1 AND user_id = $2`, [factorId, userId])).rows[0]);
    if (!f) throw new AuthError(404, "mfa_factor_not_found", "Factor not found");
    return f;
  }

  /** Ask for a code. The challenge lives five minutes and can be answered once. */
  async mfaChallenge(ref: string, project: Resolved, claims: Record<string, unknown>, factorId: string) {
    const u = await this.sessionUser(ref, claims);
    await this.ensure(ref, project);
    const factor = await this.ownFactor(ref, u.id, factorId);
    if (factor.factor_type === "webauthn") return this.webauthnChallenge(ref, project, u, factor);
    return this.db(ref, async (c) => {
      const r = (await c.query<{ id: string; created_at: Date }>(`INSERT INTO auth.mfa_challenges (factor_id) VALUES ($1) RETURNING id, created_at`, [factorId])).rows[0]!;
      await c.query(`DELETE FROM auth.mfa_challenges WHERE factor_id = $1 AND created_at < now() - interval '1 day'`, [factorId]);
      return { id: r.id, type: "totp", expires_at: Math.floor(r.created_at.getTime() / 1000) + 300 };
    });
  }

  /** Check the code. On success the session is upgraded: new tokens, same session, with aal2 in the access token. */
  async mfaVerify(ref: string, project: Resolved, claims: Record<string, unknown>, factorId: string, body: Record<string, unknown>) {
    const u = await this.sessionUser(ref, claims);
    await this.ensure(ref, project);
    const key = `mfa:${ref}:${factorId}`;
    await this.attempts.check(key);
    const bad = () => new AuthError(400, "mfa_verification_failed", "The code is wrong, or the challenge expired");
    if (typeof body.challenge_id !== "string" || !/^[0-9a-f-]{36}$/.test(body.challenge_id) || (typeof body.code !== "string" && body.webauthn === undefined)) throw bad();
    const f = await this.ownFactor(ref, u.id, factorId);
    if (f.factor_type === "webauthn") return this.webauthnVerify(ref, project, claims, u, f, body, key);
    if (!this.opts.vault) throw new AuthError(501, "not_implemented", "Multi-factor authentication needs the platform key store");
    const secret = this.opts.vault.open(f.secret_enc, `${ref}:mfa:${factorId}`);
    const ok = await this.db(ref, async (c) => {
      const ch = (await c.query(`UPDATE auth.mfa_challenges SET verified_at = now() WHERE id = $1 AND factor_id = $2 AND verified_at IS NULL AND created_at > now() - interval '5 minutes' RETURNING id`, [body.challenge_id, factorId])).rows[0];
      if (!ch) return false;
      // Lock the factor so two answers cannot both use the same step.
      const cur = (await c.query<{ last_used_step: string }>(`SELECT last_used_step FROM auth.mfa_factors WHERE id = $1 FOR UPDATE`, [factorId])).rows[0]!;
      const step = matchStep(secret, body.code as string, Date.now(), Number(cur.last_used_step));
      if (step === null) return false;
      await c.query(`UPDATE auth.mfa_factors SET status = 'verified', last_used_step = $2, updated_at = now() WHERE id = $1`, [factorId, step]);
      return true;
    });
    // A wrong answer still spends the challenge (it commits above), so every guess needs a fresh challenge and the attempt limit below applies per factor.
    if (!ok) { await this.attempts.fail(key); throw bad(); }
    await this.attempts.clear(key);
    return this.upgradeSession(ref, project, claims, factorId);
  }


  // ---- passkeys and security keys (WebAuthn) as a second factor ----

  /** Which site the browser should bind a passkey to. It comes from the project's site URL unless settings say otherwise. */
  private webauthnRp(project: Resolved) {
    const w = (project.settings.webauthn ?? {}) as { rp_id?: string; rp_name?: string; origins?: string[]; require_user_verification?: boolean };
    let site: URL | null = null;
    try { site = new URL(String(project.settings.site_url)); } catch { /* none */ }
    const id = w.rp_id ?? site?.hostname;
    const origins = w.origins ?? (site ? [site.origin] : []);
    if (!id || !origins.length)
      throw new AuthError(422, "webauthn_not_configured", "Passkeys need a site URL (or the webauthn setting with an id and origins), so the browser knows which site they belong to");
    for (const o of origins) {
      const host = new URL(o).hostname;
      if (host !== id && !host.endsWith(`.${id}`)) throw new AuthError(422, "webauthn_misconfigured", `The origin ${o} is not on the relying party id ${id}, so browsers would refuse it`);
    }
    const name = w.rp_name ?? (typeof project.settings.mailer_from_name === "string" && project.settings.mailer_from_name ? project.settings.mailer_from_name : id);
    return { id, name, origins, uv: w.require_user_verification === true };
  }

  private async webauthnChallenge(ref: string, project: Resolved, u: UserRow, f: { id: string; status: string }) {
    const rp = this.webauthnRp(project);
    const challenge = newChallenge();
    const row = await this.db(ref, async (c) => {
      const r = (await c.query<{ id: string; created_at: Date }>(`INSERT INTO auth.mfa_challenges (factor_id, webauthn_challenge) VALUES ($1, $2) RETURNING id, created_at`, [f.id, challenge])).rows[0]!;
      await c.query(`DELETE FROM auth.mfa_challenges WHERE factor_id = $1 AND created_at < now() - interval '1 day'`, [f.id]);
      return r;
    });
    const expires_at = Math.floor(row.created_at.getTime() / 1000) + 300;
    const uv = rp.uv ? "required" : "preferred";
    if (f.status !== "verified") {
      // Registering: exclude passkeys this person already has, so one device is not added twice.
      const have = await this.db(ref, async (c) => (await c.query<{ credential_id: string }>(
        `SELECT w.credential_id FROM auth.webauthn_credentials w JOIN auth.mfa_factors m ON m.id = w.factor_id WHERE m.user_id = $1`, [u.id])).rows);
      return { id: row.id, type: "webauthn", expires_at, webauthn: { type: "create", credential_options: { publicKey: {
        rp: { id: rp.id, name: rp.name },
        user: { id: Buffer.from(u.id.replace(/-/g, ""), "hex").toString("base64url"), name: u.email ?? u.phone ?? u.id, displayName: u.email ?? u.phone ?? u.id },
        challenge, pubKeyCredParams: ALGS.map((alg) => ({ type: "public-key", alg })), timeout: 300_000, attestation: "none",
        authenticatorSelection: { residentKey: this.passwordless(project) ? "required" : "preferred", userVerification: uv },
        excludeCredentials: have.map((h) => ({ type: "public-key", id: h.credential_id })),
      } } } };
    }
    const cred = await this.db(ref, async (c) => (await c.query<{ credential_id: string }>(`SELECT credential_id FROM auth.webauthn_credentials WHERE factor_id = $1`, [f.id])).rows[0]);
    return { id: row.id, type: "webauthn", expires_at, webauthn: { type: "request", credential_options: { publicKey: {
      challenge, rpId: rp.id, timeout: 300_000, userVerification: uv,
      allowCredentials: cred ? [{ type: "public-key", id: cred.credential_id }] : [],
    } } } };
  }

  private async webauthnVerify(ref: string, project: Resolved, claims: Record<string, unknown>, u: UserRow, f: { id: string; status: string }, body: Record<string, unknown>, limiterKey: string) {
    const bad = (why?: string) => new AuthError(400, "mfa_verification_failed", why ? `The passkey was not accepted: ${why}` : "The passkey was not accepted, or the challenge expired");
    const w = body.webauthn as { type?: unknown; credential_response?: { id?: unknown; response?: Record<string, unknown> } } | undefined;
    const resp = w?.credential_response?.response;
    const b64 = (v: unknown) => (typeof v === "string" && /^[\w-]{1,20000}$/.test(v) ? Buffer.from(v, "base64url") : null);
    const wantType = f.status === "verified" ? "request" : "create";
    if (!w || w.type !== wantType || !resp) throw bad();
    const clientDataJSON = b64(resp.clientDataJSON);
    if (!clientDataJSON) throw bad();
    const rp = this.webauthnRp(project);
    // Take the challenge first, so a wrong answer spends it: every guess needs a fresh challenge, and the limiter below counts them.
    const ch = await this.db(ref, async (c) => (await c.query<{ webauthn_challenge: string }>(
      `UPDATE auth.mfa_challenges SET verified_at = now() WHERE id = $1 AND factor_id = $2 AND verified_at IS NULL AND created_at > now() - interval '5 minutes' RETURNING webauthn_challenge`,
      [body.challenge_id, f.id])).rows[0]);
    if (!ch?.webauthn_challenge) { await this.attempts.fail(limiterKey); throw bad(); }
    const expect = { challenge: ch.webauthn_challenge, rpId: rp.id, origins: rp.origins, requireUserVerification: rp.uv };
    try {
      if (wantType === "create") {
        const attestationObject = b64(resp.attestationObject);
        if (!attestationObject) throw new WebAuthnError("the attestation is missing");
        const reg = verifyRegistration({ attestationObject, clientDataJSON }, expect);
        await this.db(ref, async (c) => {
          await c.query(`INSERT INTO auth.webauthn_credentials (factor_id, credential_id, public_key, sign_count, aaguid) VALUES ($1, $2, $3, $4, $5)`, [f.id, reg.credentialId, reg.publicKey, reg.signCount, reg.aaguid]);
          await c.query(`UPDATE auth.mfa_factors SET status = 'verified', updated_at = now() WHERE id = $1`, [f.id]);
        }).catch((e) => { if ((e as { code?: string }).code === "23505") throw new WebAuthnError("this passkey is already registered"); throw e; });
      } else {
        const authenticatorData = b64(resp.authenticatorData), signature = b64(resp.signature);
        if (!authenticatorData || !signature) throw new WebAuthnError("the assertion is incomplete");
        const cred = await this.db(ref, async (c) => (await c.query<{ credential_id: string; public_key: string; sign_count: string }>(`SELECT credential_id, public_key, sign_count FROM auth.webauthn_credentials WHERE factor_id = $1`, [f.id])).rows[0]);
        if (!cred) throw new WebAuthnError("no passkey is registered for this factor");
        const given = w.credential_response?.id;
        if (typeof given !== "string" || given !== cred.credential_id) throw new WebAuthnError("this is not the passkey for this factor");
        const count = verifyAssertion({ authenticatorData, clientDataJSON, signature }, expect, { publicKey: cred.public_key, signCount: Number(cred.sign_count) });
        // Only one of two racing answers can move the counter forward.
        const moved = await this.db(ref, (c) => c.query(`UPDATE auth.webauthn_credentials SET sign_count = $2 WHERE factor_id = $1 AND sign_count = $3`, [f.id, count, cred.sign_count]));
        if (!moved.rowCount) throw new WebAuthnError("this response was already used");
      }
    } catch (e) {
      if (e instanceof WebAuthnError) { await this.attempts.fail(limiterKey); throw bad(e.message); }
      throw e;
    }
    await this.attempts.clear(limiterKey);
    return this.upgradeSession(ref, project, claims, f.id);
  }

  // ---- passkeys as the only way in (no password, no code) ----

  private passwordless(project: Resolved) {
    return ((project.settings.webauthn ?? {}) as { passwordless?: boolean }).passwordless === true;
  }

  private passkeyReady(project: Resolved) {
    if (!this.passwordless(project)) return false;
    try { this.webauthnRp(project); return true; } catch { return false; }
  }

  private requirePasskeys(project: Resolved) {
    if (!this.passwordless(project)) throw new AuthError(422, "passkey_signin_disabled", "Signing in with a passkey is not turned on for this project (webauthn.passwordless)");
    return this.webauthnRp(project);
  }

  /**
   * Start a passkey sign-in or sign-up with nobody signed in. Sign-in asks for any discoverable passkey for this site; sign-up
   * reserves the new account's id and asks the browser to make one. The person is always verified (PIN, fingerprint, face): a
   * passkey on its own replaces a password, so it has to be worth one.
   */
  async passkeyOptions(ref: string, project: Resolved, body: Record<string, unknown>) {
    const rp = this.requirePasskeys(project);
    await this.ensure(ref, project);
    const purpose = body.purpose === undefined ? "signin" : body.purpose;
    if (purpose !== "signin" && purpose !== "signup") throw new AuthError(422, "validation_failed", "purpose must be signin or signup");
    let name: string | null = null;
    let meta: object = {};
    if (purpose === "signup") {
      if (project.settings.disable_signup === true) throw new AuthError(422, "signup_disabled", "Signups not allowed for this instance");
      if (body.friendly_name !== undefined && body.friendly_name !== null) {
        if (typeof body.friendly_name !== "string" || !body.friendly_name.trim() || body.friendly_name.length > 60) throw new AuthError(422, "validation_failed", "friendly_name must be 1-60 characters");
        name = body.friendly_name.trim();
      }
      if (body.data !== undefined && body.data !== null) {
        if (typeof body.data !== "object" || Array.isArray(body.data) || JSON.stringify(body.data).length > 10_000) throw new AuthError(422, "validation_failed", "data must be an object under 10 kB");
        meta = body.data;
      }
    }
    const userId = purpose === "signup" ? randomUUID() : null;
    const challenge = newChallenge();
    const row = await this.db(ref, async (c) => {
      await c.query(`DELETE FROM auth.passkey_challenges WHERE created_at < now() - interval '1 hour'`);
      // Nobody is signed in, so anyone can ask: keep the table from being filled.
      if (Number((await c.query(`SELECT count(*)::int AS n FROM auth.passkey_challenges`)).rows[0].n) >= 5000) throw new AuthError(429, "over_request_rate_limit", "Too many passkey requests, try again in a few minutes");
      return (await c.query<{ id: string; created_at: Date }>(
        `INSERT INTO auth.passkey_challenges (challenge, purpose, user_id, friendly_name, user_meta) VALUES ($1, $2, $3, $4, $5) RETURNING id, created_at`,
        [challenge, purpose, userId, name, JSON.stringify(meta)])).rows[0]!;
    });
    const expires_at = Math.floor(row.created_at.getTime() / 1000) + 300;
    if (purpose === "signin") return { id: row.id, purpose, expires_at, publicKey: { challenge, rpId: rp.id, timeout: 300_000, userVerification: "required", allowCredentials: [] } };
    const handle = Buffer.from(userId!.replace(/-/g, ""), "hex").toString("base64url");
    const label = name ?? "Passkey user";
    return { id: row.id, purpose, expires_at, publicKey: {
      rp: { id: rp.id, name: rp.name }, user: { id: handle, name: label, displayName: label },
      challenge, pubKeyCredParams: ALGS.map((alg) => ({ type: "public-key", alg })), timeout: 300_000, attestation: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    } };
  }

  /** Finish a passkey sign-in (returns a session) or sign-up (creates the account first). Either way the session is aal2: the passkey was unlocked by the person. */
  async passkeyVerify(ref: string, project: Resolved, body: Record<string, unknown>) {
    const rp = this.requirePasskeys(project);
    await this.ensure(ref, project);
    const bad = (why?: string) => new AuthError(400, "passkey_verification_failed", why ? `The passkey was not accepted: ${why}` : "The passkey was not accepted, or the request expired");
    const cr = body.credential_response as { id?: unknown; response?: Record<string, unknown> } | undefined;
    const resp = cr?.response;
    const b64 = (v: unknown) => (typeof v === "string" && /^[\w-]{1,20000}$/.test(v) ? Buffer.from(v, "base64url") : null);
    if (typeof body.challenge_id !== "string" || !/^[0-9a-f-]{36}$/.test(body.challenge_id) || !resp || typeof cr?.id !== "string") throw bad();
    const clientDataJSON = b64(resp.clientDataJSON);
    if (!clientDataJSON) throw bad();
    // One try per challenge: taking it is what spends it.
    const ch = await this.db(ref, async (c) => (await c.query<{ challenge: string; purpose: "signin" | "signup"; user_id: string | null; friendly_name: string | null; user_meta: object }>(
      `DELETE FROM auth.passkey_challenges WHERE id = $1 AND created_at > now() - interval '5 minutes' RETURNING challenge, purpose, user_id, friendly_name, user_meta`, [body.challenge_id])).rows[0]);
    if (!ch) throw bad();
    const expect = { challenge: ch.challenge, rpId: rp.id, origins: rp.origins, requireUserVerification: true };
    try {
      if (ch.purpose === "signup") {
        if (project.settings.disable_signup === true) throw new AuthError(422, "signup_disabled", "Signups not allowed for this instance");
        const attestationObject = b64(resp.attestationObject);
        if (!attestationObject) throw new WebAuthnError("the attestation is missing");
        const reg = verifyRegistration({ attestationObject, clientDataJSON }, expect);
        const user = await this.db(ref, async (c) => {
          const u = (await c.query<UserRow>(
            `INSERT INTO auth.users (id, email, encrypted_password, raw_user_meta_data, raw_app_meta_data, email_confirmed_at)
             VALUES ($1, NULL, NULL, $2, '{"provider":"passkey","providers":["passkey"]}'::jsonb, NULL) RETURNING *`, [ch.user_id, JSON.stringify(ch.user_meta)])).rows[0]!;
          const f = (await c.query<{ id: string }>(`INSERT INTO auth.mfa_factors (user_id, factor_type, friendly_name, status) VALUES ($1, 'webauthn', $2, 'verified') RETURNING id`, [u.id, ch.friendly_name])).rows[0]!;
          await c.query(`INSERT INTO auth.webauthn_credentials (factor_id, credential_id, public_key, sign_count, aaguid) VALUES ($1, $2, $3, $4, $5)`, [f.id, reg.credentialId, reg.publicKey, reg.signCount, reg.aaguid]);
          await c.query(`UPDATE auth.users SET last_sign_in_at = now() WHERE id = $1`, [u.id]);
          return u;
        }).catch((e) => { if ((e as { code?: string }).code === "23505") throw new WebAuthnError("this passkey is already registered"); throw e; });
        return await this.session(ref, project, user, "aal2");
      }
      const authenticatorData = b64(resp.authenticatorData), signature = b64(resp.signature);
      if (!authenticatorData || !signature) throw new WebAuthnError("the assertion is incomplete");
      const cred = await this.db(ref, async (c) => (await c.query<{ factor_id: string; user_id: string; public_key: string; sign_count: string; credential_id: string }>(
        `SELECT w.factor_id, w.credential_id, w.public_key, w.sign_count, m.user_id FROM auth.webauthn_credentials w JOIN auth.mfa_factors m ON m.id = w.factor_id
         WHERE w.credential_id = $1 AND m.status = 'verified'`, [cr.id])).rows[0]);
      if (!cred) throw new WebAuthnError("this passkey is not known here");
      const handle = b64(resp.userHandle);
      if (resp.userHandle !== undefined && resp.userHandle !== null && resp.userHandle !== "" && (!handle || handle.toString("hex") !== cred.user_id.replace(/-/g, "")))
        throw new WebAuthnError("this passkey belongs to a different account");
      const count = verifyAssertion({ authenticatorData, clientDataJSON, signature }, expect, { publicKey: cred.public_key, signCount: Number(cred.sign_count) });
      const moved = await this.db(ref, (c) => c.query(`UPDATE auth.webauthn_credentials SET sign_count = $2 WHERE factor_id = $1 AND sign_count = $3`, [cred.factor_id, count, cred.sign_count]));
      if (!moved.rowCount) throw new WebAuthnError("this response was already used");
      const user = await this.getUser(ref, cred.user_id);
      if (!user) throw new WebAuthnError("this passkey is not known here");
      if (user.banned_until && user.banned_until > new Date()) throw new AuthError(400, "user_banned", "User is banned");
      await this.db(ref, (c) => c.query(`UPDATE auth.users SET last_sign_in_at = now() WHERE id = $1`, [user.id]));
      return await this.session(ref, project, user, "aal2");
    } catch (e) {
      if (e instanceof WebAuthnError) throw bad(e.message);
      throw e;
    }
  }

  async mfaUnenroll(ref: string, project: Resolved, claims: Record<string, unknown>, factorId: string) {
    const u = await this.sessionUser(ref, claims);
    await this.ensure(ref, project);
    const f = await this.ownFactor(ref, u.id, factorId);
    if (f.status === "verified") await this.requireAal2IfEnrolled(ref, u.id, claims);
    await this.db(ref, (c) => c.query(`DELETE FROM auth.mfa_factors WHERE id = $1`, [factorId]));
    return { id: factorId };
  }

  async updateMe(ref: string, project: Resolved, claims: Record<string, unknown>, body: Record<string, unknown>) {
    const self = await this.sessionUser(ref, claims);
    if (body.password !== undefined || body.email !== undefined) {
      await this.ensure(ref, project);
      await this.requireAal2IfEnrolled(ref, self.id, claims);
    }
    // A signed-in user may not confirm their own address or ban themselves; those are administrator actions.
    const { email_confirm: _c, ban_duration: _b, app_metadata: _a, ...own } = body;
    const changing = typeof own.email === "string" && self.email?.toLowerCase() !== own.email.toLowerCase();
    // With confirmation required, a new address has to be proven before it can be used to sign in.
    const confirm = changing && this.confirmRequired(project);
    if (confirm) this.requireMail();
    const out = await this.updateUser(ref, claims.sub as string, confirm ? { ...own, email_confirm: false } : own, this.minPassword(project), claims);
    if (confirm) {
      await this.ensure(ref, project);
      const u = (await this.getUser(ref, claims.sub as string))!;
      await this.sendToken(ref, project, u, "confirmation", this.redirectFor(project, undefined)).catch(() => this.opts.log?.(`confirmation email failed for project ${ref}`));
    }
    return out;
  }

  get secureCookies() {
    return this.opts.secureCookies === true;
  }

  private async updateUser(ref: string, id: string, body: Record<string, unknown>, minLen = 6, self?: Record<string, unknown>) {
    const sets: string[] = [];
    if (body.email_confirm === true) sets.push(`email_confirmed_at = coalesce(email_confirmed_at, now())`);
    if (self && body.email_confirm === false) sets.push(`email_confirmed_at = NULL`);
    const params: unknown[] = [id];
    if (body.email !== undefined) {
      if (typeof body.email !== "string" || !EMAIL.test(body.email)) throw new AuthError(422, "validation_failed", "Unable to validate email address: invalid format");
      params.push(body.email.toLowerCase());
      sets.push(`email = $${params.length}`);
      if (!self && body.email_confirm !== true)
        sets.push(`email_confirmed_at = CASE WHEN email = $${params.length} THEN email_confirmed_at ELSE NULL END`);
    }
    if (body.password !== undefined) {
      const { password } = this.validate("a@b.co", body.password, minLen);
      params.push(await this.slots.run(ref, () => hashPassword(password)));
      sets.push(`encrypted_password = $${params.length}`);
    }
    for (const [field, col] of [["data", "raw_user_meta_data"], ["user_metadata", "raw_user_meta_data"], ["app_metadata", "raw_app_meta_data"]] as const) {
      const v = body[field];
      if (v === undefined) continue;
      if (v === null || typeof v !== "object" || Array.isArray(v)) throw new AuthError(422, "validation_failed", `${field} must be an object`);
      params.push(JSON.stringify(v));
      sets.push(`${col} = ${col} || $${params.length}::jsonb`);
    }
    if (typeof body.ban_duration === "string" || body.ban_duration === "none") {
      if (body.ban_duration === "none") sets.push(`banned_until = NULL`);
      else {
        const m = /^(\d{1,6})h$/.exec(body.ban_duration);
        if (!m) throw new AuthError(422, "validation_failed", "ban_duration must be like 24h or none");
        sets.push(`banned_until = now() + interval '${Number(m[1])} hours'`);
      }
    }
    if (!sets.length) throw new AuthError(422, "validation_failed", "nothing to update");
    try {
      const u = await this.db(ref, async (c) => {
        const updated = (await c.query<UserRow>(`UPDATE auth.users SET ${sets.join(", ")}, updated_at = now() WHERE id = $1 RETURNING *`, params)).rows[0];
        if (!updated) return undefined;
        // The UPDATE locked this account. Recheck after waiting so a concurrent logout/reset wins.
        if (self && !(await activeSessions(c, [self]))(self)) throw new AuthError(401, "bad_jwt", "Sign in again");
        const changedAddress = body.email !== undefined && (!self || self.email !== updated.email);
        if ((changedAddress || body.password !== undefined || body.ban_duration !== undefined) &&
            (await c.query("SELECT to_regclass('auth.one_time_tokens') AS tokens")).rows[0]?.tokens)
          await c.query("UPDATE auth.one_time_tokens SET used_at=now() WHERE user_id=$1 AND used_at IS NULL", [id]);
        if (body.password !== undefined || changedAddress || body.ban_duration !== undefined || body.app_metadata !== undefined) {
          // Keep only the session performing a self-service password change (including recovery).
          // An address change invalidates old JWT claims. Administrative changes always end all sessions.
          const keep = changedAddress ? null : self?.session_id ?? null;
          await c.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = $1 AND NOT revoked AND session_id IS DISTINCT FROM $2::uuid`, [id, keep]);
        }
        return updated;
      });
      if (!u) throw new AuthError(404, "user_not_found", "User not found");
      return publicUser(u);
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw new AuthError(422, "email_exists", "A user with this email address has already been registered");
      throw err;
    }
  }

  async logout(ref: string, claims: Record<string, unknown>) {
    if (claims.role !== "authenticated" || typeof claims.session_id !== "string" || !UUID.test(claims.session_id)) return;
    await this.db(ref, async (c) => {
      await c.query(`SELECT id FROM auth.users WHERE id = $1 FOR UPDATE`, [claims.sub]);
      await c.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE session_id = $1 AND user_id = $2 AND NOT revoked`, [claims.session_id, claims.sub]);
    });
  }

  // ---- email links: confirmation, password recovery, magic links ----

  /** The redirect an email link will end on: the one the app asked for if it is allowed, else the site URL. */
  private redirectFor(project: Resolved, asked: unknown): string | null {
    if (asked !== undefined && asked !== null && asked !== "") {
      if (!redirectAllowed(project.settings, asked)) throw new AuthError(400, "validation_failed", "redirect_to is not allowed: add it to the redirect URLs or use an address on the site URL");
      return asked as string;
    }
    const site = project.settings.site_url;
    return typeof site === "string" && validSite(site) ? site : null;
  }

  private requireMail() {
    if (!this.mailer.configured) throw new AuthError(501, "not_implemented", "Email delivery is not configured for this platform");
  }

  /** One email to an address per minute, and a ceiling per project, so the form cannot be used to flood anyone. */
  private async mailGate(ref: string, email: string) {
    const gap = this.opts.emailCooldownMs ?? 60_000;
    const cap = this.opts.maxEmailsPerHour ?? 100;
    // The hourly cap is looked at first and counted last, so a request turned away by the cooldown does not use it up.
    if ((await this.limits.count(`email-hour:${ref}`)) >= cap) throw new AuthError(429, "over_email_send_rate_limit", "This project has sent too many emails this hour; try again later");
    if ((await this.limits.hit(`email-cool:${ref}:${email}`, gap)).count > 1) throw new AuthError(429, "over_email_send_rate_limit", `For security purposes, you can only request this once every ${Math.round(gap / 1000)} seconds`);
    await this.limits.hit(`email-hour:${ref}`, 3600_000);
  }

  private async sendToken(ref: string, project: Resolved, user: UserRow, type: "confirmation" | "recovery" | "magiclink", redirectTo: string | null) {
    if (!user.email) return;
    await this.ensure(ref, project);
    const raw = randomBytes(32).toString("base64url");
    // A six-digit code goes in the same email, for apps that cannot take a link. It is only checked together with the address, a few tries at a time.
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    await this.db(ref, async (c) => {
      // Only the newest link or code of each kind works.
      const current = await c.query("SELECT 1 FROM auth.users WHERE id = $1 AND email = $2 FOR UPDATE", [user.id, user.email]);
      if (!current.rowCount) throw new Error("address changed");
      await c.query(`UPDATE auth.one_time_tokens SET used_at = now() WHERE user_id = $1 AND token_type = $2 AND used_at IS NULL`, [user.id, type]);
      await c.query(`INSERT INTO auth.one_time_tokens (user_id, token_type, token_hash, code_hash, redirect_to, expires_at, recipient) VALUES ($1, $2, $3, $4, $5, now() + ($6::int * interval '1 millisecond'), $7)`,
        [user.id, type, hashToken(raw), codeHash(user.id, type, code), redirectTo, TOKEN_TTL[type], user.email]);
    });
    const base = this.opts.publicUrl?.(ref) ?? "";
    const url = `${base}/auth/v1/verify?token=${raw}&type=${type === "confirmation" ? "signup" : type}`;
    const kind = TEMPLATE_OF[type];
    const custom = ((project.settings.email_templates ?? {}) as Record<string, { subject?: string; body?: string }>)[kind] ?? {};
    const vars = { ConfirmationURL: url, Token: code, Email: user.email, SiteURL: typeof project.settings.site_url === "string" ? project.settings.site_url : "" };
    const subject = renderTemplate(custom.subject || DEFAULT_TEMPLATES[kind].subject, vars);
    const text = renderTemplate(custom.body || DEFAULT_TEMPLATES[kind].body, vars);
    const fromName = typeof project.settings.mailer_from_name === "string" && project.settings.mailer_from_name ? project.settings.mailer_from_name : undefined;
    await this.mailer.send({ to: user.email, subject, text, html: htmlFromText(text), fromName });
  }

  private async userByEmail(ref: string, email: string): Promise<UserRow | undefined> {
    return this.db(ref, async (c) => (await c.query<UserRow>(`SELECT * FROM auth.users WHERE email = $1`, [email])).rows[0]);
  }

  private emailOf(v: unknown): string {
    if (typeof v !== "string" || !EMAIL.test(v)) throw new AuthError(422, "validation_failed", "Unable to validate email address: invalid format");
    return v.toLowerCase();
  }

  /** Password reset. Answers the same whether or not the address has an account. */
  async recover(ref: string, project: Resolved, body: Record<string, unknown>, redirectTo?: unknown) {
    this.requireMail();
    const email = this.emailOf(body.email);
    const redirect = this.redirectFor(project, redirectTo ?? body.redirect_to);
    await this.mailGate(ref, email);
    await this.ensure(ref, project);
    const user = await this.userByEmail(ref, email);
    if (user) await this.sendToken(ref, project, user, "recovery", redirect).catch(() => this.opts.log?.(`recovery email failed for project ${ref}`));
    return {};
  }

  /** A sign-in link by email. Creates the account on first use unless sign-ups are off or the app said not to. */
  async magicLink(ref: string, project: Resolved, body: Record<string, unknown>, redirectTo?: unknown) {
    if (body.phone !== undefined && body.email === undefined) return this.phoneOtp(ref, project, body);
    this.requireMail();
    const email = this.emailOf(body.email);
    const redirect = this.redirectFor(project, redirectTo ?? body.redirect_to);
    await this.mailGate(ref, email);
    await this.ensure(ref, project);
    let user = await this.userByEmail(ref, email);
    if (!user) {
      if (body.create_user === false || project.settings.disable_signup === true) return {};
      const meta = body.data !== null && typeof body.data === "object" && !Array.isArray(body.data) ? (body.data as object) : {};
      user = await this.insertUser(ref, email, null, meta, {}, false).catch(async (e) => {
        if ((e as { errorCode?: string }).errorCode === "user_already_exists") return (await this.userByEmail(ref, email))!;
        throw e;
      });
    }
    await this.sendToken(ref, project, user, "magiclink", redirect).catch(() => this.opts.log?.(`magic link email failed for project ${ref}`));
    return {};
  }

  /** Send the confirmation email again to someone who has not confirmed yet. */
  async resend(ref: string, project: Resolved, body: Record<string, unknown>, redirectTo?: unknown) {
    this.requireMail();
    if (body.type !== "signup") throw new AuthError(422, "validation_failed", 'type must be "signup"');
    const email = this.emailOf(body.email);
    const redirect = this.redirectFor(project, redirectTo ?? body.redirect_to);
    await this.mailGate(ref, email);
    await this.ensure(ref, project);
    const user = await this.userByEmail(ref, email);
    if (user && !user.email_confirmed_at) await this.sendToken(ref, project, user, "confirmation", redirect).catch(() => this.opts.log?.(`confirmation email failed for project ${ref}`));
    return {};
  }


  // ---- phone sign-in (text message codes) ----

  private requireSms() {
    if (!this.sms.configured) throw new AuthError(501, "sms_provider_disabled", "Text message delivery is not configured for this platform");
  }

  /** Numbers are stored in E.164 form, so "+1 (415) 555-0100" and "+14155550100" are the same person. */
  private phoneOf(v: unknown): string {
    const s = typeof v === "string" ? v.replace(/[\s().-]/g, "") : "";
    if (!/^\+[1-9]\d{6,14}$/.test(s)) throw new AuthError(422, "validation_failed", "Unable to validate phone number: use international format, like +14155550100");
    return s;
  }

  private async smsGate(ref: string, phone: string) {
    const gap = this.opts.smsCooldownMs ?? 60_000;
    if ((await this.limits.count(`sms-hour:${ref}`)) >= (this.opts.maxSmsPerHour ?? 30)) throw new AuthError(429, "over_sms_send_rate_limit", "This project has sent too many text messages this hour; try again later");
    if ((await this.limits.hit(`sms-cool:${ref}:${phone}`, gap)).count > 1) throw new AuthError(429, "over_sms_send_rate_limit", `For security purposes, you can only request this once every ${Math.round(gap / 1000)} seconds`);
    await this.limits.hit(`sms-hour:${ref}`, 3600_000);
  }

  private async userByPhone(ref: string, phone: string): Promise<UserRow | undefined> {
    return this.db(ref, async (c) => (await c.query<UserRow>(`SELECT * FROM auth.users WHERE phone = $1`, [phone])).rows[0]);
  }

  private async insertPhoneUser(ref: string, phone: string, password: string | null, meta: object): Promise<UserRow> {
    const hash = password === null ? null : await this.slots.run(ref, () => hashPassword(password));
    try {
      return await this.db(ref, async (c) =>
        (await c.query<UserRow>(
          `INSERT INTO auth.users (email, phone, encrypted_password, raw_user_meta_data, raw_app_meta_data, email_confirmed_at)
           VALUES (NULL, $1, $2, $3, '{"provider":"phone","providers":["phone"]}'::jsonb, NULL) RETURNING *`,
          [phone, hash, JSON.stringify(meta)],
        )).rows[0]!,
      );
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw new AuthError(422, "user_already_exists", "User already registered");
      throw err;
    }
  }

  private async sendCode(ref: string, project: Resolved, user: UserRow) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    await this.db(ref, async (c) => {
      await c.query(`UPDATE auth.phone_codes SET used_at = now() WHERE user_id = $1 AND used_at IS NULL`, [user.id]); // only the newest code works
      await c.query(`INSERT INTO auth.phone_codes (user_id, code_hash, expires_at) VALUES ($1, $2, now() + interval '10 minutes')`, [user.id, codeHash(user.id, "sms", code)]);
    });
    const template = typeof project.settings.sms_template === "string" && project.settings.sms_template ? project.settings.sms_template : "Your verification code is {{ .Token }}";
    await this.sms.send({ to: user.phone!, body: renderTemplate(template, { ConfirmationURL: "", Email: "", SiteURL: "", Token: code }) });
  }

  async phoneSignup(ref: string, project: Resolved, body: Record<string, unknown>) {
    this.requireSms();
    if (project.settings.disable_signup === true) throw new AuthError(422, "signup_disabled", "Signups not allowed for this instance");
    const phone = this.phoneOf(body.phone);
    const min = this.minPassword(project);
    if (typeof body.password !== "string" || body.password.length < min) throw new AuthError(422, "weak_password", `Password should be at least ${min} characters`);
    if (body.password.length > 256) throw new AuthError(422, "weak_password", "Password is too long");
    const meta = body.data !== null && typeof body.data === "object" && !Array.isArray(body.data) ? (body.data as object) : {};
    await this.ensure(ref, project);
    await this.smsGate(ref, phone);
    const user = await this.insertPhoneUser(ref, phone, body.password, meta);
    await this.sendCode(ref, project, user).catch(() => this.opts.log?.(`text delivery failed for project ${ref}`));
    return publicUser(user);
  }

  /** A sign-in code by text. Creates the account on first use unless sign-ups are off or the app said not to. Answers the same either way. */
  async phoneOtp(ref: string, project: Resolved, body: Record<string, unknown>) {
    this.requireSms();
    const phone = this.phoneOf(body.phone);
    await this.smsGate(ref, phone);
    await this.ensure(ref, project);
    let user = await this.userByPhone(ref, phone);
    if (!user) {
      if (body.create_user === false || project.settings.disable_signup === true) return {};
      const meta = body.data !== null && typeof body.data === "object" && !Array.isArray(body.data) ? (body.data as object) : {};
      user = await this.insertPhoneUser(ref, phone, null, meta).catch(async (e) => {
        if ((e as { errorCode?: string }).errorCode === "user_already_exists") return (await this.userByPhone(ref, phone))!;
        throw e;
      });
    }
    await this.sendCode(ref, project, user).catch(() => this.opts.log?.(`text delivery failed for project ${ref}`));
    return {};
  }

  async verifyPhone(ref: string, project: Resolved, input: { phone?: unknown; token?: unknown; type?: unknown }) {
    const gone = () => new AuthError(403, "otp_expired", "Code is invalid or has expired");
    if (input.type !== undefined && input.type !== "sms") throw new AuthError(422, "validation_failed", "type must be sms");
    this.requireSms();
    const phone = this.phoneOf(input.phone);
    if (typeof input.token !== "string" || !/^\d{6}$/.test(input.token)) throw gone();
    await this.ensure(ref, project);
    const key = `sms:${ref}:${phone}`;
    await this.attempts.check(key);
    const code = input.token;
    const uid = await this.db(ref, async (c) => {
      const u = (await c.query<{ id: string }>(`SELECT id FROM auth.users WHERE phone = $1`, [phone])).rows[0];
      if (!u) return null;
      const t = (await c.query<{ id: string; code_hash: string; attempts: number }>(
        `SELECT id, code_hash, attempts FROM auth.phone_codes WHERE user_id = $1 AND used_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [u.id])).rows[0];
      if (!t || t.attempts >= MAX_CODE_TRIES) return null;
      const given = Buffer.from(codeHash(u.id, "sms", code), "hex");
      const real = Buffer.from(t.code_hash, "hex");
      if (given.length === real.length && timingSafeEqual(given, real)) {
        await c.query(`UPDATE auth.phone_codes SET used_at = now() WHERE id = $1`, [t.id]);
        return u.id;
      }
      await c.query(`UPDATE auth.phone_codes SET attempts = attempts + 1 WHERE id = $1`, [t.id]);
      return null;
    });
    if (!uid) { await this.attempts.fail(key); throw gone(); }
    await this.attempts.clear(key);
    const user = await this.db(ref, async (c) =>
      (await c.query<UserRow>(`UPDATE auth.users SET phone_confirmed_at = coalesce(phone_confirmed_at, now()), last_sign_in_at = now(), updated_at = now() WHERE id = $1 RETURNING *`, [uid])).rows[0],
    );
    if (!user) throw gone();
    if (user.banned_until && user.banned_until > new Date()) throw new AuthError(400, "user_banned", "User is banned");
    return { session: await this.session(ref, project, user), redirectTo: null as string | null, type: "sms" };
  }

  async phonePasswordLogin(ref: string, project: Resolved, body: Record<string, unknown>) {
    const phone = this.phoneOf(body.phone);
    const password = typeof body.password === "string" ? body.password : "";
    const key = `${ref}:${phone}`;
    await this.attempts.check(key);
    await this.ensure(ref, project);
    const user = await this.userByPhone(ref, phone);
    const ok = await this.slots.run(ref, () => verifyPassword(password, user?.encrypted_password ?? null));
    if (!user || !ok) {
      await this.attempts.fail(key);
      throw new AuthError(400, "invalid_credentials", "Invalid login credentials");
    }
    if (user.banned_until && user.banned_until > new Date()) throw new AuthError(400, "user_banned", "User is banned");
    if (!user.phone_confirmed_at) throw new AuthError(400, "phone_not_confirmed", "Phone not confirmed");
    await this.attempts.clear(key);
    await this.db(ref, (c) => c.query(`UPDATE auth.users SET last_sign_in_at = now() WHERE id = $1`, [user.id]));
    return this.session(ref, project, user);
  }

  /** Trade a one-time link token for a session. The token works once, until it expires. */
  async verify(ref: string, project: Resolved, input: { token?: unknown; type?: unknown; email?: unknown; phone?: unknown }) {
    if (input.phone !== undefined) return this.verifyPhone(ref, project, input);
    const gone = () => new AuthError(403, "otp_expired", "Email link or code is invalid or has expired");
    const want = input.type === undefined || input.type === "" ? undefined : TOKEN_TYPES[String(input.type)];
    if (input.type !== undefined && input.type !== "" && !want) throw new AuthError(422, "validation_failed", "type must be signup, recovery, magiclink or email");
    await this.ensure(ref, project);
    type Row = { user_id: string; recipient: string; token_type: "confirmation" | "recovery" | "magiclink"; redirect_to: string | null };
    const finish = async (c: pg.PoolClient, row: Row) => {
      // The user is locked first on both paths, matching password and address updates.
      const u = (await c.query<UserRow>(`UPDATE auth.users SET email_confirmed_at = coalesce(email_confirmed_at, now()),
        last_sign_in_at = now(), updated_at = now() WHERE id = $1 AND email = $2 RETURNING *`, [row.user_id, row.recipient])).rows[0];
      if (!u) throw gone();
      if (u.banned_until && u.banned_until > new Date()) throw new AuthError(400, "user_banned", "User is banned");
      const session = await this.issue(c, project, u, randomUUID(), "aal1");
      const redirectTo = row.redirect_to && redirectAllowed(project.settings, row.redirect_to) ? row.redirect_to : null;
      return { session, redirectTo, type: row.token_type === "confirmation" ? "signup" : row.token_type };
    };
    if (input.email !== undefined) {
      // A six-digit code is only meaningful with the address it was sent to, and only a few guesses are allowed per code.
      if (typeof input.token !== "string" || !/^\d{6}$/.test(input.token) || typeof input.email !== "string" || !EMAIL.test(input.email)) throw gone();
      const email = input.email.toLowerCase();
      await this.attempts.check(`code:${ref}:${email}`);
      const code = input.token;
      const out = await this.db(ref, async (c) => {
        const u = (await c.query<{ id: string }>(`SELECT id FROM auth.users WHERE email = $1 FOR UPDATE`, [email])).rows[0];
        if (!u) return { ok: false as const };
        const t = (await c.query<Row & { id: string; code_hash: string; attempts: number }>(
          `SELECT id, user_id, token_type, redirect_to, code_hash, attempts, recipient FROM auth.one_time_tokens
           WHERE user_id = $1 AND recipient = $3 AND used_at IS NULL AND expires_at > clock_timestamp() AND code_hash IS NOT NULL AND ($2::text IS NULL OR token_type = $2)
           ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [u.id, want ?? null, email])).rows[0];
        if (!t || t.attempts >= MAX_CODE_TRIES) return { ok: false as const };
        const given = Buffer.from(codeHash(u.id, t.token_type, code), "hex");
        const real = Buffer.from(t.code_hash, "hex");
        if (given.length === real.length && timingSafeEqual(given, real)) {
          await c.query(`UPDATE auth.one_time_tokens SET used_at = now() WHERE id = $1`, [t.id]);
          return { ok: true as const, result: await finish(c, t) };
        }
        await c.query(`UPDATE auth.one_time_tokens SET attempts = attempts + 1 WHERE id = $1`, [t.id]);
        return { ok: false as const };
      });
      if (!out.ok) { await this.attempts.fail(`code:${ref}:${email}`); throw gone(); }
      await this.attempts.clear(`code:${ref}:${email}`).catch(() => {});
      return out.result;
    }
    if (typeof input.token !== "string" || !/^[\w-]{20,100}$/.test(input.token)) throw gone();
    const digest = hashToken(input.token);
    return this.db(ref, async c => {
      const owner = (await c.query<{ id: string }>(
        `SELECT u.id FROM auth.users u JOIN auth.one_time_tokens t ON t.user_id=u.id
          WHERE t.token_hash=$1 AND t.recipient=u.email AND t.used_at IS NULL FOR UPDATE OF u`, [digest])).rows[0];
      if (!owner) throw gone();
      const row = (await c.query<Row>(
        `UPDATE auth.one_time_tokens SET used_at=now() WHERE token_hash=$1 AND user_id=$2 AND used_at IS NULL
          AND expires_at > clock_timestamp() AND ($3::text IS NULL OR token_type=$3)
          RETURNING user_id, recipient, token_type, redirect_to`, [digest, owner.id, want ?? null])).rows[0];
      if (!row) throw gone();
      return finish(c, row);
    });
  }

  // ---- sign in with an outside provider ----

  private providerConfig(ref: string, project: Resolved, name: unknown) {
    const off = (n: string) => new AuthError(400, "provider_disabled", `Unsupported provider: ${n} is not enabled for this project`);
    if (typeof name === "string" && !isProvider(name) && Object.hasOwn((project.settings.oidc_providers ?? {}) as object, name)) {
      const c = ((project.settings.oidc_providers ?? {}) as Record<string, { enabled?: boolean; client_id?: string; secret_enc?: string; issuer?: string; scopes?: string }>)[name]!;
      if (!c.enabled || !c.client_id || !c.secret_enc || !c.issuer || !this.opts.vault) throw off(name);
      return { kind: "oidc" as const, name, issuer: c.issuer, scopes: c.scopes || "openid email profile", clientId: c.client_id, secret: this.opts.vault.open(c.secret_enc, `${ref}:oauth:${name}`) };
    }
    if (!isProvider(name)) throw new AuthError(400, "validation_failed", "Unsupported provider");
    const cfg = ((project.settings.auth_providers ?? {}) as Record<string, { enabled?: boolean; client_id?: string; secret_enc?: string }>)[name];
    if (!cfg?.enabled || !cfg.client_id || !cfg.secret_enc || !this.opts.vault) throw off(name);
    const base = PROVIDERS[name]!;
    const o = this.opts.providerOverrides?.[name] ?? {};
    return { kind: "oauth" as const, name, provider: { ...base, ...o } as OAuthProvider, clientId: cfg.client_id, secret: this.opts.vault.open(cfg.secret_enc, `${ref}:oauth:${name}`) };
  }

  /** What an ID token must echo back, derived from the flow's nonce so nothing extra has to be stored. */
  private oidcNonce(project: Resolved, nonce: string) {
    return createHmac("sha256", project.secrets!.jwtSecret).update(`oidc-nonce:${nonce}`).digest("base64url");
  }

  private stateKey(project: Resolved) {
    return createHmac("sha256", project.secrets!.jwtSecret).update("oauth-state").digest();
  }
  private pkceVerifier(project: Resolved, nonce: string) {
    return createHmac("sha256", project.secrets!.jwtSecret).update(`oauth-pkce:${nonce}`).digest("base64url");
  }
  private callbackUrl(ref: string) {
    return `${this.opts.publicUrl?.(ref) ?? ""}/auth/v1/callback`;
  }

  /** Where to send the browser to start signing in. `nonce` must also be set as a cookie, to bind the flow to this browser. */
  async authorize(ref: string, project: Resolved, providerName: unknown, redirectTo: unknown) {
    const cfg = this.providerConfig(ref, project, providerName);
    const redirect = this.redirectFor(project, redirectTo);
    if (!redirect) throw new AuthError(400, "validation_failed", "redirect_to is required: set a site URL or pass an allowed redirect_to");
    const nonce = randomBytes(16).toString("base64url");
    const payload = b64(JSON.stringify({ p: cfg.name, r: redirect, n: nonce, e: Math.floor(Date.now() / 1000) + 600 }));
    const state = `${payload}.${createHmac("sha256", this.stateKey(project)).update(payload).digest("base64url")}`;
    let authUrl: string;
    const q = new URLSearchParams({ client_id: cfg.clientId, redirect_uri: this.callbackUrl(ref), response_type: "code", scope: cfg.kind === "oidc" ? cfg.scopes : cfg.provider.scopes, state });
    if (cfg.kind === "oidc") {
      try { authUrl = (await this.oidc.discover(cfg.issuer)).authorization_endpoint; } catch (e) { throw new AuthError(502, "provider_error", (e as Error).message); }
      q.set("nonce", this.oidcNonce(project, nonce));
    } else authUrl = cfg.provider.authUrl;
    if (cfg.kind === "oidc" || cfg.provider.pkce) {
      q.set("code_challenge", createHash("sha256").update(this.pkceVerifier(project, nonce)).digest("base64url"));
      q.set("code_challenge_method", "S256");
    }
    return { url: `${authUrl}${authUrl.includes("?") ? "&" : "?"}${q}`, nonce };
  }

  private async fetchJson(url: string, init: RequestInit): Promise<any> {
    const f = this.opts.fetch ?? fetch;
    let res: Response;
    try {
      res = await f(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) });
    } catch (e) {
      throw new Error(`could not reach the provider: ${(e as Error).message}`);
    }
    const text = (await res.text()).slice(0, 1_000_000);
    let data: any;
    try { data = JSON.parse(text); } catch { throw new Error(`the provider answered ${res.status} with something unreadable`); }
    if (!res.ok) throw new Error(`the provider answered ${res.status}${data?.error_description ? `: ${data.error_description}` : data?.error ? `: ${String(data.error)}` : ""}`);
    return data;
  }

  /** Finish a sign-in: the provider sent the browser back with a code. */
  async callback(ref: string, project: Resolved, query: Record<string, string | string[] | undefined>, cookieNonce: string | undefined) {
    const one = (k: string) => (typeof query[k] === "string" ? (query[k] as string) : "");
    const [payload, sig] = one("state").split(".");
    let st: { p: string; r: string; n: string; e: number } | null = null;
    if (payload && sig) {
      const want = createHmac("sha256", this.stateKey(project)).update(payload).digest();
      const got = Buffer.from(sig, "base64url");
      if (got.length === want.length && timingSafeEqual(got, want)) {
        try { st = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { st = null; }
      }
    }
    if (!st || typeof st.p !== "string" || typeof st.n !== "string" || st.e < Math.floor(Date.now() / 1000))
      throw new OAuthFailure(400, "bad_oauth_state", "The sign-in link is invalid or has expired; start again");
    const back = redirectAllowed(project.settings, st.r) ? st.r : null;
    const fail = (status: number, code: string, msg: string) => new OAuthFailure(status, code, msg, back);
    const a = Buffer.from(cookieNonce ?? "");
    const b = Buffer.from(st.n);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw fail(400, "bad_oauth_callback", "This sign-in was not started in this browser; start again");
    if (one("error")) throw fail(400, "access_denied", one("error_description") || one("error"));
    if (!one("code")) throw fail(400, "bad_oauth_callback", "The provider did not send a code");

    const cfg = this.providerConfig(ref, project, st.p);
    let profile: Profile;
    try {
      if (cfg.kind === "oidc") profile = await this.oidcProfile(ref, project, cfg, one("code"), st.n);
      else {
        const body = new URLSearchParams({ grant_type: "authorization_code", code: one("code"), redirect_uri: this.callbackUrl(ref), client_id: cfg.clientId, client_secret: cfg.secret });
        if (cfg.provider.pkce) body.set("code_verifier", this.pkceVerifier(project, st.n));
        const tok = await this.fetchJson(cfg.provider.tokenUrl, { method: "POST", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, body });
        if (typeof tok?.access_token !== "string") throw new Error("the provider did not return an access token");
        const auth = { authorization: `Bearer ${tok.access_token}`, accept: "application/json", "user-agent": "baas-auth" };
        const user = await this.fetchJson(cfg.provider.userUrl, { headers: auth });
        const emails = cfg.provider.emailsUrl ? await this.fetchJson(cfg.provider.emailsUrl, { headers: auth }).catch(() => []) : undefined;
        profile = cfg.provider.profile(user, Array.isArray(emails) ? emails : undefined);
      }
    } catch (e) {
      throw fail(502, "provider_error", e instanceof OidcError ? e.message : (e as Error).message);
    }
    if (!profile.id || profile.id === "undefined") throw fail(502, "provider_error", "The provider did not say who you are");
    await this.ensure(ref, project);
    const user = await this.oauthUser(ref, project, cfg.name, profile).catch((e) => {
      if (e instanceof AuthError) throw fail(e.status, e.errorCode, e.message);
      throw e;
    });
    return { session: await this.session(ref, project, user), redirectTo: back };
  }

  private async oidcProfile(ref: string, project: Resolved, cfg: { name: string; issuer: string; clientId: string; secret: string }, code: string, flowNonce: string): Promise<Profile> {
    const disco = await this.oidc.discover(cfg.issuer);
    const form = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: this.callbackUrl(ref), code_verifier: this.pkceVerifier(project, flowNonce) });
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
    const methods = disco.token_endpoint_auth_methods_supported;
    if (methods && !methods.includes("client_secret_post") && methods.includes("client_secret_basic"))
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.secret)}`).toString("base64")}`;
    else { form.set("client_id", cfg.clientId); form.set("client_secret", cfg.secret); }
    const r = await guardedJson(disco.token_endpoint, { method: "POST", headers, body: form.toString() }, this.opts.oidcAllowPrivate === true);
    if (r.status !== 200 || typeof r.json?.id_token !== "string") throw new OidcError(`the provider answered ${r.status}${r.json?.error_description ? `: ${r.json.error_description}` : r.json?.error ? `: ${String(r.json.error)}` : " without an ID token"}`);
    const claims = await this.oidc.verifyIdToken(r.json.id_token, { disco, clientId: cfg.clientId, nonce: this.oidcNonce(project, flowNonce) });
    const needMore = typeof claims.email !== "string" && typeof r.json.access_token === "string";
    return profileFromClaims(claims, needMore ? await this.oidc.userinfo(disco, r.json.access_token) : null);
  }

  /** Find or create the user for a provider identity, linking to an existing account only when the provider vouches for the address. */
  private async oauthUser(ref: string, project: Resolved, provider: string, p: Profile): Promise<UserRow> {
    // Do not persist an unverified provider address or issue claims for it.
    if (p.email && !p.emailVerified)
      throw new AuthError(422, "email_exists", "Verify the address with the sign-in provider first.");
    const meta = { full_name: p.name, name: p.name, avatar_url: p.avatar, email: p.email, provider_id: p.id };
    const identityData = JSON.stringify({ ...meta, email_verified: p.emailVerified });
    return this.db(ref, async (c) => {
      const byIdentity = (await c.query<UserRow>(
        `SELECT u.* FROM auth.identities i JOIN auth.users u ON u.id = i.user_id WHERE i.provider = $1 AND i.provider_id = $2`, [provider, p.id])).rows[0];
      let user = byIdentity;
      if (user) {
        await c.query(`UPDATE auth.identities SET identity_data = $3::jsonb, last_sign_in_at = now() WHERE provider = $1 AND provider_id = $2`, [provider, p.id, identityData]);
      } else {
        const email = p.email?.toLowerCase() ?? null;
        const existing = email ? (await c.query<UserRow>(`SELECT * FROM auth.users WHERE email = $1 FOR UPDATE`, [email])).rows[0] : undefined;
        if (existing) {
          if (!existing.email_confirmed_at) {
            // Someone registered this address without proving they own it. The provider just proved it, so the password they chose is removed.
            await c.query(`UPDATE auth.users SET encrypted_password = NULL, email_confirmed_at = now() WHERE id = $1`, [existing.id]);
            await c.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = $1`, [existing.id]);
          }
          user = existing;
        } else {
          if (project.settings.disable_signup === true) throw new AuthError(422, "signup_disabled", "Signups not allowed for this instance");
          user = (await c.query<UserRow>(
            `INSERT INTO auth.users (email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
             VALUES ($1, NULL, CASE WHEN $2::boolean THEN now() END, jsonb_build_object('provider', $3::text, 'providers', jsonb_build_array($3::text)), $4::jsonb) RETURNING *`,
            [email, p.emailVerified, provider, JSON.stringify(meta)])).rows[0]!;
        }
        await c.query(`INSERT INTO auth.identities (user_id, provider, provider_id, identity_data, last_sign_in_at) VALUES ($1, $2, $3, $4::jsonb, now())`, [user!.id, provider, p.id, identityData]);
        await c.query(
          `UPDATE auth.users SET raw_app_meta_data = jsonb_set(raw_app_meta_data, '{providers}', (SELECT coalesce(jsonb_agg(DISTINCT x), '[]'::jsonb) FROM jsonb_array_elements(coalesce(raw_app_meta_data -> 'providers', '[]'::jsonb) || to_jsonb($2::text)) x)) WHERE id = $1`,
          [user!.id, provider]);
      }
      if (user!.banned_until && user!.banned_until > new Date()) throw new AuthError(400, "user_banned", "User is banned");
      return (await c.query<UserRow>(`UPDATE auth.users SET last_sign_in_at = now() WHERE id = $1 RETURNING *`, [user!.id])).rows[0]!;
    });
  }

  // ---- admin (service_role) ----

  async adminList(ref: string, project: Resolved, page: number, perPage: number) {
    await this.ensure(ref, project);
    const rows = await this.db(ref, async (c) =>
      (await c.query<UserRow>(`SELECT * FROM auth.users ORDER BY created_at DESC LIMIT $1 OFFSET $2`, [perPage, (page - 1) * perPage])).rows,
    );
    const total = await this.db(ref, async (c) => Number((await c.query(`SELECT count(*)::int AS n FROM auth.users`)).rows[0].n));
    const factors = await this.db(ref, async (c) =>
      (await c.query<{ user_id: string; id: string; friendly_name: string | null; status: string }>(`SELECT user_id, id, friendly_name, status FROM auth.mfa_factors WHERE user_id = ANY($1::uuid[])`, [rows.map((r) => r.id)])).rows);
    return { users: rows.map((u) => ({ ...publicUser(u), factors: factors.filter((f) => f.user_id === u.id).map(({ id, friendly_name, status }) => ({ id, friendly_name, status })) })), total };
  }

  async adminCreate(ref: string, body: Record<string, unknown>) {
    const { email, password } = this.validate(body.email, body.password);
    const meta = (body.user_metadata ?? {}) as object;
    const app = (body.app_metadata ?? {}) as object;
    return publicUser(await this.insertUser(ref, email, password, meta, app, body.email_confirm !== false));
  }

  async adminGet(ref: string, id: string) {
    const u = await this.getUser(ref, id);
    if (!u) throw new AuthError(404, "user_not_found", "User not found");
    return publicUser(u);
  }

  adminUpdate(ref: string, id: string, body: Record<string, unknown>) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new AuthError(404, "user_not_found", "User not found");
    return this.updateUser(ref, id, body);
  }

  /** Remove a user's authenticator (all of them, or one), for someone who lost their device. */
  async adminRemoveFactors(ref: string, project: Resolved, id: string, factorId?: string) {
    if (!/^[0-9a-f-]{36}$/.test(id) || (factorId !== undefined && !/^[0-9a-f-]{36}$/.test(factorId))) throw new AuthError(404, "user_not_found", "User not found");
    await this.ensure(ref, project);
    await this.db(ref, async (c) => {
      await c.query(`SELECT id FROM auth.users WHERE id = $1 FOR UPDATE`, [id]);
      const n = (await c.query(`DELETE FROM auth.mfa_factors WHERE user_id = $1 AND ($2::uuid IS NULL OR id = $2)`, [id, factorId ?? null])).rowCount;
      if (!n) throw new AuthError(404, "mfa_factor_not_found", "No such factor");
      await c.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = $1 AND aal = 'aal2' AND NOT revoked`, [id]);
    });
  }

  async adminDelete(ref: string, id: string) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new AuthError(404, "user_not_found", "User not found");
    const n = await this.db(ref, async (c) => (await c.query(`DELETE FROM auth.users WHERE id = $1`, [id])).rowCount);
    if (!n) throw new AuthError(404, "user_not_found", "User not found");
  }
}
