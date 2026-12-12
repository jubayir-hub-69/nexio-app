"use client";

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ethers } from "ethers";
import {
  ARC_CHAIN_ID,
  ARC_EXPLORER,
  ARC_NETWORK_LABEL,
  EURC_ADDRESS,
  USDC_ERC20_ADDRESS,
  WUSDC_DECIMALS,
  batchResolveRecipients,
  ensureExactAllowance,
  fetchMultiTokenBalances,
  formatPretty,
  getTxErrorMessage,
  parseStrictAmount,
  poolUsdcFromNative,
  prepareAndSendTx,
  type AddressBookContact,
  type AllowanceStage,
  type ResolvedRecipient,
  type TxExecutionStage,
} from "@/lib/contracts";
import {
  DEFAULT_EURC_TOKEN,
  DEFAULT_USDC_TOKEN,
  fetchAchswapTokens,
  isAbortError,
  type AchswapToken,
} from "@/lib/achswap";
import {
  COMMON_IANA_TIMEZONES,
  NEXIO_SCHEDULER_ABI,
  SCHEDULER_CONTRACT_ADDRESS,
  SCHEDULER_EXEC_REASON,
  SCHEDULER_MAX_KEEPER_FEE_BPS,
  SCHEDULER_MAX_LABEL_BYTES,
  SCHEDULER_MAX_RECIPIENTS,
  SCHEDULER_MIN_LEAD_TIME_SECONDS,
  SCHEDULE_CADENCE,
  SCHEDULE_FUNDING_MODE,
  SCHEDULE_STATUS,
  cadenceLabel,
  computePresetDateTime,
  detectBrowserTimeZone,
  ensureTemporal,
  execReasonMessage,
  fetchWalletSchedules,
  fundingModeLabel,
  isSchedulerAddressConfigured,
  resolveScheduledInstantWithTemporal,
  statusLabel,
  type OnChainScheduleRecord,
  type ScheduleCadenceCode,
  type ScheduleFundingModeCode,
  type TemporalNamespace,
} from "@/lib/scheduler";
import {
  AlertTriangleIcon,
  BookUserIcon,
  CheckIcon,
  CloseIcon,
  ExternalLinkIcon,
  PlusIcon,
  RadarSpinner,
  RefreshCwIcon,
  ShieldCheckIcon,
} from "./Icons";
import {
  TxLifecycleStepper,
  type TxLifecycleState,
  type TxStepItem,
  type TxStepStatus,
} from "./TxLifecycleStepper";

const ZERO = 0n;

type KeeperStatusPayload = {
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

type RecipientRow = {
  id: string;
  target: string;
  amount: string;
};

export type SchedulePaymentModuleProps = {
  active: boolean;
  wallet: string;
  isArcMainnet: boolean;
  chainLocked: boolean;
  usdcBalanceRaw: bigint;
  usdcSpendable: bigint;
  eurcBalanceRaw: bigint;
  chainNowSec: number;
  addressBookContacts: AddressBookContact[];
  txLifecycle: TxLifecycleState | null;
  txBusyRef: React.MutableRefObject<boolean>;
  getEthereum: () => ethers.Eip1193Provider | null;
  onConnectWallet: () => Promise<void>;
  onSwitchToArcMainnet: () => Promise<boolean>;
  onShowMessage: (text: string) => void;
  onSetTxLifecycle: React.Dispatch<React.SetStateAction<TxLifecycleState | null>>;
  onResetReceiptDismissed: () => void;
  onBusyChange: (busy: boolean) => void;
  onScheduleFinalized: () => void;
};

function sanitizeDecimalDraft(raw: string): string {
  const cleaned = raw.replace(/[^\d.]/g, "");
  const firstDot = cleaned.indexOf(".");
  if (firstDot === -1) return cleaned;
  return `${cleaned.slice(0, firstDot + 1)}${cleaned.slice(firstDot + 1).replace(/\./g, "")}`;
}

function mapStageToStepStatus(stage: TxExecutionStage | AllowanceStage): TxStepStatus {
  switch (stage) {
    case "checking_allowance":
    case "resetting_allowance":
    case "simulating":
      return "simulating";
    case "awaiting_wallet":
      return "awaiting_wallet";
    case "confirming_block":
    case "verifying_propagation":
      return "confirming_block";
    case "completed":
      return "completed";
  }
}

function isUserWalletRejection(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: string | number; message?: string; shortMessage?: string };
  if (err.code === 4001 || err.code === "ACTION_REJECTED") return true;
  const msg = `${err.shortMessage ?? ""} ${err.message ?? ""}`;
  return /user rejected|denied transaction|rejected the request|rejected in wallet/i.test(msg);
}

function utf8ByteLength(str: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(str).length;
  }
  return str.length;
}

