/**
 * Admin Question Bank — DynamoDB + optional S3 for large HTML bodies.
 *
 * Tables (create in AWS):
 * 1) Nurse-QBCourses
 *    - PK: program (S) — MODULE_MASTERY | COURSE_COMPLETE
 *    - SK: courseId (S)
 *    - name, questionCount (N), createdAt, updatedAt
 *
 * 2) Nurse-QBModules
 *    - PK: courseId (S)
 *    - SK: moduleId (S)
 *    - name, questionCount (N), createdAt, updatedAt
 *
 * 3) Nurse-QBQuestions
 *    - PK: listKey (S) — MM#courseId#moduleId | CC#courseId | NR
 *    - SK: sortKey (S) — typeCode#reverseTimePad15#questionId
 *    - questionId, program, courseId, moduleId, questionType, typeCode,
 *      stemHtml, stemUrl, options (L/M), correctAnswer, tags (L/S),
 *      rationaleHtml, rationaleUrl, stemPlain (S), createdAt, updatedAt
 *    GSI: questionId-index
 *      - Partition key: questionId (S)
 *      - Projection: ALL
 *
 * 4) Nurse-QBNCLEXMeta (optional aggregates for dashboard)
 *    - PK: META (S), SK: NCLEX (S)
 *    - total (N), byType (M) — updated on each NR question write/delete
 */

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

const COURSES_TABLE = 'Nurse-QBCourses';
const MODULES_TABLE = 'Nurse-QBModules';
const QUESTIONS_TABLE = 'Nurse-QBQuestions';
const NCLEX_META_TABLE = 'Nurse-QBNCLEXMeta';
const BUCKET = process.env.BUCKET_NAME;
const SECRET = process.env.SECRET_KEY;
const GSI_QUESTION_ID = 'questionId-index';

const DYNAMO_CONTENT_LIMIT = 300_000;

const PROGRAM = {
  MM: 'MODULE_MASTERY',
  CC: 'COURSE_COMPLETE',
  NR: 'NCLEX_READY',
};

/** Canonical — matches mobile app QuestionData.ts QuestionType */
const EXAM_QUESTION_TYPES = [
  'mcq',
  'true_false',
  'fill_in_blank',
  'multiple_answer',
  'ordered_response',
  'matrix_grid',
  'cloze_drop',
  'hotspot',
  'caseStudy',
];

const EXAM_TYPE_TO_CODE = {
  mcq: 'MCQ',
  true_false: 'TRUE_FALSE',
  fill_in_blank: 'FILL_BLANK',
  multiple_answer: 'MULTIPLE_ANSWER',
  ordered_response: 'ORDERED_RESPONSE',
  matrix_grid: 'MATRIX_GRID',
  cloze_drop: 'CLOZE_DROP',
  hotspot: 'HOTSPOT',
  caseStudy: 'CASE_STUDY',
};

/** Legacy admin labels → exam type (for filters / old rows) */
const LEGACY_LABEL_TO_EXAM = {
  'True or False': 'true_false',
  'Select all that apply': 'multiple_answer',
  'Fill in the Gaps': 'fill_in_blank',
  'Matrix Grid': 'matrix_grid',
  'Enhanced Hot Spot': 'hotspot',
  'Close drop down': 'cloze_drop',
  'Ordered Response': 'ordered_response',
};

/** Old Dynamo typeCode → exam type */
const LEGACY_CODE_TO_EXAM = {
  TRUE_FALSE: 'true_false',
  SELECT_ALL: 'multiple_answer',
  FILL_GAPS: 'fill_in_blank',
  MATRIX_GRID: 'matrix_grid',
  ENHANCED_HOT_SPOT: 'hotspot',
  CLOSE_DROPDOWN: 'cloze_drop',
  ORDERED_RESPONSE: 'ordered_response',
  MCQ: 'mcq',
};

function resolveExamQuestionType(input) {
  if (!input || input === 'all') return null;
  if (EXAM_QUESTION_TYPES.includes(input)) return input;
  if (LEGACY_LABEL_TO_EXAM[input]) return LEGACY_LABEL_TO_EXAM[input];
  return null;
}

function typeCodeFromExamType(exam) {
  const c = EXAM_TYPE_TO_CODE[exam];
  if (!c) throw new Error(`Invalid examQuestionType: ${exam}`);
  return c;
}

function examTypeFromItem(item) {
  if (item.examQuestionType && EXAM_QUESTION_TYPES.includes(item.examQuestionType)) {
    return item.examQuestionType;
  }
  if (item.questionType && EXAM_QUESTION_TYPES.includes(item.questionType)) return item.questionType;
  if (item.typeCode && LEGACY_CODE_TO_EXAM[item.typeCode]) return LEGACY_CODE_TO_EXAM[item.typeCode];
  const leg = resolveExamQuestionType(item.questionType);
  if (leg) return leg;
  return 'mcq';
}

function typeCodeFromFilter(queryType) {
  const exam = resolveExamQuestionType(queryType);
  if (!exam) return null;
  return EXAM_TYPE_TO_CODE[exam];
}

function normalizeOptionsPayload(options) {
  if (!Array.isArray(options)) return [];
  if (options.length && typeof options[0] === 'object' && options[0] !== null && !Array.isArray(options[0])) {
    return options.map((o) => String(o.text ?? o.label ?? '').trim()).filter(Boolean);
  }
  return options.map((o) => String(o).trim()).filter(Boolean);
}

function normalizeMatrixPairs(rows) {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r) => r && String(r.prompt || '').trim())
    .map((r) => {
      const m = r.match;
      if (Array.isArray(m)) return { prompt: String(r.prompt).trim(), match: m.map(String) };
      if (typeof m === 'string' && m.includes(',')) {
        return { prompt: String(r.prompt).trim(), match: m.split(',').map((s) => s.trim()).filter(Boolean) };
      }
      return { prompt: String(r.prompt).trim(), match: String(m ?? '').trim() };
    });
}

function computeDefaultPoints(examType, correctAnswer, caseStudyQuestions, overridePoints) {
  const p = Number(overridePoints);
  if (Number.isFinite(p) && p >= 1) return Math.floor(p);
  if (examType === 'multiple_answer' && Array.isArray(correctAnswer)) {
    return Math.max(1, correctAnswer.length);
  }
  if (examType === 'caseStudy' && Array.isArray(caseStudyQuestions) && caseStudyQuestions.length) {
    return caseStudyQuestions.length;
  }
  return 1;
}

/** Map A/B/C… or numeric strings to 0-based option index for bulk import */
function answerTokenToIndex(x) {
  if (typeof x === 'number' && Number.isFinite(x) && x >= 0) return Math.floor(x);
  if (typeof x === 'string') {
    const s = x.trim().toUpperCase();
    if (/^[A-Z]$/.test(s)) return s.charCodeAt(0) - 65;
    const n = parseInt(s, 10);
    if (!Number.isNaN(n) && n >= 0) return n;
  }
  return NaN;
}

