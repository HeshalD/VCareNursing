import React, { useEffect, useId, useRef, useState } from 'react';
import { Download, Loader2, MessageSquare, X, CheckCircle } from 'lucide-react';
import apiClient from '../../../api/api';
import StatementPreview from '../user_managemnet/StatementPreview';

// The statement preview from the client detail page (StatementPreview mirrors the PDF), opened in a
// dialog from the Statements page. Download / Send on WhatsApp sit at the bottom and produce exactly
// what is shown. Both are saved to the statement history and both count as "Last downloaded".
//
// Props
//   target      { clientId, title, subtitle, bookingId?, source: 'BOOKING' | 'CLIENT', overdue?, phone? }
//   params      the period: {} (all time) | { end_date } | { start_date, end_date }
//   periodLabel what the page calls the period ("All Time", "01 Nov – 30 Nov 2026", ...)
//   adminToken  the page's admin token (the page swaps apiClient's token per call)
//   onClose     () => void
//   onDownloaded() => void   after a successful download or WhatsApp send (the history changed)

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
  const [sending, setSending] = useState(false);
  const [confirmSend, setConfirmSend] = useState(false);
  const [sentMessage, setSentMessage] = useState('');
  const busy = downloading || sending;
  const closeRef = useRef(null);
  const titleId = useId();

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    // Booking mode previews that booking's statement only; client mode the whole client.
    const scope = target.source === 'BOOKING' && target.bookingId ? { booking_id: target.bookingId } : {};
    withToken(adminToken, () => apiClient.getClientStatement(target.clientId, { ...params, ...scope }))
      .then((res) => { if (!cancelled) setData(res); })
      .catch((err) => { if (!cancelled) setError(err.message || 'Failed to load the statement preview'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [target.clientId, target.source, target.bookingId, params, adminToken]);

  // Escape closes; focus starts on the close button and the page behind does not scroll.
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e) => { if (e.key !== 'Escape' || busy) return; if (confirmSend) setConfirmSend(false); else onClose(); };
    document.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', onKey); document.body.style.overflow = prevOverflow; };
  }, [onClose, busy, confirmSend]);

  const end = params.end_date || todayISO();
  const ledger = Array.isArray(data?.ledger) ? data.ledger : [];
  // "All time" / "from booking start" have no start date: the PDF starts at the first entry, so does this.
  const start = params.start_date || ledger[0]?.date || end;

  // Statement source + booking reference, shared by Download and WhatsApp (both are saved to history
  // and both count as "Last downloaded").
  const requestBody = () => ({
    ...params,
    statement_source: target.source,
    ...(target.source === 'BOOKING' && target.bookingId ? { booking_id: target.bookingId } : {}),
  });

  const sendWhatsApp = async () => {
    setConfirmSend(false);
    setSending(true);
    setDownloadError('');
    setSentMessage('');
    try {
      await withToken(adminToken, () => apiClient.sendClientStatementToWhatsApp(target.clientId, requestBody()));
      setSentMessage(`Sent on WhatsApp${target.phone ? ` to ${target.phone}` : ''}.`);
      onDownloaded?.();
    } catch (err) {
      setDownloadError(err.message || 'Could not send on WhatsApp. Please try again.');
    } finally {
      setSending(false);
    }
  };

  const download = async () => {
    setDownloading(true);
    setDownloadError('');
    try {
      const body = { ...requestBody(), action_intent: 'download' };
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        {/* header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-6 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="truncate text-base font-semibold text-slate-900">Statement · {target.title}</h2>
            <p className="mt-0.5 truncate text-xs text-slate-500">
              {[target.subtitle, periodLabel || 'All Time'].filter(Boolean).join(' · ')}
            </p>
            {target.source === 'BOOKING' && target.bookingId && (
              <p className="mt-1 text-xs font-medium text-blue-700">
                Booking statement: only this booking&apos;s invoices and payments (not the client&apos;s other bookings).
              </p>
            )}
          </div>
          <button ref={closeRef} type="button" onClick={onClose} disabled={busy} aria-label="Close"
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
            clientName={data?.booking_code
              // a booking statement names the booking under the client, as the PDF does
              ? <>{data?.client_name || target.title}<br />Booking {data.booking_code}</>
              : (data?.client_name || target.title)}
            start={start}
            end={end}
          />
        </div>

        {/* footer: Download / Send on WhatsApp at the bottom */}
        <div className="border-t border-slate-200 bg-white px-6 py-3.5">
          {confirmSend ? (
            // WhatsApp goes straight to the client, so it is confirmed first.
            <div className="flex flex-wrap items-center justify-between gap-3" role="alertdialog" aria-label="Confirm WhatsApp send">
              <p className="text-sm text-slate-700">
                Send this statement to <b>{target.title}</b>{target.phone ? <> on WhatsApp <b>{target.phone}</b></> : " on WhatsApp"}?
                <span className="block text-xs text-slate-500">Period: {periodLabel || "All Time"}. The client receives the PDF right away.</span>
              </p>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setConfirmSend(false)}
                  className="inline-flex h-10 items-center rounded-lg border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-700 hover:bg-slate-100">
                  Cancel
                </button>
                <button type="button" onClick={sendWhatsApp} autoFocus
                  className="inline-flex h-10 items-center gap-2 rounded-lg bg-green-600 px-4 text-sm font-semibold text-white hover:bg-green-700">
                  <MessageSquare className="h-4 w-4" /> Yes, send
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs text-slate-500">
                {target.overdue != null && (
                  <>Overdue: <span className={`font-semibold ${Number(target.overdue) > 0 ? "text-rose-600" : "text-emerald-600"}`}>{fmtLKR(target.overdue)}</span></>
                )}
                {sentMessage && (
                  <span className="ml-3 inline-flex items-center gap-1 font-medium text-green-700"><CheckCircle className="h-3.5 w-3.5" /> {sentMessage}</span>
                )}
                {downloadError && <span className="ml-3 text-rose-600">{downloadError}</span>}
              </div>
              <div className="flex items-center gap-2">
                <button type="button" onClick={onClose} disabled={busy}
                  className="inline-flex h-10 items-center rounded-lg border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50">
                  Close
                </button>
                <button type="button" onClick={() => { setSentMessage(""); setDownloadError(""); setConfirmSend(true); }}
                  disabled={busy || loading || !!error}
                  className="inline-flex h-10 items-center gap-2 rounded-lg border border-green-600 bg-white px-4 text-sm font-semibold text-green-700 hover:bg-green-50 disabled:cursor-not-allowed disabled:opacity-50">
                  {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <MessageSquare className="h-4 w-4" />}
                  {sending ? "Sending…" : "Send on WhatsApp"}
                </button>
                <button type="button" onClick={download} disabled={busy || loading || !!error}
                  className="inline-flex h-10 items-center gap-2 rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50">
                  {downloading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                  {downloading ? "Preparing PDF…" : "Download PDF"}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default StatementPreviewModal;
