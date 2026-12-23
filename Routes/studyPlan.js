const express = require("express");
const router = express.Router();
const config = require("../config");
const { DateTime } = require("luxon");
const dotenv = require("dotenv");
dotenv.config();

const StudyPlan = "Nurse-studyPlan";
const { authMiddleware } = require("../jwtauth");
const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const {
  DynamoDBDocumentClient,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  GetCommand,
} = require("@aws-sdk/lib-dynamodb");
const {
  buildMonthOccurrences,
  collectUpcomingPlans,
  findNextNearestPlan,
  fetchPlansAndOverrides,
  getNowPartsInTZ,
  extractPlanId,
  normalizeExamTypeData,
} = require("../services/studyPlanHelpers");

const dynamoDbClient = new DynamoDBClient({ region: config.AWS_REGION });
const ddb = DynamoDBDocumentClient.from(dynamoDbClient, {
  marshallOptions: { removeUndefinedValues: true },
});

router.post("/create-Plan", authMiddleware, async (req, res) => {
  try {
    const {
      userId,
      planId,
      date,
      from,
      to,
      frequency,
      customFrequency,
      userTimeZone,
      ...rest
    } = req.body;

    if (!userId || !planId || !date || !userTimeZone) {
      return res.status(400).json({
        success: false,
        message: "userId, planId, date, and userTimeZone are required",
      });
    }

    const nowTz = DateTime.now().setZone(userTimeZone).toISO();
    const localStart = from
      ? DateTime.fromFormat(`${date} ${from}`, "yyyy-MM-dd hh:mm a", { zone: userTimeZone }).toISO()
      : null;
    const localEnd = to
      ? DateTime.fromFormat(`${date} ${to}`, "yyyy-MM-dd hh:mm a", { zone: userTimeZone }).toISO()
      : null;
    const pureDate = DateTime.fromISO(date, { zone: userTimeZone }).toFormat("yyyy-MM-dd");

    const mainPlan = {
      PK: String(userId),
      SK: `plan#${planId}`,
      planId,
      date: pureDate,
      localStart,
      localEnd,
      from,
      to,
      timeZone: userTimeZone,
      frequency,
      customFrequency: customFrequency || null,
      type: "plan-template",
      examType: rest.examType,
      createdAt: nowTz,
      updatedAt: nowTz,
      ...rest,
    };

    await ddb.send(
      new PutCommand({
        TableName: StudyPlan,
        Item: mainPlan,
      })
    );

    return res.json({
      success: true,
      mainPlan,
    });
  } catch (err) {
    console.error("create-Plan error", err);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
});

router.get("/get-plans-by-month/:userId", authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;
    const { year, month, timezone } = req.query;

    if (!userId || year === undefined || month === undefined) {
      return res.status(400).json({
        success: false,
        message: "Missing required parameters",
      });
    }

    const y = parseInt(year, 10);
    const m = parseInt(month, 10);
    const userTimezone = timezone || "UTC";

    if (!Number.isInteger(y) || !Number.isInteger(m) || m < 0 || m > 11) {
      return res.status(400).json({
        success: false,
        message: "Invalid year or month",
      });
    }

    const { plans, overrides } = await fetchPlansAndOverrides(ddb, StudyPlan, userId);
    const monthStart = `${y}-${String(m + 1).padStart(2, "0")}-01`;
    const monthEnd = DateTime.fromObject({ year: y, month: m + 1, day: 1 }, { zone: userTimezone })
      .endOf("month")
      .toFormat("yyyy-MM-dd");

    const monthOverrides = overrides.filter(
      (override) => override.date >= monthStart && override.date <= monthEnd
    );

    const items = buildMonthOccurrences({
      plans,
      overrides: monthOverrides,
      year: y,
      month: m,
      timezone: userTimezone,
    });

    return res.json({
      success: true,
      items,
      count: items.length,
      year: y,
      month: m,
      userTimezone,
    });
  } catch (err) {
    console.error("get-plans-by-month error:", err);
    res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
});

