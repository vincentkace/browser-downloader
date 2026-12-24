import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  define: {
    global: "globalThis"
  },
  optimizeDeps: {
    include: ["buffer", "isomorphic-git", "fflate", "@isomorphic-git/lightning-fs"]
  },
  build: {
    target: "es2022",
    sourcemap: false
  }
});
