import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-toolbox/network-helpers";

const CADENCE = {
  Once: 0,
  Daily: 1,
  Weekly: 2,
  BiWeekly: 3,
  Monthly: 4,
} as const;

const FUNDING = {
  Escrow: 0,
  Allowance: 1,
} as const;

const STATUS = {
  Active: 0,
  Paused: 1,
  Completed: 2,
  Cancelled: 3,
} as const;

function utcTs(year: number, month: number, day: number, hour = 9, minute = 0): number {
  return Math.floor(Date.UTC(year, month - 1, day, hour, minute, 0) / 1000);
}

describe("NexioScheduler — Security & Payroll Audit Suite", function () {
  async function deployFixture() {
    const [company, emp1, emp2, emp3, keeper, stranger] = await ethers.getSigners();
    const scheduler = await ethers.deployContract("NexioScheduler");
    const usdc = await ethers.deployContract("MockERC20", ["USD Coin", "USDC", 6]);
    const usdtVoid = await ethers.deployContract("MockVoidReturnERC20");
    const fotToken = await ethers.deployContract("MockFeeOnTransferERC20");
    const reentrantToken = await ethers.deployContract("MockReentrantERC20");

    const schedulerAddr = await scheduler.getAddress();
    const usdcAddr = await usdc.getAddress();

    // Mint generous test treasury balance (1,000,000 USDC)
    await usdc.mint(company.address, ethers.parseUnits("1000000", 6));

    return {
      scheduler,
      schedulerAddr,
      usdc,
      usdcAddr,
      usdtVoid,
      fotToken,
      reentrantToken,
      company,
      emp1,
      emp2,
      emp3,
      keeper,
      stranger,
    };
  }

  describe("Exact Gregorian Calendar Monthly Math (Zero 30-Day Drift)", function () {
    it("advances 1st of month cleanly across 28, 29, 30, and 31-day months", async function () {
      const { scheduler } = await deployFixture();
      const base = utcTs(2027, 1, 1, 9, 0); // Jan 1, 2027 09:00 UTC

      for (let m = 0; m < 15; m++) {
        const expectedYear = 2027 + Math.floor(m / 12);
        const expectedMonth = (m % 12) + 1;
        const actual = await scheduler.addCalendarMonths(base, m);
        expect(Number(actual)).to.equal(utcTs(expectedYear, expectedMonth, 1, 9, 0));
      }
    });

    it("clamps Jan 31 to Feb 29 (leap year 2028) and Feb 28 (non-leap 2029) and recovers to Mar 31", async function () {
      const { scheduler } = await deployFixture();

      // Leap year 2028
      const jan31_2028 = utcTs(2028, 1, 31, 14, 30);
      expect(Number(await scheduler.addCalendarMonths(jan31_2028, 1))).to.equal(utcTs(2028, 2, 29, 14, 30));
      expect(Number(await scheduler.addCalendarMonths(jan31_2028, 2))).to.equal(utcTs(2028, 3, 31, 14, 30));
      expect(Number(await scheduler.addCalendarMonths(jan31_2028, 3))).to.equal(utcTs(2028, 4, 30, 14, 30));
      expect(Number(await scheduler.addCalendarMonths(jan31_2028, 4))).to.equal(utcTs(2028, 5, 31, 14, 30));

      // Non-leap year 2029
      const jan31_2029 = utcTs(2029, 1, 31, 8, 15);
      expect(Number(await scheduler.addCalendarMonths(jan31_2029, 1))).to.equal(utcTs(2029, 2, 28, 8, 15));
      expect(Number(await scheduler.addCalendarMonths(jan31_2029, 2))).to.equal(utcTs(2029, 3, 31, 8, 15));
    });
  });

  describe("Company Monthly Payroll Flow (Set on 20th -> Auto-Pay on 1st)", function () {
    it("schedules multi-employee payroll on the 20th and auto-executes on the 1st of every month via keeper", async function () {
      const { scheduler, schedulerAddr, usdc, usdcAddr, company, emp1, emp2, emp3, keeper } =
        await deployFixture();

      // Advance Hardhat clock to a future 20th of the month
      const latest = await time.latest();
      const nowDate = new Date(latest * 1000);
      const startYear = nowDate.getUTCFullYear() + 1;
      const march20 = utcTs(startYear, 3, 20, 10, 0);
      await time.increaseTo(march20);

      const april1 = utcTs(startYear, 4, 1, 9, 0);
      const may1 = utcTs(startYear, 5, 1, 9, 0);
      const june1 = utcTs(startYear, 6, 1, 9, 0);

      const salaries = [
        ethers.parseUnits("3000", 6),
        ethers.parseUnits("2500", 6),
        ethers.parseUnits("1500", 6),
      ];
      const cycleTotal = salaries[0] + salaries[1] + salaries[2]; // 7,000 USDC
      const keeperFee = ethers.parseUnits("0.25", 6);
      const cycleCost = cycleTotal + keeperFee;
      const months = 3;

      await usdc.connect(company).approve(schedulerAddr, cycleCost * BigInt(months));

      await expect(
        scheduler.connect(company).createSchedule({
          token: usdcAddr,
          recipients: [emp1.address, emp2.address, emp3.address],
          amounts: salaries,
          firstExecutionTime: april1,
          cadence: CADENCE.Monthly,
          maxExecutions: months,
          fundingMode: FUNDING.Escrow,
          initialFundedCycles: months,
          keeperFee,
          label: "Engineering Monthly Payroll",
        })
      ).to.emit(scheduler, "ScheduleCreated");

      // Verify schedule visibility for both sender AND recipients
      expect(await scheduler.getSenderScheduleIds(company.address)).to.deep.equal([1n]);
      expect(await scheduler.getRecipientScheduleIds(emp1.address)).to.deep.equal([1n]);
      expect(await scheduler.getRecipientScheduleIds(emp2.address)).to.deep.equal([1n]);
      expect(await scheduler.getRecipientScheduleIds(emp3.address)).to.deep.equal([1n]);

      // Verify cannot execute even 1 second before April 1 09:00 UTC
      await time.increaseTo(april1 - 2);
      const [dueEarly] = await scheduler.getDueScheduleIds(0, 50);
      expect(dueEarly.length).to.equal(0);
      await time.setNextBlockTimestamp(april1 - 1);
      await expect(scheduler.connect(keeper).executeSchedule(1)).to.be.revertedWith("Schedule not yet due");

      // Verify on-chain previewUpcomingTimestamps matches exact calendar dates
      const upcoming = await scheduler.previewUpcomingTimestamps(1, 5);
      expect(upcoming.map(Number)).to.deep.equal([april1, may1, june1]);

      // Exact April 1 09:00 UTC -> Keeper discovers and executes!
      await time.increaseTo(april1);
      const [dueApril] = await scheduler.getDueScheduleIds(0, 50);
      expect(dueApril).to.deep.equal([1n]);

      await scheduler.connect(keeper).executeSchedule(1);

      expect(await usdc.balanceOf(emp1.address)).to.equal(salaries[0]);
      expect(await usdc.balanceOf(emp2.address)).to.equal(salaries[1]);
      expect(await usdc.balanceOf(emp3.address)).to.equal(salaries[2]);
      expect(await usdc.balanceOf(keeper.address)).to.equal(keeperFee);

      // Cannot double-execute right after April 1 payout
      await expect(scheduler.connect(keeper).executeSchedule(1)).to.be.revertedWith("Schedule not yet due");

      // Verify next execution is EXACTLY May 1 09:00 UTC
      const afterApril = await scheduler.getSchedule(1);
      expect(Number(afterApril.schedule.nextExecutionTime)).to.equal(may1);
      expect(afterApril.schedule.executedCount).to.equal(1n);
      expect(afterApril.schedule.status).to.equal(STATUS.Active);

      // Execute May 1 (even if keeper runs 5 minutes late at 09:05, next execution MUST stay June 1 09:00!)
      await time.increaseTo(may1 + 300);
      await scheduler.connect(keeper).executeSchedule(1);
      const afterMay = await scheduler.getSchedule(1);
      expect(Number(afterMay.schedule.nextExecutionTime)).to.equal(june1);

      // Execute June 1 -> transitions to Completed and removed from active set
      await time.increaseTo(june1);
      await scheduler.connect(keeper).executeSchedule(1);

      const finalView = await scheduler.getSchedule(1);
      expect(finalView.schedule.status).to.equal(STATUS.Completed);
      expect(finalView.schedule.executedCount).to.equal(3n);
      expect(finalView.schedule.escrowBalance).to.equal(0n);
      expect(await scheduler.getActiveScheduleCount()).to.equal(0n);
      expect(await scheduler.activeScheduleCountBySender(company.address)).to.equal(0n);
      expect(await usdc.balanceOf(emp1.address)).to.equal(salaries[0] * 3n);
      expect(await usdc.balanceOf(schedulerAddr)).to.equal(0n);
    });

    it("supports partial upfront Escrow funding + later fundSchedule() top-ups + 100% cancel refund", async function () {
      const { scheduler, schedulerAddr, usdc, usdcAddr, company, emp1, keeper } = await deployFixture();
      const startTs = (await time.latest()) + 300;
      const amt = ethers.parseUnits("1000", 6);

      // Create 4-cycle weekly schedule with only 1 cycle funded upfront
      await usdc.connect(company).approve(schedulerAddr, amt * 3n);
      await scheduler.connect(company).createSchedule({
        token: usdcAddr,
        recipients: [emp1.address],
        amounts: [amt],
        firstExecutionTime: startTs,
        cadence: CADENCE.Weekly,
        maxExecutions: 4,
        fundingMode: FUNDING.Escrow,
        initialFundedCycles: 1,
        keeperFee: 0,
        label: "Weekly Contractor",
      });

      // Execute cycle 1
      await time.increaseTo(startTs);
      await scheduler.connect(keeper).executeSchedule(1);
      expect(await usdc.balanceOf(emp1.address)).to.equal(amt);

      // Week 2: due, but escrow empty -> not returned by getDueScheduleIds and reverts cleanly
      await time.increaseTo(startTs + 7 * 86400);
      const [dueUnfunded] = await scheduler.getDueScheduleIds(0, 50);
      expect(dueUnfunded.length).to.equal(0);
      const [canExec, reason] = await scheduler.canExecute(1);
      expect(canExec).to.equal(false);
      expect(reason).to.equal(5n); // EXEC_INSUFFICIENT_ESCROW

      // Company tops up 2 more cycles (2,000 USDC)
      await scheduler.connect(company).fundSchedule(1, 2);
      const [dueAfterTopup] = await scheduler.getDueScheduleIds(0, 50);
      expect(dueAfterTopup).to.deep.equal([1n]);

      // Execute cycle 2
      await scheduler.connect(keeper).executeSchedule(1);
      expect(await usdc.balanceOf(emp1.address)).to.equal(amt * 2n);

      // Company cancels before cycle 3 -> gets exact 1,000 USDC refunded immediately!
      const balBeforeCancel = await usdc.balanceOf(company.address);
      await scheduler.connect(company).cancelSchedule(1);
      const balAfterCancel = await usdc.balanceOf(company.address);
      expect(balAfterCancel - balBeforeCancel).to.equal(amt);
      expect(await usdc.balanceOf(schedulerAddr)).to.equal(0n);

      const cancelled = await scheduler.getSchedule(1);
      expect(cancelled.schedule.status).to.equal(STATUS.Cancelled);
      expect(cancelled.schedule.escrowBalance).to.equal(0n);
    });
  });

  describe("Treasury Allowance Mode (Just-in-Time Pull Without Locking Funds Early)", function () {
    it("keeps funds in sender wallet until payday, pulls directly to recipients, and handles low allowance gracefully", async function () {
      const { scheduler, schedulerAddr, usdc, usdcAddr, company, emp1, emp2, keeper } = await deployFixture();
      const startTs = (await time.latest()) + 300;
      const a1 = ethers.parseUnits("500", 6);
      const a2 = ethers.parseUnits("250", 6);
      const total = a1 + a2;

      const balBeforeCreate = await usdc.balanceOf(company.address);

      // Create Allowance schedule with 0 initial deposit
      await scheduler.connect(company).createSchedule({
        token: usdcAddr,
        recipients: [emp1.address, emp2.address],
        amounts: [a1, a2],
        firstExecutionTime: startTs,
        cadence: CADENCE.BiWeekly,
        maxExecutions: 0,
        fundingMode: FUNDING.Allowance,
        initialFundedCycles: 0,
        keeperFee: 0,
        label: "Indefinite Bi-Weekly Payroll",
      });

      // Zero funds left company wallet at creation
      expect(await usdc.balanceOf(company.address)).to.equal(balBeforeCreate);
      expect(await usdc.balanceOf(schedulerAddr)).to.equal(0n);

      // Payday arrives, but no allowance yet -> EXEC_INSUFFICIENT_ALLOWANCE (7)
      await time.increaseTo(startTs);
      const [execNoAllow, reasonNoAllow] = await scheduler.canExecute(1);
      expect(execNoAllow).to.equal(false);
      expect(reasonNoAllow).to.equal(7n);

      // Company approves 1 cycle -> now executable!
      await usdc.connect(company).approve(schedulerAddr, total);
      const [dueNow] = await scheduler.getDueScheduleIds(0, 50);
      expect(dueNow).to.deep.equal([1n]);

      await scheduler.connect(keeper).executeSchedule(1);
      expect(await usdc.balanceOf(emp1.address)).to.equal(a1);
      expect(await usdc.balanceOf(emp2.address)).to.equal(a2);
      expect(await usdc.balanceOf(schedulerAddr)).to.equal(0n);
    });
  });

  describe("Pause, O(1) Resume (Skip Missed Cycles), and Batch Execution Resilience", function () {
    it("skips missed cycles cleanly in O(1) when resuming after a long pause", async function () {
      const { scheduler, schedulerAddr, usdc, usdcAddr, company, emp1, keeper } = await deployFixture();
      const latest = await time.latest();
      const baseYear = new Date(latest * 1000).getUTCFullYear() + 2;
      await time.increaseTo(utcTs(baseYear, 1, 15, 9, 0));

      const feb1 = utcTs(baseYear, 2, 1, 9, 0);
      const amt = ethers.parseUnits("100", 6);
      await usdc.connect(company).approve(schedulerAddr, amt * 3n);

      await scheduler.connect(company).createSchedule({
        token: usdcAddr,
        recipients: [emp1.address],
        amounts: [amt],
        firstExecutionTime: feb1,
        cadence: CADENCE.Monthly,
        maxExecutions: 3,
        fundingMode: FUNDING.Escrow,
        initialFundedCycles: 3,
        keeperFee: 0,
        label: "Pausable Retainer",
      });

      await scheduler.connect(company).pauseSchedule(1);
      expect(await scheduler.getActiveScheduleCount()).to.equal(0n);

      // Jump 4 months ahead to May 10 -> Feb 1, Mar 1, Apr 1, May 1 were missed while paused
      await time.increaseTo(utcTs(baseYear, 5, 10, 12, 0));
      await scheduler.connect(company).resumeSchedule(1, true);

      const resumed = await scheduler.getSchedule(1);
      // Should advance straight to June 1 09:00 UTC without firing 4 catch-up payouts!
      expect(Number(resumed.schedule.nextExecutionTime)).to.equal(utcTs(baseYear, 6, 1, 9, 0));
      expect(await scheduler.getActiveScheduleCount()).to.equal(1n);

      // Verify keeper cannot trigger before June 1
      await expect(scheduler.connect(keeper).executeSchedule(1)).to.be.revertedWith("Schedule not yet due");
    });

    it("executeDueBatch executes valid schedules while safely skipping unfunded or non-due IDs", async function () {
      const { scheduler, schedulerAddr, usdc, usdcAddr, company, emp1, emp2, keeper } = await deployFixture();
      const startTs = (await time.latest()) + 200;
      const amt = ethers.parseUnits("50", 6);

      // Schedule 1: Funded Escrow (valid)
      await usdc.connect(company).approve(schedulerAddr, amt);
      await scheduler.connect(company).createSchedule({
        token: usdcAddr,
        recipients: [emp1.address],
        amounts: [amt],
        firstExecutionTime: startTs,
        cadence: CADENCE.Once,
        maxExecutions: 1,
        fundingMode: FUNDING.Escrow,
        initialFundedCycles: 1,
        keeperFee: 0,
        label: "Funded One-Time",
      });

      // Schedule 2: Unapproved Allowance (will be skipped in batch)
      await scheduler.connect(company).createSchedule({
        token: usdcAddr,
        recipients: [emp2.address],
        amounts: [amt],
        firstExecutionTime: startTs,
        cadence: CADENCE.Once,
        maxExecutions: 1,
        fundingMode: FUNDING.Allowance,
        initialFundedCycles: 0,
        keeperFee: 0,
        label: "Unapproved Allowance",
      });

      await time.increaseTo(startTs);

      // Include duplicate [1, 2, 1, 999] in batch — only schedule 1 should execute ONCE!
      const tx = await scheduler.connect(keeper).executeDueBatch([1, 2, 1, 999]);
      await expect(tx).to.emit(scheduler, "BatchExecutionSkipped").withArgs(2, 7);
      await expect(tx).to.emit(scheduler, "BatchExecutionSkipped").withArgs(1, 2);
      await expect(tx).to.emit(scheduler, "BatchExecutionSkipped").withArgs(999, 1);

      expect(await usdc.balanceOf(emp1.address)).to.equal(amt);
      expect(await usdc.balanceOf(emp2.address)).to.equal(0n);
    });
  });

  describe("Adversarial Security Tests (Reentrancy, FoT, Void ERC-20, Access Control)", function () {
    it("blocks unauthorized pause, resume, and cancel calls from non-senders", async function () {
      const { scheduler, schedulerAddr, usdc, usdcAddr, company, emp1, stranger } = await deployFixture();
      const startTs = (await time.latest()) + 300;
      const amt = ethers.parseUnits("100", 6);
      await usdc.connect(company).approve(schedulerAddr, amt);

      await scheduler.connect(company).createSchedule({
        token: usdcAddr,
        recipients: [emp1.address],
        amounts: [amt],
        firstExecutionTime: startTs,
        cadence: CADENCE.Once,
        maxExecutions: 1,
        fundingMode: FUNDING.Escrow,
        initialFundedCycles: 1,
        keeperFee: 0,
        label: "Protected Payroll",
      });

      await expect(scheduler.connect(stranger).pauseSchedule(1)).to.be.revertedWith("Only sender");
      await expect(scheduler.connect(emp1).cancelSchedule(1)).to.be.revertedWith("Only sender");
      await scheduler.connect(company).pauseSchedule(1);
      await expect(scheduler.connect(stranger).resumeSchedule(1, true)).to.be.revertedWith("Only sender");
    });

    it("rejects fee-on-transfer tokens in Escrow mode to guarantee 100% escrow solvency", async function () {
      const { scheduler, schedulerAddr, fotToken, company, emp1 } = await deployFixture();
      const fotAddr = await fotToken.getAddress();
      const amt = ethers.parseUnits("1000", 6);
      await fotToken.mint(company.address, amt);
      await fotToken.connect(company).approve(schedulerAddr, amt);

      const startTs = (await time.latest()) + 300;
      await expect(
        scheduler.connect(company).createSchedule({
          token: fotAddr,
          recipients: [emp1.address],
          amounts: [amt],
          firstExecutionTime: startTs,
          cadence: CADENCE.Once,
          maxExecutions: 1,
          fundingMode: FUNDING.Escrow,
          initialFundedCycles: 1,
          keeperFee: 0,
          label: "FoT Attempt",
        })
      ).to.be.revertedWith("Fee-on-transfer token unsupported");
    });

    it("supports non-standard void-return ERC-20 tokens (USDT-style)", async function () {
      const { scheduler, schedulerAddr, usdtVoid, company, emp1, keeper } = await deployFixture();
      const voidAddr = await usdtVoid.getAddress();
      const amt = ethers.parseUnits("250", 6);
      await usdtVoid.mint(company.address, amt);
      await usdtVoid.connect(company).approve(schedulerAddr, amt);

      const startTs = (await time.latest()) + 200;
      await scheduler.connect(company).createSchedule({
        token: voidAddr,
        recipients: [emp1.address],
        amounts: [amt],
        firstExecutionTime: startTs,
        cadence: CADENCE.Once,
        maxExecutions: 1,
        fundingMode: FUNDING.Escrow,
        initialFundedCycles: 1,
        keeperFee: 0,
        label: "USDT Style Payout",
      });

      await time.increaseTo(startTs);
      await scheduler.connect(keeper).executeSchedule(1);
      expect(await usdtVoid.balanceOf(emp1.address)).to.equal(amt);
    });

    it("blocks reentrancy attacks via malicious ERC-20 callback during executeSchedule", async function () {
      const { scheduler, schedulerAddr, reentrantToken, company, emp1, keeper } = await deployFixture();
      const tokAddr = await reentrantToken.getAddress();
      const amt = ethers.parseUnits("100", 6);
      await reentrantToken.mint(company.address, amt * 2n);
      await reentrantToken.connect(company).approve(schedulerAddr, amt * 2n);

      const startTs = (await time.latest()) + 200;
      await scheduler.connect(company).createSchedule({
        token: tokAddr,
        recipients: [emp1.address],
        amounts: [amt],
        firstExecutionTime: startTs,
        cadence: CADENCE.Daily,
        maxExecutions: 2,
        fundingMode: FUNDING.Escrow,
        initialFundedCycles: 2,
        keeperFee: 0,
        label: "Reentrant Guard Test",
      });

      await reentrantToken.armAttack(schedulerAddr, 1);
      await time.increaseTo(startTs);
      await scheduler.connect(keeper).executeSchedule(1);

      expect(await reentrantToken.reentrancyBlocked()).to.equal(true);
      expect(await reentrantToken.balanceOf(emp1.address)).to.equal(amt);
      const view = await scheduler.getSchedule(1);
      expect(view.schedule.executedCount).to.equal(1n);
    });

    it("enforces keeper fee 5% cap, recipient deduplication, and input validation", async function () {
      const { scheduler, schedulerAddr, usdc, usdcAddr, company, emp1 } = await deployFixture();
      const startTs = (await time.latest()) + 200;
      const amt = ethers.parseUnits("100", 6);

      // Keeper fee > 5% (e.g. 6 USDC on 100 USDC) rejected
      await expect(
        scheduler.connect(company).createSchedule({
          token: usdcAddr,
          recipients: [emp1.address],
          amounts: [amt],
          firstExecutionTime: startTs,
          cadence: CADENCE.Once,
          maxExecutions: 1,
          fundingMode: FUNDING.Allowance,
          initialFundedCycles: 0,
          keeperFee: ethers.parseUnits("6", 6),
          label: "Excessive Fee",
        })
      ).to.be.revertedWith("Keeper fee exceeds 5% cap");

      // Duplicate recipient lines deduplicated in recipientScheduleIds
      await usdc.connect(company).approve(schedulerAddr, amt * 2n);
      await scheduler.connect(company).createSchedule({
        token: usdcAddr,
        recipients: [emp1.address, emp1.address],
        amounts: [amt, amt],
        firstExecutionTime: startTs,
        cadence: CADENCE.Once,
        maxExecutions: 1,
        fundingMode: FUNDING.Escrow,
        initialFundedCycles: 1,
        keeperFee: 0,
        label: "Bonus + Base",
      });
      expect(await scheduler.getRecipientScheduleIds(emp1.address)).to.deep.equal([1n]);
    });
  });
});
