/**
 * Client for one baas project, shaped like supabase-js for the parts this platform implements:
 * auth (password, sessions, refresh), PostgREST-style queries, storage, functions and realtime changes.
 * Works in browsers and Node 22+. No dependencies.
 */

export type ApiError = { message: string; code?: string; details?: string | null; hint?: string | null; status?: number };
export type Result<T> = { data: T | null; error: ApiError | null; status: number; count?: number | null };

export type Session = { access_token: string; refresh_token: string; expires_at: number; expires_in: number; token_type: string; user: User };
export type User = { id: string; email: string | null; app_metadata: Record<string, unknown>; user_metadata: Record<string, unknown>; [k: string]: unknown };

type KV = { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void };
/** The part of navigator.credentials the passkey helpers use. Pass your own in tests or non-browser runtimes. */
export type CredentialsApi = { create(o: unknown): Promise<unknown>; get(o: unknown): Promise<unknown> };
const toB64u = (b: ArrayBuffer | Uint8Array) => { let s = ""; for (const x of new Uint8Array(b instanceof ArrayBuffer ? b : b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const fromB64u = (s: string) => { const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/")); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u.buffer; };

export type ClientOptions = {
  /** Where passkey prompts come from. Defaults to navigator.credentials. */
  credentials?: CredentialsApi;
  fetch?: typeof fetch;
  WebSocket?: new (url: string) => WebSocket;
  /** Where to keep the session; defaults to memory. Pass localStorage in a browser. */
  storage?: KV;
  autoRefreshToken?: boolean;
};

type AuthEvent = "SIGNED_IN" | "SIGNED_OUT" | "TOKEN_REFRESHED" | "USER_UPDATED";

const quote = (v: unknown) => {
  const s = String(v);
  return /[,()"\\]/.test(s) || s === "" ? `"${s.replace(/(["\\])/g, "\\$1")}"` : s;
};

export function createClient(url: string, key: string, opts: ClientOptions = {}) {
  const base = url.replace(/\/+$/, "");
  const doFetch: typeof fetch = opts.fetch ?? ((...a) => fetch(...a));
  const mem = new Map<string, string>();
  const store: KV = opts.storage ?? { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v), removeItem: (k) => void mem.delete(k) };
  const SKEY = `baas.auth.${new URL(base).host}`;
  const listeners = new Set<(e: AuthEvent, s: Session | null) => void>();
  let session: Session | null = (() => {
    try {
      const raw = store.getItem(SKEY);
      return raw ? (JSON.parse(raw) as Session) : null;
    } catch {
      return null;
    }
  })();
  let refreshing: { token: string; request: Promise<Result<Session>> } | null = null;

  const err = (status: number, body: any, fallback: string): ApiError => ({
    message: body?.message ?? body?.msg ?? body?.error ?? fallback, code: body?.error_code ?? body?.code, details: body?.details ?? null, hint: body?.hint ?? null, status,
  });

  async function parse(res: Response): Promise<any> {
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  function setSession(s: Session | null, ev: AuthEvent) {
    const switchedUser = session && s && session.user?.id !== s.user?.id;
    session = s;
    try {
      if (s) store.setItem(SKEY, JSON.stringify(s));
      else store.removeItem(SKEY);
    } catch {
      /* storage unavailable */
    }
    if (switchedUser) realtime.setToken(null);
    realtime.setToken(s?.access_token ?? null);
    for (const l of listeners) l(ev, s);
  }

  async function token(): Promise<string> {
    if (session && opts.autoRefreshToken !== false && session.expires_at - Date.now() / 1000 < 30) await auth.refreshSession();
    return session?.access_token ?? key;
  }

  async function headers(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    return { apikey: key, authorization: `Bearer ${await token()}`, ...extra };
  }

  // ---- auth ----
  const authCall = async (path: string, init: RequestInit = {}) => {
    const res = await doFetch(`${base}/auth/v1${path}`, { ...init, headers: { apikey: key, "content-type": "application/json", ...(init.headers as object) } });
    return { res, body: await parse(res) };
  };

  async function verifyPasskey(factorId: string, challengeId: string, type: "create" | "request", credential_response: unknown): Promise<Result<Session>> {
    if (!session) return { data: null, error: { message: "Auth session missing" }, status: 401 };
    const access = await token();
    const { res, body } = await authCall(`/factors/${encodeURIComponent(factorId)}/verify`, { method: "POST", body: JSON.stringify({ challenge_id: challengeId, webauthn: { type, credential_response } }), headers: { authorization: `Bearer ${access}` } });
    if (!res.ok) return { data: null, error: err(res.status, body, "the passkey was not accepted"), status: res.status };
    if (session?.access_token !== access) return { data: null, error: { message: "session changed" }, status: 401 };
    setSession(body as Session, "SIGNED_IN");
    return { data: body as Session, error: null, status: res.status };
  }

  async function passkeyCeremony(start: { purpose: "signin" | "signup"; friendly_name?: string; data?: object }): Promise<Result<{ user: User; session: Session }>> {
    const creds = opts.credentials ?? (globalThis as { navigator?: { credentials?: CredentialsApi } }).navigator?.credentials;
    if (!creds) return { data: null, error: { message: "This environment cannot use passkeys" }, status: 400 };
    const o1 = await authCall("/passkey/options", { method: "POST", body: JSON.stringify(start) });
    if (!o1.res.ok) return { data: null, error: err(o1.res.status, o1.body, "could not start the passkey request"), status: o1.res.status };
    const o = o1.body.publicKey;
    let cred: any;
    try {
      cred = start.purpose === "signup"
        ? await creds.create({ publicKey: { ...o, challenge: fromB64u(o.challenge), user: { ...o.user, id: fromB64u(o.user.id) } } })
        : await creds.get({ publicKey: { ...o, challenge: fromB64u(o.challenge), allowCredentials: [] } });
    } catch (ex) {
      return { data: null, error: { message: (ex as Error).message || "the passkey was not used" }, status: 400 };
    }
    const r = cred.response;
    const response = start.purpose === "signup"
      ? { clientDataJSON: toB64u(r.clientDataJSON), attestationObject: toB64u(r.attestationObject) }
      : { clientDataJSON: toB64u(r.clientDataJSON), authenticatorData: toB64u(r.authenticatorData), signature: toB64u(r.signature), ...(r.userHandle ? { userHandle: toB64u(r.userHandle) } : {}) };
    const v = await authCall("/passkey/verify", { method: "POST", body: JSON.stringify({ challenge_id: o1.body.id, credential_response: { id: cred.id, rawId: toB64u(cred.rawId), type: cred.type, response } }) });
    if (!v.res.ok) return { data: null, error: err(v.res.status, v.body, "the passkey was not accepted"), status: v.res.status };
    setSession(v.body as Session, "SIGNED_IN");
    return { data: { user: v.body.user, session: v.body }, error: null, status: v.res.status };
  }

  const auth = {
    /** Resolves with a session, or with just the user when the project wants the email address confirmed first. */
    async signUp(c: ({ email: string; phone?: undefined } | { phone: string; email?: undefined }) & { password: string; options?: { data?: object; emailRedirectTo?: string } }): Promise<Result<{ user: User | null; session: Session | null }>> {
      const q = c.options?.emailRedirectTo ? `?redirect_to=${encodeURIComponent(c.options.emailRedirectTo)}` : "";
      const { res, body } = await authCall(`/signup${q}`, { method: "POST", body: JSON.stringify({ ...(c.phone !== undefined ? { phone: c.phone } : { email: c.email }), password: c.password, data: c.options?.data }) });
      if (!res.ok) return { data: null, error: err(res.status, body, "sign up failed"), status: res.status };
      if (!body?.access_token) return { data: { user: body as User, session: null }, error: null, status: res.status };
      setSession(body as Session, "SIGNED_IN");
      return { data: { user: body.user, session: body }, error: null, status: res.status };
    },
    /** Email the user a link to choose a new password. The link ends on redirectTo with a recovery session in the URL fragment. */
    async resetPasswordForEmail(email: string, o: { redirectTo?: string } = {}): Promise<Result<{}>> {
      const q = o.redirectTo ? `?redirect_to=${encodeURIComponent(o.redirectTo)}` : "";
      const { res, body } = await authCall(`/recover${q}`, { method: "POST", body: JSON.stringify({ email }) });
      return res.ok ? { data: {}, error: null, status: res.status } : { data: null, error: err(res.status, body, "could not send the email"), status: res.status };
    },
    /** Email a sign-in link, or text a code with `phone`. Creates the account on first use unless shouldCreateUser is false. */
    async signInWithOtp(c: ({ email: string; phone?: undefined } | { phone: string; email?: undefined }) & { options?: { emailRedirectTo?: string; shouldCreateUser?: boolean; data?: object } }): Promise<Result<{}>> {
      if (c.phone !== undefined) {
        const sms = await authCall("/otp", { method: "POST", body: JSON.stringify({ phone: c.phone, create_user: c.options?.shouldCreateUser, data: c.options?.data }) });
        return sms.res.ok ? { data: {}, error: null, status: sms.res.status } : { data: null, error: err(sms.res.status, sms.body, "could not send the text"), status: sms.res.status };
      }
      const q = c.options?.emailRedirectTo ? `?redirect_to=${encodeURIComponent(c.options.emailRedirectTo)}` : "";
      const { res, body } = await authCall(`/magiclink${q}`, { method: "POST", body: JSON.stringify({ email: c.email, create_user: c.options?.shouldCreateUser, data: c.options?.data }) });
      return res.ok ? { data: {}, error: null, status: res.status } : { data: null, error: err(res.status, body, "could not send the email"), status: res.status };
    },
    /** Trade the token from an email link for a session (for apps that handle the link themselves). */
    async verifyOtp(c: { type: "signup" | "recovery" | "magiclink" | "email" | "sms"; token: string; email?: string; phone?: string }): Promise<Result<{ user: User; session: Session }>> {
      // With `email`, `token` is the six-digit code from the message; without it, the long token from the link.
      const { res, body } = await authCall("/verify", { method: "POST", body: JSON.stringify({ type: c.type, token: c.token, ...(c.email ? { email: c.email } : {}), ...(c.phone ? { phone: c.phone } : {}) }) });
      if (!res.ok) return { data: null, error: err(res.status, body, "verification failed"), status: res.status };
      setSession(body as Session, "SIGNED_IN");
      return { data: { user: body.user, session: body }, error: null, status: res.status };
    },
    async resend(c: { type: "signup"; email: string; options?: { emailRedirectTo?: string } }): Promise<Result<{}>> {
      const q = c.options?.emailRedirectTo ? `?redirect_to=${encodeURIComponent(c.options.emailRedirectTo)}` : "";
      const { res, body } = await authCall(`/resend${q}`, { method: "POST", body: JSON.stringify({ type: c.type, email: c.email }) });
      return res.ok ? { data: {}, error: null, status: res.status } : { data: null, error: err(res.status, body, "could not send the email"), status: res.status };
    },
    /** The address to send the browser to for "Sign in with …". In a browser it goes there unless skipBrowserRedirect is set. */
    async signInWithOAuth(c: { provider: string; options?: { redirectTo?: string; skipBrowserRedirect?: boolean } }): Promise<Result<{ provider: string; url: string }>> {
      const url = `${base}/auth/v1/authorize?provider=${encodeURIComponent(c.provider)}${c.options?.redirectTo ? `&redirect_to=${encodeURIComponent(c.options.redirectTo)}` : ""}`;
      const w = (globalThis as { location?: { assign(u: string): void } }).location;
      if (w && c.options?.skipBrowserRedirect !== true) w.assign(url);
      return { data: { provider: c.provider, url }, error: null, status: 200 };
    },
    /**
     * Read the session an email link or provider put in the URL fragment (call it on the page you redirected to) and sign in with it.
     * Returns the error from the fragment instead when the sign-in failed.
     */
    async getSessionFromUrl(href?: string): Promise<Result<{ session: Session; type: string }>> {
      const u = new URL(href ?? (globalThis as { location?: { href: string } }).location?.href ?? "");
      const f = new URLSearchParams(u.hash.replace(/^#/, ""));
      if (f.get("error")) return { data: null, error: { message: f.get("error_description") ?? f.get("error")!, code: f.get("error_code") ?? f.get("error")! }, status: 400 };
      const access = f.get("access_token"), refresh = f.get("refresh_token");
      if (!access || !refresh) return { data: null, error: { message: "no session in the URL" }, status: 400 };
      const { res, body } = await authCall("/user", { headers: { authorization: `Bearer ${access}` } });
      if (!res.ok) return { data: null, error: err(res.status, body, "could not read the user"), status: res.status };
      const s: Session = { access_token: access, refresh_token: refresh, expires_at: Number(f.get("expires_at")), expires_in: Number(f.get("expires_in")), token_type: "bearer", user: body };
      setSession(s, "SIGNED_IN");
      return { data: { session: s, type: f.get("type") ?? "" }, error: null, status: 200 };
    },
    async signInWithPassword(c: ({ email: string; phone?: undefined } | { phone: string; email?: undefined }) & { password: string }): Promise<Result<{ user: User; session: Session }>> {
      const { res, body } = await authCall("/token?grant_type=password", { method: "POST", body: JSON.stringify(c) });
      if (!res.ok) return { data: null, error: err(res.status, body, "sign in failed"), status: res.status };
      setSession(body as Session, "SIGNED_IN");
      return { data: { user: body.user, session: body }, error: null, status: res.status };
    },
    /**
     * Sign in with a passkey alone: no email, password or code. The browser offers the passkeys it holds for this site.
     * Needs a browser (or pass `credentials` to createClient) and `webauthn.passwordless` turned on for the project.
     */
    async signInWithPasskey(): Promise<Result<{ user: User; session: Session }>> {
      return passkeyCeremony({ purpose: "signin" });
    },
    /** Create an account that has nothing but a passkey. Add an email or phone later with updateUser. */
    async signUpWithPasskey(c: { displayName?: string; data?: object } = {}): Promise<Result<{ user: User; session: Session }>> {
      return passkeyCeremony({ purpose: "signup", friendly_name: c.displayName, data: c.data });
    },
    async refreshSession(): Promise<Result<Session>> {
      if (!session) return { data: null, error: { message: "no session" }, status: 401 };
      const previous = session.refresh_token;
      if (refreshing?.token === previous) return refreshing.request;
      const request = (async (): Promise<Result<Session>> => {
        const { res, body } = await authCall("/token?grant_type=refresh_token", { method: "POST", body: JSON.stringify({ refresh_token: previous }) });
        // A late refresh must never sign a user back in after logout, or replace a new session.
        if (session?.refresh_token !== previous) return { data: null, error: { message: "session changed" }, status: 401 };
        if (!res.ok) {
          setSession(null, "SIGNED_OUT");
          return { data: null, error: err(res.status, body, "refresh failed"), status: res.status } as Result<Session>;
        }
        setSession(body as Session, "TOKEN_REFRESHED");
        return { data: body as Session, error: null, status: res.status } as Result<Session>;
      })().finally(() => { if (refreshing?.token === previous) refreshing = null; });
      refreshing = { token: previous, request };
      return request;
    },
    async getSession(): Promise<Result<{ session: Session | null }>> {
      if (session && session.expires_at - Date.now() / 1000 < 30) await auth.refreshSession();
      return { data: { session }, error: null, status: 200 };
    },
    async getUser(): Promise<Result<{ user: User }>> {
      if (!session) return { data: null, error: { message: "Auth session missing" }, status: 401 };
      const { res, body } = await authCall("/user", { headers: { authorization: `Bearer ${await token()}` } });
      return res.ok ? { data: { user: body }, error: null, status: res.status } : { data: null, error: err(res.status, body, "get user failed"), status: res.status };
    },
    async updateUser(attrs: { email?: string; password?: string; data?: object }): Promise<Result<{ user: User }>> {
      if (!session) return { data: null, error: { message: "Auth session missing" }, status: 401 };
      const access = await token();
      const { res, body } = await authCall("/user", { method: "PUT", body: JSON.stringify(attrs), headers: { authorization: `Bearer ${access}` } });
      if (!res.ok) return { data: null, error: err(res.status, body, "update failed"), status: res.status };
      if (session?.access_token === access) {
        if (attrs.email !== undefined && session.user.email !== body.email) setSession(null, "SIGNED_OUT");
        else setSession({ ...session, user: body }, "USER_UPDATED");
      }
      return { data: { user: body }, error: null, status: res.status };
    },
    /** Authenticator-app sign-in. A password gives an aal1 session; answering a challenge upgrades it to aal2, which policies can require. */
    mfa: {
      async enroll(c: { factorType?: "totp" | "webauthn"; friendlyName?: string; issuer?: string } = {}): Promise<Result<{ id: string; type: "totp" | "webauthn"; friendly_name: string | null; totp: { secret: string; uri: string } }>> {
        if (!session) return { data: null, error: { message: "Auth session missing" }, status: 401 };
        const { res, body } = await authCall("/factors", { method: "POST", body: JSON.stringify({ factor_type: c.factorType ?? "totp", friendly_name: c.friendlyName, issuer: c.issuer }), headers: { authorization: `Bearer ${await token()}` } });
        return res.ok ? { data: body, error: null, status: res.status } : { data: null, error: err(res.status, body, "could not enrol"), status: res.status };
      },
      async challenge(c: { factorId: string }): Promise<Result<{ id: string; expires_at: number; webauthn?: { type: "create" | "request"; credential_options: { publicKey: Record<string, any> } } }>> {
        if (!session) return { data: null, error: { message: "Auth session missing" }, status: 401 };
        const { res, body } = await authCall(`/factors/${encodeURIComponent(c.factorId)}/challenge`, { method: "POST", headers: { authorization: `Bearer ${await token()}` } });
        return res.ok ? { data: body, error: null, status: res.status } : { data: null, error: err(res.status, body, "could not create a challenge"), status: res.status };
      },
      async verify(c: { factorId: string; challengeId: string; code: string }): Promise<Result<Session>> {
        if (!session) return { data: null, error: { message: "Auth session missing" }, status: 401 };
        const access = await token();
        const { res, body } = await authCall(`/factors/${encodeURIComponent(c.factorId)}/verify`, { method: "POST", body: JSON.stringify({ challenge_id: c.challengeId, code: c.code }), headers: { authorization: `Bearer ${access}` } });
        if (!res.ok) return { data: null, error: err(res.status, body, "verification failed"), status: res.status };
        if (session?.access_token !== access) return { data: null, error: { message: "session changed" }, status: 401 };
        setSession(body as Session, "SIGNED_IN");
        return { data: body as Session, error: null, status: res.status };
      },
      /** Challenge and verify in one call, for the usual "enter your code" screen. */
      async challengeAndVerify(c: { factorId: string; code: string }): Promise<Result<Session>> {
        const ch = await auth.mfa.challenge({ factorId: c.factorId });
        if (ch.error) return { data: null, error: ch.error, status: ch.status };
        return auth.mfa.verify({ factorId: c.factorId, challengeId: ch.data!.id, code: c.code });
      },
      /** Passkeys and security keys as a second factor. Needs a browser (or pass `credentials` to createClient). */
      webauthn: {
        /** Add a passkey: enrol, ask the browser to make one, and check it. Resolves with the session upgraded to aal2. */
        async register(c: { friendlyName: string }): Promise<Result<Session>> {
          const creds = opts.credentials ?? (globalThis as { navigator?: { credentials?: CredentialsApi } }).navigator?.credentials;
          if (!creds) return { data: null, error: { message: "This environment cannot make passkeys" }, status: 400 };
          const e = await auth.mfa.enroll({ factorType: "webauthn", friendlyName: c.friendlyName });
          if (e.error) return { data: null, error: e.error, status: e.status };
          const ch = await auth.mfa.challenge({ factorId: e.data!.id });
          if (ch.error) return { data: null, error: ch.error, status: ch.status };
          const o = ch.data!.webauthn!.credential_options.publicKey;
          let cred: any;
          try {
            cred = await creds.create({ publicKey: { ...o, challenge: fromB64u(o.challenge), user: { ...o.user, id: fromB64u(o.user.id) }, excludeCredentials: (o.excludeCredentials ?? []).map((x: any) => ({ ...x, id: fromB64u(x.id) })) } });
          } catch (ex) {
            await auth.mfa.unenroll({ factorId: e.data!.id }).catch(() => {}); // do not leave an unfinished factor behind
            return { data: null, error: { message: (ex as Error).message || "the passkey was not created" }, status: 400 };
          }
          return verifyPasskey(e.data!.id, ch.data!.id, "create", { id: cred.id, rawId: toB64u(cred.rawId), type: cred.type, response: { clientDataJSON: toB64u(cred.response.clientDataJSON), attestationObject: toB64u(cred.response.attestationObject) } });
        },
        /** Prove it is you with a passkey you added before. Resolves with the session upgraded to aal2. */
        async authenticate(c: { factorId: string }): Promise<Result<Session>> {
          const creds = opts.credentials ?? (globalThis as { navigator?: { credentials?: CredentialsApi } }).navigator?.credentials;
          if (!creds) return { data: null, error: { message: "This environment cannot use passkeys" }, status: 400 };
          const ch = await auth.mfa.challenge({ factorId: c.factorId });
          if (ch.error) return { data: null, error: ch.error, status: ch.status };
          const o = ch.data!.webauthn!.credential_options.publicKey;
          let cred: any;
          try {
            cred = await creds.get({ publicKey: { ...o, challenge: fromB64u(o.challenge), allowCredentials: (o.allowCredentials ?? []).map((x: any) => ({ ...x, id: fromB64u(x.id) })) } });
          } catch (ex) {
            return { data: null, error: { message: (ex as Error).message || "the passkey was not used" }, status: 400 };
          }
          return verifyPasskey(c.factorId, ch.data!.id, "request", { id: cred.id, rawId: toB64u(cred.rawId), type: cred.type, response: { clientDataJSON: toB64u(cred.response.clientDataJSON), authenticatorData: toB64u(cred.response.authenticatorData), signature: toB64u(cred.response.signature) } });
        },
      },
      async unenroll(c: { factorId: string }): Promise<Result<{ id: string }>> {
        if (!session) return { data: null, error: { message: "Auth session missing" }, status: 401 };
        const { res, body } = await authCall(`/factors/${encodeURIComponent(c.factorId)}`, { method: "DELETE", headers: { authorization: `Bearer ${await token()}` } });
        return res.ok ? { data: body, error: null, status: res.status } : { data: null, error: err(res.status, body, "could not remove the factor"), status: res.status };
      },
      async listFactors(): Promise<Result<{ totp: Array<{ id: string; friendly_name: string | null; status: string }>; all: Array<{ id: string; friendly_name: string | null; status: string }> }>> {
        const u = await auth.getUser();
        if (u.error) return { data: null, error: u.error, status: u.status };
        const all = ((u.data!.user.factors as Array<{ id: string; friendly_name: string | null; status: string }> | undefined) ?? []).filter((f) => f.status === "verified");
        return { data: { totp: all, all }, error: null, status: 200 };
      },
      /** Where this session is, and where it would be after answering a challenge. */
      async getAuthenticatorAssuranceLevel(): Promise<Result<{ currentLevel: "aal1" | "aal2" | null; nextLevel: "aal1" | "aal2" | null }>> {
        if (!session) return { data: { currentLevel: null, nextLevel: null }, error: null, status: 200 };
        let current: "aal1" | "aal2" = "aal1";
        try { current = JSON.parse(atob(session.access_token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).aal === "aal2" ? "aal2" : "aal1"; } catch { /* treat as aal1 */ }
        const f = await auth.mfa.listFactors();
        return { data: { currentLevel: current, nextLevel: f.data && f.data.all.length ? "aal2" : current }, error: null, status: 200 };
      },
    },
    async signOut(): Promise<{ error: ApiError | null }> {
      const access = session?.access_token;
      setSession(null, "SIGNED_OUT");
      if (access) {
        try {
          const { res, body } = await authCall("/logout", { method: "POST", headers: { authorization: `Bearer ${access}` } });
          if (!res.ok) return { error: err(res.status, body, "server logout failed") };
        } catch {
          return { error: { message: "Signed out locally. Server logout could not be confirmed." } };
        }
      }
      return { error: null };
    },
    onAuthStateChange(cb: (e: AuthEvent, s: Session | null) => void) {
      listeners.add(cb);
      return { data: { subscription: { unsubscribe: () => void listeners.delete(cb) } } };
    },
  };

  // ---- queries ----
  class Query<T = any> implements PromiseLike<Result<T>> {
    private params: [string, string][] = [];
    private prefer: string[] = [];
    private hdr: Record<string, string> = {};
    private body: unknown;
    private wantOne: "single" | "maybe" | null = null;
    private method = "GET";
    private wantsRows = false;

    constructor(private path: string) {}

    private add(k: string, v: string) {
      this.params.push([k, v]);
      return this;
    }

    select(cols = "*", o: { count?: "exact" } = {}) {
      this.add("select", cols.replace(/\s+/g, ""));
      if (o.count) this.prefer.push(`count=${o.count}`);
      if (this.method !== "GET") this.prefer.push("return=representation");
      this.wantsRows = true;
      return this;
    }
    insert(values: object | object[], o: { count?: "exact" } = {}) {
      this.method = "POST";
      this.body = values;
      if (o.count) this.prefer.push(`count=${o.count}`);
      return this;
    }
    upsert(values: object | object[], o: { onConflict?: string; ignoreDuplicates?: boolean } = {}) {
      this.method = "POST";
      this.body = values;
      this.prefer.push(`resolution=${o.ignoreDuplicates ? "ignore" : "merge"}-duplicates`);
      if (o.onConflict) this.add("on_conflict", o.onConflict);
      return this;
    }
    update(values: object) {
      this.method = "PATCH";
      this.body = values;
      return this;
    }
    delete() {
      this.method = "DELETE";
      return this;
    }

    eq = (c: string, v: unknown) => this.add(c, `eq.${v}`);
    neq = (c: string, v: unknown) => this.add(c, `neq.${v}`);
    gt = (c: string, v: unknown) => this.add(c, `gt.${v}`);
    gte = (c: string, v: unknown) => this.add(c, `gte.${v}`);
    lt = (c: string, v: unknown) => this.add(c, `lt.${v}`);
    lte = (c: string, v: unknown) => this.add(c, `lte.${v}`);
    like = (c: string, v: string) => this.add(c, `like.${v}`);
    ilike = (c: string, v: string) => this.add(c, `ilike.${v}`);
    is = (c: string, v: null | boolean) => this.add(c, `is.${v}`);
    in = (c: string, vs: unknown[]) => this.add(c, `in.(${vs.map(quote).join(",")})`);
    not = (c: string, op: string, v: unknown) => this.add(c, `not.${op}.${Array.isArray(v) ? `(${v.map(quote).join(",")})` : v}`);
    or = (expr: string) => this.add("or", `(${expr})`);
    filter = (c: string, op: string, v: unknown) => this.add(c, `${op}.${v}`);
    match(obj: Record<string, unknown>) {
      for (const [k, v] of Object.entries(obj)) this.eq(k, v);
      return this;
    }

    order(c: string, o: { ascending?: boolean; nullsFirst?: boolean } = {}) {
      const cur = this.params.find(([k]) => k === "order");
      const part = `${c}.${o.ascending === false ? "desc" : "asc"}${o.nullsFirst === undefined ? "" : o.nullsFirst ? ".nullsfirst" : ".nullslast"}`;
      if (cur) cur[1] += `,${part}`;
      else this.add("order", part);
      return this;
    }
    limit(n: number) {
      return this.add("limit", String(n));
    }
    range(from: number, to: number) {
      this.add("offset", String(from));
      return this.add("limit", String(to - from + 1));
    }
    single<U = T extends Array<infer E> ? E : T>(): Query<U> {
      this.wantOne = "single";
      return this as unknown as Query<U>;
    }
    maybeSingle<U = T extends Array<infer E> ? E : T>(): Query<U> {
      this.wantOne = "maybe";
      return this as unknown as Query<U>;
    }

    async run(): Promise<Result<T>> {
      const h: Record<string, string> = { ...this.hdr };
      const prefer = [...this.prefer];
      if (this.method !== "GET" && !this.wantsRows && !prefer.some((p) => p.startsWith("return="))) prefer.push("return=minimal");
      if (prefer.length) h.prefer = prefer.join(",");
      if (this.wantOne) h.accept = "application/vnd.pgrst.object+json";
      if (this.body !== undefined) h["content-type"] = "application/json";
      const q = new URLSearchParams(this.params).toString();
      const res = await doFetch(`${base}/rest/v1/${this.path}${q ? `?${q}` : ""}`, {
        method: this.method, headers: await headers(h), body: this.body === undefined ? undefined : JSON.stringify(this.body),
      });
      const body = await parse(res);
      if (this.wantOne === "maybe" && res.status === 406) return { data: null, error: null, status: 200 };
      if (!res.ok) return { data: null, error: err(res.status, body, res.statusText), status: res.status };
      const range = /\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
      return { data: (body ?? null) as T, error: null, status: res.status, count: range ? Number(range[1]) : null };
    }
    then<A = Result<T>, B = never>(ok?: ((v: Result<T>) => A | PromiseLike<A>) | null, bad?: ((e: unknown) => B | PromiseLike<B>) | null) {
      return this.run().then(ok, bad);
    }
  }

  // ---- storage ----
  const storageFetch = async (path: string, init: RequestInit & { json?: unknown } = {}) => {
    const h = await headers(init.json !== undefined ? { "content-type": "application/json" } : {});
    const res = await doFetch(`${base}/storage/v1${path}`, { ...init, headers: { ...h, ...(init.headers as object) }, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
    return res;
  };
  const wrap = async <T>(res: Response, pick: (b: any) => T): Promise<Result<T>> => {
    const body = await parse(res);
    return res.ok ? { data: pick(body), error: null, status: res.status } : { data: null, error: err(res.status, body, res.statusText), status: res.status };
  };
  const enc = (p: string) => p.split("/").map(encodeURIComponent).join("/");

  const storage = {
    createBucket: async (id: string, o: { public?: boolean; fileSizeLimit?: number; allowedMimeTypes?: string[] } = {}) =>
      wrap(await storageFetch("/bucket", { method: "POST", json: { id, public: o.public, file_size_limit: o.fileSizeLimit, allowed_mime_types: o.allowedMimeTypes } }), (b) => b),
    listBuckets: async () => wrap(await storageFetch("/bucket"), (b) => b as any[]),
    deleteBucket: async (id: string) => wrap(await storageFetch(`/bucket/${encodeURIComponent(id)}`, { method: "DELETE" }), (b) => b),
    from(bucket: string) {
      const b = encodeURIComponent(bucket);
      return {
        async upload(path: string, body: string | Blob | ArrayBuffer | Uint8Array, o: { contentType?: string; upsert?: boolean } = {}) {
          const ct = o.contentType ?? (body instanceof Blob && body.type ? body.type : typeof body === "string" ? "text/plain" : "application/octet-stream");
          return wrap(await storageFetch(`/object/${b}/${enc(path)}`, { method: "POST", body: body as BodyInit, headers: { "content-type": ct, "x-upsert": String(!!o.upsert) } }), (x) => ({ path, id: x.Id, fullPath: x.Key }));
        },
        async download(path: string): Promise<Result<Blob>> {
          const res = await storageFetch(`/object/authenticated/${b}/${enc(path)}`);
          return res.ok ? { data: await res.blob(), error: null, status: res.status } : { data: null, error: err(res.status, await parse(res), res.statusText), status: res.status };
        },
        list: async (prefix = "", o: { limit?: number; offset?: number; search?: string } = {}) => wrap(await storageFetch(`/object/list/${b}`, { method: "POST", json: { prefix, ...o } }), (x) => x as any[]),
        remove: async (paths: string[]) => wrap(await storageFetch(`/object/${b}`, { method: "DELETE", json: { prefixes: paths } }), (x) => x as any[]),
        move: async (from: string, to: string) => wrap(await storageFetch("/object/move", { method: "POST", json: { bucketId: bucket, sourceKey: from, destinationKey: to } }), (x) => x),
        copy: async (from: string, to: string) => wrap(await storageFetch("/object/copy", { method: "POST", json: { bucketId: bucket, sourceKey: from, destinationKey: to } }), (x) => x),
        createSignedUrl: async (path: string, expiresIn: number) =>
          wrap(await storageFetch(`/object/sign/${b}/${enc(path)}`, { method: "POST", json: { expiresIn } }), (x) => ({ signedUrl: `${base}/storage/v1${x.signedURL}` })),
        getPublicUrl: (path: string) => ({ data: { publicUrl: `${base}/storage/v1/object/public/${b}/${enc(path)}` } }),
      };
    },
  };

  // ---- functions ----
  const functions = {
    async invoke<T = any>(name: string, o: { body?: unknown; headers?: Record<string, string>; method?: string } = {}): Promise<Result<T>> {
      const isJson = o.body !== undefined && o.body !== null && typeof o.body === "object" && !(o.body instanceof Blob) && !(o.body instanceof ArrayBuffer) && !ArrayBuffer.isView(o.body);
      const res = await doFetch(`${base}/functions/v1/${encodeURIComponent(name)}`, {
        method: o.method ?? "POST",
        headers: await headers({ ...(isJson ? { "content-type": "application/json" } : {}), ...o.headers }),
        body: o.body === undefined ? undefined : isJson ? JSON.stringify(o.body) : (o.body as BodyInit),
      });
      const body = res.headers.get("content-type")?.includes("json") ? await res.json().catch(() => null) : await res.text();
      return res.ok ? { data: body as T, error: null, status: res.status } : { data: null, error: err(res.status, body, "function error"), status: res.status };
    },
  };

  // ---- realtime ----
  type Handler = { event: string; schema?: string; table: string; filter?: string; cb: (p: any) => void; ref: string };
  const realtime = (() => {
    let ws: WebSocket | null = null;
    let open = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let n = 0;
    const channels = new Set<Channel>();
    const queue: string[] = [];

    const disconnect = () => {
      clearTimeout(retry);
      queue.length = 0;
      open = false;
      const previous = ws;
      ws = null;
      previous?.close();
    };

    const send = (m: object) => {
      const s = JSON.stringify(m);
      if (ws && open) ws.send(s);
      else queue.push(s);
    };
    const connect = () => {
      if (ws || !channels.size) return;
      const WS = opts.WebSocket ?? (globalThis as any).WebSocket;
      if (!WS) throw new Error("no WebSocket implementation: pass one in options");
      const u = new URL(base);
      u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
      u.pathname = "/realtime/v1/websocket";
      u.search = `apikey=${encodeURIComponent(key)}`;
      const sock: WebSocket = new WS(u.toString());
      ws = sock;
      sock.onopen = () => {
        if (sock !== ws) return;
        open = true;
        attempt = 0;
        if (session) sock.send(JSON.stringify({ type: "access_token", token: session.access_token }));
        for (const c of channels) c.resubscribe();
        for (const m of queue.splice(0)) sock.send(m);
      };
      sock.onmessage = (e: MessageEvent) => {
        if (sock !== ws) return;
        let m: any;
        try {
          m = JSON.parse(String(e.data));
        } catch {
          return;
        }
        for (const c of channels) c.deliver(m);
      };
      sock.onclose = () => {
        if (sock !== ws) return;
        open = false;
        ws = null;
        for (const c of channels) c.status("CLOSED");
        if (channels.size) retry = setTimeout(connect, Math.min(30_000, 500 * 2 ** attempt++));
      };
      sock.onerror = () => {};
    };

    class Channel {
      handlers: Handler[] = [];
      private cbStatus?: (s: string) => void;
      constructor(readonly name: string) {}
      on(_type: "postgres_changes", f: { event: string; schema?: string; table: string; filter?: string }, cb: (p: any) => void) {
        this.handlers.push({ ...f, cb, ref: `${this.name}:${++n}` });
        return this;
      }
      subscribe(cb?: (s: string) => void) {
        this.cbStatus = cb;
        channels.add(this);
        if (!ws) connect();
        else if (open) this.resubscribe();
        return this;
      }
      resubscribe() {
        for (const h of this.handlers) send({ type: "subscribe", ref: h.ref, table: h.table, event: h.event, filter: h.filter });
      }
      status(s: string) {
        this.cbStatus?.(s);
      }
      deliver(m: any) {
        const h = this.handlers.find((x) => x.ref === m.ref);
        if (!h) return;
        if (m.type === "subscribed") this.status("SUBSCRIBED");
        else if (m.type === "error") this.status("CHANNEL_ERROR");
        else if (m.type === "change") h.cb({ schema: m.schema, table: m.table, eventType: m.event, new: m.new ?? {}, old: m.old ?? {}, errors: null });
      }
      unsubscribe() {
        for (const h of this.handlers) send({ type: "unsubscribe", ref: h.ref });
        channels.delete(this);
        if (!channels.size) disconnect();
      }
    }
    return {
      channel: (name: string) => new Channel(name),
      setToken: (t: string | null) => {
        if (!t) {
          const previous = [...channels];
          channels.clear();
          disconnect();
          for (const c of previous) c.status("CLOSED");
        } else if (ws && open) ws.send(JSON.stringify({ type: "access_token", token: t }));
      },
      removeAll: () => [...channels].forEach((c) => c.unsubscribe()),
    };
  })();

  return {
    auth,
    from: <T = any>(table: string) => ({
      select: (cols?: string, o?: { count?: "exact" }) => new Query<T[]>(table).select(cols, o),
      insert: (v: object | object[], o?: { count?: "exact" }) => new Query<T[]>(table).insert(v, o),
      upsert: (v: object | object[], o?: { onConflict?: string; ignoreDuplicates?: boolean }) => new Query<T[]>(table).upsert(v, o),
      update: (v: object) => new Query<T[]>(table).update(v),
      delete: () => new Query<T[]>(table).delete(),
    }),
    rpc: async <T = any>(fn: string, args: object = {}, o: { get?: boolean } = {}): Promise<Result<T>> => {
      const q = o.get ? `?${new URLSearchParams(Object.entries(args).map(([k, v]) => [k, String(v)]))}` : "";
      const res = await doFetch(`${base}/rest/v1/rpc/${encodeURIComponent(fn)}${q}`, {
        method: o.get ? "GET" : "POST", headers: await headers(o.get ? {} : { "content-type": "application/json" }), body: o.get ? undefined : JSON.stringify(args),
      });
      const body = await parse(res);
      return res.ok ? { data: body as T, error: null, status: res.status } : { data: null, error: err(res.status, body, res.statusText), status: res.status };
    },
    storage,
    functions,
    channel: realtime.channel,
    removeAllChannels: realtime.removeAll,
    removeChannel: (c: { unsubscribe(): void }) => c.unsubscribe(),
  };
}

export type BaasClient = ReturnType<typeof createClient>;
