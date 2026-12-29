// Owner actions on unattached generated images (Overview gallery).
//
// The gallery itself is derived from agent_runs (lib/generated-images.ts);
// what the owner *did* with a card is recorded in the existing events
// ledger — no schema change, and the image file is never touched:
//
//   generated_image_dismissed  card leaves the gallery (reversible)
//   generated_image_restored   undo a dismissal; the card returns
//   generated_image_handled    card became a Planner draft or was
//                              attached to a Planner post, so it leaves
//                              the "not attached" gallery for good
//   generated_image_retry_queued  a failed generation was re-queued
//
// Every event payload carries `image_key` ("<run_id>:<index>", the same
// id the gallery card uses) so the latest event per key decides whether
// the card shows. Create/attach/retry themselves write through the
// existing content_items / tasks / queueTaskExecution paths, so Planner
// design studio and the schedule-approval flow see the actual image and
// nothing posts or schedules without the usual owner approval.

export const GENERATED_IMAGE_EVENT_TYPES = [
  "generated_image_dismissed",
  "generated_image_restored",
  "generated_image_handled",
  "generated_image_retry_queued",
] as const;

export type GeneratedImageAction =
  | "create_draft"
  | "attach"
  | "retry"
  | "dismiss"
  | "restore";

export type GeneratedImageActionRequest = {
  action: GeneratedImageAction;
  runId: string;
  imageIndex: number;
  /** Optional echo of the card's URL; when present it must match the
   *  server-derived entry, so a stale card cannot act on a new image. */
  imageUrl: string | null;
  projectId: string | null;
  contentItemId: string | null;
  contentType: "post" | "reel" | "story";
  title: string;
  caption: string;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACTIONS = new Set(["create_draft", "attach", "retry", "dismiss", "restore"]);
const CONTENT_TYPES = new Set(["post", "reel", "story"]);

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function boundedText(value: unknown, limit: number): string {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

/** Validate an action request body. Returns null for anything malformed —
 *  the route answers 400 and writes nothing. */
export function parseGeneratedImageAction(
  body: unknown,
): GeneratedImageActionRequest | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const action = typeof record.action === "string" ? record.action : "";
  if (!ACTIONS.has(action)) return null;
  if (!isUuid(record.run_id)) return null;
  const imageIndex = record.image_index === undefined ? 0 : record.image_index;
  if (!Number.isInteger(imageIndex) || (imageIndex as number) < 0 || (imageIndex as number) > 3) {
    return null;
  }
  const projectId = record.project_id ?? null;
  if (projectId !== null && !isUuid(projectId)) return null;
  const contentItemId = record.content_item_id ?? null;
  if (contentItemId !== null && !isUuid(contentItemId)) return null;
  if (action === "attach" && !contentItemId) return null;
  const contentType =
    typeof record.content_type === "string" && CONTENT_TYPES.has(record.content_type)
      ? (record.content_type as GeneratedImageActionRequest["contentType"])
      : "post";
  return {
    action: action as GeneratedImageAction,
    runId: record.run_id,
    imageIndex: imageIndex as number,
    imageUrl: boundedText(record.image_url, 1000) || null,
    projectId,
    contentItemId,
    contentType,
    title: boundedText(record.title, 160),
    caption: boundedText(record.caption, 2200),
  };
}

export function generatedImageKey(runId: string, imageIndex: number): string {
  return `${runId}:${imageIndex}`;
}

export type GeneratedImageLedgerEvent = {
  event_type: string;
  payload: unknown;
};

function ledgerImageKey(event: GeneratedImageLedgerEvent): string | null {
  if (!event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) {
    return null;
  }
  const key = (event.payload as Record<string, unknown>).image_key;
  return typeof key === "string" && key ? key : null;
}

/**
 * Fold the ledger (oldest first) into the card keys that stay hidden.
 * Dismissed and handled hide a card; restored brings a dismissed card
 * back; handled is final — a restore never resurrects a card that
 * already became a Planner draft/post. Retry events do not hide the
 * failed card (the new queued run appears as its own card).
 */
export function hiddenGeneratedImageKeys(events: GeneratedImageLedgerEvent[]): {
  dismissed: Set<string>;
  handled: Set<string>;
} {
  const dismissed = new Set<string>();
  const handled = new Set<string>();
  for (const event of events) {
    const key = ledgerImageKey(event);
    if (!key) continue;
    if (event.event_type === "generated_image_dismissed") {
      if (!handled.has(key)) dismissed.add(key);
    } else if (event.event_type === "generated_image_restored") {
      dismissed.delete(key);
    } else if (event.event_type === "generated_image_handled") {
      handled.add(key);
      dismissed.delete(key);
    }
  }
  return { dismissed, handled };
}

/** The content item a handled event recorded, for create-draft dedupe. */
export function handledContentItemId(event: GeneratedImageLedgerEvent): string | null {
  if (event.event_type !== "generated_image_handled") return null;
  if (!event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) {
    return null;
  }
  const id = (event.payload as Record<string, unknown>).content_item_id;
  return isUuid(id) ? id : null;
}

/** Design-studio options cap, matching the worker's upload cap. */
export const IMAGE_OPTIONS_CAP = 6;

/**
 * Merge an image into a Planner item's design-studio options: deduped,
 * order preserved, capped. `full` means the item already holds the cap
 * and this image is not among them — the attach must refuse rather
 * than silently drop an existing variation.
 */
export function mergeImageOptions(
  existing: unknown,
  imageUrl: string,
  cap = IMAGE_OPTIONS_CAP,
): { options: string[]; added: boolean; full: boolean } {
  const options = Array.isArray(existing)
    ? existing.filter((option): option is string => typeof option === "string" && option !== "")
    : [];
  const deduped = [...new Set(options)];
  if (deduped.includes(imageUrl)) return { options: deduped, added: false, full: false };
  if (deduped.length >= cap) return { options: deduped, added: false, full: true };
  return { options: [...deduped, imageUrl], added: true, full: false };
}

/** Only posts still being shaped can receive an image. Scheduled and
 *  published items are locked: their exact image was already approved. */
export function isAttachableContentStatus(status: string): boolean {
  return status === "draft" || status === "in_review" || status === "approved";
}

/** Default Planner draft title from the generation task/prompt. */
export function generatedImageDraftTitle(taskTitle: string | null, prompt: string): string {
  const fromTask = (taskTitle ?? "").replace(/^Generate image:\s*/i, "").trim();
  const title = fromTask || prompt.trim() || "Generated image post";
  return title.length > 160 ? title.slice(0, 160).trimEnd() : title;
}

export type RetryGenerationSpec = {
  prompt: string;
  count: number;
  purpose: "social post" | "website" | "other";
};

const IMAGE_PURPOSES = new Set(["social post", "website", "other"]);

/**
 * The generation spec to re-queue for a failed run, read back from the
 * run's own input/result — never from the request body, so a retry can
 * only repeat what the owner already approved once.
 */
export function retryGenerationSpec(input: unknown, result: unknown): RetryGenerationSpec | null {
  const specOf = (container: unknown): Record<string, unknown> | null => {
    if (!container || typeof container !== "object" || Array.isArray(container)) return null;
    const spec = (container as Record<string, unknown>).image_generation;
    return spec && typeof spec === "object" && !Array.isArray(spec)
      ? (spec as Record<string, unknown>)
      : null;
  };
  const spec = specOf(input) ?? specOf(result);
  if (!spec) return null;
  // Attached generations belong to Planner's design studio, not here.
  const attached = spec.content_item_id ?? spec.contentItemId;
  if (typeof attached === "string" && attached.trim()) return null;
  const prompt = boundedText(spec.prompt, 1000);
  if (prompt.length < 3) return null;
  const rawCount = typeof spec.count === "number" ? spec.count : Number(spec.count);
  const count = Number.isInteger(rawCount) && rawCount >= 1 && rawCount <= 4 ? rawCount : 1;
  const purpose =
    typeof spec.purpose === "string" && IMAGE_PURPOSES.has(spec.purpose)
      ? (spec.purpose as RetryGenerationSpec["purpose"])
      : "other";
  return { prompt, count, purpose };
}

/**
 * Owner-only gate, mirroring /api/content: in production the proxy has
 * already verified the owner session (or admin token) and stamps the
 * internal header; a bare admin token also works for API callers.
 * Without a configured token, non-production stays open for local dev
 * exactly like the other owner routes.
 */
export function authorizedGeneratedImageRequest(
  headers: { get(name: string): string | null },
  env: { NODE_ENV?: string; COMPANYOS_ADMIN_TOKEN?: string },
): boolean {
  if (env.NODE_ENV === "production" && headers.get("x-companyos-owner-authenticated") === "true") {
    return true;
  }
  const expected = env.COMPANYOS_ADMIN_TOKEN;
  if (!expected) return env.NODE_ENV !== "production";
  return (
    headers.get("authorization") === `Bearer ${expected}` ||
    headers.get("x-companyos-admin-token") === expected
  );
}

/** A safe download filename derived from the image URL's last segment. */
export function generatedImageDownloadName(imageUrl: string): string {
  try {
    const last = new URL(imageUrl).pathname.split("/").filter(Boolean).pop() ?? "";
    const clean = decodeURIComponent(last).replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 120);
    if (clean && clean !== "." && clean !== "..") return clean;
  } catch {
    // fall through to the default name
  }
  return "generated-image.png";
}
