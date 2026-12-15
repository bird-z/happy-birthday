import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * 生日歌音频。
 *
 * 不用 public 里的静态路径：vinext 的生产服务器只托管 `/_next/static/` 前缀，
 * `public/` 根路径的资源在生产模式下返回 404（dev 模式正常），两种模式的路径不兼容。
 * route handler 走 SSR，dev 与生产都可用。
 *
 * 必须支持 Range 请求：没有 `Accept-Ranges` 头时浏览器会把它当成不可 seek 的流，
 * `audio.currentTime = 82` 这类跳转会被静默忽略——吹灭时跳到高潮就失效了。
 */
export async function GET(request: Request) {
  const file = path.join(process.cwd(), "public", "birthday.mp3");
  const data = await readFile(file);
  const total = data.byteLength;

  const range = request.headers.get("range");
  if (range) {
    const match = /bytes=(\d+)-(\d*)/.exec(range);
    if (match) {
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
      if (start <= end && start < total) {
        const chunk = data.subarray(start, end + 1);
        return new Response(chunk, {
          status: 206,
          headers: {
            "Content-Type": "audio/mpeg",
            "Content-Length": String(chunk.byteLength),
            "Content-Range": `bytes ${start}-${end}/${total}`,
            "Accept-Ranges": "bytes",
            "Cache-Control": "public, max-age=3600",
          },
        });
      }
    }
  }

  return new Response(data, {
    headers: {
      "Content-Type": "audio/mpeg",
      "Content-Length": String(total),
      "Accept-Ranges": "bytes",
      "Cache-Control": "public, max-age=3600",
    },
  });
}
