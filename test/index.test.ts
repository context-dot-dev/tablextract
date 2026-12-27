import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { analyze, extract, extractTable, parseTables, setModel } from '../src/index.ts'
import type { DataTable } from '../src/index.ts'

// Needs the packed model (models/ is not in git): skipped when models/cursed.bin is missing.
const bin = new URL('../models/cursed.bin', import.meta.url)
const skip = !existsSync(bin) && 'models/cursed.bin not built'

const page = `<h1>Report</h1>
<table><tr><th>State</th><th>Votes</th><th>Share</th></tr>
<tr><td>Alabama</td><td>849,624</td><td>36.6%</td></tr><tr><td>Alaska</td><td>153,778</td><td>42.8%</td></tr>
<tr><td>Arizona</td><td>1,672,143</td><td>49.4%</td></tr><tr><td>Total</td><td>2,675,545</td><td></td></tr>
<tr><td colspan=3><table><tr><td>inner a</td><td>1</td></tr><tr><td>inner b</td><td>2</td></tr></table></td></tr></table>
<table><tr><td><a href="/">Home</a></td><td><a href="/about">About</a></td></tr></table>`

test('extract returns every table on the page, nested ones included', { skip }, () => {
	const tables = extract(page)
	assert.equal(tables.length, 3)
	const t = tables[0] as DataTable
	assert.equal(t.kind, 'data')
	assert.deepEqual(t.columns, [['State'], ['Votes'], ['Share']])
	assert.deepEqual(t.records[0].cells, { State: 'Alabama', Votes: '849,624', Share: '36.6%' })
	assert.ok(t.records.some((r) => r.total && r.cells.State === 'Total'))
})

test('an explicit model, setModel and extractTable agree', { skip }, () => {
	const bytes = new Uint8Array(readFileSync(bin))
	const a = extract(page, { model: bytes })
	setModel(bytes)
	assert.deepEqual(extract(page), a)
	const grid = parseTables(page)[0]
	assert.deepEqual(extractTable(grid), a[0])
	const { prediction } = analyze(grid)
	assert.equal(prediction.rows.length, grid.nRows)
	assert.equal(prediction.cols.length, grid.nCols)
})

test('the cli prints json for an html file', { skip }, async () => {
	const { execFileSync } = await import('node:child_process')
	const { writeFileSync, mkdtempSync } = await import('node:fs')
	const { tmpdir } = await import('node:os')
	const f = `${mkdtempSync(`${tmpdir()}/ct-`)}/page.html`
	writeFileSync(f, page)
	const out = JSON.parse(execFileSync(process.execPath, [new URL('../src/cli.ts', import.meta.url).pathname, 'json', f], { encoding: 'utf8' }))
	assert.equal(out.length, 3)
	assert.equal(out[0].records[0].cells.State, 'Alabama')
})

test('a dir="rtl" table extracts exactly like the same table without it', { skip }, () => {
	const ltr = extract(page)
	const rtl = extract(page.replace(/<table>/g, '<table dir="rtl">'))
	assert.deepEqual(rtl, ltr)
	const g = parseTables(page.replace('<table>', '<table dir="rtl">'))[0]
	const plain = analyze(parseTables(page)[0]).prediction
	assert.deepEqual(analyze(g).prediction.cols.map((c) => c.role), plain.cols.map((c) => c.role).toReversed())
})

test('extract preserves every amount when a literal header matches a duplicate suffix', { skip }, () => {
	const html = `<table><tr><th>Year</th><th>Budget</th><th>Budget</th><th>Budget (2)</th></tr>
		<tr><td>2024</td><td>100</td><td>200</td><td>300</td></tr>
		<tr><td>2025</td><td>110</td><td>210</td><td>310</td></tr>
		<tr><td>2026</td><td>120</td><td>220</td><td>320</td></tr></table>`
	const [table] = extract(html)
	assert.ok(table.kind === 'data')
	assert.deepEqual(table.records[0].cells, { Year: '2024', Budget: '100', 'Budget (3)': '200', 'Budget (2)': '300' })
})
