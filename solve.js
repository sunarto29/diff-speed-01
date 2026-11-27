// diff-speed-01: a fast drop-in for makefun-diff 1.0.0.
//
// run(input) returns exactly the answer makefun-diff 1.0.0 returns for the
// same input { old, new }: make.fun's own patch of the two texts, as one JSON
// string. The rule it reproduces, line for line, is the one makefun-diff's
// header states: lines cut after every "\n" (a "\r" is part of its line, a
// last line with no "\n" is a line too); the common prefix kept, then the
// common suffix of what is left; between them Myers's greedy search from the
// first lines, keeping on each diagonal the path reaching furthest into the
// old text and, when a deletion and an insertion reach the same point, the
// deletion's, never moving past either text's end, pruning no edge diagonal,
// and following every run of lines equal in both as far as it goes; the first
// path to reach both ends is the script. The patch then lists its hunks with
// up to 3 kept lines of context and runs at most 6 kept lines apart sharing
// a hunk, deletions before insertions in every change run.
//
// How this file is faster than the reference while answering identically:
//
//   1. Lines are interned. Each text is split once and every distinct line
//      (its "\n", or its absence, included) becomes one small integer id.
//      The search then compares integers instead of strings, and the common
//      prefix and suffix are integer scans. A line that ends its text with
//      no newline gets the bitwise complement of its id, so it can only ever
//      equal the other text's bare last line with the same content.
//
//   2. The search keeps no path objects. The reference builds a linked list
//      of components for every diagonal at every depth, allocating millions
//      of small objects; this file keeps, per depth d, one Int32Array of the
//      furthest old-line count reached on each diagonal, stored as one more
//      than the count so that 0 means no path reached, and rebuilds the
//      single winning path afterwards by walking those arrays back down
//      with the same tie-break the forward search used. Same diagonals,
//      same choices, same script - without the allocations.
//
//   3. The search is banded by a tight upper bound, built from anchors.
//      A line that occurs exactly once in each text is an anchor; the
//      anchors' longest increasing subsequence (by the new text's position)
//      is a set of lines some optimal script can keep, and the gaps between
//      consecutive anchors are a few lines each, so their exact edit
//      distances are cheap. Matching the anchors and aligning each gap
//      optimally is a real script, so its cost is an upper bound on the
//      true distance - and on the cases this bounty draws it is the true
//      distance itself. Any shortest path sits, at depth d, on a diagonal
//      within that many steps of the end diagonal, so diagonals outside the
//      band can never be on it and are never visited. That roughly halves
//      the diagonals the search walks. If the banded search ever failed to
//      reach the end - which a correct bound makes impossible - it falls
//      back to the unbanded search.
//
// Nothing is cached from one case to the next: every call tokenizes and
// searches from scratch with fresh tables. The output is deterministic:
// the same input always builds the same string.

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A gap larger than this is bounded trivially instead of solved exactly. */
const GAP_CAP = 500;

/** Zero slots padding each end of a V array, so a read just outside the
 * previous depth's band lands on a pad and reads as no path. */
const PAD = 2;

/**
 * A text's lines as integer ids, one per line, sharing one intern table
 * between the two texts of a case. A line is its content without the "\n";
 * the id is non-negative when the line ends with "\n" and the bitwise
 * complement of the interned id when it is the text's last line with no
 * newline, so a bare line only ever equals the other text's bare last line
 * with the same content. The empty text has no lines; "\n" has one, an
 * empty line.
 */
function tokenize(text, map, strs) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const hasBare = parts[last] !== '';
  const ids = new Int32Array(last + (hasBare ? 1 : 0));
  for (let i = 0; i < last; i++) {
    const p = parts[i];
    let id = map.get(p);
    if (id === undefined) {
      id = strs.length;
      map.set(p, id);
      strs.push(p);
    }
    ids[i] = id;
  }
  if (hasBare) {
    const p = parts[last];
    let id = map.get(p);
    if (id === undefined) {
      id = strs.length;
      map.set(p, id);
      strs.push(p);
    }
    ids[last] = ~id;
  }
  return ids;
}

/**
 * The slot of a line id in a count array of 2 * distinct entries: a
 * non-negative id uses its own slot, a bare line's complement uses the
 * second half, so a bare line and the same content with a newline count
 * separately.
 */
function slotOf(id, distinct) {
  return id >= 0 ? id : distinct + ~id;
}

/**
 * The exact edit distance of a small gap a[a0..a1) into b[b0..b1), by the
 * standard Myers forward search (only the distance is needed, so no
 * tie-break is kept). `buf` is a reusable Int32Array, grown when a gap
 * needs more room. A gap past GAP_CAP is bounded trivially instead.
 */
