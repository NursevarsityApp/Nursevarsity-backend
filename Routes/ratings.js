const express = require("express");
const router = express.Router();
const config = require("../config");
const AWS = require("aws-sdk");
const dotenv = require("dotenv");
const { v4: uuidv4 } = require("uuid");
dotenv.config();
const Ratings = "Nurse-RateUs";
const Notify = "Nurse-notifications";
const {authMiddleware} = require('../jwtauth')
const{ sendnotificationforplacebid,rateLimiter} = require('../oneSignal')
const {
  sanitizeInput,
  validateName,
  validateEmail,
  validatePassword,
  validateMobile
} = require('../secureValidate');
AWS.config.update({
  region: config.AWS_REGION,
  accessKeyId: config.AWS_ACCESS_KEY_ID,
  secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
});

const dynamoDB = new AWS.DynamoDB.DocumentClient();

router.post("/nurse-ratings",authMiddleware, async (req, res) => {
  const { UserId, userName, rating, comment, profileImage } = req.body;

  if (!UserId || userName == null || userName === "") {
    return res.status(400).json({ error: "Missing required fields" });
  }
  const ratingNum = typeof rating === "number" ? rating : parseInt(rating, 10);
  if (isNaN(ratingNum) || ratingNum < 1 || ratingNum > 5) {
    return res.status(400).json({ error: "Rating must be a number between 1 and 5" });
  }
  const profileImageVal = profileImage != null && profileImage !== "" ? String(profileImage) : "";

  try {
    const existingRatingParams = {
      TableName: Ratings,
      IndexName: "UserIdIndex",
      KeyConditionExpression: "UserId = :UserId",
      ExpressionAttributeValues: {
        ":UserId": String(UserId),
      },
    };
    const existingResult = await dynamoDB.query(existingRatingParams).promise();
    const timestamp = String(Date.now());
    const sanitizedUserName = sanitizeInput(String(userName || ""));
    const sanitizedComment = comment != null && comment !== "" ? sanitizeInput(String(comment)) : "";


    if (existingResult.Items && existingResult.Items.length > 0) {

      const updateParams = {
        TableName: Ratings,
        Key: {
          _id: existingResult.Items[0]._id,
          timestamp: existingResult.Items[0].timestamp,
        },
        UpdateExpression: "SET rating = :rating, #comment = :comment, userName = :userName, profileImage = :profileImage",
        ExpressionAttributeValues: {
          ":rating": ratingNum,
          ":comment": sanitizedComment,
          ":userName": sanitizedUserName,
          ":profileImage": profileImageVal,
        },
        ExpressionAttributeNames: {
          "#comment": "comment",
        },
        ReturnValues: "UPDATED_NEW",
      };
      await dynamoDB.update(updateParams).promise();
      const notifyId = uuidv4();
      const notifyTimestamp = String(Date.now());
      const paramsNotify = {
        TableName: Notify,
        Item: {
          _id: notifyId,
          UserId: String(UserId),
          title: "Rating Updated",
          message: "Your rating has been updated successfully. Thanks for your feedback!",
          profileImage: profileImageVal,
          read: "false",
          timestamp: notifyTimestamp,
        },
      };
      await dynamoDB.put(paramsNotify).promise();
      try {
        await sendnotificationforplacebid(`Your rating has been updated successfully`, String(UserId), "Rating Updated", "Notifications");
      } catch (notifyErr) {
        console.error("Rating notification failed:", notifyErr);
      }
    } else {
      const createParams = {
        TableName: Ratings,
        Item: {
          _id: uuidv4(),
          UserId: String(UserId),
          userName: sanitizedUserName,
          profileImage: profileImageVal,
          rating: ratingNum,
          comment: sanitizedComment,
          timestamp,
        },
      };

      await dynamoDB.put(createParams).promise();

      const notifyId = uuidv4();
      const notifyTimestamp = String(Date.now());

      const paramsNotify = {
        TableName: Notify,
        Item: {
          _id: notifyId,
          UserId: String(UserId),
          type: "rating",
          title: "Rating Submitted",
          message: "Thanks for rating! We appreciate your feedback.",
          profileImage: profileImageVal,
          read: "false",
          timestamp: notifyTimestamp,
        },
      };
      await dynamoDB.put(paramsNotify).promise();
      try {
        await sendnotificationforplacebid(`Thanks for rating! We appreciate your feedback.`, String(UserId), "Rating Submitted", "Notifications");
      } catch (notifyErr) {
        console.error("Rating notification failed:", notifyErr);
      }
    }

    return res.status(200).json({
      message: "Rating submitted successfully",
      status: "success",
    });

  } catch (error) {
    console.error("nurse-ratings error:", error);
    return res.status(500).json({
      error: "Could not process rating",
      message: error.message || "Unknown error",
    });
  }
});

