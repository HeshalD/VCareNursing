// Multi-page compliance documents: Grama Niladhari report and Police report.
//
// Tables (see migrate.js migrateComplianceDocuments):
//   compliance_documents       one row per owner + doc_type, holds the review status
//   compliance_document_pages  one row per uploaded file; deleting only hides a page
//
// Owners:
//   application  a staff application, before it is accepted (applicant uploads from
//                the application success screen, keyed on application_id)
//   staff        a staff profile (staff upload via the WhatsApp token link, admins
//                upload from the admin panel). Accepting an application links its
//                documents to the new profile (linkApplicationToProfile).
//
// Status rules:
//   NOT_SUBMITTED    no live pages
//   AWAITING_REVIEW  any page added, deleted or reordered (by anyone) puts it here
//   VERIFIED         set by an admin; locks the document for the staff / applicant side
//   REJECTED         set by an admin with a reason; the staff / applicant side can edit again
// A document only counts as complete when it is VERIFIED.

const db = require('../config/db');

const DOC_TYPES = {
  GRAMA_NILADHARI: { label: 'Grama Niladhari Report' },
  POLICE_REPORT: { label: 'Police Report' },
};
const DOC_TYPE_KEYS = Object.keys(DOC_TYPES);
const MAX_PAGES = 5;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME = /^(application\/pdf|image\/jpeg|image\/jpg|image\/png)$/;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class ComplianceError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const assertDocType = (docType) => {
  const key = String(docType || '').toUpperCase();
  if (!DOC_TYPES[key]) throw new ComplianceError(400, 'Unknown document type.');
  return key;
};

const ownerColumn = (owner) => (owner.kind === 'application' ? 'application_id' : 'staff_profile_id');

// ── Owner resolution ─────────────────────────────────────────────────────────

// Public applicant link: only for a phone-verified application still awaiting review.
async function ownerFromApplicant(applicationId) {
  if (!UUID_RE.test(String(applicationId || ''))) throw new ComplianceError(404, 'Upload link is invalid.');
  const r = await db.query(
    `SELECT application_id, full_name, mobile_number, status, phone_verified_at
     FROM staff_applications WHERE application_id = $1`,
    [applicationId]
  );
  const app = r.rows[0];
  if (!app) throw new ComplianceError(404, 'Upload link is invalid.');
  if (!app.phone_verified_at) {
    throw new ComplianceError(403, 'Please verify your phone number before uploading documents.', 'PHONE_NOT_VERIFIED');
  }
  if (app.status !== 'PENDING') {
    throw new ComplianceError(409, 'Your application has already been reviewed. Please use the upload link sent to you on WhatsApp.', 'APPLICATION_REVIEWED');
  }
  return { kind: 'application', id: app.application_id, name: app.full_name, mobile: app.mobile_number, applicationStatus: app.status };
}

// Public staff link (doc_upload_token sent on WhatsApp).
async function ownerFromToken(token) {
  if (!UUID_RE.test(String(token || ''))) throw new ComplianceError(404, 'Upload link is invalid or expired.');
  const r = await db.query(
    `SELECT sp.staff_profile_id, sp.full_name, sp.doc_upload_token, u.mobile_number
     FROM staff_profiles sp LEFT JOIN users u ON u.user_id = sp.user_id
     WHERE sp.doc_upload_token = $1`,
    [token]
  );
  const sp = r.rows[0];
  if (!sp) throw new ComplianceError(404, 'Upload link is invalid or expired.');
  return { kind: 'staff', id: sp.staff_profile_id, name: sp.full_name, mobile: sp.mobile_number, docUploadToken: sp.doc_upload_token };
}

