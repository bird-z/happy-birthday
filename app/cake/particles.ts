/**
 * 蛋糕点云的生成。
 *
 * 与旧版的区别：
 * - 旧版只有侧壁 + 底面 + 两个边缘环，蛋糕是空心线框桶；这里补齐顶面、奶油滴落和裙边。
 * - 旧版用均匀随机撒点，有结块和空洞；这里用 R2 低差异序列，分布均匀。
 * - 旧版所有粒子同亮度；这里每个粒子带法线，着色器据此做 lambert 明暗，蛋糕才有体积。
 * - 旧版蜡烛用 sin 交替两种颜色形成条纹；这里改成自上而下的暖色渐变。
 */

export const CANDLES: readonly (readonly [number, number])[] = [
  [-46, -17],
  [0, -25],
  [46, -17],
  [-25, 22],
  [25, 22],
];

/**
 * 三层塔。
 *
 * 注意坐标系：y 增大对应屏幕向上（屏幕 y = baseY - y·scale）。
 * 所以 yLow 是视觉底端、yHigh 是视觉顶端。
 * inner 统一为 0：顶面铺完整圆盘，上层后画会自然盖住中间，
 * 只画外圈环带的话层与层之间会露出空腔。
 */
const TIERS = [
  { radius: 146, yLow: -128, yHigh: -55 },
  { radius: 108, yLow: -55, yHigh: 5 },
  { radius: 76, yLow: 5, yHigh: 56 },
] as const;

/** 光源方向（指向光源）。y 增大对应屏幕向上，所以“上”是 +y。 */
export const LIGHT = [-0.45, 0.65, 0.6] as const;

// R2 低差异序列：比 Halton 更均匀，且不会出现明显的方向性条纹
const R2_A1 = 0.7548776662466927;
const R2_A2 = 0.5698402909980532;

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state += 1831565813;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = l - c / 2;
  return [r + m, g + m, b + m];
}

export type StaticCloud = {
  count: number;
  /** xyz */
  positions: Float32Array;
  /** 法线 xyz，用于明暗 */
  normals: Float32Array;
  /** 基础颜色 rgb，未叠加明暗与景深 */
  colors: Float32Array;
  /** 每粒子 4 个 float：尺寸、闪烁相位、自发光程度、闪烁幅度 */
  misc: Float32Array;
};

export type DynamicCloud = {
  count: number;
  /** 每粒子 4 个 float：基点 x、基点 z、随机种子、类型（0 火焰 / 1 烟） */
  seeds: Float32Array;
};

class StaticBuilder {
  positions: number[] = [];
  normals: number[] = [];
  colors: number[] = [];
  misc: number[] = [];
  count = 0;

  add(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    hue: number,
    saturation: number,
    light: number,
    size: number,
    phase: number,
    emit: number,
    twinkle: number,
  ) {
    // light 以百分制传入（0~100），hslToRgb 期望 0~1，这里统一换算
    const [r, g, b] = hslToRgb(hue, saturation, light / 100);
    this.positions.push(x, y, z);
    this.normals.push(nx, ny, nz);
    this.colors.push(r, g, b);
    this.misc.push(size, phase, emit, twinkle);
    this.count += 1;
  }

  build(): StaticCloud {
    return {
      count: this.count,
      positions: new Float32Array(this.positions),
      normals: new Float32Array(this.normals),
      colors: new Float32Array(this.colors),
      misc: new Float32Array(this.misc),
    };
  }
}

