import { ethers } from "ethers";
import arcMainnetDeployment from "@/deployments/arc-mainnet.json";
import { withArcRpc } from "@/lib/rpc";

type DeploymentJson = {
  contracts?: Record<string, string>;
  transactions?: Record<string, string>;
};

const deployment = arcMainnetDeployment as DeploymentJson;

function pickOptionalAddress(primary: string | undefined, fallback: string | undefined): string {
  const first = (primary || "").trim();
  if (ethers.isAddress(first)) return ethers.getAddress(first);
  const second = (fallback || "").trim();
  if (ethers.isAddress(second)) return ethers.getAddress(second);
  return "";
}

export const SCHEDULER_CONTRACT_ADDRESS = pickOptionalAddress(
  process.env.NEXT_PUBLIC_SCHEDULER_ADDRESS,
  deployment.contracts?.NexioScheduler
);

export const SCHEDULER_DEPLOY_TX = deployment.transactions?.NexioScheduler ?? "";

export function isSchedulerAddressConfigured(address = SCHEDULER_CONTRACT_ADDRESS): boolean {
  return Boolean(address && ethers.isAddress(address));
}

export const SCHEDULER_MAX_RECIPIENTS = 50;
export const SCHEDULER_MAX_ACTIVE_PER_SENDER = 100;
export const SCHEDULER_MAX_LABEL_BYTES = 64;
export const SCHEDULER_MAX_KEEPER_FEE_BPS = 500;
export const SCHEDULER_MIN_LEAD_TIME_SECONDS = 30;

export const SCHEDULE_CADENCE = {
  Once: 0,
  Daily: 1,
  Weekly: 2,
  BiWeekly: 3,
  Monthly: 4,
} as const;
export type ScheduleCadenceCode = (typeof SCHEDULE_CADENCE)[keyof typeof SCHEDULE_CADENCE];

export const SCHEDULE_FUNDING_MODE = {
  Escrow: 0,
  Allowance: 1,
} as const;
export type ScheduleFundingModeCode =
  (typeof SCHEDULE_FUNDING_MODE)[keyof typeof SCHEDULE_FUNDING_MODE];

export const SCHEDULE_STATUS = {
  Active: 0,
  Paused: 1,
  Completed: 2,
  Cancelled: 3,
} as const;
export type ScheduleStatusCode = (typeof SCHEDULE_STATUS)[keyof typeof SCHEDULE_STATUS];

export const SCHEDULER_EXEC_REASON = {
  Ok: 0,
  NotFound: 1,
  NotActive: 2,
  NotDue: 3,
  MaxReached: 4,
  InsufficientEscrow: 5,
  InsufficientBalance: 6,
  InsufficientAllowance: 7,
} as const;

