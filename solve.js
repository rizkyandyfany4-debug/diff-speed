// Diff two texts faster: a faster drop-in for makefun-diff 1.0.0.
//
// run(input) returns makefun-diff 1.0.0's own patch of input { old, new }, two
// texts, as one string. The rule it follows, in short: a text is cut after
// every "\n" (the only separator; a "\r" is part of its line) and a last line
// with no "\n" is a line too; two lines are equal only when they are the same
// code units, newline or its absence included. The common prefix of lines is
// kept, then the common suffix of the lines left; between them Myers's greedy
// search from the first lines, which keeps on each diagonal the path reaching
// furthest into the old text and, when a deletion and an insertion reach the
// same point, the deletion's, never moves past either text's end, prunes no
// edge diagonal, and follows every run of lines equal in both as far as it
// goes; the first path to reach both ends is the script. The patch is a line
// "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I", then each hunk's
// line "@ os ol ns nl" and one line per line it covers, "=" kept, "-" deleted,
// "+" inserted; each run of changes lists its deletions before its insertions
// and shows up to 3 kept lines before and after it, and two runs at most 6
// kept lines apart share a hunk. A line that ends its text with no newline is
// written with one and followed by a "%" line. Identical texts are the first
// line alone.
//
// How this one is faster: lines are interned once to small integers (one Map
// lookup per line, then integer compares everywhere), and the search keeps its
// furthest points in one small 1D array indexed by diagonal and updated in
// place, so the hot loop is plain integer arithmetic on a cache-resident
// array; each row is also copied to a history buffer for the backtrack, and
// that buffer is reused across cases so its pages stay warm. The middle
// sections carry a sentinel past each end, so the snakes need no bounds
// checks. Nothing is cached from one case to the next.

/** The op of a kept, a deleted and an inserted line. */
const KEEP = 0;
const DEL = 1;
const INS = 2;

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/**
 * The id of one line: its text's part (the text cut after every "\n") with a
 * bit for whether it ends in a newline. Two lines share an id exactly when
 * they are the same code units, newline or its absence included.
 */
function lineId(map, part, hasNL) {
  let base = map.get(part);
  if (base === undefined) {
    base = map.size;
    map.set(part, base);
  }
  return (base << 1) | (hasNL ? 0 : 1);
}

// Scratch history buffer for the backtrack, reused across cases so its pages
// stay warm: a fresh 67 MB array per case would fault its pages in every
// time. Only the rows a call writes are ever read by that call's backtrack;
// nothing is carried from one case to the next.
let histBuf = new Int32Array(0);
let histCap = 0;

/**
 * The runs of the edit script of the middle sections a[0..n) into b[0..m),
 * [{ kind, count }] in order, by the rule above. a and b hold interned line
 * ids, so equality is one integer compare.
 */
