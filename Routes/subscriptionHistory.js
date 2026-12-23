const express = require("express");
const router = express.Router();
const config = require("../config");
const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  GetCommand,
  ScanCommand,
} = require("@aws-sdk/lib-dynamodb");
const { authMiddleware } = require("../jwtauth");
const { adminAuth } = require("../middleware/adminAuth");
const { v4: uuidv4 } = require("uuid");

const dynamoDbClient = new DynamoDBClient({ region: config.AWS_REGION });
const ddb = DynamoDBDocumentClient.from(dynamoDbClient, {
  marshallOptions: { removeUndefinedValues: true },
});

const SubscriptionHistoryTable = "Nurse-SubscriptionHistory";

/* ─── In-memory cache (2-min TTL) to avoid costly repeated scans ─────── */
const _cache = { data: null, ts: 0 };
const CACHE_TTL = 120_000; // 2 minutes

async function getAllSubscribers() {
  if (_cache.data && Date.now() - _cache.ts < CACHE_TTL) return _cache.data;

  const allItems = [];
  let lastKey;
  do {
    const result = await ddb.send(
      new ScanCommand({
        TableName: SubscriptionHistoryTable,
        ...(lastKey ? { ExclusiveStartKey: lastKey } : {}),
      })
    );
    allItems.push(...(result.Items || []));
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);

  // Deduplicate: keep the LATEST subscription entry per userId (SK is SUBSCRIPTION#timestamp#id)
  const userMap = new Map();
  for (const item of allItems) {
    if (!item.userId || !item.SK) continue;
    const existing = userMap.get(item.userId);
    if (!existing || item.SK > existing.SK) {
      userMap.set(item.userId, item);
    }
  }

  const subscribers = Array.from(userMap.values()).sort((a, b) =>
    (b.createdAt || "").localeCompare(a.createdAt || "")
  );

  _cache.data = subscribers;
  _cache.ts = Date.now();
  return subscribers;
}

function invalidateCache() {
  _cache.data = null;
  _cache.ts = 0;
}

/* ═══════════════════════════════════════════════════════════════════════
   ADMIN ROUTES  (require admin JWT)
═══════════════════════════════════════════════════════════════════════ */

/**
 * GET /subscriptionHistory/admin/stats
 * Returns subscriber counts per plan + new-today counts.
 */
