// Port of brand-dev-server's positional PDF parser (gcp/functions/src/implementation/parse/pdfPositionalMarkdown.ts at d6540858a),
// reduced to table extraction: markdown rendering, OCR and figure finding are dropped, and every table segment is handed to
// the caller's collector (`collectPdfTables` / `collectLayoutTables`) with the cells and geometry behind it.
import { measurePdfLayoutItemBounds } from './measurePdfLayoutItemBounds.ts';
import {
	MAX_PDF_RULE_THICKNESS,
	type LoadedPdfLayout,
	type PdfGraphicsSummary,
	type PdfLayoutItem,
	type PdfLayoutPage,
	type PdfLayoutRule,
	type PdfLayoutVerticalRule,
	type ShapeBox,
} from './pdfLayout.ts';

interface PdfLine {
	currencyPrefixes?: Set<PdfLayoutItem>;
	baseY: number;
	baseHeight: number;
	minX: number;
	items: PdfLayoutItem[];
}

interface Cell {
	startX: number;
	endX: number;
	text: string;
	widestItemGap: number;
	items: PdfLayoutItem[];
}

interface ColumnBand {
	start: number;
	end: number;
}

interface RowColumnBand extends ColumnBand {
	separatedRowIndices: Set<number>;
}

interface ProseLine {
	text: string;
	joinsPreviousHeading: boolean;
}

interface StackedPart {
	items: PdfLayoutItem[];
	baseY: number;
	height: number;
	startX: number;
	endX: number;
}

interface LinearizedStack {
	stackedItems: PdfLayoutItem[];
	inlineItem: PdfLayoutItem;
}

type Segment =
	| { kind: 'prose'; lines: ProseLine[] }
	| { kind: 'table'; rows: string[][]; source: PdfLine[] }
	| { kind: 'equation'; text: string }
	| { kind: 'code'; rows: string[][]; source: PdfLine[] }
	| { kind: 'definitions'; rows: string[][]; source: PdfLine[] }
	| {
			kind: 'unstructured';
			rows: string[][];
			source: PdfLine[];
			isRtl?: boolean;
	  };

type ItemDirection = 'rtl' | 'ltr' | 'neutral';

// Cells behind each built table row and the geometry behind each table, handed to the table collector when a table segment is emitted.
const gridExportRowCells = new WeakMap<
	string[],
	{ columns: number[]; cell: Cell; lineIndex: number }[]
>();
const gridExportTables = new WeakMap<string[][], Record<string, unknown>>();

const SUPERSCRIPT_MAP: Record<string, string> = {
	'0': '⁰',
	'1': '¹',
	'2': '²',
	'3': '³',
	'4': '⁴',
	'5': '⁵',
	'6': '⁶',
	'7': '⁷',
	'8': '⁸',
	'9': '⁹',
	'+': '⁺',
	'-': '⁻',
	'=': '⁼',
	'(': '⁽',
	')': '⁾',
	n: 'ⁿ',
	i: 'ⁱ',
};

const SUBSCRIPT_MAP: Record<string, string> = {
	'0': '₀',
	'1': '₁',
	'2': '₂',
	'3': '₃',
	'4': '₄',
	'5': '₅',
	'6': '₆',
	'7': '₇',
	'8': '₈',
	'9': '₉',
	'+': '₊',
	'-': '₋',
	'=': '₌',
	'(': '₍',
	')': '₎',
	a: 'ₐ',
	e: 'ₑ',
	h: 'ₕ',
	i: 'ᵢ',
	j: 'ⱼ',
	k: 'ₖ',
	l: 'ₗ',
	m: 'ₘ',
	n: 'ₙ',
	o: 'ₒ',
	p: 'ₚ',
	r: 'ᵣ',
	s: 'ₛ',
	t: 'ₜ',
	u: 'ᵤ',
	v: 'ᵥ',
	x: 'ₓ',
};

const MATH_GLYPH_PATTERN = /[√∑∫∂∇≤≥≠≈±×÷→←↔∈∉⊂⊆∀∃∞·∏∪∩]/;
const SCIENTIFIC_NOTATION_PATTERN = /\d\s*[·×]\s*10[⁻⁰¹²³⁴⁵⁶⁷⁸⁹]+/g;
const EQUATION_NUMBER_PATTERN = /\(\s*\d+\s*\)\s*$/;
const TABLE_TERMINATING_HEADING_PATTERN =
	/^(?:abstract|summary|executive summary|introduction|conclusions?|references|bibliography|acknowledg(?:e)?ments?|appendix(?:\s+[A-Z0-9]+)?)$/i;
const TABLE_CAPTION_PATTERN =
	/^(?:note|notes|source|sources|table|figure|fig\.?)\b/i;
const FOOTNOTE_MARKER_ONLY_PATTERN = /^(?:\d{1,2}(?:,\d{1,2})*|[*†‡§])$/;
const PDF_BULLET_PATTERN = /^([●•▪○◦])\s*(.+)$/;
const PDF_BULLET_CELL_PATTERN = /^[●•▪○◦]$/;
const RTL_CHARACTER_PATTERN = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/u;
const CJK_CHARACTER_PATTERN = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;

const countMatchingCharacters = (text: string, pattern: RegExp): number => {
	let count = 0;
	for (const character of text) {
		if (pattern.test(character)) count += 1;
	}
	return count;
};

const COLUMN_GAP = 11;
const COLUMN_BAND_MERGE_GAP = 3;
// Glyph-height ratios: pdf.js items closer than a word space belong to one word, a word space runs about a third of a glyph height, and a column gap set tight still runs past half.
const MIN_WORD_GAP_RATIO = 0.25;
const MIN_ALIGNED_COLUMN_GAP_RATIO = 0.5;
const COLUMN_GAP_EDGE_TOLERANCE_RATIO = 0.5;
const MIN_ROWS_SHARING_COLUMN_GAP = 2;
// Dot leaders are spaced on a grid shared by every row, so their gaps line up without being columns.
const LEADER_DOTS_PATTERN = /^[\s.…·]+$/;
// Four or more dots, so a closing "..." ellipsis stays part of the text.
const TABLE_ROW_GAP_MULTIPLIER = 5.25;
const TABLE_ROW_LOOKAHEAD_LINES = 3;
const HORIZONTAL_ROTATION_TOLERANCE = Math.PI / 12;
// Rotated axis labels or a sideways margin stamp can rival a sparse page's upright text, so only a clear majority turns the page.
const MIN_TURNED_TEXT_SHARE = 0.75;
const PAGE_MARGIN_RATIO = 0.1;
const MIN_REPEATED_MARGIN_PAGES = 3;
const PAGE_FURNITURE_BAND_RATIO = 0.08;
const PAGE_FURNITURE_GAP_MULTIPLIER = 1.8;
const MAX_PAGE_FURNITURE_WORDS = 20;
const PAGE_NUMBER_ALIGNMENT_RATIO = 0.03;
const MIN_SENTENCE_WORDS = 6;
const MIN_SENTENCE_LOWERCASE_SHARE = 0.6;
const PAGE_NUMBER_PATTERN =
	/^(?:[-–—]\s*(?:(?:page|página|seite)\s+\d{1,4}(?:\s*(?:of|von|de|\/)\s*\d+)?|\d{1,4}(?:\s+(?:of|von|de|\/)\s+\d+)?)\s*[-–—]|(?:(?:page|página|seite)\s+\d{1,4}(?:\s*(?:of|von|de|\/)\s*\d+)?|\d{1,4}(?:\s+(?:of|von|de|\/)\s+\d+)?))(?:\s*\|\s*p\s?a\s?g\s?e)?$/i;
const ROMAN_PAGE_NUMBER_PATTERN = /^(?=.)(?:xl|x{0,3})(?:ix|iv|v?i{0,3})$/i;
const BARE_PAGE_NUMBER_PATTERN = /^\d{1,4}$/;
const COPYRIGHT_PATTERN = /©|\bcopyright\b|\brights reserved\b/i;
const PAGE_FURNITURE_PATTERN =
	/\b(?:doi(?![a-z])|(?:issn|isbn|arxiv|preprint|copyright|journal|proceedings|conference|published)\b|vol\.|volume\s+\d|no\.\s*\d)|©|\ball rights reserved\b|\bwww\.|\bhttps?:\/\/|\bdownloaded from\b/i;
