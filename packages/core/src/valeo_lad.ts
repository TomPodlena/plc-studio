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
import { Project, Device, IoEntry, ioOf, syncIO, outputSafe, isMotionClass, xmlSafe, blankProject } from "./model.js";
import { buildIR, irText, type IrStep } from "./ir.js";
import { irStepTitle } from "./codegen.js";
import { hwLayout, type HwChannel } from "./hardware.js";
import { lxAscii, lxCsvEsc, xmlProblems } from "./logix.js";
import { getLang, setLang } from "./i18n.js";
import { lintRll, type LintFinding, type RllUdt, type RllTagDef, type RllProgram } from "./valeo_rll.js";

/* ============================================================== volby */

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
export const VALEO_ROUTINES = {
  combiGene: "R00_Combi_gene",
  combiModes: "R10_Combi_Operation_modes",
  combiGeneral: "R11_Combi_General",
  timers: "R20_Timers",
  powerOn: "R39_G7_PowerOn",
  opModes: "R40_G7_Operation_modes",
  changeRef: "R41_G7_Change_reference",
  outputs: "R70_Outputs",
  faults: "R80_Faults",
  hmi: "R90_HMI_General",
  banner: "R91_HMI_Message_Banner",
  predefined: "R999_Predefined_parameters",
  combiStation: "R10_Combi_specific",
} as const;

/**
 * Bity HMI (NÁVRH — SPEC 3.4 pole `HMI.MB` momentová, `HMI.B` trvalá; čísla NEURČENA standardem).
 * IR: `modeAuto` = AUTO_SELECT, `cmdAutoStart` = CYCLE_START, `cmdAck` = FAULT_ACK.
 */
export const VALEO_HMI = {
  AUTO_SELECT: "HMI.B[0]",
  POWER_ON: "HMI.MB[0]",
  POWER_OFF: "HMI.MB[1]",
  FAULT_ACK: "HMI.MB[2]",
  CYCLE_START: "HMI.MB[3]",
  CYCLE_STOP: "HMI.MB[4]",
} as const;

export const VALEO_SOFTWARE_REVISION = "34.00";
const END = 31;

/* ======================================================= model výstupu */

export interface ValeoRung { text: string; comment?: string }
export interface ValeoRoutine { name: string; desc: string; rungs: ValeoRung[] }
export interface ValeoProgram { name: string; desc: string; routines: ValeoRoutine[] }
export interface ValeoTag { name: string; type: string; dim?: number; desc?: string; comments?: Array<[string, string]>; alias?: string }
export interface ValeoMember { name: string; type: string; dim?: number; desc?: string }
export interface ValeoUdt { name: string; desc: string; members: ValeoMember[] }
export interface ValeoIo { key: string; tag: string; spec: string; dir: IoEntry["dir"]; desc: string; general: boolean }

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
  steps: Array<{ g: string; bit: number }>;
  /** obecné grafcety */
  powerOn: string;
  opModes: string;
  /** co model PLCdesk neumí a výstup nahradil TODO (README, test lintu `unwritten`) */
  todo: string[];
  notes: string[];
  options: Required<Omit<ValeoLadOptions, "devEn" | "routines" | "faultLevel">> & { faultLevel: Record<string, ValeoFaultLevel>; routines: Record<string, string> };
}

/* ======================================================= pomocné RLL */

const XIC = (o: string) => "XIC(" + o + ")";
const XIO = (o: string) => "XIO(" + o + ")";
const OTE = (o: string) => "OTE(" + o + ")";
/** Paralelní větve `[a ,b ]` (jedna větev = bez závorek). */
const par = (legs: string[]) => legs.length === 1 ? legs[0] : "[" + legs.join(" ,") + " ]";
const trans = (g: string, from: number, to: number, cond: string) => XIC(g + "." + from) + cond + "[OTL(" + g + "." + to + ") ,OTU(" + g + "." + from + ") ];";
const todoRung = (text: string): ValeoRung => ({ text: "NOP();", comment: "TODO: " + text });
const pad2 = (n: number) => String(n).padStart(2, "0");
/** Číslo do operandu RLL (bez exponentu, REAL s tečkou). */
function num(v: number): string {
  if (!Number.isFinite(v)) return "0.0";
  if (Number.isInteger(v)) return v.toFixed(1);
  return String(+v.toFixed(6));
}
const ms = (s: number) => Math.max(0, Math.round((Number(s) || 0) * 1000));

/** Anglický popis třídy a signálu (popis zařízení v projektu je česky). */
const CLS_EN: Record<string, string> = {
  Motor: "motor", Ventil: "valve / cylinder", AnalogIn: "analog input", AnalogOut: "analog output", DI: "digital input", DO: "digital output",
  Vfd: "frequency converter", PosDrive: "positioning drive", PropValve: "proportional valve", Axis: "servo axis",
};
const SIG_EN: Record<string, string> = {
  fbkOpen: "at work position", fbkClosed: "at home position", outOpen: "command to work position",
  fbkRunning: "running feedback", fault: "fault", outRun: "run command", in: "input", out: "output",
  raw: "analog value", ready: "ready", atSpeed: "at speed", outRev: "reverse", outReset: "reset", rawSpeed: "speed setpoint",
  rawAct: "actual value", inPos: "in position", homed: "homed", outEnable: "enable", outStart: "start", outHome: "homing", outHalt: "halt",
  rawSp: "setpoint",
};

/** Úprava jmen pro Logix: [A-Za-z0-9_], bez `__` a `_` na konci, max. 40 znaků. */
function lxName(s: string): string {
  const n = lxAscii(s).replace(/[^A-Za-z0-9_]/g, "_").replace(/_+/g, "_").replace(/_$/, "");
  return (/^[A-Za-z_]/.test(n) ? n : "X" + n).slice(0, 40);
}

/** Jazyk jádra na dobu generování (irStepTitle čte texty přes `trx`). */
function withLang<T>(l: "en", fn: () => T): T {
  const prev = getLang();
  setLang(l);
  try { return fn(); } finally { setLang(prev); }
}

/* ===================================================== sestavení modelu */

/** Celý model výstupu Valeo LAD z projektu (bez zápisu textu). */
export function buildValeoModel(prj0: Project, o: ValeoLadOptions = {}): ValeoModel {
  return withLang("en", () => build(prj0, o));
}

