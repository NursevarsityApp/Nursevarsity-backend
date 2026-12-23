const jwt = require('jsonwebtoken');
const AWS = require('aws-sdk');
const config = require('../config');

const SECRET = process.env.SECRET_KEY;
const ADMINS_TABLE = 'Nurse-Admins';

AWS.config.update({
  region: config.AWS_REGION,
  accessKeyId: config.AWS_ACCESS_KEY_ID,
  secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
});

const dynamodb = new AWS.DynamoDB.DocumentClient({ region: config.AWS_REGION });

/**
 * Admin JWT middleware — same contract as /admins login tokens (SECRET_KEY, adminId in payload).
 */
async function adminAuth(req, res, next) {
  if (!SECRET) {
    console.error('adminAuth: SECRET_KEY is not configured');
    return res.status(500).json({ error: 'Server misconfiguration' });
  }

  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'No token', message: 'Unauthorized: No token provided' });
  }

  const token = auth.split(' ')[1];
  try {
    const decoded = jwt.verify(token, SECRET);
    const adminId = decoded.adminId;
    if (!adminId) {
      return res.status(401).json({ error: 'Invalid token' });
    }

    const result = await dynamodb
      .get({ TableName: ADMINS_TABLE, Key: { adminId } })
      .promise();

    if (!result.Item) {
      return res.status(401).json({ error: 'Admin not found' });
    }
    if (result.Item.status === 'Suspended') {
      return res.status(403).json({ error: 'Forbidden' });
    }

    req.admin = decoded;
    req.adminRecord = result.Item;
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid token', message: 'Unauthorized: Token expired or invalid' });
  }
}

module.exports = { adminAuth };