import type * as PdfJsModule from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PDFOperatorList } from 'pdfjs-dist/types/src/display/api';
import type { PageViewport } from 'pdfjs-dist/types/src/display/display_utils';
import { usePatchedPdfjsWorker } from './pdfjsPatch.ts';

export interface PdfLayoutItem {
	text: string;
	x: number;
	y: number;
	width: number;
	/** Rendered glyph height in PDF units — doubles as the effective font size for sub/superscript detection. */
	height: number;
	rotation: number;
	fontName: string;
	isMonospaced?: boolean;
	isFigureText?: boolean;
	isLegendText?: boolean;
	tableCellIndex?: number;
	hasEOL: boolean;
	/** Position of the whitespace-only item pdf.js wrote right before this run, its word break between differently styled runs. */
	spaceItemPositionBefore?: number;
	/** Position of the whitespace-only item pdf.js wrote after this run. A right-to-left line renders its runs in the reverse of stream order, so two runs share a word break when one's space before is the other's space after. */
	spaceItemPositionAfter?: number;
}

export interface PdfLayoutPage {
	pageNumber: number;
	width: number;
	height: number;
	items: PdfLayoutItem[];
	horizontalRules?: PdfLayoutRule[];
	verticalRules?: PdfLayoutVerticalRule[];
}

/** How much a page draws, which is where its charts and diagrams are. Images are not counted: the layout pass loads PDFs with image decoding off, which drops their paint operators. */
export interface PdfGraphicsSummary {
	/** Filled or stroked shapes taller and wider than a rule, the strokes and marks charts and diagrams are drawn with. */
	shapeCount: number;
	figureRegions?: ShapeBox[];
	filledRegions?: ShapeBox[];
	tableCells?: ShapeBox[];
	horizontalRules?: PdfLayoutRule[];
	verticalRules?: PdfLayoutVerticalRule[];
}

/** A thin horizontal stroke such as a fraction bar or radical vinculum, in the same coordinates as the page's items. */
export interface PdfLayoutRule {
	x: number;
	y: number;
	width: number;
}

export interface PdfLayoutVerticalRule {
	x: number;
	y: number;
	height: number;
}

/** A font as pdf.js loaded it: its real name and style flags, read once the page's operator list is built. */
export interface PdfFontInfo {
	name: string;
	bold: boolean;
	black: boolean;
	italic: boolean;
}

export interface LoadedPdfLayout {
	numPages: number;
	/** Fonts of every page read so far, by pdf.js font id (`PdfLayoutItem.fontName`). */
	fonts: Map<string, PdfFontInfo>;
	/** Size of every page read so far as displayed (before any turn), by page number. */
	pageSizes: Map<number, { width: number; height: number }>;
	getPage: (pageNumber: number) => Promise<PdfLayoutPage>;
	getHorizontalRules: (pageNumber: number) => Promise<PdfLayoutRule[]>;
	getGraphicsSummary: (pageNumber: number) => Promise<PdfGraphicsSummary>;
	destroy: () => Promise<void>;
}

export const MAX_PDF_RULE_THICKNESS = 2;
const MIN_RULE_WIDTH = 2;

// pdfjs-dist is an optional peer dependency, so it is only resolved when a PDF is loaded. Browsers and Workers pass
// their own module and asset URLs (PdfJsOptions); Node finds the assets next to the installed pdfjs-dist.
export type PdfJsOptions = {
	pdfjs?: typeof PdfJsModule; // an imported pdfjs-dist 5.4.296 module (default: import('pdfjs-dist/legacy/build/pdf.mjs'))
	workerSrc?: string; // pdf.worker.mjs URL, set on pdfjs.GlobalWorkerOptions if none is set (browsers need one)
	cMapUrl?: string; // pdfjs-dist/cmaps/ URL (with trailing slash)
	standardFontDataUrl?: string; // pdfjs-dist/standard_fonts/ URL (with trailing slash); without it text widths can differ
	patchPdfjs?: boolean; // apply the port's pdf.js worker patch to a stock worker (default true; see pdfjsPatch.ts)
};

