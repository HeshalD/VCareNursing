// Admin Reviews — one page for every review slot (booking × staff member who
// worked it). Shows ongoing and finished bookings with and without reviews,
// and every action: request, add (phone), approve/reject, hide/show, edit,
// delete, raise a complaint from a low rating. See PLAN_staff_review_requests.md.
import React, { useState, useEffect, useCallback } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Star, Eye, EyeOff, Search, X, ChevronLeft, ChevronRight, ChevronDown, ChevronUp,
  Plus, Phone, Check, Loader2, Send, Pencil, Trash2, AlertTriangle, Ban, RotateCw,
} from 'lucide-react';
import AdminLayout from '../components/AdminLayout';
import { ClientLink, StaffLink } from '../components/EntityLinks';
import LogComplaintModal from '../complaints/LogComplaintModal';
import apiClient from '../../../api/api';
import { useAdminAuth } from '../../../context/AdminAuthContext';
import { formatMobileNumber } from '../../../utils/phoneFormat';
import {
  AddReviewModal, ReasonModal, EditReviewModal, RequestReviewsModal,
  StarDisplay, BookingStatusPill,
} from './ReviewModals';
import { fmt, workedRange, inputCls, primaryBtnCls, secondaryBtnCls, iconBtnCls } from './reviewUtils';

const LIMIT = 20;

const STATE_META = {
  NOT_REQUESTED:  { label: 'Not requested',     cls: 'text-slate-600 bg-slate-100 border-slate-200' },
  REQUESTED:      { label: 'Requested',         cls: 'text-blue-700 bg-blue-50 border-blue-200' },
  REQUEST_FAILED: { label: 'Request failed',    cls: 'text-red-700 bg-red-50 border-red-200' },
  PENDING:        { label: 'Awaiting approval', cls: 'text-amber-700 bg-amber-50 border-amber-200' },
  LIVE:           { label: 'Live',              cls: 'text-emerald-700 bg-emerald-50 border-emerald-200' },
  HIDDEN:         { label: 'Hidden',            cls: 'text-slate-500 bg-slate-50 border-slate-200' },
  REJECTED:       { label: 'Rejected',          cls: 'text-red-700 bg-red-50 border-red-200' },
};

// Filter chips across the top, in working order.
const STATE_FILTERS = [
  { key: '', label: 'All', countKey: 'ALL' },
  { key: 'NOT_REQUESTED', label: 'Not requested' },
  { key: 'REQUESTED', label: 'Requested' },
  { key: 'REQUEST_FAILED', label: 'Request failed' },
  { key: 'PENDING', label: 'Awaiting approval' },
  { key: 'LIVE', label: 'Live' },
  { key: 'HIDDEN', label: 'Hidden' },
  { key: 'REJECTED', label: 'Rejected' },
  { key: 'LOW_RATING', label: 'Low rating (≤ 2★)' },
];

const BOOKING_FILTERS = [
  { key: 'all', label: 'All bookings' },
  { key: 'ongoing', label: 'Ongoing' },
  { key: 'completed', label: 'Completed' },
];

const slotKey = (s) => `${s.booking_id}:${s.staff_profile_id}`;
const canBeRequested = (s) => !s.review_id;
const isLowRating = (s) => s.review_id && s.rating <= 2 && s.approval_status !== 'REJECTED';

