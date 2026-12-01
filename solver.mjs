// ParBreaker: a Kociemba two-phase Rubik's Cube solver, implemented fresh from the algorithm's
// known structure (Herbert Kociemba's two-phase algorithm). Phase 1 drives the cube into the
// subgroup G1 = <U, D, R2, F2, L2, B2> using the twist (2187), flip (2048) and FRtoBR slice
// (11880 = 495 combinations x 24 permutations) coordinates; phase 2 solves inside G1 using
// URFtoDLF (20160), URtoDF (20160, merged from URtoUL and UBtoDF, 336 each), the slice
// permutation (24) and corner parity. Move tables and BFS pruning tables are built at startup on
// typed arrays; the search is IDA* and is budgeted purely by node counts (never the clock), so
// runs are deterministic. On top of the plain two-phase search, solveBest() re-solves the cube
// from several whole-cube rotation views and from the inverse cube, keeping any strictly shorter
// verified solution; while the incumbent is still long it also tries short bound-ordered
// solves (children smallest pruning-bound first) from the identity view, and finally
// shortens any window of the solution that admits a shorter equivalent word. The driver
// in main.ts then spends deep rotated ordered passes (deepenRotated) on the longest
// solutions of the set (3M nodes per view for the longest, 2M for the second, 1.6M for
// the next few still at 18+ moves), where probes showed the deeper budgets cross the
// threshold at which long incumbents improve. Each deep solve picks its phase-1 ordering
// key from the target's start bounds (twist bound alone when it exceeds the flip bound,
// else the max of the two), which a per-solve win map showed keeps every max-key win and
// adds the twist-key-only ones at the same node budget.

import { Cube, FACES, CORNER_FACELET, EDGE_FACELET, CORNER_POS, EDGE_POS, FACE_NORMAL } from './cube.mjs';

// ---------------------------------------------------------------- combinatorics helpers

const Cnk = [];
for (let n = 0; n <= 12; n++) {
  Cnk.push(new Array(13).fill(0));
  Cnk[n][0] = 1;
  for (let k = 1; k <= n; k++) Cnk[n][k] = Cnk[n - 1][k - 1] + Cnk[n - 1][k];
}
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040];

// Rank of a sorted combination p[0] < p[1] < ... < p[k-1] drawn from 0..n-1.
function combRank(p) {
  let r = 0;
  for (let i = 0; i < p.length; i++) r += Cnk[p[i]][i + 1];
  return r;
}
function combUnrank(rank, k, n) {
  const p = new Array(k);
  for (let i = k - 1; i >= 0; i--) {
    let v = i;
    while (v + 1 < n && Cnk[v + 1][i + 1] <= rank) v++;
    p[i] = v;
    rank -= Cnk[v][i + 1];
  }
  return p;
}
// Rank of a permutation of 0..k-1 given in position order.
function permRank(vals) {
  let r = 0;
  for (let i = 0; i < vals.length; i++) {
    let smaller = 0;
    for (let j = i + 1; j < vals.length; j++) if (vals[j] < vals[i]) smaller++;
    r += smaller * FACT[vals.length - 1 - i];
  }
  return r;
}
function permUnrank(rank, k) {
  const avail = [];
  for (let i = 0; i < k; i++) avail.push(i);
  const out = new Array(k);
  for (let i = 0; i < k; i++) {
    const f = FACT[k - 1 - i];
    const idx = (rank / f) | 0;
    rank -= idx * f;
    out[i] = avail.splice(idx, 1)[0];
  }
  return out;
}

// ---------------------------------------------------------------- coordinates

