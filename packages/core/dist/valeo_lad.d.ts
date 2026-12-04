/**
 * PLCdesk — výstup „Valeo LAD“: ladder program (RLL) jako celý Controller L5X pro Studio 5000 v34
 * (CompactLogix 5069) podle standardu Valeo PRCNVN01001 Rev. D („PLC Organic analysis for AB
 * RSLogix5000“), MSI „Machine structure and identification“ a AEPH. Pravidla, citace stran,
 * rozpory a NEURČENO: `C:\CLAUDE\valeo_traton_gl\valeo_lad\VALEO_LAD_SPEC.md` (dále SPEC);
 * dokumentace výstupu `docs/valeo-lad.md`.
 *
 * Renderer nad `buildIR` (ir.ts) — logika se nepíše znovu, IR se jen přepisuje do příček:
 *  - sekvence IR → grafcet stanice jako DINT bity (krok IR i → bit i+1, 0 = počáteční krok,
 *    konec = bit 31; nad `maxSteps` kroků hlavní grafcet + podgrafcety s handshake SPEC 2.8),
 *    přechod = `XIC(G.i)XIC(St.Auto_Adsq)<podmínka>[OTL(G.j) ,OTU(G.i) ]` (SPEC 2.4),
 *  - povely kroků (`IrStep.set`) → R70 výstup s jedinou OTE na každý výstup (SPEC A, R70),
 *  - hlídání: časovač na aktor (Home / Work) + discordance, čekání na vstup = hlídání kroku,
 *    meze analogů → R80 bity Fault_Major / Minor / Event (SPEC 6.2),
 *  - režimy (SPEC 5.1–5.2): PowerOn a Operation modes grafcety v programu General,
 *    Auto_mode → Auto_Adsq (SPEC 2.7), ruční režim přes MOVE UDT (MCP), role DO → R70 General.
 * Co IR nemá (větvení OK/NOK, 5/3 ventil, Init / Setting / step-by-step, periferie s handshake,
 * reference…) se NEgeneruje: na jejich místě jsou příčky `NOP();` s komentářem „TODO: …“ (lint `todo`).
 *
 * Komentáře a texty výstupu jsou anglicky (SPEC 1.1: angličtina jediný jazyk programu) — nejdou přes
 * `tr`; popisy zařízení z projektu jsou česky, proto `ValeoLadOptions.devEn` (jinak obecný popis).
 * Výstup NENÍ ověřen importem ve Studiu 5000 (není k dispozici). Ověřeno: lint (valeo_rll.ts),
 * well-formed XML, zpětné čtení `extractFiles` a běh příček interpretem proti simulaci (testy).
 * Není součástí `genFor` / `docFiles` → referenční (golden) otisky beze změny.
 */
