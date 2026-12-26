const db = require('../config/db');
const { logActivity } = require('../utils/activityLogger');
const { userHasPermission } = require('../middleware/authMiddleware');
const { sendReviewRequest: sendReviewRequestWA } = require('../utils/metaWhatsapp');

// ─── Shared rules ─────────────────────────────────────────────────────────────
// A "review slot" is booking × staff member who worked it × the booking's
// client. Each slot can hold one (non-deleted) review — see
// PLAN_staff_review_requests.md and uniq_review_per_booking_staff.

// Booking statuses whose staff can be reviewed / requested.
const ELIGIBLE_BOOKING_STATUSES = ['ACTIVE', 'PAUSED', 'COMPLETED', 'TERMINATED'];
const ONGOING_BOOKING_STATUSES = ['ACTIVE', 'PAUSED'];
const DONE_BOOKING_STATUSES = ['COMPLETED', 'TERMINATED'];

// Assignments that never turned into real work.
const NOT_WORKED_ASSIGNMENT_STATUSES = ['CANCELLED', 'SCHEDULED'];

// A review counts publicly (averages, staff portal, public pages) only when
// approved, visible and not deleted.
const publicReview = (alias = '') => {
  const p = alias ? `${alias}.` : '';
  return `${p}is_visible = true AND ${p}approval_status = 'APPROVED' AND ${p}deleted_at IS NULL`;
};
exports.publicReviewSql = publicReview;

const isUuid = (v) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);
const cleanText = (v, max = 5000) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};

async function actorInfo(req) {
  const rawRole = Array.isArray(req.user.role) ? req.user.role[0] : req.user.role;
  const actorRole = typeof rawRole === 'string'
    ? rawRole.replace(/\{|\}/g, '').split(',')[0].trim()
    : String(rawRole);
  const nameRes = await db.pool.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
  let actorName = nameRes.rows[0]?.full_name;
  if (!actorName) {
    const internalRes = await db.pool.query('SELECT full_name FROM internal_staff WHERE user_id = $1', [req.user.user_id]).catch(() => ({ rows: [] }));
    actorName = internalRes.rows[0]?.full_name;
  }
  return { actorName: actorName || 'Admin', actorRole };
}

async function safeLog(req, actionType, entityType, entityId, details) {
  try {
    const { actorName, actorRole } = await actorInfo(req);
    await logActivity({
      actorUserId: req.user.user_id, actorName, actorRole,
      actionType, entityType, entityId: String(entityId), details,
    });
  } catch (err) {
    console.error(`Activity log failed (${actionType}):`, err.message);
  }
}

async function clientProfileIdForUser(userId) {
  if (!userId) return null;
  const r = await db.pool.query('SELECT client_profile_id FROM client_profiles WHERE user_id = $1', [userId]);
  return r.rows[0]?.client_profile_id || null;
}

// True when the staff member actually worked (or is working) the booking.
async function staffWorkedBooking(bookingId, staffProfileId, assignedStaffId) {
  if (assignedStaffId && assignedStaffId === staffProfileId) return true;
  const r = await db.pool.query(
    `SELECT 1 FROM booking_staff_assignments
      WHERE booking_id = $1 AND staff_profile_id = $2
        AND status <> ALL($3::text[])
      LIMIT 1`,
    [bookingId, staffProfileId, NOT_WORKED_ASSIGNMENT_STATUSES]
  );
  return r.rows.length > 0;
}

// Close any open request for this slot once a review lands.
async function completeOpenRequests(bookingId, staffProfileId, clientProfileId, reviewId) {
  await db.pool.query(
    `UPDATE review_requests
        SET status = 'COMPLETED', review_id = $4
      WHERE booking_id = $1 AND staff_profile_id = $2 AND client_profile_id = $3
        AND status IN ('SENT', 'FAILED')`,
    [bookingId, staffProfileId, clientProfileId, reviewId]
  );
}

// Staff who worked each booking, with the dates they worked. Used by the
// client "reviewable" list and the admin slots page. Bookings with an
// assigned_staff_id but no assignment row (legacy) are included too.
const SLOTS_CTE = `
  staff_on AS (
    SELECT bsa.booking_id, bsa.staff_profile_id,
           MIN(bsa.service_start_date) AS worked_from,
           CASE WHEN BOOL_OR(bsa.service_end_date IS NULL) THEN NULL ELSE MAX(bsa.service_end_date) END AS worked_to
      FROM booking_staff_assignments bsa
     WHERE bsa.status <> ALL($1::text[])
     GROUP BY bsa.booking_id, bsa.staff_profile_id
  ),
  slots AS (
    SELECT b.booking_id, so.staff_profile_id, so.worked_from, so.worked_to
      FROM bookings b
      JOIN staff_on so ON so.booking_id = b.booking_id
     WHERE b.status = ANY($2::text[])
    UNION ALL
    SELECT b.booking_id, b.assigned_staff_id, b.start_date::date, NULL
      FROM bookings b
     WHERE b.status = ANY($2::text[])
       AND b.assigned_staff_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM staff_on so WHERE so.booking_id = b.booking_id AND so.staff_profile_id = b.assigned_staff_id)
  )`;

async function updateStaffRating(staff_profile_id) {
  const result = await db.pool.query(
    `SELECT AVG(rating) AS avg_rating, COUNT(*) AS total_reviews
       FROM staff_reviews
      WHERE staff_profile_id = $1 AND ${publicReview()}`,
    [staff_profile_id]
  );
  const ratingData = result.rows[0];
  await db.pool.query(
    'UPDATE staff_profiles SET average_rating = $1, total_reviews = $2 WHERE staff_profile_id = $3',
    [parseFloat(ratingData.avg_rating) || 0, parseInt(ratingData.total_reviews) || 0, staff_profile_id]
  );
}

async function loadReview(reviewId) {
  if (!isUuid(reviewId)) return null;
  const r = await db.pool.query('SELECT * FROM staff_reviews WHERE review_id = $1 AND deleted_at IS NULL', [reviewId]);
  return r.rows[0] || null;
}

const validRating = (rating) => Number.isInteger(Number(rating)) && Number(rating) >= 1 && Number(rating) <= 5;

