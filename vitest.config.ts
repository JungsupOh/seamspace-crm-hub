import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react-swc";
import path from "path";

export default defineConfig({
  plugins: [react()],
  // vite.config.ts 가 빌드 때 꽂는 화면 하단 빌드 정보. 시험에서도 있어야 화면이 마운트된다.
  define: {
    __BUILD_INFO__: JSON.stringify({ sha: "test", env: "test", at: "test" }),
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
  },
  resolve: {
    alias: { "@": path.resolve(__dirname, "./src") },
  },
});
