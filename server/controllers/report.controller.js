'use strict';

const { Op } = require('sequelize');
const { Transaction, TransactionDetail, Equipment, Category, Item, Borrower, User } = require('../models');
const { INCLUDE, serialize, txnCode } = require('./borrow.controller');
const { formatDate: fmtDate, formatDateTime: fmtDateTime, nowInPht, startOfPhtDate, phtDayOfMonth, parsePhtDateTime } = require('../helpers/dateHelper');
const { POST_APPROVAL } = require('../constants/transactionStatus');
const borrowingReportTemplate = require('../reports/templates/borrowingReportTemplate');
const overdueReportTemplate = require('../reports/templates/overdueReportTemplate');
const utilizationReportTemplate = require('../reports/templates/utilizationReportTemplate');
const transactionHistoryTemplate = require('../reports/templates/transactionHistoryTemplate');
const equipmentConditionTemplate = require('../reports/templates/equipmentConditionTemplate');
const { sendPdf, sendExcel } = require('../reports/templates/reportRenderer');

// Renders `reportData` ({ title, heads, data, stats }) as PDF/Excel using the
// given per-report template when req.query.format asks for one, otherwise
// falls through to the caller's own res.json(...) call so the existing JSON
// API (used by the admin dashboard table views and already covered by
// route-level auth tests) is completely unaffected.
function renderFormat(req, res, template, reportData) {
  const format = req.query.format;
  if (format === 'pdf') {
    template.pdf(res, reportData);
    return true;
  }
  if (format === 'excel') {
    template.excel(res, reportData).catch((err) => {
      if (!res.headersSent) {
        res.status(500).json({ success: false, message: err.message });
      } else {
        // Headers (and possibly some body bytes) are already on the wire —
        // res.json() would throw ERR_HTTP_HEADERS_SENT here. End the
        // connection instead of leaving the client hanging indefinitely.
        console.error('report.controller: excel export failed after headers sent:', err);
        res.end();
      }
    });
    return true;
  }
  return false;
}

// Report periods are bounded at 00:00 Philippine Time (helpers/dateHelper.js),
// independent of the server process timezone.
// Every report is filtered to a quarter+year window over requestDatetime,
// same convention as the existing transactionLog calendar report below.
//
// Medium #6 from the 2026-09-08 system audit: this used to build the range
// with `new Date(year, startMonth, 1)`, which is always evaluated in the
// server *process's* local timezone. If the server runs in UTC (typical on
// Vercel/Railway — see the approved deployment stack), midnight PHT on the
// first day of a quarter is actually 16:00 UTC the *previous* day, so any
// transaction made in the first 8 hours of a new quarter (PHT) was still
// being counted in the old quarter's report, and the last 8 hours of the
// outgoing quarter were being cut off early. requestDatetime itself is
// stored as a normal UTC instant either way (Sequelize/Postgres always
// store DATE/TIMESTAMP in UTC) — only the *boundary* needs to be pinned to
// PHT rather than whatever timezone the process happens to be running in.
function quarterRange(req) {
  const phtNow = nowInPht();
  const year = parseInt(req.query.year, 10) || phtNow.getUTCFullYear();
  const quarter = parseInt(req.query.quarter, 10) || Math.floor(phtNow.getUTCMonth() / 3) + 1;
  const startMonth = (quarter - 1) * 3;
  const start = startOfPhtDate(year, startMonth, 1);
  const end = startOfPhtDate(year, startMonth + 3, 1);
  return { year, quarter, start, end };
}

// "Report Period: January – March 2024" / "Quarter: Q1 2024 (January –
// March)" — the two lines under the letterhead on the official report
// format (2026-09-13 redesign). Derived from the same {year, quarter}
// quarterRange() already computes for the 4 quarter-bound reports below, so
// this never drifts out of sync with the actual query range those reports
// are filtered to.
const QUARTER_MONTHS = [
  ['January', 'February', 'March'],
  ['April', 'May', 'June'],
  ['July', 'August', 'September'],
  ['October', 'November', 'December']
];
function periodLabel(year, quarter) {
  const months = QUARTER_MONTHS[quarter - 1] || QUARTER_MONTHS[0];
  const range = `${months[0]} – ${months[2]} ${year}`;
  return { range, quarterLabel: `Q${quarter} ${year} (${months[0]} – ${months[2]})` };
}

