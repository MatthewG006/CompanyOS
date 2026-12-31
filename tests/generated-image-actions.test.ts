import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  authorizedGeneratedImageRequest,
  captionScheduleInstructions,
  generatedImageDownloadName,
  generatedImageDraftTitle,
  hiddenGeneratedImageKeys,
  isAttachableContentStatus,
  mergeImageOptions,
  nextOpenCadenceSlot,
  parseGeneratedImageAction,
  retryGenerationSpec,
} from "../lib/generated-image-actions.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const RUN_ID = "123e4567-e89b-42d3-a456-426614174000";
const ITEM_ID = "123e4567-e89b-42d3-a456-426614174001";

test("action requests are validated and bounded", () => {
  assert.equal(parseGeneratedImageAction(null), null);
  assert.equal(parseGeneratedImageAction({ action: "delete", run_id: RUN_ID }), null);
  assert.equal(parseGeneratedImageAction({ action: "dismiss", run_id: "not-a-uuid" }), null);
  assert.equal(
    parseGeneratedImageAction({ action: "dismiss", run_id: RUN_ID, image_index: 9 }),
    null,
  );
  assert.equal(parseGeneratedImageAction({ action: "attach", run_id: RUN_ID }), null);
  assert.equal(
    parseGeneratedImageAction({ action: "attach", run_id: RUN_ID, content_item_id: "x" }),
    null,
  );

  const parsed = parseGeneratedImageAction({
    action: "create_draft",
    run_id: RUN_ID,
    image_index: 2,
    content_type: "article",
    title: "  Bakery catering  ",
    caption: "x".repeat(3000),
  });
  assert.equal(parsed?.action, "create_draft");
  assert.equal(parsed?.imageIndex, 2);
  // Articles publish through WordPress; gallery drafts are social types.
  assert.equal(parsed?.contentType, "post");
  assert.equal(parsed?.title, "Bakery catering");
  assert.equal(parsed?.caption.length, 2200);
});

test("dismiss is reversible, handled is final, retry does not hide the card", () => {
  const key = `${RUN_ID}:0`;
  const event = (event_type: string) => ({ event_type, payload: { image_key: key } });

  let hidden = hiddenGeneratedImageKeys([event("generated_image_dismissed")]);
  assert.deepEqual([...hidden.dismissed], [key]);
  assert.deepEqual([...hidden.handled], []);

  hidden = hiddenGeneratedImageKeys([
    event("generated_image_dismissed"),
    event("generated_image_restored"),
  ]);
  assert.deepEqual([...hidden.dismissed], []);

  hidden = hiddenGeneratedImageKeys([
    event("generated_image_dismissed"),
    event("generated_image_handled"),
    event("generated_image_restored"),
  ]);
  assert.deepEqual([...hidden.dismissed], []);
  assert.deepEqual([...hidden.handled], [key]);

  hidden = hiddenGeneratedImageKeys([event("generated_image_retry_queued")]);
  assert.deepEqual([...hidden.dismissed], []);
  assert.deepEqual([...hidden.handled], []);

  // Malformed payloads never hide a card.
  hidden = hiddenGeneratedImageKeys([
    { event_type: "generated_image_dismissed", payload: null },
    { event_type: "generated_image_dismissed", payload: { image_key: 42 } },
  ]);
  assert.deepEqual([...hidden.dismissed], []);
});

test("attach merges design-studio options deduped and capped at six", () => {
  assert.deepEqual(mergeImageOptions([], "https://example.com/a.png"), {
    options: ["https://example.com/a.png"],
    added: true,
    full: false,
  });
  assert.deepEqual(
    mergeImageOptions(["https://example.com/a.png"], "https://example.com/a.png"),
    { options: ["https://example.com/a.png"], added: false, full: false },
  );
  const six = Array.from({ length: 6 }, (_, index) => `https://example.com/${index}.png`);
  const merged = mergeImageOptions(six, "https://example.com/new.png");
  assert.equal(merged.full, true);
  assert.equal(merged.added, false);
  assert.deepEqual(merged.options, six);
  // Junk in stored JSON is dropped, never propagated.
  assert.deepEqual(mergeImageOptions([42, "", null], "https://example.com/a.png").options, [
    "https://example.com/a.png",
  ]);

  assert.equal(isAttachableContentStatus("draft"), true);
  assert.equal(isAttachableContentStatus("in_review"), true);
  assert.equal(isAttachableContentStatus("approved"), true);
  assert.equal(isAttachableContentStatus("scheduled"), false);
  assert.equal(isAttachableContentStatus("published"), false);
});

