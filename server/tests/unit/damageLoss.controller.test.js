'use strict';

// Verifies server/controllers/damageLoss.controller.js after damage/loss
// fees were removed: records serialize with no fee data, flagging never
// creates a fee, and resolving a record is idempotent (a repeated click
// can't credit the restored unit to stock twice).

jest.mock('../../models', () => ({
  DamageLossRecord: { findAll: jest.fn(), findOne: jest.fn(), findByPk: jest.fn(), update: jest.fn(), count: jest.fn() },
  Transaction: { findByPk: jest.fn(), update: jest.fn(), findAll: jest.fn().mockResolvedValue([]) },
  Borrower: { findByPk: jest.fn() },
  TransactionDetail: {},
  User: {},
  Item: { findByPk: jest.fn() },
  Equipment: { increment: jest.fn() },
  Category: {},
  sequelize: { transaction: jest.fn() }
}));
jest.mock('../../helpers/notify', () => ({ notifyBorrower: jest.fn() }));
jest.mock('../../helpers/transactionLog', () => ({ logStatusChange: jest.fn() }));

const models = require('../../models');
const { DamageLossRecord, Transaction, Borrower, Item, Equipment, sequelize } = models;
const { notifyBorrower } = require('../../helpers/notify');
const ctrl = require('../../controllers/damageLoss.controller');

function mockRes() {
  return { json: jest.fn() };
}

function baseRecord(overrides = {}) {
  return {
    id: 1,
    transactionId: 5,
    borrowerId: 3,
    itemId: 40,
    incidentType: 'Damaged',
    dateReported: '2026-08-01T02:00:00Z',
    conditionDetails: 'Cracked backboard',
    resolutionStatus: 'Pending Replacement',
    replacementEquipment: null,
    replacementDate: null,
    resolutionDate: null,
    transaction: { id: 5, requestDatetime: '2026-08-01T02:00:00Z', createdAt: '2026-08-01T02:00:00Z', transactionStatus: 'For Resolution' },
    borrower: {
      firstName: 'Juan',
      lastName: 'Dela Cruz',
      borrowerCategory: 'Student',
      collegeOrUnit: 'CCS',
      user: { id: 9, accountStatus: 'Active', save: jest.fn().mockResolvedValue() }
    },
    item: { itemCode: 'EQ-001-001', equipment: { equipmentName: 'Basketball', category: { categoryName: 'Basketball' } } },
    recordedByUser: { username: 'staff1' },
    verifiedByUser: null,
    ...overrides
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  sequelize.transaction.mockImplementation((cb) => cb({}));
});

describe('GET /api/damage-loss (list)', () => {
  test('serializes records without any fee information', async () => {
    DamageLossRecord.findAll.mockResolvedValueOnce([baseRecord()]);
    const res = mockRes();
    await ctrl.list({}, res);
    const row = res.json.mock.calls[0][0].data[0];
    expect(row).not.toHaveProperty('fee');
    expect(row.transactionCode).toBe('TN5-2026');
    expect(row.dateReported).toBe('Aug 1, 2026');
  });

  test('shows an overdue block separately from the flag', async () => {
    const rec = baseRecord();
    DamageLossRecord.findAll.mockResolvedValueOnce([rec]);
    Transaction.findAll.mockResolvedValueOnce([
      { id: 66, borrowerId: rec.borrowerId, expectedReturnDatetime: new Date(Date.now() - 17 * 86400000), createdAt: new Date() }
    ]);
    const res = mockRes();
    await ctrl.list({}, res);
    const row = res.json.mock.calls[0][0].data[0];
    expect(row.overdueBlock).toMatchObject({ daysOverdue: 17, count: 1 });
    expect(row.borrowerId).toBe(3);
    expect(row.flagged).toBe(false);
  });

  test('overdueBlock is null when the borrower has nothing overdue', async () => {
    DamageLossRecord.findAll.mockResolvedValueOnce([baseRecord()]);
    const res = mockRes();
    await ctrl.list({}, res);
    expect(res.json.mock.calls[0][0].data[0].overdueBlock).toBeNull();
  });

  test('the controller no longer exposes a fee-status endpoint', () => {
    expect(ctrl.updateFeeStatus).toBeUndefined();
  });
});

