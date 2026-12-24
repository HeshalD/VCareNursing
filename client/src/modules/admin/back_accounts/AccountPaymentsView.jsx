import { Fragment, useCallback, useEffect, useState } from 'react';
import { ChevronRight, CheckCircle2, Download, Wallet } from 'lucide-react';
import apiClient from '../../../api/api';
import { categoryBadge } from '../../../constants/transactionCategories';
import DateInput from '../../../components/common/DateInput';
import { monthOptions, monthToRange, csvEscape, formatMoney } from './bankAccountUtils';
import {
	StatusDot,
	inputCls,
	primaryBtnCls,
	ghostBtnCls,
	Field,
	StatTile,
} from './bankAccountHelpers';

// "Payments" view of one bank account: the payments themselves, one row each,
// the way the bank statement sees them. The Ledger view next to it shows the
// app's own accounting rows, where one client payment is split into wallet
// top-up / registration fee / booking payment lines. Backend:
// services/bankAccountPayments.js.

const PAYMENT_TYPE_LABELS = {
	CLIENT_PAYMENT: 'Client payment',
	BOOKING_PAYMENT: 'Booking payment',
	QUOTE_PAYMENT: 'Quotation payment',
	INVOICE_PAYMENT: 'Invoice payment',
};

const emptyFilters = { start_date: '', end_date: '', verified: '' };

const typeCell = (p) => {
	if (p.kind === 'TX') return categoryBadge(p.category, p.custom_label);
	return <span className="text-xs font-medium text-slate-700">{PAYMENT_TYPE_LABELS[p.detail_type] || 'Payment'}</span>;
};

const partyOf = (p) => {
	if (p.client_name) return { primary: p.client_name, secondary: p.client_code || 'Client' };
	if (p.party_name) return { primary: p.party_name, secondary: p.kind === 'TX' ? '' : 'Client' };
	return { primary: '—', secondary: '' };
};

const signed = (p) => `${p.direction === 'IN' ? '+ ' : '− '}${formatMoney(p.amount)}`;

