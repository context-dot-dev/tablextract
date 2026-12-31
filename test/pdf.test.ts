import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pdfTables, layoutTables, type PdfLayoutItem } from '../src/pdf/index.ts'
import type { Grid } from '../src/types.ts'

const fixture = (name: string) => readFileSync(new URL(`./fixtures/pdf/${name}`, import.meta.url))
const rows = (g: Grid) => {
	const m: (string | null)[][] = Array.from({ length: g.nRows }, () => Array(g.nCols).fill(null))
	for (const c of g.cells) m[c.row][c.col] = c.text
	return m
}
const spans = (g: Grid) => g.cells.filter((c) => c.rowSpan > 1 || c.colSpan > 1).map((c) => [c.text, c.row, c.col, c.rowSpan, c.colSpan])

test('drawn timetable: ruled grid with row and column spans', async () => {
	const tables = await pdfTables(fixture('timetable-drawn.pdf'))
	assert.equal(tables.length, 1)
	const [t] = tables
	assert.equal(t.page, 1)
	assert.equal(t.kind, 'drawn')
	assert.equal(t.turned, false)
	assert.deepEqual(t.bbox, [27, 45.5, 827.8, 395])
	assert.equal(t.grid.source, 'pdf')
	assert.equal(t.grid.nRows, 13)
	assert.equal(t.grid.nCols, 6)
	assert.deepEqual(rows(t.grid)[0], ['(Period)', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'])
	assert.deepEqual(rows(t.grid).map((r) => r[0]), ['(Period)', '1', '2', 'Morning Break', '3', '4', '5', '6', 'Lunch Break', '7', '8', '9', '10'])
	assert.deepEqual(spans(t.grid), [
		['First double lesson of the day 8.40am – 9.50am', 1, 1, 2, 5],
		['9.50am – 10.10am', 3, 1, 1, 5],
		['Second double lesson of the day 10.10am – 11.20am', 4, 1, 2, 5],
		['Enrichment time (Monday – Wednesday) 11.20am – 12.30pm Assembly, Tuesday Talk or Wellbeing followed by tutor time', 6, 1, 2, 3],
		['Third double lesson 11.20am – 12.30pm', 6, 4, 2, 2],
		['12.30pm – 1.25pm', 8, 1, 1, 5],
		['Fourth double lesson 1.30pm – 2.40pm', 9, 1, 2, 5],
		['Fifth double lesson 2.40pm – 3.50pm', 11, 1, 2, 5],
	])
	assert.ok(t.grid.cells.every((c) => !c.style.bold))
	assert.ok(t.grid.cells.filter((c) => c.col === 0 || c.colSpan > 1).every((c) => c.style.align === 'c'))
	assert.equal(t.grid.cells.find((c) => c.row === 6 && c.col === 0)!.style.gapAbove, 1.69)
})

test('text-gap datasheet: three tables, header levels with group spans, bold headers', async () => {
	const tables = await pdfTables(fixture('datasheet-text-gap.pdf'))
	assert.deepEqual(tables.map((t) => [t.page, t.kind, t.grid.nRows, t.grid.nCols]), [
		[1, 'text-gap', 9, 19],
		[1, 'text-gap', 9, 16],
		[1, 'text-gap', 12, 13],
	])
	const g = tables[0].grid
	assert.deepEqual(tables[0].bbox, [48.8, 152.5, 574.2, 262.8])
	assert.deepEqual(spans(g), [
		['ANCHOR', 0, 0, 1, 2],
		['BOLT MINIMUM', 0, 3, 1, 3],
		['f’c = 2000 PSI (13.8 MPa)', 0, 7, 1, 3],
		['f’c = 3000 PSI (20.7 MPa)', 0, 12, 1, 3],
		['f’c = 4000 PSI (27.6 MPa)', 0, 15, 1, 4],
		['EMBEDMENT', 1, 4, 1, 2],
		['TENSION', 1, 7, 1, 2],
		['TENSION', 1, 11, 1, 2],
		['TENSION', 1, 15, 1, 2],
	])
	assert.deepEqual(rows(g)[3].slice(0, 4), ['1/4', '(6.4)', '3.5 (4.7)', '3/16 (4.8)'])
	// Header rows are bold, body rows are not.
	assert.ok(g.cells.filter((c) => c.row <= 2 && c.text).every((c) => c.style.bold))
	assert.ok(g.cells.filter((c) => c.row > 2).every((c) => !c.style.bold))
	assert.equal(g.cells.find((c) => c.row === 3 && c.col === 1)!.style.align, 'r')
	const third = rows(tables[2].grid)
	assert.deepEqual(third[0], ['ANCHOR', 'INSTALLATION', 'BOLT', 'MINIMUM ANCHOR', null, null, '', 'LIGHTWEIGHT', '', 'MEDIUM WEIGHT', null, null, null])
	assert.deepEqual(third[3].slice(0, 5), ['1/4 (6.4)', '3.5 (4.7)', '3/16 (4.8)', '1-1/8 (28.6)', 'Carbon'])
})

test('maxPages limits the pages read', async () => {
	assert.deepEqual(await pdfTables(fixture('timetable-drawn.pdf'), { maxPages: 0 }), [])
})

test('layoutTables works on positioned items without pdf.js', () => {
	const data = [['Region', '2023', '2024'], ['North', '1,204', '1,310'], ['South', '985', '1,022'], ['East', '1,450', '1,388'], ['West', '730', '802'], ['Total', '4,369', '4,522']]
	const xs = [72, 260, 360]
	const items: PdfLayoutItem[] = data.flatMap((row, r) =>
		row.map((text, c) => {
			const width = text.length * 5.5
			return { text, x: c === 0 ? xs[c] : xs[c] + 40 - width, y: 700 - r * 16, width, height: 10, rotation: 0, fontName: r === 0 ? 'bold' : 'regular', hasEOL: c === row.length - 1 }
		}),
	)
	const caption: PdfLayoutItem = { text: 'Table 1. Sales by region, thousands of units, for the two most recent years of the survey.', x: 72, y: 730, width: 420, height: 10, rotation: 0, fontName: 'regular', hasEOL: true }
	const fonts = new Map([
		['bold', { name: 'ABCDEF+Helvetica-Bold', bold: false, black: false, italic: false }],
		['regular', { name: 'Helvetica', bold: false, black: false, italic: false }],
	])
	const tables = layoutTables([{ pageNumber: 1, width: 612, height: 792, items: [caption, ...items] }], { fonts })
	assert.equal(tables.length, 1)
	assert.equal(tables[0].kind, 'text-gap')
	assert.deepEqual(rows(tables[0].grid), data)
	assert.deepEqual(tables[0].grid.cells.filter((c) => c.style.bold).map((c) => c.text), ['Region', '2023', '2024'])
	assert.deepEqual(tables[0].grid.cells.filter((c) => c.col > 0).map((c) => c.style.align), Array(12).fill('r'))
})

test('layoutTables keeps a raised superscript footnote mark at browser default size', () => {
	const baseHeight = 12
	const data = [
		['Item', 'Qty', 'Unit price', 'Amount'],
		['Coffee beans, 1 kg', '24', '$18.50', '$444.00'],
		['Paper cups, box of 500', '6', '$42.00', '$252.00'],
		['Oat milk, case of 12', '10', '$31.20', '$312.00'],
	]
	const fonts = new Map([
		['bold', { name: 'ABCDEF+Helvetica-Bold', bold: false, black: false, italic: false }],
		['regular', { name: 'Helvetica', bold: false, black: false, italic: false }],
	])
	const buildTable = (superscriptRatio: number) => {
		const leftXs = [72, 260, 360, 460]
		const rightEdges = [250, 320, 440, 550]
		const items: PdfLayoutItem[] = data.flatMap((row, r) => {
			const y = 700 - r * 18
			return row.flatMap((text, c) => {
				const width = text.length * baseHeight * 0.5
				const x = c < 2 ? leftXs[c] : rightEdges[c] - width
				// Chrome's taller line box for the superscript pushes the number below the rest of the row.
				const raise = baseHeight * 0.42
				const lineBoxShift = raise - baseHeight * 0.75 * (1 - superscriptRatio)
				const numberY = r === 2 && c === 1 ? y - lineBoxShift : y
				const item: PdfLayoutItem = { text, x, y: numberY, width, height: baseHeight, rotation: 0, fontName: r === 0 ? 'bold' : 'regular', hasEOL: c === row.length - 1 }
				if (r !== 2 || c !== 1) return [item]
				const supHeight = baseHeight * superscriptRatio
				return [item, { text: '1', x: x + width, y: numberY + raise, width: supHeight * 0.5, height: supHeight, rotation: 0, fontName: 'regular', hasEOL: false }]
			})
		})
		return layoutTables([{ pageNumber: 1, width: 612, height: 792, items }], { fonts })
	}
	for (const ratio of [0.75, 0.83]) {
		const tables = buildTable(ratio)
		assert.equal(tables.length, 1)
		assert.equal(tables[0].kind, 'text-gap')
		assert.deepEqual(rows(tables[0].grid), [
			['Item', 'Qty', 'Unit price', 'Amount'],
			['Coffee beans, 1 kg', '24', '$18.50', '$444.00'],
			['Paper cups, box of 500', '6¹', '$42.00', '$252.00'],
			['Oat milk, case of 12', '10', '$31.20', '$312.00'],
		])
	}
})

test('layoutTables keeps baseline-aligned smaller numeric values in separate columns', () => {
	const baseHeight = 12
	const data = [
		['Item', 'A', 'B', 'Amount'],
		['Coffee beans, 1 kg', '24', '10', '$444.00'],
		['Oat milk, case of 12', '10', '8', '$312.00'],
		['Napkins, box', '8', '2', '$102.00'],
	]
	const fonts = new Map([
		['bold', { name: 'ABCDEF+Helvetica-Bold', bold: false, black: false, italic: false }],
		['regular', { name: 'Helvetica', bold: false, black: false, italic: false }],
	])
	const items: PdfLayoutItem[] = data.flatMap((row, r) => {
		const y = 700 - r * 18
		return row.map((text, c) => {
			const height = r === 1 && c === 2 ? baseHeight * 0.83 : baseHeight
			const width = text.length * height * 0.5
			const x = c === 0 ? 72 : c === 1 ? 260 : c === 2 ? 276 : 550 - width
			return { text, x, y, width, height, rotation: 0, fontName: r === 0 ? 'bold' : 'regular', hasEOL: c === row.length - 1 }
		})
	})
	const tables = layoutTables([{ pageNumber: 1, width: 612, height: 792, items }], { fonts })
	assert.equal(tables.length, 1)
	assert.deepEqual(rows(tables[0].grid), data)
})

test('nothing outside src/pdf imports the pdf code', () => {
	const src = new URL('../src/', import.meta.url).pathname
	const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'pdf' && dir === src ? [] : walk(join(dir, e.name))) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []))
	for (const file of walk(src)) {
		const code = readFileSync(file, 'utf8')
		assert.ok(!/from\s+['"][^'"]*\/pdf(\/|\.ts|['"])|import\(\s*['"][^'"]*\/pdf[/'"]/.test(code) || file.endsWith('cli.ts'), `${file} imports src/pdf`)
	}
})

