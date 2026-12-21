import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { formatCompanyEmail, normalizeEmailSignature } from "../lib/email-signature.ts";

const ADDRESS = "444 E Mowry Dr, Homestead, FL 33030";
const CANONICAL =
  "Hello?\n\nMatthew\nSky Mountain Graphics\nThe peak of creativity\n(786) 353-5194\n\n444 E Mowry Dr, Homestead, FL 33030\nTo stop receiving these emails, reply with “unsubscribe”.";

test("signature lines", () => {
  assert.equal(
    formatCompanyEmail("Hello? Matthew Sky Mountain Graphics The peak of creativity (786) 353-5194", ADDRESS),
    CANONICAL,
  );
});

test("comma/quote sign-off variants are stripped, not duplicated", () => {
  assert.equal(
    formatCompanyEmail('Hello? Matthew, Sky Mountain Graphics, "The peak of creativity", (786) 353-5194', ADDRESS),
    CANONICAL,
  );
});

test("formatting is idempotent on an already-canonical body", () => {
  assert.equal(formatCompanyEmail(CANONICAL, ADDRESS), CANONICAL);
});

test("normalize fixes a stored inline signature in place (screenshot case)", () => {
  const stored =
    "Would a quick conversation be useful?  Matthew Sky Mountain Graphics The peak of creativity (786) 353-5194\n\n444 E Mowry Dr, Homestead, FL 33030\nTo stop receiving these emails, reply with “unsubscribe”.";
  const fixed =
    "Would a quick conversation be useful?\n\nMatthew\nSky Mountain Graphics\nThe peak of creativity\n(786) 353-5194\n\n444 E Mowry Dr, Homestead, FL 33030\nTo stop receiving these emails, reply with “unsubscribe”.";
  assert.equal(normalizeEmailSignature(stored), fixed);
  assert.equal(normalizeEmailSignature(fixed), fixed);
});

test("dispatch and approval preview normalize stored bodies", () => {
  const dispatch = readFileSync(new URL("../lib/workflows/outbound-email.ts", import.meta.url), "utf8");
  assert.match(dispatch, /normalizeEmailSignature\(message\.body\)/);
  const preview = readFileSync(new URL("../components/ApprovalList.tsx", import.meta.url), "utf8");
  assert.match(preview, /normalizeEmailSignature\(String\(item\.payload\.body/);
});

test("the DB worker mirrors the signature formatting (command-bar runs never reach the app recorder)", () => {
  const worker = readFileSync(new URL("../scripts/agent-worker.mjs", import.meta.url), "utf8");
  assert.match(worker, /function formatCompanyEmail\(body, postalAddress\)/);
  assert.match(worker, /const finalBody = formatCompanyEmail\(body, postalAddress\);/);
  assert.ok(worker.includes("Matthew\\nSky Mountain Graphics\\nThe peak of creativity\\n(786) 353-5194\\n\\n${postalAddress}"));
});
