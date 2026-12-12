import crypto from "crypto";
import { NextResponse } from "next/server";
import { runSchedulerKeeperPass } from "@/lib/scheduler-keeper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function verifyBearerSecret(request: Request): boolean {
  const configured = (process.env.SCHEDULER_KEEPER_SECRET ?? "").trim();
  if (configured.length < 16) return false;
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return false;
  const candidate = header.slice("Bearer ".length).trim();
  if (candidate.length !== configured.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(configured));
  } catch {
    return false;
  }
}

/**
 * Authenticated manual / external keeper webhook (e.g., 1-minute external worker or monitoring check).
 * Requires `Authorization: Bearer <SCHEDULER_KEEPER_SECRET>` (min 16 chars).
 */
export async function POST(request: Request) {
  if (!verifyBearerSecret(request)) {
    return NextResponse.json(
      { error: { code: "UNAUTHORIZED", message: "Invalid or missing keeper authorization token." } },
      { status: 401, headers: { "Cache-Control": "no-store" } }
    );
  }

  const report = await runSchedulerKeeperPass({
    trigger: "manual_api",
  });

  return NextResponse.json(report, {
    status: report.ok ? 200 : 500,
    headers: { "Cache-Control": "no-store" },
  });
}
