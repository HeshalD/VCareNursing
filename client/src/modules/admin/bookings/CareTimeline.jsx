import React, { useState, useMemo, useEffect } from 'react';
import { Wallet, Receipt, X, UserCheck, CalendarX, CheckCircle2, LayoutGrid, AlertTriangle, Lock, Undo2, Check, Cross, CalendarOff, Ban } from 'lucide-react';
import DateInput from '../../../components/common/DateInput';
import { describeRepeatDays } from '../../../utils/repeatDays';
import { buildServiceCalendar, computeServedDays, shiftDays, toLocalISO } from './careTimelineMath';
import {
  formatDMY, formatShortDay, formatFullDay, formatRs, formatTimeHM, formatTimeWithDayOffset,
  localDateISO, ATTENDANCE_STATUS_LABELS, SALARY_STATUS_LABELS,
} from './dayDisplay';

const useIsMobile = (query = '(max-width: 639px)') => {
  const [match, setMatch] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(query).matches
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mql = window.matchMedia(query);
    const onChange = (e) => setMatch(e.matches);
    mql.addEventListener?.('change', onChange);
    return () => mql.removeEventListener?.('change', onChange);
  }, [query]);
  return match;
};

const NURSE_COLORS = [
  { tint: '#FAEEE7', solid: '#C2603F', border: '#E6C8B9' },
  { tint: '#F2EAF5', solid: '#8C5AA6', border: '#DCC8E3' },
  { tint: '#E8F1F9', solid: '#3F77B5', border: '#C3D8EC' },
  { tint: '#E4F1ED', solid: '#137A6B', border: '#A8D4CC' },
  { tint: '#FBF3E3', solid: '#B07D2A', border: '#E0CDA0' },
];

const BAR_COLOR = { paid: '#2F8A5B', overdue: '#C2483C', upcoming: '#D5CFC4' };
const PILL = {
  paid:     { bg: 'rgba(47,138,91,.22)',  color: '#2F8A5B', label: 'Paid' },
  overdue:  { bg: 'rgba(194,72,60,.24)',  color: '#C2483C', label: 'Overdue' },
  upcoming: { bg: 'rgba(213,207,196,.5)', color: '#8A8478', label: 'Upcoming' },
};
const META_COLOR = { PENDING: '#C98A2E', PAID: '#2F8A5B', INVOICED: '#2F8A5B', SKIPPED: '#B4AEA3', REVOKED: '#8A8478', DRAFT: '#3F77B5', AWAITING_PAY: '#3F77B5' };

// Event type config — colour dot + tooltip icon + label
const EVENT_CFG = {
  STAFF_SWAP:                { color: '#7C3AED', Icon: UserCheck,     label: 'New nurse takes over' },
  ASSIGNMENT_START:          { color: '#7C3AED', Icon: UserCheck,     label: 'Staff assignment starts' },
  SHIFT_REASSIGNMENT:        { color: '#7C3AED', Icon: UserCheck,     label: 'Shift staff reassigned' },
  TERMINATION:               { color: '#DC2626', Icon: CalendarX,     label: 'Booking terminates' },
  COMPLETION:                { color: '#2F8A5B', Icon: CheckCircle2,  label: 'Booking completes' },
  SHIFT_PATTERN_CHANGE:      { color: '#3B82F6', Icon: LayoutGrid,    label: 'Shift pattern changes' },
  STAFF_SCHEDULED:           { color: '#7C3AED', Icon: UserCheck,     label: 'Scheduled staff change' },
  CLIENT_TERMINATION_REQUEST:{ color: '#F59E0B', Icon: AlertTriangle, label: 'Termination requested by client' },
  BOOKING_END:               { color: '#6B7280', Icon: CheckCircle2,  label: 'Planned booking end' },
  ASSIGNMENT_END:            { color: '#7C3AED', Icon: UserCheck,     label: 'Staff assignment ends' },
};

// Per-service-model badge colours
const MODEL_CHIP = {
  LIVE_IN:     { bg: '#DCFCE7', color: '#166534', label: '24h Live-In' },
  VISITING:    { bg: '#FEF3C7', color: '#92400E', label: 'Visit' },
  SHIFT_BASED: { bg: '#EDE9FE', color: '#4C1D95', label: 'Shift-Based' },
};

const metaLabel = (meta, doneWord) => {
  if (!meta) return '';
  if (meta.status === 'DRAFT') return 'Draft — not confirmed';
  if (meta.status === 'PENDING') return 'Action needed';
  if (meta.status === 'AWAITING_PAY') return 'Day confirmed — pay settled at end';
  if (meta.status === 'SKIPPED') return 'Skipped';
  if (meta.status === 'REVOKED') return 'Revoked';
  return `${doneWord} ${formatRs(meta.amount)}`;
};

const fmtShort = formatShortDay;
const fmtFull  = formatFullDay;
const metaColor = (status) => META_COLOR[status] || '#B4AEA3';

// Returns CSS background value for a cell based on service model and assigned nurses
const buildCellBackground = (nurses, delivered, serviceModel) => {
  if (!delivered || nurses.length === 0) return '#FCFBF8';

  if (serviceModel === 'VISITING') {
    // Visiting: white cell; accent is on the border, not the fill
    return '#FFFFFF';
  }

  if (nurses.length === 1) return nurses[0].color.tint;

  // SHIFT_BASED multi-nurse: hard-stop gradient bands
  const pct = 100 / nurses.length;
  const stops = nurses.map((n, i) =>
    `${n.color.tint} ${(i * pct).toFixed(1)}% ${((i + 1) * pct).toFixed(1)}%`
  );
  return `linear-gradient(to right, ${stops.join(', ')})`;
};

