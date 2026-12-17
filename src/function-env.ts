import type pg from "pg";
import type { Vault } from "./vault.js";

type Variables = Record<string, string>;

export function validEnv(input: unknown, allowRemoval = false): boolean {
  return !!input && typeof input === "object" && !Array.isArray(input) &&
    Object.entries(input).every(([name, value]) =>
      /^[A-Z_][A-Z0-9_]{0,63}$/.test(name) &&
      ((allowRemoval && value === null) || (typeof value === "string" && value.length <= 4096)));
}

// Bind each value to both its project and its name. JSON encoding preserves empty strings.
export function sealEnv(vault: Vault, ref: string, values: Variables): Variables {
  return Object.fromEntries(Object.entries(values).map(([name, value]) =>
    [name, vault.seal(JSON.stringify(value), `${ref}:function-env:${name}`)]));
}

export function openEnv(vault: Vault, ref: string, encrypted: Variables): Variables {
  return Object.fromEntries(Object.entries(encrypted).map(([name, value]) =>
    [name, JSON.parse(vault.open(value, `${ref}:function-env:${name}`)) as string]));
}

/** Called only by migration 017, with the migration lock and transaction already held. */
export async function migrateFunctionEnv(c: pg.PoolClient, vault?: Vault): Promise<void> {
  // Purged projects have no runtime left to consume these values.
  await c.query(`UPDATE project_settings s SET settings = s.settings - 'function_env'
    FROM projects p WHERE p.ref = s.ref AND p.status = 'purged' AND s.settings ? 'function_env'`);
  for (;;) {
    const { rows } = await c.query<{ ref: string; env: Variables; jwt_secret_enc: string | null }>(
      `SELECT s.ref, s.settings->'function_env' AS env, k.jwt_secret_enc
       FROM project_settings s LEFT JOIN project_secrets k USING (ref)
       WHERE s.settings ? 'function_env' ORDER BY s.ref LIMIT 32 FOR UPDATE OF s`);
    if (!rows.length) break;
    for (const { ref, env, jwt_secret_enc } of rows) {
      if (!vault || !jwt_secret_enc || !validEnv(env)) throw new Error(`cannot migrate function environment for project ${ref}`);
      // Authenticate existing ciphertext first so an incorrect master key aborts the migration.
      vault.open(jwt_secret_enc, ref);
      await c.query(`UPDATE project_settings SET settings = settings - 'function_env',
        function_env_enc = $2::jsonb WHERE ref = $1`, [ref, JSON.stringify(sealEnv(vault, ref, env))]);
    }
  }
  await c.query("ALTER TABLE project_settings VALIDATE CONSTRAINT no_plaintext_function_env");
}
