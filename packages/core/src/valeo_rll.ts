/**
 * PLCdesk — ladder (RLL) v neutrální syntaxi L5X (Rockwell 1756-RM014): parser příček, lint podle
 * standardu Valeo PRCNVN01001 D (kap. 7 specifikace VALEO_LAD_SPEC.md) a minimální interpret pro testy.
 *
 * Zápis příčky: instrukce za sebou = série, `[a ,b ]` = paralelní větve, konec `;`
 * (`XIC(a)[OTL(G.2) ,OTU(G.1) ];`). Interpret NENÍ emulátor Logixu: umí jen instrukce, které
 * generuje valeo_lad.ts (XIC XIO OTE OTL OTU ONS MOV CPT EQU NEQ GRT GEQ LES LEQ TON JSR NOP),
 * TON s akumulací v ms za scan, typy BOOL / DINT / REAL / TIMER a uživatelské typy z generátoru.
 * Slouží k porovnání průchodu sekvencí vygenerovaných příček se simulací návrhu (valeo_lad.test.ts).
 */

/* ================================================================ parser */

/** Uzel příčky: instrukce s operandy, nebo větvení (každá větev = série uzlů). */
export type RllNode = { k: "ins"; op: string; args: string[] } | { k: "br"; legs: RllNode[][] };

/** Rozloží text příčky na strom; chyba syntaxe = výjimka s popisem. */
export function parseRung(text: string): RllNode[] {
  const s = text.trim();
  let i = 0;
  const ws = () => { while (i < s.length && /\s/.test(s[i])) i++; };
  const fail = (why: string): never => { throw new Error(why + " @" + i + ": " + s); };
  const ins = (): RllNode => {
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i));
    if (!m) fail("expected instruction");
    i += m![0].length;
    ws();
    if (s[i] !== "(") fail("expected (");
    i++;
    const args: string[] = [];
    let depth = 0, cur = "";
    for (;;) {
      if (i >= s.length) fail("unclosed (");
      const ch = s[i++];
      if (ch === "(" || ch === "[") { depth++; cur += ch; continue; }
      if (ch === "]") { depth--; cur += ch; continue; }
      if (ch === ")") { if (depth === 0) break; depth--; cur += ch; continue; }
      if (ch === "," && depth === 0) { args.push(cur.trim()); cur = ""; continue; }
      cur += ch;
    }
    if (cur.trim() || args.length) args.push(cur.trim());
    return { k: "ins", op: m![0].toUpperCase(), args };
  };
  const series = (): RllNode[] => {
    const out: RllNode[] = [];
    for (;;) {
      ws();
      if (i >= s.length || s[i] === "," || s[i] === "]" || s[i] === ";") return out;
      if (s[i] === "[") {
        i++;
        const legs: RllNode[][] = [series()];
        ws();
        while (s[i] === ",") { i++; legs.push(series()); ws(); }
        if (s[i] !== "]") fail("expected ]");
        i++;
        out.push({ k: "br", legs });
      } else out.push(ins());
    }
  };
  const nodes = series();
  ws();
  if (s[i] === ";") i++;
  ws();
  if (i < s.length) fail("unexpected text");
  return nodes;
}

/** Všechny instrukce stromu (do hloubky, zleva doprava). */
export function rllInstructions(nodes: RllNode[]): Array<{ op: string; args: string[] }> {
  const out: Array<{ op: string; args: string[] }> = [];
  const walk = (ns: RllNode[]) => { for (const n of ns) if (n.k === "ins") out.push(n); else n.legs.forEach(walk); };
  walk(nodes);
  return out;
}

/* ================================================================== lint */

export interface RllRoutineText { program: string; routine: string; rungs: Array<{ text: string; comment?: string }> }
export interface LintFinding { level: "error" | "warn" | "info"; rule: string; where: string; text: string }

/** Instrukce, které generátor ani lint za vstupní podmínku nepovažují (výstupy a akce). */
const COND_OPS = new Set(["XIC", "XIO", "EQU", "NEQ", "GRT", "GEQ", "LES", "LEQ", "LIM"]);

