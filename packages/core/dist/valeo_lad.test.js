/**
 * Výstup „Valeo LAD“ (valeo_lad.ts + valeo_rll.ts): lint pravidel Valeo (mutace), struktura výstupu
 * na všech příkladech (každý krok IR má přechod, každý výstup jednu OTE, XML, zpětné čtení L5X)
 * a chování: vygenerované příčky běží v interpretu proti modelu stroje simulátoru a průchod
 * sekvencí i výstupy na konci každého kroku se porovnají se simulací návrhu (`simulate`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { blankProject, syncIO, ioOf } from "./model.js";
import { simulate } from "./sim.js";
import { buildIR } from "./ir.js";
import { extractFiles } from "./reverse.js";
import { sampleNames, loadSampleFile } from "./exp_util.test.js";
import { xmlProblems } from "./logix.js";
import { sampleSmall, sampleComplex } from "./samples.js";
import { valeoLadFiles, buildValeoModel, lintValeoModel, valeoRllDefs, VALEO_HMI } from "./valeo_lad.js";
import { parseRung, lintRll, RllMachine } from "./valeo_rll.js";
const TRATON = "C:/CLAUDE/valeo_traton_gl/plcdesk/2610633_TRATON_GL.plcstudio.json";
const projects = () => [
    ["sampleSmall", sampleSmall()], ["sampleComplex", sampleComplex()],
    ...sampleNames().map(n => [n, loadSampleFile(n)]),
];
const BASIC = new Set(["Motor", "Ventil", "AnalogIn", "AnalogOut", "DI", "DO"]);
/* ------------------------------------------------------------------ lint */
test("valeo rll: parser příček (série, větve, operandy s indexy)", () => {
    const t = parseRung("XIC(G.1)XIC(St.Auto_Adsq)[XIC(a[3].b) ,XIO(c) ][OTL(G.2) ,OTU(G.1) ];");
    assert.equal(t.length, 4);
    assert.equal(t[2].k, "br");
    assert.deepEqual(t[0].args, ["G.1"]);
    assert.throws(() => parseRung("XIC(a"));
    assert.throws(() => parseRung("XIC(a)]"));
});
test("valeo lint: zakázané konstrukce kap. 7 (mutace)", () => {
    const r = (...texts) => [{ program: "P", routine: "R", rungs: texts.map(text => ({ text })) }];
    const rules = (texts, g = ["G"]) => lintRll(r(...texts), g).filter(f => f.level === "error").map(f => f.rule).sort();
    assert.deepEqual(rules(["XIC(a)OTE(b);", "XIC(c)OTE(d);"]), []);
    assert.deepEqual(rules(["XIC(a)OTE(b);", "XIC(c)OTL(b);"]), ["ote-latch"]);
    assert.deepEqual(rules(["XIC(a)OTE(b);", "XIC(c)OTE(b);"]), ["multi-ote"]);
    assert.deepEqual(rules(["XIC(a)OTL(b);", "XIC(c)OTU(b);"]), ["multi-latch"]);
    assert.deepEqual(rules(["XIC(G.1)XIC(a)OTL(G.2)OTU(G.1);"]), ["serial-latch"]);
    assert.deepEqual(rules(["XIC(G.1)XIC(a)[OTL(G.2) ,OTU(G.1) ];", "XIC(G.2)XIC(a)[OTL(G.3) ,OTU(G.2) ];"]), []);
    assert.deepEqual(rules(["JMP(L1);"]), ["jmp"]);
    assert.deepEqual(rules(["AFI()OTE(x);"]), ["afi"]);
    assert.deepEqual(rules(["XIC(a)OSR(s,o);"]), ["edge"]);
    assert.deepEqual(rules(["RET();"]), ["ret"]);
    assert.deepEqual(rules(["[XIC(a) , ]OTE(x);"]), ["empty-branch"]);
    assert.deepEqual(rules(["XIC(G.31)[OTL(G.32) ,OTU(G.31) ];"]), ["g7-steps"]);
    assert.deepEqual(rules(["XIC(G.1)XIC(a)[OTL(G.2) ,OTU(G.1) ,OTE(y) ];"]), ["g7-action"]);
    assert.deepEqual(rules(["XIC(a)MOV(5,G);"]), ["g7-write"]);
    assert.deepEqual(rules(["[XIC(G.31) ,EQU(G,0) ][MOV(0,G) ,OTL(G.0) ];"]), []);
    /* TODO příčky a nikde nezapsaný vnitřní bit */
    const f = lintRll([{ program: "P", routine: "R", rungs: [{ text: "NOP();", comment: "TODO: x" }, { text: "XIC(V.B[1])OTE(y);" }] }], [], o => o.startsWith("v.b["));
    assert.deepEqual(f.map(x => x.rule).sort(), ["todo", "unwritten"]);
});
/* ----------------------------------------------------------- struktura */
function structural(name, m, files) {
    const lint = lintValeoModel(m);
    /* jediné dovolené varování: nezapsaný bit zpětného hlášení pohonu / osy, který model uvádí jako TODO */
    const todo = m.todo.join("\n").toLowerCase();
    const bad = lint.filter(f => f.level === "error" || (f.level === "warn" && !(f.rule === "unwritten" && todo.includes(f.text.split(" ")[1]))));
    assert.deepEqual(bad.map(f => f.rule + " " + f.where + " " + f.text), [], name + ": lint");
    const l5x = files["PLCdesk_Valeo.L5X"];
    assert.deepEqual(xmlProblems(l5x), [], name + ": well-formed L5X");
    assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(l5x), name + ": L5X ASCII");
    const all = m.programs.flatMap(p => p.routines.flatMap(r => r.rungs.map(g => g.text)));
    /* každý krok IR: přechod OTU(G.bit) právě jednou, krok se nastavuje OTL */
    for (const s of m.steps) {
        const otu = all.filter(t => t.includes("OTU(" + s.g + "." + s.bit + ")")).length;
        assert.equal(otu >= 1, true, name + ": step " + s.g + "." + s.bit + " has a transition");
        assert.ok(all.some(t => t.includes("OTL(" + s.g + "." + s.bit + ")")), name + ": step " + s.g + "." + s.bit + " is reachable");
    }
    /* každý výstup (alias DO / AO) zapisuje nejvýš jedna příčka */
    for (const x of m.io.filter(e => e.dir === "DO")) {
        const n = all.filter(t => t.includes("OTE(" + x.tag + ")")).length;
        assert.ok(n <= 1, name + ": output " + x.tag + " OTE " + n + "x");
        assert.ok(!all.some(t => t.includes("OTL(" + x.tag + ")") || t.includes("OTU(" + x.tag + ")")), name + ": output " + x.tag + " latched");
    }
    /* MainRoutine volá všechny rutiny programu */
    for (const p of m.programs) {
        const main = p.routines[0];
        assert.equal(main.name, "MainRoutine");
        for (const r of p.routines.slice(1))
            assert.ok(main.rungs.some(g => g.text === "JSR(" + r.name + ",0);"), name + ": JSR " + r.name);
    }
    /* zpětné čtení L5X: aliasy I/O jako signály, rutiny RLL jako POU */
    const ex = extractFiles([{ name: "PLCdesk_Valeo.L5X", text: l5x }]);
    const sig = new Set(ex.signals.map(s => s.tag.toLowerCase()));
    for (const x of m.io.filter(e => e.spec))
        assert.ok(sig.has(x.tag.toLowerCase()), name + ": reverse reads alias " + x.tag);
    assert.ok(ex.pous.length >= m.programs.reduce((a, p) => a + p.routines.length, 0) - 1, name + ": reverse reads routines (" + ex.pous.length + ")");
}
test("valeo lad: struktura, lint a zpětné čtení na všech příkladech", () => {
    for (const [name, p] of projects()) {
        const { files, model } = valeoLadFiles(p);
        structural(name, model, files);
    }
});
test("valeo lad: volby (UDT verze a, varianta I/O A, jména, podgrafcety)", () => {
    const p = loadSampleFile("00b_lisovaci_linka_LL-03.plcstudio.json");
    const a = buildValeoModel(p, { stationUdt: "a", ioVariant: "A", prefix: "B20", stationName: "Press", grafcetName: "Cycle", maxSteps: 12, subSteps: 10 });
    structural("00b-opts", a, valeoLadFiles(p, { stationUdt: "a", ioVariant: "A", prefix: "B20", stationName: "Press", grafcetName: "Cycle", maxSteps: 12, subSteps: 10 }).files);
    assert.equal(a.station, "B20_Press");
    assert.ok(a.udts[0].members.some(m => m.name === "B_Auto_AdSq"));
    assert.ok(a.io.every(x => /^_(I|O|AI|AO)\d{4}$/.test(x.tag)), a.io.map(x => x.tag).join(","));
    assert.deepEqual(a.grafcets.slice(2), ["B20_G7_Cycle", "B20_G7_Cycle_1", "B20_G7_Cycle_2", "B20_G7_Cycle_3"]);
    const c = buildValeoModel(p);
    assert.ok(c.io.some(x => x.tag.startsWith("_00I")) && c.io.some(x => x.tag.startsWith("_A10")), "variant C: general _00, station A10");
    assert.ok(c.io.every(x => !x.tag.startsWith("__")));
});
/* ------------------------------------------------------------- chování */
/**
 * Běh příček interpretem proti modelu stroje simulátoru (ventil dt / valveTravel, motor
 * dt / motorDelay, čekání na vstup DI_DELAY po vstupu do kroku, klid vstupů jako sim).
 * Vrací pořadí kroků IR a stav výstupů aktorů (klíč I/O) na konci každého kroku.
 */