function build(prj0: Project, o: ValeoLadOptions): ValeoModel {
  /* kopie projektu: bez I/O tabulky ji doplní stávající přiřazení PLCdesk (syncIO + sestava hardwaru) */
  const prj: Project = Object.assign(blankProject(), JSON.parse(JSON.stringify(outputSafe(prj0))));
  if (!prj.io.length && prj.devices.length) syncIO(prj);
  const R = { ...VALEO_ROUTINES, ...(o.routines || {}) } as Record<keyof typeof VALEO_ROUTINES, string>;
  const P = lxName(o.prefix || "A10");
  const GP = lxName(o.genPrefix || "_00");
  const stationName = lxName(o.stationName || "Station");
  const gname = lxName(o.grafcetName || "Main");
  const opt = {
    prefix: P, stationName, genPrefix: GP, grafcetName: gname,
    controllerName: lxName(o.controllerName || "PLCdesk_" + P),
    processorType: o.processorType || "",
    minorRev: o.minorRev ?? 11,
    maxSteps: Math.min(30, Math.max(1, o.maxSteps ?? 30)),
    subSteps: Math.min(28, Math.max(1, o.subSteps ?? 28)),
    autocheck: o.autocheck ?? true,
    firstScanInit: o.firstScanInit ?? true,
    minorBlocksAuto: o.minorBlocksAuto ?? true,
    stationUdt: o.stationUdt || "b",
    ioVariant: o.ioVariant || "auto",
    box: o.box ?? 0,
    defaultTimeoutMs: o.defaultTimeoutMs ?? 5000,
    faultLevel: { actuator: "Major", stepTimeout: "Major", analog: "Major", motorFault: "Major", ...(o.faultLevel || {}) } as Record<string, ValeoFaultLevel>,
    routines: R as Record<string, string>,
  };
  const devEn = o.devEn || {};
  const ir = buildIR(prj);
  const todo: string[] = [], notes: string[] = [];

  /* jména (SPEC 4.4) */
  const ST = lxName(P + "_" + stationName);          // program stanice = tag UDT_Station
  const GS = "_Gen_Station", GV = "_Gen", MOVE = P + "_Move", HMI = "HMI";
  const PG = GP + "_G7_PowerOn", OG = GP + "_G7_Operation_modes";
  const G = P + "_G7_" + gname;
  /* členy UDT_Station: verze b (obr. s.28 + doplňky SPEC 3.1), verze a = předpona B_ (text s.28–29) */
  const VA: Record<string, string> = { Auto_mode: "B_Auto_mode", Auto_Adsq: "B_Auto_AdSq", Init_Adsq: "B_Init_AdSq", Major_Fault: "B_Major_Fault",
    Minor_Fault: "B_Minor_Fault", Initial_conditions: "B_Initial_conditions", Init_request: "B_Init_request", Init_completed: "B_Init_completed",
    Raz_G7_request: "B_Raz_G7_request", Step_by_step_active: "B_Step_mode" };
  const mn = (k: string) => opt.stationUdt === "a" && VA[k] ? VA[k] : k;
  const S = (k: string) => ST + "." + mn(k);
  const GSm = (k: string) => GS + "." + mn(k);

  /* -------------------------------------------------------------- I/O */
  const L = hwLayout(prj, "rockwell");
  const processor = opt.processorType || L.cpu.opt?.orderCode || L.cpu.custom || "5069-L306ER";
  const genDev = new Set<number>([...ir.enable.inputs.map(x => x.dev.id), ...prj.devices.filter(d => d.cls === "DO" && d.role).map(d => d.id)]);
  const remote = [...L.ch.values()].some(k => k.mod.station > 0);
  const variant = opt.ioVariant === "auto" ? (remote ? "D" : "C") : opt.ioVariant;
  const devName = (d: Device) => d.name + " " + (devEn[d.name] || CLS_EN[d.cls] || d.cls);
  const io: ValeoIo[] = [];
  const ioTag = new Map<string, string>();
  const used = new Set<string>();
  for (const e of prj.io) {
    const d = prj.devices.find(x => x.id === e.devId);
    if (!d) continue;
    const k: HwChannel | undefined = L.ch.get(e);
    const general = genDev.has(d.id);
    const pre = general ? GP : P;
    let name: string, spec = "";
    if (k) {
      const an = e.dir === "AI" || e.dir === "AO", inp = e.dir === "DI" || e.dir === "AI";
      const type = (k.mod.station > 0 ? "IP" : "") + (an ? (inp ? "AI" : "AO") : (inp ? "I" : "O"));
      const card = pad2(k.mod.slot), ch = pad2(k.no), box = String(opt.box), rack = String(k.mod.station);
      const s = variant === "A" ? type + card + ch : variant === "B" ? type + box + rack + card + ch
        : variant === "C" ? pre + type + card + ch : pre + type + box + rack + card + ch;
      name = s.startsWith("_") ? s : "_" + s;       // PLC tag = „_“ + řetězec MSI (MSI s.12; `_00…` už podtržítko má)
      spec = (k.mod.station === 0 ? "Local:" : "RIO" + k.mod.station + ":") + k.mod.slot + ":" + (inp ? "I" : "O") + "." + (an ? "Ch" : "Pt") + pad2(k.no) + ".Data";
    } else {
      name = lxName("_" + pre + "_" + d.name + "_" + e.sig);
      todo.push("I/O " + d.name + "." + e.sig + " has no channel in the PLCdesk hardware layout (base tag " + name + ", no alias)");
    }
    while (used.has(name.toLowerCase())) name = lxName(name + "_x");
    used.add(name.toLowerCase());
    ioTag.set(e.key, name);
    io.push({ key: e.key, tag: name, spec, dir: e.dir, general, desc: lxAscii(devName(d) + " - " + (SIG_EN[e.sig] || e.sig) + (spec ? " [" + spec + "]" : "")) });
  }
  const A = (e: IoEntry | undefined) => e ? ioTag.get(e.key)! : "";

  /* ------------------------------------------------- alokace proměnných */
  const alloc = () => ({ T: 0, B: 0, Real: 0, presets: [] as Array<[number, number, string]> });
  const sv = alloc(), gv = alloc();
  const timer = (a: ReturnType<typeof alloc>, tag: string, pre: number, why: string) => {
    const n = a.T++;
    a.presets.push([n, pre, why]);
    return tag + ".T[" + n + "]";
  };
  const fCount: Record<ValeoFaultLevel, number> = { Major: 0, Minor: 0, Event: 0 };
  const fTexts: Array<[string, string]> = [];
  const FMEM: Record<ValeoFaultLevel, string> = { Major: "Fault_Major", Minor: "Fault_Minor", Event: "Fault_Event" };
  const fault = (lvl: ValeoFaultLevel, text: string) => {
    const b = fCount[lvl]++;
    const op = "." + FMEM[lvl] + "[" + (b >> 5) + "]." + (b & 31);
    fTexts.push([op, lxAscii(text)]);
    return ST + op;
  };
  const gFault: Array<[string, string]> = [];

  /* ----------------------------------------------------------- sekvence */
  const steps = ir.seq?.steps || [];
  const N = steps.length;
  const grafcets: string[] = [PG, OG];
  const stepRef: Array<{ g: string; bit: number }> = [];
  type Graf = { tag: string; routine: string; desc: string; rungs: ValeoRung[]; bitDesc: Map<number, string> };
  const grafs: Graf[] = [];
  /* handshake mezer mezi podgrafcety: výstup zapnutý v posledním kroku části drží i v mezeře */
  const gapRefs = new Map<number, string[]>();
  const sub = N > opt.maxSteps;
  if (N) {
    grafcets.push(G);
    if (!sub) {
      steps.forEach((_, j) => stepRef.push({ g: G, bit: j + 1 }));
      grafs.push({ tag: G, routine: "R30_G7_" + gname, desc: "Station automatic cycle grafcet (PLCdesk sequence)", rungs: [], bitDesc: new Map() });
    } else {
      const size = opt.subSteps, K = Math.ceil(N / size);
      if (2 * K > 30) throw new Error("Valeo LAD: " + N + " steps need " + K + " sub-grafcets, max. 15 (main grafcet bits 1..30)");
      grafs.push({ tag: G, routine: "R30_G7_" + gname, desc: "Station main grafcet - calls sub-grafcets (PLC s.44-46 handshake)", rungs: [], bitDesc: new Map() });
      for (let k = 1; k <= K; k++) {
        const tag = G + "_" + k;
        grafcets.push(tag);
        grafs.push({ tag, routine: "R" + (30 + k) + "_G7_" + gname + "_" + k, desc: "Station sub-grafcet " + k + " (PLCdesk steps " + ((k - 1) * size + 1) + "-" + Math.min(N, k * size) + ")", rungs: [], bitDesc: new Map() });
        for (let t = 0; t < size && (k - 1) * size + t < N; t++) stepRef.push({ g: tag, bit: 2 + t });
      }
      for (let k = 1; k < K; k++) {
        const last = k * size - 1, nk = 2 + size;
        gapRefs.set(last, [G + "_" + k + "." + nk, G + "." + (2 * k + 1), G + "_" + (k + 1) + ".1"]);
      }
    }
  }
  const ref = (j: number) => stepRef[j].g + "." + stepRef[j].bit;

  /* povely sekvence: kroky IR, ve kterých je povel TRUE (stav drží od kroku set do kroku reset) */
  const onSteps = new Map<string, number[]>();
  const endState = new Map<string, boolean>();
  {
    const st = new Map<string, boolean>();
    steps.forEach((s, j) => {
      if (s.set) st.set(s.set.var, s.set.value);
      for (const [v, on] of st) if (on) { if (!onSteps.has(v)) onSteps.set(v, []); onSteps.get(v)!.push(j); }
    });
    for (const [v, on] of st) endState.set(v, on);
  }
  const seqVar = (d: Device) => (d.cls === "Motor" ? "seqRun_" : "seqOpen_") + d.name;
  const autoRefs = (d: Device): string[] => {
    const out: string[] = [];
    for (const j of onSteps.get(seqVar(d)) || []) { out.push(ref(j)); for (const g of gapRefs.get(j) || []) out.push(g); }
    return [...new Set(out)];
  };

  /* ------------------------------------------------------------ rutiny */
  const st10: ValeoRung[] = [], st20: ValeoRung[] = [], st70: ValeoRung[] = [], st80: ValeoRung[] = [];
  const ge10: ValeoRung[] = [], ge70: ValeoRung[] = [], ge80: ValeoRung[] = [];
  const AdSq = XIC(S("Auto_Adsq"));
  const actuators = prj.devices.filter(d => d.cls === "Ventil" || d.cls === "Motor");
  const moveIdx = new Map<number, number>();
  actuators.forEach((d, i) => moveIdx.set(d.id, i));
  const moveDim = Math.max(10, Math.ceil(actuators.length / 10) * 10);
  const moveCmt: Array<[string, string]> = actuators.map((d, i) => ["[" + i + "]", lxAscii(devName(d))]);

  /* R10 stanice: stav z General, Auto_mode → Auto_Adsq (SPEC 2.7), výchozí podmínky */
  st10.push({ text: XIC(GSm("Power_ON")) + OTE(S("Power_ON")) + ";", comment: "Station power ON (from General PowerOn grafcet)" });
  st10.push({ text: XIC(GSm("Auto_mode")) + XIO(S("Major_Fault")) + (opt.minorBlocksAuto ? XIO(S("Minor_Fault")) : "") + OTE(S("Auto_mode")) + ";",
    comment: "Station automatic mode: General auto mode and no station fault (PLC s.47-48). A fault freezes the grafcet in its current step." });
  st10.push({ text: XIC(S("Auto_mode")) + OTE(S("Auto_Adsq")) + ";", comment: "Advance sequence bit of the station (PLC s.29, s.47).\nTODO: step-by-step mode (Step_by_step_active) - logic not defined by the standard and not in the PLCdesk model." });
  st10.push({ text: XIC(GSm("Manual_mode")) + OTE(S("Manual_mode")) + ";", comment: "Station manual mode (from General operation modes grafcet)" });
  {
    /* výchozí podmínky: aktory, které sekvence na konci cyklu nechává v klidu, musí být v klidu (autokontrola) */
    const ic: string[] = [];
    for (const d of actuators) {
      if (!onSteps.has(seqVar(d)) || endState.get(seqVar(d))) continue;
      const x = ioOf(prj, d);
      if (d.cls === "Ventil") { if (x.fbkClosed) ic.push(XIC(A(x.fbkClosed))); if (x.fbkOpen) ic.push(XIO(A(x.fbkOpen))); }
      else if (x.fbkRunning) ic.push(XIO(A(x.fbkRunning)));
    }
    st10.push({ text: XIC(S("Power_ON")) + ic.join("") + OTE(S("Initial_conditions") + "[0]") + ";",
      comment: "Initial conditions of the station (PLC s.29): actuators the PLCdesk sequence leaves at home at the end of the cycle are at home.\nDerived from the PLCdesk sequence - confirm with Valeo. Product presence is part of the first steps of the sequence." });
  }
  /* analogové vstupy: škálování do <P>.Real[] (Combi = výpočty, PLC s.64); 5069 analog = REAL 0-100 % (logix.ts) */
  const analogReal = new Map<number, string>();
  for (const d of prj.devices.filter(x => x.cls === "AnalogIn")) {
    const raw = ioOf(prj, d).raw;
    if (!raw) continue;
    const r = P + ".Real[" + sv.Real++ + "]";
    analogReal.set(d.id, r);
    const k = ((Number(d.rmax) || 0) - (Number(d.rmin) || 0)) / 100;
    st10.push({ text: "CPT(" + r + "," + num(Number(d.rmin) || 0) + "+" + A(raw) + "*" + num(k) + ");",
      comment: lxAscii(devName(d)) + ": scaled value [" + lxAscii(d.unit || "") + "] = rmin + raw(0..100 %) * (rmax - rmin) / 100" });
  }

  /* grafcet stanice */
  const motionBits = new Map<number, string>();
  const condOf = (s: IrStep, j: number): { cond: string; text: string } => {
    const c = s.cond;
    if (c.kind === "time") {
      const t = timer(sv, P, ms(s.timeS), "step " + (j + 1) + " time");
      st20.push({ text: XIC(ref(j)) + "TON(" + t + "," + ms(s.timeS) + ",0);", comment: "Step " + (j + 1) + ": " + (s.op === "dwell" ? "dwell" : "transition by time") + " " + s.timeS + " s" });
      return { cond: XIC(t + ".DN"), text: "after " + s.timeS + " s" };
    }
    if (c.kind === "fbk" && c.io) {
      const a = A(c.io), d = s.dev;
      if (d && d.cls === "Ventil" && opt.autocheck) {
        const x = ioOf(prj, d), work = A(x.fbkOpen), home = A(x.fbkClosed);
        if (s.op === "open" && work) return { cond: XIC(work) + (home ? XIO(home) : ""), text: d.name + " at work position" + (home ? " and not at home (self-check)" : "") };
        if (s.op === "close" && home) return { cond: XIC(home) + (work ? XIO(work) : ""), text: d.name + " at home position" + (work ? " and not at work (self-check)" : "") };
      }
      if (d && (d.cls === "DI") && (s.op === "waitOn" || s.op === "waitOff")) {
        /* čekání na vstup: hlídací čas kroku (IR: timeout → porucha stroje) */
        const t = timer(sv, P, ms(s.timeS), "step " + (j + 1) + " watchdog");
        st20.push({ text: XIC(ref(j)) + AdSq + "TON(" + t + "," + ms(s.timeS) + ",0);", comment: "Step " + (j + 1) + ": watchdog " + s.timeS + " s waiting for " + d.name });
        const f = fault(opt.faultLevel.stepTimeout, "Step " + (j + 1) + ": timeout " + s.timeS + " s waiting for " + devName(d) + (c.neg ? " OFF" : " ON"));
        st80.push({ text: AdSq + XIC(ref(j)) + XIC(t + ".DN") + "OTL(" + f + ");", comment: "Step " + (j + 1) + " watchdog: " + lxAscii(devName(d)) + " not " + (c.neg ? "OFF" : "ON") + " within " + s.timeS + " s" });
      }
      return { cond: (c.neg ? XIO(a) : XIC(a)), text: (d ? d.name + " " : "") + (c.neg ? "OFF" : "ON") };
    }
    if (c.kind === "fbk" && c.expr) {
      const b = P + ".B[" + sv.B++ + "]";
      motionBits.set(j, b);
      const what = s.dev ? s.dev.name + " (" + s.dev.cls + ")" : "?";
      st10.push(todoRung("step " + (j + 1) + " transition " + b + " = feedback of " + what + ": " + lxAscii(irText(c.expr, { L: n => n, R: t => t, real: v => String(v) })) +
        ". Drive / axis interface (R60_Specif_Axis, PLC s.20) is not generated by the Valeo LAD profile."));
      todo.push("step " + (j + 1) + ": " + what + " feedback bit " + b + " not generated (drives / axes)");
      return { cond: XIC(b), text: what + " done (TODO " + b + ")" };
    }
    return { cond: "", text: "immediately (" + (s.dev ? s.dev.name + " has no feedback" : "no condition") + ")" };
  };
  const stepTitle = (s: IrStep): string => {
    const d = s.dev;
    const n = d ? d.name : "?";
    const t = s.op === "open" ? n + " to work position" : s.op === "close" ? n + " to home position" : s.op === "run" && d?.cls === "Motor" ? n + " start"
      : s.op === "stop" && d?.cls === "Motor" ? n + " stop" : s.op === "waitOn" ? "Wait for " + n + " ON" : s.op === "waitOff" ? "Wait for " + n + " OFF"
      : s.op === "dwell" ? "Dwell " + s.timeS + " s" : irStepTitle(s);
    return lxAscii(t + (d && devEn[d.name] ? " - " + devEn[d.name] : ""));
  };
  if (N) {
    const initLegs = (g: string) => [XIC(g + "." + END), "EQU(" + g + ",0)", ...(opt.firstScanInit ? ["XIC(S:FS)"] : []), XIO(S("Auto_mode")) + XIC(S("Raz_G7_request"))];
    const initRung = (g: string): ValeoRung => ({ text: par(initLegs(g)) + "[MOV(0," + g + ") ,OTL(" + g + ".0) ];",
      comment: g + ": init rung (PLC s.36" + (opt.firstScanInit ? ", first scan variant for machines without INIT s.41" : "") + "): end of sequence or no active step -> step 0.\n" +
        "Reset of grafcets (RAZ) outside automatic mode by " + S("Raz_G7_request") + " (logic not defined by the standard - NAVRH, confirm with Valeo)." });
    const start = AdSq + XIO(GSm("End_of_cycle_req")) + XIC(S("Initial_conditions") + "[0]");
    const startTxt = "auto advance, no end-of-cycle request, initial conditions OK";
    const stepRungs = (gr: Graf, j: number, to: number, toG: string) => {
      const s = steps[j], { cond, text } = condOf(s, j), from = stepRef[j].bit;
      gr.bitDesc.set(from, "Step " + (j + 1) + ": " + stepTitle(s));
      gr.rungs.push({ text: trans(gr.tag, from, to, AdSq + cond), comment: gr.tag + ": Step" + from + "=>Step" + to + " - " + lxAscii(text) + (toG ? " (" + toG + ")" : "") });
    };
    if (!sub) {
      const gr = grafs[0];
      gr.bitDesc.set(0, "Initial step - waiting for automatic cycle start");
      gr.bitDesc.set(END, "End of sequence (no operation)");
      gr.rungs.push(initRung(G));
      gr.rungs.push({ text: trans(G, 0, 1, start), comment: G + ": Step0=>Step1 - " + startTxt });
      steps.forEach((_, j) => stepRungs(gr, j, j === N - 1 ? END : j + 2, j === N - 1 ? "end of cycle" : ""));
    } else {
      const size = opt.subSteps, K = grafs.length - 1, M = grafs[0];
      M.bitDesc.set(0, "Initial step - waiting for automatic cycle start");
      M.bitDesc.set(END, "End of sequence (no operation)");
      M.rungs.push(initRung(G));
      M.rungs.push({ text: trans(G, 0, 1, start), comment: G + ": Step0=>Step1 - " + startTxt });
      for (let k = 1; k <= K; k++) {
        const Sg = grafs[k], a = 2 * k - 1, m = Math.min(size, N - (k - 1) * size), nk = 2 + m;
        M.bitDesc.set(a, "Call sub-grafcet " + Sg.tag);
        M.bitDesc.set(a + 1, "Wait for end of sub-grafcet " + Sg.tag);
        M.rungs.push({ text: trans(G, a, a + 1, AdSq + XIC(Sg.tag + ".1")), comment: G + ": Step" + a + "=>Step" + (a + 1) + " - " + Sg.tag + " confirmed the call" });
        M.rungs.push({ text: trans(G, a + 1, k === K ? END : a + 2, AdSq + XIC(Sg.tag + "." + nk)), comment: G + ": Step" + (a + 1) + "=>Step" + (k === K ? END : a + 2) + " - " + Sg.tag + " finished" });
        Sg.bitDesc.set(0, "Initial step - waiting for call from " + G);
        Sg.bitDesc.set(1, "Feedback for call");
        Sg.bitDesc.set(nk, "Feedback for end");
        Sg.bitDesc.set(END, "End of sequence (no operation)");
        Sg.rungs.push(initRung(Sg.tag));
        Sg.rungs.push({ text: trans(Sg.tag, 0, 1, AdSq + XIC(G + "." + a)), comment: Sg.tag + ": Step0=>Step1 - called by " + G + "." + a });
        Sg.rungs.push({ text: trans(Sg.tag, 1, 2, AdSq + XIC(G + "." + (a + 1))), comment: Sg.tag + ": Step1=>Step2 - " + G + " received the feedback" });
        for (let t = 0; t < m; t++) {
          const j = (k - 1) * size + t;
          stepRungs(Sg, j, t === m - 1 ? nk : 3 + t, t === m - 1 ? "feedback for end" : "");
        }
        Sg.rungs.push({ text: trans(Sg.tag, nk, END, AdSq + XIO(G + "." + (a + 1))), comment: Sg.tag + ": Step" + nk + "=>Step" + END + " - end of grafcet feedback received by " + G });
      }
    }
  }

  /* aktory: MOVE UDT, výstup (jediná OTE), hlídání Home / Work a discordance */
  const presetMax = (d: Device, op: string) => {
    const ts = steps.filter(s => s.dev?.id === d.id && s.op === op && s.cond.kind === "fbk").map(s => ms(s.timeS));
    return ts.length ? Math.max(...ts) : opt.defaultTimeoutMs;
  };
  const LV = opt.faultLevel;
  for (const d of actuators) {
    const x = ioOf(prj, d), k = moveIdx.get(d.id)!, mv = MOVE + "[" + k + "]";
    const out = d.cls === "Ventil" ? A(x.outOpen) : A(x.outRun);
    const work = d.cls === "Ventil" ? A(x.fbkOpen) : A(x.fbkRunning), home = d.cls === "Ventil" ? A(x.fbkClosed) : "";
    const nm = lxAscii(devName(d));
    st70.push({ text: OTE(mv + ".MSP") + ";", comment: "TODO: " + nm + ": mechanical safety condition for movement + (PLC s.30) - not in the PLCdesk model; define interlocks before acceptance." });
    if (d.cls === "Ventil") st70.push({ text: OTE(mv + ".MSM") + ";", comment: "TODO: " + nm + ": mechanical safety condition for movement - (PLC s.30) - not in the PLCdesk model." });
    if (work) st70.push({ text: XIC(work) + OTE(mv + ".EMP") + ";", comment: nm + ": end position + reached (HMI animation)" });
    if (home) st70.push({ text: XIC(home) + OTE(mv + ".EMM") + ";", comment: nm + ": end position - reached (HMI animation)" });
    if (!out) continue;
    const refs = autoRefs(d);
    const legs = [...(refs.length ? [XIC(S("Auto_mode")) + par(refs.map(XIC))] : []), XIC(S("Manual_mode")) + XIC(mv + ".MCP")];
    st70.push({ text: XIC(GSm("Power_ON")) + par(legs) + XIC(mv + ".MSP") + OTE(out) + ";",
      comment: nm + ": " + (d.cls === "Ventil" ? "command to work position" : "run command") + " - automatic in steps " +
        ((onSteps.get(seqVar(d)) || []).map(j => j + 1).join(", ") || "none") + ", manual by HMI (MCP)." +
        (d.cls === "Ventil" ? "\nMonostable (one coil): MCM / home = output off. TODO: bistable 5/2 and 5/3 valves (two coils, OTL/OTU in one rung, PLC s.58) - not in the PLCdesk model." : "") });
    if (d.cls === "Ventil") {
      if (work) {
        const t = timer(sv, P, presetMax(d, "open"), d.name + " work watchdog");
        st20.push({ text: AdSq + XIC(out) + XIO(work) + "TON(" + t + "," + presetMax(d, "open") + ",0);", comment: nm + ": watchdog movement to work position" });
        st80.push({ text: AdSq + XIC(out) + XIO(work) + XIC(t + ".DN") + "OTL(" + fault(LV.actuator, nm + ": timeout work position (check sensor " + work + ")") + ");", comment: nm + ": timeout work position" });
      }
      if (home) {
        const t = timer(sv, P, presetMax(d, "close"), d.name + " home watchdog");
        st20.push({ text: AdSq + XIO(out) + XIO(home) + "TON(" + t + "," + presetMax(d, "close") + ",0);", comment: nm + ": watchdog movement to home position" });
        st80.push({ text: AdSq + XIO(out) + XIO(home) + XIC(t + ".DN") + "OTL(" + fault(LV.actuator, nm + ": timeout home position (check sensor " + home + ")") + ");", comment: nm + ": timeout home position" });
      }
      if (work && home) st80.push({ text: AdSq + XIC(home) + XIC(work) + "OTL(" + fault(LV.actuator, nm + ": discordance - home and work sensors both ON") + ");", comment: nm + ": discordance (both sensors ON)" });
    } else {
      if (work) {
        const tr = timer(sv, P, presetMax(d, "run"), d.name + " run watchdog"), ts = timer(sv, P, presetMax(d, "stop"), d.name + " stop watchdog");
        st20.push({ text: AdSq + XIC(out) + XIO(work) + "TON(" + tr + "," + presetMax(d, "run") + ",0);", comment: nm + ": watchdog running feedback" });
        st20.push({ text: AdSq + XIO(out) + XIC(work) + "TON(" + ts + "," + presetMax(d, "stop") + ",0);", comment: nm + ": watchdog stop feedback" });
        st80.push({ text: AdSq + XIC(out) + XIO(work) + XIC(tr + ".DN") + "OTL(" + fault(LV.actuator, nm + ": no running feedback (check " + work + ")") + ");", comment: nm + ": timeout running feedback" });
        st80.push({ text: AdSq + XIO(out) + XIC(work) + XIC(ts + ".DN") + "OTL(" + fault(LV.actuator, nm + ": running feedback stays ON after stop (check " + work + ")") + ");", comment: nm + ": timeout stop feedback" });
      }
      if (x.fault) st80.push({ text: XIC(A(x.fault)) + "OTL(" + fault(LV.motorFault, nm + ": motor protection / drive fault (" + A(x.fault) + ")") + ");", comment: nm + ": fault input" });
    }
  }
  /* analogové výstupy (konstanta = žádaná hodnota projektu) a meze analogových vstupů */
  for (const d of prj.devices) {
    const x = ioOf(prj, d), nm = lxAscii(devName(d));
    if (d.cls === "AnalogOut" && x.raw) {
      const sp = Number.isFinite(d.setpoint) ? Number(d.setpoint) : 0, span = ((Number(d.rmax) || 0) - (Number(d.rmin) || 0)) || 1;
      st70.push({ text: "MOV(" + num((sp - (Number(d.rmin) || 0)) / span * 100) + "," + A(x.raw) + ");",
        comment: nm + ": setpoint " + sp + " " + lxAscii(d.unit || "") + " as 0..100 % of the module range" + (Number.isFinite(d.setpoint) ? "" : "\nTODO: no setpoint in the PLCdesk model (0 written)") });
    }
    if (d.cls === "AnalogIn" && analogReal.has(d.id)) {
      const r = analogReal.get(d.id)!;
      if (Number.isFinite(d.limLo)) st80.push({ text: "LES(" + r + "," + num(Number(d.limLo)) + ")OTL(" + fault(LV.analog, nm + ": value below " + d.limLo + " " + lxAscii(d.unit || "")) + ");", comment: nm + ": low limit " + d.limLo });
      if (Number.isFinite(d.limHi)) st80.push({ text: "GRT(" + r + "," + num(Number(d.limHi)) + ")OTL(" + fault(LV.analog, nm + ": value above " + d.limHi + " " + lxAscii(d.unit || "")) + ");", comment: nm + ": high limit " + d.limHi });
    }
    if (isMotionClass(d.cls) || d.cls === "Axis") {
      st70.push(todoRung(nm + " (" + d.cls + "): drive / axis outputs, setpoints and faults are not generated by the Valeo LAD profile (R60_Specif_Axis, PLC s.20; Valeo approval of motion AOI, PLC s.21)."));
      todo.push(d.name + " (" + d.cls + "): drive / axis interface not generated");
    }
  }

  /* R80 stanice: stav, reset, nastavení (PLC s.60) */
  const dimF = (lvl: ValeoFaultLevel) => Math.max(1, Math.ceil(fCount[lvl] / 32));
  const fDims = Math.max(10, dimF("Major"), dimF("Minor"), dimF("Event"));
  const statusRungs = (tag: string, m: (k: string) => string, extra: Record<string, string> = {}) => (["Major", "Minor", "Event"] as ValeoFaultLevel[]).map(l => {
    const legs = Array.from({ length: tag === ST ? dimF(l) : 1 }, (_, i) => "NEQ(" + tag + "." + FMEM[l] + "[" + i + "],0)");
    if (extra[l]) legs.push(extra[l]);
    return { text: par(legs) + OTE(m(l === "Event" ? "Event_Active" : l + "_Fault")) + ";", comment: tag + ": " + l + " fault status (PLC s.60)" };
  });
  const resetRung = (tag: string, m: (k: string) => string, dims: Record<string, number>): ValeoRung => ({
    text: XIC(m("Fault_reset")) + (["Major", "Minor"] as ValeoFaultLevel[]).flatMap(l => Array.from({ length: dims[l] }, (_, i) => "MOV(0," + tag + "." + FMEM[l] + "[" + i + "])")).join("") + ";",
    comment: tag + ": reset of major and minor faults by fault acknowledge (PLC s.60-61)" });
  const st80all: ValeoRung[] = [
    { text: XIC(GSm("Fault_reset")) + OTE(S("Fault_reset")) + ";", comment: "Fault acknowledge from General" },
    ...statusRungs(ST, S),
    resetRung(ST, S, { Major: dimF("Major"), Minor: dimF("Minor") }),
    ...(st80.length ? st80 : [{ text: "NOP();", comment: "No station faults in the PLCdesk model" }]),
  ];

  /* ------------------------------------------------------------ General */
  const SAFE = GV + ".B[0]";
  const ensafe = ir.enable.inputs.map(x => XIC(ioTag.get(prj.io.find(e => e.tag === x.tag)!.key)!));
  ge10.push({ text: ensafe.join("") + OTE(SAFE) + ";", comment: ensafe.length ? "Safety chain OK - status from the safety relay / safety PLC (E-stop, guards); no safety logic in the standard PLC (PLC s.52)"
    : "TODO: no E-stop / guard status in the PLCdesk model - safety chain status is always OK" });
  ge10.push({ text: XIC(PG + ".3") + OTE(GSm("Power_ON")) + ";", comment: "Machine power ON (PowerOn grafcet step 3)" });
  ge10.push({ text: par([XIC(OG + ".3"), XIC(OG + ".4")]) + XIC(GSm("Power_ON")) + XIO(GSm("Major_Fault")) + (opt.minorBlocksAuto ? XIO(GSm("Minor_Fault")) : "") + OTE(GSm("Auto_mode")) + ";",
    comment: "Automatic mode (operation modes steps 3 and 4), power ON, no fault (PLC s.47)" });
  ge10.push({ text: XIC(GSm("Auto_mode")) + OTE(GSm("Auto_Adsq")) + ";", comment: "General advance sequence bit" });
  ge10.push({ text: XIC(OG + ".5") + XIC(GSm("Power_ON")) + OTE(GSm("Manual_mode")) + ";", comment: "Manual mode (operation modes step 5)" });
  ge10.push({ text: XIC(OG + ".4") + OTE(GSm("End_of_cycle_req")) + ";", comment: "End of cycle requested (operation modes step 4)" });
  ge10.push({ text: XIC(GSm("End_of_cycle_req")) + (N ? XIC(G + ".0") : "") + OTE(GSm("End_of_cycle_completed")) + ";", comment: "End of cycle completed: station grafcet in the initial step" });

  /* PowerOn grafcet Rev. D (PLC s.52) */
  const pRungs: ValeoRung[] = [];
  pRungs.push({ text: par([XIC(PG + "." + END), "EQU(" + PG + ",0)", "XIC(S:FS)"]) + "[MOV(0," + PG + ") ,OTL(" + PG + ".0) ];", comment: PG + ": init rung; after power-up of the controller always step 0 (no automatic restart, AEPH s.23)" });
  pRungs.push({ text: trans(PG, 0, 1, XIC(SAFE) + XIC(VALEO_HMI.POWER_ON)), comment: PG + ": Step0=>Step1 - safety OK and Power On / Safety reset request.\nTODO: doors OK (doors grafcet R30, PLC s.54) - not in the PLCdesk model." });
  for (const k of [1, 2, 3]) {
    pRungs.push({ text: trans(PG, k, 0, par([XIO(SAFE), XIC(VALEO_HMI.POWER_OFF)])), comment: PG + ": Step" + k + "=>Step0 - safety lost or Power Off" });
    if (k === 1) {
      pRungs.push({ text: trans(PG, 1, 2, XIC(SAFE)), comment: PG + ": Step1=>Step2 - power ON status.\nTODO: PowerON status bit of the safety relay, compressed air and devices ready (PLC s.52) - not in the PLCdesk model." });
      pRungs.push(todoRung(PG + ": Step1=>Step31 PowerON NOK (timeout + fault, PLC s.52) - no PowerON status signal in the PLCdesk model."));
    }
    if (k === 2) pRungs.push({ text: trans(PG, 2, 3, ""), comment: PG + ": Step2=>Step3 - auxiliary step (no operation)" });
  }
  /* Operation modes grafcet Rev. D (PLC s.51) */
  const oRungs: ValeoRung[] = [];
  const PON = GSm("Power_ON");
  oRungs.push({ text: par([XIC(OG + "." + END), "EQU(" + OG + ",0)", "XIC(S:FS)"]) + "[MOV(0," + OG + ") ,OTL(" + OG + ".0) ];", comment: OG + ": init rung; after power-up of the controller always step 0" });
  oRungs.push({ text: trans(OG, 0, 1, XIC(PON)), comment: OG + ": Step0=>Step1 - PowerOn state from the PowerOn grafcet" });
  oRungs.push({ text: trans(OG, 1, END, XIO(PON)), comment: OG + ": Step1=>Step31 - power lost (return to step 0 not defined by the standard - NAVRH)" });
  oRungs.push({ text: trans(OG, 1, 3, XIC(PON) + XIC(VALEO_HMI.AUTO_SELECT) + XIC(VALEO_HMI.CYCLE_START) + XIO(GSm("Major_Fault"))), comment: OG + ": Step1=>Step3 - selector Auto and Cycle start, machine ready (optional preparation step 2 omitted, PLC s.51)" });
  oRungs.push({ text: trans(OG, 1, 5, XIC(PON) + XIO(VALEO_HMI.AUTO_SELECT)), comment: OG + ": Step1=>Step5 - selector Manual" });
  oRungs.push({ text: trans(OG, 3, END, XIO(PON)), comment: OG + ": Step3=>Step31 - power lost (NAVRH)" });
  oRungs.push({ text: trans(OG, 3, 4, par([XIO(VALEO_HMI.AUTO_SELECT), XIC(VALEO_HMI.CYCLE_STOP)])), comment: OG + ": Step3=>Step4 - selector Manual or Cycle stop: end of cycle" });
  oRungs.push({ text: trans(OG, 4, END, par([XIO(PON), XIC(GSm("End_of_cycle_completed"))])), comment: OG + ": Step4=>Step31 - end of cycle completed (or power lost)" });
  oRungs.push({ text: trans(OG, 5, END, par([XIO(PON), XIC(VALEO_HMI.AUTO_SELECT)])), comment: OG + ": Step5=>Step31 - selector Auto (or power lost)" });
  oRungs.push(todoRung(OG + ": Step5=>Step6 / Step6 Setting mode (key switch, PLC s.51, AEPH s.44) - not in the PLCdesk model."));
  oRungs.push(todoRung(OG + ": Step5=>Step7=>Step8 Init mode (init request, init grafcets of stations R46_G7_Init / <P>_G7_<Name>_Init, PLC s.51, HMI s.61-64) - not in the PLCdesk model; stations use the first-scan init variant (PLC s.41)."));

  /* R70 General: role DO (maják, osvětlení…) — AEPH s.35 */
  const flash = "_B_Flashing_Bool_500ms";
  const run = N ? "NEQ(" + G + ",0)" + XIO(G + ".0") + XIO(G + "." + END) : "XIC(_B_False)";
  for (const d of prj.devices.filter(x => x.cls === "DO" && x.role)) {
    const e = ioOf(prj, d).out;
    if (!e) continue;
    const cond = d.role === "run" || d.role === "lock" ? run
      : d.role === "fault" ? par([XIC(GSm("Major_Fault")), XIC(GSm("Minor_Fault")) + XIC(flash)])
      : d.role === "ready" ? XIC(GSm("Auto_mode")) + (N ? XIC(G + ".0") : "")
      : d.role === "stopped" ? XIO(PON)
      : XIC(GSm("Auto_mode"));
    ge70.push({ text: cond + OTE(A(e)) + ";", comment: lxAscii(devName(d)) + ": role " + d.role + (d.role === "fault" ? " (steady = major fault, flashing = minor fault, AEPH s.35)" : "") });
  }
  if (!ge70.length) ge70.push({ text: "NOP();", comment: "No general outputs (beacon, lamps) in the PLCdesk model" });

  /* R80 General */
  ir.enable.inputs.forEach((x, i) => {
    const e = prj.io.find(z => z.tag === x.tag)!;
    gFault.push([".Fault_Event[0]." + i, lxAscii(devName(x.dev) + (x.estop ? ": emergency stop pressed / safety chain open" : ": guard open"))]);
    ge80.push({ text: XIO(ioTag.get(e.key)!) + OTE(GS + ".Fault_Event[0]." + i) + ";", comment: lxAscii(devName(x.dev)) + ": information message (event)" });
  });
  const ge80all: ValeoRung[] = [
    { text: XIC(VALEO_HMI.FAULT_ACK) + OTE(GSm("Fault_reset")) + ";", comment: "Fault acknowledge (panel / HMI button, AEPH s.37)" },
    ...statusRungs(GS, GSm, { Major: XIC(S("Major_Fault")), Minor: XIC(S("Minor_Fault")), Event: XIC(S("Event_Active")) }),
    resetRung(GS, GSm, { Major: 1, Minor: 1 }),
    ...ge80,
  ];

  /* R20 / R999 / R00 */
  const flashT = timer(gv, GV, 1000, "flasher");
  const ge20: ValeoRung[] = [{ text: XIO(flashT + ".DN") + "TON(" + flashT + ",1000,0);", comment: "Free running 1 s timer for the flashing bit (generation of flashing bits not defined by the standard - NAVRH)" }];
  const ge00: ValeoRung[] = [
    { text: OTE("_B_True") + ";", comment: "Predefined bit always TRUE (PLC s.32) - not to be used as a bypass" },
    { text: XIO("_B_True") + OTE("_B_False") + ";", comment: "Predefined bit always FALSE (PLC s.32)" },
    { text: "LES(" + flashT + ".ACC,500)" + OTE(flash) + ";", comment: "Flashing bit 0.5 s ON / 0.5 s OFF (PLC s.32, AEPH s.35; frequency NAVRH)" },
  ];
  const presetRungs = (tag: string, a: ReturnType<typeof alloc>): ValeoRung[] => {
    const out: ValeoRung[] = [];
    for (let i = 0; i < a.presets.length; i += 8) {
      const part = a.presets.slice(i, i + 8);
      out.push({ text: part.map(([n, pre]) => "MOV(" + pre + "," + tag + ".T[" + n + "].PRE)").join("") + ";",
        comment: "Timer presets [ms] (constant parameters, positive values only - PLC s.64): " + part.map(([n, , w]) => "T[" + n + "] " + w).join(", ") });
    }
    return out.length ? out : [{ text: "NOP();", comment: "No timers" }];
  };

  /* ------------------------------------------------------------ programy */
  const prog = (name: string, desc: string, routines: ValeoRoutine[]): ValeoProgram => {
    const list = routines.filter(r => r.rungs.length).sort((a, b) => routineNo(a.name) - routineNo(b.name) || a.name.localeCompare(b.name));
    const main: ValeoRoutine = { name: "MainRoutine", desc: "Unconditional call of all routines in numeric order (PLC s.21-23)", rungs: list.map(r => ({ text: "JSR(" + r.name + ",0);", comment: r.name + ": " + r.desc })) };
    return { name, desc, routines: [main, ...list] };
  };
  const genProg = prog("General_Machine", "General program: safety status, operation modes, PowerOn, general outputs and faults (PLC s.16, s.22)", [
    { name: R.combiGene, desc: "Predefined construction bits (PLC s.32)", rungs: ge00 },
    { name: R.combiModes, desc: "Combinatorics of operation modes (PLC s.22)", rungs: ge10 },
    { name: R.combiGeneral, desc: "Reference management (PLC s.22, s.25-27)", rungs: [todoRung("references (UDT_Reference, Reference_Current / _Future / _Buffer, change of reference, check-sheet, tool coding, PLC s.25-27) - not in the PLCdesk model; UDT_Parameters_* members are not defined by the standard.")] },
    { name: R.timers, desc: "All timers of the General program (PLC s.22)", rungs: ge20 },
    { name: R.powerOn, desc: "PowerOn grafcet Rev. D (PLC s.52)", rungs: pRungs },
    { name: R.opModes, desc: "Operation modes grafcet Rev. D (PLC s.51)", rungs: oRungs },
    { name: R.changeRef, desc: "Change of reference grafcet (PLC s.22)", rungs: [todoRung("change of reference grafcet (PLC s.22) - not in the PLCdesk model.")] },
    { name: R.outputs, desc: "General outputs: beacon, lamps (PLC s.22, AEPH s.35)", rungs: ge70 },
    { name: R.faults, desc: "General faults: status, reset, events (PLC s.60)", rungs: ge80all },
    { name: R.hmi, desc: "HMI screens, popups, data (PLC s.22)", rungs: [todoRung("HMI screen management (" + VALEO_HMI.AUTO_SELECT + " selector, HMI.MB momentary buttons reset interval not defined, HMI.Global_connetions.Display.Replace_display_number reset, HMI s.15, s.38) - not generated.")] },
    { name: R.banner, desc: "Message banner (HMI s.34)", rungs: [todoRung("message banner multistate states (machine mode, current status, local message, HMI s.34) - state numbers not defined by the standard.")] },
    { name: R.predefined, desc: "Predefined parameters (PLC s.22)", rungs: presetRungs(GV, gv) },
  ]);
  const stProg = prog(ST, "Station " + P + " " + stationName + " (PLCdesk sequence)", [
    { name: R.combiStation, desc: "Station combinatorics: modes, initial conditions, calculations (PLC s.24, s.64)", rungs: st10 },
    { name: R.timers, desc: "All timers of the station (PLC s.24)", rungs: st20.length ? st20 : [{ text: "NOP();", comment: "No station timers" }] },
    ...(N ? grafs.map(g => ({ name: g.routine, desc: g.desc, rungs: g.rungs })) : [{ name: "R30_G7_" + gname, desc: "Station grafcet", rungs: [todoRung("no automatic sequence in the PLCdesk model.")] }]),
    { name: R.outputs, desc: "All actuators of the station in all modes with their safety conditions (PLC s.24)", rungs: st70.length ? st70 : [{ text: "NOP();", comment: "No station actuators" }] },
    { name: R.faults, desc: "All faults of the station: status, reset, set (PLC s.60)", rungs: st80all },
    { name: R.hmi, desc: "Station HMI (PLC s.24)", rungs: [todoRung("station HMI data (grafcet visualisation HMI s.45-48, DME_Index_move for the manual list s.28) - not generated.")] },
    { name: R.predefined, desc: "Predefined parameters (PLC s.22)", rungs: presetRungs(P, sv) },
  ]);

  /* ------------------------------------------------------------- UDT */
  const roundUp = (n: number, step: number, min: number) => Math.max(min, Math.ceil(n / step) * step);
  const B = (name: string, desc = ""): ValeoMember => ({ name, type: "BOOL", desc });
  const stationMembers: ValeoMember[] = [
    B("Auto_mode", "Automatic mode"), B("Auto_Adsq", "Advance sequence bit automatic"), B("Init_mode", "Init mode"), B("Init_Adsq", "Advance sequence bit init"),
    B("Manual_mode", "Manual mode"), B("Setting_mode", "Setting mode"), B("Step_by_step_active", "Step by step active"),
    { name: "Step_by_step_station", type: "DINT", desc: "Step by step station number" },
    B("Power_ON", "Power ON"), B("Grafcets_reset_done", "Grafcets reset done"), B("End_of_cycle_req", "End of cycle request"), B("End_of_cycle_completed", "End of cycle completed"),
    B("Emptying_req", "Emptying request"), B("Emptying_completed", "Emptying completed"), B("Doors_opening_request", "Doors opening request"),
    B("All_doors_closed", "All doors closed"), B("All_doors_locked", "All doors locked"), B("Major_Fault", "Major fault active"), B("Minor_Fault", "Minor fault active"),
    B("Event_Active", "Event active"), B("Fault_reset", "Fault reset"),
    { name: "Fault_Major", type: "DINT", dim: fDims, desc: "Major faults - immediate stop (1 bit = 1 HMI message)" },
    { name: "Fault_Minor", type: "DINT", dim: fDims, desc: "Minor faults - controlled end of cycle" },
    { name: "Fault_Event", type: "DINT", dim: fDims, desc: "Events - information without effect on the process" },
    { name: "Machine_Options", type: "BOOL", dim: 64, desc: "Machine options" },
    { name: "Initial_conditions", type: "BOOL", dim: 32, desc: "Initial conditions [0] home, [1] work (self-check)" },
    { name: "DME_Index_move", type: "DINT", desc: "Index of movement from HMI (indirect addressing of the MOVE UDT)" },
    B("Init_request", "Init request"), B("Init_completed", "Init completed"), B("Raz_G7_request", "Reset of all station grafcets request (RAZ)"),
  ].map(m => ({ ...m, name: mn(m.name) }));
  const udts: ValeoUdt[] = [
    { name: "UDT_Station", desc: "Station / module / machine status and modes (PLC s.28-29, unified NAVRH: picture s.28 + text members)", members: stationMembers },
    { name: "UDT_Movement", desc: "Movement of one actuator (PLC s.30, HMI s.59): + = work, - = home", members: [
      B("MSP", "Mechanical safety condition movement +"), B("MSM", "Mechanical safety condition movement -"), B("EMP", "End position + reached"),
      B("EMM", "End position - reached"), B("MCP", "Manual command movement + (HMI)"), B("MCM", "Manual command movement - (HMI)")] },
    { name: "UDT_Station_variables", desc: "Variables of a station (PLC s.30-31)", members: [
      { name: "B", type: "BOOL", dim: roundUp(Math.max(sv.B, gv.B + 1), 32, 256) }, { name: "PE", type: "DINT", dim: 8 }, { name: "INT", type: "INT", dim: 32 },
      { name: "DINT", type: "DINT", dim: 256 }, { name: "Real", type: "REAL", dim: roundUp(sv.Real, 1, 32) }, { name: "String", type: "STRING", dim: 30 },
      { name: "T", type: "TIMER", dim: roundUp(Math.max(sv.T, gv.T), 10, 100) }] },
    { name: "UDT_HMI_Display", desc: "HMI display numbers (PLC s.50; structure NAVRH)", members: [{ name: "Replace_display_number", type: "DINT" }, { name: "Remote_display_number", type: "DINT" }] },
    { name: "UDT_HMI_Global_connections", desc: "HMI global connections (HMI s.38; only Display members are documented)", members: [{ name: "Display", type: "UDT_HMI_Display" }] },
    { name: "UDT_HMI", desc: "All HMI <-> PLC exchange (PLC s.31, HMI s.38)", members: [
      { name: "MB", type: "BOOL", dim: 256, desc: "Momentary buttons" }, { name: "B", type: "BOOL", dim: 256, desc: "Maintained buttons and booleans" },
      { name: "INT", type: "INT", dim: 64 }, { name: "DINT", type: "DINT", dim: 128 }, { name: "String", type: "STRING", dim: 20 }, { name: "Real", type: "REAL", dim: 50 },
      { name: "Global_connetions", type: "UDT_HMI_Global_connections", desc: "Global connections (name as in the standard)" }] },
  ];

  /* ------------------------------------------------------------ tagy */
  const bits = (m: Map<number, string>): Array<[string, string]> => [...m].sort((a, b) => a[0] - b[0]).map(([b, t]) => ["." + b, lxAscii(t)]);
  const pBits = new Map<number, string>([[0, "Initial - PowerOff impulse"], [1, "Powering On - PowerOn impulse"], [2, "Auxiliary (no operation)"], [3, "Power ON - module PowerOn bit set"], [END, "End of sequence (no operation)"]]);
  const oBits = new Map<number, string>([[0, "Initial"], [1, "Operation mode selection"], [2, "Preparation (not used)"], [3, "Automatic mode"], [4, "Automatic mode - end of cycle in progress"],
    [5, "Manual mode"], [6, "Setting mode (TODO)"], [7, "Init confirmation (TODO)"], [8, "Init in progress (TODO)"], [END, "End of sequence (no operation)"]]);
  const hmiCmt: Array<[string, string]> = [[".B[0]", "Selector Auto (1) / Manual (0) - IR modeAuto"], [".MB[0]", "Power On / Safety reset request"], [".MB[1]", "Power Off"],
    [".MB[2]", "Fault acknowledge - IR cmdAck"], [".MB[3]", "Cycle start - IR cmdAutoStart"], [".MB[4]", "Cycle stop (end of cycle)"]];
  const tags: ValeoTag[] = [
    { name: GS, type: "UDT_Station", desc: "General machine status and modes (PLC s.28 _Gen_Station)", comments: gFault },
    { name: GV, type: "UDT_Station_variables", desc: "General variables (PLC s.31 _Gen)", comments: [[".B[0]", "Safety chain OK"], ...gv.presets.map(([n, , w]) => ["." + "T[" + n + "]", w] as [string, string])] },
    { name: HMI, type: "UDT_HMI", desc: "HMI exchange (PLC s.31, HMI s.38)", comments: hmiCmt },
    { name: "_B_True", type: "BOOL", desc: "Always TRUE (PLC s.32)" },
    { name: "_B_False", type: "BOOL", desc: "Always FALSE (PLC s.32)" },
    { name: flash, type: "BOOL", desc: "Flashing bit 0.5 s / 0.5 s (PLC s.32)" },
    { name: PG, type: "DINT", desc: "PowerOn grafcet (PLC s.52)", comments: bits(pBits) },
    { name: OG, type: "DINT", desc: "Operation modes grafcet (PLC s.51)", comments: bits(oBits) },
    { name: ST, type: "UDT_Station", desc: "Station " + P + " status and modes (PLC s.28-29)", comments: fTexts },
    { name: P, type: "UDT_Station_variables", desc: "Station " + P + " variables (PLC s.31)", comments: [...sv.presets.map(([n, , w]) => [".T[" + n + "]", lxAscii(w)] as [string, string]),
      ...[...analogReal].map(([id, r]) => ["." + r.slice(P.length + 1), lxAscii(devName(prj.devices.find(d => d.id === id)!))] as [string, string]),
      ...[...motionBits].map(([j, b]) => ["." + b.slice(P.length + 1), "TODO step " + (j + 1) + " feedback"] as [string, string])] },
    { name: MOVE, type: "UDT_Movement", dim: moveDim, desc: "Movements of station " + P + " (PLC s.30)", comments: moveCmt },
    ...grafs.map(g => ({ name: g.tag, type: "DINT", desc: g.desc, comments: bits(g.bitDesc) })),
    ...io.map(x => ({ name: x.tag, type: x.dir === "AI" || x.dir === "AO" ? "REAL" : "BOOL", desc: x.desc, ...(x.spec ? { alias: x.spec } : {}) })),
  ];

  notes.push("I/O tag variant " + variant + " (MSI s.14), box " + opt.box + "; general devices (E-stop, guards, role outputs) use prefix " + GP + ".");
  if (sub) notes.push("Sequence of " + N + " steps split into " + (grafs.length - 1) + " sub-grafcets called by " + G + " (PLC s.44-46 handshake).");
  for (const g of grafs) if (g.rungs.length === 0) todo.push("empty grafcet " + g.tag);

  return {
    controller: opt.controllerName, processor, minorRev: opt.minorRev, station: ST, general: GS, vars: P, genVars: GV, move: MOVE,
    udts, tags, programs: [genProg, stProg], io, grafcets, mainGrafcet: N ? G : null, steps: stepRef, powerOn: PG, opModes: OG,
    todo, notes, options: { ...opt, faultLevel: opt.faultLevel, routines: opt.routines },
  };
}

