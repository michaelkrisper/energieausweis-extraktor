// Unit tests for the extraction engine (loaded from src/app.template.html via test/engine.js).
// Synthetic inputs only; the real-PDF corpus is covered by test/validate.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const e = require("../engine");

test("cleanNum normalises Austrian number formats", () => {
	for (const [raw, want] of [
		["45,6", "45.6"],
		["2.493,7", "2493.7"],
		["12 433", "12433"],
		["20.516", "20516"],
		["-10,5 °C", "-10.5"],
		["0,29 W/m²K", "0.29"],
		["1.5", "1.5"],
	])
		assert.equal(e.cleanNum(raw), want, raw);
});

test("cells splits on runs of two or more spaces", () => {
	assert.deepEqual(e.cells("  Heiztage  210 d   Seehöhe 560 m "), [
		"Heiztage",
		"210 d",
		"Seehöhe 560 m",
	]);
});

test("groupLines joins items within LINE_TOL and sorts by x", () => {
	const lines = e.groupLines([
		{ x: 200, y: 700, s: "b" },
		{ x: 100, y: 700 - e.LINE_TOL + 0.05, s: "a" },
		{ x: 100, y: 700 - e.LINE_TOL - 0.1, s: "c" },
	]);
	assert.deepEqual(
		lines.map((l) => l.map((i) => i.s)),
		[["a", "b"], ["c"]],
	);
});

test("groupLines drops overprinted duplicate glyphs (fake bold)", () => {
	const lines = e.groupLines([
		{ x: 50, y: 500, s: "HWB" },
		{ x: 50.2, y: 500.1, s: "HWB" },
		{ x: 90, y: 500, s: "45,6" },
	]);
	assert.deepEqual(
		lines[0].map((i) => i.s),
		["HWB", "45,6"],
	);
});

test("groupLines is invariant under a page offset", () => {
	const items = [700, 699.2, 690, 689.1, 680.5].flatMap((y, i) => [
		{ x: 10, y, s: `l${i}` },
		{ x: 300, y: y - 0.3, s: `r${i}` },
	]);
	const shape = (its) => e.groupLines(its).map((l) => l.map((i) => i.s).join(" "));
	for (const d of [-1, -0.5, 0.37, 1])
		assert.deepEqual(shape(items.map((i) => ({ ...i, y: i.y + d }))), shape(items));
});

test("isEnergyCertificate scores keywords", () => {
	assert.equal(e.isEnergyCertificate("ENERGIEAUSWEIS für Wohngebäude"), true);
	assert.equal(e.isEnergyCertificate("Heizwärmebedarf HWB 45,6 kWh/m²a"), true);
	assert.equal(e.isEnergyCertificate("Rechnung Nr. 4711\nBetrag 120,00 EUR"), false);
});

const cert = (hwb, fgee, extra = "") => `Energieausweis für Wohngebäude
OIB-Richtlinie 6  Ausgabe: April 2019
Brutto-Grundfläche (BGF)  150,0 m²  Heiztage  210 d
Kompaktheit (A/V)  0,65 1/m  Seehöhe  560 m
Heizgradtage  3.650 Kd  Norm-Außentemperatur  -13,5 °C
WÄRME- UND ENERGIEBEDARF (Standortklima)
Heizwärmebedarf  HWB SK  ${hwb} kWh/m²a
Gesamtenergieeffizienz-Faktor  fGEE  ${fgee}
${extra}`;

test("extract reads labelled values from layout text", () => {
	const r = e.extract(
		cert("45,6", "0,82", "Ausstellungsdatum  12.03.2021  Gültigkeitsdatum  11.03.2031"),
	);
	assert.equal(r.ausgabe, "April 2019");
	assert.equal(r.kategorie, "Wohngebäude");
	for (const [k, v] of Object.entries({
		bgf: "150.0",
		kompaktheit: "0.65",
		seehoehe: "560",
		heizgradtage: "3650",
		norm_aussen: "-13.5",
		heiztage: "210",
		hwb: "45.6",
		fgee: "0.82",
		ausstelldatum: "12.03.2021",
		gueltig_bis: "11.03.2031",
	}))
		assert.equal(r[k], v, k);
	assert.equal(r.reviewNote || "", "");
});

test("a date's year is not taken as postcode", () => {
	const r = e.extract(
		cert("45,6", "0,82", "Ausstellungsdatum  12.03.2021  Gültigkeitsdatum  11.03.2031"),
	);
	assert.equal(r.plz_ort, "");
	assert.equal(
		e.extract(cert("45,6", "0,82", "Objekt  Musterweg 3, 4020 Linz")).plz_ort,
		"4020 Linz",
	);
});