const AccountPaymentsView = ({ account, auditMode, isSuperAdmin, refreshKey }) => {
	const [payments, setPayments] = useState([]);
	const [summary, setSummary] = useState(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState('');
	const [filters, setFilters] = useState(emptyFilters);
	const [monthFilter, setMonthFilter] = useState('');
	const [expanded, setExpanded] = useState(null);
	const [verifyingKey, setVerifyingKey] = useState(null);

	const load = useCallback(async (nextFilters) => {
		if (!account) return;
		try {
			setLoading(true);
			setError('');
			const apiFilters = {};
			if (nextFilters.start_date) apiFilters.start_date = nextFilters.start_date;
			if (nextFilters.end_date) apiFilters.end_date = nextFilters.end_date;
			if (nextFilters.verified) apiFilters.verified = nextFilters.verified;
			const res = await apiClient.getBankAccountPayments(account.account_id, apiFilters);
			setPayments(res.payments || []);
			setSummary(res.summary || null);
		} catch (err) {
			setError(err.message || 'Failed to load payments');
			setPayments([]);
			setSummary(null);
		} finally {
			setLoading(false);
		}
	}, [account]);

	// Reset when switching account; reload when the parent's Refresh is pressed.
	useEffect(() => {
		setFilters(emptyFilters);
		setMonthFilter('');
		setExpanded(null);
		load(emptyFilters);
	}, [account?.account_id]); // eslint-disable-line react-hooks/exhaustive-deps

	useEffect(() => {
		if (refreshKey) load(filters);
	}, [refreshKey]); // eslint-disable-line react-hooks/exhaustive-deps

	const handleMonthChange = (value) => {
		setMonthFilter(value);
		const next = value
			? { ...filters, ...monthToRange(value) }
			: { ...filters, start_date: '', end_date: '' };
		setFilters(next);
		load(next);
	};

	const handleVerify = async (p, verified) => {
		const key = `${p.kind}:${p.row_id}`;
		try {
			setVerifyingKey(key);
			setError('');
			const res = await apiClient.verifyBankAccountPayment(account.account_id, p.kind, p.row_id, verified);
			setPayments((prev) => prev.map((x) => (
				x.kind === p.kind && x.row_id === p.row_id
					? { ...x, bank_verified: verified, bank_verified_at: res.data?.bank_verified_at || null, bank_verified_by_name: null }
					: x
			)));
			setSummary((prev) => prev && ({
				...prev,
				verified_count: prev.verified_count + (verified ? 1 : -1),
				unverified_count: prev.unverified_count + (verified ? -1 : 1),
			}));
		} catch (err) {
			setError(err.message || 'Failed to update verification status');
		} finally {
			setVerifyingKey(null);
		}
	};

	const handleDownload = () => {
		if (payments.length === 0) return;
		const headers = ['Date', 'Type', 'Client / Party', 'Client Code', 'Method', 'Reference', 'Cheque No', 'Receipt / Ref Code', 'Status', 'Bank Verified', 'In', 'Out'];
		const rows = payments.map((p) => {
			const party = partyOf(p);
			return [
				new Date(p.occurred_at).toLocaleString(),
				p.kind === 'TX' ? (p.custom_label || String(p.category || '').replace(/_/g, ' ')) : (PAYMENT_TYPE_LABELS[p.detail_type] || 'Payment'),
				party.primary,
				p.client_code || '',
				p.payment_method || '',
				p.reference_number || '',
				p.cheque_number || '',
				p.code || '',
				p.status,
				p.bank_verified ? 'Yes' : 'No',
				p.direction === 'IN' ? parseFloat(p.amount).toFixed(2) : '',
				p.direction === 'OUT' ? parseFloat(p.amount).toFixed(2) : '',
			];
		});
		const csv = [headers, ...rows].map((r) => r.map(csvEscape).join(',')).join('\n');
		const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
		const url = URL.createObjectURL(blob);
		const link = document.createElement('a');
		const suffix = monthFilter || `${filters.start_date || 'all'}_to_${filters.end_date || 'all'}`;
		link.href = url;
		link.download = `${account.account_nickname.replace(/\s+/g, '_')}_payments_${suffix}.csv`;
		document.body.appendChild(link);
		link.click();
		document.body.removeChild(link);
		URL.revokeObjectURL(url);
	};

	const showVerifyCol = auditMode && isSuperAdmin;
	const colCount = 7 + (showVerifyCol ? 1 : 0) + (auditMode ? 0 : 1);
	const hasTransfers = summary && (parseFloat(summary.transfers_in) > 0 || parseFloat(summary.transfers_out) > 0);

	return (
		<div className="space-y-4">
			{error && (
				<div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>
			)}

			<div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
				<StatTile label="Payments" value={summary?.payment_count ?? '—'} />
				<StatTile label="Money in" value={formatMoney(summary?.total_in)} tone="emerald" />
				<StatTile label="Money out" value={formatMoney(summary?.total_out)} tone="amber" />
				<StatTile
					label="Transfers (net)"
					value={formatMoney((parseFloat(summary?.transfers_in || 0)) - (parseFloat(summary?.transfers_out || 0)))}
					tone="blue"
				/>
				<StatTile
					label="Bank Verified"
					value={summary ? `${summary.verified_count} / ${summary.payment_count}` : '—'}
					tone="emerald"
				/>
			</div>

			<form
				onSubmit={(e) => { e.preventDefault(); load(filters); }}
				className="flex flex-wrap items-end gap-3"
			>
				<Field label="Month">
					<select value={monthFilter} onChange={(e) => handleMonthChange(e.target.value)} className={inputCls}>
						<option value="">Custom range</option>
						{monthOptions().map((m) => (
							<option key={m.value} value={m.value}>{m.label}</option>
						))}
					</select>
				</Field>
				<Field label="From">
					<DateInput
						value={filters.start_date}
						onChange={(e) => { setMonthFilter(''); setFilters({ ...filters, start_date: e.target.value }); }}
						className={inputCls}
					/>
				</Field>
				<Field label="To">
					<DateInput
						value={filters.end_date}
						onChange={(e) => { setMonthFilter(''); setFilters({ ...filters, end_date: e.target.value }); }}
						className={inputCls}
					/>
				</Field>
				<Field label="Verification">
					<select
						value={filters.verified}
						onChange={(e) => setFilters({ ...filters, verified: e.target.value })}
						className={inputCls}
					>
						<option value="">All</option>
						<option value="true">Verified</option>
						<option value="false">Unverified</option>
					</select>
				</Field>
				<button type="submit" className={primaryBtnCls}>Apply</button>
				<button
					type="button"
					onClick={handleDownload}
					disabled={payments.length === 0}
					className={`${ghostBtnCls} disabled:opacity-50 disabled:cursor-not-allowed`}
					title="Download payments (CSV)"
				>
					<Download className="h-3.5 w-3.5" />
					Download
				</button>
			</form>

			{hasTransfers && (
				<p className="text-xs text-slate-400">
					Transfers between your own accounts are listed but kept out of Money in / Money out.
				</p>
			)}

			{loading ? (
				<div className="flex items-center justify-center h-32">
					<div className="text-sm text-slate-400">Loading payments…</div>
				</div>
			) : payments.length === 0 ? (
				<div className="flex flex-col items-center justify-center gap-2 py-12 text-slate-400">
					<Wallet className="w-6 h-6" />
					<p className="text-sm">No payments found for this account.</p>
				</div>
			) : (
				<div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
					<div className="overflow-x-auto">
						<table className="w-full text-sm">
							<thead>
								<tr className="border-b border-slate-200 bg-slate-50">
									{showVerifyCol && (
										<th className="px-4 py-2.5 text-xs font-semibold text-slate-500 uppercase tracking-wide">Verify</th>
									)}
									<th className="w-6" />
									<th className="text-left px-4 py-2.5 text-xs font-semibold text-slate-500 uppercase tracking-wide">Date</th>
									<th className="text-left px-4 py-2.5 text-xs font-semibold text-slate-500 uppercase tracking-wide">Client / Party</th>
									<th className="text-left px-4 py-2.5 text-xs font-semibold text-slate-500 uppercase tracking-wide">Type</th>
									<th className="text-left px-4 py-2.5 text-xs font-semibold text-slate-500 uppercase tracking-wide">Method</th>
									<th className="text-left px-4 py-2.5 text-xs font-semibold text-slate-500 uppercase tracking-wide">Reference</th>
									{!auditMode && (
										<th className="text-left px-4 py-2.5 text-xs font-semibold text-slate-500 uppercase tracking-wide">Bank Verified</th>
									)}
									<th className="text-right px-4 py-2.5 text-xs font-semibold text-slate-500 uppercase tracking-wide">Amount</th>
								</tr>
							</thead>
							<tbody className="divide-y divide-slate-100">
								{payments.map((p) => {
									const key = `${p.kind}:${p.row_id}`;
									const party = partyOf(p);
									const isOpen = expanded === key;
									const lines = Array.isArray(p.line_items) ? p.line_items : [];
									const hasDetail = lines.length > 0 || !!p.notes || !!p.code || !!p.cheque_number;
									return (
										<Fragment key={key}>
											<tr
												onClick={() => hasDetail && setExpanded(isOpen ? null : key)}
												className={`transition-colors ${hasDetail ? 'cursor-pointer' : ''} hover:bg-slate-50 ${p.bank_verified ? 'bg-emerald-50/30' : ''}`}
											>
												{showVerifyCol && (
													<td className="px-4 py-2.5" onClick={(e) => e.stopPropagation()}>
														<input
															type="checkbox"
															checked={!!p.bank_verified}
															disabled={verifyingKey === key}
															onChange={(e) => handleVerify(p, e.target.checked)}
															className="h-4 w-4 rounded border-slate-300 text-violet-600 focus:ring-violet-400 cursor-pointer disabled:opacity-50"
														/>
													</td>
												)}
												<td className="pl-3 text-slate-300">
													{hasDetail && <ChevronRight className={`h-3.5 w-3.5 transition-transform ${isOpen ? 'rotate-90' : ''}`} />}
												</td>
												<td className="px-4 py-2.5 text-slate-600 whitespace-nowrap">{new Date(p.occurred_at).toLocaleString()}</td>
												<td className="px-4 py-2.5 text-slate-600">
													<p className="font-medium text-slate-700">{party.primary}</p>
													{party.secondary && <p className="text-xs text-slate-400">{party.secondary}</p>}
												</td>
												<td className="px-4 py-2.5 whitespace-nowrap">
													{typeCell(p)}
													{p.status !== 'COMPLETED' && <div className="mt-0.5"><StatusDot status={p.status} /></div>}
												</td>
												<td className="px-4 py-2.5 text-slate-600">{p.payment_method || '—'}</td>
												<td className="px-4 py-2.5 text-slate-500 font-mono text-xs">{p.reference_number || p.cheque_number || '—'}</td>
												{!auditMode && (
													<td className="px-4 py-2.5 whitespace-nowrap">
														{p.bank_verified ? (
															<span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
																<CheckCircle2 className="w-3.5 h-3.5" />
																Verified
															</span>
														) : (
															<span className="text-xs text-slate-400">—</span>
														)}
													</td>
												)}
												<td className={`px-4 py-2.5 text-right font-medium whitespace-nowrap ${p.direction === 'IN' ? 'text-emerald-700' : 'text-rose-600'}`}>
													{signed(p)}
												</td>
											</tr>
											{isOpen && (
												<tr className="bg-slate-50/70">
													<td colSpan={colCount} className="px-10 py-3">
														<div className="space-y-1 text-xs text-slate-600">
															{p.code && <p><span className="text-slate-400">Receipt / ref:</span> <span className="font-mono">{p.code}</span></p>}
															{p.cheque_number && <p><span className="text-slate-400">Cheque no:</span> {p.cheque_number}</p>}
															{lines.length > 0 && (
																<div className="pt-1">
																	<p className="text-slate-400 mb-1">Applied to</p>
																	<ul className="space-y-0.5">
																		{lines.map((li, i) => (
																			<li key={i} className="flex justify-between gap-6 max-w-md">
																				<span>{[li.label, li.description].filter(Boolean).join(' — ')}</span>
																				<span className="font-medium text-slate-700">{formatMoney(li.amount)}</span>
																			</li>
																		))}
																	</ul>
																</div>
															)}
															{p.notes && <p className="pt-1"><span className="text-slate-400">Notes:</span> {p.notes}</p>}
														</div>
													</td>
												</tr>
											)}
										</Fragment>
									);
								})}
							</tbody>
						</table>
					</div>
				</div>
			)}
		</div>
	);
};

export default AccountPaymentsView;
