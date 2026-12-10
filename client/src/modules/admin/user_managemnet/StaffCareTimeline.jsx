import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowUpRight } from 'lucide-react';

const BOOKING_COLORS = [
  { tint: '#FAEEE7', solid: '#C2603F', border: '#E6C8B9' },
  { tint: '#F2EAF5', solid: '#8C5AA6', border: '#DCC8E3' },
  { tint: '#E8F1F9', solid: '#3F77B5', border: '#C3D8EC' },
  { tint: '#E4F1ED', solid: '#137A6B', border: '#A8D4CC' },
  { tint: '#FBF3E3', solid: '#B07D2A', border: '#E0CDA0' },
];

const STATUS_META = {
  paid:      { bar: '#2F8A5B', label: 'Paid',         pillBg: 'rgba(47,138,91,.22)',  pillColor: '#84D6A4' },
  pending:   { bar: '#C98A2E', label: 'Action needed',pillBg: 'rgba(201,138,46,.24)', pillColor: '#E9C583' },
  skipped:   { bar: '#9A9488', label: 'Skipped',      pillBg: 'rgba(154,148,136,.24)',pillColor: '#C4BFB5' },
  revoked:   { bar: '#C2414B', label: 'Revoked',      pillBg: 'rgba(194,65,75,.24)',  pillColor: '#F0A3A9' },
  scheduled: { bar: '#D5CFC4', label: 'Scheduled',    pillBg: 'rgba(255,255,255,.12)',pillColor: '#CFC9BE' },
  off:       { bar: 'transparent', label: 'Off',      pillBg: 'rgba(255,255,255,.10)', pillColor: '#BCB6AB' },
  leave:     { bar: '#8C5AA6', label: 'On leave',     pillBg: 'rgba(140,90,166,.24)', pillColor: '#D2B4E2' },
  moved:     { bar: '#B4AEA3', label: 'Moved',        pillBg: 'rgba(180,174,163,.24)',pillColor: '#CFC9BE' },
  makeup:    { bar: '#3F77B5', label: 'Makeup shift',  pillBg: 'rgba(63,119,181,.24)', pillColor: '#A9C8E6' },
};

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const fmtFull  = (d) => d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
const fmtShort = (d) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const fmtTime  = (iso) => { if (!iso) return null; const d = new Date(iso); return Number.isNaN(d.getTime()) ? null : d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }); };
// "08:30:00" (Postgres TIME) -> "8:30 AM"
const fmtClock = (t) => {
  if (!t) return null;
  const [h, m] = String(t).split(':').map(Number);
  if (Number.isNaN(h)) return null;
  const d = new Date(2000, 0, 1, h, m || 0);
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
};
const toLocalISO = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
// Parse a DATE value to local midnight. Bare "YYYY-MM-DD" strings are built from their
// parts — new Date('YYYY-MM-DD') is UTC midnight, which lands on the previous day for
// browsers west of UTC.
const parseDay = (v) => {
  if (!v) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v));
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(v);
  if (Number.isNaN(d.getTime())) return null;
  d.setHours(0, 0, 0, 0);
  return d;
};
const isoOf = (v) => { const d = parseDay(v); return d ? toLocalISO(d) : null; };
const moneyFmt = (n) => `Rs ${Math.round(Number(n || 0)).toLocaleString('en-US')}`;
const clientShortOf = (a) => (a.client_name || '').split(' ').slice(-1)[0] || a.client_name || 'Client';
const shiftLabelOf = (a) => a.shift_label || (a.shift_number ? `Shift ${a.shift_number}` : null);

// Day status from the attendance row (if any). Future days with no decision read as scheduled.
const statusFor = (record, isFuture, kind) => {
  if (record) {
    if (record.salary_status === 'PAID') return 'paid';
    if (record.salary_status === 'SKIPPED') return 'skipped';
    if (record.salary_status === 'REVOKED') return 'revoked';
  }
  if (isFuture) return 'scheduled';
  if (kind === 'MAKEUP' && !record) return 'makeup';
  return 'pending';
};

const ENTRY_MODE_LABEL = { AUTO: 'Auto', MANUAL: 'Manual' };

// Day statuses where the staff member was NOT paid for a decided day.
const UNPAID_STATUSES = new Set(['skipped', 'revoked']);
const isUnpaidShift = (s) => s.kind !== 'MOVED' && UNPAID_STATUSES.has(s.status);
// Big diagonal "X" drawn across a day cell. Revoked = red, skipped = dark grey.
const crossBackground = (color) =>
  `linear-gradient(to top right, transparent calc(50% - 1.5px), ${color} calc(50% - 1.5px), ${color} calc(50% + 1.5px), transparent calc(50% + 1.5px)),` +
  `linear-gradient(to bottom right, transparent calc(50% - 1.5px), ${color} calc(50% - 1.5px), ${color} calc(50% + 1.5px), transparent calc(50% + 1.5px))`;
// Hatched bar for a single unpaid shift line.
const hatchedBar = (color) =>
  `repeating-linear-gradient(135deg, ${color} 0 3px, transparent 3px 6px)`;

// Tooltip line for what the client is charged for this shift/day.
const ClientBillLine = ({ bill, isFuture }) => {
  const { row, unit, amount } = bill;
  const status = row?.status;
  const voided = status === 'SKIPPED' || status === 'REVOKED';
  const note = status === 'INVOICED' ? (row.corrected_at ? 'Invoiced · edited' : 'Invoiced')
    : status === 'PENDING' ? 'Not invoiced yet'
    : status === 'SKIPPED' ? 'Skipped, client not charged'
    : status === 'REVOKED' ? 'Invoice revoked'
    : isFuture ? 'Current booking rate' : 'Not invoiced · current rate';
  return (
    <div className="mt-1">
      <div className="flex items-center justify-between">
        <span className="text-[11px] text-[#A8A299]">{unit === 'share' ? 'Client share' : `Client / ${unit}`}</span>
        <span className={`text-xs font-bold ${voided ? 'line-through text-[#8E887E]' : ''}`} style={voided ? undefined : { color: '#A9C8E6' }}>
          {amount == null ? '—' : moneyFmt(amount)}
        </span>
      </div>
      <div className="text-[10px] text-right text-[#8E887E]">{note}</div>
    </div>
  );
};