test("retry repeats only the already-approved spec from the run itself", () => {
  assert.deepEqual(
    retryGenerationSpec(
      {
        image_generation: {
          prompt: "Neighborhood café catering spread",
          count: 2,
          purpose: "social post",
          content_item_id: null,
        },
      },
      null,
    ),
    { prompt: "Neighborhood café catering spread", count: 2, purpose: "social post" },
  );
  // Attached generations are Planner's, not the gallery's to retry.
  assert.equal(
    retryGenerationSpec(
      { image_generation: { prompt: "x".repeat(10), content_item_id: ITEM_ID } },
      null,
    ),
    null,
  );
  assert.equal(retryGenerationSpec({}, { text: "failed" }), null);
  assert.equal(retryGenerationSpec({ image_generation: { prompt: "ab" } }, null), null);
  const clamped = retryGenerationSpec(
    { image_generation: { prompt: "x".repeat(10), count: 99, purpose: "billboard" } },
    null,
  );
  assert.equal(clamped?.count, 1);
  assert.equal(clamped?.purpose, "other");
});

test("owner-only gate mirrors the content route", () => {
  const headers = (values: Record<string, string>) => ({
    get: (name: string) => values[name.toLowerCase()] ?? null,
  });
  // Production owner session stamped by the proxy.
  assert.equal(
    authorizedGeneratedImageRequest(headers({ "x-companyos-owner-authenticated": "true" }), {
      NODE_ENV: "production",
      COMPANYOS_ADMIN_TOKEN: "secret",
    }),
    true,
  );
  // Production without session or token is refused, even with no token set.
  assert.equal(
    authorizedGeneratedImageRequest(headers({}), { NODE_ENV: "production" }),
    false,
  );
  assert.equal(
    authorizedGeneratedImageRequest(headers({ authorization: "Bearer wrong" }), {
      NODE_ENV: "production",
      COMPANYOS_ADMIN_TOKEN: "secret",
    }),
    false,
  );
  assert.equal(
    authorizedGeneratedImageRequest(headers({ "x-companyos-admin-token": "secret" }), {
      NODE_ENV: "production",
      COMPANYOS_ADMIN_TOKEN: "secret",
    }),
    true,
  );
  // Local dev without a token stays open, like the other owner routes.
  assert.equal(authorizedGeneratedImageRequest(headers({}), { NODE_ENV: "development" }), true);
});

test("draft titles and download names are derived safely", () => {
  assert.equal(
    generatedImageDraftTitle("Generate image: Bakery catering spread", "prompt"),
    "Bakery catering spread",
  );
  assert.equal(generatedImageDraftTitle(null, "  Café window light  "), "Café window light");
  assert.equal(generatedImageDraftTitle(null, ""), "Generated image post");
  assert.equal(
    generatedImageDownloadName("https://example.com/uploads/001-bakery.png"),
    "001-bakery.png",
  );
  assert.equal(generatedImageDownloadName("not a url"), "generated-image.png");
});

