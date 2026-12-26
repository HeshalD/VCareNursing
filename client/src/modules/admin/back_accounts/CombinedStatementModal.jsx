import { useState } from 'react';
import { Download, Landmark, Loader2, X } from 'lucide-react';
import apiClient from '../../../api/api';
import { relatedTo } from '../../../constants/transactionCategories';
import DateInput from '../../../components/common/DateInput';
import { monthOptions, monthToRange, csvEscape, PAYMENT_TYPE_LABELS, partyOf } from './bankAccountUtils';
import { inputCls, primaryBtnCls, ghostBtnCls, Field } from './bankAccountHelpers';

// One CSV covering every active account (Petty Cash included), newest first, with
// the same filters as the per-account downloads. Money is split into In / Out by
// credit/debit, the same rule the account balances use, so both legs of a transfer
// between two accounts are listed and cancel out in the totals.

const VIEWS = {
	ledger: {
		label: 'Ledger',
		hint: "The app's accounting rows. One client payment can appear as several lines.",
		headers: ['Date', 'Account', 'Bank', 'Party', 'Category', 'Method', 'Reference', 'Status', 'Bank Verified', 'Verified By', 'Currency', 'In', 'Out'],
		fetchRows: async (account, filters) => {
			const res = await apiClient.getBankAccountTransactions(account.account_id, filters);
			return (res.transactions || []).map((tx) => {
				const related = relatedTo(tx);
				return {
					at: tx.created_at,
					status: tx.status,
					direction: tx.transaction_type === 'DEBIT' ? 'OUT' : 'IN',
					amount: tx.amount,
					cells: [
						[related.primary, related.secondary].filter(Boolean).join(' - '),
						tx.category,
						tx.payment_method || '',
						tx.reference_number || '',
						tx.status,
						tx.bank_verified ? 'Yes' : 'No',
						tx.bank_verified_by_name || '',
					],
				};
			});
		},
	},
	payments: {
		label: 'Payments',
		hint: 'The actual payments, one line each, the way the bank sees them.',
		headers: ['Date', 'Account', 'Bank', 'Type', 'Client / Party', 'Client Code', 'Method', 'Reference', 'Cheque No', 'Receipt / Ref Code', 'Status', 'Bank Verified', 'Currency', 'In', 'Out'],
		fetchRows: async (account, filters) => {
			const res = await apiClient.getBankAccountPayments(account.account_id, filters);
			return (res.payments || []).map((p) => ({
				at: p.occurred_at,
				status: p.status,
				direction: p.direction,
				amount: p.amount,
				cells: [
					p.kind === 'TX' ? (p.custom_label || String(p.category || '').replace(/_/g, ' ')) : (PAYMENT_TYPE_LABELS[p.detail_type] || 'Payment'),
					partyOf(p).primary,
					p.client_code || '',
					p.payment_method || '',
					p.reference_number || '',
					p.cheque_number || '',
					p.code || '',
					p.status,
					p.bank_verified ? 'Yes' : 'No',
				],
			}));
		},
	},
};

const accountLabel = (a) => (a.account_number ? `${a.account_nickname} (${a.account_number})` : a.account_nickname);

const buildCsv = (headers, rows) => {
	const body = rows.map((r) => [
		new Date(r.at).toLocaleString(),
		accountLabel(r.account),
		r.account.bank_name || '',
		...r.cells,
		r.account.currency || '',
		r.direction === 'IN' ? parseFloat(r.amount || 0).toFixed(2) : '',
		r.direction === 'OUT' ? parseFloat(r.amount || 0).toFixed(2) : '',
	]);

	// Completed rows only, and one line per currency so different currencies are never added up.
	const totals = new Map();
	rows.filter((r) => r.status === 'COMPLETED').forEach((r) => {
		const currency = r.account.currency || '';
		const t = totals.get(currency) || { IN: 0, OUT: 0 };
		t[r.direction] += parseFloat(r.amount || 0);
		totals.set(currency, t);
	});
	const totalRows = [...totals].map(([currency, t]) => {
		const row = Array(headers.length).fill('');
		row[0] = 'Total (completed)';
		row.splice(-3, 3, currency, t.IN.toFixed(2), t.OUT.toFixed(2));
		return row;
	});

	return [headers, ...body, ...totalRows].map((row) => row.map(csvEscape).join(',')).join('\n');
};

