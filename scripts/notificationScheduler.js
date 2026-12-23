// scripts/notificationScheduler.js
require('dotenv').config();
const AWS = require("aws-sdk");
const pool = require('../RdsDb'); // your PG pool or DB connection
const Notify = "Nurse-notifications";
const config = require("../config");
const OneSignal = require('@onesignal/node-onesignal');
const { DateTime } = require("luxon");
AWS.config.update({
  region: config.AWS_REGION,
  accessKeyId: config.AWS_ACCESS_KEY_ID,
  secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
});
const dynamoDB = new AWS.DynamoDB.DocumentClient();
const { getPayloadForScheduledDate } = require('../services/dailyDoseService');
const { createOneSignalConfiguration } = require('../services/onesignalConfiguration');

/** Max external_ids per OneSignal request (stay under API limits). */
const ONESIGNAL_ALIAS_CHUNK = 500;

/**
 * Same heading/body to many users — far fewer HTTP calls than one-by-one.
 * @returns {Promise<boolean>} true if every chunk succeeded
 */
async function sendDailyBoostPushBatch(mess, externalIds, heading, endpoint, collapseSuffix) {
  if (!externalIds.length) return true;
  const ONESIGNAL_APP_ID = process.env.ONESIGNAL_APP_ID;
  const restApiKey = process.env.REST_API_KEY;
  if (!ONESIGNAL_APP_ID || !restApiKey) {
    console.warn(
      '[dailyBoost] Skipping push: ONESIGNAL_APP_ID or REST_API_KEY is missing from env.',
    );
    return false;
  }
  const configuration = createOneSignalConfiguration();
  const client = new OneSignal.DefaultApi(configuration);
  let allOk = true;
  for (let i = 0; i < externalIds.length; i += ONESIGNAL_ALIAS_CHUNK) {
    const slice = externalIds.slice(i, i + ONESIGNAL_ALIAS_CHUNK).map(String);
    const notification = new OneSignal.Notification();
    notification.app_id = ONESIGNAL_APP_ID;
    notification.include_aliases = { external_id: slice };
    notification.contents = { en: mess };
    notification.headings = { en: heading };
    notification.android_sound = 'default';
    notification.ios_sound = 'default';
    notification.app_url = `nursevarsity://${endpoint}`;
    notification.target_channel = 'push';
    notification.collapse_id = `dailyBoost_${collapseSuffix}_c${Math.floor(i / ONESIGNAL_ALIAS_CHUNK)}`;
    try {
      await client.createNotification(notification);
    } catch (error) {
      allOk = false;
      console.error('OneSignal batch error:', { message: error?.message, chunk: i });
    }
  }
  return allOk;
}

/**
 * @param {{ collapseId?: string }} [opts] - Stable collapse_id prevents duplicate visible pushes (e.g. daily boost).
 */