const pdfJsAssetUrl = (directory: string): string | undefined => {
	// no node: import anywhere in the PDF entry: Node built-ins are reached only when running in Node
	const builtin = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process?.getBuiltinModule;
	if (!builtin) return undefined;
	const path = builtin('node:path') as typeof import('node:path');
	const { createRequire } = builtin('node:module') as typeof import('node:module');
	const pdfJsAssetDirectory = path.dirname(
		createRequire(import.meta.url).resolve('pdfjs-dist/package.json')
	);
	return `${path.join(pdfJsAssetDirectory, directory)}/`;
};

export const loadPdfLayout = async (
	data: Uint8Array | ArrayBuffer,
	opts: PdfJsOptions = {}
): Promise<LoadedPdfLayout> => {
	const pdfjs = opts.pdfjs ?? (await import('pdfjs-dist/legacy/build/pdf.mjs'));
	if (opts.workerSrc && !pdfjs.GlobalWorkerOptions.workerSrc) pdfjs.GlobalWorkerOptions.workerSrc = opts.workerSrc;
	if (opts.patchPdfjs !== false) await usePatchedPdfjsWorker(pdfjs, opts.workerSrc);
	const fonts = new Map<string, PdfFontInfo>();
	const pageSizes = new Map<number, { width: number; height: number }>();
	const doc = await pdfjs.getDocument({
		data: new Uint8Array(data),
		cMapUrl: opts.cMapUrl ?? pdfJsAssetUrl('cmaps'),
		cMapPacked: true,
		isEvalSupported: false,
		standardFontDataUrl: opts.standardFontDataUrl ?? pdfJsAssetUrl('standard_fonts'),
		useSystemFonts: true,
		// Only text and vector strokes are read from this document, so no image is ever decoded; each skipped image would otherwise log a warning.
		maxImageSize: 0,
		verbosity: pdfjs.VerbosityLevel.ERRORS,
	}).promise;

	const getPage = async (pageNumber: number): Promise<PdfLayoutPage> => {
		const page = await doc.getPage(pageNumber);
		try {
			const viewport = page.getViewport({ scale: 1 });
			const displayMatrix = displayedPageMatrix(viewport, pdfjs);
			const content = await page.getTextContent();
			const items: PdfLayoutItem[] = [];
			for (const raw of content.items) {
				if (!('str' in raw)) continue;
				const transform: number[] = pdfjs.Util.transform(
					displayMatrix,
					raw.transform
				);
				const position = items.length;
				const previousItem = items.at(-1);
				const isAfterSpaceItem =
					previousItem !== undefined &&
					isSpaceText(previousItem.text);
				const precedingRunPosition = items.findLastIndex(
					(item) => item.text.trim() !== ''
				);
				if (isSpaceText(raw.str) && precedingRunPosition >= 0)
					items[precedingRunPosition] = {
						...items[precedingRunPosition],
						spaceItemPositionAfter: position,
					};
				items.push({
					text: raw.str,
					x: transform[4],
					y: transform[5],
					width: raw.width,
					height: raw.height,
					rotation: Math.atan2(transform[1], transform[0]),
					fontName: raw.fontName,
					isMonospaced:
						content.styles?.[raw.fontName]?.fontFamily ===
						'monospace',
					hasEOL: raw.hasEOL,
					...(isAfterSpaceItem
						? { spaceItemPositionBefore: position - 1 }
						: {}),
				});
			}
			// Real font names and styles (bold, italic) are only known once pdf.js has loaded the fonts, which building the operator list does.
			pageSizes.set(pageNumber, {
				width: viewport.width,
				height: viewport.height,
			});
			try {
				await page.getOperatorList();
			} catch {}
			for (const id of new Set(items.map((item) => item.fontName))) {
				if (fonts.has(id)) continue;
				try {
					const font: any = page.commonObjs.get(id);
					fonts.set(id, {
						name: String(font?.name ?? ''),
						bold: Boolean(font?.bold),
						black: Boolean(font?.black),
						italic: Boolean(font?.italic),
					});
				} catch {}
			}
			return {
				pageNumber,
				width: viewport.width,
				height: viewport.height,
				items,
			};
		} finally {
			page.cleanup();
		}
	};

	const getHorizontalRules = async (
		pageNumber: number
	): Promise<PdfLayoutRule[]> => {
		const page = await doc.getPage(pageNumber);
		try {
			// Annotations draw in their own coordinate space and are never part of an equation.
			const operatorList = await page.getOperatorList({
				annotationMode: pdfjs.AnnotationMode.DISABLE,
			});
			const displayMatrix = displayedPageMatrix(
				page.getViewport({ scale: 1 }),
				pdfjs
			);
			return listHorizontalRules(operatorList, displayMatrix, pdfjs);
		} catch {
			// Rules only refine how the text is laid out, so a page whose drawing operators cannot be read still yields its text.
			return [];
		} finally {
			page.cleanup();
		}
	};

	const getGraphicsSummary = async (
		pageNumber: number
	): Promise<PdfGraphicsSummary> => {
		const page = await doc.getPage(pageNumber);
		try {
			const operatorList = await page.getOperatorList({
				annotationMode: pdfjs.AnnotationMode.DISABLE,
			});
			const viewport = page.getViewport({ scale: 1 });
			const matrix = displayedPageMatrix(viewport, pdfjs);
			const horizontalRules = listHorizontalRules(
				operatorList,
				matrix,
				pdfjs
			);

			const transposed = pdfjs.Util.transform([0, 1, 1, 0, 0, 0], matrix);
			const verticalRules = listHorizontalRules(
				operatorList,
				transposed,
				pdfjs
			).map((rule) => ({ x: rule.y, y: rule.x, height: rule.width }));
			const summary = summarizeGraphics(
				operatorList,
				matrix,
				pdfjs,
				viewport.width * viewport.height,
				horizontalRules,
				verticalRules
			);
			return { ...summary, horizontalRules, verticalRules };
		} catch {
			return { shapeCount: 0 };
		} finally {
			page.cleanup();
		}
	};

	return {
		numPages: doc.numPages,
		fonts,
		pageSizes,
		getPage,
		getHorizontalRules,
		getGraphicsSummary,
		destroy: () => doc.destroy(),
	};
};