import { Project, IoEntry } from "./model.js";
import { type LintFinding, type RllUdt, type RllTagDef, type RllProgram } from "./valeo_rll.js";
export type ValeoFaultLevel = "Major" | "Minor" | "Event";
/** Volby profilu Valeo. Výchozí hodnoty = NÁVRH ze SPEC (musí schválit Valeo), ne požadavek standardu. */
export interface ValeoLadOptions {
    /** prefix stanice (modul + stanice, MSI s.6–8) — SPEC 8.1 NÁVRH „A10“ */
    prefix?: string;
    /** anglické jméno stanice → program `<prefix>_<stationName>` a tag UDT_Station (SPEC 3.1, 4.1) */
    stationName?: string;
    /** prefix obecné části stroje (MSI s.4: `_00`) — jména obecných grafcetů `<genPrefix>_G7_…` (SPEC 2.2 NÁVRH) */
    genPrefix?: string;
    /** jméno controlleru v L5X (výchozí `PLCdesk_<prefix>`) */
    controllerName?: string;
    /** typ CPU (výchozí z sestavy hardwaru PLCdesk) */
    processorType?: string;
    /** Studio 5000 v34.xx — minor revize firmware v hlavičce Controller (SPEC 9 bod 13: NEURČENO, výchozí 11) */
    minorRev?: number;
    /** jméno grafcetu stanice: tag `<prefix>_G7_<name>`, rutina `R30_G7_<name>` (SPEC 2.2) */
    grafcetName?: string;
    /** pracovní kroky v jednom grafcetu (bity 1…30; víc = hlavní grafcet + podgrafcety, SPEC 2.8) */
    maxSteps?: number;
    /** pracovní kroky jednoho podgrafcetu při dělení (bity 2…29) */
    subSteps?: number;
    /** autokontrola snímačů v přechodu `XIC(work)XIO(home)` (SPEC 2.4, PLC s.62) */
    autocheck?: boolean;
    /** varianta inicializační příčky s `S:FS` pro stroje bez funkce INIT (SPEC 2.3, PLC s.41) — INIT PLCdesk negeneruje */
    firstScanInit?: boolean;
    /** minor porucha blokuje Auto_mode jako major (příklad PLC s.47; SPEC 2.7 NEURČENO) */
    minorBlocksAuto?: boolean;
    /** verze UDT_Station: „b“ obrázek s.28 (+ doplňky SPEC 3.1 NÁVRH), „a“ text s.28–29 (členy `B_…`) */
    stationUdt?: "a" | "b";
    /** varianta jména I/O tagu (MSI s.14): auto = C (1 rack) / D (vzdálené stanice) */
    ioVariant?: "A" | "B" | "C" | "D" | "auto";
    /** číslo rozvaděče (box) ve jméně I/O u variant B / D (MSI s.13: hlavní rozvaděč = 0) */
    box?: number;
    /** úroveň poruch (SPEC 6.1) — PLCdesk zastavuje při každé poruše, proto výchozí Major */
    faultLevel?: Partial<Record<"actuator" | "stepTimeout" | "analog" | "motorFault", ValeoFaultLevel>>;
    /** hlídací čas aktoru bez kroku se zpětným hlášením [ms] */
    defaultTimeoutMs?: number;
    /** anglické popisy zařízení podle jména (`Y4` → „Front clamp cylinder“); jinak obecný popis třídy */
    devEn?: Record<string, string>;
    /** jména rutin (SPEC 1.6 NÁVRH); klíče viz `VALEO_ROUTINES` */
    routines?: Partial<Record<keyof typeof VALEO_ROUTINES, string>>;
}
/** Výchozí jména rutin — NÁVRH ze SPEC 1.6 (standard si v názvech odporuje). */
export declare const VALEO_ROUTINES: {
    readonly combiGene: "R00_Combi_gene";
    readonly combiModes: "R10_Combi_Operation_modes";
    readonly combiGeneral: "R11_Combi_General";
    readonly timers: "R20_Timers";
    readonly powerOn: "R39_G7_PowerOn";
    readonly opModes: "R40_G7_Operation_modes";
    readonly changeRef: "R41_G7_Change_reference";
    readonly outputs: "R70_Outputs";
    readonly faults: "R80_Faults";
    readonly hmi: "R90_HMI_General";
    readonly banner: "R91_HMI_Message_Banner";
    readonly predefined: "R999_Predefined_parameters";
    readonly combiStation: "R10_Combi_specific";
};
/**
 * Bity HMI (NÁVRH — SPEC 3.4 pole `HMI.MB` momentová, `HMI.B` trvalá; čísla NEURČENA standardem).
 * IR: `modeAuto` = AUTO_SELECT, `cmdAutoStart` = CYCLE_START, `cmdAck` = FAULT_ACK.
 */
