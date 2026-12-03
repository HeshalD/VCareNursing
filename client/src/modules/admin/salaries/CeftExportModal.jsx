import React, { useCallback, useEffect, useState } from 'react';
import { X, Download, Loader2, AlertCircle } from 'lucide-react';
import * as XLSX from 'xlsx';
import apiClient from '../../../api/api';
import DateRangePicker from '../../../components/common/DateRangePicker';

const SENDER_KEY = 'ceftSenderMobile';
const money = new Intl.NumberFormat('en-LK', { style: 'currency', currency: 'LKR', maximumFractionDigits: 2 });

const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const PERIODS = [
  { key: 'this', label: 'This month' },
  { key: 'prev', label: 'Previous month' },
  { key: 'all', label: 'All time' },
  { key: 'custom', label: 'Custom' },
];

const rangeFor = (period, custom) => {
  const now = new Date();
  if (period === 'this') return { from: iso(new Date(now.getFullYear(), now.getMonth(), 1)), to: iso(now) };
  if (period === 'prev') {
    return {
      from: iso(new Date(now.getFullYear(), now.getMonth() - 1, 1)),
      to: iso(new Date(now.getFullYear(), now.getMonth(), 0)),
    };
  }
  if (period === 'custom') return { from: custom.startDate, to: custom.endDate };
  return { from: '', to: '' };
};

// Bank limit for REMARKS is 10 characters.
const remarksFor = (to) => {
  if (!to) return 'SALARY';
  const d = new Date(`${to}T00:00:00`);
  return `SAL ${d.toLocaleDateString('en-GB', { month: 'short' }).slice(0, 3).toUpperCase()}${String(d.getFullYear()).slice(2)}`;
};

// Same layout as the bank's input sheet: title in rows 1-3, headers in row 4, data from row 5.
const HEADERS = ['COMPANY REF', 'BENEFICIARY NAME', 'ACCOUNT NO', 'BANK CODE', 'BRANCH CODE', 'AMOUNT', 'REMARKS', 'NIC', 'SENDER MOBILE', 'RECEIVER MOBILE', 'BENEFICIARY EMAIL'];
const KEYS = ['company_ref', 'beneficiary_name', 'account_no', 'bank_code', 'branch_code', 'amount', 'remarks', 'nic', 'sender_mobile', 'receiver_mobile', 'email'];
const WIDTHS = [20, 23, 17, 14, 18, 11, 12, 19, 19, 21, 23];

