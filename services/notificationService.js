// services/notificationService.js
const cron = require('node-cron');
const { DateTime } = require('luxon');
const { DynamoDBClient, QueryCommand, ScanCommand } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, PutCommand, DeleteCommand } = require("@aws-sdk/lib-dynamodb");
const { unmarshall } = require("@aws-sdk/util-dynamodb");
const OneSignal = require('@onesignal/node-onesignal');
const pool = require('../RdsDb');
const config = require('../config');
const { createOneSignalConfiguration } = require('./onesignalConfiguration');

const ddbClient = new DynamoDBClient({ region: config.AWS_REGION });
const ddbDocClient = DynamoDBDocumentClient.from(ddbClient);
const TableName = "Nurse-studyPlan";
/** Cross-pod dedupe (EKS replicas); not shown in user notification feeds (UserId is system). */
const NOTIFY_TABLE = "Nurse-notifications";

const STUDY_PLAN_CRON_LOCK_PK = "zz#system#studyPlanCronSlot";

/**
 * One pod per 5-minute UTC slot may run the full study-plan scan (belt-and-suspenders on top of per-push dedupe).
 * @returns {Promise<{ acquired: boolean, slotKey?: string }>}
 */
async function tryAcquireStudyPlanCronSlotLock() {
  const now = DateTime.utc();
  const roundedMin = Math.floor(now.minute / 5) * 5;
  const slotStart = now.set({ minute: roundedMin, second: 0, millisecond: 0 });
  const slotKey = slotStart.toFormat("yyyy-MM-dd'T'HH:mm");
  try {
    await ddbDocClient.send(
      new PutCommand({
        TableName: NOTIFY_TABLE,
        Item: {
          _id: STUDY_PLAN_CRON_LOCK_PK,
          timestamp: slotKey,
          UserId: "_system_",
          title: "cron-lock",
          message: "studyPlanCron",
          profileImage: " ",
          read: "true",
          type: "studyPlanCronSlotLock",
          sentDate: slotStart.toISODate(),
        },
        ConditionExpression: "attribute_not_exists(#i) AND attribute_not_exists(#t)",
        ExpressionAttributeNames: { "#i": "_id", "#t": "timestamp" },
      }),
    );
    return { acquired: true, slotKey };
  } catch (e) {
    if (e && e.name === "ConditionalCheckFailedException") {
      return { acquired: false, slotKey };
    }
    console.error("[studyPlan cron] Slot lock error:", e?.message || e);
    return { acquired: false, slotKey };
  }
}

async function releaseStudyPlanCronSlotLock(slotKey) {
  if (!slotKey) return;
  try {
    await ddbDocClient.send(
      new DeleteCommand({
        TableName: NOTIFY_TABLE,
        Key: { _id: STUDY_PLAN_CRON_LOCK_PK, timestamp: slotKey },
      }),
    );
  } catch (e) {
    console.error("[studyPlan cron] Slot lock release error:", e?.message || e);
  }
}

/**
 * @returns {Promise<boolean>} true if this process won the send slot (should send push).
 */
async function tryClaimStudyPlanReminderDedupe(userId, todayStr, safePlanKey, thresholdMinutes) {
  const _id = `spDedupe#${userId}#${todayStr}#${safePlanKey}#${thresholdMinutes}m`;
  const timestamp = "dedupe";
  try {
    await ddbDocClient.send(
      new PutCommand({
        TableName: NOTIFY_TABLE,
        Item: {
          _id,
          timestamp,
          UserId: "__system_studyplan__",
          title: "dedupe",
          message: "dedupe",
          profileImage: " ",
          read: "true",
          type: "studyPlanDedupe",
          sentDate: todayStr,
        },
        ConditionExpression: "attribute_not_exists(#i) AND attribute_not_exists(#t)",
        ExpressionAttributeNames: { "#i": "_id", "#t": "timestamp" },
      }),
    );
    return true;
  } catch (e) {
    if (e && e.name === "ConditionalCheckFailedException") return false;
    console.error("[studyPlan] Dedupe put error:", e?.message || e);
    return false;
  }
}

async function releaseStudyPlanReminderDedupe(userId, todayStr, safePlanKey, thresholdMinutes) {
  const _id = `spDedupe#${userId}#${todayStr}#${safePlanKey}#${thresholdMinutes}m`;
  try {
    await ddbDocClient.send(
      new DeleteCommand({
        TableName: NOTIFY_TABLE,
        Key: { _id, timestamp: "dedupe" },
      }),
    );
  } catch (e) {
    console.error("[studyPlan] Dedupe release error:", e?.message || e);
  }
}