function normalizeCorrectAnswerForExamType(examType, ca) {
  if (ca === undefined || ca === null) return null;
  if (examType === 'multiple_answer') {
    const arr = Array.isArray(ca) ? ca : [ca];
    const idx = arr.map(answerTokenToIndex).filter((n) => Number.isFinite(n) && n >= 0);
    return idx.length ? idx : null;
  }
  if (examType === 'mcq' || examType === 'true_false') {
    if (Array.isArray(ca)) {
      const i = answerTokenToIndex(ca[0]);
      return Number.isFinite(i) ? i : null;
    }
    const i = answerTokenToIndex(ca);
    return Number.isFinite(i) ? i : null;
  }
  return ca;
}

function plainTextToParagraphHtml(text) {
  const t = String(text).trim()
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return `<p>${t}</p>`;
}

async function bumpQuestionCounts(program, courseId, moduleId, typeCode, delta) {
  if (!delta || delta < 1) return;
  const now = new Date().toISOString();
  if (program === PROGRAM.NR) {
    await incrementNclexMeta(typeCode, delta);
  } else if (program === PROGRAM.MM) {
    await dynamodb
      .update({
        TableName: MODULES_TABLE,
        Key: { courseId, moduleId },
        UpdateExpression: 'ADD questionCount :n SET updatedAt = :u',
        ExpressionAttributeValues: { ':n': delta, ':u': now },
      })
      .promise();
    await dynamodb
      .update({
        TableName: COURSES_TABLE,
        Key: { program: PROGRAM.MM, courseId },
        UpdateExpression: 'ADD questionCount :n SET updatedAt = :u',
        ExpressionAttributeValues: { ':n': delta, ':u': now },
      })
      .promise();
  } else if (program === PROGRAM.CC) {
    await dynamodb
      .update({
        TableName: COURSES_TABLE,
        Key: { program: PROGRAM.CC, courseId },
        UpdateExpression: 'ADD questionCount :n SET updatedAt = :u',
        ExpressionAttributeValues: { ':n': delta, ':u': now },
      })
      .promise();
  }
}

/**
 * Persist one question (no count bump). Used by single-create and bulk import.
 * @param {object} body — same fields as POST /admin/questions; optional `stem` / `rationale` plain text → HTML paragraphs
 */
async function insertQuestionFromPayload(body) {
  const {
    program,
    courseId,
    moduleId,
    examQuestionType: examRaw,
    questionType: qtLegacy,
    stemHtml: stemHtmlIn,
    stem,
    options: optionsRaw,
    correctAnswer: caIn,
    tags,
    rationaleHtml: ratIn,
    rationale,
    matrixPairs,
    hotspots,
    imageUrl,
    caseStudyQuestions: csRaw,
    headerTitle,
    points: pointsRaw,
  } = body;

  let stemHtml = stemHtmlIn;
  if (!stemHtml?.trim() && stem != null && String(stem).trim()) {
    stemHtml = plainTextToParagraphHtml(stem);
  }
  let rationaleHtml = ratIn;
  if (!rationaleHtml?.trim() && rationale != null && String(rationale).trim()) {
    rationaleHtml = plainTextToParagraphHtml(rationale);
  }

  const examQuestionType = resolveExamQuestionType(examRaw || qtLegacy);
  if (!program || !examQuestionType) {
    throw new Error('program and examQuestionType required (mcq, multiple_answer, …)');
  }
  if (!stemHtml || !String(stemHtml).trim()) {
    throw new Error('stemHtml or stem is required');
  }

  const correctAnswer = normalizeCorrectAnswerForExamType(examQuestionType, caIn);

  let caseStudyQuestions = csRaw;
  if (typeof caseStudyQuestions === 'string') {
    try {
      caseStudyQuestions = JSON.parse(caseStudyQuestions);
    } catch {
      throw new Error('Invalid caseStudyQuestions JSON');
    }
  }
  if (!Array.isArray(caseStudyQuestions)) caseStudyQuestions = [];

  const typeCode = typeCodeFromExamType(examQuestionType);
  const listKey = buildListKey(program, courseId, moduleId);
  const questionId = uuidv4();
  const sortKey = sortKeyForWrite(typeCode, questionId);
  const now = new Date().toISOString();
  const stemPlain = stripHtml(stemHtml);

  const stemField = await storeHtmlField(questionId, 'stem', stemHtml || '');
  const rat = rationaleHtml
    ? await storeHtmlField(questionId, 'rationale', rationaleHtml)
    : { html: '', url: null };

  const optionsNorm = normalizeOptionsPayload(optionsRaw);
  const matrixPairsNorm = normalizeMatrixPairs(matrixPairs);
  const points = computeDefaultPoints(
    examQuestionType,
    correctAnswer,
    caseStudyQuestions,
    pointsRaw,
  );

  const item = {
    listKey,
    sortKey,
    questionId,
    program,
    courseId: courseId || null,
    moduleId: moduleId || null,
    examQuestionType,
    questionType: examQuestionType,
    typeCode,
    stemHtml: stemField.html,
    stemUrl: stemField.url,
    stemPlain,
    options: optionsNorm,
    correctAnswer: correctAnswer !== undefined ? correctAnswer : null,
    matrixPairs: matrixPairsNorm.length ? matrixPairsNorm : null,
    hotspots: Array.isArray(hotspots) && hotspots.length ? hotspots : null,
    imageUrl: imageUrl ? String(imageUrl).trim() : null,
    caseStudyQuestions: examQuestionType === 'caseStudy' && caseStudyQuestions.length ? caseStudyQuestions : null,
    headerTitle: headerTitle ? String(headerTitle).trim() : null,
    points,
    tags: Array.isArray(tags) ? tags.map((t) => String(t).toLowerCase().trim()).filter(Boolean) : [],
    rationaleHtml: rat.html,
    rationaleUrl: rat.url,
    createdAt: now,
    updatedAt: now,
  };

  await dynamodb.put({ TableName: QUESTIONS_TABLE, Item: item }).promise();
  return item;
}

function enrichQuestionForApi(item) {
  const exam = examTypeFromItem(item);
  const q = { ...item, examQuestionType: exam, questionText: item.stemPlain || stripHtml(item.stemHtml || '') };
  return q;
}

function stripHtml(html) {
  if (!html) return '';
  return String(html)
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 4000);
}

function buildListKey(program, courseId, moduleId) {
  if (program === PROGRAM.NR) return 'NR';
  if (program === PROGRAM.MM) {
    if (!courseId || !moduleId) throw new Error('courseId and moduleId required for Module Mastery');
    return `MM#${courseId}#${moduleId}`;
  }
  if (program === PROGRAM.CC) {
    if (!courseId) throw new Error('courseId required for Course Complete');
    return `CC#${courseId}`;
  }
  throw new Error('Invalid program');
}

