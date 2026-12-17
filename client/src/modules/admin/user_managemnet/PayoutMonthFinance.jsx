// "Month figures" panel in the Record payout window: collapsed to one line ("owed now Rs. X"), open it
// to see how each salary month adds up and where this payout leaves the balance. Display only: the
// recorded bonuses, deductions and advances are already inside "owed now", so nothing here is taken
// off the payout a second time.
import React, { useId, useMemo, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { salaryMonthName } from '../../../components/common/SalaryMonthSelect';
import { ALL_TIME, viewTotals } from './statementMath';
import { Card } from './payoutUi';
import { fmtNum, r2, rs } from './payoutFormat';

const GRID = 'grid grid-cols-[1.4fr_1fr_1fr_1fr_1fr_1fr] gap-2 px-[18px] py-2';
const money = (n) => `${r2(n) < 0 ? '−' : ''}${fmtNum(Math.abs(r2(n)))}`;

/**
 * @param month     the salary month this payout is for (its row is highlighted)
 * @param statement { loading, data, error } — GET /staff/:id/money-statement
 * @param balance   what the staff member is owed now
 * @param pending   { dayChanges, bonus, deduction, rounding, total, after } — this payout
 */
export default function PayoutMonthFinance({ month, statement, balance, pending }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const data = statement.data;
  const rows = useMemo(() => {
    if (!data) return [];
    const keys = new Set(data.months.map((m) => m.month));
    data.entries.forEach((e) => { if (!e.voided && e.salary_month) keys.add(e.salary_month); });
    keys.add(month);
    return [...keys].sort().reverse().map((m) => ({ month: m, ...viewTotals(data, m) }));
  }, [data, month]);

  return (
    <Card className="flex-none overflow-hidden">
      <button type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-3 bg-white px-[18px] py-3 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600">
        <span className="text-sm font-semibold text-slate-900">Month figures <span className="font-normal text-slate-500">· owed now {rs(balance)}</span></span>
        <span className="inline-flex items-center gap-1 text-[13px] font-semibold text-blue-700">{open ? 'Hide' : 'Show'}<ChevronDown className={`h-4 w-4 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" /></span>
      </button>
      {open && (
        <div id={panelId} className="border-t border-slate-200 text-[13px] tabular-nums">
          {statement.loading && <div className="px-[18px] py-3 text-slate-500">Loading the figures…</div>}
          {!statement.loading && !data && <div className="px-[18px] py-3 text-red-700">{statement.error || 'The figures are not available.'}</div>}
          {data && (
            <>
              <div className={`${GRID} bg-slate-50 text-xs font-semibold text-slate-500`}><div>Month</div><div className="text-right">Earned</div><div className="text-right">Bonus / ded.</div><div className="text-right">Advances</div><div className="text-right">Paid</div><div className="text-right">Left</div></div>
              {rows.map((r) => {
                const on = r.month === month;
                return (
                  <div key={r.month} aria-current={on ? 'true' : undefined} className={`${GRID} border-t border-slate-100 ${on ? 'bg-blue-50 shadow-[inset_3px_0_0_#2563eb]' : ''}`}>
                    <div className="font-semibold text-slate-900">{salaryMonthName(r.month, 'short')}</div>
                    <div className="text-right">{fmtNum(r.earned)}</div>
                    <div className="text-right">{money(r.bonuses - r.deductions)}</div>
                    <div className="text-right">{r.advances ? `− ${fmtNum(r.advances)}` : '—'}</div>
                    <div className="text-right">{r.paid ? `− ${fmtNum(r.paid)}` : '—'}</div>
                    <div className="text-right font-bold">{money(r.left)}</div>
                  </div>
                );
              })}
              {(() => { const t = viewTotals(data, ALL_TIME); return (
                <div className={`${GRID} border-t-2 border-slate-300 bg-slate-50 font-bold`}>
                  <div>All time</div><div className="text-right">{fmtNum(t.earned)}</div><div className="text-right">{money(t.bonuses - t.deductions)}</div>
                  <div className="text-right">{t.advances ? `− ${fmtNum(t.advances)}` : '—'}</div><div className="text-right">{t.paid ? `− ${fmtNum(t.paid)}` : '—'}</div><div className="text-right">{money(balance)}</div>
                </div>
              ); })()}
              <div className="border-t border-slate-200 bg-white px-[18px] py-2.5 text-slate-700">
                This payout: <b>{rs(pending.total)}</b> against {salaryMonthName(month)} salary · owed now goes from <b>{rs(balance)}</b> to <b>{rs(pending.after)}</b>.
                <div className="mt-1 text-xs text-slate-500">Recorded bonuses, deductions and advances are already in “owed now”, so they are not taken off twice. Earnings are counted by the month worked.</div>
              </div>
            </>
          )}
        </div>
      )}
    </Card>
  );
}