router.delete("/deletePlan", authMiddleware, async (req, res) => {
  try {
    const { userId, SKId } = req.query;

    if (!userId || !SKId) {
      return res.status(400).json({
        success: false,
        message: "userId, planId, and date are required",
      });
    }

    await ddb.send(
      new DeleteCommand({
        TableName: StudyPlan,
        Key: {
          PK: String(userId),
          SK: SKId,
        },
      })
    );

    res.json({
      success: true,
      message: "Plan deleted successfully",
    });
  } catch (err) {
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

router.post("/update-occurrence-override", authMiddleware, async (req, res) => {
  try {
    const { userId, planId, date, status, timezone } = req.body;

    if (!userId || !planId || !date || !status) {
      return res.status(400).json({
        success: false,
        message: "Missing required fields",
      });
    }

    const allowedStatuses = ["completed", "missed", "skipped", "deleted", "custom"];
    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Allowed: ${allowedStatuses.join(", ")}`,
      });
    }

    const USER_TZ = timezone || "UTC";
    const nowParts = getNowPartsInTZ(USER_TZ);
    const now = `${nowParts.year}-${String(nowParts.month).padStart(2, "0")}-${String(nowParts.day).padStart(2, "0")}T${String(nowParts.hour).padStart(2, "0")}:${String(nowParts.minute).padStart(2, "0")}:${String(nowParts.second).padStart(2, "0")}`;
    const SK = `OVERRIDE#${planId}#${date}`;

    const existing = await ddb.send(
      new GetCommand({
        TableName: StudyPlan,
        Key: { PK: String(userId), SK },
      })
    );

    const oldItem = existing.Item;
    const item = {
      PK: String(userId),
      SK,
      planId,
      date,
      status,
      type: "override",
      overrideType: "manual",
      createdAt: oldItem?.createdAt ?? now,
      updatedAt: now,
      timeZone: USER_TZ,
    };

    await ddb.send(
      new PutCommand({
        TableName: StudyPlan,
        Item: item,
      })
    );

    return res.json({
      success: true,
      item,
      timezoneUsed: USER_TZ,
    });
  } catch (err) {
    console.error("update-occurrence-override error:", err);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
});

router.delete("/delete-plan", authMiddleware, async (req, res) => {
  try {
    const { userId, planId } = req.query;
    const { plans, overrides } = await fetchPlansAndOverrides(ddb, StudyPlan, userId);
    const relatedOverrides = overrides.filter((item) => item.planId === planId);

    const deletePromises = relatedOverrides.map((item) =>
      ddb.send(
        new DeleteCommand({
          TableName: StudyPlan,
          Key: { PK: item.PK, SK: item.SK },
        })
      )
    );

    deletePromises.push(
      ddb.send(
        new DeleteCommand({
          TableName: StudyPlan,
          Key: { PK: String(userId), SK: `plan#${planId}` },
        })
      )
    );

    await Promise.all(deletePromises);

    res.json({ success: true, message: "Plan and all occurrences deleted successfully" });
  } catch (err) {
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

router.delete("/deleteOccurrence", authMiddleware, async (req, res) => {
  const { userId, planId } = req.query;

  await ddb.send(
    new DeleteCommand({
      TableName: StudyPlan,
      Key: {
        PK: userId,
        SK: `plan#${planId}`,
      },
    })
  );

  return res.json({ success: true, message: "Plan deleted fully" });
});

router.get("/getStudyPlans/:userId", authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;
    if (!userId) {
      return res.status(400).json({
        success: false,
        message: "userId is required",
      });
    }

    const USER_TZ = req.query.timezone || "UTC";
    const { plans, overrides } = await fetchPlansAndOverrides(ddb, StudyPlan, userId);
    const upcomingPlans = collectUpcomingPlans({
      plans,
      overrides,
      timezone: USER_TZ,
      searchDays: 60,
    });

    res.json({
      success: true,
      items: upcomingPlans,
      metadata: {
        timezone: USER_TZ,
        totalMasterPlans: plans.length,
        totalUpcomingOccurrences: upcomingPlans.length,
      },
    });
  } catch (err) {
    console.error("/getStudyPlans error:", err);
    res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
});

router.get("/getNextTodayPractice/:userId", authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;
    const { now, timezone } = req.query;

    if (!userId) {
      return res.status(400).json({
        success: false,
        message: "User ID is required",
      });
    }

    const nowTimestamp = Number(now) || Date.now();
    const userTimezone =
      timezone && DateTime.local().setZone(timezone).isValid
        ? timezone
        : "UTC";

    const nowInUserTz = DateTime.fromMillis(nowTimestamp, {
      zone: userTimezone,
    });

    const { plans, overrides } = await fetchPlansAndOverrides(ddb, StudyPlan, userId);
    const upcomingPlan = findNextNearestPlan({
      plans,
      overrides,
      nowInUserTz,
      userTimezone,
      searchDays: 60,
    });

    return res.json({
      success: true,
      item: upcomingPlan,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
});

router.patch("/updatePlan", authMiddleware, async (req, res) => {
  const {
    userId,
    SKId,
    updateScope,
    occurrenceDate,
    updates,
    timezone = "UTC",
  } = req.body;

  const nowTz = DateTime.now().setZone(timezone).toISO();

  try {
    if (updateScope === "pending") {
      const baseDate = DateTime.fromISO(updates.date, { zone: timezone }).startOf("day");
      const fromTime = DateTime.fromFormat(updates.from, "hh:mm a", { zone: timezone });
      const toTime = DateTime.fromFormat(updates.to, "hh:mm a", { zone: timezone });

      const localStart = baseDate.set({
        hour: fromTime.hour,
        minute: fromTime.minute,
        second: 0,
      }).toISO();

      const localEnd = baseDate.set({
        hour: toTime.hour,
        minute: toTime.minute,
        second: 0,
      }).toISO();

      const normalizedUpdates = normalizeExamTypeData(updates);

      let updateExp = "SET updatedAt = :updatedAt";
      const expressionAttrNames = {};
      const expressionAttrValues = {
        ":updatedAt": nowTz,
      };

      for (const key of Object.keys(normalizedUpdates)) {
        if (["title", "date"].includes(key)) continue;

        expressionAttrNames[`#${key}`] = key;
        expressionAttrValues[`:${key}`] = normalizedUpdates[key];
        updateExp += `, #${key} = :${key}`;
      }

      expressionAttrNames["#localStart"] = "localStart";
      expressionAttrNames["#localEnd"] = "localEnd";
      expressionAttrValues[":localStart"] = localStart;
      expressionAttrValues[":localEnd"] = localEnd;
      updateExp += ", #localStart = :localStart, #localEnd = :localEnd";

      await ddb.send(
        new UpdateCommand({
          TableName: StudyPlan,
          Key: {
            PK: String(userId),
            SK: SKId,
          },
          UpdateExpression: updateExp,
          ExpressionAttributeNames: expressionAttrNames,
          ExpressionAttributeValues: expressionAttrValues,
        })
      );
      return res.json({
        success: true,
        message: "All pending occurrences updated",
      });
    }

    if (updateScope === "single") {
      const planId = extractPlanId(SKId);
      await ddb.send(
        new PutCommand({
          TableName: StudyPlan,
          Item: {
            PK: String(userId),
            SK: `OVERRIDE#${planId}#${occurrenceDate}`,
            customFrequency: updates.customFrequency,
            date: occurrenceDate,
            localEnd: updates.localEnd,
            title: updates.title,
            localStart: updates.localStart,
            examType: updates.examType,
            frequency: updates.frequency,
            from: updates.from,
            to: updates.to,
            topicSelect: updates.topicSelect,
            module: updates.module,
            planId,
            overrideType: "manual-edit",
            status: "pending",
            createdAt: nowTz,
            updatedAt: nowTz,
            timeZone: timezone,
            type: "override",
          },
        })
      );

      return res.json({
        success: true,
        message: "Single occurrence updated",
      });
    }

    res.status(400).json({ success: false, message: "Invalid updateScope" });
  } catch (err) {
    console.error("update-plan error", err);
    res.status(500).json({ success: false });
  }
});

module.exports = router;
