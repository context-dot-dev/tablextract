import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseTables, expand } from '../src/html.ts'

const texts = (html: string) => expand(parseTables(html)[0]).map((row) => row.map((c) => c?.text ?? null))

test('rowspan and colspan fill the grid', () => {
	const m = texts(`<table>
		<tr><th rowspan=2>Name</th><th colspan="2">Contact</th></tr>
		<tr><th>Phone</th><th>Email</th></tr>
		<tr><td rowspan="2">John</td><td>1</td><td>a@x</td></tr>
		<tr><td>2</td><td>b@x</td></tr>
	</table>`)
	assert.deepEqual(m, [
		['Name', 'Contact', 'Contact'],
		['Name', 'Phone', 'Email'],
		['John', '1', 'a@x'],
		['John', '2', 'b@x'],
	])
})

test('garbage spans, unclosed tags and implicit rows survive', () => {
	const g = parseTables(`<table><td colspan="abc">a<td>b<tr><td>c<td colspan=1000>d</table>`)[0]
	assert.equal(g.nRows, 2)
	assert.equal(g.nCols, 2)
	assert.deepEqual(expand(g).map((r) => r.map((c) => c?.text ?? null)), [['a', 'b'], ['c', 'd']])
})

test('rowspan=0 spans to the end of its row group, like browsers', () => {
	const m = texts(`<table><tbody><tr><td>a</td><td rowspan=0>b</td></tr><tr><td>c</td></tr></tbody><tfoot><tr><td>f</td><td>g</td></tr></tfoot></table>`)
	assert.deepEqual(m, [['a', 'b'], ['c', 'b'], ['f', 'g']])
})

test('thead first, tfoot last, regardless of source order', () => {
	const m = texts(`<table><tfoot><tr><td>foot</td></tr></tfoot><tbody><tr><td>body</td></tr></tbody><thead><tr><th>head</th></tr></thead></table>`)
	assert.deepEqual(m, [['head'], ['body'], ['foot']])
})

test('footnote refs and hidden sort keys are pulled out of the text', () => {
	const g = parseTables(`<table><tr><td><span style="display:none">0042</span>Paris<sup class="reference"><a href="#n1">[1]</a></sup></td>
		<td>12.5<sup>a</sup></td><td>m<sup>2</sup> area</td></tr></table>`)[0]
	assert.deepEqual(g.cells.map((c) => [c.text, c.refs]), [['Paris', ['1']], ['12.5', ['a']], ['m2 area', []]])
	assert.equal(g.cells[0].style.link, false)
})

test('SEC-style styling: bold, indent, nbsp padding, entities', () => {
	const g = parseTables(`<table>
		<tr><td style="font-weight:bold">Revenue</td><td>$</td><td align="right">1,234</td></tr>
		<tr><td style="padding-left:24px">Cost of sales</td><td>&#160;</td><td style="text-align:right">(567</td><td>)</td></tr>
		<tr><td>&nbsp;&nbsp;&nbsp;&nbsp;Net&nbsp;income&amp;loss</td></tr>
	</table>`)[0]
	const byText = Object.fromEntries(g.cells.map((c) => [c.text, c.style]))
	assert.equal(byText['Revenue'].bold, true)
	assert.equal(byText['1,234'].align, 'r')
	assert.equal(byText['Cost of sales'].indent, 1.5)
	assert.equal(byText['Net income&loss'].indent, 1)
	assert.equal(g.nCols, 4)
})

test('nested layout tables are separate grids and flag the outer cell', () => {
	const grids = parseTables(`<table class="layout"><tr><td>menu</td><td><table><tr><td>x</td><td>y</td></tr></table></td></tr></table>`)
	assert.equal(grids.length, 2)
	assert.equal(grids[0].depth, 0)
	assert.equal(grids[0].cells[1].nested, true)
	assert.equal(grids[1].depth, 1)
	assert.deepEqual(grids[1].cells.map((c) => c.text), ['x', 'y'])
})

