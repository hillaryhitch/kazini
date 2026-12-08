/**
 * Safe expression evaluator for workflow templates: `{{ $json.amount > 100 }}`, `{{ $node["Fetch"].json.items[0].id }}`.
 *
 * A tiny tokenizer + Pratt parser + tree-walking interpreter. NO eval / Function / vm.
 * Security properties:
 *  - member access only reads OWN data properties of plain objects/arrays (plus string/array `length` and indexes);
 *    `__proto__`, `constructor`, `prototype` and friends are always blocked;
 *  - calls are only allowed to whitelisted helpers (`json(x)` or method-style `x.toUpperCase()`), never to values;
 *  - bounded expression length, AST depth and result string sizes.
 */
import { isPlainObject, safeStringify } from "../util.js";

export class ExpressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExpressionError";
  }
}

const MAX_EXPR_LENGTH = 4_000;
const MAX_DEPTH = 64;
const MAX_STRING = 1_000_000;
const BLOCKED_KEYS = new Set([
  "__proto__", "constructor", "prototype", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__",
  "valueOf", "toString", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString",
]);

type Tok =
  | { t: "num"; v: number }
  | { t: "str"; v: string }
  | { t: "id"; v: string }
  | { t: "op"; v: string }
  | { t: "eof" };

const OPS = ["===", "!==", "==", "!=", ">=", "<=", "&&", "||", "??", "?.", ">", "<", "+", "-", "*", "/", "%", "!", "?", ":", ".", "[", "]", "(", ")", ","];

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i))!;
      out.push({ t: "num", v: Number(m[0]) });
      i += m[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let s = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\") {
          const n = src[j + 1];
          s += n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r" : (n ?? "");
          j += 2;
        } else s += src[j++];
      }
      if (j >= src.length) throw new ExpressionError("unterminated string");
      out.push({ t: "str", v: s });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(i))!;
      out.push({ t: "id", v: m[0] });
      i += m[0].length;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) throw new ExpressionError(`unexpected character '${c}'`);
    out.push({ t: "op", v: op });
    i += op.length;
  }
  out.push({ t: "eof" });
  return out;
}

type Node =
  | { k: "lit"; v: unknown }
  | { k: "var"; name: string }
  | { k: "member"; obj: Node; prop: Node; optional: boolean }
  | { k: "call"; callee: string; target?: Node; args: Node[] }
  | { k: "unary"; op: string; arg: Node }
  | { k: "bin"; op: string; l: Node; r: Node }
  | { k: "cond"; test: Node; yes: Node; no: Node }
  | { k: "array"; items: Node[] };

const BP: Record<string, number> = {
  "??": 1, "||": 2, "&&": 3, "==": 4, "!=": 4, "===": 4, "!==": 4, "<": 5, ">": 5, "<=": 5, ">=": 5, "+": 6, "-": 6, "*": 7, "/": 7, "%": 7,
};

