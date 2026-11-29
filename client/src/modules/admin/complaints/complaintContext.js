// Complaint "acting on" context shared by ComplaintActingBanner and the complaint page's quick actions.
// Stored per browser tab in sessionStorage; read by the banner and pushed onto apiClient so write
// requests carry X-Complaint-Id (see backend/middleware/complaintLink.js).
import apiClient from '../../../api/api';

export const COMPLAINT_CONTEXT_KEY = 'vcare.complaintContext';
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readStoredComplaintContext() {
  try { return JSON.parse(sessionStorage.getItem(COMPLAINT_CONTEXT_KEY)) || null; } catch { return null; }
}

export function parseComplaintContext(search) {
  const params = new URLSearchParams(search);
  const id = params.get('complaint');
  return id && uuidRe.test(id) ? { id, code: params.get('complaint_code') || 'complaint' } : null;
}

export function clearComplaintContext() {
  sessionStorage.removeItem(COMPLAINT_CONTEXT_KEY);
  apiClient.complaintContextId = null;
}

// The link a quick action opens: the target page plus the complaint id/code.
export function withComplaint(path, complaint) {
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}complaint=${complaint.complaint_id}&complaint_code=${encodeURIComponent(complaint.complaint_code)}`;
}
