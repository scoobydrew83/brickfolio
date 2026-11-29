// Two-way sync of quantities between Brickfolio and a list on another site (Rebrickable, Brickset), set by set.
// Pure: given what Brickfolio holds, what the other site holds and what both held after the last sync (the snapshot),
// it says what to add here and what to write there. Rules:
// - Brickfolio wins on removals: a set removed (or sold, or parted out) here is removed there too, and a set removed
//   only there is put back there.
// - Additions flow both ways: a set (or extra copies) added there since the last sync is added here; one added here is
//   added there.
// - The first sync of a set (no snapshot yet) takes the larger of the two quantities, so nothing is lost either side.

export type Qty = Map<string, number>;
export type Plan = {
  /** Copies (or a wish, qty 1) to add in Brickfolio. */
  addHere: { setNo: string; qty: number }[];
  /** Quantities to write on the other site; 0 = remove it there. */
  writeThere: { setNo: string; qty: number; reason: 'added here' | 'removed here' | 'restored' | 'first sync' | 'changed here' }[];
  /** What both sides hold after the sync: the next snapshot. */
  snapshot: Qty;
};

export function reconcile(here: Qty, there: Qty, before: Qty, cap = 999): Plan {
  const plan: Plan = { addHere: [], writeThere: [], snapshot: new Map() };
  const all = new Set([...here.keys(), ...there.keys(), ...before.keys()]);
  for (const setNo of [...all].sort()) {
    const L = Math.min(here.get(setNo) ?? 0, cap), R = Math.min(there.get(setNo) ?? 0, cap);
    const synced = before.has(setNo);
    const S = before.get(setNo) ?? 0;
    let final = L;
    let reason: Plan['writeThere'][number]['reason'] = 'changed here';
    if (!synced) {
      final = Math.max(L, R);
      if (final > L) plan.addHere.push({ setNo, qty: final - L });
      reason = L > 0 && R === 0 ? 'added here' : 'first sync';
    } else if (L < S) {
      final = L; // removed or sold here: Brickfolio wins
      reason = 'removed here';
    } else if (R > S) {
      const extra = R - S; // added there since the last sync
      final = Math.min(L + extra, cap);
      if (final > L) plan.addHere.push({ setNo, qty: final - L });
      reason = 'changed here';
    } else if (R < S) {
      final = L; // removed only there: put it back
      reason = 'restored';
    } else if (L > S) {
      reason = 'added here';
    }
    if (final !== R) plan.writeThere.push({ setNo, qty: final, reason });
    if (final > 0) plan.snapshot.set(setNo, final);
  }
  return plan;
}
