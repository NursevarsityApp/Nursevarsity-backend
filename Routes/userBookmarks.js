const express = require("express");
const router = express.Router();
const config = require("../config");
const dotenv = require("dotenv");
const { v4: uuidv4 } = require("uuid");
dotenv.config();
const { DynamoDBClient,GetItemCommand, PutItemCommand,QueryCommand,UpdateItemCommand,DeleteItemCommand }= require("@aws-sdk/client-dynamodb");
const {authMiddleware} = require('../jwtauth')

const Bookmarks = "Nurse-UserBookmarks";
const dynamoDbClient = new DynamoDBClient({ region: config.AWS_REGION });

router.post("/bookmark-folder",authMiddleware, async (req, res) => {
  try {
    const { userId, folderName, bookmarkData, bookmarkName } = req.body;

    if (!userId || !folderName) {
      return res.status(400).json({ error: "userId and folderName are required" });
    }

    // Check if folder with same name exists for this user
    const queryParams = {
      TableName: Bookmarks,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk_prefix)",
      ExpressionAttributeValues: {
        ":pk": { S: `USER#${userId}` },
        ":sk_prefix": { S: "FOLDER#" }
      }
    };

    const existingFolders = await dynamoDbClient.send(new QueryCommand(queryParams));

    const folderExists = existingFolders.Items?.some(
      item => item.folderName?.S === folderName
    );

    if (folderExists) {
      return res.status(409).json({
        error: "Folder name already exists",
        code: "FOLDER_EXISTS"
      });
    }

    // Create new folder
    const folderId = uuidv4();
    const timestamp = new Date().toISOString();
    let bookmarkId = uuidv4();

    const folderItem = {
      PK: { S: `USER#${userId}` },
      SK: { S: `FOLDER#${folderId}` },
      folderName: { S: folderName },
      folderId: { S: folderId },
      createdAt: { S: timestamp },
      updatedAt: { S: timestamp },
      bookmarks: { L: [] }
    };

    if (bookmarkData && bookmarkData !== "null" && bookmarkData !== "\"\"" && bookmarkData !== "") {
      
      folderItem.bookmarks = {
        L: [{
          M: {
            bookmarkId: { S: bookmarkId },
            bookmarkName: { S: bookmarkName || '' },
            bookmarkData: { S: JSON.stringify(bookmarkData) },
            createdAt: { S: timestamp }
          }
        }]
      };
    }

    const params = {
      TableName: Bookmarks,
      Item: folderItem
    };

    await dynamoDbClient.send(new PutItemCommand(params));

    res.json({
      folderId,
      folderName,
      bookmarkId,
      createdAt: timestamp,
      status: 'success'
    });

  } catch (err) {
    res.status(500).json({ error: "Internal server error", details: err.message });
  }
});

router.post("/pushBookmarkToFolder",authMiddleware, async (req, res) => {
  try {
    const { userId, folderId, bookmarkData, bookmarkName } = req.body;

    if (!userId || !folderId || !bookmarkData) {
      return res.status(400).json({ error: "userId, folderId, and bookmarkData are required" });
    }

    const timestamp = new Date().toISOString();
    const bookmarkId = uuidv4();

    // Construct the new bookmark object
    const newBookmark = {
      M: {
        bookmarkId: { S: bookmarkId },
        bookmarkName: { S: bookmarkName || "" },
        bookmarkData: { S: JSON.stringify(bookmarkData) },
        createdAt: { S: timestamp },
      },
    };

    // Append to bookmarks array using list_append
    const updateParams = {
      TableName: Bookmarks,
      Key: {
        PK: { S: `USER#${userId}` },
        SK: { S: `FOLDER#${folderId}` },
      },
      UpdateExpression:
        "SET bookmarks = list_append(if_not_exists(bookmarks, :empty_list), :new_bookmark), updatedAt = :updatedAt",
      ExpressionAttributeValues: {
        ":new_bookmark": { L: [newBookmark] },
        ":empty_list": { L: [] },
        ":updatedAt": { S: timestamp },
      },
      ReturnValues: "UPDATED_NEW",
    };

    await dynamoDbClient.send(new UpdateItemCommand(updateParams));

    res.json({
      folderId,
      bookmarkId,
      bookmarkName,
      createdAt: timestamp,
      status: "success",
    });
  } catch (err) {
    res.status(500).json({ error: "Internal server error", details: err.message });
  }
});

