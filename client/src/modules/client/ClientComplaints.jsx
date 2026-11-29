import React, { useEffect, useState, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { Plus, Loader2, AlertCircle, ChevronRight, ChevronLeft, MessageSquare } from 'lucide-react';
import apiClient from '../../api/api';
import { categoryLabel, CLIENT_STATUS, fmtDate } from '../../constants/complaintCategories';

const TABS = [
  { key: 'open', label: 'Open' },
  { key: 'resolved', label: 'Closed' },
  { key: 'all', label: 'All' },
];

const ClientComplaints = () => {
  const [tab, setTab] = useState('open');
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState([]);
  const [counts, setCounts] = useState({ open: 0, resolved: 0, all: 0 });
  const [pagination, setPagination] = useState({ pages: 1 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await apiClient.getMyComplaints(tab, page);
      setRows(res.data || []);
      setCounts(res.counts || { open: 0, resolved: 0, all: 0 });
      setPagination(res.pagination || { pages: 1 });
    } catch (err) {
      setError(err.message || 'Could not load your complaints.');
    } finally {
      setLoading(false);
    }
  }, [tab, page]);

  useEffect(() => { load(); }, [load]);

  return (
    <div className="max-w-4xl mx-auto px-4 py-6">
      <div className="flex flex-wrap items-start justify-between gap-4 mb-2">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900">Complaints</h1>
          <p className="text-sm text-slate-500 mt-1 max-w-xl">
            Tell us when something isn&apos;t right. We reply within 3 days, and to urgent safety issues within 4 hours.
          </p>
        </div>
        <Link
          to="/client/complaints/new"
          className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-700"
        >
          <Plus className="w-4 h-4" /> New complaint
        </Link>
      </div>

      <div className="flex gap-2 border-b border-slate-200 mt-6 mb-4">
        {TABS.map((t) => (
          <button
            key={t.key}
            onClick={() => { setTab(t.key); setPage(1); }}
            className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px ${tab === t.key ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-700'}`}
          >
            {t.label} <span className="ml-1 text-xs text-slate-400">({counts[t.key] ?? 0})</span>
          </button>
        ))}
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 mb-4">
          <AlertCircle className="w-4 h-4 shrink-0" /> {error}
        </div>
      )}

      {loading ? (
        <div className="flex justify-center py-16"><Loader2 className="w-6 h-6 animate-spin text-slate-400" /></div>
      ) : rows.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white px-6 py-14 text-center">
          <MessageSquare className="w-8 h-8 text-slate-300 mx-auto mb-3" />
          <p className="text-sm font-medium text-slate-700">
            {tab === 'open' ? 'No open complaints.' : 'No complaints here.'}
          </p>
          <p className="text-sm text-slate-500 mt-1">If anything goes wrong, we want to know.</p>
        </div>
      ) : (
        <ul className="space-y-3">
          {rows.map((c) => {
            const st = CLIENT_STATUS[c.status] || CLIENT_STATUS.OPEN;
            return (
              <li key={c.complaint_code}>
                <Link
                  to={`/client/complaints/${c.complaint_code}`}
                  className="flex items-center gap-4 rounded-xl border border-slate-200 bg-white px-5 py-4 hover:border-blue-300 hover:shadow-sm transition"
                >
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                      <span className="font-mono font-semibold text-slate-700">{c.complaint_code}</span>
                      <span>·</span>
                      <span>{categoryLabel(c.category)}</span>
                    </div>
                    <p className="mt-1 font-medium text-slate-900 truncate">{c.subject}</p>
                    <p className="mt-1 text-xs text-slate-500">
                      {c.booking_code && <>Booking {c.booking_code} · </>}
                      Submitted {fmtDate(c.created_at)}
                      {c.last_reply_at && <> · Last reply {fmtDate(c.last_reply_at)}</>}
                    </p>
                  </div>
                  <span className={`shrink-0 rounded-full px-3 py-1 text-xs font-semibold ${st.cls}`}>{st.label}</span>
                  <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
                </Link>
              </li>
            );
          })}
        </ul>
      )}

      {pagination.pages > 1 && (
        <div className="flex items-center justify-center gap-3 mt-6">
          <button disabled={page <= 1} onClick={() => setPage((p) => p - 1)} className="p-2 rounded-lg border border-slate-200 disabled:opacity-40">
            <ChevronLeft className="w-4 h-4" />
          </button>
          <span className="text-sm text-slate-600">Page {page} of {pagination.pages}</span>
          <button disabled={page >= pagination.pages} onClick={() => setPage((p) => p + 1)} className="p-2 rounded-lg border border-slate-200 disabled:opacity-40">
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  );
};

export default ClientComplaints;
