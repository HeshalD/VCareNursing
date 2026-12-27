// The one payslip view, shared by the builder, payroll list and staff profile.
import React, { useEffect, useState } from 'react';
import apiClient from '../../../api/api';
import { calcSalary, money, fmtDate, monthLabel, SHEET_STATUS } from '../../../utils/internalSalary';
import { Btn, Pill, Dialog, Confirm, cap } from '../internal_staff/ui';

const Line = ({ label, value, strong }) => (
  <div className={`flex justify-between gap-3 py-1 text-[13px] ${strong ? 'mt-1 border-t border-slate-200 font-bold' : ''}`}>
    <span className="text-slate-600">{label}</span>
    <span className="tabular-nums">{money(value)}</span>
  </div>
);

export const Payslip = ({ p }) => {
  const sum = (list) => list.reduce((s, i) => s + (parseFloat(i.amount) || 0), 0);
  const c = calcSalary({
    basic: p.basic_salary, allowances: sum(p.allowances), deductions: sum(p.deductions),
    commission: p.commission_amount, performance: p.performance_allowance_amount,
    recruitment: (p.recruitment_commission_amount || 0) + (p.recruitment_goal_amount || 0),
    advances: p.advances_deducted, epf: p.epf_employee_applicable, etf: p.etf_employer_applicable,
  });
  // Sheets saved before the split was stored only carry the combined figure.
  const split = p.registration_commission_amount > 0 || p.goal_reward_amount > 0;
  const status = SHEET_STATUS[p.status] || SHEET_STATUS.DRAFT;
  return (
    <>
      <div className="flex items-center justify-between gap-3 bg-slate-900 px-6 py-4 text-white">
        <div>
          <div className="text-base font-bold">VCare Nursing</div>
          <div className="text-xs text-slate-400">Payslip · {monthLabel(p.month)}</div>
        </div>
        <Pill tone={status.tone}>{status.label}</Pill>
      </div>
      <div className="px-6 py-5">
        <div className="flex flex-wrap justify-between gap-3">
          <div>
            <div className={cap}>Employee</div>
            <div className="font-semibold">{p.staff_name}</div>
            <div className="text-[13px] text-slate-500">{(p.designation || '').replace(/_/g, ' ')}</div>
          </div>
          <div className="text-right">
            <div className={cap}>Pay period</div>
            <div className="font-semibold">{monthLabel(p.month)}</div>
            <div className="text-[13px] text-slate-500">{p.finalized_at ? `Finalized ${fmtDate(p.finalized_at)}` : 'Draft · not sent yet'}</div>
          </div>
        </div>
        <div className="mt-4 grid gap-6 sm:grid-cols-2">
          <div>
            <div className={`${cap} mb-1`}>Earnings</div>
            <Line label="Basic salary" value={p.basic_salary} />
            {p.allowances.map((a, i) => <Line key={i} label={a.label} value={a.amount} />)}
            {p.commission_amount > 0 && <Line label="Booking commission" value={p.commission_amount} />}
            {p.registration_commission_amount > 0 && <Line label="Registration commissions" value={p.registration_commission_amount} />}
            {p.goal_reward_amount > 0 && <Line label="Goal reward" value={p.goal_reward_amount} />}
            {!split && p.performance_allowance_amount > 0 && <Line label="Performance pay" value={p.performance_allowance_amount} />}
            {p.recruitment_commission_amount > 0 && <Line label="Recruitment commissions" value={p.recruitment_commission_amount} />}
            {p.recruitment_goal_amount > 0 && <Line label="Recruitment goal reward" value={p.recruitment_goal_amount} />}
            <Line strong label="Total earnings" value={c.gross} />
          </div>
          <div>
            <div className={`${cap} mb-1`}>Deductions</div>
            {p.epf_employee_applicable && <Line label="EPF employee (8%)" value={c.epfEmployee} />}
            {p.deductions.map((d, i) => <Line key={i} label={d.label} value={d.amount} />)}
            {p.advances_deducted > 0 && <Line label="Advance repayment" value={p.advances_deducted} />}
            <Line strong label="Total deductions" value={c.totalDeductions} />
          </div>
        </div>
        <div className="mt-4 flex items-center justify-between rounded-[10px] bg-blue-600 px-4 py-3 text-white">
          <span className="text-xs font-bold uppercase tracking-wide text-blue-100">Net payable salary</span>
          <b className="text-xl tabular-nums">{money(c.net)}</b>
        </div>
        <p className="mt-3 text-xs text-slate-500">
          Employer contributions (not deducted from the employee): EPF {money(c.epfEmployer)} · ETF {money(c.etfEmployer)}
        </p>
      </div>
    </>
  );
};

// Give it either `preview` (unsaved builder figures) or just a `sheetId`.
const PayslipPreviewModal = ({ sheetId, preview, onClose, closeLabel = 'Close', onFinalize, canFinalize, toast }) => {
  const [loaded, setLoaded] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const [resending, setResending] = useState(false);
  const p = preview || loaded;

  useEffect(() => {
    if (preview) return;
    apiClient.previewSalarySheet(sheetId)
      .then((res) => setLoaded(res.preview))
      .catch((e) => { toast(e.message || 'Failed to load payslip', 'error'); onClose(); });
  }, [sheetId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!p) return null;
  const sent = p.status !== 'DRAFT';

  const resend = async () => {
    setResending(true);
    try {
      await apiClient.resendSalarySheet(sheetId);
      toast('Payslip resent on WhatsApp');
    } catch (e) {
      toast(e.message || 'Could not send the payslip', 'error');
    } finally {
      setResending(false);
    }
  };

  return (
    <>
      <Dialog
        bare
        title="Payslip"
        width="max-w-2xl"
        onClose={onClose}
        footer={(
          <>
            <Btn onClick={onClose}>{closeLabel}</Btn>
            {sent && p.pdf_url && <a href={p.pdf_url} target="_blank" rel="noreferrer" className="inline-flex h-9 items-center rounded-lg border border-slate-300 px-3.5 text-sm font-semibold text-slate-700 hover:bg-slate-100">Download PDF</a>}
            {sent && canFinalize && <Btn busy={resending} onClick={resend}>Resend on WhatsApp</Btn>}
            {!sent && canFinalize && onFinalize && <Btn variant="primary" onClick={() => setConfirming(true)}>Finalize &amp; send payslip…</Btn>}
          </>
        )}
      >
        <Payslip p={p} />
      </Dialog>
      {confirming && (
        <Confirm
          title="Finalize this salary sheet?"
          body="The sheet locks, pending advances for the month are marked as settled and the payslip is sent to the employee on WhatsApp. You can reopen it until it is paid."
          okLabel="Finalize & send"
          onCancel={() => setConfirming(false)}
          onOk={async () => { await onFinalize(); setConfirming(false); }}
        />
      )}
    </>
  );
};

export default PayslipPreviewModal;