function twistOf(co) {
  let v = 0;
  for (let i = 6; i >= 0; i--) v = v * 3 + co[i];
  return v;
}
function twistToCo(twist) {
  const co = new Array(8);
  let sum = 0;
  for (let i = 0; i < 7; i++) {
    co[i] = twist % 3;
    sum += co[i];
    twist = (twist / 3) | 0;
  }
  co[7] = (3 - (sum % 3)) % 3;
  return co;
}
function flipOf(eo) {
  let v = 0;
  for (let i = 10; i >= 0; i--) v = v * 2 + eo[i];
  return v;
}
function flipToEo(flip) {
  const eo = new Array(12);
  let sum = 0;
  for (let i = 0; i < 11; i++) {
    eo[i] = flip & 1;
    sum += eo[i];
    flip >>= 1;
  }
  eo[11] = sum & 1;
  return eo;
}
// Positions (sorted) of the slice edges FR, FL, BL, BR (cubies 8..11) plus their order.
function sliceParts(ep) {
  const pos = [];
  const vals = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) { pos.push(i); vals.push(ep[i] - 8); }
  return { comb: combRank(pos), perm: permRank(vals) };
}
function frToBrOf(ep) {
  const s = sliceParts(ep);
  return s.comb * 24 + s.perm;
}
function frToBrToEp(coord) {
  const comb = (coord / 24) | 0;
  const perm = coord % 24;
  const pos = combUnrank(comb, 4, 12);
  const vals = permUnrank(perm, 4);
  const ep = new Array(12);
  const used = new Array(12).fill(false);
  for (let i = 0; i < 4; i++) { ep[pos[i]] = 8 + vals[i]; used[pos[i]] = true; }
  let nxt = 0;
  for (let i = 0; i < 12; i++) if (!used[i]) ep[i] = nxt++;
  return ep;
}
// URFtoDLF: cubies 0..5 among the 8 corner positions (28 combinations x 720 permutations).
function urfToDlfOf(cp) {
  const pos = [];
  const vals = [];
  for (let i = 0; i < 8; i++) if (cp[i] < 6) { pos.push(i); vals.push(cp[i]); }
  return combRank(pos) * 720 + permRank(vals);
}
function urfToDlfToCp(coord) {
  const pos = combUnrank((coord / 720) | 0, 6, 8);
  const vals = permUnrank(coord % 720, 6);
  const cp = new Array(8);
  const used = new Array(8).fill(false);
  for (let i = 0; i < 6; i++) { cp[pos[i]] = vals[i]; used[pos[i]] = true; }
  let nxt = 6;
  for (let i = 0; i < 8; i++) if (!used[i]) cp[i] = nxt++;
  return cp;
}
// URtoUL: cubies 0,1,2 among the 8 UD edge positions (56 x 6 = 336). UBtoDF: cubies 3,4,5.
function threeEdgeOf(ep, base) {
  const pos = [];
  const vals = [];
  for (let i = 0; i < 8; i++) if (ep[i] >= base && ep[i] < base + 3) { pos.push(i); vals.push(ep[i] - base); }
  return combRank(pos) * 6 + permRank(vals);
}
function threeEdgeToEp(coord, base) {
  const pos = combUnrank((coord / 6) | 0, 3, 8);
  const vals = permUnrank(coord % 6, 3);
  const ep = new Array(12);
  const usedPos = new Array(8).fill(false);
  const usedCubie = new Array(8).fill(false);
  for (let i = 0; i < 3; i++) {
    ep[pos[i]] = base + vals[i];
    usedPos[pos[i]] = true;
    usedCubie[base + vals[i]] = true;
  }
  let nxt = 0;
  for (let i = 0; i < 8; i++) {
    if (usedPos[i]) continue;
    while (usedCubie[nxt]) nxt++;
    ep[i] = nxt;
    usedCubie[nxt] = true;
  }
  for (let i = 8; i < 12; i++) ep[i] = i;
  return ep;
}
function parityOf(cp) {
  let inv = 0;
  for (let i = 0; i < 8; i++) for (let j = i + 1; j < 8; j++) if (cp[j] < cp[i]) inv++;
  return inv & 1;
}

// ---------------------------------------------------------------- tables

const PHASE2_MOVES = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16]; // U U2 U' D D2 D' R2 F2 L2 B2
const SLICE_GOAL = 494; // combination rank of positions [8,9,10,11]

let twistMove, flipMove, frMove, sliceMove, slice2Move, urfMove, urdfMove, parityMove;
let pruneTwist, pruneFlip, pruneCorner, pruneEdge;
let mergeTable, urdfA, urdfB;
let tablesReady = false;

function bfsPrune(size, start, expand) {
  const dist = new Int8Array(size).fill(-1);
  const queue = new Int32Array(size);
  let head = 0;
  let tail = 0;
  dist[start] = 0;
  queue[tail++] = start;
  while (head < tail) {
    const cur = queue[head++];
    const d = dist[cur] + 1;
    expand(cur, (nxt) => {
      if (dist[nxt] < 0) {
        dist[nxt] = d;
        queue[tail++] = nxt;
      }
    });
  }
  return dist;
}

