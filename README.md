<p align="center">
  <img src="public/nexio-logo.jpg" width="116" alt="Nexio Protocol Logo" />
</p>

<h1 align="center">Nexio Protocol</h1>

<p align="center">
  <strong>Enterprise Stablecoin Banking, Automated Yield Vaults &amp; Permanent .nex Identity on Arc Mainnet</strong>
</p>

<p align="center">
  <a href="https://explorer.arc.io"><img src="https://img.shields.io/badge/Arc_Mainnet-5042_(0x13b2)-0284c7?style=for-the-badge" alt="Arc Mainnet · 5042" /></a>
  <img src="https://img.shields.io/badge/Solidity-0.8.24-0f172a?style=for-the-badge" alt="Solidity · 0.8.24" />
  <img src="https://img.shields.io/badge/Next.js-16.2-0f172a?style=for-the-badge" alt="Next.js · 16.2" />
  <img src="https://img.shields.io/badge/USDC_%2F_EURC-6_%26_18_Dec-059669?style=for-the-badge" alt="USDC / EURC · 6 & 18 Dec" />
</p>

---

## System Architecture & Dual-Decimal USDC State

<p align="center">
  <img src="public/docs/architecture-flow.svg" width="100%" alt="Nexio Protocol System Architecture on Arc Mainnet 5042" />
</p>

