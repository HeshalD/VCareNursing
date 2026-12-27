import React, { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, Loader2 } from 'lucide-react';
import AdminLayout from '../components/AdminLayout';
import apiClient from '../../../api/api';
import { formatMobileNumber } from '../../../utils/phoneFormat';
import {
  todayISO, formatDay, monthRange, inRange, useSalesPeriod, PeriodBar, Segmented, Stat, Delta, Pill, StatusPill, FadeStyle,
  cardCls, headCls, btnCls, ghostCls, linkCls, focusCls,
} from '../salespersons/salesShared';

const PAGE = 20;
const SOURCE = { DIRECT: 'Added directly', APPLICATION: 'Application', IMPORT: 'Bulk import' };
const gridCls = 'grid grid-cols-[minmax(200px,1.4fr)_120px_130px_150px_130px] gap-x-3 items-center px-5';

const RecruiterDetailPage = () => {
  const { id } = useParams();
  const period = useSalesPeriod();
  const { per, range, prevRange, compareLabel, search: periodSearch, setCustom } = period;
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [limit, setLimit] = useState(PAGE);

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setError('');
    apiClient.getRecruiterStaff(id)
      .then((res) => { if (!cancelled) setData(res.data); })
      .catch((err) => { if (!cancelled) setError(err.message || 'Failed to load recruiter'); });
    return () => { cancelled = true; };
  }, [id]);

  const rangeKey = range.join('|');
  useEffect(() => { setLimit(PAGE); }, [rangeKey, filter]);

  const all = data?.recruits || [];
  const recruits = all.filter((r) => inRange(r.recruited_on, range));
  const worked = recruits.filter((r) => r.has_worked).length;
  const previous = prevRange ? all.filter((r) => inRange(r.recruited_on, prevRange)).length : null;
  const legacy = per === 'all' ? data?.recruiter.legacy_recruited_count || 0 : 0;
  const shown = recruits.filter((r) => filter === 'all' || r.has_worked === (filter === 'worked'));

  const months = useMemo(() => [-5, -4, -3, -2, -1, 0].map((offset) => {
    const r = monthRange(todayISO(), offset);
    return {
      from: r[0], to: r[1],
      label: new Date(`${r[0]}T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }),
      value: (data?.recruits || []).filter((x) => inRange(x.recruited_on, r)).length,
    };
  }), [data]);
  const maxMonth = Math.max(1, ...months.map((m) => m.value));
  const person = data?.recruiter;

  return (
    <AdminLayout title="Recruiter Details" subtitle="Staff this recruiter brought in">
      <FadeStyle />
      <div className="sales-fade space-y-4">
        <Link to={`/admin/recruitments${periodSearch}`} className={ghostCls}><ArrowLeft className="w-4 h-4" /> Recruitments</Link>
        {error && <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}
        {!person ? (!error && (
          <div className="flex h-64 items-center justify-center"><Loader2 className="w-6 h-6 animate-spin text-blue-600" /></div>
        )) : (
          <>
            <div className={`${cardCls} px-5 py-4`}>
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="text-xl font-semibold text-slate-900">{person.full_name}</h2>
                <StatusPill status={person.status} />
              </div>
              <p className="mt-0.5 text-[13px] text-slate-500">{[person.email, person.phone && formatMobileNumber(person.phone)].filter(Boolean).join(' · ')}</p>
            </div>

            <PeriodBar period={period} note="Counted on the day the staff member was added." />

            <div className={`${cardCls} px-6 py-4 flex flex-wrap items-end gap-x-12 gap-y-4`}>
              <Stat label="Recruits">
                <span className="text-[28px] leading-9 font-bold tabular-nums text-slate-900">{recruits.length + legacy}</span>
                <Delta current={recruits.length} previous={previous} label={compareLabel} />
              </Stat>
              <Stat label="Have worked"><b className="text-xl tabular-nums">{worked}</b><span className="text-[13px] text-slate-500">of {recruits.length}{legacy ? ' with records' : ''}</span></Stat>
              {legacy > 0 && <Stat label="Before October 2026"><b className="text-xl tabular-nums">{legacy}</b><span className="text-[13px] text-slate-500">no names or dates</span></Stat>}
            </div>

            <div className={`${cardCls} px-5 py-4`}>
              <div className={headCls}>Recruits per month · click a month to filter</div>
              <div className="mt-2.5 flex h-24 items-end gap-3">
                {months.map((m) => {
                  const inside = (!range[0] || m.to >= range[0]) && (!range[1] || m.from <= range[1]);
                  return (
                    <button key={m.from} type="button" onClick={() => setCustom(m.from, m.to)} aria-label={`Filter to ${m.label}: ${m.value} recruits`}
                      className={`flex h-full flex-1 flex-col items-center justify-end gap-1 ${focusCls}`}>
                      <span className="text-[11px] text-slate-500 tabular-nums">{m.value}</span>
                      <span className={`block w-full max-w-[56px] rounded-t ${inside ? 'bg-blue-600' : 'bg-slate-300'}`} style={{ height: `${Math.max(3, (m.value / maxMonth) * 52)}px` }} />
                      <span className="text-xs font-semibold text-slate-600">{m.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <Segmented value={filter} onChange={setFilter} options={[
              ['all', `All · ${recruits.length}`], ['worked', `Have worked · ${worked}`], ['not', `Not worked yet · ${recruits.length - worked}`],
            ]} />

            <div className={`${cardCls} overflow-hidden`}>
              <div className="overflow-x-auto">
                <div className="min-w-[800px]">
                  <div className={`${gridCls} ${headCls} min-h-[40px] border-b border-slate-200 bg-slate-50 py-2`}>
                    <div>Staff member</div><div>Code</div><div>Added</div><div>Source</div><div>Work</div>
                  </div>
                  {shown.slice(0, limit).map((r) => (
                    <div key={r.id} className={`${gridCls} min-h-[52px] border-b border-slate-100 py-2 text-sm text-slate-700 hover:bg-slate-50`}>
                      <div className="min-w-0">
                        <Link to={`/admin/staff/${r.staff_profile_id}/detail`} className={linkCls}>{r.staff_name}</Link>
                        <div className="truncate text-[13px] text-slate-500">{r.designation}</div>
                      </div>
                      <div className="font-mono text-[13px]">{r.staff_code || '—'}</div>
                      <div className="tabular-nums">{formatDay(r.recruited_on)}</div>
                      <div>{SOURCE[r.source] || '—'}</div>
                      <div><Pill tone={r.has_worked ? 'ok' : 'mute'}>{r.has_worked ? 'Has worked' : 'Not worked yet'}</Pill></div>
                    </div>
                  ))}
                  {!shown.length && <div className="p-10 text-center text-sm text-slate-500">No recruits here for this period.</div>}
                  {shown.length > limit && (
                    <div className="p-3.5 text-center"><button type="button" className={btnCls} onClick={() => setLimit(limit + PAGE)}>Show {Math.min(PAGE, shown.length - limit)} more</button></div>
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

export default RecruiterDetailPage;
