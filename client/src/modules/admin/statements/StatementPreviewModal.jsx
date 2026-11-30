import React, { useEffect, useId, useRef, useState } from 'react';
import { Download, Loader2, X } from 'lucide-react';
import apiClient from '../../../api/api';
import StatementPreview from '../user_managemnet/StatementPreview';

// The statement preview from the client detail page (StatementPreview mirrors the PDF), opened in a
// dialog from the Statements page. Download sits at the bottom and produces exactly what is shown.
//
// Props
//   target      { clientId, title, subtitle, bookingId?, source: 'BOOKING' | 'CLIENT', overdue? }
//   params      the period: {} (all time) | { end_date } | { start_date, end_date }
//   periodLabel what the page calls the period ("All Time", "01 Nov – 30 Nov 2026", ...)
//   adminToken  the page's admin token (the page swaps apiClient's token per call)
//   onClose     () => void
//   onDownloaded() => void   after a successful download (the history changed)

const pad = (n) => String(n).padStart(2, '0');
const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const fmtLKR = (n) => `LKR ${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const withToken = async (token, fn) => {
  const orig = apiClient.token;
  apiClient.setToken(token);
  try { return await fn(); } finally { apiClient.setToken(orig); }
};

const StatementPreviewModal = ({ target, params, periodLabel, adminToken, onClose, onDownloaded }) => {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const closeRef = useRef(null);
  const titleId = useId();

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    withToken(adminToken, () => apiClient.getClientStatement(target.clientId, params))
      .then((res) => { if (!cancelled) setData(res); })
      .catch((err) => { if (!cancelled) setError(err.message || 'Failed to load the statement preview'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [target.clientId, params, adminToken]);

  // Escape closes; focus starts on the close button and the page behind does not scroll.
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e) => { if (e.key === 'Escape' && !downloading) onClose(); };
    document.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', onKey); document.body.style.overflow = prevOverflow; };
  }, [onClose, downloading]);

  const end = params.end_date || todayISO();
  const ledger = Array.isArray(data?.ledger) ? data.ledger : [];
  // "All time" / "from booking start" have no start date: the PDF starts at the first entry, so does this.
  const start = params.start_date || ledger[0]?.date || end;

  const download = async () => {
    setDownloading(true);
    setDownloadError('');
    try {
      const body = {
        ...params,
        statement_source: target.source,
        action_intent: 'download',
        ...(target.source === 'BOOKING' && target.bookingId ? { booking_id: target.bookingId } : {}),
      };
      const blob = await withToken(adminToken, () => apiClient.downloadClientStatement(target.clientId, body));
      const url = window.URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url;
      const who = (data?.client_name || target.title || 'Client').replace(/[^a-zA-Z0-9_-]+/g, '_');
      a.download = `Statement_${who}_${params.start_date ? `${params.start_date}_to_${end}` : `to_${end}`}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => window.URL.revokeObjectURL(url), 60000);
      onDownloaded?.();
    } catch (err) {
      setDownloadError(err.message || 'Download failed. Please try again.');
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget && !downloading) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        {/* header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-6 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="truncate text-base font-semibold text-slate-900">Statement · {target.title}</h2>
            <p className="mt-0.5 truncate text-xs text-slate-500">
              {[target.subtitle, periodLabel || 'All Time'].filter(Boolean).join(' · ')}
            </p>
          </div>
          <button ref={closeRef} type="button" onClick={onClose} disabled={downloading} aria-label="Close"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-40">
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* preview */}
        <div className="@container flex-1 overflow-y-auto bg-slate-100 p-4">
          <StatementPreview
            data={data}
            loading={loading}
            error={error}
            clientName={data?.client_name || target.title}
            start={start}
            end={end}
          />
        </div>

        {/* footer: Download at the bottom */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-white px-6 py-3.5">
          <div className="text-xs text-slate-500">
            {target.overdue != null && (
              <>Overdue: <span className={`font-semibold ${Number(target.overdue) > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>{fmtLKR(target.overdue)}</span></>
            )}
            {downloadError && <span className="ml-3 text-rose-600">{downloadError}</span>}
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} disabled={downloading}
              className="inline-flex h-10 items-center rounded-lg border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50">
              Close
            </button>
            <button type="button" onClick={download} disabled={downloading || loading || !!error}
              className="inline-flex h-10 items-center gap-2 rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50">
              {downloading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
              {downloading ? 'Preparing PDF…' : 'Download PDF'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default StatementPreviewModal;