describe('PATCH /api/damage-loss/:id/flag', () => {
  test('flags the borrower without creating any fee, even if a feeAmount is sent', async () => {
    const record = baseRecord();
    DamageLossRecord.findByPk.mockResolvedValue(record);
    await ctrl.flag({ params: { id: 1 }, body: { feeAmount: 500 } }, mockRes());
    expect(record.borrower.user.accountStatus).toBe('Restricted');
    expect(models.MaintenanceFee).toBeUndefined();
    expect(notifyBorrower).toHaveBeenCalledWith(9, expect.not.stringContaining('₱'), 'Account Restricted');
  });
});

describe('PATCH /api/damage-loss/:id/resolve', () => {
  test('restores the unit to stock exactly once', async () => {
    const record = baseRecord({ resolutionStatus: 'Replacement Verified' });
    DamageLossRecord.findByPk.mockResolvedValue(record);
    DamageLossRecord.update.mockResolvedValueOnce([1]);
    const item = { equipmentId: 2, update: jest.fn().mockResolvedValue() };
    Item.findByPk.mockResolvedValue(item);
    DamageLossRecord.count.mockResolvedValue(1);
    Transaction.findByPk.mockResolvedValue({ id: 5, transactionStatus: 'Replacement' });

    await ctrl.resolve({ params: { id: 1 }, user: { id: 2 } }, mockRes());
    expect(Equipment.increment).toHaveBeenCalledTimes(1);
  });

  test('a repeated resolve (record already resolved concurrently) is a 409 and never touches stock', async () => {
    const record = baseRecord({ resolutionStatus: 'Replacement Verified' });
    DamageLossRecord.findByPk.mockResolvedValue(record);
    DamageLossRecord.update.mockResolvedValueOnce([0]);

    await expect(ctrl.resolve({ params: { id: 1 }, user: { id: 2 } }, mockRes())).rejects.toMatchObject({ statusCode: 409 });
    expect(Item.findByPk).not.toHaveBeenCalled();
    expect(Equipment.increment).not.toHaveBeenCalled();
  });
});

