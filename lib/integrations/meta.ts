import { query } from "@/lib/db";
import { authHeader, fetchJson } from "@/lib/integrations/http";

/**
 * Meta Graph integration: publish due CompanyOS content items to each
 * business's Facebook Page and its linked Instagram account.
 *
 * Configuration is server-side env only (never stored in PostgreSQL,
 * never logged). One shared system user token ("Companyos Poster")
 * serves every business whose Page + Instagram live in its portfolio:
 *   META_PAGE_ACCESS_TOKEN — the shared system user token
 *   META_SMG_PAGE_ID / META_SMG_IG_USER_ID — Sky Mountain Graphics
 *   META_SMC_PAGE_ID / META_SMC_IG_USER_ID — Sky Mountain Cloud
 *
 * A business is dispatched only when its Page id and Instagram id are
 * both configured. Plenty of Plants has no social accounts yet, so its
 * items stay scheduled until it gets a Page/token pair of its own.
 */

const GRAPH_BASE = "https://graph.facebook.com/v21.0";
const MAX_POSTS_PER_TICK = 3;

export type MetaConfig = {
  token: string;
  pageId: string;
  igUserId: string;
};

export type MetaProjectConfig = MetaConfig & {
  slug: string;
};

const PROJECT_ENV_PREFIXES: Array<{ slug: string; prefix: string }> = [
  { slug: "sky-mountain-graphics", prefix: "META_SMG" },
  { slug: "sky-mountain-cloud", prefix: "META_SMC" },
];

export function metaProjectConfigsFromEnv(env: NodeJS.ProcessEnv): MetaProjectConfig[] {
  const token = env.META_PAGE_ACCESS_TOKEN?.trim();
  if (!token) return [];
  const configs: MetaProjectConfig[] = [];
  for (const { slug, prefix } of PROJECT_ENV_PREFIXES) {
    const pageId = env[`${prefix}_PAGE_ID`]?.trim();
    const igUserId = env[`${prefix}_IG_USER_ID`]?.trim();
    if (pageId && igUserId) configs.push({ slug, token, pageId, igUserId });
  }
  return configs;
}

export function metaConfigFromEnv(env: NodeJS.ProcessEnv): MetaConfig | null {
  const first = metaProjectConfigsFromEnv(env)[0];
  return first ? { token: first.token, pageId: first.pageId, igUserId: first.igUserId } : null;
}

export function channelEventKey(itemId: string, channel: "facebook" | "instagram"): string {
  return `social:${itemId}:${channel}`;
}

type GraphErrorBody = { error?: { message?: string } };

async function graphPost<T>(config: MetaConfig, path: string, params: Record<string, string>): Promise<T> {
  return graphPostWithToken<T>(config.token, path, params);
}

