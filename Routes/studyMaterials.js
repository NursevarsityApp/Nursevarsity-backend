const express = require('express');
const router = express.Router();
const AWS = require('aws-sdk');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const config = require('../config');

AWS.config.update({
  region: config.AWS_REGION,
  accessKeyId: config.AWS_ACCESS_KEY_ID,
  secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
});

const dynamodb = new AWS.DynamoDB.DocumentClient();
const s3       = new AWS.S3();
const { authMiddleware } = require('../jwtauth');

const CATEGORIES_TABLE  = 'Nurse-StudyCategories';
const TOPICS_TABLE      = 'Nurse-StudyTopics';
const BUCKET            = process.env.BUCKET_NAME;
const SECRET            = process.env.SECRET_KEY;

// DynamoDB item size limit: store content in S3 when >= 300 KB
const DYNAMO_CONTENT_LIMIT = 300_000;

/* ── Admin JWT middleware ─────────────────────────────────────────── */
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
    console.error('Admin auth error:', err);
    return res.status(500).json({ message: 'Auth error' });
  }
}

/* ── Large-content helpers (mirrors stories.js pattern) ─────────── */
async function storeContent(topicId, content) {
  const bytes = Buffer.byteLength(content || '', 'utf8');
  if (bytes < DYNAMO_CONTENT_LIMIT) {
    return { content: content || '', contentUrl: null };
  }
  const key = `study-materials/content/${topicId}.html`;
  await s3.putObject({
    Bucket: BUCKET,
    Key: key,
    Body: content,
    ContentType: 'text/html; charset=utf-8',
  }).promise();
  const contentUrl = `https://${BUCKET}.s3.${config.AWS_REGION}.amazonaws.com/${key}`;
  return { content: '', contentUrl };
}

async function resolveContent(topic) {
  if (topic.contentUrl && !topic.content) {
    try {
      const key = topic.contentUrl.split('.amazonaws.com/')[1];
      const obj = await s3.getObject({ Bucket: BUCKET, Key: key }).promise();
      return { ...topic, content: obj.Body.toString('utf8') };
    } catch (err) {
      console.error('S3 resolve error:', err);
    }
  }
  return topic;
}

/* ══════════════════════════════════════════
   CATEGORIES
══════════════════════════════════════════ */

/** Shared catalog fetch: categories + topic summaries only (no HTML body). */
async function fetchCategoriesWithTopicSummaries() {
  const [catsRes, topicsRes] = await Promise.all([
    dynamodb.scan({ TableName: CATEGORIES_TABLE }).promise(),
    dynamodb.scan({
      TableName: TOPICS_TABLE,
      ProjectionExpression: 'topicId, categoryId, #t, tags, createdAt, updatedAt',
      ExpressionAttributeNames: { '#t': 'title' },
    }).promise(),
  ]);

  const categories = (catsRes.Items || []).sort(
    (a, b) => new Date(a.createdAt) - new Date(b.createdAt),
  );
  const topics = topicsRes.Items || [];

  return categories.map((cat) => ({
    ...cat,
    topics: topics
      .filter((t) => t.categoryId === cat.categoryId)
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)),
  }));
}

