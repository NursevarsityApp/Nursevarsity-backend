const { DateTime } = require("luxon");
const { QueryCommand } = require("@aws-sdk/lib-dynamodb");

const DAY_CODE_TO_LUXON = {
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
  SU: 7,
};

const OVERRIDE_EDIT_FIELDS = [
  "title",
  "from",
  "to",
  "frequency",
  "customFrequency",
  "examType",
  "topicSelect",
  "module",
  "course",
  "localStart",
  "localEnd",
];

function parseTime12Hour(timeStr) {
  if (!timeStr || typeof timeStr !== "string") {
    return { hours: 0, minutes: 0 };
  }

  const trimmed = timeStr.trim();
  const match12 = trimmed.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (match12) {
    let hours = parseInt(match12[1], 10);
    const minutes = parseInt(match12[2], 10);
    const period = match12[3].toUpperCase();
    if (period === "PM" && hours < 12) hours += 12;
    if (period === "AM" && hours === 12) hours = 0;
    return { hours, minutes };
  }

  const match24 = trimmed.match(/^(\d{1,2}):(\d{2})$/);
  if (match24) {
    return {
      hours: parseInt(match24[1], 10),
      minutes: parseInt(match24[2], 10),
    };
  }

  return { hours: 0, minutes: 0 };
}

function parseDateInZone(dateStr, timezone = "UTC") {
  if (!dateStr) return null;
  const dt = DateTime.fromISO(String(dateStr).slice(0, 10), { zone: timezone }).startOf("day");
  return dt.isValid ? dt : null;
}

function checkCustomFrequency(plan, dateStr, timezone = "UTC") {
  const custom = plan?.customFrequency;
  if (!custom) return false;

  const today = parseDateInZone(dateStr, timezone);
  const start = parseDateInZone(custom.startDate || plan.date, timezone);
  if (!today || !start || today < start) return false;

  if (custom.endDate) {
    const end = parseDateInZone(custom.endDate, timezone);
    if (end && today > end.endOf("day")) return false;
  }

  if (custom.endType === "after" && custom.endAfter) {
    const maxOccurrences = parseInt(custom.endAfter, 10);
    if (Number.isFinite(maxOccurrences) && maxOccurrences > 0) {
      const daysDiff = Math.floor(today.diff(start, "days").days);
      const approxOccurrences = Math.floor(daysDiff / 7) + 1;
      if (approxOccurrences > maxOccurrences) return false;
    }
  }

  // Create-plan UI stores weekly custom days without repeatUnit.
  if (!custom.repeatUnit) {
    if (custom.repeatOn?.length) {
      const allowed = new Set(custom.repeatOn.map((day) => DAY_CODE_TO_LUXON[day]));
      return allowed.has(today.weekday);
    }
    return today.weekday === start.weekday;
  }

  const repeatEvery = parseInt(custom.repeatEvery, 10) || 1;

  switch (custom.repeatUnit) {
    case "Day": {
      const daysDiff = Math.floor(today.diff(start, "days").days);
      return daysDiff % repeatEvery === 0;
    }
    case "Week": {
      const weeksDiff = Math.floor(today.diff(start, "days").days / 7);
      if (weeksDiff % repeatEvery !== 0) return false;
      if (custom.repeatOn?.length) {
        const allowed = new Set(custom.repeatOn.map((day) => DAY_CODE_TO_LUXON[day]));
        return allowed.has(today.weekday);
      }
      return today.weekday === start.weekday;
    }
    case "Month": {
      const monthDiff =
        (today.year - start.year) * 12 + (today.month - start.month);
      if (monthDiff % repeatEvery !== 0) return false;
      return today.day === start.day;
    }
    default:
      return false;
  }
}

function doesPlanOccurOnDate(plan, dateStr, timezone = "UTC") {
  if (!plan?.date || !dateStr) return false;

  const today = parseDateInZone(dateStr, timezone);
  const planStart = parseDateInZone(plan.date, timezone);
  if (!today || !planStart) return false;

  if (plan.frequency === "donotrepeat") {
    return plan.date === dateStr;
  }

  if (today < planStart) return false;

  switch (plan.frequency) {
    case "daily":
      return true;
    case "weekly":
      return today.weekday === planStart.weekday;
    case "weekdays":
      return today.weekday >= 1 && today.weekday <= 5;
    case "monthly":
      return today.day === planStart.day;
    case "custom":
      return checkCustomFrequency(plan, dateStr, timezone);
    default:
      return false;
  }
}

