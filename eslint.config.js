import js from "@eslint/js";
import ts from "typescript-eslint";

export default ts.config({ ignores: ["dist/", "node_modules/"] }, js.configs.recommended, {
  files: ["**/*.ts"],
  extends: [ts.configs.recommendedTypeChecked],
  languageOptions: {
    parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
  },
  rules: {
    // node:test returns promises from test()/describe() that the runner itself awaits.
    "@typescript-eslint/no-floating-promises": [
      "error",
      {
        allowForKnownSafeCalls: [
          { from: "package", name: ["test", "describe", "it"], package: "node:test" },
        ],
      },
    ],
  },
});