test('caption, attributes, scripts and comments', () => {
	const g = parseTables(`<table class="wikitable sortable" border=1><caption>Results <b>2024</b></caption>
		<!-- <tr><td>ghost</td></tr> --><script>var t = "<td>no</td>"</script>
		<tr><td>a > b</td><td title='x>y'>ok</td></tr></table>`)[0]
	assert.equal(g.caption, 'Results 2024')
	assert.deepEqual(g.attrs, { class: 'wikitable sortable', border: '1' })
	assert.deepEqual(g.cells.map((c) => c.text), ['a > b', 'ok'])
})

test('ARIA grids: role=table|grid|treegrid rows and cells, aria spans and indices', () => {
	const g = parseTables(`<div role="grid" dir="ltr">
		<div role="row" aria-rowindex="1"><div role="columnheader">Name</div><div role="columnheader" aria-colspan="2">Score</div></div>
		<div role="row" aria-rowindex="3"><span role="gridcell">Bob</span><span role="gridcell" aria-colindex="3">7</span></div>
		<div role="row" aria-rowindex="2"><div role="rowheader" aria-rowspan="1">Ann</div><div role="cell">1</div><div role="cell"><b>2</b></div></div>
	</div><p>after</p>`)
	assert.equal(g.length, 1)
	assert.deepEqual(expand(g[0]).map((r) => r.map((c) => c?.text ?? null)), [['Name', 'Score', 'Score'], ['Ann', '1', '2'], ['Bob', null, '7']])
	assert.equal(g[0].cells[0].style.th, true)
	assert.equal(g[0].cells.find((c) => c.text === '2')!.style.bold, true)
	// treegrid inside a table cell is a nested table; plain divs with role=row outside a grid are ignored
	const n = parseTables(`<table><tr><td>x<div role="treegrid"><div role="row"><div role="gridcell">a</div></div></div></td></tr></table><div role="row"><div role="cell">z</div></div>`)
	assert.deepEqual(n.map((x) => [x.depth, x.nRows, x.nCols]), [[0, 1, 1], [1, 1, 1]])
})

test('split header/body tables (DataTables scrollHead/scrollBody) are joined into one grid', () => {
	const g = parseTables(`<div class="dataTables_scroll">
		<div class="dataTables_scrollHead"><table><thead><tr><th>Country</th><th>GDP</th></tr></thead></table></div>
		<div class="dataTables_scrollBody"><table>
			<thead><tr style="height:0"><th><div class="dataTables_sizing">Country</div></th><th><div class="dataTables_sizing">GDP</div></th></tr></thead>
			<tbody><tr><td>France</td><td>3.0</td></tr><tr><td>Chile</td><td>0.3</td></tr></tbody>
		</table></div></div>`)
	assert.equal(g.length, 1)
	assert.deepEqual(expand(g[0]).map((r) => r.map((c) => c?.text ?? null)), [['Country', 'GDP'], ['France', '3.0'], ['Chile', '0.3']])
	assert.equal(g[0].cells[0].style.th, true)
	// not joined: text between the tables, different column counts, or a header table that is followed by another header
	assert.equal(parseTables(`<table><tr><th>a</th><th>b</th></tr></table><p>Note</p><table><tr><td>1</td><td>2</td></tr></table>`).length, 2)
	assert.equal(parseTables(`<table><tr><th>a</th><th>b</th></tr></table><table><tr><td>1</td><td>2</td><td>3</td></tr></table>`).length, 2)
	assert.equal(parseTables(`<table><tr><th>a</th><th>b</th></tr></table><table><tr><th>c</th><th>d</th></tr></table>`).length, 2)
})

test('hidden rows and inline content show no text but keep their grid slots', () => {
	const m = texts(`<table>
		<tr><th>Name<span aria-hidden="true">▾</span></th><th>Year</th></tr>
		<tr style="display:none"><td>99999</td><td>AAA</td></tr>
		<tr><td><span class="full">Ann Lee</span><span aria-hidden="true">A. Lee</span></td><td hidden>x</td></tr>
		<tr><td style="visibility:hidden">secret</td><td><span style="display: none">0001</span>2001</td></tr>
		<tr><td><span aria-hidden="true">★</span></td><td><img alt="hid" style="display:none"><span hidden>h</span>ok</td></tr>
	</table>`)
	// hidden rows are emptied; a hidden td/th keeps its text (usually a column a script toggles)
	assert.deepEqual(m, [['Name', 'Year'], ['', ''], ['Ann Lee', 'x'], ['secret', '2001'], ['★', 'ok']])
})

