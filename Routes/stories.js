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
const s3 = new AWS.S3();
const { authMiddleware } = require('../jwtauth');
const {
  buildExcerpt,
  sortStoriesNewestFirst,
  scanAll,
  createStoriesCache,
} = require('../services/storiesHelpers');
const TABLE = 'Nurse-Stories';
const BUCKET = process.env.BUCKET_NAME;
const SECRET = process.env.SECRET_KEY;

// DynamoDB item limit is 400 KB; keep below 300 KB for safety
const DYNAMO_CONTENT_LIMIT = 300_000;

/* ─────────────────────────────────────────
   Admin JWT middleware
───────────────────────────────────────── */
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

/* ─────────────────────────────────────────
   Helpers for large-content handling
   
   Strategy:
   • Content < 300 KB → stored directly in DynamoDB `content` field
   • Content ≥ 300 KB → stored as an S3 text file; DynamoDB stores the
     S3 URL in `contentUrl` and `content` is left empty.
   This lets stories be any length without hitting DynamoDB limits.
───────────────────────────────────────── */
async function storeContent(storyId, content) {
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes < DYNAMO_CONTENT_LIMIT) {
    return { content, contentUrl: null };
  }
  // Upload to S3
  const key = `stories/content/${storyId}.txt`;
  await s3
    .putObject({
      Bucket: BUCKET,
      Key: key,
      Body: content,
      ContentType: 'text/plain; charset=utf-8',
    })
    .promise();
  const contentUrl = `https://${BUCKET}.s3.${config.AWS_REGION}.amazonaws.com/${key}`;
  return { content: '', contentUrl };
}

async function resolveContent(item) {
  if (item.contentUrl && !item.content) {
    try {
      const obj = await s3
        .getObject({ Bucket: BUCKET, Key: `stories/content/${item.storyId}.txt` })
        .promise();
      item.content = obj.Body.toString('utf8');
    } catch (err) {
      console.error('Failed to load content from S3:', err);
      item.content = '';
    }
  }
  return item;
}

const STORY_LIST_PROJECTION =
  'storyId, createdAt, updatedAt, #t, excerpt, coverImage, authorId, authorName, authorAvatar, featured, published, #v, likes, contentUrl';

const STORY_LIST_EXPR_NAMES = { '#t': 'title', '#v': 'views' };
const publishedStoriesCache = createStoriesCache(60_000);

function invalidatePublishedStoriesCache() {
  publishedStoriesCache.clear();
}

/** Published stories only, summaries (no body), newest first — Career Hub / app users */
async function listPublishedStorySummaries() {
  const cached = publishedStoriesCache.get();
  if (cached) return cached;

  const items = await scanAll(dynamodb, {
    TableName: TABLE,
    FilterExpression: 'published = :pub',
    ExpressionAttributeValues: { ':pub': true },
    ProjectionExpression: STORY_LIST_PROJECTION,
    ExpressionAttributeNames: STORY_LIST_EXPR_NAMES,
  });
  const stories = sortStoriesNewestFirst(items);
  publishedStoriesCache.set(stories);
  return stories;
}

async function listAllStorySummaries() {
  const items = await scanAll(dynamodb, {
    TableName: TABLE,
    ProjectionExpression: STORY_LIST_PROJECTION,
    ExpressionAttributeNames: STORY_LIST_EXPR_NAMES,
  });
  return sortStoriesNewestFirst(items);
}