const TXN_INCLUDE_FOR_REPORTS = [
  { model: Borrower, as: 'borrower' },
  {
    model: TransactionDetail,
    as: 'details',
    include: [
      { model: Equipment, as: 'equipment' },
      { model: Item, as: 'item', include: [{ model: Equipment, as: 'equipment', include: [{ model: Category, as: 'category' }] }] }
    ]
  }
];

// A self-service request names its equipment on the detail row; a unit is
// only assigned on approval. Requests cancelled or rejected before that have
// no unit, so the name must come from the detail's own equipment first.
function detailEquipmentName(d) {
  const eq = (d.item && d.item.equipment) || d.equipment;
  return eq ? eq.equipmentName : 'Unknown';
}

// Statuses a transaction only ever reaches once it has actually been
// approved (transactionStatus is set to 'Approved' by borrow.controller.js's
// exports.review('accept') — the single approval step, equally performed by
// the Director, Property Custodian, or Administrative Aide VI — or by the
// legacy exports.approve() fallback) or moved on from there. Medium #7 from
// the 2026-09-08 system audit: the Borrowing Report's "Approved Requests"
// stat used to be `transactionStatus !== 'Pending'`, which also counted
// Acknowledged/For Review/For Approval (not actually approved yet) and,
// worse, Rejected and Cancelled (explicitly *not* approved) — inflating the
// real approved count with everything that was ever submitted.
const POST_APPROVAL_STATUSES = new Set(POST_APPROVAL);

exports.borrowing = async (req, res) => {
  const { start, end, year, quarter } = quarterRange(req);
  const txns = await Transaction.findAll({
    where: { requestDatetime: { [Op.gte]: start, [Op.lt]: end } },
    include: TXN_INCLUDE_FOR_REPORTS,
    order: [['requestDatetime', 'ASC']]
  });

  const data = [];
  txns.forEach((t) => {
    const byEquipment = new Map();
    (t.details || []).forEach((d) => {
      const name = detailEquipmentName(d);
      byEquipment.set(name, (byEquipment.get(name) || 0) + 1);
    });
    const borrowerName = t.borrower ? `${t.borrower.firstName} ${t.borrower.lastName}` : 'Unknown Borrower';
    byEquipment.forEach((qty, name) => {
      data.push([txnCode(t), borrowerName, name, String(qty), fmtDate(t.requestDatetime), fmtDate(t.expectedReturnDatetime), t.transactionStatus]);
    });
  });

  const approved = txns.filter((t) => POST_APPROVAL_STATUSES.has(t.transactionStatus)).length;
  const completed = txns.filter((t) => ['Returned', 'Completed'].includes(t.transactionStatus)).length;

  const reportData = {
    title: 'BORROWING REPORT',
    period: periodLabel(year, quarter),
    heads: ['Transaction No.', 'Borrower', 'Equipment', 'Qty', 'Borrow Date', 'Expected Return', 'Status'],
    data,
    stats: [
      ['Total Borrowing Requests', String(txns.length)],
      ['Approved Requests', String(approved)],
      ['Completed Transactions', String(completed)]
    ]
  };

  if (renderFormat(req, res, borrowingReportTemplate, reportData)) return;
  res.json({ success: true, data: reportData });
};