class Parser {
  private i = 0;
  constructor(private readonly toks: Tok[]) {}
  private peek(): Tok {
    return this.toks[this.i]!;
  }
  private next(): Tok {
    return this.toks[this.i++]!;
  }
  private isOp(v: string): boolean {
    const t = this.peek();
    return t.t === "op" && t.v === v;
  }
  private expect(v: string): void {
    if (!this.isOp(v)) throw new ExpressionError(`expected '${v}'`);
    this.i++;
  }
  parse(): Node {
    const n = this.expr(0, 0);
    if (this.peek().t !== "eof") throw new ExpressionError("unexpected token after expression");
    return n;
  }
  private expr(minBp: number, depth: number): Node {
    if (depth > MAX_DEPTH) throw new ExpressionError("expression too deeply nested");
    let left = this.unary(depth + 1);
    while (true) {
      const t = this.peek();
      if (t.t === "op" && t.v === "?" && minBp === 0) {
        this.next();
        const yes = this.expr(0, depth + 1);
        this.expect(":");
        const no = this.expr(0, depth + 1);
        left = { k: "cond", test: left, yes, no };
        continue;
      }
      if (t.t !== "op" || !(t.v in BP)) break;
      const bp = BP[t.v]!;
      if (bp <= minBp) break;
      this.next();
      const right = this.expr(bp, depth + 1);
      left = { k: "bin", op: t.v, l: left, r: right };
    }
    return left;
  }
  private unary(depth: number): Node {
    if (depth > MAX_DEPTH) throw new ExpressionError("expression too deeply nested");
    if (this.isOp("!") || this.isOp("-") || this.isOp("+")) {
      const op = (this.next() as { v: string }).v;
      return { k: "unary", op, arg: this.unary(depth + 1) };
    }
    return this.postfix(this.primary(depth), depth);
  }
  private primary(depth: number): Node {
    const t = this.next();
    switch (t.t) {
      case "num":
        return { k: "lit", v: t.v };
      case "str":
        return { k: "lit", v: t.v };
      case "id": {
        if (t.v === "true") return { k: "lit", v: true };
        if (t.v === "false") return { k: "lit", v: false };
        if (t.v === "null") return { k: "lit", v: null };
        if (t.v === "undefined") return { k: "lit", v: undefined };
        if (this.isOp("(")) {
          this.next();
          return { k: "call", callee: t.v, args: this.args(depth) };
        }
        return { k: "var", name: t.v };
      }
      case "op":
        if (t.v === "(") {
          const e = this.expr(0, depth + 1);
          this.expect(")");
          return e;
        }
        if (t.v === "[") {
          const items: Node[] = [];
          if (!this.isOp("]")) {
            do items.push(this.expr(0, depth + 1));
            while (this.isOp(",") && this.next());
          }
          this.expect("]");
          return { k: "array", items };
        }
        throw new ExpressionError(`unexpected '${t.v}'`);
      default:
        throw new ExpressionError("unexpected end of expression");
    }
  }
  private args(depth: number): Node[] {
    const args: Node[] = [];
    if (!this.isOp(")")) {
      do args.push(this.expr(0, depth + 1));
      while (this.isOp(",") && this.next());
    }
    this.expect(")");
    if (args.length > 8) throw new ExpressionError("too many arguments");
    return args;
  }
  private postfix(node: Node, depth: number): Node {
    let n = node;
    for (let guard = 0; guard < 256; guard++) {
      if (this.isOp(".") || this.isOp("?.")) {
        const optional = (this.next() as { v: string }).v === "?.";
        const id = this.next();
        if (id.t !== "id") throw new ExpressionError("expected property name");
        if (this.isOp("(")) {
          this.next();
          n = { k: "call", callee: id.v, target: n, args: this.args(depth) };
        } else n = { k: "member", obj: n, prop: { k: "lit", v: id.v }, optional };
      } else if (this.isOp("[")) {
        this.next();
        const prop = this.expr(0, depth + 1);
        this.expect("]");
        n = { k: "member", obj: n, prop, optional: false };
      } else return n;
    }
    throw new ExpressionError("expression too long");
  }
}

/** Read a property the safe way. */
export function getMember(obj: unknown, key: unknown): unknown {
  if (obj === null || obj === undefined) return undefined;
  if (typeof key !== "string" && typeof key !== "number") return undefined;
  const k = String(key);
  if (BLOCKED_KEYS.has(k)) throw new ExpressionError(`access to '${k}' is not allowed`);
  if (typeof obj === "string") {
    if (k === "length") return obj.length;
    return /^\d+$/.test(k) ? obj[Number(k)] : undefined;
  }
  if (Array.isArray(obj)) {
    if (k === "length") return obj.length;
    if (/^-?\d+$/.test(k)) {
      const idx = Number(k);
      return obj[idx < 0 ? obj.length + idx : idx];
    }
    return undefined;
  }
  if (isPlainObject(obj)) return Object.prototype.hasOwnProperty.call(obj, k) ? (obj as Record<string, unknown>)[k] : undefined;
  return undefined;
}

