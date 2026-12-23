const express = require("express");
const router = express.Router();
const config = require("../config");
const dotenv = require("dotenv");
const { v4: uuidv4 } = require("uuid");
const jwt = require("jsonwebtoken");
dotenv.config();
const { DateTime } = require('luxon');
const { authMiddleware } = require("../jwtauth");
// ✅ FIXED: Correct AWS SDK v3 imports
const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { 
  DynamoDBDocumentClient, 
  GetCommand, 
  PutCommand, 
  UpdateCommand, 
  DeleteCommand, 
  QueryCommand,
  ScanCommand,
  BatchGetCommand,
} = require("@aws-sdk/lib-dynamodb");
const {
  parseExclusiveStartKey,
  serializeLastKey,
  uniqueIds,
  chunkArray,
} = require("../services/loungeHelpers");

// ✅ FIXED: Create proper client configuration [citation:2][citation:7]
const client = new DynamoDBClient({ region: config.AWS_REGION });
const dynamoDB = DynamoDBDocumentClient.from(client, {
  marshallOptions: {
    removeUndefinedValues: true // Removes undefined values automatically
  }
});

async function batchGetByKeys(tableName, keys) {
  if (!keys.length) return [];
  const items = [];
  for (const chunk of chunkArray(keys, 100)) {
    let pending = { [tableName]: { Keys: chunk } };
    let attempts = 0;
    while (pending && attempts < 3) {
      const result = await dynamoDB.send(new BatchGetCommand({ RequestItems: pending }));
      items.push(...(result.Responses?.[tableName] || []));
      pending = result.UnprocessedKeys && Object.keys(result.UnprocessedKeys).length
        ? result.UnprocessedKeys
        : null;
      attempts += 1;
    }
  }
  return items;
}

async function queryAllPages(params, maxPages = 20) {
  const items = [];
  let lastKey;
  let pages = 0;
  do {
    const queryParams = { ...params };
    if (lastKey) queryParams.ExclusiveStartKey = lastKey;
    const result = await dynamoDB.send(new QueryCommand(queryParams));
    items.push(...(result.Items || []));
    lastKey = result.LastEvaluatedKey;
    pages += 1;
  } while (lastKey && pages < maxPages);
  return items;
}

// Admin verification middleware - Updated to use correct SDK methods
const verifyAdmin = async (req, res, next) => {
    const userId = req.headers['user-id'];
    
    try {
        const params = {
            TableName: 'Users',
            Key: { userId }
        };
        
        // ✅ FIXED: Use GetCommand with document client [citation:1][citation:2]
        const command = new GetCommand(params);
        const result = await dynamoDB.send(command);
        
        if (result.Item?.role === 'admin') {
            req.user = result.Item;
            next();
        } else {
            res.status(403).json({ error: 'Admin access required' });
        }
    } catch (error) {
        console.error("Admin verification error:", error);
        res.status(500).json({ error: 'Authentication failed' });
    }
};

router.post('/createPolls',authMiddleware, async (req, res) => {
    const {
        question,
        options,
        expiresInHours = 24,
        userTimeZone = 'UTC',
        adminProfileImg
    } = req.body;

    // Validate inputs
    if (!question || !Array.isArray(options) || options.length < 2) {
        return res.status(400).json({
            success: false,
            error: 'Question and at least 2 options are required'
        });
    }

    try {
        // Get current time in user's timezone
        const nowInUserTz = DateTime.now().setZone(userTimeZone);

        if (!nowInUserTz.isValid) {
            return res.status(400).json({
                success: false,
                error: 'Invalid time zone'
            });
        }

        // STORE AS STRING (ISO)
        const createdAt = nowInUserTz.toISO();
        // const expiresAt = nowInUserTz.plus({ hours: expiresInHours }).toISO();
        const expiresAt = nowInUserTz.plus({ weeks: 1 });
        const ttl = Math.floor(expiresAt.toSeconds());
        const poll = {
            pollId: uuidv4(),
            question,
            options: options.map((opt, index) => ({
                optionId: `opt_${index}`,
                text: opt,
                votes: 0
            })),
            createdBy: req.user?.userId || 'admin',
            createdAt,        // STRING
            expiresAt,
            adminProfileImg,      // STRING
            isActive: 'true',
            totalVotes: 0,
            ttl,
            timeZone: userTimeZone,
            seenCount: 0
        };

        const params = {
            TableName: 'Nurse-Polls',
            Item: poll
        };

        await dynamoDB.send(new PutCommand(params));

        res.json({
            success: true,
            poll
        });

    } catch (error) {
        console.error('Create poll error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to create poll',
            details: error.message
        });
    }
});

