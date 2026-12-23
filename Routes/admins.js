const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const AWS = require('aws-sdk');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const nodemailer = require('nodemailer');
const config = require('../config');

function createAdminMailer() {
  const user =
    process.env.ADMIN_SMTP_USER ||
    process.env.GMAIL_USER ||
    'vipmetechnologies2023@gmail.com';
  const pass = process.env.ADMIN_SMTP_PASS || process.env.GMAIL_APP_PASSWORD || '';
  if (!pass) {
    console.warn(
      'Admin mailer: set ADMIN_SMTP_PASS or GMAIL_APP_PASSWORD in env (hardcoded credentials removed).',
    );
  }
  return nodemailer.createTransport({
    service: 'Gmail',
    auth: { user, pass },
  });
}

const mailer = createAdminMailer();

AWS.config.update({
  region: config.AWS_REGION,
  accessKeyId: config.AWS_ACCESS_KEY_ID,
  secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
});

const dynamodb = new AWS.DynamoDB.DocumentClient();
const TABLE = 'Nurse-Admins';
const SECRET = process.env.SECRET_KEY;

/* ─────────────────────────────────────────
   Admin JWT middleware (DynamoDB-backed)
───────────────────────────────────────── */
async function adminAuth(req, res, next) {
  try {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Bearer ')) {
      return res.status(401).json({ message: 'Unauthorized: No token provided' });
    }
    const token = auth.split(' ')[1];

    let payload;
    try {
      payload = jwt.verify(token, SECRET);
    } catch {
      return res.status(401).json({ message: 'Unauthorized: Token expired or invalid' });
    }

    // Verify admin still exists in DB
    const result = await dynamodb
      .get({ TableName: TABLE, Key: { adminId: payload.adminId } })
      .promise();

    if (!result.Item) {
      return res.status(401).json({ message: 'Unauthorized: Admin not found' });
    }

    req.admin = payload;          // { adminId, email, role }
    req.adminRecord = result.Item; // full record (with passwordHash)
    next();
  } catch (err) {
    console.error('adminAuth error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  }
}

/* strip passwordHash before sending to client */
function safe(admin) {
  if (!admin) return null;
  const { passwordHash, passwordResetTokenHash, passwordResetExpiresAt, ...rest } = admin;
  return rest;
}

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour

function hashPasswordResetToken(token) {
  return crypto.createHash('sha256').update(String(token).trim(), 'utf8').digest('hex');
}

function timingSafeEqualHex(a, b) {
  try {
    const ba = Buffer.from(a, 'hex');
    const bb = Buffer.from(b, 'hex');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

async function findAdminByEmailNorm(email) {
  const normalized = String(email).toLowerCase().trim();
  if (!normalized) return null;
  const scanResult = await dynamodb
    .scan({
      TableName: TABLE,
      FilterExpression: 'email = :e',
      ExpressionAttributeValues: { ':e': normalized },
    })
    .promise();
  if (!scanResult.Items || scanResult.Items.length === 0) return null;
  return scanResult.Items[0];
}

async function issuePasswordResetForAdmin(admin) {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashPasswordResetToken(token);
  const expiresAt = Date.now() + RESET_TOKEN_TTL_MS;

  await dynamodb
    .update({
      TableName: TABLE,
      Key: { adminId: admin.adminId },
      UpdateExpression: 'SET passwordResetTokenHash = :th, passwordResetExpiresAt = :exp',
      ExpressionAttributeValues: {
        ':th': tokenHash,
        ':exp': expiresAt,
      },
    })
    .promise();

  const baseUrl = (process.env.ADMIN_PORTAL_URL || 'http://localhost:5173').replace(/\/$/, '');
  const resetUrl = `${baseUrl}/reset-password?email=${encodeURIComponent(admin.email)}&token=${encodeURIComponent(token)}`;
  const fromAddr =
    process.env.ADMIN_EMAIL_FROM || '"NurseVarsity Admin" <vipmetechnologies2023@gmail.com>';

  const html = `
      <div style="font-family:sans-serif;max-width:520px;margin:auto;border:1px solid #ebe7e9;border-radius:12px;overflow:hidden">
        <div style="background:#220814;padding:24px 32px;text-align:center">
          <h1 style="color:#ef62a4;margin:0;font-size:22px">NurseVarsity Admin</h1>
        </div>
        <div style="padding:32px">
          <p style="margin:0 0 16px;color:#220814;font-size:15px">Hi <strong>${admin.name || 'there'}</strong>,</p>
          <p style="color:#613d4e;font-size:14px;line-height:1.6">
            We received a request to reset the password for your admin account. Use the button below or copy your reset token.
            This link expires in one hour.
          </p>
          <div style="text-align:center;margin:28px 0">
            <a href="${resetUrl}" style="display:inline-block;background:#ef62a4;color:#fff;text-decoration:none;padding:12px 28px;border-radius:999px;font-size:14px;font-weight:600">
              Reset password
            </a>
          </div>
          <p style="color:#8a7c82;font-size:12px;word-break:break-all;margin:0 0 8px">Or open this link:</p>
          <p style="color:#ef62a4;font-size:11px;word-break:break-all;margin:0 0 24px">${resetUrl}</p>
          <div style="background:#f5f5f5;border-radius:8px;padding:16px;margin:0 0 16px">
            <p style="margin:0 0 8px;font-size:12px;color:#8a7c82">Reset token (paste on reset page if needed)</p>
            <code style="font-size:11px;word-break:break-all;color:#220814">${token}</code>
          </div>
          <p style="color:#613d4e;font-size:13px;line-height:1.6">
            If you did not request this, you can ignore this email.
          </p>
        </div>
      </div>`;

  await mailer.sendMail({
    from: fromAddr,
    to: admin.email,
    subject: 'Reset your NurseVarsity Admin password',
    html,
  });
}

/* ─────────────────────────────────────────
   POST /admins/login
───────────────────────────────────────── */
router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ message: 'Email and password are required' });
  }

  try {
    const scanResult = await dynamodb
      .scan({
        TableName: TABLE,
        FilterExpression: 'email = :e',
        ExpressionAttributeValues: { ':e': email.toLowerCase().trim() },
      })
      .promise();

    if (!scanResult.Items || scanResult.Items.length === 0) {
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    const admin = scanResult.Items[0];

    if (admin.status === 'Suspended') {
      return res
        .status(403)
        .json({ message: 'Account suspended. Please contact a Super Admin.' });
    }

    const match = await bcrypt.compare(password, admin.passwordHash);
    if (!match) {
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    const now = new Date().toISOString();

    // Update lastLoginAt + set Online
    await dynamodb
      .update({
        TableName: TABLE,
        Key: { adminId: admin.adminId },
        UpdateExpression: 'SET lastLoginAt = :now, #st = :status',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: { ':now': now, ':status': 'Online' },
      })
      .promise();

    const token = jwt.sign(
      { adminId: admin.adminId, email: admin.email, role: admin.role },
      SECRET,
      { expiresIn: '8h' }
    );
    const refreshToken = jwt.sign(
      { adminId: admin.adminId, email: admin.email, role: admin.role },
      SECRET,
      { expiresIn: '30d' }
    );

    const updatedAdmin = { ...admin, status: 'Online', lastLoginAt: now };

    return res.json({ token, refreshToken, admin: safe(updatedAdmin) });
  } catch (err) {
    console.error('Admin login error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

/* ─────────────────────────────────────────
   POST /admins/refresh
───────────────────────────────────────── */
router.post('/refresh', async (req, res) => {
  const { refreshToken } = req.body;
  if (!refreshToken) {
    return res.status(400).json({ message: 'refreshToken is required' });
  }
  try {
    const payload = jwt.verify(refreshToken, SECRET);
    const token = jwt.sign(
      { adminId: payload.adminId, email: payload.email, role: payload.role },
      SECRET,
      { expiresIn: '8h' }
    );
    return res.json({ token });
  } catch {
    return res.status(403).json({ message: 'Invalid or expired refresh token' });
  }
});

/* ─────────────────────────────────────────
   POST /admins/forgot-password  (public)
   Sends reset token to admin email if account exists and is active.
───────────────────────────────────────── */
const FORGOT_PASSWORD_OK_MSG = {
  message:
    'If an account exists for that email, we sent instructions to reset your password. Check your inbox.',
};

router.post('/forgot-password', async (req, res) => {
  const { email } = req.body;
  if (!email || typeof email !== 'string') {
    return res.status(400).json({ message: 'Email is required' });
  }
  try {
    const admin = await findAdminByEmailNorm(email);
    if (!admin || admin.status === 'Suspended') {
      return res.json(FORGOT_PASSWORD_OK_MSG);
    }
    await issuePasswordResetForAdmin(admin);
    return res.json(FORGOT_PASSWORD_OK_MSG);
  } catch (err) {
    console.error('Forgot password error:', err);
    return res.status(500).json({ message: 'Could not send reset email. Try again later.' });
  }
});

/* ─────────────────────────────────────────
   POST /admins/reset-password  (public)
───────────────────────────────────────── */
router.post('/reset-password', async (req, res) => {
  const { email, token, newPassword } = req.body;
  if (!email || !token || !newPassword) {
    return res.status(400).json({ message: 'Email, token, and new password are required' });
  }
  if (String(newPassword).length < 6) {
    return res.status(400).json({ message: 'Password must be at least 6 characters' });
  }
  try {
    const admin = await findAdminByEmailNorm(email);
    if (!admin || !admin.passwordResetTokenHash || admin.passwordResetExpiresAt == null) {
      return res.status(400).json({
        message: 'Invalid or expired reset link. Please request a new password reset.',
      });
    }
    if (Date.now() > Number(admin.passwordResetExpiresAt)) {
      return res.status(400).json({
        message: 'This reset link has expired. Please request a new password reset.',
      });
    }
    const providedHash = hashPasswordResetToken(token);
    if (!timingSafeEqualHex(providedHash, admin.passwordResetTokenHash)) {
      return res.status(400).json({
        message: 'Invalid or expired reset link. Please request a new password reset.',
      });
    }

    const newHash = await bcrypt.hash(String(newPassword), 10);
    await dynamodb
      .update({
        TableName: TABLE,
        Key: { adminId: admin.adminId },
        UpdateExpression:
          'SET passwordHash = :h REMOVE passwordResetTokenHash, passwordResetExpiresAt',
        ExpressionAttributeValues: { ':h': newHash },
      })
      .promise();

    return res.json({
      message: 'Password updated successfully. You can sign in with your new password.',
    });
  } catch (err) {
    console.error('Reset password error:', err);
    return res.status(500).json({ message: 'Could not reset password. Try again.' });
  }
});

/* ─────────────────────────────────────────
   POST /admins/me/request-password-reset  (protected)
   Sends reset email to the logged-in admin’s address (e.g. from Account Settings).
───────────────────────────────────────── */
router.post('/me/request-password-reset', adminAuth, async (req, res) => {
  try {
    const admin = req.adminRecord;
    if (!admin || admin.status === 'Suspended') {
      return res.status(403).json({ message: 'Cannot send reset for this account' });
    }
    await issuePasswordResetForAdmin(admin);
    return res.json({
      message: `We sent a password reset link to ${admin.email}.`,
    });
  } catch (err) {
    console.error('Request password reset (me) error:', err);
    return res.status(500).json({ message: 'Could not send reset email. Try again later.' });
  }
});

/* ─────────────────────────────────────────
   POST /admins/logout  (protected)
───────────────────────────────────────── */
router.post('/logout', adminAuth, async (req, res) => {
  try {
    await dynamodb
      .update({
        TableName: TABLE,
        Key: { adminId: req.admin.adminId },
        UpdateExpression: 'SET #st = :status',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: { ':status': 'Offline' },
      })
      .promise();
    return res.json({ message: 'Logged out successfully' });
  } catch (err) {
    console.error('Logout error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

/* ─────────────────────────────────────────
   GET /admins/me  (protected)
───────────────────────────────────────── */
router.get('/me', adminAuth, (req, res) => {
  return res.json({ admin: safe(req.adminRecord) });
});

/* ─────────────────────────────────────────
   GET /admins  (protected)
───────────────────────────────────────── */
router.get('/', adminAuth, async (req, res) => {
  try {
    const result = await dynamodb.scan({ TableName: TABLE }).promise();
    return res.json({ admins: (result.Items || []).map(safe) });
  } catch (err) {
    console.error('List admins error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

/* ─────────────────────────────────────────
   GET /admins/:id  (protected)
───────────────────────────────────────── */
router.get('/:id', adminAuth, async (req, res) => {
  try {
    const result = await dynamodb
      .get({ TableName: TABLE, Key: { adminId: req.params.id } })
      .promise();
    if (!result.Item) {
      return res.status(404).json({ message: 'Admin not found' });
    }
    return res.json({ admin: safe(result.Item) });
  } catch (err) {
    console.error('Get admin error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

/* ─────────────────────────────────────────
   POST /admins/create  (protected, Super Admin only)
───────────────────────────────────────── */
router.post('/create', adminAuth, async (req, res) => {
  if (req.admin.role !== 'Super Admin') {
    return res.status(403).json({ message: 'Only Super Admins can create admins' });
  }

  const { name, email, password, phone, location, role, customRoleName, permissions } = req.body;

  if (!name || !email || !password) {
    return res.status(400).json({ message: 'name, email, and password are required' });
  }

  try {
    // Ensure email is unique (scan — no GSI needed)
    const existing = await dynamodb
      .scan({
        TableName: TABLE,
        FilterExpression: 'email = :e',
        ExpressionAttributeValues: { ':e': email.toLowerCase().trim() },
      })
      .promise();

    if (existing.Items && existing.Items.length > 0) {
      return res.status(409).json({ message: 'An admin with this email already exists' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const encodedName = encodeURIComponent(name.trim());

    const newAdmin = {
      adminId: uuidv4(),
      name: name.trim(),
      email: email.toLowerCase().trim(),
      phone: phone || '',
      location: location || '',
      role: role || 'General Admin',
      customRoleName: role === 'Custom' ? (customRoleName || '') : undefined,
      status: 'Offline',
      avatar: `https://ui-avatars.com/api/?name=${encodedName}&background=ef62a4&color=fff&size=200`,
      permissions: permissions || {
        dashboard: false,
        users: false,
        dailyDose: false,
        questionBank: false,
        studyMaterial: false,
        lounge: false,
        subscriptions: false,
        storiesUpdate: false,
        support: false,
      },
      passwordHash,
      createdAt: new Date().toISOString(),
      lastLoginAt: null,
      createdBy: req.admin.adminId,
    };

    await dynamodb.put({ TableName: TABLE, Item: newAdmin }).promise();

    return res.status(201).json({ message: 'Admin created successfully', admin: safe(newAdmin) });
  } catch (err) {
    console.error('Create admin error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

/* ─────────────────────────────────────────
   PUT /admins/:id  (protected)
   Own profile OR Super Admin can update anyone
───────────────────────────────────────── */
router.put('/:id', adminAuth, async (req, res) => {
  const isSelf = req.admin.adminId === req.params.id;
  const isSuperAdmin = req.admin.role === 'Super Admin';

  if (!isSelf && !isSuperAdmin) {
    return res.status(403).json({ message: 'Forbidden' });
  }

  const { name, phone, location, role, customRoleName, avatar, permissions, notifications } = req.body;

  const setParts = [];
  const names = {};
  const values = {};

  if (name !== undefined) {
    setParts.push('#nm = :name');
    names['#nm'] = 'name';
    values[':name'] = name;
  }
  if (phone !== undefined) {
    setParts.push('phone = :phone');
    values[':phone'] = phone;
  }
  if (location !== undefined) {
    setParts.push('#loc = :loc');
    names['#loc'] = 'location';
    values[':loc'] = location;
  }
  if (role !== undefined && isSuperAdmin) {
    setParts.push('#r = :role');
    names['#r'] = 'role';
    values[':role'] = role;
  }
  if (customRoleName !== undefined) {
    setParts.push('customRoleName = :crn');
    values[':crn'] = customRoleName;
  }
  if (avatar !== undefined) {
    setParts.push('avatar = :avatar');
    values[':avatar'] = avatar;
  }
  if (permissions !== undefined && isSuperAdmin) {
    setParts.push('permissions = :perms');
    values[':perms'] = permissions;
  }
  if (notifications !== undefined) {
    setParts.push('notifications = :notifs');
    values[':notifs'] = notifications;
  }

  if (setParts.length === 0) {
    return res.status(400).json({ message: 'No fields to update' });
  }

  setParts.push('updatedAt = :ua');
  values[':ua'] = new Date().toISOString();

  try {
    const result = await dynamodb
      .update({
        TableName: TABLE,
        Key: { adminId: req.params.id },
        UpdateExpression: `SET ${setParts.join(', ')}`,
        ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      })
      .promise();

    return res.json({ admin: safe(result.Attributes) });
  } catch (err) {
    console.error('Update admin error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

/* ─────────────────────────────────────────
   PUT /admins/:id/suspend  (Super Admin only)
───────────────────────────────────────── */
router.put('/:id/suspend', adminAuth, async (req, res) => {
  if (req.admin.role !== 'Super Admin') {
    return res.status(403).json({ message: 'Only Super Admins can suspend admins' });
  }
  if (req.admin.adminId === req.params.id) {
    return res.status(400).json({ message: 'Cannot suspend yourself' });
  }

  try {
    const result = await dynamodb
      .update({
        TableName: TABLE,
        Key: { adminId: req.params.id },
        UpdateExpression: 'SET #st = :status',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: { ':status': 'Suspended' },
        ReturnValues: 'ALL_NEW',
      })
      .promise();
    return res.json({ admin: safe(result.Attributes) });
  } catch (err) {
    console.error('Suspend admin error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

/* ─────────────────────────────────────────
   PUT /admins/:id/reactivate  (Super Admin only)
───────────────────────────────────────── */
router.put('/:id/reactivate', adminAuth, async (req, res) => {
  if (req.admin.role !== 'Super Admin') {
    return res.status(403).json({ message: 'Only Super Admins can reactivate admins' });
  }

  try {
    const result = await dynamodb
      .update({
        TableName: TABLE,
        Key: { adminId: req.params.id },
        UpdateExpression: 'SET #st = :status',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: { ':status': 'Online' },
        ReturnValues: 'ALL_NEW',
      })
      .promise();
    return res.json({ admin: safe(result.Attributes) });
  } catch (err) {
    console.error('Reactivate admin error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

/* ─────────────────────────────────────────
   DELETE /admins/:id  (Super Admin only)
───────────────────────────────────────── */
router.delete('/:id', adminAuth, async (req, res) => {
  if (req.admin.role !== 'Super Admin') {
    return res.status(403).json({ message: 'Only Super Admins can delete admins' });
  }
  if (req.admin.adminId === req.params.id) {
    return res.status(400).json({ message: 'Cannot delete yourself' });
  }

  try {
    await dynamodb
      .delete({ TableName: TABLE, Key: { adminId: req.params.id } })
      .promise();
    return res.json({ message: 'Admin deleted successfully' });
  } catch (err) {
    console.error('Delete admin error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

/* ─────────────────────────────────────────
   PUT /admins/:id/password  (protected)
───────────────────────────────────────── */
router.put('/:id/password', adminAuth, async (req, res) => {
  const isSelf = req.admin.adminId === req.params.id;
  const isSuperAdmin = req.admin.role === 'Super Admin';

  if (!isSelf && !isSuperAdmin) {
    return res.status(403).json({ message: 'Forbidden' });
  }

  const { currentPassword, newPassword } = req.body;
  if (!newPassword || newPassword.length < 6) {
    return res.status(400).json({ message: 'newPassword must be at least 6 characters' });
  }

  try {
    const record = await dynamodb
      .get({ TableName: TABLE, Key: { adminId: req.params.id } })
      .promise();

    if (!record.Item) {
      return res.status(404).json({ message: 'Admin not found' });
    }

    // Changing own password requires current password verification
    if (isSelf && currentPassword) {
      const ok = await bcrypt.compare(currentPassword, record.Item.passwordHash);
      if (!ok) {
        return res.status(401).json({ message: 'Current password is incorrect' });
      }
    }

    const newHash = await bcrypt.hash(newPassword, 10);

    await dynamodb
      .update({
        TableName: TABLE,
        Key: { adminId: req.params.id },
        UpdateExpression: 'SET passwordHash = :h',
        ExpressionAttributeValues: { ':h': newHash },
      })
      .promise();

    return res.json({ message: 'Password updated successfully' });
  } catch (err) {
    console.error('Change password error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

/* ─────────────────────────────────────────
   POST /admins/:id/send-credentials  (Super Admin only)
   Emails the admin their login details
───────────────────────────────────────── */
router.post('/:id/send-credentials', adminAuth, async (req, res) => {
  if (req.admin.role !== 'Super Admin') {
    return res.status(403).json({ message: 'Only Super Admins can send credentials' });
  }

  try {
    const result = await dynamodb
      .get({ TableName: TABLE, Key: { adminId: req.params.id } })
      .promise();

    if (!result.Item) {
      return res.status(404).json({ message: 'Admin not found' });
    }

    const admin = result.Item;
    const loginUrl = process.env.ADMIN_PORTAL_URL || 'https://nursevarsity.com/admin/';

    const html = `
      <div style="font-family:sans-serif;max-width:520px;margin:auto;border:1px solid #ebe7e9;border-radius:12px;overflow:hidden">
        <div style="background:#220814;padding:24px 32px;text-align:center">
          <h1 style="color:#ef62a4;margin:0;font-size:22px">NurseVarsity Admin</h1>
        </div>
        <div style="padding:32px">
          <p style="margin:0 0 16px;color:#220814;font-size:15px">Hi <strong>${admin.name}</strong>,</p>
          <p style="color:#613d4e;font-size:14px;line-height:1.6">
            A Super Admin has created an account for you on the NurseVarsity Admin Portal.
            Use the credentials below to sign in.
          </p>
          <div style="background:#fff5fa;border:1px solid #f9c3dd;border-radius:8px;padding:20px;margin:24px 0">
            <p style="margin:0 0 8px;font-size:13px;color:#8a7c82">Portal URL</p>
            <a href="${loginUrl}" style="color:#ef62a4;font-size:14px;font-weight:600">${loginUrl}</a>
            <hr style="border:none;border-top:1px solid #f9c3dd;margin:16px 0">
            <p style="margin:0 0 4px;font-size:13px;color:#8a7c82">Email</p>
            <p style="margin:0 0 16px;font-size:14px;font-weight:600;color:#220814">${admin.email}</p>
            <p style="margin:0 0 4px;font-size:13px;color:#8a7c82">Temporary Password</p>
            <p style="margin:0;font-size:14px;font-weight:600;color:#220814;letter-spacing:1px">
              ${req.body.plainPassword || '(provided separately)'}
            </p>
          </div>
          <p style="color:#613d4e;font-size:13px;line-height:1.6">
            Please change your password after your first login via <em>Account Settings → Change Password</em>.
          </p>
          <p style="margin-top:24px;color:#8a7c82;font-size:12px">
            This email was sent by the NurseVarsity Admin team. Do not share your credentials.
          </p>
        </div>
      </div>`;

    await mailer.sendMail({
      from: '"NurseVarsity Admin" <vipmetechnologies2023@gmail.com>',
      to: admin.email,
      subject: 'Your NurseVarsity Admin Portal Credentials',
      html,
    });

    return res.json({ message: `Credentials sent to ${admin.email}` });
  } catch (err) {
    console.error('Send credentials error:', err);
    return res.status(500).json({ message: 'Failed to send credentials email' });
  }
});

/* ─────────────────────────────────────────
   POST /admins/:id/avatar  (protected)
   Upload avatar image to S3, update admin record
───────────────────────────────────────── */
router.post('/:id/avatar', adminAuth, async (req, res) => {
  const isSelf = req.admin.adminId === req.params.id;
  const isSuperAdmin = req.admin.role === 'Super Admin';

  if (!isSelf && !isSuperAdmin) {
    return res.status(403).json({ message: 'Forbidden' });
  }

  if (!req.files || !req.files.avatar) {
    return res.status(400).json({ message: 'No file provided. Send file as field "avatar".' });
  }

  const file = req.files.avatar;
  const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  if (!allowedTypes.includes(file.mimetype)) {
    return res.status(400).json({ message: 'Only JPEG, PNG, WebP or GIF images are allowed.' });
  }
  if (file.size > 5 * 1024 * 1024) {
    return res.status(400).json({ message: 'Image must be smaller than 5 MB.' });
  }

  try {
    const ext = file.name.split('.').pop().toLowerCase() || 'jpg';
    const key = `admins/${req.params.id}/avatar_${Date.now()}.${ext}`;
    const bucket = process.env.BUCKET_NAME;

    const s3 = new AWS.S3();
    await s3.putObject({
      Bucket: bucket,
      Key: key,
      Body: file.data,
      ContentType: file.mimetype,
    }).promise();

    const avatarUrl = `https://${bucket}.s3.${config.AWS_REGION}.amazonaws.com/${key}`;

    const result = await dynamodb
      .update({
        TableName: TABLE,
        Key: { adminId: req.params.id },
        UpdateExpression: 'SET avatar = :url, updatedAt = :ua',
        ExpressionAttributeValues: { ':url': avatarUrl, ':ua': new Date().toISOString() },
        ReturnValues: 'ALL_NEW',
      })
      .promise();

    return res.json({ avatarUrl, admin: safe(result.Attributes) });
  } catch (err) {
    console.error('Avatar upload error:', err);
    return res.status(500).json({ message: 'Failed to upload avatar' });
  }
});

module.exports = router;
