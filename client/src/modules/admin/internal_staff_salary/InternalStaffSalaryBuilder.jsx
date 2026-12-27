// Full-screen salary sheet builder. Every edit is unsaved until "Save draft".
import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ChevronLeft, ChevronRight, X } from 'lucide-react';
import AdminLayout from '../components/AdminLayout';
import apiClient from '../../../api/api';
import { useAdminAuth } from '../../../context/AdminAuthContext';
import { ClientLink } from '../components/EntityLinks';
import { calcSalary, money, monthLabel, SHEET_STATUS } from '../../../utils/internalSalary';
import { card, cap, field, Btn, Pill, Chip, Avatar, Segmented, Stat, Confirm, Spinner, useToast } from '../internal_staff/ui';
import PayslipPreviewModal from './PayslipPreviewModal';
import RecruitmentPay from './RecruitmentPay';

const num = (v) => Math.max(0, parseFloat(v) || 0);
const sumType = (items, type) => items.filter((i) => i.item_type === type).reduce((s, i) => s + num(i.amount), 0);

const toForm = (sheet, registrations, recruits) => ({
  items: sheet.line_items.map((i) => ({ item_type: i.item_type, preset_id: i.preset_id, label: i.label, amount: parseFloat(i.amount) })),
  epf: sheet.epf_employee_applicable,
  etf: sheet.etf_employer_applicable,
  commission: String(parseFloat(sheet.commission_amount || 0)),
  mode: sheet.performance_allowance_mode || 'NONE',
  regComm: Object.fromEntries(registrations.map((r) => [r.id, String(r.commission_amount)])),
  recruitMode: sheet.recruitment_pay_mode || 'NONE',
  recruitComm: Object.fromEntries(recruits.map((r) => [r.id, String(r.commission_amount)])),
});