export const NEXIO_SCHEDULER_ABI = [
  "function MAX_RECIPIENTS_PER_SCHEDULE() external view returns (uint256)",
  "function MAX_ACTIVE_SCHEDULES_PER_SENDER() external view returns (uint256)",
  "function MAX_LABEL_BYTES() external view returns (uint256)",
  "function MIN_LEAD_TIME_SECONDS() external view returns (uint256)",
  "function MAX_KEEPER_FEE_BPS() external view returns (uint256)",
  "function nextScheduleId() external view returns (uint256)",
  "function activeScheduleCountBySender(address) external view returns (uint256)",
  "function getTotalScheduleCount() external view returns (uint256)",
  "function getActiveScheduleCount() external view returns (uint256)",
  "function getSenderScheduleIds(address sender) external view returns (uint256[])",
  "function getRecipientScheduleIds(address recipient) external view returns (uint256[])",
  "function canExecute(uint256 scheduleId) external view returns (bool executable, uint8 reasonCode)",
  "function getDueScheduleIds(uint256 cursor, uint256 limit) external view returns (uint256[] dueIds, uint256 nextCursor)",
  "function previewUpcomingTimestamps(uint256 scheduleId, uint256 count) external view returns (uint64[])",
  "function addCalendarMonths(uint64 baseTimestamp, uint32 monthsToAdd) external pure returns (uint64)",
  "function getSchedule(uint256 scheduleId) external view returns (tuple(tuple(uint256 id, address sender, address token, uint256 totalAmountPerCycle, uint256 keeperFee, uint256 escrowBalance, uint64 createdAt, uint64 firstExecutionTime, uint64 nextExecutionTime, uint64 lastExecutedAt, uint32 maxExecutions, uint32 executedCount, uint32 cycleIndex, uint16 anchorYear, uint8 anchorMonth, uint8 anchorDay, uint32 anchorTimeOfDay, uint8 cadence, uint8 fundingMode, uint8 status, string label) schedule, address[] recipients, uint256[] amounts, bool isDueNow, bool isExecutableNow, uint8 execReason))",
  "function getSchedulesBatch(uint256[] scheduleIds) external view returns (tuple(tuple(uint256 id, address sender, address token, uint256 totalAmountPerCycle, uint256 keeperFee, uint256 escrowBalance, uint64 createdAt, uint64 firstExecutionTime, uint64 nextExecutionTime, uint64 lastExecutedAt, uint32 maxExecutions, uint32 executedCount, uint32 cycleIndex, uint16 anchorYear, uint8 anchorMonth, uint8 anchorDay, uint32 anchorTimeOfDay, uint8 cadence, uint8 fundingMode, uint8 status, string label) schedule, address[] recipients, uint256[] amounts, bool isDueNow, bool isExecutableNow, uint8 execReason)[])",
  "function createSchedule(tuple(address token, address[] recipients, uint256[] amounts, uint64 firstExecutionTime, uint8 cadence, uint32 maxExecutions, uint8 fundingMode, uint32 initialFundedCycles, uint256 keeperFee, string label) params) external returns (uint256 scheduleId)",
  "function fundSchedule(uint256 scheduleId, uint32 additionalCycles) external",
  "function executeSchedule(uint256 scheduleId) external",
  "function executeDueBatch(uint256[] scheduleIds) external returns (uint256 executedCount)",
  "function pauseSchedule(uint256 scheduleId) external",
  "function resumeSchedule(uint256 scheduleId, bool skipMissedCycles) external",
  "function cancelSchedule(uint256 scheduleId) external",
  "event ScheduleCreated(uint256 indexed scheduleId, address indexed sender, address indexed token, uint256 totalAmountPerCycle, uint256 keeperFee, uint256 initialEscrowDeposit, uint64 firstExecutionTime, uint32 maxExecutions, uint8 cadence, uint8 fundingMode, uint256 recipientCount, string label)",
  "event ScheduleFunded(uint256 indexed scheduleId, address indexed funder, address indexed token, uint256 amountAdded, uint256 newEscrowBalance)",
  "event ScheduleExecuted(uint256 indexed scheduleId, address indexed sender, address indexed executor, address token, uint32 executionNumber, uint256 totalPaid, uint256 keeperFeePaid, uint64 executedAt, uint64 nextExecutionTime, uint8 newStatus)",
  "event SchedulePaused(uint256 indexed scheduleId, address indexed sender, uint64 timestamp)",
  "event ScheduleResumed(uint256 indexed scheduleId, address indexed sender, uint64 nextExecutionTime, uint32 skippedCycles, uint64 timestamp)",
  "event ScheduleCancelled(uint256 indexed scheduleId, address indexed sender, address indexed token, uint256 refundedEscrow, uint64 timestamp)",
  "event BatchExecutionSkipped(uint256 indexed scheduleId, uint8 reasonCode)",
] as const;

export type OnChainScheduleRecord = {
  id: bigint;
  sender: string;
  token: string;
  totalAmountPerCycle: bigint;
  keeperFee: bigint;
  escrowBalance: bigint;
  createdAt: number;
  firstExecutionTime: number;
  nextExecutionTime: number;
  lastExecutedAt: number;
  maxExecutions: number;
  executedCount: number;
  cycleIndex: number;
  anchorYear: number;
  anchorMonth: number;
  anchorDay: number;
  anchorTimeOfDay: number;
  cadence: ScheduleCadenceCode;
  fundingMode: ScheduleFundingModeCode;
  status: ScheduleStatusCode;
  label: string;
  recipients: string[];
  amounts: bigint[];
  isDueNow: boolean;
  isExecutableNow: boolean;
  execReason: number;
};

export function cadenceLabel(cadence: ScheduleCadenceCode): string {
  switch (cadence) {
    case SCHEDULE_CADENCE.Once:
      return "One-Time";
    case SCHEDULE_CADENCE.Daily:
      return "Daily";
    case SCHEDULE_CADENCE.Weekly:
      return "Weekly";
    case SCHEDULE_CADENCE.BiWeekly:
      return "Bi-Weekly";
    case SCHEDULE_CADENCE.Monthly:
      return "Monthly";
    default:
      return "Custom";
  }
}