// Overdue Equipment Report (panel request, Dec 2026): one row per borrower and
// equipment, grouped by college/unit, with when the equipment was borrowed,
// when it was due, when it actually came back (if it has), how many days
// late it is, and where the transaction stands now.
//
// Which transactions are listed: still out and past the expected return time
// (status Overdue, or Released and already past due), OR already returned
// but later than the expected return time (so the "actual return" column has
// something to show). The window is the selected quarter/year, matched on
// the expected return time, unless a from/to date range is given (inclusive,
// Philippine dates, YYYY-MM-DD), which replaces the quarter window. An
// optional `college` query narrows the report to one college/unit.
const OVERDUE_COLLEGE_ALL = ['', 'all', 'All Colleges'];
exports.overdue = async (req, res) => {
  const { year, quarter, start: qStart, end: qEnd } = quarterRange(req);
  const now = new Date();

  // Optional date range. Both ends are PHT calendar days; `to` is inclusive.
  const fromD = parsePhtDateTime(req.query.from);
  const toD = parsePhtDateTime(req.query.to);
  if ((req.query.from && !fromD) || (req.query.to && !toD)) {
    return res.status(400).json({ success: false, message: 'Dates must use the format YYYY-MM-DD.' });
  }
  if (fromD && toD && toD < fromD) {
    return res.status(400).json({ success: false, message: 'The "to" date must not be earlier than the "from" date.' });
  }
  const useRange = Boolean(fromD && toD);
  const start = useRange ? fromD : qStart;
  const end = useRange ? new Date(toD.getTime() + 86400000) : qEnd;

  const collegeFilter = String(req.query.college || '').trim();
  const filterByCollege = !OVERDUE_COLLEGE_ALL.includes(collegeFilter);

  const txns = await Transaction.findAll({
    where: {
      expectedReturnDatetime: { [Op.gte]: start, [Op.lt]: end },
      [Op.or]: [
        { transactionStatus: 'Overdue' },
        { transactionStatus: 'Released', expectedReturnDatetime: { [Op.lt]: now } },
        { returnDatetime: { [Op.ne]: null } }
      ]
    },
    include: TXN_INCLUDE_FOR_REPORTS,
    order: [['expectedReturnDatetime', 'ASC']]
  });

  const rows = [];
  const colleges = new Set();
  let listedTransactions = 0;
  txns.forEach((t) => {
    // Returned transactions are only listed when they came back after the expected return time.
    const returnedLate = t.returnDatetime && t.expectedReturnDatetime && new Date(t.returnDatetime) > new Date(t.expectedReturnDatetime);
    const stillOut = ['Overdue', 'Released'].includes(t.transactionStatus) && !t.returnDatetime;
    if (!returnedLate && !stillOut) return;
    const college = (t.borrower && t.borrower.collegeOrUnit) || 'Unspecified';
    if (filterByCollege && college !== collegeFilter) return;
    listedTransactions += 1;
    colleges.add(college);
    const borrowerName = t.borrower ? `${t.borrower.firstName} ${t.borrower.lastName}` : 'Unknown Borrower';
    const byEquipment = new Map();
    (t.details || []).forEach((d) => {
      const name = detailEquipmentName(d);
      byEquipment.set(name, (byEquipment.get(name) || 0) + 1);
    });
    // Days late: measured to the actual return when it has happened, otherwise to now.
    const due = t.expectedReturnDatetime ? new Date(t.expectedReturnDatetime) : null;
    const until = t.returnDatetime ? new Date(t.returnDatetime) : now;
    const daysOverdue = due ? Math.max(Math.floor((until - due) / 86400000), 0) : 0;
    byEquipment.forEach((qty, name) => {
      rows.push({
        college,
        sortKey: due ? due.getTime() : 0,
        cells: [
          college,
          borrowerName,
          name,
          String(qty),
          fmtDateTime(t.releaseDatetime),
          fmtDateTime(t.expectedReturnDatetime),
          t.returnDatetime ? fmtDateTime(t.returnDatetime) : 'Not yet returned',
          String(daysOverdue),
          t.transactionStatus
        ]
      });
    });
  });
  // Grouped by college (A to Z), then oldest due date first within each college.
  rows.sort((a, b) => a.college.localeCompare(b.college) || a.sortKey - b.sortKey);
  const data = rows.map((r) => r.cells);

  const restrictedBorrowers = await User.count({ where: { accountStatus: 'Restricted' } });

  const periodText = useRange
    ? `${fmtDate(fromD)} – ${fmtDate(toD)}`
    : periodLabel(year, quarter).range;
  const reportData = {
    title: 'OVERDUE EQUIPMENT REPORT',
    period: useRange ? { range: periodText, label: 'Date Range', quarterLabel: 'Filtered by expected return date' } : periodLabel(year, quarter),
    heads: ['College / Unit', 'Borrower', 'Equipment', 'Qty', 'Date & Time Borrowed', 'Expected Return', 'Actual Return', 'Days Overdue', 'Status'],
    data,
    stats: [
      ['College / Unit Filter', filterByCollege ? collegeFilter : 'All colleges and units'],
      ['Total Overdue Transactions', String(listedTransactions)],
      ['Colleges / Units Listed', String(colleges.size)],
      ['Restricted Borrowers', String(restrictedBorrowers)]
    ]
  };

  if (renderFormat(req, res, overdueReportTemplate, reportData)) return;
  res.json({ success: true, data: reportData });
};