export function buildCake(seed: number): StaticCloud {
  const random = mulberry32(seed);
  const b = new StaticBuilder();
  let seq = 0;

  // 侧壁与顶面共用一条 R2 序列，层内连续取点
  const next = (): [number, number] => {
    seq += 1;
    return [(0.5 + seq * R2_A1) % 1, (0.5 + seq * R2_A2) % 1];
  };

  TIERS.forEach((tier, tierIndex) => {
    const height = tier.yHigh - tier.yLow;
    const heightRatio = tierIndex / (TIERS.length - 1); // 0 = 最底层
    // 三层各自配色：底层深蓝紫、中层冰蓝、顶层亮青。
    // 之前三层都挤在 hue 190~206 一个区间里，整块蛋糕没有色彩层次。
    const tierHue = [232, 206, 188][tierIndex];
    const tierLight = [0.94, 1.02, 1.16][tierIndex];

    // ---- 侧壁：按面积配粒子数，法线朝外 ----
    const wallArea = 2 * Math.PI * tier.radius * height;
    const wallCount = Math.round(wallArea * 0.2);
    for (let i = 0; i < wallCount; i += 1) {
      const [u, v] = next();
      const angle = u * Math.PI * 2;
      const y = tier.yLow + v * height;
      const wobble = 1 + (random() - 0.5) * 0.022;
      const nx = Math.cos(angle);
      const nz = Math.sin(angle);
      // 靠近视觉顶端更亮，靠近底端更沉，形成纵向层次
      const vertical = (y - tier.yLow) / height;
      b.add(
        nx * tier.radius * wobble,
        y,
        nz * tier.radius * wobble,
        nx,
        0,
        nz,
        tierHue + vertical * 8,
        0.95,
        (52 + vertical * 20 + random() * 8) * tierLight,
        0.85 + random() * 1.15,
        random() * Math.PI * 2,
        0.12,
        0.22,
      );
    }

    // ---- 顶面：旧版完全缺失，补上后蛋糕才有“盖子” ----
    const topArea = Math.PI * tier.radius ** 2;
    const topCount = Math.round(topArea * 0.3);
    for (let i = 0; i < topCount; i += 1) {
      const [u, v] = next();
      const r = Math.sqrt(u) * tier.radius;
      const angle = v * Math.PI * 2;
      // 奶油面：偏白，带一点向边缘的渐暗
      const edge = r / tier.radius;
      b.add(
        Math.cos(angle) * r,
        tier.yHigh + (random() - 0.5) * 0.8,
        Math.sin(angle) * r,
        0,
        1,
        0,
        40 + edge * 4,
        0.25,
        86 - edge * 7 + random() * 5,
        0.85 + random() * 1.0,
        random() * Math.PI * 2,
        0.2,
        0.18,
      );
    }

    // ---- 上边缘高光环 ----
    const rimCount = 240;
    for (let i = 0; i < rimCount; i += 1) {
      const angle = (i / rimCount) * Math.PI * 2;
      const nx = Math.cos(angle);
      const nz = Math.sin(angle);
      b.add(
        nx * tier.radius,
        tier.yHigh,
        nz * tier.radius,
        nx,
        0.7,
        nz,
        38,
        0.28,
        90,
        1.5,
        random() * Math.PI * 2,
        0.35,
        0.12,
      );
    }

    // ---- 奶油滴落：从顶缘向下淌，长度不等、末端收成水滴 ----
    const dripCount = 26;
    for (let d = 0; d < dripCount; d += 1) {
      const baseAngle = (d / dripCount) * Math.PI * 2 + (random() - 0.5) * 0.08;
      const length = 9 + random() * 26;
      const width = 0.018 + random() * 0.012;
      const steps = Math.round(length * 0.75);
      for (let s = 0; s < steps; s += 1) {
        const t = s / Math.max(1, steps - 1);
        // 滴落末端收窄成水滴状
        const narrow = 1 - t * t * 0.75;
        const angle = baseAngle + (random() - 0.5) * width * narrow * 2;
        const nx = Math.cos(angle);
        const nz = Math.sin(angle);
        b.add(
          nx * (tier.radius + 1.2),
          tier.yHigh - t * length,
          nz * (tier.radius + 1.2),
          nx,
          0.25,
          nz,
          40,
          0.25,
          93 - t * 8,
          1.25 + (1 - t) * 0.5,
          random() * Math.PI * 2,
          0.4,
          0.1,
        );
      }
    }

    // ---- 裙边：视觉底缘一圈裱花小球 ----
    const pearlCount = Math.round(tier.radius * 0.42);
    for (let p = 0; p < pearlCount; p += 1) {
      const angle = (p / pearlCount) * Math.PI * 2;
      const cx = Math.cos(angle) * (tier.radius + 1.6);
      const cz = Math.sin(angle) * (tier.radius + 1.6);
      const cy = tier.yLow + 0.4;
      for (let k = 0; k < 7; k += 1) {
        const a2 = random() * Math.PI * 2;
        const b2 = (random() - 0.5) * Math.PI;
        const rr = 2.1 + random() * 0.5;
        const ox = Math.cos(a2) * Math.cos(b2) * rr;
        const oy = Math.sin(b2) * rr;
        const oz = Math.sin(a2) * Math.cos(b2) * rr;
        b.add(
          cx + ox,
          cy + oy,
          cz + oz,
          ox / rr,
          oy / rr + 0.3,
          oz / rr,
          38,
          0.28,
          91,
          1.15,
          random() * Math.PI * 2,
          0.35,
          0.12,
        );
      }
    }

    // ---- 糖粒点缀：金色自发光，给冷色画面一点暖意。数量要克制，否则糊成黄斑 ----
    const sprinkleCount = Math.round(tier.radius * 0.14);
    for (let s = 0; s < sprinkleCount; s += 1) {
      const [u, v] = next();
      const onTop = random() < 0.55;
      if (onTop) {
        const r = Math.sqrt(u) * tier.radius;
        const angle = v * Math.PI * 2;
        b.add(
          Math.cos(angle) * r,
          tier.yHigh + 1.4,
          Math.sin(angle) * r,
          0,
          1,
          0,
          46,
          1,
          60,
          1.0 + random() * 0.5,
          random() * Math.PI * 2,
          0.6,
          0.5,
        );
      } else {
        const angle = u * Math.PI * 2;
        const y = tier.yLow + v * height;
        b.add(
          Math.cos(angle) * (tier.radius + 0.9),
          y,
          Math.sin(angle) * (tier.radius + 0.9),
          Math.cos(angle),
          0,
          Math.sin(angle),
          46,
          1,
          58,
          0.95 + random() * 0.5,
          random() * Math.PI * 2,
          0.6,
          0.5,
        );
      }
    }
  });

  // ---- 蜡烛：去掉旧版的 sin 条纹，改成自下而上的暖色渐变 ----
  CANDLES.forEach(([cx, cz]) => {
    const candleRadius = 4.2;
    const yStart = 58;
    const yEnd = 107;
    const count = 700;
    for (let i = 0; i < count; i += 1) {
      // 蜡烛又窄又高，R2 序列在这个长宽比下会排成规则条纹，这里改用随机分布
      const angle = random() * Math.PI * 2;
      const t = random();
      const y = yStart + t * (yEnd - yStart);
      const r = candleRadius * (1 + (random() - 0.5) * 0.12);
      // 底端偏白、顶端偏金，像被烛光染过
      b.add(
        cx + Math.cos(angle) * r,
        y,
        cz + Math.sin(angle) * r,
        Math.cos(angle),
        0,
        Math.sin(angle),
        44 - t * 6,
        0.9,
        84 - t * 16,
        1.15 + random() * 0.35,
        random() * Math.PI * 2,
        0.08 + t * 0.16,
        0.08,
      );
    }
    // 烛芯
    for (let i = 0; i < 14; i += 1) {
      b.add(
        cx + (random() - 0.5) * 0.8,
        yEnd + 0.5 + i * 0.45,
        cz + (random() - 0.5) * 0.8,
        0,
        -1,
        0,
        30,
        0.5,
        40,
        0.9,
        random() * Math.PI * 2,
        0.1,
        0.05,
      );
    }
  });

  // ---- 空气里的浮尘：给画面一层纵深 ----
  const dustCount = 520;
  for (let i = 0; i < dustCount; i += 1) {
    const [u, v] = next();
    const angle = u * Math.PI * 2;
    const r = 120 + random() * 210;
    const y = -230 + v * 330;
    b.add(
      Math.cos(angle) * r,
      y,
      Math.sin(angle) * r,
      0,
      0,
      0,
      198 + random() * 14,
      0.9,
      66,
      0.6 + random() * 1.1,
      random() * Math.PI * 2,
      0.5,
      0.6,
    );
  }

  return b.build();
}

