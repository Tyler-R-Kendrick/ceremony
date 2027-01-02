/**
 * What `toTla` gives, as far as it can be seen without TLC. Whether TLC finds
 * in the module what `check` finds in the ceremony is compared by
 * verification/kernel/check.sh.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { toTla, type Ceremony } from "../../src/kernel/index.js";
import * as flows from "../../src/kernel/flows/index.js";

const ceremonies = Object.entries(flows).filter(
  ([, value]) => "compiled" in value && "goal" in value,
) as unknown as [string, Ceremony][];

const PROPERTIES = [
  "belief-sound",
  "no-duplicate-effect",
  "precondition",
  "recoverable",
  "residue-accounted",
  "success-sound",
  "terminates",
];

/** The module without its comments, which may say anything. */
const code = (text: string): string =>
  text.replace(/\(\*[\s\S]*?\*\)/g, "").replace(/\\\*.*$/gm, "");

test("the second checker shares nothing with the first but the compiled declaration", () => {
  const url = new URL("../../src/kernel/tla.ts", import.meta.url);
  const source = ts.createSourceFile(
    "tla.ts",
    readFileSync(url, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const taken: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const from = (node.moduleSpecifier as ts.StringLiteral).text;
      const { importClause } = node;
      const named = importClause?.namedBindings;
      const typesOnly =
        importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword ||
        (importClause !== undefined &&
          importClause.name === undefined &&
          named !== undefined &&
          ts.isNamedImports(named) &&
          named.elements.length > 0 &&
          named.elements.every((element) => element.isTypeOnly));
      if (!typesOnly) taken.push(from);
    }
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      !node.isTypeOnly
    ) {
      taken.push((node.moduleSpecifier as ts.StringLiteral).text);
    }
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        node.expression.getText(source) === "require")
    ) {
      taken.push(node.getText(source));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.deepEqual(
    taken.filter((from) => from !== "./ceremony.js"),
    [],
  );
});

for (const [name, ceremony] of ceremonies) {
  test(`${name}: the module states the declaration and every property`, () => {
    const module = toTla(ceremony);
    assert.match(module.name, /^[A-Za-z][A-Za-z0-9_]*$/);
    assert.match(
      module.text,
      new RegExp(`^-{4,} MODULE ${module.name} -{4,}$`, "m"),
    );
    assert.match(module.text, /^={4,}$/m);
    const text = code(module.text);
    for (const said of [
      ...ceremony.compiled.factNames,
      ...ceremony.compiled.operators.map((op) => op.id),
      ...ceremony.compiled.operators.flatMap((op) =>
        op.outcomes.map((outcome) => outcome.tag),
      ),
    ]) {
      assert.ok(
        new RegExp(`\\b${said}\\b`).test(text),
        `the module does not name ${said}`,
      );
    }
    for (const operator of ["Init", "Next"]) {
      assert.match(text, new RegExp(`^${operator} ==`, "m"));
    }
    assert.deepEqual(Object.keys(module.properties).sort(), PROPERTIES);
    const stated = Object.values(module.properties).map(({ name }) => name);
    assert.equal(new Set(stated).size, stated.length, "two properties are one");
    for (const property of stated) {
      assert.match(text, new RegExp(`^${property} ==`, "m"));
    }
  });
}

test("the same ceremony under the same bounds gives the same module", () => {
  const ceremony = flows.githubAppAccess as unknown as Ceremony;
  const options = { invalidations: 2, faults: 2, attempts: 3, faultDepth: 2 };
  assert.deepEqual(toTla(ceremony, options), toTla(ceremony, options));
});

test("every bound and every mistake changes the module", () => {
  const ceremony = flows.githubAppAccess as unknown as Ceremony;
  const texts = [
    {},
    { invalidations: 2 },
    { faults: 2 },
    { attempts: 3 },
    { faultDepth: 2 },
    { worlds: [[]] },
    { mistake: "keeps-what-is-lost" as const },
    { mistake: "spends-nothing" as const },
    { mistake: "succeeds-early" as const },
    { mistake: "skips-requirements" as const },
    { mistake: "hides-residue" as const },
    { mistake: "blames-the-reporter" as const },
    { mistake: "lost-is-absent" as const },
  ].map((options) => toTla(ceremony, options).text);
  assert.equal(new Set(texts).size, texts.length);
});

test("the defaults are those of check", () => {
  const ceremony = flows.githubAppAccess as unknown as Ceremony;
  assert.equal(
    toTla(ceremony, { invalidations: 1, faults: 1, attempts: 2 }).text,
    toTla(ceremony).text,
  );
});

test("a starting world that names no fact is refused", () => {
  const ceremony = flows.githubAppAccess as unknown as Ceremony;
  assert.throws(
    () => toTla(ceremony, { worlds: [["nothing-of-the-kind"]] }),
    /unknown fact "nothing-of-the-kind"/,
  );
});
