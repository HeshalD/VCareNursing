import React from 'react';
import { fmt } from './salaryUtils';

const Stat = ({ label, children }) => (
  <div>
    <div className="text-xs font-bold uppercase tracking-wide text-slate-500">{label}</div>
    <div className="text-xl font-bold mt-1.5 tabular-nums text-slate-900">{children}</div>
  </div>
);

// One white card instead of four coloured ones.
export default function SalarySummary({ toPayTotal, toPayCount, earned, paid, readyCount, fixCount, unsentCount, loading }) {
  const dim = loading ? 'opacity-60' : '';
  return (
    <div className={`bg-white border border-slate-200 rounded-xl px-6 py-[18px] flex flex-wrap items-end gap-x-12 gap-y-4 transition-opacity ${dim}`}>
      <div>
        <div className="text-xs font-bold uppercase tracking-wide text-slate-500">To pay</div>
        <div className="text-[28px] font-bold mt-1 tabular-nums text-amber-700">{fmt(toPayTotal)}</div>
      </div>
      <Stat label="Staff to pay">{toPayCount}</Stat>
      <Stat label="Earned in period">{fmt(earned)}</Stat>
      <Stat label="Paid for period">{fmt(paid)}</Stat>
      <Stat label="Bank file ready">
        <span className="text-emerald-700">{readyCount}</span>
        <span className="text-sm font-medium text-slate-500"> ready · </span>
        <span className="text-amber-700">{fixCount}</span>
        <span className="text-sm font-medium text-slate-500"> need fixing</span>
      </Stat>
      <Stat label="Sheets not sent">{unsentCount}</Stat>
    </div>
  );
}
