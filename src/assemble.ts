import type { Cell, ColRole, Grid, Orientation, RowRole, TableKind } from './types.ts'
import { expand } from './html.ts'
import { cellType } from './features.ts'

// Grid + row/column labels (gold or predicted) -> the JSON of docs/output-spec.md.

export type LabelsLike = {
	kind: TableKind
	orientation: Orientation | null
	rows: { role: RowRole | null; level?: number }[]
	cols: { role: ColRole | null }[]
}

export type DataRecord = {
	path: string[] // section rows and parent rows above the record, outermost first (rows orientation: the column's header path)
	cells: Record<string, string> // column key -> cell text
	total?: true
	unscored?: true // built from a row whose gold role is null (labellers disagreed); never set for predictions
}

export type DataTable = {
	kind: 'data'
	orientation: Orientation
	caption: string | null
	columns: string[][] // header path of every key in record order; keys are columnKeys(columns)
	stub: string[] // keys of the columns that name the row (row labels)
	records: DataRecord[]
	notes: string[]
}

export type Table = DataTable | { kind: 'layout' }

export type AssembleOptions = {
	// infer nesting levels from sections, indentation and styling instead of using labels.rows[].level
	inferLevels?: boolean
	// predictions: a "spacer" column with real text in a data row (not a symbol or footnote marker) is kept as a column
	// (a stub when the table has no stub and it is the first text column)
	repairSpacers?: boolean
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
const CURRENCY = /^[A-Z]{0,3}[$\u20ac\u00a3\u00a5\u20b9]$/
const SYM_PREFIX = /^\(?\s?(?:[A-Z]{0,3}[$\u20ac\u00a3\u00a5\u20b9])?\s?\(?$/
const SYM_SUFFIX = /^[)%\u2030\s]+$/
const FOOTNOTE_MARK = /^(?:\(?[a-z0-9]{1,2}\)|\[[a-z0-9]{1,3}\]|[*\u2020\u2021\u00a7#]+|[a-z])$/i
const UNITS_NOTE = /^\(.*\)$|\bin (?:thousands|millions|billions)\b|\b(?:thousands|millions|billions) of\b|\bunaudited\b|\bamounts? (?:are )?in\b|^(?:sources?|notes?|nb)\b|^[*\u2020\u2021\u00a7]|^\(?[a-z0-9]{1,2}\)\s|^\[\d+\]/i

// Unique record keys for a list of header paths: "A > B", duplicates get " (2)", " (3)", ...
export function columnKeys(columns: string[][]): string[] {
	const seen = new Map<string, number>()
	return columns.map((p) => {
		const base = p.join(' > ')
		const n = (seen.get(base) ?? 0) + 1
		seen.set(base, n)
		return n === 1 ? base : base ? `${base} (${n})` : `(${n})`
	})
}

const collapse = (parts: string[]): string[] => {
	const out: string[] = []
	for (const p of parts) {
		const t = norm(p)
		if (t && out[out.length - 1] !== t) out.push(t)
	}
	return out
}

export function mirrorGrid(grid: Grid): Grid {
	const n = grid.nCols
	const cells = grid.cells.map((c) => ({ ...c, col: n - c.col - c.colSpan }))
	cells.sort((a, b) => a.row - b.row || a.col - b.col)
	return { ...grid, cells }
}

const isCaps = (s: string) => /\p{Lu}.*\p{Lu}/u.test(s) && s === s.toUpperCase()

// Nesting levels for rows without labelled levels (predictions). Header rows: depth inside their header block.
// Body rows: a section opens a group (closed by a later section at the same or an outer indent with equal or stronger
// styling, or by an outdent); a data row is the parent of the following rows that are indented deeper; a total closes
// the innermost section when it names it ("Total current assets" closes "Current assets").
export function inferLevels(grid: Grid, roles: (RowRole | null)[]): number[] {
	const m = expand(grid)
	const levels = new Array<number>(grid.nRows).fill(0)
	type Open = { kind: 'section' | 'parent'; indent: number; strength: number; text: string }
	const stack: Open[] = []
	let headerDepth = 0
	let seenHeader = false
	let prev: number | null = null
	const nextIs = (r: number, want: RowRole) => {
		for (let i = r + 1; i < grid.nRows; i++) if (roles[i] !== 'spacer') return (roles[i] ?? 'data') === want
		return false
	}
	for (let r = 0; r < grid.nRows; r++) {
		const role = roles[r] ?? 'data'
		if (role === 'header') {
			seenHeader = true
			levels[r] = headerDepth++
			continue
		}
		if (role === 'spacer') continue
		headerDepth = 0
		if (role === 'continuation') {
			levels[r] = prev === null ? 0 : levels[prev]
			continue
		}
		const first = m[r].find((c) => c && c.row === r && c.text.trim())
		const indent = first?.style.indent ?? 0
		const text = first ? norm(first.text) : ''
		const own = m[r].filter((c, k): c is Cell => !!c && c.row === r && c.col === k && !!c.text.trim())
		const strength = (isCaps(text) ? 2 : 0) + (own.length && own.every((c) => c.style.bold) ? 1 : 0) + (own.length && own.every((c) => c.style.th) ? 0.5 : 0) + (first && first.colSpan >= Math.max(2, grid.nCols - 1) ? 0.25 : 0)
		const eps = 0.01
		const section = role === 'section' || (role === 'note' && (prev !== null || seenHeader) && text.length <= 60 && text.split(' ').length < 8 && !UNITS_NOTE.test(text) && nextIs(r, 'data'))
		while (stack.length) {
			const top = stack[stack.length - 1]
			if (top.kind === 'parent' ? role === 'total' || top.indent >= indent - eps : top.indent > indent + eps) stack.pop()
			else if (section && top.kind === 'section' && Math.abs(top.indent - indent) <= eps && top.strength <= strength) stack.pop()
			else break
		}
		levels[r] = stack.length
		if (section) stack.push({ kind: 'section', indent, strength, text })
		else if (role === 'data' && text) stack.push({ kind: 'parent', indent, strength, text })
		else if (role === 'total') {
			const top = stack[stack.length - 1]
			const named = norm(text.toLowerCase().replace(/^(?:sub-?\s?)?total\s*(?:for|of)?\s*/, '')).replace(/[:.]$/, '')
			if (top?.kind === 'section' && named && named === norm(top.text.toLowerCase()).replace(/[:.]$/, '')) stack.pop()
		}
		prev = r
	}
	return levels
}

type Slot = { cell: Cell; origin: boolean } | null

export function assemble(grid: Grid, labels: LabelsLike, opts: AssembleOptions = {}): Table {
	if (labels.kind === 'layout') return { kind: 'layout' }
	const rtl = grid.attrs?.dir === 'rtl'
	const g = rtl ? mirrorGrid(grid) : grid
	const colRoles: ColRole[] = Array.from({ length: g.nCols }, (_, k) => {
		const c = labels.cols[rtl ? g.nCols - 1 - k : k]
		return c?.role ?? 'data'
	})
	const rowRoles: (RowRole | null)[] = Array.from({ length: g.nRows }, (_, r) => (labels.rows[r] ? labels.rows[r].role : 'data'))
	const levels =
		opts.inferLevels || labels.rows.some((x) => typeof x.level !== 'number')
			? inferLevels(g, rowRoles)
			: Array.from({ length: g.nRows }, (_, r) => labels.rows[r]?.level ?? 0)
	const role = (r: number): RowRole => rowRoles[r] ?? 'data'
	const spacer = (k: number) => colRoles[k] === 'spacer'

	const m = expand(g)
	if (opts.repairSpacers) {
		const realText = (k: number) => {
			let currency = false
			for (let r = 0; r < g.nRows; r++) {
				const c = m[r][k]
				if (!c || c.row !== r || c.col !== k || c.colSpan > 1 || (role(r) !== 'data' && role(r) !== 'total')) continue
				const t = c.text.trim()
				if (t && !SYM_PREFIX.test(t) && !SYM_SUFFIX.test(t) && !FOOTNOTE_MARK.test(t)) return true
				if (CURRENCY.test(t)) currency = true
			}
			// A header over a prefix may name a blank-headed amount. Keep independently headed currencies.
			return currency && rowRoles.some((ro, h) => {
				const head = m[h][k]
				if (ro !== 'header' || head?.colSpan !== 1 || !/\p{L}/u.test(head.text)) return false
				// Period labels such as "FY 2024" can sit over a currency prefix.
				return cellType(head.text) === 'text' && (k + 1 === g.nCols || m[h][k + 1]?.text.trim())
			})
		}
		for (let k = 0; k < g.nCols; k++) {
			if (!spacer(k) || !realText(k)) continue
			const t = cellType(m.map((row) => row[k]?.text ?? '').find((x, r) => x.trim() && (role(r) === 'data' || role(r) === 'total')) ?? '')
			colRoles[k] = !colRoles.includes('stub') && colRoles.slice(0, k).every((x) => x === 'spacer') && (t === 'text' || t === 'year' || t === 'date') ? 'stub' : 'data'
		}
	}
	// a column whose own single cells in body rows are only currency symbols, "%" or ")" is a spacer column whatever its
	// label says (spec: such symbols join the neighbouring value), unless it has a header of its own ("Currency")
	for (let k = 0; k < g.nCols; k++) {
		if (spacer(k)) continue
		let n = 0, sym = 0
		for (let r = 0; r < g.nRows; r++) {
			const c = m[r][k]
			if (!c || c.row !== r || c.col !== k || c.colSpan > 1 || !['data', 'total', null].includes(rowRoles[r])) continue
			const t = c.text.trim()
			if (!t) continue
			n++
			if (SYM_PREFIX.test(t) || SYM_SUFFIX.test(t)) sym++
		}
		if (!n || sym < n) continue
		const ownHeader = rowRoles.some((ro, h) => {
			const c = m[h][k]
			return ro === 'header' && !!c && !!c.text.trim() && c.colSpan === 1
		})
		if (!ownHeader) colRoles[k] = 'spacer'
	}
	const txt = new Map<Cell, string>()
	for (const c of g.cells) txt.set(c, norm(c.text))
	const text = (c: Cell | null | undefined) => (c ? txt.get(c) ?? '' : '')
	const originAt = (r: number, k: number): Cell | null => {
		const c = m[r][k]
		return c && c.row === r && c.col === k ? c : null
	}

	// continuation rows: cell texts appended to the row above (the nearest earlier row that is not spacer/continuation)
	let target = -1
	for (let r = 0; r < g.nRows; r++) {
		const ro = role(r)
		if (ro === 'spacer') continue
		if (ro !== 'continuation' || target < 0) {
			if (ro !== 'continuation') target = r
			continue
		}
		for (let k = 0; k < g.nCols; k++) {
			const c = originAt(r, k)
			const t = text(c)
			if (!t) continue
			let into = m[target][k]
			if (!into) {
				into = { text: '', row: target, col: k, rowSpan: 1, colSpan: 1, refs: [], nested: false, style: c!.style }
				m[target][k] = into
				txt.set(into, '')
			}
			const before = text(into)
			txt.set(into, before ? `${before} ${t}` : t)
		}
	}

	// symbols in their own spacer cell join the neighbouring value: "$" + "294,866", "(565" + ")", "15" + "%"
	const suffixCols = new Set<number>()
	for (const c of g.cells) {
		if (role(c.row) !== 'header' || !text(c)) continue
		// A more specific heading over the spacer can name the next amount.
		if (c.colSpan === 2) suffixCols.add(c.col + 1)
		if (c.colSpan === 1) suffixCols.delete(c.col)
	}
	const inSpacers = (c: Cell) => {
		for (let k = c.col; k < c.col + c.colSpan; k++) if (!spacer(k)) return false
		return true
	}
	for (let r = 0; r < g.nRows; r++) {
		for (let k = g.nCols - 1; k >= 0; k--) {
			const c = originAt(r, k)
			const t = text(c)
			if (!c || !t || !spacer(k) || !inSpacers(c) || !SYM_PREFIX.test(t) || SYM_SUFFIX.test(t)) continue
			let j = c.col + c.colSpan
			while (j < g.nCols && spacer(j)) j++
			// A currency at the end of a period belongs to its amount, even if another period follows.
			if (CURRENCY.test(t) && k > 0 && !spacer(k - 1) && (j === g.nCols || suffixCols.has(k))) {
				const left = m[r][k - 1]
				if (left && left.row === r && /\d/.test(text(left))) { txt.set(left, text(left) + t); txt.set(c, '') }
				continue
			}
			const to = j < g.nCols ? m[r][j] : null
			if (to && to.row === r && text(to)) { txt.set(to, t + text(to)); txt.set(c, '') }
		}
		for (let k = 0; k < g.nCols; k++) {
			const c = originAt(r, k)
			const t = text(c)
			if (!c || !t || !spacer(k) || !inSpacers(c) || !SYM_SUFFIX.test(t)) continue
			let j = c.col - 1
			while (j >= 0 && spacer(j)) j--
			const to = j >= 0 ? m[r][j] : null
			if (to && to.row === r && text(to)) { txt.set(to, text(to) + t.replace(/\s+/g, '')); txt.set(c, '') }
		}
	}

	const rowText = (r: number) => {
		const seen: string[] = []
		for (let k = 0; k < g.nCols; k++) {
			const c = m[r][k]
			if (!c || c.row !== r) continue
			const t = text(c)
			if (t && !seen.includes(t)) seen.push(t)
		}
		return seen.join(' ')
	}

	// header rows: the first header block (header rows before the first body row, else the first contiguous run)
	const isBody = (r: number) => ['data', 'total', 'section'].includes(role(r)) || rowRoles[r] === null
	const firstBody = (() => { for (let r = 0; r < g.nRows; r++) if (isBody(r)) return r; return g.nRows })()
	let headerRows = Array.from({ length: firstBody }, (_, r) => r).filter((r) => role(r) === 'header')
	if (!headerRows.length) {
		const start = rowRoles.indexOf('header')
		if (start >= 0) for (let r = start; r < g.nRows && (role(r) === 'header' || role(r) === 'spacer' || role(r) === 'note'); r++) if (role(r) === 'header') headerRows.push(r)
	}
	const headerSet = new Set(headerRows)

	const outCols = Array.from({ length: g.nCols }, (_, k) => k).filter((k) => !spacer(k))
	const headerText = (h: number, k: number): string => {
		const t = text(m[h][k])
		if (t) return t
		// header text that sits only over the spacer columns before the value ("2017" above the "$" cell); spacers
		// after it only when the next value column has a header of its own (so the text is not meant for that one)
		const spacerHeader = (j: number) => {
			const c = m[h][j]
			const s = text(c)
			return c && s && inSpacers(c) && !SYM_PREFIX.test(s) && !SYM_SUFFIX.test(s) ? s : ''
		}
		for (let j = k - 1; j >= 0 && spacer(j); j--) if (spacerHeader(j)) return spacerHeader(j)
		if (colRoles[k] === 'stub') return ''
		let j = k + 1
		while (j < g.nCols && spacer(j)) j++
		if (j < g.nCols && !text(m[h][j])) return ''
		for (let i = k + 1; i < j; i++) if (spacerHeader(i)) return spacerHeader(i)
		return ''
	}

	// body values: rowspans fill down inside the body, colspans stay in their first non-spacer column
	const value = (r: number, k: number, fillAcross = false): string => {
		const c = m[r][k]
		if (!c) return ''
		// (never from a row with a null gold role: its cells must not be scored, even through a rowspan)
		if (c.row !== r && (headerSet.has(c.row) || !isBody(c.row) || role(c.row) === 'section' || rowRoles[c.row] === null)) return ''
		if (c.col !== k && !fillAcross) {
			let first = c.col
			while (first < k && spacer(first)) first++
			if (first !== k) return ''
		}
		return text(c)
	}

	// notes and caption
	let caption = g.caption ? norm(g.caption) : null
	const notes: string[] = []
	const topLimit = Math.min(firstBody, headerRows.length ? headerRows[0] : g.nRows)

	const nextBodyLevel = (r: number) => {
		for (let i = r + 1; i < g.nRows; i++) {
			const ro = role(i)
			if (ro === 'spacer' || ro === 'continuation') continue
			return ro === 'data' || ro === 'total' || rowRoles[i] === null ? levels[i] : -1
		}
		return -1
	}

	const stubCols = outCols.filter((k) => colRoles[k] === 'stub')
	const rowLabel = (r: number) => {
		const own = (stubCols.length ? stubCols : outCols).map((k) => value(r, k)).filter(Boolean)
		return stubCols.length ? collapse(own).join(' ') : own[0] ?? ''
	}

	// walk the body: section/parent stack -> path per row
	type BodyRow = { r: number; path: string[]; total: boolean; unscored: boolean }
	const body: BodyRow[] = []
	const stack: { level: number; text: string }[] = []
	const popTo = (level: number) => { while (stack.length && stack[stack.length - 1].level >= level) stack.pop() }
	for (let r = 0; r < g.nRows; r++) {
		const ro = role(r)
		if (headerSet.has(r) || ro === 'header' || ro === 'spacer' || ro === 'continuation') continue
		const lv = levels[r] ?? 0
		if (ro === 'note') {
			const t = rowText(r)
			if (!t) continue
			if (r < topLimit && caption === null && !UNITS_NOTE.test(t)) { caption = t; continue }
			const mid = r > firstBody || (headerRows.length > 0 && r > headerRows[headerRows.length - 1])
			if (mid && nextBodyLevel(r) > lv) { popTo(lv); stack.push({ level: lv, text: t.endsWith(':') ? t.slice(0, -1).trimEnd() : t }); continue }
			if (mid) popTo(lv)
			notes.push(t)
			continue
		}
		if (ro === 'section') {
			popTo(lv)
			const raw = rowText(r)
			const t = raw.endsWith(':') ? raw.slice(0, -1).trimEnd() : raw
			if (t) stack.push({ level: lv, text: t })
			continue
		}
		popTo(lv)
		body.push({ r, path: stack.map((s) => s.text), total: ro === 'total', unscored: rowRoles[r] === null })
		if (ro !== 'total' && rowRoles[r] !== null) {
			const label = rowLabel(r)
			if (label) stack.push({ level: lv, text: label })
		}
	}

	const orientation: Orientation = labels.orientation === 'rows' ? 'rows' : 'columns'
	if (orientation === 'rows') return assembleRows()

	let columns = outCols.map((k) => collapse(headerRows.map((h) => headerText(h, k))))
	let blocks = [outCols]
	const fold = foldPeriod(columns)
	if (fold) {
		blocks = []
		for (let b = 0; b < outCols.length / fold; b++) blocks.push(outCols.slice(b * fold, (b + 1) * fold))
		columns = columns.slice(0, fold)
	}
	const keys = columnKeys(columns)
	const stubPos = new Set<number>()
	for (const block of blocks) block.forEach((k, i) => { if (colRoles[k] === 'stub') stubPos.add(i) })
	const records: DataRecord[] = []
	for (const block of blocks) {
		for (const b of body) {
			const cells: Record<string, string> = {}
			let n = 0
			block.forEach((k, i) => {
				const v = value(b.r, k)
				if (v) { cells[keys[i]] = v; n++ }
			})
			if (!n) continue
			const rec: DataRecord = { path: b.path, cells }
			if (b.total) rec.total = true
			if (b.unscored) rec.unscored = true
			records.push(rec)
		}
	}
	return { kind: 'data', orientation, caption, columns, stub: [...stubPos].sort((a, b) => a - b).map((i) => keys[i]), records, notes }

	// Folded tables: the same header sequence repeated side by side ("Name | Votes | Name | Votes") with the same
	// text/number pattern in every block. Returns the block width, or 0.
	function foldPeriod(paths: string[][]): number {
		const n = paths.length
		const sig = outCols.map((k) => {
			let text = 0, num = 0
			for (const b of body) {
				const t = cellType(value(b.r, k))
				if (t === 'empty') continue
				if (t === 'num' || t === 'nullish' || t === 'sym') num++
				else text++
			}
			return text + num === 0 ? '' : text >= num ? 't' : 'n'
		})
		const key = paths.map((p) => p.join(' > ').toLowerCase())
		for (let p = 1; p <= n / 2; p++) {
			if (n % p) continue
			if (!key.slice(0, p).some(Boolean) || !sig.slice(0, p).includes('t')) continue
			let ok = true
			for (let i = p; i < n && ok; i++) {
				if (key[i] !== key[i % p]) ok = false
				else if (sig[i] && sig[i % p] && sig[i] !== sig[i % p]) ok = false
			}
			if (ok) return p
		}
		return 0
	}

	// orientation rows: one record per value column; attribute names (with their section path) from the stub
	function assembleRows(): DataTable {
		const attrCols = stubCols.length ? stubCols : outCols.slice(0, 1)
		const valueCols = outCols.filter((k) => !attrCols.includes(k))
		const attrs = body.map((b) => collapse([...b.path, ...attrCols.map((k) => value(b.r, k))]))
		const columns: string[][] = []
		const index = new Map<string, number>()
		for (const a of attrs) {
			const k = a.join('\u0000')
			if (!index.has(k)) { index.set(k, columns.length); columns.push(a) }
		}
		const keys = columnKeys(columns)
		const records: DataRecord[] = []
		for (const k of valueCols) {
			// attributes from rows with a null gold role go into a separate unscored record for the same column
			for (const unscored of [false, true]) {
				const cells: Record<string, string> = {}
				let n = 0
				body.forEach((b, i) => {
					if (b.unscored !== unscored) return
					const v = value(b.r, k, true)
					const c = m[b.r][k]
					if (!v || (c && c.row !== b.r)) return // rowspans stay in their first row
					const key = keys[index.get(attrs[i].join('\u0000'))!]
					cells[key] = key in cells ? `${cells[key]} ${v}` : v
					n++
				})
				if (!n) continue
				const rec: DataRecord = { path: collapse(headerRows.map((h) => headerText(h, k))), cells }
				if (unscored) rec.unscored = true
				records.push(rec)
			}
		}
		return { kind: 'data', orientation: 'rows', caption, columns, stub: [], records, notes }
	}
}

// ---------------------------------------------------------------- canonical scoring form (docs/output-spec.md)

export type Entry = { path: string[]; value: string; stub?: true }
export type Canonical = {
	id: string
	tool: string
	records: Entry[][]
	error: string | null
	ms?: number
	ignore?: Entry[][] // gold only: records from rows the labellers disagreed on; predictions matching them are not counted
	category?: string | null
	orientation?: 'rows' // set for rows-orientation tables (one record per column); the scorer also tries them transposed
}

export function toCanonical(table: Table | null, id: string, tool: string): Canonical {
	const out: Canonical = { id, tool, records: [], error: null }
	if (!table || table.kind !== 'data') return out
	if (table.orientation === 'rows') out.orientation = 'rows'
	const keys = columnKeys(table.columns)
	const pathOf = new Map(keys.map((k, i) => [k, table.columns[i]]))
	const stub = new Set(table.stub)
	for (const rec of table.records) {
		const entries: Entry[] = rec.path.filter((s) => norm(s)).map((s) => ({ path: ['_section'], value: norm(s) }))
		for (const [k, v] of Object.entries(rec.cells)) {
			const value = norm(v)
			if (!value) continue
			const e: Entry = { path: pathOf.get(k) ?? (k ? k.split(' > ') : []), value }
			if (stub.has(k)) e.stub = true
			entries.push(e)
		}
		if (!entries.length) continue
		if (rec.unscored) (out.ignore ??= []).push(entries)
		else out.records.push(entries)
	}
	return out
}