const routineNo = (n: string) => { const m = /^R(\d+)/.exec(n); return m ? +m[1] : -1; };

/* ======================================================== lint modelu */

/** Lint vygenerovaných příček (valeo_rll.ts `lintRll`) s vnitřními bity stanice / General. */
export function lintValeoModel(m: ValeoModel): LintFinding[] {
  const routines = m.programs.flatMap(p => p.routines.map(r => ({ program: p.name, routine: r.name, rungs: r.rungs })));
  const internal = (op: string) => op.startsWith(m.vars.toLowerCase() + ".b[") || op.startsWith(m.genVars.toLowerCase() + ".b[");
  return lintRll(routines, m.grafcets, internal);
}

/* ============================================================== L5X */

function cdata(s: string): string { return "<![CDATA[" + s.replace(/]]>/g, "]]]]><![CDATA[>") + "]]>"; }
const attr = (s: string) => lxAscii(xmlSafe(s)).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const ATOMIC = new Set(["BOOL", "SINT", "INT", "DINT", "REAL"]);
const radixOf = (t: string) => t === "REAL" ? "Float" : ATOMIC.has(t) || t === "BIT" ? "Decimal" : "NullType";

function udtXml(u: ValeoUdt, I: string): string {
  let x = I + '<DataType Name="' + u.name + '" Family="NoFamily" Class="User">\n';
  x += I + " <Description>" + cdata(lxAscii(u.desc)) + "</Description>\n" + I + " <Members>\n";
  /* BOOL členy (bez pole) se v L5X ukládají jako BIT ve skrytém SINT hostiteli (RM014) */
  let host = "", hostBits = 8, hosts = 0;
  for (const m of u.members) {
    const desc = m.desc ? I + "   <Description>" + cdata(lxAscii(m.desc)) + "</Description>\n" : "";
    if (m.type === "BOOL" && !m.dim) {
      if (hostBits >= 8) {
        host = ("ZZZZZZZZZZ" + u.name).slice(0, 36) + hosts++;
        hostBits = 0;
        x += I + '  <Member Name="' + host + '" DataType="SINT" Dimension="0" Radix="Decimal" Hidden="true" ExternalAccess="Read/Write"/>\n';
      }
      x += I + '  <Member Name="' + m.name + '" DataType="BIT" Dimension="0" Radix="Decimal" Hidden="false" Target="' + host + '" BitNumber="' + hostBits++ + '" ExternalAccess="Read/Write"' +
        (desc ? ">\n" + desc + I + "  </Member>\n" : "/>\n");
      continue;
    }
    hostBits = 8;
    x += I + '  <Member Name="' + m.name + '" DataType="' + m.type + '" Dimension="' + (m.dim || 0) + '" Radix="' + radixOf(m.type) + '" Hidden="false" ExternalAccess="Read/Write"' +
      (desc ? ">\n" + desc + I + "  </Member>\n" : "/>\n");
  }
  return x + I + " </Members>\n" + I + "</DataType>\n";
}

