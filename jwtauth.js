const jwt = require("jsonwebtoken");
const secretKey = process.env.SECRET_KEY;
let pool;
try {
  pool = require("./RdsDb");
} catch (e) {
  pool = null;
}

function generateToken(user) {
  // user should have _id and email from DB
  return jwt.sign(
    { _id: user._id, email: user.email },
    secretKey,
    { expiresIn: "1h" } // access token: 1 hour (refresh token is 30d; frontend refreshes before expiry)
  );
}

async function authMiddleware(req, res, next) {
  try {
    if (!req.headers || !req.headers.authorization) {
      return res.status(401).json({ message: 'Unauthorized: No token provided' });
    }

    const tokenHeader = req.headers.authorization;
    const token = tokenHeader.split(' ')[1];

    if (!token) {
      return res.status(401).json({ message: 'Unauthorized: Invalid token format' });
    }

    let payload;
    try {
      payload = jwt.verify(token, secretKey);
    } catch (err) {
      return res.status(401).json({ message: 'Unauthorized: Token expired or invalid' });
    }

    // Enforce single session: request token must match DB session_token (log out other device)
    if (pool) {
      const sessionResult = await pool.query(
        'SELECT session_token FROM "Nurse-users" WHERE _id = $1',
        [payload._id]
      );
      if (sessionResult.rows.length === 0) {
        return res.status(401).json({ message: 'Unauthorized: User not found' });
      }
      const dbToken = sessionResult.rows[0].session_token;
      if (!dbToken || dbToken !== token) {
        return res.status(401).json({ message: 'Unauthorized: Session invalid or logged in elsewhere' });
      }
    }

    req.user = payload;
    next();
  } catch (err) {
    console.error('Auth Middleware Error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  }
}
function generateRefreshToken(user) {
  return jwt.sign(
    { _id: user._id, email: user.email },
    secretKey,
    { expiresIn: "30d" } // longer life
  );
}

function refreshToken(req, res) {
  const refreshToken = req.body.refreshToken;

  jwt.verify(refreshToken, secretKey, (err, decoded) => {
    if (err) {
      return res.status(403).json({ message: "Forbidden" });
    }
    const newAccessToken = generateToken({
      _id: decoded._id,
      email: decoded.email,
    });
    res.json({ accessToken: newAccessToken });
  });
}

module.exports = {
  generateToken,
  authMiddleware,
  refreshToken,
  generateRefreshToken,
};
