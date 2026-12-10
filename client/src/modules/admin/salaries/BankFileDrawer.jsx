import React, { useEffect, useMemo, useState } from 'react';
import { Loader2, AlertCircle, Download, Square, CheckSquare } from 'lucide-react';
import * as XLSX from 'xlsx';
import apiClient from '../../../api/api';
import Drawer from './Drawer';
import { btn, cx } from './drawerUi';
import { fmt, isoDay, remarksFor, rangeLabel, periodNote } from './salaryUtils';

const SENDER_KEY = 'ceftSenderMobile';

// Same layout as the bank's input sheet: title in rows 1-3, headers in row 4, data from row 5.
// The columns after RECEIVER/EMAIL are ours: the employee's own name (BENEFICIARY NAME is the account
// holder) and the period breakdown. AMOUNT (the bank's column) is the payable.
const HEADERS = ['COMPANY REF', 'BENEFICIARY NAME', 'ACCOUNT NO', 'BANK CODE', 'BRANCH CODE', 'AMOUNT', 'REMARKS', 'NIC', 'SENDER MOBILE', 'RECEIVER MOBILE', 'BENEFICIARY EMAIL',
  'EMPLOYEE NAME', 'DAYS WORKED', 'EARNINGS', 'ADVANCES', 'PAYOUTS', 'DEDUCTIONS', 'PAYABLE'];
const KEYS = ['company_ref', 'beneficiary_name', 'account_no', 'bank_code', 'branch_code', 'amount', 'remarks', 'nic', 'sender_mobile', 'receiver_mobile', 'email',
  'full_name', 'days_worked', 'earnings', 'advances', 'payouts', 'deductions', 'payable'];
const WIDTHS = [20, 23, 17, 14, 18, 11, 12, 19, 19, 21, 23, 32, 14, 14, 14, 14, 14, 14];
const MONEY_KEYS = new Set(['amount', 'earnings', 'advances', 'payouts', 'deductions', 'payable']);

