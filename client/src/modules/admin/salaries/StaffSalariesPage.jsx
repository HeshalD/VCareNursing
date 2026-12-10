import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Search, RefreshCcw, Loader2 } from 'lucide-react';
import * as XLSX from 'xlsx';
import AdminLayout from '../components/AdminLayout';
import apiClient from '../../../api/api';
import { useAdminAuth } from '../../../context/AdminAuthContext';
import { toLocalISO } from '../../../components/common/DateInput';
import PeriodBar from './PeriodBar';
import SalarySummary from './SalarySummary';
import StaffTable, { StaffTableSkeleton } from './StaffTable';
import BankFileDrawer from './BankFileDrawer';
import PayDrawer from './PayDrawer';
import SendSheetsConfirm from './SendSheetsConfirm';
import BreakdownModal from './BreakdownModal';
import { btn, cx } from './drawerUi';
import {
  fmt, num, rangeFor, categorize, defaultAmount, needsBankFix, isUnsent, isVoided, TABS,
} from './salaryUtils';

const PAGE_SIZE = 25;
const errText = (e) => e?.response?.data?.message || e?.message || 'Server error';
const sum = (rows, f) => rows.reduce((n, r) => n + f(r), 0);

const chipCls = (on) => cx(
  'rounded-full border px-3 py-1.5 text-[13px] font-semibold transition-colors',
  on ? 'bg-amber-50 border-amber-300 text-amber-700' : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50',
);

