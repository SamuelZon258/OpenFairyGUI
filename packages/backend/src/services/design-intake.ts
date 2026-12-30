import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import {
	designApprovals,
	designId,
	designQuestion,
	inspectAssets,
	prepareAssets,
	type AssetGrants,
	type Blocker,
	type DesignReuse,
	type ProjectIndex,
} from '@openfairygui/functions';
import type {
	DesignGrant,
	DesignHost,
	DesignInput,
	DesignLayer,
	DesignManifest,
	DesignPermission,
	DesignResult,
	DesignSource,
} from '../runtime/design.js';
import type { AuthoringIndexHost } from './authoring-index.js';
import { resolveNodeReuse } from './authoring-index.js';
import { requestData } from './authoring-draft.js';
import { hash } from './authoring-storage.js';

interface Binding {
	manifest: DesignManifest;
	permissions: readonly DesignPermission[];
	current(): boolean;
}
const grants = new WeakMap<DesignSource, Binding>();
function data<T>(value: T): T {
	const snapshot = requestData(value) as T;
	if (Buffer.byteLength(JSON.stringify(snapshot)) > 1024 * 1024) throw new Error('Design metadata limit');
	return snapshot;
}

/** A grant applies to exactly this registration, provider and approved data, never to another object with the same ID. */
export function grantDesign(source: DesignSource, permissions: readonly DesignPermission[], authorized: () => boolean) {
	const { provider, project } = source;
	const { read, inspect, acquire } = provider ?? {};
	const projectPath = project?.projectPath,
		host = project?.host;
	const permission = () =>
		host && [
			host.branch,
			host.permissionId,
			host.privateRoot,
			host.workflow?.commit.publish.branch,
			...host.allowedProjectRoots,
		];
	const scope = permission(),
		createRuntime = host?.createRuntime;
	const input = data(source.input),
		manifest = data(source.manifest);
	const binding: Binding = {
		manifest,
		permissions: data(permissions),
		current: () =>
			grants.get(source) === binding &&
			authorized() === true &&
			source.provider === provider &&
			provider?.read === read &&
			provider?.inspect === inspect &&
			provider?.acquire === acquire &&
			source.project === project &&
			project?.projectPath === projectPath &&
			project?.host === host &&
			host?.createRuntime === createRuntime &&
			equal(scope, permission()) &&
			equal(data(source.input), input) &&
			equal(data(source.manifest), manifest),
	};
	grants.set(source, binding);
}

export function designBlocked(...blockers: Blocker[]): DesignResult {
	return { status: 'blocked', layers: [], assets: [], blockers };
}
const stale = () => designQuestion('stale_design', 'design', 'Refresh the source, provider and host authorization.');
interface Staged {
	pixels: Map<string, Uint8Array>;
	bytes: number;
	recheck: () => Promise<void>;
	current: () => boolean;
}
const staging = new WeakMap<DesignHost, Staged[]>();
function retain(
	host: DesignHost,
	pixels: Map<string, Uint8Array>,
	recheck: () => Promise<void>,
	current: () => boolean,
) {
	if (!pixels.size) return;
	const entries = staging.get(host) ?? [];
	let bytes = 0;
	for (const item of pixels.values()) bytes += item.length;
	entries.push({ pixels, bytes, recheck, current });
	for (const entry of entries.slice(0, -1)) bytes += entry.bytes;
	while (bytes > 32 * 1024 * 1024 || entries.length > 16) bytes -= entries.shift()!.bytes;
	staging.set(host, entries);
}
/** Host-only copy. Handles expire on eviction, source drift, grant changes or process exit. */
export async function readPreparedAsset(ref: string, host: DesignHost): Promise<Uint8Array> {
	const entry = staging.get(host)?.find((item) => item.pixels.has(ref));
	if (entry) {
		try {
			await entry.recheck();
			if (entry.current() && staging.get(host)?.includes(entry)) return entry.pixels.get(ref)!.slice();
		} catch {
			/* Never expose provider errors. */
		}
	}
	throw new Error('Prepared asset unavailable');
}

