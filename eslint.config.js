import babelParser from "@babel/eslint-parser";
import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";

function typescript({ isTSX }) {
  return {
    files: [isTSX ? "**/*.tsx" : "**/*.ts"],
    languageOptions: {
      parser: babelParser,
      parserOptions: {
        requireConfigFile: false,
        babelOptions: {
          plugins: [
            "@babel/plugin-syntax-typescript",
            ...(isTSX ? ["@babel/plugin-syntax-jsx"] : []),
          ],
        },
      },
    },
    rules: { "no-undef": "off", "no-redeclare": "off", "no-unused-vars": "off" },
  };
}

export default [
  {
    ignores: ["dist/**", "node_modules/**", "src-tauri/**", "artifacts/**", "docs/**"],
  },
  js.configs.recommended,
  typescript({ isTSX: false }),
  typescript({ isTSX: true }),
  {
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "off",
    },
  },
  // Size ceilings. A module that hits one splits work out instead of raising it.
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/**/*.test.{ts,tsx}", "src/i18n/**"],
    rules: { "max-lines": ["error", { max: 1200 }] },
  },
  // useChat is still over the general ceiling. This one only goes down.
  {
    files: ["src/ui/useChat.ts"],
    rules: { "max-lines": ["error", { max: 1900 }] },
  },
  {
    files: ["mock/**", "scripts/**"],
    languageOptions: { globals: globals.node },
    rules: { "no-unused-vars": "off" },
  },
];
