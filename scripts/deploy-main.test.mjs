import test from "node:test";
import assert from "node:assert/strict";
import { deployMain } from "./deploy-main.mjs";

const env = {
  GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: "example/baas", GITHUB_SHA: "a".repeat(40), GH_TOKEN: "placeholder",
  COOLIFY_APP_UUID: "exampleapplicationid1234", COOLIFY_DEPLOY_TOKEN: "test-only",
};
const accepted = () => Response.json({ deployments: [
  { resource_uuid: env.COOLIFY_APP_UUID, deployment_uuid: "exampledeploymentid12345" },
] });
const ref = (name, sha = env.GITHUB_SHA) => Response.json({ ref: "refs/heads/" + name, object: { sha } });
const prior = () => ref("production", "b".repeat(40));

test("rejects invalid contexts before accessing GitHub", async () => {
  for (const change of [
    { GITHUB_REF: "refs/heads/other" }, { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_SHA: "" }, { GH_TOKEN: undefined }, { GITHUB_REPOSITORY: "" },
    { COOLIFY_DEPLOY_TOKEN: "" }, { COOLIFY_APP_UUID: "multiple,targets" },
  ]) {
    let calls = 0;
    await assert.rejects(deployMain({ ...env, ...change }, () => { calls++; }));
    assert.equal(calls, 0);
  }
});

test("stale reruns and already promoted builds cannot trigger a deployment", async () => {
  for (const [responses, message] of [
    [[prior(), ref("main", "c".repeat(40))], /Skipped/],
    [[ref("production"), ref("main")], /Already/],
  ]) {
    assert.match(await deployMain(env, (_, opts) => {
      assert.equal(opts.method, "GET");
      return responses.shift();
    }), message);
  }
});

test("only the current tested SHA is promoted, with force disabled", async () => {
  const calls = [];
  const responses = [prior(), ref("main"), ref("production"), accepted()];
  const result = await deployMain(env, (url, opts) => {
    calls.push([url, opts]);
    return responses.shift();
  });
  assert.match(result, /Coolify accepted/);
  const base = "https://api.github.com/repos/example/baas/git/";
  assert.deepEqual(calls.map(([url, opt]) => [url, opt.method]), [
    [base + "ref/heads/production", "GET"], [base + "ref/heads/main", "GET"],
    [base + "refs/heads/production", "PATCH"],
    ["https://app.coolify.io/api/v1/deploy", "POST"],
  ]);
  assert.ok(calls.every(([, opts]) => opts.redirect === "error"));
  assert.deepEqual(JSON.parse(calls[2][1].body), { sha: env.GITHUB_SHA, force: false });
  assert.ok(calls.slice(0, 3).every(([, opts]) => opts.headers.authorization === "Bearer " + env.GH_TOKEN));
  assert.equal(calls[3][1].headers.authorization, "Bearer " + env.COOLIFY_DEPLOY_TOKEN);
  assert.deepEqual(JSON.parse(calls[3][1].body), { uuid: env.COOLIFY_APP_UUID });
});

test("webhook failures and wrong targets fail the job without automatic retries", async () => {
  for (const result of [new Response(null, { status: 403 }), Response.json({ deployments: [] }),
    Response.json({ deployments: [{ resource_uuid: "other", deployment_uuid: "exampledeploymentid12345" }] })]) {
    const responses = [prior(), ref("main"), ref("production"), result];
    let calls = 0;
    await assert.rejects(deployMain(env, () => { calls++; return responses.shift(); }), /Coolify/);
    assert.equal(calls, 4);
  }
});

test("manual rerun after promotion retries only the current revision's webhook", async () => {
  const responses = [ref("production"), ref("main"), accepted()];
  const result = await deployMain({ ...env, GITHUB_RUN_ATTEMPT: "2" }, (_, opts) => {
    assert.notEqual(opts.method, "PATCH");
    return responses.shift();
  });
  assert.match(result, /Coolify accepted/);
});

test("missing branches, malformed responses, divergence and ambiguous updates fail closed", async () => {
  for (const responses of [
    [new Response(null, { status: 404 })], [prior(), Response.json({})],
    [prior(), ref("main"), new Response(null, { status: 422 })],
    [prior(), ref("main"), prior()], [prior(), ref("main"), ref("main")],
    [prior(), ref("main"), null],
  ]) {
    const count = responses.length;
    let calls = 0;
    await assert.rejects(deployMain(env, () => {
      calls++;
      const response = responses.shift();
      if (!response) throw new Error("timeout");
      return response;
    }));
    assert.equal(calls, count);
  }
});