router.get("/folders/:userId",authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;
    // const userId = req.user._id
    if (!userId) return res.status(400).json({ error: "userId is required" });

    const params = {
      TableName:Bookmarks,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk_prefix)",
      ExpressionAttributeValues: {
        ":pk": { S: `USER#${userId}` },
        ":sk_prefix": { S: "FOLDER#" }
      }
    };

    const result = await dynamoDbClient.send(new QueryCommand(params));

    const folders = result.Items.map(item => {
      // Get bookmark count from the bookmarks array
      const bookmarksCount = item.bookmarks?.L ? item.bookmarks.L.length : 0;
      
      return {
        folderId: item.folderId?.S,
        folderName: item.folderName?.S || "",
        createdAt: item.createdAt?.S || null,
        updatedAt: item.updatedAt?.S || null,
        count: bookmarksCount  // Number of bookmarks in this folder
      };
    });

    return res.json({ 
      folders, 
      status: "success",
      totalFolders: folders.length
    });
  } catch (err) {
    res.status(500).json({ error: "Internal server error", details: err.message });
  }
});


router.put("/move-bookmark",authMiddleware, async (req, res) => {
  try {
    const { userId, sourceFolderId, targetFolderId, bookmarkId } = req.body;

    if (!userId || !sourceFolderId || !targetFolderId || !bookmarkId) {
      return res.status(400).json({ error: "userId, sourceFolderId, targetFolderId, bookmarkId are required" });
    }

    const getFolder = async (folderId) => {
      const params = {
        TableName: Bookmarks,
        Key: {
          PK: { S: `USER#${userId}` },
          SK: { S: `FOLDER#${folderId}` }
        }
      };
      const result = await dynamoDbClient.send(new GetItemCommand(params));
      return result.Item;
    };

    const sourceFolder = await getFolder(sourceFolderId);
    const targetFolder = await getFolder(targetFolderId);

    if (!sourceFolder) return res.status(404).json({ error: "Source folder not found" });
    if (!targetFolder) return res.status(404).json({ error: "Target folder not found" });

    const sourceBookmarks = sourceFolder.bookmarks?.L || [];
    const targetBookmarks = targetFolder.bookmarks?.L || [];

    // Find bookmark to move
    const bookmarkIndex = sourceBookmarks.findIndex(b => b.M.bookmarkId.S === bookmarkId);
    if (bookmarkIndex === -1) {
      return res.status(404).json({ error: "Bookmark not found in source folder" });
    }

    const bookmarkToMove = sourceBookmarks[bookmarkIndex];

    // Remove from source
    sourceBookmarks.splice(bookmarkIndex, 1);

    // Add to target
    targetBookmarks.push(bookmarkToMove);

    const timestamp = new Date().toISOString();

    // Update source folder
    await dynamoDbClient.send(new UpdateItemCommand({
      TableName: Bookmarks,
      Key: {
        PK: { S: `USER#${userId}` },
        SK: { S: `FOLDER#${sourceFolderId}` }
      },
      UpdateExpression: "SET bookmarks = :bookmarks, updatedAt = :updatedAt",
      ExpressionAttributeValues: {
        ":bookmarks": { L: sourceBookmarks },
        ":updatedAt": { S: timestamp }
      }
    }));

    // Update target folder
    await dynamoDbClient.send(new UpdateItemCommand({
      TableName: Bookmarks,
      Key: {
        PK: { S: `USER#${userId}` },
        SK: { S: `FOLDER#${targetFolderId}` }
      },
      UpdateExpression: "SET bookmarks = :bookmarks, updatedAt = :updatedAt",
      ExpressionAttributeValues: {
        ":bookmarks": { L: targetBookmarks },
        ":updatedAt": { S: timestamp }
      }
    }));

    res.json({
      message: "Bookmark moved successfully",
      movedBookmark: bookmarkToMove,
      fromFolder: sourceFolderId,
      toFolder: targetFolderId,
      updatedAt: timestamp,
      status: "success"
    });

  } catch (err) {
    res.status(500).json({ error: "Internal server error", details: err.message });
  }
});