function tagXml(t: ValeoTag, I: string): string {
  const desc = t.desc ? I + " <Description>" + cdata(lxAscii(t.desc)) + "</Description>\n" : "";
  if (t.alias) return I + '<Tag Name="' + t.name + '" TagType="Alias" Radix="' + radixOf(t.type) + '" AliasFor="' + t.alias + '" ExternalAccess="Read/Write">\n' + desc + I + "</Tag>\n";
  const cm = (t.comments || []).length ? I + " <Comments>\n" + t.comments!.map(([op, c]) => I + '  <Comment Operand="' + attr(op.toUpperCase()) + '">' + cdata(lxAscii(c)) + "</Comment>\n").join("") + I + " </Comments>\n" : "";
  let data = "";
  if (ATOMIC.has(t.type) && !t.dim) {
    const v = t.type === "REAL" ? "0.0" : "0";
    data = I + ' <Data Format="L5K">' + cdata(t.type === "REAL" ? "0.00000000e+000" : "0") + "</Data>\n" +
      I + ' <Data Format="Decorated">\n' + I + '  <DataValue DataType="' + t.type + '" Radix="' + radixOf(t.type) + '" Value="' + v + '"/>\n' + I + " </Data>\n";
  }
  return I + '<Tag Name="' + t.name + '" TagType="Base" DataType="' + t.type + '"' + (t.dim ? ' Dimensions="' + t.dim + '"' : "") +
    (ATOMIC.has(t.type) ? ' Radix="' + radixOf(t.type) + '" Constant="false"' : "") + ' ExternalAccess="Read/Write">\n' + desc + cm + data + I + "</Tag>\n";
}

