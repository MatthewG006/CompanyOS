import { query, transaction } from "@/lib/db";
import { decryptSecret, encryptSecret } from "@/lib/secrets";
import {
  buildPinterestAuthorizationUrl,
  createPinterestPin,
  exchangePinterestCode,
  fetchPinterestUsername,
  refreshPinterestToken,
  resolveOrCreatePinterestBoard,
  type PinterestTokenResponse,
} from "@/lib/integrations/pinterest-client";

/**
 * Pinterest integration: publish due CompanyOS content items as Pins
 * on each business's Pinterest account, alongside the Facebook +
 * Instagram dispatch in meta.ts.
 *
 * One OAuth connection per business (two Pinterest accounts):
 *   Sky Mountain Graphics — @skymountaingraphics
 *   Sky Mountain Cloud    — @skymountaincloud
 * Plenty of Plants has no Pinterest account and is skipped.
 *
 * App credentials are server-side env only:
 *   PINTEREST_APP_ID / PINTEREST_APP_SECRET — the "CompanyOS" app
 *   APP_URL — redirect URI is $APP_URL/api/integrations/pinterest/callback
 *   PINTEREST_API_BASE_URL — optional API environment override.
 *     Trial access may not create Pins in production (403), so set
 *     https://api-sandbox.pinterest.com until Standard access is
 *     granted, then remove it. Tokens are environment-bound, so
 *     flipping this requires reconnecting each account.
 * Optional per-business board pinning (otherwise the board is
 * resolved by name at dispatch time):
 *   PINTEREST_SMG_BOARD_ID / PINTEREST_SMC_BOARD_ID
 *   PINTEREST_SMG_BOARD_NAME / PINTEREST_SMC_BOARD_NAME
 *
 * Tokens are stored encrypted in integration_secrets (the Google
 * pattern), one row per business. Access tokens last ~30 days and
 * refresh tokens ~60 days, rotating on every use, so a refresh
 * persists the whole rotated pair in one upsert before the new
 * access token is used. When the env vars are absent everything
 * here no-ops cleanly.
 */

export type PinterestBusiness = {
  slug: string;
  label: string;
  envPrefix: string;
  defaultBoardName: string;
  website: string;
  connectionName: string;
};

export const PINTEREST_BUSINESSES: PinterestBusiness[] = [
  {
    slug: "sky-mountain-graphics",
    label: "Sky Mountain Graphics",
    envPrefix: "PINTEREST_SMG",
    defaultBoardName: "Graphic Design",
    website: "https://www.skymountaingraphics.com",
    connectionName: "Pinterest — Sky Mountain Graphics",
  },
  {
    slug: "sky-mountain-cloud",
    label: "Sky Mountain Cloud",
    envPrefix: "PINTEREST_SMC",
    defaultBoardName: "Private Cloud Storage",
    website: "https://www.skymountaincloud.com",
    connectionName: "Pinterest — Sky Mountain Cloud",
  },
];

export function pinterestBusiness(slug: string): PinterestBusiness | null {
  return PINTEREST_BUSINESSES.find((business) => business.slug === slug) ?? null;
}

export function pinterestConfigured(): boolean {
  return Boolean(
    process.env.PINTEREST_APP_ID?.trim() &&
      process.env.PINTEREST_APP_SECRET?.trim() &&
      process.env.APP_URL &&
      process.env.COMPANYOS_ENCRYPTION_KEY,
  );
}

export function pinterestApiBaseUrl(): string | undefined {
  return process.env.PINTEREST_API_BASE_URL?.trim() || undefined;
}

export function pinterestRedirectUri(): string {
  return `${(process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "")}/api/integrations/pinterest/callback`;
}

export function buildPinterestConnectUrl(state: string): string {
  const appId = process.env.PINTEREST_APP_ID?.trim();
  if (!appId) throw new Error("PINTEREST_APP_ID is not configured.");
  return buildPinterestAuthorizationUrl({ appId, redirectUri: pinterestRedirectUri(), state });
}

type StoredPinterestToken = {
  access_token: string;
  refresh_token?: string;
  expires_at: number;
  refresh_expires_at?: number;
  scope?: string;
  username?: string | null;
};

function secretName(slug: string): string {
  return `pinterest-oauth:${slug}`;
}