// 2. Get Active Polls - Fixed with ScanCommand
router.get('/pollsActive',authMiddleware, async (req, res) => {
  try {
    const { timezone } = req.query;

    // Validate timezone
    const nowInUserTz = DateTime.now().setZone(timezone);
    if (!nowInUserTz.isValid) {
      return res.status(400).json({
        success: false,
        error: 'Invalid timezone'
      });
    }

    // ISO string (lexicographically sortable)
    const nowISO = nowInUserTz.toISO();

    const params = {
      TableName: 'Nurse-Polls',
      IndexName: 'isActive-createdAt-index',

      // ✅ ONLY partition key in KeyCondition
      KeyConditionExpression: 'isActive = :active',

      // ✅ Non-key condition goes here
      FilterExpression: 'expiresAt > :now',

      ExpressionAttributeValues: {
        ':active': 'true',
        ':now': nowISO
      }
    };

    const polls = await queryAllPages(params);

    res.json({
      success: true,
      polls
    });

  } catch (error) {
    console.error('Get polls error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch polls',
      details: error.message
    });
  }
});


// 3. Vote on Poll - Fixed transaction logic
router.post('/votePolls/:pollId',authMiddleware, async (req, res) => {
  const { pollId } = req.params;
  const { userId, optionId, userTimeZone = 'UTC', createdAt } = req.body;
const stringUserId = String(userId)
  const nowISO = DateTime.now().setZone(userTimeZone).toISO();
  const nowInUserTz = DateTime.now().setZone(userTimeZone);
  const expiresAt = nowInUserTz.plus({ hours: 24 }).toISO();
  const ttl = Math.floor(new Date(expiresAt).getTime() / 1000);

  try {
    // 1️⃣ Get the poll first to validate
    const pollResult = await dynamoDB.send(new GetCommand({
      TableName: 'Nurse-Polls',
      Key: { pollId, createdAt }
    }));
    
    if (!pollResult.Item) {
      return res.status(404).json({ error: 'Poll not found' });
    }
    
    const poll = pollResult.Item;
    
    // 2️⃣ Validation checks
    if (poll.isActive !== 'true') {
      return res.status(400).json({ error: 'Poll is not active' });
    }
    
    const expiresAtMillis = new Date(poll.expiresAt).getTime();
    if (expiresAtMillis <= Date.now()) {
      return res.status(400).json({ error: 'Poll has expired' });
    }
    
    // 3️⃣ Check if already voted - Use correct key structure for Nurse-PollVotes
    // PK: pollId, SK: userId
    const existingVote = await dynamoDB.send(new GetCommand({
      TableName: 'Nurse-PollVotes',
      Key: { 
        pollId: pollId,
        userId: stringUserId
      }
    }));
    
    if (existingVote?.Item) {
      return res.status(400).json({ 
        error: 'Already voted',
        currentVote: existingVote.Item.selectedOptionId
      });
    }
    
    // 4️⃣ Find the option index
    const optionIndex = poll.options.findIndex(opt => opt.optionId === optionId);
    if (optionIndex === -1) {
      return res.status(400).json({ error: 'Invalid option' });
    }

    // 5️⃣ Update poll votes atomically
    // Note: DynamoDB doesn't support incrementing nested array elements directly
    // We need to use a SET expression with list_append or update the entire options array
    
    // Method 1: Increment totalVotes and update specific option
    // We'll need to update the entire options array with the new vote count
    const updatedOptions = [...poll.options];
    updatedOptions[optionIndex] = {
      ...updatedOptions[optionIndex],
      votes: (updatedOptions[optionIndex].votes || 0) + 1
    };

    const updateParams = {
      TableName: 'Nurse-Polls',
      Key: { pollId, createdAt },
      UpdateExpression: 'ADD totalVotes :one SET options = :options',
      ExpressionAttributeValues: {
        ':one': 1,
        ':options': updatedOptions
      },
      ReturnValues: 'UPDATED_NEW'
    };

    const updateResult = await dynamoDB.send(new UpdateCommand(updateParams));

    // 6️⃣ Record the vote in PollVotes table
    await dynamoDB.send(new PutCommand({
      TableName: 'Nurse-PollVotes',
      Item: {
        pollId: pollId,
        userId: stringUserId,
        selectedOptionId: optionId,
        votedAt: nowISO,
        pollCreatedAt: createdAt,
        ttl
      }
    }));

    res.json({ 
      success: true, 
      message: 'Vote recorded successfully',
      poll: {
        ...poll,
        totalVotes: updateResult.Attributes?.totalVotes || totalVotes + 1,
        options: updateResult.Attributes?.options || updatedOptions
      }
    });

  } catch (error) {
    console.error('Vote error:', error);
    
    // Log the exact error for debugging
    console.error('Error details:', {
      name: error.name,
      message: error.message,
      code: error.code,
      stack: error.stack
    });

    if (error.name === 'ValidationException') {
      return res.status(400).json({
        error: 'Invalid key format for PollVotes table',
        suggestion: 'Make sure userId is a string',
        details: error.message
      });
    }

    if (error.name === 'ConditionalCheckFailedException') {
      return res.status(404).json({
        error: 'Poll not found with the given pollId and createdAt',
        details: 'Make sure you are using the exact same createdAt string that was used when creating the poll'
      });
    }

    res.status(500).json({ 
      error: 'Failed to record vote',
      details: error.message 
    });
  }
});