/**
 * Lint vygenerovaných rutin podle zákazů standardu Valeo (VALEO_LAD_SPEC kap. 7):
 *  - `ote-latch`    OTL / OTU spolu s OTE na tomtéž bitu [PLC s.50, s.58]
 *  - `multi-ote`    bit řízený OTE z více míst („one bit – one instruction – one rung“) [PLC s.50]
 *  - `multi-latch`  OTL / OTU téhož bitu ve více příčkách (mimo kroky grafcetu) [PLC s.50, s.58]
 *  - `serial-latch` OTL a OTU sériově v jedné větvi (musí být paralelní větev) [PLC s.49 obr.]
 *  - `jmp` / `afi` / `ret` / `edge`  JMP / LBL, AFI, RET, OSR / OSF (hrana jen ONS) [PLC s.40, s.50, s.59]
 *  - `empty-branch` prázdná větev [PLC s.50]
 *  - `g7-steps`     grafcet (DINT) s krokem mimo bity 0–31 nebo víc než 32 kroky [PLC s.36]
 *  - `g7-action`    akce (OTE, MOV, ADD, TON…) v příčce přechodu grafcetu [PLC s.49 obr.]
 *  - `g7-write`     zápis do DINT grafcetu jinak než `MOV(0,G)` v inicializační příčce
 *  - `todo` (info)  příčka označená TODO (komentář začíná „TODO“) — chybí v modelu PLCdesk
 *  - `unwritten` (warn) vnitřní bit čtený, ale nikde nezapsaný (`internal(operand)` určí volající)
 * `grafcets` = jména DINT tagů grafcetů (bez ohledu na velikost písmen).
 */