export function fundingModeLabel(mode: ScheduleFundingModeCode): string {
  return mode === SCHEDULE_FUNDING_MODE.Escrow ? "Pre-Funded Escrow" : "Treasury Allowance";
}

export function statusLabel(status: ScheduleStatusCode): string {
  switch (status) {
    case SCHEDULE_STATUS.Active:
      return "Active";
    case SCHEDULE_STATUS.Paused:
      return "Paused";
    case SCHEDULE_STATUS.Completed:
      return "Completed";
    case SCHEDULE_STATUS.Cancelled:
      return "Cancelled";
    default:
      return "Unknown";
  }
}

export function execReasonMessage(reason: number): string {
  switch (reason) {
    case SCHEDULER_EXEC_REASON.Ok:
      return "Ready to execute on-chain";
    case SCHEDULER_EXEC_REASON.NotDue:
      return "Waiting for scheduled timestamp";
    case SCHEDULER_EXEC_REASON.NotActive:
      return "Schedule is not active";
    case SCHEDULER_EXEC_REASON.MaxReached:
      return "All scheduled cycles completed";
    case SCHEDULER_EXEC_REASON.InsufficientEscrow:
      return "Escrow balance empty — top up cycles to execute";
    case SCHEDULER_EXEC_REASON.InsufficientBalance:
      return "Sender wallet balance below next cycle total";
    case SCHEDULER_EXEC_REASON.InsufficientAllowance:
      return "Sender token allowance below next cycle total";
    default:
      return "Not executable";
  }
}

type RawScheduleView = {
  schedule: {
    id: bigint;
    sender: string;
    token: string;
    totalAmountPerCycle: bigint;
    keeperFee: bigint;
    escrowBalance: bigint;
    createdAt: bigint;
    firstExecutionTime: bigint;
    nextExecutionTime: bigint;
    lastExecutedAt: bigint;
    maxExecutions: bigint;
    executedCount: bigint;
    cycleIndex: bigint;
    anchorYear: bigint;
    anchorMonth: bigint;
    anchorDay: bigint;
    anchorTimeOfDay: bigint;
    cadence: bigint;
    fundingMode: bigint;
    status: bigint;
    label: string;
  };
  recipients: string[];
  amounts: bigint[];
  isDueNow: boolean;
  isExecutableNow: boolean;
  execReason: bigint;
};

function parseScheduleView(raw: RawScheduleView): OnChainScheduleRecord | null {
  if (!raw || !raw.schedule || BigInt(raw.schedule.id) === 0n) return null;
  const s = raw.schedule;
  return {
    id: BigInt(s.id),
    sender: ethers.getAddress(s.sender),
    token: ethers.getAddress(s.token),
    totalAmountPerCycle: BigInt(s.totalAmountPerCycle),
    keeperFee: BigInt(s.keeperFee),
    escrowBalance: BigInt(s.escrowBalance),
    createdAt: Number(s.createdAt),
    firstExecutionTime: Number(s.firstExecutionTime),
    nextExecutionTime: Number(s.nextExecutionTime),
    lastExecutedAt: Number(s.lastExecutedAt),
    maxExecutions: Number(s.maxExecutions),
    executedCount: Number(s.executedCount),
    cycleIndex: Number(s.cycleIndex),
    anchorYear: Number(s.anchorYear),
    anchorMonth: Number(s.anchorMonth),
    anchorDay: Number(s.anchorDay),
    anchorTimeOfDay: Number(s.anchorTimeOfDay),
    cadence: Number(s.cadence) as ScheduleCadenceCode,
    fundingMode: Number(s.fundingMode) as ScheduleFundingModeCode,
    status: Number(s.status) as ScheduleStatusCode,
    label: String(s.label ?? ""),
    recipients: (raw.recipients ?? []).map((r) => ethers.getAddress(r)),
    amounts: (raw.amounts ?? []).map((a) => BigInt(a)),
    isDueNow: Boolean(raw.isDueNow),
    isExecutableNow: Boolean(raw.isExecutableNow),
    execReason: Number(raw.execReason),
  };
}