test('a label line that would have fit on the short label above opens a row (section label), a forced wrap does not', async () => {
	const [t] = await pdfTables(fixture('section-label-rows.pdf'))
	assert.deepEqual(rows(t.grid).map((r) => r[0]), [
		'Group',
		'Cases, n (%)',
		'Controls, n (%)',
		'Odds ratio',
		'Premenopausal',
		'Cases, n (%)',
		'Odds ratio adjusted for age, parity, body mass index and family history of breast cancer',
		'Older women',
		'Cases, n (%)',
		'Controls, n (%)',
	])
	assert.deepEqual(rows(t.grid)[4].slice(1), ['', '', ''])
})

test('a line of cells that each go on from a full cell above is the wrapped end of that row', async () => {
	const [t] = await pdfTables(fixture('wrapped-cells.pdf'))
	assert.deepEqual(rows(t.grid), [
		['Setting', 'Context', 'Mechanism', 'Outcome'],
		['GP', 'Systemic organisational change', 'GPs avoid additional work', 'No engagement'],
		['Wards', 'Top-down decision to take part in the study', 'Ward staff minimise their involvement in audits', 'Selection of indicators that require no change'],
		['Care homes', 'Managers decide alone', 'Staff see no benefit', 'No lasting engagement'],
	])
})

