import React from 'react';
import { Loader2 } from 'lucide-react';
import { btn, cx } from './drawerUi';
import { fmt, fmtDate, fmtDateTime, METHOD_LABELS, isVoided, isUnsent } from './salaryUtils';

const Pill = ({ tone, children }) => {
  const tones = {
    ok: 'bg-emerald-50 text-emerald-700',
    bad: 'bg-rose-50 text-rose-700',
    mute: 'bg-slate-100 text-slate-600',
  };
  return <span className={`inline-flex px-2.5 py-0.5 rounded-full text-xs font-semibold whitespace-nowrap ${tones[tone]}`}>{children}</span>;
};

// A staff member's salary sheets, shown under their row. Sheets come from the salary-sheet ledger.
export default function StaffSheetsPanel({ staff, sheets, highlightId, sendingIds, onSend, onSendUnsent, onBreakdown }) {
  const unsent = sheets.filter(isUnsent);
  const sendingAny = unsent.some(p => sendingIds.has(p.staff_payment_id));

  return (
    <div className="bg-slate-50 border-t border-slate-200 pl-[68px] pr-5 pt-3 pb-4" style={{ animation: 'salFade .18s ease-out' }}>
      <div className="flex items-center justify-between mb-2">
        <div className="text-xs font-bold uppercase tracking-wide text-slate-500">Salary sheets · {sheets.length}</div>
        <span className="flex gap-1.5">
          <button type="button" onClick={() => onBreakdown(staff)} className={cx(btn.base, btn.ghost, btn.sm)}>Earnings breakdown</button>
          {unsent.length > 0 && (
            <button type="button" disabled={sendingAny} onClick={() => onSendUnsent(unsent)} className={cx(btn.base, btn.outline, btn.sm)}>
              {sendingAny && <Loader2 className="w-3 h-3 animate-spin" />}
              Send {unsent.length} not sent
            </button>
          )}
        </span>
      </div>

      {sheets.length === 0 ? (
        <div className="text-sm text-slate-500 py-1.5">No payouts yet, so there are no salary sheets.</div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-[10px] overflow-hidden">
          {sheets.map(p => {
            const voided = isVoided(p);
            const sending = sendingIds.has(p.staff_payment_id);
            return (
              <div
                key={p.staff_payment_id}
                className={cx(
                  'grid items-center gap-x-3 px-3.5 py-2.5 border-t border-slate-100 first:border-t-0 text-[13px] text-slate-700 transition-colors duration-300',
                  highlightId === p.staff_payment_id ? 'bg-emerald-50' : 'bg-white',
                )}
                style={{ gridTemplateColumns: '110px 130px 120px minmax(110px,1fr) 170px auto' }}
              >
                <div className="font-semibold text-slate-900">{fmtDate(p.paid_at)}{p.salary_month ? ` · ${new Date(`${p.salary_month}-01T00:00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })} salary` : ''}</div>
                <div className={cx('font-bold tabular-nums', voided ? 'line-through text-slate-400' : 'text-slate-900')}>{fmt(p.amount_paid)}</div>
                <div>{METHOD_LABELS[p.payment_method] || p.payment_method || '—'}</div>
                <div className="truncate" title={p.reference_number || ''}>{p.reference_number || '—'}</div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {voided ? <Pill tone="bad">Voided</Pill>
                    : p.notification_sent_at ? (<><Pill tone="ok">Sent</Pill><span className="text-slate-500">{fmtDateTime(p.notification_sent_at)}</span></>)
                      : <Pill tone="mute">Not sent</Pill>}
                </div>
                <div className="flex gap-1.5 justify-end">
                  {!voided && (
                    <button
                      type="button"
                      disabled={sending}
                      onClick={() => onSend(p)}
                      className={cx(btn.base, btn.sm, p.notification_sent_at ? btn.outline : btn.primary)}
                    >
                      {sending && <Loader2 className="w-3 h-3 animate-spin" />}
                      {p.notification_sent_at ? 'Resend' : 'Send'}
                    </button>
                  )}
                  {p.salary_sheet_url && (
                    <>
                      <a href={p.salary_sheet_url} target="_blank" rel="noopener noreferrer" className={cx(btn.base, btn.ghost, btn.sm)}>Preview</a>
                      <a
                        href={p.salary_sheet_url}
                        download={`Salary_Sheet_${(staff.full_name || 'staff').replace(/\s+/g, '_')}_${fmtDate(p.paid_at).replace(/\s+/g, '-')}.pdf`}
                        className={cx(btn.base, btn.ghost, btn.sm)}
                      >
                        Download
                      </a>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
