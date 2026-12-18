// Repository layouts used by lib/tsconfig.test.mjs. Each is a map of path -> file text.

const json = (value) => JSON.stringify(value, null, 2);

// A Turborepo-style monorepo: shared configs live in a workspace package and are extended by
// package name, one of them with ${configDir}, and two apps use the same alias for different folders.
export const MONOREPO = {
  "package.json": json({ name: "acme", private: true, workspaces: ["apps/*", "packages/*"] }),
  "packages/typescript-config/package.json": json({ name: "@repo/typescript-config", version: "0.0.0" }),
  "packages/typescript-config/base.json": `{
    // shared by every package
    "compilerOptions": { "strict": true, "module": "esnext", "moduleResolution": "bundler", "skipLibCheck": true },
  }`,
  "packages/typescript-config/nextjs.json": json({
    extends: "./base.json",
    compilerOptions: { jsx: "preserve", allowJs: true, paths: { "@/*": ["${configDir}/src/*"] } },
    include: ["${configDir}/src"],
  }),
  "packages/ui/package.json": json({ name: "@repo/ui", version: "0.0.0" }),
  "packages/ui/tsconfig.json": json({
    extends: "@repo/typescript-config/base.json",
    compilerOptions: { jsx: "react-jsx", baseUrl: ".", paths: { "@ui/*": ["src/*"] } },
    include: ["src"],
  }),
  "packages/ui/src/button.tsx": 'import { cn } from "@ui/lib/cn";\nexport const Button = cn;',
  "packages/ui/src/lib/cn.ts": "export const cn = 1;",
  "apps/web/package.json": json({ name: "web", version: "0.0.0" }),
  "apps/web/tsconfig.json": json({ extends: "@repo/typescript-config/nextjs.json" }),
  "apps/web/src/app/page.tsx": 'import { Hero } from "@/components/hero";\nimport { env } from "@/env";\nimport { Button } from "@ui/button";',
  "apps/web/src/components/hero.tsx": "export const Hero = 1;",
  "apps/web/src/env.js": "export const env = {};",
  "apps/docs/package.json": json({ name: "docs", version: "0.0.0" }),
  "apps/docs/tsconfig.json": json({
    extends: "@repo/typescript-config/nextjs.json",
    compilerOptions: { paths: { "@/*": ["./content/*"] } },
    include: ["content", "src"],
  }),
  "apps/docs/src/page.tsx": 'import { intro } from "@/intro";',
  "apps/docs/content/intro.ts": "export const intro = 1;",
  "apps/docs/src/intro.ts": "export const intro = 2;",
};

// The layout `npm create vite` generates today: a solution tsconfig.json with no files of its
// own that references one config for the app and one for vite.config.ts.
export const VITE = {
  "tsconfig.json": json({ files: [], references: [{ path: "./tsconfig.app.json" }, { path: "./tsconfig.node.json" }] }),
  "tsconfig.app.json": json({
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "bundler",
      jsx: "react-jsx",
      noEmit: true,
      paths: { "@components/*": ["./src/components/*"], "@lib": ["./src/lib/index.ts"] },
    },
    include: ["src"],
  }),
  "tsconfig.node.json": json({
    compilerOptions: { target: "ES2023", module: "ESNext", moduleResolution: "bundler", noEmit: true },
    include: ["vite.config.ts"],
  }),
  "src/main.tsx": 'import { App } from "@components/App";\nimport { api } from "@lib";',
  "src/components/App.tsx": "export const App = 1;",
  "src/lib/index.ts": "export const api = 1;",
  "vite.config.ts": 'import { defineConfig } from "vite";\nexport default defineConfig;',
};

// A chain of relative extends: baseUrl set two levels up, an extension-less extends, an
// extends array where the later entry wins, and a child whose paths replace the inherited ones.
export const EXTENDS_CHAIN = {
  "tsconfig.base.json": json({ compilerOptions: { module: "esnext", moduleResolution: "bundler", baseUrl: ".", paths: { "@shared/*": ["shared/*"] } } }),
  "config/tsconfig.lib.json": json({ extends: "../tsconfig.base.json", compilerOptions: { strict: true } }),
  "config/tsconfig.vendor-paths.json": json({ compilerOptions: { paths: { "@shared/*": ["vendor/shared/*"] } } }),
  "shared/log.ts": "export const log = 1;",
  "vendor/shared/log.ts": "export const log = 2;",
  "packages/api/tsconfig.json": json({ extends: "../../config/tsconfig.lib", include: ["src"] }),
  "packages/api/src/index.ts": 'import { log } from "@shared/log";',
  "packages/worker/tsconfig.json": json({ extends: ["../../config/tsconfig.lib.json", "../../config/tsconfig.vendor-paths.json"] }),
  "packages/worker/main.ts": 'import { log } from "@shared/log";',
  "packages/web/tsconfig.json": json({ extends: "../../config/tsconfig.lib.json", compilerOptions: { paths: { "@web/*": ["packages/web/src/*"] } } }),
  "packages/web/src/app.ts": 'import { log } from "@shared/log";\nimport { page } from "@web/page";',
  "packages/web/src/page.ts": "export const page = 1;",
};

// Since TypeScript 5.6 a file that its nearest config does not include belongs to the next
// config further up; include/exclude decide ownership, and .js files need allowJs.
export const OWNERSHIP = {
  "tsconfig.json": json({ compilerOptions: { module: "esnext", moduleResolution: "bundler", paths: { "#root/*": ["./lib/*"] } } }),
  "lib/util.ts": "export const util = 1;",
  "app/tsconfig.json": json({
    compilerOptions: { module: "esnext", moduleResolution: "bundler", paths: { "#root/*": ["./src/*"] } },
    include: ["src"],
    exclude: ["src/**/*.spec.ts"],
  }),
  "app/src/util.ts": "export const util = 2;",
  "app/src/main.ts": 'import { util } from "#root/util";',
  "app/src/main.spec.ts": 'import { util } from "#root/util";',
  "app/scripts/seed.ts": 'import { util } from "#root/util";',
  "app/src/legacy.js": 'import { util } from "#root/util";',
};
