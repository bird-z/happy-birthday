/**
 * 烟花粒子系统。
 *
 * 旧版是 Canvas 2D：每发 92 个粒子，每个粒子一次 `shadowBlur`，9 发同屏就是 828 次模糊卷积，
 * 这是 Canvas 2D 最贵的操作，也是烟花期掉帧的直接原因。
 *
 * 这里只产出粒子数据，绘制交给 WebGL（独立的全屏画布 + 自己的 bloom 管线）。
 *
 * 物理模型按真实礼花来写，全部使用秒制、与帧率无关：
 * - 阻力 = 基础项 + 速度项：炸开瞬间高速急刹，之后接近终端速度缓缓飘落
 * - 每颗粒子的阻力系数带随机差异，终端速度各不相同，下落才有层次
 * - 轨迹带轻微湍流摆动，不是死板的抛物线
 * - 拖尾不用历史位置点阵，而是按当前速度矢量反推出一条连续光迹，高速时自然拉长
 *
 * 粒子用结构化数组（SoA）存，避免每帧分配对象；删除时与末尾交换，不留空洞。
 */

/**
 * 粒子池上限。
 *
 * 桌面端按视口密度会并发更多礼花（单发 300~700 粒，1920 屏齐射 15 发），
 * 峰值约 1.6 万；原 21000 的余量偏紧，撞顶会让礼花只生成一半、花形残缺。
 */
const MAX_PARTICLES = 26000;
/** 每颗粒子的拖尾采样点数，连同当前点一起输出 */
const TRAIL = 12;
const POINTS_PER_PARTICLE = TRAIL + 1;
/** 输出缓冲的点数上限，渲染器据此预分配显存 */
export const MAX_POINTS = MAX_PARTICLES * POINTS_PER_PARTICLE;

const ROCKET = 0;
const SPARK = 1;

// 礼花形态
const STYLE_PEONY = 0;
const STYLE_WILLOW = 1;
const STYLE_DOUBLE = 2;
const STYLE_RING = 3;
const STYLE_SATURN = 4;
const STYLE_PALM = 5;
const STYLE_HEART = 6;
const STYLE_COUNT = 7;

export const FIREWORK_HUES = [28, 45, 52, 188, 204, 276, 326, 350] as const;

/** 拖尾覆盖的时间长度（秒）。乘以速度就是光迹长度，所以快时拖得长、慢时收得短 */
const TRAIL_SECONDS = 0.24;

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

export class Fireworks {
  /** 输出给渲染器：每点 4 个 float（x, y, 尺寸, alpha），屏幕空间 CSS 像素 */
  readonly outPosSize = new Float32Array(MAX_POINTS * 4);
  /** 输出给渲染器：每点 3 个 float（r, g, b） */
  readonly outColor = new Float32Array(MAX_POINTS * 3);
  outCount = 0;

  private px = new Float32Array(MAX_PARTICLES);
  private py = new Float32Array(MAX_PARTICLES);
  /** 速度，px/s */
  private vx = new Float32Array(MAX_PARTICLES);
  private vy = new Float32Array(MAX_PARTICLES);
  private cr = new Float32Array(MAX_PARTICLES);
  private cg = new Float32Array(MAX_PARTICLES);
  private cb = new Float32Array(MAX_PARTICLES);
  private size = new Float32Array(MAX_PARTICLES);
  private life = new Float32Array(MAX_PARTICLES);
  /** 寿命衰减率，1/s */
  private decay = new Float32Array(MAX_PARTICLES);
  /** 重力加速度，px/s² */
  private gravity = new Float32Array(MAX_PARTICLES);
  /** 阻力基础项，1/s */
  private drag = new Float32Array(MAX_PARTICLES);
  /** 阻力速度项，1/px：速度越高刹得越狠 */
  private dragV = new Float32Array(MAX_PARTICLES);
  /** 湍流横向摆动幅度，px/s */
  private wobble = new Float32Array(MAX_PARTICLES);
  /** 拖尾长度系数：垂柳这类下坠型礼花要更长的丝 */
  private trailLen = new Float32Array(MAX_PARTICLES);
  private targetY = new Float32Array(MAX_PARTICLES);
  private flick = new Float32Array(MAX_PARTICLES);
  private kind = new Uint8Array(MAX_PARTICLES);
  private style = new Uint8Array(MAX_PARTICLES);
  /** 规模倍率：粒子数按它缩放，高潮段的礼花更饱满 */
  private scale = new Float32Array(MAX_PARTICLES);
  private alive = 0;