// College/unit names for the Overdue Report's college filter: every college
// or unit a borrower has registered with, A to Z, no duplicates.
exports.colleges = async (req, res) => {
  const rows = await Borrower.findAll({ attributes: ['collegeOrUnit'], group: ['collegeOrUnit'], order: [['collegeOrUnit', 'ASC']], raw: true });
  const list = rows.map((r) => r.collegeOrUnit).filter(Boolean);
  res.json({ success: true, data: list });
};

exports.utilization = async (req, res) => {
  const { start, end, year, quarter } = quarterRange(req);
  const [equipment, details] = await Promise.all([
    Equipment.findAll({ include: [{ model: Category, as: 'category' }, { model: Item, as: 'items', attributes: ['availabilityStatus'] }] }),
    TransactionDetail.findAll({
      include: [
        { model: Transaction, as: 'transaction', attributes: ['requestDatetime'], where: { requestDatetime: { [Op.gte]: start, [Op.lt]: end } } },
        { model: Item, as: 'item', attributes: ['equipmentId'] }
      ]
    })
  ]);

  const countByEquipment = new Map();
  details.forEach((d) => {
    const id = d.item ? d.item.equipmentId : null;
    if (id == null) return;
    countByEquipment.set(id, (countByEquipment.get(id) || 0) + 1);
  });

  const data = equipment.map((e) => [
    e.equipmentName,
    e.category ? e.category.categoryName : '—',
    String(countByEquipment.get(e.id) || 0),
    String((e.items || []).length ? e.items.filter((i) => i.availabilityStatus === 'Available').length : e.availableQuantity)
  ]);

  const reportData = {
    title: 'EQUIPMENT UTILIZATION REPORT',
    period: periodLabel(year, quarter),
    heads: ['Equipment', 'Category', 'Times Borrowed', 'Available Quantity'],
    data,
    stats: [
      ['Total Equipment', String(equipment.length)],
      ['Total Borrowing Transactions', String(details.length)]
    ]
  };

  if (renderFormat(req, res, utilizationReportTemplate, reportData)) return;
  res.json({ success: true, data: reportData });
};

exports.history = async (req, res) => {
  const { start, end, year, quarter } = quarterRange(req);
  const txns = await Transaction.findAll({
    where: { requestDatetime: { [Op.gte]: start, [Op.lt]: end } },
    include: TXN_INCLUDE_FOR_REPORTS,
    order: [['requestDatetime', 'ASC']]
  });

  const data = [];
  txns.forEach((t) => {
    const borrowerName = t.borrower ? `${t.borrower.firstName} ${t.borrower.lastName}` : 'Unknown Borrower';
    const byEquipment = new Map();
    (t.details || []).forEach((d) => {
      const name = detailEquipmentName(d);
      byEquipment.set(name, (byEquipment.get(name) || 0) + 1);
    });
    byEquipment.forEach((qty, name) => {
      data.push([fmtDate(t.requestDatetime), txnCode(t), borrowerName, `${name} (${qty})`, t.releaseDatetime ? 'Borrowed' : 'Requested', t.transactionStatus]);
      if (t.returnDatetime && new Date(t.returnDatetime) >= start && new Date(t.returnDatetime) < end) {
        data.push([fmtDate(t.returnDatetime), txnCode(t), borrowerName, `${name} (${qty})`, 'Returned', t.transactionStatus]);
      }
    });
  });

  const reportData = {
    title: 'TRANSACTION HISTORY REPORT',
    period: periodLabel(year, quarter),
    heads: ['Date', 'Transaction No.', 'Borrower', 'Equipment', 'Action', 'Status'],
    data,
    stats: [['Total Transactions', String(txns.length)]]
  };

  if (renderFormat(req, res, transactionHistoryTemplate, reportData)) return;
  res.json({ success: true, data: reportData });
};

