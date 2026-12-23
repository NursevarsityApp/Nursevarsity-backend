const { authMiddleware } = require('../jwtauth');

/** Validates JWT when present; allows anonymous when Authorization is omitted (signup image upload). */
function optionalAuth(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) {
    return next();
  }
  return authMiddleware(req, res, next);
}

module.exports = { optionalAuth };