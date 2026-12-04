import React from 'react';
import DateRangePicker from '../../../components/common/DateRangePicker';
import { PERIODS, rangeLabel, periodNote } from './salaryUtils';

// The one period control. The table, the summary strip, the Excel report and the bank file all read it.
export default function PeriodBar({ period, custom, range, onPeriod, onCustom }) {
  return (
    <div className="bg-white border border-slate-200 rounded-xl px-5 py-3.5 flex flex-wrap items-center gap-x-5 gap-y-3">
      <div className="min-w-[150px]">
        <div className="text-xs font-bold uppercase tracking-wide text-slate-500">Period</div>
        <div className="font-semibold text-slate-900 mt-0.5">{rangeLabel(period, range)}</div>
      </div>

      <div role="group" aria-label="Period" className="inline-flex flex-wrap gap-0.5 bg-slate-100 rounded-[10px] p-[3px]">
        {PERIODS.map(p => (
          <button
            key={p.key}
            type="button"
            aria-pressed={period === p.key}
            onClick={() => onPeriod(p.key)}
            className={`px-3.5 py-1.5 rounded-lg text-[13px] font-semibold transition-colors ${period === p.key ? 'bg-white text-[#0F6559] shadow-sm' : 'text-slate-600 hover:text-slate-800'}`}
          >
            {p.label}
          </button>
        ))}
      </div>

      {period === 'custom' && (
        <DateRangePicker
          startDate={custom.startDate}
          endDate={custom.endDate}
          onChange={onCustom}
          theme="emerald"
          allowPast
          endRequired
          quickEnds={false}
          compact
        />
      )}

      <p className="text-[13px] leading-snug text-slate-500 flex-1 basis-72 min-w-[260px]">
        {periodNote(period)} The table and the bank file both follow this period.
      </p>
    </div>
  );
}