router.get('/checkVote/:pollId/:userId',authMiddleware, async (req, res) => {
  const { pollId, userId } = req.params;
  
  try {
    const result = await dynamoDB.send(new GetCommand({
      TableName: 'Nurse-PollVotes',
      Key: { pollId, userId }
    }));
    
    res.json({
      hasVoted: !!result.Item,
      vote: result.Item ? result.Item.selectedOptionId : null
    });
  } catch (error) {
    console.error('Check vote error:', error);
    res.status(500).json({ 
      error: 'Failed to check vote status',
      details: error.message 
    });
  }
});





// 4. Create Post (Admin only) - Fixed
router.post('/createPosts', async (req, res) => {
    const { content, type, mediaUrl,userTimeZone,adminProfileImg } = req.body;
    if (!content || !type) {
        return res.status(400).json({ error: 'Content and type are required' });
    }
    const nowInUserTz = DateTime.now().setZone(userTimeZone);
    const expiresAt = nowInUserTz.plus({ weeks: 1 });
    const createdAt = nowInUserTz.toISO();
    const ttl = Math.floor(expiresAt.toSeconds());
    const postId = uuidv4();
    const post = {
        postId,
        content,
        type,
        adminProfileImg,
        feedType: "GLOBAL",
        mediaUrl:mediaUrl || null,
        createdBy: 'admin', // Use actual admin ID
        createdAt,
        reactions: {
            '😀': 0,
            '😢': 0,
            '👍': 0,
            '❤️': 0,
            '🔥': 0
        },
        totalReactions: 0,
        ttl,
        seenCount: 0
    };

    const params = {
        TableName: 'Nurse-Posts',
        Item: post
    };
    
    try {
        const command = new PutCommand(params);
        await dynamoDB.send(command);
        res.json({ success: true, post });
    } catch (error) {
        console.error("Create post error:", error);
        res.status(500).json({ error: 'Failed to create post' });
    }
});

// 5. Get Posts with Pagination - Fixed
router.get('/getPosts', async (req, res) => {
    const { limit = 20, lastKey } = req.query;
  
    try {
      const params = {
        TableName: 'Nurse-Posts',
        IndexName: 'feed-index',
        KeyConditionExpression: 'feedType = :feed',
        ExpressionAttributeValues: {
          ':feed': 'GLOBAL'
        },
        ScanIndexForward: false,
        Limit: parseInt(limit)
      };
  
      if (lastKey) {
        const exclusiveStartKey = parseExclusiveStartKey(lastKey);
        if (!exclusiveStartKey) {
          return res.status(400).json({ error: 'Invalid lastKey' });
        }
        params.ExclusiveStartKey = exclusiveStartKey;
      }
  
      const command = new QueryCommand(params);
      const result = await dynamoDB.send(command);
      
      // Generate presigned URLs for images if needed
      // const postsWithSignedUrls = await Promise.all(
      //   (result.Items || []).map(async (post) => {
      //     if (post.mediaUrl) {
      //       try {
      //         // Generate signed URL that expires in 7 days
      //         const getObjectParams = {
      //           Bucket: process.env.S3_BUCKET_NAME,
      //           Key: post.mediaUrl.replace(`https://${process.env.S3_BUCKET_NAME}.s3.${config.AWS_REGION}.amazonaws.com/`, '')
      //         };
      //         const getCommand = new GetObjectCommand(getObjectParams);
      //         post.mediaUrl = await getSignedUrl(s3Client, getCommand, { expiresIn: 604800 }); // 7 days
      //       } catch (error) {
      //         console.log('Error generating signed URL:', error);
      //         // Keep original URL if signed URL generation fails
      //       }
      //     }
      //     return post;
      //   })
      // );
  
      res.json({
        posts: result.Items,
        lastKey: serializeLastKey(result.LastEvaluatedKey)
      });
  
    } catch (error) {
      console.error('Get posts error:', error);
      res.status(500).json({
        error: 'Failed to fetch posts',
        details: error.message
      });
    }
  });