/**
 * 火焰与烟的粒子种子。
 *
 * 这两类粒子的位置不存固定值，由顶点着色器按 time 推算运动，
 * 所以每帧不需要更新任何 CPU 侧数据。
 */
export function buildDynamic(): DynamicCloud {
  const random = mulberry32(977);
  const seeds: number[] = [];
  let count = 0;

  CANDLES.forEach(([cx, cz]) => {
    for (let i = 0; i < 64; i += 1) {
      seeds.push(cx, cz, random(), 0);
      count += 1;
    }
    for (let i = 0; i < 40; i += 1) {
      seeds.push(cx, cz, random(), 1);
      count += 1;
    }
  });

  // 糖粉：从上方缓缓飘落，循环使用。位置由着色器按 time 推算，CPU 不参与。
  for (let i = 0; i < 520; i += 1) {
    const angle = random() * Math.PI * 2;
    const r = Math.sqrt(random()) * 215;
    seeds.push(Math.cos(angle) * r, Math.sin(angle) * r, random(), 2);
    count += 1;
  }

  return { count, seeds: new Float32Array(seeds) };
}


/**
 * 装饰物：草莓、巧克力碎、薄荷叶。
 *
 * 单独一份点云、单独一个绘制通道。原因是混合模式不同：
 * 蛋糕粒子用加法混合（rgb 相加，表现发光），深色粒子加到亮蓝侧壁上只会变亮、
 * 压不出深棕和绿色；装饰物必须用 over 混合才能真正盖住下面的粒子。
 */