const sentNotifications = new Map();
const sentExpiryNotifications = new Map();

/** Prevents overlapping study-plan cron runs (node-cron noOverlap + belt-and-suspenders). */
let studyPlanCronBusy = false;

/**
 * @param {{ collapseId?: string }} [opts] - Stable collapse_id lets OneSignal/OS replace duplicate pushes (e.g. same 15‑min reminder).
 */
const sendnotificationforplacebid = async (mess, uniqId, heading, endpoint, opts = {}) => {
  const ONESIGNAL_APP_ID = process.env.ONESIGNAL_APP_ID;
  const restApiKey = process.env.REST_API_KEY;
  if (!ONESIGNAL_APP_ID || !restApiKey) {
    console.warn('[OneSignal] Skipping push: ONESIGNAL_APP_ID or REST_API_KEY missing.');
    return null;
  }

  const configuration = createOneSignalConfiguration();
  const client = new OneSignal.DefaultApi(configuration);

  const notification = new OneSignal.Notification();

  // Required fields
  notification.app_id = ONESIGNAL_APP_ID;
  notification.include_aliases = { external_id: [String(uniqId)] }; // map device by external user ID
  notification.contents = { en: mess };
  notification.headings = { en: heading };

  // Sound settings
  notification.android_sound = "default"; // test first with default
  notification.ios_sound = "default"; // test first, then switch to custom_sound.mp3 if exists in Xcode
  notification.app_url = `nursevarsity://${endpoint}`

  notification.collapse_id = opts.collapseId || `push_${uniqId}_${Date.now()}`;
  // Optional: set target channel
  notification.target_channel = "push";

  // Send notification
  try {
    const { id } = await client.createNotification(notification);

    // Fetch notification details (optional)
    const response = await client.getNotification(ONESIGNAL_APP_ID, id);
    return response;
  } catch (error) {
    console.error("OneSignal error:", {
      message: error?.message,
      code: error?.code,
    });
    return null; // NEVER throw
  }
};


async function checkAndSendNotifications() {
  try {
    // 1. Get all users with plans
    const userIds = await getAllUsersWithPlans();
    console.log(`Found ${userIds.length} users with study plans`);

    let notificationsSent = 0;

    // 2. Process each user
    for (const userId of userIds) {
      try {
        const userProfile = await getUserProfile(userId);
        if (!userProfile) continue;
    
        // ✅ FIXED
        await checkSubscriptionExpiry(userProfile);
        const plans = await getUserPlans(userId);
   
        // 3. Check each plan for today
        for (const plan of plans) {
          const timezone = plan.timeZone || "UTC";
          const nowInTz = DateTime.now().setZone(timezone);
          const today = nowInTz.toFormat('yyyy-MM-dd');
          
          // Check if plan occurs today
          if (shouldPlanOccurToday(plan, today, timezone)) {
            const result = await checkPlanForNotification(plan, userId, timezone);
            if (result.sent) {
              notificationsSent++;
            }
          }
        
        }

      } catch (userError) {
        console.error(`Error processing user ${userId}:`, userError);
        continue;
      }
    }

    return notificationsSent;
    
  } catch (error) {
    console.error("Error in notification check:", error);
    return 0;
  }
}

async function checkSubscriptionExpiry(user) {
  try {
    if (!user?.selected_plan?.endDateTime) return false;

    const timezone = user.timezone || "UTC";
    const now = DateTime.now().setZone(timezone);
    const expiry = DateTime.fromISO(user.selected_plan.endDateTime, { zone: timezone });

    const diffDays = Math.ceil(expiry.diff(now, "days").days);

    // Only notify from last 7 days → expired day (0)
    if (diffDays < 0 || diffDays > 7) return false;

    const notificationKey = `expiry:${user._id}:${expiry.toISODate()}:${diffDays}`;

    // Prevent duplicate daily notifications
    const cached = sentExpiryNotifications.get(notificationKey);
    if (cached && Date.now() - cached.timestamp < 24 * 60 * 60 * 1000) {
      return false;
    }

    let message;
    if (diffDays === 0) {
      message = `Your ${user.selected_plan.planName} has expired today. Please upgrade to continue your learning journey.`;
    } else if (diffDays === 1) {
      message = `Your ${user.selected_plan.planName} expires tomorrow. Renew now to avoid interruption.`;
    } else {
      message = `Your ${user.selected_plan.planName} expires in ${diffDays} days. Renew to continue uninterrupted access.`;
    }

    const expiryPush = await sendnotificationforplacebid(
      message,
      String(user._id),
      "Subscription Expiry Reminder",
      "Subscription",
    );

    if (!expiryPush) {
      console.warn(
        `[subscription expiry] Push failed for user ${user._id} (${diffDays} days left); not caching — will retry next cron.`,
      );
      return false;
    }

    sentExpiryNotifications.set(notificationKey, {
      timestamp: Date.now(),
      userId: user._id,
      daysLeft: diffDays,
    });

    console.log(`Sent expiry notification (${diffDays} days left) to user ${user._id}`);
    return true;

  } catch (error) {
    console.error("Expiry notification error:", error);
    return false;
  }
}