export function initTables() {
  if (tablesReady) return;
  tablesReady = true;

  twistMove = new Uint16Array(2187 * 18);
  for (let t = 0; t < 2187; t++) {
    const c = new Cube();
    c.co = twistToCo(t);
    for (let m = 0; m < 18; m++) twistMove[t * 18 + m] = twistOf(c.clone().turn(m).co);
  }
  flipMove = new Uint16Array(2048 * 18);
  for (let t = 0; t < 2048; t++) {
    const c = new Cube();
    c.eo = flipToEo(t);
    for (let m = 0; m < 18; m++) flipMove[t * 18 + m] = flipOf(c.clone().turn(m).eo);
  }
  frMove = new Uint16Array(11880 * 18);
  sliceMove = new Uint16Array(495 * 18);
  for (let t = 0; t < 11880; t++) {
    const c = new Cube();
    c.ep = frToBrToEp(t);
    for (let m = 0; m < 18; m++) {
      const nxt = frToBrOf(c.clone().turn(m).ep);
      frMove[t * 18 + m] = nxt;
      if (t % 24 === 0) sliceMove[((t / 24) | 0) * 18 + m] = (nxt / 24) | 0;
    }
  }
  slice2Move = new Uint8Array(24 * 18);
  for (let s = 0; s < 24; s++) {
    const c = new Cube();
    c.ep = frToBrToEp(SLICE_GOAL * 24 + s);
    for (const m of PHASE2_MOVES) slice2Move[s * 18 + m] = frToBrOf(c.clone().turn(m).ep) % 24;
  }
  urfMove = new Uint16Array(20160 * 18);
  for (let t = 0; t < 20160; t++) {
    const c = new Cube();
    c.cp = urfToDlfToCp(t);
    for (const m of PHASE2_MOVES) urfMove[t * 18 + m] = urfToDlfOf(c.clone().turn(m).cp);
  }
  const urtoulMove = new Uint16Array(336 * 18);
  const ubtodfMove = new Uint16Array(336 * 18);
  for (let t = 0; t < 336; t++) {
    const c1 = new Cube();
    c1.ep = threeEdgeToEp(t, 0);
    const c2 = new Cube();
    c2.ep = threeEdgeToEp(t, 3);
    for (const m of PHASE2_MOVES) {
      urtoulMove[t * 18 + m] = threeEdgeOf(c1.clone().turn(m).ep, 0);
      ubtodfMove[t * 18 + m] = threeEdgeOf(c2.clone().turn(m).ep, 3);
    }
  }
  // Merge URtoUL x UBtoDF into URtoDF (20160), -1 where the placements overlap.
  mergeTable = new Int32Array(336 * 336).fill(-1);
  urdfA = new Int32Array(20160);
  urdfB = new Int32Array(20160);
  for (let a = 0; a < 336; a++) {
    const posA = combUnrank((a / 6) | 0, 3, 8);
    const valA = permUnrank(a % 6, 3);
    for (let b = 0; b < 336; b++) {
      const posB = combUnrank((b / 6) | 0, 3, 8);
      const valB = permUnrank(b % 6, 3);
      const at = new Array(8).fill(-1);
      let ok = true;
      for (let i = 0; i < 3; i++) at[posA[i]] = valA[i];
      for (let i = 0; i < 3; i++) {
        if (at[posB[i]] !== -1) { ok = false; break; }
        at[posB[i]] = 3 + valB[i];
      }
      if (!ok) continue;
      const pos = [];
      const vals = [];
      for (let i = 0; i < 8; i++) if (at[i] !== -1) { pos.push(i); vals.push(at[i]); }
      const coord = combRank(pos) * 720 + permRank(vals);
      mergeTable[a * 336 + b] = coord;
      urdfA[coord] = a;
      urdfB[coord] = b;
    }
  }
  urdfMove = new Uint16Array(20160 * 18);
  for (let t = 0; t < 20160; t++) {
    const a = urdfA[t];
    const b = urdfB[t];
    for (const m of PHASE2_MOVES) urdfMove[t * 18 + m] = mergeTable[urtoulMove[a * 18 + m] * 336 + ubtodfMove[b * 18 + m]];
  }
  parityMove = new Uint8Array(18);
  for (let m = 0; m < 18; m++) parityMove[m] = parityOf(new Cube().turn(m).cp);

  pruneTwist = bfsPrune(495 * 2187, SLICE_GOAL * 2187, (cur, push) => {
    const slice = (cur / 2187) | 0;
    const twist = cur % 2187;
    for (let m = 0; m < 18; m++) push(sliceMove[slice * 18 + m] * 2187 + twistMove[twist * 18 + m]);
  });
  pruneFlip = bfsPrune(495 * 2048, SLICE_GOAL * 2048, (cur, push) => {
    const slice = (cur / 2048) | 0;
    const flip = cur % 2048;
    for (let m = 0; m < 18; m++) push(sliceMove[slice * 18 + m] * 2048 + flipMove[flip * 18 + m]);
  });
  pruneCorner = bfsPrune(24 * 20160 * 2, 0, (cur, push) => {
    const par = cur & 1;
    const rest = (cur / 2) | 0;
    const urf = rest % 20160;
    const s2 = (rest / 20160) | 0;
    for (const m of PHASE2_MOVES) push(((slice2Move[s2 * 18 + m] * 20160 + urfMove[urf * 18 + m]) * 2) + (par ^ parityMove[m]));
  });
  pruneEdge = bfsPrune(24 * 20160 * 2, 0, (cur, push) => {
    const par = cur & 1;
    const rest = (cur / 2) | 0;
    const urdf = rest % 20160;
    const s2 = (rest / 20160) | 0;
    for (const m of PHASE2_MOVES) push(((slice2Move[s2 * 18 + m] * 20160 + urdfMove[urdf * 18 + m]) * 2) + (par ^ parityMove[m]));
  });
}

