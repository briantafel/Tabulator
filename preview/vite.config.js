import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

/* Standalone preview of the regional map: relative paths, so the built folder works from any directory or GitHub Pages path.
   npm run preview:regional  (needs the dataset in preview/public/data/, copied from the regional-maps branch app/ folder). */
const here = fileURLToPath(new URL(".", import.meta.url));
export default defineConfig({
  root: here,
  base: "./",
  plugins: [react()],
  publicDir: `${here}public`,
  build: { outDir: fileURLToPath(new URL("../preview-dist", import.meta.url)), emptyOutDir: true, assetsInlineLimit: 0 },
});