// ─── Client: create ───────────────────────────────────────────────────────────

exports.createReview = async (req, res) => {
  const { staff_profile_id, rating, booking_id } = req.body;
  const review_text = cleanText(req.body.review_text);
  const user_id = req.user?.user_id;

  try {
    const client_profile_id = await clientProfileIdForUser(user_id);
    if (!client_profile_id) return res.status(403).json({ message: 'Only clients can create reviews' });

    if (!staff_profile_id || !booking_id || !rating) {
      return res.status(400).json({ message: 'Missing required fields: booking_id, staff_profile_id, rating' });
    }
    if (!validRating(rating)) return res.status(400).json({ message: 'Rating must be between 1 and 5' });

    // Self-review guard: a client account that is also this staff member.
    const self = await db.pool.query('SELECT 1 FROM staff_profiles WHERE staff_profile_id = $1 AND user_id = $2', [staff_profile_id, user_id]);
    if (self.rows.length) return res.status(403).json({ message: 'You cannot review your own staff profile' });

    const bookingRes = await db.pool.query(
      'SELECT booking_id, status, assigned_staff_id FROM bookings WHERE booking_id = $1 AND client_id = $2',
      [booking_id, client_profile_id]
    );
    if (!bookingRes.rows.length) return res.status(403).json({ message: 'Booking not found or does not belong to this client' });
    const booking = bookingRes.rows[0];
    if (!ELIGIBLE_BOOKING_STATUSES.includes(booking.status)) {
      return res.status(400).json({ message: 'You can only review active, completed, or terminated bookings' });
    }
    if (!(await staffWorkedBooking(booking_id, staff_profile_id, booking.assigned_staff_id))) {
      return res.status(400).json({ message: 'This staff member did not work this booking' });
    }

    const dup = await db.pool.query(
      `SELECT 1 FROM staff_reviews
        WHERE booking_id = $1 AND client_profile_id = $2 AND staff_profile_id = $3 AND deleted_at IS NULL`,
      [booking_id, client_profile_id, staff_profile_id]
    );
    if (dup.rows.length) return res.status(409).json({ message: 'You have already reviewed this staff member for this booking' });

    // Client reviews wait for admin approval before they count publicly.
    const result = await db.pool.query(
      `INSERT INTO staff_reviews (staff_profile_id, client_profile_id, rating, review_text, booking_id, approval_status)
       VALUES ($1, $2, $3, $4, $5, 'PENDING')
       RETURNING *`,
      [staff_profile_id, client_profile_id, Number(rating), review_text, booking_id]
    );
    const newReview = result.rows[0];
    await completeOpenRequests(booking_id, staff_profile_id, client_profile_id, newReview.review_id);

    try {
      const nameRes = await db.pool.query('SELECT full_name FROM client_profiles WHERE client_profile_id = $1', [client_profile_id]);
      await logActivity({
        actorUserId: user_id,
        actorName: nameRes.rows[0]?.full_name || 'Client',
        actorRole: 'CLIENT',
        actionType: 'REVIEW_SUBMITTED_BY_CLIENT',
        entityType: 'STAFF_REVIEW',
        entityId: String(newReview.review_id),
        details: { staff_profile_id, client_profile_id, booking_id, rating: Number(rating) },
      });
    } catch (logErr) {
      console.error('Activity log failed (createReview):', logErr.message);
    }

    res.status(201).json({ message: 'Review submitted — it will appear once approved', review: newReview });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ message: 'You have already reviewed this staff member for this booking' });
    console.error('Error creating review:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// ─── Public / listing ─────────────────────────────────────────────────────────

exports.getAllReviews = async (req, res) => {
  const { page = 1, limit = 10, is_visible, min_rating, max_rating, staff_profile_id, search } = req.query;
  const offset = (page - 1) * limit;

  try {
    const where = ['sr.deleted_at IS NULL'];
    const params = [];
    const add = (sql, val) => { params.push(val); where.push(sql.replace('?', `$${params.length}`)); };

    if (is_visible !== undefined && is_visible !== '') add('sr.is_visible = ?', is_visible === 'true');
    if (min_rating) add('sr.rating >= ?', min_rating);
    if (max_rating) add('sr.rating <= ?', max_rating);
    if (staff_profile_id) add('sr.staff_profile_id = ?', staff_profile_id);
    if (search) {
      params.push(`%${search}%`);
      const i = params.length;
      where.push(`(sp.full_name ILIKE $${i} OR cp.full_name ILIKE $${i} OR sr.review_text ILIKE $${i})`);
    }

    const from = `
      FROM staff_reviews sr
      LEFT JOIN staff_profiles sp ON sr.staff_profile_id = sp.staff_profile_id
      LEFT JOIN client_profiles cp ON sr.client_profile_id = cp.client_profile_id
      LEFT JOIN bookings b ON sr.booking_id = b.booking_id
      WHERE ${where.join(' AND ')}`;

    const result = await db.pool.query(
      `SELECT sr.*,
              sp.full_name AS staff_name,
              NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name,
              b.service_type AS booking_service_type,
              b.status AS booking_status,
              b.start_date AS booking_start_date
       ${from}
       ORDER BY sr.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );
    const countResult = await db.pool.query(`SELECT COUNT(*) ${from}`, params);
    const totalCount = parseInt(countResult.rows[0].count);

    res.json({
      reviews: result.rows,
      pagination: { page: parseInt(page), limit: parseInt(limit), total: totalCount, pages: Math.ceil(totalCount / limit) },
    });
  } catch (error) {
    console.error('Error fetching reviews:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// Public: a staff member's published reviews. Only approved + visible ones.
exports.getReviewsByStaffId = async (req, res) => {
  const { staff_id } = req.params;
  const { page = 1, limit = 10 } = req.query;
  const offset = (page - 1) * limit;

  try {
    const staffCheck = await db.pool.query(
      'SELECT full_name, average_rating, total_reviews FROM staff_profiles WHERE staff_profile_id = $1',
      [staff_id]
    );
    if (!staffCheck.rows.length) return res.status(404).json({ message: 'Staff profile not found' });

    const reviewsResult = await db.pool.query(
      `SELECT sr.review_id, sr.review_code, sr.staff_profile_id, sr.rating, sr.review_text, sr.created_at,
              NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name
         FROM staff_reviews sr
         LEFT JOIN client_profiles cp ON sr.client_profile_id = cp.client_profile_id
        WHERE sr.staff_profile_id = $1 AND ${publicReview('sr')}
        ORDER BY sr.created_at DESC
        LIMIT $2 OFFSET $3`,
      [staff_id, limit, offset]
    );
    const distributionResult = await db.pool.query(
      `SELECT rating, COUNT(*) AS count FROM staff_reviews
        WHERE staff_profile_id = $1 AND ${publicReview()}
        GROUP BY rating ORDER BY rating`,
      [staff_id]
    );
    const countResult = await db.pool.query(
      `SELECT COUNT(*) FROM staff_reviews WHERE staff_profile_id = $1 AND ${publicReview()}`,
      [staff_id]
    );
    const totalCount = parseInt(countResult.rows[0].count);

    res.json({
      staff_info: staffCheck.rows[0],
      reviews: reviewsResult.rows,
      rating_distribution: distributionResult.rows,
      pagination: { page: parseInt(page), limit: parseInt(limit), total: totalCount, pages: Math.ceil(totalCount / limit) },
    });
  } catch (error) {
    console.error('Error fetching staff reviews:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// The author or an admin with VIEW_STAFF_REVIEWS.
exports.getReviewById = async (req, res) => {
  const { review_id } = req.params;
  try {
    if (!isUuid(review_id)) return res.status(404).json({ message: 'Review not found' });
    const result = await db.pool.query(
      `SELECT sr.*, sp.full_name AS staff_name, NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name
         FROM staff_reviews sr
         LEFT JOIN staff_profiles sp ON sr.staff_profile_id = sp.staff_profile_id
         LEFT JOIN client_profiles cp ON sr.client_profile_id = cp.client_profile_id
        WHERE sr.review_id = $1 AND sr.deleted_at IS NULL`,
      [review_id]
    );
    if (!result.rows.length) return res.status(404).json({ message: 'Review not found' });
    const review = result.rows[0];

    const ownClientId = await clientProfileIdForUser(req.user.user_id);
    if (review.client_profile_id !== ownClientId && !(await userHasPermission(req.user, 'VIEW_STAFF_REVIEWS'))) {
      return res.status(403).json({ message: 'Not authorized to view this review' });
    }
    res.json({ review });
  } catch (error) {
    console.error('Error fetching review:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// ─── Client: edit / delete own review ─────────────────────────────────────────
// Admins use the /admin/:review_id routes instead (permission-gated, reason required).

exports.updateReview = async (req, res) => {
  const { review_id } = req.params;
  const { rating } = req.body;
  try {
    const review = await loadReview(review_id);
    if (!review) return res.status(404).json({ message: 'Review not found' });

    const ownClientId = await clientProfileIdForUser(req.user.user_id);
    if (!ownClientId || review.client_profile_id !== ownClientId) {
      return res.status(403).json({ message: 'Not authorized to update this review' });
    }
    if (rating !== undefined && !validRating(rating)) return res.status(400).json({ message: 'Rating must be between 1 and 5' });
    if (rating === undefined && req.body.review_text === undefined) return res.status(400).json({ message: 'No fields to update' });

    // A client edit sends the review back for approval.
    const result = await db.pool.query(
      `UPDATE staff_reviews
          SET rating = COALESCE($1, rating),
              review_text = CASE WHEN $2::boolean THEN $3 ELSE review_text END,
              approval_status = 'PENDING', approved_by = NULL, approved_at = NULL,
              edited_at = NOW(), edited_by = $4
        WHERE review_id = $5
        RETURNING *`,
      [rating !== undefined ? Number(rating) : null, req.body.review_text !== undefined, cleanText(req.body.review_text), req.user.user_id, review_id]
    );
    await updateStaffRating(review.staff_profile_id);
    res.json({ message: 'Review updated — it will appear again once approved', review: result.rows[0] });
  } catch (error) {
    console.error('Error updating review:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

exports.deleteReview = async (req, res) => {
  const { review_id } = req.params;
  try {
    const review = await loadReview(review_id);
    if (!review) return res.status(404).json({ message: 'Review not found' });

    const ownClientId = await clientProfileIdForUser(req.user.user_id);
    if (!ownClientId || review.client_profile_id !== ownClientId) {
      return res.status(403).json({ message: 'Not authorized to delete this review' });
    }
    await db.pool.query(
      `UPDATE staff_reviews SET deleted_at = NOW(), deleted_by = $1, delete_reason = 'Deleted by client' WHERE review_id = $2`,
      [req.user.user_id, review_id]
    );
    await updateStaffRating(review.staff_profile_id);
    res.json({ message: 'Review deleted successfully' });
  } catch (error) {
    console.error('Error deleting review:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// ─── Admin: visibility ────────────────────────────────────────────────────────

exports.toggleReviewVisibility = async (req, res) => {
  const { review_id } = req.params;
  try {
    if (!isUuid(review_id)) return res.status(404).json({ message: 'Review not found' });
    const result = await db.pool.query(
      'UPDATE staff_reviews SET is_visible = NOT is_visible WHERE review_id = $1 AND deleted_at IS NULL RETURNING *',
      [review_id]
    );
    if (!result.rows.length) return res.status(404).json({ message: 'Review not found' });
    const updated = result.rows[0];
    await updateStaffRating(updated.staff_profile_id);

    await safeLog(req, 'REVIEW_VISIBILITY_TOGGLED', 'STAFF_REVIEW', updated.review_id, {
      is_visible: updated.is_visible,
      staff_profile_id: updated.staff_profile_id,
      client_profile_id: updated.client_profile_id,
      rating: updated.rating,
    });

    res.json({ message: `Review ${updated.is_visible ? 'shown' : 'hidden'} successfully`, review: updated });
  } catch (error) {
    console.error('Error toggling review visibility:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// ─── Admin: approve / reject / edit / delete / link complaint ─────────────────

exports.approveReview = async (req, res) => {
  try {
    const review = await loadReview(req.params.review_id);
    if (!review) return res.status(404).json({ message: 'Review not found' });
    if (review.approval_status === 'APPROVED') return res.status(400).json({ message: 'This review is already approved' });

    const result = await db.pool.query(
      `UPDATE staff_reviews
          SET approval_status = 'APPROVED', approved_by = $1, approved_at = NOW(), rejection_reason = NULL
        WHERE review_id = $2 RETURNING *`,
      [req.user.user_id, review.review_id]
    );
    await updateStaffRating(review.staff_profile_id);
    await safeLog(req, 'REVIEW_APPROVED', 'STAFF_REVIEW', review.review_id, {
      staff_profile_id: review.staff_profile_id, client_profile_id: review.client_profile_id,
      booking_id: review.booking_id, rating: review.rating,
    });
    res.json({ message: 'Review approved', review: result.rows[0] });
  } catch (error) {
    console.error('Error approving review:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

exports.rejectReview = async (req, res) => {
  const reason = cleanText(req.body?.reason, 1000);
  if (!reason) return res.status(400).json({ message: 'Please give a reason for rejecting this review' });
  try {
    const review = await loadReview(req.params.review_id);
    if (!review) return res.status(404).json({ message: 'Review not found' });
    if (review.approval_status === 'REJECTED') return res.status(400).json({ message: 'This review is already rejected' });

    const result = await db.pool.query(
      `UPDATE staff_reviews
          SET approval_status = 'REJECTED', approved_by = $1, approved_at = NOW(), rejection_reason = $2
        WHERE review_id = $3 RETURNING *`,
      [req.user.user_id, reason, review.review_id]
    );
    await updateStaffRating(review.staff_profile_id);
    await safeLog(req, 'REVIEW_REJECTED', 'STAFF_REVIEW', review.review_id, {
      staff_profile_id: review.staff_profile_id, client_profile_id: review.client_profile_id,
      booking_id: review.booking_id, rating: review.rating, reason,
    });
    res.json({ message: 'Review rejected', review: result.rows[0] });
  } catch (error) {
    console.error('Error rejecting review:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

exports.adminEditReview = async (req, res) => {
  const reason = cleanText(req.body?.reason, 1000);
  const { rating } = req.body || {};
  const textGiven = req.body?.review_text !== undefined;
  if (!reason) return res.status(400).json({ message: 'Please give a reason for the edit' });
  if (rating === undefined && !textGiven) return res.status(400).json({ message: 'No fields to update' });
  if (rating !== undefined && !validRating(rating)) return res.status(400).json({ message: 'Rating must be between 1 and 5' });

  try {
    const review = await loadReview(req.params.review_id);
    if (!review) return res.status(404).json({ message: 'Review not found' });

    const result = await db.pool.query(
      `UPDATE staff_reviews
          SET rating = COALESCE($1, rating),
              review_text = CASE WHEN $2::boolean THEN $3 ELSE review_text END,
              edited_at = NOW(), edited_by = $4, edit_reason = $5
        WHERE review_id = $6 RETURNING *`,
      [rating !== undefined ? Number(rating) : null, textGiven, cleanText(req.body.review_text), req.user.user_id, reason, review.review_id]
    );
    await updateStaffRating(review.staff_profile_id);
    await safeLog(req, 'REVIEW_EDITED_BY_ADMIN', 'STAFF_REVIEW', review.review_id, {
      staff_profile_id: review.staff_profile_id, client_profile_id: review.client_profile_id,
      booking_id: review.booking_id, reason,
      before: { rating: review.rating, review_text: review.review_text },
      after: { rating: result.rows[0].rating, review_text: result.rows[0].review_text },
    });
    res.json({ message: 'Review updated', review: result.rows[0] });
  } catch (error) {
    console.error('Error editing review:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// Soft delete. Frees the slot so the client can review that staff member again.
exports.adminDeleteReview = async (req, res) => {
  const reason = cleanText(req.body?.reason, 1000);
  if (!reason) return res.status(400).json({ message: 'Please give a reason for deleting this review' });
  try {
    const review = await loadReview(req.params.review_id);
    if (!review) return res.status(404).json({ message: 'Review not found' });

    await db.pool.query(
      'UPDATE staff_reviews SET deleted_at = NOW(), deleted_by = $1, delete_reason = $2 WHERE review_id = $3',
      [req.user.user_id, reason, review.review_id]
    );
    await updateStaffRating(review.staff_profile_id);
    await safeLog(req, 'REVIEW_DELETED_BY_ADMIN', 'STAFF_REVIEW', review.review_id, {
      staff_profile_id: review.staff_profile_id, client_profile_id: review.client_profile_id,
      booking_id: review.booking_id, rating: review.rating, review_text: review.review_text, reason,
    });
    res.json({ message: 'Review deleted' });
  } catch (error) {
    console.error('Error deleting review:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// Records the complaint raised from a low rating, so the row links to it.
exports.linkFollowUpComplaint = async (req, res) => {
  const { complaint_id } = req.body || {};
  if (!isUuid(complaint_id)) return res.status(400).json({ message: 'complaint_id is required' });
  try {
    const review = await loadReview(req.params.review_id);
    if (!review) return res.status(404).json({ message: 'Review not found' });
    const c = await db.pool.query('SELECT complaint_id, complaint_code FROM complaints WHERE complaint_id = $1', [complaint_id]);
    if (!c.rows.length) return res.status(404).json({ message: 'Complaint not found' });

    await db.pool.query('UPDATE staff_reviews SET follow_up_complaint_id = $1 WHERE review_id = $2', [complaint_id, review.review_id]);
    await safeLog(req, 'REVIEW_COMPLAINT_RAISED', 'STAFF_REVIEW', review.review_id, {
      complaint_id, complaint_code: c.rows[0].complaint_code,
      staff_profile_id: review.staff_profile_id, booking_id: review.booking_id, rating: review.rating,
    });
    res.json({ message: 'Complaint linked', complaint: c.rows[0] });
  } catch (error) {
    console.error('Error linking complaint to review:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// ─── Statistics ───────────────────────────────────────────────────────────────

exports.getReviewStatistics = async (req, res) => {
  try {
    const result = await db.pool.query(`
      SELECT COUNT(*) AS total_reviews,
             AVG(rating) AS overall_average,
             COUNT(CASE WHEN rating = 5 THEN 1 END) AS five_star,
             COUNT(CASE WHEN rating = 4 THEN 1 END) AS four_star,
             COUNT(CASE WHEN rating = 3 THEN 1 END) AS three_star,
             COUNT(CASE WHEN rating = 2 THEN 1 END) AS two_star,
             COUNT(CASE WHEN rating = 1 THEN 1 END) AS one_star
        FROM staff_reviews
       WHERE ${publicReview()}
    `);
    const stats = result.rows[0];
    res.json({
      statistics: {
        total_reviews: parseInt(stats.total_reviews),
        overall_average: parseFloat(stats.overall_average) || 0,
        rating_distribution: {
          5: parseInt(stats.five_star), 4: parseInt(stats.four_star), 3: parseInt(stats.three_star),
          2: parseInt(stats.two_star), 1: parseInt(stats.one_star),
        },
      },
    });
  } catch (error) {
    console.error('Error fetching review statistics:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// ─── Client: own reviews + reviewable slots ───────────────────────────────────

// The client themself, or an admin with VIEW_STAFF_REVIEWS.
exports.getReviewsByClientId = async (req, res) => {
  const { client_id } = req.params;
  const { page = 1, limit = 10 } = req.query;
  const offset = (page - 1) * limit;

  try {
    const ownClientId = await clientProfileIdForUser(req.user.user_id);
    if (ownClientId !== client_id && !(await userHasPermission(req.user, 'VIEW_STAFF_REVIEWS'))) {
      return res.status(403).json({ message: 'Not authorized to view these reviews' });
    }

    const result = await db.pool.query(
      `SELECT sr.review_id, sr.review_code, sr.staff_profile_id, sr.client_profile_id, sr.booking_id,
              sr.rating, sr.review_text, sr.is_visible, sr.approval_status, sr.created_at,
              sp.full_name AS staff_name, sp.staff_code,
              b.booking_code, b.service_type AS booking_service_type, b.status AS booking_status, b.start_date AS booking_start_date
         FROM staff_reviews sr
         LEFT JOIN staff_profiles sp ON sr.staff_profile_id = sp.staff_profile_id
         LEFT JOIN bookings b ON sr.booking_id = b.booking_id
        WHERE sr.client_profile_id = $1 AND sr.deleted_at IS NULL
        ORDER BY sr.created_at DESC
        LIMIT $2 OFFSET $3`,
      [client_id, limit, offset]
    );
    const countResult = await db.pool.query(
      'SELECT COUNT(*) FROM staff_reviews WHERE client_profile_id = $1 AND deleted_at IS NULL',
      [client_id]
    );
    const totalCount = parseInt(countResult.rows[0].count);

    res.json({
      reviews: result.rows,
      pagination: { page: parseInt(page), limit: parseInt(limit), total: totalCount, pages: Math.ceil(totalCount / limit) },
    });
  } catch (error) {
    console.error('Error fetching client reviews:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// One row per staff member the client can still review (swaps included).
// Each row has the dates that staff member worked the booking.
async function fetchReviewableSlotsForClient(clientId) {
  const result = await db.pool.query(
    `WITH ${SLOTS_CTE}
     SELECT b.booking_id, b.booking_code, b.service_type, b.service_model, b.start_date, b.status,
            s.worked_from,
            COALESCE(s.worked_to, CASE WHEN b.status = ANY($4::text[]) THEN NULL ELSE b.actual_end_time::date END) AS worked_to,
            sp.staff_profile_id, sp.full_name AS staff_name, sp.staff_code, sp.designation, sp.profile_picture_url
       FROM slots s
       JOIN bookings b ON b.booking_id = s.booking_id
       JOIN staff_profiles sp ON sp.staff_profile_id = s.staff_profile_id
      WHERE b.client_id = $3
        AND sp.user_id IS DISTINCT FROM (SELECT user_id FROM client_profiles WHERE client_profile_id = $3)
        AND NOT EXISTS (
          SELECT 1 FROM staff_reviews sr
           WHERE sr.booking_id = s.booking_id AND sr.staff_profile_id = s.staff_profile_id
             AND sr.client_profile_id = $3 AND sr.deleted_at IS NULL
        )
      ORDER BY b.start_date DESC, s.worked_from DESC NULLS LAST`,
    [NOT_WORKED_ASSIGNMENT_STATUSES, ELIGIBLE_BOOKING_STATUSES, clientId, ONGOING_BOOKING_STATUSES]
  );
  return result.rows;
}

exports.getReviewableBookings = async (req, res) => {
  try {
    const clientId = await clientProfileIdForUser(req.user?.user_id);
    if (!clientId) return res.status(404).json({ message: 'Client profile not found' });
    res.status(200).json({ status: 'success', data: await fetchReviewableSlotsForClient(clientId) });
  } catch (error) {
    console.error('Error fetching reviewable bookings:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

exports.getReviewableBookingsForClient = async (req, res) => {
  const { client_id } = req.params;
  try {
    if (!isUuid(client_id)) return res.status(404).json({ message: 'Client profile not found' });
    const clientRes = await db.pool.query('SELECT 1 FROM client_profiles WHERE client_profile_id = $1', [client_id]);
    if (!clientRes.rows.length) return res.status(404).json({ message: 'Client profile not found' });
    res.status(200).json({ status: 'success', data: await fetchReviewableSlotsForClient(client_id) });
  } catch (error) {
    console.error('Error fetching reviewable bookings for client:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// ─── Admin: Add Review picker ─────────────────────────────────────────────────

exports.getClientBookingsForAdmin = async (req, res) => {
  const { client_id } = req.params;
  try {
    const clientRes = await db.pool.query('SELECT 1 FROM client_profiles WHERE client_profile_id = $1', [client_id]);
    if (!clientRes.rows.length) return res.status(404).json({ message: 'Client profile not found' });

    const rows = await db.pool.query(
      `SELECT b.booking_id, b.booking_code, b.service_type, b.service_model, b.service_mode,
              b.start_date, b.status, b.created_at, b.scheduled_end_time, b.actual_end_time,
              b.daily_rate, b.amount_quotated, b.amount_paid, b.preferred_gender,
              NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') AS patient_name, p.age AS patient_age, p.gender AS patient_gender,
              p.relationship_to_client, p.residential_address,
              sp.full_name AS assigned_staff_name, sp.staff_code AS assigned_staff_code,
              (SELECT COUNT(DISTINCT bsa.staff_profile_id)
                 FROM booking_staff_assignments bsa
                WHERE bsa.booking_id = b.booking_id) AS staff_count
         FROM bookings b
         LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
         LEFT JOIN staff_profiles sp ON b.assigned_staff_id = sp.staff_profile_id
        WHERE b.client_id = $1
        ORDER BY b.start_date DESC NULLS LAST, b.created_at DESC`,
      [client_id]
    );
    res.status(200).json({ status: 'success', data: rows.rows });
  } catch (error) {
    console.error('Error fetching client bookings for admin:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// Staff who worked a booking, each flagged if this booking's client already
// reviewed them.
exports.getBookingStaffForReview = async (req, res) => {
  const { booking_id } = req.params;
  try {
    const bookingRes = await db.pool.query('SELECT booking_id, client_id, assigned_staff_id FROM bookings WHERE booking_id = $1', [booking_id]);
    if (!bookingRes.rows.length) return res.status(404).json({ message: 'Booking not found' });
    const booking = bookingRes.rows[0];

    const assignedRes = await db.pool.query(
      `SELECT sp.staff_profile_id, sp.full_name, sp.designation, sp.staff_code, sp.gender,
              MIN(bsa.service_start_date) AS worked_from,
              CASE WHEN BOOL_OR(bsa.service_end_date IS NULL) THEN NULL ELSE MAX(bsa.service_end_date) END AS worked_to,
              MAX(bsa.assigned_on) AS last_assigned_on
         FROM booking_staff_assignments bsa
         JOIN staff_profiles sp ON bsa.staff_profile_id = sp.staff_profile_id
        WHERE bsa.booking_id = $1 AND bsa.status <> ALL($2::text[])
        GROUP BY sp.staff_profile_id, sp.full_name, sp.designation, sp.staff_code, sp.gender
        ORDER BY last_assigned_on DESC`,
      [booking_id, NOT_WORKED_ASSIGNMENT_STATUSES]
    );
    const staff = assignedRes.rows;
    if (booking.assigned_staff_id && !staff.some(s => s.staff_profile_id === booking.assigned_staff_id)) {
      const directRes = await db.pool.query(
        'SELECT staff_profile_id, full_name, designation, staff_code, gender FROM staff_profiles WHERE staff_profile_id = $1',
        [booking.assigned_staff_id]
      );
      if (directRes.rows.length) staff.unshift({ ...directRes.rows[0], worked_from: null, worked_to: null, last_assigned_on: null });
    }

    const reviewed = await db.pool.query(
      `SELECT staff_profile_id FROM staff_reviews
        WHERE booking_id = $1 AND client_profile_id = $2 AND deleted_at IS NULL`,
      [booking_id, booking.client_id]
    );
    const reviewedSet = new Set(reviewed.rows.map(r => r.staff_profile_id));
    res.status(200).json({ status: 'success', data: staff.map(s => ({ ...s, already_reviewed: reviewedSet.has(s.staff_profile_id) })) });
  } catch (error) {
    console.error('Error fetching booking staff for review:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// Admin logs a review on the client's behalf (e.g. phone feedback). Goes live
// immediately — the admin entering it is the confirmation.
exports.adminCreateReview = async (req, res) => {
  const { client_id, booking_id, staff_profile_id, rating } = req.body;
  const review_text = cleanText(req.body.review_text);

  if (!client_id || !booking_id || !staff_profile_id || !rating) {
    return res.status(400).json({ message: 'Missing required fields: client_id, booking_id, staff_profile_id, rating' });
  }
  if (!validRating(rating)) return res.status(400).json({ message: 'Rating must be between 1 and 5' });

  try {
    const bookingRes = await db.pool.query(
      'SELECT booking_id, status, client_id, assigned_staff_id FROM bookings WHERE booking_id = $1 AND client_id = $2',
      [booking_id, client_id]
    );
    if (!bookingRes.rows.length) return res.status(404).json({ message: 'Booking not found for this client' });
    const booking = bookingRes.rows[0];

    if (!(await staffWorkedBooking(booking_id, staff_profile_id, booking.assigned_staff_id))) {
      return res.status(400).json({ message: 'This staff member did not work this booking' });
    }

    const dupCheck = await db.pool.query(
      `SELECT 1 FROM staff_reviews
        WHERE booking_id = $1 AND client_profile_id = $2 AND staff_profile_id = $3 AND deleted_at IS NULL`,
      [booking_id, client_id, staff_profile_id]
    );
    if (dupCheck.rows.length) return res.status(409).json({ message: 'This staff member already has a review for this booking' });

    const { actorName } = await actorInfo(req);
    const result = await db.pool.query(
      `INSERT INTO staff_reviews (staff_profile_id, client_profile_id, rating, review_text, booking_id,
                                  submitted_by_admin, submitted_by_name, approval_status, approved_by, approved_at)
       VALUES ($1, $2, $3, $4, $5, TRUE, $6, 'APPROVED', $7, NOW())
       RETURNING *`,
      [staff_profile_id, client_id, Number(rating), review_text, booking_id, actorName, req.user.user_id]
    );
    const newReview = result.rows[0];
    await updateStaffRating(staff_profile_id);
    await completeOpenRequests(booking_id, staff_profile_id, client_id, newReview.review_id);

    await safeLog(req, 'REVIEW_ADDED_BY_ADMIN', 'STAFF_REVIEW', newReview.review_id, {
      booking_id, client_id, staff_profile_id, rating: Number(rating),
    });
    res.status(201).json({ message: 'Review created successfully', review: newReview });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ message: 'This staff member already has a review for this booking' });
    console.error('Error creating admin review:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// ─── Admin: the single Reviews page (slots) ───────────────────────────────────

const SLOT_STATES = ['NOT_REQUESTED', 'REQUESTED', 'REQUEST_FAILED', 'PENDING', 'LIVE', 'HIDDEN', 'REJECTED'];

// Builds the slot rows for the admin page. `extraWhere`/`params` filter on
// booking status, search and dates; the state filter is applied on top.
function slotBaseSql(extraWhere) {
  return `
    WITH ${SLOTS_CTE},
    base AS (
      SELECT s.booking_id, s.staff_profile_id, s.worked_from,
             COALESCE(s.worked_to, CASE WHEN b.status = ANY($3::text[]) THEN NULL ELSE b.actual_end_time::date END) AS worked_to,
             b.booking_code, b.status AS booking_status, b.service_type, b.service_model,
             b.start_date AS booking_start_date, b.actual_end_time AS booking_end_time,
             b.client_id AS client_profile_id, cp.client_code,
             NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name,
             u.mobile_number AS client_mobile,
             sp.full_name AS staff_name, sp.staff_code, sp.designation,
             r.review_id, r.review_code, r.rating, r.review_text, r.is_visible, r.approval_status,
             r.created_at AS review_created_at, r.submitted_by_admin, r.submitted_by_name,
             r.rejection_reason, r.edited_at, r.edit_reason, r.approved_at,
             r.follow_up_complaint_id, c.complaint_code AS follow_up_complaint_code,
             lr.status AS last_request_status, lr.sent_at AS last_request_at, lr.error AS last_request_error,
             COALESCE(rc.request_count, 0) AS request_count,
             CASE
               WHEN r.review_id IS NOT NULL AND r.approval_status = 'PENDING' THEN 'PENDING'
               WHEN r.review_id IS NOT NULL AND r.approval_status = 'REJECTED' THEN 'REJECTED'
               WHEN r.review_id IS NOT NULL AND r.is_visible THEN 'LIVE'
               WHEN r.review_id IS NOT NULL THEN 'HIDDEN'
               WHEN lr.status = 'FAILED' THEN 'REQUEST_FAILED'
               WHEN lr.status IS NOT NULL THEN 'REQUESTED'
               ELSE 'NOT_REQUESTED'
             END AS slot_state
        FROM slots s
        JOIN bookings b ON b.booking_id = s.booking_id
        JOIN client_profiles cp ON cp.client_profile_id = b.client_id
        LEFT JOIN users u ON u.user_id = cp.user_id
        JOIN staff_profiles sp ON sp.staff_profile_id = s.staff_profile_id
        LEFT JOIN LATERAL (
          SELECT * FROM staff_reviews sr
           WHERE sr.booking_id = s.booking_id AND sr.staff_profile_id = s.staff_profile_id
             AND sr.client_profile_id = b.client_id AND sr.deleted_at IS NULL
           ORDER BY sr.created_at DESC LIMIT 1
        ) r ON true
        LEFT JOIN complaints c ON c.complaint_id = r.follow_up_complaint_id
        LEFT JOIN LATERAL (
          SELECT rr.status, rr.sent_at, rr.error FROM review_requests rr
           WHERE rr.booking_id = s.booking_id AND rr.staff_profile_id = s.staff_profile_id
           ORDER BY rr.sent_at DESC LIMIT 1
        ) lr ON true
        LEFT JOIN LATERAL (
          SELECT COUNT(*)::int AS request_count FROM review_requests rr
           WHERE rr.booking_id = s.booking_id AND rr.staff_profile_id = s.staff_profile_id
        ) rc ON true
       WHERE ${extraWhere}
    )`;
}

exports.getReviewSlots = async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
  const { booking_status = 'all', state = '', search = '', from, to } = req.query;

  const statuses = booking_status === 'ongoing' ? ONGOING_BOOKING_STATUSES
    : booking_status === 'completed' ? DONE_BOOKING_STATUSES
    : ELIGIBLE_BOOKING_STATUSES;

  // $1 not-worked statuses, $2 booking statuses, $3 ongoing statuses
  const params = [NOT_WORKED_ASSIGNMENT_STATUSES, statuses, ONGOING_BOOKING_STATUSES];
  const where = ['TRUE'];
  if (search.trim()) {
    params.push(`%${search.trim()}%`);
    const i = params.length;
    where.push(`(cp.full_name ILIKE $${i} OR sp.full_name ILIKE $${i} OR b.booking_code ILIKE $${i}
                 OR sp.staff_code ILIKE $${i} OR cp.client_code ILIKE $${i} OR u.mobile_number ILIKE $${i})`);
  }
  if (from) { params.push(from); where.push(`b.start_date::date >= $${params.length}::date`); }
  if (to) { params.push(to); where.push(`b.start_date::date <= $${params.length}::date`); }

  const base = slotBaseSql(where.join(' AND '));

  let stateWhere = 'TRUE';
  const rowParams = [...params];
  if (state === 'LOW_RATING') {
    stateWhere = `review_id IS NOT NULL AND rating <= 2 AND approval_status <> 'REJECTED'`;
  } else if (SLOT_STATES.includes(state)) {
    rowParams.push(state);
    stateWhere = `slot_state = $${rowParams.length}`;
  }

  try {
    const countsRes = await db.pool.query(
      `${base}
       SELECT slot_state, COUNT(*)::int AS n,
              COUNT(*) FILTER (WHERE review_id IS NOT NULL AND rating <= 2 AND approval_status <> 'REJECTED')::int AS low
         FROM base GROUP BY slot_state`,
      params
    );
    const counts = Object.fromEntries(SLOT_STATES.map(s => [s, 0]));
    let low = 0;
    let all = 0;
    countsRes.rows.forEach(r => { counts[r.slot_state] = r.n; low += r.low; all += r.n; });
    counts.LOW_RATING = low;
    counts.ALL = all;

    const totalRes = await db.pool.query(`${base} SELECT COUNT(*)::int AS n FROM base WHERE ${stateWhere}`, rowParams);
    const total = totalRes.rows[0].n;

    const rowsRes = await db.pool.query(
      `${base}
       SELECT * FROM base
        WHERE ${stateWhere}
        ORDER BY CASE slot_state WHEN 'PENDING' THEN 0 ELSE 1 END,
                 COALESCE(worked_to, CURRENT_DATE) DESC, booking_code DESC, staff_name
        LIMIT $${rowParams.length + 1} OFFSET $${rowParams.length + 2}`,
      [...rowParams, limit, (page - 1) * limit]
    );

    res.json({
      slots: rowsRes.rows,
      counts,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (error) {
    console.error('Error fetching review slots:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

exports.getSlotRequests = async (req, res) => {
  const { booking_id, staff_profile_id } = req.params;
  if (!isUuid(booking_id) || !isUuid(staff_profile_id)) return res.status(400).json({ message: 'Invalid slot' });
  try {
    const r = await db.pool.query(
      `SELECT rr.request_id, rr.status, rr.error, rr.channel, rr.source, rr.sent_at, rr.review_id,
              COALESCE(sp.full_name, ist.full_name) AS sent_by_name
         FROM review_requests rr
         LEFT JOIN staff_profiles sp ON sp.user_id = rr.sent_by
         LEFT JOIN internal_staff ist ON ist.user_id = rr.sent_by
        WHERE rr.booking_id = $1 AND rr.staff_profile_id = $2
        ORDER BY rr.sent_at DESC`,
      [booking_id, staff_profile_id]
    );
    res.json({ status: 'success', data: r.rows });
  } catch (error) {
    console.error('Error fetching review request history:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// Request a review for one or many slots. One WhatsApp per staff member.
const RESEND_COOLDOWN_HOURS = 24;
const MAX_BULK_SLOTS = 100;

exports.sendReviewRequests = async (req, res) => {
  const slots = Array.isArray(req.body?.slots) ? req.body.slots : [];
  const source = req.body?.source === 'BULK' ? 'BULK' : 'MANUAL';
  if (!slots.length) return res.status(400).json({ message: 'No slots given' });
  if (slots.length > MAX_BULK_SLOTS) return res.status(400).json({ message: `At most ${MAX_BULK_SLOTS} requests at a time` });

  const sent = [];
  const failed = [];
  const skipped = [];
  const seen = new Set();

  for (const slot of slots) {
    const { booking_id, staff_profile_id } = slot || {};
    const key = `${booking_id}:${staff_profile_id}`;
    if (!isUuid(booking_id) || !isUuid(staff_profile_id) || seen.has(key)) {
      skipped.push({ booking_id, staff_profile_id, reason: 'Invalid or duplicate row' });
      continue;
    }
    seen.add(key);

    try {
      const info = await db.pool.query(
        `SELECT b.booking_id, b.booking_code, b.status, b.service_type, b.client_id, b.assigned_staff_id,
                NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name,
                u.mobile_number AS client_mobile,
                sp.full_name AS staff_name
           FROM bookings b
           JOIN client_profiles cp ON cp.client_profile_id = b.client_id
           LEFT JOIN users u ON u.user_id = cp.user_id
           JOIN staff_profiles sp ON sp.staff_profile_id = $2
          WHERE b.booking_id = $1`,
        [booking_id, staff_profile_id]
      );
      const row = info.rows[0];
      const label = { booking_id, staff_profile_id, booking_code: row?.booking_code, staff_name: row?.staff_name };
      if (!row) { skipped.push({ ...label, reason: 'Booking or staff not found' }); continue; }
      if (!ELIGIBLE_BOOKING_STATUSES.includes(row.status)) { skipped.push({ ...label, reason: 'Booking is not active or finished' }); continue; }
      if (!(await staffWorkedBooking(booking_id, staff_profile_id, row.assigned_staff_id))) {
        skipped.push({ ...label, reason: 'Staff member did not work this booking' }); continue;
      }

      const reviewed = await db.pool.query(
        `SELECT 1 FROM staff_reviews WHERE booking_id = $1 AND staff_profile_id = $2 AND client_profile_id = $3 AND deleted_at IS NULL`,
        [booking_id, staff_profile_id, row.client_id]
      );
      if (reviewed.rows.length) { skipped.push({ ...label, reason: 'Already reviewed' }); continue; }

      const recent = await db.pool.query(
        `SELECT 1 FROM review_requests
          WHERE booking_id = $1 AND staff_profile_id = $2 AND status = 'SENT'
            AND sent_at > NOW() - ($3 || ' hours')::interval`,
        [booking_id, staff_profile_id, String(RESEND_COOLDOWN_HOURS)]
      );
      if (recent.rows.length) { skipped.push({ ...label, reason: `Already requested in the last ${RESEND_COOLDOWN_HOURS} h` }); continue; }

      if (!row.client_mobile) { skipped.push({ ...label, reason: 'Client has no mobile number' }); continue; }

      let status = 'SENT';
      let error = null;
      try {
        const out = await sendReviewRequestWA(row.client_mobile, row.client_name, row.service_type || 'Care', row.staff_name || 'your caregiver');
        if (out?.blocked) {
          status = 'FAILED';
          error = 'WhatsApp review requests are turned off in message settings';
        }
      } catch (sendErr) {
        status = 'FAILED';
        error = String(sendErr?.response?.data?.error?.message || sendErr.message || 'Send failed').slice(0, 500);
      }

      await db.pool.query(
        `INSERT INTO review_requests (booking_id, staff_profile_id, client_profile_id, channel, status, error, sent_by, source)
         VALUES ($1, $2, $3, 'WHATSAPP', $4, $5, $6, $7)`,
        [booking_id, staff_profile_id, row.client_id, status, error, req.user.user_id, source]
      );

      await safeLog(req, status === 'SENT' ? 'REVIEW_REQUEST_SENT' : 'REVIEW_REQUEST_FAILED', 'BOOKING', booking_id, {
        staff_profile_id, staff_name: row.staff_name, client_name: row.client_name,
        client_mobile: row.client_mobile, service_type: row.service_type, source, error,
      });

      if (status === 'SENT') sent.push(label);
      else failed.push({ ...label, error });
    } catch (err) {
      console.error('Review request failed for slot', key, err);
      failed.push({ booking_id, staff_profile_id, error: 'Internal error' });
    }
  }

  res.json({
    message: `${sent.length} sent, ${failed.length} failed, ${skipped.length} skipped`,
    sent, failed, skipped,
  });
};
