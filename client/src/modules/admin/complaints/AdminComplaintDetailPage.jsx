import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ArrowLeft, Loader2, AlertCircle, Paperclip, Send, X, Lock, ShieldAlert, Star,
  CheckCircle2, XCircle, ArrowUpRight, ExternalLink, Pencil, Timer,
} from 'lucide-react';
import AdminLayout from '../components/AdminLayout';
import apiClient from '../../../api/api';
import {
  COMPLAINT_CATEGORIES, categoryLabel, subcategoryLabel, ADMIN_STATUS, PRIORITY, OUTCOME_LABEL,
  fmtDateTime, fmtDate, dueLabel,
} from '../../../constants/complaintCategories';
import { withComplaint } from './complaintContext';
import { ResolveModal, RejectModal, EscalateModal, GoodwillModal, IssueWarningModal } from './ComplaintModals';

const OPEN = ['OPEN', 'IN_REVIEW', 'ESCALATED'];
const money = (n) => `Rs. ${Number(n || 0).toLocaleString('en-LK')}`;

function Panel({ title, children, right }) {
  return (
    <section className="rounded-xl border border-slate-200 bg-white">
      <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2.5">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">{title}</h3>
        {right}
      </div>
      <div className="p-4">{children}</div>
    </section>
  );
}

