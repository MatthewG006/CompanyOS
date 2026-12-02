import { NextResponse } from "next/server";
import { databaseUnavailable } from "@/lib/api-errors";
import { databaseAvailable } from "@/lib/db";
import { getSalesProspectsData } from "@/lib/data";

export const dynamic = "force-dynamic";

function authorized(request: Request) {
  if (process.env.NODE_ENV === "production" && request.headers.get("x-companyos-owner-authenticated") === "true") return true;
  const expected = process.env.COMPANYOS_ADMIN_TOKEN;
  if (!expected) return process.env.NODE_ENV !== "production";
  return request.headers.get("authorization") === `Bearer ${expected}`
    || request.headers.get("x-companyos-admin-token") === expected;
}

function denied() {
  return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
}

export async function GET(request: Request) {
  if (!authorized(request)) return denied();
  if (!(await databaseAvailable())) return databaseUnavailable();
  const data = await getSalesProspectsData();
  return NextResponse.json({ prospects: data.prospects, source: data.source }, { headers: { "Cache-Control": "no-store" } });
}
