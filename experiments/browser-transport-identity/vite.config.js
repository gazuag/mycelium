import { defineConfig } from "vite";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root,
  server: {
    fs: {
      // The browser page imports the adjacent isolated binding-contract module.
      allow: [root, resolve(root, "../transport-binding-contract")]
    }
  }
});