export function lintRll(routines: RllRoutineText[], grafcets: string[], internal: (operand: string) => boolean = () => false): LintFinding[] {
  const out: LintFinding[] = [];
  const G = new Set(grafcets.map(g => g.toLowerCase()));
  const norm = (o: string) => o.replace(/\s+/g, "").toLowerCase();
  const gBit = (o: string): { g: string; bit: number } | null => {
    const m = /^(.+)\.(\d+)$/.exec(norm(o));
    return m && G.has(m[1]) ? { g: m[1], bit: +m[2] } : null;
  };
  const ote = new Map<string, string[]>(), latch = new Map<string, Set<string>>(), read = new Map<string, string>();
  const written = new Set<string>();
  const gSteps = new Map<string, Set<number>>();
  for (const r of routines) {
    r.rungs.forEach((rung, n) => {
      const where = r.program + "/" + r.routine + "#" + n;
      let tree: RllNode[];
      try { tree = parseRung(rung.text); } catch (e) { out.push({ level: "error", rule: "syntax", where, text: String((e as Error).message) }); return; }
      if (/^\s*TODO/i.test(rung.comment || "")) out.push({ level: "info", rule: "todo", where, text: (rung.comment || "").split("\n")[0] });
      const all = rllInstructions(tree);
      /* série s OTL i OTU; prázdné větve */
      const walk = (ns: RllNode[]) => {
        const ops = ns.filter((x): x is Extract<RllNode, { k: "ins" }> => x.k === "ins").map(x => x.op);
        if (ops.includes("OTL") && ops.includes("OTU")) out.push({ level: "error", rule: "serial-latch", where, text: "OTL and OTU in series (must be parallel branches): " + rung.text });
        for (const x of ns) if (x.k === "br") {
          if (x.legs.some(l => !l.length)) out.push({ level: "error", rule: "empty-branch", where, text: "empty branch: " + rung.text });
          x.legs.forEach(walk);
        }
      };
      walk(tree);
      const isTransition = all.some(x => (x.op === "OTL" || x.op === "OTU") && gBit(x.args[0]));
      for (const x of all) {
        const a0 = x.args[0] ? norm(x.args[0]) : "";
        if (x.op === "JMP" || x.op === "LBL") out.push({ level: "error", rule: "jmp", where, text: x.op + " is not allowed without Valeo approval" });
        if (x.op === "AFI") out.push({ level: "error", rule: "afi", where, text: "AFI (construction bit) is not allowed" });
        if (x.op === "RET") out.push({ level: "error", rule: "ret", where, text: "RET is not allowed without Valeo approval" });
        if (x.op === "OSR" || x.op === "OSF") out.push({ level: "error", rule: "edge", where, text: x.op + ": edges only with ONS" });
        if (x.op === "OTE") { ote.set(a0, [...(ote.get(a0) || []), where]); written.add(a0); }
        if (x.op === "OTL" || x.op === "OTU") {
          if (!latch.has(a0)) latch.set(a0, new Set());
          latch.get(a0)!.add(where);
          written.add(a0);
          const gb = gBit(a0);
          if (gb) { if (!gSteps.has(gb.g)) gSteps.set(gb.g, new Set()); gSteps.get(gb.g)!.add(gb.bit); }
        }
        if (x.op === "MOV" || x.op === "CPT" || x.op === "ADD" || x.op === "SUB" || x.op === "MUL" || x.op === "DIV") {
          const dst = norm(x.op === "MOV" ? x.args[1] : x.op === "CPT" ? x.args[0] : x.args[2]);
          written.add(dst);
          if (G.has(dst) && !(x.op === "MOV" && x.args[0].trim() === "0" && isTransition))
            out.push({ level: "error", rule: "g7-write", where, text: "grafcet " + x.args[x.op === "MOV" ? 1 : 0] + " written outside the init rung: " + rung.text });
        }
        if (x.op === "TON" || x.op === "ONS") written.add(a0);
        if ((x.op === "XIC" || x.op === "XIO") && !read.has(a0)) read.set(a0, where);
        if (isTransition && !COND_OPS.has(x.op) && x.op !== "OTL" && x.op !== "OTU" && !(x.op === "MOV" && G.has(norm(x.args[1] || "")))) {
          out.push({ level: "error", rule: "g7-action", where, text: "action " + x.op + " in a grafcet transition rung: " + rung.text });
        }
        if (isTransition && (x.op === "OTL" || x.op === "OTU") && !gBit(a0))
          out.push({ level: "error", rule: "g7-action", where, text: "OTL/OTU of a non-step bit in a grafcet transition rung: " + rung.text });
      }
    });
  }
  for (const [o, ws] of ote) {
    if (latch.has(o)) out.push({ level: "error", rule: "ote-latch", where: ws[0], text: "OTE and OTL/OTU on the same bit " + o });
    if (ws.length > 1) out.push({ level: "error", rule: "multi-ote", where: ws.join(", "), text: "bit " + o + " is controlled by OTE from " + ws.length + " places" });
  }
  for (const [o, ws] of latch) if (!gBit(o) && ws.size > 1) out.push({ level: "error", rule: "multi-latch", where: [...ws].join(", "), text: "bit " + o + " is latched / unlatched in " + ws.size + " rungs" });
  for (const [g, bits] of gSteps) {
    const bad = [...bits].filter(b => b > 31);
    if (bad.length || bits.size > 32) out.push({ level: "error", rule: "g7-steps", where: g, text: "grafcet " + g + ": " + bits.size + " steps, bits " + [...bits].sort((a, b) => a - b).join(",") + " (max. 32 steps = bits 0..31)" });
  }
  for (const [o, where] of read) if (internal(o) && !written.has(o)) out.push({ level: "warn", rule: "unwritten", where, text: "bit " + o + " is read but never written" });
  return out;
}

/* ============================================================ interpret */

/** Člen uživatelského typu pro interpret (typ BOOL / SINT / INT / DINT / REAL / TIMER / STRING / jméno UDT). */
export interface RllMember { name: string; type: string; dim?: number }
export interface RllUdt { name: string; members: RllMember[] }
export interface RllTagDef { name: string; type: string; dim?: number }
export interface RllProgram { name: string; routines: Record<string, string[]>; main: string }

type Val = boolean | number | string | Val[] | { [k: string]: Val };

/**
 * Minimální interpret příček Logix (jen pro testy generátoru Valeo, viz hlavička souboru).
 * Paměť: tagy podle deklarací (jména bez ohledu na velikost písmen), `S:FS` = první scan.
 */
