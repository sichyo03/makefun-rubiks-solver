// ParBreaker: a Kociemba two-phase Rubik's Cube solver, implemented fresh from the algorithm's
// known structure (Herbert Kociemba's two-phase algorithm). Phase 1 drives the cube into the
// subgroup G1 = <U, D, R2, F2, L2, B2> using the twist (2187), flip (2048) and FRtoBR slice
// (11880 = 495 combinations x 24 permutations) coordinates; phase 2 solves inside G1 using
// URFtoDLF (20160), URtoDF (20160, merged from URtoUL and UBtoDF, 336 each), the slice
// permutation (24) and corner parity. Move tables and BFS pruning tables are built at startup on
// typed arrays; the search is IDA* and is budgeted purely by node counts (never the clock), so
// runs are deterministic. On top of the plain two-phase search, solveBest() re-solves the cube
// from several whole-cube rotation views and from the inverse cube, keeping any strictly shorter
// verified solution.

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

  function phase2(state, maxDepth2, lastFace) {
    const urf = urfToDlfOf(state.cp);
    const urdf = urdfOf(state.ep);
    const s2 = sliceParts(state.ep).perm;
    const par = parityOf(state.cp);
    // Single bounded search (no iterative deepening): any solution within maxDepth2 beats the
    // incumbent, and the outer loop keeps tightening bestLen, so re-searching shallow depths
    // for the shortest phase 2 of this one path is not worth its nodes.
    const path = [];
    if (dfs2(urf, urdf, s2, par, maxDepth2, lastFace, path)) return path.slice();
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

  const lb1 = Math.max(pruneTwist[startSlice * 2187 + startTwist], pruneFlip[startSlice * 2048 + startFlip]);
  for (let d1 = lb1; d1 <= maxLength && d1 < bestLen; d1++) {
    dfs1(startTwist, startFlip, startSlice, d1, -1, []);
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

// ---------------------------------------------------------------- multi-view driver

export function solveBest(cube) {
  initTables();
  // Incumbent: an improving search (not first-solution) so the multi-view passes start from a
  // decent length. Node budgets are the only budget — never the clock — for determinism.
  const first = solve(cube, { maxLength: 22, nodes: 4000000 });
  let best = first.moves;
  if (best === null) {
    const retry = solve(cube, { maxLength: 24, first: true, nodes: 40000000 });
    best = retry.moves;
    if (best === null) return null;
  }
  for (let pass = 0; pass < 2; pass++) {
    let improved = false;
    for (const view of VIEWS) {
      for (const useInverse of [false, true]) {
        if (best.length <= 1) break;
        const base = useInverse ? inverseCube(cube) : cube;
        const target = rotateCube(base, view);
        if (target === null) continue;
        const res = solve(target, { maxLength: best.length - 1, nodes: 3000000 });
        if (res.moves === null) continue;
        let mapped = mapMovesBack(res.moves, view);
        if (useInverse) mapped = invertMoves(mapped);
        if (mapped.length < best.length && cube.clone().apply(mapped).isSolved()) {
          best = mapped;
          improved = true;
        }
      }
    }
    if (!improved) break;
  }
  return best;
}
