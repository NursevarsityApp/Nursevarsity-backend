const express = require("express");
const router = express.Router();
const config = require("../config");
const AWS = require("aws-sdk");
const jwtMiddleware = require("../jwtauth");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const dotenv = require("dotenv");
const { v4: uuidv4 } = require("uuid");
const nodemailer = require("nodemailer");
dotenv.config();
const sgMail = require('@sendgrid/mail');
sgMail.setApiKey(process.env.SENDGRID_API_KEY);

const {authMiddleware} = require('../jwtauth')
const { requireSelfUserId } = require('../middleware/requireSelfUser');
const { optionalAuth } = require('../middleware/optionalAuth');
const { stripe, EPHEMERAL_KEY_API_VERSION, resolveStripeCustomer } = require("../stripeClient");
const { recordSubscriptionHistory } = require('./subscriptionHistory');


AWS.config.update({
  region: config.AWS_REGION,
  accessKeyId: config.AWS_ACCESS_KEY_ID,
  secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
});

const pool = require('../RdsDb');
function generateOTP() {
  return Math.floor(1000 + Math.random() * 9000).toString();
}

// router.post('/send-signup-email', async (req, res) => {
//   const { email } = req.body;
//   if (!email) {
//     return res.status(400).json({ error: 'Email is required' });
//   }

//   const otp = generateOTP();
//   const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // Expires in 10 minutes

//   try {
//     // Store OTP in database
//     await pool.query(`
//       INSERT INTO otp_verifications (email, otp, expires_at)
//       VALUES ($1, $2, $3)
//       ON CONFLICT (email) DO UPDATE SET otp = $2, expires_at = $3, created_at = NOW()
//     `, [email, otp, expiresAt]);

//     // Send OTP email
//     const msg = {
//       to: email,
//       from: 'nursevarsity@gmail.com', // Verified sender
//       subject: 'Your OTP Code',
//       text: `Your One-Time Password (OTP) is: ${otp}`,
//       html: `<p>Your OTP is:</p><h3><strong>${otp}</strong></h3>`,
//     };

//     await sgMail.send(msg);

//     return res.json({ status: 'success', message: 'OTP sent to email' }); // Do not send otp here
//   } catch (error) {
//     console.error('Error:', error);
//     return res.status(500).json({ status: 'failed', error: error.message });
//   }
// });

router.post('/send-signup-email', async (req, res) => {
  const { email } = req.body;

  if (!email) {
    return res.status(400).json({ error: 'Email is required' });
  }

  const otp = generateOTP();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes from now

  try {
    // Store OTP in the database
    await pool.query(`
      INSERT INTO otp_verifications (email, otp, expires_at)
      VALUES ($1, $2, $3)
      ON CONFLICT (email) DO UPDATE SET otp = $2, expires_at = $3, created_at = NOW()
    `, [email, otp, expiresAt]);

    const transporter = nodemailer.createTransport({
      service: "Gmail",
      auth: {
        user: "vipmetechnologies2023@gmail.com",
        pass: "kkez ysjm trjy nitl",
      },
    });

    // Email message
    const mailOptions = {
      from: '"NurseVarsity" <vipmetechnologies2023@gmail.com>',
      to: email,
      subject: 'Your OTP Code',
      text:
      `You are receiving this because you (or someone else) have requested the OTP to verify your Email.\n\n` +
      `Your One-Time Password (OTP) for password reset is: ${otp}.`,
    };

    // Send the email
    await transporter.sendMail(mailOptions);

    return res.json({ status: 'success', message: 'OTP sent to email' });
  } catch (error) {
    return res.status(500).json({ status: 'failed', error: error.message });
  }
});