export function buildDecor(seed: number): StaticCloud {
  const random = mulberry32(seed ^ 0x5f3759df);
  const b = new StaticBuilder();

  // ---- 草莓：顶层五颗，红色带受光高光 ----
  const berries: readonly (readonly [number, number])[] = [
    [-52, -30],
    [48, -34],
    [0, 52],
    [-58, 30],
    [56, 26],
  ];
  berries.forEach(([bx, bz]) => {
    for (let i = 0; i < 230; i += 1) {
      const theta = random() * Math.PI * 2;
      const phi = Math.acos(2 * random() - 1);
      const r = 7.4;
      const sx = Math.sin(phi) * Math.cos(theta) * r;
      const sy = Math.cos(phi) * r * 1.15;
      const sz = Math.sin(phi) * Math.sin(theta) * r;
      // 朝上的半球更亮，像被烛光打亮
      const lift = Math.max(0, sy / r);
      b.add(
        bx + sx,
        67 + sy,
        bz + sz,
        sx / r,
        sy / r,
        sz / r,
        352,
        1,
        46 + lift * 20,
        1.6 + random() * 0.4,
        random() * Math.PI * 2,
        0.25,
        0.1,
      );
    }
  });

  // ---- 巧克力碎：撒在三层侧壁上，深棕小颗粒 ----
  for (let i = 0; i < 2400; i += 1) {
    const tier = TIERS[Math.floor(random() * TIERS.length)];
    const angle = random() * Math.PI * 2;
    const nx = Math.cos(angle);
    const nz = Math.sin(angle);
    b.add(
      nx * (tier.radius + 0.8),
      tier.yLow + random() * (tier.yHigh - tier.yLow),
      nz * (tier.radius + 0.8),
      nx,
      0,
      nz,
      22,
      0.6,
      30 + random() * 14,
      2.0 + random() * 0.6,
      random() * Math.PI * 2,
      0.15,
      0.05,
    );
  }

  // ---- 薄荷叶：顶层三片，扁平的绿色叶片 ----
  const leaves: readonly (readonly [number, number])[] = [
    [-22, 22],
    [32, -12],
    [-36, -44],
  ];
  leaves.forEach(([mx, mz]) => {
    for (let i = 0; i < 100; i += 1) {
      const a = random() * Math.PI * 2;
      const rr = Math.sqrt(random()) * 9;
      b.add(
        mx + Math.cos(a) * rr,
        58 + random() * 1.4,
        mz + Math.sin(a) * rr * 0.62,
        0,
        1,
        0,
        140,
        0.75,
        44 + random() * 12,
        1.8,
        random() * Math.PI * 2,
        0.2,
        0.08,
      );
    }
  });

  return b.build();
}

/** 蜡烛顶端位置（xyz），着色器用它做烛光照明 */
export const CANDLE_TIPS = new Float32Array(
  CANDLES.flatMap(([x, z]) => [x, 108, z]),
);