function sortKeyForWrite(typeCode, questionId) {
  const ms = Date.now();
  const rev = String(1e15 - (ms % 1e15)).padStart(15, '0');
  return `${typeCode}#${rev}#${questionId}`;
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
    console.error('Admin auth error:', err);
    return res.status(500).json({ message: 'Auth error' });
  }
}

async function storeHtmlField(id, fieldName, html) {
  const bytes = Buffer.byteLength(html || '', 'utf8');
  if (bytes < DYNAMO_CONTENT_LIMIT) {
    return { html: html || '', url: null };
  }
  const key = `question-bank/${fieldName}/${id}.html`;
  await s3
    .putObject({
      Bucket: BUCKET,
      Key: key,
      Body: html,
      ContentType: 'text/html; charset=utf-8',
    })
    .promise();
  const url = `https://${BUCKET}.s3.${config.AWS_REGION}.amazonaws.com/${key}`;
  return { html: '', url };
}

async function resolveStemRationale(item) {
  let stemHtml = item.stemHtml || '';
  let rationaleHtml = item.rationaleHtml || '';
  if (item.stemUrl && !stemHtml) {
    try {
      const key = item.stemUrl.split('.amazonaws.com/')[1];
      const obj = await s3.getObject({ Bucket: BUCKET, Key: key }).promise();
      stemHtml = obj.Body.toString('utf8');
    } catch (e) {
      console.error('S3 stem read', e);
    }
  }
  if (item.rationaleUrl && !rationaleHtml) {
    try {
      const key = item.rationaleUrl.split('.amazonaws.com/')[1];
      const obj = await s3.getObject({ Bucket: BUCKET, Key: key }).promise();
      rationaleHtml = obj.Body.toString('utf8');
    } catch (e) {
      console.error('S3 rationale read', e);
    }
  }
  return { ...item, stemHtml, rationaleHtml };
}

async function incrementNclexMeta(typeCode, delta) {
  try {
    const key = { PK: 'META', SK: 'NCLEX' };
    const r = await dynamodb.get({ TableName: NCLEX_META_TABLE, Key: key }).promise();
    let item = r.Item || { PK: 'META', SK: 'NCLEX', total: 0, byType: {} };
    item.total = Math.max(0, (item.total || 0) + delta);
    item.byType = item.byType || {};
    const next = (item.byType[typeCode] || 0) + delta;
    if (next <= 0) delete item.byType[typeCode];
    else item.byType[typeCode] = next;
    item.updatedAt = new Date().toISOString();
    await dynamodb.put({ TableName: NCLEX_META_TABLE, Item: item }).promise();
  } catch (err) {
    if (err.code === 'ResourceNotFoundException') return;
    console.error('NCLEX meta update', err);
  }
}

async function getOrInitNclexMeta() {
  try {
    const r = await dynamodb
      .get({ TableName: NCLEX_META_TABLE, Key: { PK: 'META', SK: 'NCLEX' } })
      .promise();
    if (r.Item) return r.Item;
  } catch (err) {
    if (err.code !== 'ResourceNotFoundException') console.error(err);
  }
  return { total: 0, byType: {} };
}

