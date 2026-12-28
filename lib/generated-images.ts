// Generated images that are not attached to a Planner content item.
//
// An owner-approved generate_image proposal queues a worker run whose
// input carries an image_generation spec (content_item_id null when the
// image belongs to no post). The worker writes the uploaded URLs back
// into that run's result as image_urls, with the spec echoed as
// image_generation (contentItemId, camelCase, from the worker's parser).
// Attached generations land in the content item's design-studio options
// and are reviewed there; unattached ones previously surfaced only as a
// bare URL in the AI Workforce recent-runs list. This module turns those
// runs into preview cards for the Overview so the owner can see the
// actual image before anything is scheduled or posted.

export type GeneratedImage = {
  id: string;
  run_id: string;
  image_url: string | null;
  prompt: string;
  purpose: string;
  project_name: string | null;
  agent_name: string | null;
  task_title: string | null;
  status: string;
  error: string | null;
  created_at: string;
  completed_at: string | null;
};

export type GeneratedImageRunRow = {
  id: string;
  status: string;
  error: string | null;
  input: unknown;
  result: unknown;
  created_at: string;
  completed_at: string | null;
  project_name: string | null;
  agent_name: string | null;
  task_title: string | null;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function boundedText(value: unknown, limit: number): string {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

/** Only plain http(s) URLs render as previews — never data:, javascript:,
 *  credential-bearing, or whitespace-smuggled values from stored JSON. */
export function safeGeneratedImageUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const url = value.trim();
  if (!url || url.length > 1000 || /\s/.test(url)) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  return url;
}

function generationSpec(container: unknown): Record<string, unknown> | null {
  const record = asRecord(container);
  return record ? asRecord(record.image_generation) : null;
}

function attachedContentItemId(spec: Record<string, unknown> | null): string | null {
  if (!spec) return null;
  // Run input carries content_item_id (snake_case, from the approval
  // payload); the worker's result echo carries contentItemId.
  const value = spec.content_item_id ?? spec.contentItemId;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Preview entries for one run: one per generated variation, or a single
 *  imageless entry while queued/running or after a failure. Attached
 *  generations return [] — Planner's design studio owns those. */
export function generatedImagesFromRun(row: GeneratedImageRunRow): GeneratedImage[] {
  const inputSpec = generationSpec(row.input);
  const resultSpec = generationSpec(row.result);
  if (!inputSpec && !resultSpec) return [];
  if (attachedContentItemId(inputSpec) || attachedContentItemId(resultSpec)) return [];

  const prompt = boundedText(resultSpec?.prompt ?? inputSpec?.prompt, 1000);
  const purpose = boundedText(resultSpec?.purpose ?? inputSpec?.purpose, 40) || "other";
  const result = asRecord(row.result);
  const rawUrls = Array.isArray(result?.image_urls) ? result.image_urls : [];
  const urls: string[] = [];
  for (const candidate of rawUrls) {
    const url = safeGeneratedImageUrl(candidate);
    if (url && !urls.includes(url)) urls.push(url);
    if (urls.length >= 4) break;
  }

  const base = {
    run_id: row.id,
    prompt,
    purpose,
    project_name: row.project_name,
    agent_name: row.agent_name,
    task_title: row.task_title,
    status: row.status,
    created_at: row.created_at,
    completed_at: row.completed_at,
  };
  if (urls.length) {
    return urls.map((url, index) => ({ ...base, id: `${row.id}:${index}`, image_url: url, error: null }));
  }
  const error =
    boundedText(row.error, 400) ||
    (row.status === "completed" ? "Generation completed without a preview URL." : null);
  return [{ ...base, id: `${row.id}:0`, image_url: null, error }];
}

export function generatedImagesFromRuns(
  rows: GeneratedImageRunRow[],
  limit = 24,
): GeneratedImage[] {
  const entries: GeneratedImage[] = [];
  for (const row of rows) {
    entries.push(...generatedImagesFromRun(row));
    if (entries.length >= limit) break;
  }
  return entries.slice(0, limit);
}