const sendnotificationforplacebid = async (mess, uniqId, heading, endpoint, opts = {}) => {
  const ONESIGNAL_APP_ID = process.env.ONESIGNAL_APP_ID;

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

  notification.collapse_id = opts.collapseId || `studyplan_${uniqId}_${Date.now()}`;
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

/** Used as in-app `profileImage` when the Dynamo row has no `imageUrl`. Optional env only — no static library. */
const DEFAULT_PROFILE_IMAGE = process.env.DAILY_DOSE_DEFAULT_IMAGE_URL || '';

/** In-run dedupe only; cleared each job so the Set does not grow forever. */
const sentToday = new Set();

const LOCK_PK = 'zz#system#dailyBoostCron';

async function tryAcquireDailyBoostDayLock(utcDateStr) {
  try {
    await dynamoDB
      .put({
        TableName: Notify,
        Item: {
          _id: LOCK_PK,
          timestamp: utcDateStr,
          UserId: '_system_',
          title: 'cron-lock',
          message: 'dailyBoost',
          profileImage: ' ',
          read: 'true',
          type: 'dailyBoostCronLock',
          sentDate: utcDateStr,
        },
        ConditionExpression: 'attribute_not_exists(#i) AND attribute_not_exists(#t)',
        ExpressionAttributeNames: { '#i': '_id', '#t': 'timestamp' },
      })
      .promise();
    return { acquired: true };
  } catch (e) {
    if (e && e.code === 'ConditionalCheckFailedException') {
      return { acquired: false };
    }
    throw e;
  }
}

async function releaseDailyBoostDayLock(utcDateStr) {
  try {
    await dynamoDB
      .delete({
        TableName: Notify,
        Key: { _id: LOCK_PK, timestamp: utcDateStr },
      })
      .promise();
  } catch (e) {
    console.error('[dailyBoost] Lock release failed:', e.message);
  }
}

/**
 * Run the daily boost notification job. Safe to call from in-app cron or standalone.
 * When run standalone (node scripts/notificationScheduler.js), closes pool and exits.
 * When required and called from app, does not close pool.
 */
async function runDailyBoostNotificationJob() {
  console.log('🚀 Running daily boost notification job...');

  const utcDateStr = DateTime.utc().toISODate();
  const lock = await tryAcquireDailyBoostDayLock(utcDateStr);
  if (!lock.acquired) {
    console.log(
      `[dailyBoost] Skipped — day lock already exists for UTC ${utcDateStr} (another worker/server already ran or is running).`,
    );
    return { skipped: true, reason: 'day_lock', utcDate: utcDateStr };
  }

  let jobSucceeded = false;
  try {
    sentToday.clear();

    const { rows: users } = await pool.query(`
      SELECT _id, first_name, COALESCE(NULLIF(TRIM(timezone), ''), 'UTC') AS timezone
      FROM "Nurse-users"
      WHERE daily_boost_notify = true;
    `);

    if (!users.length) {
      console.log('No users with notifications enabled');
      jobSucceeded = true;
      return { sent: 0, users: 0 };
    }

    console.log(`Found ${users.length} users with daily boost enabled`);

    /** @type {Map<string, typeof users>} */
    const byLocalDate = new Map();
    for (const user of users) {
      const userDate = DateTime.now().setZone(user.timezone).toISODate();
      if (!byLocalDate.has(userDate)) byLocalDate.set(userDate, []);
      byLocalDate.get(userDate).push(user);
    }

    let sentCount = 0;

    for (const [userDate, userList] of byLocalDate) {
      const payload = await getPayloadForScheduledDate(userDate, DEFAULT_PROFILE_IMAGE);
      if (!payload?.title || !payload?.message) {
        console.warn(
          `No daily dose payload for ${userDate}; skipping ${userList.length} user(s). Check ${userDate} format and logs above.`,
        );
        continue;
      }
      const { title, message, profileImage } = payload;

      const pushExternalIds = [];

      for (const user of userList) {
        try {
          const userTime = DateTime.now().setZone(user.timezone);
          const cacheKey = `${user._id}:${userDate}`;
          if (sentToday.has(cacheKey)) continue;

          const existing = await dynamoDB.query({
            TableName: Notify,
            IndexName: 'UserId-sentDate-index',
            KeyConditionExpression: 'UserId = :uid AND sentDate = :date',
            ExpressionAttributeValues: {
              ':uid': String(user._id),
              ':date': userDate,
            },
            Limit: 1,
          }).promise();

          if (existing.Items?.length) {
            sentToday.add(cacheKey);
            continue;
          }

          const notifyId = `dailyDose#${user._id}#${userDate}`;
          const notifyTimestamp = String(userTime.startOf('day').toMillis());

          await dynamoDB.put({
            TableName: Notify,
            Item: {
              _id: notifyId,
              UserId: String(user._id),
              title,
              message,
              profileImage,
              read: 'false',
              type: 'dailyDose',
              timestamp: notifyTimestamp,
              sentDate: userDate,
            },
            ConditionExpression: 'attribute_not_exists(#id) AND attribute_not_exists(#ts)',
            ExpressionAttributeNames: {
              '#id': '_id',
              '#ts': 'timestamp',
            },
          }).promise();

          sentToday.add(cacheKey);
          sentCount++;
          pushExternalIds.push(String(user._id));
        } catch (e) {
          if (e && e.code === 'ConditionalCheckFailedException') continue;
          console.error(`❌ Daily dose failed for ${user._id}:`, e.message);
        }
      }

      if (pushExternalIds.length) {
        const uniqueIds = [...new Set(pushExternalIds.map(String))];
        const pushOk = await sendDailyBoostPushBatch(
          message,
          uniqueIds,
          title,
          'Notifications',
          userDate.replace(/-/g, ''),
        );
        if (pushOk) {
          console.log(`✅ Batch push for ${userDate}: ${uniqueIds.length} users`);
        } else {
          console.warn(
            `⚠️ OneSignal push failed for ${userDate} (${uniqueIds.length} users). ` +
              'In-app Dynamo rows were still written. Fix credentials: ONESIGNAL_APP_ID + REST_API_KEY ' +
              '(app REST API Key from OneSignal → Keys & IDs), and ORGANISE_ID if your SDK/org setup requires it. HTTP 403 usually means wrong or revoked key / wrong app.',
          );
        }
      }
    }

    console.log(`Daily boost job finished. In-app rows created: ${sentCount} (unique user-days).`);
    jobSucceeded = true;
    return { sent: sentCount, users: users.length };
  } catch (err) {
    console.error('⚠️ Daily boost notification job failed:', err);
    throw err;
  } finally {
    if (!jobSucceeded) {
      await releaseDailyBoostDayLock(utcDateStr);
      console.log(`[dailyBoost] Released day lock for ${utcDateStr} after failure (retry allowed).`);
    }
  }
}

// Run standalone when executed directly (e.g. node scripts/notificationScheduler.js)
if (require.main === module) {
  runDailyBoostNotificationJob()
    .then(() => {
      try { dynamoDB.service.destroy(); } catch (e) {}
      try { pool.end(); } catch (e) {}
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { runDailyBoostNotificationJob };






// // scripts/notificationScheduler.js
// require('dotenv').config();
// const AWS = require("aws-sdk");
// const pool = require('../RdsDb'); // your PG pool or DB connection
// const Notify = "Nurse-notifications";
// const config = require("../config");
// const OneSignal = require('@onesignal/node-onesignal');
// const { DateTime } = require("luxon");
// AWS.config.update({
//   region: config.AWS_REGION,
//   accessKeyId: config.AWS_ACCESS_KEY_ID,
//   secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
// });
// const dynamoDB = new AWS.DynamoDB.DocumentClient();

// /**
//  * @param {{ collapseId?: string }} [opts] - Stable collapse_id prevents duplicate visible pushes (e.g. daily boost).
//  */
// const sendnotificationforplacebid = async (mess, uniqId, heading, endpoint, opts = {}) => {
//   const ONESIGNAL_APP_ID = process.env.ONESIGNAL_APP_ID;

//   const configuration = OneSignal.createConfiguration({
//     organizationApiKey: process.env.ORGANISE_ID,
//     restApiKey: process.env.REST_API_KEY,
//   });

//   const client = new OneSignal.DefaultApi(configuration);

//   const notification = new OneSignal.Notification();

//   // Required fields
//   notification.app_id = ONESIGNAL_APP_ID;
//   notification.include_aliases = { external_id: [String(uniqId)] }; // map device by external user ID
//   notification.contents = { en: mess };
//   notification.headings = { en: heading };

//   // Sound settings
//   notification.android_sound = "default"; // test first with default
//   notification.ios_sound = "default"; // test first, then switch to custom_sound.mp3 if exists in Xcode
//   notification.app_url = `nursevarsity://${endpoint}`

//   notification.collapse_id = opts.collapseId || `studyplan_${uniqId}_${Date.now()}`;
//   // Optional: set target channel
//   notification.target_channel = "push";

//   // Send notification
//   try {
//     const { id } = await client.createNotification(notification);

//     // Fetch notification details (optional)
//     const response = await client.getNotification(ONESIGNAL_APP_ID, id);
//     return response;
//   } catch (error) {
//     console.error("OneSignal error:", {
//       message: error?.message,
//       code: error?.code,
//     });
//     return null; // NEVER throw
//   }
// };

// const MONTH_IMAGES = [
//   "https://nurseversityapp.s3.us-east-2.amazonaws.com/images/Writting+Sugar+NS.png",
//   'https://nurseversityapp.s3.us-east-2.amazonaws.com/images/Dark+Female+Studying.png',
//   'https://nurseversityapp.s3.us-east-2.amazonaws.com/images/Dark+male+studying+.png',
//   'https://nurseversityapp.s3.us-east-2.amazonaws.com/images/White+Male+Studying+.png',
//   'https://nurseversityapp.s3.us-east-2.amazonaws.com/images/Praying+Group+(1)(1).png',
//   'https://nurseversityapp.s3.us-east-2.amazonaws.com/images/Study+Group+Discission+(1).png',
//   'https://nurseversityapp.s3.us-east-2.amazonaws.com/images/Nurse+Sugar+Cover+NS-RN+1.png',
//   'https://nurseversityapp.s3.us-east-2.amazonaws.com/images/Screenshot+2025-12-29+at+6.28.08%E2%80%AFPM.png',
//   'https://nurseversityapp.s3.us-east-2.amazonaws.com/images/Frame+17.png',
//   'https://nurseversityapp.s3.us-east-2.amazonaws.com/images/light.png',
//   'https://nurseversityapp.s3.us-east-2.amazonaws.com/images/Frame+19.png',
//   'https://nurseversityapp.s3.us-east-2.amazonaws.com/images/Praying+Group+(1)(1).png',
//   'https://nurseversityapp.s3.us-east-2.amazonaws.com/images/Dark+Female+Studying.png',
  

// ];
// const sentToday = new Set();

// /**
//  * Run the daily boost notification job. Safe to call from in-app cron or standalone.
//  * When run standalone (node scripts/notificationScheduler.js), closes pool and exits.
//  * When required and called from app, does not close pool.
//  */
// async function runDailyBoostNotificationJob() {
//   console.log('🚀 Running daily boost notification job...');

//   try {
//     // Fetch all users with daily_boost_notify = true
//     const { rows: users } = await pool.query(`
//       SELECT _id, first_name, timezone
//       FROM "Nurse-users"
//       WHERE daily_boost_notify = true
//       AND timezone IS NOT NULL;
//     `);

//     if (!users.length) {
//       console.log('No users with notifications enabled');
//       return { sent: 0, users: 0 };
//     }

//     console.log(`Found ${users.length} users with notifications enabled`);

//     let sentCount = 0;
//     for (const user of users) {
//       try {
//         const userTime = DateTime.now().setZone(user.timezone);
//         const userDate = DateTime.now().setZone(user.timezone).toISODate(); // YYYY-MM-DD

//         const cacheKey = `${user._id}:${userDate}`;
//         if (sentToday.has(cacheKey)) {
//           console.log(`Already sent to ${user._id} today (cache)`);
//           continue;
//         }

//         const existing = await dynamoDB.query({
//           TableName: Notify,
//           IndexName: "UserId-sentDate-index",
//           KeyConditionExpression: "UserId = :uid AND sentDate = :date",
//           ExpressionAttributeValues: {
//             ":uid": String(user._id),
//             ":date": userDate
//           },
//           Limit: 1
//         }).promise();

//         if (existing.Items?.length) {
//           sentToday.add(cacheKey);
//           console.log(`Already sent to ${user._id} today (DB)`);
//           continue;
//         }

//         const monthIndex = userTime.month - 1;
//         const profileImage = MONTH_IMAGES[monthIndex];
//         const dayIndex = ((userTime.ordinal - 1) % 30) + 1;
//         const { title, message } = getDailyDose(dayIndex);
//         // Deterministic composite key: base table is (_id, timestamp). Both must match for Put;
//         // condition must reference BOTH keys or two pods can insert same _id with different timestamps.
//         const notifyId = `dailyDose#${user._id}#${userDate}`;
//         const notifyTimestamp = String(userTime.startOf('day').toMillis());

//         await dynamoDB.put({
//           TableName: Notify,
//           Item: {
//             _id: notifyId,
//             UserId: String(user._id),
//             title,
//             message,
//             profileImage,
//             read: "false",
//             type: "dailyDose",
//             timestamp: notifyTimestamp,
//             sentDate: userDate
//           },
//           ConditionExpression:
//             "attribute_not_exists(#id) AND attribute_not_exists(#ts)",
//           ExpressionAttributeNames: {
//             "#id": "_id",
//             "#ts": "timestamp",
//           },
//         }).promise();

//         try {
//           await sendnotificationforplacebid(
//             message,
//             String(user._id),
//             title,
//             'Notifications',
//             { collapseId: `dailyDose_${String(user._id)}_${userDate}` }
//           );
//           console.log(`✅ Push notification sent to ${user._id}`);
//         } catch (pushError) {
//           console.error(`⚠️ Failed to send push notification to ${user._id}:`, pushError.message);
//         }

//         sentToday.add(cacheKey);
//         sentCount++;
//         console.log(`✅ Daily dose notification (in-app + push) sent to ${user._id} at ${userTime.toFormat('hh:mm a')}`);
//       } catch (e) {
//         if (e && e.code === 'ConditionalCheckFailedException') {
//           console.log(`Already sent today (conditional lock) for ${user._id}`);
//           continue;
//         }
//         console.error(`❌ Failed for ${user._id}:`, e.message);
//       }
//     }

//     console.log(`Daily boost job finished. Sent to ${sentCount}/${users.length} users.`);
//     return { sent: sentCount, users: users.length };
//   } catch (err) {
//     console.error("⚠️ Daily boost notification job failed:", err);
//     throw err;
//   }
// }

// // Run standalone when executed directly (e.g. node scripts/notificationScheduler.js)
// if (require.main === module) {
//   runDailyBoostNotificationJob()
//     .then(() => {
//       try { dynamoDB.service.destroy(); } catch (e) {}
//       try { pool.end(); } catch (e) {}
//       process.exit(0);
//     })
//     .catch((err) => {
//       console.error(err);
//       process.exit(1);
//     });
// }

// module.exports = { runDailyBoostNotificationJob };

// function getDailyDose(day) {
//   const doses = {
//     1: {
//       title: "Focus & Recall",
//       message:
//         "Affirmation: I am absorbing and retaining everything I study.\n\n" +
//         "Prayer: God, help me recall what I've learned when I need it most.\n\n" +
//         "Quote: “Every question you practice brings you closer to passing NCLEX.”",
//     },
//     2: {
//       title: "Pharmacology Progress",
//       message:
//         "Affirmation: I am mastering pharmacology one drug at a time.\n\n" +
//         "Prayer: Lord, give me clarity as I study medications and their effects.\n\n" +
//         "Quote: “You didn't come this far to only come this far.”",
//     },
//     3: {
//       title: "Understanding Concepts",
//       message:
//         "Affirmation: I understand complex concepts with ease.\n\n" +
//         "Prayer: God, help me break down difficult material into manageable pieces.\n\n" +
//         "Quote: “Practice questions today = confidence on test day.”",
//     },
//     4: {
//       title: "Exam Confidence",
//       message:
//         "Affirmation: I am prepared for my exams.\n\n" +
//         "Prayer: Lord, calm my test anxiety and sharpen my focus.\n\n" +
//         "Quote: “You know more than you think you do. Trust your preparation.”",
//     },
//     5: {
//       title: "Discipline",
//       message:
//         "Affirmation: I am disciplined in my study habits.\n\n" +
//         "Prayer: God, give me the motivation to study even when I'm tired.\n\n" +
//         "Quote: “Consistency beats cramming every single time.”",
//     },
//     6: {
//       title: "Retention",
//       message:
//         "Affirmation: I am retaining critical information.\n\n" +
//         "Prayer: Lord, help my mind hold onto what matters most.\n\n" +
//         "Quote: “Every practice question is building your nursing brain.”",
//     },
//     7: {
//       title: "Pathophysiology",
//       message:
//         "Affirmation: I am understanding pathophysiology deeply.\n\n" +
//         "Prayer: God, help me connect the dots between disease processes.\n\n" +
//         "Quote: “You're not just memorizing. You're becoming a nurse.”",
//     },
//     8: {
//       title: "Test-Taking Confidence",
//       message:
//         "Affirmation: I am confident in my test-taking abilities.\n\n" +
//         "Prayer: Lord, guide me to choose the right answers.\n\n" +
//         "Quote: “Select all that apply? You got this!”",
//         profileImage:''
//     },
//     9: {
//       title: "Learning from Mistakes",
//       message:
//         "Affirmation: I am learning from every mistake I make.\n\n" +
//         "Prayer: God, help me see errors as opportunities to grow.\n\n" +
//         "Quote: “Wrong answers teach you more than right ones.”",
//         profileImage:''
//     },
//     10: {
//       title: "Balance",
//       message:
//         "Affirmation: I am balancing school, life, and self-care.\n\n" +
//         "Prayer: Lord, help me prioritize what matters most each day.\n\n" +
//         "Quote: “Taking breaks isn't lazy. It's strategic.”",
//         profileImage:''
//     },
//     11: {
//       title: "Clinical Judgment",
//       message:
//         "Affirmation: I am understanding nursing priorities and interventions.\n\n" +
//         "Prayer: God, sharpen my clinical judgment skills.\n\n" +
//         "Quote: “ABCs, Maslow, and Safety First — you've got the framework!”",
//         profileImage:''
//     },
//     12: {
//       title: "Progress",
//       message:
//         "Affirmation: I am passing my classes one exam at a time.\n\n" +
//         "Prayer: Lord, remind me that progress isn't always linear.\n\n" +
//         "Quote: “A passing grade is still passing. Keep moving forward.”",
//     },
//     13: {
//       title: "Critical Thinking",
//       message:
//         "Affirmation: I am capable of critical thinking under pressure.\n\n" +
//         "Prayer: God, help me think clearly during exams.\n\n" +
//         "Quote: “NCLEX-style questions are training you to save lives.”",
//     },
//     14: {
//       title: "Lab Values",
//       message:
//         "Affirmation: I am understanding lab values and their significance.\n\n" +
//         "Prayer: Lord, help me connect labs to patient care.\n\n" +
//         "Quote: “Normal ranges today = safe patients tomorrow.”",
//     },
//     15: {
//       title: "Confidence",
//       message:
//         "Affirmation: I am growing more confident with each practice question.\n\n" +
//         "Prayer: God, replace my fear with courage and competence.\n\n" +
//         "Quote: “Repetition builds confidence. Keep practicing.”",
//     },
//     16: {
//       title: "Assessments",
//       message:
//         "Affirmation: I am mastering nursing assessments.\n\n" +
//         "Prayer: Lord, train my eyes to see what patients need.\n\n" +
//         "Quote: “Head-to-toe assessments will become second nature.”",
//     },
//     17: {
//       title: "Delegation",
//       message:
//         "Affirmation: I am understanding delegation and prioritization.\n\n" +
//         "Prayer: God, give me wisdom to make sound clinical decisions.\n\n" +
//         "Quote: “You're learning to think like a nurse.”",
//     },
//     18: {
//       title: "Med Classes",
//       message:
//         "Affirmation: I am remembering medication classifications.\n\n" +
//         "Prayer: Lord, help me organize this information in my mind.\n\n" +
//         "Quote: “Suffixes are your friends: -pril, -lol, -dipine.”",
//     },
//     19: {
//       title: "Time Management",
//       message:
//         "Affirmation: I am improving my time management skills.\n\n" +
//         "Prayer: God, help me use my study time wisely.\n\n" +
//         "Quote: “Quality over quantity. Focused study wins.”",
//     },
//     20: {
//       title: "Cardiac Care",
//       message:
//         "Affirmation: I am understanding cardiac rhythms and interventions.\n\n" +
//         "Prayer: Lord, help me interpret what I see on the monitor.\n\n" +
//         "Quote: “EKGs are puzzles, and you're getting better at solving them.”",
//     },
//     21: {
//       title: "Clinical Reasoning",
//       message:
//         "Affirmation: I am developing strong clinical reasoning.\n\n" +
//         "Prayer: God, connect my knowledge to real-world application.\n\n" +
//         "Quote: “You're preparing to save lives.”",
//     },
//     22: {
//       title: "Fundamentals",
//       message:
//         "Affirmation: I am mastering nursing fundamentals.\n\n" +
//         "Prayer: Lord, help me build a solid foundation.\n\n" +
//         "Quote: “Basics are the building blocks of excellence.”",
//     },
//     23: {
//       title: "Electrolytes",
//       message:
//         "Affirmation: I am understanding electrolyte imbalances.\n\n" +
//         "Prayer: God, help me remember the signs and interventions.\n\n" +
//         "Quote: “You're learning the language of the body.”",
//     },
//     24: {
//       title: "Knowledge Growth",
//       message:
//         "Affirmation: I am confident in my knowledge base.\n\n" +
//         "Prayer: Lord, remind me of how far I've come.\n\n" +
//         "Quote: “Compare yourself to who you were yesterday.”",
//     },
//     25: {
//       title: "Specialty Care",
//       message:
//         "Affirmation: I am absorbing maternity and pediatric concepts.\n\n" +
//         "Prayer: God, help me understand unique patient needs.\n\n" +
//         "Quote: “You're learning to care for all ages.”",
//     },
//     26: {
//       title: "Mental Health",
//       message:
//         "Affirmation: I am understanding mental health nursing.\n\n" +
//         "Prayer: Lord, give me compassion and competence.\n\n" +
//         "Quote: “Therapeutic communication is a skill.”",
//     },
//     27: {
//       title: "Clinical Readiness",
//       message:
//         "Affirmation: I am prepared for clinical rotations.\n\n" +
//         "Prayer: God, calm my nerves and guide my hands.\n\n" +
//         "Quote: “Theory meets practice.”",
//     },
//     28: {
//       title: "Infection Control",
//       message:
//         "Affirmation: I am retaining infection control principles.\n\n" +
//         "Prayer: Lord, help me protect my patients.\n\n" +
//         "Quote: “Standard precautions save lives.”",
//     },
//     29: {
//       title: "Fluids & Balance",
//       message:
//         "Affirmation: I am understanding fluid and electrolyte balance.\n\n" +
//         "Prayer: God, help me grasp complex concepts.\n\n" +
//         "Quote: “You're piecing it all together.”",
//     },
//     30: {
//       title: "Becoming a Nurse",
//       message:
//         "Affirmation: I am one step closer to becoming a nurse.\n\n" +
//         "Prayer: Thank you God for sustaining me through this journey.\n\n" +
//         "Quote: “Every practice question is building the nurse you're meant to be.”",
//     },
//   };

//   return doses[day];
// }



