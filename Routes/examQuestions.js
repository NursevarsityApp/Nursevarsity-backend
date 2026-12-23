const express = require('express');
const router = express.Router();
const dotenv = require('dotenv');
const config = require('../config');
const { v4: uuidv4 } = require('uuid');
const {authMiddleware} = require('../jwtauth');
const {rateLimiter} = require('../oneSignal');
const { DynamoDBClient, QueryCommand,PutItemCommand,DeleteItemCommand } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocument} = require('@aws-sdk/lib-dynamodb');
const { marshall, unmarshall } = require('@aws-sdk/util-dynamodb');
const shuffle = require('lodash.shuffle');
dotenv.config();
const dynamoDbClient = new DynamoDBClient({ region: config.AWS_REGION });
const dynamoDbDocument = DynamoDBDocument.from(dynamoDbClient);
const { MetricsUpdateService } = require('../services/metricsUpdateService');
const {formatKnowledgeCompetenceDetails} = require('../services/studyMetricsFunctions');

// Initialize with your DynamoDB client
const metricsUpdateService = new MetricsUpdateService(dynamoDbDocument);

// DynamoDB max item size is 400KB; stay under to leave room for marshall overhead
const DYNAMO_MAX_ITEM_BYTES = 380000;

/** Top-level question ids only (case studies are one Dynamo item per parent). */
function extractQuestionBankIdsFromQuestions(questions) {
  if (!Array.isArray(questions)) return [];
  return questions.map((q) => (q && q.id ? String(q.id) : null)).filter(Boolean);
}

function slimStripRationaleFromQuestions(list) {
  if (!Array.isArray(list)) return list;
  return list.map((q) => {
    if (!q || typeof q !== 'object') return q;
    const o = { ...q };
    delete o.Rationale;
    delete o.rationale;
    if (Array.isArray(o.questions)) {
      o.questions = o.questions.map((sub) => {
        if (!sub || typeof sub !== 'object') return sub;
        const s = { ...sub };
        delete s.Rationale;
        delete s.rationale;
        return s;
      });
    }
    if (Array.isArray(o.subQuestions)) {
      o.subQuestions = o.subQuestions.map((sub) => {
        if (!sub || typeof sub !== 'object') return sub;
        const s = { ...sub };
        delete s.Rationale;
        delete s.rationale;
        return s;
      });
    }
    return o;
  });
}

/**
 * Trim exam payload so it fits under DynamoDB 400KB limit (e.g. NCLEX 150 questions).
 * - Suspended: always keep questions + userAnswers when possible so retake shows the same items.
 * - NCLEX completed/cancelled paths may strip bodies to save space.
 */
function trimExamPayloadToFit(resultData, status) {
  const cand = { ...resultData };
  const isSuspended = status === 'Suspended';

  if (!isSuspended && cand.type === 'nclex') {
    cand.questions = cand.questions?.length ? [] : cand.questions;
    cand.questionsWithAnswers = cand.questionsWithAnswers?.length ? [] : cand.questionsWithAnswers;
    cand.userAnswers = cand.userAnswers?.length ? [] : cand.userAnswers;
  }

  let size = Buffer.byteLength(JSON.stringify(cand), 'utf8');
  if (size <= DYNAMO_MAX_ITEM_BYTES) return cand;

  if (isSuspended) {
    cand.questions = slimStripRationaleFromQuestions(cand.questions);
    cand.questionsWithAnswers = slimStripRationaleFromQuestions(cand.questionsWithAnswers);
    size = Buffer.byteLength(JSON.stringify(cand), 'utf8');
    if (size <= DYNAMO_MAX_ITEM_BYTES) return cand;

    const ids =
      Array.isArray(cand.questionBankQuestionIds) && cand.questionBankQuestionIds.length
        ? cand.questionBankQuestionIds
        : extractQuestionBankIdsFromQuestions(cand.questions);
    const fallback = {
      ...cand,
      questionBankQuestionIds: ids,
      questions: [],
      questionsWithAnswers: [],
      payloadTrimmed: true,
    };
    size = Buffer.byteLength(JSON.stringify(fallback), 'utf8');
    if (size <= DYNAMO_MAX_ITEM_BYTES) return fallback;
    return fallback;
  }

  cand.questions = cand.questions?.length ? [] : cand.questions;
  cand.questionsWithAnswers = cand.questionsWithAnswers?.length ? [] : cand.questionsWithAnswers;
  cand.payloadTrimmed = true;
  return cand;
}

// function trimExamPayloadToFit(resultData, status) {
//   const cand = { ...resultData };
//   const isCancelled = status === 'Cancelled';

//   if (isCancelled) {
//     if (cand.type === 'nclex' && Array.isArray(cand.results)) {
//       cand.results = cand.results.filter((q) => q?.isAttempted);
//     }
//     cand.questions = cand.questions?.length ? [] : cand.questions;
//     cand.questionsWithAnswers = cand.questionsWithAnswers?.length ? [] : cand.questionsWithAnswers;
//     cand.userAnswers = cand.userAnswers?.length ? [] : cand.userAnswers;
//   }

//   let size = Buffer.byteLength(JSON.stringify(cand), 'utf8');
//   if (size <= DYNAMO_MAX_ITEM_BYTES) return cand;

//   // Over size: drop full question bodies; keep userAnswers (resume) and results (metrics)
//   cand.questions = cand.questions?.length ? [] : cand.questions;
//   cand.questionsWithAnswers = cand.questionsWithAnswers?.length ? [] : cand.questionsWithAnswers;
//   cand.payloadTrimmed = true;
//   return cand;
// }