const writeBankFile = (rows, fileName) => {
  const ws = XLSX.utils.aoa_to_sheet([
    ['Bulk Transaction File Generator with CEFTS & SLIPS'], [], [],
    HEADERS,
    ...rows.map(r => KEYS.map(k => (k === 'amount' ? Number(r[k]) : String(r[k] || '')))),
  ]);
  ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 2, c: 10 } }];
  ws['!cols'] = WIDTHS.map(wch => ({ wch }));
  rows.forEach((_, i) => {
    KEYS.forEach((k, c) => {
      const cell = ws[XLSX.utils.encode_cell({ r: i + 4, c })];
      if (cell) cell.z = k === 'amount' ? '0.00' : '@';
    });
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  XLSX.writeFile(wb, fileName);
};

export default function CeftExportModal({ onClose }) {
  const [period, setPeriod] = useState('this');
  const [custom, setCustom] = useState({ startDate: '', endDate: '' });
  const [sender, setSender] = useState(() => localStorage.getItem(SENDER_KEY) || '');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [includeNoBranch, setIncludeNoBranch] = useState(false);

  const { from, to } = rangeFor(period, custom);
  const incomplete = period === 'custom' && !(from && to);

  const fetchRows = useCallback((senderMobile) => apiClient.getStaffCeftExport({
    from, to, remarks: remarksFor(to), sender_mobile: senderMobile,
  }), [from, to]);

  useEffect(() => {
    setData(null);
    setError('');
    if (incomplete) { setLoading(false); return undefined; }
    let stale = false;
    setLoading(true);
    fetchRows('')
      .then(res => { if (!stale) setData(res.data); })
      .catch(err => { if (!stale) setError(err.message || 'Could not load the bank file'); })
      .finally(() => { if (!stale) setLoading(false); });
    return () => { stale = true; };
  }, [fetchRows, incomplete]);

  // Rows whose only gap is the branch code can go in with that cell blank, to be typed in Excel.
  const onlyNoBranch = (r) => r.problems.length === 1 && r.problems[0] === 'Missing branch code';
  const noBranch = data ? data.skipped.filter(onlyNoBranch) : [];
  const fileRows = data ? [...data.ready, ...(includeNoBranch ? noBranch : [])] : [];
  const leftOut = data ? data.skipped.filter(r => !(includeNoBranch && onlyNoBranch(r))) : [];

  const total = (rows) => rows.reduce((sum, r) => sum + Number(r.amount), 0);
  const tag = period === 'all' ? `all-time-${iso(new Date())}` : `${from}_to_${to}`;

  const download = () => {
    localStorage.setItem(SENDER_KEY, sender.trim());
    const senderMobile = sender.replace(/[^\d+]/g, '').slice(0, 15);
    writeBankFile(fileRows.map(r => ({ ...r, sender_mobile: senderMobile })), `CEFT-salary-${tag}.xlsx`);
  };

  const downloadSkipped = () => {
    const ws = XLSX.utils.json_to_sheet(leftOut.map(r => ({
      'Staff Code': r.staff_code,
      'Name': r.full_name,
      'Amount (LKR)': Number(r.amount),
      'Problem': r.problems.join(', '),
      'Bank': r.bank_name,
      'Branch': r.branch_name,
      'Account No': r.account_no,
    })));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Not in bank file');
    XLSX.writeFile(wb, `CEFT-not-included-${tag}.xlsx`);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-slate-900/40 p-4 overflow-y-auto">
      <div role="dialog" aria-label="Bank file" className="bg-white rounded-2xl shadow-xl w-full max-w-lg mt-10">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
          <div>
            <h2 className="text-base font-bold text-slate-800">Bank file (CEFT)</h2>
            <p className="text-xs text-slate-500">Care staff salaries. Downloading does not mark anyone as paid.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="p-1.5 rounded-md text-slate-400 hover:bg-slate-100">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div className="flex flex-wrap gap-2">
            {PERIODS.map(p => (
              <button
                key={p.key}
                type="button"
                onClick={() => setPeriod(p.key)}
                className={`px-3 py-1.5 rounded-lg text-sm font-medium border ${period === p.key ? 'bg-[#137A6B] border-[#137A6B] text-white' : 'border-slate-200 text-slate-600 hover:bg-slate-50'}`}
              >
                {p.label}
              </button>
            ))}
          </div>

          {period === 'custom' && (
            <DateRangePicker
              startDate={custom.startDate}
              endDate={custom.endDate}
              onChange={setCustom}
              theme="emerald"
              allowPast
              endRequired
              quickEnds={false}
              compact
            />
          )}

          <p className="text-xs text-slate-500">
            {period === 'all'
              ? 'Amount = everything currently owed.'
              : 'Amount = what is still unpaid from earnings recorded in this period (payouts count against the oldest earnings first).'}
          </p>

          <label className="block text-xs font-semibold text-slate-600">
            Sender mobile (optional)
            <input
              type="text"
              value={sender}
              onChange={e => setSender(e.target.value)}
              maxLength={15}
              placeholder="Company mobile number"
              className="mt-1 w-full border border-slate-200 rounded-lg px-3 py-2 text-sm font-normal outline-none focus:ring-2 focus:ring-emerald-100"
            />
          </label>

          {loading && <p className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="w-4 h-4 animate-spin" /> Checking staff…</p>}
          {error && <p role="alert" className="flex items-center gap-2 text-sm text-rose-600"><AlertCircle className="w-4 h-4" /> {error}</p>}

          {data && (
            <div className="space-y-3">
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
                <b>{fileRows.length}</b> staff in the bank file · <b>{money.format(total(fileRows))}</b>
              </div>
              {noBranch.length > 0 && (
                <label className="flex items-start gap-2 text-sm text-slate-700 cursor-pointer">
                  <input type="checkbox" checked={includeNoBranch} onChange={e => setIncludeNoBranch(e.target.checked)} className="mt-0.5 accent-[#137A6B]" />
                  <span>
                    Include {noBranch.length} staff with no branch code
                    <span className="block text-xs text-slate-500">Their BRANCH CODE cells will be blank. Fill them in before sending the file to the bank.</span>
                  </span>
                </label>
              )}
              {leftOut.length > 0 && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
                  <p><b>{leftOut.length}</b> staff left out · <b>{money.format(total(leftOut))}</b></p>
                  <ul className="mt-1 max-h-32 overflow-y-auto text-xs space-y-0.5">
                    {leftOut.map(r => <li key={r.staff_profile_id}>{r.staff_code} {r.full_name}: {r.problems.join(', ')}</li>)}
                  </ul>
                  <button type="button" onClick={downloadSkipped} className="mt-2 text-xs font-semibold underline">Download this list</button>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 px-5 py-4 border-t border-slate-100">
          <button type="button" onClick={onClose} className="px-4 py-2 rounded-lg text-sm font-medium text-slate-600 hover:bg-slate-100">Close</button>
          <button
            type="button"
            onClick={download}
            disabled={fileRows.length === 0}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-bold bg-[#137A6B] text-white hover:bg-[#0F6559] disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Download className="w-4 h-4" /> Download bank file
          </button>
        </div>
      </div>
    </div>
  );
}