// Admin panel: kind is 'application' or 'staff'.
async function ownerFromAdmin(kind, id) {
  if (!UUID_RE.test(String(id || ''))) throw new ComplianceError(404, 'Not found.');
  if (kind === 'application') {
    const r = await db.query(
      `SELECT application_id, full_name, mobile_number, status FROM staff_applications WHERE application_id = $1`,
      [id]
    );
    const app = r.rows[0];
    if (!app) throw new ComplianceError(404, 'Application not found.');
    return { kind: 'application', id: app.application_id, name: app.full_name, mobile: app.mobile_number, applicationStatus: app.status };
  }
  if (kind === 'staff') {
    const r = await db.query(
      `SELECT sp.staff_profile_id, sp.full_name, sp.doc_upload_token, u.mobile_number
       FROM staff_profiles sp LEFT JOIN users u ON u.user_id = sp.user_id
       WHERE sp.staff_profile_id = $1`,
      [id]
    );
    const sp = r.rows[0];
    if (!sp) throw new ComplianceError(404, 'Staff member not found.');
    return { kind: 'staff', id: sp.staff_profile_id, name: sp.full_name, mobile: sp.mobile_number, docUploadToken: sp.doc_upload_token };
  }
  throw new ComplianceError(400, 'Unknown owner type.');
}

// ── Reads ────────────────────────────────────────────────────────────────────

const PAGE_COLUMNS = `page_id, file_url, file_name, mime_type, size_bytes, sort_order,
  uploaded_by_kind, uploaded_by_name, uploaded_at,
  deleted_at, deleted_by_kind, deleted_by_name`;

// Returns one entry per document type (always both), with live pages in order.
// includeDeleted adds the hidden pages as history (admin only).
async function listDocuments(owner, { includeDeleted = false } = {}) {
  const col = ownerColumn(owner);
  const docsRes = await db.query(
    `SELECT document_id, doc_type, status, rejection_reason, reviewed_by_name, reviewed_at, updated_at
     FROM compliance_documents WHERE ${col} = $1`,
    [owner.id]
  );
  const docIds = docsRes.rows.map((d) => d.document_id);
  const pagesRes = docIds.length
    ? await db.query(
        `SELECT document_id, ${PAGE_COLUMNS}
         FROM compliance_document_pages
         WHERE document_id = ANY($1::uuid[]) ${includeDeleted ? '' : 'AND deleted_at IS NULL'}
         ORDER BY sort_order, uploaded_at`,
        [docIds]
      )
    : { rows: [] };

  return DOC_TYPE_KEYS.map((docType) => {
    const doc = docsRes.rows.find((d) => d.doc_type === docType);
    const pages = doc ? pagesRes.rows.filter((p) => p.document_id === doc.document_id) : [];
    const live = pages.filter((p) => !p.deleted_at).map(({ document_id, deleted_at, deleted_by_kind, deleted_by_name, ...p }) => p);
    const entry = {
      doc_type: docType,
      label: DOC_TYPES[docType].label,
      status: doc ? doc.status : 'NOT_SUBMITTED',
      rejection_reason: doc ? doc.rejection_reason : null,
      reviewed_by_name: doc ? doc.reviewed_by_name : null,
      reviewed_at: doc ? doc.reviewed_at : null,
      updated_at: doc ? doc.updated_at : null,
      pages: live,
      max_pages: MAX_PAGES,
    };
    if (includeDeleted) {
      entry.deleted_pages = pages.filter((p) => p.deleted_at).map(({ document_id, ...p }) => p);
    }
    return entry;
  });
}

// SQL fragment: a jsonb object { GRAMA_NILADHARI: {status, pages, rejection_reason}, POLICE_REPORT: {...} }
// for the documents matching `whereSql` (written against alias cd), e.g.
//   complianceSummarySql('cd.staff_profile_id = sp.staff_profile_id')
// Types with no document row are absent; read them as NOT_SUBMITTED.
function complianceSummarySql(whereSql) {
  return `COALESCE((
    SELECT jsonb_object_agg(cd.doc_type, jsonb_build_object(
      'status', cd.status,
      'pages', (SELECT COUNT(*)::int FROM compliance_document_pages p
                WHERE p.document_id = cd.document_id AND p.deleted_at IS NULL),
      'rejection_reason', cd.rejection_reason
    ))
    FROM compliance_documents cd
    WHERE ${whereSql}
  ), '{}'::jsonb)`;
}

