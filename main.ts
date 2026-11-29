// ParBreaker entry point: reads every instance's cube.txt under the input directory, solves it
// with the two-phase solver in solver.mjs (tables built once, ~1s), and writes solution.txt per
// instance. All search budgets are fixed node counts, so the output is deterministic: the wall
// clock is never read and nothing varies between runs.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Cube, moveName } from './cube.mjs';
import { initTables, solveBest } from './solver.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

initTables();
for (const id of readdirSync(I).sort()) {
  const text = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
  const cube = Cube.fromFacelets(text);
  mkdirSync(join(O, id), { recursive: true });
  let line = '';
  if (cube !== null) {
    const moves = solveBest(cube);
    if (moves !== null) line = moves.map(moveName).join(' ');
  }
  writeFileSync(join(O, id, 'solution.txt'), line + '\n');
}