test("efficiency classes fall back to the normative OIB RL6 bounds", () => {
	for (const [hwb, hk, fgee, fk] of [
		["10,0", "A++", "0,55", "A++"],
		["10,1", "A+", "0,56", "A+"],
		["45,6", "B", "0,82", "A"],
		["250,0", "F", "4,00", "F"],
		["250,1", "G", "4,01", "G"],
	]) {
		const r = e.extract(cert(hwb, fgee));
		assert.equal(r.hwb_klasse, hk, `HWB ${hwb}`);
		assert.equal(r.fgee_klasse, fk, `fGEE ${fgee}`);
	}
});

test("plausibility checks flag but never overwrite", () => {
	let r = e.extract(cert("45,6", "0,82", "Bezugsfläche (BF)  100,0 m²"));
	assert.equal(r.bezugsflaeche, "100.0");
	assert.match(r.reviewNote, /BF\/BGF/);
	r = e.extract(
		cert("45,6", "0,82", "Ausstellungsdatum  12.03.2021  Gültigkeitsdatum  11.03.2041"),
	);
	assert.equal(r.gueltig_bis, "11.03.2041");
	assert.match(r.reviewNote, /Gültigkeit/);
});

test("out-of-range building data is rejected", () => {
	assert.equal(e.extract(cert("45,6", "0,82").replace("560 m", "56000 m")).seehoehe, "");
});

test("MacRoman mojibake from Ghostscript print paths is repaired", () => {
	const r = e.extract(`Energieausweis f¸r Wohngeb‰ude
Heizw‰rmebedarf  HWB SK  45,6 kWh/m≤a
ErstellerIn  Ing. Hans M¸ller
Katastralgemeinde  Gˆstling
`);
	assert.equal(r.kategorie, "Wohngebäude");
	assert.equal(r.hwb, "45.6");
	assert.equal(r.aussteller, "Ing. Hans Müller");
	assert.equal(r.kg, "Göstling");
});

test("English number format (decimal point) is detected and swapped", () => {
	const rows = Array.from({ length: 9 }, (_, i) => `Wert${i}  31${i}.3 kWh/m²a`).join("\n");
	const r = e.extract(
		`Energieausweis für Wohngebäude\nBrutto-Grundfläche  1,554.0 m²\n${rows}\nHeizwärmebedarf  HWB SK  45.6 kWh/m²a\n`,
	);
	assert.equal(r.bgf, "1554.0");
	assert.equal(r.hwb, "45.6");
});

