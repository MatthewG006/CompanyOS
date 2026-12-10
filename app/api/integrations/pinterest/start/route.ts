import { NextResponse } from "next/server";
import { createSignedState } from "@/lib/integrations/oauth-state";
import { buildPinterestConnectUrl, pinterestBusiness, pinterestConfigured } from "@/lib/integrations/pinterest";

export const dynamic = "force-dynamic";

// Start (or restart) the Pinterest OAuth flow for one business.
// Reconnect is always available — unlike the Google card, this route
// is linked regardless of the connection's current status, so an
// errored or expired connection can always be repaired here.
export async function GET(request: Request) {
  const slug = new URL(request.url).searchParams.get("project") ?? "";
  const business = pinterestBusiness(slug);
  if (!business) {
    return NextResponse.json({ error: "Unknown Pinterest business. Use ?project=sky-mountain-graphics or ?project=sky-mountain-cloud." }, { status: 400 });
  }
  if (!pinterestConfigured()) {
    return NextResponse.json({ error: "Pinterest OAuth is not configured. Add PINTEREST_APP_ID, PINTEREST_APP_SECRET, APP_URL and COMPANYOS_ENCRYPTION_KEY." }, { status: 503 });
  }
  const state = createSignedState();
  const response = NextResponse.redirect(buildPinterestConnectUrl(state));
  // The cookie carries which business this flow belongs to; the state
  // value itself is what Pinterest echoes back and what we verify.
  response.cookies.set("companyos_pinterest_oauth_state", `${state}|${business.slug}`, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 600,
    path: "/",
  });
  return response;
}