router.post('/verify-otp', async (req, res) => {
  const { email, otp } = req.body;
  if (!email || !otp) {
    return res.status(400).json({ error: 'Email and OTP are required' });
  }

  try {
    const result = await pool.query(`
      SELECT otp, expires_at FROM otp_verifications WHERE email = $1
    `, [email]);

    if (result.rows.length === 0) {
      return res.status(400).json({ error: 'OTP not found' });
    }

    const { otp: dbOtp, expires_at } = result.rows[0];
    if (dbOtp !== otp) {
      return res.status(400).json({ error: 'Invalid OTP' });
    }

    if (new Date() > new Date(expires_at)) {
      return res.status(400).json({ error: 'OTP expired' });
    }

    // Optionally delete OTP after verification
    await pool.query(`DELETE FROM otp_verifications WHERE email = $1`, [email]);

    return res.json({ status: 'success', message: 'OTP verified' });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.post("/multipleUpload-s3", optionalAuth, async (req, res) => {
  if (!req.files || !req.files.images) {
    return res.status(400).json({ error: "No files were uploaded." });
  }

  const s3 = new AWS.S3();
  const bucketName = process.env.BUCKET_NAME;
  const files = Array.isArray(req.files.images)
    ? req.files.images
    : [req.files.images];

  try {
    const uploadPromises = files.map((file) => {
      const timestamp = Date.now();
      const key = `images/${timestamp}-${file.name}`;
      const fileExtension = file.name.split('.').pop().toLowerCase();
      const contentType = getContentType(fileExtension);
      const params = {
        Bucket: bucketName,
        Key: key,
        Body: file.data,
        ContentType: contentType, // Add this line
      };

      return s3.upload(params).promise();
    });

    const uploadResults = await Promise.all(uploadPromises);
    const locations = uploadResults.map((result) => result.Location);

    res.status(200).json({
      message: "Images uploaded successfully!",
      status: "success",
      locations: locations, // array of uploaded URLs
    });
  } catch (error) {
    res.status(500).json({ error: "Image upload failed" });
  }
});
function getContentType(extension) {
  const contentTypes = {
    'jpg': 'image/jpeg',
    'jpeg': 'image/jpeg',
    'png': 'image/png',
    'gif': 'image/gif',
    'webp': 'image/webp',
    'bmp': 'image/bmp',
    'svg': 'image/svg+xml',
  };
  return contentTypes[extension] || 'application/octet-stream';
}
router.post("/removeMultipleImages-s3", authMiddleware, async (req, res) => {
  const { imgUrls } = req.body; // Now safely use req.body
  
  if (!imgUrls || !Array.isArray(imgUrls) || imgUrls.length === 0) {
    return res.status(400).json({ error: "Image URLs array is required." });
  }

  const s3 = new AWS.S3();
  const bucketName = process.env.BUCKET_NAME;

  try {
    const deletePromises = imgUrls.map((imageUrl) => {
      const urlParts = imageUrl.split('/');
      const key = urlParts.slice(3).join('/');

      const params = {
        Bucket: bucketName,
        Key: key,
        };

      return s3.deleteObject(params).promise();
    });

    await Promise.all(deletePromises);

    res.status(200).json({
      message: "Images deleted successfully!",
      status: "success",
      deletedCount: imgUrls.length,
    });
  } catch (error) {
    res.status(500).json({ error: "Image deletion failed" });
  }
});

router.post('/signupDetails', async (req, res) => {
  const {
    firstName,
    lastName,
    email,
    mobile,
    password,
    userType,
    institution,
    graduationYear,
    gender,
    country,
    state,
    userName,
    profileImg,
    selectedPlan,
    timezone
  } = req.body;

  try {
    const emailNorm = (email && String(email).trim()) ? String(email).trim().toLowerCase() : '';
    if (!emailNorm) {
      return res.status(400).json({ status: 'error', message: 'Email is required' });
    }
    // Empty string mobile must become NULL: UNIQUE(mobile) allows many NULLs but only one '' in PostgreSQL
    const mobileNorm =
      mobile != null && String(mobile).trim() !== '' ? String(mobile).trim() : null;

    // ✅ Check duplicates (email case-insensitive; mobile when provided)
    let existingUser;
    if (mobileNorm) {
      existingUser = await pool.query(
        `SELECT * FROM "Nurse-users" WHERE LOWER(TRIM(email)) = $1 OR user_name = $2 OR mobile = $3`,
        [emailNorm, userName, mobileNorm]
      );
    } else {
      existingUser = await pool.query(
        `SELECT * FROM "Nurse-users" WHERE LOWER(TRIM(email)) = $1 OR user_name = $2`,
        [emailNorm, userName]
      );
    }
    if (existingUser.rows.length > 0) {
        return res.status(400).json({
          status: "error",
          code: "EMAIL_EXISTS",
          message: "Email already registered"
        });
    }

    // ✅ Hash password
    const hashedPassword = await bcrypt.hash(password, 10);
    const randId = uuidv4();

    const query = `
      INSERT INTO "Nurse-users" (
        first_name, last_name, email, mobile, password_hash, user_type,
        institution, graduation_year, gender, country, state,
        user_name, profile_img, unique_id, selected_plan,
        daily_boost_notify, study_plans_notify, discussion_notify, nursing_updates_notify, sound_notify, tool_tip, timezone, lounge_popup, status, account_status
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)
      RETURNING *;
    `;

    const values = [
      firstName,
      lastName,
      emailNorm,
      mobileNorm,
      hashedPassword,
      userType,
      institution || null,
      graduationYear || null,
      gender,
      country,
      state,
      userName,
      profileImg || null,
      randId,
      JSON.stringify(selectedPlan || []),
      true, true, true, true, true, true,timezone,true, 'offline', 'disabled'
    ];

    const result = await pool.query(query, values);

    const user = result.rows[0];
    delete user.password_hash; // 🚫 Don’t return password hash

    if (selectedPlan && user._id) {
      recordSubscriptionHistory({
        userId: user._id,
        planType: selectedPlan.planType,
        planPeriod: selectedPlan.planPeriod,
        planAmount: selectedPlan.planAmt,
        startDate: selectedPlan.startDate,
        endDate: selectedPlan.endDate,
        paymentIntent: selectedPlan.paymentIntent,
        customerId: selectedPlan.customerId,
        action: 'new_subscription',
        timezone: timezone || 'UTC',
        metadata: { email: user.email, userName: user.user_name,userType: userType,profileImg: profileImg || null, planName: selectedPlan.planName || null },
      }).catch(err => console.error('History failed:', err));
    }

    res.status(200).json({ status: 'success', data: user });

  } catch (err) {
    if (err.code === '23505') {
      console.error('signupDetails unique violation:', err.constraint, err.detail);
      return res.status(409).json({
        status: 'error',
        error: 'Duplicate entry',
        message:
          err.detail ||
          'This email, username, or another unique field is already in use. If you deleted your account, ensure the row is fully removed or contact support.',
        details: err.detail,
        constraint: err.constraint,
      });
    }
    res.status(500).json({ error: 'Database error', details: err.message });
  }
});

router.put('/updateUser/:userId', authMiddleware, requireSelfUserId('userId'), async (req, res) => {
  const userId = req.params.userId;
  const allowedFields = [
    'first_name',
    'last_name',
    'email',
    'mobile',
    'password',
    'user_type',
    'institution',
    'graduation_year',
    'gender',
    'country',
    'state',
    'user_name',
    'profile_img',
    'selected_plan',
    'daily_boost_notify',
    'study_plans_notify',
    'discussion_notify',
    'nursing_updates_notify',
    'sound_notify',
    'tool_tip',
    'created_at',
    'lounge_popup'
  ];

  const updates = req.body;
  const fields = [];
  const values = [];
  let index = 1;

  try {
    // Handle password separately if it's being updated
    if (updates.password) {
      updates.password = await bcrypt.hash(updates.password, 10);
      updates.password_hash = updates.password;
      delete updates.password;
    }

    // Build query dynamically
    for (const key in updates) {
      if (allowedFields.includes(key)) {
        let value = updates[key];

        // If it's selected_plan or any object/array, store as JSON
        if (key === 'selected_plan' || typeof value === 'object') {
          value = JSON.stringify(value);
        }

        fields.push(`${key} = $${index}`);
        values.push(value);
        index++;
      }
    }

    if (fields.length === 0) {
      return res.status(400).json({ error: 'No valid fields provided for update.' });
    }

    values.push(userId); // Add userId as last parameter

    const query = `
      UPDATE "Nurse-users"
      SET ${fields.join(', ')}
      WHERE _id = $${index}
      RETURNING *;
    `;

    const result = await pool.query(query, values);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const updatedUser = result.rows[0];

    // Record subscription history if plan was updated
    if (updates.selected_plan) {
      const planData = typeof updates.selected_plan === 'string' 
        ? JSON.parse(updates.selected_plan) 
        : updates.selected_plan;

      recordSubscriptionHistory({
        userId: String(userId),
        planType: planData.planType,
        planPeriod: planData.planPeriod,
        planAmount: planData.planAmt,
        startDate: planData.startDate,
        endDate: planData.endDate,
        paymentIntent: planData.paymentIntent,
        customerId: planData.customerId,
        action: 'plan_update',
        timezone: planData.timezone || updatedUser.timezone || 'UTC',
        metadata: { email: updatedUser.email, userName: updatedUser.user_name, userType: updatedUser.user_type, profileImg: updatedUser.profile_img || null, planName: planData.planName || null },
      }).catch(err => console.error('History failed:', err));
    }

    res.status(200).json({ status: 'success', data: updatedUser });
  } catch (err) {
    res.status(500).json({ error: 'Database error', details: err.message });
  }
});
router.post("/guest-login", async (req, res) => {
  try {
    // 1. Generate a guest userId
    const guestId = "guest_" + uuidv4();

    // 2. Create payload (keep it similar to your login API)
    const payload = { _id: guestId, role: "guest" };

    // 3. Generate tokens (reuse your jwtMiddleware methods)
    const token = jwtMiddleware.generateToken(payload);
    const refreshToken = jwtMiddleware.generateRefreshToken(payload);

    // 4. Get refresh token expiry
    const { exp } = jwt.decode(refreshToken);
    const refreshTokenExpirationDate = new Date(exp * 1000).toISOString();

    // 6. Return to client
    res.json({
      status: "success",
      token,
      refreshToken,
      refreshTokenExpirationDate,
    });
  } catch (error) {
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post('/check-availability', async (req, res) => {
  const { userName, email } = req.body;

  if (!userName && !email) {
    return res.status(400).json({ error: 'Username or Email is required' });
  }

  try {
    let query = '';
    let value = '';
    let field = '';

    if (userName) {
      query = `SELECT * FROM "Nurse-users" WHERE LOWER("user_name") = LOWER($1) LIMIT 1`;
      value = userName;
      field = 'Username';
    } else if (email) {
      query = `SELECT * FROM "Nurse-users" WHERE LOWER("email") = LOWER($1) LIMIT 1`;
      value = email;
      field = 'Email';
    }

    const result = await pool.query(query, [value]);

    if (result.rows.length > 0) {
      return res.json({ exists: true, message: `${field} already exists` });
    } else {
      return res.json({ exists: false, message: `${field} is available` });
    }
  } catch (error) {
    return res.status(500).json({ error: 'Database error' });
  }
});

router.post("/change-password", async (req, res) => {
  try {
    const { email, originalPassword, newPassword } = req.body;

    if (!email || !newPassword) {
      return res.status(400).json({ status: "error", error: "Parameters are required" });
    }

    const userResult = await pool.query(
      `SELECT _id, password_hash FROM "Nurse-users" WHERE LOWER(email) = LOWER($1)`,
      [email]
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({ status: "error", error: "User not found" });
    }

    const user = userResult.rows[0];
    if (originalPassword) {
      const isMatch = await bcrypt.compare(originalPassword, user.password_hash);
      if (!isMatch) {
        return res.status(400).json({
          status: "invalid",
          error: "Original password is incorrect",
        });
      }
    }

    const strongPasswordRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&]).{8,}$/;
    if (!strongPasswordRegex.test(newPassword)) {
      return res.status(400).json({
        status: "error",
        error:
          "New password must be at least 8 characters long and include uppercase, lowercase, number, and special character.",
      });
    }
    const hashedNewPassword = await bcrypt.hash(newPassword, 10);

    await pool.query(
      `UPDATE "Nurse-users" SET password_hash = $1 WHERE _id = $2`,
      [hashedNewPassword, user._id]
    );

    res.json({ status: "success", message: "Password updated successfully" });
  } catch (error) {
    res.status(500).json({ status: "error", error: "Internal server error" });
  }
});

router.post('/login', async (req, res) => {
  // const { identifier, password, loginType } = req.body;
  const { identifier, password, loginType, forceLogin } = req.body;

  if (!identifier || !loginType) {
    return res.status(400).json({ error: 'Identifier and loginType are required' });
  }

  if (loginType === 'normalLogin' && !password) {
    return res.status(400).json({ error: 'Password is required for normal login' });
  }

  try {
    const query = `
      SELECT *
      FROM "Nurse-users"
      WHERE email = $1 OR user_name = $1
      LIMIT 1;
    `;

    const result = await pool.query(query, [identifier]);

    if (result.rows.length === 0) {
      return res.status(200).json({ status: 'Invalid credentials' });
    }

    const user = result.rows[0];

    // Block login for admin-deleted accounts
    if (user.account_status === 'admin_deleted') {
      return res.status(200).json({
        status: 'account_deleted',
        message: 'Your account has been deleted by an administrator. Please contact support if you believe this is an error.',
      });
    }

    if (password) {
      const passwordMatch = await bcrypt.compare(password, user.password_hash);
      if (!passwordMatch) {
        return res.status(200).json({ status: 'Invalid Password' });
      }
    }
        // Already logged in on another device: require forceLogin to proceed
        const hasExistingSession = user.session_token && user.refresh_token;
        if (hasExistingSession && !forceLogin) {
          return res.status(200).json({
            status: 'already_logged_in',
            message: 'You are already logged in on another device. Log in here to sign out from that device and use this device.',
          });
        }

    const token = jwtMiddleware.generateToken({ _id: String(user._id), email: user.email });
    const refreshToken = jwtMiddleware.generateRefreshToken({ _id: String(user._id), email: user.email });
    const { exp } = jwt.decode(refreshToken);
    const refreshTokenExpirationDate = new Date(exp * 1000).toISOString();

        // 🔹 Store new session token in DB (invalidate old one) + presence fields
    const loginUpdate = await pool.query(
      `UPDATE "Nurse-users"
       SET session_token = $1, refresh_token = $2, status = $3, account_status = $4
       WHERE _id = $5
       RETURNING *`,
      [token, refreshToken, 'online', 'Active', user._id]
    );
    const updatedUser = loginUpdate.rows[0];
    delete updatedUser.password_hash;
    res.status(200).json({
      status: 'success',
      message: 'Login successful',
      user: updatedUser,
      token,
      refreshToken,
      refreshTokenExpirationDate
    });
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: 'Database error', details: err.message });
  }
});


router.put('/editProfile/:userId',authMiddleware, async (req, res) => {
  // const { userId } = req.params;
  const userId = req.user._id;
  const allowedFields = [
    'first_name',
    'last_name',
    'mobile',
    'password',
    'user_type',
    'institution',
    'graduation_year',
    'gender',
    'country',
    'state',
    'user_name',
    'selected_plan'
  ];

  const fields = [];
  const values = [];
  let paramIndex = 1;

  try {
    // 🔹 Check if password update is requested
    if (req.body.password) {
      // 1. Get current password hash from DB
      const userResult = await pool.query(
        `SELECT password_hash FROM "Nurse-users" WHERE _id = $1`,
        [userId]
      );

      if (userResult.rows.length === 0) {
        return res.status(404).json({ error: 'User not found' });
      }

      const currentHash = userResult.rows[0].password_hash;

      // 2. Verify old password
      const isMatch = await bcrypt.compare(req.body.password, currentHash);
      if (!isMatch) {
        return res.status(400).json({ error: 'Password is incorrect' });
      }
    }

    // 🔹 Handle other allowed fields
    for (const key of allowedFields) {
      if (key === 'password') continue; // already handled

      if (req.body[key] !== undefined) {
        if (key === 'selected_plan') {
          fields.push(`selected_plan = $${paramIndex}`);
          values.push(JSON.stringify(req.body.selected_plan));
        } else if (key === 'graduation_year') {
          fields.push(`graduation_year = $${paramIndex}`);
          values.push(parseInt(req.body.graduation_year));
        } else {
          fields.push(`${key} = $${paramIndex}`);
          values.push(req.body[key]);
        }
        paramIndex++;
      }
    }

    if (fields.length === 0) {
      return res.status(400).json({ error: 'No valid fields provided for update' });
    }

    const query = `
      UPDATE "Nurse-users"
      SET ${fields.join(', ')}
      WHERE _id = $${paramIndex}
      RETURNING *;
    `;

    values.push(userId);

    const result = await pool.query(query, values);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.status(200).json({ status: 'success', data: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Database error', details: err.message });
  }
});

router.post("/updateProfileImage/:id", authMiddleware, requireSelfUserId('id'), async (req, res) => {
  try {
    const { id } = req.params;
    if (!id) {
      return res.status(400).json({ message: "Missing user id." });
    }

    if (!req.files || !req.files.image) {
      return res.status(400).json({ message: "No image file uploaded." });
    }

    const file = Array.isArray(req.files.image) ? req.files.image[0] : req.files.image;
    if (!file || !file.data) {
      return res.status(400).json({ message: "Invalid image payload." });
    }

    const uniqueKey = Date.now().toString();
    const fileExtension = file.name.split(".").pop();
    const fileName = `${uniqueKey}.${fileExtension}`;
    const objectKey = `images/${fileName}`;
    const s3 = new AWS.S3();

    const params = {
      Bucket: process.env.BUCKET_NAME,
      Key: objectKey,
      Body: file.data,
      ContentType: file.mimetype,
    };

    // Upload image to S3
    const s3Result = await s3.upload(params).promise();

    const cloudfrontDomain = "https://d2kun19yxkbvdw.cloudfront.net/";
    const s3Key = s3Result.Location.split(".com/").pop();
    const fileLocation = `${cloudfrontDomain}${s3Key}`;

    // Update profile image in PostgreSQL
    const updateQuery = `
      UPDATE "Nurse-users"
      SET profile_img = $1
      WHERE _id = $2
      RETURNING *;
    `;

    const updateResult = await pool.query(updateQuery, [s3Result.Location, id]);

    if (updateResult.rows.length === 0) {
      return res.status(404).json({ error: "User not found" });
    }

    const { preUrl } = req.body;
    if (preUrl) {
      const oldS3Key = preUrl.split(cloudfrontDomain).pop();
      const deleteParams = {
        Bucket: process.env.BUCKET_NAME,
        Key: oldS3Key,
      };

      try {
        await s3.deleteObject(deleteParams).promise();
      } catch (err) {
        console.error("Error deleting previous image from S3:", err);
      }
    }

    res.status(200).json({
      data: updateResult.rows[0],
      message: "Profile image updated successfully",
      status: "success",
    });
  } catch (error) {
    console.error("updateProfileImage error:", error);
    res.status(500).json({ error: "Internal server error", details: error.message });
  }
});

router.post("/refresh", async (req, res) => {
  const { refreshToken } = req.body;
  const secretKey = process.env.SECRET_KEY;

  if (!refreshToken) return res.status(401).json({ message: "No refresh token provided" });

  try {
    const decoded = jwt.verify(refreshToken, secretKey);

    // 1️⃣ Get user from DB
    const userResult = await pool.query(
      `SELECT _id, session_token, refresh_token FROM "Nurse-users" WHERE email = $1`,
      [decoded.email]
    );

    if (!userResult.rows.length) {
      return res.status(403).json({ message: "User not found" });
    }

    const user = userResult.rows[0];

    // 2️⃣ Validate refresh token - check if it matches OR if the user has no refresh token stored (backward compatibility)
    if (user.refresh_token && user.refresh_token !== refreshToken) {
      console.log('Refresh token mismatch for user:', decoded.email);
      // Token doesn't match - someone else logged in or token already used
      return res.status(403).json({
        message: "Someone else is logged in - please login again",
        reason: "token_mismatch",
      });
    }

    // 3️⃣ Generate new access token
    const newAccessToken = jwtMiddleware.generateToken({ _id: String(user._id), email: decoded.email });

    // 4️⃣ Generate new refresh token (token rotation for security)
    const newRefreshToken = jwtMiddleware.generateRefreshToken({ _id: String(user._id), email: decoded.email });
    
    // 5️⃣ Get refresh token expiration date
    const { exp } = jwt.decode(newRefreshToken);
    const refreshTokenExpirationDate = exp * 1000; // Convert to milliseconds (Unix timestamp)

    // 6️⃣ Update session and refresh token in DB
    await pool.query(
      `UPDATE "Nurse-users" SET session_token = $1, refresh_token = $2 WHERE _id = $3`,
      [newAccessToken, newRefreshToken, user._id]
    );

    // 7️⃣ Return response in format expected by frontend
    return res.json({ 
      accessToken: newAccessToken,
      token: newAccessToken, // Also include as 'token' for backward compatibility
      refreshToken: newRefreshToken,
      refreshTokenExpirationDate: refreshTokenExpirationDate
    });
  } catch (err) {
    console.error("Refresh token error:", err);
    // If token is expired or invalid, return 403 so client knows to login again
    if (err.name === 'TokenExpiredError') {
      return res.status(403).json({ message: "Refresh token expired - please login again" });
    }
    if (err.name === 'JsonWebTokenError') {
      return res.status(403).json({ message: "Invalid refresh token - please login again" });
    }
    return res.status(403).json({ message: "Invalid or expired refresh token" });
  }
});

router.post('/logout', authMiddleware, async (req, res) => {
  try {
    const userId = req.user._id; // ✅ comes from verified JWT payload

    // 🔹 Clear session tokens + mark offline / disabled (not banned — session ended)
    await pool.query(
      `UPDATE "Nurse-users" 
       SET session_token = NULL, refresh_token = NULL, status = $2, account_status = $3
       WHERE _id = $1`,
       [Number(userId), 'offline', 'disabled']
    );

    res.json({ message: "Logged out successfully" });
  } catch (err) {

    res.status(500).json({ error: "Logout failed", details: err.message });
  }
});

router.get("/validate-session",authMiddleware, async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).json({ message: "Unauthorized" });

    const token = authHeader.split(" ")[1];
    if (!token) return res.status(401).json({ message: "No token provided" });
    // Verify JWT
    const payload = jwt.verify(token, process.env.SECRET_KEY);
    const userId = payload._id; // use payload._id safely

    // Check DB for session token
    const userResult = await pool.query(
      `SELECT session_token FROM "Nurse-users" WHERE _id = $1`,
      [userId]
    );

    if (
      userResult.rows.length === 0 ||
      userResult.rows[0].session_token !== token
    ) {
      // Invalidate session
      await pool.query(
        `UPDATE "Nurse-users" 
         SET session_token = NULL, refresh_token = NULL 
         WHERE _id = $1`,
        [userId]
      );
      return res
        .status(401)
        .json({ error: "Session expired. Logged in elsewhere." });
    }

    // Session valid
    res.json({ status:'success', message: "Session valid", user: payload });
  } catch (err) {
    return res.status(403).json({ message: "Invalid or expired token" });
  }
});



router.post("/create-payment-intent", async (req, res) => {
  try {
    const { email, name, plan, currency, customerId } = req.body;
    if (!plan || !Array.isArray(plan) || plan.length === 0) {
      return res.status(400).send({ status: "failed", error: "Invalid plan details." });
    }

    const selectedPlan = plan[0];

    const priceTable = {
      Basic: { monthly: 0, quarterly: 0 },
      Enhanced: { monthly: 29.99, quarterly: 89.99 },
      Comprehensive: { monthly: 44.99, quarterly: 129.99 },
    };

    const planType = selectedPlan.planType;
    const planPeriod = selectedPlan.planPeriod;

    const amount = priceTable[planType]?.[planPeriod];

    if (amount === undefined) {
      return res.status(400).send({ status: "failed", error: "Invalid plan type or period." });
    }

    const customer = await resolveStripeCustomer({ email, name, customerId });

    const ephemeralKey = await stripe.ephemeralKeys.create(
      { customer: customer.id },
      { apiVersion: EPHEMERAL_KEY_API_VERSION }
    );

    // Create Payment Intent
    const paymentIntent = await stripe.paymentIntents.create({
      amount: Math.round(amount * 100), // Convert to cents
      currency: currency || "usd",
      customer: customer.id,
      automatic_payment_methods: { enabled: true },
    });

    res.status(200).send({
      clientSecret: paymentIntent.client_secret,
      ephemeralKey: ephemeralKey.secret,
      customer: customer.id,
      paymentIntentId: paymentIntent.id,
    });

  } catch (error) {
    res.status(500).send({ status: "failed", error: error.message });
  }
});


router.post('/applePay-payment-intent', async (req, res) => {
  try {
    const { planType, period } = req.body;

    if (!planType || !period) {
      return res.status(400).send({ error: "planType and period are required" });
    }

    const priceTable = {
      Basic: { monthly: 0, quarterly: 0 },
      Enhanced: { monthly: 29.99, quarterly: 89.99 },
      Comprehensive: { monthly: 44.99, quarterly: 129.99 },
    };

    const price = priceTable[planType]?.[period];
    if (price === undefined) {
      return res.status(400).send({ error: "Invalid planType or period" });
    }

    const amount = Math.round(price * 100); // Stripe expects cents

    const paymentIntent = await stripe.paymentIntents.create({
      amount,
      currency: 'usd',
      automatic_payment_methods: { enabled: true },
      // payment_method_types: ['card'],
    });

    return res.send({
      clientSecret: paymentIntent.client_secret,
      // amount: (amount / 100).toFixed(2) // send dollars as string for cartItems
      amount:amount / 100
    });

  } catch (err) {
    console.log(err)
    return res.status(500).send({ error: err.message });
  }
});



const PAYPAL_CLIENT = process.env.PAYPAL_SAN_CLIENT_ID;
const PAYPAL_SECRET = process.env.PAYPAL_SAN_SECRET_KEY;
const PAYPAL_API = "https://api-m.sandbox.paypal.com"; // Change to live in production

async function generateAccessToken() {
  const auth = Buffer.from(PAYPAL_CLIENT + ":" + PAYPAL_SECRET).toString("base64");
  const res = await fetch(`${PAYPAL_API}/v1/oauth2/token`, {
    method: "POST",
    body: "grant_type=client_credentials",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
  });
  const data = await res.json();
  return data.access_token;
}


router.post('/paypal-payment-intent', async (req, res) => {
  try {
    const { planType, period } = req.body;

    if (!planType || !period) {
      return res.status(400).send({ error: "planType and period are required" });
    }

    // ✅ Price table
    const priceTable = {
      Basic: { monthly: 0, quarterly: 0 },
      Enhanced: { monthly: 29.99, quarterly: 89.99 },
      Comprehensive: { monthly: 44.99, quarterly: 129.99 },
    };

    const price = priceTable[planType]?.[period];
    if (price === undefined) {
      return res.status(400).send({ error: "Invalid planType or period" });
    }

    const amountStr = Number(price).toFixed(2);

    // ✅ Generate PayPal access token
    const accessToken = await generateAccessToken();

    // ✅ Create PayPal order
    const response = await fetch(`${PAYPAL_API}/v2/checkout/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [
          {
            amount: {
              currency_code: "USD",
              value: amountStr,
            },
          },
        ],
        application_context: {
          return_url:"https://nursevarsity.com/app/paypal-success",
          cancel_url:"https://nursevarsity.com/app/paypal-cancel"
        },
      }),
    });

    // ❌ You forgot to parse the response from PayPal
    const data = await response.json();

    // ✅ Return the created order info
    return res.status(200).json(data);

  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});


// POST /verify-paypal-order
router.post('/verify-paypal-order', async (req, res) => {
  try {
    const { orderId } = req.body; // token from PayPal redirect
    if (!orderId) return res.status(400).json({ error: 'orderId required' });

    const accessToken = await generateAccessToken();

    // Get order details
    const showResp = await fetch(`${PAYPAL_API}/v2/checkout/orders/${orderId}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      }
    });
    const order = await showResp.json();

    // Check status
    // If not captured yet and intent is CAPTURE, capture now:
    if (order.status === 'APPROVED') {
      // capture
      const capResp = await fetch(`${PAYPAL_API}/v2/checkout/orders/${orderId}/capture`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        }
      });
      const capResult = await capResp.json();
      // check capResult for successful capture
      if (capResult.status === 'COMPLETED' || 
          (capResult.purchase_units && capResult.purchase_units[0].payments && capResult.purchase_units[0].payments.captures)) {
        // Payment completed — update DB, return success
        // Update your user / plan here
        return res.json({ status: 'success', data: capResult });
      } else {
        return res.status(400).json({ status: 'failed', data: capResult });
      }
    } else if (order.status === 'COMPLETED') {
      // Already completed (rare)
      // Update DB and return success
      return res.json({ status: 'success', data: order });
    } else {
      return res.status(400).json({ status: 'pending', data: order });
    }
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});


