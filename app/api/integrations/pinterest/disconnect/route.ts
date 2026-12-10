import { NextResponse } from "next/server";
import { databaseAvailable } from "@/lib/db";
import { disconnectPinterest, pinterestBusiness } from "@/lib/integrations/pinterest";

export const dynamic = "force-dynamic";

// Owner-authenticated by the proxy like every non-public API route.
export async function POST(request: Request) {
  if (!(await databaseAvailable())) {
    return NextResponse.json({ error: "Database is not available." }, { status: 503 });
  }
  let slug = "";
  try {
    const body = (await request.json()) as { project?: string };
    slug = body.project ?? "";
  } catch {
    // Fall through to the unknown-business error below.
  }
  const business = pinterestBusiness(slug);
  if (!business) {
    return NextResponse.json({ error: "Unknown Pinterest business." }, { status: 400 });
  }
  await disconnectPinterest(business);
  return NextResponse.json({ ok: true, project: business.slug });
}