  private width = 1;
  private height = 1;
  private pendingLaunches = 0;
  private timers: number[] = [];
  private roundOffset = 0;

  /** 是否完全静止（没有粒子也没有待发射的礼花） */
  get idle(): boolean {
    return this.alive === 0 && this.pendingLaunches === 0;
  }

  resize(width: number, height: number) {
    this.width = width;
    this.height = height;
  }

  private spawn(
    kind: number,
    x: number,
    y: number,
    vx: number,
    vy: number,
    r: number,
    g: number,
    b: number,
    size: number,
    life: number,
    decay: number,
    gravity: number,
    drag: number,
    dragV: number,
    flick: number,
    targetY = 0,
    trailLen = 1,
  ): number {
    if (this.alive >= MAX_PARTICLES) return -1;
    const i = this.alive;
    this.alive += 1;
    this.px[i] = x;
    this.py[i] = y;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.cr[i] = r;
    this.cg[i] = g;
    this.cb[i] = b;
    this.size[i] = size;
    this.life[i] = life;
    this.decay[i] = decay;
    this.gravity[i] = gravity;
    // 阻力带 ±28% 随机差异：终端速度各不相同，下落才有前后层次
    const spread = 0.72 + Math.random() * 0.56;
    this.drag[i] = drag * spread;
    this.dragV[i] = dragV;
    this.wobble[i] = (Math.random() - 0.5) * 34;
    this.trailLen[i] = trailLen;
    this.flick[i] = flick;
    this.kind[i] = kind;
    this.targetY[i] = targetY;
    return i;
  }

  private remove(index: number) {
    const last = this.alive - 1;
    if (index !== last) {
      this.px[index] = this.px[last];
      this.py[index] = this.py[last];
      this.vx[index] = this.vx[last];
      this.vy[index] = this.vy[last];
      this.cr[index] = this.cr[last];
      this.cg[index] = this.cg[last];
      this.cb[index] = this.cb[last];
      this.size[index] = this.size[last];
      this.life[index] = this.life[last];
      this.decay[index] = this.decay[last];
      this.gravity[index] = this.gravity[last];
      this.drag[index] = this.drag[last];
      this.dragV[index] = this.dragV[last];
      this.wobble[index] = this.wobble[last];
      this.trailLen[index] = this.trailLen[last];
      this.flick[index] = this.flick[last];
      this.kind[index] = this.kind[last];
      this.style[index] = this.style[last];
      this.scale[index] = this.scale[last];
      this.targetY[index] = this.targetY[last];
    }
    this.alive = last;
  }

  private launch(targetX: number, targetY: number, hue: number, style: number, intensity = 0.6, scale = 1) {
    const startX = this.width * (0.2 + Math.random() * 0.6);
    const flight = 1.0 + Math.random() * 0.4;
    const [r, g, b] = hslToRgb(hue, 1, 0.86);
    const index = this.spawn(
      ROCKET,
      startX,
      this.height + 12,
      (targetX - startX) / flight,
      (targetY - this.height) / flight,
      r,
      g,
      b,
      2.1 * (0.75 + intensity * 0.7),
      1,
      0,
      60,
      0,
      0,
      0,
      targetY,
    );
    if (index >= 0) {
      this.style[index] = style;
      this.scale[index] = scale;
    }
  }

  /**
   * 牡丹：三层同心球壳。
   *
   * 每层内部速度一致（只留 3% 抖动），炸开后才是一圈清晰的球壳；
   * 速度若按均匀随机取，粒子会弥散成一团云，看不出礼花的形状。
   * 内层亮白、中层主色、外层深色。
   */
  private peony(x: number, y: number, hue: number, scale = 1) {
    const shells = [
      { count: Math.round(150 * scale), speed: 190, color: hslToRgb(hue - 8, 0.55, 0.95) },
      { count: Math.round(200 * scale), speed: 300, color: hslToRgb(hue, 1, 0.7) },
      { count: Math.round(240 * scale), speed: 420, color: hslToRgb(hue + 14, 1, 0.56) },
    ];
    for (const shell of shells) {
      const [r, g, b] = shell.color;
      for (let i = 0; i < shell.count; i += 1) {
        const angle = (i / shell.count) * Math.PI * 2 + Math.random() * 0.1;
        const speed = shell.speed * (0.97 + Math.random() * 0.06);
        this.spawn(
          SPARK, x, y, Math.cos(angle) * speed, Math.sin(angle) * speed, r, g, b,
          1.9 + Math.random() * 1.0, 1, 0.15 + Math.random() * 0.05,
          70, 1.2, 0.0032, Math.random() < 0.35 ? 0.6 : 0,
        );
      }
    }
  }

