const express = require("express");
const router = express.Router();
const config = require("../config");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const AWS = require("aws-sdk");
const dotenv = require("dotenv");
dotenv.config();
const Notify = "Nurse-notifications";
const {authMiddleware} = require('../jwtauth')
const {
  DynamoDBClient,
  QueryCommand
} = require("@aws-sdk/client-dynamodb");
const { unmarshall } = require("@aws-sdk/util-dynamodb");
AWS.config.update({
  region: config.AWS_REGION,
  accessKeyId: config.AWS_ACCESS_KEY_ID,
  secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
});
require('dotenv').config();

// Validate GEMINI_API_KEY before initializing
if (!process.env.GEMINI_API_KEY) {
  console.error("⚠️ WARNING: GEMINI_API_KEY is not set in environment variables!");
}

const genAI = process.env.GEMINI_API_KEY 
  ? new GoogleGenerativeAI(process.env.GEMINI_API_KEY)
  : null;
const dynamoDB = new AWS.DynamoDB.DocumentClient();
const dynamoDbClient = new DynamoDBClient({ region: config.AWS_REGION });
const NodeCache = require('node-cache');
const cache = new NodeCache({ stdTTL: 86400 });
const glossaryCache= require("../data/medical_glossary.json");
const { getTermsByLetter, searchGlossary } = require("../services/glossaryHelpers");

router.get("/getNotify/:userId",authMiddleware, async (req, res) => {
  const { userId } = req.params;
  // const userId = req.user._id
  const { limit, lastKey } = req.query;

  if (!userId) {
    return res.status(400).json({ error: "Missing parameters" });
  }

  try {
    const params = {
      TableName: Notify,
      IndexName: "UserId-timestamp-index",
      KeyConditionExpression: "UserId = :uid",
      ExpressionAttributeValues: {
        ":uid": { S: userId }
      },
      Limit: limit ? parseInt(limit) : 10,
      ScanIndexForward: false
    };

    if (lastKey) {
      params.ExclusiveStartKey = JSON.parse(decodeURIComponent(lastKey));
    }

    const data = await dynamoDbClient.send(new QueryCommand(params));
    const notifications = data.Items.map(item => unmarshall(item));

    res.status(200).json({
      notifications,
      lastKey: data.LastEvaluatedKey ? encodeURIComponent(JSON.stringify(data.LastEvaluatedKey)) : null
    });
  } catch (error) {
    res.status(500).json({ error: "Could not fetch notifications" });
  }
});

router.delete("/deleteNotify/:id/:timestamp",authMiddleware, async (req, res) => {
  const { id, timestamp } = req.params;
  if (!id || !timestamp) {
    return res.status(400).json({ error: "Missing parameters" });
  }

  const deleteParams = {
    TableName: Notify,
    Key: {
      _id: String(id),
      timestamp:timestamp,
    },
  };

  try {
    await dynamoDB.delete(deleteParams).promise();
    res.json({ status:'success' });
  } catch (error) {
    res.status(500).json({ error: "Could not delete item" });
  }
});


router.patch("/notifications/:id/:timestamp/",authMiddleware, async (req, res) => {
  const { id, timestamp } = req.params;

  if (!id || !timestamp) {
    return res.status(400).json({ error: "Missing parameters (_id and timestamp required)" });
  }

  const updateParams = {
    TableName: Notify,
    Key: {
      _id: String(id),
      timestamp:timestamp,
    },
    UpdateExpression: "SET #r = :trueVal",
    ExpressionAttributeNames: { "#r": "read" },
    ExpressionAttributeValues: { ":trueVal": "true" },
    ReturnValues: "UPDATED_NEW",
  };

  try {
    const updateRes = await dynamoDB.update(updateParams).promise();
    return res.status(200).json({
      message: "Item marked as read",
      status: "success",
      updated: updateRes.Attributes,
    });
  } catch (err) {
    return res.status(500).json({ error: "Could not update Item" });
  }
});