// ---------------------------------------------------------------- search

function urdfOf(ep) {
  return mergeTable[threeEdgeOf(ep, 0) * 336 + threeEdgeOf(ep, 3)];
}

export function solve(cube, opts = {}) {
  initTables();
  const maxLength = opts.maxLength ?? 22;
  const nodeBudget = opts.nodes ?? 60000000;
  const firstOnly = opts.first === true;
  // Ordered mode (opts.ordered): children are tried smallest pruning-bound first (ties keep
  // move order) and children already over the remaining depth are dropped at the parent, so
  // the fixed node budget is spent on promising branches. Node counting is unchanged (one
  // per visited node at entry); ordering costs extra table lookups per expanded node, so it
  // is used only for short extra passes in solveBest, never for the main multi-view search.
  // The phase-1 sort key is the max of the two pruning bounds by default; with
  // opts.orderKey 'twist' children are sorted by the twist bound alone (the parent drop
  // still uses the max, so no hopeless child is kept). Measured deep wins split cleanly
  // by which bound dominates the target: twist-key-only wins appeared only where the
  // twist bound exceeds the flip bound, max-key-only wins only where it does not, so
  // deepenRotated picks the key per target from its start bounds (see there).
  const ordered = opts.ordered === true;
  const twistKey = opts.orderKey === 'twist';
  const ord1M = [];
  const ord1L = [];
  const ord2M = [];
  const ord2L = [];
  if (ordered) {
    for (let d = 0; d < 32; d++) {
      ord1M.push(new Int32Array(18));
      ord1L.push(new Int32Array(18));
      ord2M.push(new Int32Array(10));
      ord2L.push(new Int32Array(10));
    }
  }
  if (cube.isSolved()) return { moves: [], nodes: 0 };

  let nodes = 0;
  let aborted = false;
  let best = null;
  let bestLen = maxLength + 1;

  const startTwist = twistOf(cube.co);
  const startFlip = flipOf(cube.eo);
  const startSlice = sliceParts(cube.ep).comb;

  function dfs2(urf, urdf, s2, par, depthLeft, lastFace, path) {
    if (urf === 0 && urdf === 0 && s2 === 0 && par === 0) return true;
    if (depthLeft === 0) return false;
    nodes++;
    if (nodes > nodeBudget) { aborted = true; return false; }
    const lb = Math.max(
      pruneCorner[(s2 * 20160 + urf) * 2 + par],
      pruneEdge[(s2 * 20160 + urdf) * 2 + par],
    );
    if (lb > depthLeft) return false;
    for (const m of PHASE2_MOVES) {
      const face = (m / 3) | 0;
      if (face === lastFace || face === lastFace - 3) continue;
      path.push(m);
      if (dfs2(urfMove[urf * 18 + m], urdfMove[urdf * 18 + m], slice2Move[s2 * 18 + m], par ^ parityMove[m], depthLeft - 1, face, path)) return true;
      path.pop();
      if (aborted) return false;
    }
    return false;
  }

  function dfs2Ord(urf, urdf, s2, par, depthLeft, lastFace, path) {
    if (urf === 0 && urdf === 0 && s2 === 0 && par === 0) return true;
    if (depthLeft === 0) return false;
    nodes++;
    if (nodes > nodeBudget) { aborted = true; return false; }
    const lb = Math.max(
      pruneCorner[(s2 * 20160 + urf) * 2 + par],
      pruneEdge[(s2 * 20160 + urdf) * 2 + par],
    );
    if (lb > depthLeft) return false;
    const ms = ord2M[depthLeft];
    const ls = ord2L[depthLeft];
    let cnt = 0;
    for (const m of PHASE2_MOVES) {
      const face = (m / 3) | 0;
      if (face === lastFace || face === lastFace - 3) continue;
      const nurf = urfMove[urf * 18 + m];
      const nurdf = urdfMove[urdf * 18 + m];
      const ns2 = slice2Move[s2 * 18 + m];
      const npar = par ^ parityMove[m];
      const lbc = Math.max(
        pruneCorner[(ns2 * 20160 + nurf) * 2 + npar],
        pruneEdge[(ns2 * 20160 + nurdf) * 2 + npar],
      );
      if (lbc > depthLeft - 1) continue;
      let j = cnt;
      while (j > 0 && ls[j - 1] > lbc) { ls[j] = ls[j - 1]; ms[j] = ms[j - 1]; j--; }
      ls[j] = lbc;
      ms[j] = m;
      cnt++;
    }
    for (let i = 0; i < cnt; i++) {
      const m = ms[i];
      const face = (m / 3) | 0;
      path.push(m);
      if (dfs2Ord(urfMove[urf * 18 + m], urdfMove[urdf * 18 + m], slice2Move[s2 * 18 + m], par ^ parityMove[m], depthLeft - 1, face, path)) return true;
      path.pop();
      if (aborted) return false;
    }
    return false;
  }

  function phase2(state, maxDepth2, lastFace) {
    const urf = urfToDlfOf(state.cp);
    const urdf = urdfOf(state.ep);
    const s2 = sliceParts(state.ep).perm;
    const par = parityOf(state.cp);
    // Single bounded search (no iterative deepening): any solution within maxDepth2 beats the
    // incumbent, and the outer loop keeps tightening bestLen, so re-searching shallow depths
    // for the shortest phase 2 of this one path is not worth its nodes.
    const path = [];
    const ok = ordered
      ? dfs2Ord(urf, urdf, s2, par, maxDepth2, lastFace, path)
      : dfs2(urf, urdf, s2, par, maxDepth2, lastFace, path);
    if (ok) return path.slice();
    return null;
  }

  function dfs1(twist, flip, slice, depthLeft, lastFace, path1) {
    nodes++;
    if (nodes > nodeBudget) { aborted = true; return; }
    if (depthLeft === 0) {
      if (twist === 0 && flip === 0 && slice === SLICE_GOAL) {
        const maxD2 = bestLen - 1 - path1.length;
        if (maxD2 < 0) return;
        const state = cube.clone().apply(path1);
        const sol2 = phase2(state, maxD2, lastFace);
        if (sol2 !== null) {
          const total = path1.concat(sol2);
          if (total.length < bestLen) {
            best = total;
            bestLen = total.length;
          }
        }
      }
      return;
    }
    if (twist === 0 && flip === 0 && slice === SLICE_GOAL) return; // reached G1 early; a smaller phase-1 depth covers it
    const lb = Math.max(pruneTwist[slice * 2187 + twist], pruneFlip[slice * 2048 + flip]);
    if (lb > depthLeft) return;
    for (let m = 0; m < 18; m++) {
      const face = (m / 3) | 0;
      if (face === lastFace || face === lastFace - 3) continue;
      path1.push(m);
      dfs1(twistMove[twist * 18 + m], flipMove[flip * 18 + m], sliceMove[slice * 18 + m], depthLeft - 1, face, path1);
      path1.pop();
      if (aborted) return;
      if (firstOnly && best !== null) return;
    }
  }

  function dfs1Ord(twist, flip, slice, depthLeft, lastFace, path1) {
    nodes++;
    if (nodes > nodeBudget) { aborted = true; return; }
    if (depthLeft === 0) {
      if (twist === 0 && flip === 0 && slice === SLICE_GOAL) {
        const maxD2 = bestLen - 1 - path1.length;
        if (maxD2 < 0) return;
        const state = cube.clone().apply(path1);
        const sol2 = phase2(state, maxD2, lastFace);
        if (sol2 !== null) {
          const total = path1.concat(sol2);
          if (total.length < bestLen) {
            best = total;
            bestLen = total.length;
          }
        }
      }
      return;
    }
    if (twist === 0 && flip === 0 && slice === SLICE_GOAL) return; // reached G1 early; a smaller phase-1 depth covers it
    const lb = Math.max(pruneTwist[slice * 2187 + twist], pruneFlip[slice * 2048 + flip]);
    if (lb > depthLeft) return;
    const ms = ord1M[depthLeft];
    const ls = ord1L[depthLeft];
    let cnt = 0;
    for (let m = 0; m < 18; m++) {
      const face = (m / 3) | 0;
      if (face === lastFace || face === lastFace - 3) continue;
      const nt = twistMove[twist * 18 + m];
      const nf = flipMove[flip * 18 + m];
      const ns = sliceMove[slice * 18 + m];
      const lbT = pruneTwist[ns * 2187 + nt];
      const lbF = pruneFlip[ns * 2048 + nf];
      const lbM = lbT > lbF ? lbT : lbF;
      if (lbM > depthLeft - 1) continue;
      const lbc = twistKey ? lbT : lbM;
      let j = cnt;
      while (j > 0 && ls[j - 1] > lbc) { ls[j] = ls[j - 1]; ms[j] = ms[j - 1]; j--; }
      ls[j] = lbc;
      ms[j] = m;
      cnt++;
    }
    for (let i = 0; i < cnt; i++) {
      const m = ms[i];
      const face = (m / 3) | 0;
      path1.push(m);
      dfs1Ord(twistMove[twist * 18 + m], flipMove[flip * 18 + m], sliceMove[slice * 18 + m], depthLeft - 1, face, path1);
      path1.pop();
      if (aborted) return;
      if (firstOnly && best !== null) return;
    }
  }

  const lb1 = Math.max(pruneTwist[startSlice * 2187 + startTwist], pruneFlip[startSlice * 2048 + startFlip]);
  for (let d1 = lb1; d1 <= maxLength && d1 < bestLen; d1++) {
    if (ordered) dfs1Ord(startTwist, startFlip, startSlice, d1, -1, []);
    else dfs1(startTwist, startFlip, startSlice, d1, -1, []);
    if (aborted) break;
    if (firstOnly && best !== null) break;
  }
  return { moves: best, nodes };
}

