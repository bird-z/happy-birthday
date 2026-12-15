/**
 * 构建后把 public/ 复制进产物目录。
 *
 * 为什么不用 Vite 的 build.copyPublicDir：vinext 的 RSC 构建同时跑 client / server 两个环境，
 * Vite 8 的 prepare-out-dir 会在每个环境各复制一次 public，并行时互相清目录导致 copyFileSync 失败。
 * 关掉自动复制后由这里单次完成，目标目录是生产服务器的静态根 dist/client。
 */
import { cpSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const source = path.join(root, "public");
const targets = [path.join(root, "dist", "client")];

if (!existsSync(source)) {
  console.log("[sync-public] public/ 不存在，跳过");
  process.exit(0);
}

for (const target of targets) {
  if (!existsSync(target)) {
    console.error(`[sync-public] 产物目录不存在：${path.relative(root, target)}，构建可能未完成`);
    process.exit(1);
  }
  cpSync(source, target, { recursive: true });
  console.log(`[sync-public] public/ → ${path.relative(root, target)}`);
}
