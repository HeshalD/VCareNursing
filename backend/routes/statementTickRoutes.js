// Temporary "statement sent" ticks for the Client Management list.
// Shared across all staff: one row per ticked client, reset clears the table.
const express = require('express');
const router = express.Router();
const db = require('../config/db');
const { protect, requirePermission } = require('../middleware/authMiddleware');

router.use(protect, requirePermission('VIEW_USER_MANAGEMENT'));

// GET /api/statement-ticks → { data: [{ client_profile_id, ticked_at, ticked_by_name }] }
router.get('/', async (req, res) => {
  try {
    const { rows } = await db.query(`
      SELECT t.client_profile_id, t.ticked_at, ist.full_name AS ticked_by_name
      FROM client_statement_ticks t
      LEFT JOIN internal_staff ist ON ist.user_id = t.ticked_by_user_id
    `);
    res.json({ data: rows });
  } catch (err) {
    console.error('statement ticks list error:', err);
    res.status(500).json({ message: 'Failed to load statement ticks' });
  }
});

// PUT /api/statement-ticks/:clientProfileId  body: { ticked: boolean }
router.put('/:clientProfileId', async (req, res) => {
  const { clientProfileId } = req.params;
  const ticked = req.body?.ticked !== false;
  try {
    if (ticked) {
      await db.query(
        `INSERT INTO client_statement_ticks (client_profile_id, ticked_by_user_id)
         VALUES ($1, $2)
         ON CONFLICT (client_profile_id) DO NOTHING`,
        [clientProfileId, req.user.user_id]
      );
    } else {
      await db.query('DELETE FROM client_statement_ticks WHERE client_profile_id = $1', [clientProfileId]);
    }
    res.json({ client_profile_id: clientProfileId, ticked });
  } catch (err) {
    if (err.code === '22P02' || err.code === '23503') {
      return res.status(404).json({ message: 'Client not found' });
    }
    console.error('statement tick update error:', err);
    res.status(500).json({ message: 'Failed to update statement tick' });
  }
});

// DELETE /api/statement-ticks → clears every tick (the "Reset ticks" button)
router.delete('/', async (req, res) => {
  try {
    const { rowCount } = await db.query('DELETE FROM client_statement_ticks');
    res.json({ cleared: rowCount });
  } catch (err) {
    console.error('statement ticks reset error:', err);
    res.status(500).json({ message: 'Failed to reset statement ticks' });
  }
});

module.exports = router;
