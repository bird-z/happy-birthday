/**
 * 全站文案与个性化参数。
 *
 * 换人、换日期、换落款只改这一个文件，页面与 metadata 会自动跟随。
 * 占位符 `{name}` 会在取用时替换为 `name` 字段。
 */

export type SiteConfig = {
  /** 寿星名字：出现在标题区「FOR ___」、庆祝语、页脚与页面 metadata */
  name: string;
  /** 右上角刊号，写法建议 `MON · YYYY`，如 `OCT · 2026` */
  edition: string;
  /** 左上角落款 */
  imprint: string;
  /** 庆祝态祝福语，两行 */
  wishLines: readonly [string, string];
  /** 页脚右侧一句，支持 `{name}` 占位 */
  footerNote: string;
  /**
   * 粒子随机种子，约定取生日 `YYYYMMDD`。
   *
   * 蛋糕的塔层几何（半径 / 高差 / 粒子配额）与种子无关，改种子不会让蛋糕变形，
   * 只会让每一颗粒子的落点、大小、色相重新抽样——也就是说轮廓不变，表面纹理换一套。
   */
  particleSeed: number;
};

export const SITE: SiteConfig = {
  name: "慧慧姐",
  edition: "AUG · 2026",
  imprint: "星禾AI共创社区",
  wishLines: ["愿你的每一岁，", "都奔走在热爱里。"],
  footerNote: "轻轻吹气，点亮属于{name}的夜空",
  particleSeed: 20260824,
};

/** 把配置里的 `{name}` 占位替换成实际名字 */
export function withName(text: string): string {
  return text.replaceAll("{name}", SITE.name);
}