test('right-to-left tables come in visual column order with attrs.dir = rtl', () => {
	const ar = parseTables(`<table><tr><th>البلد</th><th>العاصمة</th></tr><tr><td>مصر</td><td>القاهرة</td></tr></table>`)[0]
	assert.equal(ar.attrs.dir, 'rtl')
	assert.deepEqual(expand(ar).map((r) => r.map((c) => c?.text ?? null)), [['العاصمة', 'البلد'], ['القاهرة', 'مصر']])
	const wrapped = parseTables(`<div dir="rtl"><table><tr><td colspan=2>a</td><td>b</td></tr><tr><td>1</td><td>2</td><td>3</td></tr></table></div>`)[0]
	assert.equal(wrapped.attrs.dir, 'rtl')
	assert.deepEqual(expand(wrapped).map((r) => r.map((c) => c?.text ?? null)), [['b', 'a', 'a'], ['3', '2', '1']])
	// dir=ltr wins over Arabic text, and an inner dir=ltr wins over an rtl wrapper
	assert.equal(parseTables(`<table dir="ltr"><tr><td>مصر</td></tr></table>`)[0].attrs.dir, undefined)
	assert.equal(parseTables(`<div dir="rtl"><div dir="ltr"><table><tr><td>a</td></tr></table></div></div>`)[0].attrs.dir, undefined)
	assert.equal(parseTables(`<div dir="rtl"><p>x</p></div><table><tr><td>a</td></tr></table>`)[0].attrs.dir, undefined)
})

test('split table gaps ignore comments in one pass and preserve visible text', () => {
	assert.equal(parseTables(`<table><tr><th>A</th><th>B</th></tr></table><!-- ${'<'.repeat(100)} --><table><tr><td>1</td><td>2</td></tr></table>`).length, 1)
	assert.equal(parseTables(`<table><tr><th>A</th><th>B</th></tr></table>visible<table><tr><td>1</td><td>2</td></tr></table>`).length, 2)
})

test('expand ignores invalid cell coordinates and spans', () => {
	const g = parseTables('<table><tr><td>ok</td></tr></table>')[0]
	g.cells.push({ ...g.cells[0], row: Number.NaN, col: 0 })
	assert.deepEqual(expand(g).map((r) => r.map((c) => c?.text ?? null)), [['ok']])
})

test('quoted comment opener in a gap does not hide following visible text', () => {
	const tables = parseTables(`<table><tr><th>A</th><th>B</th></tr></table><span title="<!--">Separate results</span><table><tr><td>1</td><td>2</td></tr></table>`)
	assert.equal(tables.length, 2)
})

test('expand rejects string, negative, and invalid spans without overwriting valid cells', () => {
	const g = parseTables('<table><tr><td>valid</td></tr></table>')[0]
	for (const [row, col, rowSpan, colSpan, text] of [['0', 0, 1, 1, 'string'], [-1, 0, 1, 1, 'negative'], [0, 0, 0, 1, 'zero-span'], [0, 0, 1, 'x', 'string-span']] as any[]) g.cells.push({ ...g.cells[0], row, col, rowSpan, colSpan, text })
	assert.deepEqual(expand(g).map((r) => r.map((c) => c?.text ?? null)), [['valid']])
})

test('literal less-than text between split tables prevents joining', () => {
	assert.equal(parseTables(`<table><tr><th>A</th><th>B</th></tr></table> < 5 participants <table><tr><td>1</td><td>2</td></tr></table>`).length, 2)
})

test('row spans stop at the next tbody even when both groups have the same tag', () => {
	for (const span of [0, 2, 5]) {
		for (const close of ['', '</tbody>']) {
			const m = texts(`<table><tbody><tr><td rowspan="${span}">North</td><td>100</td></tr>
				<tr><td>200</td></tr>${close}<tbody><tr><td>South</td><td>300</td></tr></tbody></table>`)
			assert.deepEqual(m, [['North', '100'], ['North', '200'], ['South', '300']])
		}
	}
})