// ---------------------------------------------------------------- inverse cube and rotations

export function inverseCube(c) {
  const inv = new Cube();
  for (let i = 0; i < 8; i++) {
    inv.cp[c.cp[i]] = i;
    inv.co[c.cp[i]] = (3 - c.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    inv.ep[c.ep[i]] = i;
    inv.eo[c.ep[i]] = c.eo[i];
  }
  return inv;
}

export function invertMoves(moves) {
  const out = [];
  for (let i = moves.length - 1; i >= 0; i--) {
    const m = moves[i];
    const p = m % 3;
    out.push(((m / 3) | 0) * 3 + (p === 1 ? 1 : 2 - p));
  }
  return out;
}

// Facelet geometry: each of the 54 facelets has a cubie position and an outward normal.
const FACELET_POS = new Array(54);
const FACELET_NOR = new Array(54);
const FACELET_LOOKUP = new Map();
{
  for (let f = 0; f < 6; f++) {
    FACELET_POS[9 * f + 4] = FACE_NORMAL[f];
    FACELET_NOR[9 * f + 4] = FACE_NORMAL[f];
  }
  for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++) {
    const idx = CORNER_FACELET[i][n];
    FACELET_POS[idx] = CORNER_POS[i];
    FACELET_NOR[idx] = FACE_NORMAL[(idx / 9) | 0];
  }
  for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++) {
    const idx = EDGE_FACELET[i][n];
    FACELET_POS[idx] = EDGE_POS[i];
    FACELET_NOR[idx] = FACE_NORMAL[(idx / 9) | 0];
  }
  for (let i = 0; i < 54; i++) FACELET_LOOKUP.set(FACELET_POS[i].join(',') + '|' + FACELET_NOR[i].join(','), i);
}

