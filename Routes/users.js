const express = require('express');
const router = express.Router();
const config = require('../config');
const AWS = require('aws-sdk');
const { adminAuth } = require('../middleware/adminAuth');
const pool = require('../RdsDb');

AWS.config.update({
  region: config.AWS_REGION,
  accessKeyId: config.AWS_ACCESS_KEY_ID,
  secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
});

/* ── Helper: extract planType from jsonb that may be object OR array ── */
const PLAN_TYPE_EXPR = `
  CASE
    WHEN jsonb_typeof(selected_plan) = 'array'  THEN selected_plan -> 0 ->> 'planType'
    WHEN jsonb_typeof(selected_plan) = 'object' THEN selected_plan ->> 'planType'
    ELSE NULL
  END
`;

/* ── GET /users/admin/stats ──────────────────────────────────────── */
router.get('/admin/stats', adminAuth, async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT
          COUNT(*)                                                                     AS total,
          COUNT(*) FILTER (WHERE status = 'online')                                   AS online_count,
          COUNT(*) FILTER (WHERE account_status = 'Active')                           AS active_count,
          COUNT(*) FILTER (WHERE account_status IN ('disabled','Inactive','inactive')) AS inactive_count,
          COUNT(*) FILTER (WHERE account_status = 'admin_deleted')                    AS deleted_count,
          COUNT(*) FILTER (WHERE LOWER(gender) = 'female')                            AS female_count,
          COUNT(*) FILTER (WHERE LOWER(gender) = 'male')                              AS male_count,
          COUNT(*) FILTER (WHERE LOWER(gender) = 'prefer_not_say')                    AS prefer_not_say_count,
          COUNT(*) FILTER (WHERE created_at::date = CURRENT_DATE)                     AS new_today,
          COUNT(*) FILTER (WHERE ${PLAN_TYPE_EXPR} = 'Basic')         AS basic_count,
          COUNT(*) FILTER (WHERE ${PLAN_TYPE_EXPR} = 'Enhanced')      AS enhanced_count,
          COUNT(*) FILTER (WHERE ${PLAN_TYPE_EXPR} = 'Comprehensive') AS comprehensive_count,
          COUNT(*) FILTER (WHERE ${PLAN_TYPE_EXPR} = 'Basic' AND LOWER(gender) = 'female')         AS basic_female_count,
          COUNT(*) FILTER (WHERE ${PLAN_TYPE_EXPR} = 'Basic' AND LOWER(gender) = 'male')           AS basic_male_count,
          COUNT(*) FILTER (WHERE ${PLAN_TYPE_EXPR} = 'Basic' AND LOWER(gender) = 'prefer_not_say') AS basic_prefer_not_say_count,
          COUNT(*) FILTER (WHERE ${PLAN_TYPE_EXPR} = 'Enhanced' AND LOWER(gender) = 'female')         AS enhanced_female_count,
          COUNT(*) FILTER (WHERE ${PLAN_TYPE_EXPR} = 'Enhanced' AND LOWER(gender) = 'male')           AS enhanced_male_count,
          COUNT(*) FILTER (WHERE ${PLAN_TYPE_EXPR} = 'Enhanced' AND LOWER(gender) = 'prefer_not_say') AS enhanced_prefer_not_say_count,
          COUNT(*) FILTER (WHERE ${PLAN_TYPE_EXPR} = 'Comprehensive' AND LOWER(gender) = 'female')         AS comprehensive_female_count,
          COUNT(*) FILTER (WHERE ${PLAN_TYPE_EXPR} = 'Comprehensive' AND LOWER(gender) = 'male')           AS comprehensive_male_count,
          COUNT(*) FILTER (WHERE ${PLAN_TYPE_EXPR} = 'Comprehensive' AND LOWER(gender) = 'prefer_not_say') AS comprehensive_prefer_not_say_count
        FROM "Nurse-users"
      `);
      res.json({ success: true, stats: result.rows[0] });
    } catch (err) {
      console.error('Admin user stats error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

/* ── GET /users/admin/list ───────────────────────────────────────── */
router.get('/admin/list', adminAuth, async (req, res) => {
  try {
    const { search, plan, page = '1', limit = '50' } = req.query;
    const pageNum  = Math.max(1, parseInt(page,  10));
    const pageSize = Math.min(100, Math.max(1, parseInt(limit, 10)));
    const offset   = (pageNum - 1) * pageSize;

    const conditions = [];
    const values     = [];
    let   idx        = 1;

    if (search && search.trim()) {
      const s = `%${search.trim().toLowerCase()}%`;
      conditions.push(
        `(LOWER(first_name || ' ' || last_name) LIKE $${idx} OR LOWER(email) LIKE $${idx} OR LOWER(user_name) LIKE $${idx})`
      );
      values.push(s);
      idx++;
    }

    if (plan && plan !== 'all' && plan !== 'All') {
      const planMap = {
        basic: 'Basic',
        enhanced: 'Enhanced',
        comprehensive: 'Comprehensive',
        Basic: 'Basic',
        Enhanced: 'Enhanced',
        Comprehensive: 'Comprehensive',
      };
      const planType = planMap[plan] || plan;
      conditions.push(`(${PLAN_TYPE_EXPR}) = $${idx}`);
      values.push(planType);
      idx++;
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const countResult = await pool.query(
      `SELECT COUNT(*) FROM "Nurse-users" ${where}`,
      values
    );
    const total = parseInt(countResult.rows[0].count, 10);

    const dataResult = await pool.query(
      `SELECT _id, first_name, last_name, email, mobile, user_type, education_level,
              institution, graduation_year, gender, country, state,
              user_name, profile_img, unique_id, selected_plan,
              status, account_status, created_at, timezone
       FROM "Nurse-users"
       ${where}
       ORDER BY created_at DESC
       LIMIT $${idx} OFFSET $${idx + 1}`,
      [...values, pageSize, offset]
    );

    res.json({
      success: true,
      users: dataResult.rows,
      total,
      page: pageNum,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    });
  } catch (err) {
    console.error('Admin list users error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ── GET /users/admin/:id ────────────────────────────────────────── */
router.get('/admin/:id', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    // Support both numeric _id and UUID unique_id
    const result = await pool.query(
      `SELECT _id, first_name, last_name, email, mobile, user_type, education_level,
              institution, graduation_year, gender, country, state,
              user_name, profile_img, unique_id, selected_plan,
              status, account_status, created_at, timezone
       FROM "Nurse-users"
       WHERE _id::text = $1 OR unique_id = $1
       LIMIT 1`,
      [id]
    );
    if (result.rows.length === 0) return res.status(404).json({ success: false, error: 'User not found' });
    res.json({ success: true, user: result.rows[0] });
  } catch (err) {
    console.error('Admin get user error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ── PUT /users/admin/:id/delete  (soft-delete) ─────────────────── */
router.put('/admin/:id/delete', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `UPDATE "Nurse-users"
       SET account_status = 'admin_deleted',
           session_token  = NULL,
           refresh_token  = NULL,
           status         = 'offline'
       WHERE _id::text = $1
       RETURNING _id`,
      [id]
    );
    if (result.rows.length === 0) return res.status(404).json({ success: false, error: 'User not found' });
    res.json({ success: true });
  } catch (err) {
    console.error('Admin delete user error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ── PUT /users/admin/:id/restore ───────────────────────────────── */
router.put('/admin/:id/restore', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `UPDATE "Nurse-users"
       SET account_status = 'disabled'
       WHERE _id::text = $1
       RETURNING _id`,
      [id]
    );
    if (result.rows.length === 0) return res.status(404).json({ success: false, error: 'User not found' });
    res.json({ success: true });
  } catch (err) {
    console.error('Admin restore user error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ── PUT /users/admin/:id/update ────────────────────────────────── */
router.put('/admin/:id/update', adminAuth, async (req, res) => {
  const { id } = req.params;
  const ALLOWED = ['first_name', 'last_name', 'email', 'mobile', 'user_type',
                   'education_level', 'gender', 'country', 'state', 'user_name'];
  try {
    const fields = [];
    const values = [];
    let   idx    = 1;

    for (const key of ALLOWED) {
      if (req.body[key] !== undefined) {
        fields.push(`${key} = $${idx}`);
        values.push(req.body[key]);
        idx++;
      }
    }

    if (fields.length === 0) {
      return res.status(400).json({ success: false, error: 'No valid fields to update' });
    }

    values.push(id);
    const result = await pool.query(
      `UPDATE "Nurse-users"
       SET ${fields.join(', ')}
       WHERE _id::text = $${idx}
       RETURNING _id, first_name, last_name, email, mobile, user_type, education_level,
                 gender, country, state, user_name, profile_img, unique_id,
                 selected_plan, status, account_status, created_at`,
      values
    );

    if (result.rows.length === 0) return res.status(404).json({ success: false, error: 'User not found' });
    res.json({ success: true, user: result.rows[0] });
  } catch (err) {
    console.error('Admin update user error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