function str(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return safeStringify(v);
}
function capStr(s: string): string {
  if (s.length > MAX_STRING) throw new ExpressionError("string result too large");
  return s;
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function num(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : NaN;
}

type Helper = (...args: unknown[]) => unknown;
export const HELPERS: Record<string, Helper> = {
  toUpperCase: (s) => str(s).toUpperCase(),
  toLowerCase: (s) => str(s).toLowerCase(),
  upper: (s) => str(s).toUpperCase(),
  lower: (s) => str(s).toLowerCase(),
  trim: (s) => str(s).trim(),
  length: (v) => (typeof v === "string" || Array.isArray(v) ? v.length : isPlainObject(v) ? Object.keys(v).length : 0),
  json: (v) => capStr(safeStringify(v)),
  parseJson: (s) => {
    const t = str(s);
    if (t.length > MAX_STRING) throw new ExpressionError("input too large");
    try {
      return JSON.parse(t);
    } catch {
      return null;
    }
  },
  keys: (v) => (isPlainObject(v) ? Object.keys(v) : Array.isArray(v) ? v.map((_x, i) => i) : []),
  values: (v) => (isPlainObject(v) ? Object.values(v) : Array.isArray(v) ? [...v] : []),
  first: (v) => (Array.isArray(v) ? v[0] : typeof v === "string" ? v[0] : undefined),
  last: (v) => (Array.isArray(v) ? v[v.length - 1] : typeof v === "string" ? v[v.length - 1] : undefined),
  join: (v, sep) => capStr(arr(v).map(str).join(sep === undefined ? "," : str(sep))),
  split: (s, sep) => str(s).split(sep === undefined ? "," : str(sep)).slice(0, 10_000),
  includes: (h, n) => (Array.isArray(h) ? h.some((x) => x === n) : str(h).includes(str(n))),
  contains: (h, n) => (Array.isArray(h) ? h.some((x) => x === n) : str(h).includes(str(n))),
  startsWith: (s, p) => str(s).startsWith(str(p)),
  endsWith: (s, p) => str(s).endsWith(str(p)),
  replace: (s, a, b) => capStr(str(s).split(str(a)).join(str(b))),
  slice: (v, a, b) => (Array.isArray(v) || typeof v === "string" ? v.slice(num(a) || 0, b === undefined ? undefined : num(b)) : undefined),
  concat: (...xs) => (Array.isArray(xs[0]) ? xs.flatMap((x) => (Array.isArray(x) ? x : [x])).slice(0, 100_000) : capStr(xs.map(str).join(""))),
  number: (v) => num(v),
  string: (v) => str(v),
  boolean: (v) => Boolean(v),
  round: (n, d) => {
    const f = 10 ** Math.min(12, Math.max(0, num(d) || 0));
    return Math.round(num(n) * f) / f;
  },
  floor: (n) => Math.floor(num(n)),
  ceil: (n) => Math.ceil(num(n)),
  abs: (n) => Math.abs(num(n)),
  min: (...xs) => Math.min(...(Array.isArray(xs[0]) ? (xs[0] as unknown[]) : xs).map(num)),
  max: (...xs) => Math.max(...(Array.isArray(xs[0]) ? (xs[0] as unknown[]) : xs).map(num)),
  sum: (v) => arr(v).reduce<number>((s, x) => s + (num(x) || 0), 0),
  now: () => new Date().toISOString(),
  isEmpty: (v) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0) || (isPlainObject(v) && Object.keys(v).length === 0),
  default: (v, d) => (v === null || v === undefined || v === "" ? d : v),
  pluck: (v, key) => arr(v).map((x) => getMember(x, key)),
};