router.post('/questions-random',authMiddleware, async (req, res) => {
  try {
    const { categories = '', subcategories, noOfQuestions } = req.body;

    if (!noOfQuestions) {
      return res.status(400).json({ error: 'noOfQuestions is required' });
    }

    let allQuestions = [];

    // Convert subcategories from string to JSON if needed
    let subcatObj = {};
    if (subcategories) {
      try {
        subcatObj = typeof subcategories === 'string' ? JSON.parse(subcategories) : subcategories;
      } catch (err) {
        return res.status(400).json({ error: 'Invalid subcategories format' });
      }

      // Loop over categories in subcategories object
      for (const [category, subs] of Object.entries(subcatObj)) {
        for (const sub of subs) {
          const params = {
            TableName: 'Nurse-Questions',
            KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
            ExpressionAttributeValues: {
              ':pk': { S: `CATEGORY#${category}` },
              ':skPrefix': { S: `SUBCATEGORY#${sub}#QUESTION#` },
            },
          };

          const result = await dynamoDbClient.send(new QueryCommand(params));
          const questions = result.Items.map((item) => unmarshall(item));

          const cleanQuestions = questions.map((item) => ({
            questionId: item.SK.split('#')[3],
            category: item.category,
            subcategory: item.Subcategory, // match exact key from DB
            questionType: item.questionType,
            questionText: item.questionText,
            options: item.options || [],
            correctAnswer: item.correctAnswer,
            rationale: item.Rationale,
          }));

          allQuestions.push(...cleanQuestions);
        }
      }

    }

    // Handle categories only
    if (categories) {
      const categoryList = Array.isArray(categories) ? categories : categories.split(',');

      for (const category of categoryList) {
        const params = {
          TableName: 'Nurse-Questions',
          KeyConditionExpression: 'PK = :pk',
          ExpressionAttributeValues: {
            ':pk': { S: `CATEGORY#${category}` },
          },
        };

        const result = await dynamoDbClient.send(new QueryCommand(params));

        // Unmarshall DynamoDB items
        const questions = result.Items.map((item) => unmarshall(item));

        const cleanQuestions = questions.map((item) => ({
          questionId: item.SK.split('#')[3],   // Extract question number from SK
          category: item.category,             // Ensure key matches your DB
          subcategory: item.Subcategory || item.subcategory,
          questionType: item.questionType,
          questionText: item.questionText,
          options: item.options || [],
          correctAnswer: item.correctAnswer,
          rationale: item.Rationale || item.rationale,
        }));

        allQuestions.push(...cleanQuestions);
      }
    }


    const randomQuestions = shuffle(allQuestions).slice(0, parseInt(noOfQuestions, 10));

    return res.status(200).json({
      status: 'success',
      questions: randomQuestions,
    });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.put('/UpdateExamResult/:userId/:examId',authMiddleware, async (req, res) => {
  try {
    const { userId, examId } = req.params;
    const { resultData,timezone } = req.body;

    // Validate required fields
    if (!resultData) {
      return res.status(400).json({
        error: 'Missing required fields: resultData',
      });
    }

    if (!userId || !examId) {
      return res.status(400).json({
        error: 'Missing required parameters: userId and examId',
      });
    }
    const USER_TZ = timezone || 'UTC';
    const nowParts = getNowPartsInTZ(USER_TZ);
    const Currentnow = `${nowParts.year}-${String(nowParts.month).padStart(2,'0')}-${String(nowParts.day).padStart(2,'0')}T${String(nowParts.hour).padStart(2,'0')}:${String(nowParts.minute).padStart(2,'0')}:${String(nowParts.second).padStart(2,'0')}`;

    const dataToStore = trimExamPayloadToFit(resultData, resultData.status || '');

    const updateItem = {
      ...dataToStore,
      userId,
      examId,
      createdAt: Currentnow,
    };

    await dynamoDbClient.send(new PutItemCommand({
      TableName: 'Nurse-ExamResults',
      Item: marshall(updateItem, { removeUndefinedValues: true }),
      ReturnValues: 'ALL_OLD',
    }));

    res.status(200).json({
      success: true,
      message: 'Exam result updated successfully',
      examId: examId,
      data: updateItem,
    });

  } catch (error) {
    res.status(500).json({
      error: 'Failed to update exam result',
      details: error.message,
    });
  }
});


router.get('/getExamResult',authMiddleware, async (req, res) => {
  try {
    const { userId, examId } = req.query;
    if (!userId || !examId) {
      return res.status(400).json({
        message: 'Missing required parameters: userId and examId are required',
      });
    }

    const result = await dynamoDbClient.send(new QueryCommand({
      TableName: 'Nurse-ExamResults',
      KeyConditionExpression: 'userId = :userId AND examId = :examId',
      ExpressionAttributeValues: marshall({
        ':userId': userId,
        ':examId': examId,
      }, { removeUndefinedValues: true }),
      ConsistentRead: false,
    }));

    if (!result.Items || result.Items.length === 0) {
      return res.status(404).json({
        message: 'Exam result not found',
        userId,
        examId,
      });
    }

    const examResult = unmarshall(result.Items[0]);
    res.status(200).json({ success: true, data: examResult });

  } catch (error) {
    res.status(500).json({
      details: error.message,
      error: 'Failed to retrieve exam result',
    });
  }
});

router.get('/getUserExamResults/:userId',authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;
    const { limit = 20, lastEvaluatedKey } = req.query || {};
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);

    // Table sort key is examId (UUID), so Query order is not by createdAt.
    // For first page we fetch multiple pages (up to 150 items) then sort by createdAt.
    const maxFetch = lastEvaluatedKey ? limitNum : Math.min(150, Math.max(limitNum * 5, 50));
    let allItems = [];
    let lastKey = lastEvaluatedKey ? JSON.parse(lastEvaluatedKey) : null;

    do {
      const params = {
        TableName: 'Nurse-ExamResults',
        KeyConditionExpression: 'userId = :userId',
        ExpressionAttributeValues: marshall({ ':userId': userId }),
        Limit: Math.min(100, maxFetch - allItems.length),
        ScanIndexForward: false,
        ConsistentRead: false,
      };
      if (lastKey) {
        params.ExclusiveStartKey = marshall(lastKey);
      }

      const result = await dynamoDbClient.send(new QueryCommand(params));
      const batch = result.Items ? result.Items.map(item => unmarshall(item)) : [];
      allItems = allItems.concat(batch);
      lastKey = result.LastEvaluatedKey ? unmarshall(result.LastEvaluatedKey) : null;

      if (lastEvaluatedKey) break; // pagination: only one request
      if (batch.length === 0 || allItems.length >= maxFetch) break;
    } while (lastKey);

    // Sort by createdAt descending (newest first)
    allItems.sort((a, b) => {
      const dateA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const dateB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return dateB - dateA;
    });

    const hasMore = !!lastKey;
    const data = allItems.slice(0, limitNum);

    res.status(200).json({
      success: true,
      data,
      pagination: {
        hasMore,
        lastEvaluatedKey: lastKey ? JSON.stringify(lastKey) : null,
      },
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      data: [],
      pagination: { hasMore: false, lastEvaluatedKey: null },
      details: error.message,
      error: 'Failed to retrieve user exam results',
    });
  }
});