const StatePill = ({ state }) => {
  const m = STATE_META[state] || STATE_META.NOT_REQUESTED;
  return (
    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap ${m.cls}`}>
      {m.label}
    </span>
  );
};

const SmallBtn = ({ onClick, disabled, title, tone = 'slate', children }) => {
  const tones = {
    slate: 'border-slate-200 text-slate-600 hover:bg-slate-50',
    blue: 'border-blue-200 text-blue-700 hover:bg-blue-50',
    green: 'border-emerald-200 text-emerald-700 hover:bg-emerald-50',
    red: 'border-red-200 text-red-700 hover:bg-red-50',
    amber: 'border-amber-200 text-amber-700 hover:bg-amber-50',
  };
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`inline-flex items-center gap-1 rounded-md border bg-white px-2 py-1 text-xs font-medium whitespace-nowrap transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${tones[tone]}`}
    >
      {children}
    </button>
  );
};

// ─── Expanded row ─────────────────────────────────────────────────────────────

const SlotDetail = ({ slot }) => {
  const [history, setHistory] = useState(null);

  useEffect(() => {
    let alive = true;
    apiClient.getReviewSlotRequests(slot.booking_id, slot.staff_profile_id)
      .then(res => { if (alive) setHistory(res.data || []); })
      .catch(() => { if (alive) setHistory([]); });
    return () => { alive = false; };
  }, [slot.booking_id, slot.staff_profile_id]);

  return (
    <div className="grid gap-4 md:grid-cols-2 px-4 py-4 bg-slate-50/60">
      <div className="flex flex-col gap-2">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Review</p>
        {slot.review_id ? (
          <>
            <div className="flex items-center gap-2">
              <StarDisplay rating={slot.rating} size="w-4 h-4" />
              <span className="text-xs text-slate-500">{slot.review_code}</span>
            </div>
            <p className="text-sm text-slate-700 whitespace-pre-line">
              {slot.review_text || <span className="text-slate-400 italic">Rating only — no comment</span>}
            </p>
            <p className="text-xs text-slate-500">
              {slot.submitted_by_admin
                ? <>Added by {slot.submitted_by_name || 'an admin'} on the client's behalf · {fmt(slot.review_created_at)}</>
                : <>Written by the client · {fmt(slot.review_created_at)}</>}
            </p>
            {slot.approved_at && slot.approval_status === 'APPROVED' && !slot.submitted_by_admin && (
              <p className="text-xs text-slate-500">Approved {fmt(slot.approved_at)}</p>
            )}
            {slot.approval_status === 'REJECTED' && (
              <p className="text-xs text-red-700">Rejected: {slot.rejection_reason || '—'}</p>
            )}
            {slot.edited_at && (
              <p className="text-xs text-slate-500">Edited {fmt(slot.edited_at)}{slot.edit_reason ? ` — ${slot.edit_reason}` : ''}</p>
            )}
            {slot.follow_up_complaint_id && (
              <Link to={`/admin/complaints/${slot.follow_up_complaint_id}`} className="text-xs font-medium text-blue-600 hover:underline">
                Follow-up complaint {slot.follow_up_complaint_code || ''} →
              </Link>
            )}
          </>
        ) : (
          <p className="text-sm text-slate-400">No review yet.</p>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Review requests</p>
        {history === null ? (
          <p className="text-xs text-slate-400 flex items-center gap-1.5"><Loader2 className="w-3 h-3 animate-spin" /> Loading…</p>
        ) : history.length === 0 ? (
          <p className="text-sm text-slate-400">None sent.</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {history.map(h => (
              <li key={h.request_id} className="text-xs text-slate-600">
                <span className={`font-semibold ${h.status === 'FAILED' ? 'text-red-700' : h.status === 'COMPLETED' ? 'text-emerald-700' : 'text-blue-700'}`}>
                  {h.status === 'COMPLETED' ? 'Reviewed' : h.status === 'FAILED' ? 'Failed' : 'Sent'}
                </span>
                {' · '}{fmt(h.sent_at)}{h.sent_by_name ? ` · by ${h.sent_by_name}` : ''}{h.source === 'BULK' ? ' · bulk' : ''}
                {h.error && <span className="block text-red-600">{h.error}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
};

// ─── Page ─────────────────────────────────────────────────────────────────────

const ReviewsBoard = () => {
  const { hasPermission } = useAdminAuth();
  const can = {
    request: hasPermission('REVIEW_SEND_REQUEST'),
    add: hasPermission('REVIEW_ADMIN_CREATE'),
    approve: hasPermission('REVIEW_APPROVE'),
    toggle: hasPermission('REVIEW_TOGGLE_VISIBILITY'),
    edit: hasPermission('REVIEW_EDIT'),
    remove: hasPermission('REVIEW_DELETE'),
    complaint: hasPermission('COMPLAINT_CREATE_ON_BEHALF'),
  };

  const [searchParams] = useSearchParams();
  const initialSearch = searchParams.get('search') || '';

  const [filters, setFilters] = useState({
    page: 1, booking_status: 'all', state: '', search: initialSearch, from: '', to: '',
  });
  const [searchInput, setSearchInput] = useState(initialSearch);
  const [slots, setSlots] = useState([]);
  const [counts, setCounts] = useState({});
  const [pagination, setPagination] = useState({ page: 1, total: 0, pages: 0 });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);

  const [selected, setSelected] = useState(() => new Map()); // slotKey → slot
  const [expanded, setExpanded] = useState(null);
  const [busyKey, setBusyKey] = useState(null);
  const [notice, setNotice] = useState(null); // { tone, text }

  // Modals
  const [addPreset, setAddPreset] = useState(undefined); // undefined = closed, null = blank, object = preset
  const [requestSlots, setRequestSlots] = useState(null);
  const [editSlot, setEditSlot] = useState(null);
  const [reasonAction, setReasonAction] = useState(null); // { kind: 'reject'|'delete', slot }
  const [complaintSlot, setComplaintSlot] = useState(null);

  const reload = useCallback(() => setRefreshKey(k => k + 1), []);

  useEffect(() => {
    let alive = true;
    (async () => {
      setLoading(true);
      setLoadError('');
      try {
        const res = await apiClient.getReviewSlots({ ...filters, limit: LIMIT });
        if (!alive) return;
        setSlots(res.slots || []);
        setCounts(res.counts || {});
        setPagination(res.pagination || { page: 1, total: 0, pages: 0 });
      } catch (err) {
        if (alive) setLoadError(err.message || 'Could not load reviews');
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [filters, refreshKey]);

  const setFilter = (patch) => setFilters(f => ({ ...f, ...patch, page: 1 }));
  const goPage = (p) => setFilters(f => ({ ...f, page: p }));

  const flash = (tone, text) => {
    setNotice({ tone, text });
    setTimeout(() => setNotice(n => (n && n.text === text ? null : n)), 5000);
  };

  const run = async (slot, fn, okText) => {
    setBusyKey(slotKey(slot));
    try {
      await fn();
      if (okText) flash('ok', okText);
      reload();
    } catch (err) {
      flash('error', err.message || 'Something went wrong');
    } finally {
      setBusyKey(null);
    }
  };

  // ── Selection (kept across pages) ──
  const toggleSelect = (slot) => setSelected(prev => {
    const next = new Map(prev);
    const k = slotKey(slot);
    if (next.has(k)) next.delete(k); else next.set(k, slot);
    return next;
  });
  const selectablePage = slots.filter(canBeRequested);
  const allPageSelected = selectablePage.length > 0 && selectablePage.every(s => selected.has(slotKey(s)));
  const toggleSelectPage = () => setSelected(prev => {
    const next = new Map(prev);
    if (allPageSelected) selectablePage.forEach(s => next.delete(slotKey(s)));
    else selectablePage.forEach(s => next.set(slotKey(s), s));
    return next;
  });

  // ── Actions ──
  const approve = (slot) => run(slot, () => apiClient.approveReview(slot.review_id), `Approved ${slot.staff_name}'s review`);
  const toggleVisibility = (slot) => run(
    slot,
    () => apiClient.toggleReviewVisibility(slot.review_id),
    slot.is_visible ? 'Review hidden' : 'Review shown'
  );

  const openAddFor = (slot) => setAddPreset({
    client: { client_profile_id: slot.client_profile_id, full_name: slot.client_name },
    booking: { booking_id: slot.booking_id, booking_code: slot.booking_code, service_type: slot.service_type, start_date: slot.booking_start_date },
    staff: { staff_profile_id: slot.staff_profile_id, full_name: slot.staff_name, staff_code: slot.staff_code },
  });

  const onReasonConfirm = async (reason) => {
    const { kind, slot } = reasonAction;
    if (kind === 'reject') await apiClient.rejectReview(slot.review_id, reason);
    else await apiClient.adminDeleteReview(slot.review_id, reason);
    setReasonAction(null);
    flash('ok', kind === 'reject' ? 'Review rejected' : 'Review deleted — the client can review this staff member again');
    reload();
  };

  const onComplaintCreated = async (data) => {
    const slot = complaintSlot;
    setComplaintSlot(null);
    try {
      if (data?.complaint_id) await apiClient.linkReviewComplaint(slot.review_id, data.complaint_id);
      flash('ok', `Complaint ${data?.complaint_code || ''} logged and linked to the review`);
    } catch (err) {
      flash('error', `Complaint logged, but linking it to the review failed: ${err.message}`);
    }
    reload();
  };

  const renderActions = (slot) => {
    const busy = busyKey === slotKey(slot);
    const out = [];
    switch (slot.slot_state) {
      case 'NOT_REQUESTED':
      case 'REQUESTED':
      case 'REQUEST_FAILED':
        if (can.request) {
          out.push(
            <SmallBtn key="req" tone="blue" disabled={busy || !slot.client_mobile}
              title={!slot.client_mobile ? 'Client has no mobile number' : 'Send a WhatsApp review request'}
              onClick={() => setRequestSlots([slot])}>
              {slot.slot_state === 'NOT_REQUESTED' ? <Send className="w-3 h-3" /> : <RotateCw className="w-3 h-3" />}
              {slot.slot_state === 'NOT_REQUESTED' ? 'Request' : 'Resend'}
            </SmallBtn>
          );
        }
        if (can.add) {
          out.push(
            <SmallBtn key="add" disabled={busy} title="Add a review from phone feedback" onClick={() => openAddFor(slot)}>
              <Phone className="w-3 h-3" /> Add
            </SmallBtn>
          );
        }
        break;
      case 'PENDING':
        if (can.approve) {
          out.push(
            <SmallBtn key="ok" tone="green" disabled={busy} title="Approve — the review goes public" onClick={() => approve(slot)}>
              {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />} Approve
            </SmallBtn>,
            <SmallBtn key="no" tone="red" disabled={busy} title="Reject — the review never goes public" onClick={() => setReasonAction({ kind: 'reject', slot })}>
              <Ban className="w-3 h-3" /> Reject
            </SmallBtn>
          );
        }
        break;
      case 'LIVE':
      case 'HIDDEN':
        if (can.toggle) {
          out.push(
            <button key="vis" type="button" onClick={() => toggleVisibility(slot)} disabled={busy}
              title={slot.is_visible ? 'Hide from public' : 'Show publicly'} className={iconBtnCls}>
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : slot.is_visible ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            </button>
          );
        }
        break;
      default:
        break;
    }

    if (slot.review_id) {
      if (isLowRating(slot) && can.complaint && !slot.follow_up_complaint_id) {
        out.push(
          <SmallBtn key="cmp" tone="amber" disabled={busy} title="Log a complaint from this low rating" onClick={() => setComplaintSlot(slot)}>
            <AlertTriangle className="w-3 h-3" /> Complaint
          </SmallBtn>
        );
      }
      if (can.edit) {
        out.push(
          <button key="edit" type="button" onClick={() => setEditSlot(slot)} disabled={busy} title="Edit review" className={iconBtnCls}>
            <Pencil className="w-3.5 h-3.5" />
          </button>
        );
      }
      if (can.remove) {
        out.push(
          <button key="del" type="button" onClick={() => setReasonAction({ kind: 'delete', slot })} disabled={busy} title="Delete review" className={iconBtnCls}>
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        );
      }
    }
    return out;
  };

  const selectedList = [...selected.values()];

  return (
    <>
      {/* State filter chips with counts */}
      <div className="flex flex-wrap gap-2 mb-4">
        {STATE_FILTERS.map(f => {
          const active = filters.state === f.key;
          const n = counts[f.countKey || f.key] ?? 0;
          const attention = (f.key === 'PENDING' || f.key === 'LOW_RATING' || f.key === 'REQUEST_FAILED') && n > 0;
          return (
            <button
              key={f.key || 'all'}
              onClick={() => setFilter({ state: f.key })}
              className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors ${
                active ? 'border-blue-300 bg-blue-50 text-blue-800' : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
              }`}
            >
              {f.label}
              <span className={`rounded-full px-1.5 py-0.5 text-[10px] ${
                attention ? 'bg-amber-100 text-amber-800' : active ? 'bg-blue-100 text-blue-800' : 'bg-slate-100 text-slate-600'
              }`}>{n}</span>
            </button>
          );
        })}
      </div>

      {/* Toolbar */}
      <div className="flex flex-col lg:flex-row lg:items-center gap-3 mb-4">
        <div className="flex gap-0.5 bg-slate-100 rounded-lg p-1 w-fit">
          {BOOKING_FILTERS.map(opt => (
            <button
              key={opt.key}
              onClick={() => setFilter({ booking_status: opt.key })}
              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-all ${
                filters.booking_status === opt.key ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <form
          onSubmit={(e) => { e.preventDefault(); setFilter({ search: searchInput.trim() }); }}
          className="flex items-center gap-2"
        >
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchInput}
              onChange={e => setSearchInput(e.target.value)}
              placeholder="Client, staff, booking code, phone…"
              className={`${inputCls} w-64`}
            />
            {searchInput && (
              <button type="button" onClick={() => { setSearchInput(''); setFilter({ search: '' }); }}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600">
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          <button type="submit" className={primaryBtnCls}>Search</button>
        </form>

        <div className="flex items-center gap-1.5 text-xs text-slate-500">
          <span>Booking start</span>
          <input type="date" value={filters.from} onChange={e => setFilter({ from: e.target.value })}
            className="rounded-lg border border-slate-200 px-2 py-1 text-xs" />
          <span>–</span>
          <input type="date" value={filters.to} onChange={e => setFilter({ to: e.target.value })}
            className="rounded-lg border border-slate-200 px-2 py-1 text-xs" />
        </div>

        <div className="flex items-center gap-2 lg:ml-auto">
          {can.request && selected.size > 0 && (
            <>
              <button onClick={() => setSelected(new Map())} className={secondaryBtnCls}>Clear ({selected.size})</button>
              <button onClick={() => setRequestSlots(selectedList)} className={primaryBtnCls}>
                <Send className="w-3.5 h-3.5" /> Send requests ({selected.size})
              </button>
            </>
          )}
          {can.add && (
            <button onClick={() => setAddPreset(null)} className={primaryBtnCls}>
              <Plus className="w-3.5 h-3.5" /> Add Review
            </button>
          )}
        </div>
      </div>

      {notice && (
        <div className={`mb-3 flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
          notice.tone === 'error' ? 'border-red-200 bg-red-50 text-red-700' : 'border-emerald-200 bg-emerald-50 text-emerald-700'
        }`}>
          <span>{notice.text}</span>
          <button onClick={() => setNotice(null)}><X className="w-3.5 h-3.5" /></button>
        </div>
      )}

      {/* Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {loading && slots.length === 0 ? (
          <div className="flex items-center justify-center h-48 text-sm text-slate-400 gap-2">
            <Loader2 className="w-4 h-4 animate-spin" /> Loading…
          </div>
        ) : loadError ? (
          <div className="flex items-center justify-center h-48 text-sm text-red-600">{loadError}</div>
        ) : slots.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-48 gap-2">
            <Star className="w-8 h-8 text-slate-200" />
            <p className="text-sm text-slate-400">Nothing matches these filters.</p>
          </div>
        ) : (
          <div className={`overflow-x-auto ${loading ? 'opacity-60' : ''}`}>
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50">
                  <th className="px-3 py-3 w-8">
                    {can.request && selectablePage.length > 0 && (
                      <input type="checkbox" checked={allPageSelected} onChange={toggleSelectPage} title="Select all on this page that can be requested" />
                    )}
                  </th>
                  {['Booking', 'Client', 'Staff', 'Status', 'Rating', 'Last request', ''].map(h => (
                    <th key={h} className="text-left px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide whitespace-nowrap">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {slots.map(s => {
                  const k = slotKey(s);
                  const open = expanded === k;
                  return (
                    <React.Fragment key={k}>
                      <tr className={`hover:bg-slate-50 transition-colors ${s.slot_state === 'HIDDEN' || s.slot_state === 'REJECTED' ? 'opacity-70' : ''}`}>
                        <td className="px-3 py-3 align-top">
                          {can.request && canBeRequested(s) && (
                            <input type="checkbox" checked={selected.has(k)} onChange={() => toggleSelect(s)} />
                          )}
                        </td>
                        <td className="px-3 py-3 align-top whitespace-nowrap">
                          <Link to={`/admin/bookings/${s.booking_id}/detail`} className="font-semibold text-blue-600 hover:underline">
                            {s.booking_code || 'Booking'}
                          </Link>
                          <div className="mt-1 flex items-center gap-1.5">
                            <BookingStatusPill status={s.booking_status} />
                            <span className="text-xs text-slate-400">{s.service_type}</span>
                          </div>
                        </td>
                        <td className="px-3 py-3 align-top whitespace-nowrap">
                          <ClientLink id={s.client_profile_id}><span className="font-medium text-slate-900">{s.client_name || '—'}</span></ClientLink>
                          <p className="text-xs text-slate-400">{formatMobileNumber(s.client_mobile) || 'No mobile'}</p>
                        </td>
                        <td className="px-3 py-3 align-top whitespace-nowrap">
                          <StaffLink id={s.staff_profile_id}><span className="font-medium text-slate-800">{s.staff_name}</span></StaffLink>
                          {s.staff_code && <span className="ml-1 text-xs font-bold text-black">{s.staff_code}</span>}
                          <p className="text-xs text-slate-400">worked {workedRange(s.worked_from, s.worked_to) || '—'}</p>
                        </td>
                        <td className="px-3 py-3 align-top">
                          <div className="flex flex-col items-start gap-1">
                            <StatePill state={s.slot_state} />
                            {s.submitted_by_admin && (
                              <span title={`Added by ${s.submitted_by_name || 'an admin'} on the client's behalf`}
                                className="inline-flex items-center gap-1 text-[10px] font-medium text-blue-600">
                                <Phone className="w-2.5 h-2.5" /> by admin
                              </span>
                            )}
                            {s.edited_at && <span className="text-[10px] font-medium text-slate-500">Edited</span>}
                          </div>
                        </td>
                        <td className="px-3 py-3 align-top">
                          {s.review_id ? (
                            <div className="flex flex-col gap-0.5">
                              <StarDisplay rating={s.rating} />
                              <span className={`text-xs ${isLowRating(s) ? 'font-semibold text-red-600' : 'text-slate-400'}`}>
                                {s.rating}/5{isLowRating(s) && !s.follow_up_complaint_id ? ' · follow up' : ''}
                              </span>
                              {s.follow_up_complaint_id && (
                                <Link to={`/admin/complaints/${s.follow_up_complaint_id}`} className="text-[11px] text-blue-600 hover:underline">
                                  {s.follow_up_complaint_code || 'Complaint'}
                                </Link>
                              )}
                            </div>
                          ) : <span className="text-xs text-slate-300">—</span>}
                        </td>
                        <td className="px-3 py-3 align-top whitespace-nowrap text-xs text-slate-500">
                          {s.last_request_at ? (
                            <>
                              <span className={s.last_request_status === 'FAILED' ? 'text-red-600' : ''}>
                                {s.last_request_status === 'FAILED' ? 'Failed' : 'Sent'} {fmt(s.last_request_at)}
                              </span>
                              {s.request_count > 1 && <span className="block text-slate-400">{s.request_count} sends</span>}
                              {s.last_request_status === 'FAILED' && s.last_request_error && (
                                <span className="block max-w-[12rem] truncate text-red-500" title={s.last_request_error}>{s.last_request_error}</span>
                              )}
                            </>
                          ) : <span className="text-slate-300">—</span>}
                        </td>
                        <td className="px-3 py-3 align-top">
                          <div className="flex items-center justify-end gap-1.5 flex-wrap">
                            {renderActions(s)}
                            <button type="button" onClick={() => setExpanded(open ? null : k)} className={iconBtnCls} title={open ? 'Hide details' : 'Show details'}>
                              {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                            </button>
                          </div>
                        </td>
                      </tr>
                      {open && (
                        <tr>
                          <td colSpan={8} className="p-0 border-t border-slate-100">
                            <SlotDetail slot={s} />
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {slots.length > 0 && (
          <div className="border-t border-slate-100 px-4 py-2.5 text-xs text-slate-400">
            Showing {((pagination.page - 1) * LIMIT) + 1}–{Math.min(pagination.page * LIMIT, pagination.total)} of {pagination.total} staff-on-booking rows
          </div>
        )}
      </div>

      {pagination.pages > 1 && (
        <div className="flex items-center justify-end gap-1 mt-3">
          <button onClick={() => goPage(pagination.page - 1)} disabled={pagination.page <= 1 || loading}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed">
            <ChevronLeft className="w-3.5 h-3.5" /> Prev
          </button>
          <span className="px-2 text-xs text-slate-500">{pagination.page} / {pagination.pages}</span>
          <button onClick={() => goPage(pagination.page + 1)} disabled={pagination.page >= pagination.pages || loading}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed">
            Next <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Modals */}
      {addPreset !== undefined && (
        <AddReviewModal
          preset={addPreset}
          onClose={() => setAddPreset(undefined)}
          onCreated={() => { setAddPreset(undefined); flash('ok', 'Review added'); reload(); }}
        />
      )}
      {requestSlots && (
        <RequestReviewsModal
          slots={requestSlots}
          onClose={() => setRequestSlots(null)}
          onDone={() => {
            // Drop sent rows from the selection; keep the rest for a retry.
            setSelected(prev => {
              const next = new Map(prev);
              requestSlots.forEach(s => next.delete(slotKey(s)));
              return next;
            });
            setRequestSlots(null);
            reload();
          }}
        />
      )}
      {editSlot && (
        <EditReviewModal
          slot={editSlot}
          onClose={() => setEditSlot(null)}
          onSaved={() => { setEditSlot(null); flash('ok', 'Review updated'); reload(); }}
        />
      )}
      {reasonAction && (
        <ReasonModal
          title={reasonAction.kind === 'reject' ? 'Reject review' : 'Delete review'}
          description={reasonAction.kind === 'reject'
            ? `${reasonAction.slot.staff_name}'s review from ${reasonAction.slot.client_name} will never be shown publicly.`
            : `The review is removed and ${reasonAction.slot.client_name} can review ${reasonAction.slot.staff_name} again. The record is kept in the activity log.`}
          confirmLabel={reasonAction.kind === 'reject' ? 'Reject' : 'Delete'}
          danger
          onConfirm={onReasonConfirm}
          onClose={() => setReasonAction(null)}
        />
      )}
      {complaintSlot && (
        <LogComplaintModal
          client={{ client_profile_id: complaintSlot.client_profile_id, full_name: complaintSlot.client_name, client_code: complaintSlot.client_code }}
          initial={{
            booking_id: complaintSlot.booking_id,
            staff_profile_id: complaintSlot.staff_profile_id,
            subject: `Low rating (${complaintSlot.rating}★) for ${complaintSlot.staff_name}`.slice(0, 200),
            description: `Raised from review ${complaintSlot.review_code || ''} on booking ${complaintSlot.booking_code || ''}.\n\n${
              complaintSlot.review_text ? `Client wrote: "${complaintSlot.review_text}"` : 'The client left a rating without a comment.'
            }`,
          }}
          onClose={() => setComplaintSlot(null)}
          onCreated={onComplaintCreated}
        />
      )}
    </>
  );
};

const AdminReviewsPage = () => (
  <AdminLayout
    title="Staff Reviews"
    subtitle="Every staff member on every ongoing or finished booking — request, approve and manage reviews"
  >
    <ReviewsBoard />
  </AdminLayout>
);

export default AdminReviewsPage;
