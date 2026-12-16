// "Which month's salary is this for?" Months run from November 2026 to next month.
import React from 'react';

export const FIRST_SALARY_MONTH = '2026-11';

const thisMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Colombo' }).slice(0, 7);
export const salaryMonthName = (key, month = 'long') => (key ? new Date(`${key}-01T00:00:00`).toLocaleDateString('en-GB', { month, year: 'numeric' }) : '—');

/** Newest first. */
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

export default function SalaryMonthSelect({ value, onChange, className = '', placeholder = '', ...props }) {
  return (
    <select value={value || ''} onChange={(e) => onChange(e.target.value)} className={className} aria-label="Salary month" {...props}>
      {placeholder && <option value="">{placeholder}</option>}
      {salaryMonthOptions().map((k) => <option key={k} value={k}>{salaryMonthName(k)}</option>)}
    </select>
  );
}
