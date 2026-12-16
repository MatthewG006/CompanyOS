import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { approvalPreviewImages } from "../lib/approval-preview.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("preview extraction puts the exact scheduled image first and dedupes", () => {
  assert.deepEqual(
    approvalPreviewImages({
      image_url: "https://example.com/chosen.png",
      content_image_url: "https://example.com/chosen.png",
      content_image_options: ["https://example.com/chosen.png", "https://example.com/alt.png", "not a url", 42],
    }),
    ["https://example.com/chosen.png", "https://example.com/alt.png"],
  );
  assert.deepEqual(approvalPreviewImages({ prompt: "only a prompt" }), []);
  assert.deepEqual(approvalPreviewImages(null), []);
});

test("approval card renders the generated image before scheduling approval", () => {
  const list = read("../components/ApprovalList.tsx");
  assert.match(list, /approvalPreviewImages\(item\.payload\)\.slice\(0, 1\)/, "schedule approval shows the exact image being approved");
  assert.match(list, /Generated image awaiting approval/);
  assert.match(list, /Approve \+ schedule post/);
  assert.match(list, /No generated image yet — approving this only queues generation/);
  assert.match(list, /actual image will appear on the scheduling approval before anything publishes/);
});

test("pending approvals are enriched with their content item visual", () => {
  const data = read("../lib/data.ts");
  assert.match(data, /LEFT JOIN content_items ci ON ci\.id::text=a\.payload->>'content_item_id'/);
  assert.match(data, /'content_image_url',ci\.image_url,'content_image_options',ci\.image_options/);
  assert.match(data, /'content_title',ci\.title,'content_caption',ci\.caption/);
});
