import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  IMPROVEMENT_SCHEDULES,
  improvementDedupeKey,
  improvementInstructions,
  parseImprovementProposal,
} from "../lib/ai/improvement.ts";

const valid = {
  type: "propose_improvement",
  title: "Add a 48-hour follow-up to unanswered quotes",
  area: "sales",
  problem: "Quotes go unanswered and nobody follows up systematically.",
  evidence: "Pipeline shows proposals sitting without follow-up dates.",
  expected_impact: "More replies from already-warm prospects.",
  effort: "small",
  next_step: "Draft the follow-up template for owner approval.",
};

test("parse accepts a structured proposal and builds a dedupe key", () => {
  const parsed = parseImprovementProposal(valid);
  assert.ok(parsed);
  assert.equal(parsed.area, "sales");
  assert.equal(parsed.dedupeKey, "sales:add-a-48-hour-follow-up-to-unanswered-quotes");
});

test("parse rejects thin or invalid proposals", () => {
  assert.equal(parseImprovementProposal({ ...valid, area: "code" }), null);
  assert.equal(parseImprovementProposal({ ...valid, effort: "huge" }), null);
  assert.equal(parseImprovementProposal({ ...valid, problem: "too short" }), null);
  assert.equal(parseImprovementProposal({ ...valid, evidence: "" }), null);
  assert.equal(parseImprovementProposal({ ...valid, type: "create_task" }), null);
});

test("dedupe key normalizes case and punctuation", () => {
  assert.equal(
    improvementDedupeKey("sales", "Add a 48-hour follow-up!"),
    improvementDedupeKey("sales", "add a 48 hour follow up"),
  );
});

test("schedules cover marketing, research, sales, operations weekly", () => {
  assert.deepEqual(IMPROVEMENT_SCHEDULES.map((s) => s.agent), ["Marketing", "Research", "Sales", "CEO"]);
  for (const schedule of IMPROVEMENT_SCHEDULES) {
    assert.equal(schedule.daysOfWeek.length, 1);
    assert.match(improvementInstructions(schedule.area), /NO live web access/);
    assert.match(improvementInstructions(schedule.area), /at most TWO/);
  }
});

test("schema and seed mirror permission and schedules", () => {
  const schema = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");
  const seed = readFileSync(new URL("../scripts/seed.mjs", import.meta.url), "utf8");
  assert.match(schema, /request_improvement_proposal/);
  assert.match(seed, /request_improvement_proposal/);
  for (const schedule of IMPROVEMENT_SCHEDULES) {
    assert.ok(schema.includes(schedule.title), `schema missing ${schedule.title}`);
    assert.ok(seed.includes(schedule.title), `seed missing ${schedule.title}`);
  }
});

test("worker mirrors the proposal type with dedupe", () => {
  const worker = readFileSync(new URL("../scripts/agent-worker.mjs", import.meta.url), "utf8");
  assert.match(worker, /propose_improvement/);
  assert.match(worker, /dedupe_key/);
  assert.match(worker, /request_improvement_proposal/);
});

test("research feed loader and cite instruction are wired", () => {
  const memory = readFileSync(new URL("../lib/ai/memory.ts", import.meta.url), "utf8");
  assert.match(memory, /research_briefs/);
  assert.match(memory, /source='research-feed' AND event_type='research_brief'/);
  assert.match(memory, /ORDER BY created_at DESC LIMIT 4/);
  assert.match(memory, /LEFT\(COALESCE\(payload->>'body',''\),3500\)/);
  for (const schedule of IMPROVEMENT_SCHEDULES) {
    assert.match(improvementInstructions(schedule.area), /Use research_briefs in context as your outside evidence, cite the brief date and source/);
  }
  const schema = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");
  const seed = readFileSync(new URL("../scripts/seed.mjs", import.meta.url), "utf8");
  assert.equal(schema.split("Use research_briefs in context").length - 1, 4);
  assert.equal(seed.split("Use research_briefs in context").length - 1, 4);
});
