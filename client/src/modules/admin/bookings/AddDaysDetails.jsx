// Step 2 of "Add days": one setting for every day at the top, and a row per day (or shift) to change
// the ones that were different.
import React, { useState } from 'react';
import { AlertTriangle, Plus, X } from 'lucide-react';
import TimeInput from '../../../components/common/TimeInput';
import { INPUT, LABEL, fmtDay } from './closedBookingUi';
import { common, newStaffLine, plainAmount } from './addDaysModel';

const NUM = `${INPUT} text-right tabular-nums`;
const CHECK = 'h-4 w-4 flex-none accent-blue-600';

function Amount({ value, onChange, label, placeholder = 'Amount', disabled }) {
  return <input type="number" min="0" step="any" aria-label={label} value={value} placeholder={placeholder} disabled={disabled}
    onChange={(e) => onChange(e.target.value)} onWheel={(e) => e.currentTarget.blur()} className={`${NUM} disabled:bg-slate-100 disabled:text-slate-400`} />;
}

// A checkbox for every day at once; a dash when the days differ.
function CheckAll({ values, onChange, disabled, children }) {
  const on = common(values);
  return (
    <label className="flex items-center gap-2 font-semibold">
      <input type="checkbox" className={CHECK} checked={on === true} disabled={disabled} ref={(el) => { if (el) el.indeterminate = on === undefined && values.length > 0; }} onChange={() => onChange(on !== true)} />
      {children}
    </label>
  );
}

// The booking's own staff in a list; anyone else through a search.
function StaffPicker({ value, onChange, people, listed, search, label, mixed = false }) {
  const [finding, setFinding] = useState(false);
  const [text, setText] = useState('');
  const q = text.trim().toLowerCase();
  const found = q.length < 2 ? [] : search.filter((s) => `${s.full_name || ''} ${s.staff_code || ''}`.toLowerCase().includes(q)).slice(0, 6);
  const done = (id) => { setFinding(false); setText(''); if (id) onChange(id); };
  if (finding) {
    return (
      <div>
        <div className="flex items-center gap-1">
          <input autoFocus type="search" aria-label="Search staff by name or code" value={text} placeholder="Name or staff code" onChange={(e) => setText(e.target.value)} className={INPUT} />
          <button type="button" aria-label="Cancel search" onClick={() => done()} className="rounded p-1 text-slate-500 hover:bg-slate-100"><X className="h-4 w-4" /></button>
        </div>
        {q.length >= 2 && (
          <ul className="mt-1 divide-y divide-slate-100 rounded-md border border-slate-200 bg-white">
            {found.map((s) => <li key={s.staff_profile_id}><button type="button" onClick={() => done(s.staff_profile_id)} className="w-full px-2.5 py-1.5 text-left hover:bg-slate-50">{s.full_name} <span className="font-mono text-xs text-slate-500">{s.staff_code}</span></button></li>)}
            {!found.length && <li className="px-2.5 py-1.5 text-slate-500">Nobody found</li>}
          </ul>
        )}
      </div>
    );
  }
  const ids = [...new Set([...listed, value].filter(Boolean))];
  return (
    <select aria-label={label} value={mixed ? 'MIXED' : value} onChange={(e) => (e.target.value === 'FIND' ? setFinding(true) : onChange(e.target.value))} className={INPUT}>
      {mixed && <option value="MIXED" disabled>Different people</option>}
      {!mixed && !value && <option value="" disabled>Choose…</option>}
      {ids.map((id) => <option key={id} value={id}>{people.get(id)?.full_name || 'Unknown'}{people.get(id)?.staff_code ? ` (${people.get(id).staff_code})` : ''}</option>)}
      <option value="FIND">Someone else…</option>
    </select>
  );
}

