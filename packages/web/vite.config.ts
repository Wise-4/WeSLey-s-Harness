import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";

const loopback = "127.0.0.1";
const loopbackHosts = [loopback, "localhost", "[::1]"];

function port(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`Invalid ${name}`);
  return value;
}

export default defineConfig(({ command }) => {
  const plugins = [react()];
  if (command === "build") return { plugins };

  const target = `http://${loopback}:${port("MYHARNESS_PORT", 3219)}`;
  const targetOrigin = new URL(target).origin;
  const bypass: ProxyOptions["bypass"] = (request) => {
    const host = request.headers.host?.toLowerCase();
    const localPort = request.socket.localPort;
    if (!host || !localPort || !loopbackHosts.some((entry) => host === `${entry}:${localPort}` || (localPort === 80 && host === entry))) {
      return false;
    }
    const uiOrigin = new URL(`http://${host}`).origin;
    const route = new URL(request.url!, uiOrigin);
    if (route.origin !== uiOrigin || (route.pathname !== "/api" && !route.pathname.startsWith("/api/") && route.pathname !== "/ws")) {
      return false;
    }
    const origin = request.headers.origin;
    if (origin !== undefined) {
      if (origin !== uiOrigin) return false;
      request.headers.origin = targetOrigin;
    }
  };

  return {
    plugins,
    // 输入框异步加载。让所有 CodeMirror 入口在同一轮预构建，共用同一个 EditorState。
    optimizeDeps: {
      include: ["@codemirror/commands", "@codemirror/lang-markdown", "@codemirror/language", "@codemirror/state", "@codemirror/view"],
    },
    server: {
      host: loopback,
      port: port("MYHARNESS_WEB_PORT", 5189),
      strictPort: true,
      cors: false,
      proxy: {
        "^/api(?:/|\\?|$)": { target, changeOrigin: true, bypass },
        "^/ws(?:\\?|$)": { target, changeOrigin: true, ws: true, bypass },
      },
    },
  };
});