const FOOTNOTE_MARKER_PATTERN =
	/^(?:\d{1,3}[.)]?|\[\d{1,3}\]|\(\d{1,3}\)|[*†‡§¶]+|[⁰¹²³⁴⁵⁶⁷⁸⁹]+)\s*[\p{L}"“‘'(]/u;
const CITATION_PATTERN =
	/\bet al\b|\((?:1[6-9]|20)\d{2}[a-z]?\)|\b(?:1[6-9]|20)\d{2}[a-z]?[.;]|\bpp\.\s*\d/i;
const AUTHOR_INITIAL_PATTERN = /^\p{Lu}[\p{L}'’-]+,\s+\p{Lu}\./u;
const MIN_COLUMN_PROSE_LINES = 5;
const GUTTER_CROSSING_SHARE = 0.02;
const MIN_COLUMN_PROSE_CONTINUATION_SHARE = 0.3;
const MIN_COLUMN_PROSE_LINE_WORDS = 5;
const MIN_SHORT_PROSE_COLUMNS = 3;
const MIN_WRAPPED_TABLE_ROWS = 2;
// Column bands reach three-quarters of a line above their first line and below their last, and a run of column lines breaks at a gap of more than three and a quarter lines.
const COLUMN_BAND_EDGE_RATIO = 0.75;
const COLUMN_RUN_GAP_RATIO = 3.25;
const MIN_SHORT_PROSE_COLUMN_LINES = 3;
const MIN_PROSE_COLUMN_WIDTH_SHARE = 0.18;
const MAX_PROSE_COLUMN_WIDTH_RATIO = 1.25;
// A line of a prose column beside a table runs most of the column's width with several words.
const MIN_PROSE_COLUMN_LINE_LENGTH = 40;
const MIN_PROSE_COLUMN_FILL_SHARE = 0.75;
const MIN_PROSE_GUTTER_WIDTH_SHARE = 0.015;
const MAX_ROW_BASELINE_OFFSET_RATIO = 0.15;
const MIN_ROW_ALIGNED_LINE_SHARE = 0.8;
const WRAPPED_CELL_GAP_MULTIPLIER = 1.8;
const MAX_UNFORCED_BREAK_SHARE = 0.34;
const MAX_SPANNER_LINES = 2;
const MAX_HEADER_LINES_ABOVE = 3;
const HEADER_ABOVE_LINE_GAP_RATIO = 2.5;
// A bracketed caption ("< Social networks and loneliness >") or a units note ("(단위: %)", "Unit: USD") names the table, not a column.
const TITLE_OR_UNIT_LINE_PATTERN =
	/^(?:[<〈《［[].*[>〉》］\]]|\(?\s*(?:단위|単位|单位|units?)\s*[:：].*)$/iu;
const MIN_HANGING_LABEL_LENGTH = 30;
const BRACKET_WRAP_SHARE = 0.6;
const MIN_DATA_ROWS_ABOVE_NEW_HEADER = 2;
const NEW_HEADER_GAP_RATIO = 1.3;
const PERIOD_HEADER_PATTERN =
	/^(?:(?:19|20)\d{2}(?:[-–/]\d{2,4})?|\d{1,2}[-./]\d{1,2}[-./]\d{2,4})$/u;
const CENTERED_SPANNER_TOLERANCE_RATIO = 0.2;
const UNFORCED_BREAK_SLACK_RATIO = 1;
const OPEN_LABEL_END_PATTERN =
	/(?:[,;:(\[/&+\-–—]|\s(?:and|or|of|the|in|for|to|with|by|from|on|at|a|an|as|per|than|vs\.?))$/iu;
// Lines of one left-aligned label start within a fraction of a glyph of each other, while an outdent moves a whole indent step.
const LABEL_INDENT_TOLERANCE_RATIO = 0.3;
const SECTION_LABEL_END_PATTERN = /[:：]$/;
const MIN_ROW_GROUP_ROW_STARTS = 2;
const MIN_LABELLED_GROUP_ROWS_BELOW_LABEL = 2;
const MIN_LABELLED_GROUP_VALUE_COLUMNS = 2;
// Title case capitalizes a title's last word, so only a lowercase connective shows the line stops mid-phrase; "Plan A" or "Hold On" is a complete title.
const TITLE_LINE_ENDING_MID_PHRASE =
	/(?:\b(?:a|an|and|as|at|by|for|from|in|into|of|on|or|the|to|via|with)|[:,\-–—])$/;
// Chinese and Japanese write no spaces between words, so a line wrapped between two of their characters joins without one; Korean spaces its words like Latin text.
const UNSPACED_SCRIPT_CHARACTER_CLASS =
	'[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u3000-\\u303f\\uff00-\\uffef]';
const ENDS_IN_UNSPACED_SCRIPT = new RegExp(
	`${UNSPACED_SCRIPT_CHARACTER_CLASS}$`,
	'u'
);
const STARTS_IN_UNSPACED_SCRIPT = new RegExp(
	`^${UNSPACED_SCRIPT_CHARACTER_CLASS}`,
	'u'
);
// Baselines closer than a glyph height would overlap if they were separate rows, so they belong to one row.
const SAME_ROW_LINE_GAP_RATIO = 0.85;
// Margin so near-equal gaps keep the historical attach-to-previous-row behavior.
const LEADING_CELL_GAP_RATIO = 0.9;
const CENTERED_CELL_SYMMETRY_TOLERANCE = 0.25;
const STACK_ALIGNMENT_RATIO = 0.15;
const STACK_ANCHOR_REACH_RATIO = 2;
const STACK_NEIGHBORHOOD_RATIO = 4;
// Baseline offsets from a rule in glyph heights: a numerator clears its bar by a descender where an underline cuts through it, and a denominator or radicand hangs about one glyph below.
const STACK_MIN_RISE_ABOVE_RULE = 0.16;
const STACK_MAX_RISE_ABOVE_RULE = 0.8;
const STACK_MIN_DROP_BELOW_RULE = 0.6;
const STACK_MAX_DROP_BELOW_RULE = 1.2;
const STACK_GATE_MIN_RISE = 0.25;
// Lines of prose sit at least a glyph height apart, so only stacked math puts text this close above and below a baseline.
const STACK_GATE_MAX_RISE = 0.9;
const AXIS_NUMBER_PATTERN = /^[−-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;
const AXIS_ALIGNMENT_RATIO = 0.5;
const MIN_AXIS_SEED_TICKS = 3;
const AXIS_STEP_TOLERANCE_RATIO = 0.01;
const AXIS_PITCH_TOLERANCE_RATIO = 0.1;
const MAX_TABLE_HEADER_LINES = 4;
const MAX_TABLE_SECTION_LABELS_BELOW_HEADER = 2;
const LEAD_IN_LABEL_PITCH_RATIO = 1.5;
const MAX_CONSECUTIVE_SECTION_ROWS = 2;
const HEADER_LINE_GAP_RATIO = 1.5;
// Group labels often sit a little higher, over a rule above the sub-headers they head.
const GROUP_LABEL_LINE_GAP_RATIO = 2;
const HEADER_TO_BODY_GAP_RATIO = 0.9;
const GROUP_LABEL_MAX_WORD_GAP_RATIO = 0.5;
// A run one sub-header longer or shorter than the group shifts its center by half a pitch.
const GROUP_LABEL_MAX_OFFSET_DIFFERENCE_PITCH_RATIO = 0.25;
const MAX_TABLE_HEADER_CELL_LENGTH = 50;
const MIN_BODY_ROWS_TO_DROP_HEADER_ONLY_BAND = 3;
// Header cells are words, symbols, or the years, fiscal periods and dates columns are named after; any other number is data.
const TABLE_HEADER_CELL_PATTERN =
	/\p{L}|^\D*$|^(?:19|20)\d{2}(?:[-–/]\d{2,4})?$|^\d{1,2}[-./]\d{1,2}[-./]\d{2,4}$/u;
const LABEL_NUMBER_PATTERN = /^\d{1,2}$/;
// Amounts, percentages and change figures, with the currency signs and dashes tables print beside or instead of them.
const VALUE_CELL_PATTERN = /^[\p{N}\p{Sc}\s.,%()+\-–—−]+$/u;
const CURRENCY_SIGN_PATTERN = /^\p{Sc}$/u;
const ENDS_IN_CURRENCY_SIGN_PATTERN = /\p{Sc}\s*$/u;
const STARTS_WITH_CURRENCY_SIGN_PATTERN = /^\p{Sc}/u;
const GLUED_TRAILING_CURRENCY_SIGN_PATTERN = /^(.*\S)\s*(\p{Sc})\s*$/u;

// The pattern alone also accepts a bare dash or currency sign, which marks a missing figure rather than one.
export const isValueCell = (text: string): boolean =>
	VALUE_CELL_PATTERN.test(text) && /\p{N}/u.test(text);
const VALUE_TOKEN_PATTERN = /^[\p{N}\p{Sc}.,%()+\-–—−]+$/u;
// A gap this wide between two values is wider than any kerning inside one number.
const MIN_VALUE_GAP_RATIO = 0.15;
const DIGIT_GROUP_LEAD_PATTERN = /(?:^|\s)[(\-–—−]?\p{Sc}?\d{1,3}$/u;
const DIGIT_GROUP_PATTERN = /^\d{3}(?:[.,]\d+)?[-−)]?(?:\s|$)/u;
const LONE_PLACEHOLDER_PATTERN = /^(?:[-–—−]|n\/a)$/iu;
const RANGE_DASH_PATTERN = /^[-–]$/u;
const FOOTNOTE_MARKER_MAX_HEIGHT_RATIO = 0.8;
const PARENTHESIZED_LAST_TOKEN_PATTERN = /(?:^|\s)\(\S*$/;
// Four leader dots: three are an ellipsis.
const LEADER_RUN_END_PATTERN = /(?:[.·…]\s?){3}[.·…]$/u;
// Matches only the last four dots before the value: a lazy prefix with an open-ended run rescans every dot from every start, quadratic on a dots-only run.
const LEADER_THEN_VALUE_PATTERN = /((?:[.·…]\s?){3}[.·…])\s*(?=[^\s.·…])/u;

const isPdfControlCharacter = (character: string): boolean => {
	const code = character.charCodeAt(0);
	return (
		code <= 8 ||
		code === 11 ||
		code === 12 ||
		(code >= 14 && code <= 31) ||
		code === 127
	);
};

// Tatweel only stretches Arabic letters for justification, so dropping it keeps words searchable ("الأمــم" reads as "الأمم").
const normalizePdfItemText = (text: string): string => {
	if (!PDF_NORMALIZED_CHARACTER_PATTERN.test(text)) return text;
	return Array.from(text, (character) =>
		isPdfControlCharacter(character) ? ' ' : character
	)
		.join('')
		.replaceAll(ARABIC_TATWEEL, String());
};

const ARABIC_TATWEEL = '\u0640';
const PDF_NORMALIZED_CHARACTER_PATTERN = /[\p{Cc}\u0640]/u;

const toScript = (text: string, map: Record<string, string>): string | null => {
	let out = '';
	for (const char of text) {
		const mapped = map[char];
		if (mapped === undefined) return null;
		out += mapped;
	}
	return out;
};

const renderSuperscript = (text: string): string =>
	toScript(text, SUPERSCRIPT_MAP) ?? `^${text.trim()}`;

const renderSubscript = (text: string): string =>
	toScript(text, SUBSCRIPT_MAP) ?? `_${text.trim()}`;

const groupIntoLines = (items: PdfLayoutItem[]): PdfLine[] => {
	const sorted = items
		.filter(isContentItem)
		.toSorted((a, b) => b.y - a.y);
	const lines: PdfLine[] = [];

	for (const item of sorted) {
		const current = lines[lines.length - 1];
		const tolerance = current
			? Math.max(current.baseHeight, item.height) * 0.6
			: item.height * 0.6;
		if (current && Math.abs(item.y - current.baseY) <= tolerance) {
			current.items.push(item);
			if (item.height > current.baseHeight) {
				current.baseHeight = item.height;
				current.baseY = item.y;
			}
			if (item.x < current.minX) current.minX = item.x;
		} else {
			lines.push({
				baseY: item.y,
				baseHeight: item.height,
				minX: item.x,
				items: [item],
			});
		}
	}

	for (const line of lines) {
		line.items.sort((a, b) => a.x - b.x);
		line.baseY = measureBaselineY(line);
	}
	for (const [index, line] of lines.entries()) {
		for (const [column, item] of line.items.entries()) {
			const next = line.items[column + 1];
			if (
				!next ||
				!ENDS_IN_CURRENCY_SIGN_PATTERN.test(item.text) ||
				!isAmountText(item.text)
			)
				continue;
			if (hasMatchingPrefix(lines, index, item, next)) {
				line.currencyPrefixes ??= new Set();
				line.currencyPrefixes.add(item);
			}
		}
	}
	return lines;
};

// A sign printed inside a price belongs to it unless a nearby row prefixes the next column with that sign.
const hasMatchingPrefix = (
	lines: PdfLine[],
	index: number,
	item: PdfLayoutItem,
	next: PdfLayoutItem
): boolean => {
	const sign = item.text.trim().at(-1);
	const line = lines[index];
	for (const nearby of lines.slice(Math.max(0, index - 3), index + 4)) {
		if (
			nearby === line ||
			Math.abs(nearby.baseY - line.baseY) >
				line.baseHeight * TABLE_ROW_GAP_MULTIPLIER
		)
			continue;
		const isMatchingPrefix = nearby.items.some((candidate, position) => {
			const amount = nearby.items[position + 1];
			return (
				candidate.text.trim() === sign &&
				candidate.x > item.x &&
				amount !== undefined &&
				isAmountText(amount.text) &&
				Math.abs(amount.x + amount.width - next.x - next.width) <=
					line.baseHeight
			);
		});
		if (isMatchingPrefix) return true;
	}
	return false;
};

// A footnote marker set at full size but raised sorts first and would otherwise become the baseline, pulling the row toward the one above until both merge.
const measureBaselineY = (line: PdfLine): number => {
	const baselineItems = line.items.filter(
		(item) => item.height >= line.baseHeight && item.y === line.baseY
	);
	const isRaisedMarkerBaseline = baselineItems.every((item) =>
		FOOTNOTE_MARKER_ONLY_PATTERN.test(
			normalizePdfItemText(item.text).trim()
		)
	);
	if (!isRaisedMarkerBaseline) return line.baseY;
	const textItemBelow = line.items.find(
		(item) =>
			item.height >= line.baseHeight &&
			item.y < line.baseY &&
			!FOOTNOTE_MARKER_ONLY_PATTERN.test(
				normalizePdfItemText(item.text).trim()
			)
	);
	return textItemBelow?.y ?? line.baseY;
};

const gapBefore = (previous: PdfLayoutItem, item: PdfLayoutItem): number =>
	item.x - (previous.x + previous.width);

const hasSpaceItemBetween = (
	first: PdfLayoutItem,
	second: PdfLayoutItem
): boolean =>
	(first.spaceItemPositionAfter !== undefined &&
		first.spaceItemPositionAfter === second.spaceItemPositionBefore) ||
	(first.spaceItemPositionBefore !== undefined &&
		first.spaceItemPositionBefore === second.spaceItemPositionAfter);

const isRtlItems = (items: PdfLayoutItem[]): boolean => {
	const text = items.map((item) => normalizePdfItemText(item.text)).join('');
	const letterCount = countMatchingCharacters(text, /\p{L}/u);
	const rtlCharacterCount = countMatchingCharacters(
		text,
		RTL_CHARACTER_PATTERN
	);
	return letterCount > 0 && rtlCharacterCount / letterCount >= 0.5;
};

const itemDirection = (item: PdfLayoutItem): ItemDirection => {
	const text = normalizePdfItemText(item.text);
	if (RTL_CHARACTER_PATTERN.test(text)) return 'rtl';
	return /\p{L}/u.test(text) ? 'ltr' : 'neutral';
};

// pdf.js puts each item's characters in logical order, but a line's items sit in visual order: a right-to-left line reads its items from the right, except a run in the other direction (a Latin code in Arabic, an Arabic name in English) that keeps its own order.
const groupItemsInReadingOrder = (
	items: PdfLayoutItem[],
	isRtl: boolean
): PdfLayoutItem[][] => {
	const embeddedSpans = findEmbeddedSpans(items, isRtl);
	const groups: PdfLayoutItem[][] = [];
	for (let index = 0; index < items.length; index += 1) {
		const span = embeddedSpans.find(({ start }) => start === index);
		const group = span
			? items.slice(span.start, span.end + 1)
			: [items[index]];
		groups.push(span && !isRtl ? group.toReversed() : group);
		if (span) index = span.end;
	}
	return isRtl ? groups.toReversed() : groups;
};

// Digits and punctuation between two embedded items belong to the run. In a right-to-left line a Latin run also takes the digits that follow it and the brackets that open and close it in left-to-right order, as in "(A/78/L.1)"; other punctuation at its edges, such as the hyphen in "ה-OECD", reads with the line.
const findEmbeddedSpans = (
	items: PdfLayoutItem[],
	isRtl: boolean
): { start: number; end: number }[] => {
	const baseDirection: ItemDirection = isRtl ? 'rtl' : 'ltr';
	const embeddedDirection: ItemDirection = isRtl ? 'ltr' : 'rtl';
	const directions = items.map(itemDirection);
	const spans: { start: number; end: number }[] = [];
	let runStart = 0;
	while (runStart < items.length) {
		let runEnd = runStart;
		while (runEnd < items.length && directions[runEnd] !== baseDirection)
			runEnd += 1;
		const runDirections = directions.slice(runStart, runEnd);
		const firstOffset = runDirections.indexOf(embeddedDirection);
		if (firstOffset >= 0) {
			const first = runStart + firstOffset;
			const last =
				runStart + runDirections.lastIndexOf(embeddedDirection);
			const itemsBeforeRun = items.slice(runStart, first).toReversed();
			const nonBracketOffset = itemsBeforeRun.findIndex(
				(item) => !isOpeningBracket(item)
			);
			const openingBracketCount =
				nonBracketOffset < 0 ? itemsBeforeRun.length : nonBracketOffset;
			const start = isRtl ? first - openingBracketCount : first;
			const trailingOffset = isRtl
				? items
						.slice(last + 1, runEnd)
						.findLastIndex((item) =>
							/\d|^[)\]}]+$/.test(item.text.trim())
						)
				: -1;
			spans.push({ start, end: last + trailingOffset + 1 });
		}
		runStart = runEnd + 1;
	}
	return spans;
};

const isOpeningBracket = (item: PdfLayoutItem): boolean =>
	/^[([{]+$/.test(item.text.trim());

const boxGap = (
	left: Pick<PdfLayoutItem, 'x' | 'width'>,
	right: Pick<PdfLayoutItem, 'x' | 'width'>
): number =>
	Math.max(right.x - (left.x + left.width), left.x - (right.x + right.width));

const measureGroupGap = (
	previousGroup: PdfLayoutItem[] | undefined,
	group: PdfLayoutItem[]
): number =>
	previousGroup ? boxGap(boxAround(previousGroup), boxAround(group)) : 0;

// Groups meet at their visual edges, so the space pdf.js wrote between them can sit next to any item of the previous group.
const hasSpaceItemBetweenGroups = (
	previousGroup: PdfLayoutItem[] | undefined,
	group: PdfLayoutItem[]
): boolean =>
	previousGroup !== undefined &&
	previousGroup.some((previousItem) =>
		group.some((item) => hasSpaceItemBetween(previousItem, item))
	);

const boxAround = (
	items: PdfLayoutItem[]
): Pick<PdfLayoutItem, 'x' | 'width'> => {
	const x = Math.min(...items.map((item) => item.x));
	const endX = Math.max(...items.map((item) => item.x + item.width));
	return { x, width: endX - x };
};

const MAX_SCRIPT_RUN_LENGTH = 6;

// Kerning lets neighbors touch by a sliver, so the overlap has to exceed a type height, or half of a word narrower than that.
const overlapsPreviousHorizontally = (
	previous: PdfLayoutItem,
	item: PdfLayoutItem
): boolean =>
	Math.min(previous.x + previous.width, item.x + item.width) -
		Math.max(previous.x, item.x) >
	Math.min(previous.height, item.height, previous.width / 2, item.width / 2); // Footnote references come as lists ("15,16", "∗ †") that the PDF spaces like words.
const FOOTNOTE_MARKER_LIST_PATTERN = /^[\d,*∗†‡§¶]+$/u;

// A word space scales with the type it sits in, so small text beside a large heading or number is measured by its own size, not the line's largest.
const wordGapThreshold = (
	previous: PdfLayoutItem,
	item: PdfLayoutItem,
	baseHeight: number
): number => {
	const typeHeight = Math.min(previous.height, item.height);
	return (typeHeight > 0 ? typeHeight : baseHeight) * WORD_GAP_HEIGHT_RATIO;
};

const WORD_GAP_HEIGHT_RATIO = 0.25;

const renderItems = (
	items: PdfLayoutItem[],
	baseHeight: number,
	baseY: number
): string => {
	let out = '';
	let previous: PdfLayoutItem | null = null;
	let scriptRun: {
		kind: 'super' | 'sub';
		text: string;
		isSpacedFromText: boolean;
	} | null = null;
	// pdf.js can split a folded raised phrase around the large word it folds over, so that word waits until the phrase ends.
	let foldedBaselineTexts: string[] = [];
	let lastFoldedItem: PdfLayoutItem | null = null;
	let isWordHeldSincePrevious = false;
	const groups = groupItemsInReadingOrder(items, isRtlItems(items));
	const orderedItems = groups.flatMap((group, groupIndex) =>
		group.map((item, index) => ({
			item,
			gap:
				index === 0
					? measureGroupGap(groups[groupIndex - 1], group)
					: boxGap(group[index - 1], item),
			hasSpaceItemFromPreviousGroup:
				index === 0 &&
				hasSpaceItemBetweenGroups(groups[groupIndex - 1], group),
		}))
	);

	// A raised or lowered run longer than a marker or an exponent is smaller text set beside larger text (a form's caption beside its big number), so it reads as words with their spaces.
	const flushScript = () => {
		if (!scriptRun) return;
		const compactText = scriptRun.text.replace(/\s+/g, String());
		const isMarkerOrExponent =
			compactText.length <= MAX_SCRIPT_RUN_LENGTH &&
			(!/\s/.test(scriptRun.text.trim()) ||
				FOOTNOTE_MARKER_LIST_PATTERN.test(compactText));
		if (isMarkerOrExponent) {
			out +=
				scriptRun.kind === 'super'
					? renderSuperscript(compactText)
					: renderSubscript(compactText);
		} else {
			const hasLeadingSpace = /^\s/.test(scriptRun.text);
			if (
				out.length > 0 &&
				!out.endsWith(' ') &&
				(scriptRun.isSpacedFromText || hasLeadingSpace)
			)
				out += ' ';
			out += scriptRun.text.trimStart();
		}
		scriptRun = null;
		for (const foldedText of foldedBaselineTexts) {
			if (out.length > 0 && !out.endsWith(' ')) out += ' ';
			out += foldedText;
		}
		foldedBaselineTexts = [];
		lastFoldedItem = null;
	};

	for (const { item, gap, hasSpaceItemFromPreviousGroup } of orderedItems) {
		const itemText = normalizePdfItemText(item.text);
		if (itemText.trim() === '') continue;
		const isSmall = item.height > 0 && item.height <= baseHeight * 0.8;
		const isSuper = isSmall && item.y > baseY + baseHeight * 0.18;
		const isSub = isSmall && item.y < baseY - baseHeight * 0.04;
		// A raised item past the held-back word, not folded under it, follows that word (its footnote marker), so the phrase and the word are written first.
		const isPastFoldedWord =
			(isSuper || isSub) &&
			lastFoldedItem !== null &&
			!overlapsPreviousHorizontally(lastFoldedItem, item);
		if (isPastFoldedWord) {
			previous = lastFoldedItem;
			flushScript();
		}

		// Words of one visual line sit side by side, so a raised or lowered item overlapping its neighbor is the next visual line folded into this one, in either reading direction; so is the first raised piece after a held-back word it overlaps.
		const isNextVisualLine =
			((isSuper || isSub || scriptRun !== null) &&
				previous !== null &&
				overlapsPreviousHorizontally(previous, item)) ||
			(isWordHeldSincePrevious &&
				lastFoldedItem !== null &&
				overlapsPreviousHorizontally(lastFoldedItem, item));
		// A word held back under a folded phrase sits between that phrase's pieces in reading order, so the next piece measures its gap from the piece before it.
		const gapFromPrevious =
			(foldedBaselineTexts.length > 0 || isPastFoldedWord) &&
			previous !== null
				? boxGap(previous, item)
				: gap;
		const isSpacedFromPrevious =
			previous !== null &&
			(hasSpaceItemBetween(previous, item) ||
				hasSpaceItemFromPreviousGroup ||
				isNextVisualLine ||
				gapFromPrevious > wordGapThreshold(previous, item, baseHeight));
		if (isSuper || isSub) {
			const kind = isSuper ? 'super' : 'sub';
			if (scriptRun && scriptRun.kind === kind) {
				scriptRun.text += isSpacedFromPrevious
					? ` ${itemText}`
					: itemText;
			} else {
				flushScript();
				scriptRun = {
					kind,
					text: itemText,
					isSpacedFromText: isSpacedFromPrevious,
				};
			}
			previous = item;
			isWordHeldSincePrevious = false;
			continue;
		}

		// pdf.js can also split the held-back word itself, and its next piece touches the last piece instead of folding under the phrase.
		const isFoldedWordPiece =
			lastFoldedItem !== null &&
			!hasSpaceItemBetween(lastFoldedItem, item) &&
			boxGap(lastFoldedItem, item) <=
				wordGapThreshold(lastFoldedItem, item, baseHeight);
		if (scriptRun !== null && (isNextVisualLine || isFoldedWordPiece)) {
			foldedBaselineTexts = isFoldedWordPiece
				? [
						...foldedBaselineTexts.slice(0, -1),
						`${foldedBaselineTexts.at(-1)}${itemText}`,
					]
				: [...foldedBaselineTexts, itemText];
			lastFoldedItem = item;
			isWordHeldSincePrevious = true;
			continue;
		}
		flushScript();
		if (
			previous &&
			out.length > 0 &&
			!out.endsWith(' ') &&
			itemText !== ' ' &&
			// The space pdf.js writes between differently styled runs (an italic case name, a bold term) is often narrower than the gap test.
			isSpacedFromPrevious
		) {
			out += ' ';
		}
		out += itemText;
		previous = item;
	}

	flushScript();
	return out.replace(/[ \t]{2,}/g, ' ').trim();
};

const renderLineText = (line: PdfLine): string =>
	renderItems(line.items, line.baseHeight, line.baseY);

const isHorizontalItem = (item: PdfLayoutItem): boolean => {
	const normalizedRotation = Math.atan2(
		Math.sin(item.rotation),
		Math.cos(item.rotation)
	);
	return Math.abs(normalizedRotation) <= HORIZONTAL_ROTATION_TOLERANCE;
};

const usesVerticalCjkText = (items: PdfLayoutItem[]): boolean => {
	let horizontalTextLength = 0;
	let rotatedCjkCharacters = 0;
	for (const item of items) {
		const text = normalizePdfItemText(item.text).trim();
		if (!text) continue;
		if (isHorizontalItem(item)) horizontalTextLength += text.length;
		else
			rotatedCjkCharacters += countMatchingCharacters(
				text,
				CJK_CHARACTER_PATTERN
			);
	}
	return (
		rotatedCjkCharacters >= 4 && rotatedCjkCharacters > horizontalTextLength
	);
};

// A landscape table printed sideways on a portrait page sets nearly all its text a quarter turn from upright; turning the page the same way lets its lines and columns group like an upright page's.
const turnPageUpright = (
	page: PdfLayoutPage,
	turns?: Map<number, PdfPageTurn>
): PdfLayoutPage => {
	if (usesVerticalCjkText(page.items)) return page;
	const textLengthByTurn = [0, 0, 0, 0];
	let totalTextLength = 0;
	for (const item of page.items) {
		const textLength = normalizePdfItemText(item.text).trim().length;
		totalTextLength += textLength;
		const turns = quarterTurnsOf(item);
		if (turns !== null) textLengthByTurn[turns] += textLength;
	}
	const dominantTurn = textLengthByTurn.indexOf(
		Math.max(...textLengthByTurn)
	);
	const isTurnedPage =
		dominantTurn !== 0 &&
		textLengthByTurn[dominantTurn] >=
			totalTextLength * MIN_TURNED_TEXT_SHARE;
	if (!isTurnedPage) return page;
	const angle = (dominantTurn * Math.PI) / 2;
	const cos = Math.round(Math.cos(angle));
	const sin = Math.round(Math.sin(angle));
	const turnPoint = (x: number, y: number) => ({
		x: x * cos + y * sin,
		y: y * cos - x * sin,
	});
	const corners = [turnPoint(0, 0), turnPoint(page.width, page.height)];
	const offsetX = -Math.min(...corners.map((corner) => corner.x));
	const offsetY = -Math.min(...corners.map((corner) => corner.y));
	const isQuarterTurn = dominantTurn % 2 === 1;
	turns?.set(page.pageNumber, {
		cos,
		sin,
		offsetX,
		offsetY,
	});
	return {
		...page,
		width: isQuarterTurn ? page.height : page.width,
		height: isQuarterTurn ? page.width : page.height,
		horizontalRules: isQuarterTurn
			? page.verticalRules?.map((rule) => {
					const start = turnPoint(rule.x, rule.y);
					const end = turnPoint(rule.x, rule.y + rule.height);
					return {
						x: Math.min(start.x, end.x) + offsetX,
						y: start.y + offsetY,
						width: rule.height,
					};
				})
			: page.horizontalRules?.map((rule) => {
					const start = turnPoint(rule.x, rule.y);
					const end = turnPoint(rule.x + rule.width, rule.y);
					return {
						x: Math.min(start.x, end.x) + offsetX,
						y: start.y + offsetY,
						width: rule.width,
					};
				}),
		verticalRules: isQuarterTurn
			? page.horizontalRules?.map((rule) => {
					const start = turnPoint(rule.x, rule.y);
					const end = turnPoint(rule.x + rule.width, rule.y);
					return {
						x: start.x + offsetX,
						y: Math.min(start.y, end.y) + offsetY,
						height: rule.width,
					};
				})
			: page.verticalRules?.map((rule) => {
					const start = turnPoint(rule.x, rule.y);
					const end = turnPoint(rule.x, rule.y + rule.height);
					return {
						x: start.x + offsetX,
						y: Math.min(start.y, end.y) + offsetY,
						height: rule.height,
					};
				}),
		items: page.items.map((item) => {
			const turned = turnPoint(item.x, item.y);
			return {
				...item,
				x: turned.x + offsetX,
				y: turned.y + offsetY,
				rotation: item.rotation - angle,
			};
		}),
	};
};

// Diagonal text (angled axis labels, watermarks) sits at no quarter turn, so it never decides which way a page is turned.
const quarterTurnsOf = (item: PdfLayoutItem): number | null => {
	const quarterTurns = Math.round(item.rotation / (Math.PI / 2));
	const offset = Math.abs(item.rotation - (quarterTurns * Math.PI) / 2);
	if (offset > HORIZONTAL_ROTATION_TOLERANCE) return null;
	return ((quarterTurns % 4) + 4) % 4;
};

const readablePageItems = (items: PdfLayoutItem[]): PdfLayoutItem[] =>
	usesVerticalCjkText(items) ? items : items.filter(isHorizontalItem);

const dominantTextHeight = (items: PdfLayoutItem[]): number => {
	const weightedHeights = new Map<number, number>();
	for (const item of items) {
		const textLength = normalizePdfItemText(item.text).trim().length;
		if (!textLength || item.height <= 0) continue;
		const bucket = Math.round(item.height * 2) / 2;
		weightedHeights.set(
			bucket,
			(weightedHeights.get(bucket) ?? 0) + textLength
		);
	}
	let dominantHeight = 10;
	let dominantWeight = 0;
	for (const [height, weight] of weightedHeights) {
		if (weight > dominantWeight) {
			dominantHeight = height;
			dominantWeight = weight;
		}
	}
	return dominantHeight;
};

const geometricHeadingLevel = (
	line: PdfLine,
	bodyHeight: number,
	pageNumber: number,
	documentTitleHeight: number | null
): number | null => {
	const text = renderLineText(line);
	const primaryText = line.items
		.filter((item) => item.height >= line.baseHeight * 0.85)
		.map((item) => item.text)
		.join('');
	if (
		!text ||
		text.length > 160 ||
		(text.match(/\p{L}/gu) ?? []).length < 3 ||
		(primaryText.match(/\p{L}/gu) ?? []).length < 3 ||
		/@/.test(text) ||
		/[.!?]$/.test(text)
	)
		return null;
	const sizeRatio = line.baseHeight / bodyHeight;
	if (
		pageNumber === 1 &&
		documentTitleHeight !== null &&
		documentTitleHeight >= bodyHeight * 1.3 &&
		line.baseHeight >= documentTitleHeight * 0.95
	)
		return 1;
	if (sizeRatio >= 1.3) return 2;
	return null;
};

const renderProseLine = (
	line: PdfLine,
	bodyHeight: number,
	pageNumber: number,
	documentTitleHeight: number | null
): string => {
	const text = renderLineText(line);
	const bullet = text.match(PDF_BULLET_PATTERN);
	if (bullet) return `- ${bullet[2]}`;
	const headingLevel = geometricHeadingLevel(
		line,
		bodyHeight,
		pageNumber,
		documentTitleHeight
	);
	return headingLevel ? `${'#'.repeat(headingLevel)} ${text}` : text;
};

const lineCells = new WeakMap<PdfLine, Cell[]>();
const wideGapLineCells = new WeakMap<PdfLine, Cell[]>();

// Page columns are read from wide gaps only: close values and dot leaders split table cells, but a run of values crossing a gutter still crosses it.
const splitAtWideGaps = (line: PdfLine): Cell[] => {
	const cached = wideGapLineCells.get(line);
	if (cached) return cached;
	const content = line.items.filter((item) => item.text.trim() !== '');
	const cells = splitItemsIntoCells(
		content,
		line,
		(previous, item) => gapBefore(previous, item) > COLUMN_GAP,
		false
	);
	wideGapLineCells.set(line, cells);
	return cells;
};

// Drop whitespace-only items: pdf.js emits one wide space glyph across a column gap, masking it.
const splitIntoCells = (line: PdfLine): Cell[] => {
	const cached = lineCells.get(line);
	if (cached) return cached;
	const content = line.items
		.filter((item) => item.text.trim() !== '')
		.flatMap(splitItemAfterLeader);
	const shouldPrefixCurrency = printsCurrencyPrefixes(content, line);
	const cellItems = shouldPrefixCurrency
		? content.flatMap(detachTrailingCurrencySign)
		: content;
	const prefixCurrencySigns = new Set(
		shouldPrefixCurrency
			? cellItems.filter((item, index) =>
					isCurrencySignBeforeValue(item, cellItems[index + 1])
				)
			: []
	);
	// A sign prefixes the amount on its right even when set closer to the amount on its left, so it starts a cell after an amount or a gap wider than a word space; in prose it stays in its sentence.
	const isPrefixCurrencyBoundary = (
		previous: PdfLayoutItem,
		item: PdfLayoutItem
	): boolean =>
		prefixCurrencySigns.has(item) &&
		(isValueText(previous.text) ||
			gapBefore(previous, item) >
				line.baseHeight * MIN_ALIGNED_COLUMN_GAP_RATIO);
	const isColumnBoundary = (
		previous: PdfLayoutItem,
		item: PdfLayoutItem
	): boolean =>
		isPrefixCurrencyBoundary(previous, item) ||
		gapBefore(previous, item) > COLUMN_GAP ||
		(LEADER_RUN_END_PATTERN.test(previous.text.trim()) &&
			isValueRunText(item.text));
	const hasColumnBoundary = cellItems.some(
		(item, index) =>
			index > 0 && isColumnBoundary(cellItems[index - 1], item)
	);
	// Only a line that already has columns splits close values apart, so prose quoting numbers stays one cell.
	if (!hasColumnBoundary) return splitAtWideGaps(line);
	// A run touching its neighbour with no space between is part of a word broken across runs ("67" "." "5 68" "." "0"), so its own spaces do not separate whole values.
	const isGlued = (
		previous: PdfLayoutItem | undefined,
		item: PdfLayoutItem | undefined
	): boolean =>
		previous !== undefined &&
		item !== undefined &&
		gapBefore(previous, item) < line.baseHeight * MIN_VALUE_GAP_RATIO &&
		!hasSpaceItemBetween(previous, item);
	const splitContent = cellItems.flatMap((item, index) =>
		isGlued(cellItems[index - 1], item) ||
		isGlued(item, cellItems[index + 1])
			? [item]
			: splitItemAtValueBreaks(item)
	);
	const cells = splitItemsIntoCells(
		splitContent,
		line,
		(previous, item) =>
			isColumnBoundary(previous, item) ||
			isValueBreak(previous, item, line.baseHeight),
		shouldPrefixCurrency
	);
	lineCells.set(line, cells);
	return cells;
};

// One amount with a sign after it and no amount for that sign to prefix shows the row prints its signs as suffixes.
const printsCurrencyPrefixes = (
	content: PdfLayoutItem[],
	line: PdfLine
): boolean =>
	!isRtlItems(content) &&
	!content.some((item, index) => hasCurrencySuffixAt(content, index, line));

const hasCurrencySuffixAt = (
	content: PdfLayoutItem[],
	index: number,
	line: PdfLine
): boolean => {
	const item = content[index];
	if (!isValueText(item.text)) return false;
	const isGluedSign = ENDS_IN_CURRENCY_SIGN_PATTERN.test(item.text);
	if (isGluedSign && !line.currencyPrefixes?.has(item)) return true;
	const signIndex = isGluedSign ? index : index + 1;
	const sign = content[signIndex];
	const isSign =
		isGluedSign ||
		(sign !== undefined && CURRENCY_SIGN_PATTERN.test(sign.text.trim()));
	return isSign && !isAmountAfterSign(sign, content[signIndex + 1], line);
};

// A footnote marker, a word set a word space after the sign, or an amount with its own sign is not an amount the sign prefixes.
const isAmountAfterSign = (
	sign: PdfLayoutItem,
	next: PdfLayoutItem | undefined,
	line: PdfLine
): boolean =>
	next !== undefined &&
	isAmountText(next.text) &&
	!STARTS_WITH_CURRENCY_SIGN_PATTERN.test(next.text.trim()) &&
	gapBefore(sign, next) > line.baseHeight * MIN_WORD_GAP_RATIO;

const isValueText = (text: string): boolean => {
	const trimmedText = text.trim();
	const hasDigit = /\p{N}/u.test(trimmedText);
	const isDashPlaceholder = /^[-–—−]$/u.test(trimmedText);
	return (
		VALUE_CELL_PATTERN.test(trimmedText) && (hasDigit || isDashPlaceholder)
	);
};

// A percentage or a dash is never a sum of money, so it cannot be the amount a sign glued after a value moves to.
const isAmountText = (text: string): boolean =>
	isValueText(text) && /\p{N}/u.test(text) && !text.includes('%');

const isCurrencySignBeforeValue = (
	item: PdfLayoutItem,
	next: PdfLayoutItem | undefined
): boolean =>
	CURRENCY_SIGN_PATTERN.test(item.text.trim()) &&
	next !== undefined &&
	isValueText(next.text);

// pdf.js can glue the next column's currency sign onto the end of the previous amount (`(3,350) $`), so the sign is cut off at its estimated x to prefix the amount on its right.
const detachTrailingCurrencySign = (item: PdfLayoutItem): PdfLayoutItem[] => {
	const match = GLUED_TRAILING_CURRENCY_SIGN_PATTERN.exec(item.text);
	if (!match || !isValueText(match[1])) return [item];
	const [, valuePart, signText] = match;
	const valueText = valuePart.trim();
	const characterWidth = item.width / item.text.length;
	const signIndex = item.text.lastIndexOf(signText);
	const sign = {
		...item,
		text: signText,
		x: item.x + characterWidth * signIndex,
		width: characterWidth * signText.length,
	};
	return [
		{ ...item, text: valueText, width: characterWidth * valuePart.length },
		sign,
	];
};

const isValueToken = (token: string): boolean =>
	VALUE_TOKEN_PATTERN.test(token) && /\p{N}/u.test(token);

const isValueRunText = (text: string): boolean => {
	const tokens = text.trim().split(/\s+/);
	return tokens.every(isValueToken);
};

// A dash or n/a stands in for a missing value as a cell of its own, but between numbers inside one run it is a range ("2019 - 2020").
const isValueCellText = (text: string): boolean =>
	isValueRunText(text) || LONE_PLACEHOLDER_PATTERN.test(text.trim());

// "1 234" and "12 345" set digit groups apart with a thin space; a three-digit token after a bare integer continues it.
const isDigitGroupContinuation = (left: string, right: string): boolean =>
	DIGIT_GROUP_LEAD_PATTERN.test(left) && DIGIT_GROUP_PATTERN.test(right);

const isValueBreak = (
	previous: PdfLayoutItem,
	item: PdfLayoutItem,
	glyphHeight: number
): boolean => {
	if (!isValueCellText(previous.text) || !isValueCellText(item.text))
		return false;
	// A raised footnote marker ("12.3¹") belongs to the value it follows.
	const isFootnoteMarker =
		item.height <= glyphHeight * FOOTNOTE_MARKER_MAX_HEIGHT_RATIO &&
		FOOTNOTE_MARKER_ONLY_PATTERN.test(item.text.trim());
	if (isFootnoteMarker) return false;
	const gap = gapBefore(previous, item);
	const isSpaced =
		gap >= glyphHeight * MIN_VALUE_GAP_RATIO ||
		hasSpaceItemBetween(previous, item);
	const leftText = previous.text.trim();
	const rightText = item.text.trim();
	const isDigitGroup =
		gap < glyphHeight * MIN_ALIGNED_COLUMN_GAP_RATIO &&
		isDigitGroupContinuation(leftText, rightText);
	const isCompanionValue =
		gap < glyphHeight * MIN_ALIGNED_COLUMN_GAP_RATIO &&
		isValueCompanion(leftText, rightText);
	return isSpaced && !isDigitGroup && !isCompanionValue;
};

// A parenthesized value right after an unparenthesized one ("2529 (97)", "204 (100)") reports its spread or share, and a value ending in a comma continues a list ("74.5, 56.5"); a parenthesized negative in its own column sits a column gap away.
const isValueCompanion = (left: string, right: string): boolean => {
	const isSpreadAfterValue =
		right.startsWith('(') && !PARENTHESIZED_LAST_TOKEN_PATTERN.test(left);
	return isSpreadAfterValue || left.endsWith(',');
};

const sliceItem = (
	item: PdfLayoutItem,
	start: number,
	end: number
): PdfLayoutItem => {
	const characterWidth = item.width / item.text.length;
	return {
		...item,
		text: item.text.slice(start, end),
		x: item.x + start * characterWidth,
		width: (end - start) * characterWidth,
	};
};

// The end of a dot leader is where its value starts, so pdf.js writing both in one run still leaves two cells.
const splitItemAfterLeader = (item: PdfLayoutItem): PdfLayoutItem[] => {
	const match = LEADER_THEN_VALUE_PATTERN.exec(item.text);
	if (!match) return [item];
	const valueStart = match.index + match[0].length;
	if (!isValueRunText(item.text.slice(valueStart))) return [item];
	return [
		sliceItem(item, 0, match.index + match[1].length),
		sliceItem(item, valueStart, item.text.length),
	];
};

// Approximate positions from character offsets: one run holds no glyph positions, and these slices only become separate cells.
const splitItemAtValueBreaks = (item: PdfLayoutItem): PdfLayoutItem[] => {
	const tokens = [...item.text.matchAll(/\S+/g)];
	const isValueRun =
		tokens.length >= 2 && tokens.every((token) => isValueToken(token[0]));
	if (!isValueRun) return [item];
	const breakIndices = tokens.flatMap((token, index) =>
		index > 0 && isWholeValueBreak(tokens[index - 1][0], token[0])
			? [index]
			: []
	);
	const pieceStarts = [0, ...breakIndices];
	return pieceStarts.map((tokenIndex, pieceIndex) => {
		const lastToken =
			tokens[(pieceStarts[pieceIndex + 1] ?? tokens.length) - 1];
		return sliceItem(
			item,
			tokens[tokenIndex].index,
			lastToken.index + lastToken[0].length
		);
	});
};

const isWholeValueBreak = (left: string, right: string): boolean =>
	!isDigitGroupContinuation(left, right) && !isValueCompanion(left, right);

const splitItemsIntoCells = (
	items: PdfLayoutItem[],
	line: PdfLine,
	isCellBoundary: (previous: PdfLayoutItem, item: PdfLayoutItem) => boolean,
	shouldPrefixCurrency: boolean
): Cell[] => {
	const groupStarts = items.flatMap((item, index) =>
		index === 0 || isCellBoundary(items[index - 1], item) ? [index] : []
	);
	const boundaryGroups = groupStarts.map((start, groupIndex) =>
		items.slice(start, groupStarts[groupIndex + 1])
	);
	const groups = shouldPrefixCurrency
		? joinCurrencySignsToValues(boundaryGroups)
		: boundaryGroups;
	return groups.flatMap((group) => {
		const text = renderItems(group, line.baseHeight, line.baseY).trim();
		const last = group[group.length - 1];
		const itemGaps = group
			.slice(1)
			.map((item, index) => gapBefore(group[index], item));
		// An accounting sign hangs at the left edge of its column, so a prefixed amount's column is placed by the amount.
		const isCurrencyPrefixed =
			group.length > 1 &&
			CURRENCY_SIGN_PATTERN.test(group[0].text.trim());
		return text
			? [
					{
						startX: isCurrencyPrefixed ? group[1].x : group[0].x,
						endX: last.x + last.width,
						text,
						widestItemGap: Math.max(0, ...itemGaps),
						items: group,
					},
				]
			: [];
	});
};

// Accounting tables print the currency sign at the left of its column, a column gap away from the amount it prefixes.
const joinCurrencySignsToValues = (
	groups: PdfLayoutItem[][]
): PdfLayoutItem[][] => {
	const joinedGroups: PdfLayoutItem[][] = [];
	for (const group of groups) {
		const previous = joinedGroups.at(-1);
		const isAfterCurrencySign =
			previous !== undefined &&
			CURRENCY_SIGN_PATTERN.test(joinItemTexts(previous)) &&
			isValueText(joinItemTexts(group));
		if (isAfterCurrencySign) previous.push(...group);
		else joinedGroups.push(group);
	}
	return joinedGroups;
};

const joinItemTexts = (items: PdfLayoutItem[]): string =>
	items
		.map((item) => item.text)
		.join(' ')
		.trim();

const isCurrencySignCell = (cell: Cell): boolean =>
	CURRENCY_SIGN_PATTERN.test(cell.text);

// A table set tighter than COLUMN_GAP (a line number beside its label, narrow headers over narrow columns) still leaves its column gaps empty on every row, while a wide word space inside one cell lines up with no gap on the rows around it.
const splitAtAlignedColumnGaps = (
	lines: PdfLine[],
	perLineCells: Cell[][]
): Cell[][] => {
	const lineGaps = lines.map((line, lineIndex) =>
		measureItemGaps(
			perLineCells[lineIndex].flatMap((cell) => cell.items),
			line.baseHeight * MIN_WORD_GAP_RATIO
		)
	);
	const rowIndices = perLineCells.flatMap((cells, lineIndex) =>
		cells.length >= 2 ? [lineIndex] : []
	);
	return perLineCells.map((cells, lineIndex) => {
		if (cells.length === 0) return cells;
		const line = lines[lineIndex];
		const otherRowGaps = rowIndices
			.filter((rowIndex) => rowIndex !== lineIndex)
			.map((rowIndex) => lineGaps[rowIndex]);
		const isAlignedColumnGap = (
			previous: PdfLayoutItem,
			item: PdfLayoutItem
		): boolean => {
			const gap = { start: previous.x + previous.width, end: item.x };
			const isBesideLeader = [previous, item].some((neighbor) =>
				LEADER_DOTS_PATTERN.test(neighbor.text)
			);
			const isAfterBullet = PDF_BULLET_CELL_PATTERN.test(
				previous.text.trim()
			);
			return (
				!isBesideLeader &&
				!isAfterBullet &&
				gap.end - gap.start >=
					line.baseHeight * MIN_ALIGNED_COLUMN_GAP_RATIO &&
				countRowsSharingGap(gap, otherRowGaps, line.baseHeight) * 2 >=
					Math.max(
						otherRowGaps.length,
						MIN_ROWS_SHARING_COLUMN_GAP * 2
					)
			);
		};
		const shouldPrefixCurrency = printsCurrencyPrefixes(
			cells.flatMap((cell) => cell.items),
			line
		);
		return cells.flatMap((cell) =>
			isRtlItems(cell.items)
				? [cell]
				: splitItemsIntoCells(
						cell.items,
						line,
						isAlignedColumnGap,
						shouldPrefixCurrency
					)
		);
	});
};

const measureItemGaps = (
	items: PdfLayoutItem[],
	minGapWidth: number
): ColumnBand[] =>
	items.slice(1).flatMap((item, index) => {
		const previous = items[index];
		const gap = { start: previous.x + previous.width, end: item.x };
		return gap.end - gap.start >= minGapWidth ? [gap] : [];
	});

// Left-aligned columns start their text at one x and right-aligned columns end it at one x, so one edge of a shared gap lines up across rows.
const countRowsSharingGap = (
	gap: ColumnBand,
	otherRowGaps: ColumnBand[][],
	glyphHeight: number
): number => {
	const tolerance = glyphHeight * COLUMN_GAP_EDGE_TOLERANCE_RATIO;
	return otherRowGaps.filter((rowGaps) =>
		rowGaps.some((other) => {
			const overlap =
				Math.min(other.end, gap.end) - Math.max(other.start, gap.start);
			const isOverlapping = overlap * 2 >= gap.end - gap.start;
			const isEdgeAligned =
				Math.abs(other.start - gap.start) <= tolerance ||
				Math.abs(other.end - gap.end) <= tolerance;
			// Short labels over right-aligned values leave a wide gap above the values' narrow one.
			const isNested = other.start >= gap.start && other.end <= gap.end;
			return (isOverlapping && isEdgeAligned) || isNested;
		})
	).length;
};

// Interval-merge x-ranges so left-aligned headers still align to centered/right-aligned data cells; a currency sign left alone belongs to the amount beside it, never to a column of its own.
const buildColumnBands = (rows: Cell[][]): ColumnBand[] => {
	const multiCellRows = rows
		.map((cells) => cells.filter((cell) => !isCurrencySignCell(cell)))
		.filter((cells) => cells.length >= 2);
	const medianCellCount =
		measureMedian(multiCellRows.map((cells) => cells.length)) ?? 2;
	const bandDefiningRows = multiCellRows.filter(
		(cells) => cells.length >= medianCellCount
	);
	const valueCells = bandDefiningRows
		.flat()
		.filter((cell) => isValueRunText(cell.text));
	const intervals = bandDefiningRows
		.flatMap((cells, rowIndex) =>
			measureRowCellIntervals(cells, rowIndex, valueCells)
		)
		.toSorted((a, b) => a.start - b.start);
	const overlappingBands = mergeBandIntervals(
		intervals,
		(last, interval) => interval.start < last.end
	);
	// Right-aligned columns of wide negative values sit under COLUMN_BAND_MERGE_GAP apart, and a value can sit a point after its label's dot leader, so bands only close that gap when no row has a value or leader cell in both; text starting where a label column ends (a list item's body) still joins it.
	const bands = mergeBandIntervals(
		overlappingBands,
		(last, band) =>
			band.start <= last.end + COLUMN_BAND_MERGE_GAP &&
			!hasSharedSeparatedRow(band, last)
	);
	return bands.map(({ start, end }) => ({ start, end }));
};

const hasSharedSeparatedRow = (
	first: RowColumnBand,
	second: RowColumnBand
): boolean =>
	[...first.separatedRowIndices].some((rowIndex) =>
		second.separatedRowIndices.has(rowIndex)
	);

const measureRowCellIntervals = (
	cells: Cell[],
	rowIndex: number,
	valueCells: Cell[]
): RowColumnBand[] =>
	cells.map((cell, index) => ({
		start: cell.startX,
		end: cell.endX,
		separatedRowIndices: new Set(
			isSeparatedCell(cell) && !isRangePart(cells, index, valueCells)
				? [rowIndex]
				: []
		),
	}));

// "2019" "-" "2020" set as separate runs split like three values, so only other rows keep a range's columns apart. An em dash, or a dash where another row has a value, is a placeholder in a column of its own.
const isRangePart = (
	cells: Cell[],
	index: number,
	valueCells: Cell[]
): boolean =>
	[index - 1, index, index + 1].some((dashIndex) =>
		isRangeDash(cells, dashIndex, valueCells)
	);

const isRangeDash = (
	cells: Cell[],
	index: number,
	valueCells: Cell[]
): boolean => {
	const dash = cells[index];
	const isBetweenValues =
		index > 0 &&
		index < cells.length - 1 &&
		RANGE_DASH_PATTERN.test(dash.text) &&
		isValueRunText(cells[index - 1].text) &&
		isValueRunText(cells[index + 1].text);
	if (!isBetweenValues) return false;
	const isInValueColumn = valueCells.some(
		(other) => other.startX < dash.endX && other.endX > dash.startX
	);
	return !isInValueColumn;
};

const isSeparatedCell = (cell: Cell): boolean =>
	isValueCellText(cell.text) || LEADER_RUN_END_PATTERN.test(cell.text.trim());

const mergeBandIntervals = (
	intervals: RowColumnBand[],
	shouldMerge: (last: RowColumnBand, interval: RowColumnBand) => boolean
): RowColumnBand[] => {
	const bands: RowColumnBand[] = [];
	for (const interval of intervals) {
		const last = bands.at(-1);
		if (last && shouldMerge(last, interval)) {
			last.end = Math.max(last.end, interval.end);
			last.separatedRowIndices = new Set([
				...last.separatedRowIndices,
				...interval.separatedRowIndices,
			]);
		} else {
			bands.push({ ...interval });
		}
	}
	return bands;
};

const columnForCell = (
	cell: Pick<Cell, 'startX' | 'endX'>,
	bands: ColumnBand[]
): number => {
	const center = cellCenter(cell);
	let best = 0;
	let bestDistance = Infinity;
	bands.forEach((band, index) => {
		const bandCenter = (band.start + band.end) / 2;
		const distance =
			center >= band.start && center <= band.end
				? 0
				: Math.abs(center - bandCenter);
		if (distance < bestDistance) {
			bestDistance = distance;
			best = index;
		}
	});
	return best;
};

const tableColumnAlignment = (left: PdfLine, right: PdfLine): number => {
	const leftCenters = splitIntoCells(left).map(cellCenter);
	const rightCenters = splitIntoCells(right).map(cellCenter);
	if (!leftCenters.length || !rightCenters.length) return Infinity;
	const closestDistances = rightCenters
		.map((center) =>
			Math.min(
				...leftCenters.map((candidate) => Math.abs(center - candidate))
			)
		)
		.toSorted((a, b) => a - b)
		.slice(0, Math.min(leftCenters.length, rightCenters.length));
	return (
		closestDistances.reduce((sum, distance) => sum + distance, 0) /
		closestDistances.length
	);
};

// Header lines absorbed from above the table stay out of the column bands, which the body's rows already define.
const buildTableRows = (
	lines: PdfLine[],
	absorbedHeaderLineCount: number,
	shouldSplitAlignedGaps: boolean,
	horizontalRules: PdfLayoutRule[] | undefined
): string[][] | null => {
	// Narrow gaps only refine the columns of what the wide gaps already show is a table.
	if (
		shouldSplitAlignedGaps &&
		buildTableRows(lines, absorbedHeaderLineCount, false, undefined) ===
			null
	)
		return null;
	// Cells split at wide gaps, close values and dot leaders, before narrow aligned gaps refine them.
	const tableCells = lines.map(splitIntoCells);
	const perLineCells = shouldSplitAlignedGaps
		? splitAtAlignedColumnGaps(lines, tableCells)
		: tableCells;
	const multiColumnRows = perLineCells.filter((cells) => cells.length >= 2);
	if (multiColumnRows.length < 2) return null;
	const multiColumnLines = lines.filter(
		(line) => splitIntoCells(line).length >= 2
	);
	const hasAlignedRows = multiColumnLines.some(
		(line, index) =>
			multiColumnLines[index + 1] !== undefined &&
			tableColumnAlignment(line, multiColumnLines[index + 1]) <= 24
	);
	if (!hasAlignedRows) return null;
	if (
		multiColumnRows.every((cells) =>
			PDF_BULLET_CELL_PATTERN.test(cells[0].text)
		)
	)
		return null;

	const headerLineCount = countTableHeaderLines(
		lines,
		perLineCells,
		tableCells,
		absorbedHeaderLineCount
	);
	const candidateBands = buildColumnBands(
		perLineCells.slice(absorbedHeaderLineCount)
	);
	const bands = dropHeaderOnlyBands(
		candidateBands,
		perLineCells.slice(0, headerLineCount),
		perLineCells.slice(headerLineCount)
	);
	if (bands.length < 2) return null;

	const emptyRow = Array.from<string>({ length: bands.length }).fill('');
	const mergeCellsIntoRowText = (row: string[], cells: Cell[]): string[] =>
		cells.reduce((mergedRow, cell) => {
			const column = columnForCell(cell, bands);
			const existingText = mergedRow[column];
			const mergedText = existingText
				? `${existingText} ${cell.text}`
				: cell.text;
			return mergedRow.with(column, mergedText);
		}, row);
	// Remember which cells went into each row.
	const mergeCellsIntoRow = (row: string[], cells: Cell[]): string[] => {
		const merged = mergeCellsIntoRowText(row, cells);
		gridExportRowCells.set(merged, [
			...(gridExportRowCells.get(row) ?? []),
			...cells.map((cell) => ({
				columns: [columnForCell(cell, bands)],
				cell,
				lineIndex: -1,
			})),
		]);
		return merged;
	};

	const hasCenteredCellEvidence = hasVerticallyCenteredCells(
		lines,
		perLineCells
	);
	// Labels broken by hand after every row ("Una/BA" over its coordinates) break unforced on most rows, while section labels open only a few.
	const unforcedBreakCount = perLineCells.filter(
		(cells, lineIndex) =>
			lineIndex >= headerLineCount &&
			cells.length === 1 &&
			isUnforcedLabelBreak(lines, perLineCells, bands, lineIndex)
	).length;
	const multiCellLineCount = perLineCells.filter(
		(cells) => cells.length >= 2
	).length;
	const hasFewUnforcedBreaks =
		unforcedBreakCount <= multiCellLineCount * MAX_UNFORCED_BREAK_SHARE;
	const buildGapRows = (lineIndices: number[]): string[][] => {
		const rows: string[][] = [];
		let leadingCells: Cell[] = [];
		for (const lineIndex of lineIndices) {
			const cells = perLineCells[lineIndex];
			if (
				cells.length === 1 &&
				lineIndex >= headerLineCount &&
				isHangingLabelLine(
					lines,
					perLineCells,
					bands,
					lineIndex,
					leadingCells[0]?.startX ?? cells[0].startX
				)
			) {
				leadingCells = [...leadingCells, ...cells];
				continue;
			}
			if (
				isLeadingWrappedCell(
					lines,
					perLineCells,
					lineIndex,
					hasCenteredCellEvidence
				)
			) {
				leadingCells = [...leadingCells, ...cells];
				continue;
			}
			const previousLine = lines[lineIndex - 1];
			const currentLine = lines[lineIndex];
			const hasLeadingCells = leadingCells.length > 0;
			if (cells.length === 1 && rows.length > 0 && !hasLeadingCells) {
				const isWrappedCell =
					previousLine !== undefined &&
					previousLine.baseY - currentLine.baseY <=
						previousLine.baseHeight * WRAPPED_CELL_GAP_MULTIPLIER &&
					!isSectionRowStart({
						lines,
						perLineCells,
						bands,
						lineIndex,
					}) &&
					!(
						hasFewUnforcedBreaks &&
						isUnforcedLabelBreak(lines, perLineCells, bands, lineIndex)
					);
				if (isWrappedCell) {
					rows[rows.length - 1] = mergeCellsIntoRow(
						rows[rows.length - 1],
						cells
					);
				} else {
					rows.push(mergeCellsIntoRow(emptyRow, cells));
				}
				continue;
			}
			if (
				rows.length > 0 &&
				!hasLeadingCells &&
				(isWrappedCellsLine(lines, perLineCells, bands, lineIndex) ||
					isBracketWrapLine(lines, perLineCells, bands, lineIndex))
			) {
				rows[rows.length - 1] = mergeCellsIntoRow(
					rows[rows.length - 1],
					cells
				);
				continue;
			}
			const isOverlappingPreviousRow =
				rows.length > 0 &&
				!hasLeadingCells &&
				previousLine !== undefined &&
				previousLine.baseY - currentLine.baseY <
					Math.min(previousLine.baseHeight, currentLine.baseHeight) *
						SAME_ROW_LINE_GAP_RATIO;
			const rowCells = [...leadingCells, ...cells];
			leadingCells = [];
			if (isOverlappingPreviousRow) {
				rows[rows.length - 1] = mergeCellsIntoRow(
					rows[rows.length - 1],
					rowCells
				);
			} else {
				rows.push(mergeCellsIntoRow(emptyRow, rowCells));
			}
		}
		if (leadingCells.length > 0) {
			rows.push(mergeCellsIntoRow(emptyRow, leadingCells));
		}
		return rows;
	};
	const findBandColumn = (cell: Cell): number => columnForCell(cell, bands);
	const buildRowBandRows = (lineIndices: number[]): string[][] => {
		const isRowGroup = isRowGroupBand(
			lineIndices.map((lineIndex) => perLineCells[lineIndex]),
			findBandColumn,
			bands.length
		);
		const bandCells = lineIndices.flatMap(
			(lineIndex) => perLineCells[lineIndex]
		);
		return isRowGroup
			? buildGapRows(lineIndices)
			: [mergeCellsIntoRow(emptyRow, bandCells)];
	};
	const bodyLineIndices = perLineCells.flatMap((cells, lineIndex) =>
		lineIndex >= headerLineCount && cells.length > 0 ? [lineIndex] : []
	);
	const lineIndicesByRowBand = groupLinesBetweenRules(
		lines,
		bodyLineIndices,
		listSpanningRuleYs(lines, horizontalRules)
	);
	const hasUndetectedHeaderBand =
		lineIndicesByRowBand !== null &&
		headerLineCount === 0 &&
		!lineIndicesByRowBand[0].some((lineIndex) =>
			isTableDataLine(perLineCells[lineIndex])
		);
	// Without a detected header, a first band with no data is the header: it stacks rather than wraps, and the rule under it sets off the header, not a row, so only the bands below it show row rules.
	const headerBandRows = hasUndetectedHeaderBand
		? buildGapRows(lineIndicesByRowBand[0])
		: [];
	const bodyRowBands = hasUndetectedHeaderBand
		? lineIndicesByRowBand.slice(1)
		: lineIndicesByRowBand;
	const hasRowRules = bodyRowBands !== null && bodyRowBands.length > 1;
	const rows = hasRowRules
		? [...headerBandRows, ...bodyRowBands.flatMap(buildRowBandRows)]
		: buildGapRows(bodyLineIndices);

	const headerRows =
		headerLineCount > 0
			? [
					mergeHeaderLines(
						lines.slice(0, headerLineCount),
						perLineCells.slice(0, headerLineCount),
						bands,
						emptyRow
					),
				]
			: [];
	const tableRows = [...headerRows, ...rows];
	if (tableRows.length < 2) return null;
	const firstLineCells = perLineCells.find((cells) => cells.length > 0);
	// GFM renders the first row as the header, so a table that opens with data gets a blank header instead of data posing as column names.
	const isDataFirst =
		headerLineCount === 0 &&
		firstLineCells !== undefined &&
		isTableDataLine(firstLineCells);
	// Columns stay in visual left-to-right order, as reference parsers write tables; only text inside a cell follows reading order.
	const result = isDataFirst ? [emptyRow, ...tableRows] : tableRows;
	gridExportTables.set(result, {
		kind: 'text',
		bands,
		headerLineCount,
		lines,
	});
	return result;
};

// After a row of amounts, a label line ending in a colon ("% Impact of:") or set out left of that row's label in a left-aligned label column ("Year ended December 31, 2012" under its indented rows) opens a section row; any other line continues the label above, since hand breaks and balanced wrapping split labels anywhere. The label column is the first, so right-to-left tables, whose labels sit last, keep merging their wrapped lines.
const isSectionRowStart = ({
	lines,
	perLineCells,
	bands,
	lineIndex,
}: {
	lines: PdfLine[];
	perLineCells: Cell[][];
	bands: ColumnBand[];
	lineIndex: number;
}): boolean => {
	const [cell] = perLineCells[lineIndex];
	const rowIndex = findNearestMultiCellLineIndex(perLineCells, lineIndex, -1);
	if (rowIndex === null || columnForCell(cell, bands) !== 0) return false;
	const rowCells = perLineCells[rowIndex];
	const rowLabelCell = rowCells.find(
		(rowCell) => columnForCell(rowCell, bands) === 0
	);
	const isAmountRowAbove = rowCells.every(
		(rowCell) =>
			rowCell === rowLabelCell || VALUE_CELL_PATTERN.test(rowCell.text)
	);
	if (!isAmountRowAbove) return false;
	if (SECTION_LABEL_END_PATTERN.test(cell.text)) return true;
	if (rowLabelCell === undefined) return false;
	const tolerance =
		lines[lineIndex].baseHeight * LABEL_INDENT_TOLERANCE_RATIO;
	const rowLabelCells = perLineCells
		.filter((cells) => cells.length >= 2)
		.map((cells) => cells[0])
		.filter((labelCell) => columnForCell(labelCell, bands) === 0);
	const isNear = (a: number, b: number): boolean =>
		Math.abs(a - b) <= tolerance;
	const alignedLabelCount = rowLabelCells.filter((labelCell) =>
		rowLabelCells.some(
			(other) =>
				isNear(other.startX, labelCell.startX) &&
				!isNear(other.endX, labelCell.endX)
		)
	).length;
	// Centered labels start wherever their width puts them, while most labels of a left-aligned column share an indent step with a label of another width; centered labels of one width share their start and their end.
	const isLeftAlignedLabelColumn =
		rowLabelCells.length >= 2 &&
		alignedLabelCount * 2 >= rowLabelCells.length;
	return (
		isLeftAlignedLabelColumn &&
		cell.startX < rowLabelCell.startX - tolerance
	);
};

// A row label set with a hanging indent wraps onto indented lines and its figures sit on the last of them, so its first lines open that row; the next label is back at the first line's indent. Section labels over indented rows end in a colon or are short.
const isHangingLabelLine = (
	lines: PdfLine[],
	perLineCells: Cell[][],
	bands: ColumnBand[],
	lineIndex: number,
	labelStartX: number
): boolean => {
	const [cell] = perLineCells[lineIndex];
	if (columnForCell(cell, bands) !== 0) return false;
	const text = cell.text.trim();
	if (SECTION_LABEL_END_PATTERN.test(text)) return false;
	const tolerance = lines[lineIndex].baseHeight * LABEL_INDENT_TOLERANCE_RATIO;
	const isIndented = (startX: number) => startX > labelStartX + tolerance;
	const isNear = (index: number) =>
		lines[index - 1].baseY - lines[index].baseY <=
		lines[index].baseHeight * WRAPPED_CELL_GAP_MULTIPLIER;
	let next = lineIndex + 1;
	while (
		next < perLineCells.length &&
		perLineCells[next].length === 1 &&
		columnForCell(perLineCells[next][0], bands) === 0 &&
		isIndented(perLineCells[next][0].startX) &&
		isNear(next)
	)
		next += 1;
	const rowCells = perLineCells[next];
	if (rowCells === undefined || rowCells.length < 2 || !isNear(next))
		return false;
	const [rowLabel] = rowCells;
	if (columnForCell(rowLabel, bands) !== 0 || !isIndented(rowLabel.startX))
		return false;
	const isWrapLike =
		text.length >= MIN_HANGING_LABEL_LENGTH ||
		OPEN_LABEL_END_PATTERN.test(text) ||
		/^\p{Ll}/u.test(rowLabel.text) ||
		isIndented(cell.startX);
	if (!isWrapLike) return false;
	const nextLine = perLineCells[next + 1];
	return (
		nextLine === undefined ||
		nextLine.length === 0 ||
		columnForCell(nextLine[0], bands) !== 0 ||
		!isIndented(nextLine[0].startX)
	);
};

const countOpenBrackets = (text: string): number =>
	(text.match(/[([]/g)?.length ?? 0) - (text.match(/[)\]]/g)?.length ?? 0);

// Values with their intervals wrap inside their cells ("0.75 (0.44–" over "1.29)"): a line most of whose cells close a bracket left open in the cell above, or open one that the cell below closes under a bare figure, goes on that row.
const isBracketWrapLine = (
	lines: PdfLine[],
	perLineCells: Cell[][],
	bands: ColumnBand[],
	lineIndex: number
): boolean => {
	const cells = perLineCells[lineIndex];
	const aboveCells = perLineCells[lineIndex - 1];
	if (cells.length < 2 || aboveCells === undefined) return false;
	if (
		lines[lineIndex - 1].baseY - lines[lineIndex].baseY >
		lines[lineIndex].baseHeight * WRAPPED_CELL_GAP_MULTIPLIER
	)
		return false;
	const inColumn = (lineCells: Cell[] | undefined, column: number) =>
		lineCells?.find((cell) => columnForCell(cell, bands) === column);
	const wrapCount = cells.filter((cell) => {
		const column = columnForCell(cell, bands);
		const above = inColumn(aboveCells, column);
		if (above === undefined) return false;
		const closesAbove =
			countOpenBrackets(above.text) > 0 &&
			countOpenBrackets(above.text + cell.text) === 0;
		const below = inColumn(perLineCells[lineIndex + 1], column);
		const opensForBelow =
			/^[([]/.test(cell.text.trim()) &&
			countOpenBrackets(cell.text) > 0 &&
			below !== undefined &&
			countOpenBrackets(cell.text + below.text) === 0 &&
			countOpenBrackets(above.text) === 0 &&
			/^[-+−–]?[\d.,]+%?$/.test(above.text.trim());
		return closesAbove || opensForBelow;
	}).length;
	return wrapCount >= 2 && wrapCount >= cells.length * BRACKET_WRAP_SHARE;
};

// A line with no row label whose every cell goes on from a cell on the line just above that was full (its next word would not have fit the column) holds the wrapped ends of that row's cells, not a row of its own.
const isWrappedCellsLine = (
	lines: PdfLine[],
	perLineCells: Cell[][],
	bands: ColumnBand[],
	lineIndex: number
): boolean => {
	const cells = perLineCells[lineIndex];
	const aboveCells = perLineCells[lineIndex - 1];
	if (cells.length < 2 || aboveCells === undefined) return false;
	const line = lines[lineIndex];
	const lineAbove = lines[lineIndex - 1];
	if (
		lineAbove.baseY - line.baseY >
		line.baseHeight * WRAPPED_CELL_GAP_MULTIPLIER
	)
		return false;
	if (cells.some((cell) => columnForCell(cell, bands) === 0)) return false;
	// A column can grow up to the next column (less a gap); the last one up to its widest cell.
	const columnEnds = new Map<number, number>();
	const columnStarts = new Map<number, number>();
	for (const lineCells of perLineCells)
		for (const cell of lineCells) {
			const column = columnForCell(cell, bands);
			columnEnds.set(
				column,
				Math.max(columnEnds.get(column) ?? -Infinity, cell.endX)
			);
			columnStarts.set(
				column,
				Math.min(columnStarts.get(column) ?? Infinity, cell.startX)
			);
		}
	const roomEnd = (column: number): number => {
		const nextStart = columnStarts.get(column + 1);
		return Math.max(
			columnEnds.get(column) ?? -Infinity,
			nextStart === undefined ? -Infinity : nextStart - line.baseHeight * 2
		);
	};
	return cells.every((cell) => {
		const column = columnForCell(cell, bands);
		const above = aboveCells.find(
			(aboveCell) => columnForCell(aboveCell, bands) === column
		);
		if (above === undefined || VALUE_CELL_PATTERN.test(cell.text))
			return false;
		// One word under one word is the next value of a narrow column ("Forward" / "Reverse") unless it reads on in lowercase.
		if (
			!/\S\s+\S/.test(above.text.trim()) &&
			!/\S\s+\S/.test(cell.text.trim()) &&
			!/^\p{Ll}/u.test(cell.text.trim())
		)
			return false;
		const firstWord = cell.text.trim().split(/\s+/)[0] ?? '';
		const charWidth =
			(cell.endX - cell.startX) / Math.max(1, cell.text.trim().length);
		return (
			above.endX + line.baseHeight * 0.25 + firstWord.length * charWidth >
			roomEnd(column)
		);
	});
};

// Most labels of a left-aligned column share an indent step with a label of another width; centered labels of one width share their start and their end.
const hasLeftAlignedLabelColumn = (
	lines: PdfLine[],
	perLineCells: Cell[][],
	bands: ColumnBand[],
	lineIndex: number
): boolean => {
	const tolerance =
		lines[lineIndex].baseHeight * LABEL_INDENT_TOLERANCE_RATIO;
	const rowLabelCells = perLineCells
		.filter((cells) => cells.length >= 2)
		.map((cells) => cells[0])
		.filter((labelCell) => columnForCell(labelCell, bands) === 0);
	const isNear = (a: number, b: number): boolean =>
		Math.abs(a - b) <= tolerance;
	const alignedLabelCount = rowLabelCells.filter((labelCell) =>
		rowLabelCells.some(
			(other) =>
				isNear(other.startX, labelCell.startX) &&
				!isNear(other.endX, labelCell.endX)
		)
	).length;
	return (
		rowLabelCells.length >= 2 &&
		alignedLabelCount * 2 >= rowLabelCells.length
	);
};

// A wrapped label only breaks when its next word no longer fits the label column, so a label line whose first word would have fit after the label on the line above (starting at the same left edge) is a row of its own, such as a section label after a short row label.
const isUnforcedLabelBreak = (
	lines: PdfLine[],
	perLineCells: Cell[][],
	bands: ColumnBand[],
	lineIndex: number
): boolean => {
	const [cell] = perLineCells[lineIndex];
	if (columnForCell(cell, bands) !== 0) return false;
	const above = perLineCells[lineIndex - 1]?.find(
		(aboveCell) => columnForCell(aboveCell, bands) === 0
	);
	if (above === undefined) return false;
	// A label left open ("period,", "Revenue from") continues on the next line.
	if (OPEN_LABEL_END_PATTERN.test(above.text.trim())) return false;
	const tolerance =
		lines[lineIndex].baseHeight * LABEL_INDENT_TOLERANCE_RATIO;
	// A left-aligned label never wraps out to the left of where it started.
	if (cell.startX < above.startX - tolerance)
		return hasLeftAlignedLabelColumn(lines, perLineCells, bands, lineIndex);
	if (Math.abs(above.startX - cell.startX) > tolerance) return false;
	const columnEnd = Math.max(
		...perLineCells.flatMap((cells) =>
			cells
				.filter((other) => columnForCell(other, bands) === 0)
				.map((other) => other.endX)
		)
	);
	const firstWord = cell.text.trim().split(/\s+/)[0] ?? '';
	const charWidth =
		(cell.endX - cell.startX) / Math.max(1, cell.text.trim().length);
	const spaceWidth = lines[lineIndex].baseHeight * 0.25;
	// Glyph widths vary, so the word must fit with an em to spare.
	return (
		above.endX +
			spaceWidth +
			firstWord.length * charWidth +
			lines[lineIndex].baseHeight * UNFORCED_BREAK_SLACK_RATIO <
		columnEnd
	);
};

const isTableDataLine = (cells: Cell[]): boolean =>
	cells.some((cell) => !TABLE_HEADER_CELL_PATTERN.test(cell.text));

const isTableHeaderLine = (cells: Cell[]): boolean =>
	cells.length > 0 &&
	!isTableDataLine(cells) &&
	cells.every((cell) => cell.text.length <= MAX_TABLE_HEADER_CELL_LENGTH);

// Splitting at narrow aligned gaps can cut a label's number into a cell of its own ("Alpha" | "2"), so the table's first line stays a header when the wide gaps already split it into header cells, every number it cut off is a short label number and it is spaced unlike the rows below; a body row's value ("Run" | "84") never opens the table.
const countStackedHeaderLines = (
	lines: PdfLine[],
	perLineCells: Cell[][],
	startIndex: number,
	wideGapCells: Cell[][] = perLineCells
): number => {
	const isHeaderLineAt = (lineIndex: number): boolean =>
		isTableHeaderLine(perLineCells[lineIndex]) ||
		(lineIndex === 0 &&
			isSpacedUnlikeRowsBelow(lines) &&
			wideGapCells[lineIndex].length >= 2 &&
			isTableHeaderLine(wideGapCells[lineIndex]) &&
			perLineCells[lineIndex]
				.filter((cell) => !TABLE_HEADER_CELL_PATTERN.test(cell.text))
				.every((cell) => LABEL_NUMBER_PATTERN.test(cell.text)));
	let count = 0;
	while (
		count < MAX_TABLE_HEADER_LINES &&
		startIndex + count < lines.length &&
		isHeaderLineAt(startIndex + count)
	) {
		const line = lines[startIndex + count];
		const lineAbove = lines[startIndex + count - 1];
		const gapRatio =
			count > 0 &&
			isGroupLabelLineOver(
				perLineCells[startIndex + count - 1],
				perLineCells[startIndex + count],
				lineAbove
			)
				? GROUP_LABEL_LINE_GAP_RATIO
				: HEADER_LINE_GAP_RATIO;
		const isStackedOnLineAbove =
			count === 0 ||
			lineAbove.baseY - line.baseY <= line.baseHeight * gapRatio;
		if (!isStackedOnLineAbove) break;
		count += 1;
	}
	return count;
};

// A first line set off from every gap between the rows below (tighter, as a wrapped header, or wider) is not a body row; a body row's gap matches one of theirs even when a row label wraps.
const isSpacedUnlikeRowsBelow = (lines: PdfLine[]): boolean => {
	if (lines.length < 3) return false;
	const gapBelowFirstLine = lines[0].baseY - lines[1].baseY;
	const rowGaps = measureLineGaps(lines.slice(1));
	const isWiderThanEveryRowGap =
		gapBelowFirstLine > Math.max(...rowGaps) * 1.1;
	const isTighterThanEveryRowGap =
		gapBelowFirstLine < Math.min(...rowGaps) * 0.9;
	return isWiderThanEveryRowGap || isTighterThanEveryRowGap;
};

// A wrapped header stacks tighter than the body's rows and needs data beneath it, unless the caller already found it set apart above the body.
const countTableHeaderLines = (
	lines: PdfLine[],
	perLineCells: Cell[][],
	wideGapCells: Cell[][],
	absorbedHeaderLineCount: number
): number => {
	const headerLineCount = countStackedHeaderLines(
		lines,
		perLineCells,
		0,
		wideGapCells
	);
	const firstBodyLine = lines[headerLineCount];
	if (headerLineCount === 0 || firstBodyLine === undefined) return 0;
	const firstBodyRowCells = perLineCells
		.slice(headerLineCount)
		.find((cells) => cells.length >= 2);
	const isDataBelowHeader =
		firstBodyRowCells !== undefined &&
		(isTableDataLine(firstBodyRowCells) ||
			headerLineCount === absorbedHeaderLineCount);
	const headerLineGaps = measureLineGaps(lines.slice(0, headerLineCount));
	const widestHeaderLineGap = Math.max(0, ...headerLineGaps);
	const gapBelowHeader =
		lines[headerLineCount - 1].baseY - firstBodyLine.baseY;
	const isHeaderStackedTighterThanBody =
		widestHeaderLineGap < gapBelowHeader * HEADER_TO_BODY_GAP_RATIO;
	return isDataBelowHeader && isHeaderStackedTighterThanBody
		? headerLineCount
		: 0;
};

// A centered header wider than its column forms a band of its own that no data cell falls in; a short body may just leave a real column blank, and so does a header-only band whose label would land on a column already headed.
const dropHeaderOnlyBands = (
	bands: ColumnBand[],
	headerLineCells: Cell[][],
	bodyLineCells: Cell[][]
): ColumnBand[] => {
	const bodyRowCount = bodyLineCells.filter(
		(cells) => cells.length >= 2
	).length;
	if (bodyRowCount < MIN_BODY_ROWS_TO_DROP_HEADER_ONLY_BAND) return bands;
	const bodyColumns = new Set(
		bodyLineCells.flat().map((cell) => columnForCell(cell, bands))
	);
	const bodyBands = bands.filter((_, index) => bodyColumns.has(index));
	const headerCells = headerLineCells.flat();
	const headedBodyBands = new Set(
		headerCells
			.filter((cell) => bodyColumns.has(columnForCell(cell, bands)))
			.map((cell) => columnForCell(cell, bodyBands))
	);
	const blankColumns = new Set(
		headerCells
			.filter((cell) =>
				headedBodyBands.has(columnForCell(cell, bodyBands))
			)
			.map((cell) => columnForCell(cell, bands))
	);
	return bands.filter(
		(_, index) => bodyColumns.has(index) || blankColumns.has(index)
	);
};

// A group label above other header lines spans the columns whose centers it covers ("Three Months Ended" over two dates), so each of them carries it. Labels of neighbouring columns set too close to split into cells are spaced wider than words of one label.
const mergeHeaderLines = (
	headerLines: PdfLine[],
	headerLineCells: Cell[][],
	bands: ColumnBand[],
	emptyRow: string[]
): string[] => {
	const lastLineIndex = headerLineCells.length - 1;
	const placedCells = headerLineCells.flatMap((cells, lineIndex) =>
		placeHeaderCells(
			cells,
			headerLines[lineIndex],
			lineIndex < lastLineIndex ? headerLineCells[lineIndex + 1] : null,
			bands
		)
	);
	const uniquePlacedCells = placedCells.filter(
		(placed, index) =>
			placedCells.findIndex(
				({ column, text }) =>
					column === placed.column && text === placed.text
			) === index
	);
	const headerRow = uniquePlacedCells.reduce(
		(row, { column, text }) =>
			row.with(column, row[column] ? `${row[column]} ${text}` : text),
		emptyRow
	);
	// Each header cell with every column it was placed in and its header line.
	gridExportRowCells.set(
		headerRow,
		headerLineCells.flatMap((cells, lineIndex) =>
			cells.map((cell) => ({
				columns: [
					...new Set(
						placedCells
							.filter((placed) => placed.cell === cell)
							.map((placed) => placed.column)
					),
				],
				cell,
				lineIndex,
			}))
		)
	);
	return headerRow;
};

const placeHeaderCells = (
	cells: Cell[],
	line: PdfLine,
	subHeaderCells: Cell[] | null,
	bands: ColumnBand[]
): { column: number; text: string; cell: Cell }[] => {
	const maxGroupLabelWordGap =
		line.baseHeight * GROUP_LABEL_MAX_WORD_GAP_RATIO;
	const groupLabels =
		subHeaderCells === null
			? []
			: cells.filter(
					(cell) => cell.widestItemGap <= maxGroupLabelWordGap
				);
	const groupLabelSpans =
		subHeaderCells === null
			? new Map<Cell, Cell[]>()
			: spanGroupLabelsOverSubHeaders(groupLabels, subHeaderCells);
	return cells.flatMap((cell) => {
		const ownSpannedColumns = groupLabels.includes(cell)
			? findSpannedColumns(cell, bands)
			: [];
		const subHeaderColumns = (groupLabelSpans.get(cell) ?? []).map(
			(subHeader) => columnForCell(subHeader, bands)
		);
		const spannedColumns = [
			...new Set([
				...ownSpannedColumns,
				...subHeaderColumns,
				...findCenteredValueColumns(cells, cell, subHeaderCells, bands),
			]),
		];
		const columns =
			spannedColumns.length >= 2
				? spannedColumns
				: [columnForCell(cell, bands)];
		return columns.map((column) => ({ column, text: cell.text, cell }));
	});
};

// A lone label centered over every value column's sub-header ("Year Ended December 31," over the years) heads them all.
const findCenteredValueColumns = (
	cells: Cell[],
	cell: Cell,
	subHeaderCells: Cell[] | null,
	bands: ColumnBand[]
): number[] => {
	if (cells.length !== 1 || subHeaderCells === null) return [];
	const valueHeaders = subHeaderCells.filter(
		(subHeader) => columnForCell(subHeader, bands) > 0
	);
	if (valueHeaders.length < 2) return [];
	const start = Math.min(...valueHeaders.map((subHeader) => subHeader.startX));
	const end = Math.max(...valueHeaders.map((subHeader) => subHeader.endX));
	if (cell.startX < start - (end - start) * 0.25) return [];
	return Math.abs(cellCenter(cell) - (start + end) / 2) <=
		(end - start) * CENTERED_SPANNER_TOLERANCE_RATIO
		? valueHeaders.map((subHeader) => columnForCell(subHeader, bands))
		: [];
};

const cellCenter = (cell: Pick<Cell, 'startX' | 'endX'>): number =>
	(cell.startX + cell.endX) / 2;

const isGroupLabelLineOver = (
	labelCells: Cell[],
	subHeaderCells: Cell[],
	labelLine: PdfLine
): boolean => {
	const maxGroupLabelWordGap =
		labelLine.baseHeight * GROUP_LABEL_MAX_WORD_GAP_RATIO;
	const labels = labelCells.filter(
		(cell) => cell.widestItemGap <= maxGroupLabelWordGap
	);
	return (
		labels.length === labelCells.length &&
		spanGroupLabelsOverSubHeaders(labels, subHeaderCells).size ===
			labels.length
	);
};

// A short group label centered over wide columns covers few column centers itself, so it reaches halfway to its neighboring labels and heads the sub-headers in that reach when it sits centered over them, which a plain column header beside them does not. Halfway is exact only for groups of equal width, so each label then takes the longest run of sub-headers it sits over as off-center as the others, sub-headers being aligned alike within every group.
const spanGroupLabelsOverSubHeaders = (
	labels: Cell[],
	subHeaderCells: Cell[]
): Map<Cell, Cell[]> => {
	if (labels.length < 2) return new Map();
	const centers = labels.map(cellCenter);
	const halfwayOffsets = labels.flatMap((_, index) => {
		const center = centers[index];
		const halfToPrevious =
			index === 0
				? (centers[index + 1] - center) / 2
				: (center - centers[index - 1]) / 2;
		const halfToNext =
			index === labels.length - 1
				? halfToPrevious
				: (centers[index + 1] - center) / 2;
		const reached = subHeaderCells.filter((cell) => {
			const subCenter = cellCenter(cell);
			return (
				subCenter > center - halfToPrevious &&
				subCenter < center + halfToNext
			);
		});
		const run = measureRunUnderLabel(reached, center);
		return run && run.isCentered ? [run.offset] : [];
	});
	if (halfwayOffsets.length === 0) return new Map();
	// A halfway reach that takes in a neighbor's sub-header yields a second offset half a pitch away that fits the sub-headers as well, so the offset covering most sub-headers wins, then the one nearer centered.
	const candidateSpans = halfwayOffsets.map((groupOffset) => ({
		spans: assignRunsAtOffset(labels, subHeaderCells, groupOffset),
		groupOffset,
	}));
	return candidateSpans.toSorted(
		(a, b) =>
			countSpannedSubHeaders(b.spans) - countSpannedSubHeaders(a.spans) ||
			Math.abs(a.groupOffset) - Math.abs(b.groupOffset)
	)[0].spans;
};

const countSpannedSubHeaders = (spans: Map<Cell, Cell[]>): number =>
	[...spans.values()].reduce((sum, run) => sum + run.length, 0);

// A run that also takes the row header and the next group's first sub-header can sit as centered as the label's own run, so runs are chosen for all labels at once: the most labels heading a run, then the most sub-headers, then each label's longest best-fitting run.
const assignRunsAtOffset = (
	labels: Cell[],
	subHeaderCells: Cell[],
	groupOffset: number
): Map<Cell, Cell[]> => {
	const centers = labels.map(cellCenter);
	const bestRunsFrom = new Map<string, (Cell[] | null)[]>();
	const chooseRuns = (
		labelIndex: number,
		firstFreeIndex: number
	): (Cell[] | null)[] => {
		if (labelIndex === labels.length) return [];
		const memoKey = `${labelIndex}:${firstFreeIndex}`;
		const memoized = bestRunsFrom.get(memoKey);
		if (memoized) return memoized;
		const reachStart =
			labelIndex === 0 ? -Infinity : centers[labelIndex - 1];
		const reachEnd =
			labelIndex === labels.length - 1
				? Infinity
				: centers[labelIndex + 1];
		const reachable = subHeaderCells
			.slice(firstFreeIndex)
			.filter((cell) => {
				const subCenter = cellCenter(cell);
				return subCenter > reachStart && subCenter < reachEnd;
			});
		const runChoices = [
			...findRunsAtOffset(
				reachable,
				centers[labelIndex],
				groupOffset
			).map((run) => [
				run,
				...chooseRuns(
					labelIndex + 1,
					subHeaderCells.indexOf(run[run.length - 1]) + 1
				),
			]),
			[null, ...chooseRuns(labelIndex + 1, firstFreeIndex)],
		];
		const best = runChoices.toSorted(
			(a, b) =>
				countLabeledRuns(b) - countLabeledRuns(a) ||
				countRunCells(b) - countRunCells(a)
		)[0];
		bestRunsFrom.set(memoKey, best);
		return best;
	};
	return new Map(
		chooseRuns(0, 0).flatMap((run, index) =>
			run === null ? [] : [[labels[index], run] as const]
		)
	);
};

const countLabeledRuns = (runs: (Cell[] | null)[]): number =>
	runs.filter((run) => run !== null).length;

const countRunCells = (runs: (Cell[] | null)[]): number =>
	runs.reduce((sum, run) => sum + (run?.length ?? 0), 0);

const measureRunUnderLabel = (
	run: Cell[],
	labelCenter: number
): { offset: number; pitch: number; isCentered: boolean } | null => {
	if (run.length < 2) return null;
	const startX = run[0].startX;
	const endX = run[run.length - 1].endX;
	const pitch = (endX - startX) / (run.length - 1);
	const offset = labelCenter - (startX + endX) / 2;
	const isBetweenOuterSubHeaders =
		labelCenter > cellCenter(run[0]) &&
		labelCenter < cellCenter(run[run.length - 1]);
	return {
		offset,
		pitch,
		isCentered: isBetweenOuterSubHeaders && Math.abs(offset) <= pitch / 2,
	};
};

const findRunsAtOffset = (
	cells: Cell[],
	labelCenter: number,
	groupOffset: number
): Cell[][] => {
	const runs = cells.flatMap((_, start) =>
		Array.from({ length: cells.length - start - 1 }, (_unused, offset) =>
			cells.slice(start, start + offset + 2)
		)
	);
	const matchingRuns = runs.flatMap((run) => {
		const measured = measureRunUnderLabel(run, labelCenter);
		if (measured === null || !measured.isCentered) return [];
		const offsetDifference = Math.abs(measured.offset - groupOffset);
		return offsetDifference <=
			measured.pitch * GROUP_LABEL_MAX_OFFSET_DIFFERENCE_PITCH_RATIO
			? [{ run, offsetDifference }]
			: [];
	});
	return matchingRuns
		.toSorted(
			(a, b) =>
				b.run.length - a.run.length ||
				a.offsetDifference - b.offsetDifference
		)
		.map(({ run }) => run);
};

const findSpannedColumns = (
	span: { startX: number; endX: number },
	bands: ColumnBand[]
): number[] =>
	bands.flatMap((band, index) => {
		const bandCenter = (band.start + band.end) / 2;
		return bandCenter >= span.startX && bandCenter <= span.endX
			? [index]
			: [];
	});

// Vertically centered cells sit between the wrapped lines of a taller neighbor, so that neighbor's first line lands above its own row.
const isLeadingWrappedCell = (
	lines: PdfLine[],
	perLineCells: Cell[][],
	lineIndex: number,
	hasCenteredCellEvidence: boolean
): boolean => {
	if (perLineCells[lineIndex].length !== 1) return false;
	const rowBelowIndex = findNearestMultiCellLineIndex(
		perLineCells,
		lineIndex,
		1
	);
	if (rowBelowIndex === null) return false;
	const rowAboveIndex = findNearestMultiCellLineIndex(
		perLineCells,
		lineIndex,
		-1
	);
	const lineHeight = Math.min(
		lines[lineIndex].baseHeight,
		lines[rowBelowIndex].baseHeight
	);
	const gapToRowBelow = lines[lineIndex].baseY - lines[rowBelowIndex].baseY;
	const gapToRowAbove =
		rowAboveIndex === null
			? Infinity
			: lines[rowAboveIndex].baseY - lines[lineIndex].baseY;
	const isCloserToRowBelow =
		gapToRowBelow < gapToRowAbove * LEADING_CELL_GAP_RATIO;
	const overlapsRowBelow =
		gapToRowBelow < lineHeight * SAME_ROW_LINE_GAP_RATIO;
	const isWithinWrappedCellReach =
		gapToRowBelow <= lineHeight * WRAPPED_CELL_GAP_MULTIPLIER;
	return (
		isCloserToRowBelow &&
		(overlapsRowBelow ||
			(hasCenteredCellEvidence &&
				isWithinWrappedCellReach &&
				hasMirroredWrappedLineBelow(
					lines,
					perLineCells,
					rowBelowIndex,
					gapToRowBelow
				)))
	);
};

// A caption or section label above a row is followed by more full rows; a centered multi-line cell continues alone below its row by the same pitch.
const hasMirroredWrappedLineBelow = (
	lines: PdfLine[],
	perLineCells: Cell[][],
	rowIndex: number,
	gapAboveRow: number
): boolean => {
	const row = lines[rowIndex];
	const tolerance = row.baseHeight * CENTERED_CELL_SYMMETRY_TOLERANCE;
	for (let index = rowIndex + 1; index < lines.length; index += 1) {
		const gapBelowRow = row.baseY - lines[index].baseY;
		const isBeyondWrappedCellReach =
			gapBelowRow > row.baseHeight * WRAPPED_CELL_GAP_MULTIPLIER;
		if (perLineCells[index].length !== 1 || isBeyondWrappedCellReach)
			return false;
		if (Math.abs(gapBelowRow - gapAboveRow) <= tolerance) return true;
	}
	return false;
};

// Separate rows cannot sit closer than a glyph height, so a single-cell line that close to a row shows the table centers cells vertically.
const hasVerticallyCenteredCells = (
	lines: PdfLine[],
	perLineCells: Cell[][]
): boolean =>
	lines.some((line, lineIndex) => {
		if (perLineCells[lineIndex].length !== 1) return false;
		const rowIndices = [
			findNearestMultiCellLineIndex(perLineCells, lineIndex, 1),
			findNearestMultiCellLineIndex(perLineCells, lineIndex, -1),
		];
		return rowIndices.some(
			(rowIndex) =>
				rowIndex !== null &&
				Math.abs(line.baseY - lines[rowIndex].baseY) <
					Math.min(line.baseHeight, lines[rowIndex].baseHeight) *
						SAME_ROW_LINE_GAP_RATIO
		);
	});

const findNearestMultiCellLineIndex = (
	perLineCells: Cell[][],
	lineIndex: number,
	direction: 1 | -1
): number | null => {
	for (
		let index = lineIndex + direction;
		index >= 0 && index < perLineCells.length;
		index += direction
	) {
		if (perLineCells[index].length >= 2) return index;
	}
	return null;
};

// Leaders are runs of four or more dots (spaced or middle dots too) that join a row label to its values, or fill a cell of their own; a three-dot "..." or ". . ." is a real ellipsis, and a dot set against a word before spaced leaders ends an abbreviation.
const DOT_LEADER_START_PATTERN = /^\s*(?:[.·]{4,}|(?:[.·]\s+){3,}|…(?:\s*…)+)/u;
const LEADER_CHARACTER_PATTERN = /[\s.·…]/u;
const LABEL_END_PATTERN = /[\p{L}\p{M}\p{N})\]:%'’"”,.]$/u;

// A scan from the end instead of one `…$` regex, which backtracks super-linearly on a long dot run that does not end the cell.
const stripDotLeader = (cell: string): string => {
	let runStart = cell.length;
	while (runStart > 0 && LEADER_CHARACTER_PATTERN.test(cell[runStart - 1]))
		runStart -= 1;
	const label = cell.slice(0, runStart);
	const run = cell.slice(runStart);
	const isAbbreviationPeriod = /\p{L}$/u.test(label) && /^\.\s/.test(run);
	const leaderStart = isAbbreviationPeriod ? runStart + 1 : runStart;
	const isAfterLabel =
		leaderStart === 0 || LABEL_END_PATTERN.test(cell.slice(0, leaderStart));
	const isLeader =
		isAfterLabel && DOT_LEADER_START_PATTERN.test(cell.slice(leaderStart));
	return isLeader ? cell.slice(0, leaderStart) : cell;
};

const isTableRowCandidate = (line: PdfLine): boolean =>
	splitIntoCells(line).length >= 2;

const isEquationLine = (line: PdfLine, bodyLeft: number): boolean => {
	const text = renderLineText(line);
	if (!text) return false;
	const indented = line.minX > bodyLeft + 24;
	if (!indented) return false;
	const hasEqualsSign = text.includes('=');
	// Without an `=`, a value such as `2.3 · 10¹⁹` is a table cell or a figure, so its multiplication sign is not evidence of an equation.
	const mathEvidenceText = hasEqualsSign
		? text
		: text.replace(SCIENTIFIC_NOTATION_PATTERN, '');
	const mathGlyphCount = (
		mathEvidenceText.match(new RegExp(MATH_GLYPH_PATTERN, 'g')) ?? []
	).length;
	const wordCount = (text.match(/[\p{L}\p{N}]+/gu) ?? []).length;
	const hasEquationShapedMath =
		mathGlyphCount > 0 &&
		(hasEqualsSign || mathGlyphCount >= 2 || wordCount <= 6);
	const numberedEquation =
		EQUATION_NUMBER_PATTERN.test(text) && hasEqualsSign;
	return hasEquationShapedMath || numberedEquation;
};

const isEquationFragment = (line: PdfLine, bodyLeft: number): boolean => {
	const text = renderLineText(line);
	if (!text || text.length > 32) return false;
	if (line.minX <= bodyLeft + 24) return false;
	return (
		MATH_GLYPH_PATTERN.test(text) ||
		/[\^_=]/.test(text) ||
		(/[+\-*/]/.test(text) && /\d/.test(text))
	);
};

const bodyLeftMargin = (lines: PdfLine[]): number => {
	const counts = new Map<number, number>();
	for (const line of lines) {
		const bucket = Math.round(line.minX);
		counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
	}
	let bestX = 0;
	let bestCount = -1;
	for (const [x, count] of counts) {
		if (count > bestCount) {
			bestCount = count;
			bestX = x;
		}
	}
	return bestX;
};

// Narrow gaps can merge adjacent dates into one prose cell. Recover the
// original items only when every numbered column has a matching date.
const retainStackedPeriods = (line: PdfLine, rows: string[][]): boolean => {
	if (rows.length < 3) return false;
	const markers = (gridExportRowCells.get(rows[1]) ?? [])
		.filter(({ columns, cell }) =>
			columns.length === 1 && /^\(\d+\)$/u.test(cell.text)
		)
		.sort((a, b) => a.columns[0] - b.columns[0]);
	const periods = line.items.filter((item) => item.text.trim()).sort((a, b) => a.x - b.x);
	if (markers.length < 2 || periods.length !== markers.length) return false;

	const header = rows[0];
	for (const [i, { cell, columns }] of markers.entries()) {
		const item = periods[i];
		const gap = item.y - cell.items[0].y;
		if (
			header[columns[0]] ||
			!PERIOD_HEADER_PATTERN.test(item.text.trim()) ||
			cell.text !== `(${i + 1})` ||
			gap <= 0 ||
			gap > item.height * HEADER_ABOVE_LINE_GAP_RATIO ||
			Math.abs(item.x + item.width / 2 - (cell.startX + cell.endX) / 2) > item.height
		) return false;
	}

	const entries = gridExportRowCells.get(header) ?? [];
	for (const [i, item] of periods.entries()) {
		const columns = markers[i].columns;
		const text = item.text.trim();
		header[columns[0]] = text;
		entries.push({
			columns,
			lineIndex: 0,
			cell: { items: [item], text, startX: item.x, endX: item.x + item.width, widestItemGap: 0 },
		});
	}
	gridExportRowCells.set(header, entries);
	return true;
};

// Hand a finished table's rows, their cells and its geometry to the collector of the page being segmented.
const emitGridExportTable = (
	pageNumber: number,
	rows: string[][],
	isRtl = false
): void => {
	const collector = activeTableCollector;
	if (!collector) return;
	collector({
		pageNumber,
		isRtl,
		rows,
		rowCells: rows.map((row) => gridExportRowCells.get(row) ?? []),
		meta: gridExportTables.get(rows) ?? null,
		normalizeCell: (text: string) =>
			stripDotLeader(text).replace(/\s+/g, ' ').trim(),
		renderItems: (items: PdfLayoutItem[]) =>
			renderCellLines(groupIntoLines(items)),
	});
};

const segmentLines = (
	lines: PdfLine[],
	bodyHeight: number,
	pageNumber: number,
	documentTitleHeight: number | null,
	horizontalRules: PdfLayoutRule[] | undefined,
	verticalRules: PdfLayoutVerticalRule[] | undefined,
	grids: DrawnGrid[]
): Segment[] => {
	const bodyLeft = bodyLeftMargin(lines);
	const perLineCells = lines.map(splitIntoCells);
	const segments: Segment[] = [];
	const proseLineIndices = new WeakMap<ProseLine, number>();
	let index = 0;

	const pushProse = (text: string, line: PdfLine, lineIndex: number) => {
		const last = segments[segments.length - 1];
		const previousLine = lines[lineIndex - 1];
		const previousText =
			last?.kind === 'prose'
				? last.lines[last.lines.length - 1]?.text
				: undefined;
		const currentHeadingPrefix = text.startsWith('## ')
			? '## '
			: text.startsWith('# ')
				? '# '
				: null;
		const previousHeadingPrefix = previousText?.startsWith('## ')
			? '## '
			: previousText?.startsWith('# ')
				? '# '
				: null;
		const continuationText = currentHeadingPrefix
			? text.slice(currentHeadingPrefix.length)
			: '';
		// A title line that ends mid-phrase (on "for", "of", a colon) wraps into the next title-sized line even when that line starts in uppercase; a complete title line above it is a title and its subtitle.
		const isTitleLineEndingMidPhrase =
			currentHeadingPrefix === '# ' &&
			previousText !== undefined &&
			TITLE_LINE_ENDING_MID_PHRASE.test(previousText.trimEnd());
		const likelyWrappedHeading =
			isTitleLineEndingMidPhrase || /^[a-z]/.test(continuationText);
		const headingContinuation =
			previousLine !== undefined &&
			previousText !== undefined &&
			currentHeadingPrefix !== null &&
			currentHeadingPrefix === previousHeadingPrefix &&
			likelyWrappedHeading &&
			!/^(?:\d+(?:\.|\s)|appendix\s+[A-Z0-9]+(?:\.|:))/i.test(
				continuationText
			) &&
			previousLine.baseY - line.baseY <=
				Math.max(previousLine.baseHeight, line.baseHeight) * 1.8 &&
			Math.min(previousLine.baseHeight, line.baseHeight) /
				Math.max(previousLine.baseHeight, line.baseHeight) >=
				0.7;
		const proseLine = {
			text,
			joinsPreviousHeading: headingContinuation,
		};
		proseLineIndices.set(proseLine, lineIndex);
		if (last?.kind === 'prose') {
			last.lines.push(proseLine);
		} else {
			segments.push({ kind: 'prose', lines: [proseLine] });
		}
	};

	while (index < lines.length) {
		const line = lines[index];

		const grid = grids.find((candidate) => isLineInGrid(line, candidate));
		const gridEnd =
			grid === undefined ? index : findDrawnGridEnd(lines, index, grid);
		const gridRows =
			grid !== undefined && gridEnd > index
				? buildDrawnGridRows(lines.slice(index, gridEnd), grid)
				: null;
		if (gridRows !== null) {
			emitGridExportTable(pageNumber, gridRows);
			segments.push({
				kind: 'table',
				rows: gridRows,
				source: lines.slice(index, gridEnd),
			});
			index = gridEnd;
			continue;
		}

		if (isTableRowCandidate(line) && !isEquationLine(line, bodyLeft)) {
			const end = findTableEnd({
				lines,
				perLineCells,
				startIndex: index,
				bodyLeft,
			});
			const bodyEnd = findBodyEndBelowHeader({
				lines,
				perLineCells,
				headerStart: index,
				headerEnd: end,
				bodyLeft,
			});
			const headedRows =
				bodyEnd === null
					? null
					: buildTableRows(
							lines.slice(index, bodyEnd),
							end - index,
							true,
							horizontalRules
						);
			const tableEnd = headedRows && bodyEnd !== null ? bodyEnd : end;
			let rows =
				headedRows ??
				buildTableRows(
					lines.slice(index, end),
					0,
					true,
					horizontalRules
				);
			if (rows) {
				const last = segments[segments.length - 1];
				const spannerCount = countSpannerLinesAbove(
					lines,
					perLineCells,
					index,
					tableEnd,
					last?.kind === 'prose'
						? last.lines.map((proseLine) => proseLineIndices.get(proseLine))
						: []
				);
				const spannedRows =
					spannerCount === 0
						? null
						: buildTableRows(
								lines.slice(index - spannerCount, tableEnd),
								headedRows ? end - index + spannerCount : 0,
								true,
								horizontalRules
							);
				const spannerTexts = perLineCells
					.slice(index - spannerCount, index)
					.map(([cell]) => cell.text);
				const classifyRows = (start: number, tableRows: string[][]) =>
					classifyTableRegion(
						lines.slice(start, tableEnd),
						tableRows,
						lines[start - 1],
						horizontalRules,
						verticalRules
					);
				if (
					spannedRows !== null &&
					spannerTexts.every((text) =>
						gridExportRowCells
							.get(spannedRows[0])
							?.some(
								(entry) =>
									entry.cell.text === text && entry.columns.length >= 2
							)
					) &&
					classifyRows(index, rows) === 'table' &&
					classifyRows(index - spannerCount, spannedRows) === 'table'
				) {
					rows = spannedRows;
					index -= spannerCount;
					if (last?.kind === 'prose') {
						last.lines.splice(-spannerCount);
						if (last.lines.length === 0) segments.pop();
					}
				}
			}
			if (rows) {
				const last = segments[segments.length - 1];
				const ownHeaderLineCount = headedRows ? end - index : 0;
				const above = countHeaderLinesAbove(
					lines,
					perLineCells,
					index,
					tableEnd,
					last?.kind === 'prose'
						? last.lines.map((proseLine) => proseLineIndices.get(proseLine))
						: [],
					ownHeaderLineCount === 0
				);
				const aboveStart = index - above.count;
				const aboveHeaderLineCount = above.headerCount + ownHeaderLineCount;
				// Taken-in lines that the table's own header check would not keep as its header would land in the body.
				const keepsAboveAsHeader =
					above.count > 0 &&
					countTableHeaderLines(
						lines.slice(aboveStart, tableEnd),
						perLineCells.slice(aboveStart, tableEnd),
						perLineCells.slice(aboveStart, tableEnd),
						aboveHeaderLineCount
					) >= aboveHeaderLineCount;
				const headedAboveRows = keepsAboveAsHeader
					? buildTableRows(
							lines.slice(aboveStart, tableEnd),
							aboveHeaderLineCount,
							true,
							horizontalRules
						)
					: null;
				if (
					headedAboveRows !== null &&
					classifyTableRegion(
						lines.slice(aboveStart, tableEnd),
						headedAboveRows,
						lines[aboveStart - 1],
						horizontalRules,
						verticalRules
					) === 'table'
				) {
					rows = headedAboveRows;
					index = aboveStart;
					if (last?.kind === 'prose') {
						last.lines.splice(-above.count);
						if (last.lines.length === 0) segments.pop();
					}
				}
			}
			if (rows) {
				const tableLines = lines.slice(index, tableEnd);
				const isRtl = isRtlItems(
					tableLines.flatMap((nativeLine) => nativeLine.items)
				);
				const readingRows = isRtl
					? rows.map((row) => row.toReversed())
					: rows;
				const kind = classifyTableRegion(
					tableLines,
					readingRows,
					lines[index - 1],
					horizontalRules,
					verticalRules
				);
				const outputRows =
					kind === 'definitions'
						? buildDefinitionRows(
								tableLines,
								readingRows,
								readingRows.some(
									(row) =>
										row[1] !== undefined &&
										row[1].split(/\s+/).length >= 6
								) && !readingRows.flat().some(hasLeaderDots)
							)
						: readingRows;
				if (kind === 'table') {
					const prior = segments.at(-1);
					if (
						!isRtl &&
						prior?.kind === 'prose' &&
						prior.lines.length &&
						proseLineIndices.get(prior.lines[prior.lines.length - 1]) === index - 1 &&
						retainStackedPeriods(lines[index - 1], rows)
					) {
						prior.lines.pop();
						if (!prior.lines.length) segments.pop();
						tableLines.unshift(lines[index - 1]);
					}
					emitGridExportTable(pageNumber, rows, isRtl);
				}
				segments.push({
					kind,
					rows: kind === 'table' ? rows : outputRows,
					source: tableLines,
					...(kind === 'unstructured' ? { isRtl } : {}),
				});
				index = tableEnd;
				continue;
			}
		}

		if (isEquationLine(line, bodyLeft)) {
			const last = segments[segments.length - 1];
			let start = index;
			if (last?.kind === 'prose') {
				while (
					start > 0 &&
					index - start < last.lines.length &&
					isEquationFragment(lines[start - 1], bodyLeft)
				) {
					start -= 1;
				}
				const pullCount = index - start;
				for (let pulled = 0; pulled < pullCount; pulled += 1) {
					last.lines.pop();
				}
				if (last.lines.length === 0) segments.pop();
			}
			let end = index + 1;
			while (
				end < lines.length &&
				isEquationFragment(lines[end], bodyLeft)
			) {
				end += 1;
			}
			const text = lines
				.slice(start, end)
				.map(renderLineText)
				.filter(Boolean)
				.join('\n');
			segments.push({ kind: 'equation', text });
			index = end;
			continue;
		}

		const text = renderProseLine(
			line,
			bodyHeight,
			pageNumber,
			documentTitleHeight
		);
		if (text) pushProse(text, line, index);
		index += 1;
	}

	return segments;
};

// Up to two short lines just above a table's header, each a single phrase over its value columns ("Year Ended December 31,"), head those columns; they were read as prose because they hold one cell.
const countSpannerLinesAbove = (
	lines: PdfLine[],
	perLineCells: Cell[][],
	start: number,
	end: number,
	proseLineIndices: (number | undefined)[]
): number => {
	const headerCells = perLineCells[start];
	if (!isTableHeaderLine(headerCells) || headerCells.length < 2) return 0;
	const tableCells = perLineCells.slice(start, end).flat();
	const tableLeft = Math.min(...tableCells.map((cell) => cell.startX));
	const tableRight = Math.max(...tableCells.map((cell) => cell.endX));
	const valueHeaders = headerCells.filter(
		(cell) => cell.startX > tableLeft + lines[start].baseHeight * 2
	);
	if (valueHeaders.length < 2) return 0;
	const valueStart = Math.min(...valueHeaders.map((cell) => cell.startX));
	const valueEnd = Math.max(...valueHeaders.map((cell) => cell.endX));
	let count = 0;
	while (count < MAX_SPANNER_LINES) {
		const lineIndex = start - count - 1;
		if (lineIndex < 0 || proseLineIndices.at(-count - 1) !== lineIndex) break;
		const cells = perLineCells[lineIndex];
		const line = lines[lineIndex];
		if (cells.length !== 1) break;
		const [cell] = cells;
		const text = cell.text.trim();
		if (
			text.length > MAX_TABLE_HEADER_CELL_LENGTH ||
			!/\p{L}/u.test(text) ||
			/[.!?]$/u.test(text) ||
			line.baseY - lines[lineIndex + 1].baseY >
				line.baseHeight * GROUP_LABEL_LINE_GAP_RATIO ||
			cell.startX < tableLeft + line.baseHeight * 2 ||
			cell.endX > tableRight + line.baseHeight ||
			Math.abs(cellCenter(cell) - (valueStart + valueEnd) / 2) >
				(valueEnd - valueStart) * CENTERED_SPANNER_TOLERANCE_RATIO
		)
			break;
		count += 1;
	}
	return count;
};

// Column headers set only over the value columns ("2009  2008  2007", or "Year Ended" over "October 31, 2010" above a single column) hold no row label, so they were read as prose above the table; a first row label that wraps ("Weighted-average fair value of options" over "granted during the year ... $5.60") can sit between them and the body. Returns the lines to take in from above: header lines plus that label line.
const countHeaderLinesAbove = (
	lines: PdfLine[],
	perLineCells: Cell[][],
	start: number,
	end: number,
	proseLineIndices: (number | undefined)[],
	canTakeWrappedLabel: boolean
): { count: number; headerCount: number } => {
	const none = { count: 0, headerCount: 0 };
	const tableCells = perLineCells.slice(start, end).flat();
	if (tableCells.length === 0) return none;
	const tableLeft = Math.min(...tableCells.map((cell) => cell.startX));
	const tableRight = Math.max(...tableCells.map((cell) => cell.endX));
	const height = lines[start].baseHeight;
	const valueCells = tableCells.filter(
		(cell) => cell.startX > tableLeft + height * 2
	);
	if (valueCells.length === 0) return none;
	const valueStart = Math.min(...valueCells.map((cell) => cell.startX));
	const isProse = (lineIndex: number, offset: number) =>
		lineIndex >= 0 && proseLineIndices.at(-offset) === lineIndex;
	const isCloseAbove = (lineIndex: number, ratio: number) =>
		lines[lineIndex].baseY - lines[lineIndex + 1].baseY <=
		lines[lineIndex].baseHeight * ratio;
	let count = 0;
	const firstCells = perLineCells[start];
	const labelIndex = start - 1;
	const labelCells = perLineCells[labelIndex];
	const isWrappedFirstLabel =
		canTakeWrappedLabel &&
		isProse(labelIndex, 1) &&
		labelCells?.length === 1 &&
		firstCells[0] !== undefined &&
		firstCells[0].startX <= tableLeft + height &&
		labelCells[0].startX <= tableLeft + height * 2 &&
		labelCells[0].endX < valueStart &&
		/\p{L}/u.test(labelCells[0].text) &&
		!/[.!?]$/u.test(labelCells[0].text.trim()) &&
		isCloseAbove(labelIndex, GROUP_LABEL_LINE_GAP_RATIO);
	if (isWrappedFirstLabel) count = 1;
	let headerCount = 0;
	while (headerCount < MAX_HEADER_LINES_ABOVE) {
		const lineIndex = start - count - headerCount - 1;
		if (!isProse(lineIndex, count + headerCount + 1)) break;
		const cells = perLineCells[lineIndex];
		const line = lines[lineIndex];
		const overValues = cells.filter(
			(cell) => cell.startX >= valueStart - line.baseHeight * 2
		);
		const caption = cells.filter((cell) => !overValues.includes(cell));
		// The line right above the body must not run on into the cells below it ("...from grids or other" over "areas, typically...").
		const isContinuedBelow =
			headerCount === 0 &&
			overValues.some((cell) =>
				perLineCells[lineIndex + 1].some(
					(below) =>
						below.startX < cell.endX &&
						below.endX > cell.startX &&
						/^\p{Ll}/u.test(below.text.trim())
				)
			);
		if (
			overValues.length === 0 ||
			caption.length > 1 ||
			(caption.length === 1 &&
				(overValues.length < 2 ||
					caption[0].startX > tableLeft + line.baseHeight)) ||
			!isTableHeaderLine(cells) ||
			overValues.some((cell) => /[.!?]$/u.test(cell.text.trim())) ||
			cells.some((cell) => TITLE_OR_UNIT_LINE_PATTERN.test(cell.text.trim())) ||
			isContinuedBelow ||
			overValues.some(
				(cell) => cell.endX > tableRight + line.baseHeight * 2
			) ||
			!isCloseAbove(lineIndex, HEADER_ABOVE_LINE_GAP_RATIO)
		)
			break;
		headerCount += 1;
	}
	return headerCount === 0
		? none
		: { count: count + headerCount, headerCount };
};

const findTableEnd = ({
	lines,
	perLineCells,
	startIndex,
	bodyLeft,
}: {
	lines: PdfLine[];
	perLineCells: Cell[][];
	startIndex: number;
	bodyLeft: number;
}): number => {
	let end = startIndex + 1;
	const tableHeaderTexts = new Set(
		readStackedHeaderTexts(lines, perLineCells, startIndex)
	);
	const findFollowingTableRow = (from: number): PdfLine | null => {
		for (
			let lookAhead = from + 1;
			lookAhead < lines.length &&
			lookAhead <= from + TABLE_ROW_LOOKAHEAD_LINES;
			lookAhead += 1
		) {
			const next = lines[lookAhead];
			const gap = lines[from].baseY - next.baseY;
			if (
				gap <= 0 ||
				gap > lines[from].baseHeight * TABLE_ROW_GAP_MULTIPLIER
			)
				break;
			if (isEquationLine(next, bodyLeft)) break;
			if (isTableRowCandidate(next)) return next;
		}
		return null;
	};
	let rightmostTableCell: Cell | undefined;
	while (end < lines.length) {
		const previous = lines[end - 1];
		const candidate = lines[end];
		if (isEquationLine(candidate, bodyLeft)) break;
		const verticalGap = previous.baseY - candidate.baseY;
		const ordinaryRowGap = previous.baseHeight * 2.2;
		const alignmentReference =
			splitIntoCells(previous).length >= 2
				? previous
				: (lines
						.slice(startIndex, end - 1)
						.toReversed()
						.find((candidateLine) =>
							isTableRowCandidate(candidateLine)
						) ?? previous);
		const candidateCells = splitIntoCells(candidate);
		const candidateText = renderLineText(candidate);
		const followingTableRow = findFollowingTableRow(end);
		const hasSubsequentTableRow = followingTableRow !== null;
		const isCaptionOrHeading =
			TABLE_TERMINATING_HEADING_PATTERN.test(candidateText) ||
			TABLE_CAPTION_PATTERN.test(candidateText);
		const rowAboveIndex = findNearestMultiCellLineIndex(
			perLineCells,
			end,
			-1
		);
		const isWithinSectionRowRun =
			rowAboveIndex !== null &&
			rowAboveIndex >= startIndex &&
			end - 1 - rowAboveIndex < MAX_CONSECUTIVE_SECTION_ROWS;
		const lastLineGap =
			end - startIndex >= 2 ? lines[end - 2].baseY - previous.baseY : 0;
		const previousLastCell = perLineCells[end - 1].at(-1);
		if (
			previousLastCell &&
			isTableRowCandidate(previous) &&
			(!rightmostTableCell ||
				previousLastCell.endX > rightmostTableCell.endX)
		) {
			rightmostTableCell = previousLastCell;
		}
		const isRowBelowInLastColumn =
			candidateCells.length === 1 &&
			followingTableRow !== null &&
			isInLastColumn(followingTableRow, rightmostTableCell);
		const isSectionLabel =
			candidateCells.length === 1 &&
			((isWithinSectionRowRun &&
				verticalGap <= lastLineGap * 2 &&
				isTableHeaderLine(candidateCells) &&
				isRowBelowInLastColumn &&
				candidateText.length <= 60) ||
				isSectionLabelLine({
					text: candidateText,
					gapAbove: verticalGap,
					lastLineGap,
					isRowBelowInLastColumn,
				})) &&
			!/[.!?]$/.test(candidateText) &&
			!isCaptionOrHeading &&
			hasSubsequentTableRow;
		if (
			isNewHeaderOverData({
				lines,
				perLineCells,
				tableStart: startIndex,
				lineIndex: end,
				rowLine: alignmentReference,
				followingTableRow,
				tableHeaderTexts,
			})
		)
			break;
		// A table set right below another one is spaced apart by more than a row gap; a header repeated one row below stays inside its table.
		if (
			verticalGap > ordinaryRowGap &&
			isRepeatedTableHeader({
				perLineCells,
				tableStart: startIndex,
				lineIndex: end,
				rowLine: alignmentReference,
				tableHeaderTexts,
				repeatedHeaderTexts: readStackedHeaderTexts(
					lines,
					perLineCells,
					end
				),
			})
		)
			break;
		const hasCenteredCellEvidence = hasVerticallyCenteredCells(
			lines.slice(startIndex, end),
			perLineCells.slice(startIndex, end)
		);
		const isLeadingCell =
			!isCaptionOrHeading &&
			isLeadingWrappedCell(
				lines,
				perLineCells,
				end,
				hasCenteredCellEvidence
			);
		const wideGapHasAlignedColumns =
			verticalGap <= ordinaryRowGap ||
			isSectionLabel ||
			isLeadingCell ||
			tableColumnAlignment(alignmentReference, candidate) <=
				Math.max(18, previous.baseHeight * 1.8);
		if (
			verticalGap <= 0 ||
			verticalGap > previous.baseHeight * TABLE_ROW_GAP_MULTIPLIER ||
			!wideGapHasAlignedColumns
		)
			break;
		const cellCount = candidateCells.length;
		if (cellCount >= 2) {
			end += 1;
			continue;
		}
		if (cellCount === 1) {
			const isWrappedCellContinuation =
				isLeadingCell ||
				(verticalGap <= ordinaryRowGap &&
					candidateText.length <= 40 &&
					hasSubsequentTableRow);
			if (
				isWrappedCellContinuation ||
				isSectionLabel ||
				isWrappedLabelLine({
					candidateCell: candidateCells[0],
					rowLine: alignmentReference,
					followingTableRow,
					isWithinRowGap: verticalGap <= ordinaryRowGap,
					hasRowsAbove: end - startIndex >= 2,
				})
			) {
				end += 1;
				continue;
			}
		}
		break;
	}
	return end;
};

// A long row label wraps within the label column, above the rest of its label and its figures ("Equity in net income of unconsolidated affiliate —" over "Lumileds  —  901  42").
const isWrappedLabelLine = ({
	candidateCell,
	rowLine,
	followingTableRow,
	isWithinRowGap,
	hasRowsAbove,
}: {
	candidateCell: Cell;
	rowLine: PdfLine;
	followingTableRow: PdfLine | null;
	isWithinRowGap: boolean;
	hasRowsAbove: boolean;
}): boolean => {
	if (!isWithinRowGap || !hasRowsAbove || followingTableRow === null)
		return false;
	// A line that ends a sentence or leads in ("were:") is text around the table.
	if (/[.:!?]$/u.test(candidateCell.text.trim())) return false;
	const [labelCell, firstValueCell] = splitIntoCells(rowLine);
	const [followingLabel, followingValue] = splitIntoCells(followingTableRow);
	if (!labelCell || !firstValueCell || !followingLabel || !followingValue)
		return false;
	const tolerance = rowLine.baseHeight * LABEL_INDENT_TOLERANCE_RATIO;
	return (
		Math.abs(candidateCell.startX - labelCell.startX) <=
			rowLine.baseHeight * 3 &&
		followingLabel.startX >= candidateCell.startX - tolerance &&
		candidateCell.endX < Math.min(firstValueCell.startX, followingValue.startX)
	);
};

// A short colon label ("Addenda:") leads into more rows only about a row pitch below the last line and when the next row reaches the last column; longer ones ("Cost of sales:") sit further apart above their rows in financial statements.
const isSectionLabelLine = ({
	text,
	gapAbove,
	lastLineGap,
	isRowBelowInLastColumn,
}: {
	text: string;
	gapAbove: number;
	lastLineGap: number;
	isRowBelowInLastColumn: boolean;
}): boolean => {
	if (text.length > 60) return false;
	if (text.length >= 12) return true;
	return (
		text.endsWith(':') &&
		isRowBelowInLastColumn &&
		gapAbove <= lastLineGap * LEAD_IN_LABEL_PITCH_RATIO
	);
};

// Rows may leave the last column blank, so it is the rightmost cell any row of the table reaches.
const isInLastColumn = (
	line: PdfLine,
	rightmostTableCell: Cell | undefined
): boolean => {
	const lastCell = splitIntoCells(line).at(-1);
	return (
		lastCell !== undefined &&
		rightmostTableCell !== undefined &&
		lastCell.startX <= rightmostTableCell.endX &&
		lastCell.endX >= rightmostTableCell.startX
	);
};

// A page that sets tables one after another repeats the period header ("Year Ended December 31," over the years) above the next one, over the value columns where a section label never sits.
// Below rows of figures, a line of new column headings over the value columns ("Current | Deferred | Total"), set off by more than the row gap above it and over figures again, opens the next table.
const isNewHeaderOverData = ({
	lines,
	perLineCells,
	tableStart,
	lineIndex,
	rowLine,
	followingTableRow,
	tableHeaderTexts,
}: {
	lines: PdfLine[];
	perLineCells: Cell[][];
	tableStart: number;
	lineIndex: number;
	rowLine: PdfLine;
	followingTableRow: PdfLine | null;
	tableHeaderTexts: Set<string>;
}): boolean => {
	const cells = perLineCells[lineIndex];
	if (cells.length < 2 || !isTableHeaderLine(cells)) return false;
	if (followingTableRow === null || !isTableDataLine(splitIntoCells(followingTableRow)))
		return false;
	const dataRowsAbove = perLineCells
		.slice(tableStart, lineIndex)
		.filter((rowCells) => rowCells.length >= 2 && isTableDataLine(rowCells));
	if (dataRowsAbove.length < MIN_DATA_ROWS_ABOVE_NEW_HEADER) return false;
	const labelCell = splitIntoCells(rowLine).at(0);
	if (!labelCell) return false;
	const valueHeaders = cells.filter((cell) => cell.startX > labelCell.endX);
	// Headings repeated from the top of the table head another block of the same table, unless they are the periods every statement repeats.
	if (
		valueHeaders.some((cell) => tableHeaderTexts.has(cell.text)) &&
		!valueHeaders.every((cell) => PERIOD_HEADER_PATTERN.test(cell.text))
	)
		return false;
	if (valueHeaders.length < 2) return false;
	const gapAbove = lines[lineIndex - 1].baseY - lines[lineIndex].baseY;
	const rowGaps = measureLineGaps(lines.slice(tableStart, lineIndex));
	return gapAbove > Math.min(...rowGaps) * NEW_HEADER_GAP_RATIO;
};

const isRepeatedTableHeader = ({
	perLineCells,
	tableStart,
	lineIndex,
	rowLine,
	tableHeaderTexts,
	repeatedHeaderTexts,
}: {
	perLineCells: Cell[][];
	tableStart: number;
	lineIndex: number;
	rowLine: PdfLine;
	tableHeaderTexts: Set<string>;
	repeatedHeaderTexts: string[];
}): boolean => {
	const hasDataRowAbove = perLineCells
		.slice(tableStart, lineIndex)
		.some((cells) => cells.length >= 2 && isTableDataLine(cells));
	const firstCell = perLineCells[lineIndex].at(0);
	const labelCell = splitIntoCells(rowLine).at(0);
	if (!hasDataRowAbove || !firstCell || !labelCell) return false;
	if (firstCell.startX <= labelCell.endX) return false;
	return repeatedHeaderTexts.some((text) => tableHeaderTexts.has(text));
};

const readStackedHeaderTexts = (
	lines: PdfLine[],
	perLineCells: Cell[][],
	headerStart: number
): string[] => {
	const headerLineCount = countStackedHeaderLines(
		lines,
		perLineCells,
		headerStart
	);
	return perLineCells
		.slice(headerStart, headerStart + headerLineCount)
		.flat()
		.map((cell) => cell.text);
};

// Stacked header lines rarely align with each other or sit within a row gap of the body (a section label such as "Assets" comes between), so findTableEnd stops above the body they name.
const findBodyEndBelowHeader = ({
	lines,
	perLineCells,
	headerStart,
	headerEnd,
	bodyLeft,
}: {
	lines: PdfLine[];
	perLineCells: Cell[][];
	headerStart: number;
	headerEnd: number;
	bodyLeft: number;
}): number | null => {
	const isWholeRangeHeader =
		countStackedHeaderLines(lines, perLineCells, headerStart) ===
		headerEnd - headerStart;
	if (!isWholeRangeHeader) return null;
	let bodyStart = headerEnd;
	while (
		bodyStart < lines.length &&
		bodyStart - headerEnd < MAX_TABLE_SECTION_LABELS_BELOW_HEADER &&
		perLineCells[bodyStart].length === 1 &&
		isTableHeaderLine(perLineCells[bodyStart]) &&
		isWithinTableRowGap(lines, bodyStart)
	) {
		bodyStart += 1;
	}
	const isBodyStart =
		bodyStart < lines.length &&
		perLineCells[bodyStart].length >= 2 &&
		isWithinTableRowGap(lines, bodyStart) &&
		!isEquationLine(lines[bodyStart], bodyLeft);
	if (!isBodyStart) return null;
	const hasFigureInFirstRow = isTableDataLine(perLineCells[bodyStart]);
	if (!hasFigureInFirstRow && headerEnd - headerStart < 2) return null;
	const bodyEnd = findTableEnd({
		lines,
		perLineCells,
		startIndex: bodyStart,
		bodyLeft,
	});
	const isHeaderOverBody =
		hasFigureInFirstRow ||
		isHeaderStackedTighterThanRows(
			lines.slice(headerStart, headerEnd),
			lines.slice(bodyStart, bodyEnd)
		);
	if (!isHeaderOverBody) return null;
	const bodyBands = buildColumnBands(perLineCells.slice(bodyStart, bodyEnd));
	const headerLineCells = perLineCells.slice(headerStart, headerEnd);
	const headerCells = headerLineCells.flat();
	const groupLabelSpans = headerLineCells
		.slice(0, -1)
		.map((cells, index) =>
			spanGroupLabelsOverSubHeaders(cells, headerLineCells[index + 1])
		);
	const isHeaderWithinBodyColumns = headerCells.every(
		(cell) =>
			groupLabelSpans.some((spans) => spans.has(cell)) ||
			findSpannedColumns(cell, bodyBands).length > 0 ||
			bodyBands.some((band) => {
				const center = cellCenter(cell);
				return center >= band.start && center <= band.end;
			})
	);
	const isBodyTable =
		isHeaderWithinBodyColumns &&
		buildTableRows(lines.slice(bodyStart, bodyEnd), 0, true, undefined) !==
			null;
	return isBodyTable ? bodyEnd : null;
};

// Text rows carry no figures to tell the header from the body by, but the lines of a wrapped header sit closer together than the body's rows sit apart.
const isHeaderStackedTighterThanRows = (
	headerLines: PdfLine[],
	bodyLines: PdfLine[]
): boolean => {
	const headerLineGaps = measureLineGaps(headerLines);
	const typicalBodyLineGap = measureMedian(measureLineGaps(bodyLines));
	return (
		headerLineGaps.length > 0 &&
		typicalBodyLineGap !== undefined &&
		Math.max(...headerLineGaps) <
			typicalBodyLineGap * HEADER_TO_BODY_GAP_RATIO
	);
};

const measureLineGaps = (lines: PdfLine[]): number[] =>
	lines.slice(1).map((line, index) => lines[index].baseY - line.baseY);

const isWithinTableRowGap = (lines: PdfLine[], lineIndex: number): boolean => {
	const lineAbove = lines[lineIndex - 1];
	const gap = lineAbove.baseY - lines[lineIndex].baseY;
	return gap > 0 && gap <= lineAbove.baseHeight * TABLE_ROW_GAP_MULTIPLIER;
};

const classifyTableRegion = (
	lines: PdfLine[],
	rows: string[][],
	precedingLine: PdfLine | undefined,
	horizontalRules: PdfLayoutRule[] | undefined,
	verticalRules: PdfLayoutVerticalRule[] | undefined
): 'table' | 'unstructured' | 'definitions' | 'code' => {
	const populated = rows.filter((row) => row.some(Boolean));
	const header = populated[0];
	if (header === undefined) return 'unstructured';
	const dataRows = populated.filter(
		(row) => row.filter(isNumericTableCell).length >= 2
	);
	const hasNumericGrid = dataRows.length >= 2;
	const hasUnmarkedDataRows =
		lines.filter((line) => {
			const hasUnreliableLabel = line.items.some(
				(item) =>
					item.isFigureText ||
					Array.from(item.text).some(isPdfControlCharacter)
			);
			if (hasUnreliableLabel) return false;
			const cells = splitIntoCells(line);
			return (
				cells.length >= 2 &&
				(cells.filter((cell) => isNumericTableCell(cell.text)).length >=
					2 ||
					(cells.every(
						(cell) => cell.text.split(/\s+/).length <= 3
					) &&
						cells.some((cell) => isNumericTableCell(cell.text))))
			);
		}).length >= 2;
	const hasLabeledNumericRows =
		populated.filter((row) =>
			row.some((cell) => {
				const tokens = cell.split(/\s+/);
				const numbers = tokens.filter(isNumericTableCell).length;
				return (
					/\p{L}/u.test(cell) &&
					numbers >= 3 &&
					numbers * 2 >= tokens.length
				);
			})
		).length >= 2;
	const graphicRows = lines.filter((line) =>
		line.items.some((item) => item.isFigureText)
	);
	const cellRows = lines.flatMap((line) => {
		if (splitIntoCells(line).length < 2) return [];
		const indices = line.items
			.filter(isContentItem)
			.map((item) => item.tableCellIndex);
		if (
			indices.length === 0 ||
			indices.some((index) => index === undefined)
		)
			return [];
		const cells = new Set(indices.filter((index) => index !== undefined));
		return cells.size >= 2 ? [cells] : [];
	});
	let hasDrawnCellGrid = false;
	for (const [index, row] of cellRows.entries()) {
		if (
			cellRows
				.slice(index + 1)
				.some((other) => [...row].every((cell) => !other.has(cell)))
		) {
			hasDrawnCellGrid = true;
			break;
		}
	}
	if (
		hasDrawnCellGrid &&
		(graphicRows.length === 0 ||
			hasRuledTableRegion(lines, horizontalRules, verticalRules))
	)
		return 'table';
	if (hasRuledTableRegion(lines, horizontalRules, verticalRules, true))
		return 'table';
	const leaderRows = populated.filter((row) => {
		const pageReference = row.at(-1);
		return (
			pageReference !== undefined &&
			row.some(hasLeaderDots) &&
			CONTENTS_PAGE_REFERENCE_PATTERN.test(pageReference.trim())
		);
	});
	const hasContentsLayout = populated.every(
		(row) =>
			(row.length === 3 &&
				!ENDS_IN_CURRENCY_SIGN_PATTERN.test(row[0]) &&
				!isNumericTableCell(row[1])) ||
			(row.length === 2 && hasLeaderDots(row[1]))
	);
	if (
		leaderRows.length >= 2 &&
		leaderRows.length * 2 >= populated.length &&
		hasContentsLayout
	)
		return 'definitions';
	const indexReferences = populated
		.flat()
		.filter((cell) =>
			/\p{L}.*,\s*(?:\d{1,4}|[ivxlcdm]+)(?:\s*,\s*(?:\d{1,4}|[ivxlcdm]+))*[,]?$/iu.test(
				cell
			)
		);
	if (
		populated.every((row) => row.length === 2) &&
		indexReferences.length >= 4 &&
		indexReferences.length * 2 >= populated.flat().filter(Boolean).length
	)
		return 'unstructured';
	if (hasLabeledNumericRows) return 'table';
	if (
		hasRuledTableRegion(
			lines,
			horizontalRules,
			verticalRules,
			graphicRows.length > 0
		)
	)
		return 'table';
	const hasUnmarkedNumericColumns =
		graphicRows.length > 0 &&
		hasAlignedNumericColumns(
			lines.filter(
				(line) => !line.items.some((item) => item.isFigureText)
			)
		);
	if (
		graphicRows.length === lines.length ||
		(graphicRows.length > 0 &&
			!hasUnmarkedDataRows &&
			!hasUnmarkedNumericColumns)
	)
		return 'unstructured';
	if (
		isSequenceMarkerList(populated) ||
		(!hasNumericGrid && isJustifiedProse(lines))
	)
		return 'unstructured';
	const headerWordCounts = header.map((cell) => cell.split(/\s+/).length);
	const hasHeaderLabelContrast =
		populated.length > 1 &&
		!header.some((cell) => /[.!?؟。]$/.test(cell)) &&
		headerWordCounts.some(
			(count, column) =>
				populated
					.slice(1)
					.filter(
						(row) =>
							row[column] !== undefined &&
							row[column].split(/\s+/).length > count
					).length *
					2 >=
				populated.length - 1
		);
	const hasNamedHeader =
		!header.some((cell) => /[=;{}]|(?:^|\s)#|\/\//.test(cell)) &&
		header.every((cell) => /\p{L}/u.test(cell)) &&
		headerWordCounts.every((count) => count <= 3) &&
		(headerWordCounts.every((count) => count === 1) ||
			headerWordCounts[0] >= 2 ||
			hasHeaderLabelContrast);
	if (hasNamedHeader) return 'table';
	const monospacedLines = lines.filter((line) =>
		line.items
			.filter(isContentItem)
			.every(
				(item) =>
					item.isMonospaced ||
					/(?:courier|(?:^|[+_\s-])(?:mono(?:space)?|monaco|menlo)(?:$|[+_\s-]))/i.test(
						item.fontName
					)
			)
	);
	const codeLines = monospacedLines.filter((line) =>
		/[={}#;]|\/\//.test(renderLineText(line))
	);
	if (
		codeLines.length >= 2 &&
		codeLines.length * 2 >= lines.length &&
		!hasNumericGrid
	)
		return 'code';

	if (
		!hasUnmarkedDataRows &&
		lines.some((line) => line.items.some((item) => item.isLegendText))
	)
		return 'unstructured';
	const bodyFonts = new Set(
		lines
			.slice(1)
			.flatMap((line) =>
				line.items.filter(isContentItem).map((item) => item.fontName)
			)
	);
	const firstFonts = lines[0].items
		.filter(isContentItem)
		.map((item) => item.fontName);
	const hasStyledHeader =
		firstFonts.length > 0 &&
		firstFonts.every((font) => !bodyFonts.has(font));
	if (hasStyledHeader) return 'table';
	const bulletLines = lines.filter((nativeLine) => {
		const items = nativeLine.items.filter(isContentItem);
		const edges = [items[0], items.at(-1)];
		return edges.some(
			(entry) =>
				entry !== undefined &&
				(PDF_BULLET_CELL_PATTERN.test(entry.text) ||
					/^[§\uE000-\uF8FF]$/u.test(entry.text))
		);
	});
	if (
		bulletLines.length >= 2 &&
		bulletLines.length * 2 >= lines.length &&
		!hasNumericGrid
	)
		return 'unstructured';
	const markerRows = populated.filter((row) => {
		const cells = row.filter(Boolean);
		if (cells.length < 2 || cells.length > 3) return false;
		const marker = cells[0];
		return (
			cells.some(isLongTableCell) &&
			marker.length <= 4 &&
			(!/\p{L}/u.test(marker) || /^\(\p{L}\)$/u.test(marker))
		);
	});
	if (
		markerRows.length >= 2 &&
		markerRows.length * 2 >= populated.length &&
		!hasNumericGrid
	)
		return 'unstructured';
	const pairs = populated.filter((row) => row.length === 2);
	const firstPair = pairs[0];
	const hasShortHeader =
		firstPair !== undefined &&
		firstPair.every((cell) => cell.split(/\s+/).length <= 1);
	const tableLeft = Math.min(...lines.map((line) => line.minX));
	const hasDefinitionHeading =
		precedingLine !== undefined &&
		precedingLine.baseHeight >= lines[0].baseHeight * 1.2 &&
		Math.abs(precedingLine.minX - tableLeft) <= lines[0].baseHeight &&
		precedingLine.baseY - lines[0].baseY > 0 &&
		precedingLine.baseY - lines[0].baseY <=
			precedingLine.baseHeight * TABLE_ROW_GAP_MULTIPLIER;
	const nativePairLines = lines.filter(
		(line) => splitIntoCells(line).length === 2
	);
	const nativePairs = nativePairLines.map(splitIntoCells);
	const labelFonts = new Set(
		nativePairs.flatMap(([label]) =>
			label.items.filter(isContentItem).map((item) => item.fontName)
		)
	);
	const valueFonts = new Set(
		nativePairs.flatMap(([, value]) =>
			value.items.filter(isContentItem).map((item) => item.fontName)
		)
	);
	const valueBoundary = nativePairs[0]?.[1].startX;
	const hasWrappedLabel =
		valueBoundary !== undefined &&
		lines
			.map(splitIntoCells)
			.some((row) => row.length === 1 && row[0].startX < valueBoundary);
	const hasStyledRecordLabels =
		nativePairs.length >= 2 &&
		labelFonts.size > 0 &&
		[...labelFonts].every((font) => !valueFonts.has(font)) &&
		hasSeparatedRecordRows(nativePairLines) &&
		!hasWrappedLabel &&
		!nativePairs.some(([label]) => isListLabel(label.text));
	if (!hasDefinitionHeading && hasStyledRecordLabels) return 'table';

	const termRows = pairs.filter(
		([term, definition]) =>
			/\p{L}/u.test(term) &&
			!isNumericTableCell(definition) &&
			term.length <= 48 &&
			definition.split(/\s+/).length >= (hasDefinitionHeading ? 2 : 6)
	);
	const singleWordTerms = lines
		.map(splitIntoCells)
		.filter(
			(row) => row.length === 2 && row[0].text.split(/\s+/).length === 1
		);
	const cells = lines.map(splitIntoCells);
	const boundary = cells.find((row) => row.length === 2)?.[1].startX;
	const hasWrappedDefinition =
		boundary !== undefined &&
		cells.some((row) => row.length === 1 && row[0].startX >= boundary) &&
		pairs.some((row) => /[.!?؟。]$/.test(row[1]));
	if (
		pairs.length === populated.length &&
		!hasShortHeader &&
		termRows.length >= 2 &&
		(singleWordTerms.length * 2 >= termRows.length || hasWrappedDefinition)
	)
		return 'definitions';
	const hasAnnotatedValues =
		populated.filter((row) => row.slice(1).some(isAnnotatedValueCell))
			.length >= 2;
	const longRows = populated.filter((row) => row.some(isLongTableCell));
	const cellCount = rows.reduce((sum, row) => sum + row.length, 0);
	const occupied = rows.flat().filter(Boolean).length;
	const hasParagraphLayout =
		longRows.length * 2 >= populated.length &&
		(rows[0].length <= 2 ||
			occupied < cellCount * 0.6 ||
			!hasStableColumnGaps(lines));
	const hasIdentifierRecords =
		populated.length >= 2 &&
		populated.every(
			([label]) =>
				label.length >= 4 && label.length <= 24 && /\p{N}/u.test(label)
		);
	const hasDelimitedValues =
		pairs.length >= 2 &&
		pairs.every(
			([label, value]) =>
				label.split(/\s+/).length >= 2 &&
				value.split(/[,،]/).length >= 3 &&
				!/[.!?؟。]$/.test(value)
		);
	const hasUnwrappedRecords =
		pairs.length === populated.length &&
		lines.length === populated.length &&
		pairs.every(
			([label, value]) =>
				label.split(/\s+/).length >= 2 && value.length > 0
		) &&
		(hasSeparatedRecordRows(lines) ||
			(pairs.length >= MIN_COLUMN_PROSE_LINES &&
				nativePairs.length === lines.length &&
				nativePairs.every(
					([, value]) => value.startX === valueBoundary
				) &&
				pairs.every(
					([label]) => /^\p{Lu}/u.test(label) && !/[.!?]$/.test(label)
				)));
	if (
		hasParagraphLayout &&
		!hasNumericGrid &&
		!hasAlignedNumericColumns(lines) &&
		!hasAnnotatedValues &&
		!hasIdentifierRecords &&
		!hasDelimitedValues &&
		!hasUnwrappedRecords
	)
		return 'unstructured';

	return 'table';
};

const hasSeparatedRecordRows = (lines: PdfLine[]): boolean =>
	lines
		.slice(1)
		.every(
			(line, index) =>
				lines[index].baseY - line.baseY >= line.baseHeight * 1.5
		);

// A list numbers its items in order with no header naming the columns; a table's "No." column sits under a header beside value columns.
const isSequenceMarkerList = (rows: string[][]): boolean => {
	const columnCount = rows[0].length;
	if (columnCount < 2 || columnCount > 3) return false;
	const markers = rows.flatMap((row) => {
		const column = row.findIndex(Boolean);
		const readings = readSequenceMarker(row[column]);
		const isMarkerColumn =
			column === 0 || (column === 1 && columnCount === 3);
		return readings.size > 0 && isMarkerColumn
			? [{ row, column, readings }]
			: [];
	});
	// A third column is a list only as an indented sub-list; otherwise it is a column of values beside the numbered entries.
	const hasSubList = markers.some((marker) => marker.column === 1);
	return (
		(columnCount === 2 || hasSubList) &&
		!rows.some((row) => row.slice(1).some(isAnnotatedValueCell)) &&
		markers[0]?.row === rows[0] &&
		markers.length >= rows.length * 0.8 &&
		hasIncreasingMarkers(markers)
	);
};

type SequenceMarkerKind = 'number' | 'letter' | 'roman';

const SEQUENCE_MARKER_PATTERN =
	/^(?:§\s*(?<section>\d{1,3})|\((?<bracketed>\d{1,3}|[a-z]|[ivxl]{1,8})\)|(?<suffixed>\d{1,3}|[a-z]|[ivxl]{1,8})[.)])$/i;
const ROMAN_NUMERAL_VALUES: Record<string, number> = {
	i: 1,
	v: 5,
	x: 10,
	l: 50,
};

// A lone "i", "v" or "x" is a letter or a roman numeral, so each reading is kept until the sequence settles which one it is.
const readSequenceMarker = (text: string): Map<SequenceMarkerKind, number> => {
	const groups = SEQUENCE_MARKER_PATTERN.exec(text.trim())?.groups;
	const label = groups?.section ?? groups?.bracketed ?? groups?.suffixed;
	const readings = new Map<SequenceMarkerKind, number>();
	if (label === undefined) return readings;
	const lowerLabel = label.toLowerCase();
	if (/^\d+$/.test(label)) readings.set('number', Number(label));
	if (/^[a-z]$/.test(lowerLabel))
		readings.set('letter', lowerLabel.charCodeAt(0) - 96);
	if (ROMAN_PAGE_NUMBER_PATTERN.test(lowerLabel))
		readings.set('roman', readRomanNumeral(lowerLabel));
	return readings;
};

const readRomanNumeral = (numeral: string): number => {
	const values = Array.from(numeral, (digit) => ROMAN_NUMERAL_VALUES[digit]);
	return values.reduce((sum, value, index) => {
		const nextValue = values[index + 1];
		const isSubtracted = nextValue !== undefined && value < nextValue;
		return isSubtracted ? sum - value : sum + value;
	}, 0);
};

// An indented sub-list restarts its markers under each item of the list above it.
const hasIncreasingMarkers = (
	markers: { column: number; readings: Map<SequenceMarkerKind, number> }[]
): boolean => {
	const previousByColumn = new Map<number, Map<SequenceMarkerKind, number>>();
	for (const { column, readings } of markers) {
		for (const deeperColumn of previousByColumn.keys()) {
			if (deeperColumn > column) previousByColumn.delete(deeperColumn);
		}
		const previous = previousByColumn.get(column);
		const increasing =
			previous === undefined
				? readings
				: keepIncreasingReadings(previous, readings);
		if (increasing.size === 0) return false;
		previousByColumn.set(column, increasing);
	}
	return true;
};

const keepIncreasingReadings = (
	previous: Map<SequenceMarkerKind, number>,
	readings: Map<SequenceMarkerKind, number>
): Map<SequenceMarkerKind, number> => {
	const increasing = [...readings].filter(([kind, value]) => {
		const previousValue = previous.get(kind);
		return previousValue !== undefined && previousValue < value;
	});
	return new Map(increasing);
};

// Justified prose stretches every line across the block, so its wide word gaps line up by chance but move from line to line, while a table leaves at least one gutter empty on every row; a one-cell section label may span the gutter.
const isJustifiedProse = (regionLines: PdfLine[]): boolean => {
	const lines = regionLines.filter(
		(line) => splitIntoCells(line).length >= 2
	);
	if (lines.length < 2) return false;
	// Running text fills each line with words; short cells of one to three words or unit-suffixed figures ("3.9k", "12%") are table evidence.
	const medianWordCount = measureMedian(
		lines.map((line) => renderLineText(line).trim().split(/\s+/).length)
	);
	const cells = lines.flatMap(splitIntoCells);
	const multiWordCells = cells.filter(
		(cell) => cell.text.split(/\s+/).length >= 2
	);
	if (
		medianWordCount < MIN_SENTENCE_WORDS ||
		multiWordCells.length * 2 < cells.length
	)
		return false;
	// Cells split at COLUMN_GAP, so a gutter that wide is real however large the body or header type is.
	const gutterWidth = Math.min(COLUMN_GAP, medianLineHeight(lines));
	const left = Math.min(...lines.map((line) => line.minX));
	const right = Math.max(...lines.map(lineEndX));
	const fullWidthLines = lines.filter(
		(line) =>
			line.minX - left <= gutterWidth &&
			right - lineEndX(line) <= gutterWidth
	);
	if (fullWidthLines.length < lines.length * 0.7) return false;
	const inkSpans = lines
		.flatMap((line) => line.items.filter(isContentItem))
		.map((item) => ({ start: item.x, end: item.x + item.width }))
		.toSorted((a, b) => a.start - b.start);
	let inkEnd = left;
	for (const span of inkSpans) {
		if (span.start - inkEnd >= gutterWidth) return false;
		inkEnd = Math.max(inkEnd, span.end);
	}
	return true;
};

const isListLabel = (text: string): boolean =>
	PDF_BULLET_CELL_PATTERN.test(text) ||
	PDF_BULLET_PATTERN.test(text) ||
	/^(?:\d+[.)]|\(\p{L}\)|\p{L}[.)]|[§\uE000-\uF8FF])(?:\s|$)/u.test(text);

const isNumericTableCell = (text: string): boolean =>
	VALUE_CELL_PATTERN.test(text) && /\p{N}/u.test(text);

const isAnnotatedValueCell = (text: string): boolean =>
	isNumericTableCell(text) ||
	(/^[(+−-]?\p{N}/u.test(text) &&
		/\p{L}/u.test(text) &&
		text.split(/\s+/).length <= 6);

const hasLeaderDots = (text: string): boolean =>
	/[.…·](?:\s*[.…·]){2,}/u.test(text);

const isLongTableCell = (text: string): boolean =>
	text.split(/\s+/).length >= 6 || text.length >= 80;

const hasStableColumnGaps = (lines: PdfLine[]): boolean => {
	const gaps = lines.map((line) => measureItemGaps(line.items, COLUMN_GAP));
	return gaps.some((row, index) => {
		const others = gaps.filter(
			(other, otherIndex) => otherIndex !== index && other.length > 0
		);
		if (others.length === 0) return false;
		const stable = row.filter(
			(gap) =>
				countRowsSharingGap(gap, others, lines[index].baseHeight) * 2 >=
				others.length
		);
		return stable.length >= 2;
	});
};

const hasAlignedNumericColumns = (lines: PdfLine[]): boolean => {
	const pairs = lines.flatMap((line) => {
		const numbers = line.items.filter(
			(item) => !item.isFigureText && isNumericTableCell(item.text)
		);
		if (numbers.length < 2) return [];
		return [
			{
				left: numbers[0].x,
				right: numbers[numbers.length - 1].x,
				height: line.baseHeight,
			},
		];
	});
	return pairs.some((pair, index) =>
		pairs
			.slice(index + 1)
			.some(
				(other) =>
					Math.abs(pair.left - other.left) <= pair.height &&
					Math.abs(pair.right - other.right) <= pair.height
			)
	);
};

// A contents entry points at a bare page number, roman numeral or page range; an amount ("237,065", "$709,449", "4.2") is a table value, not a page.
const CONTENTS_PAGE_REFERENCE_PATTERN =
	/(?:(?:^|\s|\.{2,}|…)\d{1,4}(?:[–-]\d{1,4})?|\b[ivxlcdm]{1,8})$/i;

const buildDefinitionRows = (
	lines: PdfLine[],
	fallback: string[][],
	shouldJoinTermLines: boolean
): string[][] => {
	const perLine = lines.map(splitIntoCells);
	const pairedLines = lines.filter((_, index) => perLine[index].length === 2);
	const rowGaps = pairedLines
		.slice(1)
		.map((line, index) => pairedLines[index].baseY - line.baseY)
		.filter((gap) => gap > 0)
		.toSorted((a, b) => a - b);
	const ordinaryGap = rowGaps[Math.floor((rowGaps.length - 1) / 2)];
	const firstPair = perLine.find((cells) => cells.length === 2);
	if (!firstPair || perLine.some((cells) => cells.length > 2))
		return fallback;
	const boundary = (firstPair[0].endX + firstPair[1].startX) / 2;
	const rows: string[][] = [];
	let previousLine: PdfLine | undefined;
	for (const [index, cells] of perLine.entries()) {
		const line = lines[index];
		const term = cells
			.filter((cell) => cellCenter(cell) < boundary)
			.map((cell) => cell.text)
			.join(' ');
		const definition = cells
			.filter((cell) => cellCenter(cell) >= boundary)
			.map((cell) => cell.text)
			.join(' ');
		const previous = rows.at(-1);
		const isCitation = /^[[(]/.test(term);
		const hasParagraphGap =
			previousLine !== undefined &&
			previousLine.baseY - line.baseY > line.baseHeight * 1.6;
		const nextCells = perLine[index + 1];
		const hasCitationTail =
			previous !== undefined &&
			previousLine !== undefined &&
			nextCells !== undefined &&
			nextCells.length === 1 &&
			/^[[(]/.test(nextCells[0].text) &&
			nextCells[0].startX < boundary &&
			previous[0].split(/\s+/).length >= 2 &&
			term.split(/\s+/).length === 1 &&
			/^\p{Ll}/u.test(definition) &&
			previousLine.baseY - line.baseY <= line.baseHeight * 1.3 &&
			line.baseY - lines[index + 1].baseY <= line.baseHeight * 1.3;
		const hasWrapGap =
			hasCitationTail ||
			(previousLine !== undefined &&
				ordinaryGap !== undefined &&
				previousLine.baseY - line.baseY + line.baseHeight * 0.25 <
					ordinaryGap &&
				previousLine.baseY - line.baseY <= line.baseHeight * 1.5);
		const startsDefinition =
			previous === undefined ||
			(term.length > 0 &&
				definition.length > 0 &&
				(!shouldJoinTermLines || !hasWrapGap)) ||
			(term.length > 0 &&
				!isCitation &&
				(hasParagraphGap || /[.!?؟。]$/.test(previous[1])));
		if (startsDefinition) rows.push([term, definition]);
		else {
			previous[0] = `${previous[0]} ${term}`.trim();
			previous[1] = `${previous[1]} ${definition}`.trim();
		}
		previousLine = line;
	}
	return rows;
};

// The hyphen stays: a compound like "English-to-German" or "Multi-Scale" breaks the same way as a hyphenated word, and dropping it would corrupt the compound.
const joinBrokenLine = (textBeforeBreak: string, textAfterBreak: string) => {
	const isHyphenatedBreak =
		/\p{L}-$/u.test(textBeforeBreak) &&
		/^[\p{L}\p{N}]/u.test(textAfterBreak);
	const isUnspacedScriptBreak =
		ENDS_IN_UNSPACED_SCRIPT.test(textBeforeBreak) &&
		STARTS_IN_UNSPACED_SCRIPT.test(textAfterBreak);
	return isHyphenatedBreak || isUnspacedScriptBreak
		? `${textBeforeBreak}${textAfterBreak}`
		: `${textBeforeBreak} ${textAfterBreak}`;
};

// A line that starts mid-sentence or breaks a word with a hyphen continues running text, which table cells rarely do.
const isColumnContinuationText = (text: string): boolean =>
	isMidSentenceText(text) ||
	(/\p{L}-$/u.test(text) &&
		text.split(/\s+/).length >= MIN_COLUMN_PROSE_LINE_WORDS);

const isMidSentenceText = (text: string): boolean =>
	/^\p{Ll}/u.test(text) &&
	text.split(/\s+/).length >= MIN_COLUMN_PROSE_LINE_WORDS;

const normalizedMarginText = (line: PdfLine): string =>
	renderLineText(line).replace(/\s+/g, ' ').trim().toLocaleLowerCase();

const isMarginLine = (line: PdfLine, pageHeight: number): boolean =>
	line.baseY <= pageHeight * PAGE_MARGIN_RATIO ||
	line.baseY >= pageHeight * (1 - PAGE_MARGIN_RATIO);

const lineEndX = (line: PdfLine): number =>
	Math.max(...line.items.map((item) => item.x + item.width));

// A bare number may be a table value or a figure label, so it reads as a page number only where page numbers sit: centred on the page or the body, or at an outer edge of the body.
const isPlacedLikePageNumber = (
	line: PdfLine,
	page: PdfLayoutPage,
	pageLines: PdfLine[]
): boolean => {
	const bodyLines = pageLines.filter(
		(pageLine) => !isMarginLine(pageLine, page.height)
	);
	if (!bodyLines.length) return true;
	const bodyStart = Math.min(...bodyLines.map((bodyLine) => bodyLine.minX));
	const bodyEnd = Math.max(...bodyLines.map(lineEndX));
	const tolerance = page.width * PAGE_NUMBER_ALIGNMENT_RATIO;
	const lineCenter = (line.minX + lineEndX(line)) / 2;
	const isCentered = [page.width / 2, (bodyStart + bodyEnd) / 2].some(
		(center) => Math.abs(lineCenter - center) <= tolerance
	);
	const isAtOuterEdge =
		line.minX <= bodyStart + tolerance ||
		lineEndX(line) >= bodyEnd - tolerance;
	return isCentered || isAtOuterEdge;
};

const isPageNumberText = (
	line: PdfLine,
	page: PdfLayoutPage,
	pageLines: PdfLine[],
	pattern: RegExp
): boolean => {
	const text = renderLineText(line);
	if (!pattern.test(text)) return false;
	const isBareNumber =
		BARE_PAGE_NUMBER_PATTERN.test(text) ||
		ROMAN_PAGE_NUMBER_PATTERN.test(text);
	return !isBareNumber || isPlacedLikePageNumber(line, page, pageLines);
};

const isPageNumberLine = (
	line: PdfLine,
	page: PdfLayoutPage,
	pageLines: PdfLine[]
): boolean =>
	isPageNumberText(line, page, pageLines, PAGE_NUMBER_PATTERN) ||
	isPageNumberText(line, page, pageLines, ROMAN_PAGE_NUMBER_PATTERN);

const isStandalonePageNumber = (
	line: PdfLine,
	page: PdfLayoutPage,
	pageLines: PdfLine[]
): boolean =>
	isMarginLine(line, page.height) && isPageNumberLine(line, page, pageLines);

// Footnotes, references and sentences share furniture words (journal, doi, published), so they stay even in the margin band.
const isReadableContentText = (text: string): boolean => {
	const isSentence =
		isLowercaseSentenceText(text) && /[.!?]["”’')\]]*$/.test(text.trim());
	const isFootnote =
		FOOTNOTE_MARKER_PATTERN.test(text) &&
		listLetterWords(text).some((word) => /^\p{Ll}/u.test(word));
	const isReference =
		(CITATION_PATTERN.test(text) || AUTHOR_INITIAL_PATTERN.test(text)) &&
		!COPYRIGHT_PATTERN.test(text);
	return isFootnote || isReference || isSentence;
};

// ponytail: the lowercase share only reads sentences in cased scripts, so prose in Chinese, Arabic or Hebrew never counts; give it a per-script test if those pages need it.
const isLowercaseSentenceText = (text: string): boolean => {
	const words = listLetterWords(text);
	const lowercaseWords = words.filter((word) => /^\p{Ll}/u.test(word));
	return (
		words.length >= MIN_SENTENCE_WORDS &&
		lowercaseWords.length >= words.length * MIN_SENTENCE_LOWERCASE_SHARE
	);
};

const listLetterWords = (text: string): string[] =>
	text
		.split(/\s+/)
		.filter((word) => /^\p{L}/u.test(word) && !/:\/\/|^www\./i.test(word));

// A single page has no repeats to compare, so its outermost margin lines go only when they read as furniture and are set apart from the next line inward, by a gap or by smaller type than that line, and then only within the outer band.
const findPageFurniture = (
	lines: PdfLine[],
	page: PdfLayoutPage
): Set<PdfLine> => {
	const bodyHeight = dominantTextHeight(lines.flatMap((line) => line.items));
	const isSmall = (line: PdfLine): boolean =>
		line.baseHeight < bodyHeight * 0.9;
	const isInBand = (line: PdfLine): boolean =>
		line.baseY >= page.height * (1 - PAGE_FURNITURE_BAND_RATIO) ||
		line.baseY <= page.height * PAGE_FURNITURE_BAND_RATIO;
	const isFurnitureCandidate = (line: PdfLine): boolean => {
		const text = renderLineText(line);
		const isShort = text.split(/\s+/).length <= MAX_PAGE_FURNITURE_WORDS;
		const isPageNumber = isPageNumberLine(line, page, lines);
		const isFurnitureText =
			PAGE_FURNITURE_PATTERN.test(text) && !isReadableContentText(text);
		return (
			isMarginLine(line, page.height) &&
			isShort &&
			(isPageNumber || isFurnitureText)
		);
	};
	const markOutermostFurniture = (orderedLines: PdfLine[]) => {
		const innerIndex = orderedLines.findIndex(
			(line) => !isFurnitureCandidate(line)
		);
		const block =
			innerIndex === -1
				? orderedLines
				: orderedLines.slice(0, innerIndex);
		const isSetApartFromInnerLine = (
			line: PdfLine,
			index: number
		): boolean => {
			const innerLine = orderedLines.at(index + 1);
			if (!innerLine) return true;
			const isSeparated =
				Math.abs(line.baseY - innerLine.baseY) >=
				bodyHeight * PAGE_FURNITURE_GAP_MULTIPLIER;
			const isSetInSmallerType =
				block.slice(0, index + 1).every(isSmall) && !isSmall(innerLine);
			return isSeparated || isSetInSmallerType;
		};
		const cutIndex = block.findLastIndex(isSetApartFromInnerLine);
		for (const line of block.slice(0, cutIndex + 1)) {
			if (isInBand(line)) furniture.add(line);
		}
	};
	const furniture = new Set<PdfLine>();
	markOutermostFurniture(lines);
	markOutermostFurniture(lines.toReversed());
	return furniture;
};

const removeRepeatedMargins = (pages: PdfLayoutPage[]): PdfLayoutPage[] => {
	const pageLines = pages.map((page) =>
		groupIntoLines(readablePageItems(page.items))
	);
	const pageFurniture = pageLines.map((lines, pageIndex) =>
		findPageFurniture(lines, pages[pageIndex])
	);
	const marginOccurrences = new Map<string, Set<number>>();
	pageLines.forEach((lines, pageIndex) => {
		for (const line of lines) {
			if (!isMarginLine(line, pages[pageIndex].height)) continue;
			const normalized = normalizedMarginText(line);
			if (!normalized || normalized.length > 160) continue;
			const occurrences =
				marginOccurrences.get(normalized) ?? new Set<number>();
			marginOccurrences.set(
				normalized,
				new Set([...occurrences, pageIndex])
			);
		}
	});
	const repeatedMargins = new Set(
		[...marginOccurrences]
			.filter(
				([, occurrences]) =>
					occurrences.size >=
					Math.max(
						MIN_REPEATED_MARGIN_PAGES,
						Math.ceil(pages.length * 0.2)
					)
			)
			.map(([text]) => text)
	);
	const retainedRepeatedMargins = new Set<string>();
	return pages.map((page, pageIndex) => {
		const excludedItems = new Set<PdfLayoutItem>();
		for (const line of pageLines[pageIndex]) {
			const normalized = normalizedMarginText(line);
			const marginLine = isMarginLine(line, page.height);
			const removePageNumber = isStandalonePageNumber(
				line,
				page,
				pageLines[pageIndex]
			);
			const removeRepeated =
				marginLine &&
				repeatedMargins.has(normalized) &&
				retainedRepeatedMargins.has(normalized);
			const shouldRemoveFurniture = pageFurniture[pageIndex].has(line);
			if (removePageNumber || removeRepeated || shouldRemoveFurniture) {
				for (const item of line.items) excludedItems.add(item);
			} else if (marginLine && repeatedMargins.has(normalized)) {
				retainedRepeatedMargins.add(normalized);
			}
		}
		return {
			...page,
			items: readablePageItems(page.items).filter(
				(item) => !excludedItems.has(item)
			),
		};
	});
};

const pageReadingRegions = (
	page: PdfLayoutPage,
	items: PdfLayoutItem[],
	regionLeft: number,
	regionWidth: number,
	bodyHeight: number,
	inheritedGutter: number | null
): PdfLayoutItem[][] => {
	const lines = groupIntoLines(items);

	const midpoint = regionLeft + regionWidth / 2;
	const preliminaryGutters = lines
		.flatMap((line) => {
			const cells = splitAtWideGaps(line);
			const left = cells.filter((cell) => cellCenter(cell) < midpoint);
			const right = cells.filter((cell) => cellCenter(cell) >= midpoint);
			if (!left.length || !right.length) return [];
			const leftEnd = Math.max(...left.map((cell) => cell.endX));
			const rightStart = Math.min(...right.map((cell) => cell.startX));
			const boundary = (leftEnd + rightStart) / 2;
			return rightStart - leftEnd >= page.width * 0.015 &&
				boundary >= regionLeft + regionWidth * 0.3 &&
				boundary <= regionLeft + regionWidth * 0.7
				? [boundary]
				: [];
		})
		.toSorted((a, b) => a - b);
	const initialBoundary =
		preliminaryGutters[Math.floor(preliminaryGutters.length / 2)] ??
		midpoint;
	// Each table exit below keeps the page whole unless a table sits in one column beside prose in the other.
	const readProseColumnsOrWholePage = (): PdfLayoutItem[][] => {
		const proseColumnSplit = findProseColumnSplit(
			page,
			lines,
			regionLeft,
			regionWidth,
			initialBoundary
		);
		return proseColumnSplit === null
			? [items]
			: splitAtColumnGutter({
					page,
					items,
					lines,
					regionLeft,
					regionWidth,
					bodyHeight,
					...proseColumnSplit,
				});
	};
	const balancedRows = lines.filter((line) => {
		const cells = splitAtWideGaps(line);
		if (cells.length < 2 || cells.length > 8) return false;
		const leftCellCount = cells.filter(
			(cell) => cellCenter(cell) < initialBoundary
		).length;
		const rightCellCount = cells.length - leftCellCount;
		return leftCellCount > 0 && leftCellCount === rightCellCount;
	});
	const balancedRowSideTexts = balancedRows.map((line) => {
		const cells = splitAtWideGaps(line);
		const sideText = (isLeftSide: boolean) =>
			cells
				.filter(
					(cell) =>
						cellCenter(cell) < initialBoundary === isLeftSide
				)
				.map((cell) => cell.text)
				.join(' ');
		return [sideText(true), sideText(false)] as const;
	});
	const nonProseBalancedRowCount = balancedRowSideTexts.filter(
		([leftText, rightText]) =>
			!/[.!?]["'’”)\]]*$/.test(leftText) ||
			!/[.!?]["'’”)\]]*$/.test(rightText)
	).length;
	// Justified columns wrap mid-sentence, so their lines rarely end in punctuation and pass for table rows; they do start mid-sentence in lowercase and run several words to the column edge on both sides of the gutter, while a table's label column can read that way but its value columns don't.
	const minContinuationRowsPerSide =
		balancedRowSideTexts.length * MIN_COLUMN_PROSE_CONTINUATION_SHARE;
	const isColumnProse = [0, 1].every(
		(sideIndex) =>
			balancedRowSideTexts.filter((sideSplitRows) =>
				isColumnContinuationText(sideSplitRows[sideIndex])
			).length >= minContinuationRowsPerSide
	);
	const hasWideTableEvidence =
		balancedRows.length >= MIN_COLUMN_PROSE_LINES &&
		!isColumnProse &&
		nonProseBalancedRowCount >=
			Math.max(2, Math.ceil(balancedRows.length * 0.25)) &&
		buildTableRows(balancedRows, 0, false, undefined) !== null;
	if (hasWideTableEvidence) return readProseColumnsOrWholePage();
	const proseLinesOnSide = (
		boundary: number,
		side: 'left' | 'right'
	): PdfLine[] =>
		lines.filter((line) => {
			const sideCells = splitAtWideGaps(line).filter((cell) =>
				side === 'left' ? cell.endX < boundary : cell.startX > boundary
			);
			if (!sideCells.length) return false;
			const textLength = sideCells.reduce(
				(sum, cell) => sum + cell.text.length,
				0
			);
			const width =
				Math.max(...sideCells.map((cell) => cell.endX)) -
				Math.min(...sideCells.map((cell) => cell.startX));
			return textLength >= 24 && width >= page.width * 0.15;
		});
	// Leaders run a row label out to its value columns, so they say nothing about how far the label's text reaches.
	const dualColumnLinesAt = (boundary: number): PdfLine[] =>
		lines.filter((line) => {
			const cells = splitAtWideGaps(line);
			if (cells.length < 2 || cells.length > 8) return false;
			const left = cells.filter((cell) => cellCenter(cell) < boundary);
			const right = cells.filter((cell) => cellCenter(cell) >= boundary);
			if (!left.length || !right.length) return false;
			const leftText = sideTextWithoutLeaders(left);
			const rightText = sideTextWithoutLeaders(right);
			const leftWidth = measureLabelEnd(left) - left[0].startX;
			const rightWidth = measureLabelEnd(right) - right[0].startX;
			return (
				leftText.length >= 24 &&
				rightText.length >= 24 &&
				leftWidth >= page.width * 0.18 &&
				rightWidth >= page.width * 0.18
			);
		});
	// A spanning caption or heading ends a column band and opens the band below, whose few column lines may be too few to find the gutter again, so that band reads its spanning lines first and splits the rest at the gutter of the columns above while none of them crosses it and most of them are prose lines on both sides (a paragraph's short last line is not).
	if (inheritedGutter !== null) {
		const firstColumnLineIndex = lines.findIndex(
			(line) => !crossesGutterAt(line, inheritedGutter, page.width)
		);
		const spanningLines =
			firstColumnLineIndex === -1
				? lines
				: lines.slice(0, firstColumnLineIndex);
		const linesBelowSpanning = lines.slice(spanningLines.length);
		// A paragraph break in both columns keeps them going, but text set more than a blank line below the band that no longer fills both sides of the gutter (a one-sided note, a full-width paragraph) starts after both columns.
		const keepsBothColumns = (blockLines: PdfLine[]): boolean => {
			const cellCenters = blockLines.flatMap((blockLine) =>
				splitAtWideGaps(blockLine).map(cellCenter)
			);
			return (
				cellCenters.some((center) => center < inheritedGutter) &&
				cellCenters.some((center) => center >= inheritedGutter) &&
				!blockLines.some((blockLine) =>
					crossesGutterAt(blockLine, inheritedGutter, page.width)
				)
			);
		};
		const trailingStart = linesBelowSpanning.findIndex((line, index) => {
			const lineAbove = linesBelowSpanning.at(index - 1);
			const isSetBelowBlankLine =
				index > 0 &&
				lineAbove !== undefined &&
				lineAbove.baseY - line.baseY >
					Math.max(bodyHeight, lineAbove.baseHeight) * 2;
			return (
				isSetBelowBlankLine &&
				!keepsBothColumns(linesBelowSpanning.slice(index))
			);
		});
		const columnBandLines =
			trailingStart === -1
				? linesBelowSpanning
				: linesBelowSpanning.slice(0, trailingStart);
		const trailingLines = linesBelowSpanning.slice(columnBandLines.length);
		const sideSplitCells = columnBandLines.flatMap((line) => {
			const cells = splitAtWideGaps(line);
			const leftCells = cells.filter(
				(cell) => cellCenter(cell) < inheritedGutter
			);
			const rightCells = cells.slice(leftCells.length);
			return leftCells.length > 0 && rightCells.length > 0
				? [{ leftCells, rightCells }]
				: [];
		});
		const proseColumnLines = dualColumnLinesAt(inheritedGutter).filter(
			(line) => columnBandLines.includes(line)
		);
		// Rows of which at least half keep a side of nothing but amounts are a table's value columns, however few; one equation number or year beside more prose rows is not.
		const valueSideRowCount = sideSplitCells.filter(
			({ leftCells, rightCells }) =>
				isValueCellSide(leftCells) || isValueCellSide(rightCells)
		).length;
		const hasValueSide = valueSideRowCount * 2 >= sideSplitCells.length;
		const isSplitAtInheritedGutter =
			proseColumnLines.length > 0 &&
			proseColumnLines.length * 2 >= sideSplitCells.length &&
			!hasValueSide &&
			!columnBandLines.some((line) =>
				crossesGutterAt(line, inheritedGutter, page.width)
			);
		if (isSplitAtInheritedGutter) {
			// Line membership decides where a word goes, since a tall glyph can lift a line's top past a caption just above it; whitespace items belong to no line and split halfway between the two lines.
			const spanningLineItems = new Set(
				spanningLines.flatMap((line) => line.items)
			);
			const trailingLineItems = new Set(
				trailingLines.flatMap((line) => line.items)
			);
			const lastSpanningLine = spanningLines.at(-1);
			const firstTrailingLine = trailingLines.at(0);
			const columnBandTopY =
				lastSpanningLine === undefined
					? Number.POSITIVE_INFINITY
					: (lastSpanningLine.baseY + columnBandLines[0].baseY) / 2;
			const columnBandBottomY =
				firstTrailingLine === undefined
					? Number.NEGATIVE_INFINITY
					: (columnBandLines[columnBandLines.length - 1].baseY +
							firstTrailingLine.baseY) /
						2;
			const isSpanningItem = (item: PdfLayoutItem): boolean =>
				spanningLineItems.has(item) ||
				(!isContentItem(item) && item.y > columnBandTopY);
			const isTrailingItem = (item: PdfLayoutItem): boolean =>
				trailingLineItems.has(item) ||
				(!isContentItem(item) && item.y < columnBandBottomY);
			const spanningItems = items.filter(isSpanningItem);
			const trailingItems = items.filter(isTrailingItem);
			const columnItems = items.filter(
				(item) => !isSpanningItem(item) && !isTrailingItem(item)
			);
			const leftItems = columnItems.filter(
				(item) => item.x + item.width / 2 < inheritedGutter
			);
			const rightItems = columnItems.filter(
				(item) => item.x + item.width / 2 >= inheritedGutter
			);
			const sidesInReadingOrder = isRtlItems(page.items)
				? [rightItems, leftItems]
				: [leftItems, rightItems];
			// What follows the gap can be another column block, so it is read as a region of its own.
			const trailingRegions =
				trailingItems.length > 0
					? pageReadingRegions(
							page,
							trailingItems,
							regionLeft,
							regionWidth,
							bodyHeight,
							inheritedGutter
						)
					: [];
			return [
				spanningItems,
				...sidesInReadingOrder,
				...trailingRegions,
			].filter((regionItems) => regionItems.length > 0);
		}
	}
	const initialDualColumnLines = dualColumnLinesAt(initialBoundary);
	const gutterSpanningTableRows = lines.filter((line) =>
		spansGutterAsOneTable(line, initialBoundary)
	);
	const hasGutterSpanningTable =
		gutterSpanningTableRows.length >= MIN_COLUMN_PROSE_LINES &&
		gutterSpanningTableRows.length * 2 >= initialDualColumnLines.length &&
		buildTableRows(gutterSpanningTableRows, 0, false, undefined) !== null;
	if (hasGutterSpanningTable) return readProseColumnsOrWholePage();
	if (hasLabeledValueTable(lines, initialBoundary))
		return readProseColumnsOrWholePage();
	const initialLeftProseLines = proseLinesOnSide(initialBoundary, 'left');
	const initialRightProseLines = proseLinesOnSide(initialBoundary, 'right');
	const sideIntervalsOverlap =
		initialLeftProseLines.length > 0 &&
		initialRightProseLines.length > 0 &&
		Math.min(
			initialLeftProseLines[0].baseY,
			initialRightProseLines[0].baseY
		) -
			Math.max(
				initialLeftProseLines[initialLeftProseLines.length - 1].baseY,
				initialRightProseLines[initialRightProseLines.length - 1].baseY
			) >=
			bodyHeight * 3;
	// Inside a column, a short paragraph end beside a few long lines looks like a sidebar, so only a full-width band can hold one.
	const hasSidebarEvidence =
		regionWidth >= page.width &&
		sideIntervalsOverlap &&
		Math.min(initialLeftProseLines.length, initialRightProseLines.length) >=
			3 &&
		Math.max(initialLeftProseLines.length, initialRightProseLines.length) >=
			MIN_COLUMN_PROSE_LINES;
	const hasDualColumnEvidence =
		initialDualColumnLines.length >= MIN_COLUMN_PROSE_LINES &&
		initialDualColumnLines.length / Math.max(lines.length, 1) >= 0.12;
	if (!hasDualColumnEvidence && !hasSidebarEvidence)
		return readShortProseColumns({
			page,
			items,
			lines,
			regionLeft,
			regionWidth,
			bodyHeight,
			inheritedGutter,
		});

	const gutterEvidenceLines = hasDualColumnEvidence
		? initialDualColumnLines
		: lines.filter((line) => {
				const cells = splitAtWideGaps(line);
				return (
					cells.some(
						(cell) =>
							cellCenter(cell) < initialBoundary
					) &&
					cells.some(
						(cell) =>
							cellCenter(cell) >= initialBoundary
					)
				);
			});
	const gutterCandidates = gutterEvidenceLines
		.map((line) => {
			const cells = splitAtWideGaps(line);
			const leftEnd = Math.max(
				...cells
					.filter(
						(cell) =>
							cellCenter(cell) < initialBoundary
					)
					.map((cell) => cell.endX)
			);
			const rightStart = Math.min(
				...cells
					.filter(
						(cell) =>
							cellCenter(cell) >= initialBoundary
					)
					.map((cell) => cell.startX)
			);
			return {
				boundary:
					rightStart > leftEnd
						? (leftEnd + rightStart) / 2
						: initialBoundary,
				width: Math.max(0, rightStart - leftEnd),
			};
		})
		.filter(
			(candidate) =>
				candidate.boundary >= regionLeft + regionWidth * 0.3 &&
				candidate.boundary <= regionLeft + regionWidth * 0.7
		)
		.toSorted((a, b) => a.boundary - b.boundary);
	const boundary =
		gutterCandidates[Math.floor(gutterCandidates.length / 2)]?.boundary ??
		initialBoundary;
	const gutterWidths = gutterCandidates
		.map((candidate) => candidate.width)
		.toSorted((a, b) => a - b);
	const medianGutterWidth =
		gutterWidths[Math.floor(gutterWidths.length / 2)] ?? 0;
	const dualColumnLines = dualColumnLinesAt(boundary);
	let longestRun: PdfLine[] = [];
	let currentRun: PdfLine[] = [];
	for (const line of dualColumnLines) {
		const previous = currentRun[currentRun.length - 1];
		if (
			previous &&
			previous.baseY - line.baseY > bodyHeight * COLUMN_RUN_GAP_RATIO
		) {
			if (currentRun.length > longestRun.length) longestRun = currentRun;
			currentRun = [];
		}
		currentRun = [...currentRun, line];
	}
	if (currentRun.length > longestRun.length) longestRun = currentRun;
	const minimumRunLines =
		medianGutterWidth >= page.width * 0.08 ? 3 : MIN_COLUMN_PROSE_LINES;
	const useSidebarEvidence =
		longestRun.length < minimumRunLines && hasSidebarEvidence;
	if (longestRun.length < minimumRunLines && !useSidebarEvidence)
		return [items];
	if (
		useSidebarEvidence &&
		(initialLeftProseLines.length === 0 ||
			initialRightProseLines.length === 0)
	)
		return [items];
	const columnStartY = useSidebarEvidence
		? Math.max(
				initialLeftProseLines[0].baseY,
				initialRightProseLines[0].baseY
			)
		: (
				longestRun.find(
					(line) => !crossesGutterAt(line, boundary, page.width)
				) ?? longestRun[0]
			).baseY;
	const columnEndY = useSidebarEvidence
		? Math.max(
				initialLeftProseLines[initialLeftProseLines.length - 1].baseY,
				initialRightProseLines[initialRightProseLines.length - 1].baseY
			)
		: longestRun[longestRun.length - 1].baseY;
	return splitAtColumnGutter({
		page,
		items,
		lines,
		regionLeft,
		regionWidth,
		bodyHeight,
		gutterX: boundary,
		columnStartY,
		columnEndY,
		isColumnBreak: (line) => crossesGutterAt(line, boundary, page.width),
	});
};

// The column band runs from columnStartY, extended up over the column lines just above it, down to the first line below columnEndY that breaks the columns.
const splitAtColumnGutter = ({
	page,
	items,
	lines,
	regionLeft,
	regionWidth,
	bodyHeight,
	gutterX,
	columnStartY,
	columnEndY,
	isColumnBreak,
}: {
	page: PdfLayoutPage;
	items: PdfLayoutItem[];
	lines: PdfLine[];
	regionLeft: number;
	regionWidth: number;
	bodyHeight: number;
	gutterX: number;
	columnStartY: number;
	columnEndY: number;
	isColumnBreak: (line: PdfLine) => boolean;
}): PdfLayoutItem[][] => {
	const initialColumnLineIndex = lines.findIndex(
		(line) => line.baseY === columnStartY
	);
	let extendedColumnLineIndex = initialColumnLineIndex;
	while (extendedColumnLineIndex > 0) {
		const previous = lines[extendedColumnLineIndex - 1];
		const current = lines[extendedColumnLineIndex];
		if (previous.baseY - current.baseY > bodyHeight * COLUMN_RUN_GAP_RATIO)
			break;
		if (isColumnBreak(previous)) break;
		extendedColumnLineIndex -= 1;
	}
	const extendedColumnStartY = lines[extendedColumnLineIndex].baseY;
	const topBoundary =
		extendedColumnStartY + bodyHeight * COLUMN_BAND_EDGE_RATIO;
	const fullWidthLine = lines.find(
		(line) => line.baseY < columnEndY && isColumnBreak(line)
	);
	const bottomBoundary = fullWidthLine
		? fullWidthLine.baseY +
			fullWidthLine.baseHeight * COLUMN_BAND_EDGE_RATIO
		: -Infinity;
	const topItems = items.filter((item) => item.y > topBoundary);
	const columnItems = items.filter(
		(item) => item.y <= topBoundary && item.y > bottomBoundary
	);
	const leftItems = columnItems.filter(
		(item) => item.x + item.width / 2 < gutterX
	);
	const rightItems = columnItems.filter(
		(item) => item.x + item.width / 2 >= gutterX
	);
	const bottomItems = items.filter((item) => item.y <= bottomBoundary);
	// Each part can hold its own columns: a column may split again (three or more columns) and the bands above and below may use another layout.
	const leftSubregion = {
		items: leftItems,
		left: regionLeft,
		width: gutterX - regionLeft,
		inheritedGutter: null,
	};
	const rightSubregion = {
		items: rightItems,
		left: gutterX,
		width: regionLeft + regionWidth - gutterX,
		inheritedGutter: null,
	};
	const columnSubregionsInReadingOrder = isRtlItems(page.items)
		? [rightSubregion, leftSubregion]
		: [leftSubregion, rightSubregion];
	const subregions = [
		{
			items: topItems,
			left: regionLeft,
			width: regionWidth,
			inheritedGutter: null,
		},
		...columnSubregionsInReadingOrder,
		{
			items: bottomItems,
			left: regionLeft,
			width: regionWidth,
			inheritedGutter: gutterX,
		},
	];
	return subregions
		.filter((subregion) => subregion.items.length > 0)
		.flatMap((subregion) =>
			subregion.items.length < items.length
				? pageReadingRegions(
						page,
						subregion.items,
						subregion.left,
						subregion.width,
						bodyHeight,
						subregion.inheritedGutter
					)
				: [subregion.items]
		);
};

const readShortProseColumns = ({
	page,
	items,
	lines,
	regionLeft,
	regionWidth,
	bodyHeight,
	inheritedGutter,
}: {
	page: PdfLayoutPage;
	items: PdfLayoutItem[];
	lines: PdfLine[];
	regionLeft: number;
	regionWidth: number;
	bodyHeight: number;
	inheritedGutter: number | null;
}): PdfLayoutItem[][] => {
	const shortProseColumns = findShortProseColumns(
		lines,
		regionWidth,
		bodyHeight
	);
	if (shortProseColumns === null) return [items];
	const { run, bands } = shortProseColumns;
	const hasDrawnTable =
		run.some((line) =>
			line.items.some((item) => item.tableCellIndex !== undefined)
		) || hasRuledTableRegion(run, page.horizontalRules, page.verticalRules);
	if (hasDrawnTable) return [items];
	const isInsideColumns = (line: PdfLine): boolean =>
		splitIntoCells(line).every((cell) =>
			bands.some(
				(band) =>
					cell.startX >= band.start - bodyHeight &&
					cell.endX <= band.end + bodyHeight
			)
		);
	const runEnd = run[run.length - 1];
	const previousColumnTexts = bands.map((_, column) =>
		joinColumnCells(splitIntoCells(runEnd), bands, column)
	);
	// A short ending either continues its column's unfinished sentence or ends a paragraph, so a value or a fresh unfinished line after a finished paragraph starts what follows the columns.
	const isProseCell = (cell: Cell): boolean => {
		const previousText = previousColumnTexts[columnForCell(cell, bands)];
		return (
			!isNumericTableCell(cell.text) &&
			(!endsSentence(previousText) || endsSentence(cell.text))
		);
	};
	let lastColumnLine = runEnd;
	for (const line of lines.slice(lines.indexOf(runEnd) + 1)) {
		const cells = splitIntoCells(line);
		const isColumnEnding =
			lastColumnLine.baseY - line.baseY <=
				bodyHeight * COLUMN_RUN_GAP_RATIO &&
			isInsideColumns(line) &&
			!isDrawnTableLine(line, page.horizontalRules) &&
			cells.every(isProseCell);
		if (!isColumnEnding) break;
		for (const cell of cells)
			previousColumnTexts[columnForCell(cell, bands)] = cell.text;
		lastColumnLine = line;
	}
	const heading = lines[lines.indexOf(run[0]) - 1];
	const hasColumnHeadings =
		heading !== undefined &&
		heading.baseY - run[0].baseY <= bodyHeight * COLUMN_RUN_GAP_RATIO &&
		isInsideColumns(heading) &&
		splitIntoCells(heading).length === bands.length &&
		splitIntoCells(heading).every(
			(cell, index) => columnForCell(cell, bands) === index
		);
	// A named header above aligned lowercase entries is a table. Prose columns usually start with a new sentence.
	if (
		hasColumnHeadings &&
		isTableHeaderLine(splitIntoCells(heading)) &&
		splitIntoCells(run[0]).every((cell) => /^\p{Ll}/u.test(cell.text))
	)
		return [items];
	const firstLine = hasColumnHeadings ? heading : run[0];
	const topBoundary = firstLine.baseY + bodyHeight * COLUMN_BAND_EDGE_RATIO;
	const bottomBoundary =
		lastColumnLine.baseY - bodyHeight * COLUMN_BAND_EDGE_RATIO;
	const readOutsideBand = (outsideItems: PdfLayoutItem[]) =>
		outsideItems.length > 0
			? pageReadingRegions(
					page,
					outsideItems,
					regionLeft,
					regionWidth,
					bodyHeight,
					inheritedGutter
				)
			: [];
	const columnItems = items.filter(
		(item) => item.y <= topBoundary && item.y >= bottomBoundary
	);
	const columns = bands.map((_, column) =>
		columnItems.filter(
			(item) =>
				columnForCell(
					{ startX: item.x, endX: item.x + item.width },
					bands
				) === column
		)
	);
	return [
		...readOutsideBand(items.filter((item) => item.y > topBoundary)),
		...(isRtlItems(page.items) ? columns.toReversed() : columns),
		...readOutsideBand(items.filter((item) => item.y < bottomBoundary)),
	].filter((regionItems) => regionItems.length > 0);
};

const endsSentence = (text: string): boolean => /[.!?:]["'”’)\]]*$/u.test(text);

const isDrawnTableLine = (
	line: PdfLine,
	horizontalRules: PdfLayoutRule[] | undefined
): boolean => {
	const isInDrawnCell = line.items.some(
		(item) => item.tableCellIndex !== undefined
	);
	const coveringRules = (horizontalRules ?? []).filter(
		(rule) =>
			rule.x <= line.minX + line.baseHeight &&
			rule.x + rule.width >= lineEndX(line) - line.baseHeight
	);
	const isBetweenRules =
		coveringRules.some(
			(rule) =>
				rule.y > line.baseY &&
				rule.y <= line.baseY + line.baseHeight * 2
		) &&
		coveringRules.some(
			(rule) =>
				rule.y < line.baseY && rule.y >= line.baseY - line.baseHeight
		);
	return isInDrawnCell || isBetweenRules;
};

// Three or more equal columns of running text can stop after a few lines, too few to find a gutter from; each column still wraps mid-sentence into lowercase, while a wrapped table starts rows that open in no column in lowercase (amounts, brackets, capitals).
const findShortProseColumns = (
	lines: PdfLine[],
	regionWidth: number,
	bodyHeight: number
): { run: PdfLine[]; bands: ColumnBand[] } | null => {
	const isColumnRow = (line: PdfLine): boolean => {
		const cells = splitIntoCells(line);
		return (
			cells.length >= MIN_SHORT_PROSE_COLUMNS &&
			cells.every(
				(cell) =>
					cell.endX - cell.startX >=
					regionWidth * MIN_PROSE_COLUMN_WIDTH_SHARE
			)
		);
	};
	const runs: PdfLine[][] = [];
	for (const [index, line] of lines.entries()) {
		if (!isColumnRow(line)) continue;
		const run = runs.at(-1);
		const lineAbove = lines[index - 1];
		const isRunContinued =
			run !== undefined &&
			run.at(-1) === lineAbove &&
			lineAbove.baseY - line.baseY <= bodyHeight * COLUMN_RUN_GAP_RATIO;
		if (isRunContinued) run.push(line);
		else runs.push([line]);
	}
	const run = runs.toSorted((a, b) => b.length - a.length)[0];
	if (run === undefined || run.length < MIN_SHORT_PROSE_COLUMN_LINES)
		return null;
	const runCells = run.map(splitIntoCells);
	const bands = buildColumnBands(runCells);
	const bandWidths = bands.map((band) => band.end - band.start);
	const hasEqualColumns =
		bands.length >= MIN_SHORT_PROSE_COLUMNS &&
		Math.max(...bandWidths) <=
			Math.min(...bandWidths) * MAX_PROSE_COLUMN_WIDTH_RATIO;
	if (!hasEqualColumns) return null;
	const columnTexts = bands.map((_, column) =>
		runCells.map((cells) => joinColumnCells(cells, bands, column))
	);
	const isWrappedInEveryColumn = columnTexts.every(
		(texts) =>
			texts.filter(isColumnContinuationText).length >=
			run.length * MIN_COLUMN_PROSE_CONTINUATION_SHARE
	);
	const tableRowCount = run.filter((_, lineIndex) =>
		columnTexts.every((texts) => !/^\p{Ll}/u.test(texts[lineIndex]))
	).length;
	return isWrappedInEveryColumn && tableRowCount < MIN_WRAPPED_TABLE_ROWS
		? { run, bands }
		: null;
};

const joinColumnCells = (
	cells: Cell[],
	bands: ColumnBand[],
	column: number
): string =>
	cells
		.filter((cell) => columnForCell(cell, bands) === column)
		.map((cell) => cell.text)
		.join(' ');

// Prose columns give one cell per side and two-column lists give equal marker and text cells; side-by-side tables need a gutter wider than their own column gaps.
const spansGutterAsOneTable = (line: PdfLine, boundary: number): boolean => {
	const cells = splitAtWideGaps(line);
	const leftCellCount = cells.filter(
		(cell) => cellCenter(cell) < boundary
	).length;
	const rightCellCount = cells.length - leftCellCount;
	const hasUnevenMultiCellSides =
		leftCellCount >= 2 &&
		rightCellCount >= 2 &&
		leftCellCount !== rightCellCount;
	if (!hasUnevenMultiCellSides) return false;
	const cellGaps = cells
		.slice(1)
		.map((cell, index) => cell.startX - cells[index].endX);
	const gutterGap = cellGaps[leftCellCount - 1];
	const widestColumnGap = Math.max(
		...cellGaps.filter((_, index) => index !== leftCellCount - 1)
	);
	return gutterGap <= widestColumnGap;
};

// Row labels of a financial or statistical table fill the left of the page and their numbers the right, which reads as a text column beside a narrow one. Labels end raggedly and are not running prose, while a prose column ends every line at its edge or continues sentences across lines.
const hasLabeledValueTable = (lines: PdfLine[], boundary: number): boolean => {
	const sideSplitRows = lines.flatMap((line) => {
		const cells = splitAtWideGaps(line);
		const leftCells = cells.filter((cell) => cellCenter(cell) < boundary);
		const rightCells = cells.slice(leftCells.length);
		if (leftCells.length === 0 || rightCells.length === 0) return [];
		return [{ leftCells, rightCells, height: line.baseHeight }];
	});
	const labeledValueRows = sideSplitRows.filter(
		({ rightCells }) =>
			rightCells.length >= 2 &&
			rightCells.every((cell) => VALUE_CELL_PATTERN.test(cell.text)) &&
			rightCells.some((cell) => /\d/.test(cell.text))
	);
	if (
		labeledValueRows.length < MIN_COLUMN_PROSE_LINES ||
		labeledValueRows.length * 2 < sideSplitRows.length
	)
		return false;
	// A label that runs into dot leaders is a table row, and a gutter with amounts on both sides that is no wider than the gaps between the value columns cuts between two of them; a wider one parts side-by-side tables.
	const leaderLabelRowCount = labeledValueRows.filter(({ leftCells }) =>
		hasTrailingLeaders(leftCells)
	).length;
	const valuesBesideGutterRowCount = labeledValueRows.filter(
		({ leftCells, rightCells }) => {
			const lastLeftCell = leftCells[leftCells.length - 1];
			const gutterGap = rightCells[0].startX - lastLeftCell.endX;
			const widestValueGap = Math.max(
				...rightCells
					.slice(1)
					.map((cell, index) => cell.startX - rightCells[index].endX)
			);
			return isAmountCell(lastLeftCell) && gutterGap <= widestValueGap;
		}
	).length;
	if (
		Math.max(leaderLabelRowCount, valuesBesideGutterRowCount) * 2 >=
		labeledValueRows.length
	)
		return true;
	const labelTexts = labeledValueRows.map(({ leftCells }) =>
		sideTextWithoutLeaders(leftCells)
	);
	// A long row label wraps with a hyphen as prose does, so only labels that start mid-sentence read as a prose column.
	const isLabelProse =
		labelTexts.filter(isMidSentenceText).length >=
		labelTexts.length * MIN_COLUMN_PROSE_CONTINUATION_SHARE;
	const medianLabelEnd = measureMedian(
		labeledValueRows.map(({ leftCells }) => measureLabelEnd(leftCells))
	);
	const labelsEndingAtMedian = labeledValueRows.filter(
		({ leftCells, height }) =>
			Math.abs(measureLabelEnd(leftCells) - medianLabelEnd) <= height
	).length;
	const hasRaggedLabels = labelsEndingAtMedian * 2 < labeledValueRows.length;
	return !isLabelProse && hasRaggedLabels;
};

const isAmountCell = (cell: Cell): boolean =>
	VALUE_CELL_PATTERN.test(cell.text) && /\d/.test(cell.text);

// Walk the suffix once so a long run followed by a letter cannot trigger repeated regex scans.
const trailingLeaderStart = (text: string): number => {
	let start = text.length;
	let dots = 0;
	while (start > 0 && LEADER_CHARACTER_PATTERN.test(text[start - 1])) {
		start -= 1;
		if (text[start].trim()) dots += 1;
	}
	return dots >= 4 ? start : text.length;
};

const hasTrailingLeaders = (cells: Cell[]): boolean => {
	const text = cells.map((cell) => cell.text).join(' ');
	return trailingLeaderStart(text) < text.length;
};

const sideTextWithoutLeaders = (cells: Cell[]): string => {
	const text = cells.map((cell) => cell.text).join(' ');
	return text.slice(0, trailingLeaderStart(text));
};

// Leaders set as their own items end where the label's words do; leaders inside the last item take their share of its width.
const measureLabelEnd = (cells: Cell[]): number => {
	const labelItems = cells
		.flatMap((cell) => cell.items)
		.filter((item) => !LEADER_DOTS_PATTERN.test(item.text));
	const lastLabelItem = labelItems.at(-1);
	if (lastLabelItem === undefined) return cells[0].startX;
	const labelLength = trailingLeaderStart(lastLabelItem.text);
	return (
		lastLabelItem.x +
		(lastLabelItem.width * labelLength) / lastLabelItem.text.length
	);
};

// Text running across the gutter, such as a running head, a spanning heading or a centered footer, belongs to no column.
const crossesGutterAt = (
	line: PdfLine,
	gutterX: number,
	pageWidth: number
): boolean =>
	splitAtWideGaps(line).some(
		(cell) =>
			cell.startX < gutterX - pageWidth * GUTTER_CROSSING_SHARE &&
			cell.endX > gutterX + pageWidth * GUTTER_CROSSING_SHARE
	);

// A table set in one column beside prose in the other rarely shares the prose baselines, so its rows pass for one wide table; a strip of whitespace no line of a band crosses, with full lines of running prose on one side and more than amounts on the other, is a column gutter all the same.
const findProseColumnSplit = (
	page: PdfLayoutPage,
	lines: PdfLine[],
	regionLeft: number,
	regionWidth: number,
	initialBoundary: number
): {
	gutterX: number;
	columnStartY: number;
	columnEndY: number;
	isColumnBreak: (line: PdfLine) => boolean;
} | null => {
	// A full-width table separates prose bands even when its cells leave the gutter empty.
	const isBandBreak = (line: PdfLine): boolean =>
		crossesGutterAt(line, initialBoundary, page.width) ||
		spansGutterAsOneTable(line, initialBoundary);
	const breaks = lines.flatMap((line, index) =>
		isBandBreak(line) ? [index] : []
	);
	const bandEdges = [-1, ...breaks, lines.length];
	for (const [index, bandEnd] of bandEdges.slice(1).entries()) {
		const columnLines = lines.slice(bandEdges[index] + 1, bandEnd);
		const gutterX =
			columnLines.length >= MIN_COLUMN_PROSE_LINES
				? findProseColumnGutter(
						page,
						columnLines,
						regionLeft,
						regionWidth
					)
				: null;
		if (gutterX !== null)
			return {
				gutterX,
				columnStartY: columnLines[0].baseY,
				columnEndY: columnLines[columnLines.length - 1].baseY,
				isColumnBreak: (line) =>
					crossesGutterAt(line, gutterX, page.width) ||
					isBandBreak(line),
			};
	}
	return null;
};

const findProseColumnGutter = (
	page: PdfLayoutPage,
	band: PdfLine[],
	regionLeft: number,
	regionWidth: number
): number | null => {
	const bandItems = band.flatMap((line) =>
		splitIntoCells(line).flatMap((cell) => cell.items)
	);
	const gutter = findWidestGap(
		bandItems,
		regionLeft + regionWidth * 0.3,
		regionLeft + regionWidth * 0.7,
		page.width * MIN_PROSE_GUTTER_WIDTH_SHARE
	);
	if (gutter === undefined) return null;
	const bandLeft = Math.min(...bandItems.map((item) => item.x));
	const bandRight = Math.max(...bandItems.map((item) => item.x + item.width));
	const sideCellsPerLine = band.map((line) => {
		const cells = splitIntoCells(line);
		const leftCells = cells.filter((cell) => cell.endX <= gutter.start);
		return [leftCells, cells.slice(leftCells.length)];
	});
	const sideWidths = [gutter.start - bandLeft, bandRight - gutter.end];
	const sideLinesOf = (side: number): Cell[][] =>
		sideCellsPerLine
			.map((sides) => sides[side])
			.filter((cells) => cells.length > 0);
	const proseLineCounts = [0, 1].map(
		(side) =>
			sideLinesOf(side).filter((cells) =>
				isRunningProseLine(cells, sideWidths[side])
			).length
	);
	const isProseBesideText = (proseSide: number): boolean => {
		const otherSideLines = sideLinesOf(1 - proseSide);
		const textLineCount = otherSideLines.filter(
			(cells) => !isValueCellSide(cells)
		).length;
		return (
			proseLineCounts[proseSide] >= MIN_COLUMN_PROSE_LINES &&
			proseLineCounts[proseSide] * 2 >= sideLinesOf(proseSide).length &&
			textLineCount * 2 > otherSideLines.length
		);
	};
	const hasProseColumn = isProseBesideText(0) || isProseBesideText(1);
	if (!hasProseColumn) return null;
	// A term sits on the first baseline of its definition and comparison cells share their row's baseline, while a table set beside prose keeps a row pitch of its own; two prose columns may share baselines too, but they wrap mid-sentence, so many of their lines open in lowercase on both sides where each comparison cell starts a sentence of its own.
	const twoSidedLines = sideCellsPerLine.filter(
		([leftCells, rightCells]) =>
			leftCells.length > 0 && rightCells.length > 0
	);
	const rowAlignedLineCount = twoSidedLines.filter(
		([leftCells, rightCells]) => {
			const [leftItem] = leftCells[0].items;
			const [rightItem] = rightCells[0].items;
			const tolerance =
				Math.max(leftItem.height, rightItem.height) *
				MAX_ROW_BASELINE_OFFSET_RATIO;
			return Math.abs(leftItem.y - rightItem.y) <= tolerance;
		}
	).length;
	const isRowAlignedTable =
		twoSidedLines.length > 0 &&
		rowAlignedLineCount >=
			twoSidedLines.length * MIN_ROW_ALIGNED_LINE_SHARE;
	const isTwoProseColumns = [0, 1].every((side) => {
		const sideLines = sideLinesOf(side);
		const continuationLineCount = sideLines.filter(([firstCell]) =>
			isColumnContinuationText(firstCell.text)
		).length;
		return (
			proseLineCounts[side] >= MIN_COLUMN_PROSE_LINES &&
			continuationLineCount >=
				sideLines.length * MIN_COLUMN_PROSE_CONTINUATION_SHARE
		);
	});
	return isRowAlignedTable && !isTwoProseColumns
		? null
		: (gutter.start + gutter.end) / 2;
};

const findWidestGap = (
	items: PdfLayoutItem[],
	zoneStart: number,
	zoneEnd: number,
	minWidth: number
): ColumnBand | undefined => {
	const extents = items
		.map((item) => ({ start: item.x, end: item.x + item.width }))
		.toSorted((a, b) => a.start - b.start);
	const { gaps } = extents.reduce<{ coveredEnd: number; gaps: ColumnBand[] }>(
		({ coveredEnd, gaps: gapsSoFar }, extent) => ({
			coveredEnd: Math.max(coveredEnd, extent.end),
			gaps:
				extent.start > coveredEnd
					? [...gapsSoFar, { start: coveredEnd, end: extent.start }]
					: gapsSoFar,
		}),
		{ coveredEnd: Number.NEGATIVE_INFINITY, gaps: [] }
	);
	return gaps
		.filter((gap) => {
			const center = (gap.start + gap.end) / 2;
			return (
				gap.end - gap.start >= minWidth &&
				center >= zoneStart &&
				center <= zoneEnd
			);
		})
		.toSorted((a, b) => b.end - b.start - (a.end - a.start))
		.at(0);
};

// Running prose fills its column as one cell of mostly lowercase words, where a table row splits into cells; a label that runs into dot leaders is a table row however long.
const isRunningProseLine = (cells: Cell[], columnWidth: number): boolean => {
	const [cell] = cells;
	if (cells.length !== 1 || hasTrailingLeaders(cells)) return false;
	return (
		cell.text.length >= MIN_PROSE_COLUMN_LINE_LENGTH &&
		isLowercaseSentenceText(cell.text) &&
		cell.endX - cell.startX >= columnWidth * MIN_PROSE_COLUMN_FILL_SHARE
	);
};

const isValueCellSide = (cells: Cell[]): boolean =>
	cells.every((cell) => VALUE_CELL_PATTERN.test(cell.text));

// How a page set sideways was turned upright: a point (x, y) of the upright page is (u * cos - v * sin, u * sin + v * cos) on the page as displayed, with u = x - offsetX, v = y - offsetY.
export interface PdfPageTurn {
	cos: number;
	sin: number;
	offsetX: number;
	offsetY: number;
}

/** A table segment as the parser emitted it: its text rows, the cells behind each row and the geometry it was built from. */
export interface PdfTableSegment {
	pageNumber: number;
	isRtl: boolean;
	rows: string[][];
	rowCells: { columns: number[]; cell: Cell; lineIndex: number }[][];
	meta: Record<string, unknown> | null;
	normalizeCell: (text: string) => string;
	renderItems: (items: PdfLayoutItem[]) => string;
}

export type { Cell as PdfCell, PdfLine };

// Set only while a page is segmented, which runs synchronously, so concurrent parses never see each other's tables.
let activeTableCollector: ((table: PdfTableSegment) => void) | null = null;

const pdfLayoutPageTables = (
	page: PdfLayoutPage,
	onTable: (table: PdfTableSegment) => void
): void => {
	const previousCollector = activeTableCollector;
	activeTableCollector = onTable;
	try {
		segmentPdfLayoutPage(page);
	} finally {
		activeTableCollector = previousCollector;
	}
};

const segmentPdfLayoutPage = (page: PdfLayoutPage): void => {
	const bodyHeight = dominantTextHeight(page.items);
	const documentTitleHeight =
		page.pageNumber === 1
			? Math.max(
					...groupIntoLines(page.items)
						.filter((line) => {
							const text = renderLineText(line);
							return (
								text.length >= 3 &&
								text.length <= 160 &&
								!/[.!?]$/.test(text) &&
								!/@/.test(text)
							);
						})
						.map((line) => line.baseHeight),
					bodyHeight
				)
			: null;
	const grids = findDrawnGrids(page.horizontalRules, page.verticalRules);
	const regions = pageReadingRegions(
		page,
		page.items,
		0,
		page.width,
		bodyHeight,
		null
	);
	for (const items of keepDrawnGridsWhole(regions, grids)) {
		const lines = groupIntoLines(items);
		segmentLines(
			lines,
			bodyHeight,
			page.pageNumber,
			documentTitleHeight,
			page.horizontalRules,
			page.verticalRules,
			grids
		);
	}
};

const resolvePages = (
	numPages: number,
	start?: number,
	end?: number
): number[] => {
	const first = Math.max(1, start ?? 1);
	const last = Math.min(end ?? numPages, numPages);
	if (first > last) return [];
	return Array.from({ length: last - first + 1 }, (_, i) => first + i);
};

// Table annotation and figure finding both read a page's drawing, which costs about as much as reading its text, so each page is read once per parse.
const withCachedGraphics = (doc: LoadedPdfLayout): LoadedPdfLayout => {
	const summaries = new Map<number, Promise<PdfGraphicsSummary>>();
	const getGraphicsSummary = (pageNumber: number) => {
		const cached = summaries.get(pageNumber);
		if (cached !== undefined) return cached;
		const summary = doc.getGraphicsSummary(pageNumber);
		summaries.set(pageNumber, summary);
		return summary;
	};
	return { ...doc, getGraphicsSummary };
};

/**
 * Runs the parser over pages `start`..`end` of a loaded document and hands every table segment to `onTable`, in page order.
 * Like the markdown parser it was cut from, a failure part way keeps the tables emitted before it; `turns` receives every page turned upright.
 */
export const collectPdfTables = async (
	loadedDoc: LoadedPdfLayout,
	onTable: (table: PdfTableSegment) => void,
	range?: { start?: number; end?: number },
	turns: Map<number, PdfPageTurn> = new Map()
): Promise<{ ok: boolean; error?: unknown }> => {
	try {
		const doc = withCachedGraphics(loadedDoc);
		const pageNumbers = resolvePages(
			doc.numPages,
			range?.start,
			range?.end
		);
		const pages: PdfLayoutPage[] = [];
		for (const pageNumber of pageNumbers) {
			const page = await doc.getPage(pageNumber);
			const annotatedPage = await annotateTableRegions(page, doc, turns);
			const linearizedPage = await linearizeStackedMath(
				annotatedPage,
				doc
			);
			pages.push(turnPageUpright(linearizedPage, turns));
		}
		for (const page of removeRepeatedMargins(pages))
			pdfLayoutPageTables(page, onTable);
		return { ok: true };
	} catch (error) {
		return { ok: false, error };
	}
};

/**
 * The same pass over pages that already carry positioned items (and optionally their rules), without a pdf.js document:
 * no table-region annotation or stacked-math linearization, which need the page's drawing.
 */
export const collectLayoutTables = (
	inputPages: PdfLayoutPage[],
	onTable: (table: PdfTableSegment) => void,
	turns: Map<number, PdfPageTurn> = new Map()
): void => {
	const pages = inputPages.map((page) => turnPageUpright(page, turns));
	for (const page of removeRepeatedMargins(pages))
		pdfLayoutPageTables(page, onTable);
};

const serializeBox = (box: ShapeBox) =>
	[box.left, box.top, box.right, box.bottom].join(':');

// A table region runs on through up to a few single-cell lines between its rows, as long as no gap is wider than a row gap, so two rows are neighbors across such lines just as they are when the region is built.
const hasTableCandidateRows = (items: PdfLayoutItem[]): boolean => {
	const lines = groupIntoLines(items);
	let rowAboveIndex: number | null = null;
	for (const [index, line] of lines.entries()) {
		const lineAbove = lines[index - 1];
		const isWithinRowGap =
			lineAbove !== undefined &&
			lineAbove.baseY - line.baseY <=
				lineAbove.baseHeight * TABLE_ROW_GAP_MULTIPLIER;
		if (!isWithinRowGap) rowAboveIndex = null;
		if (!isTableRowCandidate(line)) continue;
		const isNearRowAbove =
			rowAboveIndex !== null &&
			index - rowAboveIndex <= TABLE_ROW_LOOKAHEAD_LINES + 1;
		if (isNearRowAbove) return true;
		rowAboveIndex = index;
	}
	return false;
};

const isUsableGraphicRegion = (
	box: ShapeBox,
	page: PdfLayoutPage,
	glyphArea: number
): boolean => {
	const area = (box.right - box.left) * (box.bottom - box.top);
	return (
		box.left >= 0 &&
		box.right <= page.width &&
		box.top >= 0 &&
		box.bottom <= page.height &&
		area >= glyphArea * 20 &&
		area < page.width * page.height * 0.6
	);
};

const annotateTableRegions = async (
	page: PdfLayoutPage,
	doc: LoadedPdfLayout,
	turns?: Map<number, PdfPageTurn>
): Promise<PdfLayoutPage> => {
	const upright = turnPageUpright(page, turns);
	const bodyItems = upright.items.filter(
		(item) =>
			item.y > upright.height * PAGE_MARGIN_RATIO &&
			item.y < upright.height * (1 - PAGE_MARGIN_RATIO)
	);
	if (!hasTableCandidateRows(bodyItems)) return page;
	const graphics = await doc
		.getGraphicsSummary(page.pageNumber)
		.catch(() => null);
	if (!graphics) return page;
	const glyphHeight = dominantTextHeight(page.items);
	const glyphArea = glyphHeight ** 2;
	const ticks = page.items.filter((item) => isNumericTableCell(item.text));
	const frames = (graphics.filledRegions ?? []).filter((box) =>
		hasPlotAxes(ticks, box, glyphHeight)
	);
	const regions = [...(graphics.figureRegions ?? []), ...frames].filter(
		(box) => isUsableGraphicRegion(box, page, glyphArea)
	);

	const gridCells = new Set((graphics.tableCells ?? []).map(serializeBox));
	const swatches = (graphics.filledRegions ?? []).filter((box) => {
		const width = box.right - box.left;
		const height = box.bottom - box.top;
		return (
			width >= glyphHeight * 0.5 &&
			width <= glyphHeight * 2 &&
			height >= glyphHeight * 0.5 &&
			height <= glyphHeight * 2 &&
			!gridCells.has(serializeBox(box))
		);
	});
	const isBesideSwatchLegend = (item: PdfLayoutItem): boolean => {
		if (!isHorizontalItem(item)) return false;
		const aligned = swatches.filter(
			(box) =>
				box.top <= item.y + item.height &&
				box.bottom >= item.y - item.height * 0.5
		);
		return (
			aligned.length >= 2 &&
			aligned.some(
				(box) =>
					box.right <= item.x + item.height * 0.25 &&
					item.x - box.right <= item.height * 2
			)
		);
	};
	const items = page.items.map((item) => ({
		...item,
		tableCellIndex: readContainingTableCellIndex(item, graphics.tableCells),
		isLegendText: isBesideSwatchLegend(item),
		isFigureText: regions.some(
			(box) =>
				item.x + item.width >= box.left - item.height * 4 &&
				item.x <= box.right + item.height * 4 &&
				item.y >= box.top - item.height * 4 &&
				item.y <= box.bottom + item.height * 4
		),
	}));
	return {
		...page,
		items: extendFigureAxes(items, regions),
		horizontalRules: graphics.horizontalRules ?? page.horizontalRules,
		verticalRules: graphics.verticalRules ?? page.verticalRules,
	};
};

// A chart's drawing ends where its data does, while its axis labels, set beside the plot, count on past it in the same step at the same pitch, so those labels are figure text too. Numbers only in the margin below or above a drawing (a year column under a chart) seed no axis, and a number sharing its line with other text is a table value.
const extendFigureAxes = (
	items: PdfLayoutItem[],
	regions: ShapeBox[]
): PdfLayoutItem[] => {
	const numbers = items.filter(
		(entry) => readAxisNumber(entry.text) !== null
	);
	const isBesidePlot = (entry: PdfLayoutItem): boolean =>
		entry.isFigureText === true &&
		regions.some((box) => entry.y >= box.top && entry.y <= box.bottom);
	const axisTicks = numbers.filter(isBesidePlot);
	if (axisTicks.length < MIN_AXIS_SEED_TICKS) return items;
	const extendedTicks = new Set<PdfLayoutItem>();
	let pendingTicks = numbers.filter((entry) => !isBesidePlot(entry));
	let hasGrown = true;
	// ponytail: each pass compares every pending number with every axis number, quadratic in a page's numbers; index ticks by column if number-dense pages show up in parse latency.
	while (hasGrown) {
		const continuingTicks = pendingTicks.filter((entry) =>
			continuesAxis(entry, axisTicks)
		);
		axisTicks.push(...continuingTicks);
		for (const tick of continuingTicks) extendedTicks.add(tick);
		pendingTicks = pendingTicks.filter(
			(entry) => !extendedTicks.has(entry)
		);
		hasGrown = continuingTicks.length > 0;
	}
	if (extendedTicks.size === 0) return items;
	const isAxisLine = (line: PdfLine): boolean =>
		line.items.every(
			(entry) => entry.isFigureText === true || extendedTicks.has(entry)
		);
	const axisLineTicks = new Set(
		groupIntoLines(items)
			.filter(isAxisLine)
			.flatMap((line) => line.items)
	);
	return items.map((entry) =>
		extendedTicks.has(entry) && axisLineTicks.has(entry)
			? { ...entry, isFigureText: true }
			: entry
	);
};

const continuesAxis = (
	entry: PdfLayoutItem,
	axisTicks: PdfLayoutItem[]
): boolean => {
	const [nearest, next] = axisTicks
		.filter((tick) => isInTickColumn(entry, tick))
		.toSorted((a, b) => Math.abs(a.y - entry.y) - Math.abs(b.y - entry.y));
	if (nearest === undefined || next === undefined) return false;
	const values = [entry, nearest, next].map((tick) =>
		readAxisNumber(tick.text)
	);
	const steps = values.filter((value) => value !== null);
	return (
		steps.length === values.length &&
		hasEvenGaps(steps, AXIS_STEP_TOLERANCE_RATIO) &&
		hasEvenGaps([entry.y, nearest.y, next.y], AXIS_PITCH_TOLERANCE_RATIO)
	);
};

const isInTickColumn = (entry: PdfLayoutItem, tick: PdfLayoutItem): boolean =>
	tick !== entry &&
	(Math.abs(tick.x - entry.x) <= entry.height * AXIS_ALIGNMENT_RATIO ||
		Math.abs(tick.x + tick.width - entry.x - entry.width) <=
			entry.height * AXIS_ALIGNMENT_RATIO);

const hasEvenGaps = (points: number[], toleranceRatio: number): boolean => {
	const gaps = points.slice(1).map((point, index) => point - points[index]);
	return (
		gaps[0] !== 0 &&
		gaps.every(
			(gap) =>
				Math.abs(gap - gaps[0]) <= Math.abs(gaps[0]) * toleranceRatio
		)
	);
};

const readAxisNumber = (text: string): number | null => {
	const trimmed = text.trim();
	if (!AXIS_NUMBER_PATTERN.test(trimmed)) return null;
	return Number(trimmed.replace(/,/g, '').replace('−', '-'));
};

const readContainingTableCellIndex = (
	item: PdfLayoutItem,
	cells: ShapeBox[] | undefined
): number | undefined => {
	if (cells === undefined) return undefined;
	const bounds = measurePdfLayoutItemBounds(item);
	let selected: number | undefined;
	let smallestArea = Infinity;
	for (const [index, box] of cells.entries()) {
		const area = (box.right - box.left) * (box.bottom - box.top);
		if (
			area < smallestArea &&
			bounds.left >= box.left &&
			bounds.right <= box.right &&
			bounds.bottom >= box.top &&
			bounds.top <= box.bottom
		) {
			selected = index;
			smallestArea = area;
		}
	}
	return selected;
};

const hasPlotAxes = (
	ticks: PdfLayoutItem[],
	box: ShapeBox,
	height: number
): boolean => {
	if (box.right - box.left < height * 4 || box.bottom - box.top < height * 4)
		return false;
	const leftTicks = ticks.filter(
		(item) =>
			item.y >= box.top &&
			item.y <= box.bottom &&
			item.x + item.width <= box.left &&
			item.x + item.width >= box.left - height * 4
	);
	const bottomTicks = ticks.filter(
		(item) =>
			item.x >= box.left &&
			item.x <= box.right &&
			item.y < box.top &&
			item.y >= box.top - height * 4
	);
	const rows = new Set(leftTicks.map((item) => Math.round(item.y / height)));
	const columns = new Set(
		bottomTicks.map((item) => Math.round(item.x / height))
	);
	if (rows.size >= 3 && columns.size >= 3) return true;
	const width = box.right - box.left;
	const boxHeight = box.bottom - box.top;
	const inside = ticks.filter(
		(item) =>
			item.x >= box.left &&
			item.x <= box.right &&
			item.y >= box.top &&
			item.y <= box.bottom
	);
	const vertical = inside.filter(
		(item) =>
			(item.x <= box.left + width * 0.2 ||
				item.x >= box.right - width * 0.2) &&
			item.y >= box.top + boxHeight * 0.3
	);
	const horizontal = inside.filter(
		(item) => item.y <= box.top + boxHeight * 0.3
	);
	const interior = inside.filter(
		(item) =>
			item.x > box.left + width * 0.2 &&
			item.x < box.right - width * 0.2 &&
			item.y > box.top + boxHeight * 0.3 &&
			item.y < box.bottom - boxHeight * 0.1
	);
	const interiorRows = new Set(
		vertical.map((item) => Math.round(item.y / height))
	);
	const interiorColumns = new Set(
		horizontal.map((item) => Math.round(item.x / height))
	);
	return (
		interior.length === 0 &&
		interiorRows.size >= 3 &&
		interiorColumns.size >= 3
	);
};

const medianLineHeight = (lines: PdfLine[]): number =>
	measureMedian(lines.map((line) => line.baseHeight));

const measureMedian = (values: number[]): number =>
	values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

// Renderers draw one rule as several segments, so rules near the region are grouped by their rounded y.
const groupNearbyRulesByY = (
	lines: PdfLine[],
	rules: PdfLayoutRule[]
): Map<number, PdfLayoutRule[]> => {
	const height = medianLineHeight(lines);
	const left = Math.min(...lines.map((line) => line.minX));
	const right = Math.max(...lines.map(lineEndX));
	const byY = new Map<number, PdfLayoutRule[]>();
	for (const rule of rules) {
		if (rule.x > right + height || rule.x + rule.width < left - height)
			continue;
		const y = Math.round(rule.y * 4) / 4;
		const row = byY.get(y);
		if (row) row.push(rule);
		else byY.set(y, [rule]);
	}
	return byY;
};

const listSpanningRuleYs = (
	lines: PdfLine[],
	rules: PdfLayoutRule[] | undefined
): number[] => {
	if (rules === undefined || rules.length === 0) return [];
	const height = medianLineHeight(lines);
	const left = Math.min(...lines.map((line) => line.minX));
	const right = Math.max(...lines.map(lineEndX));
	return [...groupNearbyRulesByY(lines, rules)]
		.filter(([, row]) => {
			const ordered = row.toSorted((a, b) => a.x - b.x);
			if (ordered[0].x > left + height) return false;
			let end = ordered[0].x + ordered[0].width;
			for (const rule of ordered.slice(1)) {
				if (rule.x > end + MAX_PDF_RULE_THICKNESS) return false;
				end = Math.max(end, rule.x + rule.width);
			}
			return end >= right - height;
		})
		.map(([y]) => y);
};

// Rules drawn between a table's rows bound its multi-line cells, so the body's lines are banded by the rules between them, top to bottom.
const groupLinesBetweenRules = (
	lines: PdfLine[],
	bodyLineIndices: number[],
	ruleYs: number[]
): number[][] | null => {
	const bodyTop = Math.max(
		...bodyLineIndices.map(
			(lineIndex) => lines[lineIndex].baseY + lines[lineIndex].baseHeight
		)
	);
	const bodyBottom = Math.min(
		...bodyLineIndices.map((lineIndex) => lines[lineIndex].baseY)
	);
	const innerRuleYs = ruleYs.filter((y) => y > bodyBottom && y < bodyTop);
	if (innerRuleYs.length === 0) return null;
	const lineIndicesByRowBand = new Map<number, number[]>();
	for (const lineIndex of bodyLineIndices) {
		const middle = lines[lineIndex].baseY + lines[lineIndex].baseHeight / 2;
		const rowBand = innerRuleYs.filter((y) => y > middle).length;
		const rowBandLineIndices = lineIndicesByRowBand.get(rowBand);
		if (rowBandLineIndices) rowBandLineIndices.push(lineIndex);
		else lineIndicesByRowBand.set(rowBand, [lineIndex]);
	}
	return [...lineIndicesByRowBand.values()];
};

// Numbers don't wrap, so a column with a value on two lines of a band holds two rows; a band whose lines all fill every column is a group of rows too.
const isRowGroupBand = (
	bandLineCells: Cell[][],
	findColumn: (cell: Cell) => number | undefined,
	columnCount: number
): boolean => {
	const listColumns = (cells: Cell[]) => [...new Set(cells.map(findColumn))];
	const listValueColumns = (cells: Cell[]) =>
		listColumns(cells.filter((cell) => isNumericTableCell(cell.text)));
	const valueColumns = bandLineCells.flatMap(listValueColumns);
	const hasStackedValues = new Set(valueColumns).size < valueColumns.length;
	const rowStartCount = bandLineCells.filter(
		(cells) => listColumns(cells).length === columnCount
	).length;
	if (hasStackedValues || rowStartCount >= MIN_ROW_GROUP_ROW_STARTS)
		return true;
	// A full first line followed by rows missing only the same label column forms a group.
	const [first, ...below] = bandLineCells;
	const valueColumnCount = columnCount - 1;
	return (
		valueColumnCount >= MIN_LABELLED_GROUP_VALUE_COLUMNS &&
		below.length >= MIN_LABELLED_GROUP_ROWS_BELOW_LABEL &&
		listColumns(first).length === columnCount &&
		below.every(
			(cells) => listColumns(cells).length === valueColumnCount
		) &&
		new Set(below.flatMap(listColumns)).size === valueColumnCount
	);
};

const hasRuledTableRegion = (
	lines: PdfLine[],
	rules: PdfLayoutRule[] | undefined,
	verticalRules: PdfLayoutVerticalRule[] | undefined,
	shouldRequireCellBoundaries = false
): boolean => {
	if (rules === undefined || rules.length < 2) return false;
	const height = medianLineHeight(lines);
	const left = Math.min(...lines.map((line) => line.minX));
	const right = Math.max(...lines.map(lineEndX));
	const byY = groupNearbyRulesByY(lines, rules);
	const spanning = listSpanningRuleYs(lines, rules);
	const bottom = Math.min(...lines.map((line) => line.baseY));
	const top = Math.max(...lines.map((line) => line.baseY + line.baseHeight));
	const bodyRules = spanning.filter(
		(y) => y >= bottom - height * 2 && y <= top + height * 2
	);
	const headerRules = spanning.filter(
		(y) => y > top && y <= top + height * 5
	);
	// Rules bracket a header row only when a line of text fits between them; closer rules are a double underline.
	const hasBracketedHeaderRow =
		headerRules.length >= 2 &&
		Math.max(...headerRules) - Math.min(...headerRules) >= height;
	if (
		!shouldRequireCellBoundaries &&
		(bodyRules.length >= 3 || hasBracketedHeaderRow)
	)
		return true;
	if (verticalRules === undefined) return false;
	const joinedVertical = joinRuleSegments(verticalRules);
	const spanningVertical = joinedVertical.filter(
		(rule) =>
			rule.y <= bottom + height && rule.y + rule.height >= top - height
	);
	const leftBorder = spanningVertical
		.filter((rule) => rule.x <= left + MAX_PDF_RULE_THICKNESS)
		.toSorted((first, second) => second.x - first.x)[0];
	const rightBorder = spanningVertical
		.filter((rule) => rule.x >= right - MAX_PDF_RULE_THICKNESS)
		.toSorted((first, second) => first.x - second.x)[0];
	if (
		leftBorder === undefined ||
		rightBorder === undefined ||
		leftBorder.x >= rightBorder.x
	)
		return false;
	const hasSpanningDivider = spanningVertical.some(
		(rule) =>
			rule.x > leftBorder.x + MAX_PDF_RULE_THICKNESS &&
			rule.x < rightBorder.x - MAX_PDF_RULE_THICKNESS
	);
	const boundaryRules = spanning.filter((y) => {
		const row = byY.get(y);
		if (row === undefined) return false;
		return (
			Math.min(...row.map((rule) => rule.x)) <=
				leftBorder.x + MAX_PDF_RULE_THICKNESS &&
			Math.max(...row.map((rule) => rule.x + rule.width)) >=
				rightBorder.x - MAX_PDF_RULE_THICKNESS
		);
	});
	const closedRules = boundaryRules.filter((y) =>
		[leftBorder, rightBorder].every(
			(rule) =>
				rule.y <= y + MAX_PDF_RULE_THICKNESS &&
				rule.y + rule.height >= y - MAX_PDF_RULE_THICKNESS
		)
	);
	const hasDivider =
		hasSpanningDivider ||
		joinedVertical.some((rule) => {
			if (
				rule.x <= leftBorder.x + MAX_PDF_RULE_THICKNESS ||
				rule.x >= rightBorder.x - MAX_PDF_RULE_THICKNESS
			)
				return false;
			return (
				closedRules.filter(
					(y) =>
						y >= rule.y - MAX_PDF_RULE_THICKNESS &&
						y <= rule.y + rule.height + MAX_PDF_RULE_THICKNESS &&
						y >= bottom - height &&
						y <= top + height
				).length >= 3
			);
		});
	const hasTop = closedRules.some((y) => y >= top - height);
	const hasBottom = closedRules.some((y) => y <= bottom + height);
	return hasDivider && closedRules.length >= 2 && hasTop && hasBottom;
};

// Renderers draw a rule as one segment per cell edge, so segments on one line that meet are one rule.
const joinRuleSegments = (
	verticalRules: PdfLayoutVerticalRule[]
): PdfLayoutVerticalRule[] => {
	const byX = new Map<number, PdfLayoutVerticalRule[]>();
	for (const rule of verticalRules) {
		const x = Math.round(rule.x * 4) / 4;
		const column = byX.get(x);
		if (column) column.push(rule);
		else byX.set(x, [rule]);
	}
	return [...byX].flatMap(([x, columnRules]) => {
		const joined: PdfLayoutVerticalRule[] = [];
		for (const rule of columnRules.toSorted(
			(first, second) => first.y - second.y
		)) {
			const previous = joined.at(-1);
			if (
				previous &&
				rule.y <= previous.y + previous.height + MAX_PDF_RULE_THICKNESS
			)
				previous.height = Math.max(
					previous.height,
					rule.y + rule.height - previous.y
				);
			else joined.push({ ...rule, x });
		}
		return joined;
	});
};

const transposeHorizontalRule = (
	rule: PdfLayoutRule
): PdfLayoutVerticalRule => ({ x: rule.y, y: rule.x, height: rule.width });

const transposeVerticalRule = (rule: PdfLayoutVerticalRule): PdfLayoutRule => ({
	x: rule.y,
	y: rule.x,
	width: rule.height,
});

interface DrawnGrid {
	xs: number[];
	// PDF y grows upward, so the rule positions run from the top of the page down, matching row order.
	ys: number[];
	horizontals: PdfLayoutRule[];
	verticals: PdfLayoutVerticalRule[];
}

// A table drawn as a grid frames its cells and crosses the frame with rules into at least two columns and two rows; a frame alone only boxes a paragraph.
const findDrawnGrids = (
	horizontalRules: PdfLayoutRule[] | undefined,
	verticalRules: PdfLayoutVerticalRule[] | undefined
): DrawnGrid[] => {
	if (horizontalRules === undefined || verticalRules === undefined) return [];
	const horizontals = joinRuleSegments(
		horizontalRules.map(transposeHorizontalRule)
	).map(transposeVerticalRule);
	const verticals = joinRuleSegments(verticalRules);
	return groupTouchingRules(horizontals, verticals).flatMap((component) => {
		const xs = clusterRulePositions(
			component.verticals.map((rule) => rule.x)
		);
		const ys = clusterRulePositions(
			component.horizontals.map((rule) => rule.y)
		).toReversed();
		if (xs.length < 3 || ys.length < 3) return [];
		const width = xs[xs.length - 1] - xs[0];
		const height = ys[0] - ys[ys.length - 1];
		const transposedVerticals = component.verticals.map(
			transposeVerticalRule
		);
		const isClosed =
			hasOuterRule(component.horizontals, ys[0], width) &&
			hasOuterRule(component.horizontals, ys[ys.length - 1], width) &&
			hasOuterRule(transposedVerticals, xs[0], height) &&
			hasOuterRule(transposedVerticals, xs[xs.length - 1], height);
		return isClosed ? [{ xs, ys, ...component }] : [];
	});
};

// ponytail: every vertical rule is tested against every horizontal one; index rules by position if pages with thousands of rules show up in parse latency.
const groupTouchingRules = (
	horizontals: PdfLayoutRule[],
	verticals: PdfLayoutVerticalRule[]
) => {
	const parents = horizontals.map((_, index) => index);
	const findRoot = (index: number): number =>
		parents[index] === index ? index : findRoot(parents[index]);
	const unite = (indices: number[]): number | undefined => {
		const roots = indices.map(findRoot);
		for (const root of roots) parents[root] = roots[0];
		return roots.at(0);
	};
	const firstTouchingIndices = verticals.map((vertical) =>
		unite(
			horizontals.flatMap((rule, index) =>
				isRuleTouching(rule, vertical) ? [index] : []
			)
		)
	);
	// LaTeX breaks its column rules at a double row rule, so the two rules of the pair hold the grid together.
	horizontals.forEach((rule) =>
		unite(
			horizontals.flatMap((other, index) =>
				isDoubleRule(rule, other) ? [index] : []
			)
		)
	);
	const components = new Map<
		number,
		{
			horizontals: PdfLayoutRule[];
			verticals: PdfLayoutVerticalRule[];
		}
	>();
	horizontals.forEach((rule, index) => {
		const root = findRoot(index);
		const component = components.get(root);
		if (component) component.horizontals.push(rule);
		else components.set(root, { horizontals: [rule], verticals: [] });
	});
	verticals.forEach((rule, index) => {
		const touchingIndex = firstTouchingIndices[index];
		if (touchingIndex === undefined) return;
		components.get(findRoot(touchingIndex))?.verticals.push(rule);
	});
	return [...components.values()];
};

const isRuleTouching = (
	horizontal: PdfLayoutRule,
	vertical: PdfLayoutVerticalRule
): boolean =>
	vertical.x >= horizontal.x - MAX_PDF_RULE_THICKNESS &&
	vertical.x <= horizontal.x + horizontal.width + MAX_PDF_RULE_THICKNESS &&
	horizontal.y >= vertical.y - MAX_PDF_RULE_THICKNESS &&
	horizontal.y <= vertical.y + vertical.height + MAX_PDF_RULE_THICKNESS;

const isDoubleRule = (first: PdfLayoutRule, second: PdfLayoutRule): boolean =>
	Math.abs(first.y - second.y) <= MAX_PDF_RULE_THICKNESS * 2 &&
	Math.min(first.x + first.width, second.x + second.width) >
		Math.max(first.x, second.x);

// A double border or a rule drawn twice, slightly offset, separates no cells.
const clusterRulePositions = (positions: number[]): number[] =>
	positions
		.toSorted((a, b) => a - b)
		.filter(
			(position, index, sorted) =>
				index === 0 ||
				position - sorted[index - 1] > MAX_PDF_RULE_THICKNESS * 2
		);

// A table often leaves its corner cell above the row labels unboxed, so an outer side counts as drawn when a rule covers most of it.
const hasOuterRule = (
	rules: PdfLayoutRule[],
	y: number,
	extent: number
): boolean =>
	rules.some(
		(rule) =>
			Math.abs(rule.y - y) <= MAX_PDF_RULE_THICKNESS * 2 &&
			rule.width * 2 >= extent
	);

const measureItemCenter = (item: PdfLayoutItem) => ({
	x: (item.x + measureInkEndX(item)) / 2,
	y: item.y + item.height / 2,
});

const isItemInGrid = (item: PdfLayoutItem, { xs, ys }: DrawnGrid): boolean => {
	const center = measureItemCenter(item);
	return (
		center.x >= xs[0] &&
		center.x <= xs[xs.length - 1] &&
		center.y <= ys[0] &&
		center.y >= ys[ys.length - 1]
	);
};

const isLineInGrid = (line: PdfLine, grid: DrawnGrid): boolean => {
	const contentItems = line.items.filter(isContentItem);
	return (
		contentItems.length > 0 &&
		contentItems.every((item) => isItemInGrid(item, grid))
	);
};

const isLineAcrossGridRows = (line: PdfLine | undefined, { ys }: DrawnGrid) => {
	if (line === undefined) return false;
	const middle = line.baseY + line.baseHeight / 2;
	return middle <= ys[0] && middle >= ys[ys.length - 1];
};

// The grid takes over only when it holds whole lines; text running beside it on the same lines keeps the text-based path.
const findDrawnGridEnd = (
	lines: PdfLine[],
	startIndex: number,
	grid: DrawnGrid
): number => {
	let end = startIndex;
	while (end < lines.length && isLineInGrid(lines[end], grid)) end += 1;
	const isStraddled =
		isLineAcrossGridRows(lines[startIndex - 1], grid) ||
		isLineAcrossGridRows(lines[end], grid);
	return isStraddled ? startIndex : end;
};

// Each text item goes to the cell its centre falls in; where a separator is missing the cell spans several grid columns and its text goes in the first.
const buildDrawnGridRows = (
	lines: PdfLine[],
	grid: DrawnGrid
): string[][] | null => {
	const columnCount = grid.xs.length - 1;
	const cellItems = grid.ys
		.slice(1)
		.map(() =>
			Array.from({ length: columnCount }, (): PdfLayoutItem[] => [])
		);
	const items = lines.flatMap((line) => line.items).filter(isContentItem);
	if (items.some((item) => isCrossedByRow(item, grid.horizontals))) {
		return null;
	}
	const placements = items.map((item) => placeDrawnGridItem(item, grid));
	for (const { item, row, column } of placements) {
		cellItems[row][column].push(item);
	}
	const columnByItem = new Map(
		placements.map(({ item, column }) => [item, column])
	);
	const isMisreadBand = (rowItems: PdfLayoutItem[][]): boolean => {
		const bandLines = groupIntoLines(rowItems.flat());
		return isMisreadDrawnGridBand(bandLines, columnByItem, columnCount);
	};
	if (cellItems.some(isMisreadBand)) return null;
	const cellLines = cellItems.map((rowItems) => rowItems.map(groupIntoLines));
	if (cellLines.flat().some(hasSeparatedLines)) return null;
	const bandTexts = cellLines.map((rowLines) =>
		rowLines.map(renderCellLines)
	);
	const headerBands = bandTexts.slice(0, countStackedHeaderBands(grid));
	const isHeaderStack =
		headerBands.length > 1 &&
		headerBands
			.flat()
			.every((cell) => TABLE_HEADER_CELL_PATTERN.test(cell));
	const rows = isHeaderStack
		? [
				...mergeHeaderBands(headerBands, grid),
				...bandTexts.slice(headerBands.length),
			]
		: bandTexts;
	const multiCellRows = rows.filter((row) => row.filter(Boolean).length >= 2);
	if (multiCellRows.length < 2) return null;
	const isDataFirst = rows[0].some(
		(cell) => cell !== String() && !TABLE_HEADER_CELL_PATTERN.test(cell)
	);
	const emptyRow = Array.from({ length: columnCount }, () => String());
	const result = isDataFirst ? [emptyRow, ...rows] : rows;
	gridExportTables.set(result, { kind: 'drawn', grid, cellItems, lines });
	return result;
};

// A rule under only some header cells splits those into sub-headers, while the cells beside it run down past it; the bands down to the first rule across every column are one header. Without such a rule there is no header stack.
const countStackedHeaderBands = (grid: DrawnGrid): number => {
	const isRuleAcrossColumns = (y: number): boolean =>
		grid.xs.slice(1).every((x, index) => {
			const columnMiddle = (grid.xs[index] + x) / 2;
			return grid.horizontals.some(
				(rule) =>
					Math.abs(rule.y - y) <= MAX_PDF_RULE_THICKNESS * 2 &&
					rule.x <= columnMiddle &&
					rule.x + rule.width >= columnMiddle
			);
		});
	const fullRuleBandIndex = grid.ys
		.slice(1, -1)
		.findIndex(isRuleAcrossColumns);
	return fullRuleBandIndex + 1;
};

// A label wrapped over several bands sits over one cell of the band below and joins it; a group label over several sub-header cells keeps its own row, so each sub-header stays a heading of its own.
const mergeHeaderBands = (
	bandTexts: string[][],
	grid: DrawnGrid
): string[][] => {
	const columnMiddles = grid.xs
		.slice(1)
		.map((x, column) => (grid.xs[column] + x) / 2);
	const findBandCells = (band: number): number[] => {
		const rowMiddle = (grid.ys[band] + grid.ys[band + 1]) / 2;
		return columnMiddles.map((x) =>
			findDrawnGridColumn(grid, x, rowMiddle)
		);
	};
	const joinBandBelow = (
		upperRows: string[][],
		lowerRow: string[],
		upperBand: number
	): string[][] => [
		...upperRows.slice(0, -1),
		...joinWrappedHeaderLabels(
			upperRows[upperRows.length - 1],
			lowerRow,
			findBandCells(upperBand),
			findBandCells(upperBand + 1)
		),
	];
	const rows = bandTexts
		.slice(1)
		.reduce(joinBandBelow, bandTexts.slice(0, 1));
	return rows.filter((row) => row.some(Boolean));
};

const joinWrappedHeaderLabels = (
	upperRow: string[],
	lowerRow: string[],
	upperCells: number[],
	lowerCells: number[]
): [string[], string[]] => {
	const lowerColumns = upperRow.map((text, column) => {
		const coveredCells = new Set(
			lowerCells.filter((_, index) => upperCells[index] === column)
		);
		return text !== String() && coveredCells.size === 1
			? [...coveredCells][0]
			: undefined;
	});
	const keptRow = upperRow.map((text, column) =>
		lowerColumns[column] === undefined ? text : String()
	);
	const joinedRow = lowerRow.map((text, lowerColumn) => {
		const texts = [
			...upperRow.filter(
				(_, column) => lowerColumns[column] === lowerColumn
			),
			text,
		].filter(Boolean);
		return texts.length === 0 ? String() : texts.reduce(joinBrokenLine);
	});
	return [keptRow, joinedRow];
};

const placeDrawnGridItem = (item: PdfLayoutItem, grid: DrawnGrid) => {
	const center = measureItemCenter(item);
	const row = findDrawnGridRow(grid.ys, center.y);
	const rowMiddle = (grid.ys[row] + grid.ys[row + 1]) / 2;
	return {
		item,
		row,
		column: findDrawnGridColumn(grid, center.x, rowMiddle),
	};
};

// Some grids rule only around groups of rows or columns: a band holding several rows, or a cell holding text columns a wide gap apart, leaves the cells to the text-based path.
const isMisreadDrawnGridBand = (
	bandLines: PdfLine[],
	columnByItem: Map<PdfLayoutItem, number>,
	columnCount: number
): boolean => {
	const isColumnChange = (previous: PdfLayoutItem, item: PdfLayoutItem) =>
		columnByItem.get(previous) !== columnByItem.get(item);
	const hasUnseparatedColumn = (line: PdfLine): boolean =>
		line.items.some(
			(item, index) =>
				index > 0 &&
				!isColumnChange(line.items[index - 1], item) &&
				gapBefore(line.items[index - 1], item) > COLUMN_GAP
		);
	const bandLineCells = bandLines.map((line) =>
		splitItemsIntoCells(line.items, line, isColumnChange, false)
	);
	const findColumn = (cell: Cell) => columnByItem.get(cell.items[0]);
	return (
		bandLines.some(hasUnseparatedColumn) ||
		isRowGroupBand(bandLineCells, findColumn, columnCount)
	);
};

// Cell rules run in the padding between rows, so a rule through the middle of a glyph is no row boundary of this text. A sub-header rule under other columns can sit level with a row-spanning label, so only rules running under the text count.
const isCrossedByRow = (
	item: PdfLayoutItem,
	horizontals: PdfLayoutRule[]
): boolean => {
	const centerX = measureItemCenter(item).x;
	return horizontals.some(
		(rule) =>
			rule.x <= centerX &&
			rule.x + rule.width >= centerX &&
			rule.y > item.y + item.height * GRID_TEXT_CLEARANCE_RATIO &&
			rule.y < item.y + item.height * (1 - GRID_TEXT_CLEARANCE_RATIO)
	);
};

const GRID_TEXT_CLEARANCE_RATIO = 0.25;

const findDrawnGridRow = (ys: number[], y: number): number => {
	const row = ys.slice(1).findIndex((ruleY) => ruleY < y);
	return row === -1 ? ys.length - 2 : row;
};

const findDrawnGridColumn = (
	{ xs, verticals }: DrawnGrid,
	x: number,
	y: number
): number => {
	const isSeparatorAt = (separatorX: number): boolean =>
		verticals.some(
			(rule) =>
				Math.abs(rule.x - separatorX) <= MAX_PDF_RULE_THICKNESS * 2 &&
				rule.y <= y &&
				rule.y + rule.height >= y
		);
	const column = xs
		.slice(0, -1)
		.findLastIndex(
			(separatorX, index) =>
				separatorX <= x && (index === 0 || isSeparatorAt(separatorX))
		);
	return Math.max(column, 0);
};

// A wrapped cell sets its lines one line apart; lines further apart are separate rows the grid leaves unruled, which the text-based path splits.
const hasSeparatedLines = (lines: PdfLine[]): boolean =>
	lines.some(
		(line, index) =>
			index > 0 &&
			lines[index - 1].baseY - line.baseY >
				lines[index - 1].baseHeight * WRAPPED_CELL_GAP_MULTIPLIER
	);

const renderCellLines = (lines: PdfLine[]): string => {
	const texts = lines.map(renderLineText).filter(Boolean);
	return texts.length === 0 ? String() : texts.reduce(joinBrokenLine);
};

// Column detection can read a grid's cells as text columns, so each grid's items stay together in the region holding its first item.
const keepDrawnGridsWhole = (
	regions: PdfLayoutItem[][],
	grids: DrawnGrid[]
): PdfLayoutItem[][] => grids.reduce(gatherGridItems, regions);

const gatherGridItems = (
	regions: PdfLayoutItem[][],
	grid: DrawnGrid
): PdfLayoutItem[][] => {
	const isInGrid = (item: PdfLayoutItem) => isItemInGrid(item, grid);
	const gridItems = regions.flat().filter(isInGrid);
	const ownerIndex = regions.findIndex((items) => items.some(isInGrid));
	return regions.map((items, index) => {
		const otherItems = items.filter((item) => !isInGrid(item));
		return index === ownerIndex
			? [...otherItems, ...gridItems]
			: otherItems;
	});
};

// The text layer holds a fraction or root only as glyphs above and below a drawn rule, so each stack becomes one inline item before lines are grouped by baseline.
const linearizeStackedMath = async (
	page: PdfLayoutPage,
	doc: LoadedPdfLayout
): Promise<PdfLayoutPage> => {
	if (!hasStackedText(page.items)) return page;
	const rules =
		page.horizontalRules ?? (await doc.getHorizontalRules(page.pageNumber));
	const innermostFirstRules = rules.toSorted((a, b) => a.width - b.width);
	// ponytail: every rule scans every item; index items by y if pages with tens of thousands of rules show up in parse latency.
	const items = innermostFirstRules.reduce(linearizeRuleStack, page.items);
	return { ...page, items, horizontalRules: rules };
};

// Reading a page's drawing operators costs about as much as reading its text, so only a page with a radical sign or with text raised and lowered around a neighbouring baseline pays for it.
const hasStackedText = (items: PdfLayoutItem[]): boolean => {
	if (items.some(isRadicalSign)) return true;
	const topDownItems = items
		.filter(isContentItem)
		.toSorted((a, b) => b.y - a.y);
	const hasStackedNeighbor = (axisIndex: number, step: 1 | -1): boolean => {
		const axisItem = topDownItems[axisIndex];
		const reach = axisItem.height * STACK_NEIGHBORHOOD_RATIO;
		for (
			let index = axisIndex + step;
			index >= 0 && index < topDownItems.length;
			index += step
		) {
			const item = topDownItems[index];
			const rise = Math.abs(item.y - axisItem.y) / axisItem.height;
			if (rise > STACK_GATE_MAX_RISE) return false;
			const gap = Math.max(
				axisItem.x - (item.x + item.width),
				item.x - (axisItem.x + axisItem.width)
			);
			if (rise >= STACK_GATE_MIN_RISE && gap <= reach) return true;
		}
		return false;
	};
	return topDownItems.some(
		(_, index) =>
			hasStackedNeighbor(index, -1) && hasStackedNeighbor(index, 1)
	);
};

const linearizeRuleStack = (
	items: PdfLayoutItem[],
	rule: PdfLayoutRule
): PdfLayoutItem[] => {
	const nearbyItems = items.filter((item) => {
		const reach = item.height * STACK_NEIGHBORHOOD_RATIO;
		return (
			Math.abs(item.y - rule.y) <= reach &&
			item.x <= rule.x + rule.width + reach &&
			item.x + item.width >= rule.x - reach &&
			isContentItem(item)
		);
	});
	if (nearbyItems.length === 0) return items;
	// A radical glyph on the baseline can end right where a fraction bar begins, so a rule only counts as a vinculum once it is known not to be a bar.
	const stack =
		findFraction(nearbyItems, rule) ?? findRadical(nearbyItems, rule);
	if (!stack) return items;
	const stackedItems = new Set(stack.stackedItems);
	const unstackedItems = items.filter((item) => !stackedItems.has(item));
	return [...unstackedItems, stack.inlineItem];
};

// An underline, table rule or 2-row matrix also puts text above and below a line; a fraction bar fits its centered operands and has the rest of the expression beside it at mid-height.
const findFraction = (
	items: PdfLayoutItem[],
	rule: PdfLayoutRule
): LinearizedStack | null => {
	const numerator = findStackedPart(items, rule, 'above');
	const denominator = findStackedPart(items, rule, 'below');
	if (!numerator || !denominator) return null;
	const parts = [numerator, denominator];
	const height = Math.max(numerator.height, denominator.height);
	const tolerance = height * STACK_ALIGNMENT_RATIO;
	const ruleEndX = rule.x + rule.width;
	const partWidths = parts.map((part) => part.endX - part.startX);
	const hasMatchingHeights =
		Math.min(numerator.height, denominator.height) >= height * 0.8;
	const isBarFitted =
		rule.width <= Math.max(...partWidths) + height * 0.6 &&
		parts.every((part) => {
			const centerOffset =
				(part.startX + part.endX) / 2 - (rule.x + ruleEndX) / 2;
			return (
				Math.abs(centerOffset) <= tolerance &&
				part.endX - part.startX <= rule.width + tolerance * 2
			);
		});
	const hasRowNeighbor = parts.some((part) =>
		items.some((item) => {
			const gap = Math.max(
				item.x - part.endX,
				part.startX - measureInkEndX(item)
			);
			return (
				!part.items.includes(item) &&
				Math.abs(item.y - part.baseY) <= part.height * 0.15 &&
				gap <= part.height * 0.5
			);
		})
	);
	if (!hasMatchingHeights || !isBarFitted || hasRowNeighbor) return null;

	const stackedItems = [...numerator.items, ...denominator.items];
	const baselineMargin = (numerator.baseY - denominator.baseY) / 4;
	const axisItems = items.filter((item) => {
		const gap = Math.max(rule.x - measureInkEndX(item), item.x - ruleEndX);
		return (
			!stackedItems.includes(item) &&
			item.y >= denominator.baseY + baselineMargin &&
			item.y <= numerator.baseY - baselineMargin &&
			gap >= -tolerance &&
			gap <= height * STACK_ANCHOR_REACH_RATIO
		);
	});
	if (axisItems.length === 0) return null;
	const anchor = axisItems.reduce((tallest, item) =>
		item.height > tallest.height ? item : tallest
	);
	const leftToRightAxisItems = axisItems.toSorted((a, b) => a.x - b.x);
	const preceding = leftToRightAxisItems.findLast((item) => item.x < rule.x);
	const following = leftToRightAxisItems.find((item) => item.x > rule.x);
	const minSeparatedGap = anchor.height * STACK_ALIGNMENT_RATIO;
	const isSeparatedFromPreceding =
		preceding !== undefined &&
		(rule.x - measureInkEndX(preceding) > minSeparatedGap ||
			/[\p{L}\p{N}]\s*$/u.test(preceding.text));
	const isSeparatedFromFollowing =
		following !== undefined &&
		(following.x - ruleEndX > minSeparatedGap ||
			/^\s*[\p{L}\p{N}]/u.test(following.text));
	const numeratorText = wrapOperand(renderStackedPart(numerator));
	const denominatorText = wrapOperand(renderStackedPart(denominator));
	const fractionText = `${numeratorText}/${denominatorText}`;
	const leadingText = isSeparatedFromPreceding
		? ` ${fractionText}`
		: fractionText;
	const text = isSeparatedFromFollowing ? `${leadingText} ` : leadingText;
	return {
		stackedItems,
		inlineItem: {
			...anchor,
			text,
			x: rule.x,
			width: rule.width,
		},
	};
};

const findRadical = (
	items: PdfLayoutItem[],
	rule: PdfLayoutRule
): LinearizedStack | null => {
	const radicalSign = items.find((item) => {
		const vinculumRise = (rule.y - item.y) / item.height;
		const endsAtVinculum =
			Math.abs(measureInkEndX(item) - rule.x) <=
			item.height * STACK_ALIGNMENT_RATIO;
		return (
			isRadicalSign(item) &&
			endsAtVinculum &&
			vinculumRise >= -0.3 &&
			vinculumRise <= 1.2
		);
	});
	if (!radicalSign) return null;
	const radicand = findStackedPart(items, rule, 'below');
	if (!radicand) return null;
	return {
		stackedItems: [radicalSign, ...radicand.items],
		inlineItem: {
			...radicalSign,
			text: `√${wrapOperand(renderStackedPart(radicand))}`,
			y: radicand.baseY,
			height: radicand.height,
			width: rule.x + rule.width - radicalSign.x,
		},
	};
};

const findStackedPart = (
	items: PdfLayoutItem[],
	rule: PdfLayoutRule,
	side: 'above' | 'below'
): StackedPart | null => {
	const sideItems = items.filter((item) => {
		const tolerance = item.height * STACK_ALIGNMENT_RATIO;
		const isOnSide =
			side === 'above'
				? item.y >= rule.y - tolerance
				: item.y < rule.y - tolerance;
		return (
			isOnSide &&
			item.x >= rule.x - tolerance &&
			measureInkEndX(item) <= rule.x + rule.width + tolerance
		);
	});
	const baselineItems = sideItems.filter((item) => {
		const rise = (item.y - rule.y) / item.height;
		return side === 'above'
			? rise >= STACK_MIN_RISE_ABOVE_RULE &&
					rise <= STACK_MAX_RISE_ABOVE_RULE
			: rise >= -STACK_MAX_DROP_BELOW_RULE &&
					rise <= -STACK_MIN_DROP_BELOW_RULE;
	});
	if (baselineItems.length === 0) return null;
	const tallest = baselineItems.reduce((tallestItem, item) =>
		item.height > tallestItem.height ? item : tallestItem
	);
	const partItems = sideItems
		.filter((item) => Math.abs(item.y - tallest.y) <= tallest.height * 0.6)
		.toSorted((a, b) => a.x - b.x);
	return {
		items: partItems,
		baseY: tallest.y,
		height: tallest.height,
		startX: Math.min(...partItems.map((item) => item.x)),
		endX: Math.max(...partItems.map(measureInkEndX)),
	};
};

const renderStackedPart = (part: StackedPart): string =>
	renderItems(part.items, part.height, part.baseY);

// A bare number or name reads unambiguously beside the slash; a product such as 2a would not.
const wrapOperand = (text: string): string =>
	/^(?:\d+(?:[.,]\d+)*|\p{L}[\p{L}\p{No}]*)$/u.test(text)
		? text
		: `(${text})`;

const isRadicalSign = (item: PdfLayoutItem): boolean =>
	item.text.trim() === '√';

const isContentItem = (item: PdfLayoutItem): boolean =>
	normalizePdfItemText(item.text).trim() !== '';

// pdf.js counts a trailing space in an item's width, which would shift the centre of a short operand.
const measureInkEndX = (item: PdfLayoutItem): number => {
	const text = normalizePdfItemText(item.text);
	const inkRatio = text.trimEnd().length / Math.max(text.length, 1);
	return item.x + item.width * inkRatio;
};