test('a phrase centered over the value column headers just above them heads those columns', async () => {
	const [t] = await pdfTables(fixture('spanner-header.pdf'))
	const spanner = t.grid.cells.find((c) => c.text === 'Year Ended December 31,')
	assert.ok(spanner)
	assert.deepEqual([spanner.row, spanner.col, spanner.colSpan], [0, 1, 3])
	assert.deepEqual(rows(t.grid)[1], ['', '2018', '2017', '2016'])
	assert.equal(t.grid.nRows, 6)
})

test('new column headings set off below rows of figures open the next table', async () => {
	const tables = await pdfTables(fixture('stacked-tables.pdf'))
	assert.equal(tables.length, 2)
	assert.deepEqual(rows(tables[0].grid)[0], ['', '2013', '2012', '2011'])
	assert.equal(tables[0].grid.nRows, 4)
	assert.deepEqual(rows(tables[1].grid)[0], ['', 'Current', 'Deferred', 'Total'])
	assert.equal(tables[1].grid.nRows, 4)
})

test('a long row label wrapped within the label column keeps the statement in one table', async () => {
	// FinTabNet (CDLA-Permissive), Agilent 2007 annual report, page 46
	const tables = await pdfTables(fixture('fintabnet-wrapped-labels.pdf'))
	const statement = tables.find((t) => t.grid.cells.some((c) => c.text.startsWith('Provision for income taxes')))
	assert.ok(statement)
	const labels = statement.grid.cells.filter((c) => c.col === 0).map((c) => c.text)
	assert.ok(labels.some((label) => label.endsWith('Lumileds')))
	assert.ok(labels.includes('Net income'))
})

