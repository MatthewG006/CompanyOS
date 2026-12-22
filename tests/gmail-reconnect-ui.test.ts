import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

// Regression guard: an errored Google connection (invalid_grant) must offer
// Reconnect Google, not only a Sync button that can never recover it.
const read = (path: string) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("errored Google connection shows Reconnect Google and disables Sync", async () => {
  const source = await read("components/IntegrationManager.tsx");
  assert.match(source, /googleNeedsReconnect/);
  assert.match(source, /item\.status === "error"/);
  assert.match(source, /invalid_grant/);
  assert.match(source, /Reconnect Google/);
  assert.match(source, /href="\/api\/integrations\/google\/start">Reconnect Google/);
  assert.match(source, /disabled=\{busy !== null \|\| needsReconnect\}/);
});

test("healthy Google connection keeps Connect/Sync behavior", async () => {
  const source = await read("components/IntegrationManager.tsx");
  assert.match(source, /item\.status === "chat_connected" \? <a[^>]*>Connect Google/);
  assert.match(source, /onClick=\{\(\) => sync\(item\.name\)\}/);
});