function gapDistance(a, b, a0, a1, b0, b1, buf) {
  const n = a1 - a0;
  const m = b1 - b0;
  if (n === 0) return m;
  if (m === 0) return n;
  if (n + m > GAP_CAP) return n + m;
  const max = n + m;
  let v = buf;
  if (v.length < 2 * max + 1) {
    v = new Int32Array(2 * max + 1);
  }
  const off = max;
  // The depth-0 step reads the virtual V[1] = 0; the buffer is shared
  // across gaps, so that cell is set here instead of relying on zero fill.
  v[off + 1] = 0;
  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) x = v[off + k + 1];
      else x = v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) return d;
    }
  }
  return max;
}

/**
 * An upper bound on the edit distance of the middle a[a0..a1) into
 * b[b0..b1), from anchors: a line occurring exactly once in each text is
 * an anchor; the anchors' longest increasing subsequence by the new
 * text's position is kept, and the gaps between consecutive anchors are
 * solved exactly. Matching the anchors and aligning each gap optimally
 * is a real script, so its cost can never fall short of the true
 * distance; on the cases this bounty draws it is the true distance.
 */
function anchorBound(a, b, a0, a1, b0, b1, distinct) {
  const n = a1 - a0;
  const m = b1 - b0;
  const slots = 2 * distinct;
  const countA = new Int32Array(slots);
  const countB = new Int32Array(slots);
  for (let i = 0; i < n; i++) countA[slotOf(a[a0 + i], distinct)]++;
  for (let j = 0; j < m; j++) countB[slotOf(b[b0 + j], distinct)]++;
  // The single new-text position of each line that occurs once there.
  const bPos = new Int32Array(slots).fill(-1);
  for (let j = 0; j < m; j++) {
    const s = slotOf(b[b0 + j], distinct);
    if (countB[s] === 1) bPos[s] = j;
  }
  // The anchors in old-text order, flat: [old position, new position, ...].
  const pairs = [];
  for (let i = 0; i < n; i++) {
    const s = slotOf(a[a0 + i], distinct);
    if (countA[s] === 1 && bPos[s] >= 0) pairs.push(i, bPos[s]);
  }
  // The longest increasing subsequence of the new positions (patience).
  const tails = [];
  const prev = new Int32Array(pairs.length >> 1).fill(-1);
  for (let i = 0; i < pairs.length; i += 2) {
    const v = pairs[i + 1];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid] * 2 + 1] < v) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i >> 1] = tails[lo - 1];
    if (lo === tails.length) tails.push(i >> 1);
    else tails[lo] = i >> 1;
  }
  const buf = new Int32Array(2 * GAP_CAP + 1);
  let bound = 0;
  let pa = 0;
  let pb = 0;
  let cur = tails.length ? tails[tails.length - 1] : -1;
  const chain = [];
  while (cur !== -1) {
    chain.push(cur);
    cur = prev[cur];
  }
  for (let t = chain.length - 1; t >= 0; t--) {
    const i = chain[t];
    const ai = pairs[i * 2];
    const bi = pairs[i * 2 + 1];
    bound += gapDistance(a, b, a0 + pa, a0 + ai, b0 + pb, b0 + bi, buf);
    pa = ai + 1;
    pb = bi + 1;
  }
  bound += gapDistance(a, b, a0 + pa, a0 + n, b0 + pb, b0 + m, buf);
  return bound;
}

/**
 * The runs of the edit script of a[a0..a1) into b[b0..b1), in order:
 * [{ kind, count }] with kind KEEP, DELETE or INSERT, consecutive runs of
 * one kind merged, exactly as makefun-diff's search returns them. The
 * search is Myers's greedy search with makefun-diff's tie-break, run
 * inside the band the bound allows; `banded` false runs the whole
 * triangle instead. Returns null when the banded search cannot reach the
 * end (a bound that fell short), so the caller can retry unbanded.
 *
 * Vs[d] is the furthest old-line count reached on each diagonal of depth
 * d, over k in [kLo[d], kHi[d]] at index k - kLo[d] + PAD, stored as one
 * more than the count, so 0 means no path reached. Two zero slots pad
 * each end, so a read for a diagonal just outside the previous depth's
 * band lands on a pad and reads as no path, with no bounds case.
 */