test("every numeric key is a known column", () => {
	const tpl = fs.readFileSync(e.TEMPLATE, "utf8");
	const keys = new Set([...tpl.matchAll(/\{key:'(\w+)'/g)].map((m) => m[1]));
	for (const k of [...e.NUM_KEYS, ...e.METRIC_KEYS]) assert.ok(keys.has(k), k);
});

// Minimal hand-built PDF: per page a list of Helvetica text items at given positions.
function makePdf(pages) {
	const kids = pages.map((_, i) => `${4 + 2 * i} 0 R`).join(" ");
	const objs = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
	];
	pages.forEach((items, i) => {
		const stream = items.map(([x, y, s]) => `BT /F1 9 Tf ${x} ${y} Td (${s}) Tj ET`).join("\n");
		objs.push(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${5 + 2 * i} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
			`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
		);
	});
	let pdf = "%PDF-1.4\n";
	const offs = objs.map((o, i) => {
		const at = pdf.length;
		pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
		return at;
	});
	const xref = pdf.length;
	pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
	pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return new Uint8Array(Buffer.from(pdf, "latin1"));
}

const CERT_PAGE = [
	[50, 760, "Energieausweis f\\374r Wohngeb\\344ude"],
	[50, 700, "Heizw\\344rmebedarf"],
	[250, 700.8, "45,6 kWh/m\\262a"],
	[50, 680, "fGEE"],
	[250, 680, "0,82"],
];
// Enough text not to count as a scan, no certificate keyword.
const FILLER_PAGE = Array.from({ length: 12 }, (_, i) => [
	50,
	700 - 20 * i,
	`Baubeschreibung Abschnitt ${i}`,
]);

test("pdfToText rebuilds lines and column gaps from text positions", async () => {
	const { text, pages, linePos, pagesRead, firstPage } = await e.pdfToText(makePdf([CERT_PAGE]));
	assert.deepEqual([pages, pagesRead, firstPage], [1, 1, 1]);
	const lines = text.split("\n");
	assert.deepEqual(lines.slice(1, 3).map(e.cells), [
		["Heizwärmebedarf", "45,6 kWh/m²a"],
		["fGEE", "0,82"],
	]);
	assert.equal(linePos.length, text.split("\n").length - 1);
	assert.equal(linePos[1].y, 700.8);
	assert.equal(e.extract(text, linePos).hwb, "45.6");
});

test("pdfToText finds a certificate that starts behind the page window", async () => {
	const front = Array.from({ length: e.PAGE_WINDOW + 3 }, () => FILLER_PAGE);
	const r = await e.pdfToText(makePdf([...front, CERT_PAGE, FILLER_PAGE]));
	assert.deepEqual([r.pages, r.firstPage, r.pagesRead], [e.PAGE_WINDOW + 5, e.PAGE_WINDOW + 4, 2]);
	assert.equal(r.linePos[0].page, r.firstPage);
	const row = e.analyse(r.text, r.linePos, r.pagesRead, r.firstPage);
	assert.equal(row.hwb, "45.6");
	assert.match(row.status, /^OK · .* · ab Seite 18$/);
});

test("a bare title page in front of an embedded certificate belongs to it", async () => {
	const front = Array.from({ length: e.PAGE_WINDOW + 1 }, () => FILLER_PAGE);
	const title = [[50, 700, "ENERGIEAUSWEIS"], ...FILLER_PAGE];
	const r = await e.pdfToText(makePdf([...front, title, CERT_PAGE]));
	assert.deepEqual([r.firstPage, r.pagesRead], [e.PAGE_WINDOW + 2, 2]);
});

test("a page that merely mentions key figures does not open a window", async () => {
	const mention = [...FILLER_PAGE, [50, 300, "HWB 45,6 kWh/m\\262a laut Expos\\351"]];
	assert.equal(e.isEnergyCertificate("HWB 45,6 kWh/m²a laut Exposé"), true);
	assert.equal(e.isCertificatePage("HWB 45,6 kWh/m²a laut Exposé"), false);
	const front = Array.from({ length: e.PAGE_WINDOW + 1 }, () => FILLER_PAGE);
	const r = await e.pdfToText(makePdf([...front, mention]));
	assert.equal(r.firstPage, 1);
});

test("pdfToText keeps the first window when no later page is a certificate", async () => {
	const r = await e.pdfToText(
		makePdf(Array.from({ length: e.PAGE_WINDOW + 4 }, () => FILLER_PAGE)),
	);
	assert.deepEqual([r.firstPage, r.pagesRead], [1, e.PAGE_WINDOW]);
	assert.equal(e.analyse(r.text, r.linePos, r.pagesRead, r.firstPage), null);
});

test("pdfToText prefers the first window when it already is a certificate", async () => {
	const back = Array.from({ length: e.PAGE_WINDOW + 2 }, () => CERT_PAGE);
	const r = await e.pdfToText(makePdf([CERT_PAGE, ...back]));
	assert.deepEqual([r.firstPage, r.pagesRead], [1, e.PAGE_WINDOW]);
});

// eawz (Vorarlberg): OIB data page as the last section, value baselines 1.5 pt above the labels.
const EAWZ_OIB_PAGE = [
	[56, 760, "Energieausweis f\\374r Nicht-Wohngeb\\344ude"],
	[56, 740, "6. Seite 2 gem. OIB Layout"],
	[56, 560, "W\\304RME- UND ENERGIEBEDARF (Referenzklima)"],
	[494, 542, "Anforderungen"],
	[56, 517, "Heizw\\344rmebedarf"],
	[179, 517.3, "HWB ="],
	[195, 515.8, "RK"],
	[235, 515.4, "49,8 kWh/m\\262a"],
	[56, 423, "W\\304RME- UND ENERGIEBEDARF (Standortklima)"],
	[281, 395.8, "72.404 kWh/a"],
	[392, 395, "HWB ="],
	[447, 395, "56,6 kWh/m\\262a"],
	[56, 393.5, "Heizw\\344rmebedarf"],
	[407, 393.5, "SK"],
	[281, 314.8, "24.209 kWh/a"],
	[401, 313.3, "BSB ="],
	[447, 314, "18,9 kWh/m\\262a"],
	[56, 312.5, "Betriebsstrombedarf"],
	[281, 301.3, "40.107 kWh/a"],
	[398, 301.3, "KB ="],
	[447, 300.5, "31,3 kWh/m\\262a"],
	[56, 299, "K\\374hlbedarf"],
	[407, 299.8, "SK"],
	[298, 287.8, "0 kWh/a"],
	[394, 287.4, "KEB ="],
	[451, 287, "0,0 kWh/m\\262a"],
	[56, 285.5, "K\\374hlenergiebedarf"],
	[56, 124, "ERSTELLT"],
];

test("eawz OIB page: values go to the label with the nearest baseline", async () => {
	const { text, linePos } = await e.pdfToText(makePdf([EAWZ_OIB_PAGE]));
	const r = e.extract(text, linePos);
	assert.deepEqual([r.hwb_rk, r.hwb, r.bsb, r.kb, r.keb], ["49.8", "56.6", "18.9", "31.3", "0.0"]);
});

test("eawz OIB page behind the window is read in addition", async () => {
	const toc = [...CERT_PAGE, [50, 600, "6.1   Seite 2 gem. OIB Layout."]];
	assert.equal(e.oibPageMissing("6.1   Seite 2 gem. OIB Layout.\n"), true);
	assert.equal(
		e.oibPageMissing("6.1   Seite 2 gem. OIB Layout.\n6. Seite 2 gem. OIB Layout\n"),
		false,
	);
	assert.equal(e.oibPageMissing("Energieausweis"), false);
	const filler = Array.from({ length: e.PAGE_WINDOW + 1 }, () => FILLER_PAGE);
	const r = await e.pdfToText(makePdf([toc, ...filler, EAWZ_OIB_PAGE, FILLER_PAGE]));
	assert.deepEqual([r.firstPage, r.pagesRead], [1, e.PAGE_WINDOW + 1]);
	assert.equal(r.linePos.at(-1).page, e.PAGE_WINDOW + 3);
	assert.equal(e.extract(r.text, r.linePos).bsb, "18.9");
	// already inside the window: nothing is read twice
	const near = await e.pdfToText(makePdf([toc, EAWZ_OIB_PAGE, ...filler]));
	assert.equal(near.pagesRead, e.PAGE_WINDOW);
});

test("GEQ form 2007: glued and spaced labels, Datenblatt blocks", () => {
	const r = e.extract(
		[
			"Energieausweis für Nicht-Wohngebäude",
			"Straße  Angerweg 15  KG - Nummer   75435",
			"SPEZIFISCHER HEIZWÄRMEBEDARF BEI 3400 HEIZGRADTAGEN (REFERENZKLIMA)",
			"konditioniertes Brutto-Volumen1.957 m³  Seehöhe  735 m",
			"LEK - Wert  55  Soll - Innentemperatur  20 °C",
			"Ergebnisse am tatsächlichen Standort: Feld am See",
			"Flächenbezogener Heizwärmebedarf HWB  139,83kWh/m²a",
			"Ergebnisse Referenzklima",
			"Flächenbezogener Heizwärmebedarf HWB  116,91kWh/m²a",
		].join("\n"),
	);
	assert.deepEqual(
		[r.kg_nr, r.bruttovolumen, r.soll_innen, r.hwb, r.hwb_rk],
		["75435", "1957", "20", "139.83", "116.91"],
	);
});

test("analyse separates scan, foreign PDF and certificate", () => {
	const cert =
		"ENERGIEAUSWEIS für Wohngebäude\nHeizwärmebedarf  HWB  45,6 kWh/m²a\nfGEE  0,82\n".repeat(3);
	assert.equal(e.analyse("Rechnung Nr. 4711 ".repeat(20), null, 1, 1), null);
	assert.equal(e.analyse("Seite 1", null, 1, 1).status, "MANUELL · kein Text (Scan?)");
	const ok = e.analyse(cert, null, 1, 1);
	assert.equal(ok.hwb, "45.6");
	assert.match(ok.status, /^OK · \d+ Kennzahlen$/);
	// the text density counts the pages read, not the pages of the PDF
	assert.match(e.analyse(cert, null, 2, 1).status, /^OK/);
	assert.equal(e.analyse(cert, null, 400, 1).status, "MANUELL · kein Text (Scan?)");
	// MANUELL rows stay empty: no partial fields from pages other than the form
	const partial =
		"ENERGIEAUSWEIS für Wohngebäude\nPLZ/Ort  2230 Gänserndorf\nGrundstücksnr.  1732/2\n".repeat(5);
	assert.equal(e.extract(partial).plz_ort, "2230 Gänserndorf");
	assert.deepEqual(e.analyse(partial, null, 1, 1), {
		status: "MANUELL · Kennzahlen nicht gefunden",
	});
});

test("vendored pdf.js matches the version the harness tests with", () => {
	const root = path.join(__dirname, "..", "..");
	const shipped = fs
		.readFileSync(path.join(root, "vendor", "pdf.min.mjs"), "utf8")
		.match(/"(\d+\.\d+\.\d+)"/)[1];
	const tested = require("pdfjs-dist/package.json").version;
	assert.equal(shipped, tested);
});

test("the whole inline app script compiles", () => {
	const tpl = fs.readFileSync(e.TEMPLATE, "utf8");
	const src = tpl.slice(tpl.indexOf("<script>\n") + 9, tpl.lastIndexOf("</script>"));
	assert.doesNotThrow(() => new Function(src));
});