/* ─────────────────────────────────────────
   GET /stories/admin  –  list all stories
   (content bodies are NOT included in list; only excerpt)
───────────────────────────────────────── */
router.get('/admin', adminAuth, async (req, res) => {
  try {
    const stories = await listAllStorySummaries();
    res.json({ success: true, stories });
  } catch (err) {
    console.error('List stories error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ─────────────────────────────────────────
   GET /stories/admin/:id  –  get single story (with full content)
───────────────────────────────────────── */
router.get('/admin/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const result = await dynamodb
      .query({
        TableName: TABLE,
        KeyConditionExpression: 'storyId = :id',
        ExpressionAttributeValues: { ':id': id },
      })
      .promise();
    if (!result.Items || result.Items.length === 0) {
      return res.status(404).json({ error: 'Story not found' });
    }
    const story = await resolveContent(result.Items[0]);
    res.json({ success: true, story });
  } catch (err) {
    console.error('Get story error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ─────────────────────────────────────────
   POST /stories/admin/upload-image
───────────────────────────────────────── */
router.post('/admin/upload-image', adminAuth, async (req, res) => {
  if (!req.files || !req.files.image) {
    return res.status(400).json({ error: 'Image file is required' });
  }
  const file = req.files.image;
  const ext = (file.name.split('.').pop() || 'jpg').toLowerCase();
  const key = `stories/images/${uuidv4()}.${ext}`;
  try {
    const uploadResult = await s3
      .upload({
        Bucket: BUCKET,
        Key: key,
        Body: file.data,
        ContentType: file.mimetype,
      })
      .promise();
    res.json({ success: true, url: uploadResult.Location });
  } catch (err) {
    console.error('Upload image error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ─────────────────────────────────────────
   POST /stories/admin  –  create story
───────────────────────────────────────── */
router.post('/admin', adminAuth, async (req, res) => {
  const { title, content, coverImage, featured = false } = req.body;
  if (!title || !title.trim() || !content || !content.trim()) {
    return res.status(400).json({ error: 'Title and content are required' });
  }
  const now = new Date().toISOString();
  const storyId = uuidv4();

  // Handle large content
  const { content: storedContent, contentUrl } = await storeContent(storyId, content.trim());

  const story = {
    storyId,
    createdAt: now,
    updatedAt: now,
    title: title.trim(),
    content: storedContent,
    contentUrl,
    excerpt: buildExcerpt(content),
    coverImage: coverImage || null,
    authorId: req.admin.adminId,
    authorName: req.admin.name || 'Admin',
    authorAvatar: req.admin.avatar || null,
    featured: !!featured,
    published: true,
    views: 0,
    likes: 0,
  };

  try {
    await dynamodb.put({ TableName: TABLE, Item: story }).promise();
    invalidatePublishedStoriesCache();
    // Return the full content to the caller
    res.json({ success: true, story: { ...story, content: content.trim() } });
  } catch (err) {
    console.error('Create story error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ─────────────────────────────────────────
   PUT /stories/admin/:id  –  update story
───────────────────────────────────────── */
router.put('/admin/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  const { title, content, coverImage, featured, createdAt } = req.body;
  if (!createdAt) return res.status(400).json({ error: 'createdAt is required' });

  const setExprParts = ['updatedAt = :updatedAt'];
  const exprValues = { ':updatedAt': new Date().toISOString() };
  const exprNames = {};

  if (title !== undefined) {
    setExprParts.push('#title = :title');
    exprValues[':title'] = title.trim();
    exprNames['#title'] = 'title';
  }
  if (content !== undefined) {
    const { content: storedContent, contentUrl } = await storeContent(id, content.trim());
    setExprParts.push('#content = :content, excerpt = :excerpt, contentUrl = :contentUrl');
    exprValues[':content'] = storedContent;
    exprValues[':excerpt'] = buildExcerpt(content);
    exprValues[':contentUrl'] = contentUrl;
    exprNames['#content'] = 'content';
  }
  if (coverImage !== undefined) {
    setExprParts.push('coverImage = :coverImage');
    exprValues[':coverImage'] = coverImage;
  }
  if (featured !== undefined) {
    setExprParts.push('featured = :featured');
    exprValues[':featured'] = !!featured;
  }

  try {
    const params = {
      TableName: TABLE,
      Key: { storyId: id, createdAt },
      UpdateExpression: `SET ${setExprParts.join(', ')}`,
      ExpressionAttributeValues: exprValues,
      ReturnValues: 'ALL_NEW',
    };
    if (Object.keys(exprNames).length > 0) params.ExpressionAttributeNames = exprNames;
    const result = await dynamodb.update(params).promise();
    const updated = await resolveContent(result.Attributes || {});
    invalidatePublishedStoriesCache();
    res.json({ success: true, story: updated });
  } catch (err) {
    console.error('Update story error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ─────────────────────────────────────────
   PUT /stories/admin/:id/feature  –  toggle featured
───────────────────────────────────────── */
router.put('/admin/:id/feature', adminAuth, async (req, res) => {
  const { id } = req.params;
  const { featured, createdAt } = req.body;
  if (createdAt === undefined || featured === undefined) {
    return res.status(400).json({ error: 'createdAt and featured are required' });
  }
  try {
    await dynamodb
      .update({
        TableName: TABLE,
        Key: { storyId: id, createdAt },
        UpdateExpression: 'SET featured = :featured, updatedAt = :updatedAt',
        ExpressionAttributeValues: {
          ':featured': !!featured,
          ':updatedAt': new Date().toISOString(),
        },
      })
      .promise();
    invalidatePublishedStoriesCache();
    res.json({ success: true });
  } catch (err) {
    console.error('Feature story error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ─────────────────────────────────────────
   PUT /stories/admin/:id/archive
   Sets published = false (soft-hide)
───────────────────────────────────────── */
router.put('/admin/:id/archive', adminAuth, async (req, res) => {
  const { id } = req.params;
  const { createdAt, published = false } = req.body;
  if (!createdAt) return res.status(400).json({ error: 'createdAt is required' });
  try {
    await dynamodb
      .update({
        TableName: TABLE,
        Key: { storyId: id, createdAt },
        UpdateExpression: 'SET published = :published, updatedAt = :updatedAt',
        ExpressionAttributeValues: {
          ':published': !!published,
          ':updatedAt': new Date().toISOString(),
        },
      })
      .promise();
    invalidatePublishedStoriesCache();
    res.json({ success: true });
  } catch (err) {
    console.error('Archive story error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ─────────────────────────────────────────
   DELETE /stories/admin/:id
   Permanently deletes story from DynamoDB
   and cleans up ALL associated S3 objects
   (cover image + large-content file).
───────────────────────────────────────── */
router.delete('/admin/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  const { createdAt } = req.body;
  if (!createdAt) return res.status(400).json({ error: 'createdAt is required' });
  try {
    // Fetch story first so we can delete its S3 assets
    let coverImage = null;
    try {
      const result = await dynamodb
        .query({
          TableName: TABLE,
          KeyConditionExpression: 'storyId = :id',
          ExpressionAttributeValues: { ':id': id },
        })
        .promise();
      coverImage = result.Items?.[0]?.coverImage ?? null;
    } catch { /* proceed even if fetch fails */ }

    // Delete DynamoDB record
    await dynamodb.delete({ TableName: TABLE, Key: { storyId: id, createdAt } }).promise();
    invalidatePublishedStoriesCache();

    // Delete large-content S3 file (if story was too big for DynamoDB)
    s3.deleteObject({ Bucket: BUCKET, Key: `stories/content/${id}.txt` })
      .promise()
      .catch(() => {});

    // Delete cover image from S3
    if (coverImage) {
      try {
        const prefix = `https://${BUCKET}.s3.${config.AWS_REGION}.amazonaws.com/`;
        const altPrefix = `https://s3.${config.AWS_REGION}.amazonaws.com/${BUCKET}/`;
        let key = null;
        if (coverImage.startsWith(prefix)) {
          key = coverImage.replace(prefix, '');
        } else if (coverImage.startsWith(altPrefix)) {
          key = coverImage.replace(altPrefix, '');
        }
        if (key) {
          await s3.deleteObject({ Bucket: BUCKET, Key: key }).promise();
        }
      } catch { /* no-op if image doesn't exist in S3 */ }
    }

    res.json({ success: true });
  } catch (err) {
    console.error('Delete story error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ─────────────────────────────────────────
   App users (authMiddleware) — register AFTER /admin/* so /admin is not
   captured by /:id
───────────────────────────────────────── */
/* GET /stories — Stories & Updates feed */
router.get('/', authMiddleware, async (req, res) => {
  try {
    const stories = await listPublishedStorySummaries();
    res.json({ success: true, stories });
  } catch (err) {
    console.error('User list stories error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* GET /stories/:id — single published story with full content */
router.get('/:id', authMiddleware, async (req, res) => {
  const { id } = req.params;
  try {
    const result = await dynamodb
      .query({
        TableName: TABLE,
        KeyConditionExpression: 'storyId = :id',
        ExpressionAttributeValues: { ':id': id },
      })
      .promise();
    const item = result.Items?.[0];
    if (!item || item.published !== true) {
      return res.status(404).json({ success: false, error: 'Story not found' });
    }
    const story = await resolveContent({ ...item });
    res.json({ success: true, story });
  } catch (err) {
    console.error('User get story error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