const LineItems = ({ type, title, empty, items, presets, readOnly, onChange, children }) => {
  const [label, setLabel] = useState('');
  const [presetId, setPresetId] = useState(null);
  const [amount, setAmount] = useState('');
  const [bad, setBad] = useState(false);

  const add = (e) => {
    e.preventDefault();
    if (!label.trim() || !(parseFloat(amount) > 0)) { setBad(true); return; }
    onChange([...items, { item_type: type, preset_id: presetId, label: label.trim(), amount: parseFloat(amount) }]);
    setLabel(''); setAmount(''); setPresetId(null); setBad(false);
  };
  const mine = items.filter((i) => i.item_type === type);

  return (
    <div className={`${card} px-5 py-4`}>
      <b className="text-sm">{title}</b>
      {children}
      {mine.map((item) => (
        <div key={items.indexOf(item)} className="flex items-center justify-between gap-3 border-b border-slate-100 py-1.5 text-[13px]">
          <span>{item.label}</span>
          <span className="flex items-center gap-2.5">
            <b className="tabular-nums">{money(item.amount)}</b>
            {!readOnly && (
              <button type="button" aria-label={`Remove ${item.label}`} onClick={() => onChange(items.filter((x) => x !== item))} className="rounded p-1 text-red-700 hover:bg-red-50"><X className="h-3.5 w-3.5" /></button>
            )}
          </span>
        </div>
      ))}
      {!mine.length && <p className="py-2.5 text-[13px] text-slate-500">{empty}</p>}
      {!readOnly && (
        <form onSubmit={add} className="mt-3">
          <div className="mb-2 flex flex-wrap gap-1.5">
            {presets.filter((p) => p.type === type).map((p) => (
              <Chip key={p.id} on={presetId === p.id} onClick={() => { setPresetId(p.id); setLabel(p.name); }}>{p.name}</Chip>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <input aria-label={`${title} label`} placeholder="Label" className={`${field} min-w-40 flex-1`} value={label} onChange={(e) => { setLabel(e.target.value); setPresetId(null); }} />
            <input aria-label={`${title} amount`} type="number" min="0" step="0.01" placeholder="Amount (LKR)" className={`${field} !w-40`} value={amount} onChange={(e) => setAmount(e.target.value)} onWheel={(e) => e.target.blur()} />
            <Btn type="submit" variant="primary" className="!h-10">Add</Btn>
          </div>
          {bad && <p className="mt-1 text-xs text-red-700">Enter a label and an amount above 0.</p>}
        </form>
      )}
    </div>
  );
};

const InternalStaffSalaryBuilder = () => {
  const { sheetId } = useParams();
  const [params] = useSearchParams();
  const from = params.get('from') === 'profile' ? 'profile' : 'payroll';
  const navigate = useNavigate();
  const { hasPermission } = useAdminAuth();

  const [data, setData] = useState(null);
  const [form, setForm] = useState(null);
  const [saved, setSaved] = useState('');
  const [error, setError] = useState(null);
  const [tab, setTab] = useState('earnings');
  const [busy, setBusy] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [confirm, setConfirm] = useState(null);
  const [leaveTo, setLeaveTo] = useState(null);
  const [toastNode, toast] = useToast();

  const load = useCallback(async () => {
    try {
      const { sheet } = await apiClient.getSalarySheet(sheetId);
      const [presets, attribution, summary, advances, siblings, recruitment] = await Promise.all([
        apiClient.listSalaryPresets(),
        apiClient.getSalesAttribution(sheet.staff_id, sheet.month),
        apiClient.getPerformanceSummary(sheet.staff_id, sheet.month),
        apiClient.listStaffAdvances(sheet.staff_id),
        apiClient.listSalarySheets({ staff_id: sheet.staff_id }),
        apiClient.getSheetRecruits(sheetId),
      ]);
      const next = toForm(sheet, attribution.registrations, recruitment.recruits);
      setData({
        sheet,
        attribution,
        summary,
        recruitment,
        presets: (presets.presets || []).filter((p) => p.is_active),
        pendingAdvances: (advances.advances || []).filter((a) => a.month === sheet.month && !a.settled_sheet_id).reduce((s, a) => s + parseFloat(a.amount), 0),
        siblings: (siblings.sheets || []).sort((a, b) => a.month.localeCompare(b.month)),
      });
      setForm(next);
      setSaved(JSON.stringify(next));
      setError(null);
    } catch (e) {
      setError(e.message || 'Failed to load salary sheet');
    }
  }, [sheetId]);

  useEffect(() => { setData(null); setShowPreview(false); load(); }, [load]);

  const dirty = !!form && JSON.stringify(form) !== saved;

  // Catch tab close and in-app links (sidebar etc.) while there are unsaved edits.
  useEffect(() => {
    if (!dirty) return undefined;
    const onUnload = (e) => { e.preventDefault(); e.returnValue = ''; };
    const onClick = (e) => {
      const a = e.target.closest?.('a[href]');
      if (!a || a.target === '_blank' || a.origin !== window.location.origin || e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      e.stopPropagation();
      setLeaveTo(a.pathname + a.search);
    };
    window.addEventListener('beforeunload', onUnload);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
      document.removeEventListener('click', onClick, true);
    };
  }, [dirty]);

  if (error) return <AdminLayout title="Salary Sheet"><div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div></AdminLayout>;
  if (!data || !form || data.sheet.id !== sheetId) return <AdminLayout title="Salary Sheet" subtitle="Loading…"><Spinner /></AdminLayout>;

  const { sheet, attribution, summary, presets, siblings, recruitment } = data;
  const readOnly = sheet.status !== 'DRAFT';
  const canBuild = hasPermission('INTERNAL_STAFF_SALARY_BUILD');
  const canFinalize = hasPermission('INTERNAL_STAFF_SALARY_FINALIZE');
  const locked = readOnly || !canBuild;
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));

  const payGoal = form.mode === 'GOAL' || form.mode === 'BOTH';
  const payPer = form.mode === 'PER_REGISTRATION' || form.mode === 'BOTH';
  const setMethods = (goal, per) => set({ mode: goal && per ? 'BOTH' : goal ? 'GOAL' : per ? 'PER_REGISTRATION' : 'NONE' });

  const regs = attribution.registrations;
  const goal = summary.goal;
  const regCount = summary.registration_count;
  const achieved = !!goal && regCount >= goal.target_count;
  const perTotal = regs.reduce((s, r) => s + num(form.regComm[r.id]), 0);

  // Drafts are computed live; locked sheets show exactly what was stored.
  const regPay = readOnly ? num(sheet.registration_commission_amount) : (payPer ? perTotal : 0);
  const goalPay = readOnly ? num(sheet.goal_reward_amount) : (payGoal && achieved ? num(goal.reward_amount) : 0);
  const performance = readOnly || form.mode === 'TIER' ? num(sheet.performance_allowance_amount) : regPay + goalPay;
  const { recruits, goal: recruitGoal } = recruitment;
  const payRecruitGoal = form.recruitMode === 'GOAL' || form.recruitMode === 'BOTH';
  const payPerRecruit = form.recruitMode === 'PER_RECRUIT' || form.recruitMode === 'BOTH';
  const recruitTotal = recruits.reduce((s, r) => s + num(form.recruitComm[r.id]), 0);
  const recruitPay = readOnly ? num(sheet.recruitment_commission_amount) : (payPerRecruit ? recruitTotal : 0);
  const recruitGoalPay = readOnly ? num(sheet.recruitment_goal_amount)
    : (payRecruitGoal && recruitGoal && recruits.length >= recruitGoal.target_count ? num(recruitGoal.reward_amount) : 0);
  const advances = readOnly ? num(sheet.advances_deducted) : data.pendingAdvances;
  const totals = calcSalary({
    basic: sheet.basic_salary,
    allowances: sumType(form.items, 'ALLOWANCE'),
    deductions: sumType(form.items, 'DEDUCTION'),
    commission: form.commission,
    performance,
    recruitment: recruitPay + recruitGoalPay,
    advances,
    epf: form.epf,
    etf: form.etf,
  });

  const list = (type) => form.items.filter((i) => i.item_type === type).map((i) => ({ label: i.label, amount: i.amount }));
  const preview = {
    staff_name: sheet.staff_name,
    designation: sheet.staff_role,
    month: sheet.month,
    status: sheet.status,
    finalized_at: sheet.finalized_at,
    pdf_url: sheet.pdf_url,
    basic_salary: num(sheet.basic_salary),
    allowances: list('ALLOWANCE'),
    deductions: list('DEDUCTION'),
    commission_amount: num(form.commission),
    performance_allowance_amount: performance,
    registration_commission_amount: regPay,
    goal_reward_amount: goalPay,
    recruitment_commission_amount: recruitPay,
    recruitment_goal_amount: recruitGoalPay,
    advances_deducted: advances,
    epf_employee_applicable: form.epf,
    etf_employer_applicable: form.etf,
  };

  const persist = () => apiClient.updateSalarySheet(sheetId, {
    epf_employee_applicable: form.epf,
    etf_employer_applicable: form.etf,
    commission_amount: num(form.commission),
    performance_allowance_mode: form.mode,
    line_items: form.items,
    registration_commissions: regs.map((r) => ({ id: r.id, amount: num(form.regComm[r.id]) })),
    recruitment_pay_mode: form.recruitMode,
    recruitment_commissions: recruits.map((r) => ({ id: r.id, amount: num(form.recruitComm[r.id]) })),
  });

  const save = async () => {
    setBusy(true);
    try {
      await persist();
      await load();
      toast('Draft saved');
    } catch (e) {
      toast(e.message || 'Failed to save draft', 'error');
    } finally {
      setBusy(false);
    }
  };

  const finalize = async () => {
    try {
      if (canBuild) await persist();
      const res = await apiClient.finalizeSalarySheet(sheetId);
      setShowPreview(false);
      await load();
      toast(res.notify_sent ? 'Finalized and sent on WhatsApp' : 'Finalized. WhatsApp could not be sent.', res.notify_sent ? 'success' : 'error');
    } catch (e) {
      toast(e.message || 'Failed to finalize', 'error');
    }
  };

  const runConfirm = async () => {
    try {
      if (confirm === 'reopen') await apiClient.reopenSalarySheet(sheetId);
      else await apiClient.bulkPaySalarySheets([sheetId]);
      await load();
      toast(confirm === 'reopen' ? 'Sheet reopened as a draft' : 'Marked as paid');
    } catch (e) {
      toast(e.message || 'Action failed', 'error');
    }
    setConfirm(null);
  };

  const go = (path) => (dirty ? setLeaveTo(path) : navigate(path));
  const profilePath = `/admin/internal-staff/${sheet.staff_id}`;
  const backPath = from === 'profile' ? `${profilePath}?tab=sheets` : '/admin/internal-staff?view=payroll';
  const index = siblings.findIndex((s) => s.id === sheet.id);
  const sibling = (k) => siblings[index + k] && `/admin/internal-staff-salary/build/${siblings[index + k].id}?from=${from}`;
  const status = SHEET_STATUS[sheet.status];

  return (
    <AdminLayout title="Salary Sheet" subtitle={`${sheet.staff_name} · ${monthLabel(sheet.month)}`}>
      {toastNode}
      <div className="flex flex-col gap-3.5">
        <div className="flex flex-wrap gap-1">
          <Btn sm variant="ghost" onClick={() => go(backPath)}><ArrowLeft className="h-4 w-4" />{from === 'profile' ? sheet.staff_name : 'Payroll'}</Btn>
          <Btn sm variant="ghost" onClick={() => go(profilePath)}>Open staff profile</Btn>
        </div>

        <div className={`${card} flex flex-wrap items-center gap-3.5 px-5 py-4`}>
          <Avatar lg name={sheet.staff_name} />
          <div className="flex-1 basis-72">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-semibold text-slate-900">{sheet.staff_name}</h1>
              <Pill tone={status.tone}>{status.label}</Pill>
            </div>
            <p className="text-[13px] text-slate-500">{(sheet.staff_role || '').replace(/_/g, ' ')}</p>
          </div>
          <div className="flex items-center gap-1.5">
            <Btn sm aria-label="Previous month" disabled={!sibling(-1)} onClick={() => go(sibling(-1))}><ChevronLeft className="h-4 w-4" /></Btn>
            <span className="min-w-[110px] text-center text-sm font-semibold">{monthLabel(sheet.month)}</span>
            <Btn sm aria-label="Next month" disabled={!sibling(1)} onClick={() => go(sibling(1))}><ChevronRight className="h-4 w-4" /></Btn>
          </div>
          {sheet.status === 'FINALIZED' && canFinalize && (
            <>
              <Btn onClick={() => setConfirm('reopen')}>Reopen</Btn>
              <Btn variant="success" onClick={() => setConfirm('pay')}>Mark as paid</Btn>
            </>
          )}
        </div>

        <div className={`${card} flex flex-wrap items-end gap-x-10 gap-y-3 px-6 py-3.5`}>
          <Stat label="Basic" value={money(totals.basic)} />
          <Stat label="Allowances" value={money(totals.allowances)} />
          <Stat label="Gross earnings" value={money(totals.gross)} color="text-blue-700" />
          <Stat label="Total deductions" value={money(totals.totalDeductions)} color="text-red-700" />
          <Stat label="Net payable" value={money(totals.net)} color="text-emerald-700" />
        </div>

        <Segmented label="Sheet section" value={tab} onChange={setTab} options={[{ key: 'earnings', label: 'Earnings' }, { key: 'deductions', label: 'Deductions & statutory' }]} />

        {tab === 'earnings' && (
          <>
            <div className={`${card} flex items-center justify-between px-5 py-3.5`}>
              <div><b className="text-sm">Basic salary</b><p className="text-[13px] text-slate-500">Snapshot from the staff profile when the sheet was created</p></div>
              <b className="text-lg tabular-nums">{money(sheet.basic_salary)}</b>
            </div>

            <LineItems type="ALLOWANCE" title="Allowances" empty="No allowances added." items={form.items} presets={presets} readOnly={locked} onChange={(items) => set({ items })} />

            <div className={`${card} px-5 py-4`}>
              <b className="text-sm">Performance pay</b>
              <p className="mb-3 text-[13px] text-slate-500">Choose how registrations are rewarded this month. Everything is saved with the sheet.</p>
              <div className="flex flex-wrap gap-2.5">
                {[
                  { label: 'Pay per goal', desc: goal ? 'Fixed reward when the monthly goal is met' : 'No goal is set on this staff profile', on: payGoal, disabled: locked || (!goal && !payGoal), toggle: () => setMethods(!payGoal, payPer) },
                  { label: 'Pay per registration', desc: 'A commission for each registration', on: payPer, disabled: locked, toggle: () => setMethods(payGoal, !payPer) },
                ].map((m) => (
                  <label key={m.label} className={`flex min-w-56 flex-1 items-start gap-2.5 rounded-[10px] border p-3 ${m.on ? 'border-blue-500 bg-blue-50' : 'border-slate-200 bg-white'} ${m.disabled ? 'opacity-60' : 'cursor-pointer'}`}>
                    <input type="checkbox" className="mt-0.5" checked={m.on} disabled={m.disabled} onChange={m.toggle} />
                    <span><span className="block text-sm font-semibold text-slate-900">{m.label}</span><span className="block text-xs text-slate-500">{m.desc}</span></span>
                  </label>
                ))}
              </div>

              {payGoal && goal && (
                <div className={`mt-3.5 rounded-[10px] border px-3.5 py-3 ${achieved ? 'border-emerald-200 bg-emerald-50' : 'border-slate-200 bg-slate-50'}`}>
                  <div className="flex justify-between gap-2">
                    <div><b className="text-sm">Goal: {goal.target_count} registrations</b><div className="text-[13px] text-slate-500">Reward {money(goal.reward_amount)}</div></div>
                    <Pill tone={achieved ? 'ok' : 'mute'}>{achieved ? 'Goal achieved' : `${goal.target_count - regCount} to go`}</Pill>
                  </div>
                  <div className="mt-2.5 h-2 overflow-hidden rounded bg-slate-200"><div className={`h-full ${achieved ? 'bg-emerald-600' : 'bg-blue-600'}`} style={{ width: `${Math.min(100, (regCount / goal.target_count) * 100)}%` }} /></div>
                  <p className="mt-1 text-[13px] text-slate-500">{regCount} of {goal.target_count} registrations this month</p>
                </div>
              )}

              {payPer && (
                <div className="mt-3.5">
                  <div className={`${cap} mb-1.5`}>Commission per registration</div>
                  {regs.map((r) => (
                    <div key={r.id} className="flex items-center justify-between gap-3 border-b border-slate-100 py-1.5">
                      <div>
                        <div className="text-sm"><ClientLink id={r.client_id}>{r.client_name}</ClientLink></div>
                        <div className="text-xs text-slate-500">Registration fee {money(r.credited_amount)}</div>
                      </div>
                      <input type="number" min="0" step="0.01" aria-label={`Commission for ${r.client_name}`} className={`${field} !h-9 !w-32 text-right`} disabled={locked} value={form.regComm[r.id]} onChange={(e) => set({ regComm: { ...form.regComm, [r.id]: e.target.value } })} onWheel={(e) => e.target.blur()} />
                    </div>
                  ))}
                  {!regs.length && <p className="py-2.5 text-[13px] text-slate-500">No registrations this month.</p>}
                  <div className="flex justify-between py-1.5 text-[13px] font-semibold"><span>Total registration commissions</span><span className="tabular-nums">{money(perTotal)}</span></div>
                </div>
              )}

              <div className="mt-3.5 flex items-center justify-between rounded-[10px] bg-blue-600 px-4 py-2.5 text-white">
                <span className="text-xs font-bold uppercase tracking-wide text-blue-100">Applied to payslip</span>
                <b className="tabular-nums">{money(performance)}</b>
              </div>
            </div>

            {(recruitment.is_recruiter || recruits.length > 0 || form.recruitMode !== 'NONE') && (
              <RecruitmentPay
                recruits={recruits}
                goal={recruitGoal}
                payStart={recruitment.pay_start}
                month={sheet.month}
                locked={locked}
                mode={form.recruitMode}
                amounts={form.recruitComm}
                total={recruitPay + recruitGoalPay}
                onMode={(recruitMode) => set({ recruitMode })}
                onAmounts={(patch) => set({ recruitComm: { ...form.recruitComm, ...patch } })}
              />
            )}

            <div className={`${card} px-5 py-4`}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div><b className="text-sm">Booking commission</b><p className="text-[13px] text-slate-500">Bookings credited to this person in {monthLabel(sheet.month)}</p></div>
                <input type="number" min="0" step="0.01" aria-label="Booking commission" className={`${field} !w-40`} disabled={locked} value={form.commission} onChange={(e) => set({ commission: e.target.value })} onWheel={(e) => e.target.blur()} />
              </div>
              {attribution.bookings.map((b) => (
                <div key={b.id} className="mt-1.5 flex justify-between gap-3 border-t border-slate-100 pt-1.5 text-[13px]">
                  <span><span className="font-mono text-blue-700">{b.booking_code}</span> · <ClientLink id={b.client_id}>{b.client_name}</ClientLink></span>
                  <span className="tabular-nums">{money(b.credited_amount)}</span>
                </div>
              ))}
              {!attribution.bookings.length && <p className="pt-2 text-[13px] text-slate-500">No bookings credited this month.</p>}
            </div>
          </>
        )}

        {tab === 'deductions' && (
          <>
            <LineItems type="DEDUCTION" title="Deductions" empty="No other deductions added." items={form.items} presets={presets} readOnly={locked} onChange={(items) => set({ items })}>
              {advances > 0 && (
                <div className="mt-2 flex justify-between gap-3 rounded-lg bg-amber-50 px-3 py-2 text-[13px]">
                  <span>Advance repayment <span className="text-slate-500">· automatic from the staff profile</span></span>
                  <b className="tabular-nums text-amber-700">{money(advances)}</b>
                </div>
              )}
            </LineItems>
            <div className={`${card} px-5 py-4`}>
              <b className="text-sm">EPF / ETF</b>
              <p className="mb-2.5 text-[13px] text-slate-500">Calculated on the basic salary</p>
              <div className="flex flex-wrap gap-2">
                <Chip on={form.epf} disabled={locked} onClick={() => set({ epf: !form.epf })}>EPF · 8% employee / 12% employer · {form.epf ? 'Applied' : 'Not applied'}</Chip>
                <Chip on={form.etf} disabled={locked} onClick={() => set({ etf: !form.etf })}>ETF · 3% employer · {form.etf ? 'Applied' : 'Not applied'}</Chip>
              </div>
              <div className="mt-3.5 flex flex-wrap gap-10">
                <Stat label="EPF employee (deducted)" value={money(totals.epfEmployee)} color="text-red-700" />
                <Stat label="EPF employer" value={money(totals.epfEmployer)} />
                <Stat label="ETF employer" value={money(totals.etfEmployer)} />
              </div>
            </div>
          </>
        )}

        <div className="sticky bottom-3 z-20">
          <div className={`${card} flex flex-wrap items-center gap-x-5 gap-y-3 px-4 py-3 shadow-lg`}>
            <div className="flex flex-1 basis-48 items-center gap-2 text-sm font-semibold text-slate-700">
              <span className={`h-2.5 w-2.5 rounded-full ${readOnly ? 'bg-emerald-600' : dirty ? 'bg-amber-500' : 'bg-slate-400'}`} />
              {readOnly ? 'Sheet is locked' : dirty ? 'Unsaved changes' : 'All changes saved'}
            </div>
            <div className="text-right">
              <div className={cap}>Net payable</div>
              <div className="text-xl font-bold tabular-nums text-emerald-700">{money(totals.net)}</div>
            </div>
            {!locked && <Btn busy={busy} onClick={save}>Save draft</Btn>}
            <Btn variant="primary" onClick={() => setShowPreview(true)}>{readOnly ? 'View payslip' : 'Preview payslip'}</Btn>
          </div>
        </div>
      </div>

      {showPreview && (
        <PayslipPreviewModal
          sheetId={sheetId}
          preview={preview}
          toast={toast}
          canFinalize={canFinalize}
          closeLabel={readOnly ? 'Close' : 'Back to edit'}
          onClose={() => setShowPreview(false)}
          onFinalize={finalize}
        />
      )}
      {confirm === 'reopen' && (
        <Confirm title="Reopen this sheet?" body="It goes back to Draft so you can correct it. The salary transaction is removed until you finalize again. The employee is not notified until then." okLabel="Reopen sheet" variant="danger" onCancel={() => setConfirm(null)} onOk={runConfirm} />
      )}
      {confirm === 'pay' && (
        <Confirm title="Mark this sheet as paid?" body="Use this once the money has left the bank. Paid sheets are fully locked and cannot be reopened." okLabel="Mark as paid" variant="success" onCancel={() => setConfirm(null)} onOk={runConfirm} />
      )}
      {leaveTo && (
        <Confirm
          title="Leave without saving?"
          body="You have unsaved changes on this sheet. If you leave now they will be lost."
          okLabel="Discard changes"
          cancelLabel="Keep editing"
          variant="danger"
          onCancel={() => setLeaveTo(null)}
          onOk={() => { const path = leaveTo; setLeaveTo(null); setSaved(JSON.stringify(form)); navigate(path); }}
        />
      )}
    </AdminLayout>
  );
};

export default InternalStaffSalaryBuilder;
