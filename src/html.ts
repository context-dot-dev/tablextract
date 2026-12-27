import type { Align, Cell, Grid } from './types.ts'

// Zero-dependency, tolerant HTML table reader: one pass over the markup, no DOM.

const ENTITIES: Record<string, string> = {
	nbsp: '\u00a0', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ndash: '\u2013', mdash: '\u2014',
	minus: '\u2212', hellip: '\u2026', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d',
	bull: '\u2022', middot: '\u00b7', deg: '\u00b0', plusmn: '\u00b1', times: '\u00d7', divide: '\u00f7',
	frac12: '\u00bd', frac14: '\u00bc', frac34: '\u00be', cent: '\u00a2', pound: '\u00a3', euro: '\u20ac',
	yen: '\u00a5', dollar: '$', percnt: '%', copy: '\u00a9', reg: '\u00ae', trade: '\u2122', sect: '\u00a7',
	para: '\u00b6', dagger: '\u2020', Dagger: '\u2021', sup1: '\u00b9', sup2: '\u00b2', sup3: '\u00b3',
	thinsp: '\u2009', ensp: '\u2002', emsp: '\u2003', zwj: '', zwnj: '', shy: '', lrm: '', rlm: '',
	check: '\u2713', cross: '\u2717', larr: '\u2190', rarr: '\u2192', uarr: '\u2191', darr: '\u2193',
	le: '\u2264', ge: '\u2265', ne: '\u2260', asymp: '\u2248', infin: '\u221e', laquo: '\u00ab', raquo: '\u00bb',
}

export const decodeEntities = (s: string): string =>
	s.indexOf('&') < 0
		? s
		: s
				.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]{1,31});/g, (m, e: string) => {
					if (e[0] !== '#') return ENTITIES[e] ?? m
					const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
					return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ''
				})
				.replace(/&(nbsp|amp|lt|gt|quot)(?![a-zA-Z0-9;])/g, (_, e: string) => ENTITIES[e])

const VOID = new Set(['br', 'img', 'hr', 'input', 'wbr', 'meta', 'link', 'col', 'area', 'base', 'source', 'embed', 'param', 'track'])
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'template', 'noscript', 'svg', 'math', 'iframe', 'select'])
const BLOCK = new Set(['p', 'div', 'li', 'ul', 'ol', 'dl', 'dt', 'dd', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'section', 'article', 'header', 'footer'])
const KEPT_ATTRS = ['class', 'id', 'role', 'border', 'width', 'cellpadding', 'cellspacing', 'summary']

const parseStyle = (s: string | undefined): Record<string, string> => {
	const out: Record<string, string> = {}
	if (!s) return out
	for (const decl of s.split(';')) {
		const i = decl.indexOf(':')
		if (i > 0) out[decl.slice(0, i).trim().toLowerCase()] = decl.slice(i + 1).trim().toLowerCase()
	}
	return out
}

const toEm = (v: string | undefined): number => {
	if (!v) return 0
	const m = /^(-?[\d.]+)\s*(px|pt|em|rem|ch|%)?/.exec(v)
	if (!m) return 0
	const n = parseFloat(m[1])
	if (!Number.isFinite(n) || n <= 0) return 0
	switch (m[2]) {
		case 'pt': return n / 12
		case 'em': case 'rem': return n
		case 'ch': return n / 2
		case '%': return 0
		default: return n / 16
	}
}

const isHiddenStyle = (attrs: Record<string, string>, style: Record<string, string>): boolean =>
	style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || attrs.hidden !== undefined