router.delete('/deleteUsersAcc/:id',authMiddleware, async (req, res) => {
  const userId = req.params.id;
  const { reason } = req.body;
  if (!userId) return res.status(400).json({ error: 'Missing Parameter' });

  try {
    // 1. Delete the main user row in Wan‑signup
    await ddb.send(
      new DeleteItemCommand({
        TableName: 'Wan-signup',
        Key: marshall({ _id: userId }),
      }),
    );

    // 2. Delete trips and bookings in parallel
    await Promise.all([
      deleteAllByGSI('Wan-trips', 'UserIdIndex', 'userId', userId),
      deleteAllByGSI('Wan-tripBookings', 'UserIdIndex', 'userId', userId),
    ]);
    await docClient.send(
      new PutCommand({
        TableName: 'Wan-deletedAccounts',
        Item: {
          _id: uuidv4(),
          userId,
          reason,
          timestamp: Date.now(),
        },
      }),
    );
    return res.status(204).send(); // success, no content
  } catch (err) {
    return res.status(500).json({ error: 'Failed to delete user data' });
  }
});


// In your backend payment web route
router.post("/create-checkout-session-web", async (req, res) => {
  try {
    const { planType, period, email, name } = req.body;

    // Validate inputs
    if (!planType || !period || !email) {
      return res.status(400).json({ 
        status: "failed", 
        error: "Missing required fields" 
      });
    }

    const priceTable = {
      Basic: { monthly: 0, quarterly: 0 },
      Enhanced: { monthly: 2999, quarterly: 8999 }, // in cents
      Comprehensive: { monthly: 4499, quarterly: 12999 },
    };

    const amount = priceTable[planType]?.[period];
    if (amount === undefined || amount === 0) {
      return res.status(400).json({ 
        status: "failed", 
        error: "Invalid plan type or period" 
      });
    }

    // Create Stripe Checkout Session
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'usd',
          product_data: {
            name: `${planType} Plan (${period})`,
            description: `NurseVarsity ${planType} subscription`
          },
          unit_amount: amount,
        },
        quantity: 1,
      }],
      mode: 'payment',
      customer_email: email,
      success_url: `https://nursevarsity.com/app/payment-success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `https://nursevarsity.com/app/payment-cancel`,
      // success_url: `http://localhost:5173/app/payment-success?session_id={CHECKOUT_SESSION_ID}`,
      // cancel_url: `http://localhost:5173/app/payment-cancel`,
      metadata: {
        planType,
        planPeriod: period,
        customerName: name,
        customerEmail: email
      },
      // Enable automatic tax calculation if needed
      // automatic_tax: { enabled: true },
    });
    
    res.json({ 
      status: "success",
      sessionId: session.id, 
      checkoutUrl: session.url 
    });

  } catch (error) {
    console.error('Checkout session error:', error);
    res.status(500).json({ 
      status: "failed", 
      error: error.message 
    });
  }
});

