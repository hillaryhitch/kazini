/** Line based 3-way merge (diff3 on LCS anchors). Clean merge or a list of conflicting hunks; never guesses. */
function lcsPairs(a: string[], b: string[]): Map<number, number> {
  const n = a.length, m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out = new Map<number, number>();
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.set(i, j); i++; j++; } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++; else j++;
  }
  return out;
}
const same = (x: string[], y: string[]) => x.length === y.length && x.every((l, i) => l === y[i]);

export interface MergeResult { clean: boolean; merged: string; conflicts: number }
export function threeWayMerge(base: string, local: string, remote: string): MergeResult {
  if (local === remote) return { clean: true, merged: local, conflicts: 0 };
  if (local === base) return { clean: true, merged: remote, conflicts: 0 };
  if (remote === base) return { clean: true, merged: local, conflicts: 0 };
  const B = base.split("\n"), L = local.split("\n"), R = remote.split("\n");
  const ml = lcsPairs(B, L), mr = lcsPairs(B, R);
  const out: string[] = [];
  let conflicts = 0, bi = 0, li = 0, ri = 0;
  const chunk = (bEnd: number, lEnd: number, rEnd: number) => {
    const b = B.slice(bi, bEnd), l = L.slice(li, lEnd), r = R.slice(ri, rEnd);
    if (same(l, b)) out.push(...r); else if (same(r, b) || same(l, r)) out.push(...l);
    else { conflicts++; out.push("<<<<<<< local", ...l, "=======", ...r, ">>>>>>> proposal"); }
  };
  for (let i = 0; i < B.length; i++) {
    const l = ml.get(i), r = mr.get(i);
    if (l === undefined || r === undefined) continue;
    chunk(i, l, r);
    out.push(B[i]!);
    bi = i + 1; li = l + 1; ri = r + 1;
  }
  chunk(B.length, L.length, R.length);
  return { clean: conflicts === 0, merged: out.join("\n"), conflicts };
}

/** Unified-style line diff for previews (small files). */
export function lineDiff(a: string, b: string): string {
  const A = a.split("\n"), B = b.split("\n");
  const m = lcsPairs(A, B);
  const out: string[] = [];
  let i = 0, j = 0;
  const flush = (ai: number, bj: number) => { while (i < ai) out.push("- " + A[i++]); while (j < bj) out.push("+ " + B[j++]); };
  for (const [ai, bj] of m) { flush(ai, bj); out.push("  " + A[i]); i++; j++; }
  flush(A.length, B.length);
  return out.join("\n");
}
