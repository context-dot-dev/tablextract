import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { loadPdfLayout, type PdfJsOptions } from '../src/pdf/pdfLayout.ts';

async function capture(opts: PdfJsOptions = {}): Promise<{ cMapUrl?: string; standardFontDataUrl?: string }> {
	let captured: { cMapUrl?: string; standardFontDataUrl?: string } | undefined;
	const stopped = new Error('captured PDF.js options');
	const pdfjs = {
		VerbosityLevel: { ERRORS: 0 },
		getDocument(options: { cMapUrl?: string; standardFontDataUrl?: string }) {
			captured = options;
			throw stopped;
		},
	} as unknown as PdfJsOptions['pdfjs'];
	await assert.rejects(loadPdfLayout(new Uint8Array(), { ...opts, pdfjs, patchPdfjs: false }), stopped);
	assert.ok(captured);
	return captured;
}

test('default PDF.js asset paths end with a forward slash on Windows', async () => {
	const original = process.getBuiltinModule;
	process.getBuiltinModule = ((id: string) => {
		if (id === 'node:path') return path.win32;
		if (id === 'node:module') {
			return { createRequire: () => ({ resolve: () => String.raw`C:\app\node_modules\pdfjs-dist\package.json` }) };
		}
		return original.apply(process, [id] as Parameters<typeof original>);
	}) as typeof process.getBuiltinModule;
	try {
		const options = await capture();
		assert.ok(options.cMapUrl?.endsWith('/'), options.cMapUrl);
		assert.ok(options.standardFontDataUrl?.endsWith('/'), options.standardFontDataUrl);
		assert.ok(options.cMapUrl!.includes('cmaps'));
	} finally {
		process.getBuiltinModule = original;
	}
});

test('default PDF.js asset paths work on the current platform and explicit paths are preserved', async () => {
	const dir = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
	const options = await capture();
	assert.equal(options.cMapUrl, path.join(dir, 'cmaps') + '/');
	assert.equal(options.standardFontDataUrl, path.join(dir, 'standard_fonts') + '/');
	const custom = await capture({ cMapUrl: 'https://example.com/cmaps/', standardFontDataUrl: 'https://example.com/fonts/' });
	assert.equal(custom.cMapUrl, 'https://example.com/cmaps/');
	assert.equal(custom.standardFontDataUrl, 'https://example.com/fonts/');
});