  /** 垂柳：初速低、重力大、寿命长，金色长拖尾缓缓下坠 */
  private willow(x: number, y: number, hue: number, scale = 1) {
    const count = Math.round(400 * scale);
    const base = 240 + Math.random() * 40;
    for (let i = 0; i < count; i += 1) {
      const angle = (i / count) * Math.PI * 2 + Math.random() * 0.2;
      const speed = base * (0.9 + Math.random() * 0.2);
      const [r, g, b] = hslToRgb(hue + (Math.random() - 0.5) * 10, 0.95, 0.6 + Math.random() * 0.16);
      this.spawn(
        SPARK, x, y, Math.cos(angle) * speed, Math.sin(angle) * speed, r, g, b,
        1.7 + Math.random() * 1.0, 1, 0.11 + Math.random() * 0.03,
        95, 0.95, 0.003, 0.3, 0, 2.4,
      );
    }
  }

  /** 双层：内圈与外圈用相邻色相，形成两个同心球 */
  private double(x: number, y: number, hue: number, scale = 1) {
    for (let ring = 0; ring < 2; ring += 1) {
      const count = Math.round((ring === 0 ? 200 : 340) * scale);
      const speed = ring === 0 ? 200 : 400;
      const ringHue = ring === 0 ? hue + 40 : hue;
      for (let i = 0; i < count; i += 1) {
        const angle = (i / count) * Math.PI * 2 + Math.random() * 0.1;
        const jitter = 0.97 + Math.random() * 0.06;
        const [r, g, b] = hslToRgb(ringHue + (Math.random() - 0.5) * 12, 1, ring === 0 ? 0.84 : 0.62);
        this.spawn(
          SPARK, x, y, Math.cos(angle) * speed * jitter, Math.sin(angle) * speed * jitter, r, g, b,
          1.7 + Math.random() * 1.0, 1, 0.15 + Math.random() * 0.05,
          72, 1.2, 0.0032, ring === 0 ? 0 : 0.5,
        );
      }
    }
  }

  /** 环形：速度一致的单环，中心留空 */
  private ring(x: number, y: number, hue: number, scale = 1) {
    const count = Math.round(240 * scale);
    const speed = 420;
    const [r, g, b] = hslToRgb(hue, 1, 0.68);
    for (let i = 0; i < count; i += 1) {
      const angle = (i / count) * Math.PI * 2 + Math.random() * 0.03;
      const v = speed * (0.98 + Math.random() * 0.04);
      this.spawn(
        SPARK, x, y, Math.cos(angle) * v, Math.sin(angle) * v, r, g, b,
        1.9 + Math.random() * 0.9, 1, 0.16 + Math.random() * 0.04,
        68, 1.2, 0.0032, 0.5,
      );
    }
  }

  /** 土星：球壳外加一个斜环（把纵向速度压到 35% 模拟倾斜） */
  private saturn(x: number, y: number, hue: number, scale = 1) {
    const count = Math.round(200 * scale);
    const speed = 270;
    const [r, g, b] = hslToRgb(hue, 1, 0.7);
    for (let i = 0; i < count; i += 1) {
      const angle = (i / count) * Math.PI * 2 + Math.random() * 0.1;
      const v = speed * (0.95 + Math.random() * 0.1);
      this.spawn(
        SPARK, x, y, Math.cos(angle) * v, Math.sin(angle) * v, r, g, b,
        1.8 + Math.random() * 0.9, 1, 0.16 + Math.random() * 0.04,
        68, 1.2, 0.0032, 0.4,
      );
    }
    const ringCount = Math.round(180 * scale);
    const ringSpeed = 470;
    const [r2, g2, b2] = hslToRgb(hue + 46, 1, 0.74);
    for (let i = 0; i < ringCount; i += 1) {
      const angle = (i / ringCount) * Math.PI * 2;
      const v = ringSpeed * (0.98 + Math.random() * 0.04);
      this.spawn(
        SPARK, x, y, Math.cos(angle) * v, Math.sin(angle) * v * 0.35, r2, g2, b2,
        1.7 + Math.random() * 0.8, 1, 0.17 + Math.random() * 0.04,
        55, 1.2, 0.0032, 0.3,
      );
    }
  }

