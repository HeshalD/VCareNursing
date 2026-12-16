import React, { useState, useEffect } from 'react';
import { X, Loader2, ChevronDown, ChevronUp, Eye, Download } from 'lucide-react';
import { PatientLink, StaffLink } from '../components/EntityLinks';
import apiClient from '../../../api/api';
import EditedAmountBadge from '../components/EditedAmountBadge';
import { fmt, fmtDate, METHOD_LABELS } from './salaryUtils';

// ─── Status badge ─────────────────────────────────────────────────────────────
const STATUS_DOT_CONFIG = {
  ACTIVE:      { dot: 'bg-emerald-500', text: 'text-emerald-700' },
  ASSIGNED:    { dot: 'bg-blue-400',    text: 'text-blue-700' },
  UNAVAILABLE: { dot: 'bg-slate-400',   text: 'text-slate-600' },
  COMPLETED:   { dot: 'bg-violet-400',  text: 'text-violet-700' },
};
const StatusBadge = ({ status }) => {
  const cfg = STATUS_DOT_CONFIG[status] || { dot: 'bg-slate-400', text: 'text-slate-600' };
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${cfg.text}`}>
      <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${cfg.dot}`} />
      {status || '—'}
    </span>
  );
};

// Icon-only row action — minimal equivalent of a bordered text button.
const iconBtnCls = 'inline-flex items-center justify-center w-7 h-7 rounded-md text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';