/** Celý Controller L5X (Studio 5000 v34): datové typy, tagy controlleru, programy s rutinami RLL, MainTask. */
export function valeoL5X(m: ValeoModel, banner = "PLCdesk Valeo LAD (PRCNVN01001 D): draft for review, not verified by import into Studio 5000."): string {
  let x = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  x += "<!-- " + attr(banner).replace(/--/g, "- -") + " -->\n";
  x += '<RSLogix5000Content SchemaRevision="1.0" SoftwareRevision="' + VALEO_SOFTWARE_REVISION + '" TargetName="' + m.controller +
    '" TargetType="Controller" ContainsContext="false" ExportOptions="NoRawData L5KData DecoratedData ForceProtectedEncoding AllProjDocTrans">\n';
  x += '<Controller Use="Target" Name="' + m.controller + '" ProcessorType="' + attr(m.processor) + '" MajorRev="34" MinorRev="' + m.minorRev +
    '" ProjectSN="16#0000_0000" MatchProjectToController="false" CanUseRPIFromProducer="false" InhibitAutomaticFirmwareUpdate="0" PassThroughConfiguration="EnabledWithAppend" DownloadProjectDocumentationAndExtendedProperties="true" DownloadProjectCustomProperties="true" ReportMinorOverflow="false">\n';
  x += " <Description>" + cdata("Generated by PLCdesk - Valeo LAD profile (PRCNVN01001 D). Draft for review.") + "</Description>\n";
  x += " <DataTypes>\n" + m.udts.map(u => udtXml(u, "  ")).join("") + " </DataTypes>\n";
  x += " <Tags>\n" + m.tags.map(t => tagXml(t, "  ")).join("") + " </Tags>\n";
  x += " <Programs>\n";
  for (const p of m.programs) {
    x += '  <Program Name="' + p.name + '" TestEdits="false" MainRoutineName="MainRoutine" Disabled="false" UseAsFolder="false">\n';
    x += "   <Description>" + cdata(lxAscii(p.desc)) + "</Description>\n   <Tags/>\n   <Routines>\n";
    for (const r of p.routines) {
      x += '    <Routine Name="' + r.name + '" Type="RLL">\n     <Description>' + cdata(lxAscii(r.desc)) + "</Description>\n     <RLLContent>\n";
      r.rungs.forEach((g, i) => {
        x += '      <Rung Number="' + i + '" Type="N">\n';
        if (g.comment) x += "       <Comment>" + cdata(lxAscii(g.comment)) + "</Comment>\n";
        x += "       <Text>" + cdata(lxAscii(g.text)) + "</Text>\n      </Rung>\n";
      });
      x += "     </RLLContent>\n    </Routine>\n";
    }
    x += "   </Routines>\n  </Program>\n";
  }
  x += " </Programs>\n <Tasks>\n";
  x += '  <Task Name="MainTask" Type="CONTINUOUS" Priority="10" Watchdog="500" DisableUpdateOutputs="false" InhibitTask="false">\n   <ScheduledPrograms>\n';
  for (const p of m.programs) x += '    <ScheduledProgram Name="' + p.name + '"/>\n';
  x += "   </ScheduledPrograms>\n  </Task>\n </Tasks>\n</Controller>\n</RSLogix5000Content>\n";
  return x;
}

