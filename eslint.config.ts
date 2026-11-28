import js from "@eslint/js";
import {defineConfig} from "eslint/config";
import tseslint from "typescript-eslint";
import stylistic from "@stylistic/eslint-plugin";
import importPlugin from "eslint-plugin-import";
import personal, {mdParser} from "@rprtr258/eslint-rules";
import md from "@rprtr258/eslint-rules/markdown";

export default defineConfig([
  {
    files: ["**/*.{ts}"],
    plugins: {js},
    ...js.configs.recommended,
  },
  ...tseslint.configs.recommendedTypeChecked.map((config) => ({...config, files: ["**/*.ts", "*.ts"]})),
  {
    files: ["**/*.ts", "*.ts"],
    languageOptions: {
      parserOptions: {
        parser: tseslint.parser,
        project: ["./tsconfig.json", "./playground/tsconfig.json", "./docs/tsconfig.json", "./vscode/tsconfig.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ["**/*.ts", "*.ts"],
    plugins: {
      "@stylistic": stylistic,
      import: importPlugin,
      "@rprtr258": personal,
    },
    rules: {
      "@rprtr258/no-unused-class-members": "error",
      "@rprtr258/comment-hygiene": "error",
      "@rprtr258/no-boolean-literal-compare": "error",
      "@rprtr258/no-restating-comments": "error",
      "@rprtr258/no-import-cycles": "error",
      "no-duplicate-case": "error",
      "eqeqeq": ["error", "always"],
      "object-curly-spacing": ["error", "never"],
      "semi": ["error", "always"],
      "comma-dangle": ["error", "always-multiline"],
      "quotes": ["error", "double", {
        allowTemplateLiterals: true,
        avoidEscape: false,
      }],
      "no-restricted-syntax": ["error", {
        selector: "CallExpression[callee.property.name='forEach']",
        message: "forEach is prohibited. Use for..of or functional methods with value return.",
      }, {
        selector: "TSInterfaceDeclaration",
        message: "interface is prohibited; use a type alias.",
      }],
      "no-restricted-properties": ["error", {
        object: "Bun",
        property: "write",
        message: "Bun.write is prohibited; use writeFileSync from node:fs.",
      }, {
        object: "Bun",
        property: "file",
        message: "Bun.file is prohibited; use readFile/readFileSync from node:fs.",
      }],
      "@stylistic/semi": ["error", "always"],
      "@stylistic/member-delimiter-style": ["error", {
        "multiline": {delimiter: "comma", requireLast: true},
        "singleline": {delimiter: "comma", requireLast: false},
      }],
      "import/extensions": ["error", "ignorePackages"],
      "@typescript-eslint/no-floating-promises": ["off"],
      "@typescript-eslint/no-misused-promises": ["off"],
      "@typescript-eslint/no-unused-vars": ["off"/*"error", {argsIgnorePattern: "^_"}*/], // TODO: get back
      "@typescript-eslint/strict-boolean-expressions": ["error", {
        allowNumber: false,
        allowString: false,
        allowAny: false,
        allowNullableBoolean: false,
        allowNullableEnum: false,
        allowNullableNumber: false,
        allowNullableObject: false,
        allowNullableString: false,
      }],
      "@typescript-eslint/no-unnecessary-condition": ["error", {"allowConstantLoopConditions": true}],
      // "@typescript-eslint/no-non-null-assertion": "error", // TODO: get back maybe
      "@typescript-eslint/restrict-plus-operands": ["error", {
        allowAny: false,
        allowBoolean: false,
        allowNullish: false,
        allowNumberAndString: false,
        allowRegExp: false,
        skipCompoundAssignments: false,
      }],
      "@typescript-eslint/require-await": "off",
    },
  },
  {
    files: ["**/*.md"],
    plugins: {"@rprtr258": personal},
    languageOptions: {parser: mdParser},
    rules: {"@rprtr258/comment-hygiene": ["error", {prose: true}]},
  },
  // Ready-made config from the package README: parser + all md/* rules.
  ...md,
]);