  /** 棕榈：少数几条粗壮的放射臂，每条是一串速度递减的粒子 */
  private palm(x: number, y: number, hue: number, scale = 1) {
    const arms = 10;
    const [r, g, b] = hslToRgb(hue, 0.95, 0.72);
    for (let a = 0; a < arms; a += 1) {
      const angle = (a / arms) * Math.PI * 2 + Math.random() * 0.18;
      const speed = 440 + Math.random() * 120;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const perArm = Math.round(36 * scale);
      for (let k = 0; k < perArm; k += 1) {
        const t = k / Math.max(1, perArm - 1);
        const v = speed * (1 - t * 0.5);
        this.spawn(
          SPARK, x, y, cos * v, sin * v, r, g, b,
          2.3 - t * 0.9, 1, 0.15 + t * 0.03,
          80, 1.2, 0.0032, 0.25,
        );
      }
    }
  }

  /** 心形：按心形参数方程排布。屏幕 y 向下，所以纵向取负才是正立的心 */
  private heart(x: number, y: number, hue: number, scale = 1) {
    const count = Math.round(340 * scale);
    const [r, g, b] = hslToRgb(hue, 1, 0.68);
    const v = 27;
    for (let i = 0; i < count; i += 1) {
      const t = (i / count) * Math.PI * 2;
      const s = Math.sin(t);
      const hx = 16 * s * s * s;
      const hy = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
      this.spawn(
        SPARK, x, y, hx * v, -hy * v, r, g, b,
        1.8 + Math.random() * 0.8, 1, 0.16 + Math.random() * 0.04,
        55, 1.2, 0.0032, 0.35,
      );
    }
  }

  private explode(index: number) {
    const x = this.px[index];
    const y = this.py[index];
    // 炸开瞬间的中心闪光：一个大而亮、极快衰减的粒子
    this.spawn(SPARK, x, y, 0, 0, 1, 0.97, 0.9, 13, 1, 8, 0, 0, 0, 0);
    const hue = FIREWORK_HUES[Math.floor(Math.random() * FIREWORK_HUES.length)];
    const scale = this.scale[index];
    switch (this.style[index]) {
      case STYLE_WILLOW:
        this.willow(x, y, 42 + Math.random() * 10, scale);
        break;
      case STYLE_DOUBLE:
        this.double(x, y, hue, scale);
        break;
      case STYLE_RING:
        this.ring(x, y, hue, scale);
        break;
      case STYLE_SATURN:
        this.saturn(x, y, hue, scale);
        break;
      case STYLE_PALM:
        this.palm(x, y, hue, scale);
        break;
      case STYLE_HEART:
        this.heart(x, y, 350, scale);
        break;
      default:
        this.peony(x, y, hue, scale);
    }
  }

  /**
   * 发射一轮礼花。
   *
   * 落点在基准坐标上加随机偏移，间隔在 260ms 上下浮动；
   * 形态按序轮转而不是随机取，保证一轮里各不相同。
   * finale 为真时是收尾高潮：发数加倍。
   */
  private launchRound(finale: boolean) {
    this.roundOffset = (this.roundOffset + 1) % STYLE_COUNT;
    const base: readonly (readonly [number, number])[] = [
      [0.12, 0.24],
      [0.35, 0.17],
      [0.64, 0.19],
      [0.87, 0.27],
      [0.22, 0.44],
      [0.5, 0.34],
      [0.78, 0.43],
      [0.08, 0.6],
      [0.92, 0.58],
    ];
    // 收尾再加一排靠上的落点，画面更满
    const spots = finale
      ? [...base, [0.3, 0.3], [0.5, 0.14], [0.7, 0.3], [0.16, 0.36], [0.84, 0.36]] as const
      : base;

    spots.forEach(([fx, fy], index) => {
      const delay = index * (finale ? 190 : 260) + Math.random() * 120;
      const targetX = this.width * (fx + (Math.random() - 0.5) * 0.08);
      const targetY = this.height * (fy + (Math.random() - 0.5) * 0.07);
      const hue = FIREWORK_HUES[index % FIREWORK_HUES.length];
      const style = (index + this.roundOffset) % STYLE_COUNT;
      this.pendingLaunches += 1;
      this.timers.push(
        window.setTimeout(() => {
          this.pendingLaunches -= 1;
          this.launch(targetX, targetY, hue, style);
        }, delay),
      );
    });
  }