function runValeo(p0, m, opts = {}) {
    const p = Object.assign(blankProject(), JSON.parse(JSON.stringify(p0)));
    if (!p.io.length)
        syncIO(p);
    const d = valeoRllDefs(m);
    const M = new RllMachine(d.udts, d.tags, d.programs);
    const tag = new Map(m.io.map(x => [x.key, x.tag]));
    const dt = 10, travel = (p.sim?.valveTravel ?? 1.0) * 1000, mdelay = (p.sim?.motorDelay ?? 0.5) * 1000;
    const steps = p.program.seq;
    const rest = new Map();
    /* klid vstupů: blokování a E-stop TRUE, čekaný vstup = opak prvního čekání (sim.ts), analog uprostřed mezí */
    const enable = new Set(buildIR(p).enable.inputs.map(x => x.tag));
    for (const e of p.io) {
        const dv = p.devices.find(x => x.id === e.devId);
        const t = tag.get(e.key);
        if (e.dir === "DI")
            M.set(t, enable.has(e.tag));
        if (e.dir === "AI" && dv.cls === "AnalogIn") {
            const lo = Number.isFinite(dv.limLo) ? Number(dv.limLo) : Number(dv.rmin) || 0, hi = Number.isFinite(dv.limHi) ? Number(dv.limHi) : Number(dv.rmax) || 100;
            const span = ((Number(dv.rmax) || 0) - (Number(dv.rmin) || 0)) || 1;
            M.set(t, ((lo + hi) / 2 - (Number(dv.rmin) || 0)) / span * 100);
        }
    }
    steps.forEach(s => {
        if (s.act !== "waitOn" && s.act !== "waitOff")
            return;
        const dv = p.devices.find(x => x.id === s.dev);
        const e = dv && Object.values(ioOf(p, dv))[0];
        if (e && !rest.has(e.key)) {
            rest.set(e.key, s.act !== "waitOn");
            M.set(tag.get(e.key), s.act !== "waitOn");
        }
    });
    const act = p.devices.filter(x => x.cls === "Ventil" || x.cls === "Motor");
    const pos = new Map(act.map(x => [x.id, 0]));
    const outKey = (x) => { const io = ioOf(p, x); return x.cls === "Ventil" ? io.outOpen : io.outRun; };
    const active = () => m.steps.findIndex(s => !!M.get(s.g + "." + s.bit));
    const idle = () => !m.mainGrafcet || !!M.get(m.mainGrafcet + ".0") || !!M.get(m.mainGrafcet + ".31") || M.get(m.mainGrafcet) === 0;
    const order = [];
    const atEnd = new Map();
    let enteredAt = 0, cur = -1, done = false, faulted = false, faultT = 0, lastOuts = {};
    const outs = () => Object.fromEntries(act.map(x => outKey(x)).filter(Boolean).map(e => [e.key, !!M.get(tag.get(e.key))]));
    M.set(VALEO_HMI.AUTO_SELECT, true);
    const fdev = opts.faultAt ? p.devices.find(x => x.name === opts.faultAt.dev) : undefined;
    for (let k = 0; k < 60000 && !done; k++) {
        const t = M.t;
        M.set(VALEO_HMI.POWER_ON, t >= 100 && t < 300);
        M.set(VALEO_HMI.CYCLE_START, t >= 400 && t < 700);
        M.scan(dt);
        const a = active();
        if (a !== cur) {
            if (cur >= 0)
                atEnd.set(cur, lastOuts);
            if (a >= 0) {
                order.push(a);
                enteredAt = M.t;
            }
            cur = a;
        }
        lastOuts = outs();
        if (m.mainGrafcet && M.get(m.mainGrafcet + ".31"))
            done = true;
        if (M.get(m.station + ".Major_Fault")) {
            if (!faulted)
                faultT = M.t;
            faulted = true;
            if (!opts.faultAt)
                break;
        }
        if (opts.faultAt && faulted && M.t > faultT + 1000)
            break;
        /* model stroje */
        for (const x of act) {
            const io = ioOf(p, x), o = outKey(x);
            if (fdev && x.id === fdev.id && cur === opts.faultAt.step)
                continue; // zaseknutá mechanika
            const on = o ? !!M.get(tag.get(o.key)) : false;
            const r = dt / (x.cls === "Motor" ? mdelay : travel);
            const v = Math.min(1, Math.max(0, pos.get(x.id) + (on ? r : -r)));
            pos.set(x.id, v);
            if (x.cls === "Motor") {
                if (io.fbkRunning) {
                    if (v >= 1 - 1e-9)
                        M.set(tag.get(io.fbkRunning.key), true);
                    else if (v <= 1e-9)
                        M.set(tag.get(io.fbkRunning.key), false);
                }
            }
            else {
                if (io.fbkOpen)
                    M.set(tag.get(io.fbkOpen.key), v >= 1 - 1e-9);
                if (io.fbkClosed)
                    M.set(tag.get(io.fbkClosed.key), v <= 1e-9);
            }
        }
        steps.forEach((s, i) => {
            if (s.act !== "waitOn" && s.act !== "waitOff")
                return;
            const dv = p.devices.find(x => x.id === s.dev), e = dv && Object.values(ioOf(p, dv))[0];
            if (!e)
                return;
            if (i === cur && M.t - enteredAt >= 500 - 1e-9)
                M.set(tag.get(e.key), s.act === "waitOn");
            else if (idle() && rest.has(e.key))
                M.set(tag.get(e.key), rest.get(e.key));
        });
    }
    if (cur >= 0)
        atEnd.set(cur, lastOuts);
    return { order, atEnd, done, faulted, t: M.t, M };
}
/** Výstupy aktorů na konci každého kroku podle simulace návrhu. */
function simEnd(p) {
    const r = simulate(p);
    const act = p.devices.filter(x => x.cls === "Ventil" || x.cls === "Motor");
    const keys = act.map(x => { const io = ioOf(p, x); return x.cls === "Ventil" ? io.outOpen : io.outRun; }).filter(Boolean).map(e => e.key);
    const end = new Map();
    for (const f of r.frames)
        if (f.step >= 0)
            end.set(f.step, Object.fromEntries(keys.map(k => [k, !!f.io[k]])));
    return { r, end, order: r.steps.map(s => s.i) };
}
function compareWithSim(name, p, m) {
    const v = runValeo(p, m), s = simEnd(p);
    assert.ok(s.r.finished, name + ": simulation finishes");
    assert.ok(v.done, name + ": Valeo grafcet reaches the end step (faulted " + v.faulted + ", order " + v.order.join(",") + ")");
    /* ladder vyhodnocuje přechody v pořadí příček: krok, jehož podmínka už platí (simulace v něm
       stojí jediný scan — např. „čekat na FALSE“ u vstupu v klidu), projde ve stejném scanu */
    const dtS = s.r.opts.dt;
    const oneScan = new Set(s.r.steps.filter(x => x.tEnd !== null && x.tEnd - x.tStart <= dtS + 1e-9).map(x => x.i));
    assert.deepEqual(v.order, s.order.filter(i => v.order.includes(i) || !oneScan.has(i)), name + ": step order");
    assert.ok(s.order.every(i => v.order.includes(i) || oneScan.has(i)), name + ": only one-scan steps are passed within a scan");
    for (const i of v.order)
        assert.deepEqual(v.atEnd.get(i), s.end.get(i), name + ": outputs at the end of step " + (i + 1));
}
test("valeo lad: běh příček interpretem = simulace návrhu (příklady bez pohonů)", () => {
    let n = 0;
    for (const [name, p] of projects()) {
        if (!p.program.seq.length || !p.devices.every(d => BASIC.has(d.cls)))
            continue;
        compareWithSim(name, p, buildValeoModel(p));
        n++;
    }
    assert.ok(n >= 10, "compared " + n + " projects");
});
test("valeo lad: podgrafcety (handshake) chodí stejně jako jeden grafcet", () => {
    const p = loadSampleFile("00b_lisovaci_linka_LL-03.plcstudio.json");
    compareWithSim("00b-sub", p, buildValeoModel(p, { maxSteps: 8, subSteps: 7 }));
});
test("valeo lad: zaseknutý aktor = Major fault, grafcet zamrzne v kroku, výstupy auto větve vypnuté", () => {
    const p = loadSampleFile("03_nytovaci_lis_NL-1.plcstudio.json");
    const m = buildValeoModel(p);
    const k = p.program.seq.findIndex(s => (s.act === "open") && p.devices.find(d => d.id === s.dev && d.cls === "Ventil" && ioOf(p, d).fbkOpen));
    assert.ok(k >= 0);
    const dev = p.devices.find(d => d.id === p.program.seq[k].dev);
    const v = runValeo(p, m, { faultAt: { step: k, dev: dev.name } });
    assert.ok(v.faulted, "major fault");
    assert.ok(!v.done, "sequence does not finish");
    const ref = m.steps[k];
    assert.ok(v.M.get(ref.g + "." + ref.bit), "grafcet frozen in step " + (k + 1));
    assert.equal(v.M.get(m.station + ".Auto_mode"), false);
    const out = ioOf(p, dev).outOpen;
    assert.equal(v.M.get(m.io.find(x => x.key === out.key).tag), false, "output of the automatic branch is off");
});
test("valeo lad: zkušební projekt TRATON GL (je-li k dispozici)", (t) => {
    if (!existsSync(TRATON)) {
        t.skip("TRATON project not available");
        return;
    }
    const raw = JSON.parse(readFileSync(TRATON, "utf8"));
    const p = Object.assign(blankProject(), raw.prj || raw);
    syncIO(p);
    const { files, model } = valeoLadFiles(p, { stationName: "GrossLeak" });
    structural("TRATON", model, files);
    compareWithSim("TRATON", p, model);
});
test("valeo lad: porovnání se simulací chytí rozbitou příčku (mutace)", () => {
    const p = loadSampleFile("03_nytovaci_lis_NL-1.plcstudio.json");
    /* výstup aktoru bez automatické větve */
    const a = buildValeoModel(p);
    const r70 = a.programs[1].routines.find(r => r.name === "R70_Outputs");
    const g = r70.rungs.find(x => x.text.includes("XIC(" + a.station + ".Auto_mode)"));
    g.text = g.text.replace("XIC(" + a.station + ".Auto_mode)", "XIC(_B_False)");
    assert.throws(() => compareWithSim("03-mut-output", p, a));
    /* přechod bez podmínky */
    const b = buildValeoModel(p);
    const r30 = b.programs[1].routines.find(r => r.name.startsWith("R30_"));
    const k = r30.rungs.findIndex(x => /XIC\(_A10I\d{4}\)\[OTL/.test(x.text));
    assert.ok(k >= 0);
    r30.rungs[k].text = r30.rungs[k].text.replace(/XIC\(_A10I\d{4}\)\[OTL/, "[OTL");
    assert.throws(() => compareWithSim("03-mut-transition", p, b));
});
