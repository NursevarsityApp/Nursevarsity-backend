const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { DateTime } = require("luxon");
const {
  parseTime12Hour,
  doesPlanOccurOnDate,
  buildMonthOccurrences,
  collectUpcomingPlans,
  applyOverrideToPlan,
} = require("../services/studyPlanHelpers");

describe("studyPlanHelpers", () => {
  it("parses 12-hour times", () => {
    assert.deepEqual(parseTime12Hour("10:30 AM"), { hours: 10, minutes: 30 });
    assert.deepEqual(parseTime12Hour("12:00 AM"), { hours: 0, minutes: 0 });
    assert.deepEqual(parseTime12Hour("12:15 PM"), { hours: 12, minutes: 15 });
    assert.deepEqual(parseTime12Hour("7:05 PM"), { hours: 19, minutes: 5 });
  });

  it("matches daily, weekly, weekday, and monthly recurrence", () => {
    const daily = { date: "2026-12-01", frequency: "daily" };
    const weekly = { date: "2026-12-02", frequency: "weekly" }; // Wednesday
    const weekdays = { date: "2026-12-01", frequency: "weekdays" };
    const monthly = { date: "2026-11-23", frequency: "monthly" };
    const once = { date: "2026-12-23", frequency: "donotrepeat" };

    assert.equal(doesPlanOccurOnDate(daily, "2026-12-23", "UTC"), true);
    assert.equal(doesPlanOccurOnDate(daily, "2026-11-30", "UTC"), false);
    assert.equal(doesPlanOccurOnDate(weekly, "2026-12-23", "UTC"), true);
    assert.equal(doesPlanOccurOnDate(weekly, "2026-12-24", "UTC"), false);
    assert.equal(doesPlanOccurOnDate(weekdays, "2026-12-23", "UTC"), true);
    assert.equal(doesPlanOccurOnDate(weekdays, "2026-12-26", "UTC"), false);
    assert.equal(doesPlanOccurOnDate(monthly, "2026-12-23", "UTC"), true);
    assert.equal(doesPlanOccurOnDate(once, "2026-12-23", "UTC"), true);
    assert.equal(doesPlanOccurOnDate(once, "2026-12-24", "UTC"), false);
  });

  it("matches custom UI frequency using repeatOn days", () => {
    const plan = {
      date: "2026-12-01",
      frequency: "custom",
      customFrequency: {
        startDate: "2026-12-01",
        endDate: "2026-12-31",
        repeatOn: ["WE", "FR"],
      },
    };

    assert.equal(doesPlanOccurOnDate(plan, "2026-12-23", "UTC"), true); // Wednesday
    assert.equal(doesPlanOccurOnDate(plan, "2026-12-25", "UTC"), true); // Friday
    assert.equal(doesPlanOccurOnDate(plan, "2026-12-24", "UTC"), false);
    assert.equal(doesPlanOccurOnDate(plan, "2027-01-01", "UTC"), false);
  });

  it("builds only the requested month and applies overrides", () => {
    const plans = [
      {
        planId: "p1",
        date: "2026-12-01",
        frequency: "daily",
        from: "10:00 AM",
        to: "11:00 AM",
        title: "Daily practice",
      },
    ];
    const overrides = [
      {
        planId: "p1",
        date: "2026-12-23",
        status: "completed",
      },
      {
        planId: "p1",
        date: "2026-12-24",
        status: "deleted",
      },
    ];

    const items = buildMonthOccurrences({
      plans,
      overrides,
      year: 2026,
      month: 11,
      timezone: "UTC",
    });

    assert.equal(items.length, 30);
    const dec23 = items.find((item) => item.date === "2026-12-23");
    assert.equal(dec23.status, "completed");
    assert.equal(items.some((item) => item.date === "2026-12-24"), false);
  });

  it("merges single-occurrence edits onto the generated plan", () => {
    const merged = applyOverrideToPlan(
      { title: "Original", from: "09:00 AM", to: "10:00 AM" },
      {
        overrideType: "manual-edit",
        title: "Edited",
        from: "01:00 PM",
        to: "02:00 PM",
      }
    );

    assert.equal(merged.title, "Edited");
    assert.equal(merged.from, "01:00 PM");
  });

  it("collects upcoming plans without scanning unrelated dates first", () => {
    const now = DateTime.fromISO("2026-12-23T08:00:00", { zone: "UTC" });
    const upcoming = collectUpcomingPlans({
      plans: [
        {
          planId: "p1",
          date: "2026-12-20",
          frequency: "daily",
          from: "10:00 AM",
          to: "11:00 AM",
          title: "Morning set",
        },
      ],
      overrides: [],
      timezone: "UTC",
      searchDays: 3,
      now,
    });

    assert.equal(upcoming[0].date, "2026-12-23");
    assert.equal(upcoming.length, 3);
  });
});
