import { createHash } from "node:crypto";
import ts from "typescript";
import type { VisualInput } from "../axi/engine.ts";
import { htmlText, nonDisplayTags, hidesText } from "../ui/htmlText.ts";
import { openUiText } from "../ui/openuiSpec.ts";

export interface RepeatQuestion {
  readonly cardId: string | null;
  readonly prUrl: string | null;
  readonly branch: string | null;
  readonly title: string;
  readonly summary: string;
  readonly cardApproval: boolean;
  readonly visualText: string;
  readonly visualTailHash: string | null;
}

const specificApproval = /\b(?:approve|reject|decline|sign[ -]off on)\s+(?:(?:this|the|proposed|current)\s+){0,2}(?:merge|plan|PR|pull request)\b(?!\s+(?:approval|workflow|process|policy|strategy|rules?|templates?)\b)|\bmerge\s+(?:this (?:PR|pull request|branch)|PR\s*#?\d+|pull request\s*#?\d+)\b|^\s*(?:approve|reject|sign[ -]off on)\s+[^?\n]+\b(?:PR|pull request)\s*#?\d+\b/imu;

export function isCardApproval(parts: readonly string[]): boolean {
  return parts.some((part) => specificApproval.test(part));
}

export function visualExcerpt(text: string) {
  const tail = text.slice(4000);
  return { visualText: text.slice(0, 4000), visualTailHash: tail ? createHash("sha256").update(tail).digest("hex") : null };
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

export function decisionVisualText(openui?: string, canvas?: VisualInput["canvas"]): string {
  return [openui ? openUiText(openui) : "",
    canvas ? (canvas.kind === "html" ? htmlText(canvas.source) : tsxText(canvas.source)) : ""].filter(Boolean).join("\n");
}
