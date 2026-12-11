import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildPinterestAuthorizationUrl,
  createPinterestPin,
  exchangePinterestCode,
  fetchPinterestUsername,
  listPinterestBoards,
  normalizePinterestApiBaseUrl,
  PINTEREST_REQUEST_TIMEOUT_MS,
  refreshPinterestToken,
  resolveOrCreatePinterestBoard,
} from "../lib/integrations/pinterest-client.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

type RecordedCall = { url: string; init: RequestInit };

function mockFetch(responses: Array<{ status?: number; body: unknown }>) {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    const next = responses.shift() ?? { body: {} };
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

test("authorization URL carries the app id, redirect, state and pin/board scopes", () => {
  const url = new URL(buildPinterestAuthorizationUrl({
    appId: "app-123",
    redirectUri: "https://companyos.skymountaincloud.com/api/integrations/pinterest/callback",
    state: "state-abc",
  }));
  assert.equal(url.origin + url.pathname, "https://www.pinterest.com/oauth/");
  assert.equal(url.searchParams.get("client_id"), "app-123");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("state"), "state-abc");
  assert.equal(
    url.searchParams.get("redirect_uri"),
    "https://companyos.skymountaincloud.com/api/integrations/pinterest/callback",
  );
  const scopes = (url.searchParams.get("scope") ?? "").split(",");
  for (const scope of ["pins:read", "pins:write", "boards:read", "boards:write", "user_accounts:read"]) {
    assert.ok(scopes.includes(scope), `missing scope ${scope}`);
  }
});

test("code exchange posts the authorization_code grant with Basic app auth", async () => {
  const { calls, fetchImpl } = mockFetch([{
    body: { access_token: "at-1", refresh_token: "rt-1", expires_in: 2592000, refresh_token_expires_in: 5184000 },
  }]);
  const token = await exchangePinterestCode(fetchImpl, {
    appId: "app-123",
    appSecret: "secret-xyz",
    code: "code-1",
    redirectUri: "https://companyos.skymountaincloud.com/api/integrations/pinterest/callback",
  });
  assert.equal(token.access_token, "at-1");
  assert.equal(token.refresh_token, "rt-1");
  assert.equal(calls[0].url, "https://api.pinterest.com/v5/oauth/token");
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers.Authorization, `Basic ${Buffer.from("app-123:secret-xyz").toString("base64")}`);
  const form = new URLSearchParams(String(calls[0].init.body));
  assert.equal(form.get("grant_type"), "authorization_code");
  assert.equal(form.get("code"), "code-1");
});

test("refresh sends the refresh_token grant and surfaces the rotated pair", async () => {
  const { calls, fetchImpl } = mockFetch([{
    body: { access_token: "at-2", refresh_token: "rt-2", expires_in: 2592000, refresh_token_expires_in: 5184000 },
  }]);
  const token = await refreshPinterestToken(fetchImpl, {
    appId: "app-123",
    appSecret: "secret-xyz",
    refreshToken: "rt-1",
  });
  // Rotation: the caller must persist rt-2; rt-1 is dead after this call.
  assert.equal(token.refresh_token, "rt-2");
  const form = new URLSearchParams(String(calls[0].init.body));
  assert.equal(form.get("grant_type"), "refresh_token");
  assert.equal(form.get("refresh_token"), "rt-1");
});

test("create pin posts board, title, description, link and image_url media source", async () => {
  const { calls, fetchImpl } = mockFetch([{ body: { id: "pin-9" } }]);
  const remote = await createPinterestPin(fetchImpl, "at-1", {
    boardId: "board-1",
    title: "HOA Website Design in South Florida",
    description: "x".repeat(600),
    link: "https://www.skymountaingraphics.com",
    imageUrl: "https://example.com/creative.jpg",
  });
  assert.equal(remote.remoteId, "pin-9");
  assert.equal(remote.url, "https://www.pinterest.com/pin/pin-9/");
  assert.equal(calls[0].url, "https://api.pinterest.com/v5/pins");
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer at-1");
  const payload = JSON.parse(String(calls[0].init.body));
  assert.equal(payload.board_id, "board-1");
  assert.equal(payload.link, "https://www.skymountaingraphics.com");
  assert.deepEqual(payload.media_source, { source_type: "image_url", url: "https://example.com/creative.jpg" });
  // Pinterest caps descriptions at 500 characters.
  assert.equal(payload.description.length, 500);
});

