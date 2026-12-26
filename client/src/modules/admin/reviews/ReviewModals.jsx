// Pop-ups used by the admin Reviews page: the 4-step "Add Review" picker,
// reject/delete reason prompt, edit review, and bulk review requests.
import React, { useState, useEffect } from 'react';
import {
  Star, Search, X, BookOpen, Phone, Check, Loader2, User, UserCheck, Mars, Venus,
  Calendar, MapPin, Users, Wallet, Send, AlertCircle,
} from 'lucide-react';
import apiClient from '../../../api/api';
import { formatMobileNumber } from '../../../utils/phoneFormat';

import {
  fmt, humanize, workedRange, money,
  inputCls, plainInputCls, primaryBtnCls, secondaryBtnCls, iconBtnCls,
} from './reviewUtils';

export const StarDisplay = ({ rating, size = 'w-3.5 h-3.5' }) => (
  <div className="flex gap-0.5">
    {[1, 2, 3, 4, 5].map(n => (
      <Star key={n} className={`${size} ${n <= rating ? 'fill-amber-400 text-amber-400' : 'text-slate-200'}`} />
    ))}
  </div>
);

const StarPicker = ({ value, onChange }) => (
  <div className="flex gap-1">
    {[1, 2, 3, 4, 5].map(n => (
      <button key={n} type="button" onClick={() => onChange(n)} className="p-0.5">
        <Star className={`w-6 h-6 ${n <= value ? 'fill-amber-400 text-amber-400' : 'text-slate-200'}`} />
      </button>
    ))}
  </div>
);

const GenderBadge = ({ gender }) => {
  if (!gender) return null;
  const g = String(gender).toUpperCase();
  if (g === 'MALE') {
    return (
      <span title="Male" className="inline-flex items-center gap-0.5 text-[10px] font-medium text-blue-600 bg-blue-50 border border-blue-200 rounded-full px-1.5 py-0.5">
        <Mars className="w-2.5 h-2.5" /> M
      </span>
    );
  }
  if (g === 'FEMALE') {
    return (
      <span title="Female" className="inline-flex items-center gap-0.5 text-[10px] font-medium text-pink-600 bg-pink-50 border border-pink-200 rounded-full px-1.5 py-0.5">
        <Venus className="w-2.5 h-2.5" /> F
      </span>
    );
  }
  return (
    <span title={humanize(gender)} className="inline-flex items-center gap-0.5 text-[10px] font-medium text-slate-500 bg-slate-100 border border-slate-200 rounded-full px-1.5 py-0.5">
      {humanize(gender)}
    </span>
  );
};

const BOOKING_STATUS_CLS = {
  ACTIVE: 'text-emerald-700 bg-emerald-50 border-emerald-200',
  PAUSED: 'text-amber-700 bg-amber-50 border-amber-200',
  COMPLETED: 'text-blue-700 bg-blue-50 border-blue-200',
  TERMINATED: 'text-slate-600 bg-slate-100 border-slate-200',
  CANCELLED: 'text-red-700 bg-red-50 border-red-200',
  PENDING: 'text-amber-700 bg-amber-50 border-amber-200',
};

