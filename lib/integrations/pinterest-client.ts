/**
 * Pinterest API v5 client (pure HTTP layer).
 *
 * Kept free of database and Next.js imports so it can be unit-tested
 * with a mock fetch, mirroring proxmox-client.ts / wordpress-client.ts.
 * Connection storage, token refresh persistence and the due-post
 * dispatcher live in pinterest.ts.
 *
 * OAuth is the authorization-code flow against the "CompanyOS"
 * Pinterest developer app. Access tokens last ~30 days; refresh
 * tokens last ~60 days and ROTATE on every use, so callers must
 * persist the refresh token returned by every token response.
 * Trial access may not create Pins in production (403: "use API
 * Sandbox instead"), so the API base URL is configurable: set
 * PINTEREST_API_BASE_URL=https://api-sandbox.pinterest.com while the
 * app is on Trial, remove it once Standard access is granted.
 * Per Pinterest's Sandbox guide, tokens are environment-bound — a
 * production token cannot call Sandbox and vice versa — and a
 * Sandbox OAuth token is minted by exchanging the code at
 * api-sandbox.pinterest.com/v5/oauth/token. The base URL therefore
 * applies to token exchange/refresh AND resource calls alike, and
 * flipping it requires reconnecting each account so fresh tokens
 * are minted in the new environment. The authorize page itself
 * stays on www.pinterest.com either way.
 */

export const PINTEREST_SCOPES = [
  "pins:read",
  "pins:write",
  "boards:read",
  "boards:write",
  "user_accounts:read",
] as const;

export const DEFAULT_PINTEREST_API_BASE_URL = "https://api.pinterest.com";

/**
 * Normalize a configured API base URL to the versioned root every
 * call hangs off. Accepts the bare host
 * (https://api-sandbox.pinterest.com), a trailing slash, or an
 * already-versioned root (.../v5); empty/invalid falls back to
 * production so a typo can never strand the integration.
 */