// lodash's sortedIndexBy / sortedLastIndexBy for a numeric key: the first index whose key is >= (or, for the last index, >) the value's.
const sortedIndexBy = <T>(
	array: T[],
	value: T,
	key: keyof T,
	retHighest = false
): number => {
	let low = 0;
	let high = array.length;
	if (high === 0) return 0;
	const target = value[key] as unknown as number;
	const isTargetNaN = target !== target;
	while (low < high) {
		const mid = Math.floor((low + high) / 2);
		const computed = array[mid][key] as unknown as number;
		const setLow = isTargetNaN
			? retHighest || computed === computed
			: retHighest
				? computed <= target
				: computed < target;
		if (setLow) low = mid + 1;
		else high = mid;
	}
	return high;
};

const sortedLastIndexBy = <T>(array: T[], value: T, key: keyof T): number =>
	sortedIndexBy(array, value, key, true);

const isSpaceText = (text: string): boolean =>
	text !== '' && text.trim() === '';

// pdf.js reports text and paths in the page's unrotated user space, so a page with /Rotate draws its horizontal lines as vertical ones there. The viewport turns that space into the page as displayed, but y down; flipping y back keeps PDF's bottom-up coordinates.
const displayedPageMatrix = (
	viewport: PageViewport,
	{ Util }: typeof PdfJsModule
): number[] =>
	Util.transform([1, 0, 0, -1, 0, viewport.height], viewport.transform);

