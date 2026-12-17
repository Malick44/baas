import test from "node:test";
import assert from "node:assert/strict";
import { deployMain } from "./deploy-main.mjs";

const env = {
  GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: "example/baas", GITHUB_SHA: "a".repeat(40),
  GITHUB_API_URL: "https://api.example.invalid", GH_TOKEN: "placeholder",
  DEPLOY_WEBHOOK_URL: "https://deploy.example.invalid/hook",
};
const current = (sha = env.GITHUB_SHA) => Response.json({ object: { sha } });

test("rejects non-main pushes, PRs and invalid configuration before any request", async () => {
  for (const change of [
    { GITHUB_REF: "refs/heads/other" }, { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_SHA: "" }, { DEPLOY_WEBHOOK_URL: undefined },
    { DEPLOY_WEBHOOK_URL: "http://example.invalid" },
  ]) {
    let calls = 0;
    await assert.rejects(deployMain({ ...env, ...change }, () => { calls++; }));
    assert.equal(calls, 0);
  }
});

test("superseded revisions and failed branch checks never reach the receiver", async () => {
  for (const [response, stale] of [
    [current("b".repeat(40)), true], [Response.json({}), false], [new Response(null, { status: 403 }), false],
  ]) {
    let calls = 0;
    const result = deployMain(env, () => { calls++; return response; });
    if (stale) assert.match(await result, /Skipped/);
    else await assert.rejects(result);
    assert.equal(calls, 1);
  }
});

test("only the tested revision reaches the hook and GitHub authorization stays separate", async () => {
  const calls = [];
  const result = await deployMain(env, (url, opts) => {
    calls.push([String(url), opts]);
    return calls.length === 1 ? current() : new Response(null, { status: 202 });
  });
  assert.match(result, /accepted/);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], env.GITHUB_API_URL + "/repos/example/baas/git/ref/heads/main");
  assert.equal(calls[0][1].redirect, "error");
  const [url, opts] = calls[1];
  assert.equal(url, env.DEPLOY_WEBHOOK_URL);
  assert.equal(opts.method, "POST");
  assert.equal(opts.redirect, "error");
  assert.deepEqual(opts.headers, { "content-type": "application/json", "idempotency-key": env.GITHUB_SHA });
  assert.deepEqual(JSON.parse(opts.body), { repository: env.GITHUB_REPOSITORY, ref: env.GITHUB_REF, sha: env.GITHUB_SHA });
});

test("a redirect, rejected request or timeout fails without automatic retries", async () => {
  for (const status of [302, 503, 0]) {
    let calls = 0;
    await assert.rejects(deployMain(env, () => {
      if (++calls === 1) return current();
      if (!status) throw new Error("timeout");
      return new Response(null, { status });
    }));
    assert.equal(calls, 2);
  }
});