function faceOfNormal(n) {
  for (let f = 0; f < 6; f++) {
    const fn = FACE_NORMAL[f];
    if (fn[0] === n[0] && fn[1] === n[1] && fn[2] === n[2]) return f;
  }
  return -1;
}

// Whole-cube rotations as maps on (x, y, z) with x = R+, y = U+, z = F+.
const ROTATIONS = [
  ([x, y, z]) => [x, y, z],        // identity
  ([x, y, z]) => [x, -z, y],       // about the R-L axis
  ([x, y, z]) => [-y, x, z],       // about the F-B axis
  ([x, y, z]) => [z, y, -x],       // about the U-D axis
];

const VIEWS = ROTATIONS.map((rot) => {
  // invFace[f'] = the original face whose normal the rotation sends to face f's normal.
  const invFace = new Array(6);
  for (let f = 0; f < 6; f++) invFace[faceOfNormal(rot(FACE_NORMAL[f]))] = f;
  return { rot, invFace };
});

function rotateCube(cube, view) {
  const s = cube.toFacelets();
  const rename = {};
  for (let f = 0; f < 6; f++) rename[FACES[f]] = FACES[faceOfNormal(view.rot(FACE_NORMAL[f]))];
  const out = new Array(54);
  for (let i = 0; i < 54; i++) {
    const p = view.rot(FACELET_POS[i]);
    const n = view.rot(FACELET_NOR[i]);
    out[FACELET_LOOKUP.get(p.join(',') + '|' + n.join(','))] = rename[s[i]];
  }
  return Cube.fromFacelets(out.join(''));
}

function mapMovesBack(moves, view) {
  return moves.map((m) => view.invFace[(m / 3) | 0] * 3 + (m % 3));
}

// ---------------------------------------------------------------- window shortening

