// The rows behind "Add days": which shifts are free on a date, what each row starts with, and the
// request body. No React here. Rules and money: backend/services/closedBookingDays.js.
import { addDaysISO, shiftName } from './closedBookingUi';

export const isShiftBased = (o) => o?.service_model === 'SHIFT_BASED';
export const plainAmount = (n) => (Number(n) > 0 ? String(Number(n)) : '');

const dayGap = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
const worksOn = (repeatDays, d) => !repeatDays?.length || repeatDays.map(Number).includes(new Date(`${d}T00:00:00`).getDay());

/** The shifts with nobody on them that day. Live-in has a single unit, the whole day. */
export const freeSlotIds = (o, d) => {
  if (!isShiftBased(o)) return [null];
  if (o.free_shifts[d]) return o.free_shifts[d];
  return d < o.first_day ? o.shifts_before : d > o.last_day ? o.shifts_after : [];
};

/** Whoever worked nearest to that day (on the same shift). On a tie, the later one. */
export const nearestStaff = (o, d, shiftNumber = null) => {
  let best = null;
  for (const a of o.assignments) {
    if (shiftNumber != null && a.shift_number !== shiftNumber) continue;
    const away = d < a.start ? dayGap(d, a.start) : a.end && d > a.end ? dayGap(a.end, d) : 0;
    if (!best || away < best.away || (away === best.away && a.start > best.a.start)) best = { a, away };
  }
  return best?.a || null;
};

const clock = (minutes) => `${String(Math.floor(minutes / 60) % 24).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const shiftTimes = (slot) => {
  if (!slot?.start_time) return { in: '', out: '' };
  const [h, m] = slot.start_time.split(':').map(Number);
  const start = h * 60 + m;
  return { in: clock(start), out: slot.duration_hours ? clock(start + Math.round(slot.duration_hours * 60)) : '' };
};

export const rowKey = (date, slotId) => `${date}|${slotId || ''}`;

/** Rows for the picked dates. A row that is already there keeps what the admin typed. */
export const buildRows = (o, dates, existing, { canPay, canInvoice }) => {
  const kept = new Map(existing.map((r) => [r.key, r]));
  return [...dates].sort().flatMap((date) => {
    const rows = freeSlotIds(o, date).map((slotId) => {
      const key = rowKey(date, slotId);
      if (kept.has(key)) return kept.get(key);
      const slot = o.shifts.find((s) => s.shift_slot_id === slotId) || null;
      const who = nearestStaff(o, date, slot ? slot.shift_number : null);
      return {
        key, date, slotId, slotName: slot ? shiftName(slot) : null,
        on: !slot || Boolean(who && worksOn(slot.repeat_days, date)),
        invoice: canInvoice, invoiceAmount: plainAmount(o.client_rate),
        staff: [{ id: who?.staff_profile_id || '', pay: canPay, amount: plainAmount(who?.daily_rate), ...shiftTimes(slot) }],
      };
    });
    // The day was picked, so at least one shift on it was worked.
    if (rows.length && rows.every((r) => !kept.has(r.key) && !r.on)) (rows.find((r) => r.staff[0].id) || rows[0]).on = true;
    return rows;
  });
};

export const newStaffLine = (canPay) => ({ id: '', pay: canPay, amount: '', in: '', out: '' });

/** The value every item shares, or undefined when they differ. */
export const common = (list) => (list.length && list.every((v) => v === list[0]) ? list[0] : undefined);

export const toRequest = (rows) => rows.filter((r) => r.on).map((r) => ({
  service_date: r.date, shift_slot_id: r.slotId, invoice: r.invoice, invoice_amount: r.invoice ? Number(r.invoiceAmount || 0) : null,
  // A line with nobody chosen is sent too, so the server asks for the person.
  staff: r.staff.map((s) => ({ staff_profile_id: s.id || null, pay: s.pay, amount: s.pay ? Number(s.amount || 0) : null, in_time: s.in || null, out_time: s.out || null })),
}));

/** 'YYYY-MM' → the weeks to draw, Monday first. Blank cells are null. */
export const monthCells = (month) => {
  const first = `${month}-01`;
  const lead = (new Date(`${first}T00:00:00`).getDay() + 6) % 7;
  const cells = Array.from({ length: lead }, () => null);
  for (let d = first; d.startsWith(month); d = addDaysISO(d, 1)) cells.push(d);
  return cells;
};
export const shiftMonth = (month, n) => {
  const [y, m] = month.split('-').map(Number);
  const i = y * 12 + m - 1 + n;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
};
