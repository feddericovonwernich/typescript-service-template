// Prints, as JSON, what each given JavaScript or TypeScript file imports and which string, template and
// regular-expression literals it holds, read with the TypeScript parser installed in the service:
// node <this> <service root> <file>...  ->  {"<file>": {"imports": [...], "strings": [...]}}
// An import is {spec, names, line}: names lists the bindings used at runtime ("*" for a namespace,
// import(), require() or export *; "default"; or each named binding), and is empty for a side-effect
// import. Type-only imports and import types (type T = import("x").T) are left out. Strings skip the
// title (first argument) of test, it and describe calls, and module specifiers; a regular expression is
// listed as roughly the text it matches. A require, test, it or describe the file declares itself is not
// treated as the real one.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const [root, ...files] = process.argv.slice(2);
const ts = createRequire(join(root, "package.json"))("typescript");
const TITLED = new Set(["test", "it", "describe"]);
const KINDS = { ".ts": "TS", ".mts": "TS", ".cts": "TS", ".tsx": "TSX", ".jsx": "JSX" };

// Whether a binding name (an identifier or a destructuring pattern) binds name.
const binds = (node, name) =>
  ts.isIdentifier(node) ? node.text === name
    : (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) &&
      node.elements.some((element) => !ts.isOmittedExpression(element) && binds(element.name, name));

// require = createRequire(...) is the real require.
const createsRequire = (init) =>
  init !== undefined && ts.isCallExpression(init) &&
  ((ts.isIdentifier(init.expression) && init.expression.text === "createRequire") ||
   (ts.isPropertyAccessExpression(init.expression) && init.expression.name.text === "createRequire"));

// Whether name, used at node, refers to something the file declares in an enclosing scope (a variable,
// function, class or parameter) rather than the global or imported one.
function shadowed(node, name) {
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope) && scope.parameters.some((parameter) => binds(parameter.name, name))) return true;
    if (ts.isCatchClause(scope) && scope.variableDeclaration && binds(scope.variableDeclaration.name, name)) return true;
    if ((ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) && scope.initializer &&
        ts.isVariableDeclarationList(scope.initializer) && scope.initializer.declarations.some((d) => binds(d.name, name)))
      return true;
    const statements = ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope) ? scope.statements
      : ts.isCaseClause(scope) || ts.isDefaultClause(scope) ? scope.statements : undefined;
    for (const statement of statements ?? []) {
      if (ts.isVariableStatement(statement) &&
          statement.declarationList.declarations.some((d) => binds(d.name, name) && !(name === "require" && createsRequire(d.initializer))))
        return true;
      if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name?.text === name) return true;
    }
  }
  return false;
}

// A regular expression's body as the text it matches, roughly: anchors, groups, word boundaries and flags gone,
// whitespace classes as one space, escaped characters as themselves.
const regexText = (literal) =>
  literal
    .slice(1, literal.lastIndexOf("/"))
    .replace(/\\[sS]\s*[+*?]?|\\s/g, " ")
    .replace(/\\b|^\^|\$|\(\?[:=!]|[()]/g, "")
    .replace(/\\(.)/g, "$1");

function facts(file) {
  const text = readFileSync(file, "utf8");
  const extension = file.slice(file.lastIndexOf("."));
  const kind = ts.ScriptKind[KINDS[extension] ?? "JS"];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const imports = [];
  const strings = [];
  const skipped = new Set();
  const line = (node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const literal = (node) => ts.isStringLiteralLike(node) ? node.text : undefined;
  const add = (node, spec, names) => { if (spec !== undefined) imports.push({ spec, names, line: line(node) }); };
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      skipped.add(node.moduleSpecifier);
      const clause = node.importClause;
      if (!clause) add(node, literal(node.moduleSpecifier), []);
      else if (!clause.isTypeOnly) {
        const names = clause.name ? ["default"] : [];
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) names.push("*");
        else if (bindings) for (const element of bindings.elements)
          if (!element.isTypeOnly) names.push((element.propertyName ?? element.name).text);
        if (names.length) add(node, literal(node.moduleSpecifier), names);
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      skipped.add(node.moduleSpecifier);
      if (!node.isTypeOnly) {
        const clause = node.exportClause;
        const names = !clause || ts.isNamespaceExport(clause) ? ["*"]
          : clause.elements.filter((e) => !e.isTypeOnly).map((e) => (e.propertyName ?? e.name).text);
        if (names.length) add(node, literal(node.moduleSpecifier), names);
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      skipped.add(node.moduleReference.expression);
      if (!node.isTypeOnly) add(node, literal(node.moduleReference.expression), ["*"]);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const [first] = node.arguments;
      const dynamic = callee.kind === ts.SyntaxKind.ImportKeyword;
      const required = ts.isIdentifier(callee) && callee.text === "require" && !shadowed(node, "require");
      if ((dynamic || required) && first && literal(first) !== undefined) {
        skipped.add(first);
        add(node, literal(first), ["*"]);
      }
      // The root of test(...), test.each(...)(...), describe.skip(...) and the like.
      let root = callee;
      while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root)) root = root.expression;
      if (ts.isIdentifier(root) && TITLED.has(root.text) && !shadowed(node, root.text) && first) {
        if (ts.isStringLiteralLike(first)) skipped.add(first);
        else if (ts.isTemplateExpression(first)) {
          skipped.add(first.head);
          for (const span of first.templateSpans) skipped.add(span.literal);
        }
      }
    }
    if (!skipped.has(node)) {
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node))
        strings.push({ text: node.text, line: line(node) });
      else if (ts.isRegularExpressionLiteral(node))
        strings.push({ text: regexText(node.text), line: line(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { imports, strings };
}

process.stdout.write(JSON.stringify(Object.fromEntries(files.map((file) => [file, facts(file)]))));