// Post-processing: a window of w consecutive moves has the same group effect as any shorter
// word for the same permutation. For each window, build the cube that window alone produces
// from solved, ask the two-phase search for a strictly shorter solution to that cube, and
// invert it back to a shorter word with the identical effect. Windows are tried largest
// first; every replacement is verified against the original cube before it is accepted.
// Budgets are fixed node counts, so the pass is deterministic. Each window search runs at
// 150k nodes: measured over the practice set plus four simulated 10-cube sets (50 cubes),
// 150k kept every solveBest and final length of the earlier 200k budget (window searches
// complete well under budget on nearly every window, so the extra nodes only ever bought
// exhaustive no-find proofs) while spending less solveBest time; 100k lost a real window
// find (one simulated cube's solveBest length regressed 19 to 20), so the threshold sits
// between 100k and 150k.
function shortenWindows(cube, moves) {
  let cur = moves.slice();
  for (let w = 11; w >= 6; w--) {
    let i = 0;
    while (i + w <= cur.length) {
      const win = cur.slice(i, i + w);
      const target = new Cube().apply(win);
      if (target.isSolved()) {
        cur = cur.slice(0, i).concat(cur.slice(i + w));
        continue;
      }
      const res = solve(target, { maxLength: w - 1, first: true, nodes: 150000 });
      if (res.moves !== null && res.moves.length < w) {
        const shorter = invertMoves(res.moves);
        if (new Cube().apply(shorter).toFacelets() === target.toFacelets()) {
          const cand = cur.slice(0, i).concat(shorter, cur.slice(i + w));
          if (cube.clone().apply(cand).isSolved()) {
            cur = cand;
            continue;
          }
        }
      }
      i++;
    }
  }
  return cur;
}

// ---------------------------------------------------------------- multi-view driver

export function solveBest(cube) {
  initTables();
  // Incumbent: a first-solution search, so the multi-view passes start from a valid length
  // without spending the full budget improving it — measured on the practice set and a
  // 20-cube random sample, an improving incumbent changed no final length (the views and
  // ordered extras below do that work) but cost ~5% more time. Node budgets are the only
  // budget — never the clock — for determinism.
  const first = solve(cube, { maxLength: 22, first: true, nodes: 4000000 });
  let best = first.moves;
  if (best === null) {
    const retry = solve(cube, { maxLength: 24, first: true, nodes: 40000000 });
    best = retry.moves;
    if (best === null) return null;
  }
  // One pass over the views is enough: a second pass (re-trying every view at the tightened
  // bound after an improvement) never changed any length on the practice set or on a
  // 20-cube random sample when measured, because the bound-ordered extra below and the
  // driver's deep rotated phase cover the same ground more cheaply. Dropping it keeps
  // every length and buys runtime margin against the 60s wall. Each view runs at 1.75M
  // nodes: measured over the practice set plus four simulated 10-cube sets (50 cubes),
  // 1.75M kept every solveBest and final length of the earlier 2M budget (1.5M regressed
  // practice i005 from 17 to 18, so the threshold sits between 1.5M and 1.75M) while
  // spending less solveBest time. Views are tried in reverse order (last rotation and
  // inverse first): every view search exhausts its node budget, so trial order decides
  // which bound each view faces, and measured over the same 50 cubes the reverse order
  // kept every solveBest and final length of the forward order and shortened one
  // simulated cube by a move (19 to 18) at identical node budgets.
  for (let vi = VIEWS.length - 1; vi >= 0; vi--) {
    const view = VIEWS[vi];
    for (const useInverse of [true, false]) {
      if (best.length <= 1) break;
      const base = useInverse ? inverseCube(cube) : cube;
      const target = rotateCube(base, view);
      if (target === null) continue;
      const res = solve(target, { maxLength: best.length - 1, nodes: 1750000 });
      if (res.moves === null) continue;
      let mapped = mapMovesBack(res.moves, view);
      if (useInverse) mapped = invertMoves(mapped);
      if (mapped.length < best.length && cube.clone().apply(mapped).isSolved()) {
        best = mapped;
      }
    }
  }
  // Ordered extra: two short bound-ordered solves (cube and inverse, identity view only) at
  // a small node budget. Bound ordering spends its budget on promising branches and finds
  // shorter solutions the unordered views miss, but costs several times more per node, so it
  // runs only while the incumbent is still long (>= 19) and only ever replaces it with a
  // verified strictly shorter solution. The gate sits at 19 rather than 18 because measured
  // identity ordered solves at exactly 18 moves found nothing (0/8 at 2M nodes in an earlier
  // probe, twice this budget), and a full-pipeline comparison over the practice set plus four
  // simulated 10-cube sets (50 cubes) showed the 19 gate keeping every solveBest and final
  // length of the 18 gate while spending less solveBest time; the driver's deep phase still
  // covers 18-move incumbents at larger rotated budgets.
  if (best.length >= 19) {
    for (const useInverse of [false, true]) {
      if (best.length <= 1) break;
      const target = useInverse ? inverseCube(cube) : cube;
      const res = solve(target, { maxLength: best.length - 1, nodes: 1000000, ordered: true });
      if (res.moves === null) continue;
      const mapped = useInverse ? invertMoves(res.moves) : res.moves;
      if (mapped.length < best.length && cube.clone().apply(mapped).isSolved()) {
        best = mapped;
      }
    }
  }
  // Rotated and deeper identity ordered solves used to run here (rotated views at 500k
  // nodes for incumbents >= 19, then identity at 2M). Measured probes showed the shallow
  // 500k rotated budget sits below the threshold where long incumbents improve (practice
  // i003 needs 1.5M nodes from one rotated view to drop from 18 to 16; i004 needs 3M to
  // drop from 20 to 15), so that work moved to the driver's deep phase in main.ts, which
  // spends deepenRotated on the longest solutions of the set at 1.6M-3M nodes per view.
  // Dropping the in-solveBest rotated and final-identity passes funds the deeper driver
  // passes: on the practice set and a 20-cube random sample every length the dropped
  // passes found was recovered by the deep phase, with no regressions.
  return shortenWindows(cube, best);
}

