import { defineConfig } from "vite";
import vinext from "vinext";

export default defineConfig({
  plugins: [vinext()],
  /**
   * 关闭 Vite 自动把 public/ 复制进产物目录。
   *
   * vinext 的 RSC 构建会同时跑 client 与 server 两个环境，Vite 8 的
   * `vite:prepare-out-dir` 会在每个环境的 renderStart 各执行一次 emptyDir + copyDir(public)，
   * 两个环境并行时，一方的 emptyDir 会清掉另一方正在复制的目标目录，copyFileSync 随机失败。
   * 改由 scripts/sync-public.mjs 在构建结束后复制一次到 dist/client（生产服务器的静态根）。
   */
  build: { copyPublicDir: false },
});
