import assert from "node:assert/strict";
import { scryptSync } from "node:crypto";
import { test } from "node:test";
import * as argon2 from "argon2";
import bcrypt from "bcrypt";
import { hashPassword, needsPasswordRehash, verifyPassword } from "./passwords.js";

test("Argon2id uses independent salts and preserves the entire password", async () => {
  const pw = "é".repeat(100);
  const encoded = await hashPassword(pw);
  assert.match(encoded, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  assert.notEqual(encoded, await hashPassword(pw));
  assert.ok(await argon2.verify(encoded, pw));
  assert.ok(await verifyPassword(pw, encoded));
  assert.equal(await verifyPassword(pw.slice(0, 99), encoded), false);
  assert.equal(needsPasswordRehash(encoded), false);
});

test("Supabase bcrypt variants verify UTF-8 up to 72 bytes without accepting a suffix", async () => {
  const pw = "é".repeat(36);
  const encoded = await bcrypt.hash(pw, 4);
  for (const variant of ["2a", "2b", "2y"]) {
    const stored = encoded.replace("2b", variant);
    assert.ok(needsPasswordRehash(stored));
    assert.ok(await verifyPassword(pw, stored));
    assert.equal(await verifyPassword(pw + "x", stored), false);
    assert.equal(await verifyPassword("wrong", stored), false);
  }
});

test("legacy BaaS scrypt verifies the full input", async () => {
  const pw = "a".repeat(90);
  const salt = Buffer.alloc(16, 3);
  const stored = ["scrypt", salt.toString("base64url"), scryptSync(pw, salt, 32).toString("base64url")].join("$");
  assert.ok(needsPasswordRehash(stored));
  assert.ok(await verifyPassword(pw, stored));
  assert.equal(await verifyPassword(pw.slice(0, 72), stored), false);
});

test("missing, malformed and unsupported profiles fail closed", async () => {
  const encoded = await hashPassword("fixture");
  for (const stored of [null, "", "scrypt$bad$bad", encoded.slice(0, -1), encoded.replace("19456", "65536"),
    "$2b$15$" + ".".repeat(53), "$2x$04$" + ".".repeat(53)]) {
    assert.equal(needsPasswordRehash(stored), false);
    assert.equal(await verifyPassword("fixture", stored), false);
  }
});
