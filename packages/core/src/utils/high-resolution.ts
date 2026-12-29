/** Native publish slots, in binary order. Variants cannot themselves own variants. */
export function highResolutionVariantNames(name: string, mask: number): Array<string | null> {
	if (mask <= 0 || /@(?:2|3|4)x(?:\.[^./\\]+)?$/iu.test(name)) return [];
	const dot = name.lastIndexOf('.');
	const stem = dot > 0 ? name.slice(0, dot) : name;
	const extension = dot > 0 ? name.slice(dot) : '';
	return [2, 3, 4].map((scale, slot) => (mask & (1 << slot) ? `${stem}@${scale}x${extension}` : null));
}
