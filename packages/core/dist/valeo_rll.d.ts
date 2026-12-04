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
/** Uzel příčky: instrukce s operandy, nebo větvení (každá větev = série uzlů). */
export type RllNode = {
    k: "ins";
    op: string;
    args: string[];
} | {
    k: "br";
    legs: RllNode[][];
};
/** Rozloží text příčky na strom; chyba syntaxe = výjimka s popisem. */
export declare function parseRung(text: string): RllNode[];
/** Všechny instrukce stromu (do hloubky, zleva doprava). */
export declare function rllInstructions(nodes: RllNode[]): Array<{
    op: string;
    args: string[];
}>;
export interface RllRoutineText {
    program: string;
    routine: string;
    rungs: Array<{
        text: string;
        comment?: string;
    }>;
}
export interface LintFinding {
    level: "error" | "warn" | "info";
    rule: string;
    where: string;
    text: string;
}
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
export declare function lintRll(routines: RllRoutineText[], grafcets: string[], internal?: (operand: string) => boolean): LintFinding[];
/** Člen uživatelského typu pro interpret (typ BOOL / SINT / INT / DINT / REAL / TIMER / STRING / jméno UDT). */
export interface RllMember {
    name: string;
    type: string;
    dim?: number;
}
export interface RllUdt {
    name: string;
    members: RllMember[];
}
export interface RllTagDef {
    name: string;
    type: string;
    dim?: number;
}
export interface RllProgram {
    name: string;
    routines: Record<string, string[]>;
    main: string;
}
type Val = boolean | number | string | Val[] | {
    [k: string]: Val;
};
/**
 * Minimální interpret příček Logix (jen pro testy generátoru Valeo, viz hlavička souboru).
 * Paměť: tagy podle deklarací (jména bez ohledu na velikost písmen), `S:FS` = první scan.
 */
export declare class RllMachine {
    private programs;
    mem: Record<string, Val>;
    private udts;
    private trees;
    private paths;
    private routines;
    private firstScan;
    private dtMs;
    /** čas od startu [ms] */
    t: number;
    constructor(udts: RllUdt[], tags: RllTagDef[], programs: RllProgram[]);
    private init;
    /** Operand → cesta (jména malými písmeny, indexy čísly; `.n` za DINT = bit). */
    private path;
    /** Hodnota operandu (číslo, bit jako boolean). */
    get(op: string): number | boolean;
    set(op: string, val: number | boolean): void;
    private num;
    private tree;
    /** Výraz CPT: čísla, operandy, + - * / a závorky. */
    private expr;
    private series;
    private exec;
    private routine;
    /** Jeden scan úlohy: programy v pořadí, každý svou hlavní rutinu (JSR volá ostatní). */
    scan(dtMs: number): void;
}
export {};
