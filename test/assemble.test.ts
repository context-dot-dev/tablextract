import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseTables } from '../src/html.ts'
import { assemble, columnKeys, inferLevels, toCanonical } from '../src/assemble.ts'
import type { DataTable, LabelsLike } from '../src/assemble.ts'
import type { ColRole, RowRole } from '../src/types.ts'

const ROLE: Record<string, RowRole> = { h: 'header', d: 'data', s: 'section', t: 'total', n: 'note', x: 'spacer', c: 'continuation' }
const COL: Record<string, ColRole> = { S: 'stub', d: 'data', _: 'spacer' }

// rows: "h0 s0 d1 t0" (role letter + level, or no digit = no level), cols: "S_d"
const labels = (rows: string, cols: string, orientation: 'columns' | 'rows' = 'columns'): LabelsLike => ({
	kind: 'data',
	orientation,
	rows: rows.split(/\s+/).map((x) => (x.length > 1 ? { role: ROLE[x[0]], level: Number(x.slice(1)) } : { role: ROLE[x[0]] })),
	cols: [...cols].map((c) => ({ role: COL[c] })),
})
const grid = (html: string) => parseTables(html)[0]
const data = (t: ReturnType<typeof assemble>) => {
	assert.equal(t.kind, 'data')
	return t as DataTable
}

test('column keys are header paths joined with " > ", colspan duplicates collapsed', () => {
	const g = grid(`<table>
		<tr><th rowspan=2>State</th><th colspan=2>Biden/Harris</th></tr>
		<tr><th>Votes</th><th>%</th></tr>
		<tr><td>Alabama</td><td>849,624</td><td>36.57%</td></tr>
	</table>`)
	const t = data(assemble(g, labels('h0 h1 d0', 'Sdd')))
	assert.deepEqual(t.columns, [['State'], ['Biden/Harris', 'Votes'], ['Biden/Harris', '%']])
	assert.deepEqual(t.records, [{ path: [], cells: { State: 'Alabama', 'Biden/Harris > Votes': '849,624', 'Biden/Harris > %': '36.57%' } }])
	assert.deepEqual(t.stub, ['State'])
})

test('duplicate keys get a counter', () => {
	assert.deepEqual(columnKeys([['A'], ['A'], [], [], ['A', 'B']]), ['A', 'A (2)', '', '(2)', 'A > B'])
})

test('sections give the path, totals are flagged and stay in records', () => {
	const g = grid(`<table>
		<tr><td></td><td>2024</td></tr>
		<tr><td>Net sales:</td><td></td></tr>
		<tr><td>Products</td><td>294,866</td></tr>
		<tr><td>Services</td><td>100</td></tr>
		<tr><td>Total net sales</td><td>294,966</td></tr>
	</table>`)
	const t = data(assemble(g, labels('h0 s0 d1 d1 t0', 'Sd')))
	assert.deepEqual(t.records, [
		{ path: ['Net sales'], cells: { '': 'Products', '2024': '294,866' } },
		{ path: ['Net sales'], cells: { '': 'Services', '2024': '100' } },
		{ path: [], cells: { '': 'Total net sales', '2024': '294,966' }, total: true },
	])
})

test('nested sections and parent rows build the path from levels', () => {
	const g = grid(`<table>
		<tr><th>Item</th><th>2024</th></tr>
		<tr><td>ASSETS</td><td></td></tr>
		<tr><td>Current assets</td><td></td></tr>
		<tr><td>Cash</td><td>5</td></tr>
		<tr><td>Total current assets</td><td>5</td></tr>
		<tr><td>Violent offences</td><td>100</td></tr>
		<tr><td>Assault</td><td>60</td></tr>
		<tr><td>Robbery</td><td>40</td></tr>
		<tr><td>LIABILITIES</td><td></td></tr>
		<tr><td>Debt</td><td>7</td></tr>
	</table>`)
	const t = data(assemble(g, labels('h0 s0 s1 d2 t1 d1 d2 d2 s0 d1', 'Sd')))
	assert.deepEqual(t.records.map((r) => [r.cells.Item, r.path]), [
		['Cash', ['ASSETS', 'Current assets']],
		['Total current assets', ['ASSETS']],
		['Violent offences', ['ASSETS']],
		['Assault', ['ASSETS', 'Violent offences']],
		['Robbery', ['ASSETS', 'Violent offences']],
		['Debt', ['LIABILITIES']],
	])
})

