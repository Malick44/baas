// Never read legacy persistent credentials or import SQL history from another session.
export function clearLegacyState(local, tab) {
  local.removeItem("baas.token");
  for (const key of ["baas.sql.history", "baas.sql.prefill", "baas.ai.prefill"]) tab.removeItem(key);
}

export function newDrafts() {
  return { history: [], sql: "", ai: "" };
}

export function storagePath(ref, path) {
  const prefix = `/v1/projects/${ref}/storage/v1/`;
  const url = new URL(`/v1/projects/${ref}${path}`, "https://dashboard.invalid");
  if (!/^[a-z0-9]{20}$/.test(ref) || !url.pathname.startsWith(prefix) || url.search || url.hash)
    throw new Error("Invalid storage path");
  return url.pathname;
}

export function responseGuard(state, currentDrafts) {
  const session = state.token, scope = currentDrafts();
  return () => {
    if (session !== state.token || scope !== currentDrafts()) throw new Error("Project or session changed.");
  };
}