function buildPlanDateTime({ plan, date, timezone }) {
  if (!plan?.from) return null;

  const { hours, minutes } = parseTime12Hour(plan.from);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;

  const year = date.year;
  const month = date.month;
  const day = date.day;

  return DateTime.fromObject(
    { year, month, day, hour: hours, minute: minutes, second: 0 },
    { zone: timezone }
  );
}

function applyOverrideToPlan(plan, override) {
  if (!override) return { ...plan };

  const merged = { ...plan };
  if (override.overrideType === "manual-edit" || override.status === "custom") {
    for (const field of OVERRIDE_EDIT_FIELDS) {
      if (override[field] !== undefined) {
        merged[field] = override[field];
      }
    }
  }
  return merged;
}

function getMonthDateStrings(year, monthIndex, timezone = "UTC") {
  const start = DateTime.fromObject(
    { year, month: monthIndex + 1, day: 1 },
    { zone: timezone }
  ).startOf("day");
  if (!start.isValid) return [];

  const daysInMonth = start.daysInMonth;
  const dates = [];
  for (let day = 1; day <= daysInMonth; day++) {
    dates.push(start.set({ day }).toISODate());
  }
  return dates;
}

function buildOccurrence({ plan, dateStr, override, timezone, nowMillis }) {
  const merged = applyOverrideToPlan(plan, override);
  const fromTime = parseTime12Hour(merged.from);
  const toTime = parseTime12Hour(merged.to);
  const planDate = DateTime.fromISO(dateStr, { zone: timezone });

  const localStart = planDate.set({
    hour: fromTime.hours,
    minute: fromTime.minutes,
    second: 0,
  });
  const localEnd = planDate.set({
    hour: toTime.hours,
    minute: toTime.minutes,
    second: 0,
  });

  let status = "pending";
  if (override?.status && override.status !== "custom") {
    status = override.status;
  } else if (localEnd.toMillis() < nowMillis) {
    status = "missed";
  }

  return {
    ...merged,
    date: dateStr,
    status,
    occurrenceId: `${plan.planId}#${dateStr}`,
    localStart: localStart.toISO(),
    localEnd: localEnd.toISO(),
    timeZone: timezone,
    hasOverride: !!override,
    overrideStatus: override?.status,
  };
}

function buildMonthOccurrences({
  plans,
  overrides,
  year,
  month,
  timezone = "UTC",
}) {
  const overrideMap = new Map();
  for (const override of overrides || []) {
    overrideMap.set(`${override.planId}#${override.date}`, override);
  }

  const nowMillis = DateTime.now().setZone(timezone).toMillis();
  const dates = getMonthDateStrings(year, month, timezone);
  const results = [];

  for (const plan of plans || []) {
    for (const dateStr of dates) {
      if (!doesPlanOccurOnDate(plan, dateStr, timezone)) continue;

      const override = overrideMap.get(`${plan.planId}#${dateStr}`);
      if (override?.status === "deleted") continue;

      results.push(
        buildOccurrence({ plan, dateStr, override, timezone, nowMillis })
      );
    }
  }

  results.sort((a, b) => {
    const dateCmp = a.date.localeCompare(b.date);
    if (dateCmp !== 0) return dateCmp;
    return String(a.from || "").localeCompare(String(b.from || ""));
  });

  return results;
}