test("boards list follows bookmarks and username reads the account", async () => {
  const { calls, fetchImpl } = mockFetch([
    { body: { items: [{ id: "b1", name: "Graphic Design" }], bookmark: "next-page" } },
    { body: { items: [{ id: "b2", name: "Web Design" }] } },
    { body: { username: "skymountaingraphics" } },
  ]);
  const boards = await listPinterestBoards(fetchImpl, "at-1");
  assert.deepEqual(boards, [
    { id: "b1", name: "Graphic Design" },
    { id: "b2", name: "Web Design" },
  ]);
  assert.match(calls[1].url, /bookmark=next-page/);
  assert.equal(await fetchPinterestUsername(fetchImpl, "at-1"), "skymountaingraphics");
});

test("API errors surface Pinterest's message, never the token", async () => {
  const { fetchImpl } = mockFetch([{ status: 401, body: { code: 3, message: "Authentication failed." } }]);
  await assert.rejects(
    createPinterestPin(fetchImpl, "at-secret", {
      boardId: "b1", title: "t", description: "d", link: "https://example.com", imageUrl: "https://example.com/i.jpg",
    }),
    (error: Error) => {
      assert.match(error.message, /Pinterest API 401: Authentication failed\./);
      assert.doesNotMatch(error.message, /at-secret/);
      return true;
    },
  );
});

test("tokens are stored encrypted per business in integration_secrets, no new table", () => {
  const adapter = read("../lib/integrations/pinterest.ts");
  assert.match(adapter, /integration_secrets/);
  assert.match(adapter, /`pinterest-oauth:\$\{slug\}`/);
  assert.match(adapter, /encryptSecret\(token\)/);
  assert.match(adapter, /decryptSecret<StoredPinterestToken>/);
  assert.doesNotMatch(adapter, /console\.log/);
});