export class RllMachine {
  mem: Record<string, Val> = {};
  private udts = new Map<string, RllUdt>();
  private trees = new Map<string, RllNode[]>();
  private paths = new Map<string, Array<string | number>>();
  private routines = new Map<string, string[]>();
  private firstScan = true;
  private dtMs = 10;
  /** čas od startu [ms] */
  t = 0;

  constructor(udts: RllUdt[], tags: RllTagDef[], private programs: RllProgram[]) {
    for (const u of udts) this.udts.set(u.name.toLowerCase(), u);
    for (const t of tags) this.mem[t.name.toLowerCase()] = this.init(t.type, t.dim);
    for (const p of programs) for (const [r, rungs] of Object.entries(p.routines)) this.routines.set((p.name + "/" + r).toLowerCase(), rungs);
  }

  private init(type: string, dim?: number): Val {
    if (dim && dim > 0) return Array.from({ length: dim }, () => this.init(type));
    const t = type.toUpperCase();
    if (t === "BOOL" || t === "BIT") return false;
    if (t === "SINT" || t === "INT" || t === "DINT" || t === "REAL") return 0;
    if (t === "STRING") return "";
    if (t === "TIMER") return { pre: 0, acc: 0, en: false, tt: false, dn: false };
    const u = this.udts.get(type.toLowerCase());
    if (!u) throw new Error("unknown data type " + type);
    const o: Record<string, Val> = {};
    for (const m of u.members) o[m.name.toLowerCase()] = this.init(m.type, m.dim);
    return o;
  }

  /** Operand → cesta (jména malými písmeny, indexy čísly; `.n` za DINT = bit). */
  private path(op: string): Array<string | number> {
    const key = op.replace(/\s+/g, "");
    const c = this.paths.get(key);
    if (c) return c;
    const p: Array<string | number> = [];
    const re = /([A-Za-z_][A-Za-z0-9_:]*)|\[(\d+)\]|\.(\d+)|\.([A-Za-z_][A-Za-z0-9_]*)/g;
    let m: RegExpExecArray | null, pos = 0;
    while ((m = re.exec(key))) {
      if (m.index !== pos) throw new Error("bad operand " + op);
      pos = re.lastIndex;
      if (m[1] !== undefined) p.push(m[1].toLowerCase());
      else if (m[2] !== undefined) p.push(+m[2]);
      else if (m[3] !== undefined) p.push("#" + m[3]);
      else p.push(m[4].toLowerCase());
    }
    if (pos !== key.length) throw new Error("bad operand " + op);
    this.paths.set(key, p);
    return p;
  }

  /** Hodnota operandu (číslo, bit jako boolean). */
  get(op: string): number | boolean {
    const o = op.trim();
    if (/^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(o)) return Number(o);
    if (/^S:FS$/i.test(o)) return this.firstScan;
    const p = this.path(o);
    let v: Val = this.mem as Val;
    for (const s of p) {
      if (typeof s === "string" && s.startsWith("#")) return ((Number(v) >>> +s.slice(1)) & 1) === 1;
      v = (v as Record<string, Val>)[s as string] as Val;
      if (v === undefined) throw new Error("undeclared operand " + op);
    }
    return v as number | boolean;
  }

  set(op: string, val: number | boolean): void {
    const p = this.path(op.trim());
    let v: Val = this.mem as Val;
    for (let i = 0; i < p.length - 1; i++) {
      const nx: Val = (v as Record<string, Val>)[p[i] as string];
      if (nx === undefined) throw new Error("undeclared operand " + op);
      const last = p[i + 1];
      if (typeof last === "string" && last.startsWith("#") && i === p.length - 2) {
        const bit = +last.slice(1), cur = Number(nx) | 0;
        (v as Record<string, Val>)[p[i] as string] = (val ? cur | (1 << bit) : cur & ~(1 << bit)) | 0;
        return;
      }
      v = nx;
    }
    const k = p[p.length - 1] as string;
    if ((v as Record<string, Val>)[k] === undefined) throw new Error("undeclared operand " + op);
    const old = (v as Record<string, Val>)[k];
    (v as Record<string, Val>)[k] = typeof old === "boolean" ? !!val : Number(val);
  }

  private num(op: string): number { const v = this.get(op); return typeof v === "boolean" ? (v ? 1 : 0) : v; }

