/** Tally a validated inventory in report order. */
export function countInventory(inventory) {
  const counts = { tests: inventory.length, pass: 0, fail: 0, skipped: 0, todo: 0, cancelled: 0 };
  for (const { status } of inventory) counts[status]++;
  return counts;
}