export function normalizePinterestApiBaseUrl(value?: string | null): string {
  const trimmed = value?.trim().replace(/\/+$/, "");
  if (!trimmed || !/^https:\/\//i.test(trimmed)) return `${DEFAULT_PINTEREST_API_BASE_URL}/v5`;
  return trimmed.endsWith("/v5") ? trimmed : `${trimmed}/v5`;
}

export type PinterestClientOptions = { baseUrl?: string; timeoutMs?: number };

/**
 * Hard cap on every Pinterest HTTP call. The dispatcher rides the
 * scheduler tick, which the worker abandons after 30s; a hung
 * Sandbox/production call must fail fast (and visibly) instead of
 * stalling the whole tick with no event or attention item.
 */
export const PINTEREST_REQUEST_TIMEOUT_MS = 10_000;

export type PinterestTokenResponse = {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  expires_in: number;
  refresh_token_expires_in?: number;
  scope?: string;
};

export type PinterestBoard = {
  id: string;
  name: string;
};

export type PinterestPinInput = {
  boardId: string;
  title: string;
  description: string;
  link: string;
  imageUrl: string;
};

export type FetchLike = typeof fetch;

export function buildPinterestAuthorizationUrl(input: {
  appId: string;
  redirectUri: string;
  state: string;
}): string {
  const params = new URLSearchParams({
    client_id: input.appId,
    redirect_uri: input.redirectUri,
    response_type: "code",
    scope: PINTEREST_SCOPES.join(","),
    state: input.state,
  });
  return `https://www.pinterest.com/oauth/?${params.toString()}`;
}

type PinterestErrorBody = { code?: number; message?: string };

async function pinterestRequest<T>(
  fetchImpl: FetchLike,
  path: string,
  init: RequestInit,
  options?: PinterestClientOptions,
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? PINTEREST_REQUEST_TIMEOUT_MS;
  let response: Response;
  try {
    response = await fetchImpl(`${normalizePinterestApiBaseUrl(options?.baseUrl)}${path}`, {
      ...init,
      cache: "no-store",
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new Error(
        `Pinterest API request timed out after ${timeoutMs}ms: ${init.method ?? "GET"} ${path.split("?")[0]}`,
      );
    }
    throw error;
  }
  const body = await response.text();
  let parsed: unknown = null;
  try {
    parsed = body ? JSON.parse(body) : null;
  } catch {
    parsed = body;
  }
  if (!response.ok) {
    const detail =
      parsed && typeof parsed === "object" && "message" in parsed
        ? (parsed as PinterestErrorBody).message
        : typeof parsed === "string"
          ? parsed
          : JSON.stringify(parsed);
    throw new Error(`Pinterest API ${response.status}: ${String(detail ?? "request failed").slice(0, 400)}`);
  }
  return parsed as T;
}

function basicAuth(appId: string, appSecret: string): string {
  return `Basic ${Buffer.from(`${appId}:${appSecret}`, "utf8").toString("base64")}`;
}

async function tokenRequest(
  fetchImpl: FetchLike,
  input: { appId: string; appSecret: string },
  form: Record<string, string>,
  options?: PinterestClientOptions,
): Promise<PinterestTokenResponse> {
  // Token exchange/refresh MUST hit the same environment as the
  // resource calls: Pinterest mints environment-bound tokens, so a
  // Sandbox token comes from api-sandbox.../v5/oauth/token and a
  // production token is rejected by Sandbox (and vice versa).
  return pinterestRequest<PinterestTokenResponse>(
    fetchImpl,
    "/oauth/token",
    {
      method: "POST",
      headers: {
        Authorization: basicAuth(input.appId, input.appSecret),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(form).toString(),
    },
    options,
  );
}

export async function exchangePinterestCode(
  fetchImpl: FetchLike,
  input: { appId: string; appSecret: string; code: string; redirectUri: string },
  options?: PinterestClientOptions,
): Promise<PinterestTokenResponse> {
  return tokenRequest(
    fetchImpl,
    input,
    {
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectUri,
    },
    options,
  );
}

/**
 * Refresh an access token. Pinterest rotates the refresh token on
 * every use: the response carries a NEW refresh_token and the old
 * one stops working, so the caller must persist the returned pair
 * before using the access token anywhere else.
 */
export async function refreshPinterestToken(
  fetchImpl: FetchLike,
  input: { appId: string; appSecret: string; refreshToken: string },
  options?: PinterestClientOptions,
): Promise<PinterestTokenResponse> {
  return tokenRequest(
    fetchImpl,
    input,
    {
      grant_type: "refresh_token",
      refresh_token: input.refreshToken,
    },
    options,
  );
}

export async function fetchPinterestUsername(
  fetchImpl: FetchLike,
  accessToken: string,
  options?: PinterestClientOptions,
): Promise<string | null> {
  const account = await pinterestRequest<{ username?: string }>(
    fetchImpl,
    "/user_account",
    { headers: { Authorization: `Bearer ${accessToken}` } },
    options,
  );
  return account.username ?? null;
}

export async function listPinterestBoards(
  fetchImpl: FetchLike,
  accessToken: string,
  options?: PinterestClientOptions,
): Promise<PinterestBoard[]> {
  const boards: PinterestBoard[] = [];
  let bookmark: string | undefined;
  const seenBookmarks = new Set<string>();
  // Follow the bookmark cursor until exhausted (bounded at 20 pages
  // of 250 — far past any real account, and a repeated bookmark
  // breaks the loop instead of spinning). privacy=ALL is explicit:
  // without it the Sandbox list silently omits boards it created
  // (secret-visibility), so resolve saw "no boards", tried to
  // create, and 400'd forever with "You already have a board with
  // this name!". ALL returns everything the token's scopes allow.
  for (let page = 0; page < 20; page += 1) {
    const params = new URLSearchParams({ page_size: "250", privacy: "ALL" });
    if (bookmark) params.set("bookmark", bookmark);
    const result = await pinterestRequest<{ items?: PinterestBoard[]; bookmark?: string }>(
      fetchImpl,
      `/boards?${params.toString()}`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      options,
    );
    for (const board of result.items ?? []) {
      if (board.id && board.name) boards.push({ id: board.id, name: board.name });
    }
    bookmark = result.bookmark;
    if (!bookmark || seenBookmarks.has(bookmark)) break;
    seenBookmarks.add(bookmark);
  }
  return boards;
}

export async function createPinterestBoard(
  fetchImpl: FetchLike,
  accessToken: string,
  board: { name: string; description?: string },
  options?: PinterestClientOptions,
): Promise<PinterestBoard> {
  const result = await pinterestRequest<PinterestBoard>(fetchImpl, "/boards", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: board.name.slice(0, 100),
      // Explicit PUBLIC: a board created with default/secret
      // visibility is invisible to boards:read (no _secret scopes)
      // and unpinnable, yet still blocks the name on re-create.
      privacy: "PUBLIC",
      ...(board.description ? { description: board.description.slice(0, 500) } : {}),
    }),
  }, options);
  return { id: result.id, name: result.name ?? board.name };
}

