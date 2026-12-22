import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Regression: owner session was SameSite=Strict, so the browser withheld it
// on the cross-site top-level redirect back from accounts.google.com after
// OAuth consent. The callback saved the token, then /communications bounced
// to /login, looking like Continue signed the owner out.
test("owner session cookie is SameSite=Lax so OAuth return keeps the session", () => {
  for (const file of ["app/api/auth/login/route.ts", "app/api/auth/logout/route.ts"]) {
    const source = readFileSync(file, "utf8");
    assert.match(source, /sameSite: "lax"/, file);
    assert.doesNotMatch(source, /sameSite: "strict"/, file);
  }
});
