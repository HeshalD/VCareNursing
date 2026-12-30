// "Payment Details" block (company bank accounts + how to pay) shared by the client statement
// and the estimate. Change an account here and both documents follow.
const ACCOUNTS = [
  { bank: 'Sampath Bank', name: 'VCare', number: '100654589154', branch: 'Kurunegala Super Branch' },
  { bank: "People's Bank", name: 'VCare', number: '364100180003687', branch: 'Athurugiriya' },
];

const WHATSAPP_NUMBER = '+94 77 791 6527';

// Every rule is scoped to .pay-details so the host document's own table styles don't leak in.
const paymentDetailsCss = `
        .pay-details { font-size: 10.5px; line-height: 1.7; color: #444; break-inside: avoid; }
        .pay-details .pay-heading {
            font-weight: 700; font-size: 11px; color: #222;
            border-bottom: 1.5px solid #222; padding-bottom: 3px; margin-bottom: 6px;
        }
        .pay-details p { margin-bottom: 10px; }
        .pay-details .bank-grid { display: flex; gap: 14px; margin-bottom: 12px; }
        .pay-details .bank-card { flex: 1; border: 1px solid #cfcfcf; border-top: 3px solid #2f80b9; padding: 8px 10px; }
        .pay-details .bank-name { font-weight: 700; font-size: 11px; color: #222; margin-bottom: 4px; }
        .pay-details .bank-card table { width: 100%; border-collapse: collapse; margin: 0; }
        .pay-details .bank-card tr { background: none; border: 0; }
        .pay-details .bank-card td { padding: 2px 0; font-size: 10.5px; color: #444; vertical-align: top; text-align: left; }
        .pay-details .bank-card td:first-child { width: 42%; color: #666; }
        .pay-details .bank-card td:last-child { font-weight: 600; color: #222; }
        .pay-details .pay-instructions { padding-left: 16px; }
        .pay-details .pay-instructions li { margin-bottom: 4px; }`;

const paymentDetailsHtml = `
        <div class="pay-details">
            <div class="pay-heading">Payment Details</div>
            <p>Please make your payment to either of the following bank accounts:</p>
            <div class="bank-grid">${ACCOUNTS.map((a) => `
                <div class="bank-card">
                    <div class="bank-name">${a.bank}</div>
                    <table>
                        <tr><td>Account Name</td><td>${a.name}</td></tr>
                        <tr><td>Account Number</td><td>${a.number}</td></tr>
                        <tr><td>Branch</td><td>${a.branch}</td></tr>
                    </table>
                </div>`).join('')}
            </div>
            <ul class="pay-instructions">
                <li>When making the payment, please enter your registered name or mobile number as the payment reference.</li>
                <li>Once the payment is made, kindly send a photo of the payment slip to our official WhatsApp number, <strong style="color: #2f80b9;">${WHATSAPP_NUMBER}</strong>, so that we can confirm your payment promptly.</li>
            </ul>
        </div>`;

module.exports = { paymentDetailsCss, paymentDetailsHtml };
