import js from "@eslint/js";
import vitest from "@vitest/eslint-plugin";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", "src/contracts/generated/**"] },
  {
    files: ["src/**/*.ts"],
    extends: [js.configs.recommended, ...tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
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
      vitest.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.test.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Fakes implement async interfaces without awaiting anything.
      "@typescript-eslint/require-await": "off",
      "vitest/no-focused-tests": "error",
      "vitest/no-disabled-tests": "error",
      "vitest/expect-expect": "error",
      "vitest/valid-expect": ["error", { alwaysAwait: true }],
    },
  },
);