router.get("/get-ratings/:userId",authMiddleware, async (req, res) => {
  const { userId } = req.params;
  if (!userId) {
    return res.status(400).json({ error: "Missing parameters" });
  }

  const ratingParams = {
    TableName: Ratings,
    IndexName: "UserIdIndex",
    KeyConditionExpression: "UserId = :UserId",
    ExpressionAttributeValues: {
      ":UserId": String(userId),
    },
  };

  try {
    const data = await dynamoDB.query(ratingParams).promise();
    res.status(200).json({
      status: "success",
      ratings: data.Items[0],
    });
  } catch (error) {
    res.status(500).json({ error: "Could not item" });
  }
});

router.put("/updateTrip-ratings/:userId",authMiddleware, async (req, res) => {
  const { userId } = req.params;
  if (!userId) {
    return res.status(400).json({ error: "Missing parameters" });
  }
  const { rating, comment } = req.body;

  if (rating === undefined && comment === undefined) {
    return res
      .status(400)
      .json({
        error: "At least one field (rating or comment) must be provided",
      });
  }

  let UpdateExpression = "set";
  let ExpressionAttributeValues = {};
  const ExpressionAttributeNames = {};
  const updates = [];

  if (rating !== undefined) {
    updates.push("#r = :r");
    ExpressionAttributeValues[":r"] = rating;
    ExpressionAttributeNames["#r"] = "rating";
  }

  if (comment !== undefined) {
    updates.push("#c = :c");
    ExpressionAttributeValues[":c"] = comment;
    ExpressionAttributeNames["#c"] = "comment";
  }

  UpdateExpression += " " + updates.join(", ");

  const queryParams = {
    TableName: Ratings,
    IndexName: "id-index",
    KeyConditionExpression: "#id = :id",
    ExpressionAttributeNames: { "#id": "_id" },
    ExpressionAttributeValues: { ":id": userId },
  };

  try {
    const queryResult = await dynamoDB.query(queryParams).promise();
    if (!queryResult.Items || queryResult.Items.length === 0) {
      return res.status(404).json({ error: "Item not found" });
    }

    const ratingItem = queryResult.Items[0];
    const timestamp = ratingItem.timestamp;
    const userId = ratingItem.userId;
    const profileImg = ratingItem.profileImage
    const updateRatingParams = {
      TableName: Ratings,
      Key: { userId, timestamp },
      UpdateExpression,
      ExpressionAttributeValues,
      ExpressionAttributeNames,
      ReturnValues: "UPDATED_NEW",
    };
    await dynamoDB.update(updateRatingParams).promise();
    const _id = uuidv4();
    const timestampNote = String(Date.now());
  
    const paramsNotify = {
      TableName: Notify,
      Item: {
        _id,
        userId,
        title: "Rating Updated",
        message:`Your rating has been updated successfully. Thanks for your feedback!`,
        profileImage:profileImg,
        read:"false",
        timestamp:timestampNote,
      },
    };
    await dynamoDB.put(paramsNotify).promise();
    res.json({ message: "Rating  updated successfully" });
    await sendnotificationforplacebid(`Your rating has been updated successfully`, String(userId), "Rating Updated",'Notifications');
  } catch (error) {
    res.status(500).json({ error: "Internal Server Error" });
  }
});