export const BookingStatusPill = ({ status }) => (
  <span className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
    BOOKING_STATUS_CLS[String(status || '').toUpperCase()] || 'text-slate-600 bg-slate-100 border-slate-200'
  }`}>
    {status || '—'}
  </span>
);

const DetailRow = ({ icon: Icon, children }) => (
  <p className="flex items-start gap-1.5 text-xs text-slate-500">
    <Icon className="w-3 h-3 mt-0.5 flex-shrink-0 text-slate-400" />
    <span className="min-w-0">{children}</span>
  </p>
);

const ModalShell = ({ title, icon: Icon, onClose, children, width = 'max-w-lg' }) => (
  <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
    <div className={`bg-white rounded-2xl w-full ${width} shadow-2xl overflow-hidden`}>
      <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100">
        <div className="flex items-center gap-2">
          {Icon && <Icon className="w-4 h-4 text-slate-500" />}
          <p className="text-sm font-semibold text-slate-900">{title}</p>
        </div>
        <button onClick={onClose} className={iconBtnCls}><X className="w-4 h-4" /></button>
      </div>
      {children}
    </div>
  </div>
);

const ErrorBox = ({ children }) => (
  <div className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-xs text-red-700">
    <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" /> {children}
  </div>
);

// ─── Add Review Modal ─────────────────────────────────────────────────────────
// Logs a review on a client's behalf (e.g. phone feedback). 4 steps: client →
// booking → staff who worked it → rating. `preset` ({ client, booking, staff })
// jumps straight to the rating step when opened from a row.

const STEP_CLIENT = 'client';
const STEP_BOOKING = 'booking';
const STEP_STAFF = 'staff';
const STEP_DETAILS = 'details';

const StepCrumb = ({ label, value, onChange, active }) => (
  <button
    type="button"
    onClick={onChange}
    disabled={!onChange}
    className={`text-left px-2.5 py-1.5 rounded-lg border text-xs transition-colors ${
      active ? 'border-blue-200 bg-blue-50' : 'border-slate-200 bg-slate-50 hover:bg-slate-100'
    } ${!onChange ? 'cursor-default' : ''}`}
  >
    <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">{label}</p>
    <p className="font-medium text-slate-800 truncate max-w-[9rem]">{value}</p>
  </button>
);

export const AddReviewModal = ({ onClose, onCreated, preset = null }) => {
  const [step, setStep] = useState(preset ? STEP_DETAILS : STEP_CLIENT);

  const [clientSearch, setClientSearch] = useState('');
  const [clientResults, setClientResults] = useState([]);
  const [clientsLoading, setClientsLoading] = useState(false);
  const [selectedClient, setSelectedClient] = useState(preset?.client || null);

  const [bookings, setBookings] = useState([]);
  const [bookingsLoading, setBookingsLoading] = useState(false);
  const [bookingFilter, setBookingFilter] = useState('');
  const [selectedBooking, setSelectedBooking] = useState(preset?.booking || null);

  const [staffList, setStaffList] = useState([]);
  const [staffLoading, setStaffLoading] = useState(false);
  const [selectedStaff, setSelectedStaff] = useState(preset?.staff || null);

  const [rating, setRating] = useState(0);
  const [reviewText, setReviewText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!clientSearch.trim()) { setClientResults([]); setClientsLoading(false); return; }
    setClientsLoading(true);
    const t = setTimeout(() => {
      apiClient.getAllClients({ search: clientSearch.trim(), limit: 20 })
        .then(res => setClientResults(res?.data || []))
        .catch(() => setClientResults([]))
        .finally(() => setClientsLoading(false));
    }, 300);
    return () => clearTimeout(t);
  }, [clientSearch]);

  const loadBookings = (client) => {
    setBookings([]);
    setBookingsLoading(true);
    apiClient.getClientBookingsForAdmin(client.client_profile_id)
      .then(res => setBookings(res?.data || []))
      .catch(() => setBookings([]))
      .finally(() => setBookingsLoading(false));
  };

  const loadStaff = (booking) => {
    setStaffList([]);
    setStaffLoading(true);
    apiClient.getBookingStaffForReview(booking.booking_id)
      .then(res => setStaffList(res?.data || []))
      .catch(() => setStaffList([]))
      .finally(() => setStaffLoading(false));
  };

  const chooseClient = (client) => {
    setSelectedClient(client);
    setSelectedBooking(null);
    setSelectedStaff(null);
    setBookingFilter('');
    setStep(STEP_BOOKING);
    loadBookings(client);
  };

  const chooseBooking = (booking) => {
    setSelectedBooking(booking);
    setSelectedStaff(null);
    setStep(STEP_STAFF);
    loadStaff(booking);
  };

  const chooseStaff = (staff) => {
    setSelectedStaff(staff);
    setStep(STEP_DETAILS);
  };

  const goToClientStep = () => setStep(STEP_CLIENT);
  const goToBookingStep = () => {
    if (!selectedClient) return;
    if (!bookings.length) loadBookings(selectedClient);
    setStep(STEP_BOOKING);
  };
  const goToStaffStep = () => {
    if (!selectedBooking) return;
    if (!staffList.length) loadStaff(selectedBooking);
    setStep(STEP_STAFF);
  };

  const filteredBookings = bookingFilter.trim()
    ? bookings.filter(b =>
        `${b.booking_code || ''} ${b.service_type || ''} ${b.service_model || ''} ${b.service_mode || ''} ${b.status || ''} ${b.patient_name || ''}`
          .toLowerCase().includes(bookingFilter.trim().toLowerCase())
      )
    : bookings;

  const handleSubmit = async () => {
    if (!selectedClient || !selectedBooking || !selectedStaff || rating === 0) return;
    setSubmitting(true);
    setError('');
    try {
      const res = await apiClient.adminCreateReview({
        client_id: selectedClient.client_profile_id,
        booking_id: selectedBooking.booking_id,
        staff_profile_id: selectedStaff.staff_profile_id,
        rating,
        review_text: reviewText.trim(),
      });
      onCreated(res.review);
    } catch (err) {
      setError(err.message || 'Failed to create review');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalShell title="Add Review on Behalf of Client" icon={Phone} onClose={onClose}>
      {(selectedClient || selectedBooking || selectedStaff) && (
        <div className="flex items-center gap-2 px-6 pt-4 flex-wrap">
          {selectedClient && (
            <StepCrumb
              label="Client"
              value={selectedClient.honorific ? `${selectedClient.honorific} ${selectedClient.full_name}` : selectedClient.full_name}
              active={step === STEP_CLIENT}
              onChange={goToClientStep}
            />
          )}
          {selectedBooking && (
            <StepCrumb
              label="Booking"
              value={selectedBooking.booking_code || `${selectedBooking.service_type || 'Booking'} · ${fmt(selectedBooking.start_date)}`}
              active={step === STEP_BOOKING}
              onChange={goToBookingStep}
            />
          )}
          {selectedStaff && (
            <StepCrumb
              label="Staff"
              value={<>{selectedStaff.full_name}{selectedStaff.staff_code ? <> · <strong className="font-bold text-black">{selectedStaff.staff_code}</strong></> : ''}</>}
              active={step === STEP_STAFF || step === STEP_DETAILS}
              onChange={goToStaffStep}
            />
          )}
        </div>
      )}

      <div className="px-6 py-5 flex flex-col gap-4">
        {error && <ErrorBox>{error}</ErrorBox>}

        {step === STEP_CLIENT && (
          <div>
            <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5">Search Client</label>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                autoFocus
                value={clientSearch}
                onChange={e => setClientSearch(e.target.value)}
                placeholder="Name, mobile, or client code…"
                className={inputCls}
              />
            </div>
            <div className="mt-2 border border-slate-200 rounded-lg max-h-64 overflow-y-auto divide-y divide-slate-100">
              {clientsLoading ? (
                <div className="flex items-center justify-center py-6 text-xs text-slate-400 gap-2">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" /> Searching…
                </div>
              ) : !clientSearch.trim() ? (
                <p className="text-xs text-slate-400 text-center py-6">Type to search for a client…</p>
              ) : clientResults.length === 0 ? (
                <p className="text-xs text-slate-400 text-center py-6">No clients found.</p>
              ) : (
                clientResults.map(c => (
                  <button
                    key={c.client_profile_id}
                    type="button"
                    onClick={() => chooseClient(c)}
                    className="w-full text-left px-3 py-2.5 hover:bg-slate-50 transition-colors flex items-center gap-2.5"
                  >
                    <div className="w-7 h-7 rounded-full bg-slate-200 flex items-center justify-center flex-shrink-0">
                      <User className="w-3.5 h-3.5 text-slate-500" />
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-slate-900 truncate">{c.honorific ? `${c.honorific} ` : ''}{c.full_name}</p>
                      <p className="text-xs text-slate-500 truncate">{formatMobileNumber(c.mobile_number) || c.email || '—'}</p>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        {step === STEP_BOOKING && selectedClient && (
          <div>
            <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5">
              Booking · most recent first
            </label>
            <div className="relative mb-2">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={bookingFilter}
                onChange={e => setBookingFilter(e.target.value)}
                placeholder="Filter by service or status…"
                className={inputCls}
              />
            </div>
            <div className="border border-slate-200 rounded-lg max-h-[26rem] overflow-y-auto divide-y divide-slate-100">
              {bookingsLoading ? (
                <div className="flex items-center justify-center py-6 text-xs text-slate-400 gap-2">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading bookings…
                </div>
              ) : filteredBookings.length === 0 ? (
                <p className="text-xs text-slate-400 text-center py-6">No bookings found for this client.</p>
              ) : (
                filteredBookings.map(b => (
                  <button
                    key={b.booking_id}
                    type="button"
                    onClick={() => chooseBooking(b)}
                    className="w-full text-left px-3 py-3 hover:bg-slate-50 transition-colors flex items-start gap-2.5"
                  >
                    <div className="w-7 h-7 rounded-full bg-slate-200 flex items-center justify-center flex-shrink-0 mt-0.5">
                      <BookOpen className="w-3.5 h-3.5 text-slate-500" />
                    </div>
                    <div className="min-w-0 flex-1 flex flex-col gap-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-semibold text-slate-900">{b.booking_code || 'Booking'}</span>
                        <BookingStatusPill status={b.status} />
                      </div>
                      <p className="text-xs text-slate-600 truncate">
                        {b.service_type || 'Service'}
                        {b.service_model && <span className="text-slate-400"> · {humanize(b.service_model)}</span>}
                        {b.service_mode && <span className="text-slate-400"> · {humanize(b.service_mode)}</span>}
                      </p>
                      {b.patient_name && (
                        <DetailRow icon={User}>
                          {b.patient_name}
                          {b.patient_age ? `, ${b.patient_age} yrs` : ''}
                          {b.patient_gender ? ` · ${humanize(b.patient_gender)}` : ''}
                          {b.relationship_to_client ? ` · ${humanize(b.relationship_to_client)}` : ''}
                        </DetailRow>
                      )}
                      <DetailRow icon={Calendar}>
                        {fmt(b.start_date)}
                        {(b.actual_end_time || b.scheduled_end_time) &&
                          ` → ${fmt(b.actual_end_time || b.scheduled_end_time)}${b.actual_end_time ? '' : ' (scheduled)'}`}
                      </DetailRow>
                      {b.residential_address && (
                        <DetailRow icon={MapPin}>
                          <span className="line-clamp-1">{b.residential_address}</span>
                        </DetailRow>
                      )}
                      <DetailRow icon={Users}>
                        {b.assigned_staff_name
                          ? <>{b.assigned_staff_name}{b.assigned_staff_code ? <> (<strong className="font-bold text-black">{b.assigned_staff_code}</strong>)</> : ''}</>
                          : 'No lead staff assigned'}
                        {Number(b.staff_count) > 0 && (
                          <span className="text-slate-400"> · {b.staff_count} staff on booking</span>
                        )}
                      </DetailRow>
                      {(money(b.daily_rate) || money(b.amount_quotated) || money(b.amount_paid)) && (
                        <DetailRow icon={Wallet}>
                          {money(b.daily_rate) && <>{money(b.daily_rate)}/day</>}
                          {money(b.amount_quotated) && <span className="text-slate-400"> · Quoted {money(b.amount_quotated)}</span>}
                          {money(b.amount_paid) && <span className="text-slate-400"> · Paid {money(b.amount_paid)}</span>}
                        </DetailRow>
                      )}
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        {step === STEP_STAFF && selectedBooking && (
          <div>
            <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5">
              Staff who worked this booking
            </label>
            <div className="border border-slate-200 rounded-lg max-h-64 overflow-y-auto divide-y divide-slate-100">
              {staffLoading ? (
                <div className="flex items-center justify-center py-6 text-xs text-slate-400 gap-2">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading staff…
                </div>
              ) : staffList.length === 0 ? (
                <p className="text-xs text-slate-400 text-center py-6">No staff found for this booking.</p>
              ) : (
                staffList.map(s => (
                  <button
                    key={s.staff_profile_id}
                    type="button"
                    onClick={() => chooseStaff(s)}
                    disabled={s.already_reviewed}
                    className="w-full text-left px-3 py-2.5 hover:bg-slate-50 transition-colors flex items-center gap-2.5 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-white"
                  >
                    <div className="w-7 h-7 rounded-full bg-slate-200 flex items-center justify-center flex-shrink-0">
                      <UserCheck className="w-3.5 h-3.5 text-slate-500" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <p className="text-sm font-medium text-slate-900 truncate">{s.full_name}</p>
                        <GenderBadge gender={s.gender} />
                        {s.already_reviewed && (
                          <span className="text-[10px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-full px-1.5 py-0.5">Reviewed</span>
                        )}
                      </div>
                      <p className="text-xs text-slate-500 truncate">
                        {s.staff_code && <span className="font-bold text-sm text-black">{s.staff_code}</span>}
                        {s.staff_code && ' · '}
                        {s.designation || 'Staff'}
                        {s.worked_from && <span className="text-slate-400"> · worked {workedRange(s.worked_from, s.worked_to)}</span>}
                      </p>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        {step === STEP_DETAILS && selectedStaff && (
          <>
            <div>
              <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5">Rating</label>
              <StarPicker value={rating} onChange={setRating} />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5">
                Review <span className="normal-case font-normal text-slate-400">(optional)</span>
              </label>
              <textarea
                rows={4}
                value={reviewText}
                onChange={e => setReviewText(e.target.value)}
                placeholder="What the client said over the phone…"
                className={`${plainInputCls} resize-y`}
              />
            </div>
            <p className="text-xs text-slate-400">Reviews you add here go live straight away — they don't need approval.</p>
            <div className="flex gap-2 pt-1">
              <button onClick={onClose} className={`${secondaryBtnCls} flex-1`}>Cancel</button>
              <button
                onClick={handleSubmit}
                disabled={rating === 0 || submitting}
                className={`${primaryBtnCls} flex-1 justify-center`}
              >
                {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                {submitting ? 'Submitting…' : 'Submit Review'}
              </button>
            </div>
          </>
        )}

        {step !== STEP_DETAILS && (
          <button onClick={onClose} className={secondaryBtnCls}>Cancel</button>
        )}
      </div>
    </ModalShell>
  );
};

// ─── Reason prompt (reject / delete) ──────────────────────────────────────────

export const ReasonModal = ({ title, description, confirmLabel, danger = false, onConfirm, onClose }) => {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async () => {
    if (!reason.trim()) return;
    setBusy(true);
    setError('');
    try {
      await onConfirm(reason.trim());
    } catch (err) {
      setError(err.message || 'Something went wrong');
      setBusy(false);
    }
  };

  return (
    <ModalShell title={title} onClose={onClose} width="max-w-md">
      <div className="px-6 py-5 flex flex-col gap-4">
        {description && <p className="text-sm text-slate-600">{description}</p>}
        {error && <ErrorBox>{error}</ErrorBox>}
        <div>
          <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5">Reason</label>
          <textarea rows={3} autoFocus value={reason} onChange={e => setReason(e.target.value)} className={`${plainInputCls} resize-y`} />
        </div>
        <div className="flex gap-2">
          <button onClick={onClose} className={`${secondaryBtnCls} flex-1`}>Cancel</button>
          <button
            onClick={submit}
            disabled={!reason.trim() || busy}
            className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg px-4 py-1.5 text-sm font-medium text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
              danger ? 'bg-red-600 hover:bg-red-500' : 'bg-blue-600 hover:bg-blue-500'
            }`}
          >
            {busy && <Loader2 className="w-4 h-4 animate-spin" />}
            {confirmLabel}
          </button>
        </div>
      </div>
    </ModalShell>
  );
};