router.delete("/delete-bookmark",authMiddleware, async (req, res) => {
  try {
    const { userId, folderId, bookmarkId } = req.query;

    if (!userId || !folderId || !bookmarkId) {
      return res.status(400).json({ error: "userId, folderId, and bookmarkId are required" });
    }

    const getParams = {
      TableName: Bookmarks,
      Key: {
        PK: { S: `USER#${userId}` },
        SK: { S: `FOLDER#${folderId}` }
      }
    };

    const folderData = await dynamoDbClient.send(new GetItemCommand(getParams));
    if (!folderData.Item) {
      return res.status(404).json({ error: "Folder not found" });
    }

    const bookmarks = folderData.Item.bookmarks?.L || [];
    const bookmarkIndex = bookmarks.findIndex(b => b.M.bookmarkId.S === bookmarkId);

    if (bookmarkIndex === -1) {
      return res.status(404).json({ error: "Bookmark not found" });
    }

    const removedBookmark = bookmarks.splice(bookmarkIndex, 1)[0]; // Remove bookmark

    const timestamp = new Date().toISOString();

    const updateParams = {
      TableName: Bookmarks,
      Key: {
        PK: { S: `USER#${userId}` },
        SK: { S: `FOLDER#${folderId}` }
      },
      UpdateExpression: "SET bookmarks = :bookmarks, updatedAt = :updatedAt",
      ExpressionAttributeValues: {
        ":bookmarks": { L: bookmarks },
        ":updatedAt": { S: timestamp }
      },
      ReturnValues: "ALL_NEW"
    };

    const updatedFolder = await dynamoDbClient.send(new UpdateItemCommand(updateParams));

    return res.json({
      message: "Bookmark removed successfully",
      removedBookmark,
      updatedFolder: updatedFolder.Attributes,
      status: "success"
    });

  } catch (err) {
    res.status(500).json({ error: "Internal server error", details: err.message });
  }
});


router.delete("/delete-folder",authMiddleware, async (req, res) => {
  try {
    const { userId, folderId } = req.query;

    if (!userId || !folderId) {
      return res.status(400).json({ error: "userId and folderId are required" });
    }

    const deleteParams = {
      TableName: Bookmarks,
      Key: {
        PK: { S: `USER#${userId}` },
        SK: { S: `FOLDER#${folderId}` }
      }
    };

    await dynamoDbClient.send(new DeleteItemCommand(deleteParams));

    return res.json({
      message: "Folder deleted successfully",
      folderId,
      status: "success"
    });

  } catch (err) {
    res.status(500).json({ error: "Internal server error", details: err.message });
  }
});

router.get("/folder-items/:userId/:folderId",authMiddleware, async (req, res) => {
    try {
      const { userId, folderId } = req.params;
      if (!userId || !folderId) {
        return res.status(400).json({ error: "userId and folderId are required" });
      }
  
      const params = {
        TableName: Bookmarks,
        Key: {
          PK: { S: `USER#${userId}` },
          SK: { S: `FOLDER#${folderId}` }
        }
      };
  
      const result = await dynamoDbClient.send(new GetItemCommand(params));
      if (!result.Item) {
        return res.status(404).json({ error: "Folder not found" });
      }
  
      const folder = {
        folderId,
        folderName: result.Item.folderName?.S || "",
        createdAt: result.Item.createdAt?.S || null,
        updatedAt: result.Item.updatedAt?.S || null,
        bookmarks: (result.Item.bookmarks?.L || []).map(b => ({
          bookmarkId: b.M.bookmarkId?.S || "",
          bookmarkName: b.M.bookmarkName?.S || "",
          bookmarkData: b.M.bookmarkData?.S ? JSON.parse(b.M.bookmarkData.S) : null,
          createdAt: b.M.createdAt?.S || ""
        }))
      };
  
      return res.json({
        folder,
        status: "success"
      });
    } catch (err) {
      res.status(500).json({ error: "Internal server error", details: err.message });
    }
});

module.exports = router;