/** Aliasy I/O jako CSV (Tools → Import → Tags and Logic Comments) — náhradní cesta, když import L5X aliasy bez modulů odmítne. */
export function valeoAliasCsv(m: ValeoModel): string {
  const q = (s: string) => '"' + lxCsvEsc(s) + '"';
  const l = ['remark,"CSV-Import-Export"', 'remark,"Version = PLCdesk Valeo LAD (Logix Designer v' + VALEO_SOFTWARE_REVISION + ')"',
    "remark," + q("I/O aliases on 5069 module points (MSI tag names) - create the I/O modules first"), "0.3", "TYPE,SCOPE,NAME,DESCRIPTION,DATATYPE,SPECIFIER,ATTRIBUTES"];
  for (const x of m.io) {
    const t = x.dir === "AI" || x.dir === "AO" ? "Float" : "Decimal";
    if (x.spec) l.push(["ALIAS", "", x.tag, q(x.desc), '""', q(x.spec), '"(RADIX := ' + t + ', ExternalAccess := Read/Write)"'].join(","));
    else l.push(["TAG", "", x.tag, q(x.desc), q(t === "Float" ? "REAL" : "BOOL"), '""', '"(RADIX := ' + t + ', Constant := false, ExternalAccess := Read/Write)"'].join(","));
  }
  return l.join("\n") + "\n";
}