// ─── Edit review ──────────────────────────────────────────────────────────────

export const EditReviewModal = ({ slot, onSaved, onClose }) => {
  const [rating, setRating] = useState(slot.rating || 0);
  const [text, setText] = useState(slot.review_text || '');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const changed = rating !== slot.rating || text.trim() !== (slot.review_text || '').trim();

  const submit = async () => {
    if (!changed || !reason.trim()) return;
    setBusy(true);
    setError('');
    try {
      await apiClient.adminEditReview(slot.review_id, { rating, review_text: text.trim(), reason: reason.trim() });
      onSaved();
    } catch (err) {
      setError(err.message || 'Could not save the review');
      setBusy(false);
    }
  };

  return (
    <ModalShell title={`Edit review · ${slot.staff_name}`} onClose={onClose} width="max-w-md">
      <div className="px-6 py-5 flex flex-col gap-4">
        {error && <ErrorBox>{error}</ErrorBox>}
        <div>
          <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5">Rating</label>
          <StarPicker value={rating} onChange={setRating} />
        </div>
        <div>
          <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5">Review</label>
          <textarea rows={4} value={text} onChange={e => setText(e.target.value)} className={`${plainInputCls} resize-y`} />
        </div>
        <div>
          <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5">Reason for the edit</label>
          <input value={reason} onChange={e => setReason(e.target.value)} placeholder="e.g. Client asked to correct the rating" className={plainInputCls} />
        </div>
        <div className="flex gap-2">
          <button onClick={onClose} className={`${secondaryBtnCls} flex-1`}>Cancel</button>
          <button onClick={submit} disabled={!changed || !reason.trim() || busy} className={`${primaryBtnCls} flex-1 justify-center`}>
            {busy && <Loader2 className="w-4 h-4 animate-spin" />} Save
          </button>
        </div>
      </div>
    </ModalShell>
  );
};