const RTL_CHARS = /[\u0590-\u05ff\u0600-\u06ff\u0700-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/g
const LTR_CHARS = /[A-Za-z\u00c0-\u024f\u0370-\u03ff\u0400-\u04ff]/g
const ARIA_TABLE = /^(?:table|grid|treegrid)$/
const ARIA_CELL = /^(?:cell|gridcell|columnheader|rowheader)$/
const NATIVE_TABLE = new Set(['table', 'tr', 'td', 'th', 'thead', 'tbody', 'tfoot', 'caption'])

const isBoldWeight = (v: string | undefined): boolean =>
	!!v && (v.startsWith('bold') || /^[6-9]00/.test(v))

const isShaded = (attrs: Record<string, string>, style: Record<string, string>): boolean => {
	const bg = attrs.bgcolor ?? style['background-color'] ?? style.background
	return !!bg && !/^(none|transparent|inherit|initial|unset|white|#fff\b|#ffffff\b|rgba?\(\s*255\s*,\s*255\s*,\s*255)/.test(bg.trim().toLowerCase())
}

const readAlign = (attrs: Record<string, string>, style: Record<string, string>): Align | null => {
	const a = (style['text-align'] ?? attrs.align ?? '').toLowerCase()
	if (a.startsWith('left') || a === 'start' || a === 'justify') return 'l'
	if (a.startsWith('center') || a === 'middle') return 'c'
	if (a.startsWith('right') || a === 'end') return 'r'
	return null
}

const parseSpan = (v: string | undefined, min: number): number => {
	if (v === undefined) return 1
	const n = parseInt(v, 10)
	return Number.isFinite(n) && n >= min ? n : 1
}

const REF_TEXT = /^\[?\s*(\d{1,3}|[a-zA-Z]|[*\u2020\u2021\u00a7\u00b6#]+|(?:note|nb|n)\s*\d{1,3}|citation needed|clarification needed|when\?|who\?)\s*\]?$/i
const UNIT_BEFORE_EXPONENT = /(?:^|[\s\d(/])(?:[kcmµμd]?m|mm|ft|in|mi|yd|sq|s|km|cm)$|[×x\u00d7]\s?10$|^10$|\s10$/

type Frame = { name: string; bold: boolean; italic: boolean; hidden: boolean; ariaHidden: boolean; link: boolean; sup: boolean; refClass: boolean; supBuf: string[] }

type CellBuilder = {
	th: boolean
	attrs: Record<string, string>
	pieces: string[]
	ariaPieces: string[] // aria-hidden="true" text: used only when the cell has no other text (icons and duplicates go)
	visible: number
	boldChars: number
	italicChars: number
	link: boolean
	refs: string[]
	nested: boolean
	imgAlts: string[]
	stack: Frame[]
	base: Frame
	indent: number
	align: Align | null
	shaded: boolean
}

type RowBuilder = { groupId: number; cells: CellBuilder[]; group: 'thead' | 'tbody' | 'tfoot'; bold: boolean; shaded: boolean; align: Align | null; hidden: boolean; index: number | null }

type TableBuilder = {
	order: number
	depth: number
	attrs: Record<string, string>
	rows: RowBuilder[]
	group: 'thead' | 'tbody' | 'tfoot'
	groupId: number
	row: RowBuilder | null
	cell: CellBuilder | null
	caption: string | null
	captionBuf: string[] | null
	aria: boolean // a role=table|grid|treegrid element, not a <table>
	dir: string | null // dir / direction of the table or its nearest ancestor that sets one
	start: number // source offset of the opening tag
	end: number // source offset after the closing tag
}

const parseAttrs = (s: string): Record<string, string> => {
	const out: Record<string, string> = {}
	const re = /([^\s"'=<>\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g
	let m: RegExpExecArray | null
	while ((m = re.exec(s))) out[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '')
	return out
}

// Finds the '>' that closes a tag starting at `i`, skipping quoted attribute values.
const tagEnd = (html: string, i: number): number => {
	let q = ''
	for (let j = i; j < html.length; j++) {
		const ch = html[j]
		if (q) { if (ch === q) q = '' }
		else if (ch === '"' || ch === "'") { if (/[=\s]/.test(html[j - 1] ?? '')) q = ch }
		else if (ch === '>') return j
	}
	return -1
}

const cleanText = (s: string): string => s.replace(/[\s\u00a0\u200b\ufeff]+/g, ' ').trim()

export function parseTables(html: string): Grid[] {
	const out: Built[] = []
	const tables: TableBuilder[] = []
	let order = 0
	// open-element bookkeeping for ARIA grids and inherited dir: per tag name, how many are open; an ARIA table/row/cell
	// (or an element with dir) closes when its tag name's count drops back below its level
	const openCount = new Map<string, number>()
	type Open = { name: string; level: number; kind: 'table' | 'row' | 'cell' | 'dir'; dir?: string }
	const opened: Open[] = []
	const inheritedDir = (): string | null => {
		for (let j = opened.length - 1; j >= 0; j--) if (opened[j].kind === 'dir') return opened[j].dir!
		return null
	}
	const tableDir = (attrs: Record<string, string>): string | null => {
		const d = (attrs.dir ?? parseStyle(attrs.style).direction ?? '').trim().toLowerCase()
		return d === 'rtl' || d === 'ltr' ? d : inheritedDir()
	}
	const newTable = (attrs: Record<string, string>, aria: boolean, start: number): TableBuilder => {
		const kept: Record<string, string> = {}
		for (const k of KEPT_ATTRS) if (attrs[k] !== undefined) kept[k] = attrs[k]
		return { order: order++, depth: tables.length, attrs: kept, rows: [], groupId: 0, group: 'tbody', row: null, cell: null, caption: null, captionBuf: null, aria, dir: tableDir(attrs), start, end: start }
	}

	const top = (): TableBuilder | undefined => tables[tables.length - 1]

	const addText = (raw: string) => {
		const t = top()
		if (!t) return
		if (t.captionBuf && !t.cell) { t.captionBuf.push(raw); return }
		const c = t.cell
		if (!c) return
		if (c.base.hidden) return
		const frames = c.stack
		let bold = c.base.bold, italic = c.base.italic, link = false
		let sup: Frame | null = null
		let aria = false
		for (const f of frames) {
			if (f.hidden) return
			aria ||= f.ariaHidden
			bold ||= f.bold
			italic ||= f.italic
			link ||= f.link
			if (f.sup) sup = f
		}
		if (aria) { c.ariaPieces.push(raw); return }
		if (sup) { sup.supBuf.push(raw); return }
		const visible = raw.replace(/[\s\u00a0\u200b]/g, '').length
		c.pieces.push(raw)
		c.visible += visible
		if (bold) c.boldChars += visible
		if (italic) c.italicChars += visible
		if (link && visible) c.link = true
	}

	const closeCell = (t: TableBuilder) => {
		if (!t.cell) return
		const c = t.cell
		while (c.stack.length) popFrame(c)
		t.cell = null
	}

	const popFrame = (c: CellBuilder) => {
		const f = c.stack.pop()!
		if (!f.sup) return
		const inner = cleanText(f.supBuf.join(''))
		if (!inner) return
		const before = c.pieces.join('').replace(/\u00a0/g, ' ')
		const exponent = !f.refClass && /^-?\d{1,2}$/.test(inner) && UNIT_BEFORE_EXPONENT.test(before)
		if (!exponent && (f.refClass || REF_TEXT.test(inner))) c.refs.push(inner.replace(/^\[|\]$/g, '').trim())
		else {
			const parent = c.stack.find((x) => x.sup)
			if (parent) parent.supBuf.push(inner)
			else { c.pieces.push(inner); c.visible += inner.length }
		}
	}

	const closeRow = (t: TableBuilder) => {
		closeCell(t)
		if (t.row) { t.rows.push(t.row); t.row = null }
	}

	const openRow = (t: TableBuilder, attrs: Record<string, string>) => {
		closeRow(t)
		const style = parseStyle(attrs.style)
		const index = parseInt(attrs['aria-rowindex'] ?? '', 10)
		t.row = { cells: [], groupId: t.groupId, group: t.group, bold: isBoldWeight(style['font-weight']), shaded: isShaded(attrs, style), align: readAlign(attrs, style), hidden: isHiddenStyle(attrs, style), index: Number.isFinite(index) ? index : null }
	}

	const openCell = (t: TableBuilder, th: boolean, attrs: Record<string, string>) => {
		closeCell(t)
		if (!t.row) openRow(t, {})
		const row = t.row!
		const style = parseStyle(attrs.style)
		const cell: CellBuilder = {
			th,
			attrs,
			pieces: [],
			ariaPieces: [],
			visible: 0,
			boldChars: 0,
			italicChars: 0,
			link: false,
			refs: [],
			nested: false,
			imgAlts: [],
			stack: [],
			base: {
				name: th ? 'th' : 'td',
				bold: row.bold || isBoldWeight(style['font-weight']),
				italic: style['font-style'] === 'italic',
				// a hidden row keeps its slot (labels are aligned by grid shape) but shows no text; hidden cells keep theirs:
				// they are mostly columns a script toggles (responsive tables, tablepress school pickers)
				hidden: row.hidden, ariaHidden: false, link: false, sup: false, refClass: false, supBuf: [],
			},
			indent: toEm(style['padding-left']) + toEm(style['text-indent']) + toEm(style['margin-left']),
			align: readAlign(attrs, style) ?? row.align,
			shaded: row.shaded || isShaded(attrs, style),
		}
		row.cells.push(cell)
		t.cell = cell
	}

	const finishTable = (t: TableBuilder, end: number) => {
		closeRow(t)
		t.end = end
		const grid = buildGrid(t)
		if (grid) out.push({ order: t.order, grid, start: t.start, end })
	}

	let i = 0
	const n = html.length
	let lower: string | null = null
	while (i < n) {
		const lt = html.indexOf('<', i)
		if (lt < 0) { if (tables.length) addText(decodeEntities(html.slice(i))); break }
		if (lt > i && tables.length) addText(decodeEntities(html.slice(i, lt)))
		i = lt
		if (html.startsWith('<!--', i)) {
			const end = html.indexOf('-->', i + 4)
			i = end < 0 ? n : end + 3
			continue
		}
		const next = html[i + 1]
		if (next === '!' || next === '?') {
			const end = html.indexOf('>', i)
			i = end < 0 ? n : end + 1
			continue
		}
		const closing = next === '/'
		const nameStart = closing ? i + 2 : i + 1
		if (!/[a-zA-Z]/.test(html[nameStart] ?? '')) {
			if (tables.length) addText('<')
			i += 1
			continue
		}
		const end = tagEnd(html, nameStart)
		if (end < 0) break
		const body = html.slice(nameStart, end)
		const nm = /^[a-zA-Z][a-zA-Z0-9:-]*/.exec(body)![0]
		const name = nm.toLowerCase()
		i = end + 1

		if (!closing && RAW_TEXT.has(name) && !body.endsWith('/')) {
			lower ??= html.toLowerCase()
			const close = lower.indexOf(`</${name}`, i)
			i = close < 0 ? n : (html.indexOf('>', close) + 1 || n)
			continue
		}

		const tagStart = lt
		if (closing) {
			const level = openCount.get(name) ?? 0
			if (level > 0) {
				openCount.set(name, level - 1)
				let j = opened.length - 1
				while (j >= 0 && !(opened[j].name === name && opened[j].level === level)) j--
				if (j >= 0) {
					const closed = opened.splice(j)
					for (let q = closed.length - 1; q >= 0; q--) {
						const tt = top()
						if (!tt?.aria) continue
						if (closed[q].kind === 'cell') closeCell(tt)
						else if (closed[q].kind === 'row') closeRow(tt)
						else if (closed[q].kind === 'table') { finishTable(tt, i); tables.pop() }
					}
					if (closed[0].kind !== 'dir') continue
				}
			}
		}
		const t = top()
		if (closing) {
			if (!t) continue
			switch (name) {
				case 'table':
					finishTable(t, i)
					tables.pop()
					break
				case 'caption':
					if (t.captionBuf) {
						t.caption = cleanText(t.captionBuf.join('')).replace(/\s*\[(?:\d{1,3}|[a-z]|note \d{1,3})\]/gi, '') || null
						t.captionBuf = null
					}
					break
				case 'thead': case 'tbody': case 'tfoot':
					closeRow(t)
					t.group = 'tbody'
					t.groupId++
					break
				case 'tr':
					closeRow(t)
					break
				case 'td': case 'th':
					closeCell(t)
					break
				default:
					if (t.cell) {
						const idx = t.cell.stack.map((f) => f.name).lastIndexOf(name)
						if (idx >= 0) while (t.cell.stack.length > idx) popFrame(t.cell)
						if (BLOCK.has(name)) addText('\n')
					}
			}
			continue
		}

		const attrs = parseAttrs(body.slice(nm.length))
		const selfClosing = VOID.has(name) || body.endsWith('/')
		if (!selfClosing) {
			const level = (openCount.get(name) ?? 0) + 1
			openCount.set(name, level)
			if (!NATIVE_TABLE.has(name)) {
				// ARIA tables: role=table|grid|treegrid > role=row > role=cell|gridcell|columnheader|rowheader
				const role = (attrs.role ?? '').trim().toLowerCase()
				if (ARIA_TABLE.test(role)) {
					if (t?.cell) t.cell.nested = true
					tables.push(newTable(attrs, true, tagStart))
					opened.push({ name, level, kind: 'table' })
					continue
				}
				if (t?.aria && role === 'row') {
					openRow(t, attrs)
					opened.push({ name, level, kind: 'row' })
					continue
				}
				if (t?.aria && ARIA_CELL.test(role)) {
					const a = { ...attrs }
					if (a.colspan === undefined && a['aria-colspan'] !== undefined) a.colspan = a['aria-colspan']
					if (a.rowspan === undefined && a['aria-rowspan'] !== undefined) a.rowspan = a['aria-rowspan']
					openCell(t, role === 'columnheader' || role === 'rowheader', a)
					opened.push({ name, level, kind: 'cell' })
					continue
				}
				if (attrs.dir) opened.push({ name, level, kind: 'dir', dir: attrs.dir.trim().toLowerCase() })
			}
		}
		if (name === 'table') {
			if (t?.cell) t.cell.nested = true
			tables.push(newTable(attrs, false, tagStart))
			continue
		}
		if (!t) continue
		switch (name) {
			case 'caption':
				if (!t.cell) t.captionBuf = []
				else addText(' ')
				break
			case 'thead': case 'tbody': case 'tfoot':
				closeRow(t)
				t.group = name
				t.groupId++
				break
			case 'tr':
				openRow(t, attrs)
				break
			case 'td': case 'th':
				openCell(t, name === 'th', attrs)
				break
			default: {
				const c = t.cell
				if (!c) break
				if (name === 'br' || name === 'hr') { addText('\n'); break }
				if (name === 'img') { if (attrs.alt && !c.base.hidden && !c.stack.some((f) => f.hidden)) c.imgAlts.push(attrs.alt); break }
				if (BLOCK.has(name)) addText('\n')
				if (VOID.has(name) || body.endsWith('/')) break
				const style = parseStyle(attrs.style)
				const cls = attrs.class ?? ''
				c.stack.push({
					name,
					bold: name === 'b' || name === 'strong' || /^h[1-6]$/.test(name) || isBoldWeight(style['font-weight']),
					italic: name === 'i' || name === 'em' || style['font-style'] === 'italic',
					hidden: isHiddenStyle(attrs, style) || /\b(sortkey|sr-only|visually-hidden|screen-reader-text|dataTables_sizing)\b/.test(cls),
					ariaHidden: attrs['aria-hidden'] === 'true',
					link: name === 'a' && attrs.href !== undefined,
					sup: name === 'sup',
					refClass: name === 'sup' && /\b(reference|noprint|footnote|fn)\b/.test(cls),
					supBuf: [],
				})
				if (c.pieces.length === 0 && c.indent === 0) c.indent = toEm(style['padding-left']) + toEm(style['margin-left'])
			}
		}
	}
	while (tables.length) finishTable(tables.pop()!, n)

	out.sort((a, b) => a.order - b.order)
	return joinSplitHeaders(html, out).map((x) => x.grid)
}

type Built = { order: number; grid: Grid; start: number; end: number }

// Returns true for decoded text outside tags and comments. One pass; quoted attributes use the same tag scanner as the parser.
function hasVisibleGapText(gap: string): boolean {
	let i = 0
	while (i < gap.length) {
		if (gap.startsWith('<!--', i)) { const end = gap.indexOf('-->', i + 4); i = end < 0 ? gap.length : end + 3; continue }
		if (gap[i] === '<' && /[!/?A-Za-z]/.test(gap[i + 1] ?? '')) { const end = tagEnd(gap, i + 1); i = end < 0 ? gap.length : end + 1; continue }
		const end = gap.indexOf('<', i + (gap[i] === '<' ? 1 : 0))
		if (decodeEntities(gap.slice(i, end < 0 ? gap.length : end)).trim()) return true
		i = end < 0 ? gap.length : end
	}
	return false
}

// A header-only table directly followed by a table with the same column count, with nothing but markup between them,
// is one table split in two by a fixed-header widget (DataTables scrollHead/scrollBody and the like): join them.
function joinSplitHeaders(html: string, tables: Built[]): Built[] {
	const headerOnly = (g: Grid) => {
		const text = g.cells.filter((c) => c.text)
		return g.nRows <= 6 && text.length > 0 && text.every((c) => c.style.th || c.style.inThead)
	}
	const out: Built[] = []
	for (let k = 0; k < tables.length; k++) {
		const a = tables[k], b = tables[k + 1]
		if (!b || b.order !== a.order + 1 || a.grid.depth !== b.grid.depth || b.start < a.end || a.grid.nCols < 2 || a.grid.nCols !== b.grid.nCols || !headerOnly(a.grid) || headerOnly(b.grid)) { out.push(a); continue }
		if (b.start - a.end > 5000) { out.push(a); continue }
		const gap = html.slice(a.end, b.start)
		if (hasVisibleGapText(gap)) { out.push(a); continue }
		// the body table often repeats the header for column sizing (hidden or emptied): drop those leading rows
		const rowText = (g: Grid, r: number) => g.cells.filter((c) => c.row === r).map((c) => c.text).join('\u0000')
		const headTexts = new Set(Array.from({ length: a.grid.nRows }, (_, r) => rowText(a.grid, r)))
		let skip = 0
		while (skip < b.grid.nRows && b.grid.cells.some((c) => c.row === skip && c.style.inThead) && (b.grid.cells.every((c) => c.row !== skip || !c.text) || headTexts.has(rowText(b.grid, skip)))) skip++
		if (b.grid.cells.some((c) => c.row < skip && c.row + c.rowSpan > skip)) skip = 0
		const cells = [
			...a.grid.cells,
			...b.grid.cells.filter((c) => c.row >= skip).map((c) => ({ ...c, row: c.row - skip + a.grid.nRows })),
		]
		const grid: Grid = { ...b.grid, nRows: a.grid.nRows + b.grid.nRows - skip, cells, caption: a.grid.caption ?? b.grid.caption }
		out.push({ order: a.order, grid, start: a.start, end: b.end })
		k++
	}
	return out
}

const MAX_SPAN = 50

function buildGrid(t: TableBuilder): Grid | null {
	let rows = [
		...t.rows.filter((r) => r.group === 'thead'),
		...t.rows.filter((r) => r.group === 'tbody'),
		...t.rows.filter((r) => r.group === 'tfoot'),
	]
	// virtualised ARIA grids may render rows out of order: aria-rowindex on every row wins
	if (t.aria && rows.length > 1 && rows.every((r) => r.index !== null)) rows = rows.map((r, k) => ({ r, k })).sort((x, y) => x.r.index! - y.r.index! || x.k - y.k).map((x) => x.r)
	if (rows.length === 0) return null

	const groupEnd: number[] = new Array(rows.length)
	for (let r = rows.length - 1; r >= 0; r--)
		groupEnd[r] = r + 1 < rows.length && rows[r + 1].groupId === rows[r].groupId ? groupEnd[r + 1] : r + 1

	const place = (clampTo: number | null) => {
		const occ: Uint8Array[] = []
		const used = (r: number, c: number) => occ[r]?.[c] === 1
		const mark = (r: number, c: number) => {
			if (!occ[r] || occ[r].length <= c) {
				const grown = new Uint8Array(Math.max(c + 1, (occ[r]?.length ?? 0) * 2, 16))
				if (occ[r]) grown.set(occ[r])
				occ[r] = grown
			}
			occ[r][c] = 1
		}
		const placed: { cb: CellBuilder; row: number; col: number; rowSpan: number; colSpan: number; group: RowBuilder['group'] }[] = []
		let width = 0
		for (let r = 0; r < rows.length; r++) {
			let c = 0
			for (const cb of rows[r].cells) {
				if (t.aria) {
					const ci = parseInt(cb.attrs['aria-colindex'] ?? '', 10)
					if (ci - 1 > c) c = ci - 1
				}
				while (used(r, c)) c++
				const rawRs = parseSpan(cb.attrs.rowspan, 0)
				const rs = Math.max(1, Math.min(rawRs === 0 ? groupEnd[r] - r : rawRs, groupEnd[r] - r))
				let cs = parseSpan(cb.attrs.colspan, 1)
				if (clampTo === null) { if (cs > MAX_SPAN) cs = 1 }
				else if (c + cs > clampTo) cs = Math.max(1, clampTo - c)
				for (let dr = 0; dr < rs; dr++) for (let dc = 0; dc < cs; dc++) mark(r + dr, c + dc)
				placed.push({ cb, row: r, col: c, rowSpan: rs, colSpan: cs, group: rows[r].group })
				width = Math.max(width, c + cs)
				c += cs
			}
		}
		return { placed, width }
	}

	const width = place(null).width
	const { placed } = place(width)
	if (width === 0) return null

	const cells: Cell[] = placed.map(({ cb, row, col, rowSpan, colSpan, group }) => {
		const raw = cb.pieces.join('')
		const leadingNbsp = (/^[\s\u00a0]*/.exec(raw)![0].match(/\u00a0/g) ?? []).length
		let text = cleanText(raw)
		if (!text && cb.ariaPieces.length) text = cleanText(cb.ariaPieces.join(''))
		if (!text && cb.imgAlts.length) text = cleanText(cb.imgAlts.join(' '))
		const visible = Math.max(cb.visible, 1)
		return {
			text,
			row,
			col,
			rowSpan,
			colSpan,
			refs: cb.refs,
			nested: cb.nested,
			style: {
				th: cb.th,
				inThead: group === 'thead',
				inTfoot: group === 'tfoot',
				bold: cb.visible > 0 && cb.boldChars / visible >= 0.9,
				italic: cb.visible > 0 && cb.italicChars / visible >= 0.9,
				link: cb.link,
				shaded: cb.shaded,
				align: cb.align,
				indent: Math.round((cb.indent + leadingNbsp * 0.25) * 100) / 100,
				fontScale: 1,
				gapAbove: 0,
			},
		}
	})
	// right-to-left tables (dir/direction on the table or an ancestor, or mostly Arabic/Hebrew text without an explicit
	// dir="ltr"): columns in visual order, like a PDF page, with attrs.dir = 'rtl' (the assembler mirrors back)
	const attrs = { ...t.attrs }
	const rtlCell = (s: string) => (s.match(RTL_CHARS)?.length ?? 0) > (s.match(LTR_CHARS)?.length ?? 0)
	const texted = cells.filter((c) => c.text)
	if (t.dir === 'rtl' || (t.dir !== 'ltr' && texted.length > 0 && texted.filter((c) => rtlCell(c.text)).length / texted.length >= 0.5)) {
		for (const c of cells) c.col = width - c.col - c.colSpan
		attrs.dir = 'rtl'
	}
	cells.sort((a, b) => a.row - b.row || a.col - b.col)

	return { source: 'html', nRows: rows.length, nCols: width, cells, caption: t.caption, attrs, depth: t.depth }
}

// Slot matrix: every (row, col) points at the cell that covers it, or null for holes.
export function expand(grid: Grid): (Cell | null)[][] {
	const m: (Cell | null)[][] = Array.from({ length: grid.nRows }, () => new Array(grid.nCols).fill(null))
	for (const c of grid.cells) {
		if (!Number.isSafeInteger(c.row) || !Number.isSafeInteger(c.col) || !Number.isSafeInteger(c.rowSpan) || !Number.isSafeInteger(c.colSpan) || c.row < 0 || c.col < 0 || c.rowSpan < 1 || c.colSpan < 1) continue
		const rEnd = Math.min(grid.nRows, c.row + c.rowSpan), cEnd = Math.min(grid.nCols, c.col + c.colSpan)
		for (let r = c.row; r < rEnd; r++) m[r]!.fill(c, c.col, cEnd)
	}
	return m
}