/* ── Dashboard stats ─────────────────────────────────────────────── */
router.get('/admin/stats', adminAuth, async (req, res) => {
  try {
    const [mmCourses, ccCourses, nclexMeta] = await Promise.all([
      dynamodb.query({ TableName: COURSES_TABLE, KeyConditionExpression: 'program = :p', ExpressionAttributeValues: { ':p': PROGRAM.MM } }).promise(),
      dynamodb.query({ TableName: COURSES_TABLE, KeyConditionExpression: 'program = :p', ExpressionAttributeValues: { ':p': PROGRAM.CC } }).promise(),
      getOrInitNclexMeta(),
    ]);

    const mmList = mmCourses.Items || [];
    const ccList = ccCourses.Items || [];
    const mmTotal = mmList.reduce((s, c) => s + (c.questionCount || 0), 0);
    const ccTotal = ccList.reduce((s, c) => s + (c.questionCount || 0), 0);
    const nrTotal = nclexMeta.total || 0;
    const allTotal = mmTotal + ccTotal + nrTotal;

    res.json({
      success: true,
      stats: {
        all: { total: allTotal, newlyAdded: 0 },
        moduleMastery: { total: mmTotal, newlyAdded: 0, courses: mmList },
        courseComplete: { total: ccTotal, newlyAdded: 0, courses: ccList },
        nclexReady: { total: nrTotal, newlyAdded: 0, byType: nclexMeta.byType || {} },
      },
    });
  } catch (err) {
    console.error('QB stats', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ── Courses ─────────────────────────────────────────────────────── */
router.post('/admin/courses', adminAuth, async (req, res) => {
  try {
    const { program, name } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'name required' });
    if (program !== PROGRAM.MM && program !== PROGRAM.CC) {
      return res.status(400).json({ error: 'program must be MODULE_MASTERY or COURSE_COMPLETE' });
    }
    const courseId = uuidv4();
    const now = new Date().toISOString();
    const item = {
      program,
      courseId,
      name: name.trim(),
      questionCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    await dynamodb.put({ TableName: COURSES_TABLE, Item: item }).promise();
    res.json({ success: true, course: item });
  } catch (err) {
    console.error('Create course', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/admin/courses/:courseId', adminAuth, async (req, res) => {
  try {
    const { courseId } = req.params;
    const { program, name } = req.body;
    if (!program || !name?.trim()) return res.status(400).json({ error: 'program and name required' });
    const r = await dynamodb
      .get({ TableName: COURSES_TABLE, Key: { program, courseId } })
      .promise();
    if (!r.Item) return res.status(404).json({ error: 'Course not found' });
    const now = new Date().toISOString();
    const out = await dynamodb
      .update({
        TableName: COURSES_TABLE,
        Key: { program, courseId },
        UpdateExpression: 'SET #n = :n, updatedAt = :u',
        ExpressionAttributeNames: { '#n': 'name' },
        ExpressionAttributeValues: { ':n': name.trim(), ':u': now },
        ReturnValues: 'ALL_NEW',
      })
      .promise();
    res.json({ success: true, course: out.Attributes });
  } catch (err) {
    console.error('Update course', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/admin/courses/:courseId', adminAuth, async (req, res) => {
  try {
    const { courseId } = req.params;
    const { program } = req.query;
    if (program !== PROGRAM.MM && program !== PROGRAM.CC) {
      return res.status(400).json({ error: 'query program required' });
    }
    const c = await dynamodb.get({ TableName: COURSES_TABLE, Key: { program, courseId } }).promise();
    if (!c.Item) return res.status(404).json({ error: 'Course not found' });

    if (program === PROGRAM.MM) {
      const mods = await dynamodb
        .query({
          TableName: MODULES_TABLE,
          KeyConditionExpression: 'courseId = :c',
          ExpressionAttributeValues: { ':c': courseId },
        })
        .promise();
      for (const m of mods.Items || []) {
        await deleteAllQuestionsForListKey(`MM#${courseId}#${m.moduleId}`);
        await dynamodb.delete({ TableName: MODULES_TABLE, Key: { courseId, moduleId: m.moduleId } }).promise();
      }
    } else {
      await deleteAllQuestionsForListKey(`CC#${courseId}`);
    }

    await dynamodb.delete({ TableName: COURSES_TABLE, Key: { program, courseId } }).promise();
    res.json({ success: true });
  } catch (err) {
    console.error('Delete course', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

async function deleteAllQuestionsForListKey(listKey) {
  let exclusiveStartKey;
  do {
    const q = await dynamodb
      .query({
        TableName: QUESTIONS_TABLE,
        KeyConditionExpression: 'listKey = :lk',
        ExpressionAttributeValues: { ':lk': listKey },
        ProjectionExpression: 'listKey, sortKey, stemUrl, rationaleUrl',
        Limit: 80,
        ExclusiveStartKey: exclusiveStartKey,
      })
      .promise();
    for (const it of q.Items || []) {
      if (it.stemUrl) {
        try {
          const key = it.stemUrl.split('.amazonaws.com/')[1];
          await s3.deleteObject({ Bucket: BUCKET, Key: key }).promise();
        } catch {}
      }
      if (it.rationaleUrl) {
        try {
          const key = it.rationaleUrl.split('.amazonaws.com/')[1];
          await s3.deleteObject({ Bucket: BUCKET, Key: key }).promise();
        } catch {}
      }
      await dynamodb.delete({ TableName: QUESTIONS_TABLE, Key: { listKey: it.listKey, sortKey: it.sortKey } }).promise();
    }
    exclusiveStartKey = q.LastEvaluatedKey;
  } while (exclusiveStartKey);
}

/* ── Modules (Module Mastery only) ───────────────────────────────── */
router.post('/admin/modules', adminAuth, async (req, res) => {
  try {
    const { courseId, name } = req.body;
    if (!courseId || !name?.trim()) return res.status(400).json({ error: 'courseId and name required' });
    const moduleId = uuidv4();
    const now = new Date().toISOString();
    const item = {
      courseId,
      moduleId,
      name: name.trim(),
      questionCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    await dynamodb.put({ TableName: MODULES_TABLE, Item: item }).promise();
    res.json({ success: true, module: item });
  } catch (err) {
    console.error('Create module', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/admin/modules/:moduleId', adminAuth, async (req, res) => {
  try {
    const { moduleId } = req.params;
    const { courseId, name } = req.body;
    if (!courseId || !name?.trim()) return res.status(400).json({ error: 'courseId and name required' });
    const r = await dynamodb.get({ TableName: MODULES_TABLE, Key: { courseId, moduleId } }).promise();
    if (!r.Item) return res.status(404).json({ error: 'Module not found' });
    const now = new Date().toISOString();
    const out = await dynamodb
      .update({
        TableName: MODULES_TABLE,
        Key: { courseId, moduleId },
        UpdateExpression: 'SET #n = :n, updatedAt = :u',
        ExpressionAttributeNames: { '#n': 'name' },
        ExpressionAttributeValues: { ':n': name.trim(), ':u': now },
        ReturnValues: 'ALL_NEW',
      })
      .promise();
    res.json({ success: true, module: out.Attributes });
  } catch (err) {
    console.error('Update module', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/admin/modules/:moduleId', adminAuth, async (req, res) => {
  try {
    const { moduleId } = req.params;
    const { courseId } = req.query;
    if (!courseId) return res.status(400).json({ error: 'query courseId required' });
    const m = await dynamodb.get({ TableName: MODULES_TABLE, Key: { courseId, moduleId } }).promise();
    if (!m.Item) return res.status(404).json({ error: 'Module not found' });

    await deleteAllQuestionsForListKey(`MM#${courseId}#${moduleId}`);

    const course = await dynamodb
      .get({ TableName: COURSES_TABLE, Key: { program: PROGRAM.MM, courseId } })
      .promise();
    const dec = m.Item.questionCount || 0;
    if (course.Item && dec) {
      await dynamodb
        .update({
          TableName: COURSES_TABLE,
          Key: { program: PROGRAM.MM, courseId },
          UpdateExpression: 'ADD questionCount :d SET updatedAt = :u',
          ExpressionAttributeValues: { ':d': -dec, ':u': new Date().toISOString() },
        })
        .promise();
    }

    await dynamodb.delete({ TableName: MODULES_TABLE, Key: { courseId, moduleId } }).promise();
    res.json({ success: true });
  } catch (err) {
    console.error('Delete module', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/admin/modules', adminAuth, async (req, res) => {
  try {
    const { courseId } = req.query;
    if (!courseId) return res.status(400).json({ error: 'courseId required' });
    const r = await dynamodb
      .query({
        TableName: MODULES_TABLE,
        KeyConditionExpression: 'courseId = :c',
        ExpressionAttributeValues: { ':c': courseId },
      })
      .promise();
    const modules = (r.Items || []).sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    res.json({ success: true, modules });
  } catch (err) {
    console.error('List modules', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ── Questions list (Query — scales per partition, paginated) ────── */
router.get('/admin/questions', adminAuth, async (req, res) => {
  try {
    const {
      program,
      courseId,
      moduleId,
      questionType,
      limit = '40',
      cursor,
      search,
    } = req.query;

    const lim = Math.min(100, Math.max(1, parseInt(limit, 10) || 40));
    let listKey;
    if (program === PROGRAM.NR) listKey = 'NR';
    else if (program === PROGRAM.MM) {
      if (!courseId || !moduleId) return res.status(400).json({ error: 'courseId and moduleId required for MODULE_MASTERY' });
      listKey = `MM#${courseId}#${moduleId}`;
    } else if (program === PROGRAM.CC) {
      if (!courseId) return res.status(400).json({ error: 'courseId required for COURSE_COMPLETE' });
      listKey = `CC#${courseId}`;
    } else {
      return res.status(400).json({ error: 'Invalid program' });
    }

    const typeCode =
      questionType && questionType !== 'all' ? typeCodeFromFilter(String(questionType)) : null;

    let exclusiveStartKey;
    if (cursor) {
      try {
        exclusiveStartKey = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      } catch {
        return res.status(400).json({ error: 'Invalid cursor' });
      }
    }

    const params = {
      TableName: QUESTIONS_TABLE,
      KeyConditionExpression: typeCode
        ? 'listKey = :lk AND begins_with(sortKey, :skp)'
        : 'listKey = :lk',
      ExpressionAttributeValues: {
        ':lk': listKey,
        ...(typeCode ? { ':skp': `${typeCode}#` } : {}),
      },
      Limit: lim + 1,
      ScanIndexForward: true,
      ProjectionExpression:
        'listKey, sortKey, questionId, program, courseId, moduleId, questionType, examQuestionType, typeCode, stemPlain, tags, points, createdAt, updatedAt',
    };
    if (exclusiveStartKey) params.ExclusiveStartKey = exclusiveStartKey;
    if (search && String(search).trim()) {
      const s = String(search).trim();
      params.FilterExpression = 'contains(stemPlain, :sq)';
      params.ExpressionAttributeValues[':sq'] = s;
    }

    const r = await dynamodb.query(params).promise();
    const items = r.Items || [];
    const page = items.length > lim ? items.slice(0, lim) : items;
    const nextCursor = r.LastEvaluatedKey
      ? Buffer.from(JSON.stringify(r.LastEvaluatedKey)).toString('base64url')
      : null;

    res.json({
      success: true,
      questions: page.map((it, i) => ({
        ...enrichQuestionForApi(it),
        rowNumber: i + 1,
      })),
      nextCursor,
      hasMore: !!nextCursor,
    });
  } catch (err) {
    if (err.message && err.message.includes('Invalid questionType')) {
      return res.status(400).json({ error: err.message });
    }
    console.error('List questions', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* Cross-program paginated scan (All Questions view) — use sparingly at very large scale */
router.get('/admin/questions/global', adminAuth, async (req, res) => {
  try {
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const search = req.query.search && String(req.query.search).trim();
    let exclusiveStartKey;
    if (req.query.cursor) {
      try {
        exclusiveStartKey = JSON.parse(Buffer.from(req.query.cursor, 'base64url').toString('utf8'));
      } catch {
        return res.status(400).json({ error: 'Invalid cursor' });
      }
    }
    const params = {
      TableName: QUESTIONS_TABLE,
      Limit: limit,
      ProjectionExpression:
        'listKey, sortKey, questionId, program, courseId, moduleId, questionType, examQuestionType, typeCode, stemPlain, tags, points, createdAt, updatedAt',
    };
    if (exclusiveStartKey) params.ExclusiveStartKey = exclusiveStartKey;
    const exprParts = [];
    const exprValues = {};
    const exprNames = {};
    if (search) {
      exprParts.push('contains(stemPlain, :sq)');
      exprValues[':sq'] = search;
    }
    const qt = req.query.questionType && String(req.query.questionType).trim();
    if (qt && qt !== 'all') {
      const ex = resolveExamQuestionType(qt);
      if (ex) {
        exprParts.push('#eqt = :eqt');
        exprNames['#eqt'] = 'examQuestionType';
        exprValues[':eqt'] = ex;
      }
    }
    if (exprParts.length) {
      params.FilterExpression = exprParts.join(' AND ');
      params.ExpressionAttributeValues = exprValues;
      if (Object.keys(exprNames).length) params.ExpressionAttributeNames = exprNames;
    }
    const r = await dynamodb.scan(params).promise();
    const nextCursor = r.LastEvaluatedKey
      ? Buffer.from(JSON.stringify(r.LastEvaluatedKey)).toString('base64url')
      : null;
    res.json({
      success: true,
      questions: (r.Items || []).map((it) => enrichQuestionForApi(it)),
      nextCursor,
      hasMore: !!r.LastEvaluatedKey,
    });
  } catch (err) {
    console.error('Global scan', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/admin/questions/:questionId', adminAuth, async (req, res) => {
  try {
    const { questionId } = req.params;
    const r = await dynamodb
      .query({
        TableName: QUESTIONS_TABLE,
        IndexName: GSI_QUESTION_ID,
        KeyConditionExpression: 'questionId = :q',
        ExpressionAttributeValues: { ':q': questionId },
      })
      .promise();
    const item = (r.Items || [])[0];
    if (!item) return res.status(404).json({ error: 'Question not found' });
    const full = enrichQuestionForApi(await resolveStemRationale(item));
    res.json({ success: true, question: full });
  } catch (err) {
    console.error('Get question', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/admin/questions', adminAuth, async (req, res) => {
  try {
    const item = await insertQuestionFromPayload(req.body);
    await bumpQuestionCounts(item.program, item.courseId, item.moduleId, item.typeCode, 1);
    res.json({ success: true, question: enrichQuestionForApi(item) });
  } catch (err) {
    console.error('Create question', err);
    const msg = err.message || 'Failed to create question';
    if (msg.includes('required')) {
      return res.status(400).json({ success: false, error: msg });
    }
    res.status(500).json({ success: false, error: msg });
  }
});

/* Bulk import — same per-item shape as POST /admin/questions (omit program/courseId/moduleId on each row if sent at top level) */
router.post('/admin/questions/bulk', adminAuth, async (req, res) => {
  const MAX_BATCH = 500;
  try {
    const {
      program: programTop,
      courseId: courseIdTop,
      moduleId: moduleIdTop,
      questions: rows,
      defaultExamQuestionType,
    } = req.body;

    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ success: false, error: 'questions must be a non-empty array' });
    }
    if (rows.length > MAX_BATCH) {
      return res.status(400).json({
        success: false,
        error: `Maximum ${MAX_BATCH} questions per request; split into multiple uploads`,
      });
    }

    const program = programTop;
    const courseId = courseIdTop;
    const moduleId = moduleIdTop;

    if (!program) {
      return res.status(400).json({ success: false, error: 'program is required' });
    }
    if (program === PROGRAM.MM && (!courseId || !moduleId)) {
      return res.status(400).json({ success: false, error: 'courseId and moduleId required for MODULE_MASTERY' });
    }
    if (program === PROGRAM.CC && !courseId) {
      return res.status(400).json({ success: false, error: 'courseId required for COURSE_COMPLETE' });
    }

    const defaultExam = defaultExamQuestionType
      ? resolveExamQuestionType(defaultExamQuestionType)
      : null;

    const created = [];
    const failed = [];
    const nrTypeTotals = {};

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i] && typeof rows[i] === 'object' ? rows[i] : {};
      const merged = {
        ...row,
        program: row.program || program,
        courseId: row.courseId || courseId,
        moduleId: row.moduleId || moduleId,
      };
      if (!merged.examQuestionType && !merged.questionType && defaultExam) {
        merged.examQuestionType = defaultExam;
      }
      try {
        const item = await insertQuestionFromPayload(merged);
        created.push({ index: i, questionId: item.questionId });
        if (item.program === PROGRAM.NR) {
          nrTypeTotals[item.typeCode] = (nrTypeTotals[item.typeCode] || 0) + 1;
        }
      } catch (e) {
        failed.push({ index: i, error: e.message || String(e) });
      }
    }

    const ok = created.length;
    if (ok > 0) {
      if (program === PROGRAM.NR) {
        for (const [tc, n] of Object.entries(nrTypeTotals)) {
          await incrementNclexMeta(tc, n);
        }
      } else {
        await bumpQuestionCounts(program, courseId, moduleId, null, ok);
      }
    }

    res.json({
      success: true,
      createdCount: ok,
      failedCount: failed.length,
      created,
      failed,
    });
  } catch (err) {
    console.error('Bulk create questions', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/admin/questions/:questionId', adminAuth, async (req, res) => {
  try {
    const { questionId } = req.params;
    const r = await dynamodb
      .query({
        TableName: QUESTIONS_TABLE,
        IndexName: GSI_QUESTION_ID,
        KeyConditionExpression: 'questionId = :q',
        ExpressionAttributeValues: { ':q': questionId },
      })
      .promise();
    const existing = (r.Items || [])[0];
    if (!existing) return res.status(404).json({ error: 'Question not found' });

    const {
      stemHtml,
      options: optionsRaw,
      correctAnswer,
      tags,
      rationaleHtml,
      matrixPairs,
      hotspots,
      imageUrl,
      caseStudyQuestions: csRaw,
      headerTitle,
      points: pointsRaw,
    } = req.body;

    const now = new Date().toISOString();
    const expr = ['updatedAt = :u'];
    const names = {};
    const values = { ':u': now };

    if (stemHtml !== undefined) {
      const stem = await storeHtmlField(questionId, 'stem', stemHtml || '');
      expr.push('stemHtml = :sh', 'stemUrl = :su', 'stemPlain = :sp');
      values[':sh'] = stem.html;
      values[':su'] = stem.url;
      values[':sp'] = stripHtml(stemHtml);
      if (existing.stemUrl && existing.stemUrl !== stem.url) {
        try {
          const key = existing.stemUrl.split('.amazonaws.com/')[1];
          await s3.deleteObject({ Bucket: BUCKET, Key: key }).promise();
        } catch {}
      }
    }
    if (optionsRaw !== undefined) {
      expr.push('#opts = :opts');
      names['#opts'] = 'options';
      values[':opts'] = normalizeOptionsPayload(optionsRaw);
    }
    if (correctAnswer !== undefined) {
      expr.push('correctAnswer = :ca');
      values[':ca'] = correctAnswer;
    }
    if (matrixPairs !== undefined) {
      const mp = normalizeMatrixPairs(matrixPairs);
      expr.push('matrixPairs = :mp');
      values[':mp'] = mp.length ? mp : null;
    }
    if (hotspots !== undefined) {
      expr.push('hotspots = :hs');
      values[':hs'] = Array.isArray(hotspots) && hotspots.length ? hotspots : null;
    }
    if (imageUrl !== undefined) {
      expr.push('imageUrl = :iu');
      values[':iu'] = imageUrl ? String(imageUrl).trim() : null;
    }
    if (csRaw !== undefined) {
      let cs = csRaw;
      if (typeof cs === 'string') {
        try {
          cs = JSON.parse(cs);
        } catch {
          return res.status(400).json({ error: 'Invalid caseStudyQuestions JSON' });
        }
      }
      expr.push('caseStudyQuestions = :cs');
      values[':cs'] = Array.isArray(cs) && cs.length ? cs : null;
    }
    if (headerTitle !== undefined) {
      expr.push('headerTitle = :ht');
      values[':ht'] = headerTitle ? String(headerTitle).trim() : null;
    }
    if (pointsRaw !== undefined) {
      const exam = examTypeFromItem(existing);
      let csList = existing.caseStudyQuestions;
      if (csRaw !== undefined) {
        let cs = csRaw;
        if (typeof cs === 'string') {
          try {
            cs = JSON.parse(cs);
          } catch {
            cs = [];
          }
        }
        csList = Array.isArray(cs) ? cs : [];
      }
      const pts = computeDefaultPoints(
        exam,
        correctAnswer !== undefined ? correctAnswer : existing.correctAnswer,
        csList || [],
        pointsRaw,
      );
      expr.push('points = :pts');
      values[':pts'] = pts;
    } else if (correctAnswer !== undefined && examTypeFromItem(existing) === 'multiple_answer') {
      const pts = computeDefaultPoints(
        'multiple_answer',
        correctAnswer,
        existing.caseStudyQuestions || [],
        undefined,
      );
      expr.push('points = :pts');
      values[':pts'] = pts;
    } else if (csRaw !== undefined && examTypeFromItem(existing) === 'caseStudy') {
      let cs = csRaw;
      if (typeof cs === 'string') {
        try {
          cs = JSON.parse(cs);
        } catch {
          cs = [];
        }
      }
      const pts = computeDefaultPoints('caseStudy', existing.correctAnswer, Array.isArray(cs) ? cs : [], undefined);
      expr.push('points = :pts');
      values[':pts'] = pts;
    }
    if (tags !== undefined) {
      expr.push('tags = :tags');
      values[':tags'] = Array.isArray(tags)
        ? tags.map((t) => String(t).toLowerCase().trim()).filter(Boolean)
        : [];
    }
    if (rationaleHtml !== undefined) {
      const rat = await storeHtmlField(questionId, 'rationale', rationaleHtml || '');
      expr.push('rationaleHtml = :rh', 'rationaleUrl = :ru');
      values[':rh'] = rat.html;
      values[':ru'] = rat.url;
      if (existing.rationaleUrl && existing.rationaleUrl !== rat.url) {
        try {
          const key = existing.rationaleUrl.split('.amazonaws.com/')[1];
          await s3.deleteObject({ Bucket: BUCKET, Key: key }).promise();
        } catch {}
      }
    }

    const updateParams = {
      TableName: QUESTIONS_TABLE,
      Key: { listKey: existing.listKey, sortKey: existing.sortKey },
      UpdateExpression: `SET ${expr.join(', ')}`,
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    };
    if (Object.keys(names).length) updateParams.ExpressionAttributeNames = names;

    const out = await dynamodb.update(updateParams).promise();
    const full = await resolveStemRationale(out.Attributes);
    res.json({ success: true, question: full });
  } catch (err) {
    console.error('Update question', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/admin/questions/:questionId', adminAuth, async (req, res) => {
  try {
    const { questionId } = req.params;
    const r = await dynamodb
      .query({
        TableName: QUESTIONS_TABLE,
        IndexName: GSI_QUESTION_ID,
        KeyConditionExpression: 'questionId = :q',
        ExpressionAttributeValues: { ':q': questionId },
      })
      .promise();
    const existing = (r.Items || [])[0];
    if (!existing) return res.status(404).json({ error: 'Question not found' });

    if (existing.stemUrl) {
      try {
        const key = existing.stemUrl.split('.amazonaws.com/')[1];
        await s3.deleteObject({ Bucket: BUCKET, Key: key }).promise();
      } catch {}
    }
    if (existing.rationaleUrl) {
      try {
        const key = existing.rationaleUrl.split('.amazonaws.com/')[1];
        await s3.deleteObject({ Bucket: BUCKET, Key: key }).promise();
      } catch {}
    }

    await dynamodb.delete({ TableName: QUESTIONS_TABLE, Key: { listKey: existing.listKey, sortKey: existing.sortKey } }).promise();

    const now = new Date().toISOString();
    if (existing.program === PROGRAM.NR) {
      await incrementNclexMeta(existing.typeCode, -1);
    } else if (existing.program === PROGRAM.MM) {
      await dynamodb
        .update({
          TableName: MODULES_TABLE,
          Key: { courseId: existing.courseId, moduleId: existing.moduleId },
          UpdateExpression: 'ADD questionCount :d SET updatedAt = :u',
          ExpressionAttributeValues: { ':d': -1, ':u': now },
        })
        .promise();
      await dynamodb
        .update({
          TableName: COURSES_TABLE,
          Key: { program: PROGRAM.MM, courseId: existing.courseId },
          UpdateExpression: 'ADD questionCount :d SET updatedAt = :u',
          ExpressionAttributeValues: { ':d': -1, ':u': now },
        })
        .promise();
    } else if (existing.program === PROGRAM.CC) {
      await dynamodb
        .update({
          TableName: COURSES_TABLE,
          Key: { program: PROGRAM.CC, courseId: existing.courseId },
          UpdateExpression: 'ADD questionCount :d SET updatedAt = :u',
          ExpressionAttributeValues: { ':d': -1, ':u': now },
        })
        .promise();
    }

    res.json({ success: true });
  } catch (err) {
    console.error('Delete question', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/admin/meta/question-types', adminAuth, (req, res) => {
  res.json({ success: true, questionTypes: EXAM_QUESTION_TYPES });
});

/* ═══════════════════════════════════════════════════════════════════════
   App users — exam draw (register before module.exports; path is not /admin)
═══════════════════════════════════════════════════════════════════════ */

function normalizeLabel(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function labelsMatch(a, b) {
  const x = normalizeLabel(a);
  const y = normalizeLabel(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.includes(y) || y.includes(x)) return true;
  return false;
}

async function queryCoursesByProgram(program) {
  const r = await dynamodb
    .query({
      TableName: COURSES_TABLE,
      KeyConditionExpression: 'program = :p',
      ExpressionAttributeValues: { ':p': program },
    })
    .promise();
  return r.Items || [];
}

function pickCourseByName(courses, name) {
  return courses.find((c) => labelsMatch(c.name, name)) || null;
}

async function findModuleRow(courseId, moduleName) {
  const r = await dynamodb
    .query({
      TableName: MODULES_TABLE,
      KeyConditionExpression: 'courseId = :cid',
      ExpressionAttributeValues: { ':cid': courseId },
    })
    .promise();
  const mods = r.Items || [];
  return mods.find((m) => labelsMatch(m.name, moduleName)) || null;
}

async function queryAllQuestionsForListKey(listKey) {
  const out = [];
  let eks;
  do {
    const params = {
      TableName: QUESTIONS_TABLE,
      KeyConditionExpression: 'listKey = :lk',
      ExpressionAttributeValues: { ':lk': listKey },
    };
    if (eks) params.ExclusiveStartKey = eks;
    const r = await dynamodb.query(params).promise();
    out.push(...(r.Items || []));
    eks = r.LastEvaluatedKey;
  } while (eks);
  return out;
}

function shuffleInPlace(arr) {
  const a = arr;
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function indexToLetter(i) {
  if (typeof i !== 'number' || !Number.isFinite(i) || i < 0) return '';
  return String.fromCharCode(65 + i);
}

/** Map Dynamo QB item (after resolveStemRationale) → mobile Quiz `Question` shape */
async function mapDbItemToMobileQuizQuestion(item, category, Subcategory, depth = 0) {
  const examType = examTypeFromItem(item);
  const full = await resolveStemRationale({ ...item });
  const stemText = full.stemPlain?.trim()
    ? full.stemPlain
    : stripHtml(full.stemHtml || '');
  const ratText = stripHtml(full.rationaleHtml || '');

  const options = Array.isArray(full.options) ? full.options.map((o) => String(o)) : [];

  let correctAnswer = full.correctAnswer;

  if (examType === 'mcq') {
    const idx = typeof correctAnswer === 'number' ? correctAnswer : parseInt(correctAnswer, 10);
    correctAnswer = Number.isFinite(idx) && idx >= 0 ? indexToLetter(idx) : '';
  } else if (examType === 'true_false') {
    const idx = typeof correctAnswer === 'number' ? correctAnswer : parseInt(correctAnswer, 10);
    if (idx === 0) correctAnswer = 'true';
    else if (idx === 1) correctAnswer = 'false';
    else if (correctAnswer === true || correctAnswer === false) {
      correctAnswer = correctAnswer ? 'true' : 'false';
    } else if (String(correctAnswer).toLowerCase() === 'true' || String(correctAnswer).toLowerCase() === 'false') {
      correctAnswer = String(correctAnswer).toLowerCase();
    } else {
      correctAnswer = 'true';
    }
  } else if (examType === 'multiple_answer') {
    const arr = Array.isArray(correctAnswer) ? correctAnswer : [correctAnswer];
    correctAnswer = arr
      .map((x) => {
        if (typeof x === 'string' && /^[A-Za-z]$/.test(x.trim())) {
          return x.trim().toUpperCase();
        }
        const idx = typeof x === 'number' ? x : parseInt(x, 10);
        return Number.isFinite(idx) && idx >= 0 ? indexToLetter(idx) : null;
      })
      .filter(Boolean);
  }

  const rawPts = Number(full.points);
  const points = Number.isFinite(rawPts) && rawPts >= 1 ? Math.floor(rawPts) : 1;

  const base = {
    id: full.questionId || full.sortKey || uuidv4(),
    category: category || 'Question Bank',
    Subcategory: Subcategory || 'General',
    questionType: examType,
    questionText: stemText,
    options: options.length ? options : undefined,
    correctAnswer,
    Rationale: ratText || undefined,
    rationale: ratText || undefined,
    matrixPairs: full.matrixPairs || undefined,
    hotspots: full.hotspots || undefined,
    imageUrl: full.imageUrl || undefined,
    headerTitle: full.headerTitle || undefined,
    points,
  };

  if (
    examType === 'caseStudy' &&
    Array.isArray(full.caseStudyQuestions) &&
    full.caseStudyQuestions.length &&
    depth < 4
  ) {
    const subs = [];
    for (let i = 0; i < full.caseStudyQuestions.length; i += 1) {
      const sq = full.caseStudyQuestions[i];
      if (examTypeFromItem(sq) === 'caseStudy' && depth > 0) {
        continue;
      }
      const subPts = Number(sq.points);
      const subPoints =
        Number.isFinite(subPts) && subPts >= 1 ? Math.floor(subPts) : 1;
      const sub = await mapDbItemToMobileQuizQuestion(
        {
          ...sq,
          questionId: sq.questionId || `${base.id}-cs-${i}`,
          stemHtml: sq.stemHtml || sq.stem || '',
          stemPlain: sq.stemPlain,
          rationaleHtml: sq.rationaleHtml || sq.rationale || '',
          options: sq.options,
          correctAnswer: sq.correctAnswer,
          matrixPairs: sq.matrixPairs,
          hotspots: sq.hotspots,
          points: subPoints,
          caseStudyQuestions: null,
        },
        base.category,
        base.Subcategory,
        depth + 1,
      );
      sub.id = sq.questionId || sub.id;
      if (sq.SubQuestionType) sub.SubQuestionType = sq.SubQuestionType;
      subs.push(sub);
    }
    const caseOut = {
      ...base,
      questionType: 'caseStudy',
      correctAnswer: '',
      questions: subs,
    };
    delete caseOut.points;
    return caseOut;
  }

  return base;
}

/**
 * POST /questionBank/questions-by-ids
 * Restore the same exam set (e.g. after suspend) in original order.
 */
router.post('/questions-by-ids', authMiddleware, async (req, res) => {
  try {
    const { questionIds } = req.body || {};
    if (!Array.isArray(questionIds) || questionIds.length === 0) {
      return res.status(400).json({ success: false, error: 'questionIds array required' });
    }
    const capped = questionIds.slice(0, 250).map((x) => String(x).trim()).filter(Boolean);
    const rows = await Promise.all(
      capped.map(async (qid) => {
        const r = await dynamodb
          .query({
            TableName: QUESTIONS_TABLE,
            IndexName: GSI_QUESTION_ID,
            KeyConditionExpression: 'questionId = :q',
            ExpressionAttributeValues: { ':q': qid },
          })
          .promise();
        const item = (r.Items || [])[0];
        return item ? { qid, item } : null;
      }),
    );
    const byId = new Map();
    rows.filter(Boolean).forEach((row) => byId.set(row.qid, row.item));

    const questions = [];
    for (const qid of capped) {
      const raw = byId.get(qid);
      if (raw) {
        questions.push(
          await mapDbItemToMobileQuizQuestion(raw, 'Question Bank', 'General'),
        );
      }
    }

    if (questions.length === 0) {
      return res.status(404).json({ success: false, error: 'No questions found for given ids' });
    }

    res.json({
      success: true,
      questions,
      restored: questions.length,
      requested: capped.length,
    });
  } catch (err) {
    console.error('questions-by-ids', err);
    res.status(500).json({ success: false, error: err.message || 'questions-by-ids failed' });
  }
});

/**
 * POST /questionBank/exam-draw
 * Body: { program, scopes?, count, excludeCaseStudy?, excludeQuestionIds? }
 */
router.post('/exam-draw', authMiddleware, async (req, res) => {
  try {
    const {
      program: progIn,
      scopes = [],
      count: countIn,
      excludeCaseStudy = false,
    } = req.body || {};

    const count = Math.min(500, Math.max(1, parseInt(countIn, 10) || 0));
    if (!count) {
      return res.status(400).json({ success: false, error: 'count must be at least 1' });
    }

    let program = progIn;
    if (program === 'MM') program = PROGRAM.MM;
    if (program === 'CC') program = PROGRAM.CC;
    if (program === 'NR') program = PROGRAM.NR;

    const listKeyMeta = [];

    if (program === PROGRAM.NR) {
      listKeyMeta.push({ listKey: 'NR', category: 'NCLEX', sub: 'General' });
    } else if (program === PROGRAM.MM) {
      if (!Array.isArray(scopes) || scopes.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'scopes with courseName and moduleName are required for MODULE_MASTERY',
        });
      }
      const courses = await queryCoursesByProgram(PROGRAM.MM);
      for (const sc of scopes) {
        const course = pickCourseByName(courses, sc.courseName);
        if (!course) {
          return res.status(404).json({
            success: false,
            error: `Module Mastery course not found: ${sc.courseName}`,
          });
        }
        const mod = await findModuleRow(course.courseId, sc.moduleName);
        if (!mod) {
          return res.status(404).json({
            success: false,
            error: `Module not found: ${sc.moduleName} under ${sc.courseName}`,
          });
        }
        listKeyMeta.push({
          listKey: buildListKey(PROGRAM.MM, course.courseId, mod.moduleId),
          category: sc.courseName,
          sub: sc.moduleName,
        });
      }
    } else if (program === PROGRAM.CC) {
      if (!Array.isArray(scopes) || scopes.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'scopes with courseName are required for COURSE_COMPLETE',
        });
      }
      const courses = await queryCoursesByProgram(PROGRAM.CC);
      for (const sc of scopes) {
        const course = pickCourseByName(courses, sc.courseName);
        if (!course) {
          return res.status(404).json({
            success: false,
            error: `Course Complete course not found: ${sc.courseName}`,
          });
        }
        listKeyMeta.push({
          listKey: buildListKey(PROGRAM.CC, course.courseId, null),
          category: sc.courseName,
          sub: sc.courseName,
        });
      }
    } else {
      return res.status(400).json({
        success: false,
        error: 'program must be MODULE_MASTERY, COURSE_COMPLETE, or NCLEX_READY',
      });
    }

    const seen = new Set();
    const uniqueMeta = listKeyMeta.filter((m) => {
      if (seen.has(m.listKey)) return false;
      seen.add(m.listKey);
      return true;
    });

    const buckets = await Promise.all(
      uniqueMeta.map(async (m) => {
        const items = await queryAllQuestionsForListKey(m.listKey);
        return items.map((it) => ({ ...it, _qbCategory: m.category, _qbSub: m.sub }));
      }),
    );

    let pool = buckets.flat();
    if (excludeCaseStudy) {
      pool = pool.filter((it) => examTypeFromItem(it) !== 'caseStudy');
    }

    const excludeRaw = req.body.excludeQuestionIds;
    const excludeSet = new Set(
      Array.isArray(excludeRaw)
        ? excludeRaw.map((x) => String(x).trim()).filter(Boolean)
        : [],
    );
    if (excludeSet.size) {
      pool = pool.filter(
        (it) => !it.questionId || !excludeSet.has(String(it.questionId)),
      );
    }

    if (pool.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'No questions available for the selected scope',
      });
    }

    shuffleInPlace(pool);
    const picked = pool.slice(0, Math.min(count, pool.length));

    const questions = [];
    for (const it of picked) {
      const cat = it._qbCategory;
      const sub = it._qbSub;
      const { _qbCategory, _qbSub, ...raw } = it;
      questions.push(await mapDbItemToMobileQuizQuestion(raw, cat, sub));
    }

    res.json({
      success: true,
      questions,
      drawn: questions.length,
      availableInPool: pool.length,
    });
  } catch (err) {
    console.error('exam-draw', err);
    res.status(500).json({ success: false, error: err.message || 'exam-draw failed' });
  }
});

module.exports = router;
