import { createHash } from "node:crypto";
import ts from "typescript";
import type { VisualInput } from "../axi/engine.ts";
import type { CardAction, CardTodo } from "../board/types.ts";
import { htmlText, nonDisplayTags, hidesText } from "../ui/htmlText.ts";
import { openUiText } from "../ui/openuiSpec.ts";

export type RepeatTarget = {
  readonly cardId: string;
  readonly prUrl: string | null;
  readonly branch: string | null;
};

export interface RepeatQuestion extends RepeatTarget {
  readonly blockedTargets?: readonly RepeatTarget[];
  readonly title: string;
  readonly summary: string;
  readonly details?: {
    readonly recommendation: string | null;
    readonly consequences: string | null;
    readonly actions: readonly CardAction[];
    readonly todo?: CardTodo | null;
  };
  readonly visualText: string;
  readonly visualHash: string | null;
  readonly uiStateEmpty?: boolean;
}

function tsxText(source: string): string {
  const file = ts.createSourceFile("canvas.tsx", source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const parts: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node)) {
      const { tagName, attributes } = node.openingElement;
      if (nonDisplayTags.includes(tagName.getText(file)) || attributes.properties.some((attribute) => {
        if (!ts.isJsxAttribute(attribute)) return false;
        const name = attribute.name.getText(file), init = attribute.initializer;
        return (name === "hidden" && (!init || ts.isStringLiteral(init) || (ts.isJsxExpression(init) && init.expression?.kind === ts.SyntaxKind.TrueKeyword)))
          || (name === "style" && init && ts.isJsxExpression(init) && init.expression && ts.isObjectLiteralExpression(init.expression)
            && init.expression.properties.some((prop) => ts.isPropertyAssignment(prop) && hidesText(`${prop.name.getText(file)}:${prop.initializer.getText(file).replace(/['"]/gu, "")}`)));
      })) return;
      node.children.forEach(visit);
    } else if (ts.isJsxText(node)) parts.push(node.text);
    else if (ts.isJsxExpression(node) && node.expression && (ts.isStringLiteralLike(node.expression) || ts.isNumericLiteral(node.expression))) parts.push(node.expression.text);
    else if (!ts.isJsxSelfClosingElement(node)) ts.forEachChild(node, visit);
  };
  visit(file);
  return parts.map((text) => text.replace(/\s+/gu, " ").trim()).filter(Boolean).join("\n");
}

export const repeatFingerprint = (text: string) => createHash("sha256").update(text).digest("hex");

export function decisionVisual({ openui, canvas }: VisualInput) {
  return {
    visualText: [openui ? openUiText(openui) : "",
      canvas ? (canvas.kind === "html" ? htmlText(canvas.source) : tsxText(canvas.source)) : ""].filter(Boolean).join("\n"),
    visualHash: openui === undefined && !canvas ? null : repeatFingerprint(JSON.stringify([openui, canvas?.kind, canvas?.source])),
  };
}