// Helper functions
async function getAllUsersWithPlans() {
  try {
    const result = await ddbDocClient.send(
      new ScanCommand({
        TableName,
        FilterExpression: "begins_with(SK, :skPrefix)",
        ExpressionAttributeValues: {
          ":skPrefix": { S: "plan#" }
        },
        ProjectionExpression: "PK"
      })
    );

    return [...new Set(result.Items?.map(item => unmarshall(item).PK) || [])];
  } catch (error) {
    console.error("Error getting users:", error);
    return [];
  }
}

async function getUserPlans(userId) {
  try {
    const result = await ddbDocClient.send(
      new QueryCommand({
        TableName,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :skPrefix)",
        ExpressionAttributeValues: {
          ":pk": { S: userId },
          ":skPrefix": { S: "plan#" }
        }
      })
    );

    return result.Items?.map(item => unmarshall(item)) || [];
  } catch (error) {
    console.error(`Error getting plans for ${userId}:`, error);
    return [];
  }
}

async function getUserProfile(userId) {
  try {
    const result = await pool.query(
      `SELECT * FROM "Nurse-users" WHERE _id = $1`,
      [userId]
    );
    
    return result.rows[0] || null;
  } catch (error) {
    console.error("Error fetching user profile:", error);
    throw error;
  }
}


function shouldPlanOccurToday(plan, todayStr, timezone) {
  if (!plan.date || !plan.frequency) return false;

  const today = DateTime.fromISO(todayStr, { zone: timezone });
  const planStart = DateTime.fromISO(plan.date, { zone: timezone });

  if (plan.frequency === "donotrepeat") {
    return today.hasSame(planStart, "day");
  }

  // Check if today is after plan start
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
    default:
      return false;
  }
}

