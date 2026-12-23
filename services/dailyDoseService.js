/**
 * Daily Dose schedule — DynamoDB table Nurse-DailyDoses
 *
 * PK: monthKey (S) — "YYYY-MM"
 * SK: day (S) — "01" … "31"
 * scheduledDate (S) — "YYYY-MM-DD"
 * title (S), message (S), imageUrl (S, optional), createdAt, updatedAt
 */

const AWS = require('aws-sdk');
const config = require('../config');

AWS.config.update({
  region: config.AWS_REGION,
  accessKeyId: config.AWS_ACCESS_KEY_ID,
  secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
});

const dynamodb = new AWS.DynamoDB.DocumentClient();
const TABLE = 'Nurse-DailyDoses';
const { getFallbackPayloadForScheduledDate } = require('./dailyDoseFallback');

function parseScheduledDate(isoDate) {
  if (!isoDate || typeof isoDate !== 'string') return null;
  const m = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = m[1];
  const mo = m[2];
  const d = m[3];
  return {
    monthKey: `${y}-${mo}`,
    day: d,
    scheduledDate: `${y}-${mo}-${d}`,
  };
}

async function getDoseByScheduledDate(isoDate) {
  const parsed = parseScheduledDate(isoDate);
  if (!parsed) return null;
  try {
    const r = await dynamodb
      .get({
        TableName: TABLE,
        Key: { monthKey: parsed.monthKey, day: parsed.day },
      })
      .promise();
    return r.Item || null;
  } catch (err) {
    if (err.code === 'ResourceNotFoundException') return null;
    console.error('dailyDoseService get', err);
    throw err;
  }
}

/**
 * @returns {{ title: string, message: string, profileImage?: string } | null}
 */
async function getPayloadForScheduledDate(isoDate, fallbackProfileImage) {
  const row = await getDoseByScheduledDate(isoDate);
  if (row && row.title && row.message) {
    return {
      title: String(row.title).trim(),
      message: String(row.message).trim(),
      profileImage: row.imageUrl ? String(row.imageUrl).trim() : fallbackProfileImage,
    };
  }
  const fb = getFallbackPayloadForScheduledDate(isoDate, fallbackProfileImage);
  if (fb) {
    console.warn(
      `[dailyDose] No Nurse-DailyDoses row for ${isoDate}; using rotating fallback (seed Dynamo for curated content).`,
    );
    return fb;
  }
  return null;
}

module.exports = {
  TABLE,
  dynamodb,
  parseScheduledDate,
  getDoseByScheduledDate,
  getPayloadForScheduledDate,
};
