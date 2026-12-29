import type { UamComponentModel, UamPoint, UamGearBinding, UamDisplayNode } from '@openfairygui/core/uam';

const point = ({ x, y }: UamPoint) => ({ x: Math.fround(x), y: Math.fround(y) });
function color(value: string) {
	return /^#[a-f0-9]{6}$/i.test(value) ? '#FF' + value.slice(1).toUpperCase() : value.toUpperCase();
}

// Gear names are synthesized on read. Preserve the owner, controller, ordered page IDs,
// defaults and statuses. The reader renders binary status floats with six decimal places.
function gearFacts({ name, ...gear }: UamGearBinding) {
	if (!('states' in gear)) return gear;
	type Value = typeof gear.defaultValue;
	function status(value: Value) {
		if (!value) return value;
		const number = (v: number) => Math.round(Math.fround(v) * 1_000_000) / 1_000_000;
		if ('alpha' in value) return { ...value, alpha: number(value.alpha), rotation: number(value.rotation) };
		if ('scaleX' in value) return { ...value, scaleX: number(value.scaleX), scaleY: number(value.scaleY) };
		if ('px' in value && value.px !== undefined && value.py !== undefined)
			return { ...value, px: number(value.px), py: number(value.py) };
		return value;
	}
	return {
		...gear,
		tweenDuration: Math.fround(gear.tweenDuration),
		tweenDelay: Math.fround(gear.tweenDelay),
		defaultValue: status(gear.defaultValue),
		states: gear.states.map(({ pageId, value }) => ({ pageId, value: status(value) })),
	};
}

function displayFacts({ locked, aspect, gears, ...node }: UamDisplayNode, expected: boolean) {
	if ('fileName' in node) delete node.fileName;
	if (expected && node.filter === 'color')
		node.filterData = node.filterData
			.split(',')
			.map((v) => Math.fround(Number(v)))
			.join(',');
	node.alpha = Math.fround(node.alpha);
	node.rotation = Math.fround(node.rotation);
	node.scale = point(node.scale);
	node.skew = point(node.skew);
	if (node.pivot) node.pivot = point(node.pivot);
	if ('color' in node) node.color = color(node.color);
	if ('fillAmount' in node) node.fillAmount = Math.fround(node.fillAmount);
	if ('soundVolumeScale' in node) node.soundVolumeScale = Math.fround(node.soundVolumeScale);
	if (node.kind === 'graph') {
		node.lineColor = color(node.lineColor);
		node.fillColor = color(node.fillColor);
		node.startAngle = Math.fround(node.startAngle);
		if (node.points) node.points = node.points.map(Math.fround);
		if (node.distances) node.distances = node.distances.map(Math.fround);
		if (node.cornerRadius) node.cornerRadius = node.cornerRadius.map(Math.fround) as typeof node.cornerRadius;
	}
	if ('autoClearText' in node) {
		if (expected && node.autoClearText) {
			node.text = '';
			node.autoClearText = false;
		}
		node.shadowOffset = point(node.shadowOffset);
		node.strokeSize = Math.fround(node.strokeSize);
		if (node.shadowColor) node.shadowColor = color(node.shadowColor);
		if (node.strokeColor) node.strokeColor = color(node.strokeColor);
		node.outlineSoftness = Math.fround(node.outlineSoftness);
		node.underlaySoftness = Math.fround(node.underlaySoftness);
		if ('faceDilate' in node) node.faceDilate = Math.fround(node.faceDilate);
	}
	if (expected && 'clearOnPublish' in node && node.clearOnPublish) {
		node.url = '';
		node.clearOnPublish = false;
	}
	if (expected && 'listItems' in node && node.autoClearItems) {
		node.listItems = [];
		node.autoClearItems = false;
	}
	if (node.kind === 'component' && node.instanceProperties) {
		const instance = { ...node.instanceProperties };
		if ('soundVolumeScale' in instance) instance.soundVolumeScale = Math.fround(instance.soundVolumeScale);
		if ('titleColor' in instance) instance.titleColor = color(instance.titleColor);
		if (expected && instance.extensionType === 'ComboBox' && instance.autoClearItems) {
			instance.items = [];
			instance.autoClearItems = false;
		}
		node.instanceProperties = instance;
	}
	return { ...node, gears: gears.map(gearFacts) };
}

