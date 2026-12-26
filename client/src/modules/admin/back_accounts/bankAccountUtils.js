// Plain helpers shared by the Banks page and its Payments view.

export const monthOptions = () => {
	const options = [];
	const now = new Date();
	for (let i = 0; i < 12; i++) {
		const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
		const value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
		const label = d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
		options.push({ value, label });
	}
	return options;
};

export const monthToRange = (monthValue) => {
	const [year, month] = monthValue.split('-').map(Number);
	const start = new Date(year, month - 1, 1);
	const end = new Date(year, month, 0);
	const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
	return { start_date: fmt(start), end_date: fmt(end) };
};

export const csvEscape = (value) => {
	const str = String(value ?? '');
	return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
};

export const formatMoney = (value) => {
	const amount = parseFloat(value || 0);
	return `LKR ${amount.toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

export const PAYMENT_TYPE_LABELS = {
	CLIENT_PAYMENT: 'Client payment',
	BOOKING_PAYMENT: 'Booking payment',
	QUOTE_PAYMENT: 'Quotation payment',
	INVOICE_PAYMENT: 'Invoice payment',
};

export const partyOf = (p) => {
	if (p.client_name) return { primary: p.client_name, secondary: p.client_code || 'Client' };
	if (p.party_name) return { primary: p.party_name, secondary: p.kind === 'TX' ? '' : 'Client' };
	return { primary: '—', secondary: '' };
};
