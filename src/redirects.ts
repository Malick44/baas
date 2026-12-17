/** Web destinations use TLS except for loopback development. Native callbacks require an exact entry. */
function destination(raw: unknown, webOnly = false): URL | null {
  if (typeof raw !== "string" || !raw || raw.length > 2000 || /[\s\\#\u0000-\u001f\u007f]/.test(raw)) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\/[^/]/i.test(raw)) return null;
  try {
    const u = new URL(raw);
    if (!u.hostname || u.username || u.password) return null;
    if (u.protocol === "https:") return u;
    if (u.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) ? u : null;
    if (webOnly || /^(?:javascript|data|vbscript|file|blob|about|ftp|ws|wss|intent|content|chrome|resource):$/.test(u.protocol)) return null;
    return u;
  } catch { return null; }
}

export const validSite = (raw: unknown) => !!destination(raw, true) && !String(raw).includes("*");

export function validRedirect(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  if (!raw.includes("*")) return !!destination(raw);
  if (!raw.endsWith("/*") || raw.indexOf("*") !== raw.length - 1) return false;
  const base = destination(raw.slice(0, -1), true);
  return !!base && !base.search && base.href === raw.slice(0, -1);
}

export function redirectAllowed(settings: Record<string, unknown>, raw: unknown): raw is string {
  const target = destination(raw);
  if (!target || typeof raw !== "string") return false;
  if (validSite(settings.site_url) && target.origin === new URL(String(settings.site_url)).origin) return true;
  if (!Array.isArray(settings.redirect_urls)) return false;
  return settings.redirect_urls.some((entry) => {
    if (!validRedirect(entry)) return false;
    if (!entry.endsWith("/*")) return raw === entry;
    const base = new URL(entry.slice(0, -1));
    return target.origin === base.origin && target.pathname.startsWith(base.pathname) && !/%(?:25|2e|2f|5c)/i.test(target.pathname);
  });
}