router.post('/StoreExamResult',authMiddleware, rateLimiter, async (req, res) => {
  try {
    const { resultData, timezone} = req.body;

    if (!resultData) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields',
      });
    }

    const examId = uuidv4();
    const userId = resultData.userId || req.user?._id;
    if (!userId) {
      return res.status(400).json({
        success: false,
        message: 'Missing userId in resultData or user not authenticated',
      });
    }

    const USER_TZ = timezone || 'UTC';
    const nowParts = getNowPartsInTZ(USER_TZ);
    const Currentnow = `${nowParts.year}-${String(nowParts.month).padStart(2,'0')}-${String(nowParts.day).padStart(2,'0')}T${String(nowParts.hour).padStart(2,'0')}:${String(nowParts.minute).padStart(2,'0')}:${String(nowParts.second).padStart(2,'0')}`;

    const dataToStore = trimExamPayloadToFit(resultData, resultData.status || '');

    // Prepare result item: ensure userId and examId for DynamoDB query
    const resultItem = {
        examId,
        ...dataToStore,
        createdAt: Currentnow,
        userId: String(userId), // set last so it is never overwritten by resultData
    };

    // Store in DynamoDB
    await dynamoDbClient.send(new PutItemCommand({
        TableName: 'Nurse-ExamResults',
        Item: marshall(resultItem, { removeUndefinedValues: true }),
        ConditionExpression: 'attribute_not_exists(examId)', // Prevent overwrites
    }));

if(resultItem.status !== 'Suspended'){
    // ✅ CALL METRICS UPDATE API AFTER SUCCESSFUL EXAM STORAGE
    try {
      await updateMetricsAfterExam(resultItem);
    } catch (metricsError) {

    }
}

    res.status(200).json({
      success: true,
      examId,
      message: 'Exam result stored successfully',
    });

  } catch (error) {
    if (error.name === 'ConditionalCheckFailedException') {
      return res.status(409).json({
        success: false,
        details: error.message,
        message: 'Exam result already exists for this user and exam',
      });
    }
    return res.status(500).json({
      success: false,
      details: error.message,
      error: 'Failed to store exam result',
      message: error.message || 'Failed to store exam result',
    });
  }
});

async function updateMetricsAfterExam(examResult) {
  const metricsPayload = {
    userId: examResult.userId,
    percentage: examResult.percentage, // Overall percentage (0%)
    categoryStats: examResult.categoryStats, // Array with subcategories
    createdAt: examResult.createdAt,
    examId: examResult.examId,
    type: examResult.type, // 'module', 'course', or 'nclex'
    timeSpent: examResult.timeSpent, // 300 seconds
    results: examResult.results, // Array of questions with subcategory info
  };

  // Call your metrics update service
  await metricsUpdateService.updateMetricsAfterExam(metricsPayload);
}


router.post('/ReplaceExamResult/:userId/:examId',authMiddleware, async (req, res) => {
  try {
    const { userId, examId } = req.params;
    const { resultData,timezone } = req.body;

    // Validate required fields
    if (!resultData) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields: resultData',
      });
    }

    if (!userId || !examId) {
      return res.status(400).json({
        success: false,
        message: 'Missing required parameters: userId and examId',
      });
    }

    // Step 1: First, delete the existing exam result
    try {
      await dynamoDbClient.send(new DeleteItemCommand({
        TableName: 'Nurse-ExamResults',
        Key: marshall({
          userId: userId,
          examId: examId,
        }),
        // Optional: Ensure we only delete if it exists
        ConditionExpression: 'attribute_exists(userId) AND attribute_exists(examId)',
      }));
    } catch (deleteError) {
      if (deleteError.name === 'ConditionalCheckFailedException') {
        console.log('No existing exam result found');
      } else {
        throw deleteError;
      }
    }
    const USER_TZ = timezone || 'UTC';
    const nowParts = getNowPartsInTZ(USER_TZ);
    const Currentnow = `${nowParts.year}-${String(nowParts.month).padStart(2,'0')}-${String(nowParts.day).padStart(2,'0')}T${String(nowParts.hour).padStart(2,'0')}:${String(nowParts.minute).padStart(2,'0')}:${String(nowParts.second).padStart(2,'0')}`;

    const dataToStore = trimExamPayloadToFit(resultData, resultData.status || '');

    const resultItem = {
      ...dataToStore,
      userId: String(userId),
      examId,
      createdAt: Currentnow,
    };

    await dynamoDbClient.send(new PutItemCommand({
      TableName: 'Nurse-ExamResults',
      Item: marshall(resultItem, { removeUndefinedValues: true }),
    }));

    if(resultItem.status !== 'Suspended'){
      // ✅ CALL METRICS UPDATE API AFTER SUCCESSFUL EXAM STORAGE
      try {
        await updateMetricsAfterExam(resultItem);
      } catch (metricsError) {
        console.error('Metrics update failed but exam was stored:', metricsError);
        // Don't fail the request if metrics update fails
      }
  }

    res.status(200).json({
      success: true,
      examId,
      message: 'Exam result replaced successfully',
      data: resultItem,
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      error: 'Failed to replace exam result',
      details: error.message,
    });
  }
});



router.get('/knowledgeCompetence/:userId',authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;
    const {
      module = 'Module Mastery',
      period = 'weekly',
    } = req.query;

    const result = await dynamoDbDocument.get({
      TableName: 'Nurse-userMetrics',
      Key: {
        PK: `USER#${userId}`,
        SK: 'METRICS#SUMMARY',
      },
    });

    if (!result.Item) {
      return res.status(404).json({ error: 'Metrics not found' });
    }

    const MetricsData = formatKnowledgeCompetenceDetails(result.Item, module, period);
    res.status(200).json({
      success: true,
      MetricsData,
    });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});


function getCurrentMonthKey() {
  const now = new Date();
  const year = now.getFullYear();
  const month = (now.getMonth() + 1).toString().padStart(2, '0');
  return `${year}-${month}`;
}


