import { array, name, record, type Blocker } from '../authoring/types.js';
import { blocker } from '../authoring/resolve.js';

export interface OutputRule {
	role: 'resource' | 'atlas' | 'code' | 'binder' | 'shared';
	template: string;
	owner: 'package' | 'project';
	required: boolean;
	/** Restrict a package rule, e.g. a second declared atlas page, to named packages. */
	packages?: string[];
}

export interface PublishProfile {
	publisher: 'native' | 'official';
	target: string;
	branch: string;
	requiredPlugins: string[];
	outputs: OutputRule[];
	preview: 'web' | 'unity' | 'none';
	/** A project may narrow, never grant, the host's rebuild scope. */
	packages?: string[];
}

export function isPublishSegment(value: unknown): value is string {
	return (
		name(value) &&
		value.trim() === value &&
		!/[\\/:*?"<>|{},\p{Cc}]/u.test(value) &&
		!value.endsWith('.') &&
		!/^(?:aux|con|prn|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(value)
	);
}

/** Portable relative file names only. Never normalize through traversal, device names or NTFS streams. */
export function isPublishPath(value: unknown): value is string {
	return name(value) && value.split('/').every(isPublishSegment);
}

function names(values: unknown): values is string[] {
	return array(values) && values.every(isPublishSegment) && new Set(values).size === values.length;
}

function validRule(value: unknown): value is OutputRule {
	if (
		!record(value, ['role', 'template', 'owner', 'required', 'packages']) ||
		typeof value.required !== 'boolean' ||
		!name(value.template)
	)
		return false;
	if (value.role === 'shared')
		return value.owner === 'project' && !('packages' in value) && isPublishPath(value.template);
	if (value.owner !== 'package' || !['resource', 'atlas', 'code', 'binder'].some((role) => role === value.role))
		return false;
	if ('packages' in value && (!names(value.packages) || !value.packages.length)) return false;
	const template = value.template.replaceAll('{package}', 'P').replaceAll('{publishName}', 'P');
	return isPublishPath(value.role === 'code' ? template.replaceAll('{component}', 'C') : template);
}

/** Strict data-only policy. The host, not the policy, supplies paths and executable capabilities. */
export function parsePublishProfile(value: unknown): { profile?: PublishProfile; blockers: Blocker[] } {
	const blockers: Blocker[] = [];
	const invalid = (field: string) =>
		blockers.push(blocker('profile_invalid', field, 'Select an explicit, supported project publishing policy.'));
	if (!record(value, ['publisher', 'target', 'branch', 'requiredPlugins', 'outputs', 'preview', 'packages']))
		invalid('openfairygui.json');
	if (!record(value)) return { blockers };
	if (value.publisher !== 'native' && value.publisher !== 'official') invalid('publisher');
	if (!isPublishSegment(value.target)) invalid('target');
	if (value.branch !== '' && !isPublishSegment(value.branch)) invalid('branch');
	if (!names(value.requiredPlugins)) invalid('requiredPlugins');
	if (value.preview !== 'web' && value.preview !== 'unity' && value.preview !== 'none') invalid('preview');
	if ('packages' in value && !names(value.packages)) invalid('packages');
	if (!array(value.outputs)) invalid('outputs');
	else {
		for (const [i, rule] of value.outputs.entries()) if (!validRule(rule)) invalid(`outputs[${i}]`);
		if (!value.outputs.some((rule) => validRule(rule) && rule.role === 'resource' && rule.required))
			blockers.push(
				blocker('output_required', 'resource', 'Declare a required binary for each published package.'),
			);
	}
	return blockers.length ? { blockers } : { profile: structuredClone(value) as unknown as PublishProfile, blockers };
}
