# Výstup „Valeo LAD“ — ladder L5X podle standardu Valeo PRCNVN01001 D

Stav: **návrh k revizi, NEOVĚŘENO importem do Studia 5000** (Studio 5000 v34 není k dispozici).
Zdroj pravidel: specifikace `VALEO_LAD_SPEC.md` (rozbor standardů Valeo PRCNVN01001 Rev. D „PLC Organic
analysis for AB RSLogix5000“, MSI Ind A, AEPH Ind L, HMI Ind C; citace stran „PLC s.N“ v komentářích výstupu).
Pravidla mimo specifikaci se nevymýšlí — co specifikace označuje NEURČENO / NÁVRH, je volba s výchozí
hodnotou a komentářem (`ValeoLadOptions`).

## Použití

```bash
pnpm -C packages/core build      # nebo npx -y -p typescript tsc -p packages/core/tsconfig.json
node scripts/valeo_lad.mjs <projekt.plcstudio.json> --out DIR [--opts volby.json] [--name SOUBOR.L5X]
```

Jádro (`@plc-studio/core`): `valeoLadFiles(prj, opts?, name?)` → `{ files, model, lint }`;
`buildValeoModel`, `lintValeoModel`, `valeoL5X`, `valeoAliasCsv`, `valeoStats`; parser / lint / interpret
příček v `valeo_rll.ts` (`parseRung`, `lintRll`, `RllMachine`).

Soubory výstupu: `PLCdesk_Valeo.L5X` (celý Controller: datové typy, tagy controlleru, programy, MainTask),
`Valeo_IO_Aliases.csv` (aliasy I/O jako CSV tagů — náhradní cesta), `Valeo_Lint.txt`, `README_Valeo.txt`.
Výstup **není** v `genFor` ani `docFiles` (referenční otisky golden beze změny) a nemá UI — přidání do kroku
Generovat (web + desktop + nápověda + překlady) je další krok.

## Co se generuje (renderer nad `buildIR`)

| Část | Obsah | Zdroj |
|---|---|---|
| Programy | `General_Machine` + `<prefix>_<stanice>` (výchozí `A10_Station`), MainTask continuous, `MainRoutine` = `JSR` na všechny rutiny v číselném pořadí | PLC s.12–24, SPEC 1.6 (NÁVRH jmen, volba `routines`) |
| UDT | `UDT_Station` (verze b + doplňky, volba `stationUdt: "a"` = členy `B_…`), `UDT_Movement` (MSP MSM EMP EMM MCP MCM), `UDT_Station_variables`, `UDT_HMI` (+ `UDT_HMI_Global_connections`, `UDT_HMI_Display`) | PLC s.28–31, SPEC 3 |
| Grafcet stanice | DINT `<P>_G7_<Name>`, krok IR *i* = bit *i+1*, 0 počáteční, 31 konec; inicializační příčka (varianta `S:FS` pro stroje bez INIT, RAZ mimo Auto); přechody `XIC(G.i)XIC(Auto_Adsq)<podmínka>[OTL(G.j) ,OTU(G.i) ]`; autokontrola `XIC(work)XIO(home)`; nad 30 kroků hlavní grafcet + podgrafcety s handshake | PLC s.36–46, SPEC 2 |
| Režimy | `_00_G7_PowerOn` (0,1,2,3,31) a `_00_G7_Operation_modes` (0,1,3,4,5,31; 2 vynechán, 6–8 TODO); Auto_mode → Auto_Adsq; ruční režim přes `MCP` | PLC s.47–52, SPEC 5 |
| R70 | každý výstup jedna OTE: `Power_ON·[Auto·(kroky) , Manual·MCP]·MSP`; role DO (maják…) v General | PLC s.24, s.50 |
| R80 | stav (NEQ) → kvitace (MOV 0) → nastavení (OTL): timeout Work / Home a discordance na aktor, hlídání kroku čekání, porucha motoru, meze analogů; E-stop / kryty = Event | PLC s.60–61, SPEC 6 |
| I/O | alias tagy podle MSI (`_` + řetězec; varianta C lokálně, D se vzdálenými stanicemi; `_00` pro obecné prvky), adresy ze sestavy PLCdesk (`hwLayout`, bez I/O tabulky ji doplní `syncIO`) | MSI s.12–14, SPEC 8 |