export declare const VALEO_HMI: {
    readonly AUTO_SELECT: "HMI.B[0]";
    readonly POWER_ON: "HMI.MB[0]";
    readonly POWER_OFF: "HMI.MB[1]";
    readonly FAULT_ACK: "HMI.MB[2]";
    readonly CYCLE_START: "HMI.MB[3]";
    readonly CYCLE_STOP: "HMI.MB[4]";
};
export declare const VALEO_SOFTWARE_REVISION = "34.00";
export interface ValeoRung {
    text: string;
    comment?: string;
}
export interface ValeoRoutine {
    name: string;
    desc: string;
    rungs: ValeoRung[];
}
export interface ValeoProgram {
    name: string;
    desc: string;
    routines: ValeoRoutine[];
}
export interface ValeoTag {
    name: string;
    type: string;
    dim?: number;
    desc?: string;
    comments?: Array<[string, string]>;
    alias?: string;
}
export interface ValeoMember {
    name: string;
    type: string;
    dim?: number;
    desc?: string;
}
export interface ValeoUdt {
    name: string;
    desc: string;
    members: ValeoMember[];
}
export interface ValeoIo {
    key: string;
    tag: string;
    spec: string;
    dir: IoEntry["dir"];
    desc: string;
    general: boolean;
}
export interface ValeoModel {
    controller: string;
    processor: string;
    minorRev: number;
    station: string;
    general: string;
    vars: string;
    genVars: string;
    move: string;
    udts: ValeoUdt[];
    tags: ValeoTag[];
    programs: ValeoProgram[];
    io: ValeoIo[];
    /** DINT tagy grafcetů (obecné i stanice) */
    grafcets: string[];
    /** grafcet stanice (hlavní) a krok IR → bit */
    mainGrafcet: string | null;
    steps: Array<{
        g: string;
        bit: number;
    }>;
    /** obecné grafcety */
    powerOn: string;
    opModes: string;
    /** co model PLCdesk neumí a výstup nahradil TODO (README, test lintu `unwritten`) */
    todo: string[];
    notes: string[];
    options: Required<Omit<ValeoLadOptions, "devEn" | "routines" | "faultLevel">> & {
        faultLevel: Record<string, ValeoFaultLevel>;
        routines: Record<string, string>;
    };
}
/** Celý model výstupu Valeo LAD z projektu (bez zápisu textu). */
export declare function buildValeoModel(prj0: Project, o?: ValeoLadOptions): ValeoModel;
/** Lint vygenerovaných příček (valeo_rll.ts `lintRll`) s vnitřními bity stanice / General. */
export declare function lintValeoModel(m: ValeoModel): LintFinding[];
/** Celý Controller L5X (Studio 5000 v34): datové typy, tagy controlleru, programy s rutinami RLL, MainTask. */
export declare function valeoL5X(m: ValeoModel, banner?: string): string;
/** Aliasy I/O jako CSV (Tools → Import → Tags and Logic Comments) — náhradní cesta, když import L5X aliasy bez modulů odmítne. */
export declare function valeoAliasCsv(m: ValeoModel): string;
/** Přehled lintu jako text (soubor Valeo_Lint.txt). */
export declare function valeoLintText(f: LintFinding[]): string;
/** Statistika výstupu (zpráva, README). */
export declare function valeoStats(m: ValeoModel, lint: LintFinding[]): {
    programs: number;
    routines: number;
    rungs: number;
    tags: number;
    aliases: number;
    udts: number;
    lint: {
        error: number;
        warn: number;
        info: number;
    };
};
/** Výstup Valeo LAD: L5X, aliasy CSV, README a lint. `name` = jméno L5X (výchozí PLCdesk_Valeo.L5X). */
export declare function valeoLadFiles(prj: Project, o?: ValeoLadOptions, name?: string): {
    files: Record<string, string>;
    model: ValeoModel;
    lint: LintFinding[];
};
/** Pro interpret testů: datové typy, tagy a programy modelu. */
export declare function valeoRllDefs(m: ValeoModel): {
    udts: RllUdt[];
    tags: RllTagDef[];
    programs: RllProgram[];
};