/** Přehled lintu jako text (soubor Valeo_Lint.txt). */
export function valeoLintText(f: LintFinding[]): string {
  const c = (l: string) => f.filter(x => x.level === l).length;
  return "Valeo LAD lint (PRCNVN01001 D, VALEO_LAD_SPEC chapter 7)\nerrors: " + c("error") + ", warnings: " + c("warn") + ", info (TODO): " + c("info") + "\n\n" +
    f.map(x => x.level.toUpperCase().padEnd(6) + x.rule.padEnd(13) + x.where + "  " + x.text).join("\n") + "\n";
}

/** Statistika výstupu (zpráva, README). */
export function valeoStats(m: ValeoModel, lint: LintFinding[]) {
  return {
    programs: m.programs.length,
    routines: m.programs.reduce((a, p) => a + p.routines.length, 0),
    rungs: m.programs.reduce((a, p) => a + p.routines.reduce((b, r) => b + r.rungs.length, 0), 0),
    tags: m.tags.length,
    aliases: m.io.filter(x => x.spec).length,
    udts: m.udts.length,
    lint: { error: lint.filter(x => x.level === "error").length, warn: lint.filter(x => x.level === "warn").length, info: lint.filter(x => x.level === "info").length },
  };
}

function readme(m: ValeoModel, lint: LintFinding[], l5xName: string): string {
  const s = valeoStats(m, lint), o = m.options;
  return [
    "PLCdesk - Valeo LAD (ladder program for Rockwell Studio 5000 v34, CompactLogix " + m.processor + ")",
    "Standard: Valeo PRCNVN01001 Rev. D (PLC organic analysis), MSI Ind A, AEPH Ind L.",
    "STATUS: DRAFT FOR REVIEW - NOT VERIFIED BY IMPORT INTO STUDIO 5000. All naming choices marked NAVRH must be approved by Valeo.",
    "",
    "FILES",
    "  " + l5xName + "  - complete Controller L5X: data types, controller tags, programs General_Machine and " + m.station + ", MainTask.",
    "  Valeo_IO_Aliases.csv  - I/O alias tags (MSI names) as tag CSV - fallback if the L5X import rejects aliases.",
    "  Valeo_Lint.txt  - result of the lint of the generated rungs (forbidden constructs, PLC s.49-50, s.58).",
    "",
    "IMPORT",
    "  File > Open > " + l5xName + " creates a new project. The L5X does NOT contain the I/O module definitions (product codes not",
    "  available in PLCdesk): add the 5069 modules in the I/O configuration as listed by the aliases (Local:<slot>), then the alias",
    "  tags resolve. If the import rejects unresolved aliases, delete them from the L5X and import Valeo_IO_Aliases.csv after",
    "  creating the modules.",
    "",
    "STRUCTURE (PLC s.12-24, names = NAVRH of the specification chapter 1.6)",
    ...m.programs.map(p => "  " + p.name + ": " + p.routines.map(r => r.name).join(", ")),
    "  Grafcets (DINT, 1 bit = 1 step, step 0 = initial, step 31 = end of sequence): " + m.grafcets.join(", "),
    "",
    "HMI BITS (NAVRH, numbers not defined by the standard)",
    "  " + Object.entries(VALEO_HMI).map(([k, v]) => v + " = " + k).join(", "),
    "  Manual movements: " + m.move + "[n].MCP (HMI writes), RAZ of station grafcets: " + m.station + ".Raz_G7_request (outside Auto).",
    "",
    "BEHAVIOUR vs. PLCdesk SEQUENCE (simulation)",
    "  - Cycle start enters Automatic mode (operation modes step 3); the station cycle repeats while in Auto (PLC s.51).",
    "  - A fault or Auto off FREEZES the station grafcet in its step (PLC s.48); outputs of the automatic branch drop with Auto_mode.",
    "    After fault acknowledge Auto continues from the frozen step. PLCdesk aborts to step 0 instead.",
    "  - Selector Manual / Cycle stop = end of cycle (step 4), not an immediate abort.",
    "  - Watchdogs are per actuator (home / work) + discordance; waits for inputs keep the step watchdog of PLCdesk.",
    "",
    "OPTIONS USED",
    "  prefix " + o.prefix + ", station " + o.stationName + ", general prefix " + o.genPrefix + ", grafcet " + o.grafcetName + ", UDT_Station variant " + o.stationUdt +
      ", I/O variant " + o.ioVariant + ", autocheck " + o.autocheck + ", first scan init " + o.firstScanInit + ", minor blocks auto " + o.minorBlocksAuto +
      ", fault levels " + JSON.stringify(o.faultLevel) + ", default timeout " + o.defaultTimeoutMs + " ms.",
    ...m.notes.map(n => "  " + n),
    "",
    "NOT GENERATED (TODO rungs NOP() in the program, see Valeo_Lint.txt rule todo)",
    "  OK/NOK branching and NOK dominance (PLC s.8-9, s.41-43), bistable 5/2 and 5/3 valves (PLC s.58), Init / Setting / step-by-step /",
    "  emptying modes, doors grafcet, references and change of reference, peripherals with handshake (DTMX reader, ATEQ, MES),",
    "  counters, EtherNet/IP node diagnostics (GSV), sensor stuck 0 / 1 faults, mechanical safety conditions MSP / MSM, HMI banner.",
    ...m.todo.map(t => "  - " + t),
    "",
    "COUNTS: programs " + s.programs + ", routines " + s.routines + ", rungs " + s.rungs + ", tags " + s.tags + " (I/O aliases " + s.aliases + "), data types " + s.udts +
      ", lint errors " + s.lint.error + ", warnings " + s.lint.warn + ", TODO " + s.lint.info + ".",
    "",
  ].map(lxAscii).join("\n");
}

