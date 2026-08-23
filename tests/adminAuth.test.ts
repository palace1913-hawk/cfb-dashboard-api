import test from "node:test";
import assert from "node:assert/strict";
import {
  hashKey, isHashed, parseStored, constantTimeEquals, matchesStored, randomSaltHex,
} from "../src/lib/adminAuth";

test("hashKey", async (t) => {
  await t.test("produces the sha256:salt:hash form", async () => {
    const stored = await hashKey("hunter2");
    const parts = stored.split(":");
    assert.equal(parts.length, 3);
    assert.equal(parts[0], "sha256");
    assert.equal(parts[1].length, 32);   // 16 random bytes, hex
    assert.equal(parts[2].length, 64);   // sha-256, hex
  });

  await t.test("never contains the key it hashed", async () => {
    const stored = await hashKey("Crimson");
    assert.ok(!stored.includes("Crimson"));
  });

  await t.test("the same key hashes differently every time", async () => {
    // Without a per-key salt, two managers choosing the same key would have
    // identical rows, and a stolen database would show that at a glance.
    const a = await hashKey("samekey");
    const b = await hashKey("samekey");
    assert.notEqual(a, b);
    assert.ok(await matchesStored("samekey", a));
    assert.ok(await matchesStored("samekey", b));
  });

  await t.test("a supplied salt is used verbatim, so hashing is reproducible", async () => {
    assert.equal(await hashKey("k", "abc"), await hashKey("k", "abc"));
    assert.notEqual(await hashKey("k", "abc"), await hashKey("k", "abd"));
  });
});

test("randomSaltHex is not a constant", () => {
  const seen = new Set(Array.from({ length: 20 }, () => randomSaltHex()));
  assert.equal(seen.size, 20);
});

test("isHashed / parseStored", async (t) => {
  await t.test("recognises the hashed form", async () => {
    assert.equal(isHashed(await hashKey("x")), true);
  });
  await t.test("treats a legacy plaintext value as not hashed", () => {
    assert.equal(isHashed("Crimson"), false);
    assert.equal(isHashed("sha256:onlytwo"), false);
    assert.equal(isHashed(""), false);
    assert.equal(parseStored("Crimson"), null);
  });
});

test("constantTimeEquals", async (t) => {
  await t.test("is true only for identical strings", async () => {
    assert.equal(await constantTimeEquals("abc", "abc"), true);
    assert.equal(await constantTimeEquals("abc", "abd"), false);
    assert.equal(await constantTimeEquals("abc", "ab"), false);
    assert.equal(await constantTimeEquals("", ""), true);
    assert.equal(await constantTimeEquals("a", ""), false);
  });

  await t.test("a difference in the last byte is caught, not just the first", async () => {
    // The bug this rules out: accumulating with `&&` or returning early would
    // make a near-miss compare equal, or leak where the mismatch was.
    const base = "0123456789abcdef";
    assert.equal(await constantTimeEquals(base, base.slice(0, 15) + "g"), false);
    assert.equal(await constantTimeEquals(base, "z" + base.slice(1)), false);
  });
});

test("matchesStored", async (t) => {
  await t.test("verifies against a hashed value", async () => {
    const stored = await hashKey("correct-horse");
    assert.equal(await matchesStored("correct-horse", stored), true);
    assert.equal(await matchesStored("Correct-horse", stored), false);
    assert.equal(await matchesStored("", stored), false);
  });

  await t.test("still accepts a legacy plaintext value", async () => {
    // Existing databases hold the key in the clear. Rejecting them would lock
    // the organizer out of their own league on deploy.
    assert.equal(await matchesStored("Crimson", "Crimson"), true);
    assert.equal(await matchesStored("crimson", "Crimson"), false);
  });

  await t.test("the stored hash is not itself a usable key", async () => {
    // Someone who reads the database must not be able to paste what they find
    // straight into the admin_key field.
    const stored = await hashKey("secret");
    assert.equal(await matchesStored(stored, stored), false);
  });
});