const listHorizontalRules = (
	operatorList: PDFOperatorList,
	displayMatrix: number[],
	{ OPS, Util }: typeof PdfJsModule
): PdfLayoutRule[] => {
	const rules: PdfLayoutRule[] = [];
	const savedMatrices: number[][] = [];
	let matrix = displayMatrix;
	operatorList.fnArray.forEach((operator, index) => {
		if (operator === OPS.save) {
			savedMatrices.push(matrix);
		} else if (operator === OPS.paintFormXObjectBegin) {
			savedMatrices.push(matrix);
			const [formMatrix] = operatorList.argsArray[index];
			if (formMatrix) matrix = Util.transform(matrix, formMatrix);
		} else if (
			operator === OPS.restore ||
			operator === OPS.paintFormXObjectEnd
		) {
			matrix = savedMatrices.pop() ?? matrix;
		} else if (operator === OPS.transform) {
			matrix = Util.transform(matrix, operatorList.argsArray[index]);
		} else if (operator === OPS.constructPath) {
			const [paintOperator, paths, pathBounds] =
				operatorList.argsArray[index];
			if (paintOperator === OPS.endPath || !pathBounds || !paths) return;
			rules.push(
				...listSubpathBounds(paths, pathBounds).flatMap((bounds) =>
					measureHorizontalRule(matrix, bounds)
				)
			);
		}
	});
	return rules;
};

const measureHorizontalRule = (
	matrix: number[],
	[minX, minY, maxX, maxY]: number[]
): PdfLayoutRule[] => {
	const corners = [
		[minX, minY],
		[minX, maxY],
		[maxX, minY],
		[maxX, maxY],
	];
	const xs = corners.map(
		([x, y]) => matrix[0] * x + matrix[2] * y + matrix[4]
	);
	const ys = corners.map(
		([x, y]) => matrix[1] * x + matrix[3] * y + matrix[5]
	);
	const left = Math.min(...xs);
	const right = Math.max(...xs);
	const bottom = Math.min(...ys);
	const top = Math.max(...ys);
	const isHorizontalRule =
		top - bottom <= MAX_PDF_RULE_THICKNESS &&
		right - left >= MIN_RULE_WIDTH;
	return isHorizontalRule
		? [{ x: left, y: (top + bottom) / 2, width: right - left }]
		: [];
};

// A grid painted as one path carries every border as its own subpath, so each subpath is measured as if it were drawn alone.
const listSubpathBounds = (
	paths: ArrayLike<number>[],
	pathBounds: number[]
): number[][] => {
	const subpaths: number[][] = [];
	for (const commands of paths) {
		for (let index = 0; index < commands.length; ) {
			const operation = commands[index++];
			if (operation === 3) continue;
			const coordinateCount = PATH_COORDINATE_COUNTS[operation];
			if (coordinateCount === undefined) break;
			if (operation === 0 || subpaths.length === 0)
				subpaths.push([Infinity, Infinity, -Infinity, -Infinity]);
			const current = subpaths[subpaths.length - 1];
			for (let point = 0; point < coordinateCount; point += 2) {
				const x = commands[index + point];
				const y = commands[index + point + 1];
				current.splice(
					0,
					4,
					Math.min(current[0], x),
					Math.min(current[1], y),
					Math.max(current[2], x),
					Math.max(current[3], y)
				);
			}
			index += coordinateCount;
		}
	}
	return subpaths.length > 1 ? subpaths : [pathBounds];
};

const PATH_COORDINATE_COUNTS: Record<number, number> = { 0: 2, 1: 2, 2: 6 };

