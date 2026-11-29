// Shown on any admin page opened from a complaint's quick actions (?complaint=<id>&complaint_code=CP-…).
// While active, apiClient sends X-Complaint-Id on write requests, and the backend
// (middleware/complaintLink.js) records successful corrective actions on that complaint.
// The context lives in sessionStorage, so it follows the admin around this tab until they press "Done".
import React, { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { MessageSquareWarning, X } from 'lucide-react';
import apiClient from '../../../api/api';
import {
  COMPLAINT_CONTEXT_KEY, readStoredComplaintContext, parseComplaintContext, clearComplaintContext,
} from './complaintContext';

export default function ComplaintActingBanner() {
  const location = useLocation();
  const navigate = useNavigate();
  const [, setTick] = useState(0); // re-render after "Done"

  const fromUrl = useMemo(() => parseComplaintContext(location.search), [location.search]);
  const ctx = fromUrl || readStoredComplaintContext();

  // Persist a context that arrived in the URL, and keep the API client in sync.
  useEffect(() => {
    if (fromUrl) sessionStorage.setItem(COMPLAINT_CONTEXT_KEY, JSON.stringify(fromUrl));
  }, [fromUrl]);
  useEffect(() => {
    apiClient.complaintContextId = ctx?.id || null;
  }, [ctx?.id]);

  const onComplaintPage = location.pathname.startsWith('/admin/complaints');
  if (!ctx || onComplaintPage) return null;

  const done = () => {
    clearComplaintContext();
    if (fromUrl) {
      const params = new URLSearchParams(location.search);
      params.delete('complaint');
      params.delete('complaint_code');
      const qs = params.toString();
      navigate(`${location.pathname}${qs ? `?${qs}` : ''}`, { replace: true });
    }
    setTick((n) => n + 1);
  };

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      <MessageSquareWarning className="w-4 h-4 shrink-0" />
      <span className="flex-1 min-w-[200px]">
        Acting on complaint <span className="font-mono font-semibold">{ctx.code}</span>. Changes you save here are recorded on the complaint.
      </span>
      <Link to={`/admin/complaints/${ctx.id}`} className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700">
        Back to complaint
      </Link>
      <button onClick={done} className="inline-flex items-center gap-1 rounded-lg border border-amber-300 px-3 py-1.5 text-xs font-medium hover:bg-amber-100">
        <X className="w-3.5 h-3.5" /> Done
      </button>
    </div>
  );
}