Volby (`ValeoLadOptions`): `prefix`, `stationName`, `genPrefix`, `grafcetName`, `controllerName`,
`processorType`, `minorRev`, `maxSteps` / `subSteps`, `autocheck`, `firstScanInit`, `minorBlocksAuto`,
`stationUdt`, `ioVariant`, `box`, `faultLevel` (výchozí Major — PLCdesk zastavuje při každé poruše),
`defaultTimeoutMs`, `devEn` (anglické popisy zařízení; popisy v projektu jsou česky), `routines`.
Bity HMI (`VALEO_HMI`, NÁVRH): `HMI.B[0]` volič Auto, `HMI.MB[0]` Power On, `[1]` Power Off,
`[2]` kvitace, `[3]` Cycle start, `[4]` Cycle stop.

### Chování proti sekvenci PLCdesk

- Cycle start přepne do Auto (krok 3 režimů), cyklus stanice se v Auto opakuje.
- Porucha nebo vypnutí Auto grafcet **zmrazí** v kroku (výstupy automatické větve odpadnou); PLCdesk
  místo toho přeruší do kroku 0.
- Volič Ručně / Cycle stop = konec cyklu (krok 4), ne okamžité přerušení.
- Přechody se vyhodnocují v pořadí příček: krok, jehož podmínka už platí, projde ve stejném scanu.

## Lint (kap. 7 specifikace)

`lintRll` hlídá: OTE + OTL/OTU na stejném bitu, bit řízený OTE z více míst, OTL/OTU téhož bitu ve více
příčkách (mimo kroky grafcetu), OTL a OTU sériově, JMP/LBL, AFI, RET, OSR/OSF, prázdnou větev, grafcet
nad bity 0–31 / víc než 32 kroků, akci v příčce přechodu, zápis do DINT grafcetu mimo inicializaci;
info `todo` (příčky TODO), varování `unwritten` (vnitřní bit čtený a nikde nezapsaný). Generátor lint
neporušuje (test na všech příkladech); chyba XML se přidá jako `xml`.

## Ověření

- `valeo_lad.test.ts`: lint (mutace každého pravidla); na všech příkladech struktura (každý krok IR má
  přechod a je dosažitelný, každý výstup nejvýš jedna OTE a žádná OTL/OTU, MainRoutine volá všechny
  rutiny), well-formed XML, ASCII, zpětné čtení `extractFiles` (aliasy jako signály, rutiny RLL).
- **Chování:** `RllMachine` (minimální interpret RLL — jen instrukce generátoru, TON po ms) spustí
  vygenerované příčky proti modelu stroje simulátoru (ventil `valveTravel`, motor `motorDelay`, čekání
  na vstup `DI_DELAY`) a porovná pořadí kroků a výstupy aktorů na konci každého kroku se `simulate()` —
  příklady bez pohonů (00a–10, 24, 25, sampleSmall / Complex), podgrafcety, zkušební projekt TRATON
  (je-li na disku), zaseknutý aktor (Major, zmrazení), mutace příček (porovnání je musí chytit).
- **Neověřeno:** import ve Studiu 5000 v34 (L5X schéma, alias bez definice modulů, `TON` s presetem
  v textu, `Comments` operandů, skryté hostitelské SINT členů BOOL), chování na skutečném CompactLogixu,
  sémantika Logix mimo interpret (pořadí scanu je modelované, časování ne). Interpret ≠ emulátor Logixu.

## Další kroky (model PLCdesk to zatím neumí → v programu příčky `NOP();` „TODO: …“)

1. Větvení OK / NOK a dominance NOK (PLC s.8–9, s.41–43), výsledky zkoušky (ATEQ OK / NOK).
2. Bistabilní 5/2 a 5/3 ventily (dvě cívky, OTL/OTU v jedné příčce, PLC s.58), mechanické bezpečnostní
   podmínky MSP / MSM.
3. Režimy Init (grafcety `_Init`, žádost / dokončení), Setting, krokování, vyprazdňování; grafcet dveří.
4. Periferie s handshake (čtečka DTMX, ATEQ, MES), čítače, diagnostika uzlů EtherNet/IP (GSV),
   poruchy „snímač trvale 0 / 1“.
5. Reference a výměna reference (`UDT_Reference`, R11 / R41), HMI obrazovky a banner (R90 / R91).
6. Pohony a osy (R60_Specif_Axis, AOI se schválením Valeo) — bity zpětného hlášení jsou TODO (lint `unwritten`).
7. Úroveň poruchy per zařízení v modelu (dnes volba `faultLevel` per druh), definice I/O modulů v L5X.
8. UI: výstup v kroku Generovat (web + desktop), nápověda, překlady; ověření importem ve Studiu 5000.