exports.inventory = async (req, res) => {
  const equipment = await Equipment.findAll({
    include: [
      { model: Category, as: 'category' },
      { model: Item, as: 'items' }
    ],
    order: [['equipmentName', 'ASC']]
  });

  let missingItems = 0;
  const data = equipment.map((e) => {
    const items = e.items || [];
    const registered = items.length;
    // Medium #8 from the 2026-09-08 system audit: `registered -
    // availableQuantity` still over-counts "Borrowed" — a registered item
    // that's Reserved (a pending, not-yet-released request), Damaged, Under
    // Repair, or Lost also isn't in availableQuantity, but none of those are
    // actually borrowed either. Each Item already carries its own
    // ground-truth availabilityStatus (set exclusively by the
    // release/return workflow), so count that directly instead of deriving
    // it arithmetically.
    const borrowed = items.filter((i) => i.availabilityStatus === 'Borrowed').length;
    // Available is counted from the units too (same as the dashboard and the
    // Equipment Showroom), not read from the running counter, which can drift.
    const available = items.length ? items.filter((i) => i.availabilityStatus === 'Available').length : e.availableQuantity;
    if (registered === 0 && e.totalQuantity > 0) missingItems += 1;
    return [
      e.equipmentName,
      e.category ? e.category.categoryName : '—',
      String(e.totalQuantity),
      String(available),
      String(borrowed),
      String(registered)
    ];
  });

  const totalUnits = equipment.reduce((n, e) => n + e.totalQuantity, 0);
  const totalAvailable = data.reduce((n, row) => n + Number(row[3]), 0);

  const reportData = {
    title: 'EQUIPMENT INVENTORY REPORT',
    heads: ['Equipment', 'Category', 'Total Qty', 'Available', 'Borrowed', 'Items Registered (QR)'],
    data,
    stats: [
      ['Total Equipment Types', String(equipment.length)],
      ['Total Units', String(totalUnits)],
      ['Total Units Available', String(totalAvailable)],
      ['Equipment Missing QR/Items', String(missingItems)]
    ]
  };

  // No dedicated per-report template file was scaffolded for inventory (only
  // 5 of the 7 report types had one); its shape is identical to the other
  // table reports so it uses the shared renderer directly.
  const format = req.query.format;
  if (format === 'pdf') return sendPdf(res, reportData, 'equipment-inventory-report');
  if (format === 'excel') {
    return sendExcel(res, reportData, 'equipment-inventory-report').catch((err) => {
      if (!res.headersSent) {
        res.status(500).json({ success: false, message: err.message });
      } else {
        console.error('report.controller: excel export failed after headers sent:', err);
        res.end();
      }
    });
  }
  res.json({ success: true, data: reportData });
};

