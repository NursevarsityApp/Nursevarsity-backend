const express = require("express");
require("dotenv").config();
const app = express();
const cron = require("node-cron");
const bodyParser = require("body-parser");
const cors = require("cors");
const cookieParse = require("cookie-parser");
const fileUpload = require("express-fileupload");
const { DateTime } = require('luxon');
const { startNotificationCronJob } = require('./services/notificationService');
const { runDailyBoostNotificationJob } = require('./scripts/notificationScheduler');
const { shouldRunScheduledCronJobs } = require('./services/cronLeader');
app.use(bodyParser.json({ type: ['application/json'] }));
app.use(bodyParser.urlencoded({ extended: true }));
const corsOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
  : [
      'https://nursevarsity.com',
      'https://www.nursevarsity.com',
      'https://api.nursevarsity.com',
      'http://localhost:5173',
      'http://localhost:3000',
    ];

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || corsOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },
    credentials: true,
  }),
);
app.use(cookieParse());
app.use(express.json({ limit: "100mb" }));
app.use(express.urlencoded({ limit: "100mb", extended: true }));
app.use(fileUpload());

const signUp = require("./Routes/signUp");
const bookmarks = require("./Routes/userBookmarks");
const rating = require("./Routes/ratings");
const examQuestions = require("./Routes/examQuestions");
const notifications = require("./Routes/notifications");
const studyPlanRoute = require("./Routes/studyPlan");
const groupMessages = require("./Routes/groupChat");
const lounge = require("./Routes/lounge");
const admins = require("./Routes/admins");
const stories = require("./Routes/stories");
const usersAdmin = require("./Routes/users");
const { router: subscriptionHistory } = require("./Routes/subscriptionHistory");
const studyMaterials = require("./Routes/studyMaterials");
const questionBankAdmin = require("./Routes/questionBankAdmin");
const dailyDoseAdmin = require("./Routes/dailyDoseAdmin");

app.use("/signUp", signUp);
app.use("/bookmarks", bookmarks);
app.use("/ratings", rating);
app.use("/examQuestions",examQuestions);
app.use("/notifications",notifications);
app.use("/studyPlan",studyPlanRoute);
app.use("/groupChat",groupMessages);
app.use("/lounge",lounge);
app.use("/admins", admins);
app.use("/stories", stories);
app.use("/users", usersAdmin);
app.use("/subscriptionHistory", subscriptionHistory);
app.use("/studyMaterials", studyMaterials);
app.use("/questionBank", questionBankAdmin);
app.use("/dailyDose", dailyDoseAdmin);
const { getStripeKeyHint } = require("./stripeClient");
app.get("/health", (req, res) => {
  res.status(200).json({
    message: "Nursevarsity API running",
    stripe: getStripeKeyHint(),
  });
});


// Register crons once per process (guards against accidental double-require of app).
const g = globalThis;
if (!g.__nurseversityCronRegistered) {
  g.__nurseversityCronRegistered = true;

  if (shouldRunScheduledCronJobs()) {
    // Study plan reminders: every 5 minutes
    cron.schedule(
      '*/5 * * * *',
      async () => {
        console.log(`[${DateTime.now().toISO()}] Checking study plan notifications...`);
        await startNotificationCronJob();
      },
      { timezone: 'UTC', noOverlap: true },
    );

    // Daily boost (daily dose): once per day at 6:00 AM UTC (Dynamo day-lock prevents duplicate fleet-wide)
    cron.schedule(
      '0 6 * * *',
      async () => {
        console.log(`[${DateTime.now().toISO()}] Running daily boost notification job...`);
        try {
          await runDailyBoostNotificationJob();
        } catch (err) {
          console.error('Daily boost job error:', err);
        }
      },
      { timezone: 'UTC', noOverlap: true },
    );
  } else {
    console.log(
      `[cron] In-process schedules skipped (NODE_APP_INSTANCE=${process.env.NODE_APP_INSTANCE ?? 'unset'}). ` +
        'Only cluster instance 0 runs crons; set DISABLE_CRON=1 on all instances to use an external scheduler.',
    );
  }
}
module.exports = app;
