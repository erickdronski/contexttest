import test from 'node:test';
import assert from 'node:assert/strict';
import { bookedCents, campaign, retainer, balance } from './ledger.mjs';

test('booked revenue excludes quotes', () => {
  assert.equal(bookedCents([{ id: 'A', status: 'booked', cents: 80 }, { id: 'B', status: 'quote', cents: 20 }]), 80);
});

test('attributes a campaign', () => { assert.equal(campaign('Q3'), 'Q3'); });

test('retainer and balance add up', () => {
  assert.equal(retainer(102), 26);
  assert.equal(balance(102), 76);
});
