import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

const playwrightPackages = new Set(["playwright", "playwright-core"]);

function leftmostIdentifier(node: ESTree.TSQualifiedName): ESTree.IdentifierReference | null {
	let current: ESTree.TSTypeName = node.left;
	while (current.type === "TSQualifiedName") {
		current = current.left;
	}
	return current.type === "Identifier" ? current : null;
}

function qualifiedName(node: ESTree.TSImportTypeQualifier): string {
	if (node.type === "Identifier") return node.name;
	return `${qualifiedName(node.left)}.${node.right.name}`;
}

function qualifiedTail(node: ESTree.TSQualifiedName): string {
	const parts: string[] = [node.right.name];
	let current: ESTree.TSTypeName = node.left;
	while (current.type === "TSQualifiedName") {
		parts.push(current.right.name);
		current = current.left;
	}
	return parts.reverse().join(".");
}

function isInsideTypeQuery(node: ESTree.Node): boolean {
	let current: ESTree.Node | null | undefined = node.parent;
	while (current) {
		if (current.type === "TSTypeQuery") return true;
		if (current.type !== "TSQualifiedName") return false;
		current = current.parent;
	}
	return false;
}

/** Ban namespace-qualified Playwright types (e.g. `playwright.Page`) in favor of named type imports. */
export const noPlaywrightNamespaceTypesRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow namespace-qualified Playwright types (such as `playwright.Page`) and namespace type imports from `playwright` / `playwright-core`; use named type imports instead.",
		},
		messages: {
			namespaceTypeImport:
				"Use named type imports from '{{source}}' (e.g. `import type { Page } from '{{source}}'`) instead of a namespace type import.",
			namespaceTypeRef:
				"Use a named type import from '{{source}}' and refer to `{{typeName}}` directly instead of `{{namespace}}.{{typeName}}`.",
			inlineImportType:
				"Use a named type import from '{{source}}' and refer to `{{typeName}}` directly instead of `import('{{source}}').{{typeName}}`.",
		},
	},
	createOnce(context) {
		const playwrightNamespaces = new Map<string, string>();

		return {
			Program() {
				playwrightNamespaces.clear();
			},
			ImportDeclaration(node) {
				const source = node.source.value;
				if (typeof source !== "string" || !playwrightPackages.has(source)) return;
				for (const specifier of node.specifiers) {
					if (specifier.type !== "ImportNamespaceSpecifier") continue;
					playwrightNamespaces.set(specifier.local.name, source);
					if (node.importKind === "type") {
						context.report({
							node,
							messageId: "namespaceTypeImport",
							data: { source },
						});
					}
				}
			},
			TSQualifiedName(node) {
				if (node.parent?.type === "TSQualifiedName") return;
				if (isInsideTypeQuery(node)) return;
				const root = leftmostIdentifier(node);
				if (root === null) return;
				const source = playwrightNamespaces.get(root.name);
				if (source === undefined) return;
				context.report({
					node,
					messageId: "namespaceTypeRef",
					data: {
						source,
						namespace: root.name,
						typeName: qualifiedTail(node),
					},
				});
			},
			TSImportType(node) {
				if (!node.qualifier) return;
				const source = node.source.value;
				if (!playwrightPackages.has(source)) return;
				context.report({
					node,
					messageId: "inlineImportType",
					data: { source, typeName: qualifiedName(node.qualifier) },
				});
			},
		};
	},
});
