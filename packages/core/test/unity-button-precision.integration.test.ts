import test from 'ava';
import { posix } from 'node:path';
import { Document, ProjectType, type Component } from '../src/index.js';
import { readComponentXml } from '../src/io/component-xml-reader.js';
import { writeComponent } from '../src/io/component-xml-writer.js';
import { ReaderContext } from '../src/io/reader-context.js';

function readButton(xml: string) {
	const doc = new Document();
	doc.getRoot().setProjectType(ProjectType.Unity);
	const button = doc.createComponent('Keep');
	readComponentXml(new ReaderContext(doc, '/'), button, xml);
	return button;
}

async function writeButton(button: Component) {
	let xml = '';
	const unexpected = () => {
		throw new Error('Unexpected filesystem operation during component serialization');
	};
	await writeComponent(
		{
			join: posix.join,
			dirname: posix.dirname,
			mkdir: async () => {},
			writeFile: async (_, content) => {
				xml = content;
			},
			readFile: unexpected,
			readFileRaw: unexpected,
			writeFileRaw: unexpected,
			readdir: unexpected,
			exists: unexpected,
		},
		button,
		'/',
		'Keep.xml',
	);
	return xml;
}

for (const [effect, source, expected] of [
	['scale', '0.875', '0.875'],
	['dark', '0.875', '0.875'],
	['scale', '0.8', '0.80'],
	['dark', '0.75', '0.75'],
	['scale', '0.8000000000000002', '0.8000000000000002'],
	['dark', '0.000000125', '0.000000125'],
	['scale', '-0.00000001', '-0.00000001'],
	['dark', '5e-324', `0.${'0'.repeat(323)}5`],
	['scale', '-0', '0.00'],
	['dark', '1.7976931348623157e+308', '1.7976931348623157e+308'],
]) {
	test(`Unity Button XML preserves ${effect} downEffectValue ${source}`, async (t) => {
		const button = readButton(
			`<component extention="Button"><Button mode="Check" downEffect="${effect}" downEffectValue="${source}"/></component>`,
		);
		t.is(button.getDownEffectValue(), Number(source));
		const saved = await writeButton(button);
		t.true(saved.includes(`downEffect="${effect}"`));
		t.is(saved.match(/downEffectValue="([^"]*)"/)?.[1], expected);
		const reopened = readButton(saved);
		t.is(reopened.getDownEffect(), effect === 'scale' ? 2 : 1);
		t.is(reopened.getDownEffectValue(), source === '-0' ? 0 : Number(source));
		t.is(await writeButton(reopened), saved);
	});
}

test('Unity Button XML omits both attributes for a disabled down effect', async (t) => {
	const button = readButton(
		'<component extention="Button"><Button mode="Check" downEffect="none" downEffectValue="0.875"/></component>',
	);
	t.is(button.getDownEffect(), 0);
	t.is(button.getDownEffectValue(), 0.875);
	const saved = await writeButton(button);
	t.notRegex(saved, /downEffect/);
	const reopened = readButton(saved);
	t.is(reopened.getDownEffect(), 0);
	t.is(await writeButton(reopened), saved);
});