  private tree(text: string): RllNode[] {
    let t = this.trees.get(text);
    if (!t) { t = parseRung(text); this.trees.set(text, t); }
    return t;
  }

  /** Výraz CPT: čísla, operandy, + - * / a závorky. */
  private expr(s: string): number {
    let i = 0;
    const ws = () => { while (s[i] === " ") i++; };
    const prim = (): number => {
      ws();
      if (s[i] === "(") { i++; const v = add(); ws(); i++; return v; }
      if (s[i] === "-") { i++; return -prim(); }
      const m = /^([0-9.]+(?:[eE][-+]?\d+)?|[A-Za-z_][A-Za-z0-9_:.\[\]]*)/.exec(s.slice(i));
      if (!m) throw new Error("bad CPT expression " + s);
      i += m[0].length;
      return this.num(m[0]);
    };
    const mul = (): number => { let v = prim(); for (;;) { ws(); if (s[i] === "*") { i++; v *= prim(); } else if (s[i] === "/") { i++; v /= prim(); } else return v; } };
    const add = (): number => { let v = mul(); for (;;) { ws(); if (s[i] === "+") { i++; v += mul(); } else if (s[i] === "-") { i++; v -= mul(); } else return v; } };
    return add();
  }

  private series(ns: RllNode[], cond: boolean, prog: string): boolean {
    for (const n of ns) {
      if (n.k === "br") {
        let any = false;
        for (const leg of n.legs) any = this.series(leg, cond, prog) || any;
        cond = any;
      } else cond = this.exec(n.op, n.args, cond, prog);
    }
    return cond;
  }

  private exec(op: string, a: string[], c: boolean, prog: string): boolean {
    switch (op) {
      case "XIC": return c && !!this.get(a[0]);
      case "XIO": return c && !this.get(a[0]);
      case "OTE": this.set(a[0], c); return c;
      case "OTL": if (c) this.set(a[0], true); return c;
      case "OTU": if (c) this.set(a[0], false); return c;
      case "ONS": { const prev = !!this.get(a[0]); this.set(a[0], c); return c && !prev; }
      case "MOV": if (c) this.set(a[1], this.num(a[0])); return c;
      case "CPT": if (c) this.set(a[0], this.expr(a[1])); return c;
      case "EQU": return c && this.num(a[0]) === this.num(a[1]);
      case "NEQ": return c && this.num(a[0]) !== this.num(a[1]);
      case "GRT": return c && this.num(a[0]) > this.num(a[1]);
      case "GEQ": return c && this.num(a[0]) >= this.num(a[1]);
      case "LES": return c && this.num(a[0]) < this.num(a[1]);
      case "LEQ": return c && this.num(a[0]) <= this.num(a[1]);
      case "TON": {
        const p = a[0];
        if (c) {
          this.set(p + ".EN", true);
          if (!this.get(p + ".DN")) {
            const acc = this.num(p + ".ACC") + this.dtMs, pre = this.num(p + ".PRE");
            if (acc >= pre) { this.set(p + ".ACC", pre); this.set(p + ".DN", true); } else this.set(p + ".ACC", acc);
          }
          this.set(p + ".TT", !this.get(p + ".DN"));
        } else { this.set(p + ".EN", false); this.set(p + ".TT", false); this.set(p + ".DN", false); this.set(p + ".ACC", 0); }
        return c;
      }
      case "JSR": if (c) this.routine(prog, a[0]); return c;
      case "NOP": return c;
      default: throw new Error("instruction " + op + " not supported by the test interpreter");
    }
  }

  private routine(prog: string, name: string): void {
    const rungs = this.routines.get((prog + "/" + name).toLowerCase());
    if (!rungs) throw new Error("routine " + prog + "/" + name + " not found");
    for (const r of rungs) this.series(this.tree(r), true, prog);
  }

  /** Jeden scan úlohy: programy v pořadí, každý svou hlavní rutinu (JSR volá ostatní). */
  scan(dtMs: number): void {
    this.dtMs = dtMs;
    for (const p of this.programs) this.routine(p.name, p.main);
    this.firstScan = false;
    this.t += dtMs;
  }
}