// ─── Bulk / single review requests ────────────────────────────────────────────
// Confirm → send → show what was sent, failed and skipped.

export const RequestReviewsModal = ({ slots, onDone, onClose }) => {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');

  const noMobile = slots.filter(s => !s.client_mobile).length;

  const send = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await apiClient.sendReviewRequests(
        slots.map(s => ({ booking_id: s.booking_id, staff_profile_id: s.staff_profile_id })),
        slots.length > 1 ? 'BULK' : 'MANUAL'
      );
      setResult(res);
    } catch (err) {
      setError(err.message || 'Could not send the requests');
    } finally {
      setBusy(false);
    }
  };

  const name = (r) => [r.staff_name, r.booking_code].filter(Boolean).join(' · ') || 'Row';

  return (
    <ModalShell title={slots.length > 1 ? `Request ${slots.length} reviews` : 'Request review'} icon={Send} onClose={result ? onDone : onClose} width="max-w-md">
      <div className="px-6 py-5 flex flex-col gap-4">
        {error && <ErrorBox>{error}</ErrorBox>}

        {!result ? (
          <>
            <p className="text-sm text-slate-600">
              {slots.length > 1
                ? <>One WhatsApp message will be sent for each of the <strong>{slots.length}</strong> staff members below.</>
                : <>A WhatsApp message will ask <strong>{slots[0].client_name}</strong> to review <strong>{slots[0].staff_name}</strong>.</>}
            </p>
            {slots.length > 1 && (
              <ul className="max-h-48 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100 text-xs">
                {slots.map(s => (
                  <li key={`${s.booking_id}:${s.staff_profile_id}`} className="px-3 py-2 flex justify-between gap-2">
                    <span className="text-slate-700 truncate">{s.client_name} → {s.staff_name}</span>
                    <span className="text-slate-400 flex-shrink-0">{s.booking_code}</span>
                  </li>
                ))}
              </ul>
            )}
            {noMobile > 0 && (
              <p className="text-xs text-amber-700">{noMobile} client{noMobile > 1 ? 's have' : ' has'} no mobile number — those will be skipped.</p>
            )}
            <p className="text-xs text-slate-400">Rows already reviewed, or requested in the last 24 hours, are skipped automatically.</p>
            <div className="flex gap-2">
              <button onClick={onClose} className={`${secondaryBtnCls} flex-1`}>Cancel</button>
              <button onClick={send} disabled={busy} className={`${primaryBtnCls} flex-1 justify-center`}>
                {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                {busy ? 'Sending…' : 'Send'}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="rounded-lg bg-emerald-50 border border-emerald-200 py-2">
                <p className="text-lg font-semibold text-emerald-700">{result.sent?.length || 0}</p>
                <p className="text-[11px] text-emerald-700">Sent</p>
              </div>
              <div className="rounded-lg bg-red-50 border border-red-200 py-2">
                <p className="text-lg font-semibold text-red-700">{result.failed?.length || 0}</p>
                <p className="text-[11px] text-red-700">Failed</p>
              </div>
              <div className="rounded-lg bg-slate-50 border border-slate-200 py-2">
                <p className="text-lg font-semibold text-slate-700">{result.skipped?.length || 0}</p>
                <p className="text-[11px] text-slate-600">Skipped</p>
              </div>
            </div>
            {(result.failed?.length > 0 || result.skipped?.length > 0) && (
              <ul className="max-h-48 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100 text-xs">
                {(result.failed || []).map((f, i) => (
                  <li key={`f${i}`} className="px-3 py-2"><span className="font-medium text-red-700">{name(f)}</span> — {f.error}</li>
                ))}
                {(result.skipped || []).map((s, i) => (
                  <li key={`s${i}`} className="px-3 py-2"><span className="font-medium text-slate-700">{name(s)}</span> — {s.reason}</li>
                ))}
              </ul>
            )}
            <button onClick={onDone} className={primaryBtnCls + ' justify-center'}>Done</button>
          </>
        )}
      </div>
    </ModalShell>
  );
};
