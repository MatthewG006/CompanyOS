// Image previews for owner approval cards. A schedule_content_item
// approval already carries the exact generated image_url the owner is
// approving for publication, and sliceApprovals enriches payloads that
// name a content item with its title/caption/current visual/options —
// so the card can show the actual image, not just a prompt or URL.
// generate_image approvals have no image yet (generation runs after
// approval); if a future flow attaches preview URLs, they render too.
const PREVIEW_KEYS = [
  "image_url",
  "preview_image_url",
  "content_image_url",
  "image_urls",
  "preview_image_urls",
  "content_image_options",
] as const;

export function approvalPreviewImages(payload: Record<string, unknown> | null | undefined): string[] {
  if (!payload || typeof payload !== "object") return [];
  const urls: string[] = [];
  for (const key of PREVIEW_KEYS) {
    const value = payload[key];
    const candidates = Array.isArray(value) ? value : [value];
    for (const candidate of candidates) {
      if (typeof candidate !== "string") continue;
      const url = candidate.trim().slice(0, 1000);
      if (!/^https?:\/\/\S+$/i.test(url) || urls.includes(url)) continue;
      urls.push(url);
      if (urls.length >= 4) return urls;
    }
  }
  return urls;
}
