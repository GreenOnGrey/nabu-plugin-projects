import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { federation } from "@module-federation/vite";

export default defineConfig({
  base: "/plugins/projects/ui/",
  plugins: [
    react(),
    federation({
      name: "nabu_plugin_projects",
      filename: "remoteEntry.js",
      exposes: {
        "./routes": "./src/routes.tsx",
        "./chat-nav": "./src/chat-nav.tsx",
        "./chat-context": "./src/chat-context.tsx",
      },
      shared: {
        react: { singleton: true, strictVersion: false },
        "react-dom": { singleton: true, strictVersion: false },
        "react/jsx-runtime": { singleton: true, strictVersion: false },
        i18next: { singleton: true, strictVersion: false },
        "react-i18next": { singleton: true, strictVersion: false },
        "@green-on-grey/ui-kit": { singleton: true, requiredVersion: "^1.46.0" },
      },
      manifest: false,
      dts: false,
    }),
  ],
  build: { outDir: "dist" },
});