// Thin container: period, filters, selection and drawer state live here; everything else is a component.
const StaffSalariesPage = () => {
  const { hasPermission } = useAdminAuth();

  // Period drives the table, the summary strip, the Excel report and the bank file.
  const [period, setPeriod] = useState('this');
  const [custom, setCustom] = useState({ startDate: '', endDate: '' });
  const range = useMemo(() => rangeFor(period, custom), [period, custom]);
  const incomplete = period !== 'all' && !(range.from && range.to);

  const [staff, setStaff] = useState(null);
  const [loading, setLoading] = useState(true);
  const [sheets, setSheets] = useState([]);
  const [companyAccounts, setCompanyAccounts] = useState([]);

  const [tab, setTab] = useState('all');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [attn, setAttn] = useState('');
  const [topFirst, setTopFirst] = useState(false);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState(() => new Set());
  const [expanded, setExpanded] = useState({});

  const [bankOpen, setBankOpen] = useState(false);
  const [payList, setPayList] = useState(null);
  const [breakdownStaff, setBreakdownStaff] = useState(null);
  const [sendConf, setSendConf] = useState(null);
  const [bulkSending, setBulkSending] = useState(false);
  const [sendingIds, setSendingIds] = useState(() => new Set());
  const [exporting, setExporting] = useState(false);
  const [highlight, setHighlight] = useState(null);
  const [toastMsg, setToastMsg] = useState(null);

  const toastTimer = useRef(null);
  const pending = useRef(null); // { staffId, known:Set } while we wait for a new sheet to show up
  const timers = useRef([]);

  const toast = useCallback((message, ms = 2600) => {
    clearTimeout(toastTimer.current);
    setToastMsg({ message, key: Date.now() });
    toastTimer.current = setTimeout(() => setToastMsg(null), ms);
  }, []);
  useEffect(() => () => { clearTimeout(toastTimer.current); timers.current.forEach(clearTimeout); }, []);

  // ── Data ────────────────────────────────────────────────────────────────────
  const loadSheets = useCallback(async () => {
    try {
      const res = await apiClient.getSalarySheetLedger();
      setSheets(res.data || []);
    } catch (err) {
      console.error('Salary sheet ledger load error:', err);
    }
  }, []);

  const fetchStaff = useCallback(() => apiClient.getStaffSalariesOverview(true, { from: range.from, to: range.to }), [range.from, range.to]);

  // Refetch when the period changes; a stale response from an earlier period is dropped.
  useEffect(() => {
    if (incomplete) return undefined;
    let stale = false;
    setLoading(true);
    fetchStaff()
      .then(res => { if (!stale) setStaff(res.data?.staff || []); })
      .catch(err => { if (!stale) toast(`Could not load salaries: ${errText(err)}`, 5000); })
      .finally(() => { if (!stale) setLoading(false); });
    return () => { stale = true; };
  }, [fetchStaff, incomplete, toast]);

  useEffect(() => {
    loadSheets();
    apiClient.getBankAccounts().then(res => setCompanyAccounts(res?.data || [])).catch(() => {});
  }, [loadSheets]);

  const reload = useCallback(async () => {
    setSelected(new Set());
    if (!incomplete) {
      setLoading(true);
      try {
        const res = await fetchStaff();
        setStaff(res.data?.staff || []);
      } catch (err) {
        toast(`Could not load salaries: ${errText(err)}`, 5000);
      } finally {
        setLoading(false);
      }
    }
    await loadSheets();
  }, [fetchStaff, incomplete, loadSheets, toast]);

  // Debounced search.
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput), 250);
    return () => clearTimeout(t);
  }, [searchInput]);
  useEffect(() => { setPage(1); }, [tab, search, attn, topFirst, range.from, range.to]);

  // ── Derived ─────────────────────────────────────────────────────────────────
  const rows = useMemo(() => (staff || []).map(s => ({ ...s, _cat: categorize(s) })), [staff]);
  const rowsById = useMemo(() => Object.fromEntries(rows.map(s => [s.staff_profile_id, s])), [rows]);

  const sheetsByStaff = useMemo(() => {
    const map = {};
    sheets.forEach(p => { (map[p.staff_profile_id] = map[p.staff_profile_id] || []).push(p); });
    return map;
  }, [sheets]);

  const unsentByStaff = useMemo(() => {
    const map = {};
    sheets.forEach(p => { if (isUnsent(p)) map[p.staff_profile_id] = (map[p.staff_profile_id] || 0) + 1; });
    return map;
  }, [sheets]);

  const counts = useMemo(() => {
    const c = { all: rows.length, out: 0, owe: 0, paid: 0, none: 0 };
    rows.forEach(s => { c[s._cat] += 1; });
    return c;
  }, [rows]);

  const toPayList = useMemo(() => rows.filter(s => num(s.to_pay_in_period) > 0), [rows]);
  const fixCount = useMemo(() => rows.filter(needsBankFix).length, [rows]);
  const readyCount = toPayList.length - fixCount;
  const staffWithUnsent = Object.keys(unsentByStaff).length;
  const totalUnsent = sum(Object.values(unsentByStaff), v => v);

  const list = useMemo(() => {
    const q = search.trim().toLowerCase();
    const found = rows.filter(s => (tab === 'all' || s._cat === tab)
      && (!q || [s.full_name, s.staff_code, s.designation, s.mobile_number].some(v => String(v || '').toLowerCase().includes(q)))
      && (attn !== 'bank' || needsBankFix(s))
      && (attn !== 'unsent' || unsentByStaff[s.staff_profile_id] > 0));
    return topFirst ? found.sort((a, b) => num(b.to_pay_in_period) - num(a.to_pay_in_period)) : found;
  }, [rows, tab, search, attn, unsentByStaff, topFirst]);

  const totals = useMemo(() => ({
    count: list.length,
    toPay: sum(list, s => num(s.to_pay_in_period)),
    days: sum(list, s => num(s.days_worked)),
    earned: sum(list, s => num(s.earned_in_period)),
    paid: sum(list, s => num(s.paid_in_period)),
  }), [list]);

  const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  const pageRows = useMemo(() => list.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), [list, page]);

  const allSelected = list.length > 0 && list.every(s => selected.has(s.staff_profile_id));
  const selectedStaff = useMemo(() => rows.filter(s => selected.has(s.staff_profile_id)), [rows, selected]);
  const unsentInView = useMemo(
    () => list.flatMap(s => (sheetsByStaff[s.staff_profile_id] || []).filter(isUnsent)),
    [list, sheetsByStaff],
  );

  // ── Selection ───────────────────────────────────────────────────────────────
  const toggleSelect = (id) => setSelected(prev => {
    const n = new Set(prev);
    if (n.has(id)) n.delete(id); else n.add(id);
    return n;
  });
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(list.map(s => s.staff_profile_id)));
  const toggleExpand = (id) => setExpanded(prev => ({ ...prev, [id]: !prev[id] }));

  // ── Paying ──────────────────────────────────────────────────────────────────
  const openPay = (arr) => {
    const eligible = arr.filter(s => num(s.current_earnings) > 0);
    if (eligible.length === 0) { toast('Nothing to pay for the selected staff'); return; }
    setPayList(eligible);
  };

  const handlePaid = ({ paidIds, single, amount, name, count, failed }) => {
    setPayList(null);
    setBankOpen(false);
    if (paidIds.length > 0) {
      if (single) {
        const id = paidIds[0];
        pending.current = { staffId: id, known: new Set((sheetsByStaff[id] || []).map(p => p.staff_payment_id)) };
        setExpanded(prev => ({ ...prev, [id]: true }));
        // The sheet PDF is generated a moment after the payout, so look again shortly.
        [4000, 10000].forEach(ms => timers.current.push(setTimeout(loadSheets, ms)));
      }
      toast(single ? `Paid ${fmt(amount)} to ${name}` : `Paid ${count} staff · ${fmt(amount)}`);
    }
    if (failed.length > 0) {
      toast(`${paidIds.length > 0 ? `Paid ${paidIds.length}. ` : ''}${failed.length} failed: ${failed.map(f => `${f.name} (${f.message})`).join('; ')}`, 8000);
    }
    reload();
  };

  // Highlight the new sheet row for about 3.5 seconds once it shows up in the ledger.
  useEffect(() => {
    const p = pending.current;
    if (!p) return undefined;
    const fresh = (sheetsByStaff[p.staffId] || []).find(x => !p.known.has(x.staff_payment_id));
    if (!fresh) return undefined;
    pending.current = null;
    setHighlight({ staffId: p.staffId, paymentId: fresh.staff_payment_id });
    const t = setTimeout(() => setHighlight(null), 3500);
    return () => clearTimeout(t);
  }, [sheetsByStaff]);

  // ── Sending salary sheets ───────────────────────────────────────────────────
  const markSent = (paymentIds) => {
    const set = new Set(paymentIds);
    const now = new Date().toISOString();
    setSheets(prev => prev.map(p => (set.has(p.staff_payment_id) ? { ...p, notification_sent_at: now } : p)));
  };
  const setSending = (ids, on) => setSendingIds(prev => {
    const n = new Set(prev);
    ids.forEach(i => (on ? n.add(i) : n.delete(i)));
    return n;
  });

  const sendOne = async (p) => {
    const again = !!p.notification_sent_at;
    setSending([p.staff_payment_id], true);
    try {
      await apiClient.resendSalarySheetNotification(p.staff_payment_id);
      markSent([p.staff_payment_id]);
      toast(`Salary sheet ${again ? 'sent again' : 'sent'} to ${p.staff_name}`);
    } catch (err) {
      toast(`Failed to send to ${p.staff_name}: ${errText(err)}`, 5000);
    } finally {
      setSending([p.staff_payment_id], false);
    }
  };

  const sendMany = async (sheetRows) => {
    const ids = sheetRows.filter(p => !isVoided(p)).map(p => p.staff_payment_id);
    if (ids.length === 0) return;
    const nameOf = Object.fromEntries(sheetRows.map(p => [p.staff_payment_id, p.staff_name]));
    setSending(ids, true);
    try {
      const res = await apiClient.bulkResendSalarySheetNotifications(ids, 'unsent');
      const results = res.results || [];
      markSent(results.filter(r => r.status === 'success').map(r => r.staff_payment_id));
      const bad = results.filter(r => r.status === 'error');
      if (bad.length === 0) toast(`Sent ${res.successCount ?? ids.length} salary sheet${ids.length === 1 ? '' : 's'}`);
      else toast(`Sent ${res.successCount} of ${res.total}. Failed: ${bad.map(r => `${nameOf[r.staff_payment_id] || 'Unknown'} (${r.message})`).join('; ')}`, 8000);
    } catch (err) {
      toast(`Bulk send failed: ${errText(err)}`, 5000);
    } finally {
      setSending(ids, false);
    }
  };

  const confirmSendAll = async () => {
    setBulkSending(true);
    await sendMany(sendConf.sheets);
    setBulkSending(false);
    setSendConf(null);
  };

  // ── Excel report (follows the page period) ──────────────────────────────────
  const downloadExcel = async () => {
    if (incomplete) { toast('Pick a start and end date first'); return; }
    setExporting(true);
    try {
      const res = await apiClient.getStaffSalariesExportData();
      const { staff_overview, salary_transactions, payout_transactions } = res.data;
      const inRange = (value) => {
        if (period === 'all') return true;
        const day = toLocalISO(value);
        return day >= range.from && day <= range.to;
      };
      const fmtD = (d) => (d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
      const fmtDT = (d) => (d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
      const monthOf = (d) => new Date(d).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
      const wb = XLSX.utils.book_new();
      const sheet = (data, note) => XLSX.utils.json_to_sheet(data.length ? data : [{ Note: note }]);

      const periodFigures = Object.fromEntries(rows.map(s => [s.staff_profile_id, s]));
      // Largest amount to pay first, whatever the on-screen order.
      const toPayOf = (s) => num(periodFigures[s.staff_profile_id]?.to_pay_in_period);
      const overview = [...staff_overview].sort((a, b) => toPayOf(b) - toPayOf(a));
      XLSX.utils.book_append_sheet(wb, sheet(overview.map(s => {
        const f = periodFigures[s.staff_profile_id];
        return {
          Name: s.full_name,
          Designation: s.designation || '—',
          Status: s.current_status || '—',
          Mobile: s.mobile_number || '—',
          'Outstanding (LKR)': parseFloat(s.current_earnings),
          'Total Earned (LKR)': parseFloat(s.total_earned),
          'Total Paid Out (LKR)': parseFloat(s.total_paid_out),
          'Days worked in period': f ? num(f.days_worked) : '—',
          'Earned in period (LKR)': f ? num(f.earned_in_period) : '—',
          'Paid in period (LKR)': f ? num(f.paid_in_period) : '—',
          'To pay for period (LKR)': f ? num(f.to_pay_in_period) : '—',
          'Last Paid': fmtD(s.last_paid_at),
          Bank: s.bank_name || '—',
          'Account No.': s.account_number || '—',
        };
      }), 'No data'), 'Staff Overview');

      XLSX.utils.book_append_sheet(wb, sheet(salary_transactions.filter(t => inRange(t.work_date)).map(t => ({
        'Day Worked': fmtD(t.work_date),
        'Staff Name': t.full_name,
        Designation: t.designation || '—',
        Booking: t.booking_code || '—',
        'Care Profile': t.patient_name || '—',
        'Daily Rate (LKR)': t.daily_rate ? parseFloat(t.daily_rate) : '—',
        'Service Start': fmtD(t.service_start_date),
        'Service End': t.service_end_date ? fmtD(t.service_end_date) : 'Ongoing',
        'Amount Earned (LKR)': parseFloat(t.earned_amount),
      })), 'No earnings in this period'), 'Daily Earnings');

      XLSX.utils.book_append_sheet(wb, sheet(payout_transactions.filter(p => inRange(p.paid_at)).map(p => ({
        Date: fmtDT(p.paid_at),
        'Staff Name': p.full_name,
        'Amount Paid (LKR)': parseFloat(p.amount_paid),
        'Payment Method': p.payment_method || '—',
        Reference: p.reference_number || '—',
        'Company Account': p.company_account || '—',
        'Staff Bank': p.staff_bank_name || '—',
        'Staff Account No.': p.staff_account_number || '—',
        Notes: p.notes || '—',
        Status: p.status || '—',
      })), 'No payouts in this period'), 'Payouts');

      const monthMap = {};
      salary_transactions.filter(t => inRange(t.work_date)).forEach(t => {
        const d = new Date(t.work_date);
        const key = `${t.staff_profile_id}_${d.getFullYear()}-${d.getMonth()}`;
        if (!monthMap[key]) monthMap[key] = { name: t.full_name, designation: t.designation || '—', month: monthOf(t.work_date), earned: 0, paid: 0, days: 0 };
        monthMap[key].earned += parseFloat(t.earned_amount);
        monthMap[key].days += parseFloat(t.earned_amount) < 0 ? -1 : 1; // a reversal takes its day back
      });
      payout_transactions.filter(p => inRange(p.paid_at)).forEach(p => {
        const d = new Date(p.paid_at);
        const key = `${p.staff_profile_id}_${d.getFullYear()}-${d.getMonth()}`;
        if (!monthMap[key]) monthMap[key] = { name: p.full_name, designation: '—', month: monthOf(p.paid_at), earned: 0, paid: 0, days: 0 };
        monthMap[key].paid += parseFloat(p.amount_paid);
      });
      XLSX.utils.book_append_sheet(wb, sheet(Object.values(monthMap).sort((a, b) => b.earned - a.earned).map(m => ({
        'Staff Name': m.name,
        Designation: m.designation,
        Month: m.month,
        'Days Worked': m.days,
        'Total Earned (LKR)': m.earned,
        'Total Paid Out (LKR)': m.paid,
        'Net Movement (LKR)': m.earned - m.paid,
      })), 'No data'), 'Monthly Summary');

      const tag = period === 'all' ? 'all-time' : `${range.from}_to_${range.to}`;
      const fileName = `staff-salaries-${tag}-${new Date().toISOString().slice(0, 10)}.xlsx`;
      XLSX.writeFile(wb, fileName);
      toast(`${fileName} downloaded`);
    } catch (err) {
      console.error('Export error:', err);
      toast(`Excel report failed: ${errText(err)}`, 5000);
    } finally {
      setExporting(false);
    }
  };

  const recordFromBankFile = (ids) => {
    const picked = ids.map(i => rowsById[i]).filter(Boolean);
    setBankOpen(false);
    openPay(picked);
  };

  const showSkeleton = loading && staff === null;
  const refreshing = loading && staff !== null;

  return (
    <AdminLayout title="Staff Salaries" subtitle="Pay staff, download the bank file and find salary sheets, all from one page">
      <style>{'@keyframes salFade{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}'}</style>

      <div className="flex flex-col gap-4 pb-24">
        {/* 1. Header actions */}
        <div className="flex flex-wrap items-center justify-end gap-2.5">
          <button type="button" onClick={downloadExcel} disabled={exporting} className={cx(btn.base, btn.outline)}>
            {exporting && <Loader2 className="w-4 h-4 animate-spin" />}
            Excel report
          </button>
          {hasPermission('STAFF_EXPORT_SALARY') && (
            <button type="button" onClick={() => setBankOpen(true)} className={cx(btn.base, btn.outline)}>Bank file (CEFT)</button>
          )}
          <button type="button" disabled={toPayList.length === 0} onClick={() => openPay(toPayList)} className={cx(btn.base, btn.primary)}>
            Pay all · {toPayList.length}
          </button>
        </div>

        {/* 2. Period */}
        <PeriodBar period={period} custom={custom} range={range} onPeriod={setPeriod} onCustom={setCustom} />

        {/* 3. Summary */}
        <SalarySummary
          loading={refreshing}
          toPayTotal={sum(toPayList, s => num(s.to_pay_in_period))}
          toPayCount={toPayList.length}
          earned={sum(rows, s => num(s.earned_in_period))}
          paid={sum(rows, s => num(s.paid_in_period))}
          readyCount={readyCount}
          fixCount={fixCount}
          unsentCount={totalUnsent}
        />

        {/* 4. Toolbar */}
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative flex-1 basis-60 max-w-xs">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              aria-label="Search staff"
              placeholder="Search name, code, role or mobile"
              value={searchInput}
              onChange={e => setSearchInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') setSearch(searchInput); }}
              className="w-full h-9 pl-9 pr-3 text-sm border border-slate-300 rounded-lg bg-white outline-none focus:border-[#137A6B] focus:ring-2 focus:ring-emerald-100"
            />
          </div>
          <div role="group" aria-label="Filter staff" className="inline-flex flex-wrap gap-0.5 bg-slate-100 rounded-[10px] p-[3px]">
            {TABS.map(t => (
              <button
                key={t.key}
                type="button"
                aria-pressed={tab === t.key}
                onClick={() => setTab(t.key)}
                className={cx('px-3.5 py-1.5 rounded-lg text-[13px] font-semibold transition-colors', tab === t.key ? 'bg-white text-[#0F6559] shadow-sm' : 'text-slate-600 hover:text-slate-800')}
              >
                {t.label} · {counts[t.key]}
              </button>
            ))}
          </div>
          <button type="button" aria-pressed={attn === 'bank'} onClick={() => setAttn(attn === 'bank' ? '' : 'bank')} className={chipCls(attn === 'bank')}>
            Bank details missing · {fixCount}
          </button>
          <button type="button" aria-pressed={attn === 'unsent'} onClick={() => setAttn(attn === 'unsent' ? '' : 'unsent')} className={chipCls(attn === 'unsent')}>
            Sheets not sent · {staffWithUnsent}
          </button>
          <button type="button" aria-pressed={topFirst} onClick={() => setTopFirst(v => !v)} className={chipCls(topFirst)}>
            Highest to pay first
          </button>
          <button type="button" onClick={reload} aria-label="Refresh" className="p-2 rounded-md text-slate-400 hover:text-slate-600 hover:bg-slate-100">
            <RefreshCcw className={cx('w-4 h-4', loading && 'animate-spin')} />
          </button>
          {unsentInView.length > 0 && (
            <button type="button" onClick={() => setSendConf({ sheets: unsentInView })} className={cx(btn.base, btn.outline, btn.sm, 'ml-auto')}>
              Send unsent sheets ({unsentInView.length})
            </button>
          )}
        </div>

        {/* 5. Table */}
        <div className={cx('bg-white border border-slate-200 rounded-xl overflow-hidden transition-opacity', refreshing && 'opacity-60')}>
          {incomplete && staff === null ? (
            <div className="py-16 text-center text-sm text-slate-500">Pick a start and end date to see this period.</div>
          ) : showSkeleton ? (
            <StaffTableSkeleton />
          ) : list.length === 0 ? (
            <div className="py-14 text-center text-sm text-slate-500">
              No staff match.
              <button type="button" onClick={() => { setSearchInput(''); setSearch(''); setTab('all'); setAttn(''); }} className={cx(btn.base, btn.outline, 'ml-2')}>Clear filters</button>
            </div>
          ) : (
            <>
              <StaffTable
                rows={pageRows}
                totals={totals}
                selected={selected}
                expanded={expanded}
                sheetsByStaff={sheetsByStaff}
                highlight={highlight}
                sendingIds={sendingIds}
                allSelected={allSelected}
                onToggleAll={toggleAll}
                onToggleSelect={toggleSelect}
                onToggleExpand={toggleExpand}
                onPay={openPay}
                onSendOne={sendOne}
                onSendUnsent={sendMany}
                onBreakdown={setBreakdownStaff}
              />
              {totalPages > 1 && (
                <div className="flex items-center justify-between gap-4 px-4 py-3 border-t border-slate-200 bg-slate-50">
                  <p className="text-xs text-slate-500">
                    Showing {(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, list.length)} of {list.length}
                  </p>
                  <div className="flex items-center gap-1">
                    <button type="button" onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1} className={cx(btn.base, btn.outline, btn.sm)}>Previous</button>
                    <span className="px-2 text-xs text-slate-500">Page {page} of {totalPages}</span>
                    <button type="button" onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page === totalPages} className={cx(btn.base, btn.outline, btn.sm)}>Next</button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* 7. Sticky selection bar */}
      {selected.size > 0 && (
        <div
          className="fixed left-1/2 -translate-x-1/2 bottom-6 z-30 bg-slate-900 text-slate-50 rounded-xl pl-5 pr-3 py-2.5 flex items-center gap-4 shadow-xl"
          style={{ animation: 'salFade .18s ease-out' }}
        >
          <span><b>{selected.size}</b> selected · <span className="tabular-nums">{fmt(sum(selectedStaff, defaultAmount))}</span> to pay</span>
          <button type="button" onClick={() => setSelected(new Set())} className={cx(btn.base, btn.sm, 'border border-slate-600 text-slate-200 hover:bg-slate-800')}>Clear</button>
          <button type="button" onClick={() => openPay(selectedStaff)} className={cx(btn.base, btn.primary, btn.sm)}>Pay selected</button>
        </div>
      )}

      {/* Drawers and dialogs */}
      {bankOpen && (
        <BankFileDrawer period={period} range={range} onClose={() => setBankOpen(false)} onRecordPaid={recordFromBankFile} toast={toast} />
      )}
      {payList && (
        <PayDrawer staffList={payList} period={period} range={range} companyAccounts={companyAccounts} onClose={() => setPayList(null)} onPaid={handlePaid} />
      )}
      {sendConf && (
        <SendSheetsConfirm
          sheetCount={sendConf.sheets.length}
          staffNames={[...new Set(sendConf.sheets.map(p => p.staff_name))]}
          sending={bulkSending}
          onCancel={() => setSendConf(null)}
          onConfirm={confirmSendAll}
        />
      )}
      {breakdownStaff && (
        <BreakdownModal
          staff={breakdownStaff}
          onClose={() => setBreakdownStaff(null)}
          onPay={(l) => { setBreakdownStaff(null); openPay(l); }}
        />
      )}

      {toastMsg && (
        <div role="status" key={toastMsg.key} className="fixed left-1/2 -translate-x-1/2 top-5 z-[80] max-w-[90vw] bg-slate-900 text-slate-50 rounded-[10px] px-4 py-2.5 text-sm shadow-lg" style={{ animation: 'salFade .2s ease-out' }}>
          {toastMsg.message}
        </div>
      )}
    </AdminLayout>
  );
};

export default StaffSalariesPage;
