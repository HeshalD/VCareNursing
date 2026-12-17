// "Which month's salary is this for?" Months run from November 2026 to next month.
// Month pickers are listbox dropdowns driven by one list, so adding months needs no layout change.
import React, { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';

export const FIRST_SALARY_MONTH = '2026-11';

const thisMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Colombo' }).slice(0, 7);
export const salaryMonthName = (key, month = 'long') => (key ? new Date(`${key}-01T00:00:00`).toLocaleDateString('en-GB', { month, year: 'numeric' }) : '—');

/** Newest first: next month, this month, then the earlier months back to November 2026. */
export const salaryMonthOptions = () => {
  const [y, m] = thisMonth().split('-').map(Number);
  const out = [];
  let d = new Date(y, m, 1); // next month
  for (;;) {
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    if (key < FIRST_SALARY_MONTH) return out;
    out.push(key);
    d = new Date(d.getFullYear(), d.getMonth() - 1, 1);
  }
};

/** The month of a 'YYYY-MM-DD' date, never before the first salary month. */
export const salaryMonthOf = (iso) => {
  const m = String(iso || thisMonth()).slice(0, 7);
  return m < FIRST_SALARY_MONTH ? FIRST_SALARY_MONTH : m;
};

/** The current month, as a salary month key. */
export const currentSalaryMonth = () => salaryMonthOf(thisMonth());

const TRIGGER = 'inline-flex items-center justify-between gap-3 text-left text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60';
const DEFAULT_LOOK = 'h-9 min-w-[170px] rounded-lg border border-slate-300 bg-white px-3 text-slate-900 hover:border-slate-400';

/**
 * Listbox dropdown. `options` = [{ value, label }]. The trigger is a button with aria-haspopup="listbox";
 * options have role="option"; it closes on outside click, Escape and Tab.
 * className styles the trigger (so form fields can pass their usual field classes).
 */
export function Dropdown({ value, onChange, options, className = '', label = '', placeholder = 'Choose', id, disabled = false, ...rest }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef(null);
  const trigger = useRef(null);
  const items = useRef([]);
  const listId = useId();
  const current = options.find((o) => String(o.value) === String(value));

  const close = (refocus) => { setOpen(false); if (refocus) trigger.current?.focus(); };
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => { if (!wrap.current?.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const i = Math.max(0, options.findIndex((o) => String(o.value) === String(value)));
    items.current[i]?.focus();
    items.current[i]?.scrollIntoView?.({ block: 'nearest' });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const move = (from, step) => {
    const n = options.length;
    const to = step === 'first' ? 0 : step === 'last' ? n - 1 : Math.min(n - 1, Math.max(0, from + step));
    items.current[to]?.focus();
    items.current[to]?.scrollIntoView?.({ block: 'nearest' });
  };
  const onOptionKey = (e, i) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); move(i, 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(i, -1); }
    else if (e.key === 'Home') { e.preventDefault(); move(i, 'first'); }
    else if (e.key === 'End') { e.preventDefault(); move(i, 'last'); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
    else if (e.key === 'Tab') setOpen(false);
  };
  const wide = /\bw-full\b/.test(className);

  return (
    <div ref={wrap} className={`relative ${wide ? 'block w-full' : 'inline-block'}`}>
      <button ref={trigger} id={id} type="button" disabled={disabled} aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined} aria-label={label ? `${label}: ${current ? current.label : placeholder}` : undefined}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setOpen(true); } }}
        className={`${TRIGGER} ${className.includes('h-') || className.includes('border') ? '' : DEFAULT_LOOK} ${className}`} {...rest}>
        <span className={`truncate ${current ? '' : 'text-slate-400'}`}>{current ? current.label : placeholder}</span>
        <ChevronDown className="h-4 w-4 flex-none text-slate-500" aria-hidden="true" />
      </button>
      {open && (
        <div id={listId} role="listbox" aria-label={label || undefined} className="absolute left-0 top-[calc(100%+4px)] z-30 max-h-64 min-w-full overflow-y-auto whitespace-nowrap rounded-xl border border-slate-200 bg-white p-1 shadow-xl">
          {options.map((o, i) => {
            const on = String(o.value) === String(value);
            return (
              <button key={o.value} ref={(el) => { items.current[i] = el; }} type="button" role="option" aria-selected={on}
                onClick={() => { onChange(o.value); close(true); }} onKeyDown={(e) => onOptionKey(e, i)}
                className={`block w-full rounded-md px-3 py-2 text-left text-sm focus:outline-none ${on ? 'bg-blue-50 font-semibold text-blue-700' : 'text-slate-700 hover:bg-slate-100 focus:bg-slate-100'}`}>
                {o.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Month options for a filter: [{ value: 'ALL', label: 'All time' }, ...your months]. Never saved as a value. */
export const monthFilterOptions = (keys) => [{ value: 'ALL', label: 'All time' }, ...keys.map((k) => ({ value: k, label: salaryMonthName(k, 'short') }))];

// allowAll adds an "All time" choice (value 'ALL') for filters. Never for the month a payout is labelled with.
export default function SalaryMonthSelect({ value, onChange, className = '', placeholder = '', allowAll = false, ...props }) {
  const options = [...(allowAll ? [{ value: 'ALL', label: 'All time' }] : []), ...salaryMonthOptions().map((k) => ({ value: k, label: salaryMonthName(k) }))];
  return <Dropdown value={value || ''} onChange={onChange} options={options} className={className} label="Salary month" placeholder={placeholder || 'Choose a month'} {...props} />;
}