/** Výstup Valeo LAD: L5X, aliasy CSV, README a lint. `name` = jméno L5X (výchozí PLCdesk_Valeo.L5X). */
export function valeoLadFiles(prj: Project, o: ValeoLadOptions = {}, name = "PLCdesk_Valeo.L5X"): { files: Record<string, string>; model: ValeoModel; lint: LintFinding[] } {
  const model = buildValeoModel(prj, o);
  const lint = lintValeoModel(model);
  const l5x = valeoL5X(model);
  const xp = xmlProblems(l5x);
  for (const e of xp) lint.push({ level: "error", rule: "xml", where: name, text: e });
  return {
    files: { [name]: l5x, "Valeo_IO_Aliases.csv": valeoAliasCsv(model), "Valeo_Lint.txt": valeoLintText(lint), "README_Valeo.txt": readme(model, lint, name) },
    model, lint,
  };
}

/** Pro interpret testů: datové typy, tagy a programy modelu. */
export function valeoRllDefs(m: ValeoModel): { udts: RllUdt[]; tags: RllTagDef[]; programs: RllProgram[] } {
  return {
    udts: m.udts.map(u => ({ name: u.name, members: u.members.map(x => ({ name: x.name, type: x.type, dim: x.dim })) })),
    tags: m.tags.map(t => ({ name: t.name, type: t.type, dim: t.dim })),
    programs: m.programs.map(p => ({ name: p.name, main: "MainRoutine", routines: Object.fromEntries(p.routines.map(r => [r.name, r.rungs.map(g => g.text)])) })),
  };
}
