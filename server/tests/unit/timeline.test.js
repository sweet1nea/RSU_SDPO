'use strict';

// Verifies server/helpers/timeline.js: the one timeline both the admin drawer
// and the borrower History page render. Every path from the approved workflow
// shows only the steps that really happened.

const { buildTimeline } = require('../../helpers/timeline');
const { REUPLOAD_REMARK } = require('../../helpers/correctionRemarks');

let n = 0;
const at = (m) => new Date(Date.UTC(2026, 11, 1, 0, m));
const log = (from, to, m, remarks, by = 'angelo') => ({
  id: ++n, oldStatus: from, newStatus: to, changeDatetime: at(m), remarks: remarks || null,
  changedByUser: by ? { username: by } : null
});
const txn = (status, logs, extra = {}) => ({ transactionStatus: status, requestDatetime: at(0), logs, ...extra });
const labels = (t) => buildTimeline(t).steps.map((s) => s.label);

const created = () => log('Acknowledged', 'Acknowledged', 0, 'Request submitted by borrower', 'borrower1');

describe('buildTimeline', () => {
  test('normal path: Submitted > Approved > Released > Returned > Completed', () => {
    const t = txn('Completed', [created(), log('Acknowledged', 'Approved', 1), log('Approved', 'Released', 2), log('Released', 'Completed', 3, 'Returned in good condition')]);
    expect(labels(t)).toEqual(['Submitted', 'Approved', 'Released', 'Returned', 'Completed']);
    expect(buildTimeline(t).upcoming).toEqual([]);
  });

  test('rejected: Submitted > Rejected only, never "Approved"', () => {
    const t = txn('Rejected', [created(), log('Acknowledged', 'Rejected', 1, 'Incomplete requirements')]);
    expect(labels(t)).toEqual(['Submitted', 'Rejected']);
    expect(buildTimeline(t).steps[1].note).toBe('Incomplete requirements');
  });

  test('cancelled before approval does not show Approved', () => {
    const t = txn('Cancelled', [created(), log('Acknowledged', 'Cancelled', 1, 'Cancelled by borrower', 'borrower1')]);
    expect(labels(t)).toEqual(['Submitted', 'Cancelled']);
  });

  test('cancelled after approval shows Approved because it really happened', () => {
    const t = txn('Cancelled', [created(), log('Acknowledged', 'Approved', 1), log('Approved', 'Cancelled', 2, 'Cancelled by borrower', 'borrower1')]);
    expect(labels(t)).toEqual(['Submitted', 'Approved', 'Cancelled']);
  });

  test('correction path: For Correction then Resubmitted before approval', () => {
    const t = txn('Approved', [
      created(),
      log('Acknowledged', 'Acknowledged', 1, 'Upload a clearer ID'),
      log('Acknowledged', 'Acknowledged', 2, REUPLOAD_REMARK, 'borrower1'),
      log('Acknowledged', 'Approved', 3)
    ]);
    expect(labels(t)).toEqual(['Submitted', 'For Correction', 'Resubmitted', 'Approved']);
    expect(buildTimeline(t).upcoming).toEqual(['Released', 'Returned', 'Completed']);
  });

  test('late path: Released > Overdue > Returned > Completed', () => {
    const t = txn('Completed', [created(), log('Acknowledged', 'Approved', 1), log('Approved', 'Released', 2), log('Released', 'Overdue', 3, null, null), log('Overdue', 'Completed', 4, 'Returned in good condition')]);
    expect(labels(t)).toEqual(['Submitted', 'Approved', 'Released', 'Overdue', 'Returned', 'Completed']);
  });

  test('currently overdue: current step is Overdue and Returned/Completed are upcoming', () => {
    const t = txn('Overdue', [created(), log('Acknowledged', 'Approved', 1), log('Approved', 'Released', 2), log('Released', 'Overdue', 3, null, null)]);
    const tl = buildTimeline(t);
    expect(tl.current).toBe('Overdue');
    expect(tl.upcoming).toEqual(['Returned', 'Completed']);
  });

  test('damaged or lost: Returned > For Resolution > Replacement > Resolved > Completed', () => {
    const t = txn('Completed', [
      created(), log('Acknowledged', 'Approved', 1), log('Approved', 'Released', 2),
      log('Released', 'For Resolution', 3, 'Returned with 1 item(s) reported Damaged — replacement required'),
      log('For Resolution', 'Replacement', 4), log('Replacement', 'Resolved', 5), log('Resolved', 'Completed', 6)
    ]);
    expect(labels(t)).toEqual(['Submitted', 'Approved', 'Released', 'Returned', 'For Resolution', 'Replacement', 'Resolved', 'Completed']);
  });

  test('in progress shows upcoming steps only for what is still ahead', () => {
    expect(buildTimeline(txn('Acknowledged', [created()])).upcoming).toEqual(['Approved', 'Released', 'Returned', 'Completed']);
    expect(buildTimeline(txn('For Resolution', [created()])).upcoming).toEqual(['Replacement', 'Resolved', 'Completed']);
  });

  test('walk-in shows who created it and only the steps that happened', () => {
    const t = txn('Released', [log('Acknowledged', 'Acknowledged', 0, 'Request created by SDPO staff', 'honey'), log('Approved', 'Released', 1)]);
    const tl = buildTimeline(t);
    expect(tl.steps[0]).toMatchObject({ label: 'Submitted', by: 'honey', note: 'Walk-in, created by SDPO staff' });
    expect(labels(t)).toEqual(['Submitted', 'Released']);
  });

  test('old rows with no log entries fall back to the dated columns', () => {
    const t = txn('Completed', [], { approvalDatetime: at(1), releaseDatetime: at(2), returnDatetime: at(3), approver: { username: 'angelo' } });
    expect(labels(t)).toEqual(['Submitted', 'Approved', 'Released', 'Returned']);
  });

  test('a rejected old row without logs never gains an Approved step', () => {
    expect(labels(txn('Rejected', []))).toEqual(['Submitted']);
  });
});