const CombinedStatementModal = ({ accounts, initialView = 'ledger', onClose }) => {
	const [view, setView] = useState(initialView);
	const [monthFilter, setMonthFilter] = useState('');
	const [filters, setFilters] = useState({ start_date: '', end_date: '', verified: '' });
	const [downloading, setDownloading] = useState(false);
	const [error, setError] = useState('');

	const handleMonthChange = (value) => {
		setMonthFilter(value);
		setFilters({ ...filters, ...(value ? monthToRange(value) : { start_date: '', end_date: '' }) });
	};

	const handleDownload = async (e) => {
		e.preventDefault();
		if (filters.start_date && filters.end_date && filters.start_date > filters.end_date) {
			setError('The From date must be on or before the To date.');
			return;
		}
		try {
			setDownloading(true);
			setError('');
			const { headers, fetchRows } = VIEWS[view];
			const apiFilters = Object.fromEntries(Object.entries(filters).filter(([, v]) => v));
			// If any account fails the whole download fails: never hand over a partial statement.
			const perAccount = await Promise.all(accounts.map(async (account) => (
				(await fetchRows(account, apiFilters)).map((r) => ({ ...r, account }))
			)));
			const rows = perAccount.flat().sort((a, b) => new Date(b.at) - new Date(a.at));
			if (rows.length === 0) {
				setError('Nothing found for these filters.');
				return;
			}

			// Leading BOM so Excel reads names in Sinhala/Tamil and symbols correctly.
			const blob = new Blob(['\uFEFF', buildCsv(headers, rows)], { type: 'text/csv;charset=utf-8;' });
			const url = URL.createObjectURL(blob);
			const link = document.createElement('a');
			const suffix = monthFilter || `${filters.start_date || 'all'}_to_${filters.end_date || 'all'}`;
			link.href = url;
			link.download = `All_accounts_${view}_${suffix}.csv`;
			document.body.appendChild(link);
			link.click();
			document.body.removeChild(link);
			URL.revokeObjectURL(url);
			onClose();
		} catch (err) {
			setError(err.message || 'Failed to download the combined statement');
		} finally {
			setDownloading(false);
		}
	};

	return (
		<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
			<div className="w-full max-w-lg rounded-xl bg-white border border-slate-200 shadow-2xl max-h-[90vh] overflow-y-auto">
				<div className="flex items-start justify-between border-b border-slate-100 px-5 py-4">
					<div className="min-w-0">
						<h3 className="text-sm font-semibold text-slate-900 flex items-center gap-1.5">
							<Landmark className="h-4 w-4 text-blue-600" />
							Combined Statement
						</h3>
						<p className="text-xs text-slate-400 mt-0.5">
							All {accounts.length} active accounts in one file: {accounts.map((a) => a.account_nickname).join(', ')}.
						</p>
					</div>
					<button type="button" onClick={onClose} title="Close" className="shrink-0 rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600">
						<X className="h-4 w-4" />
					</button>
				</div>

				<form onSubmit={handleDownload} className="px-5 py-4 space-y-4">
					{error && (
						<div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-xs text-red-700">{error}</div>
					)}

					<div>
						<div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5" role="group" aria-label="Statement type">
							{Object.entries(VIEWS).map(([value, v]) => (
								<button
									key={value}
									type="button"
									aria-pressed={view === value}
									onClick={() => setView(value)}
									className={`rounded-md px-3 py-1 text-sm font-medium transition-colors ${view === value
										? 'bg-white text-slate-900 shadow-sm'
										: 'text-slate-500 hover:text-slate-700'}`}
								>
									{v.label}
								</button>
							))}
						</div>
						<p className="mt-1.5 text-xs text-slate-400">{VIEWS[view].hint}</p>
					</div>

					<div className="grid grid-cols-2 gap-3">
						<Field label="Month">
							<select value={monthFilter} onChange={(e) => handleMonthChange(e.target.value)} className={inputCls}>
								<option value="">Custom range</option>
								{monthOptions().map((m) => (
									<option key={m.value} value={m.value}>{m.label}</option>
								))}
							</select>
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
					</div>
					<p className="text-xs text-slate-400">Leave the dates empty to include everything.</p>

					<div className="flex justify-end gap-2 border-t border-slate-100 pt-4">
						<button type="button" onClick={onClose} className={ghostBtnCls}>Cancel</button>
						<button type="submit" disabled={downloading} className={primaryBtnCls}>
							{downloading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
							{downloading ? 'Preparing…' : 'Download'}
						</button>
					</div>
				</form>
			</div>
		</div>
	);
};

export default CombinedStatementModal;