// Props:
//   assignments       — rows from GET /staff/:id/attendance-calendar (booking_staff_assignments + booking/client/patient joins,
//                        including shift_slot_id/shift_number/shift_label/reschedule_id for SHIFT_BASED bookings)
//   attendanceRecords — rows from the same endpoint (staff_daily_attendance, including shift_slot_id/reschedule_id)
//   reschedules       — rows from the same endpoint (shift_reschedules touching this staff's assignments) — moved-away
//                        origins render as "Moved"; makeup occurrences render on their new date
//   pendingResumptions — rows from the same endpoint: bookings currently PAUSED with a fixed target resume date,
//                        where this staff member's assignment closed exactly on the pause date. Mirrors what
//                        CareTimeline shows on the booking side of a pending resume — days between the pause and
//                        the resume date read as available/off, and from the resume date onward this staff reads
//                        as assigned back to that booking (open-ended unless scheduled_end_date caps it), even
//                        though the real booking_staff_assignments row doesn't exist yet.
//   clientInvoices     — booking_daily_invoices rows for this staff's bookings. null (the default, and what the server
//                        sends to staff viewing their own calendar) hides every client billing figure.
const StaffCareTimeline = ({ assignments: rawAssignments = [], attendanceRecords = [], reschedules = [], leaveDays = [], pendingResumptions = [], clientInvoices = null, interactive = true, onDeleteSalaries, onCorrectSalaries }) => {
  const canSelect = Boolean(onDeleteSalaries || onCorrectSalaries);
  const [monthOffset, setMonthOffset] = useState(0);
  // Select mode (only when the parent passes a salary action): clicking a day with a
  // paid shift toggles it instead of opening the booking, then the action button hands
  // the picked ISO dates to the parent.
  const [selectMode, setSelectMode] = useState(false);
  const [selectedDates, setSelectedDates] = useState([]);
  const toggleSelectedDate = (iso) => setSelectedDates((prev) => (prev.includes(iso) ? prev.filter((d) => d !== iso) : [...prev, iso]));
  const exitSelectMode = () => { setSelectMode(false); setSelectedDates([]); };
  const [hoveredKey, setHoveredKey] = useState(null);
  const navigate = useNavigate();

  const today = useMemo(() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; }, []);

  const visibleMonth = useMemo(() => {
    const d = new Date(today.getFullYear(), today.getMonth() + monthOffset, 1);
    return d;
  }, [today, monthOffset]);

  // Synthesize a placeholder "assignment" for each pending resumption so the rest of
  // this component (colour pool, day lookup, tooltip) treats it exactly like a real
  // future-scheduled one — no separate rendering path needed.
  const assignments = useMemo(() => {
    if (!pendingResumptions.length) return rawAssignments;
    const synthetic = pendingResumptions.map((pr) => ({
      assignment_id: `pending-resume-${pr.booking_id}`,
      booking_id: pr.booking_id,
      booking_code: pr.booking_code || null,
      service_start_date: pr.resume_date,
      service_end_date: pr.scheduled_end_date || null,
      daily_rate: pr.daily_rate,
      client_daily_rate: pr.client_daily_rate,
      assignment_status: 'ACTIVE',
      shift_slot_id: null,
      reschedule_id: null,
      shift_number: null,
      shift_label: null,
      shift_start_time: null,
      client_name: pr.client_name,
      patient_name: pr.patient_name,
      isProjectedResume: true,
    }));
    return [...rawAssignments, ...synthetic];
  }, [rawAssignments, pendingResumptions]);

  // ── Booking colour pool — assigned in service_start_date order ────────────
  const bookingColorMap = useMemo(() => {
    const map = new Map();
    const sorted = [...assignments]
      .filter((a) => a.assignment_status !== 'CANCELLED')
      .sort((a, b) => parseDay(a.service_start_date) - parseDay(b.service_start_date));
    let idx = 0;
    sorted.forEach((a) => {
      if (a.booking_id && !map.has(a.booking_id)) { map.set(a.booking_id, BOOKING_COLORS[idx % BOOKING_COLORS.length]); idx++; }
    });
    return map;
  }, [assignments]);
  const colorFor = (bookingId) => bookingColorMap.get(bookingId) || BOOKING_COLORS[0];

  // ── Attendance lookup: (assignment_id, shift_slot_id|'', dateISO) -> record ─
  // Makeup records (reschedule_id set) are kept out of this map so a natural shift on
  // the makeup's date doesn't pick up the makeup's record.
  const attendanceByKey = useMemo(() => {
    const map = new Map();
    attendanceRecords.forEach((r) => {
      if (r.reschedule_id) return;
      const dateISO = r.service_date?.slice(0, 10);
      if (!dateISO) return;
      map.set(`${r.assignment_id}__${r.shift_slot_id || ''}__${dateISO}`, r);
    });
    return map;
  }, [attendanceRecords]);

  const attendanceByReschedule = useMemo(() => {
    const map = new Map();
    attendanceRecords.forEach((r) => { if (r.reschedule_id) map.set(r.reschedule_id, r); });
    return map;
  }, [attendanceRecords]);

  // Every record per date — used to surface rows no visible shift claimed (cancelled
  // assignment, dated outside the assignment range) so paid money is never hidden.
  const attendanceByDate = useMemo(() => {
    const map = new Map();
    attendanceRecords.forEach((r) => {
      const dateISO = r.service_date?.slice(0, 10);
      if (!dateISO) return;
      if (!map.has(dateISO)) map.set(dateISO, []);
      map.get(dateISO).push(r);
    });
    return map;
  }, [attendanceRecords]);

  // ── Reschedules touching this staff — moved origins + makeup occurrences ──
  const movedOrigins = useMemo(() => {
    const set = new Set();
    reschedules.forEach((r) => set.add(`${r.shift_slot_id}__${r.original_date?.slice(0, 10)}`));
    return set;
  }, [reschedules]);

  // ── Client billing — what the client is charged, as opposed to staff pay ──
  const showClient = Array.isArray(clientInvoices);

  const invoiceByKey = useMemo(() => {
    const map = new Map();
    (clientInvoices || []).forEach((r) => {
      const day = `${r.booking_id}|${r.service_date?.slice(0, 10)}`;
      if (r.reschedule_id) map.set(`makeup|${r.reschedule_id}`, r);
      else if (r.shift_slot_id) map.set(`${day}|shift|${r.shift_slot_id}`, r);
      else if (r.assignment_id) map.set(`${day}|share|${r.assignment_id}`, r);
      else map.set(`${day}|day`, r);
    });
    return map;
  }, [clientInvoices]);

  // The invoice behind one shift line. Without one, the amount is the booking's current client rate.
  const clientBillFor = (s, dateISO) => {
    const { assignment, record } = s;
    const rescheduleId = s.rescheduleId || record?.reschedule_id;
    const slotId = s.shiftSlotId || record?.shift_slot_id || assignment.shift_slot_id;
    const day = `${assignment.booking_id}|${dateISO}`;

    let row, unit;
    if (rescheduleId) { row = invoiceByKey.get(`makeup|${rescheduleId}`); unit = 'shift'; }
    else if (slotId) { row = invoiceByKey.get(`${day}|shift|${slotId}`); unit = 'shift'; }
    else {
      const share = invoiceByKey.get(`${day}|share|${assignment.assignment_id}`);
      row = share || invoiceByKey.get(`${day}|day`);
      unit = share ? 'share' : 'day';
    }

    const rate = slotId ? assignment.client_shift_rate ?? assignment.client_daily_rate : assignment.client_daily_rate;
    return { row, unit, amount: row?.amount ?? rate ?? null };
  };

  const assignmentById = useMemo(() => new Map(assignments.map((a) => [a.assignment_id, a])), [assignments]);

  // ── Approved leave lookup: set of ISO date strings the staff is off ───────
  const leaveSet = useMemo(() => {
    const set = new Set();
    (leaveDays || []).forEach((lv) => {
      const start = parseDay(lv.start_date);
      const end = parseDay(lv.end_date);
      if (!start || !end) return;
      for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
        set.add(toLocalISO(d));
      }
    });
    return set;
  }, [leaveDays]);

  // Among assignments sharing the same shift_slot_id (or, for non-shift bookings,
  // no slot at all) covering this date, pick the latest-starting one per slot —
  // mirrors CareTimeline's getNurseForDay so swaps/back-to-back bookings resolve
  // correctly. Returns one entry per distinct shift slot (or one overall for
  // non-shift bookings), since a staff member can work several shifts in one day.
  const getShiftsForDate = (date) => {
    const dateISO = toLocalISO(date);
    const bestBySlot = new Map(); // key: shift_slot_id || booking_id (non-shift) -> { assignment, start }
    const shifts = [];
    const seenReschedules = new Set();

    for (const a of assignments) {
      if (!a.service_start_date) continue;
      if (a.assignment_status === 'CANCELLED') continue;
      const start = parseDay(a.service_start_date);
      const end = parseDay(a.service_end_date || a.pending_end_date);
      if (!start || date < start || (end && date > end)) continue;

      // One-off makeup assignment (a different staff member covering a moved shift) —
      // its own entry, never competing with the standing assignment for the slot.
      if (a.reschedule_id) {
        if (!seenReschedules.has(a.reschedule_id)) {
          seenReschedules.add(a.reschedule_id);
          shifts.push({ kind: 'MAKEUP', assignment: a, shiftSlotId: a.shift_slot_id, rescheduleId: a.reschedule_id, key: `makeup-${a.reschedule_id}` });
        }
        continue;
      }

      const key = a.shift_slot_id || `booking:${a.booking_id}`;
      const existing = bestBySlot.get(key);
      if (!existing || start > existing.start) bestBySlot.set(key, { assignment: a, start });
    }

    for (const [key, { assignment }] of bestBySlot.entries()) {
      if (assignment.shift_slot_id && movedOrigins.has(`${assignment.shift_slot_id}__${dateISO}`)) {
        shifts.push({ kind: 'MOVED', assignment, shiftSlotId: assignment.shift_slot_id, key: `moved-${key}` });
        continue;
      }
      shifts.push({ kind: 'NATURAL', assignment, shiftSlotId: assignment.shift_slot_id || null, key });
    }

    // Makeup occurrences landing on this date where the makeup was given to this
    // staff's standing assignment (same staff covers their own moved shift).
    reschedules.forEach((r) => {
      if (r.new_date?.slice(0, 10) !== dateISO) return;
      if (seenReschedules.has(r.reschedule_id)) return;
      const makeupAssignment = assignmentById.get(r.assignment_id);
      if (!makeupAssignment || makeupAssignment.assignment_status === 'CANCELLED') return;
      seenReschedules.add(r.reschedule_id);
      shifts.push({ kind: 'MAKEUP', assignment: makeupAssignment, shiftSlotId: r.shift_slot_id, rescheduleId: r.reschedule_id, newStartTime: r.new_start_time, key: `makeup-${r.reschedule_id}` });
    });

    return shifts;
  };

  const buildDay = (date) => {
    const dateISO = toLocalISO(date);
    const isToday = date.getTime() === today.getTime();
    const isFuture = date.getTime() > today.getTime();
    // Leave no longer hides the day's shifts — if a shift was worked/paid on a leave
    // day it still shows (and still counts), with the leave flagged alongside it.
    const isLeave = leaveSet.has(dateISO);
    const usedRecordIds = new Set();

    const shifts = getShiftsForDate(date).map((s) => {
      const { assignment, kind, shiftSlotId, rescheduleId } = s;
      const color = colorFor(assignment.booking_id);
      const base = {
        key: s.key, kind, assignment, color,
        clientShort: clientShortOf(assignment),
        shiftLabel: shiftLabelOf(assignment),
        startTime: fmtClock(s.newStartTime || assignment.shift_start_time),
      };

      if (kind === 'MOVED') return { ...base, status: 'moved' };
      base.shiftSlotId = shiftSlotId;
      base.rescheduleId = rescheduleId;

      const record = kind === 'MAKEUP'
        ? (attendanceByReschedule.get(rescheduleId)
          || (assignment.reschedule_id ? attendanceByKey.get(`${assignment.assignment_id}__${shiftSlotId || ''}__${dateISO}`) : undefined))
        : attendanceByKey.get(`${assignment.assignment_id}__${shiftSlotId || ''}__${dateISO}`);
      if (record) usedRecordIds.add(record.attendance_id);

      return { ...base, record, status: statusFor(record, isFuture, kind) };
    });

    // Attendance rows no visible shift claimed — still real pay, so show them.
    (attendanceByDate.get(dateISO) || []).forEach((r) => {
      if (usedRecordIds.has(r.attendance_id)) return;
      const assignment = assignmentById.get(r.assignment_id)
        || { assignment_id: r.assignment_id, booking_id: r.booking_id, client_name: null, daily_rate: r.salary_amount };
      const start = parseDay(assignment.service_start_date);
      const end = parseDay(assignment.service_end_date);
      const inRange = start && date >= start && (!end || date <= end);
      shifts.push({
        key: `orphan-${r.attendance_id}`,
        kind: 'ORPHAN',
        assignment,
        record: r,
        color: colorFor(assignment.booking_id),
        status: statusFor(r, false, 'ORPHAN'),
        clientShort: clientShortOf(assignment),
        shiftLabel: shiftLabelOf(assignment),
        startTime: fmtClock(assignment.shift_start_time),
        orphanReason: assignment.assignment_status === 'CANCELLED'
          ? 'Recorded on a cancelled assignment'
          : inRange ? 'Not matched to a scheduled shift' : 'Recorded outside the assignment dates',
      });
    });

    if (shifts.length === 0) {
      return { date, dateISO, isToday, isWork: false, isLeave, status: isLeave ? 'leave' : 'off' };
    }

    if (showClient) {
      shifts.forEach((s) => { if (s.kind !== 'MOVED') s.clientBill = clientBillFor(s, dateISO); });
    }

    shifts.sort((a, b) => (a.assignment.shift_number || 0) - (b.assignment.shift_number || 0));

    // Last day before a scheduled COMPLETION/TERMINATION takes effect on that booking.
    const endingShift = shifts.find((s) => !s.assignment.service_end_date && s.assignment.pending_end_date
      && isoOf(s.assignment.pending_end_date) === dateISO);

    return { date, dateISO, isToday, isWork: true, isLeave, shifts, color: shifts[0].color, endingShift };
  };

  const monthGrid = useMemo(() => {
    const y = visibleMonth.getFullYear();
    const m = visibleMonth.getMonth();
    const first = new Date(y, m, 1);
    const lead = (first.getDay() + 6) % 7; // Monday-start offset
    const daysInMonth = new Date(y, m + 1, 0).getDate();

    const cells = [];
    for (let i = 0; i < lead; i++) cells.push({ blank: true, key: `lead-${i}` });
    for (let d = 1; d <= daysInMonth; d++) cells.push({ blank: false, key: `d-${d}`, ...buildDay(new Date(y, m, d)) });
    while (cells.length % 7 !== 0) cells.push({ blank: true, key: `trail-${cells.length}` });

    const weeks = [];
    for (let w = 0; w < cells.length / 7; w++) {
      const slice = cells.slice(w * 7, w * 7 + 7);
      const real = slice.filter((c) => !c.blank);
      const range = real.length ? `${fmtShort(real[0].date)} – ${fmtShort(real[real.length - 1].date)}` : '';
      weeks.push({ label: `Week ${w + 1}`, range, days: slice });
    }
    return weeks;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleMonth, assignments, attendanceByKey, attendanceByReschedule, attendanceByDate, assignmentById, bookingColorMap, leaveSet, movedOrigins, reschedules, invoiceByKey, showClient, today]);

  const monthAgg = useMemo(() => {
    let paid = 0, pending = 0, skipped = 0, revoked = 0, scheduled = 0, earned = 0, potential = 0, leave = 0;
    monthGrid.forEach((week) => week.days.forEach((c) => {
      if (c.blank) return;
      if (c.isLeave) leave++;
      if (!c.isWork) return;
      (c.shifts || []).forEach((s) => {
        // ?? not || — a confirmed Rs.0 day (e.g. coverage gap) must stay Rs.0.
        if (s.status === 'paid') { paid++; earned += Number(s.record?.salary_amount ?? s.assignment.daily_rate ?? 0); }
        else if (s.status === 'pending' || s.status === 'makeup') pending++;
        else if (s.status === 'skipped') skipped++;
        else if (s.status === 'revoked') revoked++;
        else if (s.status === 'scheduled') { scheduled++; potential += Number(s.assignment.daily_rate || 0); }
      });
    }));
    return { paid, pending, skipped, revoked, scheduled, earned, potential, leave, worked: paid + pending + skipped };
  }, [monthGrid]);

  // Deduped by invoice id: two shift lines can point at the same whole-day invoice.
  const monthInvoiced = useMemo(() => {
    const byId = new Map();
    monthGrid.forEach((week) => week.days.forEach((c) => {
      (c.shifts || []).forEach((s) => {
        const row = s.clientBill?.row;
        if (row?.status === 'INVOICED') byId.set(row.daily_invoice_id, Number(row.amount || 0));
      });
    }));
    return [...byId.values()].reduce((sum, n) => sum + n, 0);
  }, [monthGrid]);

  const legend = useMemo(() => {
    const seen = new Set();
    const result = [];
    monthGrid.forEach((week) => week.days.forEach((c) => {
      if (c.blank || !c.isWork) return;
      (c.shifts || []).forEach((s) => {
        const id = s.assignment.booking_id;
        if (seen.has(id)) return;
        seen.add(id);
        result.push({ id, name: s.assignment.client_name || 'Client', code: s.assignment.booking_code, color: s.color });
      });
    }));
    return result;
  }, [monthGrid]);

  const monthAssigned = monthAgg.paid + monthAgg.pending + monthAgg.skipped + monthAgg.revoked + monthAgg.scheduled;
  const pct = (n) => (monthAssigned ? (n / monthAssigned) * 100 : 0);

  return (
    <div className="bg-white border border-[#ECE7DF] rounded-2xl p-6">
      {/* ── Header ── */}
      <div className="flex items-start justify-between gap-4 flex-wrap mb-5">
        <div>
          <div className="flex items-center gap-3">
            <h2 className="text-lg font-bold text-[#2A2722] tracking-tight">Work & pay calendar</h2>
            <span className="text-xs font-semibold text-[#9A9488] hidden sm:inline">Hover a day for the shifts worked</span>
          </div>
          <p className="text-sm text-[#6F6A60] mt-1">Each block is one calendar day; multiple shifts on the same day stack as separate bars. Colour shows the booking.</p>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          {canSelect && (
            <button
              onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}
              className="px-2.5 h-8 rounded-lg border text-xs font-semibold transition"
              style={selectMode
                ? { background: '#FEE2E2', borderColor: '#FCA5A5', color: '#991B1B' }
                : { background: '#fff', borderColor: '#E7E1D6', color: '#5A554B' }}
            >
              {selectMode ? 'Cancel selection' : 'Select dates'}
            </button>
          )}
          {monthOffset !== 0 && (
            <button
              onClick={() => setMonthOffset(0)}
              className="px-2.5 h-8 rounded-lg border text-xs font-semibold transition"
              style={{ background: '#FEF9C3', borderColor: '#FDE047', color: '#713F12' }}
            >
              Jump to today
            </button>
          )}
          <span className="text-xs font-semibold text-[#8A8478] min-w-[90px] text-right hidden sm:inline">
            {visibleMonth.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
          </span>
          <div className="flex gap-1.5">
            <button
              onClick={() => setMonthOffset((o) => o - 1)}
              className="w-8 h-8 rounded-lg border border-[#E7E1D6] bg-white text-[#5A554B] hover:bg-slate-50 transition flex items-center justify-center text-lg leading-none"
            >‹</button>
            <button
              onClick={() => setMonthOffset((o) => o + 1)}
              className="w-8 h-8 rounded-lg border border-[#E7E1D6] bg-white text-[#5A554B] hover:bg-slate-50 transition flex items-center justify-center text-lg leading-none"
            >›</button>
          </div>
        </div>
      </div>

      {selectMode && (
        <div className="flex items-center justify-between gap-3 flex-wrap bg-rose-50 border border-rose-200 rounded-xl px-4 py-2.5 mb-4">
          <span className="text-sm text-rose-800">
            {selectedDates.length === 0
              ? 'Click days with paid salary to select them (works across months).'
              : `${selectedDates.length} day${selectedDates.length === 1 ? '' : 's'} selected`}
          </span>
          <div className="flex items-center gap-2">
            {selectedDates.length > 0 && (
              <button onClick={() => setSelectedDates([])} className="text-xs font-semibold text-rose-700 hover:underline">Clear</button>
            )}
            {onCorrectSalaries && (
              <button
                disabled={selectedDates.length === 0}
                onClick={() => { onCorrectSalaries(selectedDates); exitSelectMode(); }}
                className="px-3 h-8 rounded-lg bg-blue-600 text-white text-xs font-semibold hover:bg-blue-500 disabled:opacity-50 transition"
              >
                Correct amounts
              </button>
            )}
            {onDeleteSalaries && (
              <button
                disabled={selectedDates.length === 0}
                onClick={() => { onDeleteSalaries(selectedDates); exitSelectMode(); }}
                className="px-3 h-8 rounded-lg bg-rose-600 text-white text-xs font-semibold hover:bg-rose-500 disabled:opacity-50 transition"
              >
                Delete salaries
              </button>
            )}
          </div>
        </div>
      )}

      {/* ── Month summary ── */}
      <div className="bg-[#FBF9F4] border border-[#EFEAE0] rounded-xl px-4 py-3 mb-5">
        <div className="flex items-end justify-between gap-4 flex-wrap mb-3">
          <div className="flex items-baseline gap-2 flex-wrap">
            <span className="text-xl font-extrabold text-[#2A2722] tracking-tight">
              {visibleMonth.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
            </span>
            <span className="text-sm text-[#6F6A60]">
              {monthAgg.worked} shift{monthAgg.worked !== 1 ? 's' : ''} worked · {moneyFmt(monthAgg.earned)} earned
              {monthAgg.scheduled > 0 && ` · ${monthAgg.scheduled} scheduled (${moneyFmt(monthAgg.potential)} forecast)`}
              {monthAgg.leave > 0 && ` · ${monthAgg.leave} leave day${monthAgg.leave !== 1 ? 's' : ''}`}
              {showClient && ` · ${moneyFmt(monthInvoiced)} invoiced to clients`}
            </span>
          </div>
          <div className="flex gap-4 flex-wrap">
            {[
              { count: monthAgg.paid, color: STATUS_META.paid.bar, label: 'paid' },
              { count: monthAgg.pending, color: STATUS_META.pending.bar, label: 'pending' },
              { count: monthAgg.skipped, color: STATUS_META.skipped.bar, label: 'skipped' },
              ...(monthAgg.revoked > 0 ? [{ count: monthAgg.revoked, color: STATUS_META.revoked.bar, label: 'revoked' }] : []),
              { count: monthAgg.scheduled, color: STATUS_META.scheduled.bar, label: 'scheduled' },
              ...(monthAgg.leave > 0 ? [{ count: monthAgg.leave, color: STATUS_META.leave.bar, label: 'leave' }] : []),
            ].map(({ count, color, label }) => (
              <div key={label} className="flex items-center gap-1.5 text-xs font-semibold text-[#5A554B]">
                <span className="w-2.5 h-2.5 rounded-sm inline-block" style={{ background: color }} />
                {count} {label}
              </div>
            ))}
          </div>
        </div>
        <div className="flex h-2.5 rounded-full overflow-hidden" style={{ background: '#EAE5DB' }}>
          {monthAgg.paid > 0      && <div style={{ width: `${pct(monthAgg.paid)}%`,      background: STATUS_META.paid.bar }} />}
          {monthAgg.pending > 0   && <div style={{ width: `${pct(monthAgg.pending)}%`,   background: STATUS_META.pending.bar }} />}
          {monthAgg.skipped > 0   && <div style={{ width: `${pct(monthAgg.skipped)}%`,   background: STATUS_META.skipped.bar }} />}
          {monthAgg.revoked > 0   && <div style={{ width: `${pct(monthAgg.revoked)}%`,   background: STATUS_META.revoked.bar }} />}
          {monthAgg.scheduled > 0 && <div style={{ width: `${pct(monthAgg.scheduled)}%`, background: STATUS_META.scheduled.bar }} />}
        </div>
      </div>

      {/* ── Weekday header ── */}
      <div className="flex items-stretch gap-4 mb-2">
        <div className="w-20 sm:w-24 flex-shrink-0" />
        <div className="flex-1 grid grid-cols-7 gap-1.5 sm:gap-2">
          {WEEKDAYS.map((w) => (
            <div key={w} className="text-[11px] font-bold uppercase tracking-wider text-[#A39D91] text-center">{w}</div>
          ))}
        </div>
      </div>

      {/* ── Week rows ── */}
      <div className="flex flex-col gap-3">
        {monthGrid.map((week) => (
          <div key={week.label} className="flex items-stretch gap-4">
            <div className="w-20 sm:w-24 flex-shrink-0 pt-1.5">
              <div className="text-sm font-bold text-[#3A362F]">{week.label}</div>
              <div className="text-xs text-[#A39D91] mt-0.5 hidden sm:block">{week.range}</div>
            </div>
            <div className="flex-1 grid grid-cols-7 gap-1.5 sm:gap-2" style={{ overflow: 'visible' }}>
              {week.days.map((cell) => {
                if (cell.blank) {
                  return <div key={cell.key} style={{ aspectRatio: '1/1', border: '1px dashed #EAE5DB', borderRadius: 12 }} />;
                }

                const isHovered = hoveredKey === cell.dateISO;
                const shifts = cell.shifts || [];
                const hasPaid = shifts.some((s) => s.status === 'paid');
                const realShifts = shifts.filter((s) => s.kind !== 'MOVED');
                // Whole day crossed out only when every real shift that day went unpaid.
                const allUnpaid = cell.isWork && realShifts.length > 0 && realShifts.every(isUnpaidShift);
                const unpaidColor = realShifts.some((s) => s.status === 'revoked') ? '#C2414B' : '#6E685D';
                const unpaidLabel = realShifts.every((s) => s.status === 'revoked') ? 'REVOKED'
                  : realShifts.every((s) => s.status === 'skipped') ? 'SKIPPED' : 'NOT PAID';
                const isSelected = selectedDates.includes(cell.dateISO);
                const isClickable = selectMode
                  ? hasPaid
                  : interactive && cell.isWork && shifts.some((s) => s.assignment?.booking_id && s.kind !== 'MOVED');

                return (
                  <div
                    key={cell.key}
                    className={`relative flex flex-col justify-between rounded-xl p-1.5 sm:p-2 select-none ${isClickable ? 'cursor-pointer' : 'cursor-default'}`}
                    style={{
                      aspectRatio: '1/1',
                      background: allUnpaid ? '#F1EEE9' : cell.isWork ? cell.color.tint : cell.isLeave ? '#F3ECF7' : '#FCFBF8',
                      border: cell.isToday ? '1.5px solid #137A6B' : allUnpaid ? `1.5px dashed ${unpaidColor}` : cell.isWork ? `1px solid ${cell.isLeave ? '#DCC8E3' : cell.color.border}` : cell.isLeave ? '1px solid #DCC8E3' : '1px dashed #DBD5CA',
                      boxShadow: isSelected ? '0 0 0 3px rgba(225,29,72,.55)' : cell.isToday ? '0 0 0 3px rgba(19,122,107,.13)' : isHovered ? '0 12px 26px rgba(40,33,22,.18)' : 'none',
                      opacity: selectMode && !hasPaid && !cell.blank ? 0.45 : 1,
                      transform: isHovered ? 'translateY(-3px)' : 'none',
                      transition: 'transform .15s ease, box-shadow .15s ease',
                      zIndex: isHovered ? 30 : 'auto',
                    }}
                    onMouseEnter={() => setHoveredKey(cell.dateISO)}
                    onMouseLeave={() => setHoveredKey(null)}
                    onClick={isClickable ? () => {
                      if (selectMode) { toggleSelectedDate(cell.dateISO); return; }
                      const target = shifts.find((s) => s.kind !== 'MOVED');
                      if (target) navigate(`/admin/bookings/${target.assignment.booking_id}/detail`);
                    } : undefined}
                  >
                    {allUnpaid && (
                      <>
                        <div
                          className="absolute inset-0 rounded-xl pointer-events-none"
                          style={{ background: crossBackground(unpaidColor), opacity: 0.55 }}
                        />
                        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                          <span
                            className="text-[8px] sm:text-[9px] font-extrabold tracking-wider leading-none px-1.5 py-[3px] rounded"
                            style={{ background: unpaidColor, color: '#fff', boxShadow: '0 1px 3px rgba(0,0,0,.2)' }}
                          >
                            {unpaidLabel}
                          </span>
                        </div>
                      </>
                    )}
                    <div className="flex items-center justify-between">
                      <span className="flex items-center gap-1">
                        <span
                          className="text-[11px] font-bold leading-none"
                          style={{
                            fontFamily: 'monospace',
                            color: allUnpaid ? unpaidColor : cell.isToday ? '#0C5C50' : cell.isWork ? '#5A554B' : '#B4AEA3',
                            textDecoration: allUnpaid ? 'line-through' : 'none',
                            textDecorationThickness: 2,
                          }}
                        >
                          {cell.date.getDate()}
                        </span>
                        {cell.isWork && cell.isLeave && (
                          <span className="text-[8px] font-bold leading-none px-1 py-[1px] rounded" style={{ background: '#E9DDF0', color: '#7A4A94' }} title="On approved leave">L</span>
                        )}
                        {shifts.some((s) => s.record?.corrected_at) && (
                          <span className="text-[8px] font-bold leading-none px-1 py-[1px] rounded" style={{ background: '#DBEAFE', color: '#1D4ED8' }} title="Salary amount edited">E</span>
                        )}
                        {cell.endingShift && (
                          <span className="text-[8px] font-bold leading-none px-1 py-[1px] rounded" style={{ background: '#FDE2E1', color: '#A23A3A' }} title="Booking ends">END</span>
                        )}
                      </span>
                      <div className="flex items-center gap-0.5 flex-shrink-0">
                        {shifts.map((s) => (
                          <span
                            key={s.key}
                            className="w-1.5 h-1.5 sm:w-2 sm:h-2 rounded-full flex-shrink-0"
                            style={{ background: s.color.solid, opacity: s.kind === 'MOVED' ? 0.35 : 1 }}
                          />
                        ))}
                      </div>
                    </div>

                    {cell.isWork ? (
                      <div>
                        <div
                          className="text-[9px] sm:text-[10px] leading-tight truncate font-medium"
                          style={{
                            color: allUnpaid ? unpaidColor : cell.isToday ? '#137A6B' : '#8B857A',
                            textDecoration: allUnpaid ? 'line-through' : 'none',
                          }}
                        >
                          {shifts.length > 1 ? `${shifts.length} shifts` : shifts[0].clientShort}
                        </div>
                        <div className="flex flex-col gap-[2px] mt-1">
                          {shifts.map((s) => {
                            const unpaid = isUnpaidShift(s);
                            const bar = STATUS_META[s.status]?.bar || '#D5CFC4';
                            return (
                              <div
                                key={s.key}
                                className="rounded-full w-full"
                                style={{
                                  height: unpaid ? 5 : 3,
                                  background: unpaid ? hatchedBar(bar) : bar,
                                  outline: unpaid ? `1px solid ${bar}` : 'none',
                                  opacity: s.status === 'scheduled' || s.kind === 'MOVED' ? 0.55 : 1,
                                }}
                              />
                            );
                          })}
                        </div>
                      </div>
                    ) : cell.isLeave ? (
                      <div className="text-[10px] font-semibold mt-auto" style={{ color: '#8C5AA6' }}>Leave</div>
                    ) : (
                      <div className="text-[10px] font-semibold text-[#BCB6AB] mt-auto">Off</div>
                    )}

                    {/* Hover tooltip */}
                    {isHovered && (
                      <div
                        className="absolute pointer-events-none"
                        style={{
                          bottom: 'calc(100% + 10px)', left: '50%', transform: 'translateX(-50%)', width: 240,
                          background: '#23211C', borderRadius: 12, padding: '12px 13px',
                          boxShadow: '0 18px 38px rgba(28,23,15,.36)', border: '1px solid rgba(255,255,255,.08)', zIndex: 50,
                        }}
                      >
                        <div className="text-xs font-bold text-white">{fmtFull(cell.date)}{cell.isToday ? ' · Today' : ''}</div>

                        {cell.isLeave && (
                          <div className="mt-2">
                            <span className="inline-block text-[10px] font-bold px-2 py-0.5 rounded-full" style={{ background: STATUS_META.leave.pillBg, color: STATUS_META.leave.pillColor }}>
                              On approved leave
                            </span>
                          </div>
                        )}

                        {cell.isWork ? (
                          shifts.map((s, i) => {
                            const meta = STATUS_META[s.status] || STATUS_META.pending;
                            const pendingEnd = !s.assignment.service_end_date && s.assignment.pending_end_date ? parseDay(s.assignment.pending_end_date) : null;
                            const pillLabel = s.assignment.isProjectedResume
                              ? 'Pending resume'
                              : s.kind === 'MAKEUP' && !s.record && s.status !== 'scheduled' ? 'Makeup shift' : meta.label;
                            return (
                              <div key={s.key} style={{ marginTop: 10 }}>
                                {i > 0 && <div className="h-px mb-2" style={{ background: 'rgba(255,255,255,.12)' }} />}
                                <div className="flex items-center gap-1.5">
                                  <span className="w-2 h-2 rounded-full flex-shrink-0" style={{ background: s.color.solid }} />
                                  <span className="text-xs font-semibold text-[#F2EFE8] truncate">{s.assignment.client_name || 'Client'}</span>
                                  {s.assignment.booking_code && <span className="text-[10px] text-[#A8A299] flex-shrink-0">{s.assignment.booking_code}</span>}
                                </div>
                                {(s.shiftLabel || s.startTime || s.kind === 'MAKEUP') && (
                                  <div className="text-[11px] text-[#A8A299] ml-3.5">
                                    {[s.shiftLabel, s.startTime && `starts ${s.startTime}`, s.kind === 'MAKEUP' && 'makeup'].filter(Boolean).join(' · ')}
                                  </div>
                                )}
                                {s.assignment.patient_name && (
                                  <div className="text-[11px] text-[#A8A299] ml-3.5">Patient: {s.assignment.patient_name}</div>
                                )}
                                {s.kind === 'MOVED' ? (
                                  <div className="mt-1.5">
                                    <span className="inline-block text-[10px] font-bold px-2 py-0.5 rounded-full" style={{ background: meta.pillBg, color: meta.pillColor }}>
                                      Moved to another date
                                    </span>
                                  </div>
                                ) : (
                                  <>
                                    <div className="flex items-center justify-between mt-1.5">
                                      <span className="text-[11px] text-[#A8A299]">{s.status === 'scheduled' ? 'Will earn' : showClient ? 'Staff pay' : 'Rate'}</span>
                                      {isUnpaidShift(s) ? (
                                        <span className="flex items-center gap-1.5">
                                          <span className="text-xs font-bold text-[#8E887E] line-through decoration-2" style={{ textDecorationColor: '#F0A3A9' }}>
                                            {moneyFmt(s.record?.salary_amount ?? s.assignment.daily_rate)}
                                          </span>
                                          <span className="text-xs font-bold" style={{ color: '#F0A3A9' }}>Rs 0</span>
                                        </span>
                                      ) : (
                                        <span className="text-xs font-bold text-white">
                                          {moneyFmt(s.record?.salary_amount ?? s.assignment.daily_rate)}
                                        </span>
                                      )}
                                    </div>
                                    {s.clientBill && <ClientBillLine bill={s.clientBill} isFuture={cell.date > today} />}
                                    {s.record?.hours_served != null && (
                                      <div className="flex items-center justify-between mt-1">
                                        <span className="text-[11px] text-[#A8A299]">Hours served</span>
                                        <span className="text-xs font-bold text-white">{Number(s.record.hours_served)}h</span>
                                      </div>
                                    )}
                                    {(fmtTime(s.record?.in_time) || fmtTime(s.record?.out_time)) && (
                                      <div className="flex items-center justify-between mt-1">
                                        <span className="text-[11px] text-[#A8A299]">In / Out</span>
                                        <span className="text-xs font-bold text-white">
                                          {fmtTime(s.record?.in_time) || '—'} – {fmtTime(s.record?.out_time) || '—'}
                                        </span>
                                      </div>
                                    )}
                                    <div className="mt-1.5 flex items-center justify-between gap-2">
                                      <span className="inline-block text-[10px] font-bold px-2 py-0.5 rounded-full" style={{ background: meta.pillBg, color: meta.pillColor }}>
                                        {pillLabel}
                                      </span>
                                      {s.record?.entry_mode && (
                                        <span className="text-[10px] text-[#8E887E]">{ENTRY_MODE_LABEL[s.record.entry_mode] || s.record.entry_mode} entry</span>
                                      )}
                                    </div>
                                    {s.record?.corrected_at && (
                                      <div className="text-[10px] mt-1" style={{ color: '#A9C8E6' }}>Amount edited on {fmtShort(new Date(s.record.corrected_at))}</div>
                                    )}
                                    {s.record?.decided_by_name && (
                                      <div className="text-[10px] text-[#8E887E] mt-1">by {s.record.decided_by_name}</div>
                                    )}
                                    {s.record?.notes && (
                                      <div className="text-[10px] text-[#C9C3B8] mt-1 italic" style={{ wordBreak: 'break-word' }}>“{s.record.notes}”</div>
                                    )}
                                    {s.kind === 'ORPHAN' && (
                                      <div className="text-[10px] mt-1" style={{ color: '#E9C583' }}>{s.orphanReason}</div>
                                    )}
                                  </>
                                )}
                                {pendingEnd && (
                                  <div className="text-[10px] mt-1" style={{ color: '#F0A3A9' }}>
                                    Booking {s.assignment.pending_end_action_type === 'TERMINATION' ? 'terminates' : 'completes'} on {fmtShort(pendingEnd)}
                                  </div>
                                )}
                              </div>
                            );
                          })
                        ) : !cell.isLeave ? (
                          <div className="text-[11px] text-[#A8A299] mt-2">No assignment this day</div>
                        ) : null}

                        {isClickable && (
                          <div className="flex items-center gap-1 text-[10px] text-[#A8A299] mt-2">
                            <ArrowUpRight style={{ width: 10, height: 10 }} /> {selectMode ? 'Click to select' : 'Click to open booking'}
                          </div>
                        )}

                        <div className="absolute" style={{ top: '100%', left: '50%', transform: 'translateX(-50%)', width: 0, height: 0, borderLeft: '6px solid transparent', borderRight: '6px solid transparent', borderTop: '7px solid #23211C' }} />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {/* ── Legend ── */}
      <div className="flex items-center gap-4 flex-wrap mt-5 pt-4 border-t border-[#EFEAE0]">
        {legend.length > 0 && (
          <>
            <span className="text-[11px] font-bold uppercase tracking-wider text-[#A39D91]">This month</span>
            {legend.map((b) => (
              <div key={b.id} className="flex items-center gap-1.5 text-sm text-[#4A463E] font-semibold">
                <span className="w-3 h-3 rounded-sm inline-block" style={{ background: b.color.solid }} />
                {b.name}
                {b.code && <span className="text-xs font-medium text-[#A39D91]">{b.code}</span>}
              </div>
            ))}
            <div className="w-px h-4 inline-block flex-shrink-0" style={{ background: '#E7E1D6' }} />
          </>
        )}
        {['paid', 'pending', 'skipped', 'revoked', 'scheduled', 'moved'].map((k) => (
          <div key={k} className="flex items-center gap-1.5 text-sm text-[#4A463E] font-semibold">
            {UNPAID_STATUSES.has(k) ? (
              <span
                className="w-4 h-4 rounded inline-block"
                style={{ background: `${crossBackground(STATUS_META[k].bar)}, #F1EEE9`, border: `1px dashed ${STATUS_META[k].bar}` }}
              />
            ) : (
              <span className="w-4 h-1.5 rounded-full inline-block" style={{ background: STATUS_META[k].bar }} />
            )}
            {STATUS_META[k].label}{UNPAID_STATUSES.has(k) ? ' (not paid)' : ''}
          </div>
        ))}
        <div className="flex items-center gap-1.5 text-sm text-[#4A463E] font-semibold">
          <span className="w-3 h-3 rounded-sm inline-block" style={{ background: STATUS_META.leave.bar }} />On leave
        </div>
        <div className="flex items-center gap-1.5 text-sm text-[#4A463E] font-semibold">
          <span className="text-[8px] font-bold leading-none px-1 py-[2px] rounded" style={{ background: '#DBEAFE', color: '#1D4ED8' }}>E</span>Salary edited
        </div>
        <div className="flex items-center gap-1.5 text-sm text-[#4A463E] font-semibold">
          <span className="text-[8px] font-bold leading-none px-1 py-[2px] rounded" style={{ background: '#FDE2E1', color: '#A23A3A' }}>END</span>Booking ends
        </div>
      </div>
    </div>
  );
};

export default StaffCareTimeline;