test("route writes through existing paths with no schema change or auto-posting", () => {
  const route = read("../app/api/generated-images/actions/route.ts");
  // Owner-only on both verbs.
  assert.match(route, /export async function GET\(request: Request\) \{\n  if \(!authorized\(request\)\)/);
  assert.match(route, /export async function POST\(request: Request\) \{\n  if \(!authorized\(request\)\)/);
  // Card re-derived server-side from the run; body never supplies the image.
  assert.match(route, /generatedImagesFromRun\(run\)/);
  assert.match(route, /FOR UPDATE OF r/);
  // Create draft: image in both image_url and image_options, draft status.
  assert.match(route, /image_url,image_options,status,created_by\)/);
  assert.match(route, /'draft','owner'/);
  assert.match(route, /JSON\.stringify\(\[imageUrl\]\)/);
  // Attach never replaces an approved visual and refuses locked posts.
  assert.match(route, /const nextImageUrl = item\.image_url \|\| imageUrl/);
  assert.match(route, /isAttachableContentStatus\(item\.status\)/);
  // Retry queues through the existing execution path, deduped while active,
  // with the owner's click as the approval (no new approval row).
  assert.match(route, /queueTaskExecution\(client/);
  assert.match(route, /owner_retry_image_generation/);
  assert.match(route, /retry_of_run_id/);
  assert.doesNotMatch(route, /INSERT INTO approvals/);
  // Nothing schedules or publishes from here: auto caption/schedule only
  // queues a Marketing task whose schedule_content_item proposal still
  // needs the owner's approval of the exact image, caption, and time.
  // The route only reads status='scheduled' to skip taken cadence slots;
  // it never writes a post into scheduled/published itself.
  assert.match(route, /status='scheduled' AND scheduled_at IS NOT NULL/);
  assert.doesNotMatch(route, /SET[^`]*status='(scheduled|published)'/);
  assert.doesNotMatch(route, /'(scheduled|published)','owner'/);
  assert.match(route, /owner_generated_image_caption_schedule/);
  assert.match(route, /nextOpenCadenceSlot/);
  assert.match(route, /generated_image_caption_schedule_queued/);
  // Dismiss/restore are ledger events only — no deletes anywhere.
  assert.doesNotMatch(route, /DELETE FROM/);
  assert.match(route, /generated_image_dismissed/);
  assert.match(route, /generated_image_restored/);
  assert.match(route, /generated_image_handled/);
});

test("gallery cards expose every approved action", () => {
  const component = read("../components/GeneratedImages.tsx");
  for (const label of [
    "Create Planner draft",
    "Attach to post",
    "Retry generation",
    "Dismiss",
    "Restore",
    "Undo dismiss",
    "Copy URL",
    "Download",
    "Show dismissed",
  ]) {
    assert.match(component, new RegExp(label));
  }
  assert.match(component, /\/api\/generated-images\/actions/);
  assert.match(component, /no extra approval card/);
  assert.match(component, /never replaced/);
  assert.match(component, /image file stays put/);
});

test("auto caption/schedule flag parses only as an explicit true", () => {
  const on = parseGeneratedImageAction({
    action: "create_draft",
    run_id: RUN_ID,
    auto_caption_schedule: true,
  });
  assert.equal(on?.autoCaptionSchedule, true);
  const off = parseGeneratedImageAction({ action: "create_draft", run_id: RUN_ID });
  assert.equal(off?.autoCaptionSchedule, false);
  const junk = parseGeneratedImageAction({
    action: "create_draft",
    run_id: RUN_ID,
    auto_caption_schedule: "yes",
  });
  assert.equal(junk?.autoCaptionSchedule, false);
});

test("next open cadence slot follows each brand's ET cadence and skips taken slots", () => {
  // Wed 2026-12-30 13:17 EST: Graphics next is tonight Wed 7:00 PM ET.
  const wedAfternoon = new Date("2026-12-30T18:17:00.000Z");
  assert.equal(
    nextOpenCadenceSlot("Sky Mountain Graphics", wedAfternoon, []),
    "2026-12-31T00:00:00.000Z",
  );
  // Tonight taken by a scheduled post -> Thu 12:30 PM ET.
  assert.equal(
    nextOpenCadenceSlot("Sky Mountain Graphics", wedAfternoon, [
      new Date("2026-12-31T00:00:00.000Z"),
    ]),
    "2026-12-31T17:30:00.000Z",
  );
  // Cloud from the same moment: Thu 7:30 PM ET.
  assert.equal(
    nextOpenCadenceSlot("Sky Mountain Cloud", wedAfternoon, []),
    "2027-01-01T00:30:00.000Z",
  );
  // A slot earlier today never counts: Wed 8 PM ET -> Graphics Thu 12:30 PM.
  assert.equal(
    nextOpenCadenceSlot("Sky Mountain Graphics", new Date("2026-12-31T01:00:00.000Z"), []),
    "2026-12-31T17:30:00.000Z",
  );
  // Summer EDT offset: Tue 2027-06-01 9 AM ET -> Graphics Tue 12:30 PM EDT.
  assert.equal(
    nextOpenCadenceSlot("Sky Mountain Graphics", new Date("2027-06-01T13:00:00.000Z"), []),
    "2027-06-01T16:30:00.000Z",
  );
  // No cadence, no automatic slot.
  assert.equal(nextOpenCadenceSlot("Plenty of Plants", wedAfternoon, []), null);
});

test("caption/schedule brief names the exact item, image, and slot, approval-gated", () => {
  const brief = captionScheduleInstructions({
    projectName: "Sky Mountain Graphics",
    contentItemId: ITEM_ID,
    title: "Bakery catering",
    imageUrl: "https://example.com/bakery.png",
    imagePrompt: "Bakery catering spread",
    ownerCaption: "",
    proposedScheduledAt: "2026-12-31T00:00:00.000Z",
  });
  assert.match(brief, new RegExp(ITEM_ID));
  assert.match(brief, /https:\/\/example\.com\/bakery\.png/);
  assert.match(brief, /2026-12-31T00:00:00\.000Z/);
  assert.match(brief, /exactly ONE schedule_content_item proposal/);
  assert.match(brief, /no invented stats, testimonials, clients, prices, or results/);
  assert.match(brief, /owner approves the exact image, caption, and time/);
});

test("create-draft form offers auto caption + schedule, on by default", () => {
  const component = read("../components/GeneratedImages.tsx");
  assert.match(component, /Auto caption \+ schedule proposal/);
  assert.match(component, /auto_caption_schedule: draftAutoSchedule\[image\.id\] \?\? true/);
  assert.match(component, /Nothing schedules or posts until you approve/);
});
