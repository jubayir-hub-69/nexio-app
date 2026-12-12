import { NextResponse } from "next/server";
import { getSchedulerKeeperHealth } from "@/lib/scheduler-keeper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const health = await getSchedulerKeeperHealth();
    return NextResponse.json(health, {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    console.error("Scheduler status error:", error);
    return NextResponse.json(
      {
        error: {
          code: "SCHEDULER_STATUS_UNAVAILABLE",
          message: "Could not read NexioScheduler live status from Arc Mainnet.",
        },
      },
      { status: 502, headers: { "Cache-Control": "no-store" } }
    );
  }
}
