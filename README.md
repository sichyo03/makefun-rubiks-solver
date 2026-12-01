# ParBreaker — Rubik's Cube Solver
[![make.fun · rubiks-cube-solver-01-run-20261129](https://make.fun/badge/rubiks-cube-solver-01-run-20261129.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/sichyo03/makefun-rubiks-solver/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/sichyo03/makefun-rubiks-solver/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)

ParBreaker is a Kociemba two-phase solver for the 3x3x3 cube, written from scratch in plain
JavaScript (run by Node 22 as `main.ts`). Phase 1 drives the cube into the subgroup
G1 = <U, D, R2, F2, L2, B2> using twist, flip and FRtoBR-slice coordinates; phase 2 finishes
inside G1 with URFtoDLF, URtoDF (merged from URtoUL and UBtoDF), slice-permutation and
corner-parity coordinates. Move and pruning tables are generated at startup on typed arrays, the
search is IDA* budgeted purely by node counts (never the clock), and each cube is then re-solved
from four whole-cube rotation views and from its inverse, keeping any strictly shorter solution
that verifies against the cubie model. While a solution is still long, short bound-ordered solves
(children tried smallest pruning-bound first) from the cube and its inverse look for improvements
the plain views miss, and any window of the final solution that admits a shorter equivalent word
is shortened. The longest solutions of the set then each get one deep rotated ordered pass at a
larger node budget, handed out in ranked order to the solutions still at 18+ moves (3M nodes
per view for the first, 2M for the second, 1.6M for up to five more), where deeper budgets cross the threshold at which long incumbents
improve; a deep pass that gains at least two moves from one view stops there, since later views
at the tightened bound were measured to find nothing after such a large gain. Each deep solve
orders its phase-1 children by the twist bound alone when the target's twist bound exceeds its
flip bound, and by the max of the two otherwise — a per-solve win map showed the two keys win
on disjoint targets split exactly by that comparison, so the per-target choice keeps both sets
of wins at the same node budget.
Fully deterministic: same input, same output, byte for byte.

Built for the make.fun "Build the best Rubik's Cube solver" bounty — https://make.fun/bounty/rubiks-cube-solver-01-run-20261129 — referral: https://make.fun/r/p3gwn12d
