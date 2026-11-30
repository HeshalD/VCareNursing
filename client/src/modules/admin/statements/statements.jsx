import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import useUrlSearchState from '../../../hooks/useUrlSearchState';
import { ClientLink, PatientLink, StaffLink } from '../components/EntityLinks';
import {
  Eye, XCircle, Loader2, Calendar, Activity, Clock, CheckCircle,
  FileText, Download, MessageSquare, Stethoscope, Baby, Heart,
  ChevronDown, ChevronRight, ChevronLeft, Infinity as InfinityIcon, Trash2, Search,
  X, CheckSquare, Square, Archive, Users, Mail, Phone, AlertTriangle, History,
} from 'lucide-react';
import StatementPreviewModal from './StatementPreviewModal';
import RowStatementHistory from './RowStatementHistory';
import AdminLayout from '../components/AdminLayout';
import apiClient from '../../../api/api';
import { withHonorific } from '../../../utils/clientName';
import { useAdminAuth } from '../../../context/AdminAuthContext';
import DateRangePicker from '../../../components/common/DateRangePicker';
import { formatMobileNumber } from '../../../utils/phoneFormat';

const LIST_PAGE_SIZE = 20; // booking / client rows per page
const HISTORY_PAGE_SIZE = 25;

const SORT_OPTIONS = [
  { value: 'overdue_desc', label: 'Most overdue first' },
  { value: 'overdue_asc', label: 'Least overdue first' },
  { value: 'recent', label: 'Newest first' },
];

// Text typed into a search box, delayed so the server is asked once the typing stops.
const useDebounced = (value, ms = 350) => {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
};

const fmtLastDownloaded = (d) =>
  d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : null;

