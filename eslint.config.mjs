import nextConfig from "eslint-config-next/core-web-vitals";

const config = [
  ...nextConfig,
  {
    ignores: [
      "supabase/functions/**/*.ts",
      ".next-e2e/**",
      "coverage/**",
      "playwright-report/**",
      "test-results/**",
    ],
  },
  {
    rules: {
      // These React Hooks 7 rules are new lint policy, not Next 16
      // compatibility requirements. Preserve the accepted Sprint 1 behavior.
      "react-hooks/error-boundaries": "off",
      "react-hooks/set-state-in-effect": "off",
    },
  },
];

export default config;