router.delete("/delete-rating/:userId",authMiddleware, async (req, res) => {
  const { userId } = req.params;
  if ( !userId) {
    return res.status(400).json({ error: "Missing parameters" });
  }
  const queryParams = {
    TableName: Ratings,
    IndexName: "id-index",
    KeyConditionExpression: "#id = :id",
    ExpressionAttributeNames: { "#id": "_id" },
    ExpressionAttributeValues: { ":id": userId },
  };

  try {
    const queryResult = await dynamoDB.query(queryParams).promise();
    if (!queryResult.Items || queryResult.Items.length === 0) {
      return res.status(404).json({ error: "Item not found" });
    }

    const ratingItem = queryResult.Items[0];
    const timestamp = ratingItem.timestamp;
    const deleteParams = {
      TableName: Ratings,
      Key: { tripId, timestamp },
    };

    await dynamoDB.delete(deleteParams).promise();

    res.json({ message: "Rating deleted successfully" });
  } catch (error) {
    res
      .status(500)
      .json({ error: "Could not delete rating and update trip data" });
  }
});

router.post("/notify",authMiddleware, async (req, res) => {
  const { UserId } = req.body;

  try {
    const notifyResponse = await sendnotificationforplacebid(
      `Thanks for rating! We appreciate your feedback.`,
      String(UserId),
      "Rating Submitted",
      "Notifications"
    );

    return res.status(200).json({
      success: true,
      message: "Notification sent successfully",
      data: notifyResponse,
    });
  } catch (error) {
    return res.status(500).json({ error: "Could not process notification" });
  }
});


router.get("/plans", (req, res) => {
  const plans = [
    {
      planType: "Basic",
      planName: "Basic Plan",
      monthlyPrice:0,
      quarterlyPrice:0,
      currency: "USD",
      period: "monthly",
      isFree: true,
      features: [
        {
          title: "3-Day DailyBoost Access",
          description:
            "Begin each day inspired with DailyBoost, your daily dose of nursing motivation",
        },
        {
          title: "PeerConnect",
          description:
            "Collaborate and engage within our interactive learning community.",
        },
        {
          title: "Career Hub",
          description:
            "Access key resources for your professional growth.",
        },
        {
          title: "Library Access",
          description:
            "Explore a wide range of essential study materials",
        },
        {
          title: "20 Practice Questions",
          description:
            "Jumpstart your prep with 20 questions from our extensive question bank, crafted to reflect NCLEX standards",
        },
      ],
    },
    {
      planType: "Enhanced",
      planName: "Enhanced Plan",
      monthlyPrice:29.99,
      quarterlyPrice:89.99,
      currency: "USD",
      period: "monthly",
      features: [
        {
          title: "Basic Plan Access plus:"
        },
        {
          title: "Complete Daily Boost Access",
          description:
            "Enjoy unrestricted daily access to motivational content with our Daily Boost, offering daily doses of motivational quotes, prayers, and words of encouragement, designed to uplift your spirit and sharpen your focus.",
        },
        {
          title: "Full Access to Over 15,000 NCLEX-Standard Practice Questions",
        },
        {
          title: "Module Mastery",
          description:
            "Explore practice questions meticulously organized by each module/topic covered in nursing courses, all aligned with NGN NCLEX standards.",
        },
        {
          title: "Course Complete",
          description:
            "Master your “selected” nursing course with comprehensive practice questions and NGN 6-part case studies, all aligned with NGN NCLEX standards. Ideal for those nearing their NCLEX and final exams, this section offers a detailed and rigorous review of the entire “selected” nursing course content.",
        },
      ],
    },
    {
      planType: "Comprehensive",
      planName: "Comprehensive Plan",
      monthlyPrice:44.26,
      quarterlyPrice:129.99,
      currency: "USD",
      period: "monthly",
      features: [
        {
          title: "Basic and Enhanced Plan Access plus:"
        },
        {
          title: "20,000+ NCLEX Practice Questions",
        },
        {
          title: "Module Mastery",
          description:
            "Dive deep into specialized practice questions for every nursing topic, structured to align with NGN NCLEX standards.",
        },
        {
          title: "Course Complete",
          description:
            "Tackle comprehensive questions across your selected nursing courses, enhanced with NGN 6-part case studies.",
        },
        {
          title: "NCLEX Ready",
          description:
            "Prepare for the NGN NCLEX with a wide-ranging set of questions that span the entire nursing school curriculum, mirroring the NGN exam's level of rigor. This section tests your knowledge across all subjects and courses, offering no option to select specific areas. It features all NCLEX question formats, ensuring strict adherence to NGN NCLEX standards.",
        },
      ],
    },
  ];

  res.status(200).json({
    success: true,
    data: plans,
  });
});


module.exports = router;
