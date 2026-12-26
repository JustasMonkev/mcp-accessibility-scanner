import type { ESTree } from "@oxlint/plugins";

export type VisitorKeys = Readonly<Record<string, readonly string[]>>;

function isNode(value: unknown): value is ESTree.Node {
	return (
		typeof value === "object" &&
		value !== null &&
		"type" in value &&
		typeof value.type === "string"
	);
}

export function walkNodes(
	node: ESTree.Node,
	visitorKeys: VisitorKeys,
	visit: (node: ESTree.Node) => void,
): void {
	visit(node);
	// SAFETY: Oxlint's visitor keys identify only ESTree child-node properties.
	const fields = node as unknown as Readonly<Record<string, unknown>>;
	for (const key of visitorKeys[node.type] ?? []) {
		const value = fields[key];
		if (isNode(value)) {
			walkNodes(value, visitorKeys, visit);
		} else if (Array.isArray(value)) {
			for (const child of value) {
				if (isNode(child)) walkNodes(child, visitorKeys, visit);
			}
		}
	}
}