test("refresh persists the rotated pair under an advisory lock before use", () => {
  const adapter = read("../lib/integrations/pinterest.ts");
  assert.match(adapter, /pg_advisory_xact_lock/);
  assert.match(adapter, /refreshPinterestToken\(fetch/);
  assert.match(adapter, /REFRESH_THRESHOLD_MS = 24 \* 60 \* 60 \* 1000/);
  // The rotated refresh token wins over the stored one.
  assert.match(adapter, /refresh_token: token\.refresh_token \?\? existing\?\.refresh_token/);
});

test("dispatcher is idempotent per item and retries past the published flip", () => {
  const adapter = read("../lib/integrations/pinterest.ts");
  assert.match(adapter, /return `social:\$\{itemId\}:pinterest`;/);
  assert.match(adapter, /status IN \('scheduled','published'\)/);
  assert.match(adapter, /RETRY_WINDOW_DAYS = 7/);
  assert.match(adapter, /NOT EXISTS \(SELECT 1 FROM events e WHERE e\.idempotency_key='social:' \|\| ci\.id \|\| ':pinterest'\)/);
  assert.match(adapter, /ON CONFLICT \(idempotency_key\) WHERE idempotency_key IS NOT NULL DO NOTHING/);
  // A Pin failure never moves the item out of its Meta-driven status.
  assert.doesNotMatch(adapter, /UPDATE content_items/);
});

test("failures raise deduped attention items; refresh failure asks for reconnect", () => {
  const adapter = read("../lib/integrations/pinterest.ts");
  assert.match(adapter, /Pinterest post failed to publish:/);
  assert.match(adapter, /Pinterest reconnect needed:/);
  assert.match(adapter, /Reconnect from Communications/);
  assert.match(adapter, /WHERE NOT EXISTS/);
});

test("unconfigured env no-ops and Plenty of Plants is not a Pinterest business", () => {
  const adapter = read("../lib/integrations/pinterest.ts");
  assert.match(adapter, /PINTEREST_APP_ID/);
  assert.match(adapter, /PINTEREST_APP_SECRET/);
  assert.match(adapter, /if \(!pinterestConfigured\(\)\) return \{ configured: false, attempted: 0, published: 0 \};/);
  assert.match(adapter, /slug: "sky-mountain-graphics"/);
  assert.match(adapter, /slug: "sky-mountain-cloud"/);
  assert.doesNotMatch(adapter, /plenty-of-plants/);
});

test("board resolves from env id, env name, or the business default board", () => {
  const adapter = read("../lib/integrations/pinterest.ts");
  assert.match(adapter, /_BOARD_ID/);
  assert.match(adapter, /_BOARD_NAME/);
  assert.match(adapter, /defaultBoardName: "Graphic Design"/);
  assert.match(adapter, /defaultBoardName: "Private Cloud Storage"/);
});

test("the tick runs Pinterest as an isolated ancillary next to Meta dispatch", () => {
  const route = read("../app/api/schedules/tick/route.ts");
  assert.match(route, /dispatchDuePinterestPins\(\)/);
  assert.match(route, /pinterest_published: pinterestPublished/);
  assert.match(route, /pinterest_error/);
});

test("OAuth callback is public in the proxy; start stays owner-authenticated", () => {
  const proxy = read("../proxy.ts");
  assert.match(proxy, /"\/api\/integrations\/pinterest\/callback"/);
  assert.doesNotMatch(proxy, /pinterest\/start/);
  assert.doesNotMatch(proxy, /pinterest\/disconnect/);
});

test("Connect Pinterest renders in every status so reconnect is always available", () => {
  const manager = read("../components/IntegrationManager.tsx");
  assert.match(manager, /PINTEREST_SLUGS\[item\.name\] \? <a className="refresh-button" href=\{`\/api\/integrations\/pinterest\/start\?project=/);
  assert.match(manager, /Reconnect Pinterest/);
  assert.match(manager, /Disconnect/);
  // No status gate on the connect link (the Google chat_connected bug).
  assert.doesNotMatch(manager, /PINTEREST_SLUGS\[item\.name\] && item\.status ===/);
});

test("schema seeds both Pinterest connections without clobbering live status", () => {
  const schema = read("../db/schema.sql");
  assert.match(schema, /'Pinterest — Sky Mountain Graphics','pinterest','social','planned'/);
  assert.match(schema, /'Pinterest — Sky Mountain Cloud','pinterest','social','planned'/);
  assert.match(schema, /ON CONFLICT \(name\) DO NOTHING;/);
});

test("Marketing playbook knows captions double as Pin descriptions", () => {
  const schema = read("../db/schema.sql");
  const seed = read("../scripts/seed.mjs");
  assert.match(schema, /also publish to Pinterest as Pins/);
  assert.match(schema, /playbook NOT LIKE '%Pinterest%'/);
  assert.match(seed, /also publish to Pinterest as Pins/);
});

test("API base URL defaults to production and normalizes sandbox overrides", () => {
  assert.equal(normalizePinterestApiBaseUrl(undefined), "https://api.pinterest.com/v5");
  assert.equal(normalizePinterestApiBaseUrl(""), "https://api.pinterest.com/v5");
  assert.equal(normalizePinterestApiBaseUrl("not-a-url"), "https://api.pinterest.com/v5");
  assert.equal(
    normalizePinterestApiBaseUrl("https://api-sandbox.pinterest.com"),
    "https://api-sandbox.pinterest.com/v5",
  );
  assert.equal(
    normalizePinterestApiBaseUrl("https://api-sandbox.pinterest.com/"),
    "https://api-sandbox.pinterest.com/v5",
  );
  assert.equal(
    normalizePinterestApiBaseUrl("https://api-sandbox.pinterest.com/v5"),
    "https://api-sandbox.pinterest.com/v5",
  );
});

test("sandbox base URL applies to token exchange, refresh, boards and pin creation", async () => {
  // Pinterest tokens are environment-bound: a Sandbox token is minted
  // at api-sandbox.../v5/oauth/token, so every call must share the base.
  const sandbox = { baseUrl: "https://api-sandbox.pinterest.com" };
  const { calls, fetchImpl } = mockFetch([
    { body: { access_token: "at-s", refresh_token: "rt-s", expires_in: 2592000 } },
    { body: { access_token: "at-s2", refresh_token: "rt-s2", expires_in: 2592000 } },
    { body: { items: [{ id: "b1", name: "Graphic Design" }] } },
    { body: { id: "pin-s" } },
    { body: { username: "skymountaingraphics" } },
  ]);
  await exchangePinterestCode(fetchImpl, {
    appId: "app-123", appSecret: "secret-xyz", code: "code-1",
    redirectUri: "https://companyos.skymountaincloud.com/api/integrations/pinterest/callback",
  }, sandbox);
  await refreshPinterestToken(fetchImpl, {
    appId: "app-123", appSecret: "secret-xyz", refreshToken: "rt-s",
  }, sandbox);
  await listPinterestBoards(fetchImpl, "at-s2", sandbox);
  await createPinterestPin(fetchImpl, "at-s2", {
    boardId: "b1", title: "t", description: "d",
    link: "https://example.com", imageUrl: "https://example.com/i.jpg",
  }, sandbox);
  await fetchPinterestUsername(fetchImpl, "at-s2", sandbox);
  assert.deepEqual(calls.map((call) => call.url.split("?")[0]), [
    "https://api-sandbox.pinterest.com/v5/oauth/token",
    "https://api-sandbox.pinterest.com/v5/oauth/token",
    "https://api-sandbox.pinterest.com/v5/boards",
    "https://api-sandbox.pinterest.com/v5/pins",
    "https://api-sandbox.pinterest.com/v5/user_account",
  ]);
});

test("adapter reads PINTEREST_API_BASE_URL and passes it to every Pinterest call", () => {
  const adapter = read("../lib/integrations/pinterest.ts");
  assert.match(adapter, /process\.env\.PINTEREST_API_BASE_URL/);
  // exchange, username, refresh, boards, create pin
  assert.equal(adapter.match(/baseUrl: pinterestApiBaseUrl\(\)|\{ baseUrl \}/g)?.length, 5);
});

test("a failed Pin cools down instead of retrying every tick", () => {
  const adapter = read("../lib/integrations/pinterest.ts");
  assert.match(adapter, /FAILURE_COOLDOWN_HOURS = 6/);
  assert.match(adapter, /f\.event_type='content_item_publish_failed'/);
  assert.match(adapter, /f\.payload->>'content_item_id'=ci\.id::text/);
  assert.match(adapter, /f\.payload->>'channel'='pinterest'/);
  assert.match(adapter, /f\.created_at > NOW\(\) - \(\$4 \|\| ' hours'\)::interval/);
  // Retry window and success idempotency are untouched by the cooldown.
  assert.match(adapter, /RETRY_WINDOW_DAYS = 7/);
  assert.match(adapter, /NOT EXISTS \(SELECT 1 FROM events e WHERE e\.idempotency_key='social:' \|\| ci\.id \|\| ':pinterest'\)/);
});

test("missing board is created, then the pin posts to it", async () => {
  const { calls, fetchImpl } = mockFetch([
    { body: { items: [] } },
    { body: { id: "board-new", name: "Graphic Design" } },
    { body: { id: "pin-1" } },
  ]);
  const boardId = await resolveOrCreatePinterestBoard(fetchImpl, "at-1", {
    name: "Graphic Design",
    description: "The peak of creativity",
  });
  assert.equal(boardId, "board-new");
  assert.equal(calls[1].url, "https://api.pinterest.com/v5/boards");
  assert.equal(calls[1].init.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[1].init.body)), {
    name: "Graphic Design",
    privacy: "PUBLIC",
    description: "The peak of creativity",
  });
  const remote = await createPinterestPin(fetchImpl, "at-1", {
    boardId, title: "t", description: "d",
    link: "https://example.com", imageUrl: "https://example.com/i.jpg",
  });
  assert.equal(remote.remoteId, "pin-1");
  assert.equal(JSON.parse(String(calls[2].init.body)).board_id, "board-new");
});

test("existing board is used without a create call", async () => {
  const { calls, fetchImpl } = mockFetch([
    { body: { items: [{ id: "b1", name: "graphic design" }] } },
  ]);
  const boardId = await resolveOrCreatePinterestBoard(fetchImpl, "at-1", { name: "Graphic Design" });
  assert.equal(boardId, "b1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, undefined);
});

test("create race (409) re-lists and uses the board the other tick made", async () => {
  const { calls, fetchImpl } = mockFetch([
    { body: { items: [] } },
    { status: 409, body: { code: 17, message: "Board already exists." } },
    { body: { items: [{ id: "b-raced", name: "Graphic Design" }] } },
  ]);
  const boardId = await resolveOrCreatePinterestBoard(fetchImpl, "at-1", { name: "Graphic Design" });
  assert.equal(boardId, "b-raced");
  assert.equal(calls.length, 3);
});

test("board list asks for privacy=ALL and resolve finds a board on page 2", async () => {
  const { calls, fetchImpl } = mockFetch([
    { body: { items: [{ id: "b1", name: "Web Design" }], bookmark: "page-2" } },
    { body: { items: [{ id: "b2", name: "Graphic Design" }] } },
  ]);
  const boardId = await resolveOrCreatePinterestBoard(fetchImpl, "at-1", { name: "Graphic Design" });
  assert.equal(boardId, "b2");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    const url = new URL(call.url);
    assert.equal(url.searchParams.get("privacy"), "ALL");
    assert.equal(url.searchParams.get("page_size"), "250");
  }
  assert.equal(new URL(calls[1].url).searchParams.get("bookmark"), "page-2");
});

test("sandbox create 400 already-exists re-lists and uses the found board", async () => {
  const { calls, fetchImpl } = mockFetch([
    { body: { items: [] } },
    { status: 400, body: { code: 17, message: "Try a different name. You already have a board with this name!" } },
    { body: { items: [{ id: "b-sandbox", name: "Graphic Design" }] } },
  ]);
  const boardId = await resolveOrCreatePinterestBoard(fetchImpl, "at-1", { name: "Graphic Design" });
  assert.equal(boardId, "b-sandbox");
  assert.equal(calls.length, 3);
});

test("create 400 and board still unlistable falls back to a CompanyOS board", async () => {
  const { calls, fetchImpl } = mockFetch([
    { body: { items: [] } },
    { status: 400, body: { code: 17, message: "Try a different name. You already have a board with this name!" } },
    { body: { items: [] } },
    { body: { items: [] } },
    { body: { id: "b-fallback", name: "Graphic Design (CompanyOS)" } },
  ]);
  const boardId = await resolveOrCreatePinterestBoard(fetchImpl, "at-1", { name: "Graphic Design" });
  assert.equal(boardId, "b-fallback");
  assert.equal(calls.length, 5);
  assert.equal(calls[4].init.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[4].init.body)), {
    name: "Graphic Design (CompanyOS)",
    privacy: "PUBLIC",
  });
});

test("adapter creates the named board when missing; env board id still wins", () => {
  const adapter = read("../lib/integrations/pinterest.ts");
  assert.match(adapter, /resolveOrCreatePinterestBoard\(/);
  assert.match(adapter, /const pinned = process\.env\[`\$\{business\.envPrefix\}_BOARD_ID`\]\?\.trim\(\);\n {2}if \(pinned\) return pinned;/);
  assert.doesNotMatch(adapter, /not found for/);
});

test("every Pinterest request carries a timeout signal so a hung call cannot stall the tick", async () => {
  assert.equal(PINTEREST_REQUEST_TIMEOUT_MS, 10_000);
  const { calls, fetchImpl } = mockFetch([{ body: { username: "skymountaingraphics" } }]);
  await fetchPinterestUsername(fetchImpl, "at-1");
  assert.ok(calls[0].init.signal instanceof AbortSignal, "request must carry an AbortSignal");
});

test("a hung Pinterest request fails fast with a clear timeout error, never the token", async () => {
  const hangingFetch = ((_url: string, init: RequestInit = {}) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        const error = new Error("The operation was aborted due to timeout");
        error.name = "TimeoutError";
        reject(error);
      });
    })) as typeof fetch;
  await assert.rejects(
    createPinterestPin(
      hangingFetch,
      "at-secret-token",
      {
        boardId: "board-1",
        title: "HOA Website Design",
        description: "desc",
        link: "https://www.skymountaingraphics.com/hoa-websites/",
        imageUrl: "https://www.skymountaingraphics.com/pin.jpg",
      },
      { timeoutMs: 10 },
    ),
    (error: Error) => {
      assert.match(error.message, /Pinterest API request timed out after 10ms: POST \/pins/);
      assert.ok(!error.message.includes("at-secret-token"));
      return true;
    },
  );
});

test("tick response exposes Pinterest configured/attempted diagnostics", () => {
  const tick = read("../app/api/schedules/tick/route.ts");
  assert.match(tick, /pinterest_configured: pinterestConfigured/);
  assert.match(tick, /pinterest_attempted: pinterestAttempted/);
  assert.match(tick, /pinterestConfigured = pinterest\.configured/);
  assert.match(tick, /pinterestAttempted = pinterest\.attempted/);
});

test("dispatch errors are logged with the business slug instead of swallowed", () => {
  const adapter = read("../lib/integrations/pinterest.ts");
  assert.match(adapter, /console\.error\(`\[pinterest\] \$\{business\.slug\}/);
  assert.match(adapter, /logPinterestError\(business, "dispatch failed", error\)/);
  assert.match(adapter, /logPinterestError\(business, "stored token load\/decrypt failed", error\)/);
  // A token that fails to load/decrypt surfaces as reconnect-needed,
  // not as a silent "not connected" skip.
  assert.match(adapter, /Stored Pinterest token could not be loaded/);
  assert.doesNotMatch(adapter, /getStoredToken\(business\.slug\)\.catch\(\(\) => null\)/);
});
