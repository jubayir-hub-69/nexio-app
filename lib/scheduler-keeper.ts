import { ethers } from "ethers";
import { metric } from "@vercel/functions";
import { ARC_CHAIN_ID, ARC_EXPLORER } from "@/lib/contracts";
import { withArcRpc } from "@/lib/rpc";
import {
  NEXIO_SCHEDULER_ABI,
  SCHEDULER_CONTRACT_ADDRESS,
  isSchedulerAddressConfigured,
} from "@/lib/scheduler";

if (typeof window !== "undefined") {
  throw new Error("lib/scheduler-keeper.ts is strictly server-only.");
}

const MAX_SCAN_ACTIVE = 500;
const SCAN_PAGE_SIZE = 50;
const MAX_EXECUTIONS_PER_RUN = 15;
const LOW_GAS_THRESHOLD_WEI = ethers.parseUnits("0.05", 18);
const MIN_TX_GAS_BALANCE_WEI = ethers.parseUnits("0.001", 18);

function normalizePrivateKey(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  const prefixed = /^[0-9a-fA-F]{64}$/.test(trimmed) ? `0x${trimmed}` : trimmed;
  return /^0x[0-9a-fA-F]{64}$/.test(prefixed) ? prefixed : null;
}

export function getKeeperAddressFromEnv(): string | null {
  const key = normalizePrivateKey(process.env.SCHEDULER_KEEPER_PRIVATE_KEY);
  if (!key) return null;
  try {
    return new ethers.Wallet(key).address;
  } catch {
    return null;
  }
}

export type SchedulerKeeperHealth = {
  chainId: number;
  schedulerAddress: string;
  contractConfigured: boolean;
  contractDeployed: boolean;
  keeperConfigured: boolean;
  keeperAddress: string | null;
  keeperGasBalanceUsdc: string | null;
  keeperLowGas: boolean;
  activeSchedules: number;
  totalSchedules: number;
  dueSchedulesCount: number;
  chainTimestamp: number;
  cadenceLabel: string;
};

export async function getSchedulerKeeperHealth(): Promise<SchedulerKeeperHealth> {
  const addr = SCHEDULER_CONTRACT_ADDRESS;
  const contractConfigured = isSchedulerAddressConfigured(addr);
  const keeperAddress = getKeeperAddressFromEnv();
  const keeperConfigured = keeperAddress !== null;

  if (!contractConfigured) {
    return {
      chainId: ARC_CHAIN_ID,
      schedulerAddress: "",
      contractConfigured: false,
      contractDeployed: false,
      keeperConfigured,
      keeperAddress,
      keeperGasBalanceUsdc: null,
      keeperLowGas: false,
      activeSchedules: 0,
      totalSchedules: 0,
      dueSchedulesCount: 0,
      chainTimestamp: Math.floor(Date.now() / 1000),
      cadenceLabel: "Every 15 min (Vercel Schedule)",
    };
  }

  return withArcRpc(async (provider) => {
    const [code, latestBlock, keeperBal] = await Promise.all([
      provider.getCode(addr),
      provider.getBlock("latest"),
      keeperAddress ? provider.getBalance(keeperAddress) : Promise.resolve(null),
    ]);

    const contractDeployed = Boolean(code && code !== "0x");
    const chainTimestamp = latestBlock?.timestamp ?? Math.floor(Date.now() / 1000);
    const keeperGasBalanceUsdc =
      keeperBal !== null ? Number(ethers.formatUnits(keeperBal, 18)).toFixed(4) : null;
    const keeperLowGas = keeperBal !== null ? keeperBal < LOW_GAS_THRESHOLD_WEI : false;

    if (!contractDeployed) {
      return {
        chainId: ARC_CHAIN_ID,
        schedulerAddress: addr,
        contractConfigured: true,
        contractDeployed: false,
        keeperConfigured,
        keeperAddress,
        keeperGasBalanceUsdc,
        keeperLowGas,
        activeSchedules: 0,
        totalSchedules: 0,
        dueSchedulesCount: 0,
        chainTimestamp,
        cadenceLabel: "Every 15 min (Vercel Schedule)",
      };
    }

    const contract = new ethers.Contract(addr, NEXIO_SCHEDULER_ABI, provider);
    const [activeCountRaw, totalCountRaw] = (await Promise.all([
      contract.getActiveScheduleCount() as Promise<bigint>,
      contract.getTotalScheduleCount() as Promise<bigint>,
    ])) as [bigint, bigint];

    const activeSchedules = Number(activeCountRaw);
    const totalSchedules = Number(totalCountRaw);

    let dueSchedulesCount = 0;
    let cursor = 0;
    const scanCap = Math.min(activeSchedules, MAX_SCAN_ACTIVE);
    while (cursor < scanCap) {
      const [dueIds, nextCursor] = (await contract.getDueScheduleIds(
        cursor,
        SCAN_PAGE_SIZE
      )) as [bigint[], bigint];
      dueSchedulesCount += dueIds.length;
      const nextNum = Number(nextCursor);
      if (nextNum <= cursor) break;
      cursor = nextNum;
    }

    return {
      chainId: ARC_CHAIN_ID,
      schedulerAddress: addr,
      contractConfigured: true,
      contractDeployed: true,
      keeperConfigured,
      keeperAddress,
      keeperGasBalanceUsdc,
      keeperLowGas,
      activeSchedules,
      totalSchedules,
      dueSchedulesCount,
      chainTimestamp,
      cadenceLabel: "Every 15 min (Vercel Schedule)",
    };
  });
}