describe('Account Restrictions - overdue-only borrowers, reasons, and unflag', () => {
  const overdueTxn = (overrides = {}) => ({
    id: 66,
    borrowerId: 8,
    transactionStatus: 'Overdue',
    expectedReturnDatetime: new Date(Date.now() - 20 * 86400000),
    createdAt: new Date(),
    borrower: { firstName: 'Ana', lastName: 'Cruz', borrowerCategory: 'Student', collegeOrUnit: 'CBA', user: { accountStatus: 'Active' } },
    details: [{ item: { itemCode: 'BB-01', equipment: { equipmentName: 'Basketball' } } }],
    ...overrides
  });

  test('a borrower blocked only by overdue equipment (no damage/loss record) still gets a row', async () => {
    DamageLossRecord.findAll.mockResolvedValueOnce([]);
    Transaction.findAll.mockResolvedValueOnce([overdueTxn()]);
    const res = mockRes();
    await ctrl.list({}, res);
    const rows = res.json.mock.calls[0][0].data;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'overdue', borrowerId: 8, incidentType: 'Overdue', equipmentName: 'Basketball' });
    expect(rows[0].overdueBlock.daysOverdue).toBe(20);
  });

  test('a borrower who already has a record is not added twice', async () => {
    const rec = baseRecord({ borrowerId: 8 });
    DamageLossRecord.findAll.mockResolvedValueOnce([rec]);
    Transaction.findAll.mockResolvedValueOnce([overdueTxn()]).mockResolvedValueOnce([overdueTxn()]);
    const res = mockRes();
    await ctrl.list({}, res);
    expect(res.json.mock.calls[0][0].data).toHaveLength(1);
  });

  test('restrictions() reports both reasons when a borrower has an open record and an overdue transaction', async () => {
    Borrower.findByPk.mockResolvedValueOnce({ firstName: 'Ana', lastName: 'Cruz', user: { accountStatus: 'Restricted' } });
    DamageLossRecord.findAll.mockResolvedValueOnce([baseRecord({ id: 4, resolutionStatus: 'Replacement Submitted' })]);
    Transaction.findAll.mockResolvedValueOnce([overdueTxn()]);
    DamageLossRecord.findOne.mockResolvedValueOnce({ id: 4 });
    const res = mockRes();
    await ctrl.restrictions({ params: { borrowerId: '8' } }, res);
    const d = res.json.mock.calls[0][0].data;
    expect(d.damageLoss).toHaveLength(1);
    expect(d.damageLoss[0]).toMatchObject({ recordId: 4, nextStep: 'verify' });
    expect(d.overdue).toHaveLength(1);
    expect(d.overdue[0]).toMatchObject({ transactionId: 66, items: [{ itemCode: 'BB-01', equipmentName: 'Basketball' }] });
    expect(d.manualFlag).toBeNull();
  });

  test('restrictions() reports only the overdue reason when there is no damage/loss record', async () => {
    Borrower.findByPk.mockResolvedValueOnce({ firstName: 'Ana', lastName: 'Cruz', user: { accountStatus: 'Active' } });
    DamageLossRecord.findAll.mockResolvedValueOnce([]);
    Transaction.findAll.mockResolvedValueOnce([overdueTxn()]);
    DamageLossRecord.findOne.mockResolvedValueOnce(null);
    const res = mockRes();
    await ctrl.restrictions({ params: { borrowerId: '8' } }, res);
    const d = res.json.mock.calls[0][0].data;
    expect(d.damageLoss).toEqual([]);
    expect(d.overdue).toHaveLength(1);
    expect(d.manualFlag).toBeNull();
  });

  test('restrictions() treats a flag with nothing outstanding as a manual flag', async () => {
    Borrower.findByPk.mockResolvedValueOnce({ firstName: 'Ana', lastName: 'Cruz', user: { accountStatus: 'Restricted' } });
    DamageLossRecord.findAll.mockResolvedValueOnce([]);
    Transaction.findAll.mockResolvedValueOnce([]);
    DamageLossRecord.findOne.mockResolvedValueOnce({ id: 9 });
    const res = mockRes();
    await ctrl.restrictions({ params: { borrowerId: '8' } }, res);
    expect(res.json.mock.calls[0][0].data.manualFlag).toEqual({ recordId: 9 });
  });

  test('unflag is refused while a damage/loss record is unresolved (no bypass of the replacement rule)', async () => {
    const record = baseRecord();
    record.borrower.user.accountStatus = 'Restricted';
    DamageLossRecord.findByPk.mockResolvedValue(record);
    DamageLossRecord.count.mockResolvedValueOnce(2);
    await expect(ctrl.unflag({ params: { id: 1 } }, mockRes())).rejects.toMatchObject({ statusCode: 409 });
    expect(record.borrower.user.accountStatus).toBe('Restricted');
    expect(notifyBorrower).not.toHaveBeenCalled();
  });

  test('unflag lifts a manual flag when nothing is outstanding', async () => {
    const record = baseRecord();
    record.borrower.user.accountStatus = 'Restricted';
    DamageLossRecord.findByPk.mockResolvedValue(record);
    DamageLossRecord.count.mockResolvedValueOnce(0);
    await ctrl.unflag({ params: { id: 1 } }, mockRes());
    expect(record.borrower.user.accountStatus).toBe('Active');
    expect(notifyBorrower).toHaveBeenCalled();
  });
});