// routes/posts.js
router.post('/reactPosts/:postId', async (req, res) => {
  const { postId } = req.params;
  const { userId, reaction, createdAt, userTimeZone = 'UTC' } = req.body;


  const nowInUserTz = DateTime.now().setZone(userTimeZone);
  const expiresAt = nowInUserTz.plus({ weeks: 1 });
  const ttl = Math.floor(expiresAt.toSeconds());
  // Remove reaction validation to allow any emoji
  if (!reaction) {
    return res.status(400).json({ error: 'Reaction is required' });
  }

  const createdAtString = String(createdAt);
  const stringUserId = String(userId);

  try {
    // 1️⃣ Check existing reaction
    const existingReaction = await dynamoDB.send(
      new GetCommand({
        TableName: 'Nurse-UserReactions',
        Key: {
          postId,
          userId: stringUserId
        }
      })
    );

    // If user already reacted with same emoji, remove it
    if (existingReaction.Item && existingReaction.Item.reaction === reaction) {
      // Remove reaction
      const updateParams = {
        TableName: 'Nurse-Posts',
        Key: { postId, createdAt: createdAtString },
        UpdateExpression: `
            ADD reactions.#reaction :negOne,
                totalReactions :negOne
        `,
        ExpressionAttributeNames: {
          '#reaction': reaction
        },
        ExpressionAttributeValues: {
          ':negOne': -1
        },
        ConditionExpression: 'attribute_exists(postId)',
        ReturnValues: 'UPDATED_NEW'
      };

      const result = await dynamoDB.send(new UpdateCommand(updateParams));

      // Delete user reaction record
      await dynamoDB.send(
        new DeleteCommand({
          TableName: 'Nurse-UserReactions',
          Key: {
            postId,
            userId: stringUserId
          }
        })
      );

      return res.json({
        success: true,
        action: 'removed',
        reactions: result.Attributes?.reactions,
        totalReactions: result.Attributes?.totalReactions
      });
    }

    // 2️⃣ If user has different reaction, update it
    if (existingReaction.Item) {
      const oldReaction = existingReaction.Item.reaction;
      
      // Remove old reaction
      const removeParams = {
        TableName: 'Nurse-Posts',
        Key: { postId, createdAt: createdAtString },
        UpdateExpression: `
            ADD reactions.#oldReaction :negOne,
                totalReactions :zero
        `,
        ExpressionAttributeNames: {
          '#oldReaction': oldReaction
        },
        ExpressionAttributeValues: {
          ':negOne': -1,
          ':zero': 0  // Keep totalReactions the same
        },
        ConditionExpression: 'attribute_exists(postId)',
        ReturnValues: 'UPDATED_NEW'
      };

      await dynamoDB.send(new UpdateCommand(removeParams));
    }

    // 3️⃣ Add new reaction
    const addParams = {
      TableName: 'Nurse-Posts',
      Key: { postId, createdAt: createdAtString },
      UpdateExpression: `
          ADD reactions.#reaction :one,
              totalReactions :increment
      `,
      ExpressionAttributeNames: {
        '#reaction': reaction
      },
      ExpressionAttributeValues: {
        ':one': 1,
        ':increment': existingReaction.Item ? 0 : 1 // Only increment total if new reaction
      },
      ConditionExpression: 'attribute_exists(postId)',
      ReturnValues: 'UPDATED_NEW'
    };

    const result = await dynamoDB.send(new UpdateCommand(addParams));
    
    // Create current timestamp
    const nowInUserTz = DateTime.now().setZone(userTimeZone);
    const reactedAt = nowInUserTz.toISO();

    // 4️⃣ Update user reaction history
    await dynamoDB.send(
      new PutCommand({
        TableName: 'Nurse-UserReactions',
        Item: {
          postId,
          userId: stringUserId,
          reaction,
          reactedAt: reactedAt,
          postCreatedAt: createdAtString,
          ttl
        }
      })
    );

    res.json({
      success: true,
      action: existingReaction.Item ? 'updated' : 'added',
      reactions: result.Attributes?.reactions,
      totalReactions: result.Attributes?.totalReactions
    });
    
  } catch (error) {
    console.error("React error:", error);
    
    if (error.name === 'ConditionalCheckFailedException') {
      res.status(404).json({ 
        error: 'Post not found',
        code: 'POST_NOT_FOUND'
      });
    } else if (error.name === 'ValidationException') {
      res.status(400).json({ 
        error: 'Invalid data format',
        details: error.message
      });
    } else {
      res.status(500).json({ 
        error: 'Failed to update reaction',
        details: error.message 
      });
    }
  }
});

