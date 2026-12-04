import { query } from "@/lib/db";
import { authHeader, fetchJson } from "@/lib/integrations/http";

/**
 * Meta Graph integration: publish due CompanyOS content items to the
 * Sky Mountain Graphics Facebook Page and its linked Instagram account.
 *
 * Configuration is server-side env only (never stored in PostgreSQL,
 * never logged):
 *   META_PAGE_ACCESS_TOKEN — system user token ("Companyos Poster")
 *   META_SMG_PAGE_ID       — the Sky Mountain Graphics Page id
 *   META_SMG_IG_USER_ID    — the Page's linked Instagram account id
 *
 * v1 scope is Sky Mountain Graphics only: the dispatcher resolves the
 * project by its slug and publishes just that project's due items.
 * Sky Mountain Cloud has no Facebook Page and Plenty of Plants has no
 * social accounts yet, so their items stay scheduled until a later
 * version wires their own Page/token pairs.
 */

const GRAPH_BASE = "https://graph.facebook.com/v21.0";
const SMG_PROJECT_SLUG = "sky-mountain-graphics";
const MAX_POSTS_PER_TICK = 3;

export type MetaConfig = {
  token: string;
  pageId: string;
  igUserId: string;
};

export function metaConfigFromEnv(env: NodeJS.ProcessEnv): MetaConfig | null {
  const token = env.META_PAGE_ACCESS_TOKEN?.trim();
  const pageId = env.META_SMG_PAGE_ID?.trim();
  const igUserId = env.META_SMG_IG_USER_ID?.trim();
  if (!token || !pageId || !igUserId) return null;
  return { token, pageId, igUserId };
}

export function channelEventKey(itemId: string, channel: "facebook" | "instagram"): string {
  return `social:${itemId}:${channel}`;
}

type GraphErrorBody = { error?: { message?: string } };

async function graphPost<T>(config: MetaConfig, path: string, params: Record<string, string>): Promise<T> {
  try {
    return await fetchJson<T>(`${GRAPH_BASE}${path}`, {
      method: "POST",
      headers: { Authorization: authHeader(config.token), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
    });
  } catch (error) {
    throw new Error(metaErrorMessage(error));
  }
}

async function graphGet<T>(config: MetaConfig, path: string): Promise<T> {
  try {
    return await fetchJson<T>(`${GRAPH_BASE}${path}`, {
      headers: { Authorization: authHeader(config.token) },
    });
  } catch (error) {
    throw new Error(metaErrorMessage(error));
  }
}

function metaErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  // fetchJson embeds the response body in the error text; surface Meta's
  // own message when present so the attention item is actionable.
  const jsonStart = raw.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(raw.slice(jsonStart)) as GraphErrorBody;
      if (parsed.error?.message) return `Meta Graph: ${parsed.error.message}`.slice(0, 400);
    } catch {
      // fall through to the raw text
    }
  }
  return raw.slice(0, 400);
}

async function publishFacebookPhoto(
  config: MetaConfig,
  imageUrl: string,
  caption: string,
): Promise<{ remoteId: string; url: string }> {
  const result = await graphPost<{ id: string; post_id?: string }>(config, `/${config.pageId}/photos`, {
    url: imageUrl,
    caption,
  });
  const remoteId = result.post_id ?? result.id;
  return { remoteId, url: `https://www.facebook.com/${remoteId}` };
}

async function publishInstagramPhoto(
  config: MetaConfig,
  imageUrl: string,
  caption: string,
): Promise<{ remoteId: string; url: string }> {
  // Instagram has no API-side scheduling: create the container, publish
  // it, then read the permalink. Both steps happen at the due time.
  const container = await graphPost<{ id: string }>(config, `/${config.igUserId}/media`, {
    image_url: imageUrl,
    caption,
  });
  const published = await graphPost<{ id: string }>(config, `/${config.igUserId}/media_publish`, {
    creation_id: container.id,
  });
  const media = await graphGet<{ permalink?: string }>(config, `/${published.id}?fields=permalink`);
  return { remoteId: published.id, url: media.permalink ?? `https://www.instagram.com/p/${published.id}` };
}

type DueItem = {
  id: string;
  project_id: string;
  title: string;
  caption: string;
  image_url: string;
};

async function channelAlreadyPublished(itemId: string, channel: "facebook" | "instagram"): Promise<boolean> {
  const result = await query<{ id: string }>(
    `SELECT id FROM events WHERE idempotency_key=$1 LIMIT 1`,
    [channelEventKey(itemId, channel)],
  );
  return Boolean(result.rows[0]);
}

