// ESLint flat config (ESLint 9+/10). Formatting is owned by Prettier (`npm run format`),
// so only correctness / code-quality rules live here.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
    {
        ignores: ["dist/**", "node_modules/**", "landing/**", "logs/**"],
    },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    {
        files: ["src/**/*.ts"],
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: "module",
        },
        rules: {
            curly: ["error", "multi-line", "consistent"],
            "max-nested-callbacks": ["error", { max: 4 }],
            "no-console": "off",
            "no-empty-function": "off",
            "no-lonely-if": "error",
            "no-var": "error",
            "prefer-const": "error",
            yoda: "error",
            // Defensive initialisers (e.g. `let charged = false` before a try) are intentional here
            "no-useless-assignment": "off",
            "@typescript-eslint/no-explicit-any": "warn",
            "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
        },
    }
);