router.post("/verify-payment-web", async (req, res) => {
  try {
    const { sessionId, paymentIntent } = req.body;
    
    if (sessionId) {
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      
      if (session.payment_status === 'paid') {
        // Payment successful - update your database here
        return res.json({
          status: "success",
          session: session,
          message: "Payment verified successfully"
        });
      }
    } else if (paymentIntent) {
      const intent = await stripe.paymentIntents.retrieve(paymentIntent);
      
      if (intent.status === 'succeeded') {
        // Payment successful - update your database here
        return res.json({
          status: "success",
          paymentIntent: intent,
          message: "Payment verified successfully"
        });
      }
    }
    
    res.status(400).json({
      status: "failed",
      error: "Payment not successful"
    });
    
  } catch (error) {
    console.error('Verification error:', error);
    res.status(500).json({
      status: "failed",
      error: "Verification failed"
    });
  }
});

//Not using this route anymore
router.post('/paypal-payment-intent-web', async (req, res) => {
  try {
    const { planType, period, email, name, returnUrl, cancelUrl } = req.body;

    if (!planType || !period) {
      return res.status(400).json({ 
        status: "failed", 
        error: "planType and period are required" 
      });
    }

    // Price table
    const priceTable = {
      Basic: { monthly: 0, quarterly: 0 },
      Enhanced: { monthly: 29.99, quarterly: 89.99 },
      Comprehensive: { monthly: 44.99, quarterly: 129.99 },
    };

    const price = priceTable[planType]?.[period];
    if (price === undefined || price === 0) {
      return res.status(400).json({ 
        status: "failed", 
        error: "Invalid planType or period" 
      });
    }

    const amountStr = Number(price).toFixed(2);

    // Generate PayPal access token
    const accessToken = await generateAccessToken();

    // Create PayPal order
    const paypalResponse = await fetch(`${PAYPAL_API}/v2/checkout/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        "PayPal-Request-Id": `order_${Date.now()}`,
      },
      body: JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [{
          amount: {
            currency_code: "USD",
            value: amountStr,
          },
          description: `NurseVarsity ${planType} Plan (${period})`,
          custom_id: `${planType}_${period}_${Date.now()}`,
        }],
        application_context: {
          brand_name: "NurseVarsity",
          locale: "en-US",
          landing_page: "LOGIN",
          shipping_preference: "NO_SHIPPING",
          user_action: "PAY_NOW",
          return_url: returnUrl || `https://nursevarsity.com/app/paypal-success`,
          cancel_url: cancelUrl || `https://nursevarsity.com/app/paypal-cancel`,
        }
      }),
    });

    const paypalData = await paypalResponse.json();

    console.log('PayPal API Response:', paypalData); // Debug log

    // Find approval link from PayPal response
    const approveLink = paypalData.links?.find(link => link.rel === "approve")?.href;
    
    if (approveLink) {
      return res.status(200).json({
        status: "success",
        orderId: paypalData.id,
        approvalUrl: approveLink,
        orderStatus: paypalData.status,
        links: paypalData.links,
        paypalResponse: paypalData // For debugging
      });
    } else {
      return res.status(400).json({
        status: "failed",
        error: "No approval URL found in PayPal response",
        paypalResponse: paypalData
      });
    }

  } catch (err) {
    console.error('PayPal order creation error:', err);
    return res.status(500).json({ 
      status: "failed", 
      error: err.message || "Internal server error",
      details: "Failed to create PayPal order"
    });
  }
});