// SQL fragment: true when both document types are VERIFIED.
function complianceCompleteSql(whereSql) {
  return `(
    SELECT COUNT(*) = ${DOC_TYPE_KEYS.length}
    FROM compliance_documents cd
    WHERE ${whereSql} AND cd.status = 'VERIFIED'
  )`;
}

// ── Writes ───────────────────────────────────────────────────────────────────

async function getOrCreateDocForUpdate(client, owner, docType) {
  const col = ownerColumn(owner);
  await client.query(
    `INSERT INTO compliance_documents (doc_type, ${col}, status)
     VALUES ($1, $2, 'NOT_SUBMITTED')
     ON CONFLICT (${col}, doc_type) WHERE ${col} IS NOT NULL DO NOTHING`,
    [docType, owner.id]
  );
  const r = await client.query(
    `SELECT * FROM compliance_documents WHERE ${col} = $1 AND doc_type = $2 FOR UPDATE`,
    [owner.id, docType]
  );
  return r.rows[0];
}

async function getDocForUpdate(client, owner, docType) {
  const col = ownerColumn(owner);
  const r = await client.query(
    `SELECT * FROM compliance_documents WHERE ${col} = $1 AND doc_type = $2 FOR UPDATE`,
    [owner.id, docType]
  );
  return r.rows[0] || null;
}

const liveCount = async (client, documentId) => {
  const r = await client.query(
    `SELECT COUNT(*)::int AS n FROM compliance_document_pages WHERE document_id = $1 AND deleted_at IS NULL`,
    [documentId]
  );
  return r.rows[0].n;
};

const assertEditable = (doc, actor) => {
  if (actor.kind !== 'ADMIN' && doc && doc.status === 'VERIFIED') {
    throw new ComplianceError(409, 'This document has been verified and can no longer be changed. Please contact VCare if something is wrong.', 'DOCUMENT_LOCKED');
  }
};

// Any page change puts the document back to AWAITING_REVIEW (or NOT_SUBMITTED when empty).
const markChanged = async (client, documentId) => {
  const n = await liveCount(client, documentId);
  await client.query(
    `UPDATE compliance_documents
     SET status = $2, rejection_reason = NULL, updated_at = NOW()
     WHERE document_id = $1`,
    [documentId, n > 0 ? 'AWAITING_REVIEW' : 'NOT_SUBMITTED']
  );
  return n;
};