router.post("/mark-all-read",authMiddleware, async (req, res) => {
  const { userId } = req.body;

  if (!userId) {
    return res.status(400).json({ error: "Missing parameters" });
  }

  try {
    const queryParams = {
      TableName: Notify,
      IndexName: "UserId-timestamp-index", // GSI: PK=userId, SK=timestamp
      KeyConditionExpression: "UserId = :uid",
      FilterExpression: "#r = :falseVal",
      ExpressionAttributeNames: { "#r": "read" },
      ExpressionAttributeValues: {
        ":uid": String(userId),
        ":falseVal": "false",
      },
    };

    const result = await dynamoDB.query(queryParams).promise();

    if (!result.Items || result.Items.length === 0) {
      return res.status(404).json({ error: "No unread notifications found" });
    }

    const updatePromises = result.Items.map((item) => {
      const updateParams = {
        TableName: Notify,
        Key: {
          _id: item._id,
          timestamp: item.timestamp,
        },
        UpdateExpression: "SET #r = :trueVal",
        ExpressionAttributeNames: { "#r": "read" },
        ExpressionAttributeValues: { ":trueVal": "true" },
      };
      return dynamoDB.update(updateParams).promise();
    });

    await Promise.all(updatePromises);

    return res.status(200).json({
      message: `Marked ${result.Items.length} notifications as read`,
    });
  } catch (error) {
    return res.status(500).json({ error: "Could not update notifications" });
  }
});

router.get("/notifications-unread/:userId/exists",authMiddleware, async (req, res) => {
  const { userId } = req.params;

  if (!userId) {
    return res.status(400).json({ error: "Missing userId parameter" });
  }

  const params = {
    TableName: Notify,
    IndexName: "UserId-timestamp-index", // GSI with PK=userId, SK=timestamp
    KeyConditionExpression: "UserId = :uid",
    FilterExpression: "#r = :falseVal",
    ExpressionAttributeNames: {
      "#r": "read",
    },
    ExpressionAttributeValues: {
      ":uid": String(userId),
      ":falseVal": "false",
    },
    Limit: 1, // only need to know if at least one exists
  };

  try {
    const data = await dynamoDB.query(params).promise();
    return res.status(200).json({
      hasUnread: data.Items && data.Items.length > 0, // true/false
    });
  } catch (error) {
    return res.status(500).json({ error: "Could not check notifications" });
  }
});