// CAPTURE PAYPAL PAYMENT
router.post('/capture-paypal-payment-web', async (req, res) => {
  try {
    const { orderId } = req.body;
    
    if (!orderId) {
      return res.status(400).json({ 
        status: "failed", 
        error: "orderId is required" 
      });
    }

    const accessToken = await generateAccessToken();

    // Capture the payment
    const captureResponse = await fetch(
      `${PAYPAL_API}/v2/checkout/orders/${orderId}/capture`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
          "PayPal-Request-Id": `capture_${Date.now()}`,
        },
      }
    );

    const captureData = await captureResponse.json();

    if (captureData.status === "COMPLETED") {
      // Payment successful - update your database here
      return res.json({
        status: "success",
        data: captureData,
        message: "Payment captured successfully"
      });
    } else {
      return res.status(400).json({
        status: "failed",
        data: captureData,
        error: "Payment not completed"
      });
    }
  } catch (err) {
    console.error('PayPal capture error:', err);
    return res.status(500).json({ 
      status: "failed", 
      error: err.message 
    });
  }
});


router.post('/applepay-payment-intent-web', async (req, res) => {
  try {
    const { planType, period, email, name } = req.body;

    if (!planType || !period) {
      return res.status(400).json({ 
        status: "failed", 
        error: "planType and period are required" 
      });
    }

    const priceTable = {
      Basic: { monthly: 0, quarterly: 0 },
      Enhanced: { monthly: 29.99, quarterly: 89.99 },
      Comprehensive: { monthly: 44.99, quarterly: 129.99 },
    };

    const price = priceTable[planType]?.[period];
    if (price === undefined || price === 0) {
      return res.status(400).json({ 
        status: "failed", 
        error: "Invalid planType or period" 
      });
    }

    const amount = Math.round(price * 100); // Stripe expects cents

    // Check if customer exists, create if not
    let customer;
    if (email) {
      const existingCustomers = await stripe.customers.list({
        email: email,
        limit: 1
      });

      if (existingCustomers.data.length > 0) {
        customer = existingCustomers.data[0];
      } else if (name) {
        customer = await stripe.customers.create({ 
          email, 
          name,
          metadata: { source: 'apple_pay_web' }
        });
      }
    }

    // Create payment intent optimized for Apple Pay
    const paymentIntent = await stripe.paymentIntents.create({
      amount,
      currency: 'usd',
      customer: customer?.id,
      payment_method_types: ['card'],
      capture_method: 'automatic',
      metadata: {
        planType,
        planPeriod: period,
        paymentMethod: 'apple_pay',
        customerEmail: email,
        customerName: name
      },
      description: `NurseVarsity ${planType} Plan (${period}) - Apple Pay`,
      statement_descriptor: 'NURSEVARSITY',
      statement_descriptor_suffix: 'Subscription',
    });

    return res.json({
      status: "success",
      clientSecret: paymentIntent.client_secret,
      amount: (amount / 100).toFixed(2),
      currency: 'usd',
      paymentIntentId: paymentIntent.id,
      customerId: customer?.id
    });

  } catch (err) {
    console.error('Apple Pay intent error:', err);
    return res.status(500).json({ 
      status: "failed", 
      error: err.message 
    });
  }
});