async function recordChannelPublished(
  item: DueItem,
  channel: "facebook" | "instagram",
  remote: { remoteId: string; url: string },
): Promise<void> {
  await query(
    `INSERT INTO events (project_id,source,event_type,title,severity,payload,idempotency_key)
     VALUES ($1,'meta-social','content_item_channel_published',$2,'info',$3::jsonb,$4)
     ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
    [
      item.project_id,
      `Social post published to ${channel}: ${item.title}`.slice(0, 300),
      JSON.stringify({ content_item_id: item.id, channel, remote_id: remote.remoteId, url: remote.url }),
      channelEventKey(item.id, channel),
    ],
  );
}

async function flagPublishFailure(item: DueItem, channel: "facebook" | "instagram", message: string): Promise<void> {
  const title = `Social post failed to publish: ${item.title}`.slice(0, 300);
  await query(
    `INSERT INTO attention_items (source,attention_type,priority,title,description,status,project_id,updated_at)
     SELECT 'meta-social','social_publish_failed','high',$1,$2,'open',$3,NOW()
     WHERE NOT EXISTS (
       SELECT 1 FROM attention_items
       WHERE attention_type='social_publish_failed' AND title=$1 AND project_id=$3 AND status='open'
     )`,
    [title, `${channel}: ${message}`.slice(0, 400), item.project_id],
  );
  await query(
    `INSERT INTO events (project_id,source,event_type,title,severity,payload)
     VALUES ($1,'meta-social','content_item_publish_failed',$2,'warning',$3::jsonb)`,
    [
      item.project_id,
      `Social post failed on ${channel}: ${item.title}`.slice(0, 300),
      JSON.stringify({ content_item_id: item.id, channel, error: message.slice(0, 400) }),
    ],
  );
}

export type SocialDispatchResult = {
  configured: boolean;
  attempted: number;
  published: number;
};

/**
 * Publish due scheduled content items to Facebook + Instagram. Called
 * from the schedules tick as an isolated ancillary: it never throws for
 * a per-item failure (the item stays 'scheduled', the failure is flagged
 * for the owner, and the next tick retries), and each channel is
 * idempotent via its event key, so a retry never double-posts the
 * channel that already succeeded.
 */
export async function dispatchDueSocialPosts(): Promise<SocialDispatchResult> {
  const config = metaConfigFromEnv(process.env);
  if (!config) return { configured: false, attempted: 0, published: 0 };

  const project = await query<{ id: string }>(`SELECT id FROM projects WHERE slug=$1 LIMIT 1`, [SMG_PROJECT_SLUG]);
  const projectId = project.rows[0]?.id;
  if (!projectId) return { configured: true, attempted: 0, published: 0 };

  const due = await query<DueItem>(
    `SELECT id,project_id,title,caption,image_url FROM content_items
     WHERE project_id=$1 AND status='scheduled' AND scheduled_at IS NOT NULL AND scheduled_at <= NOW() AND image_url <> ''
     ORDER BY scheduled_at ASC LIMIT $2`,
    [projectId, MAX_POSTS_PER_TICK],
  );

  let published = 0;
  for (const item of due.rows) {
    const channels: Array<["facebook" | "instagram", () => Promise<{ remoteId: string; url: string }>]> = [
      ["facebook", () => publishFacebookPhoto(config, item.image_url, item.caption)],
      ["instagram", () => publishInstagramPhoto(config, item.image_url, item.caption)],
    ];
    for (const [channel, publish] of channels) {
      if (await channelAlreadyPublished(item.id, channel)) continue;
      try {
        const remote = await publish();
        await recordChannelPublished(item, channel, remote);
      } catch (error) {
        await flagPublishFailure(item, channel, error instanceof Error ? error.message : "Publish failed.");
      }
    }
    const fbDone = await channelAlreadyPublished(item.id, "facebook");
    const igDone = await channelAlreadyPublished(item.id, "instagram");
    if (fbDone && igDone) {
      const fbEvent = await query<{ payload: { url?: string } }>(
        `SELECT payload FROM events WHERE idempotency_key=$1 LIMIT 1`,
        [channelEventKey(item.id, "facebook")],
      );
      const publishedUrl = fbEvent.rows[0]?.payload?.url ?? "";
      await query(
        `UPDATE content_items SET status='published',published_url=$2,updated_at=NOW() WHERE id=$1`,
        [item.id, publishedUrl],
      );
      await query(
        `INSERT INTO events (project_id,source,event_type,title,severity,payload)
         VALUES ($1,'meta-social','content_item_published',$2,'info',$3::jsonb)`,
        [
          item.project_id,
          `Social post published: ${item.title}`.slice(0, 300),
          JSON.stringify({ content_item_id: item.id, published_url: publishedUrl }),
        ],
      );
      published += 1;
    }
  }
  return { configured: true, attempted: due.rows.length, published };
}
