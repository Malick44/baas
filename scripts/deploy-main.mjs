import { pathToFileURL } from "node:url";

// Coolify's existing GitHub App watches production. Never push an untested
// checkout or send a Coolify management credential to a workflow runner.
export async function deployMain(env, request) {
  const { GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_REPOSITORY, GITHUB_SHA: sha, GH_TOKEN } = env;
  if (GITHUB_EVENT_NAME !== "push" || GITHUB_REF !== "refs/heads/main" ||
      !/^[a-f0-9]{40}$/.test(sha) || !/^[\w.-]+\/[\w.-]+$/.test(GITHUB_REPOSITORY) || !GH_TOKEN) {
    throw new Error("Missing or invalid main push context");
  }

  async function branch(name, update = false) {
    const path = update ? "refs" : "ref";
    const result = await request(`https://api.github.com/repos/${GITHUB_REPOSITORY}/git/${path}/heads/${name}`, {
      method: update ? "PATCH" : "GET",
      headers: { authorization: `Bearer ${GH_TOKEN}`, "content-type": "application/json" },
      redirect: "error", signal: AbortSignal.timeout(15000),
      body: update ? JSON.stringify({ sha, force: false }) : undefined,
    });
    if (!result.ok) throw new Error(`GitHub ${name} ref request failed (HTTP ${result.status})`);
    const data = await result.json();
    if (data.ref !== "refs/heads/" + name || !/^[a-f0-9]{40}$/.test(data.object?.sha)) {
      throw new Error("Unexpected GitHub branch response");
    }
    return data.object.sha;
  }

  // The release branch must already exist. Divergence requires operator review.
  const production = await branch("production");
  if (await branch("main") !== sha) return "Skipped superseded revision";
  if (production === sha) return "Already promoted " + sha;
  if (await branch("production", true) !== sha) throw new Error("Unexpected promoted revision");
  return "Promoted to production for Coolify deployment: " + sha;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(await deployMain(process.env, fetch));
  } catch {
    console.error("Production promotion failed. Check main and production refs, permissions and branch rules.");
    process.exitCode = 1;
  }
}