function collectUpcomingPlans({
  plans,
  overrides,
  timezone = "UTC",
  searchDays = 60,
  now = DateTime.now().setZone(timezone),
  skipCompleted = true,
}) {
  const overrideMap = new Map();
  for (const override of overrides || []) {
    overrideMap.set(`${override.planId}#${override.date}`, override);
  }

  const nowMillis = now.toMillis();
  const upcoming = [];

  for (let dayOffset = 0; dayOffset < searchDays; dayOffset++) {
    const checkDate = now.plus({ days: dayOffset });
    const checkDateStr = checkDate.toFormat("yyyy-MM-dd");

    for (const plan of plans || []) {
      if (!doesPlanOccurOnDate(plan, checkDateStr, timezone)) continue;

      const override = overrideMap.get(`${plan.planId}#${checkDateStr}`);
      if (override?.status === "deleted") continue;
      if (skipCompleted && override?.status === "completed") continue;

      const merged = applyOverrideToPlan(plan, override);
      const planDateTime = buildPlanDateTime({
        plan: merged,
        date: checkDate,
        timezone,
      });
      if (!planDateTime || !planDateTime.isValid) continue;

      const startMillis = planDateTime.toMillis();
      if (startMillis <= nowMillis) continue;

      upcoming.push({
        ...merged,
        date: checkDateStr,
        occurrenceId: `${plan.planId}#${checkDateStr}`,
        startTime: startMillis,
        startTimeISO: planDateTime.toISO(),
        startTimeFormatted: planDateTime.toFormat("hh:mm a"),
        status: override?.status && override.status !== "custom" ? override.status : "pending",
        hasOverride: !!override,
        overrideStatus: override?.status,
      });
    }
  }

  upcoming.sort((a, b) => a.startTime - b.startTime);
  return upcoming;
}

function findNextNearestPlan({
  plans,
  overrides = [],
  nowInUserTz,
  userTimezone,
  searchDays = 60,
}) {
  const upcoming = collectUpcomingPlans({
    plans,
    overrides,
    timezone: userTimezone,
    searchDays,
    now: nowInUserTz,
    skipCompleted: true,
  });
  return upcoming[0] || null;
}

async function queryAllItems(ddb, params) {
  const items = [];
  let exclusiveStartKey;

  do {
    const response = await ddb.send(
      new QueryCommand({
        ...params,
        ExclusiveStartKey: exclusiveStartKey,
      })
    );
    if (response.Items?.length) {
      items.push(...response.Items);
    }
    exclusiveStartKey = response.LastEvaluatedKey;
  } while (exclusiveStartKey);

  return items;
}

async function fetchPlansAndOverrides(ddb, tableName, userId) {
  const pk = String(userId);
  const [plans, overrides] = await Promise.all([
    queryAllItems(ddb, {
      TableName: tableName,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :planPrefix)",
      ExpressionAttributeValues: {
        ":pk": pk,
        ":planPrefix": "plan#",
      },
    }),
    queryAllItems(ddb, {
      TableName: tableName,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :overridePrefix)",
      ExpressionAttributeValues: {
        ":pk": pk,
        ":overridePrefix": "OVERRIDE#",
      },
    }),
  ]);

  return { plans, overrides };
}

function getNowPartsInTZ(timeZone) {
  const df = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

  const parts = df.formatToParts(new Date());
  const map = {};
  for (const p of parts) map[p.type] = p.value;

  return {
    year: parseInt(map.year, 10),
    month: parseInt(map.month, 10),
    day: parseInt(map.day, 10),
    hour: parseInt(map.hour, 10),
    minute: parseInt(map.minute, 10),
    second: parseInt(map.second, 10),
  };
}

function extractPlanId(sk) {
  if (!sk || !String(sk).startsWith("plan#")) return null;
  return String(sk).split("#")[1];
}

function normalizeExamTypeData(updates) {
  if (updates.examType === "module") {
    return {
      ...updates,
      module: updates.module || {},
      course: {},
    };
  }

  if (updates.examType === "course") {
    return {
      ...updates,
      course: updates.course || {},
      module: {},
    };
  }

  return updates;
}

module.exports = {
  parseTime12Hour,
  parseDateInZone,
  checkCustomFrequency,
  doesPlanOccurOnDate,
  buildPlanDateTime,
  applyOverrideToPlan,
  getMonthDateStrings,
  buildMonthOccurrences,
  collectUpcomingPlans,
  findNextNearestPlan,
  queryAllItems,
  fetchPlansAndOverrides,
  getNowPartsInTZ,
  extractPlanId,
  normalizeExamTypeData,
};
