import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight, Download, Loader2, Search } from 'lucide-react';
import AdminLayout from '../components/AdminLayout';
import apiClient from '../../../api/api';
import { downloadCsv } from '../../../utils/internalSalary';
import {
  share, useSalesPeriod, PeriodBar, Segmented, Stat, Delta, ShareBar, StatusPill, FadeStyle,
  cardCls, headCls, btnCls, ghostCls, linkCls, focusCls,
} from '../salespersons/salesShared';

const gridCls = 'grid grid-cols-[44px_minmax(220px,1.6fr)_100px_130px_130px_310px_40px] gap-x-3 items-center px-5';
const SORT = {
  name: (r) => (r.full_name || '').toLowerCase(),
  worked: (r) => r.worked,
  total: (r) => r.total,
};

const RecruitmentsPage = () => {
  const period = useSalesPeriod();
  const { per, range, prevRange, compareLabel, search: periodSearch } = period;
  const [data, setData] = useState({ current: [], previous: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('Active');
  const [sort, setSort] = useState({ key: 'total', dir: -1 });
  const rangeKey = `${range.join('|')}|${(prevRange || []).join('|')}`;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    const get = ([from, to]) => apiClient.getRecruiters({ from, to });
    Promise.all([get(range), prevRange ? get(prevRange) : null])
      .then(([cur, prev]) => { if (!cancelled) setData({ current: cur.data || [], previous: prev?.data || null }); })
      .catch((err) => {
        if (cancelled) return;
        setData({ current: [], previous: null });
        setError(err.message || 'Failed to load recruitments');
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [rangeKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Older recruits have no dates, so they only count under All time.
  const showLegacy = per === 'all';
  const view = (() => {
    const prevById = new Map((data.previous || []).map((r) => [r.id, r.recruits]));
    const all = data.current.map((r) => ({
      ...r,
      legacy: showLegacy ? r.legacy_recruited_count : 0,
      total: r.recruits + (showLegacy ? r.legacy_recruited_count : 0),
      previous: data.previous ? prevById.get(r.id) || 0 : null,
    }));
    const add = (key) => all.reduce((n, r) => n + (r[key] || 0), 0);
    return {
      all, total: add('total'), recruits: add('recruits'), worked: add('worked'), legacy: add('legacy'), previous: add('previous'),
      active: all.filter((r) => r.total > 0).length,
    };
  })();

  const inStatus = (r, s) => s === 'All' || (s === 'Inactive') === (r.status === 'Inactive');
  const key = SORT[sort.key];
  const q = query.trim().toLowerCase();
  const rows = view.all
    .filter((r) => inStatus(r, status) && (!q || `${r.full_name} ${r.email || ''}`.toLowerCase().includes(q)))
    .sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0) * sort.dir);

  const sortHead = (k, label) => (
    <button type="button" onClick={() => setSort((s) => ({ key: k, dir: s.key === k ? -s.dir : k === 'name' ? 1 : -1 }))} className={`${headCls} hover:text-slate-900 ${focusCls}`}>
      {label}{sort.key === k ? (sort.dir === -1 ? ' ↓' : ' ↑') : ''}
    </button>
  );

  const exportCsv = () => downloadCsv(`recruitments_${range[0] || 'all'}_${range[1] || 'time'}.csv`, [
    ['Recruiter', 'Email', 'Status', 'Period from', 'Period to', 'Recruits', 'Of these, have worked', 'Before October 2026 (no records)', 'Total', 'Share of team %'],
    ...rows.map((r) => [r.full_name, r.email, r.status, range[0] || 'All', range[1] || 'All', r.recruits, r.worked, r.legacy, r.total, Math.round(share(r.total, view.total))]),
  ]);

  return (
    <AdminLayout
      title="Recruitments"
      subtitle="Staff added directly or from applications, by the recruiter who brought them in"
      actions={(
        <button type="button" onClick={exportCsv} disabled={loading || !rows.length} className={`${btnCls} disabled:opacity-50`}>
          <Download className="w-4 h-4" /> Export CSV
        </button>
      )}
    >
      <FadeStyle />
      <div className="sales-fade space-y-4">
        {error && <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}
        <PeriodBar period={period} note="Counted on the day the staff member was added. Opening a recruiter keeps this period." />

        {loading ? (
          <div className="flex h-64 items-center justify-center"><Loader2 className="w-6 h-6 animate-spin text-blue-600" /></div>
        ) : (
          <>
            <div className={`${cardCls} px-6 py-4 flex flex-wrap items-end gap-x-14 gap-y-4`}>
              <Stat label="Recruits">
                <span className="text-[28px] leading-9 font-bold tabular-nums text-slate-900">{view.total}</span>
                <Delta current={view.total} previous={data.previous ? view.previous : null} label={compareLabel} />
              </Stat>
              <Stat label="Have worked">
                <b className="text-xl tabular-nums">{view.worked}</b>
                <span className="text-[13px] text-slate-500">of {view.recruits}{showLegacy ? ' with records' : ''}</span>
              </Stat>
              {showLegacy && <Stat label="Before October 2026"><b className="text-xl tabular-nums">{view.legacy}</b><span className="text-[13px] text-slate-500">no names or dates</span></Stat>}
              <Stat label="Recruiters with recruits">
                <b className="text-xl tabular-nums">{view.active}</b>
                <span className="text-[13px] text-slate-500">of {view.all.length}</span>
              </Stat>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative flex-1 basis-60 max-w-xs">
                <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label="Search recruiters"
                  placeholder="Search name or email"
                  className="h-9 w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 text-sm outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-100"
                />
              </div>
              <Segmented options={['Active', 'Inactive', 'All'].map((s) => [s, `${s} · ${view.all.filter((r) => inStatus(r, s)).length}`])} value={status} onChange={setStatus} />
            </div>

            <div className={`${cardCls} overflow-hidden`}>
              <div className="overflow-x-auto">
                <div className="min-w-[1040px]">
                  <div className={`${gridCls} ${headCls} min-h-[40px] border-b border-slate-200 bg-slate-50 py-2`}>
                    <div>#</div>
                    <div>{sortHead('name', 'Recruiter')}</div>
                    <div>Status</div>
                    <div className="text-right">{sortHead('total', 'Recruits')}</div>
                    <div className="text-right">{sortHead('worked', 'Have worked')}</div>
                    <div className="pl-6">Share of team</div>
                    <div />
                  </div>
                  {rows.map((r, i) => {
                    const pct = share(r.total, view.total);
                    const to = `/admin/recruitments/${r.id}${periodSearch}`;
                    return (
                      <div key={r.id} className={`${gridCls} min-h-[60px] border-b border-slate-100 py-2.5 text-sm text-slate-700 hover:bg-slate-50`}>
                        <div className="text-[13px] text-slate-500 tabular-nums">{i + 1}</div>
                        <div className="min-w-0">
                          <Link to={to} className={linkCls}>{r.full_name}</Link>
                          <div className="truncate text-[13px] text-slate-500">{r.email}</div>
                        </div>
                        <div><StatusPill status={r.status} /></div>
                        <div className="text-right tabular-nums">
                          <b className="text-slate-900">{r.total}</b>
                          {r.legacy > 0 && <div className="text-[13px] text-slate-500">{r.legacy} before Oct 2026</div>}
                        </div>
                        <div className="text-right tabular-nums">{r.worked}<span className="text-[13px] text-slate-500"> of {r.recruits}</span></div>
                        <div className="pl-6">
                          <div className="flex items-center gap-2">
                            <ShareBar pct={pct} title={`${r.full_name} brought in ${Math.round(pct)}% of recruits in this period`} />
                            <span className="w-[84px] text-right text-[13px] text-slate-500 tabular-nums">{Math.round(pct)}% of team</span>
                          </div>
                          <div className="mt-1"><Delta current={r.total} previous={r.previous} label={compareLabel} /></div>
                        </div>
                        <div className="flex justify-end">
                          <Link to={to} aria-label={`Open ${r.full_name}`} className={ghostCls}><ChevronRight className="w-4 h-4" /></Link>
                        </div>
                      </div>
                    );
                  })}
                  {!rows.length && (
                    <div className="space-y-3 p-10 text-center text-sm text-slate-500">
                      <p>No recruiters match.</p>
                      <button type="button" className={btnCls} onClick={() => { setQuery(''); setStatus('All'); }}>Clear filters</button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </AdminLayout>
  );
};

export default RecruitmentsPage;