/**
 * Resolve a board by name, creating it when missing. The Sandbox
 * environment starts with no boards at all (Trial access), and a
 * production board can be renamed or deleted, so a missing board
 * self-heals instead of failing every dispatch.
 *
 * Already-exists handling: a concurrent tick racing the create
 * gets 409, and the Sandbox answers 400 "Try a different name.
 * You already have a board with this name!" when the board exists
 * but the list call cannot see it (secret visibility vs the
 * token's scopes). Either way: re-list (paginated, privacy=ALL)
 * and use the board if it now shows. If it still does not show,
 * fall back to a distinctly named public board
 * ("<name> (CompanyOS)") so dispatch proceeds instead of failing
 * every tick forever; the fallback is reused on later ticks.
 */
export async function resolveOrCreatePinterestBoard(
  fetchImpl: FetchLike,
  accessToken: string,
  board: { name: string; description?: string },
  options?: PinterestClientOptions,
): Promise<string> {
  const findByName = async (name: string) => {
    const wanted = name.trim().toLowerCase();
    const boards = await listPinterestBoards(fetchImpl, accessToken, options);
    return boards.find((candidate) => candidate.name.trim().toLowerCase() === wanted);
  };
  const existing = await findByName(board.name);
  if (existing) return existing.id;
  try {
    const created = await createPinterestBoard(fetchImpl, accessToken, board, options);
    return created.id;
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const alreadyExists =
      /Pinterest API 409\b/.test(message) ||
      (/Pinterest API 400\b/.test(message) && /already have a board|already exists/i.test(message));
    if (!alreadyExists) throw error;
    const raced = await findByName(board.name);
    if (raced) return raced.id;
    const fallbackName = `${board.name} (CompanyOS)`.slice(0, 100);
    const fallbackExisting = await findByName(fallbackName);
    if (fallbackExisting) return fallbackExisting.id;
    console.warn(
      `[pinterest] board "${board.name}" exists but is not listable; using fallback board "${fallbackName}"`,
    );
    const fallback = await createPinterestBoard(
      fetchImpl,
      accessToken,
      { ...board, name: fallbackName },
      options,
    );
    return fallback.id;
  }
}

export async function createPinterestPin(
  fetchImpl: FetchLike,
  accessToken: string,
  pin: PinterestPinInput,
  options?: PinterestClientOptions,
): Promise<{ remoteId: string; url: string }> {
  const result = await pinterestRequest<{ id: string }>(fetchImpl, "/pins", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      board_id: pin.boardId,
      // Pinterest caps Pin titles at 100 characters and descriptions
      // at 500; truncate here so a long caption never fails the call.
      title: pin.title.slice(0, 100),
      description: pin.description.slice(0, 500),
      link: pin.link,
      media_source: { source_type: "image_url", url: pin.imageUrl },
    }),
  }, options);
  return { remoteId: result.id, url: `https://www.pinterest.com/pin/${result.id}/` };
}
