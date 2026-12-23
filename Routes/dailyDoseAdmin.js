/**
 * Admin Daily Dose API — JWT admin + DynamoDB Nurse-DailyDoses
 *
 * Mount: app.use("/dailyDose", dailyDoseAdmin)
 */

const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const jwt = require('jsonwebtoken');
const AWS = require('aws-sdk');
const config = require('../config');
const {
  TABLE,
  dynamodb,
  parseScheduledDate,
  getDoseByScheduledDate,
} = require('../services/dailyDoseService');

const SECRET = process.env.SECRET_KEY;
const BUCKET = process.env.BUCKET_NAME;

AWS.config.update({
  region: config.AWS_REGION,
  accessKeyId: config.AWS_ACCESS_KEY_ID,
  secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
});

const s3 = new AWS.S3();

/**
 * If `urlStr` is our virtual-hosted S3 URL for this bucket under `daily-dose/`, return the object key; else null.
 */
function getDailyDoseImageKeyIfOwned(urlStr) {
  if (!urlStr || typeof urlStr !== 'string' || !BUCKET) return null;
  try {
    const u = new URL(urlStr);
    const hostOk =
      u.hostname === `${BUCKET}.s3.${config.AWS_REGION}.amazonaws.com` ||
      (u.hostname.startsWith(`${BUCKET}.s3.`) && u.hostname.endsWith('amazonaws.com'));
    if (!hostOk) return null;
    const key = decodeURIComponent(u.pathname.replace(/^\//, ''));
    if (!key.startsWith('daily-dose/')) return null;
    return key;
  } catch {
    return null;
  }
}

async function deleteOwnedDailyDoseImage(urlStr) {
  const key = getDailyDoseImageKeyIfOwned(urlStr);
  if (!key) return;
  try {
    await s3.deleteObject({ Bucket: BUCKET, Key: key }).promise();
  } catch (err) {
    console.error('Daily dose S3 delete failed', key, err.message);
  }
}

async function adminAuth(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ message: 'Unauthorized' });
  }
  const token = auth.split(' ')[1];
  let payload;
  try {
    payload = jwt.verify(token, SECRET);
  } catch {
    return res.status(401).json({ message: 'Token expired or invalid' });
  }
  if (!payload.adminId) {
    return res.status(403).json({ message: 'Admin access required' });
  }
  try {
    const result = await dynamodb
      .get({ TableName: 'Nurse-Admins', Key: { adminId: payload.adminId } })
      .promise();
    if (!result.Item) return res.status(401).json({ message: 'Admin not found' });
    req.admin = result.Item;
    next();
  } catch (err) {
    console.error('Admin auth error (dailyDose):', err);
    return res.status(500).json({ message: 'Auth error' });
  }
}

