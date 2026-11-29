import { expect, it } from 'vitest';
import { reconcile } from './reconcile';

const m = (o: Record<string, number>) => new Map(Object.entries(o));
const run = (here: Record<string, number>, there: Record<string, number>, before: Record<string, number>) => {
  const p = reconcile(m(here), m(there), m(before));
  return { addHere: p.addHere, writeThere: p.writeThere, snapshot: Object.fromEntries(p.snapshot) };
};

it('first sync: takes the larger quantity on both sides', () => {
  expect(run({ 'a-1': 2, 'b-1': 1 }, { 'b-1': 3, 'c-1': 1 }, {})).toEqual({
    addHere: [{ setNo: 'b-1', qty: 2 }, { setNo: 'c-1', qty: 1 }],
    writeThere: [{ setNo: 'a-1', qty: 2, reason: 'added here' }],
    snapshot: { 'a-1': 2, 'b-1': 3, 'c-1': 1 },
  });
});

it('copies added on either side flow to the other', () => {
  expect(run({ 'a-1': 2 }, { 'a-1': 1, 'b-1': 1 }, { 'a-1': 1 })).toEqual({
    addHere: [{ setNo: 'b-1', qty: 1 }],
    writeThere: [{ setNo: 'a-1', qty: 2, reason: 'added here' }],
    snapshot: { 'a-1': 2, 'b-1': 1 },
  });
  expect(run({ 'a-1': 1 }, { 'a-1': 3 }, { 'a-1': 1 }).addHere).toEqual([{ setNo: 'a-1', qty: 2 }]);
  expect(run({ 'a-1': 2 }, { 'a-1': 3 }, { 'a-1': 1 })).toMatchObject({ addHere: [{ setNo: 'a-1', qty: 2 }], writeThere: [{ setNo: 'a-1', qty: 4 }] }); // both added
});

it('Brickfolio wins on removals: removed or sold here goes there; removed only there is put back', () => {
  expect(run({}, { 'a-1': 1 }, { 'a-1': 1 }).writeThere).toEqual([{ setNo: 'a-1', qty: 0, reason: 'removed here' }]);
  expect(run({ 'a-1': 1 }, { 'a-1': 3 }, { 'a-1': 2 })).toMatchObject({ addHere: [], writeThere: [{ setNo: 'a-1', qty: 1, reason: 'removed here' }] });
  expect(run({ 'a-1': 2 }, {}, { 'a-1': 2 }).writeThere).toEqual([{ setNo: 'a-1', qty: 2, reason: 'restored' }]);
  expect(run({}, {}, { 'a-1': 1 })).toEqual({ addHere: [], writeThere: [], snapshot: {} });
});

it('does nothing when both sides already agree', () => {
  expect(run({ 'a-1': 2 }, { 'a-1': 2 }, { 'a-1': 2 })).toEqual({ addHere: [], writeThere: [], snapshot: { 'a-1': 2 } });
});