module.exports = router;

// ✅ Handle PayPal success and cancel callbacks
router.get("/paypal-success", (req, res) => {
  res.send(`
    <html>
      <body style="text-align:center; padding:50px; font-family:sans-serif;">
        <h2>✅ Payment Successful!</h2>
        <p>You can now close this window and return to the app.</p>
        <script>
          // Redirect back to app deep link
          window.location.href = "nursevarsity://PaypalSuccess";
        </script>
      </body>
    </html>
  `);
});

router.get("/paypal-cancel", (req, res) => {
  res.send(`
    <html>
      <body style="text-align:center; padding:50px; font-family:sans-serif;">
        <h2>❌ Payment Cancelled</h2>
        <p>Transaction was cancelled. You can try again.</p>
        <script>
          // Redirect back to app deep link
          window.location.href = "nursevarsity://SubscriptionScreen";
        </script>
      </body>
    </html>
  `);
});


async function deleteAllByGSI(tableName, indexName, keyName, userId) {
  let ExclusiveStartKey;

  do {
    const query = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: indexName,
        KeyConditionExpression: '#k = :uid',
        ExpressionAttributeNames: { '#k': keyName },
        ExpressionAttributeValues: marshall({ ':uid': userId }),
        ExclusiveStartKey,
      }),
    );

    const deletes = (query.Items || []).map((item) => ({
      DeleteRequest: { Key: item },
    }));

    // DynamoDB batchWrite max 25 items per call
    for (let i = 0; i < deletes.length; i += 25) {
      const chunk = deletes.slice(i, i + 25);
      await ddb.send(
        new BatchWriteItemCommand({
          RequestItems: { [tableName]: chunk },
        }),
      );
    }

    ExclusiveStartKey = query.LastEvaluatedKey;
  } while (ExclusiveStartKey);
}