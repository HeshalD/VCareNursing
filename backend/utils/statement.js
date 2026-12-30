const puppeteer = require('puppeteer');
const handlebars = require('handlebars');
const fs = require('fs');
const path = require('path');
const paymentDetails = require('../templates/paymentDetails');

// ONE Chrome is kept running and every statement PDF gets its own tab.
// Launching + closing Chrome per PDF was slow, and browser.close() can hang (seen on Windows: the
// request then timed out at 60s and Chrome processes piled up). Closing a tab is fast and reliable.
// If Chrome crashes or disconnects, the next PDF launches a new one.
const LAUNCH_ARGS = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-accelerated-2d-canvas',
    '--no-first-run',
    '--no-zygote',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-default-apps',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=TranslateUI',
    '--disable-ipc-flooding-protection',
    '--memory-pressure-off',
    '--max_old_space_size=4096'
];

let browserPromise = null;
let sharedProc = null; // the shared Chrome's process, kept so it can be killed synchronously on exit

const getBrowser = async () => {
    if (browserPromise) {
        const existing = await browserPromise.catch(() => null);
        if (existing && existing.connected) return existing;
        browserPromise = null;
    }
    console.log("🚀 Launching Puppeteer (shared browser)...");
    browserPromise = puppeteer.launch({ headless: 'new', args: LAUNCH_ARGS }).then((browser) => {
        sharedProc = browser.process();
        browser.on('disconnected', () => { browserPromise = null; });
        return browser;
    });
    browserPromise.catch(() => { browserPromise = null; });
    return browserPromise;
};

// Stop the shared Chrome when the server stops, so it is not left running. Must be synchronous:
// nothing async runs inside an 'exit' handler.
const killSharedBrowser = () => {
    const proc = sharedProc;
    if (!proc || proc.exitCode !== null) return;
    try {
        if (process.platform === 'win32') {
            require('child_process').execFileSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
        } else {
            proc.kill('SIGKILL');
        }
    } catch (e) { /* already gone */ }
};

// The logo is a remote image. Fetched once and embedded, so every PDF has it (a remote fetch per PDF
// was slow and sometimes not finished in time, leaving the logo off the statement).
const LOGO_URL = 'https://tuvh2lxa24zjyv7p.public.blob.vercel-storage.com/VCareLogo.png';
let logoDataUri = null;
const embedLogo = async (html) => {
    if (!html.includes(LOGO_URL)) return html;
    if (!logoDataUri) {
        try {
            const res = await fetch(LOGO_URL, { signal: AbortSignal.timeout(5000) });
            if (res.ok) {
                const type = res.headers.get('content-type') || 'image/png';
                logoDataUri = `data:${type};base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
            }
        } catch (e) {
            console.warn('Statement logo fetch failed, using the remote URL:', e.message);
        }
    }
    return logoDataUri ? html.split(LOGO_URL).join(logoDataUri) : html;
};
process.once('exit', killSharedBrowser);
['SIGINT', 'SIGTERM'].forEach((sig) => process.once(sig, () => { killSharedBrowser(); process.exit(0); }));

const templatePath = path.join(__dirname, '../templates/statementTemplate.html');

exports.generateStatementPDF = async (data) => {
    console.log("🔧 Starting statement PDF generation...");
    let page = null;

    try {
        // 1. Template (read each time so template edits show without a restart)
        const template = handlebars.compile(fs.readFileSync(templatePath, 'utf8'));
        const finalHtml = await embedLogo(template({ ...data, ...paymentDetails }));

        // 2. A new tab in the shared browser
        const browser = await getBrowser();
        page = await browser.newPage();
        await page.setViewport({ width: 1200, height: 800, deviceScaleFactor: 1 });
        await page.setDefaultNavigationTimeout(10000);

        // 3. Content, then wait for images and the web font — at most 5s, and never fail on them
        // (a missing font falls back to a system font; better than no statement).
        console.log("📝 Setting page content...");
        await page.setContent(finalHtml, { waitUntil: 'domcontentloaded', timeout: 10000 });
        await Promise.race([
            page.evaluate(() => Promise.all([
                document.fonts ? document.fonts.ready : null,
                ...Array.from(document.images)
                    .filter((img) => !img.complete)
                    .map((img) => new Promise((resolve) => { img.onload = img.onerror = resolve; })),
            ])).catch(() => {}),
            new Promise((resolve) => setTimeout(resolve, 5000)),
        ]);

        // 4. PDF. Page size and margins come from the template's @page rule. The footer is just the
        // thin grey rule Zoho draws at the bottom of every page.
        console.log("📦 Generating PDF...");
        const pdfBuffer = await page.pdf({
            format: 'A4',
            printBackground: true,
            preferCSSPageSize: true,
            displayHeaderFooter: true,
            headerTemplate: '<div></div>',
            // Puppeteer fills .pageNumber / .totalPages; the font must be set inline (footer default is ~0px).
            footerTemplate: '<div style="width:100%; padding:0 14mm; font-family:Arial, sans-serif; font-size:8px; color:#777;">'
                + '<div style="border-top:1px solid #b5b5b5; width:100%;"></div>'
                + '<div style="text-align:right; padding-top:3px;">Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>'
                + '</div>',
            timeout: 20000
        });

        console.log("✅ PDF generation completed successfully");
        return pdfBuffer;

    } catch (error) {
        console.error("❌ Puppeteer PDF generation failed:", error);
        throw new Error(`PDF generation failed: ${error.message}`);
    } finally {
        // Close the tab, never the shared browser. Not awaited: the PDF is ready.
        if (page) page.close().catch(() => {});
    }
};