function formatCountdown(targetSec: number, nowSec: number): string {
  const diff = targetSec - nowSec;
  if (diff <= 0) return "Due now";
  const d = Math.floor(diff / 86_400);
  const h = Math.floor((diff % 86_400) / 3600);
  const m = Math.floor((diff % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  const s = diff % 60;
  return `${m}m ${s.toString().padStart(2, "0")}s`;
}

function formatEpochLocalAndUtc(epochSec: number, timeZone: string): { local: string; utc: string } {
  if (!epochSec || epochSec <= 0) return { local: "—", utc: "—" };
  const date = new Date(epochSec * 1000);
  try {
    const local = date.toLocaleString("en-US", {
      timeZone,
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    });
    const utc = date.toLocaleString("en-US", {
      timeZone: "UTC",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZoneName: "short",
    });
    return { local, utc };
  } catch {
    return { local: date.toUTCString(), utc: date.toUTCString() };
  }
}

function shortAddr(addr: string): string {
  if (!addr || addr.length < 12) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

let rowSeq = 1;
function createRow(target = "", amount = ""): RecipientRow {
  rowSeq += 1;
  return { id: `row-${rowSeq}`, target, amount };
}

export function SchedulePaymentModule({
  active,
  wallet,
  isArcMainnet,
  chainLocked,
  usdcBalanceRaw,
  usdcSpendable,
  eurcBalanceRaw,
  chainNowSec,
  addressBookContacts,
  txLifecycle,
  txBusyRef,
  getEthereum,
  onConnectWallet,
  onSwitchToArcMainnet,
  onShowMessage,
  onSetTxLifecycle,
  onResetReceiptDismissed,
  onBusyChange,
  onScheduleFinalized,
}: SchedulePaymentModuleProps) {
  const formHeadingId = useId();
  const labelInputId = useId();
  const tokenSelectId = useId();
  const dateInputId = useId();
  const timeInputId = useId();
  const tzSelectId = useId();
  const keeperFeeId = useId();
  const tableCaptionId = useId();
  const cancelDialogRef = useRef<HTMLDialogElement | null>(null);

  const [subView, setSubView] = useState<"create" | "outgoing" | "incoming">("create");
  const [temporalApi, setTemporalApi] = useState<TemporalNamespace | null>(null);

  // Live keeper & contract telemetry
  const [keeperHealth, setKeeperHealth] = useState<KeeperStatusPayload | null>(null);
  const [healthLoading, setHealthLoading] = useState(false);

  // Tokens & live wallet balances
  const [tokens, setTokens] = useState<AchswapToken[]>([DEFAULT_USDC_TOKEN, DEFAULT_EURC_TOKEN]);
  const [tokenBalances, setTokenBalances] = useState<Record<string, bigint>>({});
  const [selectedTokenAddr, setSelectedTokenAddr] = useState<string>(USDC_ERC20_ADDRESS);

  // Create form state
  const [label, setLabel] = useState("");
  const [rows, setRows] = useState<RecipientRow[]>(() => [createRow("", "")]);
  const [resolvedByTarget, setResolvedByTarget] = useState<Record<string, ResolvedRecipient>>({});
  const [resolvingRecipients, setResolvingRecipients] = useState(false);
  const [showBulkPaste, setShowBulkPaste] = useState(false);
  const [bulkPasteDraft, setBulkPasteDraft] = useState("");
  const [contactPickerRowId, setContactPickerRowId] = useState<string | null>(null);

  const [timeZone, setTimeZone] = useState<string>(() => detectBrowserTimeZone());
  const [dateStr, setDateStr] = useState("");
  const [timeStr, setTimeStr] = useState("09:00");
  const [cadence, setCadence] = useState<ScheduleCadenceCode>(SCHEDULE_CADENCE.Monthly);
  const [maxExecutionsInput, setMaxExecutionsInput] = useState<string>("12");
  const [indefinite, setIndefinite] = useState(false);
  const [fundingMode, setFundingMode] = useState<ScheduleFundingModeCode>(
    SCHEDULE_FUNDING_MODE.Escrow
  );
  const [fundedCyclesInput, setFundedCyclesInput] = useState<string>("1");
  const [allowanceCyclesInput, setAllowanceCyclesInput] = useState<string>("3");
  const [keeperFeeInput, setKeeperFeeInput] = useState<string>("");
  const [formErrors, setFormErrors] = useState<Record<string, string>>({});
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Loaded on-chain schedules
  const [outgoingSchedules, setOutgoingSchedules] = useState<OnChainScheduleRecord[]>([]);
  const [incomingSchedules, setIncomingSchedules] = useState<OnChainScheduleRecord[]>([]);
  const [schedulesLoading, setSchedulesLoading] = useState(false);
  const [expandedScheduleId, setExpandedScheduleId] = useState<string | null>(null);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const [cancelTarget, setCancelTarget] = useState<OnChainScheduleRecord | null>(null);
  const [topUpCyclesById, setTopUpCyclesById] = useState<Record<string, number>>({});
  const [resumeSkipById, setResumeSkipById] = useState<Record<string, boolean>>({});
  const [localNowSec, setLocalNowSec] = useState<number>(() => Math.floor(Date.now() / 1000));

  const resolveGenRef = useRef(0);
  const schedulesGenRef = useRef(0);

  const effectiveNowSec = chainNowSec > 0 ? chainNowSec : localNowSec;

  // Keep 1s local ticker for live schedule countdowns when tab is active
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => {
      setLocalNowSec(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => window.clearInterval(id);
  }, [active]);

  // Load Temporal API (native or Safari polyfill) and initialize default "1st of Next Month 09:00"
  useEffect(() => {
    let mounted = true;
    void ensureTemporal().then((T) => {
      if (!mounted) return;
      setTemporalApi(T);
      setDateStr((prev) => {
        if (prev) return prev;
        const preset = computePresetDateTime(T, "first_next_month", detectBrowserTimeZone());
        return preset.dateStr;
      });
    });
    return () => {
      mounted = false;
    };
  }, []);

  // Load keeper & contract health from /api/scheduler/status
  const loadKeeperHealth = useCallback(async (signal?: AbortSignal) => {
    setHealthLoading(true);
    try {
      const res = await fetch("/api/scheduler/status", {
        cache: "no-store",
        signal,
      });
      if (!res.ok) return;
      const json = (await res.json()) as KeeperStatusPayload;
      setKeeperHealth(json);
    } catch (err) {
      if (!isAbortError(err)) {
        // Keep last known state
      }
    } finally {
      setHealthLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void loadKeeperHealth(controller.signal);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [active, loadKeeperHealth]);

  // Load verified Arc Mainnet ERC-20 tokens (USDC, EURC, plus Achswap verified list)
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void fetchAchswapTokens({ signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        const list = res.filter((t) => ethers.isAddress(t.address));
        const hasUsdc = list.some((t) => t.address.toLowerCase() === USDC_ERC20_ADDRESS.toLowerCase());
        const hasEurc = list.some((t) => t.address.toLowerCase() === EURC_ADDRESS.toLowerCase());
        const merged = [
          ...(hasUsdc ? [] : [DEFAULT_USDC_TOKEN]),
          ...(hasEurc ? [] : [DEFAULT_EURC_TOKEN]),
          ...list,
        ];
        setTokens(merged);
      })
      .catch(() => {
        // Fallback to USDC & EURC defaults already in state
      });
    return () => controller.abort();
  }, [active]);

  // Load live wallet balances for all tokens
  useEffect(() => {
    if (!active || !wallet || !isArcMainnet) return;
    const controller = new AbortController();
    const addresses = tokens.map((t) => t.address);
    void fetchMultiTokenBalances(wallet, addresses, { signal: controller.signal })
      .then((map) => {
        if (!controller.signal.aborted) setTokenBalances(map);
      })
      .catch(() => {
        // Keep fallback USDC/EURC props
      });
    return () => controller.abort();
  }, [active, wallet, isArcMainnet, tokens, usdcBalanceRaw, eurcBalanceRaw]);

  // Load on-chain outgoing & incoming schedules for connected wallet
  const loadSchedules = useCallback(async () => {
    if (!wallet || !isArcMainnet || !isSchedulerAddressConfigured()) {
      setOutgoingSchedules([]);
      setIncomingSchedules([]);
      return;
    }
    const gen = ++schedulesGenRef.current;
    setSchedulesLoading(true);
    try {
      const { outgoing, incoming } = await fetchWalletSchedules(wallet);
      if (gen !== schedulesGenRef.current) return;
      setOutgoingSchedules(outgoing);
      setIncomingSchedules(incoming);
    } catch {
      // Keep prior state
    } finally {
      if (gen === schedulesGenRef.current) {
        setSchedulesLoading(false);
      }
    }
  }, [wallet, isArcMainnet]);

  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => {
      void loadSchedules();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [active, loadSchedules]);

  // Sync busy ref upward
  useEffect(() => {
    onBusyChange(isSubmitting || actionBusyId !== null);
  }, [isSubmitting, actionBusyId, onBusyChange]);

  // Open/close native <dialog> for Cancel & Refund confirmation (per modern-web-guidance `dialog`)
  useEffect(() => {
    const dialog = cancelDialogRef.current;
    if (!dialog) return;
    if (cancelTarget) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [cancelTarget]);

  // Debounced recipient resolution (0x + .nex via Multicall3)
  const uniqueTargets = useMemo(() => {
    const set = new Set<string>();
    for (const r of rows) {
      const clean = r.target.trim();
      if (clean) set.add(clean);
    }
    return Array.from(set);
  }, [rows]);

  useEffect(() => {
    if (uniqueTargets.length === 0) {
      const clearTimer = window.setTimeout(() => {
        setResolvedByTarget({});
        setResolvingRecipients(false);
      }, 0);
      return () => window.clearTimeout(clearTimer);
    }
    const gen = ++resolveGenRef.current;
    const timer = window.setTimeout(async () => {
      setResolvingRecipients(true);
      try {
        const list = await batchResolveRecipients(uniqueTargets);
        if (gen !== resolveGenRef.current) return;
        const map: Record<string, ResolvedRecipient> = {};
        for (const item of list) {
          map[item.input] = item;
        }
        setResolvedByTarget(map);
      } finally {
        if (gen === resolveGenRef.current) {
          setResolvingRecipients(false);
        }
      }
    }, 260);
    return () => window.clearTimeout(timer);
  }, [uniqueTargets]);

  const tokenByLower = useMemo(() => {
    const m = new Map<string, AchswapToken>();
    for (const t of tokens) {
      m.set(t.address.toLowerCase(), t);
    }
    return m;
  }, [tokens]);

  const selectedToken = useMemo(
    () => tokenByLower.get(selectedTokenAddr.toLowerCase()) ?? DEFAULT_USDC_TOKEN,
    [tokenByLower, selectedTokenAddr]
  );

  const selectedTokenBalanceRaw = useMemo(() => {
    const lower = selectedToken.address.toLowerCase();
    if (lower === USDC_ERC20_ADDRESS.toLowerCase()) {
      return usdcSpendable;
    }
    if (lower === EURC_ADDRESS.toLowerCase()) {
      return tokenBalances[lower] ?? eurcBalanceRaw;
    }
    return tokenBalances[lower] ?? ZERO;
  }, [selectedToken.address, usdcSpendable, eurcBalanceRaw, tokenBalances]);

  const timezoneOptions = useMemo(() => {
    const set = new Set<string>(COMMON_IANA_TIMEZONES);
    if (timeZone) set.add(timeZone);
    return Array.from(set);
  }, [timeZone]);

  const effectiveMaxExecutions = useMemo(() => {
    if (cadence === SCHEDULE_CADENCE.Once) return 1;
    if (indefinite) return 0;
    const n = parseInt(maxExecutionsInput, 10);
    return Number.isFinite(n) && n >= 1 ? Math.min(n, 360) : 1;
  }, [cadence, indefinite, maxExecutionsInput]);

  const effectiveFundedCycles = useMemo(() => {
    if (fundingMode !== SCHEDULE_FUNDING_MODE.Escrow) return 0;
    if (cadence === SCHEDULE_CADENCE.Once) return 1;
    const n = parseInt(fundedCyclesInput, 10);
    const parsed = Number.isFinite(n) && n >= 1 ? n : 1;
    return effectiveMaxExecutions > 0 ? Math.min(parsed, effectiveMaxExecutions) : Math.min(parsed, 120);
  }, [fundingMode, cadence, fundedCyclesInput, effectiveMaxExecutions]);

  const effectiveAllowanceCycles = useMemo(() => {
    if (fundingMode !== SCHEDULE_FUNDING_MODE.Allowance) return 0;
    const n = parseInt(allowanceCyclesInput, 10);
    const parsed = Number.isFinite(n) && n >= 1 ? n : 1;
    return effectiveMaxExecutions > 0 ? Math.min(parsed, effectiveMaxExecutions) : Math.min(parsed, 120);
  }, [fundingMode, allowanceCyclesInput, effectiveMaxExecutions]);

  // Temporal instant + recurring calendar preview
  const resolvedTiming = useMemo(() => {
    if (!temporalApi || !dateStr || !timeStr) return null;
    return resolveScheduledInstantWithTemporal(temporalApi, {
      dateStr,
      timeStr,
      timeZone,
      cadence,
      maxExecutions: effectiveMaxExecutions,
      previewCount: 4,
    });
  }, [temporalApi, dateStr, timeStr, timeZone, cadence, effectiveMaxExecutions]);

  // Parsed recipient amounts & cycle totals
  const computedAmounts = useMemo(() => {
    let totalPerCycle = ZERO;
    let validCount = 0;
    const parsedAmounts: (bigint | null)[] = [];
    for (const row of rows) {
      if (!row.amount.trim()) {
        parsedAmounts.push(null);
        continue;
      }
      const res = parseStrictAmount(row.amount, selectedToken.decimals);
      if (!res.ok || res.value <= ZERO) {
        parsedAmounts.push(null);
        continue;
      }
      totalPerCycle += res.value;
      validCount += 1;
      parsedAmounts.push(res.value);
    }

    let keeperFeeRaw = ZERO;
    let keeperFeeValid = true;
    if (keeperFeeInput.trim()) {
      const kf = parseStrictAmount(keeperFeeInput, selectedToken.decimals);
      if (!kf.ok) {
        keeperFeeValid = false;
      } else {
        keeperFeeRaw = kf.value;
      }
    }

    const maxKeeperFeeRaw = (totalPerCycle * BigInt(SCHEDULER_MAX_KEEPER_FEE_BPS)) / 10_000n;
    const keeperFeeExceedsCap = keeperFeeRaw > maxKeeperFeeRaw && totalPerCycle > ZERO;
    const cycleCost = totalPerCycle + keeperFeeRaw;
    const upfrontEscrowCost =
      fundingMode === SCHEDULE_FUNDING_MODE.Escrow
        ? cycleCost * BigInt(Math.max(1, effectiveFundedCycles))
        : ZERO;
    const targetAllowanceAmount =
      fundingMode === SCHEDULE_FUNDING_MODE.Allowance
        ? cycleCost * BigInt(Math.max(1, effectiveAllowanceCycles))
        : ZERO;

    return {
      parsedAmounts,
      validCount,
      totalPerCycle,
      keeperFeeRaw,
      keeperFeeValid,
      maxKeeperFeeRaw,
      keeperFeeExceedsCap,
      cycleCost,
      upfrontEscrowCost,
      targetAllowanceAmount,
    };
  }, [
    rows,
    selectedToken.decimals,
    keeperFeeInput,
    fundingMode,
    effectiveFundedCycles,
    effectiveAllowanceCycles,
  ]);

  const applyPreset = (
    preset: "first_next_month" | "fifteenth_next" | "tomorrow_9am" | "in_one_hour"
  ) => {
    if (!temporalApi) return;
    const res = computePresetDateTime(temporalApi, preset, timeZone);
    setDateStr(res.dateStr);
    setTimeStr(res.timeStr);
    if (preset === "first_next_month" || preset === "fifteenth_next") {
      setCadence(SCHEDULE_CADENCE.Monthly);
    } else if (preset === "in_one_hour" || preset === "tomorrow_9am") {
      setCadence(SCHEDULE_CADENCE.Once);
    }
    setFormErrors((prev) => {
      const next = { ...prev };
      delete next.timing;
      return next;
    });
  };

  const handleBulkPasteApply = () => {
    const lines = bulkPasteDraft
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) {
      onShowMessage("Paste at least one line in format: recipient, amount");
      return;
    }
    if (lines.length > SCHEDULER_MAX_RECIPIENTS) {
      onShowMessage(`Maximum ${SCHEDULER_MAX_RECIPIENTS} recipients per schedule.`);
      return;
    }

    const parsed: RecipientRow[] = [];
    for (const line of lines) {
      const parts = line.split(/[,\t;]+/).map((p) => p.trim());
      if (parts.length < 2) {
        onShowMessage(`Invalid line "${line}". Use: address_or_domain.nex, amount`);
        return;
      }
      parsed.push(createRow(parts[0], sanitizeDecimalDraft(parts[1])));
    }
    setRows(parsed);
    setBulkPasteDraft("");
    setShowBulkPaste(false);
    setFormErrors((prev) => {
      const next = { ...prev };
      delete next.recipients;
      return next;
    });
    onShowMessage(`Loaded ${parsed.length} recipients into payroll schedule.`);
  };

  const validateForm = (
    resolvedLookup: Record<string, ResolvedRecipient> = resolvedByTarget
  ): {
    ok: boolean;
    errors: Record<string, string>;
    recipients: string[];
    amounts: bigint[];
    firstExecutionTime: number;
  } => {
    const errors: Record<string, string> = {};
    const trimmedLabel = label.trim();
    const labelBytes = utf8ByteLength(trimmedLabel);
    if (!trimmedLabel) {
      errors.label = "Enter a schedule title (e.g., Monthly Engineering Payroll).";
    } else if (labelBytes > SCHEDULER_MAX_LABEL_BYTES) {
      errors.label = `Title must be <= ${SCHEDULER_MAX_LABEL_BYTES} UTF-8 bytes (${labelBytes} used).`;
    }

    if (rows.length === 0 || rows.length > SCHEDULER_MAX_RECIPIENTS) {
      errors.recipients = `Add between 1 and ${SCHEDULER_MAX_RECIPIENTS} recipients.`;
    }

    const recipients: string[] = [];
    const amounts: bigint[] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const target = r.target.trim();
      const resolved = resolvedLookup[target];
      if (!target) {
        errors.recipients = `Recipient #${i + 1}: enter a 0x address or .nex domain.`;
        break;
      }
      if (!resolved || !resolved.valid || !resolved.address) {
        errors.recipients =
          resolved?.error || `Recipient #${i + 1} ("${target}") could not be verified on Arc Mainnet.`;
        break;
      }
      const amt = computedAmounts.parsedAmounts[i];
      if (!amt || amt <= ZERO) {
        errors.recipients = `Recipient #${i + 1}: enter a valid amount greater than 0.`;
        break;
      }
      recipients.push(resolved.address);
      amounts.push(amt);
    }

    if (!resolvedTiming) {
      errors.timing = "Select a valid execution date, time, and timezone.";
    } else if (resolvedTiming.epochSeconds < effectiveNowSec + SCHEDULER_MIN_LEAD_TIME_SECONDS) {
      errors.timing = "Execution date & time must be at least 1 minute in the future.";
    }

    if (!computedAmounts.keeperFeeValid) {
      errors.keeperFee = "Enter a valid keeper tip amount or leave blank for 0.";
    } else if (computedAmounts.keeperFeeExceedsCap) {
      errors.keeperFee = "Keeper tip cannot exceed 5% of per-cycle total.";
    }

    if (
      fundingMode === SCHEDULE_FUNDING_MODE.Escrow &&
      computedAmounts.upfrontEscrowCost > selectedTokenBalanceRaw
    ) {
      errors.funding = `Insufficient ${selectedToken.symbol} balance for ${effectiveFundedCycles} upfront escrow cycle(s).`;
    }

    return {
      ok: Object.keys(errors).length === 0,
      errors,
      recipients,
      amounts,
      firstExecutionTime: resolvedTiming?.epochSeconds ?? 0,
    };
  };

  const handleCreateSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!wallet) {
      await onConnectWallet();
      return;
    }
    if (chainLocked) {
      await onSwitchToArcMainnet();
      return;
    }
    if (!isSchedulerAddressConfigured()) {
      onShowMessage("NexioScheduler contract is not deployed yet. Run `npm run deploy:scheduler`.");
      return;
    }
    if (txBusyRef.current) {
      onShowMessage("Wait for the active transaction to finish first.");
      return;
    }

    // Resolve any pending/un-debounced recipients immediately before validating
    let freshResolved = resolvedByTarget;
    const missingTargets = uniqueTargets.filter((t) => !freshResolved[t]);
    if (missingTargets.length > 0) {
      setResolvingRecipients(true);
      try {
        const list = await batchResolveRecipients(uniqueTargets);
        const merged: Record<string, ResolvedRecipient> = { ...freshResolved };
        for (const item of list) merged[item.input] = item;
        freshResolved = merged;
        setResolvedByTarget(merged);
      } finally {
        setResolvingRecipients(false);
      }
    }

    const check = validateForm(freshResolved);
    setFormErrors(check.errors);
    if (!check.ok) {
      onShowMessage(Object.values(check.errors)[0] ?? "Please fix the highlighted fields.");
      return;
    }

    if (usdcBalanceRaw <= ZERO) {
      onShowMessage("Insufficient native USDC to pay Arc Mainnet gas.");
      return;
    }

    const ethereum = getEthereum();
    if (!ethereum) {
      onShowMessage("Wallet provider unavailable.");
      return;
    }

    setIsSubmitting(true);
    onResetReceiptDismissed();

    const approvalAmount =
      fundingMode === SCHEDULE_FUNDING_MODE.Escrow
        ? computedAmounts.upfrontEscrowCost
        : computedAmounts.targetAllowanceAmount;

    const steps: TxStepItem[] = [
      ...(approvalAmount > ZERO
        ? [
            {
              id: "approve",
              title: `Approve ${formatPretty(approvalAmount, selectedToken.decimals, 4)} ${selectedToken.symbol}`,
              status: "upcoming" as TxStepStatus,
            },
          ]
        : []),
      {
        id: "create",
        title: `Create On-Chain Schedule (${check.recipients.length} ${check.recipients.length === 1 ? "recipient" : "recipients"})`,
        status: "upcoming" as TxStepStatus,
      },
    ];

    onSetTxLifecycle({
      operationTitle:
        fundingMode === SCHEDULE_FUNDING_MODE.Escrow
          ? "Create Escrowed Schedule"
          : "Create Allowance Schedule",
      steps,
    });

    const updateStep = (
      stepId: string,
      status: TxStepStatus,
      extra?: Partial<TxStepItem>
    ) => {
      onSetTxLifecycle((prev) =>
        prev
          ? {
              ...prev,
              steps: prev.steps.map((s) =>
                s.id === stepId ? { ...s, status, ...extra } : s
              ),
            }
          : null
      );
    };

    try {
      const provider = new ethers.BrowserProvider(ethereum);
      const net = await provider.getNetwork();
      if (Number(net.chainId) !== ARC_CHAIN_ID) {
        throw new Error(`Switch wallet to ${ARC_NETWORK_LABEL} (5042).`);
      }
      const signer = await provider.getSigner();

      if (approvalAmount > ZERO) {
        const approveRes = await ensureExactAllowance({
          signer,
          owner: wallet,
          tokenAddress: selectedToken.address,
          spender: SCHEDULER_CONTRACT_ADDRESS,
          requiredAmount: approvalAmount,
          onStage: (stage) => {
            updateStep("approve", mapStageToStepStatus(stage));
          },
          onApproveHash: (hash) => {
            updateStep("approve", "confirming_block", { txHash: hash });
          },
        });
        updateStep("approve", "completed", {
          txHash: approveRes.approvalTxHash,
          subtitle: approveRes.approved ? "Approved" : "Existing allowance sufficient",
        });
      }

      const schedulerIface = new ethers.Interface(NEXIO_SCHEDULER_ABI);
      const calldata = schedulerIface.encodeFunctionData("createSchedule", [
        {
          token: selectedToken.address,
          recipients: check.recipients,
          amounts: check.amounts,
          firstExecutionTime: BigInt(check.firstExecutionTime),
          cadence,
          maxExecutions: effectiveMaxExecutions,
          fundingMode,
          initialFundedCycles: effectiveFundedCycles,
          keeperFee: computedAmounts.keeperFeeRaw,
          label: label.trim(),
        },
      ]);

      const txResult = await prepareAndSendTx(
        signer,
        {
          to: SCHEDULER_CONTRACT_ADDRESS,
          data: calldata,
          value: ZERO,
        },
        {
          label: "NexioScheduler",
          onStage: (stage) => {
            updateStep("create", mapStageToStepStatus(stage));
          },
          onHash: (hash) => {
            updateStep("create", "confirming_block", { txHash: hash });
          },
        }
      );

      updateStep("create", "completed", { txHash: txResult.hash });
      onSetTxLifecycle((prev) =>
        prev
          ? {
              ...prev,
              confirmed: true,
              txHash: txResult.hash,
              blockNumber: txResult.receipt?.blockNumber ?? null,
              explorerUrl: `${ARC_EXPLORER}/tx/${txResult.hash}`,
            }
          : null
      );

      onShowMessage(`Schedule "${label.trim()}" created on Arc Mainnet!`);
      setLabel("");
      setRows([createRow("", "")]);
      setKeeperFeeInput("");
      setFormErrors({});
      setSubView("outgoing");
      onScheduleFinalized();
      void Promise.all([loadSchedules(), loadKeeperHealth()]);
    } catch (error) {
      const msg = isUserWalletRejection(error)
        ? "Scheduled payment rejected in wallet."
        : getTxErrorMessage(error);
      onSetTxLifecycle((prev) =>
        prev
          ? {
              ...prev,
              errorMessage: msg,
              steps: prev.steps.map((s) =>
                s.status === "simulating" ||
                s.status === "awaiting_wallet" ||
                s.status === "confirming_block"
                  ? { ...s, status: "failed" }
                  : s
              ),
            }
          : null
      );
      onShowMessage(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  // On-chain management actions for existing schedules
  const runScheduleAction = async (
    schedule: OnChainScheduleRecord,
    action: "execute" | "fund" | "approve_allowance" | "pause" | "resume" | "cancel"
  ) => {
    if (!wallet || chainLocked) {
      onShowMessage("Connect wallet on Arc Mainnet first.");
      return;
    }
    if (txBusyRef.current) {
      onShowMessage("Wait for the active transaction to finish first.");
      return;
    }
    const ethereum = getEthereum();
    if (!ethereum) return;

    const idKey = schedule.id.toString();
    setActionBusyId(idKey);
    onResetReceiptDismissed();

    const tokenMeta = tokenByLower.get(schedule.token.toLowerCase()) ?? {
      address: schedule.token,
      symbol:
        schedule.token.toLowerCase() === USDC_ERC20_ADDRESS.toLowerCase()
          ? "USDC"
          : schedule.token.toLowerCase() === EURC_ADDRESS.toLowerCase()
            ? "EURC"
            : "ERC20",
      decimals: WUSDC_DECIMALS,
      name: "Token",
      logoURI: null,
      liquidityUsd: null,
    };

    const cycleCost = schedule.totalAmountPerCycle + schedule.keeperFee;
    const topUpCycles = Math.max(1, topUpCyclesById[idKey] ?? 1);
    const skipMissed = resumeSkipById[idKey] ?? true;

    const titleMap: Record<typeof action, string> = {
      execute: `Execute Due Schedule #${idKey}`,
      fund: `Top Up Schedule #${idKey} (+${topUpCycles} cycle${topUpCycles === 1 ? "" : "s"})`,
      approve_allowance: `Approve Allowance for Schedule #${idKey}`,
      pause: `Pause Schedule #${idKey}`,
      resume: `Resume Schedule #${idKey}`,
      cancel: `Cancel & Refund Schedule #${idKey}`,
    };

    const steps: TxStepItem[] =
      action === "fund"
        ? [
            { id: "approve", title: `Approve ${tokenMeta.symbol}`, status: "upcoming" },
            { id: "main", title: titleMap[action], status: "upcoming" },
          ]
        : [{ id: "main", title: titleMap[action], status: "upcoming" }];

    onSetTxLifecycle({ operationTitle: titleMap[action], steps });
    const updateStep = (stepId: string, status: TxStepStatus, extra?: Partial<TxStepItem>) => {
      onSetTxLifecycle((prev) =>
        prev
          ? {
              ...prev,
              steps: prev.steps.map((s) => (s.id === stepId ? { ...s, status, ...extra } : s)),
            }
          : null
      );
    };

    try {
      const provider = new ethers.BrowserProvider(ethereum);
      const net = await provider.getNetwork();
      if (Number(net.chainId) !== ARC_CHAIN_ID) {
        throw new Error(`Switch wallet to ${ARC_NETWORK_LABEL} (5042).`);
      }
      const signer = await provider.getSigner();

      if (action === "approve_allowance") {
        const approveAmt = cycleCost * BigInt(topUpCycles);
        const res = await ensureExactAllowance({
          signer,
          owner: wallet,
          tokenAddress: schedule.token,
          spender: SCHEDULER_CONTRACT_ADDRESS,
          requiredAmount: approveAmt,
          onStage: (stage) => {
            updateStep("main", mapStageToStepStatus(stage));
          },
          onApproveHash: (hash) => {
            updateStep("main", "confirming_block", { txHash: hash });
          },
        });
        updateStep("main", "completed", { txHash: res.approvalTxHash });
        if (res.approvalTxHash) {
          onSetTxLifecycle((prev) =>
            prev
              ? {
                  ...prev,
                  confirmed: true,
                  txHash: res.approvalTxHash,
                  explorerUrl: `${ARC_EXPLORER}/tx/${res.approvalTxHash}`,
                }
              : null
          );
        }
        onShowMessage(
          res.approved
            ? `Allowance approved for ${topUpCycles} cycle(s) of Schedule #${idKey}.`
            : `Existing allowance already covers ${topUpCycles} cycle(s).`
        );
      } else {
        if (action === "fund") {
          const addAmount = cycleCost * BigInt(topUpCycles);
          const approveRes = await ensureExactAllowance({
            signer,
            owner: wallet,
            tokenAddress: schedule.token,
            spender: SCHEDULER_CONTRACT_ADDRESS,
            requiredAmount: addAmount,
            onStage: (stage) => {
              updateStep("approve", mapStageToStepStatus(stage));
            },
            onApproveHash: (hash) => {
              updateStep("approve", "confirming_block", { txHash: hash });
            },
          });
          updateStep("approve", "completed", { txHash: approveRes.approvalTxHash });
        }

        const iface = new ethers.Interface(NEXIO_SCHEDULER_ABI);
        let calldata = "0x";
        if (action === "execute") {
          calldata = iface.encodeFunctionData("executeSchedule", [schedule.id]);
        } else if (action === "fund") {
          calldata = iface.encodeFunctionData("fundSchedule", [schedule.id, topUpCycles]);
        } else if (action === "pause") {
          calldata = iface.encodeFunctionData("pauseSchedule", [schedule.id]);
        } else if (action === "resume") {
          calldata = iface.encodeFunctionData("resumeSchedule", [schedule.id, skipMissed]);
        } else if (action === "cancel") {
          calldata = iface.encodeFunctionData("cancelSchedule", [schedule.id]);
        }

        const txRes = await prepareAndSendTx(
          signer,
          { to: SCHEDULER_CONTRACT_ADDRESS, data: calldata, value: ZERO },
          {
            label: "NexioScheduler",
            onStage: (stage) => {
              updateStep("main", mapStageToStepStatus(stage));
            },
            onHash: (hash) => {
              updateStep("main", "confirming_block", { txHash: hash });
            },
          }
        );

        updateStep("main", "completed", { txHash: txRes.hash });
        onSetTxLifecycle((prev) =>
          prev
            ? {
                ...prev,
                confirmed: true,
                txHash: txRes.hash,
                blockNumber: txRes.receipt?.blockNumber ?? null,
                explorerUrl: `${ARC_EXPLORER}/tx/${txRes.hash}`,
              }
            : null
        );
        onShowMessage(
          action === "cancel"
            ? `Schedule #${idKey} cancelled and escrowed funds refunded to your wallet.`
            : `${titleMap[action]} confirmed on Arc Mainnet.`
        );
      }

      if (action === "cancel") setCancelTarget(null);
      onScheduleFinalized();
      void Promise.all([loadSchedules(), loadKeeperHealth()]);
    } catch (error) {
      const msg = isUserWalletRejection(error)
        ? "Transaction rejected in wallet."
        : getTxErrorMessage(error);
      onSetTxLifecycle((prev) =>
        prev
          ? {
              ...prev,
              errorMessage: msg,
              steps: prev.steps.map((s) =>
                s.status === "simulating" ||
                s.status === "awaiting_wallet" ||
                s.status === "confirming_block"
                  ? { ...s, status: "failed" }
                  : s
              ),
            }
          : null
      );
      onShowMessage(msg);
    } finally {
      setActionBusyId(null);
    }
  };

  const contractLive = Boolean(keeperHealth?.contractDeployed);
  const keeperOnline = Boolean(keeperHealth?.keeperConfigured && !keeperHealth?.keeperLowGas);
  const displayedSchedules = subView === "outgoing" ? outgoingSchedules : incomingSchedules;
  const activeOutgoingCount = outgoingSchedules.filter(
    (s) => s.status === SCHEDULE_STATUS.Active || s.status === SCHEDULE_STATUS.Paused
  ).length;

  const submitLabel = useMemo(() => {
    if (!wallet) return "Connect Wallet";
    if (chainLocked) return "Switch to Arc Mainnet (5042)";
    if (isSubmitting) return "Confirming on Arc Mainnet...";
    if (!isSchedulerAddressConfigured()) return "Awaiting NexioScheduler Deployment";
    if (computedAmounts.totalPerCycle <= ZERO) return "Create Scheduled Payment";
    if (fundingMode === SCHEDULE_FUNDING_MODE.Escrow) {
      return `Escrow & Schedule · ${formatPretty(computedAmounts.upfrontEscrowCost, selectedToken.decimals, 4)} ${selectedToken.symbol}`;
    }
    return `Create Allowance Schedule · ${formatPretty(computedAmounts.cycleCost, selectedToken.decimals, 4)} ${selectedToken.symbol}/cycle`;
  }, [
    wallet,
    chainLocked,
    isSubmitting,
    computedAmounts.totalPerCycle,
    computedAmounts.upfrontEscrowCost,
    computedAmounts.cycleCost,
    fundingMode,
    selectedToken.decimals,
    selectedToken.symbol,
  ]);

  const cardSurface =
    "rounded-[2rem] border border-slate-300 dark:border-white/[0.1] bg-white dark:bg-[#071120]/90 shadow-xl dark:shadow-none";
  const subSurface =
    "rounded-2xl border border-slate-300 dark:border-white/[0.08] bg-slate-100/90 dark:bg-black/30";
  const inputClass =
    "w-full min-h-[46px] rounded-xl border border-slate-300 dark:border-white/12 bg-white dark:bg-[#050c18] px-3.5 py-2.5 text-sm font-bold text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-sky-600 dark:focus:border-cyan-400 focus:outline-none transition";

  return (
    <div className="nx-enter w-full max-w-4xl mx-auto space-y-6">
      {/* Live Automation & Keeper Health Banner */}
      <section className={`${cardSurface} p-5 sm:p-6`}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider ${
                  contractLive && keeperOnline
                    ? "border-emerald-600/40 bg-emerald-100 text-emerald-900 dark:border-emerald-400/40 dark:bg-emerald-500/15 dark:text-emerald-300"
                    : "border-amber-500/45 bg-amber-100 text-amber-950 dark:border-amber-400/40 dark:bg-amber-500/15 dark:text-amber-200"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    contractLive && keeperOnline ? "bg-emerald-600 dark:bg-emerald-400 animate-pulse" : "bg-amber-500"
                  }`}
                />
                {contractLive && keeperOnline
                  ? "Automated Keeper Live"
                  : !isSchedulerAddressConfigured() || !contractLive
                    ? "Contract Deployment Pending"
                    : keeperHealth?.keeperLowGas
                      ? "Keeper Gas Low"
                      : "Permissionless Mode · Keeper Key Unset"}
              </span>
              <span className="text-[11px] font-bold text-slate-600 dark:text-slate-400">
                Non-Custodial On-Chain Escrow &amp; Allowance Engine · Arc Mainnet (5042)
              </span>
            </div>
            <p className="text-xs font-medium text-slate-700 dark:text-slate-300">
              Schedule single transfers or multi-employee company payroll in advance (e.g., set on the 20th for the 1st of every month). Funds execute automatically on-chain with zero manual intervention.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <div className="nx-num rounded-xl border border-slate-300 dark:border-white/10 bg-slate-100 dark:bg-white/[0.04] px-3 py-2 text-right">
              <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Active / Due
              </div>
              <div className="text-sm font-black text-slate-900 dark:text-white">
                {keeperHealth ? `${keeperHealth.activeSchedules} / ${keeperHealth.dueSchedulesCount}` : "—"}
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                void Promise.all([loadKeeperHealth(), loadSchedules()]);
              }}
              aria-label="Refresh scheduler status"
              className="flex h-10 w-10 items-center justify-center rounded-xl border border-slate-300 dark:border-white/12 bg-white dark:bg-white/[0.05] text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-white/10 transition"
            >
              <RefreshCwIcon size={15} className={healthLoading || schedulesLoading ? "animate-spin" : ""} />
            </button>
          </div>
        </div>

        {!contractLive && (
          <div className="mt-4 rounded-xl border border-amber-500/40 bg-amber-50 dark:bg-amber-500/10 px-4 py-3 text-xs font-semibold text-amber-950 dark:text-amber-100 flex items-start gap-2.5">
            <AlertTriangleIcon size={15} className="shrink-0 mt-0.5 text-amber-600 dark:text-amber-300" />
            <div>
              <strong>NexioScheduler.sol</strong> is compiled and audited (12/12 Hardhat security tests passed) and ready for Arc Mainnet deployment via{" "}
              <code className="font-mono font-bold">npm run deploy:scheduler</code>. Once deployed and{" "}
              <code className="font-mono font-bold">SCHEDULER_KEEPER_PRIVATE_KEY</code> is added in Vercel env vars, the Vercel Schedule keeper auto-executes due payrolls every 15 minutes.
            </div>
          </div>
        )}
      </section>

      {/* Sub-Navigation Tabs */}
      <div className="flex flex-wrap items-center gap-2">
        {(
          [
            { id: "create", label: "New Scheduled Payment" },
            { id: "outgoing", label: `Outgoing (${outgoingSchedules.length})`, activeBadge: activeOutgoingCount },
            { id: "incoming", label: `Incoming Payroll (${incomingSchedules.length})` },
          ] as const
        ).map((tab) => {
          const isCurrent = subView === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSubView(tab.id)}
              className={`rounded-full px-4 py-2 text-xs font-extrabold tracking-tight border transition ${
                isCurrent
                  ? "bg-slate-900 text-white border-slate-900 dark:bg-cyan-500/15 dark:text-cyan-300 dark:border-cyan-400/40 shadow-sm"
                  : "bg-white dark:bg-white/[0.04] text-slate-800 dark:text-slate-300 border-slate-300 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/[0.08]"
              }`}
            >
              {tab.label}
            </button>
          );
        })}

        {contractLive && keeperHealth?.schedulerAddress && (
          <a
            href={`${ARC_EXPLORER}/address/${keeperHealth.schedulerAddress}`}
            target="_blank"
            rel="noopener noreferrer"
            className="ml-auto inline-flex items-center gap-1 text-[11px] font-mono font-bold text-sky-800 dark:text-cyan-300 hover:underline"
          >
            <span>Contract {shortAddr(keeperHealth.schedulerAddress)}</span>
            <ExternalLinkIcon size={12} />
          </a>
        )}
      </div>

      {/* SUB-VIEW 1: CREATE SCHEDULED PAYMENT / PAYROLL FORM */}
      {subView === "create" && (
        <form
          onSubmit={(e) => void handleCreateSchedule(e)}
          aria-labelledby={formHeadingId}
          noValidate
          className={`${cardSurface} p-6 sm:p-8 space-y-6`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 id={formHeadingId} className="text-xl sm:text-2xl font-black tracking-tight text-slate-900 dark:text-white">
                Create Automated Schedule
              </h2>
              <p className="text-xs font-medium text-slate-600 dark:text-slate-400 mt-0.5">
                Lock exact funds in non-custodial escrow or authorize treasury pull for exact future paydays.
              </p>
            </div>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-600/30 dark:border-cyan-400/30 bg-sky-50 dark:bg-cyan-500/10 px-3 py-1 text-[11px] font-extrabold text-sky-900 dark:text-cyan-300">
              <ShieldCheckIcon size={13} />
              <span>Ownerless &amp; Cancelable Anytime</span>
            </span>
          </div>

          {/* 1. Title & Token */}
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor={labelInputId} className="block text-xs font-extrabold uppercase tracking-wider text-slate-700 dark:text-slate-300 mb-1.5">
                Schedule Title <span aria-hidden="true" className="text-rose-600">*</span>
              </label>
              <input
                id={labelInputId}
                name="scheduleLabel"
                type="text"
                required
                maxLength={64}
                value={label}
                onChange={(e) => {
                  setLabel(e.target.value);
                  if (formErrors.label) {
                    setFormErrors((prev) => {
                      const next = { ...prev };
                      delete next.label;
                      return next;
                    });
                  }
                }}
                aria-invalid={Boolean(formErrors.label)}
                aria-describedby={`${labelInputId}-hint`}
                placeholder="e.g., Monthly Engineering Payroll"
                className={inputClass}
              />
              <div id={`${labelInputId}-hint`} className="mt-1 flex justify-between text-[11px] font-semibold">
                <span className={formErrors.label ? "text-rose-600 dark:text-rose-400" : "text-slate-500 dark:text-slate-400"}>
                  {formErrors.label ?? "Stored on-chain for accounting & receipts."}
                </span>
                <span className="nx-num text-slate-500 dark:text-slate-400">
                  {utf8ByteLength(label.trim())}/{SCHEDULER_MAX_LABEL_BYTES}B
                </span>
              </div>
            </div>

            <div>
              <label htmlFor={tokenSelectId} className="block text-xs font-extrabold uppercase tracking-wider text-slate-700 dark:text-slate-300 mb-1.5">
                Payment Asset (Arc Mainnet ERC-20)
              </label>
              <select
                id={tokenSelectId}
                name="paymentToken"
                value={selectedToken.address}
                onChange={(e) => setSelectedTokenAddr(e.target.value)}
                className={inputClass}
              >
                {tokens.map((t) => {
                  const lower = t.address.toLowerCase();
                  const bal =
                    lower === USDC_ERC20_ADDRESS.toLowerCase()
                      ? poolUsdcFromNative(usdcBalanceRaw)
                      : lower === EURC_ADDRESS.toLowerCase()
                        ? tokenBalances[lower] ?? eurcBalanceRaw
                        : tokenBalances[lower] ?? ZERO;
                  return (
                    <option key={t.address} value={t.address}>
                      {t.symbol} — {t.name} ({wallet ? `Bal: ${formatPretty(bal, t.decimals, 2)}` : shortAddr(t.address)})
                    </option>
                  );
                })}
              </select>
              <div className="nx-num mt-1 text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                Available:{" "}
                <strong className="text-slate-900 dark:text-white">
                  {formatPretty(selectedTokenBalanceRaw, selectedToken.decimals, 4)} {selectedToken.symbol}
                </strong>
                {selectedToken.address.toLowerCase() === USDC_ERC20_ADDRESS.toLowerCase() && (
                  <span> (0.005 USDC reserved for Arc gas)</span>
                )}
              </div>
            </div>
          </div>

          {/* 2. Recipients (1 to 50 — Single Payment or Multi-Employee Payroll) */}
          <div className={`${subSurface} p-4 sm:p-5 space-y-3.5`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-black uppercase tracking-wider text-slate-800 dark:text-slate-200">
                  Recipients &amp; Per-Cycle Payouts ({rows.length}/{SCHEDULER_MAX_RECIPIENTS})
                </div>
                <p className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                  Supports 0x addresses, <code className="font-mono">.nex</code> domains, Address Book contacts, or bulk CSV paste.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowBulkPaste((v) => !v)}
                  className="rounded-xl border border-slate-300 dark:border-white/12 bg-white dark:bg-white/[0.05] px-3 py-1.5 text-[11px] font-extrabold text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-white/10 transition"
                >
                  {showBulkPaste ? "Close CSV Import" : "Bulk CSV Paste"}
                </button>
                <button
                  type="button"
                  disabled={rows.length >= SCHEDULER_MAX_RECIPIENTS}
                  onClick={() => setRows((prev) => [...prev, createRow("", "")])}
                  className="inline-flex items-center gap-1 rounded-xl border border-sky-600/35 dark:border-cyan-400/35 bg-sky-50 dark:bg-cyan-500/12 px-3 py-1.5 text-[11px] font-extrabold text-sky-900 dark:text-cyan-300 hover:bg-sky-100 dark:hover:bg-cyan-500/20 disabled:opacity-45 transition"
                >
                  <PlusIcon size={13} />
                  <span>Add Employee</span>
                </button>
              </div>
            </div>

            {showBulkPaste && (
              <div className="rounded-xl border border-slate-300 dark:border-white/12 bg-white dark:bg-[#050c18] p-3.5 space-y-2.5">
                <label htmlFor="bulk-payroll-paste" className="block text-[11px] font-extrabold text-slate-700 dark:text-slate-300">
                  Paste one recipient per line: <code className="font-mono">alice.nex, 2500</code> or <code className="font-mono">0x1234..., 1800.50</code>
                </label>
                <textarea
                  id="bulk-payroll-paste"
                  rows={4}
                  value={bulkPasteDraft}
                  onChange={(e) => setBulkPasteDraft(e.target.value)}
                  placeholder={"alice.nex, 3000\nbob.nex, 2500\n0x742d35Cc6634C0532925a3b844Bc454e4438f44e, 1850"}
                  className="w-full rounded-xl border border-slate-300 dark:border-white/12 bg-slate-50 dark:bg-black/40 p-2.5 font-mono text-xs text-slate-900 dark:text-white focus:border-sky-600 focus:outline-none"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowBulkPaste(false)}
                    className="rounded-lg px-3 py-1.5 text-xs font-bold text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleBulkPasteApply}
                    className="nx-btn-primary rounded-lg px-3.5 py-1.5 text-xs font-black"
                  >
                    Import Lines
                  </button>
                </div>
              </div>
            )}

            <div className="space-y-2.5">
              {rows.map((row, idx) => {
                const trimmedTarget = row.target.trim();
                const res = trimmedTarget ? resolvedByTarget[trimmedTarget] : undefined;
                const amtValid = !row.amount.trim() || computedAmounts.parsedAmounts[idx] !== null;
                return (
                  <div
                    key={row.id}
                    className="rounded-xl border border-slate-300/90 dark:border-white/[0.08] bg-white dark:bg-[#050c18]/80 p-3 space-y-2"
                  >
                    <div className="grid gap-2.5 sm:grid-cols-[1fr_180px_auto] items-start">
                      <div className="relative">
                        <label htmlFor={`rec-${row.id}`} className="sr-only">
                          Recipient #{idx + 1} address or .nex domain
                        </label>
                        <div className="flex items-center gap-1.5">
                          <input
                            id={`rec-${row.id}`}
                            type="text"
                            autoCorrect="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            value={row.target}
                            onChange={(e) => {
                              const val = e.target.value;
                              setRows((prev) =>
                                prev.map((item) => (item.id === row.id ? { ...item, target: val } : item))
                              );
                              if (formErrors.recipients) {
                                setFormErrors((prev) => {
                                  const next = { ...prev };
                                  delete next.recipients;
                                  return next;
                                });
                              }
                            }}
                            placeholder={`Recipient #${idx + 1}: 0x… or name.nex`}
                            aria-invalid={Boolean(res && !res.valid)}
                            className={`${inputClass} font-mono text-xs`}
                          />
                          {addressBookContacts.length > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                setContactPickerRowId((prev) => (prev === row.id ? null : row.id))
                              }
                              title="Pick from On-Chain Address Book"
                              aria-label={`Pick recipient #${idx + 1} from Address Book`}
                              className="flex h-[46px] w-[44px] shrink-0 items-center justify-center rounded-xl border border-slate-300 dark:border-white/12 bg-slate-100 dark:bg-white/[0.05] text-slate-700 dark:text-slate-300 hover:border-sky-600 dark:hover:border-cyan-400 transition"
                            >
                              <BookUserIcon size={16} />
                            </button>
                          )}
                        </div>

                        {contactPickerRowId === row.id && addressBookContacts.length > 0 && (
                          <div className="mt-1.5 rounded-xl border border-slate-300 dark:border-white/15 bg-white dark:bg-[#071120] p-1.5 shadow-lg max-h-44 overflow-y-auto space-y-1">
                            {addressBookContacts.map((c) => (
                              <button
                                key={c.recipient}
                                type="button"
                                onClick={() => {
                                  const nextVal = c.domain ? `${c.domain}.nex` : c.recipient;
                                  setRows((prev) =>
                                    prev.map((item) =>
                                      item.id === row.id ? { ...item, target: nextVal } : item
                                    )
                                  );
                                  setContactPickerRowId(null);
                                }}
                                className="w-full rounded-lg px-2.5 py-1.5 text-left text-xs hover:bg-slate-100 dark:hover:bg-white/10 flex items-center justify-between gap-2"
                              >
                                <span className="font-bold text-slate-900 dark:text-white truncate">
                                  {c.label}
                                  {c.domain ? ` (${c.domain}.nex)` : ""}
                                </span>
                                <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                                  {shortAddr(c.recipient)}
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>

                      <div>
                        <label htmlFor={`amt-${row.id}`} className="sr-only">
                          Recipient #{idx + 1} amount in {selectedToken.symbol}
                        </label>
                        <div className="relative">
                          <input
                            id={`amt-${row.id}`}
                            type="text"
                            inputMode="decimal"
                            value={row.amount}
                            onChange={(e) => {
                              const nextAmt = sanitizeDecimalDraft(e.target.value);
                              setRows((prev) =>
                                prev.map((item) => (item.id === row.id ? { ...item, amount: nextAmt } : item))
                              );
                              if (formErrors.recipients) {
                                setFormErrors((prev) => {
                                  const next = { ...prev };
                                  delete next.recipients;
                                  return next;
                                });
                              }
                            }}
                            placeholder="0.00"
                            aria-invalid={!amtValid}
                            className={`${inputClass} nx-num pr-14`}
                          />
                          <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-black text-slate-500 dark:text-slate-400">
                            {selectedToken.symbol}
                          </span>
                        </div>
                      </div>

                      {rows.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setRows((prev) => prev.filter((item) => item.id !== row.id))}
                          aria-label={`Remove recipient #${idx + 1}`}
                          className="flex h-[46px] w-[42px] items-center justify-center rounded-xl border border-slate-300 dark:border-white/10 text-slate-500 hover:border-rose-500 hover:text-rose-600 dark:hover:text-rose-400 transition"
                        >
                          <CloseIcon size={15} />
                        </button>
                      )}
                    </div>

                    {trimmedTarget && (
                      <div className="text-[11px] font-semibold flex items-center gap-1.5">
                        {resolvingRecipients && !res ? (
                          <span className="text-slate-500 dark:text-slate-400">Verifying on Arc Mainnet…</span>
                        ) : res?.valid && res.address ? (
                          <span className="inline-flex items-center gap-1 text-emerald-800 dark:text-emerald-300 font-mono">
                            <CheckIcon size={12} />
                            <span>
                              {res.domain ? `${res.domain}.nex → ${shortAddr(res.address)}` : shortAddr(res.address)}
                            </span>
                          </span>
                        ) : res && !res.valid ? (
                          <span className="text-rose-700 dark:text-rose-400">
                            {res.error ?? "Invalid address or unregistered .nex domain."}
                          </span>
                        ) : null}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {formErrors.recipients && (
              <p role="alert" className="text-xs font-bold text-rose-700 dark:text-rose-400">
                {formErrors.recipients}
              </p>
            )}
          </div>

          {/* 3. Timing, Timezone & Recurrence (Temporal ZonedDateTime + Exact Calendar Months) */}
          <div className={`${subSurface} p-4 sm:p-5 space-y-4`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-black uppercase tracking-wider text-slate-800 dark:text-slate-200">
                Payday Schedule &amp; Calendar Recurrence
              </div>
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    { id: "first_next_month", label: "1st of Next Month" },
                    { id: "fifteenth_next", label: "15th of Month" },
                    { id: "tomorrow_9am", label: "Tomorrow 09:00" },
                    { id: "in_one_hour", label: "In 1 Hour" },
                  ] as const
                ).map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => applyPreset(preset.id)}
                    className="rounded-full border border-slate-300 dark:border-white/12 bg-white dark:bg-white/[0.05] px-2.5 py-1 text-[11px] font-bold text-slate-800 dark:text-slate-200 hover:border-sky-600 dark:hover:border-cyan-400 transition"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid gap-3.5 sm:grid-cols-3">
              <div>
                <label htmlFor={dateInputId} className="block text-[11px] font-extrabold uppercase tracking-wider text-slate-700 dark:text-slate-300 mb-1">
                  First Execution Date
                </label>
                <input
                  id={dateInputId}
                  name="executionDate"
                  type="date"
                  required
                  value={dateStr}
                  onChange={(e) => {
                    setDateStr(e.target.value);
                    setFormErrors((prev) => {
                      const next = { ...prev };
                      delete next.timing;
                      return next;
                    });
                  }}
                  aria-invalid={Boolean(formErrors.timing)}
                  className={inputClass}
                />
              </div>

              <div>
                <label htmlFor={timeInputId} className="block text-[11px] font-extrabold uppercase tracking-wider text-slate-700 dark:text-slate-300 mb-1">
                  Time of Day
                </label>
                <input
                  id={timeInputId}
                  name="executionTime"
                  type="time"
                  required
                  value={timeStr}
                  onChange={(e) => {
                    setTimeStr(e.target.value);
                    setFormErrors((prev) => {
                      const next = { ...prev };
                      delete next.timing;
                      return next;
                    });
                  }}
                  aria-invalid={Boolean(formErrors.timing)}
                  className={inputClass}
                />
              </div>

              <div>
                <label htmlFor={tzSelectId} className="block text-[11px] font-extrabold uppercase tracking-wider text-slate-700 dark:text-slate-300 mb-1">
                  IANA Timezone
                </label>
                <select
                  id={tzSelectId}
                  name="timeZone"
                  value={timeZone}
                  onChange={(e) => setTimeZone(e.target.value)}
                  className={inputClass}
                >
                  {timezoneOptions.map((tz) => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {resolvedTiming?.hasDstConflict && (
              <div
                role="status"
                className="rounded-xl border border-amber-500/45 bg-amber-50 dark:bg-amber-500/12 px-3.5 py-2.5 text-xs font-semibold text-amber-950 dark:text-amber-100"
              >
                DST transition detected for this local wall-clock time in <strong>{timeZone}</strong>. Resolved safely to{" "}
                <strong className="nx-num">{resolvedTiming.localFormatted}</strong> ({resolvedTiming.utcFormatted}).
              </div>
            )}

            {/* Cadence Radio Group (2-5 mutually exclusive choices as radios per modern-web-guidance) */}
            <fieldset className="space-y-2">
              <legend className="text-[11px] font-extrabold uppercase tracking-wider text-slate-700 dark:text-slate-300">
                Frequency
              </legend>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                {(
                  [
                    { code: SCHEDULE_CADENCE.Once, label: "One-Time" },
                    { code: SCHEDULE_CADENCE.Monthly, label: "Monthly" },
                    { code: SCHEDULE_CADENCE.BiWeekly, label: "Bi-Weekly" },
                    { code: SCHEDULE_CADENCE.Weekly, label: "Weekly" },
                    { code: SCHEDULE_CADENCE.Daily, label: "Daily" },
                  ] as const
                ).map((opt) => {
                  const selected = cadence === opt.code;
                  return (
                    <label
                      key={opt.code}
                      className={`cursor-pointer rounded-xl border px-3 py-2.5 text-xs font-extrabold flex items-center justify-center gap-2 transition ${
                        selected
                          ? "border-sky-600 dark:border-cyan-400 bg-sky-50 dark:bg-cyan-500/15 text-sky-950 dark:text-cyan-200"
                          : "border-slate-300 dark:border-white/10 bg-white dark:bg-white/[0.03] text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-white/[0.06]"
                      }`}
                    >
                      <input
                        type="radio"
                        name="scheduleCadence"
                        value={opt.code}
                        checked={selected}
                        onChange={() => setCadence(opt.code)}
                        className="accent-sky-600 dark:accent-cyan-400"
                      />
                      <span>{opt.label}</span>
                    </label>
                  );
                })}
              </div>
            </fieldset>

            {cadence !== SCHEDULE_CADENCE.Once && (
              <div className="flex flex-wrap items-center gap-3 pt-1">
                <label className="inline-flex items-center gap-2 text-xs font-bold text-slate-800 dark:text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={indefinite}
                    onChange={(e) => setIndefinite(e.target.checked)}
                    className="h-4 w-4 accent-sky-600 dark:accent-cyan-400"
                  />
                  <span>Indefinite recurring payroll (runs until cancelled)</span>
                </label>

                {!indefinite && (
                  <div className="flex items-center gap-2 ml-auto">
                    <span className="text-xs font-bold text-slate-700 dark:text-slate-300">Total Cycles:</span>
                    {[3, 6, 12].map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setMaxExecutionsInput(String(n))}
                        className={`nx-num rounded-lg border px-2.5 py-1 text-xs font-extrabold transition ${
                          maxExecutionsInput === String(n)
                            ? "border-sky-600 dark:border-cyan-400 bg-sky-100 dark:bg-cyan-500/20 text-sky-900 dark:text-cyan-200"
                            : "border-slate-300 dark:border-white/10 bg-white dark:bg-white/[0.04] text-slate-700 dark:text-slate-300"
                        }`}
                      >
                        {n}
                      </button>
                    ))}
                    <input
                      type="text"
                      inputMode="numeric"
                      aria-label="Custom total cycles"
                      value={maxExecutionsInput}
                      onChange={(e) => setMaxExecutionsInput(e.target.value.replace(/\D/g, "").slice(0, 3))}
                      className="nx-num w-16 rounded-lg border border-slate-300 dark:border-white/12 bg-white dark:bg-[#050c18] px-2.5 py-1 text-xs font-bold text-center text-slate-900 dark:text-white"
                    />
                  </div>
                )}
              </div>
            )}

            {/* Calendar-Accurate Execution Preview */}
            {resolvedTiming && (
              <div className="rounded-xl border border-slate-300/90 dark:border-white/[0.08] bg-white dark:bg-[#050c18] p-3.5 space-y-2">
                <div className="text-[11px] font-black uppercase tracking-wider text-sky-900 dark:text-cyan-300">
                  Verified On-Chain Execution Preview
                </div>
                <div className="grid gap-1.5 sm:grid-cols-2">
                  {resolvedTiming.previewOccurrences.map((occ) => (
                    <div
                      key={occ.cycle}
                      className="nx-num flex items-center justify-between gap-2 rounded-lg bg-slate-100/90 dark:bg-white/[0.04] px-3 py-1.5 text-[11px]"
                    >
                      <span className="font-black text-slate-700 dark:text-slate-300">
                        Cycle #{occ.cycle}
                      </span>
                      <span className="font-bold text-slate-900 dark:text-white truncate">
                        {occ.localFormatted}
                      </span>
                    </div>
                  ))}
                </div>
                <div className="nx-num text-[10px] font-mono text-slate-500 dark:text-slate-400">
                  First execution anchor: {resolvedTiming.utcFormatted} (Unix {resolvedTiming.epochSeconds})
                  {cadence === SCHEDULE_CADENCE.Monthly ? " · Exact Gregorian day-of-month (no 30-day drift)" : ""}
                </div>
              </div>
            )}

            {formErrors.timing && (
              <p role="alert" className="text-xs font-bold text-rose-700 dark:text-rose-400">
                {formErrors.timing}
              </p>
            )}
          </div>

          {/* 4. Funding Model & Optional Keeper Tip */}
          <div className="grid gap-4 md:grid-cols-2">
            <fieldset className={`${subSurface} p-4 space-y-3`}>
              <legend className="text-xs font-black uppercase tracking-wider text-slate-800 dark:text-slate-200 px-1">
                Funding Architecture
              </legend>

              <label
                className={`block cursor-pointer rounded-xl border p-3 transition ${
                  fundingMode === SCHEDULE_FUNDING_MODE.Escrow
                    ? "border-sky-600 dark:border-cyan-400 bg-sky-50 dark:bg-cyan-500/12"
                    : "border-slate-300 dark:border-white/10 bg-white dark:bg-white/[0.03]"
                }`}
              >
                <div className="flex items-start gap-2.5">
                  <input
                    type="radio"
                    name="fundingMode"
                    checked={fundingMode === SCHEDULE_FUNDING_MODE.Escrow}
                    onChange={() => setFundingMode(SCHEDULE_FUNDING_MODE.Escrow)}
                    className="mt-0.5 accent-sky-600 dark:accent-cyan-400"
                  />
                  <div className="text-xs">
                    <div className="font-black text-slate-900 dark:text-white">
                      Pre-Funded Escrow (Recommended)
                    </div>
                    <p className="mt-0.5 text-[11px] font-medium text-slate-600 dark:text-slate-400">
                      Lock exact funds on-chain for guaranteed payday solvency. Top up anytime; cancel for instant 100% refund.
                    </p>
                  </div>
                </div>
              </label>

              <label
                className={`block cursor-pointer rounded-xl border p-3 transition ${
                  fundingMode === SCHEDULE_FUNDING_MODE.Allowance
                    ? "border-sky-600 dark:border-cyan-400 bg-sky-50 dark:bg-cyan-500/12"
                    : "border-slate-300 dark:border-white/10 bg-white dark:bg-white/[0.03]"
                }`}
              >
                <div className="flex items-start gap-2.5">
                  <input
                    type="radio"
                    name="fundingMode"
                    checked={fundingMode === SCHEDULE_FUNDING_MODE.Allowance}
                    onChange={() => setFundingMode(SCHEDULE_FUNDING_MODE.Allowance)}
                    className="mt-0.5 accent-sky-600 dark:accent-cyan-400"
                  />
                  <div className="text-xs">
                    <div className="font-black text-slate-900 dark:text-white">
                      Treasury Allowance Pull
                    </div>
                    <p className="mt-0.5 text-[11px] font-medium text-slate-600 dark:text-slate-400">
                      Funds stay in your wallet until payday. Contract pulls directly to employees at execution time.
                    </p>
                  </div>
                </div>
              </label>
            </fieldset>

            <div className={`${subSurface} p-4 space-y-3.5`}>
              {fundingMode === SCHEDULE_FUNDING_MODE.Escrow ? (
                <div>
                  <label htmlFor="escrow-cycles" className="block text-xs font-extrabold uppercase tracking-wider text-slate-700 dark:text-slate-300 mb-1">
                    Cycles Funded Upfront
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id="escrow-cycles"
                      type="text"
                      inputMode="numeric"
                      disabled={cadence === SCHEDULE_CADENCE.Once}
                      value={cadence === SCHEDULE_CADENCE.Once ? "1" : fundedCyclesInput}
                      onChange={(e) => setFundedCyclesInput(e.target.value.replace(/\D/g, "").slice(0, 3))}
                      className={`${inputClass} nx-num w-24 text-center`}
                    />
                    {cadence !== SCHEDULE_CADENCE.Once && effectiveMaxExecutions > 1 && (
                      <button
                        type="button"
                        onClick={() => setFundedCyclesInput(String(effectiveMaxExecutions))}
                        className="rounded-xl border border-slate-300 dark:border-white/12 bg-white dark:bg-white/[0.05] px-3 py-2.5 text-xs font-bold text-slate-800 dark:text-slate-200 hover:border-sky-600 transition"
                      >
                        Fund All {effectiveMaxExecutions} Cycles
                      </button>
                    )}
                  </div>
                  <p className="mt-1 text-[11px] font-medium text-slate-600 dark:text-slate-400">
                    Deposit 1 cycle now or multiple months upfront; you can add more cycles anytime.
                  </p>
                </div>
              ) : (
                <div>
                  <label htmlFor="allowance-cycles" className="block text-xs font-extrabold uppercase tracking-wider text-slate-700 dark:text-slate-300 mb-1">
                    Approve Allowance Coverage (Cycles)
                  </label>
                  <input
                    id="allowance-cycles"
                    type="text"
                    inputMode="numeric"
                    value={allowanceCyclesInput}
                    onChange={(e) => setAllowanceCyclesInput(e.target.value.replace(/\D/g, "").slice(0, 3))}
                    className={`${inputClass} nx-num w-28 text-center`}
                  />
                  <p className="mt-1 text-[11px] font-medium text-slate-600 dark:text-slate-400">
                    Exact ERC-20 allowance approved now so the automated keeper can execute without re-signing.
                  </p>
                </div>
              )}

              <div>
                <label htmlFor={keeperFeeId} className="block text-xs font-extrabold uppercase tracking-wider text-slate-700 dark:text-slate-300 mb-1">
                  Optional Keeper Gas Tip (Per Cycle)
                </label>
                <div className="relative">
                  <input
                    id={keeperFeeId}
                    type="text"
                    inputMode="decimal"
                    value={keeperFeeInput}
                    onChange={(e) => {
                      setKeeperFeeInput(sanitizeDecimalDraft(e.target.value));
                      if (formErrors.keeperFee) {
                        setFormErrors((prev) => {
                          const next = { ...prev };
                          delete next.keeperFee;
                          return next;
                        });
                      }
                    }}
                    placeholder="0.00 (Free via Nexio Keeper)"
                    aria-invalid={Boolean(formErrors.keeperFee)}
                    className={`${inputClass} nx-num pr-16`}
                  />
                  <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-black text-slate-500 dark:text-slate-400">
                    {selectedToken.symbol}
                  </span>
                </div>
                <p className={`mt-1 text-[11px] font-medium ${formErrors.keeperFee ? "text-rose-700 dark:text-rose-400" : "text-slate-600 dark:text-slate-400"}`}>
                  {formErrors.keeperFee ?? "0 by default. Optional tip (<=5%) incentivizes decentralized third-party keepers."}
                </p>
              </div>
            </div>
          </div>

          {/* 5. Exact Cost Summary & Submit */}
          <div className="rounded-2xl border border-slate-300 dark:border-white/10 bg-slate-50 dark:bg-black/40 p-4 nx-num text-xs space-y-1.5">
            <div className="flex justify-between font-bold text-slate-700 dark:text-slate-300">
              <span>Per-Cycle Payout ({rows.length} {rows.length === 1 ? "recipient" : "recipients"})</span>
              <span className="text-slate-900 dark:text-white">
                {formatPretty(computedAmounts.totalPerCycle, selectedToken.decimals, 4)} {selectedToken.symbol}
              </span>
            </div>
            {computedAmounts.keeperFeeRaw > ZERO && (
              <div className="flex justify-between font-semibold text-slate-600 dark:text-slate-400">
                <span>Keeper Gas Tip / Cycle</span>
                <span>
                  {formatPretty(computedAmounts.keeperFeeRaw, selectedToken.decimals, 4)} {selectedToken.symbol}
                </span>
              </div>
            )}
            <div className="flex justify-between font-black text-sm pt-1.5 border-t border-slate-300 dark:border-white/10 text-slate-900 dark:text-white">
              <span>
                {fundingMode === SCHEDULE_FUNDING_MODE.Escrow
                  ? `Upfront Escrow Deposit (${effectiveFundedCycles} ${effectiveFundedCycles === 1 ? "cycle" : "cycles"})`
                  : `Allowance Approval (${effectiveAllowanceCycles} ${effectiveAllowanceCycles === 1 ? "cycle" : "cycles"})`}
              </span>
              <span className="text-sky-800 dark:text-cyan-300">
                {formatPretty(
                  fundingMode === SCHEDULE_FUNDING_MODE.Escrow
                    ? computedAmounts.upfrontEscrowCost
                    : computedAmounts.targetAllowanceAmount,
                  selectedToken.decimals,
                  4
                )}{" "}
                {selectedToken.symbol}
              </span>
            </div>
          </div>

          {formErrors.funding && (
            <p role="alert" className="text-xs font-bold text-rose-700 dark:text-rose-400">
              {formErrors.funding}
            </p>
          )}

          <button
            type="submit"
            disabled={isSubmitting || (Boolean(wallet) && !chainLocked && !isSchedulerAddressConfigured())}
            className="nx-btn-primary w-full rounded-2xl py-4 text-sm sm:text-base font-black inline-flex items-center justify-center gap-2"
          >
            {isSubmitting && <RadarSpinner size={16} />}
            <span>{submitLabel}</span>
          </button>

          {isSubmitting && txLifecycle && (
            <TxLifecycleStepper steps={txLifecycle.steps} explorerUrl={ARC_EXPLORER} compact />
          )}
        </form>
      )}

      {/* SUB-VIEW 2 & 3: OUTGOING & INCOMING SCHEDULES */}
      {(subView === "outgoing" || subView === "incoming") && (
        <section className={`${cardSurface} p-5 sm:p-7 space-y-4`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 id={tableCaptionId} className="text-lg sm:text-xl font-black text-slate-900 dark:text-white">
                {subView === "outgoing" ? "Outgoing Company & Treasury Schedules" : "Incoming Scheduled Payments & Salaries"}
              </h2>
              <p className="text-xs font-medium text-slate-600 dark:text-slate-400">
                {subView === "outgoing"
                  ? "Manage funding, pause/resume, execute due runs, or cancel for instant 100% escrow refund."
                  : "Schedules where your connected wallet is listed as an on-chain beneficiary."}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadSchedules()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 dark:border-white/12 bg-white dark:bg-white/[0.05] px-3 py-1.5 text-xs font-bold text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-white/10"
            >
              <RefreshCwIcon size={13} className={schedulesLoading ? "animate-spin" : ""} />
              <span>Sync On-Chain</span>
            </button>
          </div>

          {!wallet ? (
            <div className={`${subSurface} p-8 text-center space-y-3`}>
              <p className="text-sm font-bold text-slate-700 dark:text-slate-300">
                Connect your wallet to inspect live on-chain schedules on Arc Mainnet.
              </p>
              <button
                type="button"
                onClick={() => void onConnectWallet()}
                className="nx-btn-primary rounded-full px-6 py-2.5 text-xs font-black"
              >
                Connect Wallet
              </button>
            </div>
          ) : schedulesLoading && displayedSchedules.length === 0 ? (
            <div className={`${subSurface} p-8 flex items-center justify-center gap-2.5 text-xs font-bold text-slate-600 dark:text-slate-400`}>
              <RadarSpinner size={16} />
              <span>Reading live NexioScheduler state from Arc Mainnet…</span>
            </div>
          ) : displayedSchedules.length === 0 ? (
            <div className={`${subSurface} p-8 text-center space-y-2.5`}>
              <p className="text-sm font-bold text-slate-800 dark:text-slate-200">
                {subView === "outgoing"
                  ? "No outgoing scheduled payments yet."
                  : "No incoming scheduled payments linked to this wallet."}
              </p>
              {subView === "outgoing" && (
                <button
                  type="button"
                  onClick={() => setSubView("create")}
                  className="nx-btn-primary rounded-full px-5 py-2 text-xs font-black"
                >
                  Create First Schedule
                </button>
              )}
            </div>
          ) : (
            <div
              tabIndex={0}
              role="region"
              aria-labelledby={tableCaptionId}
              className="overflow-x-auto space-y-3 focus-visible:outline-2 focus-visible:outline-sky-600 rounded-2xl"
            >
              {displayedSchedules.map((sched) => {
                const idKey = sched.id.toString();
                const isSender = sched.sender.toLowerCase() === wallet.toLowerCase();
                const tokenMeta = tokenByLower.get(sched.token.toLowerCase());
                const sym =
                  tokenMeta?.symbol ??
                  (sched.token.toLowerCase() === USDC_ERC20_ADDRESS.toLowerCase()
                    ? "USDC"
                    : sched.token.toLowerCase() === EURC_ADDRESS.toLowerCase()
                      ? "EURC"
                      : "ERC20");
                const dec = tokenMeta?.decimals ?? WUSDC_DECIMALS;
                const cycleCost = sched.totalAmountPerCycle + sched.keeperFee;
                const fundedCyclesLeft =
                  sched.fundingMode === SCHEDULE_FUNDING_MODE.Escrow && cycleCost > ZERO
                    ? Number(sched.escrowBalance / cycleCost)
                    : null;
                const nextFmt = formatEpochLocalAndUtc(sched.nextExecutionTime, timeZone);
                const expanded = expandedScheduleId === idKey;
                const isBusy = actionBusyId === idKey;
                const needsFunding =
                  sched.status === SCHEDULE_STATUS.Active &&
                  (sched.execReason === SCHEDULER_EXEC_REASON.InsufficientEscrow ||
                    sched.execReason === SCHEDULER_EXEC_REASON.InsufficientAllowance ||
                    sched.execReason === SCHEDULER_EXEC_REASON.InsufficientBalance);

                return (
                  <article
                    key={idKey}
                    className="rounded-2xl border border-slate-300 dark:border-white/[0.1] bg-slate-50/90 dark:bg-black/35 p-4 sm:p-5 space-y-3.5"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-black text-slate-500 dark:text-slate-400">
                            #{idKey}
                          </span>
                          <h3 className="text-base font-black text-slate-900 dark:text-white">
                            {sched.label}
                          </h3>
                          <span
                            className={`rounded-full px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider ${
                              sched.isExecutableNow
                                ? "bg-emerald-100 text-emerald-900 border border-emerald-400 dark:bg-emerald-500/20 dark:text-emerald-300 dark:border-emerald-400/40"
                                : sched.status === SCHEDULE_STATUS.Active
                                  ? "bg-sky-100 text-sky-900 dark:bg-cyan-500/15 dark:text-cyan-300"
                                  : sched.status === SCHEDULE_STATUS.Paused
                                    ? "bg-amber-100 text-amber-950 dark:bg-amber-500/20 dark:text-amber-200"
                                    : sched.status === SCHEDULE_STATUS.Completed
                                      ? "bg-emerald-100 text-emerald-900 dark:bg-emerald-500/15 dark:text-emerald-300"
                                      : "bg-slate-200 text-slate-700 dark:bg-white/10 dark:text-slate-400"
                            }`}
                          >
                            {sched.isExecutableNow ? "Due · Executable" : statusLabel(sched.status)}
                          </span>
                          <span className="rounded-full border border-slate-300 dark:border-white/10 px-2 py-0.5 text-[10px] font-bold text-slate-700 dark:text-slate-300">
                            {cadenceLabel(sched.cadence)} · {fundingModeLabel(sched.fundingMode)}
                          </span>
                        </div>
                        <div className="nx-num text-xs font-semibold text-slate-600 dark:text-slate-400">
                          {sched.recipients.length} {sched.recipients.length === 1 ? "recipient" : "recipients"} ·{" "}
                          <strong className="text-slate-900 dark:text-white">
                            {formatPretty(sched.totalAmountPerCycle, dec, 4)} {sym}
                          </strong>{" "}
                          per cycle · Executed {sched.executedCount}/
                          {sched.maxExecutions === 0 ? "∞" : sched.maxExecutions}
                        </div>
                      </div>

                      <div className="nx-num text-right">
                        {sched.status === SCHEDULE_STATUS.Active && sched.nextExecutionTime > 0 && (
                          <>
                            <div className="text-xs font-black text-sky-900 dark:text-cyan-300">
                              {formatCountdown(sched.nextExecutionTime, effectiveNowSec)}
                            </div>
                            <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                              {nextFmt.local}
                            </div>
                          </>
                        )}
                        {sched.fundingMode === SCHEDULE_FUNDING_MODE.Escrow && (
                          <div className="text-[11px] font-bold text-slate-700 dark:text-slate-300 mt-0.5">
                            Escrow: {formatPretty(sched.escrowBalance, dec, 4)} {sym}
                            {fundedCyclesLeft !== null ? ` (${fundedCyclesLeft} cycles)` : ""}
                          </div>
                        )}
                      </div>
                    </div>

                    {needsFunding && (
                      <div className="rounded-xl border border-amber-500/45 bg-amber-50 dark:bg-amber-500/12 px-3 py-2 text-xs font-bold text-amber-950 dark:text-amber-100">
                        {execReasonMessage(sched.execReason)}
                      </div>
                    )}

                    {/* Controls */}
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setExpandedScheduleId(expanded ? null : idKey)}
                        className="rounded-xl border border-slate-300 dark:border-white/12 bg-white dark:bg-white/[0.04] px-3 py-1.5 text-xs font-bold text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-white/10"
                      >
                        {expanded ? "Hide Recipients" : `View Recipients (${sched.recipients.length})`}
                      </button>

                      {/* Permissionless Execute Now button when due & executable */}
                      {sched.isDueNow && sched.isExecutableNow && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void runScheduleAction(sched, "execute")}
                          className="nx-btn-primary rounded-xl px-3.5 py-1.5 text-xs font-black inline-flex items-center gap-1.5"
                        >
                          {isBusy && <RadarSpinner size={12} />}
                          <span>Execute Due Now</span>
                        </button>
                      )}

                      {isSender &&
                        (sched.status === SCHEDULE_STATUS.Active ||
                          sched.status === SCHEDULE_STATUS.Paused) && (
                          <>
                            {sched.fundingMode === SCHEDULE_FUNDING_MODE.Escrow &&
                              (sched.maxExecutions === 0 ||
                                sched.escrowBalance <
                                  BigInt(sched.maxExecutions - sched.executedCount) * cycleCost) && (
                                <div className="inline-flex items-center gap-1 rounded-xl border border-slate-300 dark:border-white/12 bg-white dark:bg-white/[0.04] p-1">
                                  <select
                                    aria-label={`Cycles to top up for schedule #${idKey}`}
                                    value={topUpCyclesById[idKey] ?? 1}
                                    onChange={(e) =>
                                      setTopUpCyclesById((prev) => ({
                                        ...prev,
                                        [idKey]: Number(e.target.value),
                                      }))
                                    }
                                    className="bg-transparent px-1.5 text-xs font-bold text-slate-800 dark:text-slate-200 focus:outline-none"
                                  >
                                    {[1, 2, 3, 6].map((n) => (
                                      <option key={n} value={n} className="text-slate-900">
                                        +{n} cyc
                                      </option>
                                    ))}
                                  </select>
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void runScheduleAction(sched, "fund")}
                                    className="rounded-lg bg-sky-700 dark:bg-cyan-500/20 px-2.5 py-1 text-[11px] font-black text-white dark:text-cyan-200 hover:brightness-110"
                                  >
                                    Top Up
                                  </button>
                                </div>
                              )}

                            {sched.fundingMode === SCHEDULE_FUNDING_MODE.Allowance &&
                              sched.execReason === SCHEDULER_EXEC_REASON.InsufficientAllowance && (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => void runScheduleAction(sched, "approve_allowance")}
                                  className="rounded-xl border border-sky-600/40 bg-sky-50 dark:bg-cyan-500/15 px-3 py-1.5 text-xs font-extrabold text-sky-900 dark:text-cyan-300"
                                >
                                  Approve Allowance
                                </button>
                              )}

                            {sched.status === SCHEDULE_STATUS.Active ? (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void runScheduleAction(sched, "pause")}
                                className="rounded-xl border border-amber-500/40 bg-amber-50 dark:bg-amber-500/10 px-3 py-1.5 text-xs font-extrabold text-amber-950 dark:text-amber-200"
                              >
                                Pause
                              </button>
                            ) : (
                              <div className="inline-flex items-center gap-2">
                                <label className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-700 dark:text-slate-300">
                                  <input
                                    type="checkbox"
                                    checked={resumeSkipById[idKey] ?? true}
                                    onChange={(e) =>
                                      setResumeSkipById((prev) => ({
                                        ...prev,
                                        [idKey]: e.target.checked,
                                      }))
                                    }
                                    className="accent-sky-600"
                                  />
                                  <span>Skip missed</span>
                                </label>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => void runScheduleAction(sched, "resume")}
                                  className="rounded-xl border border-emerald-600/40 bg-emerald-50 dark:bg-emerald-500/15 px-3 py-1.5 text-xs font-extrabold text-emerald-900 dark:text-emerald-300"
                                >
                                  Resume
                                </button>
                              </div>
                            )}

                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => setCancelTarget(sched)}
                              className="ml-auto rounded-xl border border-rose-500/40 bg-rose-50 dark:bg-rose-500/12 px-3 py-1.5 text-xs font-extrabold text-rose-800 dark:text-rose-300 hover:bg-rose-600 hover:text-white transition"
                            >
                              {sched.escrowBalance > ZERO ? "Cancel & Refund" : "Cancel"}
                            </button>
                          </>
                        )}
                    </div>

                    {isBusy && txLifecycle && (
                      <TxLifecycleStepper steps={txLifecycle.steps} explorerUrl={ARC_EXPLORER} compact />
                    )}

                    {/* Recipient Breakdown Table */}
                    {expanded && (
                      <div className="overflow-x-auto rounded-xl border border-slate-300 dark:border-white/10 bg-white dark:bg-[#050c18]">
                        <table className="w-full text-left text-xs">
                          <thead className="bg-slate-100 dark:bg-white/[0.04] text-[10px] font-black uppercase tracking-wider text-slate-600 dark:text-slate-400">
                            <tr>
                              <th className="px-3.5 py-2.5">#</th>
                              <th className="px-3.5 py-2.5">Recipient</th>
                              <th className="px-3.5 py-2.5 text-right">Per-Cycle Payout</th>
                            </tr>
                          </thead>
                          <tbody>
                            {sched.recipients.map((rec, i) => (
                              <tr
                                key={`${rec}-${i}`}
                                className="border-t border-slate-200 dark:border-white/[0.06]"
                              >
                                <th className="px-3.5 py-2 font-mono font-bold text-slate-500">
                                  {i + 1}
                                </th>
                                <td className="px-3.5 py-2 font-mono font-semibold text-slate-900 dark:text-slate-200">
                                  <a
                                    href={`${ARC_EXPLORER}/address/${rec}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="hover:underline"
                                  >
                                    {rec}
                                  </a>
                                </td>
                                <td className="nx-num px-3.5 py-2 text-right font-black text-slate-900 dark:text-white">
                                  {formatPretty(sched.amounts[i] ?? ZERO, dec, 4)} {sym}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Native Accessible <dialog> Confirmation Modal for Cancel & Refund */}
      <dialog
        ref={cancelDialogRef}
        onCancel={() => setCancelTarget(null)}
        onClick={(e) => {
          if (e.target === cancelDialogRef.current) setCancelTarget(null);
        }}
        className="m-auto w-[min(92vw,440px)] rounded-3xl border border-slate-300 dark:border-white/15 bg-white dark:bg-[#071120] p-6 text-slate-900 dark:text-white shadow-2xl backdrop:bg-slate-950/65 backdrop:backdrop-blur-sm"
      >
        {cancelTarget && (
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-lg font-black">Cancel Schedule #{cancelTarget.id.toString()}?</h3>
                <p className="text-xs font-medium text-slate-600 dark:text-slate-400 mt-1">
                  {cancelTarget.label}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCancelTarget(null)}
                aria-label="Close confirmation dialog"
                className="rounded-full p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-white/10"
              >
                <CloseIcon size={16} />
              </button>
            </div>

            <div className="rounded-2xl border border-emerald-600/35 bg-emerald-50 dark:bg-emerald-500/10 p-3.5 text-xs font-semibold text-emerald-950 dark:text-emerald-100">
              {cancelTarget.escrowBalance > ZERO ? (
                <>
                  <strong>100% Instant Escrow Refund:</strong> Cancelling permanently stops future executions and immediately returns{" "}
                  <strong className="nx-num">
                    {formatPretty(
                      cancelTarget.escrowBalance,
                      tokenByLower.get(cancelTarget.token.toLowerCase())?.decimals ?? WUSDC_DECIMALS,
                      4
                    )}{" "}
                    {tokenByLower.get(cancelTarget.token.toLowerCase())?.symbol ?? "tokens"}
                  </strong>{" "}
                  back to your wallet.
                </>
              ) : (
                <>
                  Cancelling permanently stops future executions for this Allowance-mode schedule. No funds are locked in the contract.
                </>
              )}
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setCancelTarget(null)}
                className="rounded-xl border border-slate-300 dark:border-white/15 px-4 py-2 text-xs font-extrabold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/10"
              >
                Keep Schedule
              </button>
              <button
                type="button"
                disabled={actionBusyId === cancelTarget.id.toString()}
                onClick={() => void runScheduleAction(cancelTarget, "cancel")}
                className="rounded-xl bg-rose-600 hover:bg-rose-700 px-4 py-2 text-xs font-black text-white inline-flex items-center gap-1.5"
              >
                {actionBusyId === cancelTarget.id.toString() && <RadarSpinner size={13} />}
                <span>Confirm Cancel</span>
              </button>
            </div>
          </div>
        )}
      </dialog>
    </div>
  );
}