const DOW_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const CareTimeline = ({
  startDate,
  plannedDays: plannedDaysProp,
  dailyRate,
  shiftRate = 0,         // SHIFT_BASED: client charge per shift — daily figures derive from this, never dailyRate
  totalPaid,
  paidDays: paidDaysProp = null, // service days the booking's funding covers — computed by the page from the ledger (totalPaid is only the wallet still unspent)
  paidShifts = null,     // SHIFT_BASED: shifts covered by funding (delivered + still fundable)
  staffAssignments = [],
  serviceModel,          // 'LIVE_IN' | 'VISITING' | 'SHIFT_BASED'
  shiftSlots = [],       // [{ shift_slot_id, shift_number, label, start_time, repeat_days }]
  repeatDays = null,     // LIVE_IN bookings.repeat_days — weekdays served (0 = Sun … 6 = Sat); null = every day
  plannedShifts = null,  // SHIFT_BASED: total shifts the plan covers. Needed when shifts repeat on different
                         // weekdays — shifts/day then varies, so plannedDays can't be derived by dividing.
  scheduledActions = [], // [{ action_type, effective_date, payload, reason }]
  terminationRequests = [], // [{ requested_end_date, urgency, reason }]
  shiftPatternScheduled = null, // { effective_from_date, shift_count } | null
  bookingStatus = null,   // bookings.status — used to detect COMPLETED/TERMINATED
  completionDate = null,  // bookings.actual_end_time — the real (not just planned) end date
  scheduledEndDate = null, // bookings.scheduled_end_time — planned end; bounds natural occurrences (LIVE_IN/VISITING only — SHIFT_BASED has no booking end date, see naturalEndDayNum)
  simDate = null,
  onSimDateChange,
  onDayClick,
  attendanceRecords = [],
  dailyInvoiceRecords = [],
  draftDates = new Set(), // Set<dateISO> — days with a cached-but-unconfirmed booking_day_drafts row
  confirmedDates = new Set(), // Set<dateISO> — days the admin has already confirmed via the Day modal
  reschedules = [],      // [{ reschedule_id, shift_slot_id, original_date, new_date, new_start_time, assignment_id, makeup_staff_name, shift_number, shift_label }]
  manualSalaryDay = false,
  manualInvoiceDay = false,
  pauses = [],           // [{ paused_date, resume_date, resumed_date }] — booking_pauses rows, any order
  revokeEnabled = false, // true only for LIVE_IN/SHIFT_BASED + the viewer has ATTENDANCE_REVOKE (or is Super Admin)
  onRevokeDays,          // async (targets: { service_date: string, shift_slot_id: string|null }[], reason: string, password: string, settlementAction: string) => void
  onPreviewRevoke,       // async (targets) => { days: [{ service_date, shift_slot_id, amount, paid, unpaid }], all_unpaid, any_unpaid } — optional
  // Correcting the AMOUNT on already-settled days — a different act from revoking
  // them (the days stay paid/invoiced; only the difference moves). Permission-gated
  // rather than Super-Admin-only, so the two flags are independent.
  correctEnabled = false,
  onCorrectDays,         // async ({ service_dates, target, invoice_amount, salary_amount, reason }) => void
  hospitalizationPeriods = [], // [{ started_date, ended_date, hospital_name }] — booking_hospitalizations rows, ended_date null = ongoing
}) => {
  const [monthOffset,   setMonthOffset]   = useState(null);
  const [hoveredDay,    setHoveredDay]    = useState(null);
  const [showSimPicker, setShowSimPicker] = useState(false);
  const [selectMode,    setSelectMode]    = useState(false);
  const [selectedDates, setSelectedDates] = useState(() => new Set());
  const [showRevokeConfirm, setShowRevokeConfirm] = useState(false);
  // SHIFT_BASED starts on 'shifts' (pick exactly which shift(s) per selected day) before
  // reaching 'details' (reason/settlement/password) — LIVE_IN skips straight to 'details'.
  const [revokeStep, setRevokeStep] = useState('details');
  const [selectedShiftTargets, setSelectedShiftTargets] = useState(() => new Set()); // Set<`${dateISO}__${shift_slot_id}`>
  const [revokeReason,  setRevokeReason]  = useState('');
  const [revokePassword, setRevokePassword] = useState('');
  const [revokeSettlementAction, setRevokeSettlementAction] = useState('WALLET_REFUND');
  const [revokeBusy,    setRevokeBusy]    = useState(false);
  const [revokeError,   setRevokeError]   = useState('');
  // Which selected days were never paid (they are cancelled with no charge whatever is chosen).
  const [revokePreview, setRevokePreview] = useState(null); // null | 'loading' | { days, all_unpaid, any_unpaid }
  // Bulk amount correction over the same day selection.
  const [showCorrectConfirm, setShowCorrectConfirm] = useState(false);
  const [correctTargetSide, setCorrectTargetSide]   = useState('INVOICE'); // 'INVOICE' | 'SALARY' | 'BOTH'
  const [correctInvoiceAmt, setCorrectInvoiceAmt]   = useState('');
  const [correctSalaryAmt,  setCorrectSalaryAmt]    = useState('');
  const [correctReason,     setCorrectReason]       = useState('');
  const [correctBusy,       setCorrectBusy]         = useState(false);
  const [correctError,      setCorrectError]        = useState('');
  const isMobile = useIsMobile();

  const toggleSelectedDate = (dateISO) => {
    setSelectedDates((prev) => {
      const next = new Set(prev);
      if (next.has(dateISO)) next.delete(dateISO);
      else next.add(dateISO);
      return next;
    });
  };

  const exitSelectMode = () => {
    setSelectMode(false);
    setSelectedDates(new Set());
    setShowRevokeConfirm(false);
    setRevokeStep('details');
    setSelectedShiftTargets(new Set());
    setRevokeReason('');
    setRevokePassword('');
    setRevokeSettlementAction('WALLET_REFUND');
    setRevokeError('');
  };

  const toggleShiftTarget = (key) => {
    setSelectedShiftTargets((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAllShiftsForDate = (dateISO, shifts) => {
    setSelectedShiftTargets((prev) => {
      const next = new Set(prev);
      const keys = shifts.map((s) => `${dateISO}__${s.shift_slot_id}`);
      const allSelected = keys.every((k) => next.has(k));
      keys.forEach((k) => (allSelected ? next.delete(k) : next.add(k)));
      return next;
    });
  };

  // The selected days / shifts as revoke targets.
  const revokeTargets = () => (isShiftBased
    ? [...selectedShiftTargets].map((key) => {
        const sep = key.indexOf('__');
        return { service_date: key.slice(0, sep), shift_slot_id: key.slice(sep + 2) };
      })
    : [...selectedDates].map((d) => ({ service_date: d, shift_slot_id: null })));

  // On reaching the details step, ask the server which selected days were never paid.
  const revokeDetailsOpen = showRevokeConfirm && revokeStep === 'details';
  useEffect(() => {
    if (!revokeDetailsOpen || !onPreviewRevoke) { setRevokePreview(null); return undefined; }
    let cancelled = false;
    setRevokePreview('loading');
    onPreviewRevoke(revokeTargets())
      .then((data) => { if (!cancelled) setRevokePreview(data || null); })
      .catch(() => { if (!cancelled) setRevokePreview(null); }); // the server still enforces it
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revokeDetailsOpen]);
  const unpaidRevokeDays = revokePreview && revokePreview !== 'loading' ? revokePreview.days.filter((d) => d.unpaid) : [];
  const allRevokeDaysUnpaid = !!(revokePreview && revokePreview !== 'loading' && revokePreview.all_unpaid);

  const submitRevoke = async () => {
    if (isShiftBased && selectedShiftTargets.size === 0) {
      setRevokeError('Select at least one shift');
      return;
    }
    if (!revokeReason.trim() || !revokePassword) {
      setRevokeError('A reason and your password are both required');
      return;
    }
    setRevokeBusy(true);
    setRevokeError('');
    try {
      await onRevokeDays?.(revokeTargets(), revokeReason.trim(), revokePassword, revokeSettlementAction);
      exitSelectMode();
    } catch (err) {
      setRevokeError(err?.response?.data?.message || err?.message || 'Failed to revoke selected day(s)');
    } finally {
      setRevokeBusy(false);
    }
  };

  const isShiftBased = serviceModel === 'SHIFT_BASED';

  // ── Core date references ──────────────────────────────────────────────────

  const start = useMemo(() => {
    if (!startDate) return null;
    const d = new Date(startDate);
    d.setHours(0, 0, 0, 0);
    return d;
  }, [startDate]);

  // The date the viewer is "at" (real today, or the simulated date) — used for the Today marker.
  const markerToday = useMemo(() => {
    const d = simDate ? new Date(simDate) : new Date();
    d.setHours(0, 0, 0, 0);
    return d;
  }, [simDate]);
  const todayISO = toLocalISO(markerToday);

  // Day counts stop at the real end of a COMPLETED / TERMINATED booking — days after
  // it were never served, so they must not keep growing as overdue.
  const effectiveToday = useMemo(() => {
    const d = new Date(markerToday);
    if (completionDate && ['COMPLETED', 'TERMINATED'].includes((bookingStatus || '').toUpperCase())) {
      const end = new Date(completionDate);
      end.setHours(0, 0, 0, 0);
      // Never cut off days that already have an invoice or attendance record — they were
      // billed/served whatever the recorded end date says.
      let lastRecord = '';
      dailyInvoiceRecords.forEach((r) => { const k = r.service_date?.slice(0, 10); if (k && k > lastRecord) lastRecord = k; });
      attendanceRecords.forEach((r) => { const k = r.service_date?.slice(0, 10); if (k && k > lastRecord) lastRecord = k; });
      if (lastRecord) {
        const lr = new Date(`${lastRecord}T00:00:00`);
        if (lr > end) end.setTime(lr.getTime());
      }
      if (!Number.isNaN(end.getTime()) && end < d) return end;
    }
    return d;
  }, [markerToday, completionDate, bookingStatus, dailyInvoiceRecords, attendanceRecords]);

  // ── Service calendar (pauses + weekly repeat days) — see careTimelineMath.js ──
  const cal = useMemo(
    () => buildServiceCalendar({ start, pauses, serviceModel, repeatDays, shiftSlots, reschedules, attendance: attendanceRecords, invoices: dailyInvoiceRecords }),
    [start, pauses, serviceModel, repeatDays, shiftSlots, reschedules, attendanceRecords, dailyInvoiceRecords]
  );
  const { pauseWindows, hasRepeatDays, serviceCalendar, slotRepeatsOn, resolvePauseDay, effectiveCountToRawDay } = cal;

  // ── Day counts ────────────────────────────────────────────────────────────

  const servedDays = useMemo(
    () => computeServedDays({ cal, start, today: effectiveToday, serviceModel }),
    [cal, start, effectiveToday, serviceModel]
  );

  // SHIFT_BASED bookings are billed per shift, so a "day" of payment covers one
  // full pattern of shifts (shift_rate × shifts/day) — dailyRate plays no part.
  const effectiveDayRate = useMemo(() => (
    isShiftBased ? Number(shiftRate || 0) * (shiftSlots.length || 0) : Number(dailyRate || 0)
  ), [isShiftBased, shiftRate, shiftSlots, dailyRate]);

  const paidDays = useMemo(() => {
    // Shifts repeating on different weekdays: a day is worth however many shifts
    // actually run on it, so walk the service days spending the paid shifts.
    if (isShiftBased && hasRepeatDays) {
      if (!shiftSlots.length) return 0;
      if (paidShifts == null && !Number(shiftRate)) return 0;
      let budget = paidShifts != null ? Math.floor(Number(paidShifts)) : Math.floor(Number(totalPaid || 0) / Number(shiftRate));
      let n = 0;
      while (n < 10000) {
        const c = serviceCalendar.shiftsOn(serviceCalendar.nthRaw(n + 1));
        if (c <= 0 || c > budget) break;
        budget -= c;
        n++;
      }
      return n;
    }
    // The page derives funding from the ledger (days already invoiced + what the wallet
    // still covers). totalPaid alone is only the unspent wallet, so it undercounts any
    // day that has already been invoiced.
    if (isShiftBased && paidShifts != null) return shiftSlots.length ? Math.floor(Number(paidShifts) / shiftSlots.length) : 0;
    if (!isShiftBased && paidDaysProp != null) return Math.max(0, Number(paidDaysProp) || 0);
    if (!effectiveDayRate || effectiveDayRate <= 0) return 0;
    return Math.floor(Number(totalPaid || 0) / effectiveDayRate);
  }, [totalPaid, paidDaysProp, paidShifts, effectiveDayRate, isShiftBased, hasRepeatDays, shiftRate, shiftSlots, serviceCalendar]);

  // Plan length in service days. The parent's figure divides paid shifts by a fixed
  // shifts/day, which no longer holds once shifts repeat on different weekdays — then
  // count the service days needed to use up plannedShifts (ceil: a partial last day counts).
  const plannedDays = useMemo(() => {
    // A visit is a single day, however much has been paid in advance.
    if (serviceModel === 'VISITING') return Math.min(1, plannedDaysProp || 0);
    if (!(isShiftBased && hasRepeatDays) || plannedShifts == null) return plannedDaysProp;
    let remaining = Number(plannedShifts) || 0;
    let n = 0;
    while (remaining > 0 && n < 10000) {
      remaining -= Math.max(1, serviceCalendar.shiftsOn(serviceCalendar.nthRaw(n + 1)));
      n++;
    }
    return n;
  }, [serviceModel, isShiftBased, hasRepeatDays, plannedShifts, plannedDaysProp, serviceCalendar]);

  // Latest day-number implied by any known future event (a SCHEDULED staff start,
  // an admin-scheduled action, a pending termination request, or a queued shift
  // pattern change) — without this, the calendar grid stops at plannedDays/servedDays
  // and a future event's month/day is never reachable, so its marker never shows.
  const maxEventDayNum = useMemo(() => {
    if (!start) return 0;
    let max = 0;
    const consider = (dateStr) => {
      if (!dateStr) return;
      const d = new Date(dateStr);
      if (isNaN(d)) return;
      d.setHours(0, 0, 0, 0);
      const dayNum = Math.round((d - start) / 86400000) + 1;
      if (dayNum > max) max = dayNum;
    };
    staffAssignments.forEach((a) => {
      if ((a.status || a.current_status || '').toUpperCase() === 'SCHEDULED') consider(a.service_start_date);
    });
    scheduledActions.forEach((sa) => consider(sa.effective_date));
    terminationRequests.forEach((tr) => consider(tr.requested_end_date));
    if (shiftPatternScheduled?.effective_from_date) consider(shiftPatternScheduled.effective_from_date);
    if (completionDate) consider(completionDate);
    // A makeup shift's new_date is often past the booking's current plan (rescheduling
    // defaults to just after the scheduled end) — without this, that date falls outside
    // displayDays and renders as a plain "outside booking" cell instead of the makeup shift.
    reschedules.forEach((r) => consider(r.new_date));
    // A pause's (target or actual) resume date is often well past whatever the plan/
    // served-days would otherwise reach — without this, displayDays cuts off partway
    // through the locked gap and the resume day (and everything after it) never renders.
    pauses.forEach((p) => { consider(p.resume_date); consider(p.resumed_date); });
    return max;
  }, [start, staffAssignments, scheduledActions, terminationRequests, shiftPatternScheduled, completionDate, reschedules, pauses]);

  const hasPlan = (plannedDays || 0) > 0;
  // plannedDays/servedDays are effective (pause-compressed) day-COUNTS — convert to
  // raw calendar day-numbers before comparing against maxEventDayNum (already raw),
  // otherwise the grid is cut short by exactly however many days were paused.
  const displayDays  = Math.max(effectiveCountToRawDay(plannedDays || 0), effectiveCountToRawDay(servedDays), maxEventDayNum);
  // Overrun ("beyond booking end") only makes sense relative to a real paid plan.
  // An unpaid booking has no plan to exceed — every served day is simply unpaid/
  // overdue, rendered like the others rather than flagged as "beyond booking end".
  // A visit only counts as delivered once its date has arrived.
  const visitDelivered = start ? markerToday >= start : false;
  const servedForCounts = serviceModel === 'VISITING' ? (visitDelivered ? 1 : 0) : servedDays;
  const overrunDays  = hasPlan ? Math.max(0, servedForCounts - plannedDays) : 0;
  // paid / overdue / upcoming never overlap: paid is capped at what was delivered, and
  // prepaid days still ahead are the only "upcoming" ones.
  const paidShown     = Math.min(paidDays, servedForCounts);
  const overdueCount  = Math.max(0, servedForCounts - paidDays);
  const upcomingCount = Math.max(0, (plannedDays || 0) - servedForCounts);
  const barTotal      = Math.max(plannedDays || 0, servedForCounts, 1);

  // Last day-number the booking naturally covers. Standing shift assignments are
  // open-ended in the DB (service_end_date stays NULL until completion actually
  // runs), so without this bound they'd render as working shifts on every day
  // the grid shows — including days past the planned end that only exist in the
  // grid because a makeup shift was scheduled there. scheduled_end_time and the
  // payment-derived plannedDays can disagree by a day (different derivations), so
  // take whichever reaches further — matching the extent the rest of the calendar
  // has always painted as "the booking".
  const naturalEndDayNum = useMemo(() => {
    // plannedDays is an effective (pause-compressed) day-COUNT; this bound is compared
    // against RAW day-numbers elsewhere, so it needs the same raw-equivalent conversion
    // as displayDays — otherwise a paused booking's natural end looks like it arrives
    // one pause-gap's-worth of days too early, and every day after that (that only has
    // coverage because it was legitimately re-staffed post-resume) gets treated as "not
    // a real booking day" and greyed out like an outside cell.
    const rawPlannedDays = (plannedDays || 0) > 0 ? effectiveCountToRawDay(plannedDays) : 0;

    // SHIFT_BASED has no booking end date at all — the shift-derived plannedDays
    // is the only natural bound. Before any payment/plan exists there is nothing
    // to bound against, so natural occurrences render on every day the grid reaches.
    if (isShiftBased) return rawPlannedDays > 0 ? rawPlannedDays : null;

    let schedEnd = 0;
    if (start && scheduledEndDate) {
      const d = new Date(scheduledEndDate);
      if (!isNaN(d)) {
        d.setHours(0, 0, 0, 0);
        schedEnd = Math.round((d - start) / 86400000) + 1;
      }
    }
    const end = Math.max(schedEnd, rawPlannedDays);
    return end > 0 ? end : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [start, scheduledEndDate, plannedDays, isShiftBased, pauseWindows, serviceCalendar]);

  // Future days past the booking's natural end carry no shift occurrences of
  // their own — the grid only reaches them because something explicit (e.g. a
  // makeup shift) was scheduled there. Delivered overrun days keep showing
  // staff: the booking genuinely ran on.
  // `dayNum` here is a RAW calendar day-number, so "already delivered" must be compared as a
  // raw number too. servedDays is an effective count (days off and pauses squeezed out): with a
  // day off in the booking's first days, today's raw number runs ahead of it, and comparing the
  // two made today look "past the end of the booking" and blanked its cell.
  const servedRawDay = effectiveCountToRawDay(servedDays);
  const isBeyondNaturalFuture = (dayNum) =>
    naturalEndDayNum !== null && dayNum > naturalEndDayNum && dayNum > servedRawDay;

  // The paid shifts may not divide evenly into days (e.g. 7 shifts @ 2/day):
  // the plan then ends on a partial day carrying only the leftover shift(s).
  // plannedDays already ceils to include that day (see BookingDetailPageV2);
  // this pins down which day it is and how many shifts of it are actually paid,
  // so the grid doesn't paint the full pattern there.
  const partialLastDay = useMemo(() => {
    if (!isShiftBased || !shiftRate || !shiftSlots.length || !plannedDays) return null;
    if (hasRepeatDays) {
      // Same idea, but a day's full pattern is only the shifts that run that weekday.
      const totalShifts = plannedShifts != null ? Number(plannedShifts) : Math.floor(Number(totalPaid || 0) / shiftRate);
      let before = 0;
      for (let k = 1; k < plannedDays; k++) before += serviceCalendar.shiftsOn(serviceCalendar.nthRaw(k));
      const lastRaw = serviceCalendar.nthRaw(plannedDays);
      const remainder = totalShifts - before;
      if (remainder <= 0 || remainder >= serviceCalendar.shiftsOn(lastRaw)) return null;
      return { day: lastRaw, count: remainder };
    }
    const paidShifts = Math.floor(Number(totalPaid || 0) / shiftRate);
    const remainder = paidShifts - (plannedDays - 1) * shiftSlots.length;
    if (remainder <= 0 || remainder >= shiftSlots.length) return null;
    // `day` is matched against the RAW day-number in getNursesForDay — plannedDays
    // itself is an effective (pause-compressed) count, same conversion as elsewhere.
    return { day: effectiveCountToRawDay(plannedDays), count: remainder };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isShiftBased, shiftRate, shiftSlots, plannedDays, totalPaid, pauseWindows, hasRepeatDays, plannedShifts, serviceCalendar]);

  // ── Reschedules — moved-away origins + makeup occurrences ────────────────
  const movedOrigins = useMemo(() => {
    const set = new Set();
    reschedules.forEach((r) => set.add(`${r.shift_slot_id}__${r.original_date?.slice(0, 10)}`));
    return set;
  }, [reschedules]);

  const assignmentByIdForReschedule = useMemo(() => {
    const map = new Map();
    staffAssignments.forEach((a) => map.set(a.assignment_id || a.id, a));
    return map;
  }, [staffAssignments]);

  // ── Nurse colour pool ─────────────────────────────────────────────────────

  const nurseColorMap = useMemo(() => {
    const map = new Map();
    const sorted = [...staffAssignments].sort(
      (a, b) => new Date(a.service_start_date || a.startDate || 0) - new Date(b.service_start_date || b.startDate || 0)
    );
    let idx = 0;
    sorted.forEach((a) => {
      const id = a.staff_profile_id || a.staffId || a.id;
      if (id && !map.has(id)) { map.set(id, NURSE_COLORS[idx % NURSE_COLORS.length]); idx++; }
    });
    return map;
  }, [staffAssignments]);

  // ── Salary / invoice status per day ──────────────────────────────────────

  const attendanceByDate = useMemo(() => {
    const map = new Map();
    attendanceRecords.forEach((r) => {
      const key = r.service_date?.slice(0, 10);
      if (!key) return;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(r);
    });
    return map;
  }, [attendanceRecords]);

  // One entry per date. A whole-day (LIVE_IN / VISITING) can legitimately carry several
  // rows — a day-level row, or one row per staff member when a swap day is split — so
  // keeping only "the last row" would show an arbitrary one (e.g. a SKIPPED staff row
  // hiding an INVOICED one). Combine them instead: INVOICED wins, amounts add up, and a
  // day that has BOTH a whole-day invoice and per-staff invoices is flagged `duplicate`
  // (the client was billed twice — the backend now blocks creating this).
  // SHIFT_BASED rows keep the previous "last row per date" behaviour.
  const invoiceByDate = useMemo(() => {
    const dayRows = new Map();   // dateISO -> non-shift rows
    const shiftLast = new Map(); // dateISO -> last shift row
    dailyInvoiceRecords.forEach((r) => {
      const key = r.service_date?.slice(0, 10);
      if (!key) return;
      if (r.shift_slot_id) { shiftLast.set(key, r); return; }
      if (!dayRows.has(key)) dayRows.set(key, []);
      dayRows.get(key).push(r);
    });

    const map = new Map(shiftLast);
    const PRIORITY = ['INVOICED', 'PENDING', 'REVOKED', 'SKIPPED'];
    dayRows.forEach((rows, key) => {
      const invoiced = rows.filter((r) => r.status === 'INVOICED');
      const status = PRIORITY.find((s) => rows.some((r) => r.status === s)) || rows[rows.length - 1].status;
      const rep = (status === 'INVOICED' ? invoiced : rows.filter((r) => r.status === status))
        .slice().sort((a, b) => (a.assignment_id ? 1 : 0) - (b.assignment_id ? 1 : 0))[0] || rows[rows.length - 1];
      map.set(key, {
        ...rep,
        status,
        amount: status === 'INVOICED' ? invoiced.reduce((s, r) => s + Number(r.amount || 0), 0) : rep.amount,
        // `is_additional` is the deliberate second charge for an extra staff member on duty.
        duplicate: invoiced.some((r) => !r.assignment_id) && invoiced.some((r) => r.assignment_id && !r.is_additional),
      });
    });
    return map;
  }, [dailyInvoiceRecords]);

  // Per-date, per-shift breakdown for the SHIFT_BASED revoke picker — unlike
  // invoiceByDate above (which keeps only the last record per date, fine for the
  // day-level aggregate badges), this needs every shift's own row so the admin can
  // pick individually. Only shifts actually PAID/INVOICED are revocable.
  const revocableShiftsByDate = useMemo(() => {
    if (!isShiftBased) return new Map();
    const map = new Map(); // dateISO -> [{ shift_slot_id, shift_number, shift_label, staff_name }]
    selectedDates.forEach((dateISO) => {
      const shifts = new Map(); // shift_slot_id -> row
      (attendanceByDate.get(dateISO) || []).forEach((r) => {
        if (!r.shift_slot_id || r.salary_status !== 'PAID') return;
        shifts.set(r.shift_slot_id, {
          shift_slot_id: r.shift_slot_id,
          shift_number: r.shift_number,
          shift_label: r.shift_label,
          staff_name: r.staff_name,
        });
      });
      dailyInvoiceRecords.forEach((r) => {
        if (r.service_date?.slice(0, 10) !== dateISO || !r.shift_slot_id || r.status !== 'INVOICED') return;
        const existing = shifts.get(r.shift_slot_id);
        if (!existing) shifts.set(r.shift_slot_id, { shift_slot_id: r.shift_slot_id, shift_number: r.shift_number, shift_label: r.shift_label, staff_name: null });
      });
      if (shifts.size > 0) {
        map.set(dateISO, [...shifts.values()].sort((a, b) => (a.shift_number || 0) - (b.shift_number || 0)));
      }
    });
    return map;
  }, [isShiftBased, selectedDates, attendanceByDate, dailyInvoiceRecords]);

  // Hospitalization periods — each covers [started_date, ended_date] inclusive; an
  // open (ongoing) period has ended_date null, so it covers every day from
  // started_date through whatever the grid renders (including future/today).
  const hospitalizedRanges = useMemo(() => (
    hospitalizationPeriods
      .filter((p) => p.started_date)
      .map((p) => ({
        start: String(p.started_date).slice(0, 10),
        end: p.ended_date ? String(p.ended_date).slice(0, 10) : null,
        name: p.hospital_name || null,
      }))
  ), [hospitalizationPeriods]);

  const hospitalRangeFor = (dateISO) =>
    hospitalizedRanges.find((r) => dateISO >= r.start && (r.end === null || dateISO <= r.end)) || null;
  const isDateHospitalized = (dateISO) => hospitalRangeFor(dateISO) !== null;
  const hospitalNameFor = (dateISO) => hospitalRangeFor(dateISO)?.name || null;

  // Explains a locked (paused) day, including when the pause ends.
  const pauseNoteFor = (dateISO) => {
    const p = pauses.find((x) => {
      const end = x.resumed_date || x.resume_date;
      return x.paused_date && String(x.paused_date).slice(0, 10) < dateISO && (!end || String(end).slice(0, 10) > dateISO);
    });
    if (!p) return 'Booking paused — no service this day';
    const end = p.resumed_date || p.resume_date;
    return `Booking paused — no service this day${end ? ` (resumes ${formatDMY(end)})` : ' (until resumed)'}`;
  };

  // The attendance row logged for one assignment on one day, if any.
  const attendanceFor = (assignmentId, dateISO) =>
    (attendanceByDate.get(dateISO) || []).find((r) => r.assignment_id === assignmentId) || null;

  // First and last day of the booking, for the day tags.
  const terminalEndISO = completionDate && ['COMPLETED', 'TERMINATED'].includes((bookingStatus || '').toUpperCase())
    ? String(completionDate).slice(0, 10) : null;
  const lastDayISO = terminalEndISO
    || (start && plannedDays > 0 ? toLocalISO(shiftDays(start, effectiveCountToRawDay(plannedDays) - 1)) : null);

  // Build a map of dateISO → event list from all event sources
  const eventsByDate = useMemo(() => {
    const map = new Map();
    const add = (dateISO, event) => {
      if (!dateISO) return;
      const key = dateISO.slice(0, 10);
      if (!map.has(key)) map.set(key, []);
      // Deduplicate by type so the same action_type only appears once per day
      if (!map.get(key).some(e => e.type === event.type && e.label === event.label)) {
        map.get(key).push(event);
      }
    };

    // SCHEDULED staff assignments (already in staffAssignments, status = 'SCHEDULED')
    staffAssignments.forEach((a) => {
      if ((a.status || a.current_status || '').toUpperCase() === 'SCHEDULED' && a.service_start_date) {
        const cfg = EVENT_CFG.STAFF_SCHEDULED;
        const slot = shiftSlots.find((s) => s.shift_slot_id === a.shift_slot_id);
        add(a.service_start_date, {
          type: 'STAFF_SCHEDULED',
          label: `${a.full_name || a.staff_name || 'Staff'} starts${slot ? ` (${slot.label || `Shift ${slot.shift_number}`})` : ''}`,
          color: cfg.color,
          Icon:  cfg.Icon,
        });
      }
    });

    // Staff changes that have already happened. Scheduled actions drop out of
    // `scheduledActions` the moment they run, so without these a swap would leave no
    // trace on the calendar except two nurses sharing a day.
    const startISO = start ? toLocalISO(start) : null;
    const endedISO = completionDate ? String(completionDate).slice(0, 10) : null;
    staffAssignments.forEach((a) => {
      if (a.reschedule_id) return;
      const st = (a.status || a.current_status || '').toUpperCase();
      const name = a.full_name || a.staff_name || 'Staff';
      const slot = shiftSlots.find((s) => s.shift_slot_id === a.shift_slot_id);
      const suffix = slot ? ` (${slot.label || `Shift ${slot.shift_number}`})` : '';
      const sd = a.service_start_date ? toLocalISO(new Date(a.service_start_date)) : null;
      if (st !== 'SCHEDULED' && sd && sd !== startISO) {
        add(sd, { type: 'ASSIGNMENT_START', label: `${name} starts${suffix}`, color: EVENT_CFG.ASSIGNMENT_START.color, Icon: EVENT_CFG.ASSIGNMENT_START.Icon });
      }
      const ed = a.service_end_date ? toLocalISO(new Date(a.service_end_date)) : null;
      if (ed && ed !== endedISO) {
        add(ed, { type: 'ASSIGNMENT_END', label: `${name} ends${suffix}`, color: EVENT_CFG.ASSIGNMENT_END.color, Icon: EVENT_CFG.ASSIGNMENT_END.Icon });
      }
    });

    // Admin-scheduled actions from scheduled_actions table
    scheduledActions.forEach((sa) => {
      const cfg = EVENT_CFG[sa.action_type];
      if (!cfg || !sa.effective_date) return;
      // A swap scheduled with nobody to take over yet (the outgoing staff just leaves).
      const noReplacement = ['STAFF_SWAP', 'SHIFT_REASSIGNMENT'].includes(sa.action_type) && !sa.payload?.new_staff_id;
      add(sa.effective_date, {
        type:   sa.action_type,
        label:  (noReplacement ? 'Staff leaves — no replacement yet' : cfg.label) + (sa.reason ? ` — ${sa.reason}` : ''),
        color:  cfg.color,
        Icon:   cfg.Icon,
      });
    });

    // Client-submitted termination requests (status = PENDING)
    terminationRequests.forEach((tr) => {
      if (tr.requested_end_date) {
        const cfg = EVENT_CFG.CLIENT_TERMINATION_REQUEST;
        const urgency = (tr.urgency || '').toUpperCase();
        add(tr.requested_end_date, {
          type:  'CLIENT_TERMINATION_REQUEST',
          label: `Termination requested${urgency === 'URGENT' ? ' (urgent)' : ''}${tr.reason ? ` — ${tr.reason}` : ''}`,
          color: urgency === 'URGENT' ? '#DC2626' : cfg.color,
          Icon:  cfg.Icon,
        });
      }
    });

    // Scheduled shift pattern change
    if (shiftPatternScheduled?.effective_from_date) {
      const cfg = EVENT_CFG.SHIFT_PATTERN_CHANGE;
      const count = shiftPatternScheduled.shift_count;
      add(shiftPatternScheduled.effective_from_date, {
        type:  'SHIFT_PATTERN_CHANGE',
        label: `Shift pattern changes${count ? ` to ${count} shifts` : ''}`,
        color: cfg.color,
        Icon:  cfg.Icon,
      });
    }

    // Built-in: planned booking end — start + plannedDays, no API needed. plannedDays is
    // an effective (pause-compressed) count, so convert to a raw day-number first, or a
    // pause pushes the real calendar end date out further than this marker would show.
    if (start && plannedDays > 0) {
      const lastDay = shiftDays(start, effectiveCountToRawDay(plannedDays) - 1);
      const cfg = EVENT_CFG.BOOKING_END;
      add(toLocalISO(lastDay), {
        type:  'BOOKING_END',
        label: 'Planned booking end',
        color: cfg.color,
        Icon:  cfg.Icon,
      });
    }

    // Booking has actually completed/terminated — mark the real end date. The
    // matching SCHEDULED scheduled_actions row (if this was set up in advance)
    // flips to EXECUTED and drops out of `scheduledActions` the moment it runs, so
    // without this, the marker would vanish right when the booking actually ends.
    if (completionDate && ['COMPLETED', 'TERMINATED'].includes((bookingStatus || '').toUpperCase())) {
      const isTerminated = (bookingStatus || '').toUpperCase() === 'TERMINATED';
      const cfg = isTerminated ? EVENT_CFG.TERMINATION : EVENT_CFG.COMPLETION;
      add(String(completionDate).slice(0, 10), {
        type:  'BOOKING_ENDED',
        label: isTerminated ? 'Booking terminated' : 'Booking completed',
        color: cfg.color,
        Icon:  cfg.Icon,
      });
    }

    return map;
  }, [staffAssignments, scheduledActions, terminationRequests, shiftPatternScheduled, shiftSlots, start, plannedDays, bookingStatus, completionDate, effectiveCountToRawDay]);

  // True when `dateISO` is the first or last day of the LIVE_IN assignment that owns this
  // attendance record, including a last day that is only scheduled (a termination/completion
  // that hasn't executed yet).
  const isBoundaryDayOfAssignment = (assignmentId, dateISO) => {
    const a = staffAssignments.find((x) => (x.assignment_id || x.id) === assignmentId);
    if (!a || a.shift_slot_id) return false;
    const startRaw = a.service_start_date || a.startDate;
    const endRaw = a.service_end_date || a.endDate;
    return Boolean(
      (startRaw && toLocalISO(new Date(startRaw)) === dateISO)
      || (endRaw && toLocalISO(new Date(endRaw)) === dateISO)
      || scheduledActions.some((sa) =>
        ['TERMINATION', 'COMPLETION'].includes(sa.action_type) && String(sa.effective_date || '').slice(0, 10) === dateISO)
    );
  };

  const getDayMeta = (dateISO, delivered) => {
    if (!delivered) return { salary: null, invoice: null };
    const salaryRecs = attendanceByDate.get(dateISO) || [];
    let salary = null;
    if (salaryRecs.length > 0) {
      const anyPending = salaryRecs.some((r) => r.salary_status === 'PENDING');
      const anyPaid    = salaryRecs.some((r) => r.salary_status === 'PAID');
      const anyRevoked = salaryRecs.some((r) => r.salary_status === 'REVOKED');
      // A LIVE_IN first/last day is confirmed with its salary deliberately left
      // PENDING (settled when the assignment ends) — once the day itself has been
      // confirmed, that isn't something the admin still has to act on today.
      // "Awaiting pay" only makes sense while the day is still a first/last day of an
      // assignment (its pay is settled when that assignment ends). A day that stopped being
      // one — e.g. the start date was moved earlier — will never be settled that way, so it
      // must show as action-needed instead of promising a settlement that won't come.
      const stillBoundaryDay = serviceModel !== 'LIVE_IN'
        || salaryRecs.filter((r) => r.salary_status === 'PENDING').every((r) => isBoundaryDayOfAssignment(r.assignment_id, dateISO));
      const awaitingPay = anyPending && confirmedDates.has(dateISO) && !draftDates.has(dateISO) && stillBoundaryDay;
      const status = awaitingPay ? 'AWAITING_PAY' : anyPending ? 'PENDING' : anyPaid ? 'PAID' : anyRevoked ? 'REVOKED' : 'SKIPPED';
      const decidedBy = [...new Set(salaryRecs.filter((r) => r.decided_by_name).map((r) => r.decided_by_name))].join(', ') || null;
      const amount = salaryRecs.reduce((sum, r) => sum + (r.salary_status === 'PAID' ? Number(r.salary_amount || 0) : 0), 0);
      const staff = salaryRecs.map((r) => ({
        name: r.staff_name || 'Staff', shift: r.shift_label || (r.shift_number ? `Shift ${r.shift_number}` : null),
        status: r.salary_status, amount: Number(r.salary_amount || 0),
      }));
      salary = { status, decidedBy, amount, staff };
    } else if (manualSalaryDay && serviceModel !== 'LIVE_IN') {
      // LIVE_IN salary is paid automatically every night, so a day with no attendance
      // record is simply not paid yet — not something the admin has to act on. Real
      // PENDING rows (first/last day, mid-swap) still surface above.
      salary = { status: 'PENDING', decidedBy: null, amount: 0 };
    }
    const invRec = invoiceByDate.get(dateISO);
    let invoice = null;
    if (invRec) {
      invoice = { status: invRec.status, decidedBy: invRec.decided_by_name || null, amount: Number(invRec.amount || 0), duplicate: Boolean(invRec.duplicate) };
    } else if (manualInvoiceDay) {
      invoice = { status: 'PENDING', decidedBy: null, amount: 0 };
    }

    // A cached-but-unconfirmed booking_day_drafts row exists for this day and
    // nothing real has been written yet — surface it as its own DRAFT status
    // (distinct from "needs attention" PENDING) so the admin can tell "in
    // progress" apart from "not started" or "done" at a glance.
    if (draftDates.has(dateISO)) {
      if (salaryRecs.length === 0) salary = { status: 'DRAFT', decidedBy: null, amount: 0 };
      if (!invRec) invoice = { status: 'DRAFT', decidedBy: null, amount: 0 };
    }

    return { salary, invoice };
  };

  // Returns ALL nurses active on a day (multiple for SHIFT_BASED, single for others)
  const getNursesForDay = (dayNum) => {
    if (!start) return [];
    const dayDate = shiftDays(start, dayNum - 1);
    dayDate.setHours(12, 0, 0, 0);

    if (!isShiftBased) {
      if (serviceModel === 'LIVE_IN' && hasRepeatDays && serviceCalendar.isOff(dayNum)) return [];
      // LIVE_IN can have more than one assignment covering the same day — a swap
      // leaves the outgoing staff's assignment open (no service_end_date) until
      // their out-time is logged, so both they and the incoming staff are "in
      // range" on the same day. Collect every match rather than picking one, so
      // that mid-swap day genuinely shows both (VISITING's date-equality check
      // still yields at most one, since it never has overlapping assignments).
      const matches = [];
      for (const a of staffAssignments) {
        const aStart = new Date(a.service_start_date || a.startDate);
        aStart.setHours(0, 0, 0, 0);
        const aEnd = (a.service_end_date || a.endDate) ? new Date(a.service_end_date || a.endDate) : null;
        if (aEnd) aEnd.setHours(23, 59, 59, 999);
        // VISITING is a one-time visit — only its single service_start_date day
        // should be staffed, not every day from then on (unlike LIVE_IN's ongoing range).
        // Compared as calendar dates (not exact timestamps) since dayDate sits at
        // noon while aStart sits at midnight.
        const inRange = serviceModel === 'VISITING'
          ? toLocalISO(dayDate) === toLocalISO(aStart)
          : dayDate >= aStart && (!aEnd || dayDate <= aEnd);
        if (inRange) {
          const id = a.staff_profile_id || a.staffId || a.id;
          matches.push({
            name:        a.full_name || a.staff_name || a.name || 'Staff',
            staffCode:   a.staff_code || null,
            designation: a.designation || '',
            color:       nurseColorMap.get(id) || NURSE_COLORS[0],
            shiftLabel:  null,
            shiftStartTime: null,
            shiftNumber: 0,
            assignmentId: a.assignment_id || a.id,
            attendance:  attendanceFor(a.assignment_id || a.id, toLocalISO(dayDate)),
            startSort:   aStart,
          });
        }
      }
      matches.sort((a, b) => a.startSort - b.startSort);
      return matches;
    }

    // SHIFT_BASED: collect all assignments active on this day, one per shift slot
    const dateISO = toLocalISO(dayDate);
    const matches = [];

    for (const a of isBeyondNaturalFuture(dayNum) ? [] : staffAssignments) {
      // A makeup-only assignment (created just to cover one rescheduled shift)
      // is rendered separately below, keyed off the reschedule's new_date —
      // skip it here so it doesn't also show up on its own service_start_date.
      if (a.reschedule_id) continue;

      const aStart = new Date(a.service_start_date || a.startDate);
      aStart.setHours(0, 0, 0, 0);
      const aEnd = (a.service_end_date || a.endDate) ? new Date(a.service_end_date || a.endDate) : null;
      if (aEnd) aEnd.setHours(23, 59, 59, 999);
      // A reassignment closes the outgoing staff's assignment with service_end_date
      // set to the SAME day the incoming staff's assignment starts — a shift slot
      // hands off cleanly, unlike LIVE_IN's overlap day. Detect that handoff (a
      // successor assignment on the same slot starting exactly on this one's end
      // date) and drop the outgoing staff from that day — they never showed up on
      // it. A booking-ending termination has no successor, so its end date still
      // shows normally (that day was actually worked).
      const isReassignmentHandoffDay = a.shift_slot_id && a.service_end_date && dateISO === toLocalISO(aEnd) &&
        staffAssignments.some((other) =>
          other.assignment_id !== a.assignment_id &&
          !other.reschedule_id &&
          other.shift_slot_id === a.shift_slot_id &&
          toLocalISO(new Date(other.service_start_date || other.startDate)) === dateISO
        );
      if (dayDate >= aStart && (!aEnd || dayDate <= aEnd) && !isReassignmentHandoffDay) {
        const id   = a.staff_profile_id || a.staffId || a.id;
        const slot = shiftSlots.find((s) => s.shift_slot_id === a.shift_slot_id);
        // Matches bookingController.getShiftSchedule: no occurrence on the shift's off weekdays.
        // Except when they worked it anyway: then only the person with a record that day is shown.
        if (slot && !slotRepeatsOn(slot, dayDate) && !attendanceFor(a.assignment_id || a.id, dateISO)) continue;
        const shiftLabel = slot?.label || (slot?.shift_number ? `Shift ${slot.shift_number}` : 'Shift');

        // This shift's origin occurrence was moved to a different date —
        // render it as "moved" rather than a normal working shift, so it
        // doesn't look like the client was billed/served here.
        if (a.shift_slot_id && movedOrigins.has(`${a.shift_slot_id}__${dateISO}`)) {
          const mv = reschedules.find((r) => r.shift_slot_id === a.shift_slot_id && r.original_date?.slice(0, 10) === dateISO);
          const sameDay = mv && mv.new_date?.slice(0, 10) === dateISO;
          matches.push({
            name: a.full_name || a.staff_name || a.name || 'Staff',
            staffCode: a.staff_code || null,
            movedNote: sameDay ? `covered today by ${mv.makeup_staff_name || 'another staff member'}` : mv?.new_date ? `moved to ${formatDMY(mv.new_date)}` : 'moved to another date',
            designation: '', color: NURSE_COLORS[0], kind: 'MOVED',
            shiftLabel, shiftStartTime: null, shiftNumber: slot?.shift_number ?? 999,
          });
          continue;
        }

        matches.push({
          name:           a.full_name || a.staff_name || a.name || 'Staff',
          staffCode:      a.staff_code || null,
          designation:    a.designation || '',
          color:          nurseColorMap.get(id) || NURSE_COLORS[0],
          shiftLabel,
          shiftStartTime: slot?.start_time ? formatTimeHM(slot.start_time) : null,
          shiftNumber:    slot?.shift_number ?? 999,
          attendance:     attendanceFor(a.assignment_id || a.id, dateISO),
          kind: 'NATURAL',
        });
      }
    }

    // Final partial plan day: only the leftover paid shift(s) belong here — trim
    // the natural pattern down to that count (lowest shift numbers first). Only
    // for future days; once a day is delivered, show what actually ran.
    if (partialLastDay && dayNum === partialLastDay.day && dayNum > servedRawDay) {
      matches.sort((a, b) => a.shiftNumber - b.shiftNumber);
      let kept = 0;
      const trimmed = matches.filter((n) => n.kind !== 'NATURAL' || ++kept <= partialLastDay.count);
      matches.length = 0;
      matches.push(...trimmed);
    }

    // Makeup occurrences landing on this date
    reschedules.forEach((r) => {
      if (r.new_date?.slice(0, 10) !== dateISO) return;
      const makeupAssignment = assignmentByIdForReschedule.get(r.assignment_id);
      const id = makeupAssignment?.staff_profile_id || makeupAssignment?.staffId || makeupAssignment?.id;
      matches.push({
        name: r.makeup_staff_name || makeupAssignment?.full_name || makeupAssignment?.staff_name || 'Staff',
        staffCode: makeupAssignment?.staff_code || null,
        designation: makeupAssignment?.designation || '',
        color: nurseColorMap.get(id) || NURSE_COLORS[0],
        shiftLabel: r.shift_label || (r.shift_number ? `Shift ${r.shift_number}` : 'Shift'),
        shiftStartTime: r.new_start_time ? formatTimeHM(r.new_start_time) : null,
        shiftNumber: r.shift_number ?? 999,
        attendance: attendanceFor(r.assignment_id, dateISO),
        makeupNote: `covers ${r.shift_label || (r.shift_number ? `Shift ${r.shift_number}` : 'a shift')} of ${formatDMY(r.original_date)}`,
        kind: 'MAKEUP',
      });
    });

    matches.sort((a, b) => a.shiftNumber - b.shiftNumber);
    return matches;
  };

  // ── Month list ─────────────────────────────────────────────────────────────

  const bookingMonths = useMemo(() => {
    if (!start || !displayDays) return [];
    const months = [];
    const endDate = shiftDays(start, displayDays - 1);
    let cur = new Date(start.getFullYear(), start.getMonth(), 1);
    const endMonth = new Date(endDate.getFullYear(), endDate.getMonth(), 1);
    while (cur <= endMonth) {
      months.push({ year: cur.getFullYear(), month: cur.getMonth() });
      cur = new Date(cur.getFullYear(), cur.getMonth() + 1, 1);
    }
    return months;
  }, [start, displayDays]);

  const defaultMonthIdx = useMemo(() => {
    if (!bookingMonths.length) return 0;
    for (let i = 0; i < bookingMonths.length; i++) {
      const { year, month } = bookingMonths[i];
      if (effectiveToday.getFullYear() === year && effectiveToday.getMonth() === month) return i;
    }
    return bookingMonths.length - 1;
  }, [bookingMonths, effectiveToday]);

  const clampedMonthIdx = monthOffset !== null
    ? Math.max(0, Math.min(monthOffset, bookingMonths.length - 1))
    : defaultMonthIdx;

  useEffect(() => {
    if (!simDate || !bookingMonths.length) return;
    const sd = new Date(simDate);
    const idx = bookingMonths.findIndex((m) => m.year === sd.getFullYear() && m.month === sd.getMonth());
    if (idx >= 0) setMonthOffset(idx);
    else setMonthOffset(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [simDate]);

  // ── Build calendar grid ───────────────────────────────────────────────────

  const { monthLabel, calRows } = useMemo(() => {
    if (!bookingMonths.length || !start) return { monthLabel: '', calRows: [] };

    const { year, month } = bookingMonths[clampedMonthIdx];
    const firstOfMonth = new Date(year, month, 1);
    const daysInMonth  = new Date(year, month + 1, 0).getDate();
    const startDow     = firstOfMonth.getDay();

    const cells = [];
    for (let i = 0; i < startDow; i++) cells.push({ type: 'empty' });

    for (let d = 1; d <= daysInMonth; d++) {
      const cellDate  = new Date(year, month, d);
      const dateISO   = toLocalISO(cellDate);
      const rawDayNum = Math.round((cellDate - start) / 86400000) + 1;
      const inBooking = rawDayNum >= 1 && rawDayNum <= displayDays;
      const { locked: isPaused, off: isOffDay, displayDayNum: dayNum } = resolvePauseDay(rawDayNum);

      if (inBooking && isPaused) {
        cells.push({ type: 'paused', calDay: d, dateISO, isToday: dateISO === todayISO, note: pauseNoteFor(dateISO), cellEvents: eventsByDate.get(dateISO) || [] });
        continue;
      }

      // A weekday the booking (or every one of its shifts) doesn't repeat on. Only
      // within the booking's natural span — past it, the usual "outside" rule applies.
      if (inBooking && isOffDay && !isBeyondNaturalFuture(rawDayNum)) {
        cells.push({
          type: 'off', calDay: d, dateISO,
          isToday: dateISO === todayISO,
          note: isShiftBased
            ? "Day off — none of this booking's shifts repeat on this weekday"
            : "Day off — this booking doesn't repeat on this weekday",
          cellEvents: eventsByDate.get(dateISO) || [],
        });
        continue;
      }

      // getNursesForDay/isBeyondNaturalFuture map a day-number back to a real calendar
      // date (or compare against naturalEndDayNum, itself derived straight from real
      // dates) — both need the RAW day-number, not the pause-compressed display one.
      const nurses = inBooking ? getNursesForDay(rawDayNum) : [];
      const cellEvents = inBooking ? (eventsByDate.get(dateISO) || []) : [];

      // Days past the booking's natural end are only "in" the grid because a makeup
      // shift (nurses.length > 0) or a scheduled event (cellEvents.length > 0, e.g. a
      // termination/completion date set beyond the paid plan) somewhere extended it —
      // days with neither of their own are not booking days and grey out like any
      // outside day.
      if (!inBooking || (isBeyondNaturalFuture(rawDayNum) && nurses.length === 0 && cellEvents.length === 0)) {
        cells.push({ type: 'outside', calDay: d, dateISO, note: 'Outside the booking period' });
      } else {
        const isToday   = dateISO === todayISO;
        const delivered = serviceModel === 'VISITING' ? visitDelivered : dayNum <= servedDays;
        const isOverrun = hasPlan && dayNum > plannedDays;
        const status    = dayNum <= paidDays ? 'paid' : delivered ? 'overdue' : 'upcoming';
        const { salary: salaryMeta, invoice: invoiceMeta } = getDayMeta(dateISO, delivered);
        cells.push({
          type: 'booking',
          calDay: d, dayNum, nurses, isToday, delivered, isOverrun, status,
          dateLabel: isToday ? 'Today' : fmtShort(cellDate),
          tipDate:   `${fmtFull(cellDate)} · Day ${dayNum}${isOverrun ? ' · overrun' : ''}`,
          dateISO, salaryMeta, invoiceMeta, cellEvents,
          isHospitalized: isDateHospitalized(dateISO),
          hospitalName: hospitalNameFor(dateISO),
          isFirstDay: rawDayNum === 1,
          isLastDay: dateISO === lastDayISO,
        });
      }
    }

    while (cells.length % 7 !== 0) cells.push({ type: 'empty' });

    const rows = [];
    for (let i = 0; i < cells.length; i += 7) rows.push(cells.slice(i, i + 7));

    return {
      monthLabel: firstOfMonth.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }),
      calRows: rows,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clampedMonthIdx, bookingMonths, start, displayDays, plannedDays, paidDays, servedDays, nurseColorMap, attendanceByDate, invoiceByDate, draftDates, confirmedDates, scheduledActions, manualSalaryDay, manualInvoiceDay, shiftSlots, eventsByDate, staffAssignments, reschedules, movedOrigins, assignmentByIdForReschedule, naturalEndDayNum, partialLastDay, pauseWindows, hospitalizedRanges, serviceCalendar, todayISO, visitDelivered, pauses, completionDate, lastDayISO, attendanceByDate]);

  const activeCell = useMemo(() => {
    if (hoveredDay == null) return null;
    for (const row of calRows) {
      const c = row.find((cell) => ['booking', 'off', 'paused'].includes(cell.type) && cell.dateISO === hoveredDay);
      if (c) return c;
    }
    return null;
  }, [hoveredDay, calRows]);

  const legendNurses = useMemo(() => {
    const seen = new Set();
    return [...staffAssignments]
      .sort((a, b) => new Date(a.service_start_date || a.startDate || 0) - new Date(b.service_start_date || b.startDate || 0))
      .filter((a) => {
        const id = a.staff_profile_id || a.staffId || a.id;
        if (!id || seen.has(id)) return false;
        seen.add(id);
        return true;
      })
      .map((a) => {
        const id = a.staff_profile_id || a.staffId || a.id;
        const slot = shiftSlots.find((s) => s.shift_slot_id === a.shift_slot_id);
        return {
          id,
          name:       a.full_name || a.staff_name || a.name || 'Staff',
          staffCode:  a.staff_code || null,
          color:      nurseColorMap.get(id) || NURSE_COLORS[0],
          shiftLabel: slot?.label || null,
        };
      });
  }, [staffAssignments, nurseColorMap, shiftSlots]);

  // ── Early exit ────────────────────────────────────────────────────────────

  // Use displayDays (planned OR served), not plannedDays alone — plannedDays is
  // derived from totalPaid/dailyRate and is 0 until a payment is recorded, which
  // would otherwise hide the timeline for an already-ACTIVE booking (e.g. a direct
  // admin booking with staff assigned but no payment logged yet).
  if (!startDate || displayDays <= 0) {
    return (
      <div className="bg-white border border-[#ECE7DF] rounded-2xl p-6">
        <h2 className="text-lg font-bold text-[#2A2722]">Care timeline</h2>
        <p className="text-sm text-[#9A9488] mt-2">Timeline data is not available for this booking.</p>
      </div>
    );
  }

  const modelChip = MODEL_CHIP[serviceModel] || null;

  // Revoking works on LIVE_IN / SHIFT_BASED (Super Admin); amount correction works on whole-day
  // bookings only. The toggle appears only when at least one of them can actually be used.
  const canRevokeHere  = revokeEnabled;
  const canCorrectHere = correctEnabled && !isShiftBased;
  const canSelectDays  = canRevokeHere || canCorrectHere;

  const nurseSubline = (nurse) => {
    const parts = [nurse.shiftLabel, nurse.shiftStartTime ? `from ${nurse.shiftStartTime}` : null, nurse.designation].filter(Boolean);
    let text = parts.join(' · ');
    const extra = nurse.kind === 'MOVED' ? nurse.movedNote : nurse.kind === 'MAKEUP' ? nurse.makeupNote : null;
    if (extra) text = text ? `${text} — ${extra}` : extra;
    return text;
  };
  // What the staff member actually did that day: a status badge or the logged in–out times.
  const attendanceLine = (nurse, dateISO) => {
    const a = nurse.attendance;
    if (!a) return null;
    const label = ATTENDANCE_STATUS_LABELS[a.attendance_status];
    if (label) return { label, bad: true };
    if (!a.in_time && !a.out_time) return null;
    const hrs = a.hours_served != null && a.hours_served !== '' ? ` · ${Number(a.hours_served).toFixed(1)}h` : '';
    return { label: `${formatTimeHM(a.in_time)}–${formatTimeWithDayOffset(a.out_time, dateISO)}${hrs}`, bad: false };
  };
  // The figure the client is (or would be) charged — the real invoice once one exists.
  const billedInfo = (cell, working) => {
    const inv = cell.invoiceMeta;
    if (cell.delivered && !isShiftBased && inv?.status === 'INVOICED') return { label: 'Invoiced', value: formatRs(inv.amount) };
    if (cell.delivered && !isShiftBased && ['REVOKED', 'SKIPPED'].includes(inv?.status)) return { label: 'Invoice', value: 'No charge' };
    if (isShiftBased) return { label: `Rate (${working.length} shift${working.length !== 1 ? 's' : ''})`, value: formatRs(Number(shiftRate || 0) * working.length) };
    return { label: 'Rate', value: formatRs(dailyRate) };
  };
  // The funding pill only adds information while no invoice record speaks for the day.
  const showFundingPill = (cell) =>
    !(cell.delivered && cell.invoiceMeta && ['INVOICED', 'REVOKED', 'SKIPPED'].includes(cell.invoiceMeta.status));
  const salaryStaffRows = (meta) => (meta?.staff?.length > 1 ? meta.staff : []);

  return (
    <div className="bg-white border border-[#ECE7DF] rounded-2xl p-4 sm:p-6">

      {/* ── Header ── */}
      <div className="flex items-start justify-between gap-3 sm:gap-4 flex-wrap mb-4 sm:mb-5">
        <div>
          <div className="flex items-center gap-2.5 flex-wrap">
            <h2 className="text-base sm:text-lg font-bold text-[#2A2722] tracking-tight">Care timeline</h2>
            {modelChip && (
              <span
                style={{
                  fontSize: 10, fontWeight: 700, letterSpacing: '.06em',
                  background: modelChip.bg, color: modelChip.color,
                  padding: '2px 8px', borderRadius: 999, textTransform: 'uppercase',
                }}
              >
                {modelChip.label}
              </span>
            )}
            <span className="text-xs font-semibold text-[#9A9488] hidden sm:inline">Hover a day to see who was on duty</span>
          </div>
          <p className="text-[13px] sm:text-sm text-[#6F6A60] mt-1">
            {isShiftBased
              ? 'Each block shows the nurses on rotating shifts. Colour bands = shifts.'
              : 'Each block is one day of care. Colour shows the assigned nurse; the bar below shows payment.'}
            <span className="sm:hidden"> Tap a day for details.</span>
          </p>
          {hasRepeatDays && (
            <p className="text-xs text-[#6F6A60] mt-1.5 flex items-start gap-1.5">
              <CalendarOff style={{ width: 12, height: 12, marginTop: 2, flexShrink: 0, color: '#9A9488' }} />
              <span>
                {isShiftBased
                  ? shiftSlots
                      .slice()
                      .sort((a, b) => (a.shift_number || 0) - (b.shift_number || 0))
                      .map((sl) => `${sl.label || `Shift ${sl.shift_number}`}: ${describeRepeatDays(Array.isArray(sl.repeat_days) ? sl.repeat_days.map(Number) : null)}`)
                      .join(' · ')
                  : `Repeats ${describeRepeatDays(repeatDays.map(Number))}`}
                {' '}— other days are days off and aren't counted, billed or paid.
              </span>
            </p>
          )}
        </div>

        <div className="flex items-center gap-2 flex-shrink-0">

          {/* ── Day-selection toggle (revoke and/or correct) ── */}
          {canSelectDays && (
            <button
              onClick={() => { if (selectMode) exitSelectMode(); else { setHoveredDay(null); setSelectMode(true); } }}
              title={canRevokeHere && canCorrectHere
                ? 'Correct the amount on settled days, or revoke them outright'
                : canRevokeHere ? 'Revoke a wrongly paid/invoiced day' : 'Correct a wrong amount on a settled day'}
              className="flex items-center gap-1.5 px-2.5 h-8 rounded-lg border text-xs font-semibold transition"
              style={selectMode
                ? { background: '#FDECEA', borderColor: '#F3A9A0', color: '#B3261E' }
                : { background: 'white', borderColor: '#E7E1D6', color: '#8A8478' }
              }
            >
              <Undo2 style={{ width: 13, height: 13 }} />
              {selectMode ? 'Cancel' : (canRevokeHere && canCorrectHere) ? 'Fix days' : canRevokeHere ? 'Revoke days' : 'Correct amounts'}
            </button>
          )}

          {/* ── Sim date picker ── */}
          <div className="relative">
            <button
              onClick={() => setShowSimPicker((v) => !v)}
              title="Simulate a different date"
              className="flex items-center gap-1.5 px-2.5 h-8 rounded-lg border text-xs font-semibold transition"
              style={simDate
                ? { background: '#FEF9C3', borderColor: '#FDE047', color: '#713F12' }
                : { background: 'white', borderColor: '#E7E1D6', color: '#8A8478' }
              }
            >
              {simDate ? `Sim: ${simDate}` : 'Test date'}
            </button>
            {showSimPicker && (
              <div
                className="absolute right-0 top-full mt-1 z-50 rounded-xl shadow-xl border border-[#E7E1D6] bg-white p-3"
                style={{ minWidth: 230 }}
              >
                <div className="text-xs font-bold text-[#5A554B] mb-1">Simulate "today" as</div>
                <div className="text-[11px] text-[#9A9488] mb-2">
                  All outstanding, overdue days and staff assignments update to reflect this date.
                </div>
                <DateInput
                  value={simDate || localDateISO()}
                  onChange={(e) => { onSimDateChange?.(e.target.value || null); setShowSimPicker(false); }}
                  className="w-full border border-[#E7E1D6] rounded-lg px-2.5 py-1.5 text-sm text-[#2A2722] focus:outline-none focus:ring-2 focus:ring-[#137A6B]"
                />
                {simDate && (
                  <button
                    onClick={() => { onSimDateChange?.(null); setShowSimPicker(false); }}
                    className="mt-2 w-full text-xs font-semibold text-[#C2483C] hover:underline"
                  >
                    Reset to real today
                  </button>
                )}
              </div>
            )}
          </div>

          {/* ── Month navigation ── */}
          <div className="flex items-center gap-1.5">
            <button
              aria-label="Previous month"
              onClick={() => setMonthOffset(Math.max(0, clampedMonthIdx - 1))}
              disabled={clampedMonthIdx === 0}
              className="w-8 h-8 rounded-lg border border-[#E7E1D6] bg-white text-[#5A554B] disabled:text-[#CFC9BE] disabled:cursor-not-allowed hover:bg-slate-50 transition flex items-center justify-center text-lg leading-none"
            >‹</button>
            <span className="text-xs font-semibold text-[#5A554B] hidden sm:inline min-w-[110px] text-center">
              {monthLabel}
            </span>
            <button
              aria-label="Next month"
              onClick={() => setMonthOffset(Math.min(bookingMonths.length - 1, clampedMonthIdx + 1))}
              disabled={clampedMonthIdx >= bookingMonths.length - 1}
              className="w-8 h-8 rounded-lg border border-[#E7E1D6] bg-white text-[#5A554B] disabled:text-[#CFC9BE] disabled:cursor-not-allowed hover:bg-slate-50 transition flex items-center justify-center text-lg leading-none"
            >›</button>
          </div>
        </div>
      </div>

      {/* ── Sim active banner ── */}
      {simDate && (
        <div
          className="flex items-center justify-between gap-3 rounded-xl px-4 py-2.5 mb-4 text-sm font-semibold"
          style={{ background: '#FEF9C3', border: '1px solid #FDE047', color: '#713F12' }}
        >
          <span>
            Simulating {markerToday.toLocaleDateString('en-GB', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })} as today
            {overrunDays > 0 && ` · booking overrun by ${overrunDays} day${overrunDays !== 1 ? 's' : ''}`}
          </span>
          <button
            onClick={() => { onSimDateChange?.(null); setShowSimPicker(false); }}
            className="flex-shrink-0 text-xs underline hover:no-underline"
          >
            Reset
          </button>
        </div>
      )}

      {/* ── Progress summary ── */}
      <div className="bg-[#FBF9F4] border border-[#EFEAE0] rounded-xl px-4 py-3 mb-5">
        <div className="flex items-end justify-between gap-4 flex-wrap mb-3">
          <div className="flex items-baseline gap-2 flex-wrap">
            <span className="text-2xl font-extrabold text-[#2A2722] tracking-tight">Day {servedDays}</span>
            {!hasPlan ? (
              <span className="text-sm text-[#C2483C] font-semibold">No payment recorded yet</span>
            ) : overrunDays > 0 ? (
              <span className="text-sm text-[#C2483C] font-semibold">
                {plannedDays} planned · +{overrunDays} overrun
              </span>
            ) : (
              <span className="text-sm text-[#6F6A60]">of {plannedDays}</span>
            )}
          </div>
          <div className="flex gap-4 flex-wrap">
            {[
              { count: paidShown,      color: '#2F8A5B', label: 'paid' },
              { count: overdueCount,  color: '#C2483C', label: 'overdue' },
              { count: upcomingCount, color: '#D5CFC4', label: 'upcoming' },
            ].map(({ count, color, label }) => (
              <div key={label} className="flex items-center gap-1.5 text-xs font-semibold text-[#5A554B]">
                <span className="w-2.5 h-2.5 rounded-sm inline-block" style={{ background: color }} />
                {count} {label}
              </div>
            ))}
          </div>
        </div>
        <div className="flex h-2.5 rounded-full overflow-hidden" style={{ background: '#EAE5DB' }}>
          {paidShown > 0      && <div style={{ width: `${(paidShown / barTotal) * 100}%`,      background: '#2F8A5B', transition: 'width .3s ease' }} />}
          {overdueCount > 0  && <div style={{ width: `${(overdueCount / barTotal) * 100}%`,  background: '#C2483C', transition: 'width .3s ease' }} />}
          {upcomingCount > 0 && <div style={{ width: `${(upcomingCount / barTotal) * 100}%`, background: '#D5CFC4', transition: 'width .3s ease' }} />}
        </div>
      </div>

      {/* ── Month label (mobile) ── */}
      <div className="sm:hidden text-sm font-bold text-[#3A362F] mb-3 text-center">{monthLabel}</div>

      {/* ── Day-of-week header ── */}
      <div className="grid grid-cols-7 gap-1.5 sm:gap-2 mb-1.5">
        {DOW_LABELS.map((d) => (
          <div key={d} className="text-center text-[10px] font-bold uppercase tracking-wider py-0.5" style={{ color: '#A39D91' }}>
            {d}
          </div>
        ))}
      </div>

      {/* ── Calendar grid ── */}
      <div className="flex flex-col gap-1.5 sm:gap-2">
        {calRows.map((row, ri) => (
          <div key={ri} className="grid grid-cols-7 gap-1.5 sm:gap-2">
            {row.map((cell, ci) => {

              if (cell.type === 'empty') {
                return <div key={`e-${ri}-${ci}`} style={{ aspectRatio: '1/1', borderRadius: 12 }} />;
              }

              const tapToggle = () => { if (isMobile) setHoveredDay((d) => (d === cell.dateISO ? null : cell.dateISO)); };

              if (cell.type === 'outside') {
                return (
                  <div
                    key={`o-${cell.calDay}`}
                    title={cell.note}
                    style={{
                      aspectRatio: '1/1', borderRadius: 12,
                      border: '1px dashed #EAE5DB', background: '#FAFAF8',
                      display: 'flex', alignItems: 'flex-start', padding: '4px 5px',
                    }}
                  >
                    <span style={{ fontSize: 10, color: '#D0CAC1', fontWeight: 500 }}>{cell.calDay}</span>
                  </div>
                );
              }

              if (cell.type === 'paused') {
                return (
                  <div
                    key={`p-${cell.calDay}`}
                    title={cell.note}
                    onClick={tapToggle}
                    style={{
                      aspectRatio: '1/1', borderRadius: 12,
                      border: cell.isToday ? '2px solid #2A2722' : '1px solid #E2DED6',
                      background: 'repeating-linear-gradient(45deg, #EFEBE3, #EFEBE3 6px, #E6E1D7 6px, #E6E1D7 12px)',
                      display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: '4px 5px',
                      cursor: isMobile ? 'pointer' : 'default',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between' }}>
                      <span style={{ fontSize: 10, color: '#8A8478', fontWeight: cell.isToday ? 700 : 500 }}>{cell.isToday ? 'Today' : cell.calDay}</span>
                      <Lock style={{ width: 10, height: 10, color: '#A8A199' }} />
                    </div>
                    {cell.cellEvents.length > 0 && (
                      <div style={{ display: 'flex', gap: 2 }}>
                        {cell.cellEvents.map((e) => (
                          <span key={`${e.type}-${e.label}`} style={{ width: 5, height: 5, background: e.color, transform: 'rotate(45deg)', borderRadius: 1 }} />
                        ))}
                      </div>
                    )}
                  </div>
                );
              }

              if (cell.type === 'off') {
                return (
                  <div
                    key={`off-${cell.calDay}`}
                    title={[cell.note, ...cell.cellEvents.map((e) => e.label)].join('\n')}
                    onClick={tapToggle}
                    style={{
                      aspectRatio: '1/1', borderRadius: 12,
                      border: cell.isToday ? '2px solid #2A2722' : '1px dashed #DCD6CB',
                      background: '#F6F4EF',
                      display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: '4px 5px',
                      cursor: isMobile ? 'pointer' : 'default',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between' }}>
                      <span style={{ fontSize: 10, color: '#A8A199', fontWeight: cell.isToday ? 700 : 500 }}>
                        {cell.isToday ? 'Today' : cell.calDay}
                      </span>
                      <CalendarOff style={{ width: 10, height: 10, color: '#B4AEA3' }} />
                    </div>
                    {!isMobile && (
                      <span style={{ fontSize: 9, fontWeight: 600, color: '#B4AEA3', textTransform: 'uppercase', letterSpacing: '.04em' }}>
                        Day off
                      </span>
                    )}
                    {cell.cellEvents.length > 0 && (
                      <div style={{ display: 'flex', gap: 2 }}>
                        {cell.cellEvents.map((e) => (
                          <span key={`${e.type}-${e.label}`} style={{ width: 5, height: 5, background: e.color, transform: 'rotate(45deg)', borderRadius: 1 }} />
                        ))}
                      </div>
                    )}
                  </div>
                );
              }

              // ── Booking cell ─────────────────────────────────────────────

              const isHovered    = hoveredDay === cell.dateISO;
              const nurses       = cell.nurses;
              // Moved-away shifts aren't actually delivered here — exclude them
              // from background/border/legend math, but still list them (and any
              // makeup shift landing here) in the dots and tooltip below.
              const workingNurses = nurses.filter((n) => n.kind !== 'MOVED');
              const primaryNurse = workingNurses[0] || null;
              const pill         = PILL[cell.status];
              const isClickable  = Boolean(onDayClick) && cell.delivered;
              // Two-plus nurses on one day isn't SHIFT_BASED-only anymore: a LIVE_IN
              // swap leaves both the outgoing and incoming staff concurrently active
              // (see bookingController.swapStaff), so this day naturally carries two
              // assignments and the existing multi-nurse band/border treatment already
              // built for SHIFT_BASED applies here for free.
              const multiStaff   = workingNurses.length > 1;
              // A day can be acted on once something on it is actually settled —
              // the same bar for both revoking it and correcting its amount.
              const hasSettledMoney = cell.delivered
                && (cell.salaryMeta?.status === 'PAID' || cell.invoiceMeta?.status === 'INVOICED');
              const isRevokable  = canSelectDays && hasSettledMoney;
              const isSelected   = selectedDates.has(cell.dateISO);
              const billed       = billedInfo(cell, workingNurses);
              const fundingPill  = showFundingPill(cell);
              // Keep the tooltip inside the card: below the cell on the first row, and
              // anchored to the cell's own edge in the Sun / Sat columns.
              const tipBelow = ri === 0;
              const tipH = ci === 0 ? { left: 0 } : ci === 6 ? { right: 0 } : { left: '50%', transform: 'translateX(-50%)' };
              const caretH = ci === 0 ? { left: 22 } : ci === 6 ? { right: 22 } : { left: '50%', transform: 'translateX(-50%)' };

              // Background
              let cellBg = buildCellBackground(workingNurses, cell.delivered, serviceModel);

              // Border — computed per-side to support the VISITING accent stripe
              let borderStyle = {};
              if (cell.isToday) {
                borderStyle = { border: '1.5px solid #137A6B' };
              } else if (cell.isOverrun) {
                borderStyle = { border: '1.5px dashed #E8A09A' };
              } else if (cell.delivered && !primaryNurse && nurses.length > 0) {
                // Every shift on this day was moved away — the day itself is still delivered.
                borderStyle = { border: '1px solid #D1D5DB' };
              } else if (!cell.delivered || !primaryNurse) {
                // Future cell with scheduled events: highlight instead of greying out
                if (cell.cellEvents.length > 0) {
                  const evColor = cell.cellEvents[0].color;
                  cellBg = '#FFFFFF';
                  borderStyle = { border: `1.5px dashed ${evColor}` };
                } else {
                  borderStyle = { border: '1px dashed #DBD5CA' };
                }
              } else if (serviceModel === 'VISITING') {
                borderStyle = {
                  borderTop:    '1px solid #E5E7EB',
                  borderRight:  '1px solid #E5E7EB',
                  borderBottom: '1px solid #E5E7EB',
                  borderLeft:   `3px solid ${primaryNurse.color.solid}`,
                };
              } else {
                borderStyle = {
                  border: multiStaff
                    ? '1px solid #D1D5DB'
                    : `1px solid ${primaryNurse.color.border}`,
                };
              }

              return (
                <div
                  key={cell.dayNum}
                  className={`relative flex flex-col justify-between rounded-xl p-1.5 sm:p-2 select-none ${
                    selectMode ? (isRevokable ? 'cursor-pointer' : 'cursor-not-allowed') : ((isMobile || isClickable) ? 'cursor-pointer' : 'cursor-default')
                  }`}
                  style={{
                    aspectRatio: '1/1',
                    background: cellBg,
                    ...borderStyle,
                    ...(isSelected ? { border: '1.5px solid #B3261E', boxShadow: '0 0 0 3px rgba(179,38,30,.16)' } : {}),
                    opacity: selectMode && !isRevokable ? 0.4 : 1,
                    boxShadow: isSelected
                      ? '0 0 0 3px rgba(179,38,30,.16)'
                      : cell.isToday
                        ? '0 0 0 3px rgba(19,122,107,.13)'
                        : isHovered
                          ? '0 12px 26px rgba(40,33,22,.18)'
                          : 'none',
                    transform: isHovered && !selectMode ? 'translateY(-3px)' : 'none',
                    transition: 'transform .15s ease, box-shadow .15s ease',
                    zIndex: isHovered ? 30 : 'auto',
                  }}
                  onMouseEnter={() => { if (!isMobile && !selectMode) setHoveredDay(cell.dateISO); }}
                  onMouseLeave={() => { if (!isMobile && !selectMode) setHoveredDay(null); }}
                  onClick={() => {
                    if (selectMode) {
                      if (isRevokable) toggleSelectedDate(cell.dateISO);
                      return;
                    }
                    if (isMobile) setHoveredDay((d) => (d === cell.dateISO ? null : cell.dateISO));
                    else if (isClickable) onDayClick(cell.dateISO, cell.dayNum);
                  }}
                >
                  {isSelected && (
                    <span
                      className="absolute flex items-center justify-center rounded-full"
                      style={{ top: -6, right: -6, width: 18, height: 18, background: '#B3261E', boxShadow: '0 2px 6px rgba(179,38,30,.4)', zIndex: 5 }}
                    >
                      <Check style={{ width: 11, height: 11, color: 'white' }} strokeWidth={3} />
                    </span>
                  )}
                  {/* Revoked invoice → "cancelled" (Ban) icon centred on the day */}
                  {cell.invoiceMeta?.status === 'REVOKED' && (
                    <Ban
                      aria-label="Cancelled"
                      className="absolute pointer-events-none w-8 h-8 sm:w-11 sm:h-11"
                      strokeWidth={2.25}
                      style={{
                        top: '50%', left: '50%', transform: 'translate(-50%, -50%)',
                        color: '#B3261E', zIndex: 4,
                      }}
                    />
                  )}
                  {/* Top row: day number + status icons + nurse dots */}
                  <div className="flex items-center justify-between">
                    {(
                      <span
                        className="text-[10px] sm:text-[11px] font-bold leading-none"
                        style={{
                          fontFamily: 'monospace',
                          color: cell.isToday ? '#0C5C50' : cell.delivered ? '#5A554B' : '#B4AEA3',
                        }}
                      >
                        {cell.calDay}
                      </span>
                    )}
                    <div className="flex items-center gap-0.5 flex-shrink-0 ml-auto">
                      {cell.isHospitalized && (
                        <Cross style={{ width: 9, height: 9, color: '#C2483C' }} strokeWidth={2.5} />
                      )}
                      {cell.salaryMeta && (
                        <Wallet style={{ width: 8, height: 8, color: metaColor(cell.salaryMeta.status) }} />
                      )}
                      {cell.invoiceMeta && (
                        <Receipt style={{ width: 8, height: 8, color: metaColor(cell.invoiceMeta.status) }} />
                      )}
                      {/* One dot per nurse (shift) — hollow for a moved-away shift,
                          ringed for a makeup shift, solid otherwise */}
                      {nurses.map((n, i) => (
                        <span
                          key={i}
                          className="w-1.5 h-1.5 sm:w-2 sm:h-2 rounded-full flex-shrink-0"
                          style={
                            n.kind === 'MOVED'
                              ? { background: 'transparent', border: '1px solid #B4AEA3', opacity: 0.7 }
                              : n.kind === 'MAKEUP'
                                ? { background: n.color.solid, boxShadow: '0 0 0 1.5px #3F77B5', opacity: cell.delivered ? 1 : 0.4 }
                                : { background: n.color.solid, opacity: cell.delivered ? 1 : 0.4 }
                          }
                        />
                      ))}
                      {/* One diamond per event type */}
                      {cell.cellEvents.map((ev, i) => (
                        <span
                          key={`ev-${i}`}
                          className="flex-shrink-0"
                          style={{
                            width: 5, height: 5,
                            background: ev.color,
                            transform: 'rotate(45deg)',
                            borderRadius: 1,
                            display: 'inline-block',
                          }}
                        />
                      ))}
                    </div>
                  </div>

                  {/* Date label + payment bar */}
                  <div>
                    {!isMobile && (
                      <div
                        className="text-[9px] sm:text-[10px] leading-tight truncate"
                        style={{
                          fontWeight: cell.isToday ? 700 : 500,
                          color: cell.isToday ? '#137A6B' : cell.delivered ? '#8B857A' : '#B4AEA3',
                        }}
                      >
                        {cell.dateLabel}
                      </div>
                    )}
                    <div
                      className="rounded-full w-full mt-1"
                      style={{ height: 4, background: BAR_COLOR[cell.status], opacity: cell.status === 'upcoming' ? 0.7 : 1 }}
                    />
                  </div>

                  {/* Hover tooltip (desktop) */}
                  {!isMobile && isHovered && (
                    <div
                      className="absolute pointer-events-none"
                      style={{
                        [tipBelow ? 'top' : 'bottom']: 'calc(100% + 10px)', ...tipH,
                        width: 204, background: '#23211C', borderRadius: 12,
                        padding: '12px 13px', boxShadow: '0 18px 38px rgba(28,23,15,.36)',
                        border: '1px solid rgba(255,255,255,.08)', zIndex: 50,
                      }}
                    >
                      <div className="text-xs font-bold text-white">{cell.tipDate}</div>
                      {(cell.isFirstDay || cell.isLastDay) && (
                        <div className="text-[10px] font-semibold text-[#A8A299] mt-0.5">
                          {[cell.isFirstDay ? 'First day' : null, cell.isLastDay ? 'Last day' : null].filter(Boolean).join(' · ')}
                        </div>
                      )}

                      {cell.isOverrun && (
                        <div className="inline-block text-[10px] font-bold px-1.5 py-0.5 rounded-full mt-1" style={{ background: 'rgba(194,72,60,.3)', color: '#E8A09A' }}>
                          Beyond booking end
                        </div>
                      )}

                      {cell.isHospitalized && (
                        <div className="flex items-center gap-1.5 mt-1">
                          <Cross style={{ width: 11, height: 11, color: '#E8A09A' }} strokeWidth={2.5} />
                          <span className="text-[10px] font-bold" style={{ color: '#E8A09A' }}>Hospitalized{cell.hospitalName ? ` — ${cell.hospitalName}` : ''}</span>
                        </div>
                      )}

                      {/* All nurses / shifts */}
                      {nurses.length > 0 && (
                        <>
                          <div className="h-px my-2" style={{ background: 'rgba(255,255,255,.12)' }} />
                          {nurses.map((nurse, i) => {
                            const att = attendanceLine(nurse, cell.dateISO);
                            const sub = nurseSubline(nurse);
                            return (
                              <div key={i} style={{ marginTop: i > 0 ? 6 : 0 }}>
                                <div className="flex items-center gap-1.5">
                                  <span
                                    className="w-2 h-2 rounded-full flex-shrink-0"
                                    style={nurse.kind === 'MOVED' ? { background: 'transparent', border: '1px solid #B4AEA3' } : { background: nurse.color.solid, opacity: att?.bad ? 0.45 : 1 }}
                                  />
                                  <span title={nurse.name} className="text-xs font-semibold text-[#F2EFE8] truncate">{nurse.name}</span>
                                  {nurse.staffCode && (
                                    <span className="text-xs font-bold text-[#F2EFE8] flex-shrink-0">{nurse.staffCode}</span>
                                  )}
                                  {nurse.kind === 'MOVED' && (
                                    <span className="text-[9px] font-bold px-1.5 py-0.5 rounded-full flex-shrink-0" style={{ background: 'rgba(180,174,163,.24)', color: '#CFC9BE' }}>Moved</span>
                                  )}
                                  {nurse.kind === 'MAKEUP' && (
                                    <span className="text-[9px] font-bold px-1.5 py-0.5 rounded-full flex-shrink-0" style={{ background: 'rgba(63,119,181,.24)', color: '#A9C8E6' }}>Makeup</span>
                                  )}
                                  {att?.bad && (
                                    <span className="text-[9px] font-bold px-1.5 py-0.5 rounded-full flex-shrink-0" style={{ background: 'rgba(234,88,12,.28)', color: '#FDBA74' }}>{att.label}</span>
                                  )}
                                </div>
                                {sub && <div className="text-[10px] text-[#A8A299] ml-3.5">{sub}</div>}
                                {att && !att.bad && <div className="text-[10px] text-[#A8A299] ml-3.5">{att.label}</div>}
                              </div>
                            );
                          })}
                        </>
                      )}

                      {cell.cellEvents.length > 0 && (
                        <>
                          <div className="h-px my-2" style={{ background: 'rgba(255,255,255,.12)' }} />
                          <div className="text-[9px] font-bold uppercase tracking-widest text-[#A8A299] mb-1">Scheduled</div>
                          {cell.cellEvents.map((ev, i) => (
                            <div key={i} className="flex items-start gap-1.5 mt-1">
                              <ev.Icon style={{ width: 10, height: 10, color: ev.color, flexShrink: 0, marginTop: 1 }} />
                              <span className="text-[10px] text-[#F2EFE8] leading-tight">{ev.label}</span>
                            </div>
                          ))}
                        </>
                      )}

                      <div className="h-px my-2" style={{ background: 'rgba(255,255,255,.12)' }} />
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] text-[#A8A299]">{billed.label}</span>
                        <span className="text-xs font-bold text-white">{billed.value}</span>
                      </div>
                      {fundingPill && (
                        <div className="mt-2">
                          <span className="inline-block text-[10px] font-bold px-2 py-0.5 rounded-full" style={{ background: pill.bg, color: pill.color }}>
                            {pill.label}
                          </span>
                        </div>
                      )}

                      {(cell.salaryMeta || cell.invoiceMeta) && (
                        <>
                          <div className="h-px my-2" style={{ background: 'rgba(255,255,255,.12)' }} />
                          {cell.salaryMeta && (
                            <div>
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[11px] text-[#A8A299] flex items-center gap-1">
                                  <Wallet style={{ width: 10, height: 10 }} /> Salary
                                </span>
                                <span className="text-[11px] font-bold" style={{ color: metaColor(cell.salaryMeta.status) }}>
                                  {metaLabel(cell.salaryMeta, 'Paid')}
                                </span>
                              </div>
                              {salaryStaffRows(cell.salaryMeta).map((st, k) => (
                                <div key={k} className="flex items-center justify-between gap-2 text-[10px] text-[#A8A299] ml-4">
                                  <span className="truncate">{st.name}{st.shift ? ` · ${st.shift}` : ''}</span>
                                  <span className="flex-shrink-0">{st.status === 'PAID' ? formatRs(st.amount) : (SALARY_STATUS_LABELS[st.status] || st.status)}</span>
                                </div>
                              ))}
                              {cell.salaryMeta.decidedBy && (
                                <div className="text-[10px] text-[#7E786D] ml-4">by {cell.salaryMeta.decidedBy}</div>
                              )}
                            </div>
                          )}
                          {cell.invoiceMeta && (
                            <div className="mt-1.5">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[11px] text-[#A8A299] flex items-center gap-1">
                                  <Receipt style={{ width: 10, height: 10 }} /> Invoice
                                </span>
                                <span className="text-[11px] font-bold" style={{ color: metaColor(cell.invoiceMeta.status) }}>
                                  {metaLabel(cell.invoiceMeta, 'Charged')}
                                </span>
                              </div>
                              {cell.invoiceMeta.decidedBy && (
                                <div className="text-[10px] text-[#7E786D] ml-4">by {cell.invoiceMeta.decidedBy}</div>
                              )}
                              {cell.invoiceMeta.duplicate && (
                                <div className="text-[10px] font-semibold text-[#B4452F] ml-4">⚠ Billed twice — whole-day and per-staff invoices both exist</div>
                              )}
                            </div>
                          )}
                        </>
                      )}

                      {isClickable && (
                        <div className="text-[10px] text-[#A8A299] mt-2">Click to log attendance / invoicing</div>
                      )}
                      {/* Caret */}
                      <div
                        className="absolute"
                        style={{
                          [tipBelow ? 'bottom' : 'top']: '100%', ...caretH,
                          width: 0, height: 0,
                          borderLeft: '6px solid transparent', borderRight: '6px solid transparent',
                          [tipBelow ? 'borderBottom' : 'borderTop']: '7px solid #23211C',
                        }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>

      {/* ── Revoke selection bar ── */}
      {selectMode && (
        <div className="mt-4 rounded-xl border p-3 flex items-center justify-between gap-3 flex-wrap" style={{ background: '#FDECEA', borderColor: '#F3A9A0' }}>
          <span className="text-xs font-semibold" style={{ color: '#B3261E' }}>
            {selectedDates.size === 0
              ? (canRevokeHere && canCorrectHere ? 'Tap the day(s) you need to fix' : canRevokeHere ? 'Tap the day(s) to revoke' : 'Tap the day(s) to correct')
              : `${selectedDates.size} day${selectedDates.size !== 1 ? 's' : ''} selected`}
          </span>
          <div className="flex items-center gap-2">
            <button onClick={exitSelectMode} className="px-3 h-8 rounded-lg border border-[#E7E1D6] bg-white text-xs font-semibold text-[#6F6A60] hover:bg-slate-50 transition">
              Cancel
            </button>
            {/* Correcting keeps the days; revoking cancels them. Two separate acts,
                deliberately worded so they can't be mistaken for each other. */}
            {canCorrectHere && (
              <button
                onClick={() => {
                  setShowCorrectConfirm(true);
                  setCorrectTargetSide('INVOICE');
                  setCorrectInvoiceAmt(''); setCorrectSalaryAmt(''); setCorrectReason(''); setCorrectError('');
                }}
                disabled={selectedDates.size === 0}
                className="px-3 h-8 rounded-lg text-xs font-bold text-white transition disabled:opacity-40"
                style={{ background: '#2563EB' }}
              >
                Correct amounts
              </button>
            )}
            {canRevokeHere && (
              <button
                onClick={() => { setShowRevokeConfirm(true); setRevokeStep(isShiftBased ? 'shifts' : 'details'); setSelectedShiftTargets(new Set()); }}
                disabled={selectedDates.size === 0}
                className="px-3 h-8 rounded-lg text-xs font-bold text-white transition disabled:opacity-40"
                style={{ background: '#B3261E' }}
              >
                Revoke selected
              </button>
            )}
          </div>
        </div>
      )}

      {/* ── Revoke confirmation modal ── */}
      {showRevokeConfirm && revokeStep === 'shifts' && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4" style={{ background: 'rgba(28,23,15,.45)' }}>
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-5 max-h-[85vh] overflow-y-auto">
            <h3 className="text-sm font-bold text-[#2A2722]">Select shift(s) to revoke</h3>
            <p className="text-xs text-[#6F6A60] mt-1.5">
              Each shift can be revoked individually — check the ones that were wrongly paid/invoiced.
            </p>

            <div className="mt-4 space-y-4">
              {[...selectedDates].sort().map((dateISO) => {
                const shifts = revocableShiftsByDate.get(dateISO) || [];
                if (shifts.length === 0) {
                  return (
                    <div key={dateISO}>
                      <div className="text-[11px] font-bold uppercase tracking-wider text-[#9A9488]">{formatDMY(dateISO)}</div>
                      <div className="text-xs text-[#B4AEA3] mt-1">No paid/invoiced shifts on this day.</div>
                    </div>
                  );
                }
                const keys = shifts.map((s) => `${dateISO}__${s.shift_slot_id}`);
                const allSelected = keys.every((k) => selectedShiftTargets.has(k));
                return (
                  <div key={dateISO}>
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-[#9A9488]">{formatDMY(dateISO)}</span>
                      <button
                        onClick={() => toggleAllShiftsForDate(dateISO, shifts)}
                        className="text-[11px] font-semibold"
                        style={{ color: '#B3261E' }}
                      >
                        {allSelected ? 'Deselect all' : 'Select all'}
                      </button>
                    </div>
                    <div className="mt-1.5 space-y-1.5">
                      {shifts.map((s) => {
                        const key = `${dateISO}__${s.shift_slot_id}`;
                        const checked = selectedShiftTargets.has(key);
                        return (
                          <label
                            key={key}
                            className={`flex items-center gap-2 rounded-lg border px-2.5 py-1.5 cursor-pointer transition ${checked ? 'border-[#B3261E] bg-[#FBEAE8]' : 'border-[#E7E1D6] hover:bg-slate-50'}`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleShiftTarget(key)}
                              className="accent-[#B3261E]"
                            />
                            <span className="text-xs text-[#2A2722]">
                              {s.shift_label || `Shift ${s.shift_number}`}
                              {s.staff_name ? <span className="text-[#6F6A60]"> — {s.staff_name}</span> : null}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>

            {revokeError && (
              <div className="mt-2.5 text-xs font-semibold text-[#B3261E]">{revokeError}</div>
            )}

            <div className="flex items-center justify-end gap-2 mt-5">
              <button
                onClick={() => { setShowRevokeConfirm(false); setRevokeError(''); }}
                className="px-3 h-8 rounded-lg border border-[#E7E1D6] bg-white text-xs font-semibold text-[#6F6A60] hover:bg-slate-50 transition"
              >
                Back
              </button>
              <button
                onClick={() => { if (selectedShiftTargets.size === 0) { setRevokeError('Select at least one shift'); return; } setRevokeError(''); setRevokeStep('details'); }}
                disabled={selectedShiftTargets.size === 0}
                className="px-3.5 h-8 rounded-lg text-xs font-bold text-white transition disabled:opacity-40"
                style={{ background: '#B3261E' }}
              >
                Continue
              </button>
            </div>
          </div>
        </div>
      )}

      {showRevokeConfirm && revokeStep === 'details' && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4" style={{ background: 'rgba(28,23,15,.45)' }}>
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-5">
            <h3 className="text-sm font-bold text-[#2A2722]">
              Revoke {isShiftBased ? `${selectedShiftTargets.size} shift${selectedShiftTargets.size !== 1 ? 's' : ''}` : `${selectedDates.size} day${selectedDates.size !== 1 ? 's' : ''}`}?
            </h3>
            <p className="text-xs text-[#6F6A60] mt-1.5">
              This reverses the staff salary and, per the settlement choice below, the client invoice for the selected
              {isShiftBased ? ' shift(s)' : ' day(s)'}. The original records stay as an audit trail. This cannot be
              undone from here.
            </p>

            <label className="block text-[11px] font-bold uppercase tracking-wider text-[#9A9488] mt-4 mb-1">Reason</label>
            <textarea
              value={revokeReason}
              onChange={(e) => setRevokeReason(e.target.value)}
              rows={2}
              placeholder="e.g. Client confirmed staff no-show on this date"
              className="w-full border border-[#E7E1D6] rounded-lg px-2.5 py-1.5 text-sm text-[#2A2722] focus:outline-none focus:ring-2 focus:ring-[#B3261E] resize-none"
            />

            <label className="block text-[11px] font-bold uppercase tracking-wider text-[#9A9488] mt-3 mb-1.5">Client invoice settlement</label>
            {revokePreview === 'loading' && (
              <p className="text-[11px] text-[#6F6A60] mb-1.5">Checking which of the selected days were paid…</p>
            )}
            {allRevokeDaysUnpaid ? (
              // Nothing was paid: there is no money to refund, so the only outcome is cancelling the charge.
              <div className="rounded-lg border border-[#137A6B] bg-[#E4F1ED] px-2.5 py-2">
                <span className="block text-xs font-semibold text-[#2A2722]">Cancel the charge — no money moves</span>
                <span className="block text-[11px] text-[#4A5A55] mt-0.5">
                  The client never paid {unpaidRevokeDays.length === 1 ? 'this day' : 'these days'}, so the charge is simply cancelled.
                  Nothing is refunded or added to the wallet.
                </span>
              </div>
            ) : (
            <>
            {unpaidRevokeDays.length > 0 && (
              <div className="mb-1.5 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900">
                <b>Never paid:</b> {unpaidRevokeDays.map((d) => { const [y, m, dd] = String(d.service_date).slice(0, 10).split('-').map(Number); return fmtShort(new Date(y, m - 1, dd)); }).join(', ')}. {unpaidRevokeDays.length === 1 ? 'Its' : 'Their'} charge is cancelled with no money moving.
                The choice below applies to the paid days only.
              </div>
            )}
            <div className="space-y-1.5">
              {[
                { value: 'WALLET_REFUND', label: 'Wallet refund', desc: 'Credit offsets future invoices on this booking. No real money moves.' },
                ...(!isShiftBased ? [{ value: 'WALLET_REFUND_EXTEND', label: 'Wallet refund + extend booking', desc: 'Same credit as Wallet refund, plus pushes the booking’s scheduled end date out by the number of days revoked.' }] : []),
                { value: 'BANK_REFUND',   label: 'Bank refund',   desc: 'You’ll return the money to the client’s bank/payment method outside this system.' },
                { value: 'NO_REFUND',     label: 'Write off',     desc: 'No credit issued — the invoiced amount is forfeited.' },
              ].map((opt) => (
                <label
                  key={opt.value}
                  className={`flex items-start gap-2 rounded-lg border px-2.5 py-1.5 cursor-pointer transition ${revokeSettlementAction === opt.value ? 'border-[#B3261E] bg-[#FBEAE8]' : 'border-[#E7E1D6] hover:bg-slate-50'}`}
                >
                  <input
                    type="radio"
                    name="revokeSettlementAction"
                    value={opt.value}
                    checked={revokeSettlementAction === opt.value}
                    onChange={() => setRevokeSettlementAction(opt.value)}
                    className="mt-0.5 accent-[#B3261E]"
                  />
                  <span>
                    <span className="block text-xs font-semibold text-[#2A2722]">{opt.label}</span>
                    <span className="block text-[11px] text-[#6F6A60]">{opt.desc}</span>
                  </span>
                </label>
              ))}
            </div>
            </>
            )}

            <label className="block text-[11px] font-bold uppercase tracking-wider text-[#9A9488] mt-3 mb-1">Confirm your password</label>
            <input
              type="password"
              value={revokePassword}
              onChange={(e) => setRevokePassword(e.target.value)}
              className="w-full border border-[#E7E1D6] rounded-lg px-2.5 py-1.5 text-sm text-[#2A2722] focus:outline-none focus:ring-2 focus:ring-[#B3261E]"
            />

            {revokeError && (
              <div className="mt-2.5 text-xs font-semibold text-[#B3261E]">{revokeError}</div>
            )}

            <div className="flex items-center justify-end gap-2 mt-5">
              <button
                onClick={() => { if (isShiftBased) { setRevokeStep('shifts'); setRevokeError(''); } else { setShowRevokeConfirm(false); setRevokeError(''); } }}
                disabled={revokeBusy}
                className="px-3 h-8 rounded-lg border border-[#E7E1D6] bg-white text-xs font-semibold text-[#6F6A60] hover:bg-slate-50 transition disabled:opacity-50"
              >
                Back
              </button>
              <button
                onClick={submitRevoke}
                disabled={revokeBusy}
                className="px-3.5 h-8 rounded-lg text-xs font-bold text-white transition disabled:opacity-50"
                style={{ background: '#B3261E' }}
              >
                {revokeBusy ? 'Revoking…' : 'Confirm revoke'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Bulk amount-correction modal ──
          Restates the figure on every selected day that is already settled. The
          days stay paid/invoiced — this is not the revoke flow above, so there is
          no settlement choice and no password. Every affected day is previewed
          with its own before/after before anything is sent. */}
      {showCorrectConfirm && (() => {
        const dates = [...selectedDates].sort();
        const wantsInvoice = correctTargetSide === 'INVOICE' || correctTargetSide === 'BOTH';
        const wantsSalary  = correctTargetSide === 'SALARY'  || correctTargetSide === 'BOTH';
        const newInvoice = correctInvoiceAmt === '' ? null : parseFloat(correctInvoiceAmt);
        const newSalary  = correctSalaryAmt  === '' ? null : parseFloat(correctSalaryAmt);

        // Preview is computed from the records already loaded for the timeline, so
        // the admin sees exactly which days will move (and which will be skipped)
        // before committing. The server re-validates and reports back regardless.
        const rows = dates.map((dateISO) => {
          const inv = invoiceByDate.get(dateISO);
          const paidStaff = (attendanceByDate.get(dateISO) || []).filter(r => r.salary_status === 'PAID');
          const invOld = inv && inv.status === 'INVOICED' ? Number(inv.amount || 0) : null;
          const salOld = paidStaff.reduce((s, r) => s + Number(r.salary_amount || 0), 0);
          return {
            dateISO,
            invOld,
            invDelta: wantsInvoice && invOld !== null && newInvoice !== null && !Number.isNaN(newInvoice)
              ? Math.round((newInvoice - invOld) * 100) / 100 : null,
            invSkip: wantsInvoice && invOld === null ? (inv ? `invoice ${inv.status.toLowerCase()}` : 'never invoiced') : null,
            salOld: paidStaff.length ? salOld : null,
            salCount: paidStaff.length,
            salDelta: wantsSalary && paidStaff.length === 1 && newSalary !== null && !Number.isNaN(newSalary)
              ? Math.round((newSalary - Number(paidStaff[0].salary_amount || 0)) * 100) / 100 : null,
            salSkip: wantsSalary && paidStaff.length === 0 ? 'no paid salary' : null,
          };
        });

        const netInvoice = rows.reduce((s, r) => s + (r.invDelta || 0), 0);
        const netSalary  = rows.reduce((s, r) => s + (r.salDelta || 0), 0);
        const willChange = rows.some(r => (r.invDelta && r.invDelta !== 0) || (r.salDelta && r.salDelta !== 0));
        const multiStaffDays = rows.filter(r => wantsSalary && r.salCount > 1);
        const amountsMissing = (wantsInvoice && (newInvoice === null || Number.isNaN(newInvoice) || newInvoice < 0))
          || (wantsSalary && (newSalary === null || Number.isNaN(newSalary) || newSalary < 0));

        const submit = async () => {
          if (!onCorrectDays) return;
          setCorrectBusy(true); setCorrectError('');
          try {
            await onCorrectDays({
              service_dates: dates,
              target: correctTargetSide,
              invoice_amount: wantsInvoice ? newInvoice : undefined,
              salary_amount: wantsSalary ? newSalary : undefined,
              reason: correctReason.trim(),
            });
            setShowCorrectConfirm(false);
            exitSelectMode();
          } catch (e) {
            setCorrectError(e?.response?.data?.message || e?.message || 'Failed to correct the selected days');
          } finally {
            setCorrectBusy(false);
          }
        };

        return (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4" style={{ background: 'rgba(28,23,15,.45)' }}>
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg p-5 max-h-[88vh] overflow-y-auto">
              <h3 className="text-sm font-bold text-[#2A2722]">
                Correct amounts on {dates.length} day{dates.length !== 1 ? 's' : ''}
              </h3>
              <p className="text-xs text-[#6F6A60] mt-1.5">
                These days stay paid and invoiced — only the difference moves. To cancel a day
                outright, use Revoke instead.
              </p>

              {/* Which side is wrong */}
              <div className="grid grid-cols-3 gap-2 mt-4">
                {[
                  { key: 'INVOICE', label: 'Client invoice' },
                  { key: 'SALARY',  label: 'Staff salary' },
                  { key: 'BOTH',    label: 'Both' },
                ].map(opt => (
                  <button
                    key={opt.key}
                    onClick={() => setCorrectTargetSide(opt.key)}
                    className="rounded-lg border px-2 py-2 text-xs font-semibold transition"
                    style={correctTargetSide === opt.key
                      ? { background: '#EFF6FF', borderColor: '#93C5FD', color: '#1D4ED8' }
                      : { background: 'white', borderColor: '#E7E1D6', color: '#6F6A60' }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-2 gap-3 mt-3">
                {wantsInvoice && (
                  <div>
                    <label className="block text-[10.5px] font-bold uppercase tracking-wide text-[#A39D91] mb-1.5">Correct invoice (Rs.)</label>
                    <input
                      type="number" min="0" step="0.01" value={correctInvoiceAmt}
                      onChange={(e) => setCorrectInvoiceAmt(e.target.value)}
                      onWheel={(e) => e.currentTarget.blur()}
                      className="w-full border border-[#E7E1D6] rounded-lg px-2.5 py-1.5 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-[#93C5FD]"
                    />
                  </div>
                )}
                {wantsSalary && (
                  <div>
                    <label className="block text-[10.5px] font-bold uppercase tracking-wide text-[#A39D91] mb-1.5">Correct salary (Rs.)</label>
                    <input
                      type="number" min="0" step="0.01" value={correctSalaryAmt}
                      onChange={(e) => setCorrectSalaryAmt(e.target.value)}
                      onWheel={(e) => e.currentTarget.blur()}
                      className="w-full border border-[#E7E1D6] rounded-lg px-2.5 py-1.5 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-[#93C5FD]"
                    />
                  </div>
                )}
              </div>

              {multiStaffDays.length > 0 && (
                <div className="mt-3 rounded-lg px-3 py-2 text-xs" style={{ background: 'rgba(224,164,74,.14)', color: '#8A5C12' }}>
                  {multiStaffDays.length} of the selected day{multiStaffDays.length !== 1 ? 's have' : ' has'} more than one paid staff
                  member. Every one of them would be set to the same amount — correct those days
                  individually from the day view instead.
                </div>
              )}

              {/* Exactly what moves, per day */}
              <div className="mt-4 rounded-lg border border-[#E7E1D6] overflow-hidden">
                <table className="w-full text-xs">
                  <thead style={{ background: '#FBF9F4' }}>
                    <tr className="text-left text-[#A39D91]">
                      <th className="px-2.5 py-1.5 font-bold uppercase tracking-wide text-[10px]">Day</th>
                      {wantsInvoice && <th className="px-2.5 py-1.5 font-bold uppercase tracking-wide text-[10px]">Invoice</th>}
                      {wantsSalary  && <th className="px-2.5 py-1.5 font-bold uppercase tracking-wide text-[10px]">Salary</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.dateISO} style={{ borderTop: '1px solid #F1EDE5' }}>
                        <td className="px-2.5 py-1.5 text-[#3A362F] tabular-nums">{formatDMY(r.dateISO)}</td>
                        {wantsInvoice && (
                          <td className="px-2.5 py-1.5 tabular-nums">
                            {r.invSkip
                              ? <span className="text-[#A39D91]">skipped — {r.invSkip}</span>
                              : r.invDelta === null
                                ? <span className="text-[#A39D91]">Rs {r.invOld?.toLocaleString()}</span>
                                : <span className={r.invDelta === 0 ? 'text-[#A39D91]' : r.invDelta > 0 ? 'text-[#8A5C12]' : 'text-[#137A6B]'}>
                                    Rs {r.invOld.toLocaleString()} → Rs {Number(newInvoice).toLocaleString()}
                                    {r.invDelta !== 0 && ` (${r.invDelta > 0 ? '+' : ''}${r.invDelta.toLocaleString()})`}
                                  </span>}
                          </td>
                        )}
                        {wantsSalary && (
                          <td className="px-2.5 py-1.5 tabular-nums">
                            {r.salSkip
                              ? <span className="text-[#A39D91]">skipped — {r.salSkip}</span>
                              : r.salCount > 1
                                ? <span className="text-[#8A5C12]">{r.salCount} staff paid</span>
                                : r.salDelta === null
                                  ? <span className="text-[#A39D91]">Rs {r.salOld?.toLocaleString()}</span>
                                  : <span className={r.salDelta === 0 ? 'text-[#A39D91]' : r.salDelta > 0 ? 'text-[#8A5C12]' : 'text-[#137A6B]'}>
                                      Rs {r.salOld.toLocaleString()} → Rs {Number(newSalary).toLocaleString()}
                                      {r.salDelta !== 0 && ` (${r.salDelta > 0 ? '+' : ''}${r.salDelta.toLocaleString()})`}
                                    </span>}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {(netInvoice !== 0 || netSalary !== 0) && (
                <div className="mt-3 rounded-lg px-3 py-2.5 text-xs" style={{ background: '#FBF9F4', color: '#3A362F' }}>
                  {netInvoice !== 0 && (
                    <div>
                      Client: <strong>{netInvoice > 0 ? 'billed a further' : 'credited back'} Rs {Math.abs(netInvoice).toLocaleString()}</strong> in total.
                    </div>
                  )}
                  {netSalary !== 0 && (
                    <div className={netInvoice !== 0 ? 'mt-1' : ''}>
                      Staff: <strong>{netSalary > 0 ? 'paid a further' : 'clawed back'} Rs {Math.abs(netSalary).toLocaleString()}</strong> in total.
                    </div>
                  )}
                </div>
              )}

              <label className="block text-[10.5px] font-bold uppercase tracking-wide text-[#A39D91] mt-4 mb-1.5">Reason</label>
              <textarea
                rows={2} value={correctReason}
                onChange={(e) => setCorrectReason(e.target.value)}
                placeholder="e.g. billed at the old rate — agreed rate was Rs.4,000/day"
                className="w-full border border-[#E7E1D6] rounded-lg px-2.5 py-1.5 text-sm text-[#2A2722] focus:outline-none focus:ring-2 focus:ring-[#93C5FD]"
              />

              {correctError && <div className="mt-2.5 text-xs font-semibold text-[#B3261E]">{correctError}</div>}

              <div className="flex items-center justify-end gap-2 mt-5">
                <button
                  onClick={() => { setShowCorrectConfirm(false); setCorrectError(''); }}
                  disabled={correctBusy}
                  className="px-3 h-8 rounded-lg border border-[#E7E1D6] bg-white text-xs font-semibold text-[#6F6A60] hover:bg-slate-50 transition disabled:opacity-50"
                >
                  Back
                </button>
                <button
                  onClick={submit}
                  disabled={correctBusy || amountsMissing || !correctReason.trim() || !willChange}
                  className="px-3.5 h-8 rounded-lg text-xs font-bold text-white transition disabled:opacity-40"
                  style={{ background: '#2563EB' }}
                >
                  {correctBusy ? 'Correcting…' : 'Apply corrections'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ── Mobile detail panel ── */}
      {isMobile && activeCell && (() => {
        const cell        = activeCell;
        if (cell.type !== 'booking') {
          return (
            <div className="mt-4 rounded-xl border border-[#E7E1D6] bg-[#FBF9F4] p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="text-sm font-bold text-[#2A2722]">{formatFullDay(new Date(`${cell.dateISO}T12:00:00`))}</div>
                <button onClick={() => setHoveredDay(null)} aria-label="Close" className="p-1 -m-1 rounded-lg text-[#9A9488] hover:bg-[#EFEAE0] transition flex-shrink-0">
                  <X style={{ width: 16, height: 16 }} />
                </button>
              </div>
              <p className="text-xs text-[#6F6A60] mt-1.5">{cell.note}</p>
              {cell.cellEvents.length > 0 && (
                <>
                  <div className="h-px my-3" style={{ background: '#EFEAE0' }} />
                  <div className="text-[9px] font-bold uppercase tracking-widest text-[#A39D91] mb-1.5">Scheduled</div>
                  {cell.cellEvents.map((ev, i) => (
                    <div key={i} className="flex items-start gap-2 mt-1.5">
                      <ev.Icon style={{ width: 12, height: 12, color: ev.color, flexShrink: 0, marginTop: 1 }} />
                      <span className="text-xs text-[#3A362F] leading-tight">{ev.label}</span>
                    </div>
                  ))}
                </>
              )}
            </div>
          );
        }
        const nurses      = cell.nurses;
        const workingNurses = nurses.filter((n) => n.kind !== 'MOVED');
        const pill        = PILL[cell.status];
        const isClickable = Boolean(onDayClick) && cell.delivered;
        const billed      = billedInfo(cell, workingNurses);
        return (
          <div className="mt-4 rounded-xl border border-[#E7E1D6] bg-[#FBF9F4] p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="text-sm font-bold text-[#2A2722]">{cell.tipDate}</div>
              <button onClick={() => setHoveredDay(null)} aria-label="Close" className="p-1 -m-1 rounded-lg text-[#9A9488] hover:bg-[#EFEAE0] transition flex-shrink-0">
                <X style={{ width: 16, height: 16 }} />
              </button>
            </div>

            {cell.isOverrun && (
              <div className="inline-block text-[10px] font-bold px-1.5 py-0.5 rounded-full mt-1.5" style={{ background: 'rgba(194,72,60,.16)', color: '#C2483C' }}>
                Beyond booking end
              </div>
            )}

            {(cell.isFirstDay || cell.isLastDay) && (
              <div className="text-[11px] font-semibold text-[#9A9488] mt-1">
                {[cell.isFirstDay ? 'First day' : null, cell.isLastDay ? 'Last day' : null].filter(Boolean).join(' · ')}
              </div>
            )}

            {cell.isHospitalized && (
              <div className="flex items-center gap-1.5 mt-1.5">
                <Cross style={{ width: 11, height: 11, color: '#C2483C' }} strokeWidth={2.5} />
                <span className="text-[11px] font-bold" style={{ color: '#C2483C' }}>Hospitalized{cell.hospitalName ? ` — ${cell.hospitalName}` : ''}</span>
              </div>
            )}

            {nurses.length > 0 && (
              <div className="mt-2.5 space-y-2">
                {nurses.map((nurse, i) => {
                  const att = attendanceLine(nurse, cell.dateISO);
                  const sub = nurseSubline(nurse);
                  return (
                    <div key={i}>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span
                          className="w-2.5 h-2.5 rounded-full flex-shrink-0"
                          style={nurse.kind === 'MOVED' ? { background: 'transparent', border: '1px solid #B4AEA3' } : { background: nurse.color.solid, opacity: att?.bad ? 0.45 : 1 }}
                        />
                        <span className="text-sm font-semibold text-[#3A362F]">{nurse.name}</span>
                        {nurse.staffCode && (
                          <span className="text-sm font-bold text-black flex-shrink-0">{nurse.staffCode}</span>
                        )}
                        {nurse.kind === 'MOVED' && (
                          <span className="text-[9px] font-bold px-1.5 py-0.5 rounded-full" style={{ background: 'rgba(180,174,163,.16)', color: '#8A8478' }}>Moved</span>
                        )}
                        {nurse.kind === 'MAKEUP' && (
                          <span className="text-[9px] font-bold px-1.5 py-0.5 rounded-full" style={{ background: 'rgba(63,119,181,.16)', color: '#3F77B5' }}>Makeup</span>
                        )}
                        {att?.bad && (
                          <span className="text-[9px] font-bold px-1.5 py-0.5 rounded-full" style={{ background: 'rgba(234,88,12,.14)', color: '#C2410C' }}>{att.label}</span>
                        )}
                      </div>
                      {sub && <div className="text-xs text-[#9A9488] ml-4">{sub}</div>}
                      {att && !att.bad && <div className="text-xs text-[#9A9488] ml-4">{att.label}</div>}
                    </div>
                  );
                })}
              </div>
            )}

            {cell.cellEvents.length > 0 && (
              <>
                <div className="h-px my-3" style={{ background: '#EFEAE0' }} />
                <div className="text-[9px] font-bold uppercase tracking-widest text-[#A39D91] mb-1.5">Scheduled</div>
                {cell.cellEvents.map((ev, i) => (
                  <div key={i} className="flex items-start gap-2 mt-1.5">
                    <ev.Icon style={{ width: 12, height: 12, color: ev.color, flexShrink: 0, marginTop: 1 }} />
                    <span className="text-xs text-[#3A362F] leading-tight">{ev.label}</span>
                  </div>
                ))}
              </>
            )}

            <div className="h-px my-3" style={{ background: '#EFEAE0' }} />

            <div className="flex items-center justify-between">
              <span className="text-xs text-[#6F6A60]">{billed.label}</span>
              <span className="text-sm font-bold text-[#2A2722]">{billed.value}</span>
            </div>
            {showFundingPill(cell) && (
              <div className="mt-2">
                <span className="inline-block text-[10px] font-bold px-2 py-0.5 rounded-full" style={{ background: pill.bg, color: pill.color }}>
                  {pill.label}
                </span>
              </div>
            )}

            {(cell.salaryMeta || cell.invoiceMeta) && (
              <>
                <div className="h-px my-3" style={{ background: '#EFEAE0' }} />
                {cell.salaryMeta && (
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs text-[#6F6A60] flex items-center gap-1.5">
                        <Wallet style={{ width: 12, height: 12 }} /> Salary
                      </span>
                      <span className="text-xs font-bold" style={{ color: metaColor(cell.salaryMeta.status) }}>
                        {metaLabel(cell.salaryMeta, 'Paid')}
                      </span>
                    </div>
                    {salaryStaffRows(cell.salaryMeta).map((st, k) => (
                      <div key={k} className="flex items-center justify-between gap-2 text-[11px] text-[#9A9488] ml-5">
                        <span className="truncate">{st.name}{st.shift ? ` · ${st.shift}` : ''}</span>
                        <span className="flex-shrink-0">{st.status === 'PAID' ? formatRs(st.amount) : (SALARY_STATUS_LABELS[st.status] || st.status)}</span>
                      </div>
                    ))}
                    {cell.salaryMeta.decidedBy && <div className="text-[10px] text-[#9A9488] ml-5">by {cell.salaryMeta.decidedBy}</div>}
                  </div>
                )}
                {cell.invoiceMeta && (
                  <div className="mt-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs text-[#6F6A60] flex items-center gap-1.5">
                        <Receipt style={{ width: 12, height: 12 }} /> Invoice
                      </span>
                      <span className="text-xs font-bold" style={{ color: metaColor(cell.invoiceMeta.status) }}>
                        {metaLabel(cell.invoiceMeta, 'Charged')}
                      </span>
                    </div>
                    {cell.invoiceMeta.decidedBy && <div className="text-[10px] text-[#9A9488] ml-5">by {cell.invoiceMeta.decidedBy}</div>}
                    {cell.invoiceMeta.duplicate && (
                      <div className="text-[10px] font-semibold text-[#B4452F] ml-5">⚠ Billed twice — whole-day and per-staff invoices both exist</div>
                    )}
                  </div>
                )}
              </>
            )}

            {isClickable && (
              <button
                onClick={() => { onDayClick(cell.dateISO, cell.dayNum); setHoveredDay(null); }}
                className="mt-3 w-full rounded-lg bg-[#137A6B] text-white text-xs font-bold py-2.5 transition active:opacity-80"
              >
                Log attendance / invoicing
              </button>
            )}
          </div>
        );
      })()}

      {/* ── Legend ── */}
      <div className="flex items-center gap-4 flex-wrap mt-5 pt-4 border-t border-[#EFEAE0]">
        {legendNurses.length > 0 && (
          <>
            <span className="text-[11px] font-bold uppercase tracking-wider text-[#A39D91]">
              {isShiftBased ? 'Staff on shifts' : 'Nurse on duty'}
            </span>
            {legendNurses.map((n) => (
              <div key={n.id} className="flex items-center gap-1.5 text-sm text-[#4A463E] font-semibold">
                <span className="w-3 h-3 rounded-sm inline-block" style={{ background: n.color.solid }} />
                {n.name}{n.shiftLabel ? ` (${n.shiftLabel})` : ''}
              </div>
            ))}
            <div className="w-px h-4 inline-block flex-shrink-0" style={{ background: '#E7E1D6' }} />
          </>
        )}
        <div className="flex items-center gap-1.5 text-sm text-[#4A463E] font-semibold">
          <span className="w-4 h-1.5 rounded-full inline-block" style={{ background: '#2F8A5B' }} />Paid
        </div>
        <div className="flex items-center gap-1.5 text-sm text-[#4A463E] font-semibold">
          <span className="w-4 h-1.5 rounded-full inline-block" style={{ background: '#C2483C' }} />Overdue
        </div>
        <div className="flex items-center gap-1.5 text-sm text-[#4A463E] font-semibold">
          <span className="w-4 h-1.5 rounded-full inline-block" style={{ background: '#D5CFC4' }} />Upcoming
        </div>
        {hasRepeatDays && (
          <div className="flex items-center gap-1.5 text-sm text-[#4A463E] font-semibold">
            <span className="w-3 h-3 rounded-sm inline-block" style={{ background: '#F6F4EF', border: '1px dashed #DCD6CB' }} />Day off
          </div>
        )}
        {pauses.length > 0 && (
          <div className="flex items-center gap-1.5 text-sm text-[#4A463E] font-semibold">
            <span className="w-3 h-3 rounded-sm inline-block" style={{ background: 'repeating-linear-gradient(45deg, #EFEBE3, #EFEBE3 3px, #E6E1D7 3px, #E6E1D7 6px)', border: '1px solid #E2DED6' }} />Paused
          </div>
        )}
        {hospitalizedRanges.length > 0 && (
          <div className="flex items-center gap-1.5 text-sm text-[#4A463E] font-semibold">
            <Cross style={{ width: 10, height: 10, color: '#C2483C' }} strokeWidth={2.5} />Hospitalized
          </div>
        )}
        <div className="flex items-center gap-1.5 text-sm text-[#4A463E] font-semibold">
          <span className="w-3 h-3 rounded-sm inline-block" style={{ border: '1.5px solid #137A6B' }} />Today
        </div>
        <div className="flex items-center gap-1.5 text-sm text-[#4A463E] font-semibold">
          <span className="inline-block" style={{ width: 7, height: 7, background: '#7C3AED', transform: 'rotate(45deg)', borderRadius: 1 }} />Scheduled / staff change
        </div>
        {reschedules.length > 0 && (
          <>
            <div className="flex items-center gap-1.5 text-sm text-[#4A463E] font-semibold">
              <span className="w-2.5 h-2.5 rounded-full inline-block" style={{ background: 'transparent', border: '1px solid #B4AEA3' }} />Moved
            </div>
            <div className="flex items-center gap-1.5 text-sm text-[#4A463E] font-semibold">
              <span className="w-2.5 h-2.5 rounded-full inline-block" style={{ background: '#8C8C8C', boxShadow: '0 0 0 1.5px #3F77B5' }} />Makeup
            </div>
          </>
        )}
        {(manualSalaryDay || manualInvoiceDay) && (
          <>
            <div className="w-px h-4 inline-block flex-shrink-0" style={{ background: '#E7E1D6' }} />
            <div className="flex items-center gap-3 text-xs text-[#8A8478]">
              <span className="flex items-center gap-1"><Wallet style={{ width: 11, height: 11 }} /> Salary</span>
              <span className="flex items-center gap-1"><Receipt style={{ width: 11, height: 11 }} /> Invoice</span>
              <span className="flex items-center gap-1">
                <span className="w-2 h-2 rounded-full inline-block" style={{ background: META_COLOR.PENDING }} /> Action needed
              </span>
              <span className="flex items-center gap-1">
                <span className="w-2 h-2 rounded-full inline-block" style={{ background: META_COLOR.DRAFT }} /> Draft
              </span>
              <span className="flex items-center gap-1">
                <span className="w-2 h-2 rounded-full inline-block" style={{ background: META_COLOR.AWAITING_PAY }} /> Confirmed, pay at end
              </span>
            </div>
          </>
        )}
      </div>
    </div>
  );
};

export default CareTimeline;