router.get("/admin/stats", adminAuth, async (req, res) => {
  try {
    const subscribers = await getAllSubscribers();
    const today = new Date().toISOString().split("T")[0];

    const stats = {
      all: { total: 0, newToday: 0 },
      Basic: { total: 0, newToday: 0 },
      Enhanced: { total: 0, newToday: 0 },
      Comprehensive: { total: 0, newToday: 0 },
    };

    for (const sub of subscribers) {
      const plan = sub.planType || "";
      const isNew = (sub.createdAt || "").startsWith(today);

      stats.all.total += 1;
      if (isNew) stats.all.newToday += 1;

      if (stats[plan]) {
        stats[plan].total += 1;
        if (isNew) stats[plan].newToday += 1;
      }
    }

    res.json({ success: true, stats });
  } catch (err) {
    console.error("Admin stats error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /subscriptionHistory/admin/subscribers
 * Returns paginated current-subscriber list (one entry per user, newest first).
 * Query params: plan (Basic|Enhanced|Comprehensive), search, page (1-based), limit
 */
router.get("/admin/subscribers", adminAuth, async (req, res) => {
  try {
    const { plan, search, page = "1", limit = "50" } = req.query;
    const pageNum = Math.max(1, parseInt(page, 10));
    const pageSize = Math.min(100, Math.max(1, parseInt(limit, 10)));

    let subscribers = await getAllSubscribers();

    // Filter by plan
    if (plan && plan !== "All") {
      subscribers = subscribers.filter((s) => s.planType === plan);
    }

    // Search across userId, planType, userName, userEmail
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      subscribers = subscribers.filter((s) => {
        return (
          (s.userId || "").toLowerCase().includes(q) ||
          (s.planType || "").toLowerCase().includes(q) ||
          (s.userName || "").toLowerCase().includes(q) ||
          (s.userEmail || "").toLowerCase().includes(q) ||
          (s.customerId || "").toLowerCase().includes(q)
        );
      });
    }

    const total = subscribers.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const start = (pageNum - 1) * pageSize;
    const items = subscribers.slice(start, start + pageSize);

    res.json({ success: true, items, total, page: pageNum, totalPages });
  } catch (err) {
    console.error("Admin subscribers error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /subscriptionHistory/admin/subscribers/:userId
 * Full subscription history for a single user (newest first).
 */
router.get("/admin/subscribers/:userId", adminAuth, async (req, res) => {
  try {
    const { userId } = req.params;

    const result = await ddb.send(
      new QueryCommand({
        TableName: SubscriptionHistoryTable,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        ExpressionAttributeValues: {
          ":pk": `USER#${userId}`,
          ":prefix": "SUBSCRIPTION#",
        },
        ScanIndexForward: false, // newest first
        Limit: 100,
      })
    );

    res.json({ success: true, items: result.Items || [] });
  } catch (err) {
    console.error("Admin subscriber history error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ═══════════════════════════════════════════════════════════════════════
   MOBILE ROUTES  (require user JWT)
═══════════════════════════════════════════════════════════════════════ */

/**
 * Record subscription history entry
 * Non-blocking, fire-and-forget for maximum performance
 */
async function recordSubscriptionHistory({
  userId,
  planType,
  planPeriod,
  planAmount,
  startDate,
  endDate,
  paymentIntent,
  customerId,
  action,
  timezone,
  metadata = {},
}) {
  const historyId = uuidv4();
  const timestamp = new Date().toISOString();

  const historyEntry = {
    PK: `USER#${userId}`,
    SK: `SUBSCRIPTION#${timestamp}#${historyId}`,
    userId: String(userId),
    historyId,
    planType,
    planPeriod,
    planAmount,
    startDate,
    endDate,
    paymentIntent: paymentIntent || null,
    customerId: customerId || null,
    action,
    timezone: timezone || 'UTC',
    createdAt: timestamp,
    ...metadata,
  };

  // Fire-and-forget pattern - don't wait for DynamoDB
  ddb.send(
    new PutCommand({
      TableName: SubscriptionHistoryTable,
      Item: historyEntry,
    })
  ).then(() => invalidateCache())
    .catch(error => console.error("recordSubscriptionHistory error:", error));

  return { success: true, historyId };
}

/**
 * Get subscription history for a user
 * Optimized with limit, pagination, and efficient queries
 */
router.get("/history/:userId", authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;
    const { limit = 50, lastKey } = req.query;

    if (!userId) {
      return res.status(400).json({
        success: false,
        message: "userId is required",
      });
    }

    const queryParams = {
      TableName: SubscriptionHistoryTable,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :skPrefix)",
      ExpressionAttributeValues: {
        ":pk": `USER#${userId}`,
        ":skPrefix": "SUBSCRIPTION#",
      },
      ScanIndexForward: false,
      Limit: Math.min(parseInt(limit, 10), 100), // Cap at 100 for performance
    };

    if (lastKey) {
      queryParams.ExclusiveStartKey = JSON.parse(decodeURIComponent(lastKey));
    }

    const result = await ddb.send(new QueryCommand(queryParams));

    return res.json({
      success: true,
      items: result.Items || [],
      count: result.Items?.length || 0,
      lastKey: result.LastEvaluatedKey
        ? encodeURIComponent(JSON.stringify(result.LastEvaluatedKey))
        : null,
    });
  } catch (error) {
    console.error("Get subscription history error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
});

/**
 * Get latest subscription for a user (for quick access)
 */
router.get("/latest/:userId", authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;

    if (!userId) {
      return res.status(400).json({
        success: false,
        message: "userId is required",
      });
    }

    const result = await ddb.send(
      new QueryCommand({
        TableName: SubscriptionHistoryTable,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :skPrefix)",
        ExpressionAttributeValues: {
          ":pk": `USER#${userId}`,
          ":skPrefix": "SUBSCRIPTION#",
        },
        ScanIndexForward: false,
        Limit: 1,
      })
    );

    const latestSubscription = result.Items?.[0] || null;

    return res.json({
      success: true,
      item: latestSubscription,
    });
  } catch (error) {
    console.error("Get latest subscription error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
});

module.exports = { router, recordSubscriptionHistory };
