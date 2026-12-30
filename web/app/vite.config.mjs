// Bundles the page TypeScript has already compiled. Only the test-identity mode can reach the
// development identity code. The entry is a script, not index.html: Bazel links inputs into its
// sandbox, and the bundler's HTML step cannot name files reached through those links.
import process from "node:process";

export default ({ mode }) => ({
  build: {
    emptyOutDir: true,
    outDir: mode === "test-identity" ? "dist_dev" : "dist",
    rollupOptions: {
      input: process.env.BFF_WEB_ENTRY,
      output: { entryFileNames: "main.js" },
    },
  },
  logLevel: "warn",
});