async function graphPostWithToken<T>(token: string, path: string, params: Record<string, string>): Promise<T> {
  try {
    return await fetchJson<T>(`${GRAPH_BASE}${path}`, {
      method: "POST",
      headers: { Authorization: authHeader(token), "Content-Type": "application/x-www-form-urlencoded" },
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
  // Page publishing must use a Page access token: posting with the
  // system user token directly is rejected by Meta as a user post
  // (error #200, publish_actions). The system user token mints the
  // Page token on demand; it is used for this call only, never stored.
  const page = await graphGet<{ access_token?: string }>(config, `/${config.pageId}?fields=access_token`);
  if (!page.access_token) throw new Error("Meta Graph: no Page access token available for this Page.");
  const result = await graphPostWithToken<{ id: string; post_id?: string }>(page.access_token, `/${config.pageId}/photos`, {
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

async function pageAccessToken(config: MetaConfig): Promise<string> {
  const page = await graphGet<{ access_token?: string }>(config, `/${config.pageId}?fields=access_token`);
  if (!page.access_token) throw new Error("Meta Graph: no Page access token available for this Page.");
  return page.access_token;
}

/**
 * Carousel (multi-image) publishing. An item is a carousel when its
 * image_urls list holds 2+ slides; a single image_url stays a static
 * photo post. Carousels must never degrade to a single static: if any
 * slide fails, the channel fails and the item stays scheduled.
 */
async function publishFacebookCarousel(
  config: MetaConfig,
  imageUrls: string[],
  caption: string,
): Promise<{ remoteId: string; url: string }> {
  const pageToken = await pageAccessToken(config);
  const attached: Array<{ media_fbid: string }> = [];
  for (const imageUrl of imageUrls) {
    const photo = await graphPostWithToken<{ id: string }>(pageToken, `/${config.pageId}/photos`, {
      url: imageUrl,
      published: "false",
    });
    attached.push({ media_fbid: photo.id });
  }
  const result = await graphPostWithToken<{ id: string }>(pageToken, `/${config.pageId}/feed`, {
    message: caption,
    attached_media: JSON.stringify(attached),
  });
  return { remoteId: result.id, url: `https://www.facebook.com/${result.id}` };
}

async function publishInstagramCarousel(
  config: MetaConfig,
  imageUrls: string[],
  caption: string,
): Promise<{ remoteId: string; url: string }> {
  const childIds: string[] = [];
  for (const imageUrl of imageUrls) {
    const child = await graphPost<{ id: string }>(config, `/${config.igUserId}/media`, {
      image_url: imageUrl,
      is_carousel_item: "true",
    });
    childIds.push(child.id);
  }
  const container = await graphPost<{ id: string }>(config, `/${config.igUserId}/media`, {
    media_type: "CAROUSEL",
    children: childIds.join(","),
    caption,
  });
  const published = await graphPost<{ id: string }>(config, `/${config.igUserId}/media_publish`, {
    creation_id: container.id,
  });
  const media = await graphGet<{ permalink?: string }>(config, `/${published.id}?fields=permalink`);
  return { remoteId: published.id, url: media.permalink ?? `https://www.instagram.com/p/${published.id}` };
}

export function carouselImageUrls(item: { image_urls?: unknown }): string[] {
  if (!Array.isArray(item.image_urls)) return [];
  const urls = item.image_urls.filter((u): u is string => typeof u === "string" && u.trim() !== "");
  return urls.length >= 2 ? urls : [];
}

type DueItem = {
  id: string;
  project_id: string;
  title: string;
  caption: string;
  caption_instagram: string;
  image_url: string;
  image_urls: unknown;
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

async function clearPublishFailureAttention(item: DueItem): Promise<void> {
  // A transient channel failure (e.g. Instagram media still processing)
  // raises an open attention item; once a retry lands and the item is
  // published, that item is stale — dismiss it so the owner only sees
  // failures that still need action.
  const title = `Social post failed to publish: ${item.title}`.slice(0, 300);
  await query(
    `UPDATE attention_items SET status='dismissed',updated_at=NOW()
     WHERE attention_type='social_publish_failed' AND title=$1 AND project_id=$2 AND status='open'`,
    [title, item.project_id],
  );
}

export type SocialDispatchResult = {
  configured: boolean;
  attempted: number;
  published: number;
};

async function dispatchProjectDuePosts(config: MetaProjectConfig): Promise<{ attempted: number; published: number }> {
  const project = await query<{ id: string }>(`SELECT id FROM projects WHERE slug=$1 LIMIT 1`, [config.slug]);
  const projectId = project.rows[0]?.id;
  if (!projectId) return { attempted: 0, published: 0 };

  const due = await query<DueItem>(
    `SELECT id,project_id,title,caption,caption_instagram,image_url,image_urls FROM content_items
     WHERE project_id=$1 AND status='scheduled' AND scheduled_at IS NOT NULL AND scheduled_at <= NOW() AND (image_url <> '' OR jsonb_array_length(image_urls) >= 2)
     ORDER BY scheduled_at ASC LIMIT $2`,
    [projectId, MAX_POSTS_PER_TICK],
  );

  let published = 0;
  for (const item of due.rows) {
    const slides = carouselImageUrls(item);
    const igCaption = item.caption_instagram?.trim() ? item.caption_instagram : item.caption;
    const channels: Array<["facebook" | "instagram", () => Promise<{ remoteId: string; url: string }>]> =
      slides.length >= 2
        ? [
            ["facebook", () => publishFacebookCarousel(config, slides, item.caption)],
            ["instagram", () => publishInstagramCarousel(config, slides, igCaption)],
          ]
        : [
            ["facebook", () => publishFacebookPhoto(config, item.image_url, item.caption)],
            ["instagram", () => publishInstagramPhoto(config, item.image_url, igCaption)],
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
      await clearPublishFailureAttention(item);
    }
  }
  return { attempted: due.rows.length, published };
}

/**
 * Publish due scheduled content items to Facebook + Instagram for every
 * configured business. Called from the schedules tick as an isolated
 * ancillary: it never throws for a per-item failure (the item stays
 * 'scheduled', the failure is flagged for the owner, and the next tick
 * retries), and each channel is idempotent via its event key, so a
 * retry never double-posts the channel that already succeeded.
 */
export async function dispatchDueSocialPosts(): Promise<SocialDispatchResult> {
  const configs = metaProjectConfigsFromEnv(process.env);
  if (configs.length === 0) return { configured: false, attempted: 0, published: 0 };

  let attempted = 0;
  let published = 0;
  for (const config of configs) {
    const result = await dispatchProjectDuePosts(config);
    attempted += result.attempted;
    published += result.published;
  }
  return { configured: true, attempted, published };
}