exports.condition = async (req, res) => {
  const equipment = await Equipment.findAll({
    include: [
      { model: Category, as: 'category' },
      { model: Item, as: 'items' }
    ]
  });

  let goodUnits = 0;
  let damagedUnits = 0;
  let lostUnits = 0;

  const data = equipment.map((e) => {
    const items = e.items || [];
    const counts = { Good: 0, Damaged: 0, 'Under Repair': 0, Lost: 0 };
    items.forEach((i) => { counts[i.itemCondition] = (counts[i.itemCondition] || 0) + 1; });
    goodUnits += counts.Good;
    damagedUnits += counts.Damaged;
    lostUnits += counts.Lost;

    const worst = counts.Lost ? 'Lost' : counts.Damaged ? 'Damaged' : counts['Under Repair'] ? 'Under Repair' : 'Good';
    const remarks =
      worst === 'Good'
        ? 'All units serviceable'
        : `${counts[worst]} unit${counts[worst] === 1 ? '' : 's'} ${worst.toLowerCase()}`;

    return [e.equipmentName, e.category ? e.category.categoryName : '—', String(items.length), worst, remarks];
  });

  const reportData = {
    title: 'EQUIPMENT CONDITION REPORT',
    heads: ['Equipment', 'Category', 'Quantity', 'Condition', 'Remarks'],
    data,
    stats: [
      ['Good Units', String(goodUnits)],
      ['Damaged Units', String(damagedUnits)],
      ['Lost Units', String(lostUnits)]
    ]
  };

  if (renderFormat(req, res, equipmentConditionTemplate, reportData)) return;
  res.json({ success: true, data: reportData });
};

// Groups every transaction requested during the given month by the day of
// month it was requested on, for the Transaction Log Report calendar.
//
// Groups the month's transactions by PHT request day for the Transaction
// Log Report calendar (both the month range and the day bucket are PHT).
exports.transactionLog = async (req, res) => {
  const phtNow = nowInPht();
  const year = parseInt(req.query.year, 10) || phtNow.getUTCFullYear();
  const month = parseInt(req.query.month, 10) || phtNow.getUTCMonth() + 1; // 1-12

  const start = startOfPhtDate(year, month - 1, 1);
  const end = startOfPhtDate(year, month, 1); // exclusive

  const rows = await Transaction.findAll({
    where: { requestDatetime: { [Op.gte]: start, [Op.lt]: end } },
    include: INCLUDE,
    order: [['requestDatetime', 'ASC']]
  });

  const byDay = {};
  rows.forEach((t) => {
    const day = phtDayOfMonth(t.requestDatetime);
    if (!byDay[day]) byDay[day] = [];
    byDay[day].push(serialize(t));
  });

  const format = req.query.format;
  if (format === 'pdf' || format === 'excel') {
    // The calendar-by-day shape returned for the default JSON view doesn't
    // translate to a table, so flatten it into the same
    // { title, heads, data, stats } shape the other reports use.
    // Deriving this from `month` directly rather than formatting `start` —
    // `start` is now a UTC instant pinned to PHT midnight (see above), so
    // rendering it with toLocaleDateString() would use the server
    // process's own local timezone and could show the wrong month on a
    // UTC-configured server (that instant falls on the *previous* day in
    // UTC for every month).
    const monthName = new Date(2000, month - 1, 1).toLocaleDateString('en-US', { month: 'long' });
    const heads = ['Day', 'Transaction No.', 'Time', 'Borrower', 'College/Unit', 'Status'];
    const data = [];
    Object.keys(byDay)
      .map(Number)
      .sort((a, b) => a - b)
      .forEach((day) => {
        byDay[day].forEach((t) => {
          data.push([String(day), t.id, t.time, t.name, t.college, t.status]);
        });
      });
    const reportData = {
      title: `TRANSACTION LOG REPORT - ${monthName} ${year}`,
      heads,
      data,
      stats: [['Total Transactions', String(rows.length)]]
    };

    // No dedicated per-report template file was scaffolded for the
    // transaction log either; it uses the shared renderer directly.
    if (format === 'pdf') return sendPdf(res, reportData, 'transaction-log-report');
    return sendExcel(res, reportData, 'transaction-log-report').catch((err) => {
      if (!res.headersSent) {
        res.status(500).json({ success: false, message: err.message });
      } else {
        console.error('report.controller: excel export failed after headers sent:', err);
        res.end();
      }
    });
  }

  res.json({ success: true, data: { year, month, byDay } });
};
