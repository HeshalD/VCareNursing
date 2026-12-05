import React from 'react';
import { ChevronDown, CheckSquare, Square } from 'lucide-react';
import { StaffLink } from '../components/EntityLinks';
import StaffSheetsPanel from './StaffSheetsPanel';
import { btn, cx } from './drawerUi';
import { fmt, fmtDate, num, bankIssue, isUnsent } from './salaryUtils';

// checkbox | staff | to pay | days worked | earned | paid | last paid | bank | sheets | action
const COLS = '36px minmax(200px,1.5fr) 140px 90px 140px 140px 100px 170px 150px 64px';
const GRID = { display: 'grid', gridTemplateColumns: COLS, columnGap: 12, alignItems: 'center', padding: '0 20px' };

const HEAD = ['Staff member', 'To pay', 'Days worked', 'Earned', 'Paid', 'Last paid', 'Bank account', 'Salary sheets'];
const RIGHT = new Set(['To pay', 'Days worked', 'Earned', 'Paid']);

export function StaffTableSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading salaries">
      {Array.from({ length: 8 }).map((_, i) => (
        <div key={i} style={{ ...GRID, minHeight: 64 }} className="border-b border-slate-100">
          <div className="w-4 h-4 rounded bg-slate-100 animate-pulse" />
          <div className="space-y-1.5"><div className="h-3.5 w-40 rounded bg-slate-100 animate-pulse" /><div className="h-3 w-24 rounded bg-slate-100 animate-pulse" /></div>
          {Array.from({ length: 4 }).map((__, j) => <div key={j} className="h-3.5 w-20 rounded bg-slate-100 animate-pulse ml-auto" />)}
          <div className="h-3 w-16 rounded bg-slate-100 animate-pulse" />
          <div className="h-3.5 w-28 rounded bg-slate-100 animate-pulse" />
          <div className="h-7 w-24 rounded bg-slate-100 animate-pulse" />
          <div />
        </div>
      ))}
    </div>
  );
}

const Check = ({ on, label, onClick }) => (
  <button type="button" role="checkbox" aria-checked={on} aria-label={label} onClick={onClick} className="text-slate-400 hover:text-[#137A6B]">
    {on ? <CheckSquare className="w-4 h-4 text-[#137A6B]" /> : <Square className="w-4 h-4" />}
  </button>
);

// The table, its sheets panels and its totals row. Pagination and the empty state live in the page.
export default function StaffTable({
  rows, totals, selected, expanded, sheetsByStaff, highlight, sendingIds,
  allSelected, onToggleAll, onToggleSelect, onToggleExpand, onPay,
  onSendOne, onSendUnsent, onBreakdown,
}) {
  return (
    <div className="overflow-x-auto">
      <div className="min-w-[1380px]">
        <div style={{ ...GRID, minHeight: 40 }} className="bg-slate-50 border-y border-slate-200 text-xs font-bold uppercase tracking-wide text-slate-500">
          <div><Check on={allSelected} label="Select all staff in view" onClick={onToggleAll} /></div>
          {HEAD.map(h => <div key={h} className={RIGHT.has(h) ? 'text-right' : ''}>{h}</div>)}
          <div />
        </div>

        {rows.map(s => {
          const id = s.staff_profile_id;
          const open = !!expanded[id];
          const sheets = sheetsByStaff[id] || [];
          const unsent = sheets.filter(isUnsent).length;
          const toPay = num(s.to_pay_in_period);
          const net = num(s.current_earnings);
          const issue = bankIssue(s);
          const hl = highlight?.staffId === id;
          return (
            <div key={id} className={cx('border-b border-slate-100 transition-colors duration-300', hl && 'bg-emerald-50')}>
              <div style={{ ...GRID, minHeight: 64, paddingTop: 10, paddingBottom: 10 }} className="text-slate-700 hover:bg-slate-50/70">
                <div><Check on={selected.has(id)} label={`Select ${s.full_name}`} onClick={() => onToggleSelect(id)} /></div>

                <div className="min-w-0">
                  <span className="inline-flex items-baseline gap-2 max-w-full">
                    <StaffLink id={id}>{s.full_name}</StaffLink>
                    {s.staff_code && <span className="text-xs font-bold font-mono text-slate-600">{s.staff_code}</span>}
                  </span>
                  <div className="text-[13px] text-slate-500 truncate">{s.designation || '—'}</div>
                </div>

                <div className="text-right">
                  <b className={cx('tabular-nums', toPay > 0 ? 'text-amber-700' : 'text-slate-400')}>{fmt(toPay)}</b>
                  <div className="text-[13px] text-slate-500">
                    {net < 0 ? `Owes ${fmt(-net)}` : net > 0 && net !== toPay ? `Total owed ${fmt(net)}` : ''}
                  </div>
                </div>
                <div className="text-right tabular-nums">{s.days_worked ?? '—'}</div>
                <div className="text-right tabular-nums">{fmt(s.earned_in_period)}</div>
                <div className="text-right tabular-nums">{fmt(s.paid_in_period)}</div>
                <div className="text-[13px] text-slate-500">{s.last_paid_at ? fmtDate(s.last_paid_at) : '—'}</div>

                <div>
                  {s.bank_status !== 'noacc' && (
                    <>
                      <div className="font-semibold text-[13px] text-slate-800 truncate">{s.bank_name}</div>
                      <div className="text-[13px] text-slate-500">{s.account_number}</div>
                    </>
                  )}
                  {issue && (
                    <span className={cx('inline-flex px-2.5 py-0.5 rounded-full text-xs font-semibold', issue.tone === 'bad' ? 'bg-rose-50 text-rose-700' : 'bg-amber-50 text-amber-700')}>
                      {issue.text}
                    </span>
                  )}
                </div>

                <div>
                  <button type="button" aria-expanded={open} onClick={() => onToggleExpand(id)} className={cx(btn.base, btn.outline, btn.sm)}>
                    Sheets · {sheets.length}
                    <ChevronDown className={cx('w-3.5 h-3.5 transition-transform duration-200', open && 'rotate-180')} aria-hidden="true" />
                  </button>
                  {unsent > 0 && (
                    <div className="mt-1"><span className="inline-flex px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-50 text-amber-700">{unsent} not sent</span></div>
                  )}
                </div>

                <div className="text-right">
                  {net > 0 && <button type="button" onClick={() => onPay([s])} className={cx(btn.base, btn.primary, btn.sm)}>Pay</button>}
                </div>
              </div>

              {open && (
                <StaffSheetsPanel
                  staff={s}
                  sheets={sheets}
                  highlightId={highlight?.staffId === id ? highlight.paymentId : null}
                  sendingIds={sendingIds}
                  onSend={onSendOne}
                  onSendUnsent={onSendUnsent}
                  onBreakdown={onBreakdown}
                />
              )}
            </div>
          );
        })}

        <div style={{ ...GRID, minHeight: 48 }} className="bg-slate-50 border-t border-slate-200 font-semibold text-[13px] whitespace-nowrap">
          <div />
          <div className="text-slate-600">{totals.count} staff in view</div>
          <div className="text-right tabular-nums text-amber-700">{fmt(totals.toPay)}</div>
          <div className="text-right tabular-nums">{totals.days}</div>
          <div className="text-right tabular-nums">{fmt(totals.earned)}</div>
          <div className="text-right tabular-nums">{fmt(totals.paid)}</div>
          <div /><div /><div /><div />
        </div>
      </div>
    </div>
  );
}