export async function fetchWalletSchedules(
  wallet: string,
  options?: { signal?: AbortSignal; schedulerAddress?: string }
): Promise<{ outgoing: OnChainScheduleRecord[]; incoming: OnChainScheduleRecord[] }> {
  const addr = options?.schedulerAddress ?? SCHEDULER_CONTRACT_ADDRESS;
  if (!isSchedulerAddressConfigured(addr) || !ethers.isAddress(wallet)) {
    return { outgoing: [], incoming: [] };
  }
  const cleanWallet = ethers.getAddress(wallet);

  return withArcRpc(
    async (provider) => {
      const code = await provider.getCode(addr);
      if (!code || code === "0x") {
        return { outgoing: [], incoming: [] };
      }
      const contract = new ethers.Contract(addr, NEXIO_SCHEDULER_ABI, provider);
      const [senderIdsRaw, recipientIdsRaw] = (await Promise.all([
        contract.getSenderScheduleIds(cleanWallet) as Promise<bigint[]>,
        contract.getRecipientScheduleIds(cleanWallet) as Promise<bigint[]>,
      ])) as [bigint[], bigint[]];

      const fetchBatch = async (ids: bigint[]): Promise<OnChainScheduleRecord[]> => {
        if (ids.length === 0) return [];
        const uniqueNewestFirst = [...ids].reverse().slice(0, 100);
        const views = (await contract.getSchedulesBatch(uniqueNewestFirst)) as RawScheduleView[];
        return views
          .map(parseScheduleView)
          .filter((item): item is OnChainScheduleRecord => item !== null);
      };

      const [outgoing, incoming] = await Promise.all([
        fetchBatch(senderIdsRaw),
        fetchBatch(recipientIdsRaw),
      ]);

      return { outgoing, incoming };
    },
    { signal: options?.signal }
  );
}

// ============================================================================
// Temporal API Calendar & Timezone Helpers (with Safari Polyfill Fallback)
// ============================================================================

export type TemporalNamespace = typeof import("temporal-polyfill").Temporal;

let cachedTemporal: TemporalNamespace | null = null;

/**
 * Loads the native Temporal API when available (Chrome 144+, Edge 144+, Firefox 139+),
 * and conditionally imports `temporal-polyfill` only when `globalThis.Temporal` is absent.
 */
export async function ensureTemporal(): Promise<TemporalNamespace> {
  if (cachedTemporal) return cachedTemporal;
  const g = globalThis as unknown as { Temporal?: TemporalNamespace };
  if (typeof g.Temporal !== "undefined" && g.Temporal?.ZonedDateTime && g.Temporal?.PlainDate) {
    cachedTemporal = g.Temporal;
    return cachedTemporal;
  }
  const poly = await import("temporal-polyfill");
  g.Temporal = poly.Temporal;
  cachedTemporal = poly.Temporal;
  return cachedTemporal;
}

export const COMMON_IANA_TIMEZONES: readonly string[] = [
  "UTC",
  "Asia/Dhaka",
  "America/New_York",
  "America/Los_Angeles",
  "America/Chicago",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "Asia/Dubai",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Sydney",
] as const;

export function detectBrowserTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && typeof tz === "string" && tz.includes("/")) return tz;
    if (tz === "UTC") return "UTC";
  } catch {
    // Fallback below
  }
  return "UTC";
}

export type ResolvedScheduleInstant = {
  epochSeconds: number;
  hasDstConflict: boolean;
  localFormatted: string;
  utcFormatted: string;
  previewOccurrences: Array<{
    cycle: number;
    epochSeconds: number;
    localFormatted: string;
    utcFormatted: string;
  }>;
};

/**
 * Resolves a calendar date (`YYYY-MM-DD`), wall-clock time (`HH:MM`), and IANA timezone
 * into an exact UTC Unix timestamp using Temporal.ZonedDateTime with DST conflict detection,
 * plus a preview of upcoming occurrences matching NexioScheduler's on-chain calendar math.
 */