// Get user's reaction for a post
// Backend endpoint
router.get('/userReaction/:postId/:userId', async (req, res) => {
  const { postId, userId } = req.params;
  
  try {
    const result = await dynamoDB.send(
      new GetCommand({
        TableName: 'Nurse-UserReactions',
        Key: { postId, userId }
      })
    );

    res.json({
      success: true,
      reaction: result.Item ? result.Item.reaction : null
    });
  } catch (error) {
    console.error('Error fetching user reaction:', error);
    res.status(500).json({ 
      error: 'Failed to fetch user reaction',
      details: error.message 
    });
  }
});

router.delete('/removeReact/:postId',authMiddleware, async (req, res) => {
    const { postId } = req.params;
    const { userId, createdAt } = req.body;
    
    if (!userId || !createdAt) {
      return res.status(400).json({ 
        error: 'userId and createdAt are required' 
      });
    }
  
    try {
      // First get current user reaction
      const getParams = {
        TableName: 'Nurse-Posts',
        Key: { 
          postId, 
          createdAt: Number(createdAt) 
        },
        ProjectionExpression: 'userReactions.#userId, reactions, totalReactions, version',
        ExpressionAttributeNames: {
          '#userId': userId
        }
      };
      
      const getCommand = new GetCommand(getParams);
      const post = await dynamoDB.send(getCommand);
      
      if (!post.Item || !post.Item.userReactions || !post.Item.userReactions[userId]) {
        return res.status(404).json({ error: 'No reaction found for this user' });
      }
      
      const currentReaction = post.Item.userReactions[userId];
      
      // Remove reaction with optimistic locking
      const updateParams = {
        TableName: 'Nurse-Posts',
        Key: { 
          postId, 
          createdAt: Number(createdAt) 
        },
        UpdateExpression: `
          SET reactions.#reaction = reactions.#reaction - :dec,
              totalReactions = totalReactions - :dec,
              REMOVE userReactions.#userId,
              version = version + :inc
        `,
        ConditionExpression: 'attribute_exists(postId) AND version = :currentVersion',
        ExpressionAttributeNames: {
          '#reaction': currentReaction,
          '#userId': userId
        },
        ExpressionAttributeValues: {
          ':dec': 1,
          ':inc': 1,
          ':currentVersion': post.Item.version || 0
        },
        ReturnValues: 'UPDATED_NEW'
      };
      
      const updateCommand = new UpdateCommand(updateParams);
      const result = await dynamoDB.send(updateCommand);
      
      // Also remove from UserReactions table (background)
      const deleteParams = {
        TableName: 'Nurse-UserReactions',
        Key: { 
          postId, 
          userId 
        }
      };
      
      dynamoDB.send(new DeleteCommand(deleteParams))
        .catch(err => console.log('Background delete error:', err));
      
      res.json({ 
        success: true,
        message: 'Reaction removed',
        updatedReactions: result.Attributes?.reactions,
        totalReactions: result.Attributes?.totalReactions
      });
      
    } catch (error) {
      console.error("Remove reaction error:", error);
      
      if (error.name === 'ConditionalCheckFailedException') {
        res.status(409).json({ 
          error: 'Post was updated. Please refresh.',
          code: 'CONCURRENT_UPDATE'
        });
      } else {
        res.status(500).json({ 
          error: 'Failed to remove reaction',
          details: error.message 
        });
      }
    }
  });