function myersRuns(a, b, n, m) {
  // The furthest points, kept in one small 1D array V indexed by k + off and
  // updated in place: a slot holds the value for the most recent d with that
  // diagonal's parity, and a slot never written holds -1, so an out-of-range
  // candidate is naturally invalid and the two edge diagonals need no special
  // case. Every row is also copied to hist (row d at [d*d, d*d + 2d],
  // diagonal k at k + d) for the backtrack; hist grows by doubling as d grows.
  const maxD = n + m;
  const off = maxD;
  const V = new Int32Array(2 * maxD + 1);
  V.fill(-1);
  let cap = histCap;
  let hist = histBuf;
  if (cap < 1024) {
    cap = 1024;
    hist = new Int32Array((cap + 1) * (cap + 1));
    histBuf = hist;
    histCap = cap;
  }

  // d = 0: the common prefix of the middle, on diagonal 0. a and b carry a
  // sentinel past their ends (-1 and -2, never a real line id), so the snake
  // needs no bounds checks.
  let x0 = 0;
  while (a[x0] === b[x0]) x0++;
  V[off] = x0;
  hist[0] = x0;
  if (x0 === n && x0 === m) return [{ kind: KEEP, count: n }];

  let D = -1;
  let kD = 0;
  let done = false;
  for (let d = 1; !done; d++) {
    if (d > cap) {
      let nc = cap;
      while (nc < d) nc *= 2;
      const NH = new Int32Array((nc + 1) * (nc + 1));
      NH.set(hist);
      hist = NH;
      histBuf = hist;
      cap = nc;
      histCap = cap;
    }
    for (let k = -d; k <= d; k += 2) {
      // A path reaches (x, y) with x lines of a and y lines of b consumed.
      // On diagonal k the next step is a deletion (from k - 1, one more old
      // line) or an insertion (from k + 1, one more new line). A deletion
      // needs an old line left, an insertion a new line left. A diagonal
      // outside [-(d-1), d-1] holds no path at d - 1 and reads -1 here.
      const vDown = V[off + k - 1];
      const vUp = V[off + k + 1];
      const canDel = vDown >= 0 && vDown < n;
      const canIns = vUp >= 0 && vUp - (k + 1) < m;
      if (!canDel && !canIns) {
        V[off + k] = -1;
        continue;
      }
      const delX = canDel ? vDown + 1 : -1;
      const insX = canIns ? vUp : -1;
      // The candidate further into the old text, the deletion on a tie.
      let x = delX >= insX ? delX : insX;
      let y = x - k;
      // Follow every run of lines equal in both as far as it goes; the
      // sentinels past the ends stop it.
      while (a[x] === b[y]) {
        x++;
        y++;
      }
      V[off + k] = x;
      if (x === n && y === m) {
        D = d;
        kD = k;
        done = true;
        break;
      }
    }
    hist.set(V.subarray(off - d, off + d + 1), d * d);
  }
  histBuf = hist;
  histCap = cap;

  // Backtrack from (n, m) at d = D, diagonal kD, reading the same arrays the
  // forward pass wrote: the previous point is V_{d-1}[k-1] after a deletion
  // or V_{d-1}[k+1] after an insertion, chosen by the same comparison, and
  // the kept run after the d-th edit is the gap between the landing point
  // and the recorded furthest point.
  const rev = [];
  let x = n;
  let k = kD;
  for (let d = D; d >= 1; d--) {
    const prev = (d - 1) * (d - 1);
    const vDown = k >= -d + 2 ? hist[prev + k + d - 2] : -1;
    const vUp = k <= d - 2 ? hist[prev + k + d] : -1;
    const canDel = vDown >= 0 && vDown < n;
    const canIns = vUp >= 0 && vUp - (k + 1) < m;
    let prevX;
    let kind;
    if (canDel && (!canIns || vDown + 1 >= vUp)) {
      kind = DEL;
      prevX = vDown;
    } else {
      kind = INS;
      prevX = vUp;
    }
    const landX = kind === DEL ? prevX + 1 : prevX;
    rev.push({ kind, snake: x - landX });
    x = prevX;
    k = kind === DEL ? k - 1 : k + 1;
  }
  const runs = [];
  const s0 = hist[0];
  if (s0 > 0) runs.push({ kind: KEEP, count: s0 });
  for (let d = 1; d <= D; d++) {
    const e = rev[D - d];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === e.kind) last.count++;
    else runs.push({ kind: e.kind, count: 1 });
    if (e.snake > 0) runs.push({ kind: KEEP, count: e.snake });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function wline(op, parts, i) {
  return i < parts.length - 1 ? op + parts[i] + '\n' : op + parts[i] + '\n%\n';
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff-speed: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;

  // The texts' lines, interned: a line is its part after every "\n", and the
  // last part is a line only when it is not empty. Nothing is shared with
  // another case: the map is fresh per call.
  const ids = new Map();
  const aParts = oldText.split('\n');
  const bParts = newText.split('\n');
  const aLast = aParts.length - 1;
  const bLast = bParts.length - 1;
  const n = aParts[aLast] === '' ? aLast : aParts.length;
  const m = bParts[bLast] === '' ? bLast : bParts.length;
  const a = new Int32Array(n);
  const b = new Int32Array(m);
  for (let i = 0; i < n; i++) a[i] = lineId(ids, aParts[i], i < aLast);
  for (let j = 0; j < m; j++) b[j] = lineId(ids, bParts[j], j < bLast);

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const n2 = n - prefix - suffix;
  const m2 = m - prefix - suffix;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  if (n2 > 0 || m2 > 0) {
    const am = new Int32Array(n2 + 1);
    am.set(a.subarray(prefix, n - suffix));
    am[n2] = -1;
    const bm = new Int32Array(m2 + 1);
    bm.set(b.subarray(prefix, m - suffix));
    bm[m2] = -2;
    runs.push(...myersRuns(am, bm, n2, m2));
  }
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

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
    if (r.kind === DEL) {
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
    const prev = h !== undefined ? h[h.length - 1] : undefined;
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
      for (; at < c.o; at++) out.push(wline('=', aParts, at));
      for (let i = 0; i < c.dels; i++) out.push(wline('-', aParts, c.o + i));
      for (let i = 0; i < c.ins; i++) out.push(wline('+', bParts, c.p + i));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(wline('=', aParts, at));
  }
  return out.join('');
}
