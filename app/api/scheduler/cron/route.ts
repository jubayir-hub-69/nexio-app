import { handleSchedule } from "@vercel/schedules";
import { runSchedulerKeeperPass } from "@/lib/scheduler-keeper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Private Vercel Schedule target (`schedule/v1beta`) configured in `vercel.json`.
 * Executes every 15 minutes with zero public URL exposure and no static CRON_SECRET needed.
 */
export const POST = handleSchedule(async (metadata) => {
  const report = await runSchedulerKeeperPass({
    trigger: "vercel_schedule",
    executionId: metadata.executionId,
  });

  console.info(
    `[nexio-payment-keeper] exec=${metadata.executionId} scheduledAt=${metadata.scheduledAt.toISOString()} due=${report.dueFound} executed=${report.executedCount} skipped=${report.skippedCount} failed=${report.failedCount} ms=${report.durationMs}${report.note ? ` note=${report.note}` : ""}`
  );
});
