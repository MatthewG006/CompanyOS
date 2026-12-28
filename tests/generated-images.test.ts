import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  generatedImagesFromRun,
  generatedImagesFromRuns,
  safeGeneratedImageUrl,
  type GeneratedImageRunRow,
} from "../lib/generated-images.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

function run(overrides: Partial<GeneratedImageRunRow>): GeneratedImageRunRow {
  return {
    id: "run-1",
    status: "completed",
    error: null,
    input: {
      source: "owner_approved_image_generation",
      image_generation: {
        prompt: "Bakery catering spread on a wooden table",
        count: 1,
        purpose: "social post",
        content_item_id: null,
      },
    },
    result: {
      text: "Generated 1 image variation(s): https://example.com/bakery.png",
      image_urls: ["https://example.com/bakery.png"],
      image_generation: {
        prompt: "Bakery catering spread on a wooden table",
        count: 1,
        purpose: "social post",
        contentItemId: null,
      },
    },
    created_at: "2026-12-28T17:33:00.000Z",
    completed_at: "2026-12-28T17:34:58.000Z",
    project_name: "Sky Mountain Graphics",
    agent_name: "Marketing",
    task_title: "Generate image: Bakery catering spread on a wooden table",
    ...overrides,
  };
}

test("unattached completed generation becomes a preview entry", () => {
  const entries = generatedImagesFromRun(run({}));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].image_url, "https://example.com/bakery.png");
  assert.equal(entries[0].prompt, "Bakery catering spread on a wooden table");
  assert.equal(entries[0].purpose, "social post");
  assert.equal(entries[0].project_name, "Sky Mountain Graphics");
  assert.equal(entries[0].error, null);
});

test("attached generations stay in Planner and produce no gallery entries", () => {
  const itemId = "123e4567-e89b-42d3-a456-426614174000";
  assert.deepEqual(
    generatedImagesFromRun(
      run({
        input: { image_generation: { prompt: "x".repeat(10), content_item_id: itemId } },
      }),
    ),
    [],
  );
  assert.deepEqual(
    generatedImagesFromRun(
      run({
        input: {},
        result: {
          image_urls: ["https://example.com/attached.png"],
          image_generation: { prompt: "x".repeat(10), contentItemId: itemId },
        },
      }),
    ),
    [],
  );
});

test("failed and queued generations surface without an image", () => {
  const failed = generatedImagesFromRun(
    run({ status: "failed", result: null, error: "Image generation CLI timed out after 240s." }),
  );
  assert.equal(failed.length, 1);
  assert.equal(failed[0].image_url, null);
  assert.match(failed[0].error ?? "", /timed out/);

  const queued = generatedImagesFromRun(run({ status: "queued", result: null, completed_at: null }));
  assert.equal(queued.length, 1);
  assert.equal(queued[0].image_url, null);
  assert.equal(queued[0].error, null);
});

test("only safe http(s) image URLs render, deduped and capped", () => {
  assert.equal(safeGeneratedImageUrl("https://example.com/a.png"), "https://example.com/a.png");
  assert.equal(safeGeneratedImageUrl("javascript:alert(1)"), null);
  assert.equal(safeGeneratedImageUrl("data:image/png;base64,AAAA"), null);
  assert.equal(safeGeneratedImageUrl("https://user:pass@example.com/a.png"), null);
  assert.equal(safeGeneratedImageUrl("https://example.com/a b.png"), null);
  assert.equal(safeGeneratedImageUrl(42), null);

  const entries = generatedImagesFromRun(
    run({
      result: {
        image_urls: [
          "https://example.com/1.png",
          "https://example.com/1.png",
          "javascript:alert(1)",
          "https://example.com/2.png",
          "https://example.com/3.png",
          "https://example.com/4.png",
          "https://example.com/5.png",
        ],
        image_generation: { prompt: "p".repeat(10), contentItemId: null },
      },
    }),
  );
  assert.deepEqual(
    entries.map((entry) => entry.image_url),
    [
      "https://example.com/1.png",
      "https://example.com/2.png",
      "https://example.com/3.png",
      "https://example.com/4.png",
    ],
  );
});

test("runs without an image_generation spec are ignored and the gallery is capped", () => {
  assert.deepEqual(generatedImagesFromRun(run({ input: {}, result: { text: "done" } })), []);
  const many = Array.from({ length: 30 }, (_, index) => run({ id: `run-${index}` }));
  assert.equal(generatedImagesFromRuns(many).length, 24);
});

test("overview shows the generated-images gallery under owner approvals", () => {
  const overview = read("../components/LiveOverview.tsx");
  assert.match(overview, /<GeneratedImages images=\{data\.generated_images\} \/>/);
  assert.ok(
    overview.indexOf("<AttentionBlock") < overview.indexOf("<GeneratedImages"),
    "gallery follows the owner approvals panel",
  );

  const component = read("../components/GeneratedImages.tsx");
  assert.match(component, /Generated images/);
  assert.match(component, /Not attached/);
  assert.match(component, /Not scheduled/);
  assert.match(component, /target="_blank" rel="noreferrer"/);
  assert.match(component, /Generation failed/);
});

test("dashboard data loads recent unattached generation runs without a schema change", () => {
  const data = read("../lib/data.ts");
  assert.match(data, /sliceGeneratedImages/);
  assert.match(data, /r\.input \? 'image_generation' OR r\.result \? 'image_generation'/);
  assert.match(data, /generated_images: generatedImages|generated_images,/);
  const types = read("../lib/types.ts");
  assert.match(types, /generated_images: GeneratedImage\[\]/);
});
