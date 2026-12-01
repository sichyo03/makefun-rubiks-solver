// ParBreaker entry point: reads every instance's cube.txt under the input directory, solves it
// with the two-phase solver in solver.mjs (tables built once, ~1s), and writes solution.txt per
// instance. All search budgets are fixed node counts, so the output is deterministic: the wall
// clock is never read and nothing varies between runs. After every cube has a solution, the
// longest solutions (length descending, id ascending on a tie) each get one deep rotated
// ordered pass at a larger node budget, handed out in ranked order to the solutions still
// at least 18 moves long: 3M nodes per view for the first, 2M for the second, then 1.6M
// for up to five more. Handing the budgets out by qualification (rather than gating the two
// large budgets on at least 19 moves) means they are never wasted when fewer than two
// solutions reach 19 moves, at the same total budget. Probes showed shallow rotated budgets sit below the threshold where long
// incumbents improve (one practice cube needs 1.5M nodes from a rotated view to drop from
// 18 to 16; the longest needs 3M to drop from 20 to 15), and capping the deep phase at
// seven cubes at these node counts keeps the whole set inside the wall even if every cube
// in the set is long. The eighth slot never improved any of the 50 cubes measured across
// the practice set and four simulated 10-cube sets, while hard sets with eight long cubes
// ran past the 45s safety target on this machine; dropping it keeps every measured length
// and brings those sets back under the target. The deep phase is funded by dropping the shallow rotated and final
// identity ordered passes that used to run inside solveBest, whose wins the deep phase
// recovers on the cubes it reaches.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Cube, moveName } from './cube.mjs';
import { deepenRotated, initTables, solveBest } from './solver.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

initTables();
const solved = [];
for (const id of readdirSync(I).sort()) {
  const text = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
  const cube = Cube.fromFacelets(text);
  let moves = null;
  if (cube !== null) moves = solveBest(cube);
  solved.push({ id, cube, moves });
}
const ranked = solved
  .filter((entry) => entry.moves !== null)
  .sort((a, b) => b.moves.length - a.moves.length || (a.id < b.id ? -1 : 1));
const deepBudgets = [3000000, 2000000, 1600000, 1600000, 1600000, 1600000, 1600000];
// Budgets are handed out in ranked order to the solutions still at least 18 moves long, so
// the two large budgets always land on the two longest qualifying solutions. The earlier
// rank-indexed gate (the 3M/2M budgets only for solutions of at least 19 moves) wasted
// those budgets whenever fewer than two solutions reached 19 moves, leaving the longest
// 18-move solutions with no deep pass at all while shorter ones were deepened. Assigning
// by qualification instead spends the capped total budget (the hard cap is at
// most seven deep passes at these node counts) and can only give a cube a larger budget
// than the gated version would, never a smaller one.
let slot = 0;
for (const entry of ranked) {
  if (slot >= deepBudgets.length) break;
  if (entry.moves.length >= 18) {
    entry.moves = deepenRotated(entry.cube, entry.moves, deepBudgets[slot]);
    slot++;
  }
}
for (const entry of solved) {
  mkdirSync(join(O, entry.id), { recursive: true });
  const line = entry.moves !== null ? entry.moves.map(moveName).join(' ') : '';
  writeFileSync(join(O, entry.id, 'solution.txt'), line + '\n');
}
