const { Redis } = require('@upstash/redis');
const { Resend } = require('resend');
const ExcelJS = require('exceljs');

const redis = new Redis({
  url: (process.env.UPSTASH_REDIS_REST_KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL),
  token: (process.env.UPSTASH_REDIS_REST_KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN),
});
const resend = new Resend(process.env.RESEND_API_KEY);

const TZ = 'Asia/Kolkata';
function expensesKey(uid) { return 'tappy:expenses:' + uid; }
function settingsKey(uid) { return 'tappy:settings:' + uid; }

function getUid(req) {
  var uid = req.headers['x-tappy-uid'];
  if (!uid || typeof uid !== 'string' || uid.length < 8 || uid.length > 100) return null;
  if (!/^[a-zA-Z0-9-_]+$/.test(uid)) return null;
  return uid;
}

function parseEmails(str) {
  return (str || '')
    .split(',')
    .map(function (s) { return s.trim(); })
    .filter(Boolean);
}

function istParts(date) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const parts = fmt.formatToParts(date).reduce((a, p) => { a[p.type] = p.value; return a; }, {});
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day) };
}

function filterByRange(list, range, now) {
  if (range === 'all') return list;
  var ist = istParts(now);
  if (range === 'week') {
    var day = now.getDay(); // 0=Sun
    var start = new Date(now); start.setDate(now.getDate() - day); start.setHours(0, 0, 0, 0);
    return list.filter(function (e) { return e.ts >= start.getTime(); });
  }
  if (range === 'month') {
    return list.filter(function (e) {
      var p = istParts(new Date(e.ts));
      return p.month === ist.month && p.year === ist.year;
    });
  }
  if (range === 'year') {
    return list.filter(function (e) {
      var p = istParts(new Date(e.ts));
      return p.year === ist.year;
    });
  }
  return list;
}

function rangeLabel(range, now) {
  if (range === 'week') return 'This Week';
  if (range === 'month') return new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: TZ }).format(now);
  if (range === 'year') return new Intl.DateTimeFormat('en-IN', { year: 'numeric', timeZone: TZ }).format(now);
  return 'All Time';
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Tappy-Uid');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  var uid = getUid(req);
  if (!uid) return res.status(400).json({ error: 'Missing or invalid device id' });

  try {
    var body = req.body && typeof req.body === 'object' ? req.body : JSON.parse(req.body || '{}');
    var range = ['week', 'month', 'year', 'all'].indexOf(body.range) !== -1 ? body.range : 'month';

    var settingsRaw = await redis.get(settingsKey(uid));
    var userSettings = settingsRaw ? (typeof settingsRaw === 'string' ? JSON.parse(settingsRaw) : settingsRaw) : {};
    var recipients = parseEmails(userSettings.reportEmail);
    if (!recipients.length) {
      return res.status(400).json({ error: 'No report email set. Add one in Settings first.' });
    }

    var all = await redis.hgetall(expensesKey(uid));
    var list = all ? Object.values(all).map(function (v) { return typeof v === 'string' ? JSON.parse(v) : v; }) : [];

    var now = new Date();
    var filtered = filterByRange(list, range, now);
    filtered.sort(function (a, b) { return a.ts - b.ts; });

    var total = filtered.reduce(function (s, e) { return s + (e.credit ? -e.amount : e.amount); }, 0);
    var byCat = {};
    filtered.forEach(function (e) {
      if (e.credit) return;
      byCat[e.category] = (byCat[e.category] || 0) + e.amount;
    });
    var catRows = Object.keys(byCat)
      .map(function (c) { return { cat: c, amt: byCat[c] }; })
      .sort(function (a, b) { return b.amt - a.amt; });

    var label = rangeLabel(range, now);

    // ---- build the workbook ----
    var wb = new ExcelJS.Workbook();
    wb.creator = 'Tappy';
    wb.created = now;

    var summary = wb.addWorksheet('Summary');
    summary.columns = [{ width: 22 }, { width: 18 }, { width: 12 }];
    summary.addRow(['Tappy Expense Report', label]).font = { bold: true, size: 14 };
    summary.addRow([]);
    summary.addRow(['Net total', total]);
    summary.getCell('B3').numFmt = '₹#,##0.00';
    summary.addRow([]);
    var headerRow = summary.addRow(['Category', 'Amount', '% of total']);
    headerRow.font = { bold: true };
    catRows.forEach(function (r) {
      var pct = total > 0 ? r.amt / total : 0;
      var row = summary.addRow([r.cat, r.amt, pct]);
      row.getCell(2).numFmt = '₹#,##0.00';
      row.getCell(3).numFmt = '0.0%';
    });

    var tx = wb.addWorksheet('Transactions');
    tx.columns = [
      { header: 'Date', key: 'date', width: 14 },
      { header: 'Category', key: 'category', width: 16 },
      { header: 'Amount', key: 'amount', width: 14 },
      { header: 'Type', key: 'type', width: 12 },
      { header: 'Note', key: 'note', width: 30 },
    ];
    tx.getRow(1).font = { bold: true };
    filtered.forEach(function (e) {
      tx.addRow({
        date: e.dateLabel || new Date(e.ts).toLocaleDateString('en-IN'),
        category: e.category,
        amount: e.amount,
        type: e.credit ? 'Credit' : 'Expense',
        note: e.note || '',
      });
    });
    tx.getColumn('amount').numFmt = '₹#,##0.00';

    var buffer = await wb.xlsx.writeBuffer();
    var base64 = Buffer.from(buffer).toString('base64');
    var filename = 'Tappy-' + range + '-report-' + now.toISOString().slice(0, 10) + '.xlsx';

    var sendResult = await resend.emails.send({
      from: 'Tappy <onboarding@resend.dev>',
      to: recipients,
      subject: 'Tappy: ' + label + ' expense report (Excel)',
      html: '<p>Attached is your ' + label.toLowerCase() + ' expense report from Tappy.</p>' +
        '<p style="font-size:20px;font-weight:700;">Net total: ₹' + total.toLocaleString('en-IN', { maximumFractionDigits: 2 }) + '</p>',
      attachments: [
        { filename: filename, content: base64 },
      ],
    });

    if (sendResult && sendResult.error) {
      return res.status(502).json({
        error: 'Resend rejected the email: ' + sendResult.error.message +
          '. With the free onboarding@resend.dev sender, recipients must exactly match the email you signed up to Resend with, unless you verify your own domain there.',
      });
    }

    return res.status(200).json({ sent: true, recipients: recipients, count: filtered.length, total: total, resendId: sendResult && sendResult.data && sendResult.data.id });
  } catch (err) {
    return res.status(500).json({ error: String(err && err.message || err) });
  }
};