test('symbols in spacer columns merge into the neighbouring value', () => {
	const g = grid(`<table>
		<tr><td></td><td colspan=3>2024</td><td></td><td>Share</td><td></td></tr>
		<tr><td>Products</td><td>$</td><td>294,866</td><td></td><td></td><td>15</td><td>%</td></tr>
		<tr><td>Other</td><td></td><td>(565</td><td>)</td><td></td><td>(2.5</td><td>)%</td></tr>
		<tr><td>Euro</td><td>\u20ac (</td><td>12</td><td>)</td><td></td><td>1</td><td></td></tr>
	</table>`)
	const t = data(assemble(g, labels('h0 d0 d0 d0', 'S_d__d_')))
	assert.deepEqual(t.columns, [[], ['2024'], ['Share']])
	assert.deepEqual(t.records.map((r) => r.cells), [
		{ '': 'Products', '2024': '$294,866', Share: '15%' },
		{ '': 'Other', '2024': '(565)', Share: '(2.5)%' },
		{ '': 'Euro', '2024': '\u20ac (12)', Share: '1' },
	])
})

test('currency suffixes stay inside the period that spans the amount and symbol', () => {
	const g = grid(`<table>
		<tr><th>Site</th><th colspan=2>2025</th><th colspan=2>2026</th></tr>
		<tr><td>Nord</td><td>100</td><td>€</td><td>120</td><td>£</td></tr>
		<tr><td>Sud</td><td></td><td>€</td><td>220</td><td>£</td></tr></table>`)
	const t = data(assemble(g, labels('h0 d0 d0', 'Sd_d_')))
	assert.deepEqual(t.records.map((r) => r.cells), [
		{ Site: 'Nord', '2025': '100€', '2026': '120£' },
		{ Site: 'Sud', '2026': '220£' },
	])
})

test('a trailing currency spacer attaches to a number, while a prefix keeps its right-hand value', () => {
	const g = grid(`<table><tr><th>Item</th><th>Old</th><th></th><th>New</th><th></th></tr>
		<tr><td>A</td><td>12</td><td>$</td><td>15</td><td></td></tr><tr><td>B</td><td>18</td><td></td><td>20</td><td>€</td></tr></table>`)
	const t = data(assemble(g, labels('h0 d0 d0', 'Sd_d_')))
	assert.deepEqual(t.records[0].cells, { Item: 'A', Old: '12', New: '$15' })
	assert.deepEqual(t.records[1].cells, { Item: 'B', Old: '18', New: '20€' })
})

test('spacer repair respects a separately headed currency between two named measures', () => {
	const g = grid(`<table><tr><th>Price</th><th>Currency</th><th>Change</th></tr>
		<tr><td>15</td><td>£</td><td>-10%</td></tr>
		<tr><td>20</td><td>R</td><td>5%</td></tr></table>`)
	const t = data(assemble(g, labels('h0 d0 d0', 'd_d'), { repairSpacers: true }))
	assert.deepEqual(t.records[0].cells, { Price: '15', Currency: '£', Change: '-10%' })
	assert.deepEqual(t.records[1].cells, { Price: '20', Currency: 'R', Change: '5%' })
})

test('header text that sits only over a spacer column is borrowed by the value column', () => {
	const g = grid(`<table>
		<tr><td></td><td>2017</td><td></td><td>2016</td><td></td></tr>
		<tr><td>Cash</td><td>$</td><td>1</td><td>$</td><td>2</td></tr>
	</table>`)
	const t = data(assemble(g, labels('h0 d0', 'S_d_d')))
	assert.deepEqual(t.records[0].cells, { '': 'Cash', '2017': '$1', '2016': '$2' })
})

test('a title note at the top becomes the caption; units lines and footnotes become notes', () => {
	const g = grid(`<table>
		<tr><td colspan=2>Results by state</td></tr>
		<tr><td colspan=2>(in thousands)</td></tr>
		<tr><th>State</th><th>Votes</th></tr>
		<tr><td>Ohio</td><td>12</td></tr>
		<tr><td colspan=2>(1) Includes write-ins.</td></tr>
	</table>`)
	const t = data(assemble(g, labels('n0 n0 h0 d0 n0', 'Sd')))
	assert.equal(t.caption, 'Results by state')
	assert.deepEqual(t.notes, ['(in thousands)', '(1) Includes write-ins.'])
	assert.equal(t.records.length, 1)
	const withCaption = grid(`<table><caption>Real caption</caption><tr><td colspan=2>Sub title</td></tr><tr><th>A</th><th>B</th></tr><tr><td>x</td><td>1</td></tr></table>`)
	const u = data(assemble(withCaption, labels('n0 h0 d0', 'Sd')))
	assert.equal(u.caption, 'Real caption')
	assert.deepEqual(u.notes, ['Sub title'])
})

