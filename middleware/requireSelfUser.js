/**
 * Ensures authenticated user can only act on their own user id (params :userId or :id).
 */
function requireSelfUserId(paramName = 'userId') {
  return (req, res, next) => {
    const targetId = req.params[paramName];
    const authId = req.user?._id;
    if (!authId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (String(targetId) !== String(authId)) {
      return res.status(403).json({ error: 'Forbidden: cannot modify another user' });
    }
    next();
  };
}

module.exports = { requireSelfUserId };