router.get('/dashboardData/:userId', authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;
    const {
      module = 'Module Mastery',
      period = 'weekly',
      timeRange = 'current',
      startDate, // New: custom start date (YYYY-MM-DD)
      endDate,    // New: custom end date (YYYY-MM-DD)
    } = req.query;

    const result = await dynamoDbDocument.get({
      TableName: 'Nurse-userMetrics',
      Key: {
        PK: `USER#${userId}`,
        SK: 'METRICS#SUMMARY',
      },
    });

    const metricsItem = result.Item || { modules: {} };

    // If custom dates are provided, override the period and timeRange
    let dashboardData;
    if (startDate && endDate) {
      dashboardData = formatDashboardDataWithCustomRange(
        metricsItem,
        module,
        startDate,
        endDate
      );
    } else {
      dashboardData = formatDashboardData(metricsItem, module, period, timeRange);
    }

    res.status(200).json({
      success: true,
      dashboardData,
    });
  } catch (error) {
    console.error('Error in dashboardData:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/dashboardData/custom/:userId', authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;
    const {
      module = 'Module Mastery',
      startDate,
      endDate,
    } = req.query;

    if (!startDate || !endDate) {
      return res.status(400).json({ error: 'startDate and endDate are required' });
    }

    const result = await dynamoDbDocument.get({
      TableName: 'Nurse-userMetrics',
      Key: {
        PK: `USER#${userId}`,
        SK: 'METRICS#SUMMARY',
      },
    });

    const dashboardData = formatDashboardDataWithCustomRange(
      result.Item || { modules: {} },
      module,
      startDate,
      endDate
    );

    res.status(200).json({
      success: true,
      dashboardData,
    });
  } catch (error) {
    console.error('Error in custom dashboardData:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

function formatDashboardData(metrics, module, period, timeRange) {
  const moduleData = metrics.modules?.[module] || {};
  const kc = moduleData.knowledgeCompetence || {};
  let graphData = [];

  switch (period) {
    case 'monthly':
      graphData = getMonthlyGraphData(kc.monthly);
      break;

    case 'yearly':
      graphData = getYearlyDashGraphData(kc.yearly);
      break;

    case 'custom':
      // This will be handled by the new function
      graphData = [];
      break;

    default: // weekly
      graphData = getWeeklyGraphData(kc.weekly, timeRange);
  }
  // ALWAYS return weekly graph data (Monday to Sunday)
  // const graphData = getWeeklyGraphData(kc.weekly, timeRange);

  // Calculate metrics based on module type and period
  let knowledgeCompetence, subjectMastery, questionBankProgress, timeManagement, nclexReadiness;

  if (module === 'NCLEX Ready') {
    // NCLEX Ready metrics - use period-specific data
    knowledgeCompetence = getPeriodPercentage(kc, period) || 0;
    subjectMastery = calculateOverallSubjectMastery(moduleData.subjectMastery, period);
    questionBankProgress = moduleData.questionBankProgress?.overall?.percentage || 0;
    timeManagement = moduleData.timeManagement?.overall?.displayTime || '0h 0m';
    nclexReadiness = moduleData.nclexReadiness?.overall?.readinessPercentage || 0;
  } else {
    // Module Mastery and Course Complete metrics - use period-specific data
    knowledgeCompetence = getPeriodPercentage(kc, period) || 0;
    subjectMastery = calculateOverallSubjectMastery(moduleData.subjectMastery, period);
    questionBankProgress = moduleData.questionBankProgress?.overall?.percentage || 0;
    timeManagement = null;
    nclexReadiness = null;
  }

  return {
    module,
    period,
    timeRange,
    graphData, // Always weekly format
    metrics: {
      knowledgeCompetence,
      subjectMastery,
      questionBankProgress,
    },
    // NCLEX Ready specific metrics
    ...(module === 'NCLEX Ready' && {
      nclexReadiness,
      timeManagement,
    }),
  };
}

function getWeeklyGraphData(weeklyData, timeRange) {
  const weeks = Object.keys(weeklyData || {}).sort();
  if (weeks.length === 0) {return getEmptyWeekData();}

  let targetWeeks = [];
  if (timeRange === 'current') {
    targetWeeks = [weeks[weeks.length - 1]];
  } else if (timeRange === 'previous') {
    targetWeeks = weeks.length > 1 ? [weeks[weeks.length - 2]] : [];
  } else {
    targetWeeks = weeks.slice(-6);
  }

  if (timeRange === 'all' || timeRange === 'previous') {
    // Return weekly averages
    return targetWeeks.map(weekKey => {
      const weekData = weeklyData[weekKey];
      return {
        day: `Week ${weekKey.split('-W')[1]}`,
        percentage: weekData?.avgPercentage || 0,
        date: weekKey,
      };
    });
  } else {
    // Return daily data for current week
    const currentWeekKey = targetWeeks[0];
    const weekData = weeklyData[currentWeekKey]?.days || {};

    const orderedDays = [
      { key: '1', label: 'Mon' },
      { key: '2', label: 'Tue' },
      { key: '3', label: 'Wed' },
      { key: '4', label: 'Thu' },
      { key: '5', label: 'Fri' },
      { key: '6', label: 'Sat' },
      { key: '0', label: 'Sun' },
    ];

    return orderedDays.map(({ key, label }) => {
      const dayData = weekData[key] || { avgPercentage: 0 };
      return {
        day: label,
        percentage: dayData.avgPercentage,
        date: `${currentWeekKey}-${key}`,
      };
    });
  }
}

function getMonthlyGraphData(monthlyData = {}) {
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                      'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  const currentYear = new Date().getFullYear();

  return monthNames.map((monthName, index) => {
    const month = String(index + 1).padStart(2, '0');
    const key = `${currentYear}-${month}`;

    return {
      day: monthName,
      percentage: monthlyData?.[key]?.avgPercentage || 0,
      date: key,
    };
  });
}



function getYearlyGraphData(yearlyData, timeRange) {
  const years = Object.keys(yearlyData).sort();
  if (years.length === 0) {return [];}

  let targetYears = [];
  if (timeRange === 'current') {
    targetYears = [years[years.length - 1]];
  } else if (timeRange === 'previous') {
    targetYears = years.length > 1 ? [years[years.length - 2]] : [];
  } else {
    targetYears = years;
  }

  return targetYears.map(yearKey => {
    const yearData = yearlyData[yearKey];
    return {
      day: yearKey, // Changed from 'label' to 'day' for frontend compatibility
      percentage: yearData?.avgPercentage || 0,
      date: yearKey,
    };
  });
}

function getYearlyDashGraphData(yearlyData = {}) {
  const currentYear = new Date().getFullYear();
  const years = [];

  for (let i = 4; i >= 0; i--) {
    years.push(currentYear - i);
  }

  return years.map(year => ({
    day: year.toString(),     // short & clean
    percentage: yearlyData[year]?.avgPercentage || 0,
    date: year,
  }));
}


function getPeriodPercentage(kc, period) {
  if (period === 'weekly') {
    const currentWeekKey = getCurrentWeekKey();
    return kc.weekly?.[currentWeekKey]?.avgPercentage || kc.overall?.avgPercentage || 0;
  } else if (period === 'monthly') {
    const currentMonthKey = getCurrentMonthKey();
    return kc.monthly?.[currentMonthKey]?.avgPercentage || kc.overall?.avgPercentage || 0;
  } else if (period === 'yearly') {
    const currentYear = new Date().getFullYear().toString();
    return kc.yearly?.[currentYear]?.avgPercentage || kc.overall?.avgPercentage || 0;
  }
  return kc.overall?.avgPercentage || 0;
}
function calculateOverallSubjectMastery(subjectMastery, period) {
  let dataToUse = subjectMastery?.overall || {};

  if (period === 'weekly') {
    const currentWeekKey = getCurrentWeekKey();
    dataToUse = subjectMastery.weekly?.[currentWeekKey] || subjectMastery.overall || {};
  } else if (period === 'monthly') {
    const currentMonthKey = getCurrentMonthKey();
    dataToUse = subjectMastery.monthly?.[currentMonthKey] || subjectMastery.overall || {};
  } else if (period === 'yearly') {
    const currentYear = new Date().getFullYear().toString();
    dataToUse = subjectMastery.yearly?.[currentYear] || subjectMastery.overall || {};
  }

  const percentages = Object.values(dataToUse)
    .map(cat => {
      if (cat.avgPercentage !== undefined) {
        return cat.avgPercentage;
      } else if (cat.subTopics) {
        return cat.avgPercentage || 0;
      }
      return 0;
    })
    .filter(p => p > 0);

  if (percentages.length === 0) {return 0;}
  return Math.round(percentages.reduce((sum, p) => sum + p, 0) / percentages.length);
}

// Helper function to get current week key
function getCurrentWeekKey() {
  const now = new Date();
  const year = now.getFullYear();
  const week = getWeekNumber(now);
  return `${year}-W${week.toString().padStart(2, '0')}`;
}

function getWeekNumber(date) {
  const firstDayOfYear = new Date(date.getFullYear(), 0, 1);
  const pastDaysOfYear = (date.getTime() - firstDayOfYear.getTime()) / 86400000;
  return Math.ceil((pastDaysOfYear + firstDayOfYear.getDay() + 1) / 7);
}


router.get('/subject-mastery/:userId',authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;
    const {
      module = 'Module Mastery',
      period = 'weekly',
    } = req.query;
    const result = await dynamoDbDocument.get({
      TableName: 'Nurse-userMetrics',
      Key: {
        PK: `USER#${userId}`,
        SK: 'METRICS#SUMMARY',
      },
    });

    if (!result.Item) {
      return res.status(404).json({ error: 'Metrics not found for user' });
    }

    const MetricsData = formatSubjectMasteryDetails(result.Item, module, period);

    res.status(200).json({
      success: true,
      MetricsData,
    });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

function formatSubjectMasteryDetails(metrics, module, period) {
  try {
    // Check if modules exist
    if (!metrics.modules) {
      return {
        grandPerformance: 0,
        categories: [],
      };
    }

    // Check if specific module exists
    const moduleData = metrics.modules[module];
    if (!moduleData) {
      return {
        grandPerformance: 0,
        categories: [],
      };
    }

    // Check if subjectMastery exists
    const sm = moduleData.subjectMastery;
    if (!sm) {
      return {
        grandPerformance: 0,
        categories: [],
      };
    }

    let dataToUse = {};

    // Get data based on period
    if (period === 'weekly') {
      const currentWeekKey = getCurrentWeekKey();
      dataToUse = sm.weekly?.[currentWeekKey] || sm.overall || {};
    } else if (period === 'monthly') {
      const currentMonthKey = getCurrentMonthKey();
      dataToUse = sm.monthly?.[currentMonthKey] || sm.overall || {};
    } else if (period === 'yearly') {
      const currentYear = new Date().getFullYear().toString();
      dataToUse = sm.yearly?.[currentYear] || sm.overall || {};
    } else {
      dataToUse = sm.overall || {};
    }

    const categories = [];
    let totalPercentage = 0;
    let categoryCount = 0;

    // Process each main category
    Object.entries(dataToUse).forEach(([category, categoryData]) => {
      if (categoryData && typeof categoryData === 'object') {
        const mainCategory = {
          name: category,
          percentage: categoryData.avgPercentage || 0,
          isMainTopic: true,
          subtopics: [],
        };

        // Add main category percentage to total
        if (mainCategory.percentage > 0) {
          totalPercentage += mainCategory.percentage;
          categoryCount++;
        }

        // Process subtopics if they exist (for Module Mastery)
        if (module === 'Module Mastery' && categoryData.subTopics) {
          Object.entries(categoryData.subTopics).forEach(([subTopic, subTopicData]) => {
            if (subTopicData && typeof subTopicData.avgPercentage === 'number') {
              mainCategory.subtopics.push({
                name: subTopic,
                percentage: subTopicData.avgPercentage,
                isMainTopic: false,
              });
            }
          });
        }

        categories.push(mainCategory);
      }
    });

    // Calculate grand performance
    const grandPerformance = categoryCount > 0
      ? Math.round(totalPercentage / categoryCount)
      : 0;

    // Sort categories by percentage (highest first)
    categories.sort((a, b) => b.percentage - a.percentage);

    const result = {
      grandPerformance,
      categories,
    };

    return result;
  } catch (error) {
    return {
      grandPerformance: 0,
      categories: [],
    };
  }
}



router.get('/question-bank-progress/:userId',authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;
    const {
      module = 'Module Mastery',
      period = 'weekly',
    } = req.query;
    const result = await dynamoDbDocument.get({
      TableName: 'Nurse-userMetrics',
      Key: {
        PK: `USER#${userId}`,
        SK: 'METRICS#SUMMARY',
      },
    });

    if (!result.Item) {
      return res.status(404).json({ error: 'Metrics not found for user' });
    }

    const MetricsData = formatQuestionBankProgress(result.Item, module, period);

    res.status(200).json({
      success: true,
      MetricsData,
    });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

function formatQuestionBankProgress(metrics, module, period) {
  try {
    // Check if modules exist
    if (!metrics.modules) {
      return {
        overallProgress: 0,
        categories: [],
      };
    }

    // Check if specific module exists
    const moduleData = metrics.modules[module];
    if (!moduleData || !moduleData.questionBankProgress) {
      return {
        overallProgress: 0,
        categories: [],
      };
    }

    const qbp = moduleData.questionBankProgress;
    const categories = [];

    // Get overall progress
    const overallProgress = qbp.overall?.percentage || 0;

    // Process categories based on module type
    if (module === 'Module Mastery' && qbp.bySubTopic) {
      // Group subtopics by main category
      const mainCategories = {};

      Object.entries(qbp.bySubTopic).forEach(([subTopic, progressData]) => {
        // Find which main category this subtopic belongs to
        const mainCategory = findMainCategoryForSubTopic(subTopic);

        if (!mainCategories[mainCategory]) {
          mainCategories[mainCategory] = {
            name: mainCategory,
            percentage: 0,
            isMainTopic: true,
            subtopics: [],
            totalQuestions: 0,
            attemptedQuestions: 0,
          };
        }

        mainCategories[mainCategory].subtopics.push({
          name: subTopic,
          percentage: progressData.percentage || 0,
          isMainTopic: false,
          totalQuestions: progressData.totalQuestions || 0,
          attemptedQuestions: progressData.attemptedQuestions || 0,
        });

        // Update main category totals
        mainCategories[mainCategory].totalQuestions += progressData.totalQuestions || 0;
        mainCategories[mainCategory].attemptedQuestions += progressData.attemptedQuestions || 0;
      });

      // Calculate main category percentages
      Object.values(mainCategories).forEach(category => {
        if (category.totalQuestions > 0) {
          category.percentage = Math.round((category.attemptedQuestions / category.totalQuestions) * 100);
        }
        categories.push(category);
      });

    } else if ((module === 'Course Complete' && qbp.byTopic) || (module === 'NCLEX Ready' && qbp.byCategory)) {
      const topicData = qbp.byTopic || qbp.byCategory || {};

      Object.entries(topicData).forEach(([topic, progressData]) => {
        categories.push({
          name: topic,
          percentage: progressData.percentage || 0,
          isMainTopic: true,
          totalQuestions: progressData.totalQuestions || 0,
          attemptedQuestions: progressData.attemptedQuestions || 0,
        });
      });
    }

    // Sort categories by percentage (highest first)
    categories.sort((a, b) => b.percentage - a.percentage);

    return {
      overallProgress,
      categories,
    };
  } catch (error) {
    return {
      overallProgress: 0,
      categories: [],
    };
  }
}

// Helper function to map subtopics to main categories
function findMainCategoryForSubTopic(subTopic) {

  const categoryMapping = {
    // Fundamentals
    'ABG': 'Fundamentals',
    'ABO Blood Group': 'Fundamentals',
    'Basic EHG Concept': 'Fundamentals',
    'Dosage Calculation': 'Fundamentals',
    'IV Fluid': 'Fundamentals',
    'Electrolyte Imbalance': 'Fundamentals',
    'LAB': 'Fundamentals',

    // Holistic Health Assessment
    'Head-To-Toe Assessment': 'Holistic Health Assessment',
    'Head-To-Toe Assessment Template': 'Holistic Health Assessment',
    'Cranial Nerve': 'Holistic Health Assessment',

    // Pharmacology subtopics
    'Antimicrobials': 'Pharmacology',
    'Antilipidemics': 'Pharmacology',
    'Hematopoietic Medications': 'Pharmacology',
    'ANS Overview': 'Pharmacology',
    'Adrenergic Agonist Medications': 'Pharmacology',
    'Adrenergic Antagonist Medications': 'Pharmacology',
    'PSNS Overview + Cholinergic Medications': 'Pharmacology',
    'Anticholinergic': 'Pharmacology',
    'Medication Therapy for Hypertension': 'Pharmacology',
    'Medication Therapy for Heart Failure': 'Pharmacology',
    'Antidysrhythmic Medications': 'Pharmacology',
    'Medication Therapy for Angina': 'Pharmacology',
    'Medication Therapy for Fluid Volume Excess': 'Pharmacology',

    //Mental Health Nursing
    'Anxiety Disorders & OCD':'Mental Health Nursing',
    'Bipolar Mood Disorders':'Mental Health Nursing',
    'Childhood & Neurodevelopmetal Disorders':'Mental Health Nursing',
    'Defense Mechanisms':'Mental Health Nursing',
    'Eating Disorders':'Mental Health Nursing',
    'Major Depressive Disorders':'Mental Health Nursing',
    'Personality Disorders':'Mental Health Nursing',
    'Schizophrenia Spectrum Disorders':'Mental Health Nursing',
    'Substance use Disorders':'Mental Health Nursing',
    'Trauma & Stressor-Related & Dissociative Disorders':'Mental Health Nursing',

    //Maternity
    'Abruptio Placentae': 'Maternity',
    'Electronic Fetal Heart Rate Monitoring': 'Maternity',
    'Fetal Growth & Development': 'Maternity',
    'Signs Of Pregnancy': 'Maternity',
    'Measuring Fundal Height': 'Maternity',
    'Gestational Diabetes Mellitus': 'Maternity',
    'Labor & Delivery': 'Maternity',
    'Medication Used During Labor & Delivery': 'Maternity',
    'Newborn': 'Maternity',
    'Newborn Complications': 'Maternity',
    'Placental Previa': 'Maternity',
    'Postpartum': 'Maternity',
    'Preeclampsia': 'Maternity',
    'Pregnancy Terminology': 'Maternity',
    'RH Incompatibility In Pregnancy': 'Maternity',

    'Infant': 'Pediatrics',
    'Toddler': 'Pediatrics',
    'Preschool': 'Pediatrics',
    'School age': 'Pediatrics',
    'Adolescence': 'Pediatrics',
    'Cardia Disorders': 'Pediatrics',
    'Genitourinary (GU) Disorder': 'Pediatrics',
    'Neurological Disorder': 'Pediatrics',
    'Respiratory Disorder': 'Pediatrics',

    'Altered Immunity Disorders': 'MED-SURG 1&2',
    'Cardiac Disorders': 'MED-SURG 1&2',
    'Endocrine Disorders': 'MED-SURG 1&2',
    'Gastrointestinal Disorders': 'MED-SURG 1&2',
    'Hemodynamic Monitoring': 'MED-SURG 1&2',
    'Musculoskeletal Disorder': 'MED-SURG 1&2',
    'Neurologic Disorder': 'MED-SURG 1&2',
    'Pacemakers': 'MED-SURG 1&2',
    'Pulmonary Disorders': 'MED-SURG 1&2',
    'Sepsis': 'MED-SURG 1&2',
    'Sexually Transmitted Infections': 'MED-SURG 1&2',
    'Shock': 'MED-SURG 1&2',
    'Trauma': 'MED-SURG 1&2',
    'Transplant Rejection': 'MED-SURG 1&2',



    // Add mappings for other categories as needed
  };

  return categoryMapping[subTopic] || 'Other';
}


// Knowledge Competency API
router.get('/course-knowledge-competency/:userId',authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;
    const { period = 'weekly' } = req.query;

    const result = await dynamoDbDocument.get({
      TableName: 'Nurse-userMetrics',
      Key: {
        PK: `USER#${userId}`,
        SK: 'METRICS#SUMMARY',
      },
    });

    if (!result.Item) {
      return res.status(404).json({ error: 'Metrics not found for user' });
    }

    const metricsData = formatKnowledgeCompetency(result.Item, period);

    res.status(200).json({
      success: true,
      metricsData,
    });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Course Competency API
router.get('/course-competency/:userId',authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;
    const { period = 'weekly' } = req.query;

    const result = await dynamoDbDocument.get({
      TableName: 'Nurse-userMetrics',
      Key: {
        PK: `USER#${userId}`,
        SK: 'METRICS#SUMMARY',
      },
    });

    if (!result.Item) {
      return res.status(404).json({ error: 'Metrics not found for user' });
    }

    const metricsData = formatCourseCompetency(result.Item, period);

    res.status(200).json({
      success: true,
      metricsData,
    });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Question Bank Progress API
router.get('/course-question-bank/:userId',authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;
    const { period = 'weekly' } = req.query;

    const result = await dynamoDbDocument.get({
      TableName: 'Nurse-userMetrics',
      Key: {
        PK: `USER#${userId}`,
        SK: 'METRICS#SUMMARY',
      },
    });

    if (!result.Item) {
      return res.status(404).json({ error: 'Metrics not found for user' });
    }

    const metricsData = formatCourseQuestionBank(result.Item, period);

    res.status(200).json({
      success: true,
      metricsData,
    });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});



function formatKnowledgeCompetency(metrics, period) {
  try {
    const moduleData = metrics.modules?.['Course Complete'];
    if (!moduleData) {
      return {
        overallPercentage: 0,
        graphData: [],
      };
    }

    const kc = moduleData.knowledgeCompetence || {};
    let overallPercentage = 0;
    let graphData = [];

    if (period === 'weekly') {
      // Weekly: Show Monday to Sunday
      const currentWeekKey = getCurrentWeekKey();
      const weekData = kc.weekly?.[currentWeekKey];
      overallPercentage = weekData?.avgPercentage || kc.overall?.avgPercentage || 0;

      graphData = getWeeklyGraphData(kc.weekly);

    } else if (period === 'monthly') {
      // Monthly: Show January to December
      const monthlyData = kc.monthly || {};
      overallPercentage = kc.overall?.avgPercentage || 0;

      graphData = getMonthlyGraphData(monthlyData);

    } else if (period === 'yearly') {
      // Yearly: Show years
      const yearlyData = kc.yearly || {};
      overallPercentage = kc.overall?.avgPercentage || 0;

      graphData = getYearlyGraphData(yearlyData);
    }

    return {
      overallPercentage,
      graphData,
    };
  } catch (error) {
    return {
      overallPercentage: 0,
      graphData: [],
    };
  }
}

function formatCourseCompetency(metrics, period) {
  try {
    const moduleData = metrics.modules?.['Course Complete'];
    if (!moduleData) {
      return {
        overallPercentage: 0,
        categories: [],
      };
    }

    const sm = moduleData.subjectMastery || {};
    let overallPercentage = 0;
    let categories = [];

    if (period === 'weekly') {
      const currentWeekKey = getCurrentWeekKey();
      const weeklyData = sm.weekly?.[currentWeekKey] || {};
      categories = getCategoriesFromData(weeklyData);

    } else if (period === 'monthly') {
      const currentMonthKey = getCurrentMonthKey();
      const monthlyData = sm.monthly?.[currentMonthKey] || {};
      categories = getCategoriesFromData(monthlyData);

    } else if (period === 'yearly') {
      const currentYear = new Date().getFullYear().toString();
      const yearlyData = sm.yearly?.[currentYear] || {};
      categories = getCategoriesFromData(yearlyData);
    }

    // If no period-specific data, use overall
    if (categories.length === 0) {
      categories = getCategoriesFromData(sm.overall || {});
    }

    // Calculate overall average
    const validPercentages = categories.map(cat => cat.percentage).filter(p => p > 0);
    overallPercentage = validPercentages.length > 0
      ? Math.round(validPercentages.reduce((sum, p) => sum + p, 0) / validPercentages.length)
      : 0;

    return {
      overallPercentage,
      categories,
    };
  } catch (error) {
    return {
      overallPercentage: 0,
      categories: [],
    };
  }
}

function formatCourseQuestionBank(metrics, period) {
  try {
    const moduleData = metrics.modules?.['Course Complete'];
    if (!moduleData || !moduleData.questionBankProgress) {
      return {
        overallPercentage: 0,
        categories: [],
      };
    }

    const qbp = moduleData.questionBankProgress;

    // Overall progress doesn't change with period
    const overallPercentage = qbp.overall?.percentage || 0;

    // Categories from byTopic (main topics)
    const categories = [];
    if (qbp.byTopic) {
      Object.entries(qbp.byTopic).forEach(([topic, progressData]) => {
        categories.push({
          name: topic,
          percentage: progressData.percentage || 0,
          attemptedQuestions: progressData.attemptedQuestions || 0,
          totalQuestions: progressData.totalQuestions || 0,
        });
      });
    }

    // Sort by percentage (highest first)
    categories.sort((a, b) => b.percentage - a.percentage);

    return {
      overallPercentage,
      categories,
    };
  } catch (error) {
    return {
      overallPercentage: 0,
      categories: [],
    };
  }
}



function getCategoriesFromData(data) {
  const categories = [];
  Object.entries(data).forEach(([category, categoryData]) => {
    if (categoryData && typeof categoryData.avgPercentage === 'number') {
      categories.push({
        name: category,
        percentage: categoryData.avgPercentage,
      });
    }
  });

  // Sort by percentage (highest first)
  categories.sort((a, b) => b.percentage - a.percentage);

  return categories;
}

function getEmptyWeekData() {
  return [
    { day: 'Mon', percentage: 0 },
    { day: 'Tue', percentage: 0 },
    { day: 'Wed', percentage: 0 },
    { day: 'Thu', percentage: 0 },
    { day: 'Fri', percentage: 0 },
    { day: 'Sat', percentage: 0 },
    { day: 'Sun', percentage: 0 },
  ];
}

function getNowPartsInTZ(timeZone) {
  const df = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const parts = df.formatToParts(new Date());
  const map = {};
  for (const p of parts) {map[p.type] = p.value;}

  return {
    year: parseInt(map.year, 10),
    month: parseInt(map.month, 10),
    day: parseInt(map.day, 10),
    hour: parseInt(map.hour, 10),
    minute: parseInt(map.minute, 10),
    second: parseInt(map.second, 10),
  };
}

function getWeekRange(startDate, endDate) {
  const weekData = {};
  const current = new Date(startDate);
  const end = new Date(endDate);

  // Generate week key (e.g., "2025-W05" for the week containing Feb 1-7)
  const year = current.getFullYear();
  const weekNumber = getWeekNumber(current);
  const weekKey = `${year}-W${weekNumber.toString().padStart(2, '0')}`;

  // Get day of week (0=Sunday, 1=Monday, etc.)
  // We need to map to your system where Monday=1, Tuesday=2, etc.
  const daysMap = {
    0: '0', // Sunday
    1: '1', // Monday
    2: '2', // Tuesday
    3: '3', // Wednesday
    4: '4', // Thursday
    5: '5', // Friday
    6: '6',  // Saturday
  };

  return {
    weekKey,
    days: Array.from({length: 7}, (_, i) => {
      const dayDate = new Date(startDate);
      dayDate.setDate(dayDate.getDate() + i);
      const dayOfWeek = dayDate.getDay();
      return {
        date: dayDate.toISOString().split('T')[0],
        dayKey: daysMap[dayOfWeek],
      };
    }),
  };
}



function formatDashboardDataWithCustomRange(metrics, module, startDate, endDate) {
  const moduleData = metrics.modules?.[module] || {};
  const kc = moduleData.knowledgeCompetence || {};

  // Calculate the week range based on custom dates
  const weekRange = getWeekRange(startDate, endDate);

  // Get weekly data for the calculated week key
  const weekData = kc.weekly?.[weekRange.weekKey] || {};

  // Build graph data for each day in the custom range
  const graphData = weekRange.days.map(day => {
    const dayData = weekData.days?.[day.dayKey] || {};
    const date = new Date(day.date);
    const dayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

    return {
      day: dayLabels[date.getDay()],
      percentage: dayData.avgPercentage || 0,
      date: day.date,
    };
  });

  // Calculate metrics for the custom week
  const weeklyData = kc.weekly || {};
  let knowledgeCompetence = 0;
  let totalPercentage = 0;
  let weekCount = 0;

  // Calculate average for the specific week
  if (weekData.avgPercentage) {
    knowledgeCompetence = weekData.avgPercentage;
  } else if (Object.keys(weeklyData).length > 0) {
    // Fallback: average of all weeks
    Object.values(weeklyData).forEach(week => {
      if (week.avgPercentage) {
        totalPercentage += week.avgPercentage;
        weekCount++;
      }
    });
    knowledgeCompetence = weekCount > 0 ? Math.round(totalPercentage / weekCount) : 0;
  }

  // Calculate subject mastery for the custom week
  const subjectMastery = calculateSubjectMasteryForWeek(
    moduleData.subjectMastery,
    weekRange.weekKey
  );

  // Question bank progress (doesn't depend on date range)
  const questionBankProgress = moduleData.questionBankProgress?.overall?.percentage || 0;

  const result = {
    module,
    period: 'custom',
    timeRange: `${startDate} to ${endDate}`,
    customRange: {
      startDate,
      endDate,
      weekKey: weekRange.weekKey,
    },
    graphData,
    metrics: {
      knowledgeCompetence,
      subjectMastery,
      questionBankProgress,
    },
  };

  // Add NCLEX-specific metrics if applicable
  if (module === 'NCLEX Ready') {
    result.metrics.nclexReadiness = moduleData.nclexReadiness?.overall?.readinessPercentage || 0;
    result.metrics.timeManagement = moduleData.timeManagement?.overall?.displayTime || '0h 0m';
  }

  return result;
}

function calculateSubjectMasteryForWeek(subjectMastery, weekKey) {
  if (!subjectMastery) {return 0;}

  const weekData = subjectMastery.weekly?.[weekKey] || {};
  const categories = Object.values(weekData);

  if (categories.length === 0) {
    // Fallback to overall
    return calculateOverallSubjectMastery(subjectMastery, 'weekly');
  }

  const percentages = categories.map(cat => {
    if (cat.avgPercentage !== undefined) {
      return cat.avgPercentage;
    } else if (cat.subTopics) {
      return cat.avgPercentage || 0;
    }
    return 0;
  }).filter(p => p > 0);

  if (percentages.length === 0) {return 0;}
  return Math.round(percentages.reduce((sum, p) => sum + p, 0) / percentages.length);
}
  module.exports = router;
