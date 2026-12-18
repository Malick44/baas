import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import type { PoolManager } from './pools.js';
import { stageSnapshot, validateSnapshot } from "./snapshot.js";
import { makePlatform } from "./platform-testkit.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const id = "00000000-0000-4000-8000-000000000001";
function fixture(target: string) {
  const payload = JSON.stringify([{id, metadata:{size:5}}]);
  return {version:1, target, items:[{collection:"storage.objects",payload,n:1,checksum:hash(payload)}],
    files:[{id,data:Buffer.from("hello").toString("base64"),checksum:hash("hello")}]};
}

test("private snapshots enforce target, file coverage, counts and checksums", () => {
  const good = fixture("a");
  assert.deepEqual(validateSnapshot("a", good).totals, {collections:1, records:1, files:1, bytes:5});
  for (const change of [{target:"b"}, {files:[]}, {items:[]}, {items:good.items.concat(good.items)},
    {files:[{...good.files[0],data:"ZXJyb3I="}]}, {items:[{...good.items[0],n:2}]},
    {items:[{...good.items[0],checksum:"wrong"}]}, {items:[{...good.items[0],collection:"auth.sessions"}]}]) {
    assert.throws(()=>validateSnapshot("a",{...good,...change}),{status:400});
  }
});

const url = process.env.BAAS_TEST_PG_URL;
test("admin-only staging stays private, rejects invalid input and refuses replacement", {skip: !url}, async () => {
  const t = await makePlatform(url!);
  try {
    const owner = await t.org();
    const {ref} = await t.project(owner);
    const path = "/v1/projects/"+ref+"/snapshot";
    const send = (token:string, body:unknown=fixture(ref)) => t.api("POST", path, {token, body});
    assert.equal((await t.api("POST",path,{body:fixture(ref)})).status,401);
    assert.equal((await send(await t.token(owner,"developer"))).status,403);
    assert.ok([403,404].includes((await send(await t.org())).status));
    assert.equal((await send(owner,fixture("elsewhere"))).status,400);
    const bad = fixture(ref);
    bad.files[0]!.checksum = hash("other");
    assert.equal((await send(owner,bad)).status,400);
    // Fail at the end of a real transaction. The next import must still see a clean project.
    const pm = t.platform.pm;
    const failing: Pick<PoolManager, "withRole"> = {
      withRole: (id, context, run) => pm.withRole(id, context, async (client, project) => {
        await run(client, project);
        throw new Error("synthetic failure");
      }),
    };
    await assert.rejects(stageSnapshot(failing, await pm.active(ref), fixture(ref)), /synthetic failure/);
    const result = await send(await t.token(owner,"admin"));
    assert.equal(result.status,200,result.text);
    assert.deepEqual(result.json,{collections:1,records:1,files:1,bytes:5});
    const access = await t.sql(owner,ref,"select has_schema_privilege('anon','import_stage','usage'),has_schema_privilege('authenticated','import_stage','usage'),(select count(*)::int from auth.users),(select count(*)::int from storage.objects)");
    assert.deepEqual(access.json.results[0].rows,[[false,false,0,0]]);
    assert.equal((await send(owner)).status,409);
  } finally { await t.close(); }
});
