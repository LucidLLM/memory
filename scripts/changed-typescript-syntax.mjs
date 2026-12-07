import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const shortCircuit = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

function isDecision(node) {
  return ts.isIfStatement(node) || ts.isConditionalExpression(node) ||
    ts.isIterationStatement(node, false) || ts.isSwitchStatement(node) ||
    ts.isTryStatement(node) || ts.isCatchClause(node) ||
    (ts.isBinaryExpression(node) && shortCircuit.has(node.operatorToken.kind)) ||
    ts.isOptionalChain(node) ||
    (ts.isShorthandPropertyAssignment(node) && Boolean(node.objectAssignmentInitializer)) ||
    (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      (ts.isArrayLiteralExpression(node.parent) || ts.isPropertyAssignment(node.parent))) ||
    ((ts.isParameter(node) || ts.isBindingElement(node)) && Boolean(node.initializer));
}

function isErased(node) {
  return (ts.isTypeNode(node) && ts.isPartOfTypeNode(node)) || ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) || ts.isTypeParameterDeclaration(node) ||
    (ts.isFunctionDeclaration(node) && node.body === undefined) ||
    ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      (node.isTypeOnly || node.importClause?.isTypeOnly)) ||
    node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword);
}

export function changedTypeScriptSyntax(name, source, changed) {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const coordinate = (offset) => file.getLineAndCharacterOfPosition(offset).line + 1;
  const lines = new Set();
  const structural = new Set();
  const decisions = [];

  function visit(node) {
    if (isErased(node)) return;
    const start = coordinate(node.getStart(file));
    const end = coordinate(Math.max(node.getStart(file), node.end - 1));
    if (isDecision(node)) decisions.push([start, end]);
    const children = node.getChildren(file);
    if (children.length) {
      for (const child of children) visit(child);
    } else {
      const token = node.getText(file);
      if (token === "{" || token === "}") {
        if (changed.includes(start)) structural.add(start);
      } else if (!/^[\s()[\],;]*$/.test(token)) {
        for (const line of changed) {
          if (line >= start && line <= end) lines.add(line);
        }
      }
    }
  }

  visit(file);
  const ownerSpans = {};
  const relevant = [...lines, ...structural];
  for (const [start, end] of decisions) {
    if (relevant.some((line) => line >= start && line <= end)) {
      ownerSpans[start] = Math.max(ownerSpans[start] ?? start, end);
    }
  }
  return {
    lines: [...lines].sort((a, b) => a - b),
    owners: Object.keys(ownerSpans).map(Number).sort((a, b) => a - b), ownerSpans,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , manifestPath, outputPath] = process.argv;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const result = Object.fromEntries(Object.entries(manifest.typescript).map(([name, record]) => [
    name, changedTypeScriptSyntax(name, readFileSync(name, "utf8"), record.lines),
  ]));
  writeFileSync(outputPath, JSON.stringify(result));
}
