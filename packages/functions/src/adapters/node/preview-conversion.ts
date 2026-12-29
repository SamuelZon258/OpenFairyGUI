import path from 'node:path';
import fs from 'node:fs/promises';
import { Logger, ProjectType, Verbosity } from '@openfairygui/core';
import { publish } from '../../publish.js';
import type { AtlasRasterBackend } from '../../publish/contracts.js';
import { reader, hash } from './run-publisher.js';
import { previewManifestDigest } from './web-preview.js';

/** Private, already inventoried draft. Confine raster reads to it and every conversion write to memory. */
export async function convertWebPreview(
	projectPath: string,
	files: Map<string, string>,
	packages: string[],
	branch: string,
) {
	if (branch !== '') throw new Error('Only default-branch preview is supported.');
	const project = path.dirname(projectPath);
	const { document, complete, diagnostics } = await reader(project, files).readDetailed(projectPath, {
		hydrateResourceBytes: true,
	});
	if (!complete || !document || diagnostics.some((d) => d.severity === 'error'))
		throw new Error('Incomplete preview source.');
	document.setLogger(new Logger(Verbosity.SILENT));
	document.getRoot().setProjectType(ProjectType.LayaBox);
	const output = new Map<string, Uint8Array>();
	const sharp = (await import('sharp')).default as unknown as AtlasRasterBackend;
	function source(file: string) {
		const key = path.relative(project, file).split(path.sep).join('/');
		if (!key.startsWith('assets') || !files.has(key)) throw new Error('Unknown preview source.');
		return path.join(project, key);
	}
	async function readFileRaw(file: string) {
		const bytes = await fs.readFile(source(file));
		if (hash(bytes) !== files.get(path.relative(project, file).split(path.sep).join('/')))
			throw new Error('Changed preview source.');
		return bytes;
	}
	async function writeFileRaw(file: string, bytes: Uint8Array) {
		const name = file.slice('preview/'.length);
		if (file !== `preview/${name}` || !/^[-\w]+\.(fui|png)$/.test(name) || output.has(name))
			throw new Error('Unexpected preview output.');
		output.set(name, bytes);
	}
	// Sharp's atlas pipeline calls toFile directly rather than going through the publish file system.
	const encoder: AtlasRasterBackend = (input) => {
		const image = sharp(typeof input === 'string' ? source(input) : input);
		image.toFile = async (file) => writeFileRaw(file, await image.png().toBuffer());
		return image;
	};
	await document.transform(
		publish({
			output: 'preview',
			fileExtension: 'fui',
			compressed: false,
			packages,
			branch,
			plugins: [],
			codeGeneration: false,
			basePath: path.join(project, 'assets'),
			encoder,
			atlas: { readFileRaw },
			fs: {
				join: path.posix.join,
				async mkdir(dir) {
					if (dir !== 'preview') throw new Error('Unexpected preview directory.');
				},
				writeFileRaw,
				readFileRaw,
			},
		}),
	);
	const names = [
		...packages.map((name) => `${name}.fui`),
		...[...output.keys()].filter((name) => name.endsWith('.png')).sort(),
	];
	if (names.length !== output.size) throw new Error('Preview package mismatch.');
	const assets = names.map((name) => ({ name, bytes: output.get(name)! }));
	return { assets, manifestDigest: previewManifestDigest(assets) };
}
