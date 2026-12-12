import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { ethers } from "ethers";

dotenv.config({ path: ".env.local" });
dotenv.config({ path: ".env.hardhat" });
dotenv.config();

const ARC_RPC_URL = (process.env.ARC_RPC_URLS || "https://rpc.mainnet.arc.io").split(",")[0].trim();
const ARC_CHAIN_ID = 5042;

const SCHEDULER_ABI = [
  "function getActiveScheduleCount() external view returns (uint256)",
  "function getDueScheduleIds(uint256 cursor, uint256 limit) external view returns (uint256[] dueIds, uint256 nextCursor)",
  "function executeSchedule(uint256 scheduleId) external",
];

function resolveSchedulerAddress(): string {
  const envAddr = (process.env.NEXT_PUBLIC_SCHEDULER_ADDRESS || "").trim();
  if (ethers.isAddress(envAddr)) return ethers.getAddress(envAddr);
  const deployPath = path.join(process.cwd(), "deployments", "arc-mainnet.json");
  if (fs.existsSync(deployPath)) {
    const parsed = JSON.parse(fs.readFileSync(deployPath, "utf8")) as {
      contracts?: Record<string, string>;
    };
    const depAddr = (parsed.contracts?.NexioScheduler || "").trim();
    if (ethers.isAddress(depAddr)) return ethers.getAddress(depAddr);
  }
  throw new Error("NexioScheduler address not found. Run `npm run deploy:scheduler` first.");
}

function resolveKeeperKey(): string {
  const raw = (process.env.SCHEDULER_KEEPER_PRIVATE_KEY || process.env.PRIVATE_KEY || "").trim();
  const normalized = /^[0-9a-fA-F]{64}$/.test(raw) ? `0x${raw}` : raw;
  if (!/^0x[0-9a-fA-F]{64}$/.test(normalized)) {
    throw new Error("Set SCHEDULER_KEEPER_PRIVATE_KEY in .env.local (or PRIVATE_KEY in .env.hardhat).");
  }
  return normalized;
}

async function runOnce() {
  const schedulerAddress = resolveSchedulerAddress();
  const keeperKey = resolveKeeperKey();
  const provider = new ethers.JsonRpcProvider(ARC_RPC_URL, ARC_CHAIN_ID);
  const signer = new ethers.Wallet(keeperKey, provider);
  const contract = new ethers.Contract(schedulerAddress, SCHEDULER_ABI, signer);

  const activeCount = Number((await contract.getActiveScheduleCount()) as bigint);
  const dueIds: bigint[] = [];
  let cursor = 0;
  while (cursor < activeCount) {
    const [page, nextCursor] = (await contract.getDueScheduleIds(cursor, 50)) as [bigint[], bigint];
    dueIds.push(...page);
    const nextNum = Number(nextCursor);
    if (nextNum <= cursor) break;
    cursor = nextNum;
  }

  console.log(
    `[${new Date().toISOString()}] Keeper ${signer.address} | Active=${activeCount} | Due=${dueIds.length}`
  );
  if (dueIds.length === 0) return;

  const fee = await provider.getFeeData();
  const floor = ethers.parseUnits("20", "gwei");
  const maxFeePerGas = fee.maxFeePerGas && fee.maxFeePerGas > floor ? fee.maxFeePerGas : floor;
  const maxPriorityFeePerGas =
    fee.maxPriorityFeePerGas && fee.maxPriorityFeePerGas > 0n
      ? fee.maxPriorityFeePerGas
      : ethers.parseUnits("1", "gwei");

  for (const id of dueIds) {
    try {
      await contract.executeSchedule.staticCall(id);
      const est = await contract.executeSchedule.estimateGas(id);
      const tx = (await contract.executeSchedule(id, {
        gasLimit: (est * 125n) / 100n + 20_000n,
        maxFeePerGas,
        maxPriorityFeePerGas,
      })) as ethers.TransactionResponse;
      const receipt = await tx.wait(1);
      console.log(`  Executed schedule #${id.toString()} -> tx ${receipt?.hash ?? tx.hash}`);
    } catch (err) {
      console.error(`  Skipped/failed schedule #${id.toString()}:`, err instanceof Error ? err.message : err);
    }
  }
}

async function main() {
  const watchMode = process.argv.includes("--watch");
  const intervalSec = Math.max(15, Number(process.env.KEEPER_POLL_INTERVAL_SECONDS || "60"));
  if (!watchMode) {
    await runOnce();
    return;
  }
  console.log(`Starting NexioScheduler keeper watch mode (every ${intervalSec}s)...`);
  while (true) {
    try {
      await runOnce();
    } catch (err) {
      console.error("Keeper pass error:", err instanceof Error ? err.message : err);
    }
    await new Promise((r) => setTimeout(r, intervalSec * 1000));
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
