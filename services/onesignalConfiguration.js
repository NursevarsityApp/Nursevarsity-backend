/**
 * OneSignal Node SDK auth. App-level APIs (e.g. createNotification) need the app REST API Key.
 * Passing a wrong Organization API Key here often yields HTTP 403 — omit ORGANISE_ID if unsure.
 * @see https://github.com/OneSignal/onesignal-node-api/issues/125
 */
const OneSignal = require('@onesignal/node-onesignal');

function createOneSignalConfiguration() {
  const opts = {
    restApiKey: process.env.REST_API_KEY,
  };
  const org = process.env.ORGANISE_ID;
  if (org !== undefined && org !== null && String(org).trim() !== '') {
    opts.organizationApiKey = org;
  }
  return OneSignal.createConfiguration(opts);
}

module.exports = { createOneSignalConfiguration };