// Overdue figure + "Last downloaded" line shown on every booking / client row.
const OverdueCell = ({ overdue, lastDownloadedAt }) => (
  <div>
    <p className="text-xs text-slate-400 mb-0.5">Overdue</p>
    <p className={`text-sm font-semibold tabular-nums ${Number(overdue) > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
      LKR {fmt(overdue)}
    </p>
    <p className="text-[11px] text-slate-400 mt-0.5 whitespace-nowrap">
      {lastDownloadedAt ? <>Last downloaded {fmtLastDownloaded(lastDownloadedAt)}</> : 'Never downloaded'}
    </p>
  </div>
);

// Prev / Next pager under a server-paginated list.
const Pager = ({ pagination, onPage, loading, noun }) => {
  if (!pagination || pagination.total === 0) return null;
  const { page, total_pages: pages, total, limit } = pagination;
  const from = (page - 1) * limit + 1;
  const to = Math.min(page * limit, total);
  const btn = 'inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed';
  return (
    <div className="flex items-center justify-between gap-3 px-4 py-3 border-t border-slate-100 bg-white">
      <span className="text-xs text-slate-500">
        {from}–{to} of {total.toLocaleString()} {noun}
        {loading && <Loader2 className="inline w-3 h-3 ml-2 animate-spin text-blue-500" />}
      </span>
      <div className="flex items-center gap-2">
        <button type="button" className={btn} disabled={page <= 1 || loading} onClick={() => onPage(page - 1)}>
          <ChevronLeft className="w-3.5 h-3.5" /> Prev
        </button>
        <span className="text-xs text-slate-500 tabular-nums">Page {page} of {pages}</span>
        <button type="button" className={btn} disabled={page >= pages || loading} onClick={() => onPage(page + 1)}>
          Next <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
};

const fmt = (n) =>
  Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const fmtDate = (d) =>
  new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });

// Period quick-picks (same set as the client page's Statement section).
const pad2 = (n) => String(n).padStart(2, '0');
const toISO = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const PERIOD_PRESETS = [
  { key: 'month', label: 'This month', range: (t) => [toISO(new Date(t.getFullYear(), t.getMonth(), 1)), toISO(t)] },
  { key: 'prev', label: 'Previous month', range: (t) => [toISO(new Date(t.getFullYear(), t.getMonth() - 1, 1)), toISO(new Date(t.getFullYear(), t.getMonth(), 0))] },
  { key: 'year', label: 'This year', range: (t) => [toISO(new Date(t.getFullYear(), 0, 1)), toISO(t)] },
  { key: 'pyear', label: 'Previous year', range: (t) => [toISO(new Date(t.getFullYear() - 1, 0, 1)), toISO(new Date(t.getFullYear() - 1, 11, 31))] },
  { key: 'd30', label: 'Last 30 days', range: (t) => [toISO(new Date(t.getFullYear(), t.getMonth(), t.getDate() - 29)), toISO(t)] },
  { key: 'custom', label: 'Custom' },
];

const getStatusBadge = (status) => {
  const map = {
    ACTIVE: { dot: 'bg-emerald-500', text: 'text-emerald-700', label: 'Active' },
    active: { dot: 'bg-emerald-500', text: 'text-emerald-700', label: 'Active' },
    // OVERDUE bookings are still running — just behind on payment — so show
    // them as Active plus a separate overdue-balance flag below.
    OVERDUE: { dot: 'bg-emerald-500', text: 'text-emerald-700', label: 'Active' },
    overdue: { dot: 'bg-emerald-500', text: 'text-emerald-700', label: 'Active' },
    PENDING_TERMINATION: { dot: 'bg-amber-400', text: 'text-amber-700', label: 'Pending Termination' },
    pending_termination: { dot: 'bg-amber-400', text: 'text-amber-700', label: 'Pending Termination' },
    TERMINATED: { dot: 'bg-red-400', text: 'text-red-700', label: 'Terminated' },
    terminated: { dot: 'bg-red-400', text: 'text-red-700', label: 'Terminated' },
    COMPLETED: { dot: 'bg-blue-400', text: 'text-blue-700', label: 'Completed' },
    completed: { dot: 'bg-blue-400', text: 'text-blue-700', label: 'Completed' },
    CANCELLED: { dot: 'bg-red-400', text: 'text-red-700', label: 'Cancelled' },
    cancelled: { dot: 'bg-red-400', text: 'text-red-700', label: 'Cancelled' },
  };
  const c = map[status] || { dot: 'bg-slate-400', text: 'text-slate-600', label: status };
  const isOverdueBalance = (status || '').toUpperCase() === 'OVERDUE';
  return (
    <span className="inline-flex items-center gap-1.5 flex-wrap">
      <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${c.text}`}>
        <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${c.dot}`} />
        {c.label}
      </span>
      {isOverdueBalance && (
        <span className="inline-flex items-center rounded bg-red-50 px-1.5 py-0.5 text-[10px] font-semibold text-red-700 ring-1 ring-inset ring-red-200">
          Overdue balance
        </span>
      )}
    </span>
  );
};

const getServiceIcon = (serviceType) => {
  const icons = { '{NURSE}': Stethoscope, '{NANNY}': Baby, HOME_NURSING: Heart };
  return icons[serviceType] || Activity;
};

// Icon-only row action — minimal equivalent of a bordered "Download" button.
const iconBtnCls = 'inline-flex items-center justify-center w-7 h-7 rounded-md text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';

// ─── Shared zip helper ───────────────────────────────────────────────────────

const triggerZip = async (files, zipName) => {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  files.forEach(({ blob, filename }) => zip.file(filename, blob));
  const content = await zip.generateAsync({ type: 'blob' });
  const url = URL.createObjectURL(content);
  const a = document.createElement('a');
  a.href = url;
  a.download = zipName;
  document.body.appendChild(a);
  a.click();
  URL.revokeObjectURL(url);
  document.body.removeChild(a);
};

// ─── Bookings bulk action modal ───────────────────────────────────────────────

const BOOKING_BULK_CFG = {
  save: {
    title: (n) => `Generate ${n} Statement${n > 1 ? 's' : ''}`,
    doneTitle: 'Generation Complete',
    doneSummary: (ok, total) => `${ok} saved to history · ${total - ok} failed`,
    btnLabel: (n) => `Generate ${n} Statement${n > 1 ? 's' : ''}`,
    runningLabel: (done, total) => `${done} / ${total} done…`,
    statusLabel: { loading: 'Generating…', success: 'Saved', error: 'Failed', pending: 'Queued' },
    accentBtn: 'bg-blue-600 hover:bg-blue-500',
    bar: 'bg-blue-500',
  },
  download: {
    title: (n) => `Download ${n} Statement${n > 1 ? 's' : ''} as ZIP`,
    doneTitle: 'ZIP Download Ready',
    doneSummary: (ok, total) => `${ok} fetched · ${total - ok} failed`,
    btnLabel: (n) => `Download ZIP (${n} PDF${n > 1 ? 's' : ''})`,
    runningLabel: (done, total) => `${done} / ${total} done…`,
    statusLabel: { loading: 'Fetching…', success: 'Ready', error: 'Failed', pending: 'Queued' },
    accentBtn: 'bg-violet-600 hover:bg-violet-500',
    bar: 'bg-violet-500',
  },
  whatsapp: {
    title: (n) => `Send ${n} Statement${n > 1 ? 's' : ''} via WhatsApp`,
    doneTitle: 'WhatsApp Send Complete',
    doneSummary: (ok, total) => `${ok} sent · ${total - ok} failed`,
    btnLabel: (n) => `Send ${n} via WhatsApp`,
    runningLabel: (done, total) => `${done} / ${total} done…`,
    statusLabel: { loading: 'Sending…', success: 'Sent', error: 'Failed', pending: 'Queued' },
    accentBtn: 'bg-green-600 hover:bg-green-500',
    bar: 'bg-green-500',
  },
};

const BulkBookingModal = ({ bookings, params, periodLabel, adminToken, mode, source, onClose, onSuccess }) => {
  const cfg = BOOKING_BULK_CFG[mode];
  const [results, setResults] = useState(() =>
    bookings.map((b) => ({ booking: b, status: 'pending' }))
  );
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(false);
  const blobsRef = useRef([]);

  const run = async () => {
    setRunning(true);
    blobsRef.current = [];

    for (let i = 0; i < bookings.length; i++) {
      setResults((prev) => prev.map((r, idx) => (idx === i ? { ...r, status: 'loading' } : r)));
      try {
        const orig = apiClient.token;
        apiClient.setToken(adminToken);

        // Booking-mode statements remember which booking row they came from (its per-row history).
        const bookingRef = (source || 'BOOKING') === 'BOOKING' ? { booking_id: bookings[i].booking_id } : {};
        if (mode === 'whatsapp') {
          await apiClient.sendClientStatementToWhatsApp(bookings[i].client_profile_id, { ...params, ...bookingRef, statement_source: source || 'BOOKING' });
        } else {
          const blob = await apiClient.downloadClientStatement(bookings[i].client_profile_id, { ...params, ...bookingRef, statement_source: source || 'BOOKING', action_intent: mode === 'save' ? 'generate' : 'download' });
          if (mode === 'download') {
            const safe = bookings[i].client_name.replace(/[^a-zA-Z0-9_-]/g, '_');
            blobsRef.current.push({ blob, filename: `Statement_${safe}.pdf` });
          }
        }

        apiClient.setToken(orig);
        setResults((prev) => prev.map((r, idx) => (idx === i ? { ...r, status: 'success' } : r)));
      } catch (err) {
        setResults((prev) => prev.map((r, idx) => (idx === i ? { ...r, status: 'error', error: err.message } : r)));
      }
    }

    if (mode === 'download' && blobsRef.current.length > 0) {
      const label = (periodLabel || 'Bulk').replace(/[^a-zA-Z0-9_-]/g, '_');
      await triggerZip(blobsRef.current, `Statements_${label}_${new Date().toISOString().slice(0, 10)}.zip`);
    }

    setRunning(false);
    setDone(true);
  };

  const successCount = results.filter((r) => r.status === 'success').length;
  const doneCount = results.filter((r) => ['success', 'error'].includes(r.status)).length;

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-lg max-h-[85vh] flex flex-col overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex items-start justify-between shrink-0">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              {done ? cfg.doneTitle : cfg.title(bookings.length)}
            </h2>
            <p className="text-sm text-slate-500 mt-0.5">
              {done ? cfg.doneSummary(successCount, bookings.length) : `Period: ${periodLabel}`}
            </p>
          </div>
          <button onClick={onClose} className="p-2 rounded-lg hover:bg-slate-100 text-slate-400 shrink-0">
            <X className="w-5 h-5" />
          </button>
        </div>

        {running && (
          <div className="h-1 bg-slate-100">
            <div className={`h-1 ${cfg.bar} transition-all duration-300`}
              style={{ width: `${(doneCount / bookings.length) * 100}%` }} />
          </div>
        )}

        <div className="flex-1 overflow-y-auto p-4 space-y-2">
          {results.map((r) => (
            <div key={r.booking.booking_id}
              className={`flex items-center gap-3 p-3 rounded-lg border transition-colors ${
                r.status === 'success' ? 'bg-emerald-50 border-emerald-100' :
                r.status === 'error' ? 'bg-rose-50 border-rose-100' :
                r.status === 'loading' ? 'bg-blue-50 border-blue-200' :
                'bg-slate-50 border-slate-200'}`}
            >
              <div className="shrink-0 w-5 flex justify-center">
                {r.status === 'success' && <CheckCircle className="w-4 h-4 text-emerald-600" />}
                {r.status === 'error' && <XCircle className="w-4 h-4 text-red-500" />}
                {r.status === 'loading' && <Loader2 className="w-4 h-4 text-blue-500 animate-spin" />}
                {r.status === 'pending' && <div className="w-4 h-4 rounded-full border-2 border-slate-300" />}
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold text-slate-800 truncate"><ClientLink id={r.booking.client_profile_id}>{r.booking.client_name}</ClientLink></p>
                <p className="text-xs text-slate-500 truncate">
                  <PatientLink id={r.booking.patient_id}>{r.booking.patient_name}</PatientLink>{r.booking.booking_code ? ` · ${r.booking.booking_code}` : ''}
                </p>
              </div>
              <span className={`text-xs font-medium shrink-0 ${
                r.status === 'success' ? 'text-emerald-700' :
                r.status === 'error' ? 'text-rose-600' :
                r.status === 'loading' ? 'text-blue-600' : 'text-slate-400'}`}>
                {cfg.statusLabel[r.status]}
              </span>
            </div>
          ))}
        </div>

        <div className="px-5 py-4 border-t border-slate-200 bg-slate-50 flex items-center justify-between shrink-0 gap-3">
          {done ? (
            <>
              <span className="text-sm text-slate-500">{cfg.doneSummary(successCount, bookings.length)}</span>
              <button onClick={() => { onSuccess(); onClose(); }}
                className={`${cfg.accentBtn} text-white rounded-lg px-4 py-2 text-sm font-medium transition-colors`}>
                Done
              </button>
            </>
          ) : (
            <>
              <button onClick={onClose} disabled={running}
                className="px-4 py-2 rounded-lg border border-slate-200 text-sm font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 transition-colors">
                Cancel
              </button>
              <button onClick={run} disabled={running}
                className={`${cfg.accentBtn} text-white rounded-lg px-4 py-2 text-sm font-medium transition-colors disabled:opacity-60 flex items-center gap-2`}>
                {running && <Loader2 className="w-4 h-4 animate-spin" />}
                {running ? cfg.runningLabel(doneCount, bookings.length) : cfg.btnLabel(bookings.length)}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

// ─── History bulk action modal ────────────────────────────────────────────────

const HISTORY_BULK_CFG = {
  download: {
    title: (n) => `Download ${n} Statement${n > 1 ? 's' : ''} as ZIP`,
    doneTitle: 'ZIP Download Ready',
    doneSummary: (ok, total) => `${ok} downloaded · ${total - ok} failed`,
    btnLabel: (n) => `Download ZIP (${n} PDF${n > 1 ? 's' : ''})`,
    runningLabel: (done, total) => `${done} / ${total} done…`,
    statusLabel: { loading: 'Fetching…', success: 'Ready', error: 'Failed', pending: 'Queued' },
    accentBtn: 'bg-violet-600 hover:bg-violet-500',
    bar: 'bg-violet-500',
  },
  whatsapp: {
    title: (n) => `Resend ${n} Statement${n > 1 ? 's' : ''} via WhatsApp`,
    doneTitle: 'WhatsApp Resend Complete',
    doneSummary: (ok, total) => `${ok} sent · ${total - ok} failed`,
    btnLabel: (n) => `Resend ${n} via WhatsApp`,
    runningLabel: (done, total) => `${done} / ${total} done…`,
    statusLabel: { loading: 'Sending…', success: 'Sent', error: 'Failed', pending: 'Queued' },
    accentBtn: 'bg-green-600 hover:bg-green-500',
    bar: 'bg-green-500',
  },
};

const BulkHistoryModal = ({ statements, adminToken, mode, onClose, onSuccess }) => {
  const cfg = HISTORY_BULK_CFG[mode];
  const [results, setResults] = useState(() =>
    statements.map((s) => ({ statement: s, status: 'pending' }))
  );
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(false);
  const blobsRef = useRef([]);

  const run = async () => {
    setRunning(true);
    blobsRef.current = [];

    for (let i = 0; i < statements.length; i++) {
      const s = statements[i];
      setResults((prev) => prev.map((r, idx) => (idx === i ? { ...r, status: 'loading' } : r)));
      try {
        if (mode === 'whatsapp') {
          const orig = apiClient.token;
          apiClient.setToken(adminToken);
          await apiClient.resendStatementWhatsApp(s.statement_id);
          apiClient.setToken(orig);
        } else {
          // Always regenerated from the live ledger, so the file is in the current statement format.
          const orig = apiClient.token;
          apiClient.setToken(adminToken);
          const blob = await apiClient.downloadSavedStatement(s.statement_id);
          apiClient.setToken(orig);
          const safe = (s.client_name || 'Client').replace(/[^a-zA-Z0-9_-]/g, '_');
          blobsRef.current.push({ blob, filename: `${s.statement_code || 'Statement'}_${safe}.pdf` });
        }
        setResults((prev) => prev.map((r, idx) => (idx === i ? { ...r, status: 'success' } : r)));
      } catch (err) {
        setResults((prev) => prev.map((r, idx) => (idx === i ? { ...r, status: 'error', error: err.message } : r)));
      }
    }

    if (mode === 'download' && blobsRef.current.length > 0) {
      await triggerZip(blobsRef.current, `Statements_History_${new Date().toISOString().slice(0, 10)}.zip`);
    }

    setRunning(false);
    setDone(true);
  };

  const successCount = results.filter((r) => r.status === 'success').length;
  const doneCount = results.filter((r) => ['success', 'error'].includes(r.status)).length;

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-lg max-h-[85vh] flex flex-col overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex items-start justify-between shrink-0">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              {done ? cfg.doneTitle : cfg.title(statements.length)}
            </h2>
            <p className="text-sm text-slate-500 mt-0.5">
              {done ? cfg.doneSummary(successCount, statements.length) : `${statements.length} statement${statements.length > 1 ? 's' : ''} selected from history`}
            </p>
          </div>
          <button onClick={onClose} className="p-2 rounded-lg hover:bg-slate-100 text-slate-400 shrink-0">
            <X className="w-5 h-5" />
          </button>
        </div>

        {running && (
          <div className="h-1 bg-slate-100">
            <div className={`h-1 ${cfg.bar} transition-all duration-300`}
              style={{ width: `${(doneCount / statements.length) * 100}%` }} />
          </div>
        )}

        <div className="flex-1 overflow-y-auto p-4 space-y-2">
          {results.map((r) => (
            <div key={r.statement.statement_id}
              className={`flex items-center gap-3 p-3 rounded-lg border transition-colors ${
                r.status === 'success' ? 'bg-emerald-50 border-emerald-100' :
                r.status === 'error' ? 'bg-rose-50 border-rose-100' :
                r.status === 'loading' ? 'bg-blue-50 border-blue-200' :
                'bg-slate-50 border-slate-200'}`}
            >
              <div className="shrink-0 w-5 flex justify-center">
                {r.status === 'success' && <CheckCircle className="w-4 h-4 text-emerald-600" />}
                {r.status === 'error' && <XCircle className="w-4 h-4 text-red-500" />}
                {r.status === 'loading' && <Loader2 className="w-4 h-4 text-blue-500 animate-spin" />}
                {r.status === 'pending' && <div className="w-4 h-4 rounded-full border-2 border-slate-300" />}
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold text-slate-800 truncate"><ClientLink id={r.statement.client_id}>{r.statement.client_name || '—'}</ClientLink></p>
                <p className="text-xs text-slate-500 truncate">
                  {r.statement.statement_code}
                  {r.statement.period_start ? ` · ${fmtDate(r.statement.period_start)} – ${fmtDate(r.statement.period_end)}` : ''}
                </p>
                {r.status === 'error' && r.error && (
                  <p className="text-xs text-rose-500 mt-0.5 truncate">{r.error}</p>
                )}
              </div>
              <span className={`text-xs font-medium shrink-0 ${
                r.status === 'success' ? 'text-emerald-700' :
                r.status === 'error' ? 'text-rose-600' :
                r.status === 'loading' ? 'text-blue-600' : 'text-slate-400'}`}>
                {cfg.statusLabel[r.status]}
              </span>
            </div>
          ))}
        </div>

        <div className="px-5 py-4 border-t border-slate-200 bg-slate-50 flex items-center justify-between shrink-0 gap-3">
          {done ? (
            <>
              <span className="text-sm text-slate-500">{cfg.doneSummary(successCount, statements.length)}</span>
              <button onClick={() => { onSuccess(); onClose(); }}
                className={`${cfg.accentBtn} text-white rounded-lg px-4 py-2 text-sm font-medium transition-colors`}>
                Done
              </button>
            </>
          ) : (
            <>
              <button onClick={onClose} disabled={running}
                className="px-4 py-2 rounded-lg border border-slate-200 text-sm font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 transition-colors">
                Cancel
              </button>
              <button onClick={run} disabled={running}
                className={`${cfg.accentBtn} text-white rounded-lg px-4 py-2 text-sm font-medium transition-colors disabled:opacity-60 flex items-center gap-2`}>
                {running && <Loader2 className="w-4 h-4 animate-spin" />}
                {running ? cfg.runningLabel(doneCount, statements.length) : cfg.btnLabel(statements.length)}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

// ─── Main component ───────────────────────────────────────────────────────────

const Statements = () => {
  const { adminToken } = useAdminAuth();

  // Booking mode list: one server page at a time (GET /statement/overview)
  const [bookings, setBookings] = useState([]);
  const [bookingsMeta, setBookingsMeta] = useState({ counts: {}, pagination: null });
  const [bookingPage, setBookingPage] = useState(1);
  const [bookingsLoading, setBookingsLoading] = useState(true);
  const [error, setError] = useState('');

  // Sort shared by both modes
  const [sortOrder, setSortOrder] = useState('overdue_desc');

  // Statement preview dialog: { clientId, title, subtitle, bookingId?, source, overdue }
  const [previewTarget, setPreviewTarget] = useState(null);

  // Bumped after anything that adds to the statement history, so open per-row histories reload.
  const [historyTick, setHistoryTick] = useState(0);

  // Date range
  const [globalStartDate, setGlobalStartDate] = useState('');
  const [globalEndDate, setGlobalEndDate] = useState('');
  const [selectedMonth, setSelectedMonth] = useState('');
  const [isAllTime, setIsAllTime] = useState(false);
  const [isFromBookingStart, setIsFromBookingStart] = useState(false);
  const [fromBookingStartEndMonth, setFromBookingStartEndMonth] = useState('');

  // Expand/collapse per booking_id
  const [expandedBookings, setExpandedBookings] = useState(new Set());

  // Per-booking action loading: `${booking_id}-download` or `-whatsapp`
  const [actionLoading, setActionLoading] = useState({});

  // History (global list at the bottom): collapsed by default, server-paginated
  const [savedStatements, setSavedStatements] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyPage, setHistoryPage] = useState(1);
  const [historyPagination, setHistoryPagination] = useState(null);

  // Search
  const [bookingSearch, setBookingSearch] = useState('');
  const [historySearch, setHistorySearch] = useUrlSearchState();
  const [historySourceFilter, setHistorySourceFilter] = useState('');
  const debouncedBookingSearch = useDebounced(bookingSearch);
  const debouncedHistorySearch = useDebounced(historySearch);

  // Status filter
  const [bookingStatusFilter, setBookingStatusFilter] = useState('');

  // Bookings bulk selection + modal. Map id → row, so a selection survives changing pages.
  const [selected, setSelected] = useState(new Map());
  const [bulkAction, setBulkAction] = useState(null); // 'save' | 'download' | 'whatsapp'

  // History bulk selection + modal (Map id → statement)
  const [selectedHistory, setSelectedHistory] = useState(new Map());
  const [historyBulkAction, setHistoryBulkAction] = useState(null); // 'download' | 'whatsapp'

  // View mode toggle
  const [viewMode, setViewMode] = useState('booking'); // 'booking' | 'client'

  // Client mode data: one server page at a time
  const [clients, setClients] = useState([]);
  const [clientsMeta, setClientsMeta] = useState({ counts: {}, pagination: null });
  const [clientPage, setClientPage] = useState(1);
  const [clientsLoading, setClientsLoading] = useState(false);

  // Client mode search/filter
  const [clientSearch, setClientSearch] = useState('');
  const [clientStatusFilter, setClientStatusFilter] = useState('');
  const debouncedClientSearch = useDebounced(clientSearch);

  // Client mode bulk selection + modal (Map id → row)
  const [selectedClients, setSelectedClients] = useState(new Map());
  const [clientBulkAction, setClientBulkAction] = useState(null);

  const hasActivePeriod =
    isAllTime ||
    (!!globalStartDate && !!globalEndDate) ||
    (isFromBookingStart && !!fromBookingStartEndMonth);

  // Last 24 months, most recent first
  const monthOptions = useMemo(() => {
    const opts = [];
    const now = new Date();
    for (let i = 0; i < 24; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      opts.push({
        value: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`,
        label: d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }),
      });
    }
    return opts;
  }, []);

  // Lists are filtered, sorted and paginated on the server; what is loaded is the current page.
  const filteredBookings = bookings;
  const filteredHistory = savedStatements;
  const filteredClients = clients;

  // Selection helpers: a Map id → row, so ticks on page 1 are kept while browsing page 2.
  const toggleIn = (setter, id, row) => setter((prev) => {
    const next = new Map(prev);
    next.has(id) ? next.delete(id) : next.set(id, row);
    return next;
  });
  const setPageIn = (setter, rows, idOf, on) => setter((prev) => {
    const next = new Map(prev);
    rows.forEach((r) => (on ? next.set(idOf(r), r) : next.delete(idOf(r))));
    return next;
  });

  const selectedClientItems = useMemo(
    () => [...selectedClients.values()].map((c) => ({
      client_profile_id: c.client_profile_id,
      client_name: withHonorific(c.honorific, c.full_name),
      patient_name: formatMobileNumber(c.mobile_number) || '',
      booking_code: null,
      booking_id: c.client_profile_id,
    })),
    [selectedClients]
  );

  const allClientsChecked =
    filteredClients.length > 0 && filteredClients.every((c) => selectedClients.has(c.client_profile_id));
  const toggleClientSelect = (client) => toggleIn(setSelectedClients, client.client_profile_id, client);
  const toggleAllClients = () => setPageIn(setSelectedClients, filteredClients, (c) => c.client_profile_id, !allClientsChecked);

  // Bookings selection helpers
  const selectedBookings = useMemo(() => [...selected.values()], [selected]);
  const allChecked =
    filteredBookings.length > 0 && filteredBookings.every((b) => selected.has(b.booking_id));
  const toggleSelect = (booking) => toggleIn(setSelected, booking.booking_id, booking);
  const toggleAll = () => setPageIn(setSelected, filteredBookings, (b) => b.booking_id, !allChecked);

  // History selection helpers
  const selectedHistoryItems = useMemo(() => [...selectedHistory.values()], [selectedHistory]);
  const allHistoryChecked =
    filteredHistory.length > 0 && filteredHistory.every((s) => selectedHistory.has(s.statement_id));
  const toggleSelectHistory = (s) => toggleIn(setSelectedHistory, s.statement_id, s);
  const toggleAllHistory = () => setPageIn(setSelectedHistory, filteredHistory, (s) => s.statement_id, !allHistoryChecked);

  const periodLabel = isAllTime
    ? 'All Time'
    : isFromBookingStart && fromBookingStartEndMonth
    ? `Booking Start – ${monthOptions.find((m) => m.value === fromBookingStartEndMonth)?.label || fromBookingStartEndMonth}`
    : globalStartDate && globalEndDate
    ? `${fmtDate(globalStartDate)} – ${fmtDate(globalEndDate)}`
    : null;

  // Changing the period: clear cache + collapse all so user re-expands for fresh data
  const applyRange = (start, end, month, allTime, fromStart = false, fromStartEndMonth = '') => {
    setGlobalStartDate(start);
    setGlobalEndDate(end);
    setSelectedMonth(month);
    setIsAllTime(allTime);
    setIsFromBookingStart(fromStart);
    setFromBookingStartEndMonth(fromStartEndMonth);
    setSelected(new Map());
    setSelectedClients(new Map());
    setExpandedBookings(new Set());
  };

  // `selectedMonth` holds the chosen period chip key ('month', 'prev', …, 'custom').
  const handlePreset = (key) => {
    if (selectedMonth === key && !isAllTime && !isFromBookingStart) { applyRange('', '', '', false); return; }
    if (key === 'custom') { applyRange(globalStartDate, globalEndDate, 'custom', false); return; }
    const [start, end] = PERIOD_PRESETS.find((p) => p.key === key).range(new Date());
    applyRange(start, end, key, false);
  };
  const handleCustomRange = ({ startDate, endDate }) => applyRange(startDate || '', endDate || '', 'custom', false);

  const handleAllTime = () => applyRange('', '', '', true);
  const handleClear = () => applyRange('', '', '', false);

  const handleFromBookingStartMonth = (monthStr) => {
    if (!monthStr) { applyRange('', '', '', false); return; }
    const [year, month] = monthStr.split('-').map(Number);
    const end = new Date(year, month, 0).toISOString().split('T')[0];
    applyRange('', end, '', false, true, monthStr);
  };

  // Expand / collapse a row (shows its statement history).
  const toggleBooking = (rowId) => {
    setExpandedBookings((prev) => {
      const next = new Set(prev);
      if (next.has(rowId)) next.delete(rowId);
      else next.add(rowId);
      return next;
    });
  };

  // Only the newest request of each list may write its result (typing fast fires several).
  const reqSeq = useRef({ booking: 0, client: 0, history: 0 });
  const withAdminToken = useCallback(async (fn) => {
    const orig = apiClient.token;
    apiClient.setToken(adminToken);
    try { return await fn(); } finally { apiClient.setToken(orig); }
  }, [adminToken]);

  const fetchBookings = useCallback(async () => {
    const seq = ++reqSeq.current.booking;
    setBookingsLoading(true);
    try {
      const res = await withAdminToken(() => apiClient.getStatementOverview({
        mode: 'booking', page: bookingPage, limit: LIST_PAGE_SIZE, sort: sortOrder,
        search: debouncedBookingSearch.trim(), status: bookingStatusFilter,
      }));
      if (seq !== reqSeq.current.booking) return;
      setBookings(res.data || []);
      setBookingsMeta({ counts: res.counts || {}, pagination: res.pagination || null });
      setError('');
    } catch (err) {
      if (seq === reqSeq.current.booking) setError(err.message || 'Failed to load bookings');
    } finally {
      if (seq === reqSeq.current.booking) setBookingsLoading(false);
    }
  }, [withAdminToken, bookingPage, sortOrder, debouncedBookingSearch, bookingStatusFilter]);

  const fetchClients = useCallback(async () => {
    const seq = ++reqSeq.current.client;
    setClientsLoading(true);
    try {
      const res = await withAdminToken(() => apiClient.getStatementOverview({
        mode: 'client', page: clientPage, limit: LIST_PAGE_SIZE, sort: sortOrder,
        search: debouncedClientSearch.trim(), status: clientStatusFilter,
      }));
      if (seq !== reqSeq.current.client) return;
      setClients(res.data || []);
      setClientsMeta({ counts: res.counts || {}, pagination: res.pagination || null });
      setError('');
    } catch (err) {
      if (seq === reqSeq.current.client) setError(err.message || 'Failed to load clients');
    } finally {
      if (seq === reqSeq.current.client) setClientsLoading(false);
    }
  }, [withAdminToken, clientPage, sortOrder, debouncedClientSearch, clientStatusFilter]);

  const fetchSavedStatements = useCallback(async () => {
    const seq = ++reqSeq.current.history;
    setHistoryLoading(true);
    try {
      const res = await withAdminToken(() => apiClient.getSavedStatements({
        page: historyPage, limit: HISTORY_PAGE_SIZE, source: historySourceFilter, search: debouncedHistorySearch.trim(),
      }));
      if (seq !== reqSeq.current.history) return;
      setSavedStatements(res.data || []);
      setHistoryPagination(res.pagination || null);
    } catch (err) {
      console.error('Error fetching statement history:', err);
    } finally {
      if (seq === reqSeq.current.history) setHistoryLoading(false);
    }
  }, [withAdminToken, historyPage, historySourceFilter, debouncedHistorySearch]);

  // Filters / sort / search changed → back to page 1.
  useEffect(() => { setBookingPage(1); }, [sortOrder, debouncedBookingSearch, bookingStatusFilter]);
  useEffect(() => { setClientPage(1); }, [sortOrder, debouncedClientSearch, clientStatusFilter]);
  useEffect(() => { setHistoryPage(1); }, [historySourceFilter, debouncedHistorySearch]);

  // Each list loads when it is shown and whenever its page / filters change.
  useEffect(() => { if (adminToken && viewMode === 'booking') fetchBookings(); }, [adminToken, viewMode, fetchBookings]);
  useEffect(() => { if (adminToken && viewMode === 'client') fetchClients(); }, [adminToken, viewMode, fetchClients]);
  useEffect(() => { if (adminToken && historyOpen) fetchSavedStatements(); }, [adminToken, historyOpen, fetchSavedStatements]);

  // Something was added to / removed from the statement history: refresh "Last downloaded",
  // the open per-row histories and (if open) the full history list.
  const afterHistoryChange = () => {
    setHistoryTick((t) => t + 1);
    if (viewMode === 'booking') fetchBookings(); else fetchClients();
    if (historyOpen) fetchSavedStatements();
  };

  // The current period as request params (memoised so the preview dialog does not reload on every render).
  const periodParams = useMemo(
    () => (isAllTime ? {} : isFromBookingStart ? { end_date: globalEndDate } : { start_date: globalStartDate, end_date: globalEndDate }),
    [isAllTime, isFromBookingStart, globalStartDate, globalEndDate]
  );

  const openPreview = (target) => setPreviewTarget(target);

  const handleDownload = async (booking) => {
    if (!hasActivePeriod) { alert('Please select a date range above first.'); return; }
    const key = `${booking.booking_id}-download`;
    setActionLoading((prev) => ({ ...prev, [key]: true }));
    try {
      const orig = apiClient.token;
      apiClient.setToken(adminToken);
      const params = isAllTime ? {} : isFromBookingStart ? { end_date: globalEndDate } : { start_date: globalStartDate, end_date: globalEndDate };
      const response = await apiClient.downloadClientStatement(booking.client_profile_id, { ...params, booking_id: booking.booking_id, statement_source: 'BOOKING', action_intent: 'download' });
      apiClient.setToken(orig);
      const blob = new Blob([response], { type: 'application/pdf' });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Statement_${booking.client_name.replace(/\s+/g, '_')}_${isAllTime ? 'AllTime' : `${globalStartDate}_to_${globalEndDate}`}.pdf`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
      afterHistoryChange();
    } catch (err) {
      alert('Failed to download statement. Please try again.');
    } finally {
      setActionLoading((prev) => ({ ...prev, [key]: false }));
    }
  };

  const handleClientDownload = async (client) => {
    if (!hasActivePeriod) { alert('Please select a date range above first.'); return; }
    const key = `${client.client_profile_id}-download`;
    setActionLoading((prev) => ({ ...prev, [key]: true }));
    try {
      const orig = apiClient.token;
      apiClient.setToken(adminToken);
      const params = isAllTime ? {} : isFromBookingStart ? { end_date: globalEndDate } : { start_date: globalStartDate, end_date: globalEndDate };
      const response = await apiClient.downloadClientStatement(client.client_profile_id, { ...params, statement_source: 'CLIENT', action_intent: 'download' });
      apiClient.setToken(orig);
      const blob = new Blob([response], { type: 'application/pdf' });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Statement_${(client.full_name || 'Client').replace(/\s+/g, '_')}_${isAllTime ? 'AllTime' : `${globalStartDate}_to_${globalEndDate}`}.pdf`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
      afterHistoryChange();
    } catch (err) {
      alert('Failed to download statement. Please try again.');
    } finally {
      setActionLoading((prev) => ({ ...prev, [key]: false }));
    }
  };

  const handleHistoryDownload = async (s) => {
    const key = `history-${s.statement_id}`;
    setActionLoading((prev) => ({ ...prev, [key]: true }));
    try {
      const orig = apiClient.token;
      apiClient.setToken(adminToken);
      const response = await apiClient.downloadSavedStatement(s.statement_id);
      apiClient.setToken(orig);
      const blob = new Blob([response], { type: 'application/pdf' });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Statement_${(s.client_name || 'Client').replace(/\s+/g, '_')}_${s.statement_code}.pdf`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
    } catch (err) {
      alert('Failed to download statement. Please try again.');
    } finally {
      setActionLoading((prev) => ({ ...prev, [key]: false }));
    }
  };

  const handleHistoryDelete = async (s) => {
    if (!window.confirm(`Delete statement ${s.statement_code} for ${s.client_name}? This cannot be undone.`)) return;
    const key = `history-del-${s.statement_id}`;
    setActionLoading((prev) => ({ ...prev, [key]: true }));
    try {
      const orig = apiClient.token;
      apiClient.setToken(adminToken);
      await apiClient.deleteStatement(s.statement_id);
      apiClient.setToken(orig);
      afterHistoryChange();
    } catch (err) {
      alert('Failed to delete statement. Please try again.');
    } finally {
      setActionLoading((prev) => ({ ...prev, [key]: false }));
    }
  };

  const handleHistoryWhatsApp = async (s) => {
    const key = `history-wa-${s.statement_id}`;
    setActionLoading((prev) => ({ ...prev, [key]: true }));
    try {
      const orig = apiClient.token;
      apiClient.setToken(adminToken);
      await apiClient.resendStatementWhatsApp(s.statement_id);
      apiClient.setToken(orig);
      alert(`Statement sent to ${s.client_name} via WhatsApp.`);
      afterHistoryChange();
    } catch (err) {
      alert('Failed to send via WhatsApp. Please try again.');
    } finally {
      setActionLoading((prev) => ({ ...prev, [key]: false }));
    }
  };

  const bookingCounts = bookingsMeta.counts || {};
  const clientCounts = clientsMeta.counts || {};
  const listTotal = viewMode === 'booking' ? bookingsMeta.pagination?.total : clientsMeta.pagination?.total;

  // Sort control, shown on both lists' toolbars.
  const sortSelect = (
    <label className="inline-flex items-center gap-1.5 text-xs text-slate-500">
      <span className="sr-only sm:not-sr-only">Sort</span>
      <select
        value={sortOrder}
        onChange={(e) => setSortOrder(e.target.value)}
        className="py-1.5 pl-2 pr-7 text-xs border border-slate-200 rounded-lg bg-white focus:border-blue-400 focus:ring-2 focus:ring-blue-100 outline-none"
      >
        {SORT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  );

  return (
    <AdminLayout title="Client Statements" subtitle={listTotal != null ? `${listTotal.toLocaleString()} ${viewMode === 'booking' ? 'bookings' : 'clients'}` : 'Loading…'} >

      {error && (
        <div className="mb-5 bg-red-50 border border-red-200 rounded-xl px-5 py-4 flex items-center gap-3">
          <XCircle className="w-5 h-5 text-red-600 shrink-0" />
          <p className="text-sm text-red-700 flex-1">Unable to load {viewMode === 'booking' ? 'bookings' : 'clients'}: {error}</p>
          <button
            onClick={viewMode === 'booking' ? fetchBookings : fetchClients}
            className="px-3 py-1.5 bg-red-600 text-white rounded-lg hover:bg-red-700 text-xs font-medium"
          >
            Try Again
          </button>
        </div>
      )}

      {/* Mode toggle */}
      <div className="flex items-center gap-2 mb-5">
        <div className="inline-flex items-center gap-0.5 bg-slate-100 rounded-lg p-1">
          <button
            onClick={() => { setViewMode('booking'); setSelectedClients(new Map()); }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-all ${
              viewMode === 'booking'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-500 hover:text-slate-700'
            }`}
          >
            <FileText className="w-3.5 h-3.5" />
            Booking Mode
          </button>
          <button
            onClick={() => { setViewMode('client'); setSelected(new Map()); }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-all ${
              viewMode === 'client'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-500 hover:text-slate-700'
            }`}
          >
            <Users className="w-3.5 h-3.5" />
            Client Mode
          </button>
        </div>
        <span className="text-xs text-slate-400">
          {viewMode === 'booking'
            ? 'Statements grouped by booking'
            : 'Statements grouped by client'}
        </span>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        {(viewMode === 'booking' ? [
            { label: 'Total Bookings', value: (bookingCounts.ALL ?? 0).toLocaleString(), tint: 'bg-blue-50 text-blue-600', Icon: FileText },
            { label: 'Active', value: (bookingCounts.ACTIVE ?? 0).toLocaleString(), tint: 'bg-emerald-50 text-emerald-600', Icon: CheckCircle },
            { label: 'Bookings Overdue', value: (bookingCounts.with_overdue ?? 0).toLocaleString(), tint: 'bg-red-50 text-red-600', Icon: AlertTriangle },
            { label: 'Total Overdue', value: `LKR ${fmt(bookingCounts.total_overdue)}`, tint: 'bg-rose-50 text-rose-600', Icon: Activity },
          ] : [
            { label: 'Total Clients', value: (clientCounts.ALL ?? 0).toLocaleString(), tint: 'bg-blue-50 text-blue-600', Icon: FileText },
            { label: 'Clients Overdue', value: (clientCounts.with_overdue ?? 0).toLocaleString(), tint: 'bg-red-50 text-red-600', Icon: AlertTriangle },
            { label: 'Total Overdue', value: `LKR ${fmt(clientCounts.total_overdue)}`, tint: 'bg-rose-50 text-rose-600', Icon: Activity },
            { label: 'Statements in History', value: (clientCounts.statements_in_history ?? 0).toLocaleString(), tint: 'bg-amber-50 text-amber-600', Icon: Clock },
          ]
        ).map(({ label, value, tint, Icon }) => (
          <div key={label} className="bg-white rounded-xl border border-slate-200 p-4 flex items-center gap-3.5">
            <div className={`w-10 h-10 rounded-lg flex items-center justify-center flex-shrink-0 ${tint}`}>
              <Icon className="w-5 h-5" />
            </div>
            <div>
              <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider">{label}</p>
              <p className="mt-0.5 text-lg font-bold text-slate-900 tabular-nums">{value}</p>
            </div>
          </div>
        ))}
      </div>

      {/* Global date range controls */}
      <div className="bg-white rounded-xl border border-slate-200 p-5 mb-6">
        <div className="flex items-center gap-2 mb-4">
          <Calendar className="w-4 h-4 text-blue-600" />
          <h3 className="text-sm font-semibold text-slate-800">Statement Period</h3>
          <span className="text-xs text-slate-400">— used by View, PDF and the bulk actions</span>
        </div>

        <div className="flex flex-wrap items-end gap-3">
          {/* Period quick-picks + custom calendar range */}
          <div className="flex flex-col gap-1">
            <span id="stmt-period-label" className="text-xs font-medium text-slate-600">Period</span>
            <div role="group" aria-labelledby="stmt-period-label" className="flex flex-wrap gap-2">
              {PERIOD_PRESETS.map((p) => {
                const on = selectedMonth === p.key && !isAllTime && !isFromBookingStart;
                return (
                  <button
                    key={p.key}
                    type="button"
                    aria-pressed={on}
                    onClick={() => handlePreset(p.key)}
                    className={`rounded-full border px-3 py-1.5 text-[13px] font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${on ? 'border-blue-300 bg-blue-50 text-blue-700' : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-100'}`}
                  >
                    {p.label}
                  </button>
                );
              })}
            </div>
          </div>

          {selectedMonth === 'custom' && !isAllTime && !isFromBookingStart && (
            <div className="min-w-[260px]">
              <DateRangePicker
                startDate={globalStartDate}
                endDate={globalEndDate}
                onChange={handleCustomRange}
                theme="blue"
                allowPast
                endRequired
                quickEnds={false}
                compact
              />
            </div>
          )}

          <span className="text-slate-300 text-xs self-end pb-2">or</span>

          {/* All Time */}
          <button
            onClick={isAllTime ? handleClear : handleAllTime}
            className={`self-end px-4 py-2 rounded-lg text-sm font-medium border transition-colors flex items-center gap-1.5 ${
              isAllTime
                ? 'bg-blue-600 text-white border-blue-600 hover:bg-blue-500'
                : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'
            }`}
          >
            <InfinityIcon className="w-3.5 h-3.5" />
            {isAllTime ? 'All Time (active)' : 'All Time'}
          </button>

          <span className="text-slate-300 text-xs self-end pb-2">or</span>

          {/* From Booking Start to end of month */}
          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium text-slate-600">Booking Start → End of Month</label>
            <select
              value={fromBookingStartEndMonth}
              onChange={(e) => handleFromBookingStartMonth(e.target.value)}
              disabled={isAllTime}
              className={`px-3 py-2 border rounded-lg text-sm bg-white outline-none focus:ring-2 min-w-[190px] disabled:opacity-40 disabled:cursor-not-allowed transition-colors ${
                isFromBookingStart
                  ? 'border-blue-400 ring-2 ring-blue-100 focus:ring-blue-100'
                  : 'border-slate-300 focus:border-blue-500 focus:ring-blue-100'
              }`}
            >
              <option value="">-- Select End Month --</option>
              {monthOptions.map((m) => (
                <option key={m.value} value={m.value}>{m.label}</option>
              ))}
            </select>
          </div>

          {/* Clear */}
          {(hasActivePeriod) && !isAllTime && (
            <button
              onClick={handleClear}
              className="self-end px-3 py-2 text-sm text-slate-500 border border-slate-200 rounded-lg hover:bg-slate-50 flex items-center gap-1.5"
            >
              <XCircle className="w-3.5 h-3.5" />
              Clear
            </button>
          )}
        </div>

        {periodLabel && (
          <p className="mt-3 text-xs text-slate-500">
            Active period:{' '}
            <span className="font-semibold text-slate-700">{periodLabel}</span>
            
          </p>
        )}
        {!hasActivePeriod && (
          <p className="mt-3 text-xs text-slate-400">
            No period selected: View shows all time. Select a period to generate statements in bulk.
          </p>
        )}
      </div>

      {/* ── Booking Cards (booking mode only) ─────────────────────────────── */}
      {viewMode === 'booking' && <div className="mb-8">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
          <div className="flex items-center gap-2 shrink-0">
            <button onClick={toggleAll} className="p-0.5 text-slate-400 hover:text-blue-600 transition-colors">
              {allChecked
                ? <CheckSquare className="w-4 h-4 text-blue-600" />
                : <Square className="w-4 h-4" />}
            </button>
            <h3 className="text-sm font-semibold text-slate-700">
              Booking Statements
              <span className="ml-2 text-xs font-normal text-slate-400">
                {hasActivePeriod
                  ? '— click a row to see its statement history, or tick to select'
                  : '— click a row to see its statement history'}
              </span>
            </h3>
          </div>
          <div className="flex items-center gap-2 ml-auto">
            {/* Status filter pills */}
            <div className="flex items-center gap-0.5 bg-slate-100 rounded-lg p-1 flex-wrap">
              {[
                { label: 'All', value: '' },
                { label: 'Active', value: 'ACTIVE' },
                { label: 'Completed', value: 'COMPLETED' },
                { label: 'Terminated', value: 'TERMINATED' },
                { label: 'Pending', value: 'PENDING_TERMINATION' },
              ].map(({ label, value }) => (
                <button
                  key={value}
                  onClick={() => setBookingStatusFilter(value)}
                  className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-all ${
                    bookingStatusFilter === value
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-500 hover:text-slate-700'
                  }`}
                >
                  {label}
                  <span className="ml-1 tabular-nums text-slate-400">
                    {(value === '' ? bookingCounts.ALL : bookingCounts[value]) ?? 0}
                  </span>
                </button>
              ))}
            </div>
            {sortSelect}
            {/* Search */}
            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400 pointer-events-none" />
              <input
                type="text"
                value={bookingSearch}
                onChange={(e) => setBookingSearch(e.target.value)}
                placeholder="Search bookings…"
                className="pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-lg bg-white focus:border-blue-400 focus:ring-2 focus:ring-blue-100 outline-none w-44"
              />
            </div>
          </div>
        </div>

        {/* Bookings selection action bar */}
        {selected.size > 0 && (
          <div className={`flex items-center justify-between gap-3 mb-3 px-4 py-2.5 rounded-xl border ${
            hasActivePeriod ? 'bg-blue-50 border-blue-200' : 'bg-amber-50 border-amber-200'
          }`}>
            <div className="flex items-center gap-2">
              <span className={`text-sm font-semibold ${hasActivePeriod ? 'text-blue-800' : 'text-amber-800'}`}>
                {selected.size} booking{selected.size > 1 ? 's' : ''} selected
              </span>
              <button
                onClick={() => setSelected(new Map())}
                className="text-xs text-slate-400 hover:text-slate-600 underline"
              >
                Clear
              </button>
            </div>
            {!hasActivePeriod ? (
              <span className="text-xs text-amber-700">Select a date period above to generate statements</span>
            ) : (
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setBulkAction('save')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 text-white text-xs font-semibold rounded-lg hover:bg-blue-700 transition-colors"
                >
                  <FileText className="w-3.5 h-3.5" />
                  Generate {selected.size}
                </button>
                <button
                  onClick={() => setBulkAction('download')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-violet-600 text-white text-xs font-semibold rounded-lg hover:bg-violet-700 transition-colors"
                >
                  <Archive className="w-3.5 h-3.5" />
                  ZIP
                </button>
                <button
                  onClick={() => setBulkAction('whatsapp')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-green-600 text-white text-xs font-semibold rounded-lg hover:bg-green-700 transition-colors"
                >
                  <MessageSquare className="w-3.5 h-3.5" />
                  WhatsApp
                </button>
              </div>
            )}
          </div>
        )}

        <div className="rounded-xl border border-slate-200 overflow-hidden bg-white divide-y divide-slate-100">
          {bookingsLoading && filteredBookings.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-40 gap-2">
              <Loader2 className="w-8 h-8 text-blue-500 animate-spin" />
              <p className="text-sm text-slate-400">Loading bookings...</p>
            </div>
          ) : filteredBookings.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-40 gap-2">
              <FileText className="w-8 h-8 text-slate-200" />
              <p className="text-sm text-slate-400">{bookingSearch ? 'No bookings match your search' : 'No bookings found'}</p>
            </div>
          ) : (
            filteredBookings.map((booking) => {
              const isExpanded = expandedBookings.has(booking.booking_id);
              const dlKey = `${booking.booking_id}-download`;
              const ServiceIcon = getServiceIcon(booking.service_type);

              return (
                <div key={booking.booking_id}>
                  {/* Booking header row — clickable to expand */}
                  <div
                    onClick={() => toggleBooking(booking.booking_id)}
                    className={`px-5 py-4 flex items-start gap-4 cursor-pointer hover:bg-slate-50 transition-colors ${
                      selected.has(booking.booking_id) ? 'bg-blue-50/40' : isExpanded ? 'bg-slate-50' : ''
                    }`}
                  >
                    {/* Checkbox */}
                    <div
                      className="pt-0.5 shrink-0"
                      onClick={(e) => { e.stopPropagation(); toggleSelect(booking); }}
                    >
                      {selected.has(booking.booking_id)
                        ? <CheckSquare className="w-4 h-4 text-blue-600" />
                        : <Square className="w-4 h-4 text-slate-300 hover:text-slate-500 transition-colors" />}
                    </div>
                    {/* Chevron */}
                    <div className="pt-0.5 text-slate-400 shrink-0">
                      {isExpanded
                        ? <ChevronDown className="w-4 h-4 text-blue-500" />
                        : <ChevronRight className="w-4 h-4" />}
                    </div>

                    {/* Booking info grid */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-x-6 gap-y-2 flex-1 min-w-0">
                      <div>
                        <p className="text-xs text-slate-400 mb-0.5">Client</p>
                        <p className="text-sm font-semibold text-slate-900 truncate"><ClientLink id={booking.client_profile_id}>{booking.client_name}</ClientLink></p>
                        <p className="text-xs text-slate-500 truncate">{formatMobileNumber(booking.client_mobile)}</p>
                      </div>
                      <div>
                        <p className="text-xs text-slate-400 mb-0.5">Care Profile</p>
                        <p className="text-sm font-medium text-slate-900 truncate"><PatientLink id={booking.patient_id}>{booking.patient_name}</PatientLink></p>
                        <p className="text-xs text-slate-500">Age {booking.patient_age}</p>
                      </div>
                      <div>
                        <p className="text-xs text-slate-400 mb-0.5">Service</p>
                        <div className="flex items-center gap-1">
                          <ServiceIcon className="w-3 h-3 text-slate-400 shrink-0" />
                          <p className="text-sm font-medium text-slate-900 truncate">{booking.service_type}</p>
                        </div>
                        <p className="text-xs text-slate-500 truncate">{booking.service_model}</p>
                      </div>
                      <div>
                        <p className="text-xs text-slate-400 mb-0.5">Staff</p>
                        {booking.staff_name ? (
                          <>
                            <p className="text-sm font-medium text-slate-900 truncate"><StaffLink id={booking.staff_profile_id}>{booking.staff_name}</StaffLink></p>
                            <p className="text-xs text-slate-500 truncate">{formatMobileNumber(booking.staff_mobile)}</p>
                          </>
                        ) : (
                          <p className="text-xs text-slate-400 italic">Not assigned</p>
                        )}
                      </div>
                      <div>
                        <p className="text-xs text-slate-400 mb-0.5">Start Date</p>
                        <p className="text-sm text-slate-900">{fmtDate(booking.start_date)}</p>
                        {booking.booking_code && <p className="text-xs text-slate-500 font-mono">{booking.booking_code}</p>}
                      </div>
                      <OverdueCell overdue={booking.overdue} lastDownloadedAt={booking.last_downloaded_at} />
                      <div>
                        <p className="text-xs text-slate-400 mb-0.5">Status</p>
                        {getStatusBadge(booking.status)}
                      </div>
                    </div>

                    {/* Action buttons — stop propagation so they don't toggle */}
                    <div
                      className="flex flex-col gap-1.5 shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button type="button"
                        onClick={() => openPreview({
                          clientId: booking.client_profile_id,
                          title: booking.client_name || 'Client',
                          subtitle: [booking.booking_code, booking.patient_name].filter(Boolean).join(' · '),
                          bookingId: booking.booking_id,
                          source: 'BOOKING',
                          overdue: booking.overdue,
                          phone: formatMobileNumber(booking.client_mobile) || booking.client_mobile || '',
                        })}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-slate-100 text-slate-700 text-xs font-medium rounded-lg hover:bg-slate-200 transition-colors"
                      >
                        <Eye className="w-3 h-3" />
                        View
                      </button>
                      <button
                        onClick={() => handleDownload(booking)}
                        disabled={actionLoading[dlKey]}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-blue-600 text-white text-xs font-medium rounded-lg hover:bg-blue-500 transition-colors disabled:opacity-60"
                      >
                        {actionLoading[dlKey] ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                        {actionLoading[dlKey] ? 'PDF...' : 'PDF'}
                      </button>
                      <button type="button" onClick={() => toggleBooking(booking.booking_id)} aria-expanded={isExpanded}
                        className={`inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors ${isExpanded ? 'border-blue-300 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'}`}
                      >
                        <History className="w-3 h-3" />
                        History{booking.history_count ? ` (${booking.history_count})` : ''}
                      </button>
                    </div>
                  </div>

                  {/* Statement history — only when expanded */}
                  {isExpanded && (
                    <RowStatementHistory
                      filter={{ booking_id: booking.booking_id }}
                      adminToken={adminToken}
                      refreshKey={historyTick}
                      emptyText="No statements have been downloaded or sent for this booking yet."
                    />
                  )}
                </div>
              );
            })
          )}
          <Pager pagination={bookingsMeta.pagination} onPage={setBookingPage} loading={bookingsLoading} noun="bookings" />
        </div>
      </div>}

      {/* ── Client Cards (client mode only) ───────────────────────────────── */}
      {viewMode === 'client' && (
        <div className="mb-8">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
            <div className="flex items-center gap-2 shrink-0">
              <button onClick={toggleAllClients} className="p-0.5 text-slate-400 hover:text-blue-600 transition-colors">
                {allClientsChecked
                  ? <CheckSquare className="w-4 h-4 text-blue-600" />
                  : <Square className="w-4 h-4" />}
              </button>
              <h3 className="text-sm font-semibold text-slate-700">
                Client Statements
                <span className="ml-2 text-xs font-normal text-slate-400">
                  {hasActivePeriod
                    ? '— click a row to see its statement history, or tick to select'
                    : '— click a row to see its statement history'}
                </span>
              </h3>
            </div>
            <div className="flex items-center gap-2 ml-auto">
              {/* Status filter pills */}
              <div className="flex items-center gap-0.5 bg-slate-100 rounded-lg p-1 flex-wrap">
                {[
                  { label: 'All', value: '' },
                  { label: 'Active', value: 'active' },
                  { label: 'Inactive', value: 'inactive' },
                ].map(({ label, value }) => (
                  <button
                    key={value}
                    onClick={() => setClientStatusFilter(value)}
                    className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-all ${
                      clientStatusFilter === value
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-500 hover:text-slate-700'
                    }`}
                  >
                    {label}
                    <span className="ml-1 tabular-nums text-slate-400">
                      {((value === '' ? clientCounts.ALL : clientCounts[value]) ?? 0).toLocaleString()}
                    </span>
                  </button>
                ))}
              </div>
              {sortSelect}
              {/* Search */}
              <div className="relative">
                <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400 pointer-events-none" />
                <input
                  type="text"
                  value={clientSearch}
                  onChange={(e) => setClientSearch(e.target.value)}
                  placeholder="Search clients…"
                  className="pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-lg bg-white focus:border-blue-400 focus:ring-2 focus:ring-blue-100 outline-none w-44"
                />
              </div>
            </div>
          </div>

          {/* Client selection action bar */}
          {selectedClients.size > 0 && (
            <div className={`flex items-center justify-between gap-3 mb-3 px-4 py-2.5 rounded-xl border ${
              hasActivePeriod ? 'bg-blue-50 border-blue-200' : 'bg-amber-50 border-amber-200'
            }`}>
              <div className="flex items-center gap-2">
                <span className={`text-sm font-semibold ${hasActivePeriod ? 'text-blue-800' : 'text-amber-800'}`}>
                  {selectedClients.size} client{selectedClients.size > 1 ? 's' : ''} selected
                </span>
                <button
                  onClick={() => setSelectedClients(new Map())}
                  className="text-xs text-slate-400 hover:text-slate-600 underline"
                >
                  Clear
                </button>
              </div>
              {!hasActivePeriod ? (
                <span className="text-xs text-amber-700">Select a date period above to generate statements</span>
              ) : (
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => setClientBulkAction('save')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 text-white text-xs font-semibold rounded-lg hover:bg-blue-700 transition-colors"
                  >
                    <FileText className="w-3.5 h-3.5" />
                    Generate {selectedClients.size}
                  </button>
                  <button
                    onClick={() => setClientBulkAction('download')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-violet-600 text-white text-xs font-semibold rounded-lg hover:bg-violet-700 transition-colors"
                  >
                    <Archive className="w-3.5 h-3.5" />
                    ZIP
                  </button>
                  <button
                    onClick={() => setClientBulkAction('whatsapp')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-green-600 text-white text-xs font-semibold rounded-lg hover:bg-green-700 transition-colors"
                  >
                    <MessageSquare className="w-3.5 h-3.5" />
                    WhatsApp
                  </button>
                </div>
              )}
            </div>
          )}

          <div className="rounded-xl border border-slate-200 overflow-hidden bg-white divide-y divide-slate-100">
            {clientsLoading && filteredClients.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-40 gap-2">
                <Loader2 className="w-8 h-8 text-blue-500 animate-spin" />
                <p className="text-sm text-slate-400">Loading clients...</p>
              </div>
            ) : filteredClients.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-40 gap-2">
                <Users className="w-8 h-8 text-slate-200" />
                <p className="text-sm text-slate-400">{clientSearch ? 'No clients match your search' : 'No clients found'}</p>
              </div>
            ) : (
              filteredClients.map((client) => {
                const isExpanded = expandedBookings.has(client.client_profile_id);
                const dlKey = `${client.client_profile_id}-download`;

                return (
                  <div key={client.client_profile_id}>
                    {/* Client header row — clickable to expand */}
                    <div
                      onClick={() => toggleBooking(client.client_profile_id)}
                      className={`px-5 py-4 flex items-start gap-4 cursor-pointer hover:bg-slate-50 transition-colors ${
                        selectedClients.has(client.client_profile_id) ? 'bg-blue-50/40' : isExpanded ? 'bg-slate-50' : ''
                      }`}
                    >
                      {/* Checkbox */}
                      <div
                        className="pt-0.5 shrink-0"
                        onClick={(e) => { e.stopPropagation(); toggleClientSelect(client); }}
                      >
                        {selectedClients.has(client.client_profile_id)
                          ? <CheckSquare className="w-4 h-4 text-blue-600" />
                          : <Square className="w-4 h-4 text-slate-300 hover:text-slate-500 transition-colors" />}
                      </div>
                      {/* Chevron */}
                      <div className="pt-0.5 text-slate-400 shrink-0">
                        {isExpanded
                          ? <ChevronDown className="w-4 h-4 text-blue-500" />
                          : <ChevronRight className="w-4 h-4" />}
                      </div>

                      {/* Client info grid */}
                      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-x-6 gap-y-2 flex-1 min-w-0">
                        <div>
                          <p className="text-xs text-slate-400 mb-0.5">Client</p>
                          <p className="text-sm font-semibold text-slate-900 truncate"><ClientLink id={client.client_profile_id}>{client.honorific ? `${client.honorific} ` : ''}{client.full_name}</ClientLink></p>
                          <p className="text-xs text-slate-500 truncate">{client.client_code}</p>
                        </div>
                        <div>
                          <p className="text-xs text-slate-400 mb-0.5">Phone</p>
                          <div className="flex items-center gap-1">
                            <Phone className="w-3 h-3 text-slate-400 shrink-0" />
                            <p className="text-sm font-medium text-slate-900 truncate">{formatMobileNumber(client.mobile_number) || '—'}</p>
                          </div>
                        </div>
                        <div>
                          <p className="text-xs text-slate-400 mb-0.5">Email</p>
                          <div className="flex items-center gap-1">
                            <Mail className="w-3 h-3 text-slate-400 shrink-0" />
                            <p className="text-sm font-medium text-slate-900 truncate">{client.email || '—'}</p>
                          </div>
                        </div>
                        <div>
                          <p className="text-xs text-slate-400 mb-0.5">Type</p>
                          <p className="text-sm font-medium text-slate-900 truncate">{client.client_type || '—'}</p>
                        </div>
                        <div>
                          <p className="text-xs text-slate-400 mb-0.5">Address</p>
                          <p className="text-sm text-slate-900 truncate">{client.primary_address || '—'}</p>
                        </div>
                        <OverdueCell overdue={client.overdue} lastDownloadedAt={client.last_downloaded_at} />
                      </div>

                      {/* Action buttons */}
                      <div
                        className="flex flex-col gap-1.5 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button type="button"
                          onClick={() => openPreview({
                            clientId: client.client_profile_id,
                            title: withHonorific(client.honorific, client.full_name) || 'Client',
                            subtitle: client.client_code,
                            source: 'CLIENT',
                            overdue: client.overdue,
                            phone: formatMobileNumber(client.mobile_number) || client.mobile_number || '',
                          })}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-slate-100 text-slate-700 text-xs font-medium rounded-lg hover:bg-slate-200 transition-colors"
                        >
                          <Eye className="w-3 h-3" />
                          View
                        </button>
                        <button
                          onClick={() => handleClientDownload(client)}
                          disabled={actionLoading[dlKey]}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-blue-600 text-white text-xs font-medium rounded-lg hover:bg-blue-500 transition-colors disabled:opacity-60"
                        >
                          {actionLoading[dlKey] ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                          {actionLoading[dlKey] ? 'PDF...' : 'PDF'}
                        </button>
                        <button type="button" onClick={() => toggleBooking(client.client_profile_id)} aria-expanded={isExpanded}
                          className={`inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors ${isExpanded ? 'border-blue-300 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'}`}
                        >
                          <History className="w-3 h-3" />
                          History{client.history_count ? ` (${client.history_count})` : ''}
                        </button>
                      </div>
                    </div>

                    {/* Statement history — only when expanded */}
                    {isExpanded && (
                      <RowStatementHistory
                        filter={{ client_id: client.client_profile_id }}
                        adminToken={adminToken}
                        refreshKey={historyTick}
                        emptyText="No statements have been downloaded or sent for this client yet."
                      />
                    )}
                  </div>
                );
              })
            )}
            <Pager pagination={clientsMeta.pagination} onPage={setClientPage} loading={clientsLoading} noun="clients" />
          </div>
        </div>
      )}

      {/* Statement History */}
      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        {/* History header — click to show / hide (collapsed by default) */}
        <div className={`px-6 py-4 flex flex-wrap items-center justify-between gap-4 ${historyOpen ? 'border-b border-slate-200' : ''}`}>
          <div className="flex items-center gap-2 shrink-0">
            {historyOpen && (
              <button onClick={toggleAllHistory} className="p-0.5 text-slate-400 hover:text-blue-600 transition-colors" aria-label="Select all on this page">
                {allHistoryChecked
                  ? <CheckSquare className="w-4 h-4 text-blue-600" />
                  : <Square className="w-4 h-4" />}
              </button>
            )}
            <button
              type="button"
              onClick={() => setHistoryOpen((o) => !o)}
              aria-expanded={historyOpen}
              className="flex items-center gap-2 text-left rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
            >
              {historyOpen ? <ChevronDown className="w-4 h-4 text-blue-500" /> : <ChevronRight className="w-4 h-4 text-slate-400" />}
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Statement History
                  <span className="ml-2 text-xs font-normal text-slate-400">
                    {(historyPagination?.total ?? (viewMode === 'booking' ? bookingCounts : clientCounts).statements_in_history ?? 0).toLocaleString()}
                  </span>
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  {historyOpen ? 'All statements generated through the system' : 'Click to show all statements generated through the system'}
                </p>
              </div>
            </button>
          </div>
          {historyOpen && <div className="flex items-center gap-2 ml-auto">
            <div className="flex items-center gap-0.5 bg-slate-100 rounded-lg p-1">
              {[
                { label: 'All', value: '' },
                { label: 'Booking', value: 'BOOKING' },
                { label: 'Client', value: 'CLIENT' },
              ].map(({ label, value }) => (
                <button
                  key={value}
                  onClick={() => setHistorySourceFilter(value)}
                  className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-all ${
                    historySourceFilter === value
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-500 hover:text-slate-700'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400 pointer-events-none" />
              <input
                type="text"
                value={historySearch}
                onChange={(e) => setHistorySearch(e.target.value)}
                placeholder="Search statements…"
                className="pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-lg bg-white focus:border-blue-400 focus:ring-2 focus:ring-blue-100 outline-none w-52"
              />
            </div>
            <button
              onClick={fetchSavedStatements}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50 shrink-0"
            >
              <Activity className="w-3.5 h-3.5" />
              Refresh
            </button>
          </div>}
        </div>

        {historyOpen && <>
        {/* History selection action bar */}
        {selectedHistory.size > 0 && (
          <div className="flex items-center justify-between gap-3 px-6 py-2.5 bg-blue-50 border-b border-blue-100">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-blue-800">
                {selectedHistory.size} statement{selectedHistory.size > 1 ? 's' : ''} selected
              </span>
              <button
                onClick={() => setSelectedHistory(new Map())}
                className="text-xs text-slate-400 hover:text-slate-600 underline"
              >
                Clear
              </button>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setHistoryBulkAction('download')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-violet-600 text-white text-xs font-semibold rounded-lg hover:bg-violet-700 transition-colors"
              >
                <Archive className="w-3.5 h-3.5" />
                ZIP ({selectedHistory.size})
              </button>
              <button
                onClick={() => setHistoryBulkAction('whatsapp')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-green-600 text-white text-xs font-semibold rounded-lg hover:bg-green-700 transition-colors"
              >
                <MessageSquare className="w-3.5 h-3.5" />
                WhatsApp ({selectedHistory.size})
              </button>
            </div>
          </div>
        )}

        {historyLoading && filteredHistory.length === 0 ? (
          <div className="flex items-center justify-center h-32">
            <Loader2 className="w-6 h-6 animate-spin text-blue-500" />
          </div>
        ) : filteredHistory.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-32 gap-2">
            <FileText className="w-8 h-8 text-slate-200" />
            <p className="text-xs text-slate-400">{historySearch ? 'No statements match your search' : 'No statements generated yet'}</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 border-b border-slate-100">
                <tr>
                  <th className="pl-5 py-3 w-8"></th>
                  {['Code', 'Client', 'Period', 'Summary', 'Delivery', 'Generated', ''].map((h) => (
                    <th key={h} className="px-5 py-3 text-left text-xs font-semibold text-slate-500 uppercase tracking-wider">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredHistory.map((s) => (
                  <tr key={s.statement_id} className={`hover:bg-slate-50 ${selectedHistory.has(s.statement_id) ? 'bg-blue-50/40' : ''}`}>
                    <td className="pl-5 py-3 w-8">
                      <button
                        onClick={() => toggleSelectHistory(s)}
                        className="text-slate-300 hover:text-blue-600 transition-colors"
                      >
                        {selectedHistory.has(s.statement_id)
                          ? <CheckSquare className="w-4 h-4 text-blue-600" />
                          : <Square className="w-4 h-4" />}
                      </button>
                    </td>
                    <td className="px-5 py-3">
                      <span className="font-mono text-xs text-slate-500">{s.statement_code}</span>
                    </td>
                    <td className="px-5 py-3 text-sm font-semibold text-slate-900">
                      <ClientLink id={s.client_id}>{s.client_name || '—'}</ClientLink>
                      {s.booking_code && <p className="text-xs font-normal font-mono text-slate-400">{s.booking_code}</p>}
                    </td>
                    <td className="px-5 py-3 text-xs text-slate-600 whitespace-nowrap">
                      {fmtDate(s.period_start)} – {fmtDate(s.period_end)}
                    </td>
                    <td className="px-5 py-3 text-xs whitespace-nowrap">
                      <span className="text-emerald-600">Paid: LKR {Number(s.total_paid).toLocaleString()}</span>
                      <span className="mx-1 text-slate-300">·</span>
                      <span className={Number(s.balance_due) > 0 ? 'text-rose-600 font-medium' : 'text-slate-500'}>
                        Bal: LKR {Number(s.balance_due).toLocaleString()}
                      </span>
                    </td>
                    <td className="px-5 py-3">
                      <div className="flex items-center gap-3 flex-wrap">
                        <span className={`inline-flex items-center gap-1 text-xs font-medium ${
                          s.delivery_method === 'WHATSAPP' ? 'text-green-700' : 'text-blue-700'
                        }`}>
                          {s.delivery_method === 'WHATSAPP'
                            ? <MessageSquare className="w-3 h-3" />
                            : <Download className="w-3 h-3" />}
                          {s.delivery_method === 'WHATSAPP' ? 'WhatsApp' : 'Download'}
                        </span>
                        <span className={`inline-flex items-center gap-1 text-xs font-medium ${
                          s.statement_source === 'CLIENT' ? 'text-purple-700' : 'text-slate-500'
                        }`}>
                          {s.statement_source === 'CLIENT'
                            ? <Users className="w-3 h-3" />
                            : <FileText className="w-3 h-3" />}
                          {s.statement_source === 'CLIENT' ? 'Client' : 'Booking'}
                        </span>
                      </div>
                    </td>
                    <td className="px-5 py-3 text-xs text-slate-500 whitespace-nowrap">
                      {new Date(s.created_at).toLocaleDateString('en-GB', {
                        day: 'numeric', month: 'short', year: 'numeric',
                        hour: '2-digit', minute: '2-digit',
                      })}
                    </td>
                    <td className="px-5 py-3">
                      <div className="flex items-center justify-end gap-0.5">
                        {s.pdf_url && (
                          <a href={s.pdf_url} target="_blank" rel="noreferrer" title="View statement" className={iconBtnCls}>
                            <Eye className="w-3.5 h-3.5" />
                          </a>
                        )}
                        <button
                          onClick={() => handleHistoryDownload(s)}
                          disabled={actionLoading[`history-${s.statement_id}`]}
                          title="Download PDF"
                          className={iconBtnCls}
                        >
                          {actionLoading[`history-${s.statement_id}`]
                            ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            : <Download className="w-3.5 h-3.5" />}
                        </button>
                        <button
                          onClick={() => handleHistoryWhatsApp(s)}
                          disabled={actionLoading[`history-wa-${s.statement_id}`]}
                          title="Resend via WhatsApp"
                          className={iconBtnCls}
                        >
                          {actionLoading[`history-wa-${s.statement_id}`]
                            ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            : <MessageSquare className="w-3.5 h-3.5" />}
                        </button>
                        <button
                          onClick={() => handleHistoryDelete(s)}
                          disabled={actionLoading[`history-del-${s.statement_id}`]}
                          title="Delete statement"
                          className="inline-flex items-center justify-center w-7 h-7 rounded-md text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          {actionLoading[`history-del-${s.statement_id}`]
                            ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            : <Trash2 className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <Pager pagination={historyPagination} onPage={setHistoryPage} loading={historyLoading} noun="statements" />
        </>}
      </div>

      {/* Statement preview dialog (View) */}
      {previewTarget && (
        <StatementPreviewModal
          target={previewTarget}
          params={periodParams}
          periodLabel={periodLabel}
          adminToken={adminToken}
          onClose={() => setPreviewTarget(null)}
          onDownloaded={afterHistoryChange}
        />
      )}

      {/* Bookings bulk action modal */}
      {bulkAction && (
        <BulkBookingModal
          mode={bulkAction}
          source="BOOKING"
          bookings={selectedBookings}
          params={
            isAllTime ? {} :
            isFromBookingStart ? { end_date: globalEndDate } :
            { start_date: globalStartDate, end_date: globalEndDate }
          }
          periodLabel={periodLabel}
          adminToken={adminToken}
          onClose={() => setBulkAction(null)}
          onSuccess={() => {
            setSelected(new Map());
            afterHistoryChange();
          }}
        />
      )}

      {/* History bulk action modal */}
      {historyBulkAction && (
        <BulkHistoryModal
          mode={historyBulkAction}
          statements={selectedHistoryItems}
          adminToken={adminToken}
          onClose={() => setHistoryBulkAction(null)}
          onSuccess={() => {
            setSelectedHistory(new Map());
            afterHistoryChange();
          }}
        />
      )}

      {/* Client bulk action modal */}
      {clientBulkAction && (
        <BulkBookingModal
          mode={clientBulkAction}
          source="CLIENT"
          bookings={selectedClientItems}
          params={
            isAllTime ? {} :
            isFromBookingStart ? { end_date: globalEndDate } :
            { start_date: globalStartDate, end_date: globalEndDate }
          }
          periodLabel={periodLabel}
          adminToken={adminToken}
          onClose={() => setClientBulkAction(null)}
          onSuccess={() => {
            setSelectedClients(new Map());
            afterHistoryChange();
          }}
        />
      )}
    </AdminLayout>
  );
};

export default Statements;
