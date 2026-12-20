import js from "@eslint/js";
import vitest from "@vitest/eslint-plugin";
import tseslint from "typescript-eslint";

// Rules on top of the presets, for the service code and the tests alike. Each
// catches a mistake the presets let through. A lint error is fixed in the
// code, not with an eslint-disable comment or a looser rule here.
const sharedRules = {
  // A new case of a union or enum that a switch silently does not handle.
  "@typescript-eslint/switch-exhaustiveness-check": [
    "error",
    { considerDefaultExhaustiveForUnions: true },
  ],
  // Imports used only as types are written `import type`, so they are
  // erased and never load a module at runtime.
  "@typescript-eslint/consistent-type-imports": "error",
  "@typescript-eslint/no-import-type-side-effects": "error",
  // `{ ... } as Order` compiles even when fields are missing.
  "@typescript-eslint/consistent-type-assertions": [
    "error",
    { assertionStyle: "as", objectLiteralTypeAssertions: "never" },
  ],
  "@typescript-eslint/no-shadow": "error",
  "@typescript-eslint/default-param-last": "error",
  "no-param-reassign": "error",
  "@typescript-eslint/prefer-readonly": "error",
  // Array.prototype.sort without a comparator sorts numbers as strings.
  "@typescript-eslint/require-array-sort-compare": "error",
};

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", "src/contracts/generated/**"] },
  {
    files: ["src/**/*.ts"],
    extends: [
      js.configs.recommended,
      ...tseslint.configs.strictTypeChecked,
      ...tseslint.configs.stylisticTypeChecked,
    ],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: sharedRules,
  },
  {
    // The tests get the same type-aware rules as the service code, read
    // through tsconfig.test.json (tsconfig.json builds only src/), and
    // Vitest's own rules: no focused or skipped tests left in, and every test
    // asserts something.
    files: ["test/**/*.ts", "vitest.config.ts"],
    extends: [
      js.configs.recommended,
      ...tseslint.configs.strictTypeChecked,
      ...tseslint.configs.stylisticTypeChecked,
      vitest.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.test.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      ...sharedRules,
      // Fakes implement async interfaces without awaiting anything, and
      // no-op callbacks (`() => {}`) stand in for ones a test ignores.
      "@typescript-eslint/require-await": "off",
      "@typescript-eslint/no-empty-function": "off",
      "vitest/no-focused-tests": "error",
      "vitest/no-disabled-tests": "error",
      "vitest/expect-expect": "error",
      "vitest/valid-expect": ["error", { alwaysAwait: true }],
    },
  },
);
