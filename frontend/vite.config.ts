import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// When serving the dev server through a public HTTPS tunnel (e.g. Cloudflare),
// set TUNNEL_HOST=dashboard.annualreachoutly.com so the HMR websocket connects
// over wss://<host>:443 instead of the default ws://<host>:5173 (which Cloudflare
// cannot route). Left unset for plain http://localhost:5173 development.
const tunnelHost = process.env.TUNNEL_HOST;

export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    port: 5173,
    // Vite 6 blocks requests whose Host header is unknown ("Blocked request").
    // Allow the public tunnel host plus local development.
    allowedHosts: [
      "dashboard.testdeliverly.xyz",
      "dashboard.annualreachoutly.com",
      "localhost",
      "127.0.0.1",
    ],
    ...(tunnelHost
      ? { hmr: { host: tunnelHost, protocol: "wss", clientPort: 443 } }
      : {}),
    proxy: {
      "/api": "http://localhost:3000",
      "/auth/google": "http://localhost:3000",
      "/auth/me": "http://localhost:3000",
    },
  },
});