function Files({ files }) {
  if (!files?.length) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {files.map((f) => (
        <a key={f.attachment_id} href={f.file_url} target="_blank" rel="noreferrer" className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs hover:underline ${f.is_internal ? 'bg-amber-100 text-amber-900' : 'bg-slate-100 text-slate-700'}`}>
          <Paperclip className="w-3 h-3" /> {f.file_name || 'attachment'}{f.is_internal && ' (internal)'}
        </a>
      ))}
    </div>
  );
}

// Quick actions per category. `to` builds a link into an existing admin page (opened with the
// complaint context so the action is recorded); `modal` opens a modal here; `perm` hides it.
function buildQuickActions(c) {
  const b = c.links?.booking;
  const s = c.links?.staff;
  const bookingPage = b && `/admin/bookings/${b.booking_id}/detail`;
  const clientPage = `/admin/users/${c.client_profile_id}/detail`;
  const A = {
    swap: bookingPage && { label: 'Swap staff', hint: 'Opens the booking', to: bookingPage, perm: 'BOOKING_SWAP_STAFF' },
    attendance: bookingPage && { label: 'Edit attendance times', hint: 'Opens the booking', to: bookingPage, perm: 'ATTENDANCE_RECORD' },
    revoke: bookingPage && { label: 'Revoke a day / refund', hint: 'Opens the booking', to: bookingPage, perm: 'ATTENDANCE_RECORD' },
    correctDay: bookingPage && { label: 'Correct invoice amount', hint: 'Opens the booking', to: bookingPage, perm: 'BOOKING_CORRECT_AMOUNT' },
    rate: bookingPage && { label: 'Correct the rate', hint: 'Opens the booking (Rates tab)', to: bookingPage, perm: 'BOOKING_UPDATE_RATE' },
    pauseEtc: bookingPage && { label: 'Pause / resume / terminate', hint: 'Opens the booking', to: bookingPage, perm: 'BOOKING_PAUSE' },
    startDate: bookingPage && { label: 'Change start date', hint: 'Opens the booking', to: bookingPage, perm: 'BOOKING_CHANGE_SCHEDULED_START' },
    quote: c.links?.quote && { label: 'Edit quotation', hint: c.links.quote.estimate_number, to: `/admin/quotations/${c.links.quote.quote_id}`, perm: 'QUOTATION_EDIT' },
    payment: { label: 'Record / edit a payment', hint: 'Opens the client', to: clientPage },
    productInvoice: { label: 'Correct / cancel product invoice', hint: 'Opens invoices', to: '/admin/invoices', perm: 'INVOICE_EDIT_AMOUNT' },
    rental: { label: 'Return / replace unit, refund deposit', hint: 'Opens products & rentals', to: '/admin/products', perm: 'RENTAL_UNIT_RETURN' },
    salesperson: { label: 'Reassign salesperson', hint: 'Opens the client', to: clientPage },
    cash: { label: 'Check cash register session', hint: 'Opens cash register', to: '/admin/cash-register' },
    deactivate: s && { label: 'Deactivate staff', hint: s.full_name, to: `/admin/staff/${s.staff_profile_id}/detail`, perm: 'STAFF_DEACTIVATE', danger: true },
    goodwill: { label: 'Goodwill credit', modal: 'goodwill', perm: 'COMPLAINT_GOODWILL_CREDIT' },
    warn: s && { label: 'Issue staff warning', hint: s.full_name, modal: 'warn', perm: 'STAFF_ISSUE_WARNING' },
    warnInternal: c.links?.internal_staff && { label: 'Warning for office staff', hint: c.links.internal_staff.full_name, modal: 'warnInternal', perm: 'STAFF_ISSUE_WARNING' },
    tech: { label: 'Forward to tech team', modal: 'tech', perm: 'COMPLAINT_RESOLVE' },
  };
  const byCat = {
    STAFF_CONDUCT: ['swap', 'warn', 'deactivate', 'goodwill'],
    SAFETY: ['swap', 'deactivate', 'warn', 'goodwill'],
    STAFF_ATTENDANCE: ['swap', 'attendance', 'revoke', 'warn', 'goodwill'],
    BILLING: ['correctDay', 'revoke', 'payment', 'productInvoice', 'rate', 'goodwill'],
    BOOKING: ['startDate', 'pauseEtc', 'quote', 'rate', 'goodwill'],
    PRODUCT_RENTAL: ['rental', 'productInvoice', 'goodwill'],
    OTHER_SERVICE: ['goodwill'],
    ADMIN_SERVICE: ['warnInternal', 'salesperson', 'cash', 'goodwill'],
    PORTAL: ['tech'],
    OTHER: ['swap', 'payment', 'goodwill'],
  };
  return (byCat[c.category] || []).map((k) => A[k] && { key: k, ...A[k] })
    .filter(Boolean)
    .filter((a) => !a.perm || c.permissions?.[a.perm]);
}

function LinkEditor({ c, onSaved, onCancel }) {
  const [opts, setOpts] = useState(null);
  const [f, setF] = useState({
    booking_id: c.booking_id || '', staff_profile_id: c.staff_profile_id || '', internal_staff_id: c.internal_staff_id || '',
    invoice: c.invoice_kind ? `${c.invoice_kind}:${c.invoice_ref_id}` : '', category: c.category, subcategory: c.subcategory || '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { apiClient.getAdminComplaintLinkOptions(c.client_profile_id).then((r) => setOpts(r.data)).catch(() => setOpts({})); }, [c.client_profile_id]);
  const staff = useMemo(() => {
    const all = opts?.staff || [];
    const list = f.booking_id ? all.filter((s) => s.booking_id === f.booking_id) : all;
    const seen = new Set();
    return list.filter((s) => (seen.has(s.staff_profile_id) ? false : seen.add(s.staff_profile_id)));
  }, [opts, f.booking_id]);
  const save = async () => {
    setBusy(true); setError('');
    try {
      const [kind, id] = f.invoice ? f.invoice.split(':') : [null, null];
      const subs = Object.keys(COMPLAINT_CATEGORIES[f.category]?.subcategories || {});
      await apiClient.updateComplaint(c.complaint_id, {
        category: f.category, subcategory: subs.includes(f.subcategory) ? f.subcategory : (subs[0] || null),
        booking_id: f.booking_id || null, staff_profile_id: f.staff_profile_id || null,
        internal_staff_id: f.internal_staff_id || null, invoice_kind: kind, invoice_ref_id: id,
      });
      onSaved();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  };
  const sel = 'w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm';
  if (!opts) return <Loader2 className="w-4 h-4 animate-spin text-slate-400" />;
  return (
    <div className="space-y-2.5 text-sm">
      <label className="block text-xs text-slate-500">Category
        <select className={sel} value={f.category} onChange={(e) => setF({ ...f, category: e.target.value, subcategory: '' })}>
          {Object.entries(COMPLAINT_CATEGORIES).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
        </select>
      </label>
      {Object.keys(COMPLAINT_CATEGORIES[f.category]?.subcategories || {}).length > 0 && (
        <label className="block text-xs text-slate-500">Type
          <select className={sel} value={f.subcategory} onChange={(e) => setF({ ...f, subcategory: e.target.value })}>
            <option value="">—</option>
            {Object.entries(COMPLAINT_CATEGORIES[f.category].subcategories).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
      )}
      <label className="block text-xs text-slate-500">Booking
        <select className={sel} value={f.booking_id} onChange={(e) => setF({ ...f, booking_id: e.target.value, staff_profile_id: '' })}>
          <option value="">—</option>
          {(opts.bookings || []).map((b) => <option key={b.booking_id} value={b.booking_id}>{b.booking_code} · {b.status}</option>)}
        </select>
      </label>
      <label className="block text-xs text-slate-500">Care staff
        <select className={sel} value={f.staff_profile_id} onChange={(e) => setF({ ...f, staff_profile_id: e.target.value })}>
          <option value="">—</option>
          {staff.map((s) => <option key={s.staff_profile_id} value={s.staff_profile_id}>{s.full_name}{s.staff_code ? ` (${s.staff_code})` : ''}</option>)}
        </select>
      </label>
      <label className="block text-xs text-slate-500">Office staff
        <select className={sel} value={f.internal_staff_id} onChange={(e) => setF({ ...f, internal_staff_id: e.target.value })}>
          <option value="">—</option>
          {(opts.internal_staff || []).map((s) => <option key={s.id} value={s.id}>{s.full_name} · {s.role}</option>)}
        </select>
      </label>
      <label className="block text-xs text-slate-500">Invoice
        <select className={sel} value={f.invoice} onChange={(e) => setF({ ...f, invoice: e.target.value })}>
          <option value="">—</option>
          {(opts.invoices || []).map((i) => <option key={`${i.kind}:${i.id}`} value={`${i.kind}:${i.id}`}>{i.kind === 'DAILY' ? `${i.booking_code} · ${fmtDate(i.service_date)}` : i.invoice_code} · {money(i.amount)}</option>)}
        </select>
      </label>
      {error && <p className="text-xs text-red-600">{error}</p>}
      <div className="flex justify-end gap-2 pt-1">
        <button onClick={onCancel} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs">Cancel</button>
        <button disabled={busy} onClick={save} className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50">Save</button>
      </div>
    </div>
  );
}

export default function AdminComplaintDetailPage() {
  const { id } = useParams();
  const [c, setC] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('all');
  const [mode, setMode] = useState('ADMIN_REPLY');
  const [body, setBody] = useState('');
  const [files, setFiles] = useState([]);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [modal, setModal] = useState(null);
  const [editingLinks, setEditingLinks] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await apiClient.getAdminComplaint(id);
      setC(res.data);
      setError('');
    } catch (err) {
      setError(err.message || 'Could not load complaint.');
    } finally { setLoading(false); }
  }, [id]);
  useEffect(() => { load(); }, [load]);

  // Refresh when the admin comes back from a quick action in another tab.
  useEffect(() => {
    const onFocus = () => load();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [load]);

  const run = async (fn) => {
    setBusy(true); setActionError('');
    try { await fn(); await load(); } catch (err) { setActionError(err.message || 'Something went wrong.'); } finally { setBusy(false); }
  };

  const send = () => run(async () => {
    const fd = new FormData();
    fd.append('kind', mode);
    fd.append('body', body.trim());
    files.forEach((f) => fd.append('files', f));
    await apiClient.addComplaintMessage(c.complaint_id, fd);
    setBody(''); setFiles([]);
  });

  const closeModal = () => setModal(null);
  const doneModal = () => { setModal(null); load(); };

  if (loading) return <AdminLayout><div className="flex justify-center py-20"><Loader2 className="w-6 h-6 animate-spin text-slate-400" /></div></AdminLayout>;
  if (error || !c) {
    return (
      <AdminLayout>
        <Link to="/admin/complaints" className="inline-flex items-center gap-1.5 text-sm text-slate-600"><ArrowLeft className="w-4 h-4" /> Complaints</Link>
        <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"><AlertCircle className="w-4 h-4" /> {error}</div>
      </AdminLayout>
    );
  }

  const p = c.permissions || {};
  const isOpen = OPEN.includes(c.status);
  const st = ADMIN_STATUS[c.status] || ADMIN_STATUS.OPEN;
  const pr = PRIORITY[c.priority] || PRIORITY.NORMAL;
  const quick = buildQuickActions(c);
  const msgs = c.messages.filter((m) => (tab === 'all' ? true : tab === 'client' ? m.kind !== 'INTERNAL_NOTE' : m.kind === 'INTERNAL_NOTE'));
  const s = c.links?.staff;

  return (
    <AdminLayout>
      <Link to="/admin/complaints" className="inline-flex items-center gap-1.5 text-sm text-slate-600 hover:text-slate-900"><ArrowLeft className="w-4 h-4" /> Complaints</Link>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* ── Left: complaint + conversation ── */}
        <div className="lg:col-span-2 space-y-4">
          <div className={`rounded-xl border bg-white p-5 ${c.category === 'SAFETY' ? 'border-red-300' : 'border-slate-200'}`}>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-mono font-semibold text-slate-600">{c.complaint_code}</span>
              <span className={`rounded px-2 py-0.5 font-semibold ${pr.cls}`}>{pr.label}</span>
              <span className={`rounded-full px-2.5 py-0.5 font-semibold ${st.cls}`}>{st.label}</span>
              {c.reopen_count > 0 && <span className="rounded bg-purple-100 px-2 py-0.5 text-purple-700">Reopened ×{c.reopen_count}</span>}
              {isOpen && (
                <span className={`inline-flex items-center gap-1 font-medium ${c.is_overdue ? 'text-red-600' : 'text-slate-500'}`}>
                  <Timer className="w-3.5 h-3.5" /> Reply {c.is_overdue ? 'was due' : 'due'} {dueLabel(c.sla_due_at)}
                </span>
              )}
            </div>
            <h1 className="mt-2 text-xl font-semibold text-slate-900">
              {c.category === 'SAFETY' && <ShieldAlert className="inline w-5 h-5 text-red-600 mr-1.5 -mt-1" />}
              {c.subject}
            </h1>
            <p className="mt-1 text-sm text-slate-500">
              {categoryLabel(c.category)}{c.subcategory && <> › {subcategoryLabel(c.category, c.subcategory)}</>}
              {' · '}{c.source === 'ADMIN_ON_BEHALF' ? `Logged by admin${c.received_via ? ` (${c.received_via.toLowerCase().replace('_', '-')})` : ''}` : 'Client portal'}
              {' · '}{fmtDateTime(c.created_at)}
            </p>
            <div className="mt-4 rounded-lg bg-slate-50 p-4">
              <p className="text-xs font-semibold text-slate-500 mb-1">Client&apos;s complaint</p>
              <p className="whitespace-pre-wrap text-sm text-slate-800">{c.description}</p>
              <Files files={c.attachments} />
            </div>
            {(c.status === 'RESOLVED' || c.status === 'REJECTED' || c.status === 'CLOSED') && (c.resolution_summary || c.rejection_reason) && (
              <div className={`mt-3 rounded-lg p-4 ${c.status === 'REJECTED' ? 'bg-slate-100' : 'bg-emerald-50'}`}>
                <p className="text-xs font-semibold text-slate-600 mb-1">
                  {c.resolution_outcome ? OUTCOME_LABEL[c.resolution_outcome] : 'Outcome'} · {c.resolved_by_name || 'Admin'} · {fmtDateTime(c.resolved_at)}
                  {c.client_satisfied === true && ' · client confirmed'}
                  {c.client_satisfied === false && ' · client was not satisfied'}
                </p>
                <p className="whitespace-pre-wrap text-sm text-slate-800">{c.resolution_summary || c.rejection_reason}</p>
              </div>
            )}
          </div>

          <div className="rounded-xl border border-slate-200 bg-white">
            <div className="flex gap-1 border-b border-slate-100 px-3 pt-2">
              {[['all', 'All'], ['client', 'Client conversation'], ['internal', 'Internal notes']].map(([k, l]) => (
                <button key={k} onClick={() => setTab(k)} className={`px-3 py-2 text-sm font-medium border-b-2 -mb-px ${tab === k ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-500'}`}>{l}</button>
              ))}
            </div>
            <div className="divide-y divide-slate-100">
              {msgs.length === 0 && <p className="p-4 text-sm text-slate-500">Nothing here yet.</p>}
              {msgs.map((m) => (m.kind === 'SYSTEM' ? (
                <div key={m.message_id} className="px-4 py-2 text-xs text-slate-500">● {m.body} · {fmtDateTime(m.created_at)}</div>
              ) : (
                <div key={m.message_id} className={`p-4 ${m.kind === 'INTERNAL_NOTE' ? 'bg-amber-50' : m.kind === 'ADMIN_REPLY' ? 'bg-blue-50/40' : ''}`}>
                  <p className="text-xs text-slate-500">
                    {m.kind === 'INTERNAL_NOTE' && <Lock className="inline w-3 h-3 mr-1 text-amber-700" />}
                    <span className="font-semibold text-slate-700">
                      {m.kind === 'CLIENT_REPLY' ? (c.client?.full_name || 'Client') : m.author_name}
                    </span>
                    {' · '}{m.kind === 'INTERNAL_NOTE' ? 'Internal note' : m.kind === 'ADMIN_REPLY' ? 'Reply to client' : 'Client'}
                    {' · '}{fmtDateTime(m.created_at)}
                  </p>
                  <p className="mt-1 whitespace-pre-wrap text-sm text-slate-800">{m.body}</p>
                  <Files files={m.attachments} />
                </div>
              )))}
            </div>

            {p.COMPLAINT_RESOLVE && c.status !== 'CLOSED' && (
              <div className={`border-t p-3 ${mode === 'INTERNAL_NOTE' ? 'border-amber-200 bg-amber-50' : 'border-slate-100'}`}>
                <div className="mb-2 flex gap-4 text-sm">
                  <label className="inline-flex items-center gap-1.5"><input type="radio" className="accent-blue-600" checked={mode === 'ADMIN_REPLY'} onChange={() => setMode('ADMIN_REPLY')} disabled={!['OPEN', 'IN_REVIEW', 'ESCALATED'].includes(c.status)} /> Reply to client</label>
                  <label className="inline-flex items-center gap-1.5"><input type="radio" className="accent-amber-600" checked={mode === 'INTERNAL_NOTE'} onChange={() => setMode('INTERNAL_NOTE')} /> <Lock className="w-3.5 h-3.5 text-amber-700" /> Internal note</label>
                </div>
                <textarea
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  placeholder={mode === 'INTERNAL_NOTE' ? 'Only admins see this (e.g. staff member’s side of the story)…' : 'The client sees this, signed “VCare Support”…'}
                  className={`w-full min-h-[90px] rounded-lg border px-3 py-2 text-sm focus:outline-none ${mode === 'INTERNAL_NOTE' ? 'border-amber-300 bg-white' : 'border-slate-300'}`}
                />
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    {files.map((f, i) => (
                      <span key={`${f.name}-${i}`} className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-1 text-xs">{f.name}<button onClick={() => setFiles((x) => x.filter((_, j) => j !== i))} aria-label="Remove"><X className="w-3 h-3" /></button></span>
                    ))}
                    {files.length < 5 && (
                      <label className="cursor-pointer rounded-lg p-2 text-slate-500 hover:bg-slate-100" title="Attach files">
                        <Paperclip className="w-4 h-4" />
                        <input type="file" multiple accept="image/*,application/pdf" className="hidden" onChange={(e) => { setFiles((x) => [...x, ...Array.from(e.target.files || [])].slice(0, 5)); e.target.value = ''; }} />
                      </label>
                    )}
                  </div>
                  <button disabled={busy || (!body.trim() && !files.length)} onClick={send} className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 ${mode === 'INTERNAL_NOTE' ? 'bg-amber-600 hover:bg-amber-700' : 'bg-blue-600 hover:bg-blue-700'}`}>
                    {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                    {mode === 'INTERNAL_NOTE' ? 'Save note' : 'Send reply'}
                  </button>
                </div>
              </div>
            )}
          </div>
          {actionError && <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"><AlertCircle className="w-4 h-4" /> {actionError}</div>}
        </div>

        {/* ── Right: context + actions ── */}
        <div className="space-y-4">
          <Panel title="Handling">
            <div className="space-y-3 text-sm">
              <label className="block text-xs text-slate-500">Owner
                <select
                  disabled={!(p.COMPLAINT_ASSIGN || p.COMPLAINT_RESOLVE) || busy}
                  value={c.assigned_to_user_id || ''}
                  onChange={(e) => run(() => apiClient.assignComplaint(c.complaint_id, e.target.value || null))}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
                >
                  <option value="">Unassigned</option>
                  {/* Without COMPLAINT_ASSIGN the backend only accepts self-assignment. */}
                  {(c.admins || []).map((a) => <option key={a.user_id} value={a.user_id}>{a.full_name}{a.is_super_admin ? ' (super-admin)' : ''}</option>)}
                </select>
              </label>
              <label className="block text-xs text-slate-500">Priority
                <select
                  disabled={!p.COMPLAINT_RESOLVE || c.category === 'SAFETY' || busy}
                  value={c.priority}
                  onChange={(e) => run(() => apiClient.updateComplaint(c.complaint_id, { priority: e.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
                >
                  {Object.entries(PRIORITY).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
                </select>
              </label>
              <div className="text-xs text-slate-500">
                <p>Reply due: <span className={`font-medium ${c.is_overdue ? 'text-red-600' : 'text-slate-700'}`}>{fmtDateTime(c.sla_due_at)}</span></p>
                <p>First response: <span className="text-slate-700">{c.first_response_at ? fmtDateTime(c.first_response_at) : '—'}</span></p>
                {c.escalated_to_name && <p>Escalated to: <span className="text-purple-700 font-medium">{c.escalated_to_name}</span></p>}
              </div>
            </div>
          </Panel>

          <Panel title="Client">
            <p className="text-sm font-medium text-slate-900">
              <Link to={`/admin/users/${c.client_profile_id}/detail`} target="_blank" className="hover:text-blue-600 hover:underline">{c.client?.full_name}</Link>
              {c.client?.client_code && <span className="ml-2 font-mono text-xs text-slate-500">{c.client.client_code}</span>}
            </p>
            <p className="text-xs text-slate-500">{c.client?.mobile_number}{c.client?.email && ` · ${c.client.email}`}</p>
            {c.preferred_contact && <p className="text-xs text-slate-500">Prefers: {c.preferred_contact.toLowerCase()}</p>}
            {c.prior_complaints?.length > 0 && (
              <details className="mt-2 text-xs">
                <summary className="cursor-pointer text-blue-700">{c.prior_complaints.length} other complaint{c.prior_complaints.length > 1 ? 's' : ''}</summary>
                <ul className="mt-1 space-y-1">
                  {c.prior_complaints.map((o) => (
                    <li key={o.complaint_id}><Link to={`/admin/complaints/${o.complaint_id}`} className="hover:underline"><span className="font-mono">{o.complaint_code}</span> · {o.subject} · {ADMIN_STATUS[o.status]?.label}</Link></li>
                  ))}
                </ul>
              </details>
            )}
          </Panel>

          <Panel
            title="Linked"
            right={p.COMPLAINT_RESOLVE && !editingLinks && <button onClick={() => setEditingLinks(true)} className="inline-flex items-center gap-1 text-xs text-blue-700 hover:underline"><Pencil className="w-3 h-3" /> Edit</button>}
          >
            {editingLinks ? (
              <LinkEditor c={c} onCancel={() => setEditingLinks(false)} onSaved={() => { setEditingLinks(false); load(); }} />
            ) : (
              <div className="space-y-2.5 text-sm">
                {c.links?.booking && (
                  <p><span className="text-xs text-slate-500 block">Booking</span>
                    <Link to={`/admin/bookings/${c.links.booking.booking_id}/detail`} target="_blank" className="font-medium hover:text-blue-600 hover:underline">{c.links.booking.booking_code}</Link>
                    <span className="text-xs text-slate-500"> · {c.links.booking.service_model} · {c.links.booking.status}{c.links.booking.patient_name && ` · ${c.links.booking.patient_name}`}</span>
                  </p>
                )}
                {s && (
                  <div>
                    <span className="text-xs text-slate-500 block">Care staff</span>
                    <Link to={`/admin/staff/${s.staff_profile_id}/detail`} target="_blank" className="font-medium hover:text-blue-600 hover:underline">{s.full_name}</Link>
                    {s.staff_code && <span className="ml-1 font-mono text-xs text-slate-500">{s.staff_code}</span>}
                    {!s.is_active && <span className="ml-1 rounded bg-slate-200 px-1 text-[10px]">inactive</span>}
                    <p className="text-xs text-slate-600 mt-0.5">
                      {s.avg_rating != null && <><Star className="inline w-3 h-3 text-amber-500 fill-amber-500 -mt-0.5" /> {s.avg_rating} ({s.review_count}) · </>}
                      {s.stats?.total} complaint{s.stats?.total === 1 ? '' : 's'} · {s.stats?.upheld} upheld
                      {s.stats?.warnings > 0 && <> · <span className="text-red-600">{s.stats.warnings} warning{s.stats.warnings > 1 ? 's' : ''} (last: {s.stats.last_warning_level?.toLowerCase()})</span></>}
                    </p>
                  </div>
                )}
                {c.links?.internal_staff && (
                  <div>
                    <span className="text-xs text-slate-500 block">Office staff</span>
                    <Link to={`/admin/internal-staff/${c.links.internal_staff.id}`} target="_blank" className="font-medium hover:text-blue-600 hover:underline">{c.links.internal_staff.full_name}</Link>
                    <span className="text-xs text-slate-500"> · {c.links.internal_staff.role}</span>
                    <p className="text-xs text-slate-600">{c.links.internal_staff.stats?.total} complaints · {c.links.internal_staff.stats?.warnings} warnings</p>
                  </div>
                )}
                {c.links?.invoice && <p><span className="text-xs text-slate-500 block">Invoice</span><span className="font-medium">{c.links.invoice.label}</span><span className="text-xs text-slate-500"> · {money(c.links.invoice.amount)} · {c.links.invoice.status}</span></p>}
                {c.links?.quote && <p><span className="text-xs text-slate-500 block">Quotation</span><Link to={`/admin/quotations/${c.links.quote.quote_id}`} target="_blank" className="font-medium hover:underline">{c.links.quote.estimate_number}</Link></p>}
                {c.links?.rental && <p><span className="text-xs text-slate-500 block">Rental</span><span className="font-medium">{c.links.rental.product_name}</span>{c.links.rental.unit_code && <span className="text-xs text-slate-500"> · {c.links.rental.unit_code}</span>}</p>}
                {c.links?.product && <p><span className="text-xs text-slate-500 block">Product</span><span className="font-medium">{c.links.product.name}</span></p>}
                {!Object.values(c.links || {}).some(Boolean) && <p className="text-slate-500">Nothing linked.</p>}
              </div>
            )}
          </Panel>

          {isOpen && quick.length > 0 && (
            <Panel title="Quick actions">
              <div className="space-y-2">
                {quick.map((a) => (a.to ? (
                  <Link
                    key={a.key}
                    to={withComplaint(a.to, c)}
                    target="_blank"
                    className={`flex items-center justify-between rounded-lg border px-3 py-2 text-sm hover:bg-slate-50 ${a.danger ? 'border-red-200 text-red-700' : 'border-slate-200 text-slate-800'}`}
                  >
                    <span>{a.label}{a.hint && <span className="block text-[11px] text-slate-500">{a.hint}</span>}</span>
                    <ExternalLink className="w-3.5 h-3.5 shrink-0 text-slate-400" />
                  </Link>
                ) : (
                  <button
                    key={a.key}
                    onClick={() => (a.modal === 'tech'
                      ? run(() => apiClient.addComplaintAction(c.complaint_id, { action_type: 'FORWARDED_TO_TECH', summary: 'Forwarded to tech team' }))
                      : setModal(a.modal))}
                    className="flex w-full items-center justify-between rounded-lg border border-slate-200 px-3 py-2 text-left text-sm text-slate-800 hover:bg-slate-50"
                  >
                    <span>{a.label}{a.hint && <span className="block text-[11px] text-slate-500">{a.hint}</span>}</span>
                  </button>
                )))}
                <p className="text-[11px] text-slate-500">Links open in a new tab. Changes you save there are recorded below automatically.</p>
              </div>
            </Panel>
          )}

          <Panel title="Actions taken">
            {c.actions?.length ? (
              <ul className="space-y-2 text-sm">
                {c.actions.map((a) => (
                  <li key={a.action_id} className="flex gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    <span>{a.summary}<span className="block text-[11px] text-slate-500">{a.performed_by_name} · {fmtDateTime(a.created_at)}</span></span>
                  </li>
                ))}
              </ul>
            ) : <p className="text-sm text-slate-500">None yet.</p>}
          </Panel>

          {isOpen && (p.COMPLAINT_RESOLVE || p.COMPLAINT_ESCALATE) && (
            <div className="flex flex-wrap gap-2">
              {p.COMPLAINT_ESCALATE && c.status !== 'ESCALATED' && (
                <button onClick={() => setModal('escalate')} className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-purple-300 px-3 py-2 text-sm font-medium text-purple-700 hover:bg-purple-50"><ArrowUpRight className="w-4 h-4" /> Escalate</button>
              )}
              {p.COMPLAINT_RESOLVE && (
                <>
                  <button onClick={() => setModal('reject')} className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-300 px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"><XCircle className="w-4 h-4" /> Reject</button>
                  <button onClick={() => setModal('resolve')} className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-sm font-semibold text-white hover:bg-emerald-700"><CheckCircle2 className="w-4 h-4" /> Resolve</button>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {modal === 'resolve' && <ResolveModal complaint={c} onClose={closeModal} onDone={doneModal} />}
      {modal === 'reject' && <RejectModal complaint={c} onClose={closeModal} onDone={doneModal} />}
      {modal === 'escalate' && <EscalateModal complaint={c} onClose={closeModal} onDone={doneModal} />}
      {modal === 'goodwill' && <GoodwillModal complaint={c} onClose={closeModal} onDone={doneModal} />}
      {modal === 'warn' && s && (
        <IssueWarningModal kind="care" staffId={s.staff_profile_id} staffName={s.full_name} complaintId={c.complaint_id} complaintCode={c.complaint_code}
          finalCount={s.stats?.last_warning_level === 'FINAL' ? 1 : 0} onClose={closeModal} onDone={doneModal} />
      )}
      {modal === 'warnInternal' && c.links?.internal_staff && (
        <IssueWarningModal kind="internal" staffId={c.links.internal_staff.id} staffName={c.links.internal_staff.full_name} complaintId={c.complaint_id} complaintCode={c.complaint_code}
          finalCount={c.links.internal_staff.stats?.last_warning_level === 'FINAL' ? 1 : 0} onClose={closeModal} onDone={doneModal} />
      )}
    </AdminLayout>
  );
}
