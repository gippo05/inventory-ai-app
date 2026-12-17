[package]
name = "inventory_ai_app"
edition = "v0.13.3"
version = "0.1.0"

[dependencies]
ael = { path = ".gen/ael" }
packs = { path = ".gen/packs" }

[ael]
packs = ["security"]
ignore = [
  ".loki/**",
  ".pi/**",
  ".omp/**",
  "scripts/**",
  "stitch/**",
  "eslint.config.mjs",
  "next-env.d.ts",
  "next.config.ts",
  "playwright.config.ts",
  "vitest.config.ts",
  "vitest.integration.config.ts",
]