const BreakdownModal = ({ staff, onClose, onPay }) => {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState({});
  const [tab, setTab] = useState('earnings');

  useEffect(() => {
    (async () => {
      try {
        const res = await apiClient.getStaffBookingSalaryBreakdown(staff.staff_profile_id);
        setData(res.data);
      } catch {
        setData(null);
      } finally {
        setLoading(false);
      }
    })();
  }, [staff.staff_profile_id]);

  const toggle = (id) => setExpanded(p => ({ ...p, [id]: !p[id] }));

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-4xl max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="p-6 border-b border-slate-200 flex items-start justify-between flex-shrink-0">
          <div>
            <h2 className="text-lg font-bold text-slate-900"><StaffLink id={staff.staff_profile_id}>{staff.full_name}</StaffLink></h2>
            <p className="text-sm text-slate-500 mt-0.5">{staff.designation}</p>
          </div>
          <div className="flex items-center gap-3">
            <div className="text-right">
              <p className="text-xs text-slate-500">Outstanding</p>
              <p className="text-lg font-bold text-emerald-600">{fmt(staff.current_earnings)}</p>
            </div>
            <button
              onClick={() => onPay([staff])}
              className="bg-[#137A6B] text-white rounded-xl px-4 py-2 text-sm font-bold hover:bg-[#0F6559] transition-colors"
            >
              Pay Now
            </button>
            <button onClick={onClose} className="p-2 rounded-lg hover:bg-slate-100 text-slate-400 hover:text-slate-600">
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Tabs */}
        <div className="flex border-b border-slate-200 px-6 flex-shrink-0">
          <button
            onClick={() => setTab('earnings')}
            className={`px-4 py-3 text-sm font-semibold border-b-2 transition-colors ${tab === 'earnings' ? 'border-[#137A6B] text-[#137A6B]' : 'border-transparent text-slate-500 hover:text-slate-700'}`}
          >
            Earnings Breakdown
          </button>
          <button
            onClick={() => setTab('payouts')}
            className={`px-4 py-3 text-sm font-semibold border-b-2 transition-colors flex items-center gap-1.5 ${tab === 'payouts' ? 'border-[#137A6B] text-[#137A6B]' : 'border-transparent text-slate-500 hover:text-slate-700'}`}
          >
            Payout History
            {!loading && data?.payouts?.length > 0 && (
              <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-slate-100 text-slate-600 text-[10px] font-bold">
                {data.payouts.length}
              </span>
            )}
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6">
          {loading && (
            <div className="flex items-center justify-center py-16 text-slate-400 gap-2">
              <Loader2 className="w-5 h-5 animate-spin" />
              <span className="text-sm">Loading…</span>
            </div>
          )}

          {/* ── Earnings tab ── */}
          {!loading && tab === 'earnings' && (
            <div className="space-y-4">
              {(!data || data.breakdown.length === 0) && (
                <div className="text-center py-10 text-slate-400 text-sm">No booking earnings found.</div>
              )}

              {/* Bookings table */}
              {data && data.breakdown.length > 0 && (
                <div className="overflow-x-auto rounded-xl border border-slate-200">
                  <table className="min-w-full text-sm">
                    <thead>
                      <tr className="bg-slate-50 text-left">
                        <th className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide">Booking</th>
                        <th className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide">Care Profile</th>
                        <th className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide">Service Dates</th>
                        <th className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide text-right">Daily Rate</th>
                        <th className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide text-right">Days Paid</th>
                        <th className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide text-right">Total Earned</th>
                        <th className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide">Status</th>
                        <th className="px-4 py-3"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {data.breakdown.map((row) => (
                        <React.Fragment key={row.assignment_id}>
                          <tr className="hover:bg-slate-50/60 transition-colors">
                            <td className="px-4 py-3 font-mono text-xs text-slate-700 font-semibold">{row.booking_code || '—'}</td>
                            <td className="px-4 py-3 text-slate-700"><PatientLink id={row.patient_id}>{row.patient_name || <span className="text-slate-400 italic">Not specified</span>}</PatientLink></td>
                            <td className="px-4 py-3 text-slate-600 text-xs">
                              {fmtDate(row.service_start_date)} → {row.service_end_date ? fmtDate(row.service_end_date) : <span className="text-emerald-600 font-medium">Ongoing</span>}
                            </td>
                            <td className="px-4 py-3 text-right text-slate-700">{fmt(row.daily_rate)}</td>
                            <td className="px-4 py-3 text-right text-slate-700">{row.days_worked ?? (row.daily_entries || []).length}</td>
                            <td className="px-4 py-3 text-right font-semibold text-slate-900">{fmt(row.total_salary_earned)}</td>
                            <td className="px-4 py-3"><StatusBadge status={row.status} /></td>
                            <td className="px-4 py-3">
                              {(row.daily_entries || []).length > 0 && (
                                <button
                                  onClick={() => toggle(row.assignment_id)}
                                  className="p-1 rounded hover:bg-slate-100 text-slate-400 hover:text-slate-600"
                                  title="Show daily breakdown"
                                >
                                  {expanded[row.assignment_id] ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                                </button>
                              )}
                            </td>
                          </tr>
                          {expanded[row.assignment_id] && (row.daily_entries || []).map((entry, i) => (
                            <tr key={i} className="bg-slate-50/80">
                              <td colSpan={2} className="pl-10 pr-4 py-2 text-xs text-slate-500 italic">{entry.is_reversal ? 'Reversal' : 'Salary'}</td>
                              <td className="px-4 py-2 text-xs text-slate-600">{fmtDate(entry.date)}</td>
                              <td colSpan={3} className="px-4 py-2 text-right text-xs font-semibold text-slate-700">{fmt(entry.amount)}<EditedAmountBadge record={entry} className="ml-1.5" /></td>
                              <td colSpan={2}></td>
                            </tr>
                          ))}
                        </React.Fragment>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr className="border-t border-slate-200 bg-slate-50">
                        <td colSpan={5} className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide">Gross Earnings (All Time)</td>
                        <td className="px-4 py-3 text-right font-semibold text-slate-900">{fmt(data.gross_total)}</td>
                        <td colSpan={2}></td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )}

              {/* Bonuses */}
              {data?.bonuses?.length > 0 && (
                <div className="rounded-xl border border-emerald-200 overflow-hidden">
                  <div className="bg-emerald-50 px-4 py-2 text-xs font-semibold text-emerald-700 uppercase tracking-wide border-b border-emerald-200">Bonuses (All Time)</div>
                  <table className="min-w-full text-sm">
                    <tbody className="divide-y divide-slate-100">
                      {data.bonuses.map((b, i) => (
                        <tr key={i} className="bg-white">
                          <td className="px-4 py-2.5 text-slate-700">{b.reason || 'Bonus'}</td>
                          <td className="px-4 py-2.5 text-slate-400 text-xs">{fmtDate(b.created_at)}</td>
                          <td className="px-4 py-2.5 text-right font-semibold text-emerald-600">+ {fmt(b.amount)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr className="border-t border-emerald-200 bg-emerald-50">
                        <td colSpan={2} className="px-4 py-2.5 text-xs font-semibold text-emerald-700 uppercase">Total Bonuses</td>
                        <td className="px-4 py-2.5 text-right font-semibold text-emerald-700">+ {fmt(data.total_bonuses)}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )}

              {/* Deductions */}
              {data?.deductions?.length > 0 && (
                <div className="rounded-xl border border-rose-200 overflow-hidden">
                  <div className="bg-rose-50 px-4 py-2.5 text-xs font-semibold text-rose-700 uppercase tracking-wide border-b border-rose-200">
                    Deductions (All Time)
                  </div>
                  <table className="min-w-full text-sm">
                    <tbody className="divide-y divide-slate-100">
                      {data.deductions.map((d, i) => (
                        <tr key={i} className="bg-white hover:bg-rose-50/30">
                          <td className="px-4 py-2.5 text-slate-700">{d.reason || 'Deduction'}</td>
                          <td className="px-4 py-2.5 text-slate-400 text-xs">{fmtDate(d.created_at)}</td>
                          <td className="px-4 py-2.5 text-right font-semibold text-rose-600">− {fmt(d.amount)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr className="border-t border-rose-200 bg-rose-50">
                        <td colSpan={2} className="px-4 py-2.5 text-xs font-semibold text-rose-700 uppercase">Total Deductions</td>
                        <td className="px-4 py-2.5 text-right font-semibold text-rose-700">− {fmt(data.total_deductions)}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )}

              {/* Advances */}
              {data?.advances?.length > 0 && (
                <div className="rounded-xl border border-blue-200 overflow-hidden">
                  <div className="bg-blue-50 px-4 py-2.5 text-xs font-semibold text-blue-700 uppercase tracking-wide border-b border-blue-200">
                    Advances Disbursed (All Time)
                  </div>
                  <table className="min-w-full text-sm">
                    <tbody className="divide-y divide-slate-100">
                      {data.advances.map((a, i) => (
                        <tr key={i} className="bg-white hover:bg-blue-50/30">
                          <td className="px-4 py-2.5 text-slate-700">{a.notes || 'Advance'}</td>
                          <td className="px-4 py-2.5 text-slate-400 text-xs">{fmtDate(a.created_at)}</td>
                          <td className="px-4 py-2.5 text-right font-semibold text-blue-600">− {fmt(a.amount)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr className="border-t border-blue-200 bg-blue-50">
                        <td colSpan={2} className="px-4 py-2.5 text-xs font-semibold text-blue-700 uppercase">Total Advances</td>
                        <td className="px-4 py-2.5 text-right font-semibold text-blue-700">− {fmt(data.total_advances)}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )}

              {/* Previous payouts */}
              {data?.payouts?.length > 0 && (
                <div className="rounded-xl border border-amber-200 overflow-hidden">
                  <div className="bg-amber-50 px-4 py-2.5 text-xs font-semibold text-amber-700 uppercase tracking-wide border-b border-amber-200">
                    Salary Payouts (All Time)
                  </div>
                  <table className="min-w-full text-sm">
                    <tbody className="divide-y divide-slate-100">
                      {[...data.payouts].reverse().map((p) => (
                        <tr key={p.staff_payment_id} className="bg-white hover:bg-amber-50/30">
                          <td className="px-4 py-2.5 text-slate-700 text-xs">{METHOD_LABELS[p.payment_method] || p.payment_method}</td>
                          <td className="px-4 py-2.5 text-slate-400 text-xs">
                            {fmtDate(p.paid_at)}{p.salary_month ? ` · ${new Date(`${p.salary_month}-01T00:00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })} salary` : ''}{p.reference_number ? ` · Ref: ${p.reference_number}` : ''}
                          </td>
                          <td className="px-4 py-2.5 text-right font-semibold text-amber-700">− {fmt(p.amount_paid)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr className="border-t border-amber-200 bg-amber-50">
                        <td colSpan={2} className="px-4 py-2.5 text-xs font-semibold text-amber-700 uppercase">Total Paid Out</td>
                        <td className="px-4 py-2.5 text-right font-semibold text-amber-700">− {fmt(data.total_paid_out)}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )}

              {/* Net current earnings summary */}
              {data && (
                <div className="rounded-xl border-2 border-[#137A6B] bg-emerald-50/60 p-4">
                  <div className="flex items-center justify-between mb-2 text-sm text-slate-600">
                    <span>Gross Earnings</span>
                    <span className="font-semibold text-slate-800">{fmt(data.gross_total)}</span>
                  </div>
                  {data.total_bonuses > 0 && (
                    <div className="flex items-center justify-between mb-1 text-sm text-emerald-700">
                      <span>Add: Bonuses</span>
                      <span className="font-semibold">+ {fmt(data.total_bonuses)}</span>
                    </div>
                  )}
                  {data.total_deductions > 0 && (
                    <div className="flex items-center justify-between mb-1 text-sm text-rose-600">
                      <span>Less: Deductions</span>
                      <span className="font-semibold">− {fmt(data.total_deductions)}</span>
                    </div>
                  )}
                  {data.total_advances > 0 && (
                    <div className="flex items-center justify-between mb-1 text-sm text-blue-600">
                      <span>Less: Advances</span>
                      <span className="font-semibold">− {fmt(data.total_advances)}</span>
                    </div>
                  )}
                  {data.total_paid_out > 0 && (
                    <div className="flex items-center justify-between mb-1 text-sm text-amber-700">
                      <span>Less: Total Paid Out</span>
                      <span className="font-semibold">− {fmt(data.total_paid_out)}</span>
                    </div>
                  )}
                  <div className="flex items-center justify-between pt-2 border-t-2 border-[#137A6B]/30 mt-2">
                    <span className="text-sm font-bold text-[#137A6B] uppercase tracking-wide">Current Earnings (Outstanding)</span>
                    <span className="text-lg font-bold text-[#137A6B]">{fmt(data.net_current_earnings)}</span>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ── Payout History tab ── */}
          {!loading && tab === 'payouts' && (
            <>
              {(!data?.payouts || data.payouts.length === 0) && (
                <div className="text-center py-16 text-slate-400 text-sm">No payouts recorded yet.</div>
              )}
              {data?.payouts?.length > 0 && (
                <div className="space-y-3">
                  {data.payouts.map((p) => (
                    <div key={p.staff_payment_id} className="rounded-xl border border-slate-200 bg-white p-4">
                      <div className="flex items-start justify-between gap-4">
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-base font-semibold text-slate-900">{fmt(p.amount_paid)}</span>
                            <span className="text-xs font-medium text-emerald-700">
                              {METHOD_LABELS[p.payment_method] || p.payment_method || 'Payment'}
                            </span>
                          </div>
                          <p className="text-sm text-slate-500 mt-1">{fmtDate(p.paid_at)}{p.salary_month ? ` · ${new Date(`${p.salary_month}-01T00:00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })} salary` : ''}</p>
                          {(p.company_account || p.staff_bank_name) && (
                            <p className="text-xs text-slate-400 mt-1">
                              {p.company_account && <span>{p.company_account}</span>}
                              {p.company_account && p.staff_bank_name && <span className="mx-1">→</span>}
                              {p.staff_bank_name && <span>{p.staff_bank_name}{p.staff_account_number ? ` ···${p.staff_account_number.slice(-4)}` : ''}</span>}
                            </p>
                          )}
                          {p.reference_number && (
                            <p className="text-xs text-slate-400 mt-0.5">Ref: <span className="font-mono">{p.reference_number}</span></p>
                          )}
                          {p.notes && <p className="text-xs text-slate-400 mt-0.5 italic">{p.notes}</p>}
                        </div>

                        <div className="flex items-center gap-0.5 flex-shrink-0">
                          {p.salary_sheet_url ? (
                            <>
                              <a href={p.salary_sheet_url} target="_blank" rel="noopener noreferrer" title="Preview salary sheet" className={iconBtnCls}>
                                <Eye className="w-3.5 h-3.5" />
                              </a>
                              <a
                                href={p.salary_sheet_url}
                                download={`Salary_Sheet_${staff.full_name.replace(/\s+/g, '_')}_${fmtDate(p.paid_at)}.pdf`}
                                title="Download salary sheet"
                                className={iconBtnCls}
                              >
                                <Download className="w-3.5 h-3.5" />
                              </a>
                            </>
                          ) : (
                            <span className="text-xs text-slate-400 italic px-2">Sheet pending…</span>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export default BreakdownModal;
