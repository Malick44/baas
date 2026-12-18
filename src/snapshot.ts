import { createHash } from "node:crypto";
import { HttpError, type Resolved } from "./control.js";
import type { PoolManager } from "./pools.js";

type Collection = { collection: string; payload: string; checksum: string; n: number };
type FileRecord = { id: string; checksum: string; data: string };
type Snapshot = { version: 1; target: string; items: Collection[]; files: FileRecord[] };
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new HttpError(400, "Invalid snapshot, project reference or checksum");
}

export function validateSnapshot(ref: string, input: unknown) {
  const bundle = input as Snapshot;
  requireValid(bundle?.version === 1 && bundle.target === ref);
  const { items, files } = bundle;
  requireValid(Array.isArray(items) && items.length > 0 && items.length <= 256 && Array.isArray(files) && files.length <= 500);
  const seen = new Set<string>();
  const objects = new Map<string, number>();
  let records = 0, bytes = 0;
  for (const item of items) {
    requireValid(typeof item?.collection === "string" && /^(public\.[a-z_][a-z0-9_]{0,62}|auth\.(users|identities)|storage\.(objects|buckets))$/.test(item.collection));
    requireValid(!seen.has(item.collection) && typeof item.payload === "string" && sha(item.payload) === item.checksum);
    seen.add(item.collection);
    let rows;
    try { rows = JSON.parse(item.payload); } catch { throw new HttpError(400, "Invalid snapshot rows"); }
    requireValid(Array.isArray(rows) && rows.length === item.n && rows.every(r => r && typeof r === "object" && !Array.isArray(r)));
    records += rows.length;
    if (item.collection === "storage.objects") for (const row of rows) {
      requireValid(typeof row.id === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(row.id) && !objects.has(row.id));
      requireValid(Number.isSafeInteger(row.metadata?.size) && row.metadata.size >= 0);
      objects.set(row.id, row.metadata.size);
    }
  }
  for (const file of files) {
    requireValid(typeof file?.data === "string" && objects.has(file.id));
    const buffer = Buffer.from(file.data, "base64");
    requireValid(buffer.length === objects.get(file.id) && sha(buffer) === file.checksum && buffer.toString("base64") === file.data);
    objects.delete(file.id);
    bytes += buffer.length;
  }
  requireValid(objects.size === 0);
  return { items, files, totals: { collections: items.length, records, files: files.length, bytes } };
}

// Stage only. Never execute imported SQL or install policies, credentials or live objects.
export async function stageSnapshot(pm: Pick<PoolManager, "withRole">, target: Resolved, input: unknown) {
  const { items, files, totals } = validateSnapshot(target.ref, input);
  return pm.withRole(target.ref, { role: "service_role", claims: {role:"service_role"}, timeoutMs: 60000 }, async (c, current) => {
    if (current.orgId !== target.orgId || current.clusterId !== target.clusterId || current.ref !== target.ref)
      throw new HttpError(409, "Project placement changed");
    const empty = await c.query("SELECT NOT EXISTS (SELECT FROM auth.users) AND NOT EXISTS (SELECT FROM storage.buckets) AND NOT EXISTS (SELECT FROM pg_tables WHERE schemaname='public') AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname='import_stage') AS ok");
    if (!empty.rows[0].ok) throw new HttpError(409, "Staging requires an empty project with no previous import");
    await c.query("CREATE SCHEMA import_stage; REVOKE ALL ON SCHEMA import_stage FROM PUBLIC, anon, authenticated");
    await c.query("CREATE TABLE import_stage.snapshots (collection text PRIMARY KEY, payload text NOT NULL, n integer NOT NULL, checksum text NOT NULL, CHECK (json_array_length(payload::json)=n AND encode(sha256(convert_to(payload,'UTF8')),'hex')=checksum))");
    await c.query("CREATE TABLE import_stage.files (id uuid PRIMARY KEY, content bytea NOT NULL, checksum text NOT NULL, CHECK (encode(sha256(content),'hex')=checksum))");
    await c.query("REVOKE ALL ON ALL TABLES IN SCHEMA import_stage FROM PUBLIC, anon, authenticated");
    const access = await c.query("SELECT has_schema_privilege('anon','import_stage','usage') OR has_schema_privilege('authenticated','import_stage','usage') AS exposed");
    if (access.rows[0].exposed) throw new HttpError(409, "Staging schema is not private");
    for (const item of items)
      await c.query("INSERT INTO import_stage.snapshots VALUES ($1,$2,$3,$4)", [item.collection, item.payload, item.n, item.checksum]);
    for (const file of files)
      await c.query("INSERT INTO import_stage.files VALUES ($1,$2,$3)", [file.id, Buffer.from(file.data, "base64"), file.checksum]);
    const verified = await c.query("SELECT collection,encode(sha256(convert_to(payload,'UTF8')),'hex') AS digest FROM import_stage.snapshots UNION ALL SELECT id::text,encode(sha256(content),'hex') FROM import_stage.files");
    const hashes = new Map(verified.rows.map(r => [r.collection,r.digest]));
    if (hashes.size !== items.length + files.length || items.some(i => hashes.get(i.collection)!==i.checksum) || files.some(f => hashes.get(f.id)!==f.checksum))
      throw new HttpError(409, "Staged data verification failed");
    return totals;
  });
}