// Deep rotated ordered pass for a single cube: measured probes showed a shallow rotated
// budget (500k nodes per view) sits below the threshold where long incumbents improve
// (practice i003 needs 1.5M nodes from one rotated view to drop from 18 to 16; i004 needs
// 3M to drop from 20 to 15; i007 needs 2M to drop from 20 to 19). Running every view at
// 3M for every long cube would not fit the 60s wall, so this deeper pass is exported for
// the driver in main.ts to spend on the longest solutions of the set (3M nodes per view
// for the longest, 2M for the second, 1.6M for the next few still at 18+ moves). It tries
// the three non-identity rotation views (cube and inverse) at the given ordered node
// budget each with the bound tightened to the incumbent, keeping only verified strictly
// shorter solutions, then shortens windows again if the word changed (an unchanged input
// is already window-shortened by solveBest, so re-running the window pass would repeat
// the same deterministic searches for the same result). After a gain of at least two moves
// from one view it stops trying further views (measured later views at the tightened bound
// found nothing after such a large gain, while a one-move gain can be followed by a second
// one-move gain from a later view, so small gains keep searching). Fixed node budgets only,
// so it is deterministic and can only shorten its input.
export function deepenRotated(cube, best, nodes = 3000000) {
  initTables();
  if (best === null || best.length <= 1) return best;
  let improved = false;
  // Early exit after a large first improvement: each ordered solve already searches for the
  // shortest solution it can find within its node budget (improving mode), so a winning view
  // that gains at least two moves typically delivers its full gain in one solve (measured:
  // practice i004 gains five moves from its first view and i003 gains two from its third,
  // and every later view at the tightened bound found nothing while still exhausting its
  // full budget). Stopping after such a large gain therefore keeps the same lengths on the
  // measured sets and saves the remaining views' budgets, which is pure runtime margin
  // against the 60s wall. A one-move gain does not stop the pass: a random-sample cube was
  // measured gaining one move from an early view and a second move from a later view, so
  // small gains keep trying the remaining views at the tightened bound exactly as before.
  // Cubes with no improving view are unaffected (all views are still tried), so the
  // worst-case cost is unchanged.
  outer:
  for (let vi = 1; vi < VIEWS.length; vi++) {
    for (const useInverse of [false, true]) {
      if (best.length <= 1) break outer;
      const base = useInverse ? inverseCube(cube) : cube;
      const target = rotateCube(base, VIEWS[vi]);
      if (target === null) continue;
      // Per-target ordering key: sort phase-1 children by the twist bound alone when the
      // target's twist bound exceeds its flip bound, else by the max of the two (the
      // shipped key). A per-solve win map over the practice set and two simulated
      // 10-cube sets (independent ordered solves at each cube's shipped deep budget)
      // showed twist-key-only wins only on targets with twist bound above flip bound
      // and max-key-only wins only on targets without, with every shared win identical
      // under both keys; choosing by the start bounds therefore keeps the shipped wins
      // and adds the twist-key ones at the same node budget. The choice depends only
      // on the target's coordinates, so the pass stays deterministic.
      const tSlice = sliceParts(target.ep).comb;
      const tLbT = pruneTwist[tSlice * 2187 + twistOf(target.co)];
      const tLbF = pruneFlip[tSlice * 2048 + flipOf(target.eo)];
      const res = solve(target, { maxLength: best.length - 1, nodes, ordered: true, orderKey: tLbT > tLbF ? 'twist' : 'max' });
      if (res.moves === null) continue;
      let mapped = mapMovesBack(res.moves, VIEWS[vi]);
      if (useInverse) mapped = invertMoves(mapped);
      if (mapped.length < best.length && cube.clone().apply(mapped).isSolved()) {
        const gain = best.length - mapped.length;
        best = mapped;
        improved = true;
        if (gain >= 2) break outer;
      }
    }
  }
  return improved ? shortenWindows(cube, best) : best;
}