/**
 * Dispatch failures used to vanish: per-business errors were caught
 * and dropped, and a token that failed to load/decrypt looked
 * exactly like "not connected". Every guarded path now logs with
 * the business slug (never token material) so Vercel logs show
 * which stage stopped and why.
 */
function logPinterestError(business: PinterestBusiness, context: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[pinterest] ${business.slug} ${context}: ${message.slice(0, 400)}`);
}

function toStoredToken(
  token: PinterestTokenResponse,
  existing: StoredPinterestToken | null,
  username?: string | null,
): StoredPinterestToken {
  return {
    access_token: token.access_token,
    // Rotation: a refresh response carries the new refresh token and
    // the old one dies. Keep the existing one only if Pinterest
    // omitted it (initial exchange always returns one).
    refresh_token: token.refresh_token ?? existing?.refresh_token,
    expires_at: Date.now() + Math.max(60, token.expires_in - 60) * 1000,
    refresh_expires_at: token.refresh_token_expires_in
      ? Date.now() + token.refresh_token_expires_in * 1000
      : existing?.refresh_expires_at,
    scope: token.scope ?? existing?.scope,
    username: username ?? existing?.username ?? null,
  };
}

async function saveStoredToken(slug: string, token: StoredPinterestToken): Promise<void> {
  // One upsert of the whole encrypted blob: the rotated access +
  // refresh pair lands atomically, never half-written.
  await query(
    `INSERT INTO integration_secrets (name,provider,encrypted_value)
     VALUES ($1,'pinterest',$2)
     ON CONFLICT (name) DO UPDATE SET encrypted_value=EXCLUDED.encrypted_value,updated_at=NOW()`,
    [secretName(slug), encryptSecret(token)],
  );
}

async function getStoredToken(slug: string): Promise<StoredPinterestToken | null> {
  const result = await query<{ encrypted_value: string }>(
    `SELECT encrypted_value FROM integration_secrets WHERE name=$1 LIMIT 1`,
    [secretName(slug)],
  );
  if (!result.rows[0]) return null;
  return decryptSecret<StoredPinterestToken>(result.rows[0].encrypted_value);
}

async function markConnection(
  business: PinterestBusiness,
  status: string,
  description: string,
  lastError: string | null,
): Promise<void> {
  await query(
    `INSERT INTO integration_connections (name,provider,kind,status,mode,description,last_error)
     VALUES ($1,'pinterest','social',$2,'local',$3,$4)
     ON CONFLICT (name) DO UPDATE SET status=EXCLUDED.status,mode='local',
       description=EXCLUDED.description,last_error=EXCLUDED.last_error,updated_at=NOW()`,
    [business.connectionName, status, description, lastError],
  );
}

export async function connectPinterest(business: PinterestBusiness, code: string): Promise<string | null> {
  const appId = process.env.PINTEREST_APP_ID?.trim();
  const appSecret = process.env.PINTEREST_APP_SECRET?.trim();
  if (!appId || !appSecret) throw new Error("Pinterest OAuth credentials are not configured.");
  const baseUrl = pinterestApiBaseUrl();
  const token = await exchangePinterestCode(
    fetch,
    { appId, appSecret, code, redirectUri: pinterestRedirectUri() },
    { baseUrl },
  );
  const username = await fetchPinterestUsername(fetch, token.access_token, { baseUrl }).catch(() => null);
  const existing = await getStoredToken(business.slug).catch((error) => {
    logPinterestError(business, "existing token load failed during connect", error);
    return null;
  });
  await saveStoredToken(business.slug, toStoredToken(token, existing, username));
  await markConnection(
    business,
    "configured",
    username ? `Connected as @${username}. Approved scheduled posts also publish here as Pins.` : "Connected. Approved scheduled posts also publish here as Pins.",
    null,
  );
  await query(
    `INSERT INTO events (source,event_type,title,severity,payload)
     VALUES ('pinterest','oauth_connected',$1,'info',$2::jsonb)`,
    [
      `Pinterest connected for ${business.label}`,
      JSON.stringify({ project_slug: business.slug, username }),
    ],
  );
  return username;
}

export async function disconnectPinterest(business: PinterestBusiness): Promise<void> {
  await query(`DELETE FROM integration_secrets WHERE name=$1`, [secretName(business.slug)]);
  await markConnection(
    business,
    "planned",
    "Connect Pinterest to publish approved scheduled posts as Pins.",
    null,
  );
}

export type PinterestConnectionStatus = {
  slug: string;
  connected: boolean;
  username: string | null;
  expiresAt: string | null;
};

export async function pinterestConnectionStatus(slug: string): Promise<PinterestConnectionStatus> {
  const business = pinterestBusiness(slug);
  const stored = await getStoredToken(slug).catch((error) => {
    if (business) logPinterestError(business, "token load failed in connection status", error);
    return null;
  });
  return {
    slug,
    connected: Boolean(stored?.access_token),
    username: stored?.username ?? null,
    expiresAt: stored ? new Date(stored.expires_at).toISOString() : null,
  };
}

const REFRESH_THRESHOLD_MS = 24 * 60 * 60 * 1000;

/**
 * A usable access token for the business, refreshing (and persisting
 * the rotated pair) when the stored one is within a day of expiry.
 * Throws when there is no connection or the refresh fails; the
 * dispatcher turns that into a reconnect attention item.
 */
async function getValidAccessToken(business: PinterestBusiness): Promise<string> {
  const stored = await getStoredToken(business.slug);
  if (!stored) throw new Error(`Pinterest is not connected for ${business.label}.`);
  if (stored.expires_at > Date.now() + REFRESH_THRESHOLD_MS) return stored.access_token;
  if (!stored.refresh_token) {
    throw new Error(`Pinterest access token for ${business.label} expired and no refresh token is stored.`);
  }
  const appId = process.env.PINTEREST_APP_ID?.trim();
  const appSecret = process.env.PINTEREST_APP_SECRET?.trim();
  if (!appId || !appSecret) throw new Error("Pinterest OAuth credentials are not configured.");

  // Serialize refreshes per business: two ticks racing a rotation
  // would each spend the same refresh token and one would strand the
  // connection. The advisory lock is held across read-refresh-save.
  return transaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [secretName(business.slug)]);
    const fresh = await client.query<{ encrypted_value: string }>(
      `SELECT encrypted_value FROM integration_secrets WHERE name=$1 LIMIT 1`,
      [secretName(business.slug)],
    );
    const current = fresh.rows[0]
      ? decryptSecret<StoredPinterestToken>(fresh.rows[0].encrypted_value)
      : stored;
    if (current.expires_at > Date.now() + REFRESH_THRESHOLD_MS) return current.access_token;
    if (!current.refresh_token) {
      throw new Error(`Pinterest access token for ${business.label} expired and no refresh token is stored.`);
    }
    const refreshed = await refreshPinterestToken(fetch, {
      appId,
      appSecret,
      refreshToken: current.refresh_token,
    }, { baseUrl: pinterestApiBaseUrl() });
    const next = toStoredToken(refreshed, current);
    await client.query(
      `INSERT INTO integration_secrets (name,provider,encrypted_value)
       VALUES ($1,'pinterest',$2)
       ON CONFLICT (name) DO UPDATE SET encrypted_value=EXCLUDED.encrypted_value,updated_at=NOW()`,
      [secretName(business.slug), encryptSecret(next)],
    );
    return next.access_token;
  });
}

async function resolveBoardId(
  business: PinterestBusiness,
  accessToken: string,
  tagline?: string | null,
): Promise<string> {
  const pinned = process.env[`${business.envPrefix}_BOARD_ID`]?.trim();
  if (pinned) return pinned;
  const name = process.env[`${business.envPrefix}_BOARD_NAME`]?.trim() || business.defaultBoardName;
  // Create-on-missing: the Sandbox environment (Trial access) has no
  // boards, and a production board can be renamed/deleted. Either way
  // the named board is (re)created instead of failing every dispatch.
  return resolveOrCreatePinterestBoard(
    fetch,
    accessToken,
    {
      name,
      description: tagline?.trim() || `${business.label} — ${business.website}`,
    },
    { baseUrl: pinterestApiBaseUrl() },
  );
}

const MAX_PINS_PER_TICK = 3;
// A Pin that fails after Facebook/Instagram already flipped the item
// to 'published' must still retry, so the dispatcher looks back over
// recently-due items instead of only 'scheduled' ones. The
// idempotency key keeps retries from double-pinning.
const RETRY_WINDOW_DAYS = 7;
// A failed Pin must not retry on every tick: each failure writes a
// content_item_publish_failed event, and an item with one inside
// this window is skipped until the cooldown lapses. The 7-day
// retry window and the success idempotency key are unchanged, so
// a persistently failing item retries a few times a day instead
// of spamming events every minute.
const FAILURE_COOLDOWN_HOURS = 6;

type DueItem = {
  id: string;
  project_id: string;
  title: string;
  caption: string;
  image_url: string;
  website_url: string | null;
  tagline: string | null;
};

export function pinterestEventKey(itemId: string): string {
  return `social:${itemId}:pinterest`;
}

async function flagPinFailure(item: DueItem, message: string): Promise<void> {
  const title = `Pinterest post failed to publish: ${item.title}`.slice(0, 300);
  await query(
    `INSERT INTO attention_items (source,attention_type,priority,title,description,status,project_id,updated_at)
     SELECT 'pinterest-social','social_publish_failed','high',$1,$2,'open',$3,NOW()
     WHERE NOT EXISTS (
       SELECT 1 FROM attention_items
       WHERE attention_type='social_publish_failed' AND title=$1 AND project_id=$3 AND status='open'
     )`,
    [title, `pinterest: ${message}`.slice(0, 400), item.project_id],
  );
  await query(
    `INSERT INTO events (project_id,source,event_type,title,severity,payload)
     VALUES ($1,'pinterest-social','content_item_publish_failed',$2,'warning',$3::jsonb)`,
    [
      item.project_id,
      `Social post failed on pinterest: ${item.title}`.slice(0, 300),
      JSON.stringify({ content_item_id: item.id, channel: "pinterest", error: message.slice(0, 400) }),
    ],
  );
}

async function clearPinFailureAttention(item: DueItem): Promise<void> {
  // Mirror of the Meta dispatcher: a Pin that eventually lands makes
  // its earlier failure attention item stale — dismiss it.
  const title = `Pinterest post failed to publish: ${item.title}`.slice(0, 300);
  await query(
    `UPDATE attention_items SET status='dismissed',updated_at=NOW()
     WHERE attention_type='social_publish_failed' AND title=$1 AND project_id=$2 AND status='open'`,
    [title, item.project_id],
  );
}

async function flagReconnectNeeded(business: PinterestBusiness, projectId: string, message: string): Promise<void> {
  const title = `Pinterest reconnect needed: ${business.label}`.slice(0, 300);
  await query(
    `INSERT INTO attention_items (source,attention_type,priority,title,description,status,project_id,updated_at)
     SELECT 'pinterest-social','social_publish_failed','high',$1,$2,'open',$3,NOW()
     WHERE NOT EXISTS (
       SELECT 1 FROM attention_items
       WHERE attention_type='social_publish_failed' AND title=$1 AND project_id=$3 AND status='open'
     )`,
    [
      title,
      `Pinterest publishing is paused for ${business.label}: ${message} Reconnect from Communications → Connect Pinterest.`.slice(0, 400),
      projectId,
    ],
  );
  await markConnection(business, "error", "Pinterest connection needs attention — reconnect from Communications.", message.slice(0, 400)).catch(
    (error) => logPinterestError(business, "marking connection errored failed", error),
  );
}

async function dispatchBusinessPins(business: PinterestBusiness): Promise<{ attempted: number; published: number }> {
  const project = await query<{ id: string }>(`SELECT id FROM projects WHERE slug=$1 LIMIT 1`, [business.slug]);
  const projectId = project.rows[0]?.id;
  if (!projectId) {
    logPinterestError(business, "dispatch skipped", new Error(`No project row for slug ${business.slug}.`));
    return { attempted: 0, published: 0 };
  }

  let stored: StoredPinterestToken | null;
  try {
    stored = await getStoredToken(business.slug);
  } catch (error) {
    // A stored token that cannot be loaded/decrypted is NOT the same
    // as "not connected": surface it like a dead token instead of
    // silently skipping every tick.
    logPinterestError(business, "stored token load/decrypt failed", error);
    await flagReconnectNeeded(
      business,
      projectId,
      `Stored Pinterest token could not be loaded: ${error instanceof Error ? error.message : "unknown error"}`,
    );
    return { attempted: 0, published: 0 };
  }
  if (!stored) return { attempted: 0, published: 0 };

  const due = await query<DueItem>(
    `SELECT ci.id,ci.project_id,ci.title,ci.caption,ci.image_url,bk.website_url,bk.tagline
     FROM content_items ci
     LEFT JOIN brand_kits bk ON bk.project_id=ci.project_id
     WHERE ci.project_id=$1 AND ci.status IN ('scheduled','published')
       AND ci.scheduled_at IS NOT NULL AND ci.scheduled_at <= NOW()
       AND ci.scheduled_at > NOW() - ($3 || ' days')::interval
       AND ci.image_url <> ''
       AND NOT EXISTS (SELECT 1 FROM events e WHERE e.idempotency_key='social:' || ci.id || ':pinterest')
       AND NOT EXISTS (
         SELECT 1 FROM events f
         WHERE f.source='pinterest-social'
           AND f.event_type='content_item_publish_failed'
           AND f.payload->>'content_item_id'=ci.id::text
           AND f.payload->>'channel'='pinterest'
           AND f.created_at > NOW() - ($4 || ' hours')::interval
       )
     ORDER BY ci.scheduled_at ASC LIMIT $2`,
    [projectId, MAX_PINS_PER_TICK, String(RETRY_WINDOW_DAYS), String(FAILURE_COOLDOWN_HOURS)],
  );
  if (due.rows.length === 0) return { attempted: 0, published: 0 };

  let accessToken: string;
  let boardId: string;
  try {
    accessToken = await getValidAccessToken(business);
    boardId = await resolveBoardId(business, accessToken, due.rows[0]?.tagline);
  } catch (error) {
    logPinterestError(business, "access token / board resolution failed", error);
    await flagReconnectNeeded(business, projectId, error instanceof Error ? error.message : "Pinterest connection failed.");
    return { attempted: due.rows.length, published: 0 };
  }

  let published = 0;
  for (const item of due.rows) {
    const firstCaptionLine = item.caption.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
    try {
      const remote = await createPinterestPin(
        fetch,
        accessToken,
        {
          boardId,
          title: item.title.trim() || firstCaptionLine || business.label,
          description: item.caption,
          link: item.website_url?.trim() || business.website,
          imageUrl: item.image_url,
        },
        { baseUrl: pinterestApiBaseUrl() },
      );
      await query(
        `INSERT INTO events (project_id,source,event_type,title,severity,payload,idempotency_key)
         VALUES ($1,'pinterest-social','content_item_channel_published',$2,'info',$3::jsonb,$4)
         ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
        [
          item.project_id,
          `Social post published to pinterest: ${item.title}`.slice(0, 300),
          JSON.stringify({ content_item_id: item.id, channel: "pinterest", remote_id: remote.remoteId, url: remote.url }),
          pinterestEventKey(item.id),
        ],
      );
      published += 1;
      await clearPinFailureAttention(item);
    } catch (error) {
      // A Pin failure never touches the item's status: Facebook and
      // Instagram publishing and the 'published' flip proceed exactly
      // as before, and the Pin retries on a later tick.
      logPinterestError(business, `pin creation failed for item ${item.id}`, error);
      await flagPinFailure(item, error instanceof Error ? error.message : "Pin creation failed.");
    }
  }
  return { attempted: due.rows.length, published };
}

export type PinterestDispatchResult = {
  configured: boolean;
  attempted: number;
  published: number;
};

/**
 * Publish due scheduled content items as Pins for every connected
 * business. Called from the schedules tick as an isolated ancillary
 * next to dispatchDueSocialPosts: it never throws for a per-item or
 * per-business failure, each Pin is idempotent via its event key,
 * and Pinterest state never gates the Facebook/Instagram flow.
 */
export async function dispatchDuePinterestPins(): Promise<PinterestDispatchResult> {
  if (!pinterestConfigured()) return { configured: false, attempted: 0, published: 0 };
  let attempted = 0;
  let published = 0;
  for (const business of PINTEREST_BUSINESSES) {
    try {
      const result = await dispatchBusinessPins(business);
      attempted += result.attempted;
      published += result.published;
    } catch (error) {
      // Isolated per business: one account's failure (e.g. a revoked
      // token surfacing outside the guarded paths) must not stop the
      // other business or the tick — but it must not vanish either.
      logPinterestError(business, "dispatch failed", error);
    }
  }
  return { configured: true, attempted, published };
}