export function resolveScheduledInstantWithTemporal(
  temporal: TemporalNamespace,
  input: {
    dateStr: string;
    timeStr: string;
    timeZone: string;
    cadence: ScheduleCadenceCode;
    maxExecutions: number;
    previewCount?: number;
  }
): ResolvedScheduleInstant | null {
  const { dateStr, timeStr, timeZone, cadence, maxExecutions } = input;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !/^\d{2}:\d{2}$/.test(timeStr)) {
    return null;
  }

  const inputStr = `${dateStr}T${timeStr}[${timeZone}]`;

  let hasDstConflict = false;
  try {
    temporal.ZonedDateTime.from(inputStr, { disambiguation: "reject" });
  } catch (err) {
    if (err instanceof RangeError) {
      hasDstConflict = true;
    } else {
      return null;
    }
  }

  let firstZdt: ReturnType<TemporalNamespace["ZonedDateTime"]["from"]>;
  try {
    firstZdt = temporal.ZonedDateTime.from(inputStr, { disambiguation: "compatible" });
  } catch {
    return null;
  }

  const firstEpochSeconds = Math.floor(firstZdt.epochMilliseconds / 1000);
  const firstUtcZdt = firstZdt.withTimeZone("UTC");

  const fmtLocal = (zdt: typeof firstZdt) =>
    zdt.toLocaleString("en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    });

  const fmtUtc = (zdt: typeof firstZdt) =>
    zdt.withTimeZone("UTC").toLocaleString("en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZoneName: "short",
    });

  const targetCount = Math.min(
    input.previewCount ?? 4,
    cadence === SCHEDULE_CADENCE.Once ? 1 : maxExecutions > 0 ? maxExecutions : 4
  );

  // Mirror on-chain anchor behavior: Monthly advances exact UTC Gregorian calendar date
  // via Temporal.PlainDate.add({ months }, { overflow: 'constrain' })
  const utcAnchorDate = firstUtcZdt.toPlainDate();
  const utcAnchorTime = firstUtcZdt.toPlainTime();

  const previewOccurrences: ResolvedScheduleInstant["previewOccurrences"] = [];
  for (let i = 0; i < targetCount; i++) {
    let occurrenceUtc: typeof firstZdt;
    if (i === 0) {
      occurrenceUtc = firstUtcZdt;
    } else if (cadence === SCHEDULE_CADENCE.Daily) {
      occurrenceUtc = firstUtcZdt.add({ hours: 24 * i });
    } else if (cadence === SCHEDULE_CADENCE.Weekly) {
      occurrenceUtc = firstUtcZdt.add({ hours: 24 * 7 * i });
    } else if (cadence === SCHEDULE_CADENCE.BiWeekly) {
      occurrenceUtc = firstUtcZdt.add({ hours: 24 * 14 * i });
    } else if (cadence === SCHEDULE_CADENCE.Monthly) {
      const nextPlainDate = utcAnchorDate.add({ months: i }, { overflow: "constrain" });
      occurrenceUtc = nextPlainDate.toPlainDateTime(utcAnchorTime).toZonedDateTime("UTC");
    } else {
      break;
    }

    const occLocal = occurrenceUtc.withTimeZone(timeZone);
    previewOccurrences.push({
      cycle: i + 1,
      epochSeconds: Math.floor(occurrenceUtc.epochMilliseconds / 1000),
      localFormatted: fmtLocal(occLocal),
      utcFormatted: fmtUtc(occurrenceUtc),
    });
  }

  return {
    epochSeconds: firstEpochSeconds,
    hasDstConflict,
    localFormatted: fmtLocal(firstZdt),
    utcFormatted: fmtUtc(firstUtcZdt),
    previewOccurrences,
  };
}

/**
 * Computes default date/time presets using Temporal PlainDate + ZonedDateTime
 * (e.g. "1st of Next Month at 09:00" in the user's selected IANA timezone).
 */
export function computePresetDateTime(
  temporal: TemporalNamespace,
  preset: "first_next_month" | "fifteenth_next" | "tomorrow_9am" | "in_one_hour",
  timeZone: string
): { dateStr: string; timeStr: string } {
  const nowZdt = temporal.Now.zonedDateTimeISO(timeZone);
  const today = nowZdt.toPlainDate();

  if (preset === "in_one_hour") {
    const plus1h = nowZdt.add({ hours: 1 });
    return {
      dateStr: plus1h.toPlainDate().toString(),
      timeStr: `${String(plus1h.hour).padStart(2, "0")}:${String(plus1h.minute).padStart(2, "0")}`,
    };
  }

  if (preset === "tomorrow_9am") {
    const tmrw = today.add({ days: 1 });
    return {
      dateStr: tmrw.toString(),
      timeStr: "09:00",
    };
  }

  if (preset === "fifteenth_next") {
    const candidate = today.day < 15 ? today.with({ day: 15 }) : today.add({ months: 1 }).with({ day: 15 });
    return {
      dateStr: candidate.toString(),
      timeStr: "09:00",
    };
  }

  // "first_next_month": 1st of next month at 09:00 (exact company payroll use-case!)
  const firstNext = today.add({ months: 1 }).with({ day: 1 });
  return {
    dateStr: firstNext.toString(),
    timeStr: "09:00",
  };
}