async function checkPlanForNotification(plan, userId, timezone) {

  if (!plan.from || !plan.date) return { sent: false };

  const [timeStr, period] = plan.from.split(' ');
  const [hoursStr, minutesStr] = timeStr.split(':');
  
  let hours = parseInt(hoursStr, 10);
  const minutes = parseInt(minutesStr || '0', 10);
  
  // Convert to 24-hour format
  if (period) {
    const upperPeriod = period.toUpperCase();
    if (upperPeriod === 'PM' && hours !== 12) hours += 12;
    if (upperPeriod === 'AM' && hours === 12) hours = 0;
  }

  const nowInTz = DateTime.now().setZone(timezone);
  const today = nowInTz.toFormat('yyyy-MM-dd');
  
  const planDateTime = DateTime.fromObject({
    year: nowInTz.year,
    month: nowInTz.month,
    day: nowInTz.day,
    hour: hours,
    minute: minutes,
    second: 0
  }, { zone: timezone });

  const planStartTime = planDateTime.toMillis();
  const currentTime = nowInTz.toMillis();
  const timeRemaining = planStartTime - currentTime;

  // Check notification thresholds
  const thresholds = [
    { minutes: 30, message: "30 minutes" },
    { minutes: 15, message: "15 minutes" },
    { minutes: 5, message: "5 minutes" },
    { minutes: 0, message: "now" }
  ];

  for (const threshold of thresholds) {
    const thresholdMs = threshold.minutes * 60 * 1000;
    
    // Check if within threshold range (±1.5 minutes to handle cron timing, narrower window to prevent duplicates)
    // Cron runs every 5 minutes, so we use ±1.5 minutes to ensure we don't catch the same window twice
    const lowerBound = thresholdMs - 90000; // 1.5 minutes = 90 seconds
    const upperBound = thresholdMs + 90000;
    
    if (timeRemaining <= upperBound && timeRemaining >= lowerBound) {
      const notificationKey = `${userId}:${plan.planId}:${today}:${threshold.minutes}`;
      
      // Check if already sent (in-memory cache for 24 hours)
      // IMPORTANT: Check cache BEFORE sending to prevent race conditions
      const cached = sentNotifications.get(notificationKey);
      if (cached && (Date.now() - cached.timestamp < 24 * 60 * 60 * 1000)) {
        console.log(`Skipping duplicate ${threshold.minutes}min notification for ${userId}:${plan.planId} (already sent at ${new Date(cached.timestamp).toISOString()})`);
        return { sent: false };
      }

      const planKey = plan.planId || plan.SK || "plan";
      const safePlanKey = String(planKey).replace(/[#/\s]/g, "_");

      // Fleet-wide: only one pod (EKS replica) may send this reminder for this plan slot
      const claimed = await tryClaimStudyPlanReminderDedupe(String(userId), today, safePlanKey, threshold.minutes);
      if (!claimed) {
        sentNotifications.set(notificationKey, {
          timestamp: Date.now(),
          userId,
          planId: plan.planId,
          threshold: threshold.minutes,
        });
        return { sent: false };
      }

      sentNotifications.set(notificationKey, {
        timestamp: Date.now(),
        userId,
        planId: plan.planId,
        threshold: threshold.minutes,
      });
      
      // Send notification
      const title = plan.title || "Study Plan";
      let message;
      
      if (threshold.minutes === 0) {
        message = `Your study plan "${title}" is starting now at ${plan.from}!`;
      } else {
        message = `Your study plan "${title}" starts in ${threshold.message} at ${plan.from}. Get ready!`;
      }
      
      const stableCollapseId = `studyplan_${String(userId)}_${today}_${String(planKey)}_${threshold.minutes}m`;

      try {
        const pushResult = await sendnotificationforplacebid(
          message,
          String(userId),
          "Study Plan Reminder",
          'Notifications',
          { collapseId: stableCollapseId },
        );

        if (!pushResult) {
          sentNotifications.delete(notificationKey);
          await releaseStudyPlanReminderDedupe(String(userId), today, safePlanKey, threshold.minutes);
          return { sent: false };
        }
        
        console.log(`Sent ${threshold.minutes}min notification to ${userId} for "${title}"`);
        return { sent: true };
        
      } catch (error) {
        console.error(`Failed to send notification to ${userId}:`, error);
        sentNotifications.delete(notificationKey);
        await releaseStudyPlanReminderDedupe(String(userId), today, safePlanKey, threshold.minutes);
        return { sent: false };
      }
    }
  }
  
  return { sent: false };
}

// Clean up old cache entries every hour
function cleanupNotificationCache() {
  const now = Date.now();
  for (const [key, value] of sentNotifications.entries()) {
    if (now - value.timestamp > 24 * 60 * 60 * 1000) {
      sentNotifications.delete(key);
    }
  }
}
function cleanupExpiryCache() {
  const now = Date.now();
  for (const [key, value] of sentExpiryNotifications.entries()) {
    if (now - value.timestamp > 24 * 60 * 60 * 1000) {
      sentExpiryNotifications.delete(key);
    }
  }
}

// Start the cron job
async function startNotificationCronJob() {
  if (studyPlanCronBusy) {
    console.log('[studyPlan cron] Skipping — previous run still in progress (overlap guard).');
    return;
  }
  const lock = await tryAcquireStudyPlanCronSlotLock();
  if (!lock.acquired) {
    console.log(
      `[studyPlan cron] Skipped — another replica already holds slot ${lock.slotKey ?? "?"} (DynamoDB).`,
    );
    return;
  }
  studyPlanCronBusy = true;
  let jobOk = false;
  try {
    await checkAndSendNotifications();
    cleanupNotificationCache();
    cleanupExpiryCache();
    jobOk = true;
  } finally {
    studyPlanCronBusy = false;
    if (!jobOk) {
      await releaseStudyPlanCronSlotLock(lock.slotKey);
      console.log(`[studyPlan cron] Released slot lock ${lock.slotKey} after failure (retry allowed).`);
    }
  }
}

module.exports = {
    checkAndSendNotifications,
    startNotificationCronJob
};