import type { Document, Package } from '@openfairygui/core';
import type { UamProject } from '@openfairygui/core/uam';
import { array, name } from '../authoring/types.js';
import { buildCodegenClasses, normalizeTypeName } from '../codegen-model.js';
import { renderCodegenFiles, resolveFguiTypescriptVariant } from '../codegen-render.js';
import { resolveCodeGenerationSettings } from '../codegen-settings.js';
import type { PublishPlan } from './impact.js';
import type { CodeSymbols } from './verify-output.js';

/** Exact UTF-8 source and mandatory project-specific API fragments, independent of generated files. */
export type ExpectedCode = { path: string; text: string; declaration: string } & (
	| { role: 'code'; package: string; url: string; members: string[] }
	| { role: 'binder'; package: string; registrations: Array<{ url: string; statement: string }> }
	| { role: 'shared'; package?: never; entries: string[] }
);

export interface CodeContract extends CodeSymbols {
	text: string;
	url?: string;
}

function builtInCode(document: Document, pkg: Package): ExpectedCode[] {
	const settings = resolveCodeGenerationSettings(document);
	if (!settings.allowGenCode || !pkg.getGenCode()) return [];
	const folder = normalizeTypeName(pkg.getName()) || 'Package';
	const binderClassName = `${folder}Binder`;
	const plan = {
		settings,
		outputDir: '',
		packageFolderName: folder,
		binderClassName,
		packageNamespace: settings.packageName ? `${settings.packageName}.${folder}` : folder,
	};
	const classes = buildCodegenClasses(document, pkg, plan);
	if (settings.getMemberByName) {
		for (const component of classes) {
			// Field suffixes disambiguate declarations, not runtime lookup by the original name.
			const counts = new Map<string, number>();
			for (const { kind, originalName } of component.members) {
				const key = `${kind}:${originalName}`;
				counts.set(key, (counts.get(key) ?? 0) + 1);
			}
			for (const { kind, originalName, ignored } of component.members) {
				if (!ignored && counts.get(`${kind}:${originalName}`) !== 1)
					throw new Error(`Ambiguous native ${kind} lookup in ${component.encodedClassName}.`);
			}
		}
	}
	const variant = resolveFguiTypescriptVariant(document);
	const names = new Set(classes.map((c) => c.encodedClassName));
	const expected: ExpectedCode[] = [];
	// Canonical text guards the whole file (including comments); check the public API separately from the template.
	for (const { name, content } of renderCodegenFiles(classes, plan, variant)) {
		const component = classes.find((c) => name === c.encodedClassName + (variant ? '.ts' : '.cs'));
		const file = { path: `${folder}/${name}`, package: pkg.getName(), text: content };
		if (component)
			expected.push({
				...file,
				role: 'code',
				declaration: variant
					? `export default class ${component.encodedClassName} extends fgui.${component.componentType}`
					: `public partial class ${component.encodedClassName} : ${component.componentType}`,
				url: `ui://${pkg.getId()}${component.classId}`,
				members: component.members
					.filter((m) => !m.ignored)
					.map((m) =>
						variant
							? `public ${m.name}:${names.has(m.type) ? '' : 'fgui.'}${m.type};`
							: `public ${m.type} ${m.name};`,
					),
			});
		else
			expected.push({
				...file,
				role: 'binder',
				declaration: `class ${binderClassName}`,
				registrations: classes.map(({ encodedClassName: c, url }) => ({
					url,
					statement: variant
						? `fgui.UIObjectFactory.setExtension(${c}.URL, ${c});`
						: `UIObjectFactory.SetPackageItemExtension(${c}.URL, typeof(${c}));`,
				})),
			});
	}
	return expected;
}

function requireContract(condition: unknown): asserts condition {
	if (!condition) throw new Error('Incomplete publish code contract.');
}

export function codeContract(
	document: Document,
	candidate: UamProject,
	plan: PublishPlan,
	derive?: (candidate: UamProject, plan: PublishPlan) => ExpectedCode[],
): CodeContract[] {
	const rules = plan.outputs.filter((o) => o.root === 'code');
	if (!rules.length) return [];
	const native = plan.profile.publisher === 'native' && !plan.profile.requiredPlugins.length;
	const files = native
		? plan.publishPackages.flatMap((pkg) => builtInCode(document, document.getRoot().getPackage(pkg)!))
		: structuredClone(derive?.(structuredClone(candidate), structuredClone(plan)));
	requireContract(array(files));
	const pending = new Map(rules.map((rule) => [rule.path, rule]));
	const classes = new Map<string, string>();
	const registrations = new Map<string, string>();
	const contract: CodeContract[] = [];
	for (const file of files) {
		const { path, role, package: owner, text, declaration } = file;
		const rule = pending.get(path);
		requireContract(rule && rule.role === role && rule.package === owner && pending.delete(path) && name(text));
		const symbols = [declaration];
		if (file.role === 'code') {
			const pkg = candidate.packages.find((p) => p.name === owner);
			requireContract(
				pkg &&
					array(file.members) &&
					!classes.has(file.url) &&
					pkg.resources.some((item) => item.kind === 'component' && file.url === `ui://${pkg.id}${item.id}`),
			);
			classes.set(file.url, file.package);
			symbols.push(file.url, ...file.members);
		} else if (file.role === 'binder') {
			requireContract(array(file.registrations));
			for (const { url, statement } of file.registrations) {
				requireContract(!registrations.has(url));
				registrations.set(url, file.package);
				symbols.push(statement);
			}
		} else {
			requireContract(array(file.entries) && file.entries.length);
			symbols.push(...file.entries);
		}
		requireContract(symbols.every((symbol) => name(symbol) && text.includes(symbol)));
		contract.push({ path, role, package: owner, text, symbols, ...(file.role === 'code' && { url: file.url }) });
	}
	requireContract(![...pending.values()].some((rule) => rule.required) && registrations.size === classes.size);
	for (const [url, owner] of classes) requireContract(registrations.get(url) === owner);
	return contract;
}