function evaluate(n: Node, scope: Record<string, unknown>, depth = 0): unknown {
  if (depth > MAX_DEPTH * 2) throw new ExpressionError("evaluation too deep");
  switch (n.k) {
    case "lit":
      return n.v;
    case "var":
      if (BLOCKED_KEYS.has(n.name)) throw new ExpressionError(`access to '${n.name}' is not allowed`);
      if (!Object.prototype.hasOwnProperty.call(scope, n.name)) throw new ExpressionError(`unknown variable '${n.name}'`);
      return scope[n.name];
    case "member": {
      const o = evaluate(n.obj, scope, depth + 1);
      if ((o === null || o === undefined) && n.optional) return undefined;
      return getMember(o, evaluate(n.prop, scope, depth + 1));
    }
    case "call": {
      if (!Object.prototype.hasOwnProperty.call(HELPERS, n.callee)) throw new ExpressionError(`function '${n.callee}' is not allowed`);
      const fn = HELPERS[n.callee]!;
      const args = n.args.map((a) => evaluate(a, scope, depth + 1));
      return n.target ? fn(evaluate(n.target, scope, depth + 1), ...args) : fn(...args);
    }
    case "unary": {
      const v = evaluate(n.arg, scope, depth + 1);
      return n.op === "!" ? !v : n.op === "-" ? -num(v) : num(v);
    }
    case "array":
      return n.items.map((x) => evaluate(x, scope, depth + 1));
    case "cond":
      return evaluate(n.test, scope, depth + 1) ? evaluate(n.yes, scope, depth + 1) : evaluate(n.no, scope, depth + 1);
    case "bin": {
      if (n.op === "&&") {
        const l = evaluate(n.l, scope, depth + 1);
        return l ? evaluate(n.r, scope, depth + 1) : l;
      }
      if (n.op === "||") {
        const l = evaluate(n.l, scope, depth + 1);
        return l ? l : evaluate(n.r, scope, depth + 1);
      }
      if (n.op === "??") {
        const l = evaluate(n.l, scope, depth + 1);
        return l === null || l === undefined ? evaluate(n.r, scope, depth + 1) : l;
      }
      const l = evaluate(n.l, scope, depth + 1);
      const r = evaluate(n.r, scope, depth + 1);
      switch (n.op) {
        case "==":
        case "===":
          return looseEq(l, r);
        case "!=":
        case "!==":
          return !looseEq(l, r);
        case "<":
          return cmp(l, r) < 0;
        case ">":
          return cmp(l, r) > 0;
        case "<=":
          return cmp(l, r) <= 0;
        case ">=":
          return cmp(l, r) >= 0;
        case "+":
          return typeof l === "number" && typeof r === "number" ? l + r : capStr(str(l) + str(r));
        case "-":
          return num(l) - num(r);
        case "*":
          return num(l) * num(r);
        case "/":
          return num(l) / num(r);
        case "%":
          return num(l) % num(r);
      }
      throw new ExpressionError(`unknown operator ${n.op}`);
    }
  }
}

/** Equality without JS coercion surprises: same type compare, numbers vs numeric strings allowed. */
function looseEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  if (typeof a === "number" && typeof b === "string") return b.trim() !== "" && Number(b) === a;
  if (typeof a === "string" && typeof b === "number") return a.trim() !== "" && Number(a) === b;
  if (typeof a === "object" && typeof b === "object" && a && b) return safeStringify(a) === safeStringify(b);
  return false;
}
function cmp(a: unknown, b: unknown): number {
  if (typeof a === "string" && typeof b === "string" && (isNaN(Number(a)) || isNaN(Number(b)))) return a < b ? -1 : a > b ? 1 : 0;
  const x = num(a);
  const y = num(b);
  if (isNaN(x) || isNaN(y)) return NaN;
  return x - y;
}

const cache = new Map<string, Node>();
export function compileExpression(src: string): Node {
  if (src.length > MAX_EXPR_LENGTH) throw new ExpressionError("expression too long");
  let n = cache.get(src);
  if (!n) {
    n = new Parser(tokenize(src)).parse();
    if (cache.size > 2_000) cache.clear();
    cache.set(src, n);
  }
  return n;
}

export function evaluateExpression(src: string, scope: Record<string, unknown>): unknown {
  return evaluate(compileExpression(src.trim()), scope);
}

const TEMPLATE_RE = /\{\{([\s\S]*?)\}\}/g;
const SINGLE_RE = /^\s*\{\{([\s\S]*?)\}\}\s*$/;

/** Resolve one template string. A string that is exactly one `{{ expr }}` yields the raw value. */
export function resolveTemplate(tpl: string, scope: Record<string, unknown>): unknown {
  if (!tpl.includes("{{")) return tpl;
  const single = SINGLE_RE.exec(tpl);
  if (single && !single[1]!.includes("{{") && (tpl.match(/\{\{/g) ?? []).length === 1) return evaluateExpression(single[1]!, scope);
  return capStr(tpl.replace(TEMPLATE_RE, (_m, expr: string) => str(evaluateExpression(expr, scope))));
}

/** Recursively resolve templates in a config value. Keys listed in `skip` (top level only) are left untouched. */
export function resolveDeep(value: unknown, scope: Record<string, unknown>, skip: ReadonlySet<string> = new Set(), depth = 0): unknown {
  if (depth > 32) throw new ExpressionError("config nested too deeply");
  if (typeof value === "string") return resolveTemplate(value, scope);
  if (Array.isArray(value)) return value.map((v) => resolveDeep(v, scope, new Set(), depth + 1));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (BLOCKED_KEYS.has(k) && k === "__proto__") continue;
      out[k] = depth === 0 && skip.has(k) ? v : resolveDeep(v, scope, new Set(), depth + 1);
    }
    return out;
  }
  return value;
}