| Parameter | Canonical Value |
| --- | --- |
| Protocol | **Nexio Protocol** |
| Network | `Arc Mainnet` — Chain ID `5042` (`0x13b2`) |
| Primary RPC | `https://rpc.mainnet.arc.io` (supports comma-separated `NEXT_PUBLIC_ARC_RPC_URLS` failover) |
| Block Explorer | [https://explorer.arc.io](https://explorer.arc.io) |
| Native L1 Gas Asset | `USDC` (`18` decimals via `eth_getBalance`) |
| Official `USDC` ERC-20 Precompile | [`0x3600000000000000000000000000000000000000`](https://explorer.arc.io/address/0x3600000000000000000000000000000000000000) (`6` decimals) |
| Official `EURC` ERC-20 | [`0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1`](https://explorer.arc.io/address/0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1) (`6` decimals) |
| Max Spend Gas Reserve | `0.005 USDC` (`5 * 10^15` native wei / `5,000` ERC-20 units; scaled `× N` in sequential batch mode) |
| Automated Vault NLP Rate | `$100 USD` staked = exact `10.00 NLP` per `24 hours` (`86,400s`), settled on-chain via `claimNLP()` |
| Daily GM Window | `24h` (`86,400s`) check-in cooldown · strict `48h` (`172,800s`) consecutive streak window |
| Swap Quote Refresh Cadence | Strict `5,000 ms` `setInterval` + `AbortController` real-time quote & `0`-fee spot loop |
| Protocol Fee Treasury | [`0x9AFe5CeF11fC10756faef213f7A30D9873B5d372`](https://explorer.arc.io/address/0x9AFe5CeF11fC10756faef213f7A30D9873B5d372) (`ACHSWAP_FEE_RECIPIENT`) |
| Solidity Compiler | `0.8.24` (optimizer enabled, `200` runs; contract pragma `^0.8.19`) |

**Shared Native / ERC-20 `USDC` Precompile & Pure Two-Sided Market Spot:**
- **Single Account Balance:** Native gas `USDC` (`18` decimals) and ERC-20 `USDC` at `0x3600000000000000000000000000000000000000` (`6` decimals) expose **one shared underlying balance** scaled by `10^12` (`1 USDC = 10^18 native wei = 10^6 ERC-20 units`). Portfolio Net Worth counts wallet `USDC` **once** (`rawNativeWei / 10^12`) and never calls WETH9 `deposit()`/`withdraw()` on `0x3600000000000000000000000000000000000000`.
- **Pure Unskewed Two-Sided Spot (`spotOnly: true, feeBps: 0`):** `EURC` is never treated as `1:1` with `USDC`. Live USD valuation queries both `1 EURC -> USDC` and `1 USDC -> EURC` in parallel with `spotOnly: true` and `feeBps: 0` (skipping `DailyGM` fee injection), computing exact mid-spot `(bidOut + impliedAskOut + 1n) / 2n` when two-way spread `<= 400 bps` to cancel symmetric AMM pool swap fees to within `< 0.05 bps` of true mid-market spot (`30s` active TTL, `45s` hard staleness eviction).

---

## Arc Mainnet Contracts, Tokens & Infrastructure (`5042`)

| Entity | Solidity / Source | Address | Decimals | Deployment Tx / Role |
| --- | --- | --- | --- | --- |
| **USDC** | Native + ERC-20 Precompile | [`0x3600000000000000000000000000000000000000`](https://explorer.arc.io/address/0x3600000000000000000000000000000000000000) | `6` (ERC-20) / `18` (Native) | System precompile (shared balance scaled by `10^12`) |
| **EURC** | `IERC20` | [`0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1`](https://explorer.arc.io/address/0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1) | `6` | Canonical Euro Coin on Arc Mainnet |
| **ArcNameService** | `NexNameService` (`contracts/ArcNameService.sol`) | [`0xE3FdB021493953C95F4c93bCCF83B762e4475Ed7`](https://explorer.arc.io/address/0xE3FdB021493953C95F4c93bCCF83B762e4475Ed7) | N/A | [Tx `0x26029fb3…1d7e`](https://explorer.arc.io/tx/0x26029fb3b4b05c7a8fea159b451918edecef2b58b1cac1acc7a8e917d37f1d7e) — Permanent 1-wallet-1-`.nex` registry |
| **DailyGM** | `DailyGM` (`contracts/DailyGM.sol`) | [`0x1A85147a0b372A56A2C93515E44d99d062264c54`](https://explorer.arc.io/address/0x1A85147a0b372A56A2C93515E44d99d062264c54) | N/A (`uint256`) | [Tx `0x6eb85765…c925`](https://explorer.arc.io/tx/0x6eb85765b16abaff3884786361ab3aa6c0954e16731edf127c88ee9a79f6c925) — 24h cooldown & 48h consecutive streak engine |
| **NexioUSDCVault** | `NexioUSDCVault` (`contracts/NexioUSDCVault.sol`) | [`0x77e46702C82f16D6227686e0ED8882c3cf44e599`](https://explorer.arc.io/address/0x77e46702C82f16D6227686e0ED8882c3cf44e599) | `6` / `18` (`NLP`) | [Tx `0x14a46165…446c`](https://explorer.arc.io/tx/0x14a46165848c706191f0ab72640c4c421272894b1fa1786af15e84b8fc3f446c) — 1:1 `USDC` vault & `claimNLP()` engine |
| **NexioEURCVault** | `NexioVault` (`contracts/NexioVault.sol`) | [`0xfE128bCc8F4D45AB9E24bF446EEa8302d1FD4CB7`](https://explorer.arc.io/address/0xfE128bCc8F4D45AB9E24bF446EEa8302d1FD4CB7) | `6` / `18` (`NLP`) | [Tx `0x8328d478…4aed`](https://explorer.arc.io/tx/0x8328d47886ad4844ca1e62864f4ebbe7eb472b8955fb7687a749394b36214aed) — 1:1 `EURC` vault & `claimNLP()` engine |
| **NexioSwap** | `NexioSwap` (`contracts/NexioSwap.sol`) | [`0xD3504e2118b1c7a52cf44947510633562635ee03`](https://explorer.arc.io/address/0xD3504e2118b1c7a52cf44947510633562635ee03) | `6` (`USDC`/`EURC`) | [Tx `0xd0257d93…858c`](https://explorer.arc.io/tx/0xd0257d930ac6c195b60f282a00ccded4bf9100497e8ebcb77bb44addf1bb358c) — *Standalone V2 wrapper (see note)* |
| **NexioAddressBook** | `NexioAddressBook` (`contracts/NexioAddressBook.sol`) | [`0xD043C8e124bBa0Eb33F5f62348f1914e425663C0`](https://explorer.arc.io/address/0xD043C8e124bBa0Eb33F5f62348f1914e425663C0) | N/A (max `100`/wallet) | [Tx `0xdc48cc4b…1828`](https://explorer.arc.io/tx/0xdc48cc4b1b433e90e6a87a682fd85ae2a8efb01583577245a6a9c71b0bab1828) — Wallet-scoped recipient whitelist & `.nex` contacts |
| **NexioScheduler** | `NexioScheduler` (`contracts/NexioScheduler.sol`) | [`0x6893Cc2ba1A81311AF9E4Ff93fb7d95441d6B542`](https://explorer.arc.io/address/0x6893Cc2ba1A81311AF9E4Ff93fb7d95441d6B542) | Token-native (ERC-20) | [Tx `0x73cdbf7c…b488`](https://explorer.arc.io/tx/0x73cdbf7c24c9e944302e5f50a6df33c0c95522e2b2c04a806403117d707eb488) — Ownerless scheduled payment & recurring company payroll engine |
| **Multicall3** | `IMulticall3` | [`0xcA11bde05977b3631167028862bE2a173976CA11`](https://explorer.arc.io/address/0xcA11bde05977b3631167028862bE2a173976CA11) | N/A | **Strictly read-only** `aggregate3` snapshot & balance batcher |

> **Routing Note (`NexioSwap` vs. UI Routing):** UI Swaps execute against the dynamic `swap.tx.to` settlement executor returned by `/api/achswap/swap`. `NexioSwap` (`0xD3504e2118b1c7a52cf44947510633562635ee03`) remains deployed as a standalone V2 wrapper contract for direct smart-contract integrations.

---

## Protocol Modules & Animated Execution Flows

### 1. Dashboard Send, On-Chain Address Book & Multi-Recipient Batch Settlement

<p align="center">
  <img src="public/docs/batch-settlement.svg" width="100%" alt="Dashboard Send and Multi-Recipient Batch Settlement" />
</p>

- **On-Chain Address Book & Recipient Whitelist (`NexioAddressBook` — `0xD043…63C0`):** Wallet-scoped (`msg.sender`) on-chain contact registry supporting up to `100` labeled `0x` / `.nex` contacts per wallet (`saveContact`, `O(1)` swap-and-pop `removeContact`, `getContacts`, `isWhitelisted`). Deeply integrated into the Send and Multi-Recipient Batch Transfer modal with live autocomplete suggestions, instant `.nex` resolution, and 1-click `+ Save to On-Chain Address Book`.
- **Zero-Leak On-Device QR:** Generates ISO/IEC 18004 Reed-Solomon SVG QR codes locally on-device with zero external image requests.
- **Batch Reads vs. Batch Writes:** `Multicall3` (`0xcA11bde05977b3631167028862bE2a173976CA11`) is used **strictly for batched `eth_call` reads** (`batchResolveRecipients` for single and comma-separated `.nex` entries). Multi-recipient Batch Transfer **writes** execute via EIP-5792 `wallet_sendCalls` when supported by the wallet, with automatic fallback to sequential `prepareAndSendTx` settlements and 1-click `Retry Remaining` recovery.

### 2. Portfolio Analytics (`7D`/`30D`), Automated Yield Vaults & Exact `10.00 NLP / $100 / 24h` Engine

<p align="center">
  <img src="public/docs/vault-nlp-engine.svg" width="100%" alt="Automated Yield Vaults and Exact 1e18 NLP Accrual Engine" />
</p>

- **Dynamic `7D` / `30D` On-Chain Portfolio Analytics (`lib/portfolio-analytics.ts`, `PortfolioNetWorthChart.tsx`):** Reconstructs exact daily UTC end-of-day Net Worth snapshots backward from live verified balances (`PreviousBalance = CurrentBalance - NetTransfersOfDay`) using `eth_getLogs` stablecoin flows (`fetchStablecoinFlowsForDays`) and Recharts (`3.11.0`). Tracks all 4 buckets (`wallet`/`vault` × `USDC`/`EURC`) separately in 6-decimal `bigint` arithmetic so internal Vault stakes/withdrawals never falsely inflate or deflate Total Net Worth, valued against pure live EURC spot with **zero mock, random, or interpolated data points**.
- **1:1 Non-Custodial Principal:** `NexioUSDCVault` (`0x77e46702C82f16D6227686e0ED8882c3cf44e599`) and `NexioEURCVault` (`0xfE128bCc8F4D45AB9E24bF446EEa8302d1FD4CB7`) custody 6-decimal `USDC`/`EURC` with `nonReentrant` protection and return exact `1:1` principal on `withdraw(amount)`.
- **Exact `1e18` NLP Formula:** Points accrue continuously per second on-chain:
  `deltaPoints18 = (stakedBalance * 1e12 * elapsed) / 864000`
  Staking `$100 USD` (`100 * 10^6` units) for `24 hours` (`86,400s`) accrues **exact `10.00 NLP`** (`10 * 10^18`), normalized in USD for `EURC` via `computeUsdScaledVaultNlp18` against live market spot.
- **On-Chain `claimNLP()` Settlement:** Pending points settle on-chain via `claimNLP()`, moving `accruedPoints[msg.sender]` into `claimedPoints[msg.sender]` and emitting `NLPClaimed(user, amount, totalClaimed, timestamp)` (zero self-transfers).

### 3. Universal Token Swap (`/api/achswap/tokens`, `/quote` & `/swap` · 5s Real-Time Quotes)

<p align="center">
  <img src="public/docs/swap-routing-motion.svg" width="100%" alt="Nexio Swap Execution Pipeline" />
</p>

- **Universal Token Discovery & Anti-Spoof Selector (`GET /api/achswap/tokens`):** Dynamically fetches and caches the live Arc Mainnet token catalog (`60s` top-token TTL, `15s` search TTL, plus live on-chain ERC-20 `symbol()/name()/decimals()` lookup for pasted `0x` contract addresses), hydrates multi-token wallet balances in a single `Multicall3` call (`fetchMultiTokenBalances`), and clearly separates **Verified** assets (`USDC`, `EURC`, `cirBTC`, `WETH`, `XAUM`) from **Unverified** community tickers to prevent symbol spoofing.
- **Strict 5-Second Auto-Refresh & Server Resilience:** Active quotes and pure `0`-fee reference spot rates (`spotOnly: true, feeBps: 0`, smartly scaled for high-unit-price assets) refresh on a strict `5,000 ms` `setInterval` loop with per-cycle `AbortController` race cancellation. `app/api/achswap/[action]/route.ts` locks `chainId === 5042`, enforces a `120 req/60s` per-IP sliding window and `8,000 ms` upstream timeout, deduplicates identical quotes for `3,000 ms` (`max 200` keys), and retries HTTP `429` at `[0, 400, 900] ms` (`Retry-After <= 5,000 ms`).
- **Authoritative Streak Fee & Targeted `0 bps` Fallback:** Client `feeBps` is ignored. For user swap quotes, the server reads `DailyGM.getEffectiveStreak(trader)` (`60,000 ms` TTL + `stale-if-error`) and injects `20 / 10 / 5 / 0 bps` routed to `0x9AFe5CeF11fC10756faef213f7A30D9873B5d372` (omitted at `0 bps`). If upstream returns `400`/`422` citing `fee`, `feebps`, `feerecipient`, or `partner`, the proxy retries once at `feeBps: 0` (`NO_ROUTE` and `SIMULATION_FAILED` are never retried).
- **Multi-Decimal Circuit Breakers:** Hard-blocks swaps when `priceImpactBps > 500` (`5.00%`) or spot value loss exceeds `2000 bps` (`20.00%`), enforces `0.005 USDC` gas reservation (and native USDC gas verification for non-USDC inputs), verifies single-pass `approval.token === tokenIn`, mines exact allowance (`tx.wait(1)` + propagation poll), checks `swap.minAmountOut >= acceptedMinOut`, and pre-simulates `swap.tx` via `eth_call`.

### 4. Automated Scheduled Payments & Recurring Company Payroll (`NexioScheduler.sol`)

<p align="center">
  <img src="public/docs/schedule-payroll-flow.svg" width="100%" alt="Nexio Automated Scheduled Payment and Payroll Execution Pipeline" />
</p>

- **Real-World Automated Payroll:** Companies can schedule single transfers or up to **50-employee batch payrolls** in advance (e.g., created on the 20th of the previous month to execute automatically on the 1st of every month) in `USDC`, `EURC`, or any verified Arc Mainnet ERC-20 token.
- **Exact Gregorian Monthly Calendar Math:** Uses Howard Hinnant civil-date arithmetic on-chain (`addCalendarMonths`) so monthly payroll always lands on the exact target day of the month across 28/29/30/31-day months and leap years with zero 30-day drift.
- **Dual Non-Custodial Funding Modes:** Choose **Pre-Funded Escrow** (guaranteed payday solvency, top-upable cycles, instant 100% refund on cancel) or **Treasury Allowance Pull** (funds remain in your wallet until payday and pull directly to recipients).
- **Automated Vercel Schedule Keeper (`vercel.json`):** A private `schedule/v1beta` function (`app/api/scheduler/cron/route.ts`) scans `getDueScheduleIds` every 15 minutes, pre-simulates via `staticCall`, and executes due payouts automatically with zero custody or admin keys over user funds.

### 5. Consecutive Daily GM Protocol & 3 Unlockable Tiers (`30D` · `90D` · `180D VIP`)

<p align="center">
  <img src="public/docs/daily-gm-tiers.svg" width="100%" alt="Consecutive Daily GM Protocol and 3 Unlockable Tiers" />
</p>

`DailyGM.checkIn()` (`0x1A85147a0b372A56A2C93515E44d99d062264c54`) enforces a **24-hour cooldown** (`block.timestamp >= lastCheckIn + 24 hours`) and a **strict 48-hour consecutive streak window**: if `block.timestamp > lastCheckIn + 48 hours`, `streak` resets to `1` on the next check-in and `getEffectiveStreak(wallet)` returns `0` immediately upon expiry.

| Profile / Tier | Consecutive Window | Protocol Swap Fee | Discount | Batch Cap | Badge & Unlocked Utility |
| --- | --- | --- | --- | --- | --- |
| *Unranked · Building Streak* | `0–29 Days` | `20 bps` | `0%` (Baseline) | `5` | Standard baseline while building consecutive check-ins toward Tier 1 (`30D`). |
| **Tier 1 — 30 Days Streak** | `30–89 Consecutive Days` | `10 bps` | `50%` discount | `20` | **Verified Active Sender** — Batch Send up to 20 recipients & verified sender status. |
| **Tier 2 — 90 Days Streak** | `90–179 Consecutive Days` | `5 bps` | `75%` discount | `50` | **Priority Telemetry** — Batch Send up to 50 recipients & priority Vault and Schedule telemetry. |
| **Tier 3 VIP — 180 Days Streak** | `180+ Consecutive Days` | `0 bps` | `100%` fee waiver | `Unlimited` | **VIP Protocol Status** — Unlimited Batch Transfers & full VIP status across Swap, Send, Receive, and Schedule. |

### 6. Permanent `.nex` Domains & Sovereign Nexio Pass Recovery

<p align="center">
  <img src="public/docs/ans-identity-recovery.svg" width="100%" alt="Permanent .nex Identity and Sovereign Pass Recovery" />
</p>

- **1 Wallet = 1 Permanent `.nex` Domain:** `NexNameService` (`0xE3FdB021493953C95F4c93bCCF83B762e4475Ed7`) accepts normalized lowercase `[a-z0-9-]{1,63}` labels **without** `.nex` (rejecting `.eth`, `.arc`, underscores, and leading/trailing hyphens). Registered bindings never expire, transfer, or overwrite.
- **Revert-on-Unregistered Contract Rule:** `resolve(_name)`, `resolveByAddress(_owner)`, and `getFullDomain(_owner)` execute `require(...)` on-chain and **revert** when unbound rather than returning `0x0000000000000000000000000000000000000000` or `""`. Always pre-check `isAvailable(label)` before `resolve(label)` and `hasDomain(wallet)` before `resolveByAddress(wallet)`.
- **Browser-Independent Recovery & 3× Canvas Fintech Pass Export:** Clearing `localStorage` never clears the chain. Nexio Pass executes `hasDomain(wallet)` -> `resolveByAddress(wallet)` -> verifies `resolve(label) === wallet` and exports a high-DPI `1.586:1` (`24px` radius) tier-themed fintech Pass PNG card locally via HTML5 2D `<canvas>`.

### 7. Adaptive `eth_getLogs` History Indexer, Enterprise CSV Export & Single-Source Specs

<p align="center">
  <img src="public/docs/history-indexer.svg" width="100%" alt="Adaptive eth_getLogs History Indexer and SSOT Spec Pipeline" />
</p>

- **Multi-Token & Multi-Generation Event Scanner (`lib/history.ts`):** Queries `Transfer` logs across canonical Arc Mainnet tokens (`USDC`, `EURC`, `cirBTC`, `WETH`, `XAUM`—classifying sends, receives, cross-asset swaps, and active/legacy Vault stakes & withdrawals) alongside `NLPClaimed`, `ScheduleCreated`/`ScheduleExecuted`/`ScheduleCancelled`, `CheckedIn`, `DomainRegistered`, `ContactSaved`, and `ContactRemoved` logs with binary range-halving and `${txHash}:${logIndex}` deterministic deduplication.
- **Enterprise Accounting CSV Export (`lib/treasury-export.ts`):** Generates and downloads RFC 4180 CSV ledgers **100% client-side** (`Blob` + UTF-8 BOM + formula-injection defense) with exact columns `Date (UTC), Transaction Hash, Type, Asset, Amount, Status` and **zero decimal truncation** (`ethers.formatUnits(amountRaw, decimals)`).
- **Canonical Spec Registry (`lib/protocol-spec.ts`):** Powers `/docs` (`app/docs/page.tsx`), the in-app **Documentation** tab (`components/docs/Documentation.tsx`), `/docs.txt` (`app/docs.txt/route.ts`), and `/llms.txt` (`app/llms.txt/route.ts`) from one TypeScript source of truth.

---

## Local Development & Production Setup

**Requirements:** Node.js `20.9+`, `npm`, and an EVM wallet configured for Arc Mainnet (`5042` / `0x13b2`).

### 1. Install & Configure Environment

**macOS / Linux / WSL:**
```bash
npm install
cp .env.example .env.local
```

**Windows PowerShell:**
```powershell
npm install
Copy-Item .env.example .env.local
```

Configure server credentials in `.env.local` (gitignored):

```dotenv
ACHSWAP_API_KEY=your_server_routing_api_key
ACHSWAP_FEE_RECIPIENT=0x9AFe5CeF11fC10756faef213f7A30D9873B5d372
NEXT_PUBLIC_ADDRESS_BOOK_ADDRESS=0xD043C8e124bBa0Eb33F5f62348f1914e425663C0
```

- **Never** prefix `ACHSWAP_API_KEY` with `NEXT_PUBLIC_`.
- Store Hardhat deployer keys exclusively in `.env.hardhat` (gitignored) so Next.js never loads `PRIVATE_KEY` into web server memory.

### 2. Verify, Build & Run

| Command | Description |
| --- | --- |
| `npm run dev` | Start Next.js development server (`http://localhost:3000`) |
| `npm run typecheck` | Run TypeScript compiler verification (`tsc --noEmit`) |
| `npm run lint` | Run ESLint across `app/`, `components/`, and `lib/` |
| `npm run build` | Build production Next.js bundle and static spec routes |
| `npm start` | Start production server |
| `npm run compile` | Compile Solidity contracts via Hardhat (`0.8.24`, optimizer `200` runs) |
| `npm run deploy:mainnet` | Deploy core contracts on `arc_mainnet` (`scripts/deploy_mainnet.ts`, Chain `5042`) |
| `npm run deploy:upgrades` | Deploy upgraded `DailyGM` and Vault contracts (`scripts/deploy_upgrades.ts`, Chain `5042`) |
| `npm run test:contracts` | Run Hardhat security, calendar math, and payroll audit suite (`test/NexioScheduler.test.ts`) |
| `npm run deploy:scheduler` | Deploy & verify `NexioScheduler.sol` on Arc Mainnet (`scripts/deploy_scheduler.ts`, Chain `5042`) |
| `npm run keeper:once` | Execute a single manual automated keeper pass for due schedules (`scripts/run_scheduler_keeper.ts`) |

---

## Quick Troubleshooting

| Symptom / Error Code | Cause | Resolution |
| --- | --- | --- |
| `Wrong network` banner | Wallet chain ID is not `5042` (`0x13b2`) | Click **Switch to Arc Mainnet** or add RPC `https://rpc.mainnet.arc.io`, Chain `5042`, Symbol `USDC` (`18` decimals) |
| `MISSING_API_KEY` (`401`) | `ACHSWAP_API_KEY` unset in `.env.local` | Set `ACHSWAP_API_KEY` in `.env.local` and restart Next.js |
| `RATE_LIMITED` (`429`) | Exceeded `120 req/60s` per-IP proxy window or upstream concurrency | Pause 2–5s before re-quoting; identical quotes within `3s` share cached responses |
| `SIMULATION_FAILED` (`400`/`422`) | Unmined approval, moved quote, or `< 0.005 USDC` gas headroom | Wait for `approve` `tx.wait(1)` confirmation, leave `0.005 USDC` for gas, and re-quote |
| `Swap disabled` | `priceImpactBps > 500` (`5%`) or spot value loss `> 2000 bps` (`20%`) | Reduce trade size or wait for fresh (`<= 45s`) `0`-fee reference spot quote |
| `Schedule not yet due / Insufficient escrow` | Schedule timestamp not reached or escrow/allowance below next cycle | Wait for scheduled UTC time, or click **Top Up** / **Approve Allowance** in the Schedule tab |
| `No NLP available to claim` | `getPendingNLP(wallet) == 0` on vault | Stake `USDC` or `EURC` (`$100 USD` = `10.00 NLP / 24h`) and claim once pending NLP `> 0` |
| `Daily GM streak` reset to `1` | More than `48 hours` elapsed since `lastCheckIn` | Check in within every `24h–48h` window to advance consecutively toward `30D` / `90D` / `180D VIP` |
| `CALL_EXCEPTION` on `resolve` / `resolveByAddress` | Unregistered lookups revert on `NexNameService` | Call `isAvailable(label)` / `hasDomain(wallet)` prior to resolution |
| Cleared browser storage | Local cache wiped while on-chain `.nex`, Address Book & events persist | Use **Recover My Domain** (`resolveByAddress`), **Address Book** (`getContacts`), and **History** (`eth_getLogs`) |
