// Multi-page compliance documents (Grama Niladhari / Police report).
// Backend: backend/services/complianceDocs.js. A document only counts as complete
// once an admin has VERIFIED it.

export const COMPLIANCE_DOC_TYPES = ['GRAMA_NILADHARI', 'POLICE_REPORT'];

export const COMPLIANCE_DOC_LABELS = {
  GRAMA_NILADHARI: 'Grama Niladhari Report',
  POLICE_REPORT: 'Police Report',
};

export const COMPLIANCE_MAX_PAGES = 5;
export const COMPLIANCE_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const COMPLIANCE_ACCEPT = 'application/pdf,image/jpeg,image/jpg,image/png';
const ALLOWED_TYPES = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png'];

// Admin-side badge styles per status.
export const COMPLIANCE_STATUS_STYLES = {
  NOT_SUBMITTED:   { label: 'Not submitted',   text: 'text-slate-500',   bg: 'bg-slate-50',   border: 'border-slate-200' },
  AWAITING_REVIEW: { label: 'Awaiting review', text: 'text-amber-700',   bg: 'bg-amber-50',   border: 'border-amber-200' },
  VERIFIED:        { label: 'Verified',        text: 'text-emerald-700', bg: 'bg-emerald-50', border: 'border-emerald-200' },
  REJECTED:        { label: 'Rejected',        text: 'text-red-700',     bg: 'bg-red-50',     border: 'border-red-200' },
};

// summary: the `compliance_docs` jsonb the list/detail endpoints return,
// e.g. { GRAMA_NILADHARI: { status, pages, rejection_reason } }. Missing = not submitted.
export function getComplianceDoc(summary, docType) {
  const d = summary && summary[docType];
  return {
    status: d?.status || 'NOT_SUBMITTED',
    pages: d?.pages || 0,
    rejection_reason: d?.rejection_reason || null,
  };
}

export function isComplianceComplete(summary) {
  return COMPLIANCE_DOC_TYPES.every((t) => getComplianceDoc(summary, t).status === 'VERIFIED');
}

// One overall state for list badges:
//   'verified'  both verified
//   'rejected'  at least one rejected
//   'review'    something waiting for an admin
//   'partial'   some pages in, but not both documents
//   'none'      nothing uploaded
export function complianceOverall(summary) {
  const docs = COMPLIANCE_DOC_TYPES.map((t) => getComplianceDoc(summary, t));
  if (docs.every((d) => d.status === 'VERIFIED')) return 'verified';
  if (docs.some((d) => d.status === 'REJECTED')) return 'rejected';
  if (docs.some((d) => d.status === 'AWAITING_REVIEW')) {
    return docs.every((d) => d.status !== 'NOT_SUBMITTED') ? 'review' : 'partial';
  }
  if (docs.some((d) => d.status !== 'NOT_SUBMITTED')) return 'partial';
  return 'none';
}

export const COMPLIANCE_OVERALL_STYLES = {
  verified: { label: 'Verified',        color: 'green' },
  review:   { label: 'Awaiting review', color: 'amber' },
  partial:  { label: 'Partial',         color: 'amber' },
  rejected: { label: 'Rejected',        color: 'red' },
  none:     { label: 'Not submitted',   color: 'slate' },
};

// Returns an error key ('type' | 'size' | 'count') or null. existingCount = live pages already there.
export function checkComplianceFiles(files, existingCount = 0) {
  if (existingCount + files.length > COMPLIANCE_MAX_PAGES) return 'count';
  for (const f of files) {
    if (!ALLOWED_TYPES.includes(f.type)) return 'type';
    if (f.size > COMPLIANCE_MAX_FILE_BYTES) return 'size';
  }
  return null;
}

export const isImageUrl = (url = '', mime = '') =>
  /^image\//.test(mime) || /\.(jpe?g|png|webp|gif)(\?|$)/i.test(url);

// Builds the summary shape from the full documents array a ComplianceDocumentManager reports.
export const summaryFromDocuments = (documents = []) =>
  Object.fromEntries(documents.map((d) => [d.doc_type, { status: d.status, pages: d.pages.length, rejection_reason: d.rejection_reason }]));