  /** 发射单轮（保留给只需要一次的场景） */
  launchBurst() {
    this.launchRound(false);
  }

  /**
   * 跟拍发射单发礼花。
   *
   * intensity 来自音频能量（0..1），只影响火箭粗细；落点、形态、配色都随机，
   * 这样连续跟拍时每一发都不一样。
   */
  launchOne(intensity = 0.6, scale = 1) {
    const fx = 0.08 + Math.random() * 0.84;
    // 纵向铺到 0.58：原来只到 0.57，略向下扩但避开蛋糕中心，避免光雨糊住主体
    const fy = 0.2 + Math.random() * 0.38;
    const hue = FIREWORK_HUES[Math.floor(Math.random() * FIREWORK_HUES.length)];
    const style = Math.floor(Math.random() * STYLE_COUNT);
    this.pendingLaunches += 1;
    this.timers.push(
      window.setTimeout(() => {
        this.pendingLaunches -= 1;
        this.launch(this.width * fx, this.height * fy, hue, style, intensity, scale);
      }, 0),
    );
  }

  /**
   * 齐射：吹灭瞬间同时升空的一批礼花，是整个高潮的视觉起点。
   *
   * 落点横向均匀铺开、纵向错落，形态各不相同；scale 统一放大，
   * 让开场比后续跟拍明显更饱满。
   */
  launchVolley(count = 7, scale = 1.25) {
    for (let i = 0; i < count; i += 1) {
      // 落点横向铺开：宽屏下 count 会上调到 11~12 发，左端略微外扩才不显拥挤
      const fx = 0.26 + (0.7 * (i + 0.5)) / count + (Math.random() - 0.5) * 0.05;
      const fy = 0.3 + Math.random() * 0.25;
      const hue = FIREWORK_HUES[i % FIREWORK_HUES.length];
      const style = (i + this.roundOffset) % STYLE_COUNT;
      this.pendingLaunches += 1;
      this.timers.push(
        window.setTimeout(() => {
          this.pendingLaunches -= 1;
          this.launch(this.width * fx, this.height * fy, hue, style, 0.9, scale);
        }, i * 70),
      );
    }
    this.roundOffset = (this.roundOffset + 1) % STYLE_COUNT;
  }

  /**
   * 连续多轮礼花，轮数递增、最后一轮是收尾高潮。
   *
   * 轮间隔 4 秒：上一轮的粒子大约还剩三分之一，下一轮正好接上，
   * 画面既不空也不会叠成一片。
   */
  launchShow(rounds = 4) {
    this.cancel();
    for (let r = 0; r < rounds; r += 1) {
      const finale = r === rounds - 1;
      this.pendingLaunches += 1;
      this.timers.push(
        window.setTimeout(() => {
          this.pendingLaunches -= 1;
          this.launchRound(finale);
        }, r * 4000),
      );
    }
  }

  /** 取消尚未发射的轮次。已经在飞的粒子不打断，让它们自然落完。 */
  cancel() {
    this.timers.forEach((id) => window.clearTimeout(id));
    this.timers = [];
    this.pendingLaunches = 0;
  }

