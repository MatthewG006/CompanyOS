import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { formatCompanyEmail } from "../lib/email-signature.ts";

test("signature lines", () => {
  assert.equal(
    formatCompanyEmail("Hello? Matthew Sky Mountain Graphics The peak of creativity (786) 353-5194", "444 E Mowry Dr, Homestead, FL 33030"),
    "Hello?\n\nMatthew\nSky Mountain Graphics\nThe peak of creativity\n(786) 353-5194\n444 E Mowry Dr, Homestead, FL 33030\nTo stop receiving these emails, reply with “unsubscribe”.",
  );
});

test("the DB worker mirrors the signature formatting (command-bar runs never reach the app recorder)", () => {
  const worker = readFileSync(new URL("../scripts/agent-worker.mjs", import.meta.url), "utf8");
  assert.match(worker, /function formatCompanyEmail\(body, postalAddress\)/);
  assert.match(worker, /const finalBody = formatCompanyEmail\(body, postalAddress\);/);
  assert.ok(worker.includes("Matthew\\nSky Mountain Graphics\\nThe peak of creativity\\n(786) 353-5194\\n${postalAddress}"));
});
