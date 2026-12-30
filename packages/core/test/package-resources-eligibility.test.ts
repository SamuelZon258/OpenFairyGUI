import test from 'ava';
import * as projectIO from '../src/project-io.js';

const descriptor = '<packageDescription id="pkg"><resources/></packageDescription>';

test('hasUnambiguousPackageResources counts only direct sections, not comments or XML declarations', (t) => {
	t.true(projectIO.hasUnambiguousPackageResources(descriptor));
	const withComment = `\uFEFF<?xml version="1.0"?>
		<!-- <resources/> -->
		<packageDescription id="pkg">
			<publish/>
			<resources><component id="one" name="One.xml"/></resources>
		</packageDescription>`;
	t.true(projectIO.hasUnambiguousPackageResources(withComment));
});

test('hasUnambiguousPackageResources rejects missing, duplicate, malformed or misplaced sections and roots', (t) => {
	for (const xml of [
		'',
		'<packageDescription/>',
		'<branchDescription><resources/></branchDescription>',
		'<packageDescription><publish><resources/></publish></packageDescription>',
		'<packageDescription><resources></packageDescription>',
		'<packageDescription><resources/><resources/></packageDescription>',
		descriptor + descriptor,
		descriptor + '<other/>',
	]) {
		t.false(projectIO.hasUnambiguousPackageResources(xml), xml);
	}
});