router.get('/search-medical-terms', async (req, res) => {
  const query = req.query.q;

  if (!query || query.trim().length < 2) {
    return res.status(400).json({ error: 'Search query must be at least 2 characters' });
  }

  const localMatches = searchGlossary(glossaryCache, query);
  if (localMatches.length > 0) {
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.json(localMatches);
  }

  // Check if GEMINI_API_KEY is configured
  if (!genAI || !process.env.GEMINI_API_KEY) {
    console.error("❌ GEMINI_API_KEY is not configured in production environment");
    return res.status(500).json({
      error: "Medical search service is temporarily unavailable. Please try again later.",
      term: query,
      definition: `Unable to find information for "${query}". Service configuration error.`,
      category: "General",
      pronunciation: "",
      example: "",
      relatedTerms: "",
      references: ""
    });
  }

  try {
    const model = genAI.getGenerativeModel({
      model: "gemini-2.5-flash",
      generationConfig: {
        temperature: 0.2,
      }
    });

    const prompt = `
The user asked: "${query}"

Determine whether this is a medical term or a medical question.

Respond ONLY with valid JSON in this format:
{
  "term": "Main medical term being discussed",
  "definition": "Clear medical explanation (1–2 sentences)",
  "pronunciation": "/ipa pronunciation/",
  "category": "Medical specialty or General Medicine",
  "example": "Clinical or real-world example",
  "relatedTerms": "Comma-separated related terms",
  "references": "Medical dictionary or textbook"
}

Rules:
- Extract the medical term if input is a question
- Infer closest valid medical term if needed
- No markdown, no extra text
`;

    // Add timeout to prevent hanging requests (30 seconds)
    const timeoutPromise = new Promise((_, reject) => 
      setTimeout(() => reject(new Error("Request timeout after 30 seconds")), 30000)
    );

    const result = await Promise.race([
      model.generateContent(prompt),
      timeoutPromise
    ]);

    const rawText = result.response.text();

    const cleanedText = rawText
      .replace(/```json/g, '')
      .replace(/```/g, '')
      .trim();

    const jsonMatch = cleanedText.match(/\{[\s\S]*\}/);

    if (!jsonMatch) {
      throw new Error("No JSON found in response");
    }

    const termData = JSON.parse(jsonMatch[0]);

    res.json(termData);

  } catch (error) {
    // Enhanced error logging for production debugging
    console.error("❌ Search error details:", {
      message: error.message,
      stack: error.stack,
      query: query,
      hasApiKey: !!process.env.GEMINI_API_KEY,
      apiKeyLength: process.env.GEMINI_API_KEY ? process.env.GEMINI_API_KEY.length : 0,
      timestamp: new Date().toISOString()
    });

    // Return fallback response but log the actual error
    res.json({
      term: query,
      definition: `Unable to find information for "${query}". Try a different medical term or question.`,
      category: "General",
      pronunciation: "",
      example: "",
      relatedTerms: "",
      references: ""
    });
  }
});


router.get('/glossaryTerms/:letter', async (req, res) => {
  const { letter } = req.params;

  const cacheKey = `medical_terms_${letter}`;

  // 1️⃣ CHECK CACHE FIRST
  const cachedData = cache.get(cacheKey);
  if (cachedData) {
    console.log(`Serving ${letter} from cache - INSTANT`);
    return res.json(cachedData);
  }


  try {
    const model = genAI.getGenerativeModel({ 
      // ✅ Use a current model name
      model: "gemini-2.5-flash", // or "gemini-flash-latest"
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.1,
      }
    });

    const prompt = `Medical terms starting with "${letter.toUpperCase()}": term, definition, pronunciation, category, example, relatedTerms, references. JSON array format.`;
        // 3️⃣ Add timeout to prevent hanging

      const result = await Promise.race([
        model.generateContent(prompt)
      ]);
    
      const response = await result.response;
      const text = response.text();
      const data = JSON.parse(text);
      cache.set(cacheKey, data);
    
      res.json(data);
    
  } catch (error) {
    console.error("Gemini Backend Error:", error);
    // It's helpful to log the exact model used when an error occurs
    console.error(`Error occurred with model: gemini-2.5-flash`);
    res.status(500).json({ error: "Failed to fetch medical terms" });
  }
});


router.get("/terms/:letter", (req, res) => {
  const data = getTermsByLetter(glossaryCache, req.params.letter);

  // Cache headers (VERY IMPORTANT)
  res.setHeader("Cache-Control", "public, max-age=86400");

  res.json(data);
});


const APP_INFO = {
  android: {
    version: "1.0.0",
    iconUrl: "https://nurseversityapp.s3.us-east-2.amazonaws.com/images/Frame.png",
    storeUrl: "https://play.google.com/store/apps/details?id=com.yourapp"
  },
  ios: {
    version: "1.0.0",
    iconUrl: "https://nurseversityapp.s3.us-east-2.amazonaws.com/images/Frame.png",
    storeUrl: "https://apps.apple.com/app/idYOUR_APP_ID"
  }
};

router.get("/app-info", (req, res) => {
  const platform = req.query.platform;
  if (!platform || !APP_INFO[platform]) {
    return res.status(400).json({ error: "Invalid platform" });
  }
  // res.json(APP_INFO[platform]);
  return res.status(200).json({
    data: APP_INFO[platform],
  });
});

module.exports = router;


