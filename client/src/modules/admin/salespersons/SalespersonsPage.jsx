import React, { useState, useEffect, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { Loader2, Search, ChevronRight, Download } from 'lucide-react';
import AdminLayout from '../components/AdminLayout';
import apiClient from '../../../api/api';
import {
  money, share, useSalesPeriod, useToast, PeriodBar, Segmented, Stat, Delta, ShareBar, StatusPill, FadeStyle,
  cardCls, headCls, btnCls, ghostCls, linkCls, focusCls,
} from './salesShared';

const PAGE = 6;
const gridCls = 'grid grid-cols-[44px_minmax(220px,1.6fr)_100px_140px_150px_310px_40px] gap-x-3 items-center px-5';

const SORT_KEYS = {
  name: (r) => (r.sp.full_name || '').toLowerCase(),
  bookings: (r) => r.stats.bookingCount,
  registrations: (r) => r.stats.registrationCount,
  total: (r) => r.stats.total,
};

// Period figures come from the list endpoint's aggregates, scoped by from/to.
const toStats = (sp) => {
  const bookingAmount = Number(sp?.total_sales_amount) || 0;
  const registrationAmount = Number(sp?.registrations_total_amount) || 0;
  return {
    bookingCount: Number(sp?.bookings_brought_count) || 0,
    registrationCount: Number(sp?.registrations_brought_count) || 0,
    bookingAmount,
    registrationAmount,
    total: bookingAmount + registrationAmount,
  };
};

// "All time" still sends a range so the figures are summed from assignment rows, not stored counters.
const toQuery = ([from, to]) => ({ from: from || '1900-01-01', to: to || '2999-12-31' });

const SalespersonsPage = () => {
  const period = useSalesPeriod();
  const { range, prevRange, compareLabel, search: periodSearch } = period;
  const [data, setData] = useState({ current: [], previous: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('Active');
  const [sort, setSort] = useState({ key: 'total', dir: -1 });
  const [limit, setLimit] = useState(PAGE);
  const [toast, showToast] = useToast();

  const rangeKey = `${range.join('|')}|${(prevRange || []).join('|')}`;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    Promise.all([
      apiClient.getSalespersons(toQuery(range)),
      prevRange ? apiClient.getSalespersons(toQuery(prevRange)) : Promise.resolve(null),
    ])
      .then(([cur, prev]) => {
        if (!cancelled) setData({ current: cur.data || [], previous: prev ? prev.data || [] : null });
      })
      .catch((err) => {
        if (cancelled) return;
        setData({ current: [], previous: null });
        setError(err.message || 'Failed to load salespersons');
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [rangeKey]);

  const view = useMemo(() => {
    const prevById = new Map((data.previous || []).map((sp) => [sp.id, toStats(sp).total]));
    const all = data.current.map((sp) => ({ sp, stats: toStats(sp), previous: data.previous ? prevById.get(sp.id) || 0 : null }));
    const totals = all.reduce(
      (acc, r) => {
        Object.keys(r.stats).forEach((k) => { acc[k] = (acc[k] || 0) + r.stats[k]; });
        acc.withCredit += r.stats.total > 0 ? 1 : 0;
        acc.previous += r.previous || 0;
        return acc;
      },
      { total: 0, bookingCount: 0, bookingAmount: 0, registrationCount: 0, registrationAmount: 0, withCredit: 0, previous: 0 }
    );
    const counts = {
      Active: all.filter((r) => r.sp.status === 'Active').length,
      Inactive: all.filter((r) => r.sp.status === 'Inactive').length,
      All: all.length,
    };
    return { all, totals, counts };
  }, [data]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const key = SORT_KEYS[sort.key];
    return view.all
      .filter((r) => (status === 'All' || r.sp.status === status)
        && (!q || `${r.sp.full_name || ''} ${r.sp.role || ''} ${r.sp.email || ''}`.toLowerCase().includes(q)))
      .sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0) * sort.dir);
  }, [view, query, status, sort]);

  const sortBy = (key) =>
    setSort((s) => ({ key, dir: s.key === key ? -s.dir : key === 'name' ? 1 : -1 }));

  const SortHead = ({ k, children }) => (
    <button type="button" onClick={() => sortBy(k)} className={`${headCls} hover:text-slate-900 ${focusCls}`}>
      {children}{sort.key === k ? (sort.dir === -1 ? ' ↓' : ' ↑') : ''}
    </button>
  );

  const exportCsv = () => {
    const cell = (v) => {
      let s = String(v ?? '');
      if (/^[=+\-@]/.test(s)) s = `'${s}`; // stop spreadsheet formula injection
      return `"${s.replace(/"/g, '""')}"`;
    };
    const header = ['Salesperson', 'Role', 'Email', 'Status', 'Period from', 'Period to', 'Bookings', 'Booking amount',
      'Registrations', 'Registration amount', 'Total credited', 'Share of team %'];
    const lines = rows.map(({ sp, stats }) => [sp.full_name, sp.role, sp.email, sp.status, range[0] || 'All', range[1] || 'All',
      stats.bookingCount, stats.bookingAmount, stats.registrationCount, stats.registrationAmount, stats.total,
      Math.round(share(stats.total, view.totals.total))]);
    const csv = [header, ...lines].map((l) => l.map(cell).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob(['﻿', csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `salespersons_${range[0] || 'all'}_${range[1] || 'time'}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`Exported ${rows.length} salespersons`);
  };

  const { totals, counts } = view;
  const resetTo = (setter) => (value) => { setter(value); setLimit(PAGE); };

  return (
    <AdminLayout
      title="Salespersons"
      subtitle="Credited at booking assignment and at registration fee payment"
      actions={
        <button type="button" onClick={exportCsv} disabled={loading || rows.length === 0} className={`${btnCls} disabled:opacity-50`}>
          <Download className="w-4 h-4" /> Export CSV
        </button>
      }
    >
      <FadeStyle />
      {toast}
      <div className="sales-fade space-y-4">
        {error && <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}

        <PeriodBar period={period} note="Counts and amounts show what was credited in this period. Opening a salesperson keeps this period." />

        {loading ? (
          <div className="flex h-64 items-center justify-center"><Loader2 className="w-6 h-6 animate-spin text-blue-600" /></div>
        ) : (
          <>
            <div className={`${cardCls} px-6 py-4 flex flex-wrap items-end gap-x-14 gap-y-4`}>
              <Stat label="Total credited">
                <span className="text-[28px] leading-9 font-bold tabular-nums text-slate-900">{money(totals.total)}</span>
                <Delta current={totals.total} previous={data.previous ? totals.previous : null} label={compareLabel} />
              </Stat>
              <Stat label="Bookings credited">
                <b className="text-xl tabular-nums">{totals.bookingCount}</b>
                <span className="text-[13px] text-slate-500 tabular-nums">· {money(totals.bookingAmount)}</span>
              </Stat>
              <Stat label="Registrations credited">
                <b className="text-xl tabular-nums">{totals.registrationCount}</b>
                <span className="text-[13px] text-slate-500 tabular-nums">· {money(totals.registrationAmount)}</span>
              </Stat>
              <Stat label="Salespersons with credit">
                <b className="text-xl tabular-nums">{totals.withCredit}</b>
                <span className="text-[13px] text-slate-500">of {view.all.length}</span>
              </Stat>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative flex-1 basis-60 max-w-xs">
                <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400" />
                <input
                  value={query}
                  onChange={(e) => resetTo(setQuery)(e.target.value)}
                  aria-label="Search salespersons"
                  placeholder="Search name, role or email"
                  className="h-9 w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 text-sm outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-100"
                />
              </div>
              <Segmented
                options={['Active', 'Inactive', 'All'].map((k) => [k, `${k} · ${counts[k]}`])}
                value={status}
                onChange={resetTo(setStatus)}
              />
            </div>

            <div className={`${cardCls} overflow-hidden`}>
              <div className="overflow-x-auto">
                <div className="min-w-[1060px]">
                  <div className={`${gridCls} ${headCls} min-h-[40px] border-b border-slate-200 bg-slate-50 py-2`}>
                    <div>#</div>
                    <div><SortHead k="name">Salesperson</SortHead></div>
                    <div>Status</div>
                    <div className="text-right"><SortHead k="bookings">Bookings</SortHead></div>
                    <div className="text-right"><SortHead k="registrations">Registrations</SortHead></div>
                    <div className="pl-6">
                      <SortHead k="total">Total credited</SortHead>
                      <div className="mt-0.5 text-[11px] font-medium normal-case tracking-normal">Bar and % = share of the team total</div>
                    </div>
                    <div />
                  </div>

                  {rows.slice(0, limit).map(({ sp, stats, previous }, i) => {
                    const pct = share(stats.total, totals.total);
                    const to = `/admin/salespersons/${sp.id}${periodSearch}`;
                    return (
                      <div key={sp.id} className={`${gridCls} min-h-[60px] border-b border-slate-100 py-2.5 text-sm text-slate-700 hover:bg-slate-50`}>
                        <div className="text-[13px] text-slate-500 tabular-nums">{i + 1}</div>
                        <div className="min-w-0">
                          <Link to={to} className={linkCls}>{sp.full_name}</Link>
                          <div className="truncate text-[13px] text-slate-500">{[sp.role, sp.email].filter(Boolean).join(' · ')}</div>
                        </div>
                        <div><StatusPill status={sp.status} /></div>
                        <div className="text-right tabular-nums">
                          <b className="text-slate-900">{stats.bookingCount}</b>
                          <div className="text-[13px] text-slate-500">{money(stats.bookingAmount)}</div>
                        </div>
                        <div className="text-right tabular-nums">
                          <b className="text-slate-900">{stats.registrationCount}</b>
                          <div className="text-[13px] text-slate-500">{money(stats.registrationAmount)}</div>
                        </div>
                        <div className="pl-6">
                          <div className="flex items-center gap-2">
                            <b className="min-w-[105px] tabular-nums text-slate-900">{money(stats.total)}</b>
                            <ShareBar pct={pct} title={`${sp.full_name} is ${Math.round(pct)}% of the team total for this period`} />
                            <span className="w-[84px] text-right text-[13px] text-slate-500 tabular-nums">{Math.round(pct)}% of team</span>
                          </div>
                          <div className="mt-1"><Delta current={stats.total} previous={previous} label={compareLabel} /></div>
                        </div>
                        <div className="flex justify-end">
                          <Link to={to} aria-label={`Open ${sp.full_name}`} className={ghostCls}><ChevronRight className="w-4 h-4" /></Link>
                        </div>
                      </div>
                    );
                  })}

                  {rows.length === 0 && (
                    <div className="space-y-3 p-10 text-center text-sm text-slate-500">
                      <p>No salespersons match.</p>
                      <button type="button" className={btnCls} onClick={() => { setQuery(''); setStatus('All'); setLimit(PAGE); }}>Clear filters</button>
                    </div>
                  )}

                  {rows.length > limit && (
                    <div className="border-b border-slate-100 p-3.5 text-center">
                      <button type="button" className={btnCls} onClick={() => setLimit(limit + PAGE)}>
                        Show {Math.min(PAGE, rows.length - limit)} more
                      </button>
                    </div>
                  )}

                  <div className="bg-slate-50 px-5 py-3 text-[13px] text-slate-500">
                    Showing {Math.min(rows.length, limit)} of {view.all.length} salespersons · The bar shows each person's share of the team
                    total credited in the selected period; the green/red chip compares their total with the previous period.
                  </div>
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </AdminLayout>
  );
};

export default SalespersonsPage;