router.post('/syncReactions',authMiddleware, async (req, res) => {
    const { userId, postReactions } = req.body; // postReactions: { postId: reaction }
    
    try {
      // Store in a separate table for quick lookup
      const params = {
        TableName: 'Nurse-UserReactionSync',
        Item: {
          userId,
          reactions: postReactions,
          lastSynced: Date.now().toString(),
          updatedAt: Date.now().toString()
        }
      };
      
      await dynamoDB.send(new PutCommand(params));
      
      res.json({ 
        success: true,
        message: 'Reactions synced successfully'
      });
      
    } catch (error) {
      console.error("Sync reactions error:", error);
      res.status(500).json({ error: 'Failed to sync reactions' });
    }
  });
  
  // Get user reactions for multiple posts (for initial load)
  router.post('/batchUserReactions',authMiddleware, async (req, res) => {
    const { userId, postIds } = req.body;
    const ids = uniqueIds(postIds);

    if (!userId) {
      return res.status(400).json({ error: 'userId is required' });
    }
    
    try {
      const items = await batchGetByKeys(
        'Nurse-UserReactions',
        ids.map((postId) => ({ postId, userId: String(userId) }))
      );

      const batchReactions = {};
      items.forEach((item) => {
        if (item?.postId && item.reaction) {
          batchReactions[item.postId] = item.reaction;
        }
      });
      
      res.json({ 
        success: true,
        userReactions: batchReactions
      });
      
    } catch (error) {
      console.error("Batch reactions error:", error);
      res.status(500).json({ error: 'Failed to fetch batch reactions' });
    }
  });

  router.post('/batchCheckVotes', authMiddleware, async (req, res) => {
    const { userId, pollIds } = req.body;
    const ids = uniqueIds(pollIds);

    if (!userId) {
      return res.status(400).json({ error: 'userId is required' });
    }

    try {
      const items = await batchGetByKeys(
        'Nurse-PollVotes',
        ids.map((pollId) => ({ pollId, userId: String(userId) }))
      );

      const votes = {};
      items.forEach((item) => {
        if (item?.pollId && item.selectedOptionId) {
          votes[item.pollId] = item.selectedOptionId;
        }
      });

      res.json({
        success: true,
        votes
      });
    } catch (error) {
      console.error('Batch vote check error:', error);
      res.status(500).json({ error: 'Failed to fetch poll votes' });
    }
  });

  router.post('/batchMarkSeen',authMiddleware, async (req, res) => {
    const { views, userTimeZone = 'UTC', userId } = req.body;
    if (!Array.isArray(views) || !userId) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    
    const results = [];
    const nowInUserTz = DateTime.now().setZone(userTimeZone);
    
    for (const view of views) {
      const { contentId, type } = view;
      
      try {
        // Check if already viewed
        const viewKey = {
          PK: `USER#${userId}`,
          SK: `${type.toUpperCase()}#${contentId}`
        };
        
        const existingView = await dynamoDB.send(
          new GetCommand({
            TableName: 'Nurse-ContentViews',
            Key: viewKey
          })
        );
        
        if (existingView.Item) {
          results.push({ contentId, type, status: 'already_seen' });
          continue;
        }
        
        // Get content via GSI
        const tableName = type === 'post' ? 'Nurse-Posts' : 'Nurse-Polls';
        const gsiName = type === 'post' ? 'PostIdIndex' : 'PollIdIndex';
        const idField = type === 'post' ? 'postId' : 'pollId';
        
        const queryResult = await dynamoDB.send(
          new QueryCommand({
            TableName: tableName,
            IndexName: gsiName,
            KeyConditionExpression: `${idField} = :id`,
            ExpressionAttributeValues: { ':id': contentId },
            Limit: 1
          })
        );
        
        if (!queryResult.Items?.length) {
          results.push({ contentId, type, status: 'not_found' });
          continue;
        }
        
        const item = queryResult.Items[0];
        const createdAt = item.createdAt;
        
        // Update seen count
        await dynamoDB.send(
          new UpdateCommand({
            TableName: tableName,
            Key: { [idField]: contentId, createdAt },
            UpdateExpression: 'ADD seenCount :one',
            ExpressionAttributeValues: { ':one': 1 }
          })
        );
        
        // Record view
        const ttl = Math.floor(
          nowInUserTz.plus(
            type === 'post' ? { weeks: 1 } : { hours: 24 }
          ).toSeconds()
        );
        
        await dynamoDB.send(
          new PutCommand({
            TableName: 'Nurse-ContentViews',
            Item: {
              ...viewKey,
              viewedAt: nowInUserTz.toISO(),
              ttl,
              contentId,
              type,
              userId,
              contentCreatedAt: createdAt
            }
          })
        );
        
        results.push({ contentId, type, status: 'marked_seen' });
        
      } catch (err) {
        console.error(`Error marking ${type} ${contentId} as seen:`, err);
        results.push({ contentId, type, status: 'error', error: err.message });
      }
    }
    
    res.json({ 
      success: true, 
      results,
      timestamp: nowInUserTz.toISO()
    });
  });
  