export function componentFacts(component: UamComponentModel, expected = false) {
	const properties = { ...component.properties, pivot: point(component.properties.pivot) };
	if (properties.extensionType === 'Button') {
		properties.downEffectValue = Math.fround(properties.downEffectValue);
		properties.soundVolumeScale = Math.fround(properties.soundVolumeScale);
	}
	return {
		...component,
		properties,
		controllers: component.controllers.map(({ alias, exported, pages, actions, ...controller }) => ({
			...controller,
			pages: pages.map(({ id, name }) => ({ id, name })),
			actions: actions.map(({ name, delay, ...action }) => ({ ...action, delay: Math.fround(delay) })),
		})),
		displayList: component.displayList.map((node) => displayFacts(node, expected)),
		// BinaryReader synthesizes item names and expands float32 seconds at its own FPS.
		transitions: component.transitions.map(({ fps, items, autoPlayDelay, ...transition }) => ({
			...transition,
			autoPlayDelay: Math.fround(autoPlayDelay),
			items: items.map(({ name, time, duration, ...item }) => ({
				...item,
				time: Math.fround(time / fps),
				duration: Math.fround(duration / fps),
			})),
		})),
	};
}

// Apply only mappings implemented by the runtime lane. Named URLs, gear values,
// property overrides and transition references are not rewritten.
export function expectedComponent(
	component: UamComponentModel,
	owner: string,
	destinations: ReadonlyMap<string, string>,
) {
	const target = (packageId: string, id: string) => destinations.get(`${packageId}/${id}`) ?? id;
	const prefix = `ui://${owner}`;
	const url = (value: string) =>
		value.startsWith(prefix) && !value.startsWith(prefix + '/')
			? prefix + target(owner, value.slice(prefix.length))
			: value;
	const scroll = (
		value: Pick<UamComponentModel['properties'], 'vtScrollBarRes' | 'hzScrollBarRes' | 'headerRes' | 'footerRes'>,
	) => {
		for (const field of ['vtScrollBarRes', 'hzScrollBarRes', 'headerRes', 'footerRes'] as const)
			value[field] = url(value[field]);
	};
	const expected = structuredClone(component);
	// The editor selection is not encoded. Readback derives it from the specific home
	// page index or defaults to the first page; keep home type, ID and actions intact.
	for (const controller of expected.controllers) {
		controller.selectedIndex =
			controller.homePageType === 'specific'
				? controller.pages.findIndex((page) => page.id === controller.homePage)
				: 0;
	}
	const props = expected.properties;
	scroll(props);
	props.sound = url(props.sound);
	props.dropdown = url(props.dropdown);
	for (const node of expected.displayList) {
		if ('resource' in node) {
			const ref = node.resource;
			const pkg = ref.packageId || owner;
			if (pkg === owner || node.kind === 'image') ref.resourceId = target(pkg, ref.resourceId);
			if (pkg === owner) ref.packageId = '';
		}
		if ('src' in node && (!('packageId' in node) || !node.packageId || node.packageId === owner)) {
			node.src = target(owner, node.src);
			if ('packageId' in node) node.packageId = '';
		}
		if ('text' in node) node.text = node.text.replace(/ui:\/\/[0-9a-z]+/gi, url);
		if ('url' in node) node.url = url(node.url);
		if ('sound' in node) node.sound = url(node.sound);
		if ('icon' in node) node.icon = url(node.icon);
		if ('selectedIcon' in node) node.selectedIcon = url(node.selectedIcon);
		if (node.kind === 'comboBox') node.icons = node.icons.map(url);
		if ('listItems' in node) {
			scroll(node);
			node.defaultItem = url(node.defaultItem);
			for (const item of node.listItems)
				for (const field of ['url', 'icon', 'selectedIcon'] as const)
					if (item[field]) item[field] = url(item[field]);
		}
		if (node.kind === 'component' && node.instanceProperties) {
			const instance = node.instanceProperties;
			if ('sound' in instance) instance.sound = url(instance.sound);
			if ('icon' in instance) instance.icon = url(instance.icon);
			if ('selectedIcon' in instance) instance.selectedIcon = url(instance.selectedIcon);
			if (instance.extensionType === 'ComboBox')
				for (const item of instance.items) if (item.icon) item.icon = url(item.icon);
		}
	}
	return componentFacts(expected, true);
}
