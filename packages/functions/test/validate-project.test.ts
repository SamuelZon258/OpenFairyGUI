import test from 'ava';
import { createMinimalUamProject } from '@openfairygui/test-utils';
import { validateProject } from '../src/index.js';
import { validateProjectWeb } from '../src/web.js';

test('validateProject returns a stable report without mutating the UAM project', (t) => {
	const project = createMinimalUamProject('validation');
	const before = structuredClone(project);
	const component = project.packages[0]!.resources[1]!;
	if (component.kind !== 'component' || component.component.displayList[0]!.kind !== 'image') {
		throw new Error('Expected image component fixture');
	}
	component.component.displayList[0]!.resource = { resourceId: 'missing' };

	const report = validateProject(project);
	t.is(report.status, 'invalid');
	t.true(report.diagnostics.some((diagnostic) => diagnostic.code === 'dangling_resource_reference'));
	component.component.displayList[0]!.resource = { resourceId: 'img001' };
	t.deepEqual(project, before);
});

test('validateProject distinguishes an incomplete capability result', (t) => {
	const report = validateProject(createMinimalUamProject('validation'), { complete: false });
	t.is(report.status, 'incomplete');
	t.false(report.complete);
});

test('validateProjectWeb reports unavailable browser decoding as incomplete', async (t) => {
	const project = createMinimalUamProject('validation');
	const image = project.packages[0]!.resources[0]!;
	if (image.kind !== 'image') throw new Error('Expected image fixture');
	image.sourceBytes = Uint8Array.from(
		Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
			'base64',
		),
	);

	const report = await validateProjectWeb(project);
	t.is(report.status, 'incomplete');
	t.true(report.diagnostics.some((diagnostic) => diagnostic.code === 'decode_capability_unavailable'));
});

test('validateProject keeps unsupported resource attributes incomplete with or without reader diagnostics', (t) => {
	const project = {
		...createMinimalUamProject('validation'),
		unsupportedResourceAttributes: [
			{ path: 'assets/Main/package.xml#resources[0].atlasPadding', packageId: 'pkg', resourceId: 'font' },
			{ path: 'assets/Main/package.xml#resources[0].italicStyle', packageId: 'pkg', resourceId: 'font' },
			{
				path: 'assets_night/Main/package_branch.xml#resources[0].atlasPadding',
				packageId: 'pkg',
				resourceId: 'font',
			},
		],
	};
	const report = validateProject(project);
	t.false(report.complete);
	t.is(report.status, 'incomplete');
	t.is(report.diagnostics.length, 3);
	t.true(report.diagnostics.every(({ code }) => code === 'unsupported_resource_attribute'));
	const readDiagnostics = [
		...report.diagnostics.slice(0, 1),
		{ code: 'missing_source' as const, severity: 'error' as const, path: 'other', message: 'missing' },
	];
	const merged = validateProject(project, { readDiagnostics, complete: true });
	t.false(merged.complete);
	t.deepEqual(
		merged.diagnostics.filter(({ code }) => code !== 'missing_source'),
		report.diagnostics,
	);
	t.true(merged.diagnostics.some(({ code }) => code === 'missing_source'));
	t.is(merged.status, 'invalid');
	const differentResource = { ...report.diagnostics[0]!, resourceId: 'other' };
	const distinct = validateProject(project, { readDiagnostics: [differentResource] });
	t.is(distinct.diagnostics.length, 4);
});
