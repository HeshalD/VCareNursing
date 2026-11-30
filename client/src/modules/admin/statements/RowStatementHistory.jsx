import React, { useEffect, useState } from 'react';
import { Download, Loader2, MessageSquare, History, FileText, ChevronDown, RotateCw } from 'lucide-react';
import apiClient from '../../../api/api';

// The statements already downloaded / sent for ONE booking row or ONE client row, shown when the
// row is expanded on the Statements page. Newest first, 5 at a time. Each entry reads as a sentence:
// "Downloaded by Damith · 30 Nov 2026, 1:45 PM (2 days ago)", then the period and balance it showed.
//
// Props
//   filter      { booking_id } or { client_id }
//   adminToken  the page's admin token
//   refreshKey  change it to reload (after a download / generate / send)
//   emptyText   what to say when there is nothing yet

const PAGE = 5;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Saved periods are plain calendar days (YYYY-MM-DD), shown without any timezone shift.
const fmtDay = (d) => {
  if (!d) return '—';
  const [y, m, day] = String(d).slice(0, 10).split('-');
  return `${Number(day)} ${MONTHS[Number(m) - 1]} ${y}`;
};
const fmtStamp = (d) => new Date(d).toLocaleString('en-GB', {
  day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
});
const ago = (d) => {
  const days = Math.floor((Date.now() - new Date(d).getTime()) / 864e5);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days} days ago`;
  const months = Math.floor(days / 30);
  return months < 12 ? `${months} month${months > 1 ? 's' : ''} ago` : `${Math.floor(months / 12)} year${months >= 24 ? 's' : ''} ago`;
};
const fmtLKR = (n) => `LKR ${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const withToken = async (token, fn) => {
  const orig = apiClient.token;
  apiClient.setToken(token);
  try { return await fn(); } finally { apiClient.setToken(orig); }
};

const RowStatementHistory = ({ filter, adminToken, refreshKey, emptyText = 'No statements yet.' }) => {
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(null);
  const [retry, setRetry] = useState(0);
  const filterKey = JSON.stringify(filter);

  useEffect(() => { setPage(1); }, [filterKey, refreshKey]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    withToken(adminToken, () => apiClient.getSavedStatements({ ...filter, page, limit: PAGE }))
      .then((res) => {
        if (cancelled) return;
        setRows((prev) => (page === 1 ? res.data || [] : [...prev, ...(res.data || [])]));
        setTotal(res.total || 0);
      })
      .catch((err) => { if (!cancelled) setError(err.message || 'Failed to load history'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, page, refreshKey, adminToken, retry]);

  const download = async (s) => {
    setBusy(s.statement_id);
    try {
      const blob = await withToken(adminToken, () => apiClient.downloadSavedStatement(s.statement_id));
      const url = window.URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `Statement_${(s.client_name || 'Client').replace(/[^a-zA-Z0-9_-]+/g, '_')}_${s.statement_code}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => window.URL.revokeObjectURL(url), 60000);
    } catch (err) {
      alert(err.message || 'Failed to download statement.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="border-t border-slate-200 bg-slate-50 px-5 py-4 sm:pl-16" aria-label="Statement history">
      {/* heading */}
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <h4 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
          <History className="h-4 w-4 text-slate-500" />
          Statement history
          {total > 0 && (
            <span className="rounded-full bg-slate-200 px-2 py-0.5 text-xs font-semibold text-slate-600 tabular-nums">{total}</span>
          )}
        </h4>
        <span className="hidden text-xs text-slate-500 sm:inline">Every statement downloaded or sent on WhatsApp, newest first</span>
      </div>

      {loading && rows.length === 0 ? (
        <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-5 text-sm text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading statement history…
        </div>
      ) : error ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          <span>Could not load the history: {error}</span>
          <button type="button" onClick={() => setRetry((n) => n + 1)}
            className="inline-flex items-center gap-1.5 rounded-md border border-rose-300 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100">
            <RotateCw className="h-3.5 w-3.5" /> Try again
          </button>
        </div>
      ) : rows.length === 0 ? (
        <div className="flex items-center gap-3 rounded-lg border border-dashed border-slate-300 bg-white px-4 py-5">
          <FileText className="h-6 w-6 shrink-0 text-slate-300" />
          <div>
            <p className="text-sm font-medium text-slate-700">{emptyText}</p>
            <p className="mt-0.5 text-xs text-slate-500">Use <b>View</b> or <b>PDF</b> on this row to create one. It will appear here.</p>
          </div>
        </div>
      ) : (
        <>
          <ul className="divide-y divide-slate-100 overflow-hidden rounded-lg border border-slate-200 bg-white">
            {rows.map((s) => {
              const isWa = s.delivery_method === 'WHATSAPP';
              const owes = Number(s.balance_due) > 0;
              return (
                <li key={s.statement_id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 hover:bg-slate-50">
                  {/* what happened */}
                  <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${isWa ? 'bg-green-50 text-green-600' : 'bg-blue-50 text-blue-600'}`}>
                    {isWa ? <MessageSquare className="h-4 w-4" /> : <Download className="h-4 w-4" />}
                  </span>
                  <div className="min-w-[220px] flex-1">
                    <p className="text-sm text-slate-900">
                      <span className="font-semibold">{isWa ? 'Sent on WhatsApp' : 'Downloaded'}</span>
                      {s.generated_by_name && <span className="text-slate-600"> by {s.generated_by_name}</span>}
                    </p>
                    <p className="mt-0.5 text-xs text-slate-500">
                      {fmtStamp(s.created_at)} <span className="text-slate-400">· {ago(s.created_at)}</span>
                    </p>
                  </div>

                  {/* what it covered */}
                  <div className="min-w-[180px]">
                    <p className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Period</p>
                    <p className="text-sm text-slate-800">
                      {/* an "All time" statement is saved with a 1970 start */}
                      {String(s.period_start).startsWith('1970') ? 'All time' : fmtDay(s.period_start)} – {fmtDay(s.period_end)}
                    </p>
                  </div>
                  <div className="min-w-[130px] text-right">
                    <p className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Balance shown</p>
                    <p className={`text-sm font-semibold tabular-nums ${owes ? 'text-rose-600' : 'text-emerald-600'}`}>{fmtLKR(s.balance_due)}</p>
                  </div>

                  {/* action */}
                  <div className="flex items-center gap-3">
                    <span className="hidden font-mono text-xs text-slate-400 md:inline" title="Statement number">{s.statement_code}</span>
                    <button type="button" onClick={() => download(s)} disabled={busy === s.statement_id}
                      title="Download this statement again (rebuilt with today's figures for the same period)"
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50">
                      {busy === s.statement_id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                      {busy === s.statement_id ? 'Preparing…' : 'Download again'}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
          {rows.length < total && (
            <button type="button" onClick={() => setPage((p) => p + 1)} disabled={loading}
              className="mt-2 inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-sm font-semibold text-blue-600 hover:bg-blue-50 disabled:opacity-50">
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ChevronDown className="h-4 w-4" />}
              Show {Math.min(PAGE, total - rows.length)} more ({total - rows.length} older)
            </button>
          )}
        </>
      )}
    </section>
  );
};

export default RowStatementHistory;
