/**
 * Ensures scheduled crons run in only one Node process when using PM2 cluster
 * (`pm2 start server.js -i N`). PM2 sets NODE_APP_INSTANCE to "0", "1", …
 *
 * - Instance "0" (or the only fork): runs crons.
 * - Other instances: serve HTTP only.
 *
 * Standalone `node server.js`: NODE_APP_INSTANCE is unset → crons run (single process).
 *
 * Kubernetes / EKS: NODE_APP_INSTANCE is usually **not** set, so **every pod** loads
 * `app.js` and registers the same node-cron schedules. Study plan + daily boost use
 * DynamoDB locks/dedupe so only one pod should send, but you should still avoid a
 * second trigger (e.g. an old CronJob). See k8s/README-secrets.md.
 *
 * Optional: DISABLE_CRON=1 to turn off all in-process crons (use external scheduler).
 */
function shouldRunScheduledCronJobs() {
  const d = process.env.DISABLE_CRON;
  if (d === '1' || d === 'true' || d === 'yes') {
    return false;
  }
  const inst = process.env.NODE_APP_INSTANCE;
  if (inst === undefined || inst === null || String(inst).trim() === '') {
    return true;
  }
  return String(inst) === '0';
}

module.exports = { shouldRunScheduledCronJobs };