/* GET /studyMaterials/categories — authenticated app users (Library → Study Materials) */
router.get('/categories', authMiddleware, async (req, res) => {
  try {
    const categories = await fetchCategoriesWithTopicSummaries();
    res.json({ success: true, categories });
  } catch (err) {
    console.error('User fetch categories error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* GET /studyMaterials/topics/:id — full topic + body (S3 resolved when needed) */
router.get('/topics/:id', authMiddleware, async (req, res) => {
  try {
    const result = await dynamodb
      .get({ TableName: TOPICS_TABLE, Key: { topicId: req.params.id } })
      .promise();
    if (!result.Item) {
      return res.status(404).json({ success: false, error: 'Topic not found' });
    }
    const topic = await resolveContent(result.Item);
    res.json({ success: true, topic });
  } catch (err) {
    console.error('User get topic error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* GET /studyMaterials/admin/categories
   Returns all categories, each with a list of topic summaries (no body content). */
router.get('/admin/categories', adminAuth, async (req, res) => {
  try {
    const result = await fetchCategoriesWithTopicSummaries();
    res.json({ success: true, categories: result });
  } catch (err) {
    console.error('Fetch categories error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* POST /studyMaterials/admin/categories – create category */
router.post('/admin/categories', adminAuth, async (req, res) => {
  try {
    const { name, icon } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'name is required' });

    const categoryId = uuidv4();
    const now = new Date().toISOString();
    const item = { categoryId, name: name.trim(), icon: icon || '📁', createdAt: now };

    await dynamodb.put({ TableName: CATEGORIES_TABLE, Item: item }).promise();
    res.json({ success: true, category: { ...item, topics: [] } });
  } catch (err) {
    console.error('Create category error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* PUT /studyMaterials/admin/categories/:id – rename / change icon */
router.put('/admin/categories/:id', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, icon } = req.body;

    const existing = await dynamodb.get({ TableName: CATEGORIES_TABLE, Key: { categoryId: id } }).promise();
    if (!existing.Item) return res.status(404).json({ error: 'Category not found' });

    const exprParts = [];
    const exprNames = {};
    const exprValues = {};
    if (name) { exprParts.push('#name = :name'); exprNames['#name'] = 'name'; exprValues[':name'] = name.trim(); }
    if (icon) { exprParts.push('#icon = :icon'); exprNames['#icon'] = 'icon'; exprValues[':icon'] = icon; }
    if (!exprParts.length) return res.status(400).json({ error: 'No fields to update' });

    const result = await dynamodb.update({
      TableName: CATEGORIES_TABLE,
      Key: { categoryId: id },
      UpdateExpression: `SET ${exprParts.join(', ')}`,
      ExpressionAttributeNames: exprNames,
      ExpressionAttributeValues: exprValues,
      ReturnValues: 'ALL_NEW',
    }).promise();

    res.json({ success: true, category: result.Attributes });
  } catch (err) {
    console.error('Update category error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* DELETE /studyMaterials/admin/categories/:id – deletes category + all topics */
router.delete('/admin/categories/:id', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;

    // Get all topics in this category
    const topicsRes = await dynamodb.scan({
      TableName: TOPICS_TABLE,
      FilterExpression: 'categoryId = :cid',
      ExpressionAttributeValues: { ':cid': id },
      ProjectionExpression: 'topicId, contentUrl',
    }).promise();

    // Delete S3 objects and DynamoDB topic records in parallel
    await Promise.all((topicsRes.Items || []).map(async (topic) => {
      if (topic.contentUrl) {
        try {
          const key = topic.contentUrl.split('.amazonaws.com/')[1];
          await s3.deleteObject({ Bucket: BUCKET, Key: key }).promise();
        } catch {}
      }
      await dynamodb.delete({ TableName: TOPICS_TABLE, Key: { topicId: topic.topicId } }).promise();
    }));

    await dynamodb.delete({ TableName: CATEGORIES_TABLE, Key: { categoryId: id } }).promise();
    res.json({ success: true });
  } catch (err) {
    console.error('Delete category error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ══════════════════════════════════════════
   TOPICS
══════════════════════════════════════════ */

/* GET /studyMaterials/admin/topics/:id – full topic with body content */
router.get('/admin/topics/:id', adminAuth, async (req, res) => {
  try {
    const result = await dynamodb.get({ TableName: TOPICS_TABLE, Key: { topicId: req.params.id } }).promise();
    if (!result.Item) return res.status(404).json({ error: 'Topic not found' });

    const topic = await resolveContent(result.Item);
    res.json({ success: true, topic });
  } catch (err) {
    console.error('Get topic error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* POST /studyMaterials/admin/topics – create topic */
router.post('/admin/topics', adminAuth, async (req, res) => {
  try {
    const { title, content, categoryId, tags } = req.body;
    if (!title?.trim())  return res.status(400).json({ error: 'title is required' });
    if (!categoryId)     return res.status(400).json({ error: 'categoryId is required' });

    const catRes = await dynamodb.get({ TableName: CATEGORIES_TABLE, Key: { categoryId } }).promise();
    if (!catRes.Item) return res.status(404).json({ error: 'Category not found' });

    const topicId = uuidv4();
    const now = new Date().toISOString();
    const { content: stored, contentUrl } = await storeContent(topicId, content || '');

    const item = {
      topicId,
      categoryId,
      title: title.trim(),
      content: stored,
      contentUrl: contentUrl || null,
      tags: Array.isArray(tags) ? tags.filter(Boolean) : [],
      createdAt: now,
      updatedAt: now,
    };

    await dynamodb.put({ TableName: TOPICS_TABLE, Item: item }).promise();
    res.json({ success: true, topic: item });
  } catch (err) {
    console.error('Create topic error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* PUT /studyMaterials/admin/topics/:id – update topic */
router.put('/admin/topics/:id', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { title, content, tags } = req.body;

    const existing = await dynamodb.get({ TableName: TOPICS_TABLE, Key: { topicId: id } }).promise();
    if (!existing.Item) return res.status(404).json({ error: 'Topic not found' });

    const now = new Date().toISOString();
    const exprParts  = ['#updatedAt = :updatedAt'];
    const exprNames  = { '#updatedAt': 'updatedAt' };
    const exprValues = { ':updatedAt': now };

    if (title !== undefined) {
      exprParts.push('#title = :title');
      exprNames['#title'] = 'title';
      exprValues[':title'] = title.trim();
    }

    if (content !== undefined) {
      const { content: stored, contentUrl } = await storeContent(id, content);
      exprParts.push('#content = :content', '#contentUrl = :contentUrl');
      exprNames['#content'] = 'content'; exprNames['#contentUrl'] = 'contentUrl';
      exprValues[':content'] = stored; exprValues[':contentUrl'] = contentUrl || null;
    }

    if (tags !== undefined) {
      exprParts.push('#tags = :tags');
      exprNames['#tags'] = 'tags';
      exprValues[':tags'] = Array.isArray(tags) ? tags.filter(Boolean) : [];
    }

    const result = await dynamodb.update({
      TableName: TOPICS_TABLE,
      Key: { topicId: id },
      UpdateExpression: `SET ${exprParts.join(', ')}`,
      ExpressionAttributeNames: exprNames,
      ExpressionAttributeValues: exprValues,
      ReturnValues: 'ALL_NEW',
    }).promise();

    res.json({ success: true, topic: result.Attributes });
  } catch (err) {
    console.error('Update topic error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* DELETE /studyMaterials/admin/topics/:id */
router.delete('/admin/topics/:id', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await dynamodb.get({ TableName: TOPICS_TABLE, Key: { topicId: id } }).promise();
    if (!existing.Item) return res.status(404).json({ error: 'Topic not found' });

    if (existing.Item.contentUrl) {
      try {
        const key = existing.Item.contentUrl.split('.amazonaws.com/')[1];
        await s3.deleteObject({ Bucket: BUCKET, Key: key }).promise();
      } catch {}
    }

    await dynamodb.delete({ TableName: TOPICS_TABLE, Key: { topicId: id } }).promise();
    res.json({ success: true });
  } catch (err) {
    console.error('Delete topic error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* POST /studyMaterials/admin/upload-image */
router.post('/admin/upload-image', adminAuth, async (req, res) => {
  try {
    if (!req.files?.image) return res.status(400).json({ error: 'No image provided' });
    const file = req.files.image;
    const ext  = (file.name.split('.').pop() || 'jpg').toLowerCase();
    const key  = `study-materials/images/${uuidv4()}.${ext}`;

    await s3.putObject({
      Bucket: BUCKET,
      Key: key,
      Body: file.data,
      ContentType: file.mimetype,
    }).promise();

    const url = `https://${BUCKET}.s3.${config.AWS_REGION}.amazonaws.com/${key}`;
    res.json({ success: true, url });
  } catch (err) {
    console.error('Upload image error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
