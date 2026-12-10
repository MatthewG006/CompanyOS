import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { databaseAvailable } from "@/lib/db";
import { verifySignedState } from "@/lib/integrations/oauth-state";
import { connectPinterest, pinterestBusiness, pinterestConfigured } from "@/lib/integrations/pinterest";

export const dynamic = "force-dynamic";

function redirectHome(request: Request, result: "success" | "error", message?: string) {
  const url = new URL("/communications", request.url);
  url.searchParams.set("pinterest", result);
  if (message) url.searchParams.set("message", message.slice(0, 180));
  return NextResponse.redirect(url);
}

export async function GET(request: Request) {
  if (!pinterestConfigured() || !(await databaseAvailable())) {
    return redirectHome(request, "error", "Pinterest OAuth or database is not configured.");
  }
  const params = new URL(request.url).searchParams;
  const code = params.get("code");
  const state = params.get("state");
  const error = params.get("error");
  if (error) return redirectHome(request, "error", `Pinterest returned ${error}.`);
  const cookieStore = await cookies();
  const [expectedState, slug] = (cookieStore.get("companyos_pinterest_oauth_state")?.value ?? "").split("|");
  const business = slug ? pinterestBusiness(slug) : null;
  if (!code || !state || !expectedState || state !== expectedState || !verifySignedState(state) || !business) {
    return redirectHome(request, "error", "Pinterest OAuth state validation failed.");
  }
  try {
    await connectPinterest(business, code);
    const response = redirectHome(request, "success", `${business.label} Pinterest connected.`);
    response.cookies.delete("companyos_pinterest_oauth_state");
    return response;
  } catch (err) {
    return redirectHome(request, "error", err instanceof Error ? err.message : "Pinterest connection failed.");
  }
}