async function withTransaction(fn) {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Cheap pre-check before files are sent to S3, so a full document is refused
// before uploading anything. addPages re-checks inside its transaction.
async function assertCanAddPages(owner, docType, actor) {
  const type = assertDocType(docType);
  const col = ownerColumn(owner);
  const r = await db.query(
    `SELECT cd.status,
            (SELECT COUNT(*)::int FROM compliance_document_pages p
             WHERE p.document_id = cd.document_id AND p.deleted_at IS NULL) AS n
     FROM compliance_documents cd WHERE cd.${col} = $1 AND cd.doc_type = $2`,
    [owner.id, type]
  );
  const doc = r.rows[0];
  assertEditable(doc, actor);
  if (doc && doc.n >= MAX_PAGES) {
    throw new ComplianceError(400, `A document can have at most ${MAX_PAGES} pages. Remove a page before adding another.`, 'TOO_MANY_PAGES');
  }
}

// For multipart forms that carry compliance files next to other fields (proxy staff
// create / edit), where the dedicated upload middleware's checks don't run.
// filesByType: { GRAMA_NILADHARI: [file...], POLICE_REPORT: [file...] }
function validateFormFiles(filesByType) {
  for (const docType of DOC_TYPE_KEYS) {
    const files = filesByType[docType] || [];
    const label = DOC_TYPES[docType].label;
    if (files.length > MAX_PAGES) throw new ComplianceError(400, `${label}: at most ${MAX_PAGES} pages.`);
    for (const f of files) {
      if (!ALLOWED_MIME.test(f.mimetype || '')) throw new ComplianceError(400, `${label}: only PDF, JPG and PNG files are allowed.`);
      if (f.size && f.size > MAX_FILE_BYTES) throw new ComplianceError(400, `${label}: each file must be 10 MB or smaller.`);
    }
  }
}

// files: multer-s3 file objects ({ location, originalname, mimetype, size }).
// client: optional, to run inside a caller's transaction (e.g. proxy staff creation).
async function addPages(owner, docType, files, actor, client = null) {
  const type = assertDocType(docType);
  if (!files || files.length === 0) throw new ComplianceError(400, 'No files were uploaded.');

  const run = async (c) => {
    const doc = await getOrCreateDocForUpdate(c, owner, type);
    assertEditable(doc, actor);
    const current = await liveCount(c, doc.document_id);
    if (current + files.length > MAX_PAGES) {
      throw new ComplianceError(400, `A document can have at most ${MAX_PAGES} pages. It has ${current} and you tried to add ${files.length}.`, 'TOO_MANY_PAGES');
    }
    const maxRes = await c.query(
      `SELECT COALESCE(MAX(sort_order), 0) AS m FROM compliance_document_pages WHERE document_id = $1 AND deleted_at IS NULL`,
      [doc.document_id]
    );
    let order = Number(maxRes.rows[0].m);
    for (const f of files) {
      order += 1;
      await c.query(
        `INSERT INTO compliance_document_pages
           (document_id, file_url, file_name, mime_type, size_bytes, sort_order, uploaded_by_kind, uploaded_by_user_id, uploaded_by_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [doc.document_id, f.location, (f.originalname || '').slice(0, 255) || null, f.mimetype || null, f.size || null,
          order, actor.kind, actor.userId || null, actor.name || null]
      );
    }
    await markChanged(c, doc.document_id);
    return { document_id: doc.document_id, added: files.length };
  };

  return client ? run(client) : withTransaction(run);
}

async function deletePage(owner, pageId, actor) {
  if (!UUID_RE.test(String(pageId || ''))) throw new ComplianceError(404, 'Page not found.');
  const col = ownerColumn(owner);
  return withTransaction(async (c) => {
    const r = await c.query(
      `SELECT p.page_id, p.document_id, cd.doc_type
       FROM compliance_document_pages p
       JOIN compliance_documents cd ON cd.document_id = p.document_id
       WHERE p.page_id = $1 AND cd.${col} = $2 AND p.deleted_at IS NULL`,
      [pageId, owner.id]
    );
    const page = r.rows[0];
    if (!page) throw new ComplianceError(404, 'Page not found.');
    const doc = await getDocForUpdate(c, owner, page.doc_type);
    assertEditable(doc, actor);
    await c.query(
      `UPDATE compliance_document_pages
       SET deleted_at = NOW(), deleted_by_kind = $2, deleted_by_user_id = $3, deleted_by_name = $4
       WHERE page_id = $1`,
      [pageId, actor.kind, actor.userId || null, actor.name || null]
    );
    const remaining = await markChanged(c, page.document_id);
    return { doc_type: page.doc_type, remaining };
  });
}

// pageIds: every live page of the document, in the new order.
async function reorderPages(owner, docType, pageIds, actor) {
  const type = assertDocType(docType);
  if (!Array.isArray(pageIds) || pageIds.length === 0) throw new ComplianceError(400, 'Page order is required.');
  return withTransaction(async (c) => {
    const doc = await getDocForUpdate(c, owner, type);
    if (!doc) throw new ComplianceError(404, 'Document not found.');
    assertEditable(doc, actor);
    const r = await c.query(
      `SELECT page_id FROM compliance_document_pages WHERE document_id = $1 AND deleted_at IS NULL`,
      [doc.document_id]
    );
    const live = new Set(r.rows.map((x) => x.page_id));
    const unique = new Set(pageIds);
    if (unique.size !== pageIds.length || unique.size !== live.size || pageIds.some((id) => !live.has(id))) {
      throw new ComplianceError(400, 'The page list is out of date. Please reload and try again.', 'STALE_PAGE_LIST');
    }
    for (let i = 0; i < pageIds.length; i += 1) {
      await c.query(`UPDATE compliance_document_pages SET sort_order = $2 WHERE page_id = $1`, [pageIds[i], i + 1]);
    }
    await markChanged(c, doc.document_id);
    return { doc_type: type };
  });
}

async function verifyDocument(owner, docType, actor) {
  const type = assertDocType(docType);
  return withTransaction(async (c) => {
    const doc = await getDocForUpdate(c, owner, type);
    if (!doc || (await liveCount(c, doc.document_id)) === 0) {
      throw new ComplianceError(400, 'There are no pages to verify yet.');
    }
    await c.query(
      `UPDATE compliance_documents
       SET status = 'VERIFIED', rejection_reason = NULL,
           reviewed_by = $2, reviewed_by_name = $3, reviewed_at = NOW(), updated_at = NOW()
       WHERE document_id = $1`,
      [doc.document_id, actor.userId || null, actor.name || null]
    );
    return { doc_type: type, previous_status: doc.status };
  });
}

async function rejectDocument(owner, docType, reason, actor) {
  const type = assertDocType(docType);
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) throw new ComplianceError(400, 'A reason is required to reject a document.');
  return withTransaction(async (c) => {
    const doc = await getDocForUpdate(c, owner, type);
    if (!doc || (await liveCount(c, doc.document_id)) === 0) {
      throw new ComplianceError(400, 'There are no pages to reject yet.');
    }
    await c.query(
      `UPDATE compliance_documents
       SET status = 'REJECTED', rejection_reason = $2,
           reviewed_by = $3, reviewed_by_name = $4, reviewed_at = NOW(), updated_at = NOW()
       WHERE document_id = $1`,
      [doc.document_id, cleanReason.slice(0, 1000), actor.userId || null, actor.name || null]
    );
    return { doc_type: type, previous_status: doc.status, reason: cleanReason };
  });
}

// Called inside acceptApplication's transaction. Links the application's documents
// to the staff profile. If the profile already has a document of that type, the
// application's pages are moved onto it (after its own pages) and it goes back to
// review; the now-empty application document row is removed.
async function linkApplicationToProfile(client, applicationId, staffProfileId) {
  const appDocs = await client.query(
    `SELECT * FROM compliance_documents WHERE application_id = $1 AND staff_profile_id IS NULL FOR UPDATE`,
    [applicationId]
  );
  for (const appDoc of appDocs.rows) {
    const existing = await client.query(
      `SELECT * FROM compliance_documents WHERE staff_profile_id = $1 AND doc_type = $2 FOR UPDATE`,
      [staffProfileId, appDoc.doc_type]
    );
    if (existing.rows.length === 0) {
      await client.query(
        `UPDATE compliance_documents SET staff_profile_id = $2, updated_at = NOW() WHERE document_id = $1`,
        [appDoc.document_id, staffProfileId]
      );
      continue;
    }
    const target = existing.rows[0];
    const maxRes = await client.query(
      `SELECT COALESCE(MAX(sort_order), 0) AS m FROM compliance_document_pages WHERE document_id = $1`,
      [target.document_id]
    );
    await client.query(
      `UPDATE compliance_document_pages SET document_id = $2, sort_order = sort_order + $3 WHERE document_id = $1`,
      [appDoc.document_id, target.document_id, Number(maxRes.rows[0].m)]
    );
    await client.query(`DELETE FROM compliance_documents WHERE document_id = $1`, [appDoc.document_id]);
    const n = await liveCount(client, target.document_id);
    if (n > 0) {
      await client.query(
        `UPDATE compliance_documents SET status = 'AWAITING_REVIEW', rejection_reason = NULL, updated_at = NOW() WHERE document_id = $1`,
        [target.document_id]
      );
    }
  }
}

module.exports = {
  DOC_TYPES,
  DOC_TYPE_KEYS,
  MAX_PAGES,
  MAX_FILE_BYTES,
  ALLOWED_MIME,
  ComplianceError,
  assertDocType,
  ownerFromApplicant,
  ownerFromToken,
  ownerFromAdmin,
  listDocuments,
  complianceSummarySql,
  complianceCompleteSql,
  assertCanAddPages,
  validateFormFiles,
  addPages,
  deletePage,
  reorderPages,
  verifyDocument,
  rejectDocument,
  linkApplicationToProfile,
};
