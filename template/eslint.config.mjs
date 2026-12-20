import comments from "@eslint-community/eslint-plugin-eslint-comments/configs";
import js from "@eslint/js";
import vitest from "@vitest/eslint-plugin";
import tseslint from "typescript-eslint";

// Rules on top of the presets, for the service code and the tests alike. Each
// catches a mistake the presets let through. A lint error is fixed in the
// code, not with an eslint-disable comment or a looser rule here.
const sharedRules = {
  // A new case of a union or enum that a switch silently does not handle. A
  // `default` does not count as handling it (a new event type would fall into
  // it unnoticed); a switch over a plain string or number needs a `default`.
  "@typescript-eslint/switch-exhaustiveness-check": [
    "error",
    {
      considerDefaultExhaustiveForUnions: false,
      requireDefaultForNonUnion: true,
    },
  ],
  // Imports used only as types are written `import type`, so they are
  // erased and never load a module at runtime.
  "@typescript-eslint/consistent-type-imports": "error",
  "@typescript-eslint/no-import-type-side-effects": "error",
  // `{ ... } as Order` and `[{ ... }] as Order[]` compile even when fields
  // are missing. (`as unknown as` is not refused here; tests use it only for
  // partial library fakes, ADR-014.)
  "@typescript-eslint/consistent-type-assertions": [
    "error",
    {
      assertionStyle: "as",
      objectLiteralTypeAssertions: "never",
      arrayLiteralTypeAssertions: "never",
    },
  ],
  // An inner name hiding an outer one, so code reads the wrong variable.
  "@typescript-eslint/no-shadow": "error",
  // A default before a required parameter is used only if callers pass an
  // explicit `undefined` in its place.
  "@typescript-eslint/default-param-last": "error",
  // Rebinding a parameter hides the value the caller passed. (Changing its
  // properties is not caught here.)
  "no-param-reassign": "error",
  // A private member never reassigned is marked `readonly`.
  "@typescript-eslint/prefer-readonly": "error",
  // `==` converts types before comparing.
  eqeqeq: ["error", "always"],
  // `m(x: T): R` in a type checks its parameters loosely (bivariantly);
  // `m: (x: T) => R` checks them strictly.
  "@typescript-eslint/method-signature-style": ["error", "property"],
  // Truthiness checks on strings and numbers, where "" or 0 silently count as
  // false. Nullable objects may still be checked with `if (value)`.
  "@typescript-eslint/strict-boolean-expressions": [
    "error",
    {
      allowString: false,
      allowNumber: false,
      allowNullableObject: true,
      allowNullableBoolean: false,
      allowNullableString: false,
      allowNullableNumber: false,
      allowNullableEnum: false,
      allowAny: false,
    },
  ],
  // Array.prototype.sort without a comparator sorts numbers as strings.
  "@typescript-eslint/require-array-sort-compare": "error",
};

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", "src/contracts/generated/**"] },
  {
    // An eslint-disable comment that suppresses nothing is an error, and every
    // one must say why after `--`. Each also names the rules it disables and
    // is closed again (eslint-comments recommended). Rules are configured only
    // here, never in a comment (no-use), where the
    // toolchain-config-not-loosened guard compares them with the base.
    linterOptions: {
      reportUnusedDisableDirectives: "error",
      reportUnusedInlineConfigs: "error",
    },
  },
  comments.recommended,
  {
    rules: {
      "@eslint-community/eslint-comments/require-description": "error",
      "@eslint-community/eslint-comments/no-use": [
        "error",
        {
          allow: [
            "eslint-disable",
            "eslint-disable-line",
            "eslint-disable-next-line",
            "eslint-enable",
          ],
        },
      ],
    },
  },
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
    rules: {
      ...sharedRules,
      // Exported functions declare what they return, so a layer's boundary
      // changes only on purpose. (Not for tests: their helpers and contracts
      // are not layer boundaries.)
      "@typescript-eslint/explicit-module-boundary-types": "error",
    },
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
      // Fakes implement async interfaces without awaiting anything.
      "@typescript-eslint/require-await": "off",
      "vitest/no-focused-tests": "error",
      "vitest/no-disabled-tests": "error",
      "vitest/expect-expect": "error",
      "vitest/valid-expect": ["error", { alwaysAwait: true }],
    },
  },
);