const summarizeGraphics = (
	operatorList: PDFOperatorList,
	displayMatrix: number[],
	{ OPS, Util }: typeof PdfJsModule,
	pageArea: number,
	horizontalRules: PdfLayoutRule[],
	verticalRules: PdfLayoutVerticalRule[]
): PdfGraphicsSummary => {
	const savedMatrices: number[][] = [];
	let matrix = displayMatrix;
	const shapes: ShapeBox[] = [];
	const chartPaths: ShapeBox[] = [];
	const arrowHeads: ShapeBox[] = [];
	const rectangles: ShapeBox[] = [];
	const filledRegions: ShapeBox[] = [];
	const filledShapes: ShapeBox[] = [];
	operatorList.fnArray.forEach((operator, index) => {
		const args = operatorList.argsArray[index];
		if (operator === OPS.save || operator === OPS.paintFormXObjectBegin) {
			savedMatrices.push(matrix);
			const formMatrix: number[] | undefined =
				operator === OPS.paintFormXObjectBegin ? args?.[0] : undefined;
			if (formMatrix) matrix = Util.transform(matrix, formMatrix);
		} else if (
			operator === OPS.restore ||
			operator === OPS.paintFormXObjectEnd
		) {
			matrix = savedMatrices.pop() ?? matrix;
		} else if (operator === OPS.transform) {
			matrix = Util.transform(matrix, args);
		} else if (operator === OPS.constructPath) {
			const [paintOperator, , pathBounds] = args;
			if (paintOperator === OPS.endPath || !pathBounds) return;
			const box = transformBox(matrix, pathBounds);
			const isShape =
				box.right - box.left > MAX_PDF_RULE_THICKNESS &&
				box.bottom - box.top > MAX_PDF_RULE_THICKNESS;
			const strokes = countPathStrokes(args[1], pathBounds);
			if (strokes.diagonals === 2 && strokes.curves === 0)
				arrowHeads.push(box);
			if (isShape) {
				shapes.push(box);
				if (
					strokes.diagonals >= 4 ||
					(strokes.curves >= 3 && !strokes.isCurvedFrame)
				)
					chartPaths.push(box);
				const isRectangle =
					strokes.isCurvedFrame ||
					(strokes.diagonals === 0 &&
						strokes.curves === 0 &&
						strokes.lines >= 3);
				if (isRectangle) rectangles.push(box);
				const isFilled =
					paintOperator === OPS.fill ||
					paintOperator === OPS.eoFill ||
					paintOperator === OPS.fillStroke ||
					paintOperator === OPS.eoFillStroke;
				if (isRectangle && isFilled) filledRegions.push(box);
				if (isFilled) filledShapes.push(box);
			}
		}
	});
	const nonGridShapes = filterNonGridShapes(shapes, MIN_GRID_LINE_CELLS);
	const nonGridFilledShapes = filterNonGridShapes(filledShapes, 2);
	const nonGridFilledSet = new Set(nonGridFilledShapes);
	const gridCells = filledShapes.filter((box) => !nonGridFilledSet.has(box));
	const rectangleSet = new Set(rectangles);
	const uniqueRectangles = [
		...new Map(
			filledShapes
				.filter((box) => rectangleSet.has(box))
				.map((box) => [
					`${shapeRowKey(box)}:${shapeColumnKey(box)}`,
					box,
				])
		).values(),
	];
	const nonGridRectangles = new Set(filterNonGridShapes(uniqueRectangles, 2));
	const tableCells = uniqueRectangles.filter(
		(box) => !nonGridRectangles.has(box)
	);
	const barShapes = nonGridFilledShapes.filter(
		(box) =>
			!gridCells.some(
				(cell) =>
					cell.left >= box.left &&
					cell.right <= box.right &&
					cell.top >= box.top &&
					cell.bottom <= box.bottom
			)
	);
	const chartRegions = [
		...chartPaths.filter(
			(box) =>
				(box.right - box.left) * (box.bottom - box.top) < pageArea * 0.6
		),
		...groupHistogramBars(
			nonGridShapes.filter(
				(box) =>
					(box.right - box.left) * (box.bottom - box.top) <
					pageArea * 0.6
			)
		),
		...groupHistogramBars(barShapes.map(transposeShape)).map(
			transposeShape
		),
	];
	const figureRegions = [
		...findDiagramRegions(
			rectangles,
			arrowHeads,
			horizontalRules,
			pageArea
		),
		...chartRegions.map((box) =>
			extendChartToAxis(box, horizontalRules, verticalRules)
		),
	];
	return {
		shapeCount: nonGridShapes.length,
		...(tableCells.length > 0 ? { tableCells } : {}),
		...(figureRegions.length > 0 ? { figureRegions } : {}),
		...(filledRegions.length > 0 ? { filledRegions } : {}),
	};
};

