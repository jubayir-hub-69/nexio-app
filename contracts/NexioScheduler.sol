// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20Minimal {
    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
}

/// @title Nexio Automated Payment & Payroll Scheduler
/// @notice Immutable, ownerless, non-custodial on-chain scheduler for single and multi-recipient
///         ERC-20 payments (including Arc Mainnet USDC precompile 0x3600...0000 and EURC).
///         Supports pre-funded Escrow (with 100% instant refund on cancel) and Treasury Allowance
///         just-in-time pull, exact Gregorian calendar monthly dates (no 30-day drift), and
///         permissionless due execution with optional keeper gas bounty.
contract NexioScheduler {
    uint256 public constant MAX_RECIPIENTS_PER_SCHEDULE = 50;
    uint256 public constant MAX_ACTIVE_SCHEDULES_PER_SENDER = 100;
    uint256 public constant MAX_LABEL_BYTES = 64;
    uint256 public constant MIN_LEAD_TIME_SECONDS = 30;
    uint256 public constant MAX_SCHEDULE_HORIZON_SECONDS = 3650 days;
    uint256 public constant MAX_KEEPER_FEE_BPS = 500; // Max 5% of cycle total

    enum Cadence {
        Once,     // 0: Single execution
        Daily,    // 1: +1 day from anchor
        Weekly,   // 2: +7 days from anchor
        BiWeekly, // 3: +14 days from anchor
        Monthly   // 4: Exact Gregorian calendar month from anchor (Y, M, D, timeOfDay) with month-end clamping
    }

    enum FundingMode {
        Escrow,   // 0: Funds escrowed in this contract up front (top-upable, 100% refundable on cancel)
        Allowance // 1: Funds stay in sender wallet until payday and are pulled directly to recipients
    }

    enum ScheduleStatus {
        Active,    // 0
        Paused,    // 1
        Completed, // 2
        Cancelled  // 3
    }

    // Execution readiness reason codes returned by canExecute()
    uint8 public constant EXEC_OK = 0;
    uint8 public constant EXEC_NOT_FOUND = 1;
    uint8 public constant EXEC_NOT_ACTIVE = 2;
    uint8 public constant EXEC_NOT_DUE = 3;
    uint8 public constant EXEC_MAX_REACHED = 4;
    uint8 public constant EXEC_INSUFFICIENT_ESCROW = 5;
    uint8 public constant EXEC_INSUFFICIENT_BALANCE = 6;
    uint8 public constant EXEC_INSUFFICIENT_ALLOWANCE = 7;

    struct Schedule {
        uint256 id;
        address sender;
        address token;
        uint256 totalAmountPerCycle;
        uint256 keeperFee;
        uint256 escrowBalance;
        uint64 createdAt;
        uint64 firstExecutionTime;
        uint64 nextExecutionTime;
        uint64 lastExecutedAt;
        uint32 maxExecutions; // 0 = indefinite (only for recurring cadences)
        uint32 executedCount;
        uint32 cycleIndex;    // Monotonic anchor offset index (advances on execution & skipped cycles)
        uint16 anchorYear;
        uint8 anchorMonth;
        uint8 anchorDay;
        uint32 anchorTimeOfDay;
        Cadence cadence;
        FundingMode fundingMode;
        ScheduleStatus status;
        string label;
    }

    struct CreateScheduleParams {
        address token;
        address[] recipients;
        uint256[] amounts;
        uint64 firstExecutionTime;
        Cadence cadence;
        uint32 maxExecutions;
        FundingMode fundingMode;
        uint32 initialFundedCycles;
        uint256 keeperFee;
        string label;
    }

    struct ScheduleView {
        Schedule schedule;
        address[] recipients;
        uint256[] amounts;
        bool isDueNow;
        bool isExecutableNow;
        uint8 execReason;
    }

    uint256 public nextScheduleId = 1;

    mapping(uint256 => Schedule) private _schedules;
    mapping(uint256 => address[]) private _scheduleRecipients;
    mapping(uint256 => uint256[]) private _scheduleAmounts;

    mapping(address => uint256[]) private _senderScheduleIds;
    mapping(address => uint256[]) private _recipientScheduleIds;
    mapping(address => uint256) public activeScheduleCountBySender;

    // O(1) swap-and-pop set of currently Active schedule IDs for bounded keeper discovery
    uint256[] private _activeScheduleIds;
    mapping(uint256 => uint256) private _activeIndexPlusOne;

    uint256 private _locked = 1;

    event ScheduleCreated(
        uint256 indexed scheduleId,
        address indexed sender,
        address indexed token,
        uint256 totalAmountPerCycle,
        uint256 keeperFee,
        uint256 initialEscrowDeposit,
        uint64 firstExecutionTime,
        uint32 maxExecutions,
        Cadence cadence,
        FundingMode fundingMode,
        uint256 recipientCount,
        string label
    );

    event ScheduleFunded(
        uint256 indexed scheduleId,
        address indexed funder,
        address indexed token,
        uint256 amountAdded,
        uint256 newEscrowBalance
    );

    event ScheduleExecuted(
        uint256 indexed scheduleId,
        address indexed sender,
        address indexed executor,
        address token,
        uint32 executionNumber,
        uint256 totalPaid,
        uint256 keeperFeePaid,
        uint64 executedAt,
        uint64 nextExecutionTime,
        ScheduleStatus newStatus
    );

    event SchedulePaused(
        uint256 indexed scheduleId,
        address indexed sender,
        uint64 timestamp
    );

    event ScheduleResumed(
        uint256 indexed scheduleId,
        address indexed sender,
        uint64 nextExecutionTime,
        uint32 skippedCycles,
        uint64 timestamp
    );

    event ScheduleCancelled(
        uint256 indexed scheduleId,
        address indexed sender,
        address indexed token,
        uint256 refundedEscrow,
        uint64 timestamp
    );

    event BatchExecutionSkipped(
        uint256 indexed scheduleId,
        uint8 reasonCode
    );

    modifier nonReentrant() {
        require(_locked == 1, "Reentrant");
        _locked = 2;
        _;
        _locked = 1;
    }

    /// @notice Creates a new on-chain scheduled payment or multi-recipient payroll schedule.
    function createSchedule(CreateScheduleParams calldata params)
        external
        nonReentrant
        returns (uint256 scheduleId)
    {
        require(params.token != address(0) && params.token.code.length > 0, "Invalid token contract");
        require(
            bytes(params.label).length > 0 && bytes(params.label).length <= MAX_LABEL_BYTES,
            "Invalid label length"
        );
        require(
            activeScheduleCountBySender[msg.sender] < MAX_ACTIVE_SCHEDULES_PER_SENDER,
            "Active schedule limit reached"
        );
        require(
            params.firstExecutionTime >= block.timestamp + MIN_LEAD_TIME_SECONDS,
            "Execution time must be in future"
        );
        require(
            params.firstExecutionTime <= block.timestamp + MAX_SCHEDULE_HORIZON_SECONDS,
            "Execution time too far"
        );
        if (params.cadence == Cadence.Once) {
            require(params.maxExecutions == 1, "One-time schedule requires maxExecutions=1");
        }

        uint256 totalPerCycle = _validateAndSumRecipients(params.recipients, params.amounts);
        require(
            params.keeperFee <= (totalPerCycle * MAX_KEEPER_FEE_BPS) / 10_000,
            "Keeper fee exceeds 5% cap"
        );

        uint256 initialDeposit = _computeInitialDeposit(
            totalPerCycle,
            params.keeperFee,
            params.fundingMode,
            params.initialFundedCycles,
            params.maxExecutions
        );

        scheduleId = nextScheduleId++;
        _initializeScheduleStorage(scheduleId, params, totalPerCycle, initialDeposit);
        _storeAndIndexRecipients(scheduleId, params.recipients, params.amounts);

        _senderScheduleIds[msg.sender].push(scheduleId);
        activeScheduleCountBySender[msg.sender] += 1;
        _addActiveSchedule(scheduleId);

        if (initialDeposit > 0) {
            _pullExactEscrow(params.token, msg.sender, initialDeposit);
        }

        emit ScheduleCreated(
            scheduleId,
            msg.sender,
            params.token,
            totalPerCycle,
            params.keeperFee,
            initialDeposit,
            params.firstExecutionTime,
            params.maxExecutions,
            params.cadence,
            params.fundingMode,
            params.recipients.length,
            params.label
        );
    }

    function _validateAndSumRecipients(
        address[] calldata recipients,
        uint256[] calldata amounts
    ) internal pure returns (uint256 totalPerCycle) {
        uint256 len = recipients.length;
        require(len > 0 && len <= MAX_RECIPIENTS_PER_SCHEDULE, "Invalid recipient count");
        require(len == amounts.length, "Array length mismatch");
        for (uint256 i = 0; i < len; i++) {
            require(recipients[i] != address(0), "Zero recipient");
            require(amounts[i] > 0, "Zero amount");
            totalPerCycle += amounts[i];
        }
    }

    function _computeInitialDeposit(
        uint256 totalPerCycle,
        uint256 keeperFee,
        FundingMode fundingMode,
        uint32 initialFundedCycles,
        uint32 maxExecutions
    ) internal pure returns (uint256) {
        if (fundingMode == FundingMode.Escrow) {
            require(initialFundedCycles >= 1, "Escrow requires >= 1 funded cycle");
            if (maxExecutions > 0) {
                require(initialFundedCycles <= maxExecutions, "Funded cycles exceed maxExecutions");
            }
            return (totalPerCycle + keeperFee) * uint256(initialFundedCycles);
        }
        require(initialFundedCycles == 0, "Allowance mode takes no upfront deposit");
        return 0;
    }

    function _initializeScheduleStorage(
        uint256 scheduleId,
        CreateScheduleParams calldata params,
        uint256 totalPerCycle,
        uint256 initialDeposit
    ) internal {
        (uint16 y, uint8 m, uint8 d, uint32 tod) = _timestampToCivil(params.firstExecutionTime);

        Schedule storage s = _schedules[scheduleId];
        s.id = scheduleId;
        s.sender = msg.sender;
        s.token = params.token;
        s.totalAmountPerCycle = totalPerCycle;
        s.keeperFee = params.keeperFee;
        s.escrowBalance = initialDeposit;
        s.createdAt = uint64(block.timestamp);
        s.firstExecutionTime = params.firstExecutionTime;
        s.nextExecutionTime = params.firstExecutionTime;
        s.lastExecutedAt = 0;
        s.maxExecutions = params.maxExecutions;
        s.executedCount = 0;
        s.cycleIndex = 0;
        s.anchorYear = y;
        s.anchorMonth = m;
        s.anchorDay = d;
        s.anchorTimeOfDay = tod;
        s.cadence = params.cadence;
        s.fundingMode = params.fundingMode;
        s.status = ScheduleStatus.Active;
        s.label = params.label;
    }

    function _storeAndIndexRecipients(
        uint256 scheduleId,
        address[] calldata recipients,
        uint256[] calldata amounts
    ) internal {
        address[] storage storedRecipients = _scheduleRecipients[scheduleId];
        uint256[] storage storedAmounts = _scheduleAmounts[scheduleId];
        uint256 len = recipients.length;

        for (uint256 i = 0; i < len; i++) {
            address r = recipients[i];
            storedRecipients.push(r);
            storedAmounts.push(amounts[i]);

            bool alreadyIndexed = false;
            for (uint256 j = 0; j < i; j++) {
                if (recipients[j] == r) {
                    alreadyIndexed = true;
                    break;
                }
            }
            if (!alreadyIndexed) {
                _recipientScheduleIds[r].push(scheduleId);
            }
        }
    }

    /// @notice Adds additional cycles of funding to an Escrow schedule (Active or Paused).
    function fundSchedule(uint256 scheduleId, uint32 additionalCycles) external nonReentrant {
        Schedule storage s = _schedules[scheduleId];
        require(s.id != 0, "Schedule not found");
        require(s.fundingMode == FundingMode.Escrow, "Not an escrow schedule");
        require(
            s.status == ScheduleStatus.Active || s.status == ScheduleStatus.Paused,
            "Schedule is closed"
        );
        require(additionalCycles > 0, "Cycles must be > 0");

        uint256 cycleCost = s.totalAmountPerCycle + s.keeperFee;
        uint256 addAmount = cycleCost * uint256(additionalCycles);

        if (s.maxExecutions > 0) {
            uint256 remainingCycles = uint256(s.maxExecutions - s.executedCount);
            uint256 maxAllowedEscrow = remainingCycles * cycleCost;
            require(s.escrowBalance + addAmount <= maxAllowedEscrow, "Exceeds remaining schedule total");
        }

        s.escrowBalance += addAmount;
        _pullExactEscrow(s.token, msg.sender, addAmount);

        emit ScheduleFunded(scheduleId, msg.sender, s.token, addAmount, s.escrowBalance);
    }

    /// @notice Permissionlessly executes a single due schedule. Callable by automated keepers,
    ///         the sender, any recipient, or any third party once block.timestamp >= nextExecutionTime.
    function executeSchedule(uint256 scheduleId) external nonReentrant {
        (bool ok, uint8 reason) = _checkExecutable(scheduleId);
        require(ok, _reasonMessage(reason));
        _executeOne(scheduleId, msg.sender);
    }

    /// @notice Batch-executes multiple due schedules in one transaction. Non-executable items are
    ///         safely skipped with BatchExecutionSkipped events so one unfunded schedule cannot
    ///         block other companies' due payroll runs.
    function executeDueBatch(uint256[] calldata scheduleIds)
        external
        nonReentrant
        returns (uint256 executedCount)
    {
        uint256 len = scheduleIds.length;
        require(len > 0 && len <= 25, "Invalid batch size");

        for (uint256 i = 0; i < len; i++) {
            uint256 id = scheduleIds[i];
            (bool ok, uint8 reason) = _checkExecutable(id);
            if (!ok) {
                emit BatchExecutionSkipped(id, reason);
                continue;
            }
            _executeOne(id, msg.sender);
            executedCount += 1;
        }
    }

    /// @notice Pauses an Active schedule. Strictly callable by the schedule sender.
    function pauseSchedule(uint256 scheduleId) external nonReentrant {
        Schedule storage s = _schedules[scheduleId];
        require(s.id != 0, "Schedule not found");
        require(s.sender == msg.sender, "Only sender");
        require(s.status == ScheduleStatus.Active, "Not active");

        s.status = ScheduleStatus.Paused;
        _removeActiveSchedule(scheduleId);

        emit SchedulePaused(scheduleId, msg.sender, uint64(block.timestamp));
    }

    /// @notice Resumes a Paused schedule. Strictly callable by the schedule sender.
    /// @param skipMissedCycles If true and nextExecutionTime is in the past, advances to the next
    ///        future occurrence so pausing across months does not fire back-to-back catch-up payouts.
    function resumeSchedule(uint256 scheduleId, bool skipMissedCycles) external nonReentrant {
        Schedule storage s = _schedules[scheduleId];
        require(s.id != 0, "Schedule not found");
        require(s.sender == msg.sender, "Only sender");
        require(s.status == ScheduleStatus.Paused, "Not paused");

        uint32 skipped = 0;
        if (skipMissedCycles && s.cadence != Cadence.Once && s.nextExecutionTime <= block.timestamp) {
            (uint32 nextIdx, uint64 candidate) = _advanceCyclePastNow(s, uint64(block.timestamp));
            skipped = nextIdx - s.cycleIndex;
            s.cycleIndex = nextIdx;
            s.nextExecutionTime = candidate;
        }

        s.status = ScheduleStatus.Active;
        _addActiveSchedule(scheduleId);

        emit ScheduleResumed(scheduleId, msg.sender, s.nextExecutionTime, skipped, uint64(block.timestamp));
    }

    /// @notice Permanently cancels an Active or Paused schedule and refunds 100% of remaining
    ///         escrowed tokens immediately to the sender. Strictly callable by the schedule sender.
    function cancelSchedule(uint256 scheduleId) external nonReentrant {
        Schedule storage s = _schedules[scheduleId];
        require(s.id != 0, "Schedule not found");
        require(s.sender == msg.sender, "Only sender");
        require(
            s.status == ScheduleStatus.Active || s.status == ScheduleStatus.Paused,
            "Schedule already closed"
        );

        bool wasActive = s.status == ScheduleStatus.Active;
        uint256 refund = s.escrowBalance;
        address token = s.token;

        s.status = ScheduleStatus.Cancelled;
        s.escrowBalance = 0;

        if (wasActive) {
            _removeActiveSchedule(scheduleId);
        }
        if (activeScheduleCountBySender[msg.sender] > 0) {
            activeScheduleCountBySender[msg.sender] -= 1;
        }

        if (refund > 0) {
            _safeTransfer(token, msg.sender, refund);
        }

        emit ScheduleCancelled(scheduleId, msg.sender, token, refund, uint64(block.timestamp));
    }

    // =========================================================================
    // View Functions (Single-Call UI & Automated Keeper Discovery)
    // =========================================================================

    function getTotalScheduleCount() external view returns (uint256) {
        return nextScheduleId - 1;
    }

    function getActiveScheduleCount() external view returns (uint256) {
        return _activeScheduleIds.length;
    }

    function getSenderScheduleIds(address sender) external view returns (uint256[] memory) {
        return _senderScheduleIds[sender];
    }

    function getRecipientScheduleIds(address recipient) external view returns (uint256[] memory) {
        return _recipientScheduleIds[recipient];
    }

    function canExecute(uint256 scheduleId) external view returns (bool executable, uint8 reasonCode) {
        return _checkExecutable(scheduleId);
    }

    function getSchedule(uint256 scheduleId) external view returns (ScheduleView memory viewData) {
        Schedule storage s = _schedules[scheduleId];
        require(s.id != 0, "Schedule not found");

        (bool executable, uint8 reason) = _checkExecutable(scheduleId);
        bool dueNow = s.status == ScheduleStatus.Active && block.timestamp >= s.nextExecutionTime;

        viewData = ScheduleView({
            schedule: s,
            recipients: _scheduleRecipients[scheduleId],
            amounts: _scheduleAmounts[scheduleId],
            isDueNow: dueNow,
            isExecutableNow: executable,
            execReason: reason
        });
    }

    function getSchedulesBatch(uint256[] calldata scheduleIds)
        external
        view
        returns (ScheduleView[] memory results)
    {
        uint256 len = scheduleIds.length;
        results = new ScheduleView[](len);
        for (uint256 i = 0; i < len; i++) {
            uint256 id = scheduleIds[i];
            Schedule storage s = _schedules[id];
            if (s.id == 0) continue;
            (bool executable, uint8 reason) = _checkExecutable(id);
            bool dueNow = s.status == ScheduleStatus.Active && block.timestamp >= s.nextExecutionTime;
            results[i] = ScheduleView({
                schedule: s,
                recipients: _scheduleRecipients[id],
                amounts: _scheduleAmounts[id],
                isDueNow: dueNow,
                isExecutableNow: executable,
                execReason: reason
            });
        }
    }

    /// @notice Paginated scan over currently Active schedules, returning IDs that are both due
    ///         and executable right now (funded escrow or sufficient sender balance+allowance).
    function getDueScheduleIds(uint256 cursor, uint256 limit)
        external
        view
        returns (uint256[] memory dueIds, uint256 nextCursor)
    {
        uint256 totalActive = _activeScheduleIds.length;
        if (cursor >= totalActive || limit == 0) {
            return (new uint256[](0), totalActive);
        }

        uint256 end = cursor + limit;
        if (end > totalActive) {
            end = totalActive;
        }

        uint256[] memory scratch = new uint256[](end - cursor);
        uint256 count = 0;

        for (uint256 i = cursor; i < end; i++) {
            uint256 id = _activeScheduleIds[i];
            (bool ok, ) = _checkExecutable(id);
            if (ok) {
                scratch[count] = id;
                count += 1;
            }
        }

        dueIds = new uint256[](count);
        for (uint256 i = 0; i < count; i++) {
            dueIds[i] = scratch[i];
        }
        nextCursor = end;
    }

    /// @notice Previews the next `count` scheduled execution timestamps for any schedule on-chain.
    function previewUpcomingTimestamps(uint256 scheduleId, uint256 count)
        external
        view
        returns (uint64[] memory timestamps)
    {
        Schedule storage s = _schedules[scheduleId];
        require(s.id != 0, "Schedule not found");
        if (
            count == 0 ||
            s.status == ScheduleStatus.Completed ||
            s.status == ScheduleStatus.Cancelled
        ) {
            return new uint64[](0);
        }

        uint256 limit = count > 24 ? 24 : count;
        if (s.maxExecutions > 0) {
            uint256 remaining = uint256(s.maxExecutions - s.executedCount);
            if (remaining < limit) limit = remaining;
        }

        timestamps = new uint64[](limit);
        for (uint256 i = 0; i < limit; i++) {
            timestamps[i] = i == 0
                ? s.nextExecutionTime
                : _computeCycleTimestamp(s, s.cycleIndex + uint32(i));
        }
    }

    /// @notice Pure calendar helper exposed for external verification & unit tests.
    function addCalendarMonths(uint64 baseTimestamp, uint32 monthsToAdd)
        external
        pure
        returns (uint64)
    {
        (uint16 y, uint8 m, uint8 d, uint32 tod) = _timestampToCivil(baseTimestamp);
        return _addMonthsFromAnchor(y, m, d, tod, monthsToAdd);
    }

    // =========================================================================
    // Internal Execution & Solvency Checks (Strict CEI)
    // =========================================================================

    function _checkExecutable(uint256 scheduleId) internal view returns (bool, uint8) {
        Schedule storage s = _schedules[scheduleId];
        if (s.id == 0) return (false, EXEC_NOT_FOUND);
        if (s.status != ScheduleStatus.Active) return (false, EXEC_NOT_ACTIVE);
        if (block.timestamp < s.nextExecutionTime) return (false, EXEC_NOT_DUE);
        if (s.maxExecutions > 0 && s.executedCount >= s.maxExecutions) {
            return (false, EXEC_MAX_REACHED);
        }

        uint256 cycleCost = s.totalAmountPerCycle + s.keeperFee;
        if (s.fundingMode == FundingMode.Escrow) {
            if (s.escrowBalance < cycleCost) return (false, EXEC_INSUFFICIENT_ESCROW);
        } else {
            IERC20Minimal tok = IERC20Minimal(s.token);
            try tok.balanceOf(s.sender) returns (uint256 bal) {
                if (bal < cycleCost) return (false, EXEC_INSUFFICIENT_BALANCE);
            } catch {
                return (false, EXEC_INSUFFICIENT_BALANCE);
            }
            try tok.allowance(s.sender, address(this)) returns (uint256 allow) {
                if (allow < cycleCost) return (false, EXEC_INSUFFICIENT_ALLOWANCE);
            } catch {
                return (false, EXEC_INSUFFICIENT_ALLOWANCE);
            }
        }

        return (true, EXEC_OK);
    }

    function _executeOne(uint256 scheduleId, address executor) internal {
        Schedule storage s = _schedules[scheduleId];

        // 1. EFFECTS FIRST (Strict CEI before any external ERC-20 call)
        if (s.fundingMode == FundingMode.Escrow) {
            s.escrowBalance -= (s.totalAmountPerCycle + s.keeperFee);
        }

        uint32 execNum = s.executedCount + 1;
        s.executedCount = execNum;
        s.lastExecutedAt = uint64(block.timestamp);

        uint64 nextTs = 0;
        if (s.cadence == Cadence.Once || (s.maxExecutions > 0 && execNum >= s.maxExecutions)) {
            s.status = ScheduleStatus.Completed;
            s.nextExecutionTime = 0;
            _removeActiveSchedule(scheduleId);
            if (activeScheduleCountBySender[s.sender] > 0) {
                activeScheduleCountBySender[s.sender] -= 1;
            }
        } else {
            s.cycleIndex += 1;
            nextTs = _computeCycleTimestamp(s, s.cycleIndex);
            s.nextExecutionTime = nextTs;
        }

        // 2. INTERACTIONS
        _dispatchPayouts(scheduleId, executor);

        emit ScheduleExecuted(
            scheduleId,
            s.sender,
            executor,
            s.token,
            execNum,
            s.totalAmountPerCycle,
            s.keeperFee,
            uint64(block.timestamp),
            nextTs,
            s.status
        );
    }

    function _dispatchPayouts(uint256 scheduleId, address executor) internal {
        Schedule storage s = _schedules[scheduleId];
        address token = s.token;
        uint256 keeperFee = s.keeperFee;
        address[] storage recipients = _scheduleRecipients[scheduleId];
        uint256[] storage amounts = _scheduleAmounts[scheduleId];
        uint256 len = recipients.length;

        if (s.fundingMode == FundingMode.Escrow) {
            for (uint256 i = 0; i < len; i++) {
                _safeTransfer(token, recipients[i], amounts[i]);
            }
            if (keeperFee > 0) {
                _safeTransfer(token, executor, keeperFee);
            }
        } else {
            address sender = s.sender;
            // Pull directly from sender to each recipient: strictly isolated from contract escrow balances
            for (uint256 i = 0; i < len; i++) {
                _safeTransferFrom(token, sender, recipients[i], amounts[i]);
            }
            if (keeperFee > 0) {
                _safeTransferFrom(token, sender, executor, keeperFee);
            }
        }
    }

    function _reasonMessage(uint8 reason) internal pure returns (string memory) {
        if (reason == EXEC_NOT_FOUND) return "Schedule not found";
        if (reason == EXEC_NOT_ACTIVE) return "Schedule not active";
        if (reason == EXEC_NOT_DUE) return "Schedule not yet due";
        if (reason == EXEC_MAX_REACHED) return "Max executions reached";
        if (reason == EXEC_INSUFFICIENT_ESCROW) return "Insufficient escrow balance";
        if (reason == EXEC_INSUFFICIENT_BALANCE) return "Insufficient sender balance";
        if (reason == EXEC_INSUFFICIENT_ALLOWANCE) return "Insufficient sender allowance";
        return "Not executable";
    }

    // =========================================================================
    // O(1) Active Schedule Set
    // =========================================================================

    function _addActiveSchedule(uint256 scheduleId) internal {
        if (_activeIndexPlusOne[scheduleId] != 0) return;
        _activeScheduleIds.push(scheduleId);
        _activeIndexPlusOne[scheduleId] = _activeScheduleIds.length;
    }

    function _removeActiveSchedule(uint256 scheduleId) internal {
        uint256 idxPlusOne = _activeIndexPlusOne[scheduleId];
        if (idxPlusOne == 0) return;
        uint256 idx = idxPlusOne - 1;
        uint256 lastIdx = _activeScheduleIds.length - 1;
        if (idx != lastIdx) {
            uint256 movedId = _activeScheduleIds[lastIdx];
            _activeScheduleIds[idx] = movedId;
            _activeIndexPlusOne[movedId] = idx + 1;
        }
        _activeScheduleIds.pop();
        delete _activeIndexPlusOne[scheduleId];
    }

    // =========================================================================
    // Exact Gregorian Calendar Math (Howard Hinnant Algorithm — Zero Drift)
    // =========================================================================

    function _advanceCyclePastNow(Schedule storage s, uint64 nowTs)
        internal
        view
        returns (uint32 nextIdx, uint64 candidate)
    {
        if (s.cadence == Cadence.Daily || s.cadence == Cadence.Weekly || s.cadence == Cadence.BiWeekly) {
            uint64 period = s.cadence == Cadence.Daily
                ? uint64(1 days)
                : s.cadence == Cadence.Weekly
                    ? uint64(7 days)
                    : uint64(14 days);
            uint64 elapsed = nowTs - s.firstExecutionTime;
            uint32 targetIdx = uint32((elapsed / period) + 1);
            nextIdx = targetIdx > s.cycleIndex ? targetIdx : s.cycleIndex + 1;
            candidate = _computeCycleTimestamp(s, nextIdx);
            return (nextIdx, candidate);
        }

        // O(1) calendar month jump for Cadence.Monthly (at most 1-2 boundary steps)
        (uint16 nowY, uint8 nowM, , ) = _timestampToCivil(nowTs);
        uint256 anchorTotal = uint256(s.anchorYear) * 12 + (uint256(s.anchorMonth) - 1);
        uint256 nowTotal = uint256(nowY) * 12 + (uint256(nowM) - 1);
        uint32 estIdx = nowTotal > anchorTotal ? uint32(nowTotal - anchorTotal) : 0;
        nextIdx = estIdx > s.cycleIndex ? estIdx : s.cycleIndex + 1;
        candidate = _computeCycleTimestamp(s, nextIdx);
        while (candidate <= nowTs) {
            nextIdx += 1;
            candidate = _computeCycleTimestamp(s, nextIdx);
        }
    }

    function _computeCycleTimestamp(Schedule storage s, uint32 cycleIdx)
        internal
        view
        returns (uint64)
    {
        if (s.cadence == Cadence.Once) {
            return s.firstExecutionTime;
        }
        if (s.cadence == Cadence.Daily) {
            return s.firstExecutionTime + uint64(cycleIdx) * 1 days;
        }
        if (s.cadence == Cadence.Weekly) {
            return s.firstExecutionTime + uint64(cycleIdx) * 7 days;
        }
        if (s.cadence == Cadence.BiWeekly) {
            return s.firstExecutionTime + uint64(cycleIdx) * 14 days;
        }
        // Cadence.Monthly — exact civil calendar arithmetic anchored to original day-of-month
        return _addMonthsFromAnchor(
            s.anchorYear,
            s.anchorMonth,
            s.anchorDay,
            s.anchorTimeOfDay,
            cycleIdx
        );
    }

    function _addMonthsFromAnchor(
        uint16 anchorYear,
        uint8 anchorMonth,
        uint8 anchorDay,
        uint32 anchorTimeOfDay,
        uint32 monthsToAdd
    ) internal pure returns (uint64) {
        uint256 totalMonths = uint256(anchorYear) * 12 + (uint256(anchorMonth) - 1) + uint256(monthsToAdd);
        uint256 targetYear = totalMonths / 12;
        uint256 targetMonth = (totalMonths % 12) + 1;
        uint256 maxDays = _daysInMonth(targetYear, targetMonth);
        uint256 clampedDay = uint256(anchorDay) > maxDays ? maxDays : uint256(anchorDay);
        uint256 epochDays = _daysFromCivil(targetYear, targetMonth, clampedDay);
        return uint64(epochDays * 86_400 + uint256(anchorTimeOfDay));
    }

    function _timestampToCivil(uint64 ts)
        internal
        pure
        returns (uint16 year, uint8 month, uint8 day, uint32 timeOfDay)
    {
        uint256 total = uint256(ts);
        timeOfDay = uint32(total % 86_400);
        uint256 z = (total / 86_400) + 719_468;
        uint256 era = z / 146_097;
        uint256 doe = z - era * 146_097;
        uint256 yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
        uint256 y = yoe + era * 400;
        uint256 doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        uint256 mp = (5 * doy + 2) / 153;
        uint256 d = doy - (153 * mp + 2) / 5 + 1;
        uint256 m = mp < 10 ? mp + 3 : mp - 9;
        if (m <= 2) {
            y += 1;
        }
        year = uint16(y);
        month = uint8(m);
        day = uint8(d);
    }

    function _daysFromCivil(uint256 y, uint256 m, uint256 d) internal pure returns (uint256) {
        if (m <= 2) {
            y -= 1;
        }
        uint256 era = y / 400;
        uint256 yoe = y - era * 400;
        uint256 mp = m > 2 ? m - 3 : m + 9;
        uint256 doy = (153 * mp + 2) / 5 + d - 1;
        uint256 doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        return era * 146_097 + doe - 719_468;
    }

    function _daysInMonth(uint256 y, uint256 m) internal pure returns (uint256) {
        if (m == 2) {
            bool isLeap = (y % 4 == 0) && ((y % 100 != 0) || (y % 400 == 0));
            return isLeap ? 29 : 28;
        }
        if (m == 4 || m == 6 || m == 9 || m == 11) {
            return 30;
        }
        return 31;
    }

    // =========================================================================
    // SafeERC20 Helpers & Exact-Receipt Escrow Guard
    // =========================================================================

    function _pullExactEscrow(address token, address from, uint256 expectedAmount) internal {
        uint256 balBefore = IERC20Minimal(token).balanceOf(address(this));
        _safeTransferFrom(token, from, address(this), expectedAmount);
        uint256 balAfter = IERC20Minimal(token).balanceOf(address(this));
        require(
            balAfter >= balBefore && (balAfter - balBefore) == expectedAmount,
            "Fee-on-transfer token unsupported"
        );
    }

    function _safeTransfer(address token, address to, uint256 value) internal {
        (bool success, bytes memory data) = token.call(
            abi.encodeWithSelector(0xa9059cbb, to, value) // transfer(address,uint256)
        );
        require(
            success && (data.length == 0 || abi.decode(data, (bool))),
            "ERC20 transfer failed"
        );
    }

    function _safeTransferFrom(address token, address from, address to, uint256 value) internal {
        (bool success, bytes memory data) = token.call(
            abi.encodeWithSelector(0x23b872dd, from, to, value) // transferFrom(address,address,uint256)
        );
        require(
            success && (data.length == 0 || abi.decode(data, (bool))),
            "ERC20 transferFrom failed"
        );
    }
}
