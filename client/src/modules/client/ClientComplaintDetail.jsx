import React, { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, Loader2, AlertCircle, Paperclip, Send, X, CheckCircle2, RotateCcw } from 'lucide-react';
import apiClient from '../../api/api';
import {
  categoryLabel, subcategoryLabel, CLIENT_STATUS, fmtDateTime, fmtDate,
} from '../../constants/complaintCategories';

const STEPS = [
  { key: 'submitted', label: 'Submitted' },
  { key: 'review', label: 'Being reviewed' },
  { key: 'resolved', label: 'Resolved' },
  { key: 'closed', label: 'Closed' },
];

function stepIndex(status) {
  return { OPEN: 0, IN_REVIEW: 1, RESOLVED: 2, REJECTED: 2, CLOSED: 3 }[status] ?? 0;
}

function Attachments({ files }) {
  if (!files?.length) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {files.map((f) => (
        <a key={f.attachment_id} href={f.file_url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-full bg-slate-100 px-3 py-1 text-xs text-slate-700 hover:bg-slate-200">
          <Paperclip className="w-3 h-3" /> {f.file_name || 'attachment'}
        </a>
      ))}
    </div>
  );
}

const ClientComplaintDetail = () => {
  const { code } = useParams();
  const [c, setC] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reply, setReply] = useState('');
  const [files, setFiles] = useState([]);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [reopenOpen, setReopenOpen] = useState(false);
  const [reopenReason, setReopenReason] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await apiClient.getMyComplaint(code);
      setC(res.data);
      setError('');
    } catch (err) {
      setError(err.message || 'Could not load this complaint.');
    } finally {
      setLoading(false);
    }
  }, [code]);

  useEffect(() => { load(); }, [load]);

  const run = async (fn) => {
    setBusy(true);
    setActionError('');
    try { await fn(); await load(); } catch (err) { setActionError(err.message || 'Something went wrong.'); } finally { setBusy(false); }
  };

  const sendReply = () => run(async () => {
    const fd = new FormData();
    fd.append('body', reply.trim());
    files.forEach((f) => fd.append('files', f));
    await apiClient.replyToMyComplaint(code, fd);
    setReply('');
    setFiles([]);
  });

  if (loading) return <div className="flex justify-center py-20"><Loader2 className="w-6 h-6 animate-spin text-slate-400" /></div>;
  if (error) {
    return (
      <div className="max-w-3xl mx-auto px-4 py-8">
        <Link to="/client/complaints" className="inline-flex items-center gap-1.5 text-sm text-slate-600"><ArrowLeft className="w-4 h-4" /> Complaints</Link>
        <div className="mt-6 flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"><AlertCircle className="w-4 h-4" /> {error}</div>
      </div>
    );
  }

  const st = CLIENT_STATUS[c.status] || CLIENT_STATUS.OPEN;
  const idx = stepIndex(c.status);
  const stepDates = [c.created_at, c.first_response_at, c.resolved_at, c.closed_at];
  const canReply = ['OPEN', 'IN_REVIEW'].includes(c.status);
  const linkBits = [
    c.links?.booking && `Booking ${c.links.booking.booking_code}`,
    c.links?.staff && `Staff: ${c.links.staff.full_name}`,
    c.links?.invoice && `Invoice ${c.links.invoice.label}`,
    c.links?.quote && `Quotation ${c.links.quote.estimate_number}`,
    c.links?.rental && `Rental: ${c.links.rental.product_name}`,
    c.links?.product && `Product: ${c.links.product.name}`,
  ].filter(Boolean);

  return (
    <div className="max-w-3xl mx-auto px-4 py-6">
      <Link to="/client/complaints" className="inline-flex items-center gap-1.5 text-sm text-slate-600 hover:text-slate-900">
        <ArrowLeft className="w-4 h-4" /> Complaints
      </Link>

      <div className="mt-3 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-mono text-sm font-semibold text-slate-500">{c.complaint_code}</p>
          <h1 className="text-xl font-semibold text-slate-900">{c.subject}</h1>
          <p className="mt-1 text-sm text-slate-500">
            {categoryLabel(c.category)}{c.subcategory && <> › {subcategoryLabel(c.category, c.subcategory)}</>}
          </p>
          {linkBits.length > 0 && <p className="mt-0.5 text-sm text-slate-500">{linkBits.join(' · ')}</p>}
        </div>
        <span className={`rounded-full px-3 py-1 text-xs font-semibold ${st.cls}`}>{st.label}</span>
      </div>

      {/* Stepper */}
      <ol className="mt-6 grid grid-cols-4 gap-2">
        {STEPS.map((s, i) => {
          const done = i <= idx;
          const label = i === 2 && c.status === 'REJECTED' ? 'Not upheld' : s.label;
          return (
            <li key={s.key} className="flex flex-col">
              <div className={`h-1.5 rounded-full ${done ? (i === 2 && c.status === 'REJECTED' ? 'bg-slate-400' : 'bg-blue-600') : 'bg-slate-200'}`} />
              <span className={`mt-2 text-xs font-medium ${done ? 'text-slate-900' : 'text-slate-400'}`}>{label}</span>
              {done && stepDates[i] && <span className="text-[11px] text-slate-500">{fmtDate(stepDates[i])}</span>}
            </li>
          );
        })}
      </ol>
      {canReply && c.sla_due_at && (
        <p className="mt-3 text-xs text-slate-500">We aim to reply by {fmtDateTime(c.sla_due_at)}.</p>
      )}

      {/* Resolution card */}
      {c.status === 'RESOLVED' && (
        <div className="mt-6 rounded-xl border border-amber-300 bg-amber-50 p-5">
          <p className="text-sm font-semibold text-amber-900">Resolution</p>
          <p className="mt-2 whitespace-pre-wrap text-sm text-slate-800">{c.resolution_summary}</p>
          {c.can_reopen && (
            <>
              <p className="mt-4 text-sm font-medium text-slate-900">Is this resolved for you?</p>
              <div className="mt-2 flex flex-wrap items-center gap-3">
                <button disabled={busy} onClick={() => run(() => apiClient.confirmMyComplaint(code))} className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-60">
                  <CheckCircle2 className="w-4 h-4" /> Yes, resolved
                </button>
                <button disabled={busy} onClick={() => setReopenOpen(true)} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">
                  <RotateCcw className="w-4 h-4" /> No, reopen
                </button>
                <span className="text-xs text-slate-500">You can reopen until {fmtDate(c.reopen_until)}</span>
              </div>
            </>
          )}
        </div>
      )}
      {c.status === 'REJECTED' && (
        <div className="mt-6 rounded-xl border border-slate-300 bg-slate-50 p-5">
          <p className="text-sm font-semibold text-slate-800">Outcome: not upheld</p>
          <p className="mt-2 whitespace-pre-wrap text-sm text-slate-700">{c.rejection_reason}</p>
          {c.can_reopen && (
            <div className="mt-3 flex items-center gap-3">
              <button onClick={() => setReopenOpen(true)} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">
                <RotateCcw className="w-4 h-4" /> I disagree — reopen
              </button>
              <span className="text-xs text-slate-500">Until {fmtDate(c.reopen_until)}</span>
            </div>
          )}
        </div>
      )}
      {c.status === 'CLOSED' && (
        <div className="mt-6 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800">
          {c.resolution_summary && <p className="whitespace-pre-wrap mb-2 text-slate-800">{c.resolution_summary}</p>}
          This complaint is closed. Raise a new one if you need help.
        </div>
      )}

      {actionError && (
        <div className="mt-4 flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"><AlertCircle className="w-4 h-4" /> {actionError}</div>
      )}

      {/* Conversation */}
      <h2 className="mt-8 mb-3 text-sm font-semibold text-slate-900">Conversation</h2>
      <div className="rounded-xl border border-slate-200 bg-white divide-y divide-slate-100">
        <div className="p-4">
          <p className="text-xs text-slate-500"><span className="font-semibold text-slate-700">You</span> · {fmtDateTime(c.created_at)}</p>
          <p className="mt-1 whitespace-pre-wrap text-sm text-slate-800">{c.description}</p>
          <Attachments files={c.attachments} />
        </div>
        {c.messages.map((m) => (m.kind === 'SYSTEM' ? (
          <div key={m.message_id} className="px-4 py-2 text-xs text-slate-500">• {m.body} · {fmtDateTime(m.created_at)}</div>
        ) : (
          <div key={m.message_id} className={`p-4 ${m.kind === 'ADMIN_REPLY' ? 'bg-blue-50/40' : ''}`}>
            <p className="text-xs text-slate-500"><span className={`font-semibold ${m.kind === 'ADMIN_REPLY' ? 'text-blue-800' : 'text-slate-700'}`}>{m.author}</span> · {fmtDateTime(m.created_at)}</p>
            <p className="mt-1 whitespace-pre-wrap text-sm text-slate-800">{m.body}</p>
            <Attachments files={m.attachments} />
          </div>
        )))}
      </div>

      {canReply && (
        <div className="mt-4 rounded-xl border border-slate-200 bg-white p-3">
          <textarea value={reply} onChange={(e) => setReply(e.target.value)} placeholder="Write a reply…" className="w-full min-h-[80px] resize-y border-0 text-sm focus:outline-none focus:ring-0" />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {files.map((f, i) => (
                <span key={`${f.name}-${i}`} className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-1 text-xs">
                  {f.name}
                  <button onClick={() => setFiles((x) => x.filter((_, j) => j !== i))} aria-label="Remove file"><X className="w-3 h-3" /></button>
                </span>
              ))}
              {files.length < 5 && (
                <label className="cursor-pointer rounded-lg p-2 text-slate-500 hover:bg-slate-100" title="Attach files">
                  <Paperclip className="w-4 h-4" />
                  <input type="file" multiple accept="image/*,application/pdf" className="hidden" onChange={(e) => { setFiles((x) => [...x, ...Array.from(e.target.files || [])].slice(0, 5)); e.target.value = ''; }} />
                </label>
              )}
            </div>
            <button disabled={busy || (!reply.trim() && !files.length)} onClick={sendReply} className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50">
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />} Send
            </button>
          </div>
        </div>
      )}

      {/* Reopen modal */}
      {reopenOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900">Reopen complaint</h3>
              <button onClick={() => setReopenOpen(false)} aria-label="Close"><X className="w-5 h-5 text-slate-400" /></button>
            </div>
            <label className="mt-4 block text-sm font-medium text-slate-700">What still isn&apos;t right? <span className="text-red-500">*</span></label>
            <textarea value={reopenReason} onChange={(e) => setReopenReason(e.target.value)} className="mt-1.5 w-full min-h-[110px] rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none" />
            <div className="mt-5 flex justify-end gap-3">
              <button onClick={() => setReopenOpen(false)} className="rounded-lg border border-slate-300 px-4 py-2 text-sm text-slate-700">Cancel</button>
              <button
                disabled={busy || !reopenReason.trim()}
                onClick={() => run(async () => { await apiClient.reopenMyComplaint(code, reopenReason.trim()); setReopenOpen(false); setReopenReason(''); })}
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
              >
                Reopen
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ClientComplaintDetail;
