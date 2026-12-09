'use strict';

const { REUPLOAD_REMARK } = require('./correctionRemarks');

// Builds the workflow timeline shown to BOTH sides (admin drawer and borrower
// History) from what actually happened: the transaction's status-change log,
// with the dated columns as a fallback for old rows that have no log entry.
// One source means the two sides can never disagree on step names, order,
// dates or actors, and a step appears only if it really happened (a rejected
// request never shows "Approved"; a cancelled one shows "Approved" only if
// staff really approved it first).
//
// Labels (same on both sides): Submitted, For Correction, Resubmitted,
// Approved, Rejected, Cancelled, Released, Overdue, Returned,
// For Resolution, Replacement, Resolved, Completed.

const UPCOMING = {
  Pending: ['Approved', 'Released', 'Returned', 'Completed'],
  Acknowledged: ['Approved', 'Released', 'Returned', 'Completed'],
  'For Review': ['Approved', 'Released', 'Returned', 'Completed'],
  'For Approval': ['Approved', 'Released', 'Returned', 'Completed'],
  Approved: ['Released', 'Returned', 'Completed'],
  Released: ['Returned', 'Completed'],
  Overdue: ['Returned', 'Completed'],
  'For Resolution': ['Replacement', 'Resolved', 'Completed'],
  Replacement: ['Resolved', 'Completed'],
  Resolved: ['Completed']
};

function iso(v) {
  return v ? new Date(v).toISOString() : null;
}

function actor(log) {
  return log && log.changedByUser ? log.changedByUser.username : null;
}

function buildTimeline(t) {
  const logs = (t.logs || [])
    .slice()
    .sort((a, b) => new Date(a.changeDatetime) - new Date(b.changeDatetime) || a.id - b.id);

  const events = [];
  const push = (label, at, by, note) => events.push({ label, at: iso(at), by: by || null, note: note || null });

  const first = logs[0];
  const walkIn = !!(first && /created by sdpo staff/i.test(first.remarks || ''));
  push('Submitted', t.requestDatetime, walkIn ? actor(first) : null, walkIn ? 'Walk-in, created by SDPO staff' : null);

  logs.forEach((l, i) => {
    const { oldStatus: from, newStatus: to } = l;
    if (i === 0 && from === 'Acknowledged' && to === 'Acknowledged') return; // creation entry
    if (from === 'Acknowledged' && to === 'Acknowledged') {
      if (l.remarks === REUPLOAD_REMARK) push('Resubmitted', l.changeDatetime, null, 'Documents re-uploaded');
      else push('For Correction', l.changeDatetime, actor(l), l.remarks);
      return;
    }
    if (to === 'Approved') push('Approved', l.changeDatetime, actor(l));
    else if (to === 'Rejected') push('Rejected', l.changeDatetime, actor(l), l.remarks);
    else if (to === 'Cancelled') push('Cancelled', l.changeDatetime, actor(l) || null, null);
    else if (to === 'Released') push('Released', l.changeDatetime, actor(l));
    else if (to === 'Overdue') push('Overdue', l.changeDatetime, null, 'Flagged automatically');
    else if (to === 'For Resolution') {
      push('Returned', t.returnDatetime || l.changeDatetime, actor(l), 'Item(s) reported Damaged or Lost');
      push('For Resolution', l.changeDatetime, actor(l));
    } else if (to === 'Completed' && (from === 'Released' || from === 'Overdue')) {
      push('Returned', t.returnDatetime || l.changeDatetime, actor(l), 'Returned in good condition');
      push('Completed', l.changeDatetime, actor(l));
    } else if (to === 'Replacement') push('Replacement', l.changeDatetime, actor(l));
    else if (to === 'Resolved') push('Resolved', l.changeDatetime, actor(l));
    else if (to === 'Completed') push('Completed', l.changeDatetime, actor(l));
  });

  // Old rows without log entries: fill the main steps from the dated columns.
  const has = (label) => events.some((e) => e.label === label);
  const reachedPast = (statuses) => statuses.includes(t.transactionStatus);
  if (!has('Approved') && t.approvalDatetime && !has('Rejected') && !has('Cancelled')) {
    push('Approved', t.approvalDatetime, t.approver ? t.approver.username : null);
  }
  if (!has('Released') && t.releaseDatetime) push('Released', t.releaseDatetime);
  if (!has('Returned') && t.returnDatetime && reachedPast(['Completed', 'For Resolution', 'Replacement', 'Resolved'])) {
    push('Returned', t.returnDatetime);
  }

  events.sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0));
  // Submitted always first; Returned stays before the For Resolution entry it
  // was logged alongside.
  events.sort((a, b) => (a.label === 'Submitted' ? -1 : b.label === 'Submitted' ? 1 : 0));

  return {
    steps: events,
    current: events.length ? events[events.length - 1].label : 'Submitted',
    upcoming: UPCOMING[t.transactionStatus] || []
  };
}

module.exports = { buildTimeline };