function itemToClient(item) {
  if (!item) return null;
  const y = parseInt(item.monthKey.split('-')[0], 10);
  const m = parseInt(item.monthKey.split('-')[1], 10) - 1;
  const d = parseInt(item.day, 10);
  return {
    id: `${item.monthKey}#${item.day}`,
    date: item.scheduledDate,
    day: d,
    month: m,
    year: y,
    title: item.title,
    description: item.message,
    imageUrl: item.imageUrl || undefined,
    repeatMonthly: false,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

/**
 * POST /dailyDose/admin/image  (multipart field `image`)
 * Stores image in S3 under daily-dose/{uuid}.{ext}; returns public https URL for Dynamo `imageUrl`.
 */
router.post('/admin/image', adminAuth, async (req, res) => {
  try {
    if (!BUCKET) {
      return res.status(500).json({ success: false, error: 'BUCKET_NAME is not configured' });
    }
    if (!req.files || !req.files.image) {
      return res.status(400).json({ error: 'No file provided. Send as field "image".' });
    }
    const file = req.files.image;
    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    if (!allowedTypes.includes(file.mimetype)) {
      return res.status(400).json({ error: 'Only JPEG, PNG, WebP or GIF images are allowed.' });
    }
    if (file.size > 5 * 1024 * 1024) {
      return res.status(400).json({ error: 'Image must be smaller than 5 MB.' });
    }
    const ext = (file.name && file.name.split('.').pop()) || 'jpg';
    const safeExt = String(ext).toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
    const key = `daily-dose/${crypto.randomUUID()}.${safeExt}`;
    await s3
      .putObject({
        Bucket: BUCKET,
        Key: key,
        Body: file.data,
        ContentType: file.mimetype,
      })
      .promise();
    const imageUrl = `https://${BUCKET}.s3.${config.AWS_REGION}.amazonaws.com/${key}`;
    res.json({ success: true, imageUrl });
  } catch (err) {
    console.error('Daily dose image upload', err);
    res.status(500).json({ success: false, error: err.message || 'Upload failed' });
  }
});

/** GET /dailyDose/admin/month?year=2026&month=3 (month 1-12) */
router.get('/admin/month', adminAuth, async (req, res) => {
  try {
    const year = parseInt(req.query.year, 10);
    const month = parseInt(req.query.month, 10);
    if (!year || month < 1 || month > 12) {
      return res.status(400).json({ error: 'year and month (1-12) required' });
    }
    const monthKey = `${year}-${String(month).padStart(2, '0')}`;
    const r = await dynamodb
      .query({
        TableName: TABLE,
        KeyConditionExpression: 'monthKey = :mk',
        ExpressionAttributeValues: { ':mk': monthKey },
      })
      .promise();
    const doses = (r.Items || [])
      .map(itemToClient)
      .filter(Boolean)
      .sort((a, b) => a.day - b.day);
    res.json({ success: true, doses, monthKey });
  } catch (err) {
    console.error('List daily doses', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/** GET /dailyDose/admin/day/:scheduledDate (YYYY-MM-DD) */
router.get('/admin/day/:scheduledDate', adminAuth, async (req, res) => {
  try {
    const parsed = parseScheduledDate(req.params.scheduledDate);
    if (!parsed) return res.status(400).json({ error: 'Invalid date; use YYYY-MM-DD' });
    const item = await getDoseByScheduledDate(parsed.scheduledDate);
    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true, dose: itemToClient(item) });
  } catch (err) {
    console.error('Get daily dose', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/** PUT /dailyDose/admin/day/:scheduledDate — upsert */
router.put('/admin/day/:scheduledDate', adminAuth, async (req, res) => {
  try {
    const parsed = parseScheduledDate(req.params.scheduledDate);
    if (!parsed) return res.status(400).json({ error: 'Invalid date; use YYYY-MM-DD' });
    const { title, description, message, imageUrl } = req.body;
    const bodyText = message != null ? String(message) : description != null ? String(description) : '';
    const titleText = title != null ? String(title).trim() : '';
    if (!titleText || !bodyText.trim()) {
      return res.status(400).json({ error: 'title and description (or message) required' });
    }
    const now = new Date().toISOString();
    const existing = await getDoseByScheduledDate(parsed.scheduledDate);
    let resolvedImage;
    if (imageUrl !== undefined) {
      resolvedImage = String(imageUrl).trim() || undefined;
    } else {
      resolvedImage = existing?.imageUrl;
    }
    const item = {
      monthKey: parsed.monthKey,
      day: parsed.day,
      scheduledDate: parsed.scheduledDate,
      title: titleText,
      message: bodyText.trim(),
      ...(resolvedImage ? { imageUrl: resolvedImage } : {}),
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    await dynamodb.put({ TableName: TABLE, Item: item }).promise();

    const prevUrl = existing?.imageUrl;
    if (prevUrl && prevUrl !== resolvedImage) {
      await deleteOwnedDailyDoseImage(prevUrl);
    }

    res.json({ success: true, dose: itemToClient(item) });
  } catch (err) {
    console.error('Upsert daily dose', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/** DELETE /dailyDose/admin/day/:scheduledDate */
router.delete('/admin/day/:scheduledDate', adminAuth, async (req, res) => {
  try {
    const parsed = parseScheduledDate(req.params.scheduledDate);
    if (!parsed) return res.status(400).json({ error: 'Invalid date' });
    const existing = await getDoseByScheduledDate(parsed.scheduledDate);
    await dynamodb
      .delete({
        TableName: TABLE,
        Key: { monthKey: parsed.monthKey, day: parsed.day },
      })
      .promise();
    const keepS3 =
      req.query.keepS3Image === '1' ||
      req.query.keepS3Image === 'true';
    if (existing?.imageUrl && !keepS3) {
      await deleteOwnedDailyDoseImage(existing.imageUrl);
    }
    res.json({ success: true });
  } catch (err) {
    console.error('Delete daily dose', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