/* ─────────────────────────────────────────────
   Admin-auth middleware (validates admin JWT
   against Nurse-Admins DynamoDB table)
───────────────────────────────────────────── */
async function adminAuth(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ message: 'Unauthorized' });
  }
  const token = auth.split(' ')[1];
  let payload;
  try {
    payload = jwt.verify(token, process.env.SECRET_KEY);
  } catch {
    return res.status(401).json({ message: 'Token expired or invalid' });
  }
  if (!payload.adminId) {
    return res.status(403).json({ message: 'Admin access required' });
  }
  try {
    const result = await dynamoDB.send(new GetCommand({
      TableName: 'Nurse-Admins',
      Key: { adminId: payload.adminId }
    }));
    if (!result.Item) return res.status(401).json({ message: 'Admin not found' });
    req.admin = result.Item;
    next();
  } catch (err) {
    console.error('Admin auth error:', err);
    return res.status(500).json({ message: 'Auth error' });
  }
}

/* ─────────────────────────────────────────────
   Admin Lounge Endpoints (admin portal only)
───────────────────────────────────────────── */

// GET /lounge/admin/posts  – paginated, newest first
router.get('/admin/posts', adminAuth, async (req, res) => {
  const { limit = 20, lastKey } = req.query;
  try {
    const params = {
      TableName: 'Nurse-Posts',
      IndexName: 'feed-index',
      KeyConditionExpression: 'feedType = :feed',
      ExpressionAttributeValues: { ':feed': 'GLOBAL' },
      ScanIndexForward: false,
      Limit: parseInt(limit, 10)
    };
    if (lastKey) {
      try { params.ExclusiveStartKey = JSON.parse(lastKey); } catch {}
    }
    const result = await dynamoDB.send(new QueryCommand(params));
    res.json({ success: true, posts: result.Items || [], lastKey: result.LastEvaluatedKey || null });
  } catch (err) {
    console.error('Admin get posts error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /lounge/admin/posts  – create post
router.post('/admin/posts', adminAuth, async (req, res) => {
  const { content, type = 'text', mediaUrl } = req.body;
  if (!content || !content.trim()) {
    return res.status(400).json({ error: 'Content is required' });
  }
  const nowISO = DateTime.now().toISO();
  const ttl = Math.floor(DateTime.now().plus({ weeks: 1 }).toSeconds());
  const post = {
    postId: uuidv4(),
    content: content.trim(),
    type,
    mediaUrl: mediaUrl || null,
    adminProfileImg: req.admin.avatar || null,
    feedType: 'GLOBAL',
    createdBy: req.admin.name || 'Admin',
    createdAt: nowISO,
    reactions: { '😀': 0, '😢': 0, '👍': 0, '❤️': 0, '🔥': 0 },
    totalReactions: 0,
    seenCount: 0,
    ttl
  };
  try {
    await dynamoDB.send(new PutCommand({ TableName: 'Nurse-Posts', Item: post }));
    res.json({ success: true, post });
  } catch (err) {
    console.error('Admin create post error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /lounge/admin/posts/:postId  – update post content
router.put('/admin/posts/:postId', adminAuth, async (req, res) => {
  const { postId } = req.params;
  const { content, createdAt } = req.body;
  if (!content || !createdAt) {
    return res.status(400).json({ error: 'content and createdAt are required' });
  }
  try {
    await dynamoDB.send(new UpdateCommand({
      TableName: 'Nurse-Posts',
      Key: { postId, createdAt },
      UpdateExpression: 'SET content = :content',
      ExpressionAttributeValues: { ':content': content.trim() }
    }));
    res.json({ success: true });
  } catch (err) {
    console.error('Admin update post error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE /lounge/admin/posts/:postId
router.delete('/admin/posts/:postId', adminAuth, async (req, res) => {
  const { postId } = req.params;
  const { createdAt } = req.body;
  if (!createdAt) {
    return res.status(400).json({ error: 'createdAt is required' });
  }
  try {
    await dynamoDB.send(new DeleteCommand({
      TableName: 'Nurse-Posts',
      Key: { postId, createdAt }
    }));
    res.json({ success: true });
  } catch (err) {
    console.error('Admin delete post error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /lounge/admin/polls  – all polls (active + inactive) for admin management
router.get('/admin/polls', adminAuth, async (req, res) => {
  try {
    const result = await dynamoDB.send(new ScanCommand({
      TableName: 'Nurse-Polls',
    }));
    const polls = (result.Items || []).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    res.json({ success: true, polls });
  } catch (err) {
    console.error('Admin get polls error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /lounge/admin/polls/:pollId – update question and/or isActive
router.put('/admin/polls/:pollId', adminAuth, async (req, res) => {
  const { pollId } = req.params;
  const { createdAt, question, isActive } = req.body;
  if (!createdAt) {
    return res.status(400).json({ error: 'createdAt is required' });
  }

  const exprParts  = [];
  const exprNames  = {};
  const exprValues = {};

  if (question !== undefined) {
    exprParts.push('#question = :question');
    exprNames['#question']  = 'question';
    exprValues[':question'] = question.trim();
  }
  if (isActive !== undefined) {
    exprParts.push('#isActive = :isActive');
    exprNames['#isActive']  = 'isActive';
    exprValues[':isActive'] = String(isActive); // stored as 'true' / 'false' string
  }
  if (exprParts.length === 0) {
    return res.status(400).json({ error: 'No fields to update' });
  }

  try {
    const result = await dynamoDB.send(new UpdateCommand({
      TableName: 'Nurse-Polls',
      Key: { pollId, createdAt },
      UpdateExpression: `SET ${exprParts.join(', ')}`,
      ExpressionAttributeNames: exprNames,
      ExpressionAttributeValues: exprValues,
      ReturnValues: 'ALL_NEW',
    }));
    res.json({ success: true, poll: result.Attributes });
  } catch (err) {
    console.error('Admin update poll error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /lounge/admin/polls  – create poll
router.post('/admin/polls', adminAuth, async (req, res) => {
  const { question, options, expiresInHours = 168 } = req.body;
  if (!question || !Array.isArray(options) || options.length < 2) {
    return res.status(400).json({ error: 'Question and at least 2 options are required' });
  }
  const nowISO = DateTime.now().toISO();
  const expiresAt = DateTime.now().plus({ hours: expiresInHours }).toISO();
  const ttl = Math.floor(DateTime.now().plus({ hours: expiresInHours }).toSeconds());
  const poll = {
    pollId: uuidv4(),
    question: question.trim(),
    options: options.map((text, i) => ({ optionId: `opt_${i}`, text: text.trim(), votes: 0 })),
    createdBy: req.admin.adminId,
    adminProfileImg: req.admin.avatar || null,
    createdAt: nowISO,
    expiresAt,
    isActive: 'true',
    totalVotes: 0,
    ttl,
    seenCount: 0
  };
  try {
    await dynamoDB.send(new PutCommand({ TableName: 'Nurse-Polls', Item: poll }));
    res.json({ success: true, poll });
  } catch (err) {
    console.error('Admin create poll error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE /lounge/admin/polls/:pollId
router.delete('/admin/polls/:pollId', adminAuth, async (req, res) => {
  const { pollId } = req.params;
  const { createdAt } = req.body;
  if (!createdAt) {
    return res.status(400).json({ error: 'createdAt is required' });
  }
  try {
    // Mark as inactive first, then delete
    await dynamoDB.send(new DeleteCommand({
      TableName: 'Nurse-Polls',
      Key: { pollId, createdAt }
    }));
    res.json({ success: true });
  } catch (err) {
    console.error('Admin delete poll error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;