const writeBankFile = (rows, fileName) => {
  const withPayable = rows.map(r => ({ ...r, payable: r.amount }));
  const ws = XLSX.utils.aoa_to_sheet([
    ['Bulk Transaction File Generator with CEFTS & SLIPS'], [], [],
    HEADERS,
    ...withPayable.map(r => KEYS.map(k => (MONEY_KEYS.has(k) || k === 'days_worked' ? Number(r[k] || 0) : String(r[k] || '')))),
  ]);
  ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 2, c: 10 } }];
  ws['!cols'] = WIDTHS.map(wch => ({ wch }));
  withPayable.forEach((_, i) => {
    KEYS.forEach((k, c) => {
      const cell = ws[XLSX.utils.encode_cell({ r: i + 4, c })];
      if (cell) cell.z = MONEY_KEYS.has(k) ? '0.00' : k === 'days_worked' ? '0' : '@';
    });
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  XLSX.writeFile(wb, fileName);
};

// Rows whose only gap is the branch code can go in with that cell blank, to be typed in Excel.
const onlyNoBranch = (r) => r.problems.length === 1 && r.problems[0] === 'Missing branch code';
// Largest amount first, in the drawer and in both downloaded sheets.
const byAmount = (rows) => [...rows].sort((a, b) => Number(b.amount) - Number(a.amount));
const total = (rows) => rows.reduce((sum, r) => sum + Number(r.amount), 0);

export default function BankFileDrawer({ period, range, onClose, onRecordPaid, toast }) {
  const { from, to } = range;
  const [sender, setSender] = useState(() => localStorage.getItem(SENDER_KEY) || '');
  // One fetch per period; the result is keyed so a response for an earlier period is never shown.
  const [fetched, setFetched] = useState({ key: null, data: null, error: '' });
  const [includeNoBranch, setIncludeNoBranch] = useState(false);
  const [excluded, setExcluded] = useState(() => new Set());
  const [downloaded, setDownloaded] = useState(false);

  const incomplete = period !== 'all' && !(from && to);
  const remarks = remarksFor(period === 'all' ? '' : to);
  const key = incomplete ? null : `${period}|${from}|${to}`;
  const current = fetched.key === key;
  const data = current ? fetched.data : null;
  const error = current ? fetched.error : '';
  const loading = !incomplete && !current;

  useEffect(() => {
    if (!key) return undefined;
    let stale = false;
    apiClient.getStaffCeftExport({ from, to, remarks: remarksFor(period === 'all' ? '' : to), sender_mobile: '' })
      .then(res => { if (!stale) { setFetched({ key, data: res.data, error: '' }); setExcluded(new Set()); setDownloaded(false); } })
      .catch(err => { if (!stale) setFetched({ key, data: null, error: err.message || 'Could not load the bank file' }); });
    return () => { stale = true; };
  }, [key, from, to, period]);

  const noBranch = useMemo(() => (data ? data.skipped.filter(onlyNoBranch) : []), [data]);
  const candidates = useMemo(() => (data ? byAmount([...data.ready, ...(includeNoBranch ? noBranch : [])]) : []), [data, includeNoBranch, noBranch]);
  const fileRows = candidates.filter(r => !excluded.has(r.staff_profile_id));
  const leftOut = data ? byAmount(data.skipped.filter(r => !(includeNoBranch && onlyNoBranch(r)))) : [];
  const tag = period === 'all' ? `all-time-${isoDay(new Date())}` : `${from}_to_${to}`;

  const toggle = (id) => {
    setDownloaded(false);
    setExcluded(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  };

  const download = () => {
    localStorage.setItem(SENDER_KEY, sender.trim());
    const senderMobile = sender.replace(/[^\d+]/g, '').slice(0, 15);
    writeBankFile(fileRows.map(r => ({ ...r, sender_mobile: senderMobile })), `CEFT-salary-${tag}.xlsx`);
    setDownloaded(true);
    toast(`CEFT-salary-${tag}.xlsx downloaded · ${fileRows.length} staff`);
  };

  const downloadSkipped = () => {
    const ws = XLSX.utils.json_to_sheet(leftOut.map(r => ({
      'Staff Code': r.staff_code,
      Name: r.full_name,
      'Amount (LKR)': Number(r.amount),
      'Days Worked': Number(r.days_worked || 0),
      Earnings: Number(r.earnings || 0),
      Advances: Number(r.advances || 0),
      Payouts: Number(r.payouts || 0),
      Deductions: Number(r.deductions || 0),
      Problem: r.problems.join(', '),
      Bank: r.bank_name,
      Branch: r.branch_name,
      'Account No': r.account_no,
    })));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Not in bank file');
    XLSX.writeFile(wb, `CEFT-not-included-${tag}.xlsx`);
    toast(`CEFT-not-included-${tag}.xlsx downloaded`);
  };

  return (
    <Drawer
      label="Bank file"
      title="Bank file (CEFT)"
      subtitle="Care staff salaries · downloading does not mark anyone as paid"
      width={540}
      onClose={onClose}
      footer={(
        <>
          <button type="button" onClick={onClose} className={cx(btn.base, btn.outline)}>Close</button>
          <button type="button" onClick={download} disabled={fileRows.length === 0} className={cx(btn.base, btn.primary, 'flex-1')}>
            <Download className="w-4 h-4" /> Download bank file
          </button>
        </>
      )}
    >
      <div className="p-5 flex flex-col gap-4 overflow-y-auto">
        <div className="rounded-lg bg-blue-50 text-blue-700 px-3 py-2.5 text-[13px] leading-relaxed">
          Period: <b>{rangeLabel(period, range)}</b>. Change it on the main page and this list updates. {periodNote(period)}
        </div>

        <div className="grid grid-cols-2 gap-3">
          <label className="block text-[13px] font-semibold text-slate-600" htmlFor="ceft-sender">
            Sender mobile (optional)
            <input
              id="ceft-sender"
              type="text"
              value={sender}
              onChange={e => setSender(e.target.value)}
              maxLength={15}
              placeholder="Company mobile number"
              className="mt-1.5 w-full h-10 border border-slate-300 rounded-lg px-3 text-sm font-normal outline-none focus:border-[#137A6B] focus:ring-2 focus:ring-emerald-100"
            />
          </label>
          <div>
            <div className="text-[13px] font-semibold text-slate-600">Remarks in the file</div>
            <div className="mt-1.5 h-10 flex items-center font-mono font-bold text-slate-900">
              {remarks}<span className="ml-2 text-xs font-normal text-slate-500 font-sans">max 10 characters</span>
            </div>
          </div>
        </div>

        {incomplete && <p className="text-sm text-slate-500">Pick a start and end date on the main page to build the file.</p>}
        {loading && <p className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="w-4 h-4 animate-spin" /> Checking staff…</p>}
        {error && <p role="alert" className="flex items-center gap-2 text-sm text-rose-600"><AlertCircle className="w-4 h-4" /> {error}</p>}

        {data && (
          <>
            <div className="rounded-lg bg-emerald-50 text-emerald-800 px-3 py-2.5 text-sm">
              <b>{fileRows.length}</b> staff in the bank file · <b className="tabular-nums">{fmt(total(fileRows))}</b>
            </div>

            {noBranch.length > 0 && (
              <label className="flex items-start gap-2.5 text-sm text-slate-700 cursor-pointer">
                <input type="checkbox" checked={includeNoBranch} onChange={e => { setIncludeNoBranch(e.target.checked); setDownloaded(false); }} className="mt-0.5 w-4 h-4 accent-[#137A6B]" />
                <span>
                  Include {noBranch.length} staff with no branch code
                  <span className="block text-xs text-slate-500">Their BRANCH CODE cells will be blank. Fill them in before sending the file to the bank.</span>
                </span>
              </label>
            )}

            <div className="bg-white border border-slate-200 rounded-[10px] overflow-hidden">
              {candidates.map(r => {
                const off = excluded.has(r.staff_profile_id);
                return (
                  <div key={r.staff_profile_id} className={cx('grid items-center gap-2.5 px-3.5 py-2.5 border-t border-slate-100 first:border-t-0', off && 'opacity-50')} style={{ gridTemplateColumns: '28px 1fr auto' }}>
                    <button type="button" role="checkbox" aria-checked={!off} aria-label={`Include ${r.full_name} in file`} onClick={() => toggle(r.staff_profile_id)} className="text-slate-400 hover:text-[#137A6B]">
                      {off ? <Square className="w-4 h-4" /> : <CheckSquare className="w-4 h-4 text-[#137A6B]" />}
                    </button>
                    <div className="min-w-0">
                      <div className="font-semibold text-sm text-slate-900 truncate">{r.full_name} <span className="font-mono text-xs font-bold text-slate-600 ml-1">{r.staff_code}</span></div>
                      <div className="text-[13px] text-slate-500 truncate">{r.bank_code ? `Bank ${r.bank_code}` : 'Bank'} · {r.account_no}</div>
                    </div>
                    <b className="tabular-nums text-sm">{fmt(r.amount)}</b>
                  </div>
                );
              })}
              {candidates.length === 0 && <div className="p-6 text-center text-sm text-slate-500">No staff have an amount to pay in this period.</div>}
            </div>

            {leftOut.length > 0 && (
              <div className="rounded-lg bg-amber-50 text-amber-800 px-3.5 py-3 text-[13px]">
                <p><b>{leftOut.length}</b> staff left out · <b className="tabular-nums">{fmt(total(leftOut))}</b></p>
                <ul className="mt-1.5 max-h-40 overflow-y-auto space-y-1">
                  {leftOut.map(r => (
                    <li key={r.staff_profile_id}>
                      {r.staff_code} {r.full_name} <span className="opacity-80">· {r.problems.join(', ')}</span>
                    </li>
                  ))}
                </ul>
                <button type="button" onClick={downloadSkipped} className="mt-2 text-xs font-semibold underline">Download this list</button>
              </div>
            )}

            {downloaded && (
              <div className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3.5" style={{ animation: 'salFade .18s ease-out' }}>
                <div className="font-semibold text-slate-900">File downloaded</div>
                <p className="text-[13px] text-slate-500 mt-0.5">
                  Once the bank has processed it, record these {fileRows.length} payments so the salary sheets are created.
                </p>
                <button type="button" onClick={() => onRecordPaid(fileRows.map(r => r.staff_profile_id))} className={cx(btn.base, btn.primary, btn.sm, 'mt-2.5')}>
                  Record as paid
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </Drawer>
  );
}
