import { pathToFileURL } from "node:url";

// Coolify builds production. Its automatic push trigger must be off.
export async function deployMain(env, request) {
  const { GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_REPOSITORY, GITHUB_SHA: sha, GH_TOKEN } = env;
  if (GITHUB_EVENT_NAME !== "push" || GITHUB_REF !== "refs/heads/main" ||
      !/^[a-f0-9]{40}$/.test(sha) || !/^[\w.-]+\/[\w.-]+$/.test(GITHUB_REPOSITORY) || !GH_TOKEN) {
    throw new Error("Missing or invalid main push context");
  }

  const { COOLIFY_APP_UUID: uuid, COOLIFY_DEPLOY_TOKEN: token } = env;
  if (!token || !/^[a-zA-Z0-9]{20,40}$/.test(uuid)) throw new Error("Missing Coolify configuration");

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
  if (production === sha) {
    if (!(Number(env.GITHUB_RUN_ATTEMPT) > 1)) return "Already promoted " + sha;
  } else if (await branch("production", true) !== sha) {
    throw new Error("Unexpected promoted revision");
  }

  const response = await request("https://app.coolify.io/api/v1/deploy", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30000),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ uuid }),
  });
  if (!response.ok) throw new Error(`Coolify rejected the deployment (HTTP ${response.status})`);
  const { deployments } = await response.json();
  if (!Array.isArray(deployments) || deployments.length !== 1 ||
      deployments[0]?.resource_uuid !== uuid || !/^[a-zA-Z0-9]{20,40}$/.test(deployments[0]?.deployment_uuid)) {
    throw new Error("Coolify did not confirm the requested deployment");
  }
  return "Coolify accepted deployment " + deployments[0].deployment_uuid + " for " + sha;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(await deployMain(process.env, fetch));
  } catch {
    console.error("Deployment request failed. Check branch permissions, environment configuration and Coolify history before retrying.");
    process.exitCode = 1;
  }
}
