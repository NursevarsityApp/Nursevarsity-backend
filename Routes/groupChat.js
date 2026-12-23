const express = require("express");
const router = express.Router();
const config = require("../config");
const AWS = require("aws-sdk");
const dotenv = require("dotenv");
const { v4: uuidv4 } = require("uuid");
dotenv.config();
const Notify = "Nurse-notifications";
const pool = require('../RdsDb');
const { authMiddleware } = require("../jwtauth");
const { sendnotificationforplacebid } = require("../oneSignal");
const { DynamoDBClient, ScanCommand } = require("@aws-sdk/client-dynamodb");
const { unmarshall } = require("@aws-sdk/util-dynamodb");
AWS.config.update({
  region: config.AWS_REGION,
  accessKeyId: config.AWS_ACCESS_KEY_ID,
  secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
});

const dynamoDB = new AWS.DynamoDB.DocumentClient();
const dynamoClient = new DynamoDBClient({ region: config.AWS_REGION });

router.post("/message-group/:groupId",authMiddleware, async (req, res) => {
  const { groupId } = req.params;
  const { userId, content, imageUrl, userName, profileImg } = req.body;

  const messageId = uuidv4();
  const timestamp = new Date().toISOString();
  // 🔹 Centralized map of group → table pairs
  const groupConfig = {
    "GeneralDiscussions": {
      messageTable: "Nurse-GeneralDiscussionsChat",
      groupTable: "Nurse-GeneralDiscussionsGroup",
    },
    "Fun&Vibes": {
      messageTable: "Nurse-FunAndVibesChat",
      groupTable: "Nurse-FunAndVibesGroup",
    },
    "GeneralCourses": {
      messageTable: "Nurse-GeneralCoursesChat",
      groupTable: "Nurse-GeneralCoursesGroup",
    },
    "Fundamentals": {
      messageTable: "Nurse-FundamentalsChat",
      groupTable: "Nurse-FundamentalsGroup",
    },
    "Pharmacology": {
      messageTable: "Nurse-PharmacologyChat",
      groupTable: "Nurse-PharmacologyGroup",
    },
    "HolisticAssessment": {
      messageTable: "Nurse-HolisticChat",
      groupTable: "Nurse-HolisticGroup",
    },
    "MentalHealthNursing": {
      messageTable: "Nurse-MentalHealthChat",
      groupTable: "Nurse-MentalHealthGroup",
    },
    "Maternity": {
      messageTable: "Nurse-MaternityChat",
      groupTable: "Nurse-MaternityGroup",
    },
    "Pediatrics": {
      messageTable: "Nurse-PediatricsChat",
      groupTable: "Nurse-PediatricsGroup",
    },
    "MedSurg1&2": {
      messageTable: "Nurse-MedSurgChat",
      groupTable: "Nurse-MedSurgGroup",
    },
    "Q&AHub": {
      messageTable: "Nurse-QandAChat",
      groupTable: "Nurse-QandAGroup",
    },
    "NCLEXForum":{
      messageTable:"Nurse-NCLEXForumChat",
      groupTable:"Nurse-NCLEXForumGroup"
    }
  };

  const config = groupConfig[groupId];
  if (!config) {
    return res.status(400).json({ error: `Invalid groupId: ${groupId}` });
  }

  const { messageTable, groupTable } = config;

  try {
    // ✅ Save message to its respective table
    await dynamoDB
      .put({
        TableName: messageTable,
        Item: {
          PK: `GROUP#${groupId}`,
          SK: `MESSAGE#${timestamp}#${messageId}`,
          messageId,
          groupId,
          userId,
          text: content || null,
          imageUrl: imageUrl || null,
          timestamp,
          likes: 0,
          userName,
          profileImg,
          type: imageUrl ? "image" : "text",
          likedBy: [],
        },
      })
      .promise();

    // ✅ Ensure user auto-joins group
    // await dynamoDB
    //   .update({
    //     TableName: groupTable,
    //     Key: { PK: `GROUP#${groupId}`, SK: "METADATA" },
    //     UpdateExpression: "ADD members :u",
    //     ExpressionAttributeValues: { ":u": dynamoDB.createSet([userId]) },
    //   })
    //   .promise();

    const groupData = await dynamoDB
    .get({
      TableName: groupTable,
      Key: { PK: `GROUP#${groupId}`, SK: "METADATA" },
    })
    .promise();

  const existingMembers = groupData.Item?.members || [];

  const isAlreadyMember = existingMembers.some(
    (member) => member.userId === userId
  );

  // ✅ Step 3: Add user only if not already a member
  if (!isAlreadyMember) {
    await dynamoDB
      .update({
        TableName: groupTable,
        Key: { PK: `GROUP#${groupId}`, SK: "METADATA" },
        UpdateExpression:
          "SET members = list_append(if_not_exists(members, :emptyList), :newMember)",
        ExpressionAttributeValues: {
          ":newMember": [
            {
              userId,
              joinedAt: new Date().toISOString(),
            },
          ],
          ":emptyList": [],
        },
        ReturnValues: "UPDATED_NEW",
      })
      .promise();
  }

    res.status(200).json({
      success: true,
      message: "Message sent successfully",
      messageId,
      timestamp,
    });
    await sendnotificationforplacebid(content, String(userId),userName,'Notifications');
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


router.get("/getGroupMess/:groupId",authMiddleware, async (req, res) => {
  const { groupId } = req.params;
  const { lastKey } = req.query;

  const groupConfig = {
    "GeneralDiscussions": "Nurse-GeneralDiscussionsChat",
    "Fun&Vibes": "Nurse-FunAndVibesChat",
    "GeneralCourses": "Nurse-GeneralCoursesChat",
    "Fundamentals": "Nurse-FundamentalsChat",
    "Pharmacology": "Nurse-PharmacologyChat",
    "HolisticAssessment": "Nurse-HolisticChat",
    "MentalHealthNursing": "Nurse-MentalHealthChat",
    "Maternity": "Nurse-MaternityChat",
    "Pediatrics": "Nurse-PediatricsChat",
    "MedSurg1&2": "Nurse-MedSurgChat",
    "Q&AHub": "Nurse-QandAChat",
    "NCLEXForum":"Nurse-NCLEXForumChat"
  };

  // ✅ Validate groupId
  const messageTable = groupConfig[groupId];
  if (!messageTable) {
    return res.status(400).json({ error: `Invalid groupId: ${groupId}` });
  }
  let params = {
    TableName: messageTable,
    KeyConditionExpression: "PK = :pk",
    ExpressionAttributeValues: { ":pk": `GROUP#${groupId}` },
    ScanIndexForward: true,
    Limit: 50,
  };

  if (lastKey) {
    try {
      params.ExclusiveStartKey = JSON.parse(lastKey);
    } catch (err) {
      return res.status(400).json({ error: "Invalid lastKey format" });
    }
  }

  try {
    const data = await dynamoDB.query(params).promise();
    res.json({
      items: data.Items || [],
      lastKey: data.LastEvaluatedKey || null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


router.get("/group-members/:groupId",authMiddleware, async (req, res) => {
  const { groupId } = req.params;
  const { limit = 5 } = req.query;

  try {
    const groupConfig = {
      "GeneralDiscussions": "Nurse-GeneralDiscussionsGroup",
      "Fun&Vibes": "Nurse-FunAndVibesGroup",
      "GeneralCourses": "Nurse-GeneralCoursesGroup",
      "Fundamentals": "Nurse-FundamentalsGroup",
      "Pharmacology": "Nurse-PharmacologyGroup",
      "HolisticAssessment": "Nurse-HolisticGroup",
      "MentalHealthNursing": "Nurse-MentalHealthGroup",
      "Maternity": "Nurse-MaternityGroup",
      "Pediatrics": "Nurse-PediatricsGroup",
      "MedSurg1&2": "Nurse-MedSurgGroup",
      "Q&AHub": "Nurse-QandAGroup",
      "NCLEXForum":"Nurse-NCLEXForumGroup"
    };

    // ✅ Validate groupId
    const groupTable = groupConfig[groupId];
    if (!groupTable) {
      return res.status(400).json({ error: `Invalid groupId: ${groupId}` });
    }

    // ✅ Get group data from DynamoDB
    const groupResult = await dynamoDB
      .get({
        TableName: groupTable,
        Key: { PK: `GROUP#${groupId}`, SK: "METADATA" },
      })
      .promise();

    if (!groupResult.Item) {
      return res.status(404).json({ error: "Group not found" });
    }

    const members = Array.isArray(groupResult.Item.members)
      ? groupResult.Item.members
      : [];

    const totalMembers = members.length;

    // ✅ Sort by join date (optional)
    const sortedMembers = members.sort(
      (a, b) => new Date(b.joinedAt) - new Date(a.joinedAt)
    );

    // ✅ Get the latest members (limit default = 5)
    const latestMembers = sortedMembers.slice(0, parseInt(limit));

    // ✅ If you want to ensure up-to-date profile images from PostgreSQL
    // (optional, in case you store updated profile images there)
    let enrichedMembers = latestMembers;
    const userIds = latestMembers.map((m) => m.userId);

    if (userIds.length > 0) {
      const query = `
        SELECT _id::text, profile_img
        FROM "Nurse-users"
        WHERE _id::text = ANY($1)
        AND profile_img IS NOT NULL
      `;
      const result = await pool.query(query, [userIds]);
      const userMap = new Map(result.rows.map((u) => [u._id, u.profile_img]));

      enrichedMembers = latestMembers.map((m) => ({
        userId: m.userId,
        userName: m.userName,
        profileImg: userMap.get(m.userId) || m.profileImg || null,
        joinedAt: m.joinedAt,
      }));
    }

    res.json({
      success: true,
      totalMembers,
      latestMembers: enrichedMembers,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


router.get("/ForumParticipants/:groupId",authMiddleware, async (req, res) => {
  const { groupId } = req.params;
  const { limit = 10, lastKey } = req.query;

  try {
    // 🔹 Map of group → DynamoDB table
    const groupConfig = {
      "GeneralDiscussions": "Nurse-GeneralDiscussionsGroup",
      "Fun&Vibes": "Nurse-FunAndVibesGroup",
      "GeneralCourses": "Nurse-GeneralCoursesGroup",
      "Fundamentals": "Nurse-FundamentalsGroup",
      "Pharmacology": "Nurse-PharmacologyGroup",
      "HolisticAssessment": "Nurse-HolisticGroup",
      "MentalHealthNursing": "Nurse-MentalHealthGroup",
      "Maternity": "Nurse-MaternityGroup",
      "Pediatrics": "Nurse-PediatricsGroup",
      "MedSurg1&2": "Nurse-MedSurgGroup",
      "Q&AHub": "Nurse-QandAGroup",
      "NCLEXForum":"Nurse-NCLEXForumGroup"
    };

    // ✅ Validate groupId
    const groupTable = groupConfig[groupId];
    if (!groupTable) {
      return res.status(400).json({ error: `Invalid groupId: ${groupId}` });
    }

    // ✅ Get group data
    const groupResult = await dynamoDB
      .get({
        TableName: groupTable,
        Key: { PK: `GROUP#${groupId}`, SK: "METADATA" },
      })
      .promise();

    if (!groupResult.Item) {
      return res.status(404).json({ error: "Group not found" });
    }

    const membersArray = Array.isArray(groupResult.Item.members)
      ? groupResult.Item.members
      : [];

    const totalMembers = membersArray.length;
    const pageSize = parseInt(limit);

    // ✅ Find pagination start index
    let startIndex = 0;
    if (lastKey) {
      const idx = membersArray.findIndex((m) => m.userId === lastKey);
      startIndex = idx >= 0 ? idx + 1 : 0;
    }

    // ✅ Slice members for this page
    const paginatedMembers = membersArray.slice(
      startIndex,
      startIndex + pageSize
    );

    const nextLastKey =
      paginatedMembers.length > 0
        ? paginatedMembers[paginatedMembers.length - 1].userId
        : null;
    const hasMore = startIndex + pageSize < totalMembers;

    // ✅ Optional: enrich profiles from PostgreSQL (if needed)
    const userIds = paginatedMembers.map((m) => m.userId);
    let userMap = new Map();

    if (userIds.length > 0) {
      const query = `
        SELECT _id::text, profile_img, first_name, last_name
        FROM "Nurse-users"
        WHERE _id::text = ANY($1)
      `;
      const result = await pool.query(query, [userIds]);
      userMap = new Map(
        result.rows.map((u) => [u._id, {
          profileImg: u.profile_img,
          fullName: `${u.first_name || ""} ${u.last_name || ""}`.trim()
        }])
      );
    }

    // ✅ Combine DynamoDB + Postgres data
    const members = paginatedMembers.map((m) => ({
      userId: m.userId,
      userName: m.userName || userMap.get(m.userId)?.fullName || "",
      profileImg: userMap.get(m.userId)?.profileImg || m.profileImg || null,
      joinedAt: m.joinedAt,
    }));

    // ✅ Return response
    res.json({
      success: true,
      totalMembers,
      members,
      pagination: {
        hasMore,
        lastKey: nextLastKey,
        currentCount: members.length,
        totalCount: totalMembers,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


router.post("/messageLike/:groupId/:messageId/:messTimestamp",authMiddleware, async (req, res) => {
    const { groupId, messageId, messTimestamp } = req.params;
    const { userId,userName,profileImg,postUserId } = req.body;

    const fullSK = `MESSAGE#${messTimestamp}#${messageId}`;
    const groupConfig = {
      "GeneralDiscussions": "Nurse-GeneralDiscussionsChat",
      "Fun&Vibes": "Nurse-FunAndVibesChat",
      "GeneralCourses": "Nurse-GeneralCoursesChat",
      "Fundamentals": "Nurse-FundamentalsChat",
      "Pharmacology": "Nurse-PharmacologyChat",
      "HolisticAssessment": "Nurse-HolisticChat",
      "MentalHealthNursing": "Nurse-MentalHealthChat",
      "Maternity": "Nurse-MaternityChat",
      "Pediatrics": "Nurse-PediatricsChat",
      "MedSurg1&2": "Nurse-MedSurgChat",
      "Q&AHub": "Nurse-QandAChat",
      "NCLEXForum":"Nurse-NCLEXForumChat"
    };
  
    // ✅ Validate groupId
    const messageTable = groupConfig[groupId];
    if (!messageTable) {
      return res.status(400).json({ error: `Invalid groupId: ${groupId}` });
    }
    try {
      const messageKey = {
        PK: `GROUP#${groupId}`,
        SK: fullSK,
      };

      const messageData = await dynamoDB
        .get({
          TableName: messageTable,
          Key: messageKey,
          ProjectionExpression: "likedBy, likes",
        })
        .promise();
  
      let likedBy = messageData.Item?.likedBy || [];
      let likes = messageData.Item?.likes || 0;
  
      const alreadyLiked = likedBy.includes(userId);
  
      if (alreadyLiked) {
        // Unlike: remove userId from array and decrement likes
        likedBy = likedBy.filter((id) => id !== userId);
        likes = Math.max(0, likes - 1);
      } else {
        // Like: add userId to array and increment likes
        likedBy.push(userId);
        likes = likes + 1;

        const notifyId = uuidv4();
        const notifyTimestamp = String(Date.now());
        const paramsNotify = {
          TableName: Notify,
          Item: {
            _id:notifyId,
            UserId:String(postUserId),
            title: userName,
            message:'',
            profileImage:profileImg,
            read:"false",
            timestamp:notifyTimestamp,
            type:'like',
            likeCount: likes
          },
        };
        await dynamoDB.put(paramsNotify).promise();
        await sendnotificationforplacebid(`${userName} liked your post.`, String(postUserId), "Post Liked",'Notifications');
      }
      // Update both likedBy and likes in DynamoDB
      await dynamoDB
        .update({
          TableName: messageTable,
          Key: messageKey,
          UpdateExpression: "SET likedBy = :likedBy, likes = :likes",
          ExpressionAttributeValues: {
            ":likedBy": likedBy,
            ":likes": likes,
          },
        })
        .promise();
  
      res.json({
        success: true,
        action: alreadyLiked ? "unliked" : "liked",
        likes,
        likedBy,
      });
      // await sendnotificationforplacebid(content, String(userId),userName,'Notifications');
    } catch (err) {
      res.status(500).json({ success: false, message: "Error updating like" });
    }
});


router.post("/leaveGroup/:groupId",authMiddleware, async (req, res) => {
  const { groupId } = req.params;
  const { userId } = req.body;

  const groupTableMap = {
    "GeneralDiscussions": "Nurse-GeneralDiscussionsGroup",
    "Fun&Vibes": "Nurse-FunAndVibesGroup",
    "GeneralCourses": "Nurse-GeneralCoursesGroup",
    "Fundamentals": "Nurse-FundamentalsGroup",
    "Pharmacology": "Nurse-PharmacologyGroup",
    "HolisticAssessment": "Nurse-HolisticGroup",
    "MentalHealthNursing": "Nurse-MentalHealthGroup",
    "Maternity": "Nurse-MaternityGroup",
    "Pediatrics": "Nurse-PediatricsGroup",
    "MedSurg1&2": "Nurse-MedSurgGroup",
    "Q&AHub": "Nurse-QandAGroup",
    "NCLEXForum":"Nurse-NCLEXForumGroup"
  };

  const ChatGroups = groupTableMap[groupId];
  if (!ChatGroups) {
    return res.status(400).json({ error: `Invalid groupId: ${groupId}` });
  }

  try {
    // 🔹 Step 1: Fetch current group metadata
    const { Item } = await dynamoDB.get({
      TableName: ChatGroups,
      Key: { PK: `GROUP#${groupId}`, SK: "METADATA" },
    }).promise();

    if (!Item) {
      return res.status(404).json({ error: "Group not found" });
    }

    // 🔹 Step 2: Remove the user from the members array
    const updatedMembers = (Item.members || []).filter(
      (member) => member.userId !== userId
    );

    // 🔹 Step 3: Update DynamoDB
    await dynamoDB.update({
      TableName: ChatGroups,
      Key: { PK: `GROUP#${groupId}`, SK: "METADATA" },
      UpdateExpression: "SET members = :m",
      ExpressionAttributeValues: {
        ":m": updatedMembers,
      },
    }).promise();

    res.json({ success: true, message: "User left the group successfully" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/leaveGroupEmptyMess/:groupId",authMiddleware, async (req, res) => {
    const { groupId } = req.params;
    const { userId } = req.body;
    const groupConfig = {
      "GeneralDiscussions": { messageTable: "Nurse-GeneralDiscussionsChat", groupTable: "Nurse-GeneralDiscussionsGroup" },
      "Fun&Vibes": { messageTable: "Nurse-FunAndVibesChat", groupTable: "Nurse-FunAndVibesGroup" },
      "GeneralCourses": { messageTable: "Nurse-GeneralCoursesChat", groupTable: "Nurse-GeneralCoursesGroup" },
      "Fundamentals": { messageTable: "Nurse-FundamentalsChat", groupTable: "Nurse-FundamentalsGroup" },
      "Pharmacology": { messageTable: "Nurse-PharmacologyChat", groupTable: "Nurse-PharmacologyGroup" },
      "HolisticAssessment": { messageTable: "Nurse-HolisticChat", groupTable: "Nurse-HolisticGroup" },
      "MentalHealthNursing": { messageTable: "Nurse-MentalHealthChat", groupTable: "Nurse-MentalHealthGroup" },
      "Maternity": { messageTable: "Nurse-MaternityChat", groupTable: "Nurse-MaternityGroup" },
      "Pediatrics": { messageTable: "Nurse-PediatricsChat", groupTable: "Nurse-PediatricsGroup" },
      "MedSurg1&2": { messageTable: "Nurse-MedSurgChat", groupTable: "Nurse-MedSurgGroup" },
      "Q&AHub": { messageTable: "Nurse-QandAChat", groupTable: "Nurse-QandAGroup" },
      "NCLEXForum":{messageTable:"Nurse-NCLEXForumChat",groupTable:"Nurse-NCLEXForumGroup"}
    };
  
    const config = groupConfig[groupId];
    if (!config) return res.status(400).json({ error: `Invalid groupId: ${groupId}` });
  
    try {
      // 🔹 Step 1: Remove user from group members
      const { Item } = await dynamoDB.get({
        TableName: config.groupTable,
        Key: { PK: `GROUP#${groupId}`, SK: "METADATA" },
      }).promise();
  
      if (!Item) return res.status(404).json({ error: "Group not found" });
  
      const updatedMembers = (Item.members || []).filter((member) => member.userId !== userId);
      
      await dynamoDB.update({
        TableName: config.groupTable,
        Key: { PK: `GROUP#${groupId}`, SK: "METADATA" },
        UpdateExpression: "SET members = :m",
        ExpressionAttributeValues: { ":m": updatedMembers },
      }).promise();
  
      let totalMessagesFound = 0;
      let totalUserMessages = 0;
      let deleteCount = 0;
      
      let lastEvaluatedKey = undefined;
      do {
        const result = await dynamoDB.query({
          TableName: config.messageTable,
          KeyConditionExpression: "PK = :pk",
          ExpressionAttributeValues: { 
            ":pk": `GROUP#${groupId}`
          },
          ExclusiveStartKey: lastEvaluatedKey,
        }).promise();
  
        totalMessagesFound += result.Items?.length || 0;
  
        if (result.Items?.length) {
          // Filter messages by userId - IMPORTANT: Check data types (string vs number)
          const userMessages = result.Items.filter(msg => {
            return msg.userId == userId; // Use == for loose comparison to handle string vs number
          });
          
          totalUserMessages += userMessages.length;

          // Batch delete in chunks of 25
          while (userMessages.length > 0) {
            const batch = userMessages.splice(0, 25);
            const deleteRequests = batch.map(msg => ({
              DeleteRequest: { 
                Key: { 
                  PK: msg.PK, 
                  SK: msg.SK 
                } 
              },
            }));
            const batchResult = await dynamoDB.batchWrite({
              RequestItems: { 
                [config.messageTable]: deleteRequests 
              },
            }).promise();
            deleteCount += batch.length;

            // Handle unprocessed items
            if (batchResult.UnprocessedItems && batchResult.UnprocessedItems[config.messageTable]) {
              console.log(`Unprocessed items:`, batchResult.UnprocessedItems[config.messageTable]);
            }
          }
        }
  
        lastEvaluatedKey = result.LastEvaluatedKey;
      } while (lastEvaluatedKey);
  
      res.json({ 
        success: true, 
        message: "User left the group and all messages deleted successfully",
        stats: {
          totalMessagesFound,
          userMessagesDeleted: deleteCount
        }
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
});

const groupTableMap = {
  "GeneralDiscussions": "Nurse-GeneralDiscussionsGroup",
  "Fun&Vibes": "Nurse-FunAndVibesGroup",
  "GeneralCourses": "Nurse-GeneralCoursesGroup",
  "Fundamentals": "Nurse-FundamentalsGroup",
  "Pharmacology": "Nurse-PharmacologyGroup",
  "HolisticAssessment": "Nurse-HolisticGroup",
  "MentalHealthNursing": "Nurse-MentalHealthGroup",
  "Maternity": "Nurse-MaternityGroup",
  "Pediatrics": "Nurse-PediatricsGroup",
  "MedSurg1&2": "Nurse-MedSurgGroup",
  "Q&AHub": "Nurse-QandAGroup",
  "NCLEXForum":"Nurse-NCLEXForumGroup"
};

// 🔍 Keywords used to classify Course-related groups
const courseKeywords = [
  "Course", "Fundamentals", "Pharmacology",
  "Assessment", "Nursing", "Maternity",
  "Pediatrics", "MedSurg"
];

// 🧠 Helper: Format group name nicely
const formatLabel = (name) =>
  name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/&/g, " & ").trim();


async function getUserGroups(userId) {
  const scanPromises = Object.entries(groupTableMap).map(async ([groupName, tableName]) => {
    try {
      // Scan only relevant attributes
      const scan = await dynamoClient.send(new ScanCommand({
        TableName: tableName,
        ProjectionExpression: "PK, members"
      }));

      const items = scan.Items?.map(unmarshall) || [];

      const found = items.some((item) => {
        let members = item.members;
        if (typeof members === "string") {
          try { members = JSON.parse(members); } catch {}
        }
        return members?.some((m) => String(m.userId) === String(userId));
      });

      return found ? groupName : null;
    } catch (err) {
      return null;
    }
  });

  const results = await Promise.allSettled(scanPromises);
  const foundGroups = results
    .filter(r => r.status === "fulfilled" && r.value)
    .map(r => r.value);

  return foundGroups;
}

function buildResponseArrays(groups) {
  const courseGroups = groups.filter((g) =>
    courseKeywords.some((keyword) =>
      g.toLowerCase().includes(keyword.toLowerCase())
    )
  );

  const generalGroups = groups.filter((g) => !courseGroups.includes(g));

  const CourseData = courseGroups.map((label, i) => ({
    id: (i + 1).toString(),
    label: formatLabel(label),
  }));

  const initialData = generalGroups.map((label, i) => ({
    id: (i + 1).toString(),
    label: formatLabel(label),
  }));

  return { initialData, CourseData };
}

router.get("/userGroups/:userId",authMiddleware, async (req, res) => {
  const { userId } = req.params;

  try {
    const groups = await getUserGroups(userId);
    const { initialData, CourseData } = buildResponseArrays(groups);

    return res.status(200).json({
      success: true,
      userId,
      initialData,
      CourseData,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Error fetching user groups",
    });
  }
});
module.exports = router;