test('a row label with a hanging indent opens its row on its first line, above the line with its figures', async () => {
	const tables = await pdfTables(fixture('fintabnet-wrapped-labels.pdf'))
	const statement = tables.find((t) => t.grid.cells.some((c) => c.text.startsWith('Provision for income taxes')))
	assert.ok(statement)
	const r = rows(statement.grid)
	const equity = r.find((row) => row[0].startsWith('Equity in net income'))
	assert.deepEqual(equity, ['Equity in net income of unconsolidated affiliate (including gain) — Lumileds', '—', '901', '42'])
	assert.equal(r.find((row) => row[0].startsWith('Provision for income taxes'))?.[0], 'Provision for income taxes')
})

test('a table split at the gutter of a two-column page is joined back when its rows line up', async () => {
	// PubTables-1M page: Virology Journal 2005, 2:79 (PMC1242257, CC BY), page 5, images and drawings dropped
	const tables = await pdfTables(fixture('gutter-split-table.pdf'))
	assert.equal(tables.length, 1)
	const r = rows(tables[0].grid)
	assert.deepEqual(r[0], ['Signature', 'Host', 'Country of origin', 'B2L-PCR', 'vIL-10-PCR', 'GIF-PCR'])
	assert.equal(r.length, 23)
	assert.deepEqual(r[1].slice(2), ['Norway', 'AY605963', 'AY605995', 'AY605973'])
})

test('values whose intervals wrap inside their cells stay on their row', async () => {
	const [t] = await pdfTables(fixture('bracket-wrapped-values.pdf'))
	const r = rows(t.grid)
	assert.equal(r.length, 4)
	assert.equal(r[1][0], 'remuRNA')
	assert.match(r[1][1], /^0\.736 \(0\.514–\s?0\.957\)$/)
	assert.match(r[3][4], /^0\.583 \(0\.535–\s?0\.631\)$/)
})

test('two tables set side by side on their own row baselines are split apart', async () => {
	const tables = await pdfTables(fixture('side-by-side-tables.pdf'))
	assert.equal(tables.length, 2)
	assert.deepEqual(rows(tables[0].grid)[0], ['Relationship', 'Female', 'Male'])
	assert.equal(tables[0].grid.nRows, 8)
	assert.deepEqual(rows(tables[1].grid)[0], ['Call sign', 'Frequency', 'Format'])
	assert.deepEqual(rows(tables[1].grid)[5], ['WMFS', '92.9 FM', 'Sports'])
})