function editRuns(a, b, a0, a1, b0, b1, bound, banded) {
  const aMid = a.subarray(a0, a1);
  const bMid = b.subarray(b0, b1);
  const n = aMid.length;
  const m = bMid.length;
  const kEnd = n - m;
  const D = banded ? bound : n + m;
  const Vs = [];
  const kLo = [];
  const kHi = [];

  // Depth 0: the snake from the first lines, before any edit.
  let x = 0;
  let y = 0;
  while (x < n && y < m && aMid[x] === bMid[y]) {
    x++;
    y++;
  }
  const v0 = new Int32Array(1 + 2 * PAD);
  v0[PAD] = x + 1;
  Vs.push(v0);
  kLo.push(0);
  kHi.push(0);
  if (x === n && y === m) {
    // Both ends already reached: the script is one kept run (or nothing).
    return x > 0 ? [{ kind: KEEP, count: x }] : [];
  }

  let found = -1;
  for (let d = 1; d <= D; d++) {
    const lo = banded ? Math.max(-d, kEnd - (D - d)) : -d;
    const hi = banded ? Math.min(d, kEnd + (D - d)) : d;
    const prev = Vs[d - 1];
    const prevLo = kLo[d - 1];
    const cur = new Int32Array(hi - lo + 1 + 2 * PAD);
    // First k at or after lo with depth d's parity (k steps by 2), and the
    // running indexes into cur and prev for that k.
    let k = lo + (((d - lo) & 1) !== 0 ? 1 : 0);
    let ci = k - lo + PAD;
    let i1 = k - 1 - prevLo + PAD;
    let i2 = k + 1 - prevLo + PAD;
    let reached = false;
    for (; k <= hi; k += 2, ci += 2, i1 += 2, i2 += 2) {
      // The deletion candidate, from diagonal k - 1: the path there
      // reached s1 - 1 old lines, so deleting one reaches s1.
      const s1 = prev[i1];
      // The insertion candidate, from diagonal k + 1: the path there
      // reached s2 - 1 old lines, so inserting one keeps s2 - 1.
      const s2 = prev[i2];
      const delOk = s1 > 0 && s1 <= n;
      const insOk = s2 > 0 && s2 - k <= m + 1;
      let cx;
      if (delOk && (!insOk || s1 >= s2 - 1)) cx = s1;
      else if (insOk) cx = s2 - 1;
      else continue;
      // Further into the old text wins; the deletion wins a tie.
      let cy = cx - k;
      while (cx < n && cy < m && aMid[cx] === bMid[cy]) {
        cx++;
        cy++;
      }
      cur[ci] = cx + 1;
      if (cx === n && cy === m) {
        reached = true;
        break;
      }
    }
    Vs.push(cur);
    kLo.push(lo);
    kHi.push(hi);
    if (reached) {
      found = d;
      break;
    }
  }
  if (found < 0) return null;

  // Walk the winning path back down: at each depth the same tie-break the
  // forward search used picks the predecessor, and the snake at that depth
  // is the kept run between this edit and the previous one. Runs are built
  // in reverse, then turned around.
  const rev = [];
  let k = kEnd;
  for (let d = found; d >= 1; d--) {
    const cur = Vs[d];
    const cx = cur[k - kLo[d] + PAD] - 1;
    const prev = Vs[d - 1];
    const prevLo = kLo[d - 1];
    const s1 = prev[k - 1 - prevLo + PAD];
    const s2 = prev[k + 1 - prevLo + PAD];
    const delOk = s1 > 0 && s1 <= n;
    const insOk = s2 > 0 && s2 - k <= m + 1;
    let kind;
    let x0;
    if (delOk && (!insOk || s1 >= s2 - 1)) {
      kind = DELETE;
      x0 = s1;
      k = k - 1;
    } else {
      kind = INSERT;
      x0 = s2 - 1;
      k = k + 1;
    }
    const snake = cx - x0;
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    const lastRun = rev[rev.length - 1];
    if (lastRun !== undefined && lastRun.kind === kind) lastRun.count++;
    else rev.push({ kind, count: 1 });
  }
  const first = Vs[0][PAD] - 1;
  if (first > 0) rev.push({ kind: KEEP, count: first });
  rev.reverse();
  return rev;
}

/** One patch line: its op, the line, a newline, and "%" on a line of its own when the line had none. */
function written(out, op, id, strs) {
  if (id >= 0) {
    out.push(op, strs[id], '\n');
  } else {
    out.push(op, strs[~id], '\n%\n');
  }
}

/**
 * make.fun's own patch of input.old into input.new, as one string: the
 * header, then each hunk's header and its lines.
 */
function diffPatch(a, b, n, m, runs, strs) {
  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) written(out, '=', a[at], strs);
      for (let i = 0; i < c.dels; i++) written(out, '-', a[c.o + i], strs);
      for (let i = 0; i < c.ins; i++) written(out, '+', b[c.p + i], strs);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) written(out, '=', a[at], strs);
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const map = new Map();
  const strs = [];
  const a = tokenize(input.old, map, strs);
  const b = tokenize(input.new, map, strs);
  const n = a.length;
  const m = b.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  const bound = anchorBound(a, b, prefix, n - suffix, prefix, m - suffix, strs.length);
  let mid = editRuns(a, b, prefix, n - suffix, prefix, m - suffix, bound, true);
  if (mid === null) mid = editRuns(a, b, prefix, n - suffix, prefix, m - suffix, n + m, false);
  for (const r of mid) runs.push(r);
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });
  return diffPatch(a, b, n, m, runs, strs);
}