test('a mid-table note followed by deeper rows acts as their section', () => {
	const g = grid(`<table><tr><th></th><th>2024</th></tr><tr><td>EPS</td><td>1.0</td></tr><tr><td>Weighted average shares:</td><td></td></tr><tr><td>Basic</td><td>39</td></tr></table>`)
	const t = data(assemble(g, labels('h0 d0 n0 d1', 'Sd')))
	assert.deepEqual(t.records.map((r) => r.path), [[], ['Weighted average shares']])
	assert.deepEqual(t.notes, [])
})

test('continuation rows are merged into the row above', () => {
	const g = grid(`<table>
		<tr><th>Name</th><th>Description</th><th>Amount</th></tr>
		<tr><td>Loan</td><td>Senior secured</td><td>10</td></tr>
		<tr><td></td><td>notes due 2030</td><td></td></tr>
		<tr><td></td><td></td><td></td></tr>
		<tr><td></td><td>(fixed rate)</td><td></td></tr>
		<tr><td>Bond</td><td>Other</td><td>5</td></tr>
	</table>`)
	const t = data(assemble(g, labels('h0 d0 c0 x0 c0 d0', 'Sdd')))
	assert.deepEqual(t.records.map((r) => r.cells), [
		{ Name: 'Loan', Description: 'Senior secured notes due 2030 (fixed rate)', Amount: '10' },
		{ Name: 'Bond', Description: 'Other', Amount: '5' },
	])
})

test('continuation into an empty slot of the row above', () => {
	const g = grid(`<table><tr><th>A</th><th>B</th></tr><tr><td>Long name</td><td></td></tr><tr><td>continued</td><td>7</td></tr></table>`)
	const t = data(assemble(g, labels('h0 d0 c0', 'Sd')))
	assert.deepEqual(t.records[0].cells, { A: 'Long name continued', B: '7' })
})

test('rowspans fill down in the body, colspans stay in their first column', () => {
	const g = grid(`<table>
		<tr><th>Region</th><th>Country</th><th>2023</th><th>2024</th></tr>
		<tr><td rowspan=2>Europe</td><td>France</td><td>1</td><td>2</td></tr>
		<tr><td>Spain</td><td colspan=2>n/a</td></tr>
	</table>`)
	const t = data(assemble(g, labels('h0 d0 d0', 'SSdd')))
	assert.deepEqual(t.records.map((r) => r.cells), [
		{ Region: 'Europe', Country: 'France', '2023': '1', '2024': '2' },
		{ Region: 'Europe', Country: 'Spain', '2023': 'n/a' },
	])
	assert.deepEqual(t.stub, ['Region', 'Country'])
})

test('rows orientation: one record per column, attribute names from the stub', () => {
	const g = grid(`<table>
		<tr><th>Spec</th><th>Model A</th><th>Model B</th></tr>
		<tr><td colspan=3>Size</td></tr>
		<tr><td>Weight</td><td>171 g</td><td>170 g</td></tr>
		<tr><td>Height</td><td colspan=2>14 cm</td></tr>
		<tr><td>Colour</td><td>red</td><td>blue</td></tr>
	</table>`)
	const t = data(assemble(g, labels('h0 s0 d1 d1 d0', 'Sdd', 'rows')))
	assert.equal(t.orientation, 'rows')
	assert.deepEqual(t.columns, [['Size', 'Weight'], ['Size', 'Height'], ['Colour']])
	assert.deepEqual(t.records, [
		{ path: ['Model A'], cells: { 'Size > Weight': '171 g', 'Size > Height': '14 cm', Colour: 'red' } },
		{ path: ['Model B'], cells: { 'Size > Weight': '170 g', 'Size > Height': '14 cm', Colour: 'blue' } },
	])
	const kv = grid(`<table><tr><td>Born</td><td>1950</td></tr><tr><td>Died</td><td>2000</td></tr></table>`)
	assert.deepEqual(data(assemble(kv, labels('d0 d0', 'Sd', 'rows'))).records, [{ path: [], cells: { Born: '1950', Died: '2000' } }])
})

