import { pathToFileURL } from "node:url";

export async function deployMain(env, request) {
  const { GITHUB_EVENT_NAME, GITHUB_REF: ref, GITHUB_REPOSITORY: repository, GITHUB_SHA: sha,
    GITHUB_API_URL, GH_TOKEN, DEPLOY_WEBHOOK_URL } = env;
  if (GITHUB_EVENT_NAME !== "push" || ref !== "refs/heads/main" ||
      !/^[a-f0-9]{40}$/.test(sha) || !repository || !GH_TOKEN) {
    throw new Error("Missing or invalid main push context");
  }
  if (!URL.canParse(DEPLOY_WEBHOOK_URL)) throw new Error("Configure DEPLOY_WEBHOOK_URL");
  const hook = new URL(DEPLOY_WEBHOOK_URL);
  if (hook.protocol !== "https:" || hook.username || hook.password || hook.hash) {
    throw new Error("Expected an HTTPS deployment webhook without userinfo or fragment");
  }

  // A rerun or an environment approval can happen well after the original tests.
  const current = await request(`${GITHUB_API_URL}/repos/${repository}/git/ref/heads/main`, {
    headers: { authorization: `Bearer ${GH_TOKEN}` },
    redirect: "error", signal: AbortSignal.timeout(15000),
  });
  if (!current.ok) throw new Error("Cannot verify main");
  const head = (await current.json()).object?.sha;
  if (!/^[a-f0-9]{40}$/.test(head)) throw new Error("Invalid branch response");
  if (head !== sha) return "Skipped superseded revision";

  const result = await request(hook, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(60000),
    headers: { "content-type": "application/json", "idempotency-key": sha },
    body: JSON.stringify({ repository, ref, sha }),
  });
  if (!result.ok) throw new Error("Deployment request rejected");
  return "Deployment request accepted for " + sha;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(await deployMain(process.env, fetch));
  } catch {
    // Fetch errors and response bodies may contain the private webhook URL.
    console.error("Deployment request failed. Check configuration, branch access and receiver status before retrying.");
    process.exitCode = 1;
  }
}
