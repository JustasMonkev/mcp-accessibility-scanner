import type { ESTree } from "@oxlint/plugins";

import { walkNodes, type VisitorKeys } from "./walk-nodes.ts";

/** Collect type binders that are in scope at a node and can shadow module aliases. */
export function lexicalTypeParameterNames(
	node: ESTree.Node,
	visitorKeys: VisitorKeys,
): ReadonlySet<string> {
	const names = new Set<string>();
	let descendant: ESTree.Node = node;
	let current: ESTree.Node | null = node;
	while (current !== null && current.type !== "Program") {
		if ("typeParameters" in current) {
			for (const parameter of current.typeParameters?.params ?? []) {
				names.add(parameter.name.name);
			}
		}
		if (
			current.type === "TSMappedType" &&
			(descendant === current.nameType || descendant === current.typeAnnotation)
		) {
			names.add(current.key.name);
		}
		if (current.type === "TSConditionalType" && descendant === current.trueType) {
			walkNodes(current.extendsType, visitorKeys, (child) => {
				if (child.type === "TSInferType") names.add(child.typeParameter.name.name);
			});
		}
		descendant = current;
		current = current.parent;
	}
	return names;
}