export interface ShapeBox {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

// Every corner goes through the matrix, so a stretched or rotated drawing is measured on the page as it is shown.
const transformBox = (
	matrix: number[],
	[minX, minY, maxX, maxY]: number[]
): ShapeBox => {
	const xs = [minX, maxX, minX, maxX];
	const ys = [minY, minY, maxY, maxY];
	const pageXs = xs.map(
		(x, index) => matrix[0] * x + matrix[2] * ys[index] + matrix[4]
	);
	const pageYs = xs.map(
		(x, index) => matrix[1] * x + matrix[3] * ys[index] + matrix[5]
	);
	return {
		left: Math.min(...pageXs),
		top: Math.min(...pageYs),
		right: Math.max(...pageXs),
		bottom: Math.max(...pageYs),
	};
};

// Table cells drawn as boxes line up with other boxes on both their row and their column; chart bars, plot marks and diagram boxes do not, so only they count.
const filterNonGridShapes = (
	shapes: ShapeBox[],
	minCells: number
): ShapeBox[] => {
	const rowCounts = countShapesByKey(shapes, shapeRowKey);
	const columnCounts = countShapesByKey(shapes, shapeColumnKey);
	return shapes.filter(
		(shape) =>
			!hasGridLine(rowCounts, shapeRowKey(shape), minCells) ||
			!hasGridLine(columnCounts, shapeColumnKey(shape), minCells)
	);
};

// Curves and repeated diagonal segments distinguish a plotted series from a cell grid.
const countPathStrokes = (paths: Float32Array[], bounds: number[]) => {
	return paths
		.map((commands) => countPathCommands(commands, bounds))
		.reduce(
			(total, commands) => ({
				diagonals: total.diagonals + commands.diagonals,
				curves: total.curves + commands.curves,
				lines: total.lines + commands.lines,
				isCurvedFrame: paths.length === 1 && commands.isCurvedFrame,
			}),
			{ diagonals: 0, curves: 0, lines: 0, isCurvedFrame: false }
		);
};

const countPathCommands = (commands: Float32Array, bounds: number[]) => {
	const [left, bottom, right, top] = bounds;
	const tolerance = Math.max(right - left, top - bottom) * 1e-5;
	const frameEdges: number[] = [];
	const markFrameEdge = (
		x: number,
		y: number,
		nextX: number,
		nextY: number
	) => {
		if (Math.abs(y - nextY) <= tolerance) {
			if (Math.abs(y - bottom) <= tolerance) frameEdges.push(0);
			else if (Math.abs(y - top) <= tolerance) frameEdges.push(2);
		} else if (Math.abs(x - nextX) <= tolerance) {
			if (Math.abs(x - right) <= tolerance) frameEdges.push(1);
			else if (Math.abs(x - left) <= tolerance) frameEdges.push(3);
		}
	};
	let moves = 0;
	let diagonals = 0;
	let curves = 0;
	let lines = 0;
	let x = 0;
	let y = 0;
	let startX = 0;
	let startY = 0;
	for (let index = 0; index < commands.length; ) {
		const operation = commands[index++];
		if (operation === 0 || operation === 1) {
			const nextX = commands[index++];
			const nextY = commands[index++];
			const isDiagonal =
				operation === 1 &&
				Math.abs(nextX - x) > 0.1 &&
				Math.abs(nextY - y) > 0.1;
			diagonals += Number(isDiagonal);
			if (operation === 1) {
				lines += 1;
				markFrameEdge(x, y, nextX, nextY);
			} else {
				moves += 1;
				startX = nextX;
				startY = nextY;
			}
			x = nextX;
			y = nextY;
		} else if (operation === 2) {
			curves += 1;
			index += 6;
			x = commands[index - 2];
			y = commands[index - 1];
		} else if (operation === 3) {
			if (x !== startX || y !== startY) {
				lines += 1;
				markFrameEdge(x, y, startX, startY);
			}
			if (Math.abs(x - startX) > 0.1 && Math.abs(y - startY) > 0.1)
				diagonals += 1;
			x = startX;
			y = startY;
		} else break;
	}
	const hasOnlyFrameLines = frameEdges.length === lines;
	const isClosed = x === startX && y === startY;
	const edgeCount = frameEdges.length;
	if (!isClosed) markFrameEdge(x, y, startX, startY);
	const hasFrameClosure = isClosed || frameEdges.length > edgeCount;
	if (frameEdges.length > 1 && frameEdges[0] === frameEdges.at(-1))
		frameEdges.pop();
	const isCurvedFrame =
		moves === 1 &&
		curves === 4 &&
		hasOnlyFrameLines &&
		hasFrameClosure &&
		frameEdges.length === 4 &&
		new Set(frameEdges).size === 4 &&
		frameEdges.every(
			(edge, index) =>
				Math.abs(edge - frameEdges[(index + 1) % 4]) % 2 === 1
		);
	return { diagonals, curves, lines, isCurvedFrame };
};

const groupHistogramBars = (shapes: ShapeBox[]): ShapeBox[] => {
	const groups = new Map<string, ShapeBox[]>();
	for (const shape of shapes) {
		for (const key of [
			`top:${Math.round(shape.top)}`,
			`bottom:${Math.round(shape.bottom)}`,
		]) {
			const group = groups.get(key);
			if (group) group.push(shape);
			else groups.set(key, [shape]);
		}
	}
	return [...groups.values()].flatMap((group) => {
		if (group.length < 3) return [];
		const widths = group
			.map((box) => box.right - box.left)
			.toSorted((a, b) => a - b);
		const medianWidth = widths[Math.floor(widths.length / 2)];
		const bars = group
			.filter(
				(box) =>
					Math.abs(box.right - box.left - medianWidth) <=
					medianWidth * 0.2
			)
			.toSorted((a, b) => a.left - b.left);
		const heights = new Set(
			bars.map((box) => Math.round(box.bottom - box.top))
		);
		const positions = new Set(
			bars.map((box) => Math.round((box.left + box.right) / 2))
		);
		if (positions.size < 3 || heights.size < 3) return [];
		return [
			{
				left: Math.min(...bars.map((box) => box.left)),
				right: Math.max(...bars.map((box) => box.right)),
				top: Math.min(...bars.map((box) => box.top)),
				bottom: Math.max(...bars.map((box) => box.bottom)),
			},
		];
	});
};

const transposeShape = (box: ShapeBox): ShapeBox => ({
	left: box.top,
	right: box.bottom,
	top: box.left,
	bottom: box.right,
});

const extendChartToAxis = (
	box: ShapeBox,
	rules: PdfLayoutRule[],
	verticalRules: PdfLayoutVerticalRule[]
): ShapeBox => {
	const plotHeight = box.bottom - box.top;
	const axes = rules.filter((rule) => {
		const hasPlotCoverage =
			rule.x <= box.left && rule.x + rule.width >= box.right;
		if (!hasPlotCoverage) return false;
		const isConnectedAxis = verticalRules.some((vertical) => {
			const hasEndpointContact =
				Math.abs(vertical.x - rule.x) <= MAX_PDF_RULE_THICKNESS ||
				Math.abs(vertical.x - rule.x - rule.width) <=
					MAX_PDF_RULE_THICKNESS;
			return (
				hasEndpointContact &&
				vertical.y <= rule.y + MAX_PDF_RULE_THICKNESS &&
				vertical.y + vertical.height >= box.bottom
			);
		});
		const hasPlotEdgeContact =
			Math.abs(rule.y - box.top) <= MAX_PDF_RULE_THICKNESS ||
			Math.abs(rule.y - box.bottom) <= MAX_PDF_RULE_THICKNESS;
		const hasBoundedOverhang =
			box.left - rule.x <= plotHeight * 2 &&
			rule.x + rule.width - box.right <= plotHeight * 2;
		const isBelowPlot =
			rule.y <= box.top && box.top - rule.y <= plotHeight * 0.5;
		return (
			(hasPlotEdgeContact && (isConnectedAxis || hasBoundedOverhang)) ||
			(isBelowPlot && isConnectedAxis)
		);
	});
	return {
		...box,
		top: Math.min(box.top, ...axes.map((rule) => rule.y)),
		left: Math.min(box.left, ...axes.map((rule) => rule.x)),
		right: Math.max(box.right, ...axes.map((rule) => rule.x + rule.width)),
	};
};

const findDiagramRegions = (
	boxes: ShapeBox[],
	arrowHeads: ShapeBox[],
	rules: PdfLayoutRule[],
	pageArea: number
): ShapeBox[] => {
	if (arrowHeads.length === 0 || rules.length === 0) return [];
	const rulesByY = rules.toSorted((a, b) => a.y - b.y);
	const connected = arrowHeads.filter((head) => {
		const length = Math.max(head.right - head.left, head.bottom - head.top);
		const first = sortedIndexBy(
			rulesByY,
			{ ...rulesByY[0], y: head.top - 2 },
			'y'
		);
		const end = sortedLastIndexBy(
			rulesByY,
			{ ...rulesByY[0], y: head.bottom + 2 },
			'y'
		);
		return rulesByY.slice(first, end).some((rule) => {
			const hasEndpointTouch =
				(rule.x >= head.left - 2 && rule.x <= head.right + 2) ||
				(rule.x + rule.width >= head.left - 2 &&
					rule.x + rule.width <= head.right + 2);
			return hasEndpointTouch && rule.width >= length * 2;
		});
	});
	const nodes = boxes
		.filter(
			(box) =>
				(box.right - box.left) * (box.bottom - box.top) <
					pageArea * 0.2 &&
				connected.some((head) => {
					const x = (head.left + head.right) / 2;
					const y = (head.top + head.bottom) / 2;
					return (
						x >= box.left &&
						x <= box.right &&
						y >= box.top &&
						y <= box.bottom
					);
				})
		)
		.toSorted((a, b) => a.top - b.top);
	const groups: ShapeBox[] = [];
	for (const node of nodes) {
		const group = groups.find((box) => {
			const overlap =
				Math.min(box.right, node.right) - Math.max(box.left, node.left);
			const gap = Math.max(
				node.top - box.bottom,
				box.top - node.bottom,
				0
			);
			return (
				overlap > 0 &&
				gap <= Math.min(box.bottom - box.top, node.bottom - node.top)
			);
		});
		if (!group) groups.push({ ...node });
		else {
			group.left = Math.min(group.left, node.left);
			group.right = Math.max(group.right, node.right);
			group.top = Math.min(group.top, node.top);
			group.bottom = Math.max(group.bottom, node.bottom);
		}
	}
	return groups;
};

const countShapesByKey = (
	shapes: ShapeBox[],
	keyOf: (shape: ShapeBox) => string
): Map<string, number> => {
	const counts = new Map<string, number>();
	for (const shape of shapes) {
		const key = keyOf(shape);
		const count = counts.get(key);
		counts.set(key, count === undefined ? 1 : count + 1);
	}
	return counts;
};

const hasGridLine = (
	counts: Map<string, number>,
	key: string,
	minCells: number
): boolean => {
	const count = counts.get(key);
	return count !== undefined && count >= minCells;
};

const shapeRowKey = (shape: ShapeBox): string =>
	`${Math.round(shape.top)}:${Math.round(shape.bottom)}`;

const shapeColumnKey = (shape: ShapeBox): string =>
	`${Math.round(shape.left)}:${Math.round(shape.right)}`;

const MIN_GRID_LINE_CELLS = 3;
