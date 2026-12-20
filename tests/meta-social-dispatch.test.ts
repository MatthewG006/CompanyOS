import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("meta config requires the shared token plus a Page and IG id per business", () => {
  const meta = read("../lib/integrations/meta.ts");
  assert.match(meta, /env\.META_PAGE_ACCESS_TOKEN\?\.trim\(\)/);
  assert.match(meta, /`\$\{prefix\}_PAGE_ID`/);
  assert.match(meta, /`\$\{prefix\}_IG_USER_ID`/);
  assert.match(meta, /if \(!token\) return \[\];/);
  assert.match(meta, /if \(pageId && igUserId\) configs\.push/);
});

test("each business maps to its own env prefix and project slug", () => {
  const meta = read("../lib/integrations/meta.ts");
  assert.match(meta, /slug: "sky-mountain-graphics", prefix: "META_SMG"/);
  assert.match(meta, /slug: "sky-mountain-cloud", prefix: "META_SMC"/);
  // The dispatcher loops every configured business, not just the first.
  assert.match(meta, /for \(const config of configs\)/);
  assert.match(meta, /dispatchProjectDuePosts\(config\)/);
});

test("channel event keys are stable and per channel", () => {
  const meta = read("../lib/integrations/meta.ts");
  assert.match(meta, /return `social:\$\{itemId\}:\$\{channel\}`;/);
});

test("the dispatcher only picks due, scheduled SMG items with an image, capped per tick", () => {
  const meta = read("../lib/integrations/meta.ts");
  assert.match(meta, /status='scheduled' AND scheduled_at IS NOT NULL AND scheduled_at <= NOW\(\) AND \(image_url <> '' OR jsonb_array_length\(image_urls\) >= 2\)/);
  assert.match(meta, /ORDER BY scheduled_at ASC LIMIT \$2/);
  assert.match(meta, /slug=\$1/);
  assert.match(meta, /MAX_POSTS_PER_TICK = 3/);
});

test("publishing uses the Page photos endpoint and the two-step Instagram flow", () => {
  const meta = read("../lib/integrations/meta.ts");
  assert.match(meta, /\/photos/);
  assert.match(meta, /\/media`/);
  assert.match(meta, /\/media_publish`/);
  assert.match(meta, /creation_id: container\.id/);
  assert.match(meta, /fields=permalink/);
});

test("Facebook publishing mints a Page access token instead of posting with the system user token", () => {
  const meta = read("../lib/integrations/meta.ts");
  // Posting with the system user token is rejected as a user post
  // (Meta error #200, publish_actions); the Page token is fetched per
  // publish and used only for the photos call.
  assert.match(meta, /fields=access_token/);
  assert.match(meta, /graphPostWithToken<\{ id: string; post_id\?: string \}>\(page\.access_token/);
});

test("a channel is never double-posted: success is ledgered by its idempotency key before any retry", () => {
  const meta = read("../lib/integrations/meta.ts");
  assert.match(meta, /channelAlreadyPublished\(item\.id, channel\)/);
  assert.match(meta, /content_item_channel_published/);
  assert.match(meta, /ON CONFLICT \(idempotency_key\) WHERE idempotency_key IS NOT NULL DO NOTHING/);
});

test("an item is marked published only when both channels are ledgered", () => {
  const meta = read("../lib/integrations/meta.ts");
  assert.match(meta, /fbDone && igDone/);
  assert.match(meta, /status='published',published_url=\$2/);
  assert.match(meta, /content_item_published/);
});

test("failures keep the item scheduled and raise one open owner attention item", () => {
  const meta = read("../lib/integrations/meta.ts");
  assert.match(meta, /social_publish_failed/);
  assert.match(meta, /WHERE NOT EXISTS/);
  assert.match(meta, /content_item_publish_failed/);
  // No failure path updates the item out of 'scheduled'.
  assert.doesNotMatch(meta, /status='failed'/);
});

test("the tick runs the social dispatch as an isolated ancillary and reports it", () => {
  const route = read("../app/api/schedules/tick/route.ts");
  assert.match(route, /dispatchDueSocialPosts\(\)/);
  assert.match(route, /social_published: socialPublished/);
  assert.match(route, /social_error/);
});

test("the token is read from env and never logged or stored in the database", () => {
  const meta = read("../lib/integrations/meta.ts");
  assert.match(meta, /process\.env/);
  assert.doesNotMatch(meta, /console\.log/);
});

test("a successful retry dismisses the stale publish-failed attention item", () => {
  const meta = read("../lib/integrations/meta.ts");
  assert.match(meta, /clearPublishFailureAttention\(item\)/);
  assert.match(meta, /UPDATE attention_items SET status='dismissed'/);
  assert.match(meta, /attention_type='social_publish_failed' AND title=\$1 AND project_id=\$2 AND status='open'/);
  const pinterest = read("../lib/integrations/pinterest.ts");
  assert.match(pinterest, /clearPinFailureAttention\(item\)/);
  assert.match(pinterest, /Pinterest post failed to publish: \$\{item\.title\}/);
});

test("carousel items dispatch as multi-image on both channels, never a single static", () => {
  const meta = read("../lib/integrations/meta.ts");
  // Facebook: unpublished slide photos attached to one feed post.
  assert.match(meta, /publishFacebookCarousel/);
  assert.match(meta, /published: "false"/);
  assert.match(meta, /attached_media: JSON\.stringify\(attached\)/);
  // Instagram: carousel child containers, then a CAROUSEL parent.
  assert.match(meta, /publishInstagramCarousel/);
  assert.match(meta, /is_carousel_item: "true"/);
  assert.match(meta, /media_type: "CAROUSEL"/);
  assert.match(meta, /children: childIds\.join\(","\),/);
  // 2+ slides selects the carousel path; per-channel captions.
  assert.match(meta, /slides\.length >= 2/);
  assert.match(meta, /caption_instagram/);
  const schema = read("../db/schema.sql");
  assert.match(schema, /ADD COLUMN IF NOT EXISTS image_urls JSONB/);
  assert.match(schema, /ADD COLUMN IF NOT EXISTS caption_instagram TEXT/);
});