  /**
   * 推进 dt 秒并重建输出缓冲。
   *
   * dt 是真实时间步长，所以同一套参数在 30fps 和 144fps 上运动轨迹一致。
   */
  update(dt: number, time: number) {
    let n = 0;
    const posSize = this.outPosSize;
    const color = this.outColor;
    const trailStep = TRAIL_SECONDS / TRAIL;

    for (let i = 0; i < this.alive; i += 1) {
      const kind = this.kind[i];
      let alpha = 1;

      if (kind === ROCKET) {
        // 上升段只受重力减速，不受空气阻力
        this.vy[i] += this.gravity[i] * dt;
        this.px[i] += this.vx[i] * dt;
        this.py[i] += this.vy[i] * dt;
        // 上升途中撒尾焰，概率按时间计而不是按帧计
        if (Math.random() < 30 * dt) {
          this.spawn(
            SPARK,
            this.px[i] + (Math.random() - 0.5) * 1.6,
            this.py[i] + 2,
            (Math.random() - 0.5) * 30,
            36 + Math.random() * 48,
            this.cr[i] * 0.8,
            this.cg[i] * 0.62,
            this.cb[i] * 0.4,
            0.9,
            1,
            3 + Math.random() * 2.4,
            90,
            2.2,
            0,
            0,
          );
        }
        if (this.py[i] <= this.targetY[i]) {
          this.explode(i);
          this.remove(i);
          i -= 1;
          continue;
        }
        alpha = 0.9;
      } else {
        // 阻力 = 基础项 + 速度项，用指数积分保证任意 dt 都稳定
        const vx = this.vx[i];
        const vy = this.vy[i];
        const speed = Math.sqrt(vx * vx + vy * vy);
        const damp = Math.exp(-(this.drag[i] + this.dragV[i] * speed) * dt);
        this.vx[i] = vx * damp;
        this.vy[i] = vy * damp + this.gravity[i] * dt;
        this.px[i] += this.vx[i] * dt;
        this.py[i] += this.vy[i] * dt;
        // 湍流：轻微的横向摆动，让下落不是死板的抛物线
        this.px[i] += Math.sin(time * 2.6 + i * 1.618) * this.wobble[i] * dt;

        this.life[i] -= this.decay[i] * dt;
        if (this.life[i] <= 0) {
          this.remove(i);
          i -= 1;
          continue;
        }
        const life = this.life[i];
        alpha = life > 0.3 ? 1 : life / 0.3;
        // 末期闪烁：寿命后段随机明灭，像真实礼花的熄灭
        const flick = this.flick[i];
        if (flick > 0 && life < 0.45) {
          alpha *= 1 - flick * (0.5 + 0.5 * Math.sin(life * 120 + i));
        }
      }

      const size = this.size[i];
      const x = this.px[i];
      const y = this.py[i];
      const vx = this.vx[i];
      const vy = this.vy[i];
      // 冷却：刚炸开最亮，随寿命衰减并偏暖，像烧尽的余烬
      // 只在寿命后 40% 开始冷却：前段保持明亮，否则整片会过早变成暗红
      const lifeNow = kind === ROCKET ? 1 : this.life[i];
      const cool = lifeNow > 0.6 ? 0 : (0.6 - lifeNow) / 0.6;
      const r = this.cr[i] * (1 - cool * 0.15) + cool * 0.22;
      const g = this.cg[i] * (1 - cool * 0.5);
      const b = this.cb[i] * (1 - cool * 0.68);
      const trailScale = this.trailLen[i];

      // 当前点
      let o = n * 4;
      posSize[o] = x;
      posSize[o + 1] = y;
      posSize[o + 2] = size;
      posSize[o + 3] = alpha;
      let c = n * 3;
      color[c] = r;
      color[c + 1] = g;
      color[c + 2] = b;
      n += 1;

      // 拖尾：按当前速度矢量反推出一条连续光迹。
      // 不用历史位置点阵——高速时点距会拉开成虚线，速度矢量生成的则是平滑曲线，
      // 而且长度正比于速度，快时拖得长、慢时自然收短。
      for (let k = 1; k <= TRAIL; k += 1) {
        const back = k * trailStep * trailScale;
        const fade = 1 - k / (TRAIL + 1);
        o = n * 4;
        posSize[o] = x - vx * back;
        posSize[o + 1] = y - vy * back;
        posSize[o + 2] = size * (0.4 + fade * 0.55);
        posSize[o + 3] = alpha * fade * fade * 0.85;
        c = n * 3;
        color[c] = r;
        color[c + 1] = g;
        color[c + 2] = b;
        n += 1;
      }
    }

    this.outCount = n;
  }

  dispose() {
    this.timers.forEach((id) => window.clearTimeout(id));
    this.timers = [];
    this.pendingLaunches = 0;
    this.alive = 0;
    this.outCount = 0;
  }
}