test('folded tables are unfolded into separate records', () => {
	const g = grid(`<table>
		<tr><th>Name</th><th>Votes</th><th></th><th>Name</th><th>Votes</th></tr>
		<tr><td>Ann</td><td>10</td><td></td><td>Cy</td><td>30</td></tr>
		<tr><td>Bob</td><td>20</td><td></td><td>Di</td><td>40</td></tr>
	</table>`)
	const t = data(assemble(g, labels('h0 d0 d0', 'Sd_dd')))
	assert.deepEqual(t.columns, [['Name'], ['Votes']])
	assert.deepEqual(t.records.map((r) => r.cells), [
		{ Name: 'Ann', Votes: '10' }, { Name: 'Bob', Votes: '20' }, { Name: 'Cy', Votes: '30' }, { Name: 'Di', Votes: '40' },
	])
	assert.deepEqual(t.stub, ['Name'])
	// same leaf headers under different parents, or numbers only: not folded
	const notFolded = grid(`<table><tr><th>Item</th><th>2017</th><th>2016</th><th>2017</th><th>2016</th></tr><tr><td>Cash</td><td>1</td><td>2</td><td>3</td><td>4</td></tr></table>`)
	assert.equal(data(assemble(notFolded, labels('h0 d0', 'Sdddd'))).records.length, 1)
})

test('RTL grids (visual column order) are mirrored back', () => {
	const g = grid(`<table><tr><th>Votes</th><th>Name</th></tr><tr><td>10</td><td>Ann</td></tr></table>`)
	g.attrs.dir = 'rtl'
	const t = data(assemble(g, labels('h0 d0', 'dS')))
	assert.deepEqual(t.columns, [['Name'], ['Votes']])
	assert.deepEqual(t.records[0].cells, { Name: 'Ann', Votes: '10' })
	assert.deepEqual(Object.keys(t.records[0].cells), ['Name', 'Votes'])
})

test('layout tables return only the kind', () => {
	const g = grid(`<table><tr><td>Home</td><td>About</td></tr></table>`)
	assert.deepEqual(assemble(g, { kind: 'layout', orientation: 'columns', rows: [], cols: [] }), { kind: 'layout' })
})

test('inferLevels: sections nest by styling and indentation, indented rows hang under their parent', () => {
	const g = grid(`<table>
		<tr><th>Item</th><th>2024</th></tr>
		<tr><td><b>ASSETS</b></td><td></td></tr>
		<tr><td><b>Current assets</b></td><td></td></tr>
		<tr><td>Cash</td><td>5</td></tr>
		<tr><td>Total current assets</td><td>5</td></tr>
		<tr><td><b>Property</b></td><td></td></tr>
		<tr><td>Land</td><td>3</td></tr>
		<tr><td style="padding-left:2em">Parcel A</td><td>1</td></tr>
		<tr><td style="padding-left:2em">Parcel B</td><td>2</td></tr>
		<tr><td>Buildings</td><td>4</td></tr>
		<tr><td><b>LIABILITIES</b></td><td></td></tr>
		<tr><td>Debt</td><td>7</td></tr>
	</table>`)
	const roles: RowRole[] = ['header', 'section', 'section', 'data', 'total', 'section', 'data', 'data', 'data', 'data', 'section', 'data']
	assert.deepEqual(inferLevels(g, roles), [0, 0, 1, 2, 2, 1, 2, 3, 3, 2, 0, 1])
	const t = data(assemble(g, labels('h s s d t s d d d d s d', 'Sd')))
	assert.deepEqual(t.records.map((r) => [r.cells.Item, r.path.join('/')]), [
		['Cash', 'ASSETS/Current assets'],
		['Total current assets', 'ASSETS/Current assets'],
		['Land', 'ASSETS/Property'],
		['Parcel A', 'ASSETS/Property/Land'],
		['Parcel B', 'ASSETS/Property/Land'],
		['Buildings', 'ASSETS/Property'],
		['Debt', 'LIABILITIES'],
	])
})

