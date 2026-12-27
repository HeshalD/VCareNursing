// The one place internal-staff salary is calculated on the client. Builder,
// payroll list, profile and payslip all go through calcSalary so net can't drift.
export const EPF_EMPLOYEE_RATE = 0.08;
export const EPF_EMPLOYER_RATE = 0.12;
export const ETF_EMPLOYER_RATE = 0.03;

const n = (v) => parseFloat(v) || 0;
const r2 = (v) => Math.round(v * 100) / 100;

export const calcSalary = ({ basic, allowances, deductions, commission, performance, recruitment, advances, epf, etf }) => {
  const epfEmployee = epf ? r2(n(basic) * EPF_EMPLOYEE_RATE) : 0;
  const epfEmployer = epf ? r2(n(basic) * EPF_EMPLOYER_RATE) : 0;
  const etfEmployer = etf ? r2(n(basic) * ETF_EMPLOYER_RATE) : 0;
  const gross = r2(n(basic) + n(allowances) + n(commission) + n(performance) + n(recruitment));
  const totalDeductions = r2(n(deductions) + epfEmployee + n(advances));
  return {
    basic: n(basic), allowances: n(allowances), epfEmployee, epfEmployer, etfEmployer,
    gross, totalDeductions, net: r2(gross - totalDeductions),
  };
};

// Figures for a sheet row from the sheet list / staff profile endpoints.
export const calcSheetRow = (s) => calcSalary({
  basic: s.basic_salary, allowances: s.allowances_total, deductions: s.deductions_total,
  commission: s.commission_amount, performance: s.performance_allowance_amount,
  recruitment: n(s.recruitment_commission_amount) + n(s.recruitment_goal_amount),
  advances: s.advances_deducted, epf: s.epf_employee_applicable, etf: s.etf_employer_applicable,
});

export const SHEET_STATUS = {
  NONE: { label: 'Not started', tone: 'mute' },
  DRAFT: { label: 'Draft', tone: 'warn' },
  FINALIZED: { label: 'Finalized', tone: 'info' },
  PAID: { label: 'Paid', tone: 'ok' },
};

export const money = (v) => `LKR ${Math.round(n(v)).toLocaleString('en-US')}`;

export const fmtDate = (v) => (v
  ? new Date(v).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
  : '—');

export const monthLabel = (month) => {
  if (!month) return '—';
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
};

const todayParts = () => {
  const d = new Date();
  return [d.getFullYear(), d.getMonth(), d.getDate()];
};
const iso = (y, m, d) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);

export const currentMonth = () => { const [y, m] = todayParts(); return iso(y, m, 1).slice(0, 7); };
export const addMonths = (month, k) => {
  const [y, m] = month.split('-').map(Number);
  return iso(y, m - 1 + k, 1).slice(0, 7);
};

export const PERIODS = [
  { key: 'week', label: 'This week' },
  { key: 'this', label: 'This month' },
  { key: 'prev', label: 'Previous month' },
  { key: 'year', label: 'This year' },
  { key: 'all', label: 'All time' },
  { key: 'custom', label: 'Custom' },
];

export const periodRange = ({ key, from, to }) => {
  const [y, m, d] = todayParts();
  // Weeks start on Monday, as on the Salespersons and Recruitments pages.
  if (key === 'week') return { from: iso(y, m, d - ((new Date(y, m, d).getDay() + 6) % 7)), to: iso(y, m, d) };
  if (key === 'this') return { from: iso(y, m, 1), to: iso(y, m, d) };
  if (key === 'prev') return { from: iso(y, m - 1, 1), to: iso(y, m, 0) };
  if (key === 'year') return { from: iso(y, 0, 1), to: iso(y, 11, 31) };
  if (key === 'custom') return { from, to };
  return { from: '', to: '' };
};

export const periodLabel = (period) => {
  if (period.key === 'all') return 'All time';
  const { from, to } = periodRange(period);
  return `${fmtDate(from)} – ${fmtDate(to)}`;
};

export const defaultPeriod = () => {
  const [y, m, d] = todayParts();
  return { key: 'this', from: iso(y, m, 1), to: iso(y, m, d) };
};

export const generatePassword = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  return Array.from(crypto.getRandomValues(new Uint32Array(8)), (x) => chars[x % chars.length]).join('');
};

export const downloadCsv = (filename, rows) => {
  const cell = (v) => {
    const s = String(v ?? '');
    // A leading = + - @ would be run as a formula by spreadsheet apps.
    return `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
  };
  const url = URL.createObjectURL(new Blob([rows.map((r) => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
};
