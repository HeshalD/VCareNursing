// Totals of the money statement for one salary month, or for all time ('ALL').
// Salary counts in the month worked; bonuses, deductions, advances and payouts in their salary month.
export const ALL_TIME = 'ALL';
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export function entriesIn(data, view) {
  return data.entries.filter((e) => view === ALL_TIME || (e.salary_month === view && !e.voided));
}

export function viewTotals(data, view) {
  if (view === ALL_TIME) {
    const t = data.totals;
    return { ...t, left: t.balance, days: data.months.reduce((n, m) => n + m.days, 0) };
  }
  const sum = (type) => r2(entriesIn(data, view).filter((e) => e.type === type).reduce((n, e) => n + e.amount, 0));
  const worked = data.months.find((m) => m.month === view) || { days: 0, amount: 0 };
  const t = { earned: r2(worked.amount), days: worked.days, bonuses: sum('BONUS'), deductions: sum('DEDUCTION'), advances: sum('ADVANCE'), paid: sum('PAYOUT'), unexplained: 0 };
  t.left = r2(t.earned + t.bonuses - t.deductions - t.advances - t.paid);
  return t;
}