test('inferLevels: header rows count their depth, outdent closes a section', () => {
	const g = grid(`<table>
		<tr><th colspan=2>Year</th></tr><tr><th>A</th><th>B</th></tr>
		<tr><td style="padding-left:1em">Group</td><td></td></tr>
		<tr><td style="padding-left:1em">x</td><td>1</td></tr>
		<tr><td>y</td><td>2</td></tr>
	</table>`)
	assert.deepEqual(inferLevels(g, ['header', 'header', 'section', 'data', 'data']), [0, 1, 0, 1, 0])
})

test('toCanonical: sections become _section entries, stub entries are flagged, unscored rows are kept apart', () => {
	const g = grid(`<table>
		<tr><th></th><th colspan=2>Biden/Harris</th></tr>
		<tr><th></th><th>Votes</th><th>%</th></tr>
		<tr><td>South</td><td></td><td></td></tr>
		<tr><td>Alabama</td><td>849,624</td><td></td></tr>
		<tr><td>Georgia</td><td>1</td><td>2</td></tr>
	</table>`)
	const l = labels('h0 h1 s0 d1 d1', 'Sdd')
	l.rows[4].role = null
	const c = toCanonical(assemble(g, l), 'x-1', 'ours')
	assert.deepEqual(c, {
		id: 'x-1',
		tool: 'ours',
		error: null,
		records: [[
			{ path: ['_section'], value: 'South' },
			{ path: [], value: 'Alabama', stub: true },
			{ path: ['Biden/Harris', 'Votes'], value: '849,624' },
		]],
		ignore: [[
			{ path: ['_section'], value: 'South' },
			{ path: [], value: 'Georgia', stub: true },
			{ path: ['Biden/Harris', 'Votes'], value: '1' },
			{ path: ['Biden/Harris', '%'], value: '2' },
		]],
	})
	assert.deepEqual(toCanonical({ kind: 'layout' }, 'x-2', 'ours').records, [])
})

test('repairSpacers: a predicted spacer column holding text in data rows is kept (as the stub when it is the first one)', () => {
	const g = grid(`<table><tr><td></td><td></td><td>2024</td></tr><tr><td>Research</td><td>$</td><td>8,325</td></tr><tr><td>Sales</td><td></td><td>7,019</td></tr></table>`)
	const l = labels('h0 d0 d0', '__d')
	assert.deepEqual(data(assemble(g, l)).records.map((r) => r.cells), [{ '2024': '$8,325' }, { '2024': '7,019' }])
	const t = data(assemble(g, l, { repairSpacers: true }))
	assert.deepEqual(t.records.map((r) => r.cells), [{ '': 'Research', '2024': '$8,325' }, { '': 'Sales', '2024': '7,019' }])
	assert.deepEqual(t.stub, [''])
})

test('inferLevels: a short note row above data rows acts as their section', () => {
	const g = grid(`<table><tr><th></th><th>2008</th></tr><tr><td><i>Penn Virginia GP Holdings, L.P.</i></td><td></td></tr><tr><td>Audit fees</td><td>1</td></tr><tr><td><i>Partners, L.P.</i></td><td></td></tr><tr><td>Audit fees</td><td>2</td></tr><tr><td>Total fees</td><td>3</td></tr><tr><td colspan=2>(1) Includes the audit of internal control over financial reporting.</td></tr></table>`)
	const t = data(assemble(g, labels('h n d n d t n', 'Sd')))
	assert.deepEqual(t.records.map((r) => r.path), [['Penn Virginia GP Holdings, L.P.'], ['Partners, L.P.'], ['Partners, L.P.']])
	assert.deepEqual(t.notes, ['(1) Includes the audit of internal control over financial reporting.'])
})

test('values spanning a spacer and a value column land in the value column; symbol-only columns act as spacers', () => {
	const g = grid(`<table>
		<tr><td></td><td colspan=3>Residential</td><td colspan=3>Commercial</td></tr>
		<tr><td>Balance</td><td>$</td><td>1,399</td><td></td><td>$</td><td>391</td><td></td></tr>
		<tr><td>Provision</td><td colspan=2>17</td><td></td><td colspan=2>(73</td><td>)</td></tr>
	</table>`)
	// the second "$" column is labelled data (as a model or a labeller may do): still merged
	const t = data(assemble(g, labels('h0 d0 d0', 'S_d_dd_')))
	assert.deepEqual(t.columns, [[], ['Residential'], ['Commercial']])
	assert.deepEqual(t.records.map((r) => r.cells), [
		{ '': 'Balance', Residential: '$1,399', Commercial: '$391' },
		{ '': 'Provision', Residential: '17', Commercial: '(73)' },
	])
	// a symbol column with its own header is kept
	const cur = grid(`<table><tr><th>Item</th><th>Currency</th><th>Amount</th></tr><tr><td>A</td><td>$</td><td>5</td></tr><tr><td>B</td><td>\u20ac</td><td>6</td></tr></table>`)
	assert.deepEqual(data(assemble(cur, labels('h0 d0 d0', 'Sdd'))).records[0].cells, { Item: 'A', Currency: '$', Amount: '5' })
})