export default function AddDaysDetails({ options, rows, onChange, people, allStaff, issues, canPay, canInvoice }) {
  const isShift = options.service_model === 'SHIFT_BASED';
  const word = isShift ? 'shift' : 'day';
  const active = rows.filter((r) => r.on);
  const listed = [...new Set([...options.booking_staff.map((s) => s.staff_profile_id), ...rows.flatMap((r) => r.staff.map((s) => s.id))])];
  const picker = { people, listed, search: allStaff };

  const patch = (key, change) => onChange(rows.map((r) => (r.key === key ? { ...r, ...change } : r)));
  // Someone new on a row starts at their own rate on this booking, if they have one.
  const withStaff = (s, id) => ({ ...s, id, amount: plainAmount(options.booking_staff.find((p) => p.staff_profile_id === id)?.daily_rate) });
  const patchStaff = (row, i, change) => patch(row.key, { staff: row.staff.map((s, n) => (n === i ? { ...s, ...change } : s)) });
  const first = (match, fn) => onChange(rows.map((r) => (r.on && match(r) ? { ...r, staff: r.staff.map((s, i) => (i === 0 ? fn(s) : s)) } : r)));

  const groups = isShift ? [...new Set(active.map((r) => r.slotName))] : [null];
  const issuesFor = (row) => issues.filter((x) => x.service_date === row.date && (x.shift_slot_id || null) === (row.slotId || null));

  return (
    <>
      <section className="grid gap-4 rounded-lg border border-slate-200 bg-slate-50 p-4 sm:grid-cols-[2fr_1fr]">
        <div className="flex flex-col gap-2">
          <CheckAll values={active.flatMap((r) => r.staff.map((s) => s.pay))} disabled={!canPay} onChange={(pay) => onChange(rows.map((r) => ({ ...r, staff: r.staff.map((s) => ({ ...s, pay })) })))}>Pay the staff</CheckAll>
          {groups.map((g) => {
            const mine = active.filter((r) => r.slotName === g).map((r) => r.staff[0]);
            const id = common(mine.map((s) => s.id));
            const match = (r) => r.slotName === g;
            return (
              <div key={g || 'day'} className={`grid items-start gap-2 ${g ? 'sm:grid-cols-[4rem_1fr_120px]' : 'sm:grid-cols-[1fr_120px]'}`}>
                {g && <span className="pt-2 text-[13px] text-slate-600">{g}</span>}
                <StaffPicker {...picker} label={g ? `Staff member, ${g}` : 'Staff member, every day'} value={id || ''} mixed={id === undefined && mine.length > 0} onChange={(next) => first(match, (s) => withStaff(s, next))} />
                <Amount label={`Pay per ${word}${g ? `, ${g}` : ''}`} value={common(mine.map((s) => s.amount)) ?? ''} placeholder={common(mine.map((s) => s.amount)) === undefined ? 'Different' : 'Amount'} disabled={!canPay} onChange={(amount) => first(match, (s) => ({ ...s, amount, pay: true }))} />
              </div>
            );
          })}
          <span className="text-xs text-slate-500">Pay per {word}</span>
        </div>
        <div className="flex flex-col gap-2">
          <CheckAll values={active.map((r) => r.invoice)} disabled={!canInvoice} onChange={(invoice) => onChange(rows.map((r) => ({ ...r, invoice })))}>Invoice the client</CheckAll>
          <Amount label={`Invoice per ${word}, every ${word}`} value={common(active.map((r) => r.invoiceAmount)) ?? ''} placeholder={common(active.map((r) => r.invoiceAmount)) === undefined ? 'Different' : 'Amount'} disabled={!canInvoice}
            onChange={(invoiceAmount) => onChange(rows.map((r) => ({ ...r, invoiceAmount, invoice: true })))} />
          <span className="text-xs text-slate-500">Invoice per {word}</span>
        </div>
      </section>

      <div>
        <div className="mb-1 font-semibold">Was any {word} different?</div>
        <p className="text-[13px] text-slate-600">Change it below. For a half day, lower the amounts. Times are only a record{isShift ? '' : ' and can stay empty'}.</p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] border-collapse text-left align-top">
          <thead><tr className={LABEL}>
            <th className="py-2 pr-3">{isShift ? 'Shift worked' : 'Day'}</th><th className="py-2 pr-2">Staff</th><th className="w-[74px] py-2 pr-2">In</th><th className="w-[74px] py-2 pr-2">Out</th><th className="w-[130px] py-2 pr-2">Pay</th><th className="w-[130px] py-2">Invoice</th>
          </tr></thead>
          <tbody>
            {rows.map((row) => {
              const name = `${fmtDay(row.date)}${row.slotName ? `, ${row.slotName}` : ''}`;
              const heading = isShift
                ? <label className="flex items-start gap-2"><input type="checkbox" className={`${CHECK} mt-0.5`} checked={row.on} onChange={(e) => patch(row.key, { on: e.target.checked })} /><span><span className="block font-semibold">{fmtDay(row.date)}</span><span className="text-slate-600">{row.slotName}</span></span></label>
                : <span className="font-semibold">{fmtDay(row.date)}</span>;
              if (!row.on) return <tr key={row.key} className="border-t border-slate-200 text-slate-400"><td className="py-2.5 pr-3">{heading}</td><td colSpan={5} className="py-2.5">Not worked, nothing is recorded</td></tr>;
              const problems = issuesFor(row);
              return (
                <React.Fragment key={row.key}>
                  {row.staff.map((s, i) => (
                    <tr key={i} className={i === 0 ? 'border-t border-slate-200' : ''}>
                      <td className="whitespace-nowrap py-2 pr-3 pt-4 align-top">{i === 0 ? heading : <span className="text-[13px] text-slate-500">Also that day</span>}</td>
                      <td className="py-2 pr-2 align-top">
                        <div className="flex items-start gap-1">
                          <div className="min-w-0 flex-1"><StaffPicker {...picker} label={`Staff member, ${name}`} value={s.id} onChange={(id) => patchStaff(row, i, withStaff(s, id))} /></div>
                          {i > 0 && <button type="button" aria-label={`Remove the second staff member, ${name}`} onClick={() => patch(row.key, { staff: row.staff.slice(0, 1) })} className="mt-1.5 rounded p-1 text-slate-500 hover:bg-slate-100"><X className="h-4 w-4" /></button>}
                        </div>
                        {!isShift && row.staff.length === 1 && <button type="button" onClick={() => patch(row.key, { staff: [...row.staff, newStaffLine(canPay)] })} className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-blue-700 hover:underline"><Plus className="h-3 w-3" />Second person (handover)</button>}
                      </td>
                      <td className="py-2 pr-2 align-top"><TimeInput placeholder="--:--" aria-label={`In time, ${name}`} value={s.in} onChange={(e) => patchStaff(row, i, { in: e.target.value })} className={INPUT} /></td>
                      <td className="py-2 pr-2 align-top"><TimeInput placeholder="--:--" aria-label={`Out time, ${name}`} value={s.out} onChange={(e) => patchStaff(row, i, { out: e.target.value })} className={INPUT} /></td>
                      <td className="py-2 pr-2 align-top"><div className="flex h-9 items-center gap-2">
                        <input type="checkbox" className={CHECK} aria-label={`Pay staff, ${name}`} checked={s.pay} disabled={!canPay} onChange={(e) => patchStaff(row, i, { pay: e.target.checked })} />
                        {s.pay ? <Amount label={`Pay amount, ${name}`} value={s.amount} onChange={(amount) => patchStaff(row, i, { amount })} /> : <span className="text-slate-500">Not paid</span>}
                      </div></td>
                      <td className="py-2 align-top">{i === 0 && <div className="flex h-9 items-center gap-2">
                        <input type="checkbox" className={CHECK} aria-label={`Invoice client, ${name}`} checked={row.invoice} disabled={!canInvoice} onChange={(e) => patch(row.key, { invoice: e.target.checked })} />
                        {row.invoice ? <Amount label={`Invoice amount, ${name}`} value={row.invoiceAmount} onChange={(invoiceAmount) => patch(row.key, { invoiceAmount })} /> : <span className="text-slate-500">Not invoiced</span>}
                      </div>}</td>
                    </tr>
                  ))}
                  {problems.length > 0 && (
                    <tr><td colSpan={6} className="pb-2.5"><ul className="flex flex-col gap-0.5 text-[13px] font-medium text-red-700">
                      {problems.map((p) => <li key={p.message} className="flex items-center gap-1.5"><AlertTriangle className="h-3.5 w-3.5 flex-none" />{p.message}</li>)}
                    </ul></td></tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