export type KeeperExecutionItem = {
  scheduleId: string;
  outcome: "executed" | "skipped" | "failed";
  txHash?: string;
  explorerUrl?: string;
  reason?: string;
};

export type KeeperRunReport = {
  ok: boolean;
  trigger: string;
  executionId?: string;
  schedulerAddress: string;
  keeperAddress: string | null;
  scannedActive: number;
  dueFound: number;
  executedCount: number;
  skippedCount: number;
  failedCount: number;
  durationMs: number;
  items: KeeperExecutionItem[];
  note?: string;
};

export async function runSchedulerKeeperPass(options: {
  trigger: "vercel_schedule" | "manual_api" | "cli";
  executionId?: string;
  maxExecutions?: number;
}): Promise<KeeperRunReport> {
  const startedAt = performance.now();
  const maxExec = Math.max(1, Math.min(options.maxExecutions ?? MAX_EXECUTIONS_PER_RUN, 25));
  const addr = SCHEDULER_CONTRACT_ADDRESS;
  const keeperKey = normalizePrivateKey(process.env.SCHEDULER_KEEPER_PRIVATE_KEY);

  if (!isSchedulerAddressConfigured(addr)) {
    const durationMs = Math.round(performance.now() - startedAt);
    metric("scheduler.keeper.run", 1, { outcome: "unconfigured_contract", trigger: options.trigger });
    metric("scheduler.keeper.duration_ms", durationMs, { trigger: options.trigger });
    return {
      ok: false,
      trigger: options.trigger,
      executionId: options.executionId,
      schedulerAddress: "",
      keeperAddress: getKeeperAddressFromEnv(),
      scannedActive: 0,
      dueFound: 0,
      executedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      durationMs,
      items: [],
      note: "NEXT_PUBLIC_SCHEDULER_ADDRESS is not configured.",
    };
  }

  if (!keeperKey) {
    const durationMs = Math.round(performance.now() - startedAt);
    metric("scheduler.keeper.run", 1, { outcome: "unconfigured_keeper", trigger: options.trigger });
    metric("scheduler.keeper.duration_ms", durationMs, { trigger: options.trigger });
    return {
      ok: false,
      trigger: options.trigger,
      executionId: options.executionId,
      schedulerAddress: addr,
      keeperAddress: null,
      scannedActive: 0,
      dueFound: 0,
      executedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      durationMs,
      items: [],
      note: "SCHEDULER_KEEPER_PRIVATE_KEY is not configured on the server.",
    };
  }

  const items: KeeperExecutionItem[] = [];
  let scannedActive = 0;
  let dueIdsAll: bigint[] = [];
  let keeperAddress = "";

  try {
    const report = await withArcRpc(async (provider) => {
      const code = await provider.getCode(addr);
      if (!code || code === "0x") {
        return {
          notDeployed: true as const,
          keeperAddress: new ethers.Wallet(keeperKey).address,
        };
      }

      const signer = new ethers.Wallet(keeperKey, provider);
      keeperAddress = signer.address;

      const [keeperBal, activeCountRaw] = await Promise.all([
        provider.getBalance(signer.address),
        new ethers.Contract(addr, NEXIO_SCHEDULER_ABI, provider).getActiveScheduleCount() as Promise<bigint>,
      ]);

      const readContract = new ethers.Contract(addr, NEXIO_SCHEDULER_ABI, provider);
      const writeContract = new ethers.Contract(addr, NEXIO_SCHEDULER_ABI, signer);
      const activeTotal = Number(activeCountRaw);
      const scanCap = Math.min(activeTotal, MAX_SCAN_ACTIVE);

      let cursor = 0;
      const discovered: bigint[] = [];
      while (cursor < scanCap && discovered.length < maxExec) {
        const [pageDue, nextCursor] = (await readContract.getDueScheduleIds(
          cursor,
          SCAN_PAGE_SIZE
        )) as [bigint[], bigint];
        for (const id of pageDue) {
          discovered.push(id);
          if (discovered.length >= maxExec) break;
        }
        const nextNum = Number(nextCursor);
        scannedActive = nextNum;
        if (nextNum <= cursor) break;
        cursor = nextNum;
      }

      dueIdsAll = discovered;
      if (discovered.length === 0) {
        return { notDeployed: false as const, lowGas: false as const, keeperAddress };
      }

      if (keeperBal < MIN_TX_GAS_BALANCE_WEI) {
        return { notDeployed: false as const, lowGas: true as const, keeperAddress };
      }

      const fee = await provider.getFeeData();
      const floor = ethers.parseUnits("20", "gwei");
      const maxFeePerGas = fee.maxFeePerGas && fee.maxFeePerGas > floor ? fee.maxFeePerGas : floor;
      const maxPriorityFeePerGas =
        fee.maxPriorityFeePerGas && fee.maxPriorityFeePerGas > 0n
          ? fee.maxPriorityFeePerGas
          : ethers.parseUnits("1", "gwei");

      for (const scheduleId of discovered) {
        const idStr = scheduleId.toString();
        try {
          // Pre-simulate execution via staticCall so a concurrent keeper or broken token never wastes gas
          await writeContract.executeSchedule.staticCall(scheduleId);
          const estGas = await writeContract.executeSchedule.estimateGas(scheduleId);
          const gasLimit = (estGas * 125n) / 100n + 20_000n;

          const tx = (await writeContract.executeSchedule(scheduleId, {
            gasLimit,
            maxFeePerGas,
            maxPriorityFeePerGas,
          })) as ethers.TransactionResponse;

          const receipt = await tx.wait(1);
          if (!receipt || receipt.status !== 1) {
            items.push({
              scheduleId: idStr,
              outcome: "failed",
              txHash: tx.hash,
              explorerUrl: `${ARC_EXPLORER}/tx/${tx.hash}`,
              reason: "Transaction reverted on-chain.",
            });
          } else {
            items.push({
              scheduleId: idStr,
              outcome: "executed",
              txHash: receipt.hash,
              explorerUrl: `${ARC_EXPLORER}/tx/${receipt.hash}`,
            });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Execution simulation failed";
          // If already executed by another run or not due anymore, classify cleanly as skipped
          if (/Schedule not yet due|Schedule not active|Max executions reached/i.test(msg)) {
            items.push({
              scheduleId: idStr,
              outcome: "skipped",
              reason: "Already executed or no longer due.",
            });
          } else {
            items.push({
              scheduleId: idStr,
              outcome: "failed",
              reason: msg.slice(0, 180),
            });
          }
        }
      }

      return { notDeployed: false as const, lowGas: false as const, keeperAddress };
    });

    const durationMs = Math.round(performance.now() - startedAt);
    const executedCount = items.filter((i) => i.outcome === "executed").length;
    const skippedCount = items.filter((i) => i.outcome === "skipped").length;
    const failedCount = items.filter((i) => i.outcome === "failed").length;

    if (report.notDeployed) {
      metric("scheduler.keeper.run", 1, { outcome: "not_deployed", trigger: options.trigger });
      metric("scheduler.keeper.duration_ms", durationMs, { trigger: options.trigger });
      return {
        ok: false,
        trigger: options.trigger,
        executionId: options.executionId,
        schedulerAddress: addr,
        keeperAddress: report.keeperAddress,
        scannedActive: 0,
        dueFound: 0,
        executedCount: 0,
        skippedCount: 0,
        failedCount: 0,
        durationMs,
        items: [],
        note: "NexioScheduler bytecode not found on Arc Mainnet.",
      };
    }

    if (report.lowGas) {
      metric("scheduler.keeper.run", 1, { outcome: "low_gas", trigger: options.trigger });
      metric("scheduler.keeper.duration_ms", durationMs, { trigger: options.trigger });
      return {
        ok: false,
        trigger: options.trigger,
        executionId: options.executionId,
        schedulerAddress: addr,
        keeperAddress: report.keeperAddress,
        scannedActive,
        dueFound: dueIdsAll.length,
        executedCount: 0,
        skippedCount: 0,
        failedCount: 0,
        durationMs,
        items: [],
        note: "Keeper wallet native USDC gas balance is below 0.001 USDC. Top up keeper wallet.",
      };
    }

    metric("scheduler.keeper.run", 1, {
      outcome: failedCount > 0 ? "partial_error" : "success",
      trigger: options.trigger,
    });
    if (executedCount > 0) {
      metric("scheduler.keeper.executed", executedCount, { trigger: options.trigger });
    }
    metric("scheduler.keeper.duration_ms", durationMs, { trigger: options.trigger });

    return {
      ok: failedCount === 0,
      trigger: options.trigger,
      executionId: options.executionId,
      schedulerAddress: addr,
      keeperAddress: report.keeperAddress,
      scannedActive,
      dueFound: dueIdsAll.length,
      executedCount,
      skippedCount,
      failedCount,
      durationMs,
      items,
    };
  } catch (error) {
    const durationMs = Math.round(performance.now() - startedAt);
    metric("scheduler.keeper.run", 1, { outcome: "error", trigger: options.trigger });
    metric("scheduler.keeper.duration_ms", durationMs, { trigger: options.trigger });
    return {
      ok: false,
      trigger: options.trigger,
      executionId: options.executionId,
      schedulerAddress: addr,
      keeperAddress: keeperAddress || getKeeperAddressFromEnv(),
      scannedActive,
      dueFound: dueIdsAll.length,
      executedCount: items.filter((i) => i.outcome === "executed").length,
      skippedCount: items.filter((i) => i.outcome === "skipped").length,
      failedCount: items.filter((i) => i.outcome === "failed").length + 1,
      durationMs,
      items,
      note: error instanceof Error ? error.message.slice(0, 200) : "Keeper run failed.",
    };
  }
}