test('rows with a null gold role are never scored: not as values, not as parents, not through rowspans', () => {
	const g = grid(`<table>
		<tr><th>Item</th><th>2024</th></tr>
		<tr><td rowspan=2>Violent</td><td>100</td></tr>
		<tr><td>60</td></tr>
		<tr><td>Robbery</td><td>40</td></tr>
	</table>`)
	const l: LabelsLike = { kind: 'data', orientation: 'columns', rows: [{ role: 'header', level: 0 }, { role: null, level: 0 }, { role: 'data', level: 1 }, { role: 'data', level: 1 }], cols: [{ role: 'stub' }, { role: 'data' }] }
	const c = toCanonical(assemble(g, l), 'x', 'gold')
	assert.deepEqual(c.ignore, [[{ path: ['2024'], value: '100' }, { path: ['Item'], value: 'Violent', stub: true }]])
	assert.deepEqual(c.records, [[{ path: ['2024'], value: '60' }], [{ path: ['2024'], value: '40' }, { path: ['Item'], value: 'Robbery', stub: true }]])
	// rows orientation: attributes from null rows go to an unscored record
	const kv = grid(`<table><tr><td>Born</td><td>1950</td></tr><tr><td>Died</td><td>2000</td></tr></table>`)
	const r = toCanonical(assemble(kv, { kind: 'data', orientation: 'rows', rows: [{ role: 'data', level: 0 }, { role: null, level: 0 }], cols: [{ role: 'stub' }, { role: 'data' }] }), 'kv', 'gold')
	assert.deepEqual(r.records, [[{ path: ['Born'], value: '1950' }]])
	assert.deepEqual(r.ignore, [[{ path: ['Died'], value: '2000' }]])
})

test('rtl grids from the html parser assemble in logical order', () => {
	const g = parseTables(`<table dir="rtl"><tr><th>Country</th><th>Capital</th></tr><tr><td>Egypt</td><td>Cairo</td></tr></table>`)[0]
	assert.equal(g.attrs.dir, 'rtl')
	const t = assemble(g, { kind: 'data', orientation: 'columns', rows: [{ role: 'header', level: 0 }, { role: 'data', level: 0 }], cols: [{ role: 'data' }, { role: 'stub' }] })
	assert.deepEqual(t.kind === 'data' && t.columns, [['Country'], ['Capital']])
	assert.deepEqual(t.kind === 'data' && t.records, [{ path: [], cells: { Country: 'Egypt', Capital: 'Cairo' } }])
})

test('a grouped amount does not take the currency prefix of a separately dated column', () => {
	const g = grid(`<table><tr><th colspan=2>Fair value</th><th></th></tr>
		<tr><th>2024</th><th>2023</th><th></th></tr>
		<tr><td>$ 83</td><td>$</td><td>61</td></tr></table>`)
	const t = data(assemble(g, labels('h0 h0 d0', 'd_d'), { repairSpacers: true }))
	assert.deepEqual(t.records[0].cells, { 'Fair value > 2024': '$ 83', '2023': '$61' })
})

test('a period or a footnote above a currency prefix does not make it a currency column', () => {
	for (const marker of ['2024', 'FY 2024', 'Q1 2024', '2024 Q4', 'Dec 31, 2024', '⁴']) {
		const g = grid(`<table><tr><th>Item</th><th>${marker}</th><th>Amount</th></tr>
			<tr><td>A</td><td>$</td><td>527</td></tr></table>`)
		const t = data(assemble(g, labels('h0 d0', 'S_d'), { repairSpacers: true }))
		assert.deepEqual(t.records[0].cells, { Item: 'A', Amount: '$527' })
	}
})
