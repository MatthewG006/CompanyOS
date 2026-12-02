import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the prospects slice derives the list from Sales run results", () => {
  const data = read("../lib/data.ts");
  assert.match(data, /async function sliceSalesProspects/);
  assert.match(data, /work_completed/);
  // Only structured entries carrying a qualification verdict become prospects.
  assert.match(data, /qualification\.verdict|qualification as Record<string, unknown>/);
  assert.match(data, /export async function getSalesProspectsData/);
  const types = read("../lib/types.ts");
  assert.match(types, /export type SalesProspectRow/);
});

test("qualified prospect status resolves from leads, approvals, sent mail, and kept drafts", () => {
  const data = read("../lib/data.ts");
  assert.match(data, /email draft awaiting approval/);
  assert.match(data, /lead awaiting approval/);
  assert.match(data, /text_draft_kept/);
  assert.match(data, /text draft saved/);
});

test("the Sales page renders a Prospects section fed by its own route", () => {
  const page = read("../app/sales/page.tsx");
  assert.match(page, /SalesProspects/);
  const component = read("../app/sales/SalesProspects.tsx");
  assert.match(component, /\/api\/sales\/prospects/);
  assert.match(component, /First-contact angle/);
  const route = read("../app/api/sales/prospects/route.ts");
  assert.match(route, /getSalesProspectsData/);
  assert.match(route, /function authorized/);
});