type ReadIndex = (path: string, host: AuthoringIndexHost) => Promise<ProjectIndex>;
export async function prepareNodeDesign(
	request: DesignInput,
	host: DesignHost,
	readIndex: ReadIndex,
): Promise<DesignResult> {
	try {
		const input = data(request);
		const { kind, sourceId } = input;
		const source = designId(sourceId) && host.sources.get(sourceId);
		if (
			!source ||
			!['component', 'intent', 'psd', 'lanhu', 'screenshot'].includes(kind) ||
			Object.keys(input).length !== 2 ||
			!equal(input, source.input)
		)
			return designBlocked(
				designQuestion('source_unavailable', 'design', 'Choose a registered design source ID.'),
			);
		const binding = grants.get(source);
		const current = () => host.sources.get(sourceId) === source && binding?.current() === true;
		const approved = current();
		const { manifest, permissions } =
			approved && binding ? binding : { manifest: data(source.manifest), permissions: [] };
		const { provider, project } = source;
		const { version, digest, component } = manifest;
		const lists = [
			permissions,
			manifest.effects,
			manifest.access,
			manifest.assets,
			manifest.fonts,
			manifest.availableFonts,
			manifest.offers,
		];
		if (
			!lists.every((items) => Array.isArray(items) && items.length <= 2048) ||
			!manifest.offers.every((offer) => Array.isArray(offer.access))
		)
			return designBlocked(
				designQuestion(
					'invalid_manifest',
					'design',
					'Use bounded lists of requirements, offers and explicit access declarations.',
				),
			);
		const requireCurrent = () => {
			if (!current()) throw new Error('Design authorization changed');
		};
		const grant = (permissions: DesignPermission[]): DesignGrant => ({
			version,
			digest,
			permissions: [...permissions],
			current,
		});
		const blockers: Blocker[] = [];
		if (!approved)
			blockers.push(designQuestion('design_approval', 'design', 'Bind a live grant for the selected source.'));
		if (!provider || typeof provider.inspect !== 'function' || typeof provider.read !== 'function')
			blockers.push(
				designQuestion('provider_unavailable', 'design', 'Bind a provider or choose local structured input.'),
			);
		if (!designId(version) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) blockers.push(stale());
		if (manifest.unit !== 'project-px')
			blockers.push(designQuestion('unit_unknown', 'design', 'Convert to project pixels in the provider.'));
		for (const effect of manifest.effects)
			blockers.push(
				designQuestion(
					'unsupported_effect',
					designId(effect) ? effect : 'design',
					'Resolve this unsupported effect before conversion.',
				),
			);
		blockers.push(...designApprovals(manifest.access, permissions, 'design'));
		const batch = new Map<string, Uint8Array>();
		const refs = new Map<string, string>();
		const inventory: AssetGrants = { ...manifest, permissions, stage: undefined };
		if (typeof provider?.acquire === 'function') {
			inventory.stage = async (offer, access) => {
				await recheck();
				requireCurrent();
				const item = await provider.acquire!(structuredClone(offer), grant(access));
				requireCurrent();
				const { version, width, height, pixels: decoded } = item;
				if (
					version !== offer.version ||
					width !== offer.width ||
					height !== offer.height ||
					!(decoded instanceof Uint8Array) ||
					decoded.length !== width * height * 4
				)
					throw new Error('Asset changed');
				const pixels = new Uint8Array(decoded);
				const ref = randomUUID();
				batch.set(ref, pixels);
				refs.set(offer.asset, ref);
				return { ref, source: offer.source, width, height, digest: hash(pixels) };
			};
		}
		let layers: DesignLayer[] = [];
		async function checkProject(unavailable?: Set<string>) {
			const needed =
				kind === 'component' || component || manifest.offers.some((offer) => offer.source === 'project');
			if (!needed) return;
			if (!project || (kind === 'component' && component?.query.purpose !== 'component'))
				throw new Error('Project selection required');
			requireCurrent();
			const index = await readIndex(project.projectPath, project.host);
			requireCurrent();
			// Keep the fresh index for independent survey questions. Rechecks still fail closed immediately.
			async function verify(reuse: DesignReuse, target: string) {
				try {
					await resolveNodeReuse(reuse.query, reuse.selection, async () => index);
				} catch (error) {
					if (!unavailable) throw error;
					unavailable.add(designId(target) ? target : 'asset');
				}
			}
			if (component) await verify(component, 'project');
			const required = new Set([...manifest.assets, ...layers.map((layer) => layer.asset)]);
			for (const { source, asset, reuse } of manifest.offers) {
				if (source === 'project' && required.has(asset) && reuse) await verify(reuse, asset);
			}
			return index;
		}
		async function checkSource() {
			requireCurrent();
			const observed = await provider!.inspect({ ...input });
			requireCurrent();
			if (observed.version !== version || observed.digest !== digest) throw new Error('Source changed');
		}
		async function recheck() {
			await checkSource();
			const index = await checkProject();
			if (index && inspectAssets(layers, index, inventory).blockers.length)
				throw new Error('Asset selection changed');
			// The independent design source can change while the project session is open.
			if (index) await checkSource();
			requireCurrent();
		}
		let index: ProjectIndex | undefined;
		const unavailable = new Set<string>();
		if (approved) {
			if (provider) {
				try {
					await checkSource();
				} catch {
					blockers.push(stale());
				}
			}
			try {
				index = await checkProject(unavailable);
			} catch {
				unavailable.add('project');
			}
		}
		const known = inspectAssets([], index, inventory);
		for (const target of unavailable)
			if (!known.blockers.some((b) => b.code === 'reuse_unavailable' && b.target === target))
				blockers.push(
					designQuestion('reuse_unavailable', target, 'Refresh the exact saved project selection.'),
				);
		if (unavailable.size || blockers.length || !provider || (manifest.access.length && known.blockers.length))
			return designBlocked(...blockers, ...known.blockers);
		try {
			if (index) await checkSource();
			requireCurrent();
		} catch {
			return designBlocked(stale(), ...known.blockers);
		}
		try {
			layers = data(await provider.read({ ...input }, grant(manifest.access)));
		} catch {
			return designBlocked(
				designQuestion('provider_unavailable', 'design', 'Check the authorized source or supply local input.'),
				...known.blockers,
			);
		}
		try {
			requireCurrent();
		} catch {
			return designBlocked(stale(), ...known.blockers);
		}
		const prepared = await prepareAssets(layers, index, inventory);
		if (prepared.blockers.length) return designBlocked(...prepared.blockers);
		await recheck();
		requireCurrent();
		retain(host, batch, recheck, current);
		const output = structuredClone(layers);
		for (const layer of output) if (layer.asset) layer.asset = refs.get(layer.asset)!;
		return { status: 'prepared', layers: output, assets: prepared.assets, blockers: [] };
	} catch {
		return designBlocked(stale());
	}
}
