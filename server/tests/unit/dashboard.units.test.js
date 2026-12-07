'use strict';

// Verifies dashboard.controller#units — the list behind the Dashboard's
// Total / Available / Borrowed / Overdue cards.

jest.mock('../../models', () => ({
  Equipment: {},
  Category: {},
  Item: { findAll: jest.fn() },
  TransactionDetail: {},
  Transaction: { findAll: jest.fn() },
  Borrower: {},
  User: {}
}));

const { Item, Transaction } = require('../../models');
const ctrl = require('../../controllers/dashboard.controller');

const mockRes = () => ({ json: jest.fn() });
const equipment = { equipmentName: 'Agility Cone', category: { categoryName: 'Futsal' } };
const makeItem = (id, status, extra = {}) => ({
  id,
  itemCode: `EQ-001-00${id}`,
  equipmentId: 1,
  itemCondition: 'Good',
  availabilityStatus: status,
  equipment,
  ...extra
});
const borrower = { firstName: 'Ana', lastName: 'Cruz', collegeOrUnit: 'CCMADISO' };

beforeEach(() => jest.clearAllMocks());

test('available view only asks for Available units', async () => {
  Item.findAll.mockResolvedValue([makeItem(1, 'Available'), makeItem(2, 'Available')]);
  const res = mockRes();
  await ctrl.units({ query: { view: 'available' } }, res);
  expect(Item.findAll.mock.calls[0][0].where).toEqual({ availabilityStatus: 'Available' });
  expect(res.json.mock.calls[0][0].data.count).toBe(2);
});

test('total view lists every unit', async () => {
  Item.findAll.mockResolvedValue([makeItem(1, 'Available'), makeItem(2, 'Borrowed')]);
  const res = mockRes();
  await ctrl.units({ query: {} }, res);
  expect(Item.findAll.mock.calls[0][0].where).toEqual({});
  expect(res.json.mock.calls[0][0].data.units).toHaveLength(2);
});

test('borrowed view carries borrower and due time from the open transaction', async () => {
  const due = new Date('2026-12-10T08:00:00Z');
  Item.findAll.mockResolvedValue([
    makeItem(1, 'Borrowed', {
      transactionDetails: [
        { transaction: { id: 7, transactionStatus: 'Released', expectedReturnDatetime: due, borrower } }
      ]
    })
  ]);
  const res = mockRes();
  await ctrl.units({ query: { view: 'borrowed' } }, res);
  const u = res.json.mock.calls[0][0].data.units[0];
  expect(u.borrowerName).toBe('Ana Cruz');
  expect(u.collegeOrUnit).toBe('CCMADISO');
  expect(u.expectedReturnDatetime).toBe(due);
});

test('overdue view keeps Overdue and past-due Released, drops on-time Released', async () => {
  const past = new Date(Date.now() - 86400000);
  const future = new Date(Date.now() + 86400000);
  const mk = (id, status, due) => ({
    id, transactionStatus: status, expectedReturnDatetime: due, borrower,
    details: [{ item: makeItem(id, 'Borrowed') }]
  });
  Transaction.findAll.mockResolvedValue([mk(1, 'Overdue', past), mk(2, 'Released', past), mk(3, 'Released', future)]);
  const res = mockRes();
  await ctrl.units({ query: { view: 'overdue' } }, res);
  const d = res.json.mock.calls[0][0].data;
  expect(d.transactionCount).toBe(2);
  expect(d.count).toBe(2);
});

test('unknown view is rejected', async () => {
  await expect(ctrl.units({ query: { view: 'bogus' } }, mockRes())).rejects.toMatchObject({ statusCode: 400 });
});
