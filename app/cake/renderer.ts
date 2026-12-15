import { CANDLE_TIPS, CANDLES, type DynamicCloud, LIGHT, type StaticCloud } from "./particles";
import {
  BLUR_FS,
  COMPOSITE_FS,
  DOWN_FS,
  DYNAMIC_FS,
  DYNAMIC_VS,
  FULLSCREEN_VS,
  STATIC_FS,
  STATIC_VS,
} from "./shaders";

export type RenderState = {
  rotX: number;
  rotY: number;
  /** 蜡烛是否点亮 */
  lit: boolean;
  /** 吹灭后烟的强度 0..1 */
  smoke: number;
};

export type CakeRenderer = {
  kind: "webgl" | "canvas2d";
  resize: () => void;
  render: (timeSeconds: number, state: RenderState) => void;
  dispose: () => void;
};

/** 旋转矩阵，列主序。与旧版 project() 的数学完全一致。 */
function rotationMatrix(rotX: number, rotY: number, out: Float32Array) {
  const cosY = Math.cos(rotY);
  const sinY = Math.sin(rotY);
  const cosX = Math.cos(rotX);
  const sinX = Math.sin(rotX);
  out[0] = cosY;
  out[1] = -sinX * sinY;
  out[2] = cosX * sinY;
  out[3] = 0;
  out[4] = cosX;
  out[5] = sinX;
  out[6] = -sinY;
  out[7] = -sinX * cosY;
  out[8] = cosX * cosY;
  return out;
}

type Target = {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  width: number;
  height: number;
};

function createWebGLRenderer(
  canvas: HTMLCanvasElement,
  cloud: StaticCloud,
  decor: StaticCloud,
  dynamic: DynamicCloud,
): CakeRenderer | null {
  const gl = canvas.getContext("webgl2", {
    alpha: true,
    antialias: false,
    premultipliedAlpha: true,
    powerPreference: "high-performance",
  });
  if (!gl) return null;

  const compile = (type: number, source: string) => {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      console.warn("[cake] shader compile failed:", gl.getShaderInfoLog(shader));
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  };

  const link = (vs: string, fs: string) => {
    const v = compile(gl.VERTEX_SHADER, vs);
    const f = compile(gl.FRAGMENT_SHADER, fs);
    if (!v || !f) return null;
    const program = gl.createProgram();
    if (!program) return null;
    gl.attachShader(program, v);
    gl.attachShader(program, f);
    gl.linkProgram(program);
    gl.deleteShader(v);
    gl.deleteShader(f);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.warn("[cake] program link failed:", gl.getProgramInfoLog(program));
      gl.deleteProgram(program);
      return null;
    }
    return program;
  };

  const programStatic = link(STATIC_VS, STATIC_FS);
  const programDynamic = link(DYNAMIC_VS, DYNAMIC_FS);
  const programDown = link(FULLSCREEN_VS, DOWN_FS);
  const programBlur = link(FULLSCREEN_VS, BLUR_FS);
  const programComposite = link(FULLSCREEN_VS, COMPOSITE_FS);
  if (!programStatic || !programDynamic || !programDown || !programBlur || !programComposite) {
    return null;
  }

  const uniformsOf = (program: WebGLProgram, names: string[]) => {
    const map: Record<string, WebGLUniformLocation | null> = {};
    for (const name of names) map[name] = gl.getUniformLocation(program, name);
    return map;
  };

  const uStatic = uniformsOf(programStatic, ["uRot", "uView", "uDpr", "uBaseY", "uTime", "uLight", "uCandle", "uLit"]);
  const uDynamic = uniformsOf(programDynamic, ["uRot", "uView", "uDpr", "uBaseY", "uTime", "uLit", "uSmoke"]);
  const uDown = uniformsOf(programDown, ["uTex", "uTexel"]);
  const uBlur = uniformsOf(programBlur, ["uTex", "uDir"]);
  const uComposite = uniformsOf(programComposite, ["uScene", "uBloom", "uIntensity"]);

  // ---- 顶点缓冲：全部一次性上传，之后每帧不碰 CPU 侧数据 ----
  const buffer = (data: Float32Array) => {
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    return buf;
  };
  const attrib = (location: number, size: number, stride: number, offset: number) => {
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride, offset);
  };

  const vaoStatic = gl.createVertexArray();
  gl.bindVertexArray(vaoStatic);
  buffer(cloud.positions);
  attrib(0, 3, 0, 0);
  buffer(cloud.normals);
  attrib(1, 3, 0, 0);
  buffer(cloud.colors);
  attrib(2, 3, 0, 0);
  buffer(cloud.misc);
  attrib(3, 4, 0, 0);

  // 装饰物用同一套着色器，但走 over 混合，所以单独一个 VAO
  const vaoDecor = gl.createVertexArray();
  gl.bindVertexArray(vaoDecor);
  buffer(decor.positions);
  attrib(0, 3, 0, 0);
  buffer(decor.normals);
  attrib(1, 3, 0, 0);
  buffer(decor.colors);
  attrib(2, 3, 0, 0);
  buffer(decor.misc);
  attrib(3, 4, 0, 0);

  const vaoDynamic = gl.createVertexArray();
  gl.bindVertexArray(vaoDynamic);
  buffer(dynamic.seeds);
  attrib(0, 4, 0, 0);

  const vaoFullscreen = gl.createVertexArray();
  gl.bindVertexArray(null);

  // ---- 渲染目标 ----
  // 用 RGBA8 而不是浮点格式：浮点目标在加法混合下观察到通道错乱（冰蓝渲染成橄榄黄），
  // 8 位格式在所有驱动上行为一致，单粒子强度已经压低，饱和风险可控。
  const internalFormat = gl.RGBA8;
  const pixelType = gl.UNSIGNED_BYTE;

  const makeTarget = (width: number, height: number): Target | null => {
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, gl.RGBA, pixelType, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!ok) {
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
      return null;
    }
    return { fbo, tex, width, height };
  };

  const freeTarget = (target: Target | null) => {
    if (!target) return;
    gl.deleteFramebuffer(target.fbo);
    gl.deleteTexture(target.tex);
  };

  let scene: Target | null = null;
  let half: Target | null = null;
  let quarterA: Target | null = null;
  let quarterB: Target | null = null;

  let width = 1;
  let height = 1;
  let dpr = 1;
  let lost = false;

  const allocate = () => {
    const deviceWidth = Math.max(1, Math.round(width * dpr));
    const deviceHeight = Math.max(1, Math.round(height * dpr));
    freeTarget(scene);
    freeTarget(half);
    freeTarget(quarterA);
    freeTarget(quarterB);
    const halfW = Math.max(1, deviceWidth >> 1);
    const halfH = Math.max(1, deviceHeight >> 1);
    const quarterW = Math.max(1, deviceWidth >> 2);
    const quarterH = Math.max(1, deviceHeight >> 2);
    scene = makeTarget(deviceWidth, deviceHeight);
    half = makeTarget(halfW, halfH);
    quarterA = makeTarget(quarterW, quarterH);
    quarterB = makeTarget(quarterW, quarterH);
    if (!scene || !half || !quarterA || !quarterB) {
      freeTarget(scene);
      freeTarget(half);
      freeTarget(quarterA);
      freeTarget(quarterB);
      scene = half = quarterA = quarterB = null;
    }
  };

  const resize = () => {
    const rect = canvas.getBoundingClientRect();
    width = rect.width || 1;
    height = rect.height || 1;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    const deviceWidth = Math.max(1, Math.round(width * dpr));
    const deviceHeight = Math.max(1, Math.round(height * dpr));
    if (canvas.width !== deviceWidth || canvas.height !== deviceHeight) {
      canvas.width = deviceWidth;
      canvas.height = deviceHeight;
    }
    if (!lost) allocate();
  };

  const onLost = (event: Event) => {
    event.preventDefault();
    lost = true;
  };
  const onRestored = () => {
    lost = false;
    allocate();
  };
  canvas.addEventListener("webglcontextlost", onLost);
  canvas.addEventListener("webglcontextrestored", onRestored);

  const rot = new Float32Array(9);

  const setProjection = (map: Record<string, WebGLUniformLocation | null>) => {
    gl.uniformMatrix3fv(map.uRot, false, rot);
    gl.uniform2f(map.uView, width, height);
    gl.uniform1f(map.uDpr, dpr);
    gl.uniform1f(map.uBaseY, height * 0.58);
  };

  const drawFullscreen = () => {
    gl.bindVertexArray(vaoFullscreen);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  const bindTarget = (target: Target | null) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
    gl.viewport(0, 0, target ? target.width : canvas.width, target ? target.height : canvas.height);
  };

  const render = (timeSeconds: number, state: RenderState) => {
    if (lost || !scene || !half || !quarterA || !quarterB) return;
    rotationMatrix(state.rotX, state.rotY, rot);

    // 1) 粒子 → 全分辨率场景
    bindTarget(scene);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    // 分离混合：rgb 走加法（发光叠加），alpha 走 over（src + dst·(1-src)，饱和不溢出）。
    // 试过三种方案：全加法 ONE/ONE 会让 alpha 无界累加，在 8 位目标上出现暗斑；
    // alpha 保持 0 则 canvas 被判定全透明、rgb 被整块丢弃；
    // 纯 over 又会让前方的浮尘把蛋糕压暗。分离混合是唯一同时成立的。
    gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    gl.useProgram(programStatic);
    setProjection(uStatic);
    gl.uniform1f(uStatic.uTime, timeSeconds);
    gl.uniform3fv(uStatic.uLight, LIGHT);
    gl.uniform3fv(uStatic.uCandle, CANDLE_TIPS);
    gl.uniform1f(uStatic.uLit, state.lit ? 1 : 0);
    gl.bindVertexArray(vaoStatic);
    gl.drawArrays(gl.POINTS, 0, cloud.count);

    // 装饰物：切到 over 混合才能压住下面的蛋糕粒子（加法混合下深色加不进亮蓝）
    if (decor.count > 0) {
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.bindVertexArray(vaoDecor);
      gl.drawArrays(gl.POINTS, 0, decor.count);
      gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }

    gl.useProgram(programDynamic);
    setProjection(uDynamic);
    gl.uniform1f(uDynamic.uTime, timeSeconds);
    gl.uniform1f(uDynamic.uLit, state.lit ? 1 : 0);
    gl.uniform1f(uDynamic.uSmoke, state.smoke);
    gl.bindVertexArray(vaoDynamic);
    gl.drawArrays(gl.POINTS, 0, dynamic.count);

    gl.disable(gl.BLEND);

    // 2) 降采样两级：全 → 1/2 → 1/4
    gl.useProgram(programDown);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(uDown.uTex, 0);

    bindTarget(half);
    gl.bindTexture(gl.TEXTURE_2D, scene.tex);
    gl.uniform2f(uDown.uTexel, 0.5 / scene.width, 0.5 / scene.height);
    drawFullscreen();

    bindTarget(quarterA);
    gl.bindTexture(gl.TEXTURE_2D, half.tex);
    gl.uniform2f(uDown.uTexel, 0.5 / half.width, 0.5 / half.height);
    drawFullscreen();

    // 3) 可分离高斯模糊
    gl.useProgram(programBlur);
    gl.uniform1i(uBlur.uTex, 0);

    bindTarget(quarterB);
    gl.bindTexture(gl.TEXTURE_2D, quarterA.tex);
    gl.uniform2f(uBlur.uDir, 1 / quarterA.width, 0);
    drawFullscreen();

    bindTarget(quarterA);
    gl.bindTexture(gl.TEXTURE_2D, quarterB.tex);
    gl.uniform2f(uBlur.uDir, 0, 1 / quarterA.height);
    drawFullscreen();

    // 4) 场景 + 辉光 → 屏幕
    bindTarget(null);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(programComposite);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, scene.tex);
    gl.uniform1i(uComposite.uScene, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, quarterA.tex);
    gl.uniform1i(uComposite.uBloom, 1);
    gl.uniform1f(uComposite.uIntensity, 0.7);
    drawFullscreen();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(null);
  };

  resize();

  return {
    kind: "webgl",
    resize,
    render,
    dispose: () => {
      canvas.removeEventListener("webglcontextlost", onLost);
      canvas.removeEventListener("webglcontextrestored", onRestored);
      freeTarget(scene);
      freeTarget(half);
      freeTarget(quarterA);
      freeTarget(quarterB);
      gl.deleteVertexArray(vaoStatic);
      gl.deleteVertexArray(vaoDecor);
      gl.deleteVertexArray(vaoDynamic);
      gl.deleteVertexArray(vaoFullscreen);
      gl.deleteProgram(programStatic);
      gl.deleteProgram(programDynamic);
      gl.deleteProgram(programDown);
      gl.deleteProgram(programBlur);
      gl.deleteProgram(programComposite);
    },
  };
}

/**
 * Canvas 2D 降级：只在 WebGL2 不可用或上下文丢失时使用。
 *
 * 同一份点云，按 1/5 抽样以控制开销，颜色按量化档位合批填充。
 */
function createCanvas2DRenderer(
  canvas: HTMLCanvasElement,
  cloud: StaticCloud,
  decor: StaticCloud,
): CakeRenderer {
  const ctx = canvas.getContext("2d");
  let width = 1;
  let height = 1;
  let dpr = 1;

  const step = Math.max(1, Math.round(cloud.count / 9000));
  const picked: number[] = [];
  for (let i = 0; i < cloud.count; i += step) picked.push(i);

  const buckets = new Map<string, number[]>();
  const screen = new Float32Array(picked.length * 3);
  const sorted = new Float32Array(picked.length);

  const resize = () => {
    const rect = canvas.getBoundingClientRect();
    width = rect.width || 1;
    height = rect.height || 1;
    dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  const render = (timeSeconds: number, state: RenderState) => {
    if (!ctx) return;
    const cosY = Math.cos(state.rotY);
    const sinY = Math.sin(state.rotY);
    const cosX = Math.cos(state.rotX);
    const sinX = Math.sin(state.rotX);
    const fit = Math.min(width / 430, height / 370);
    const originX = width / 2;
    const originY = height * 0.58;

    buckets.clear();
    for (let k = 0; k < picked.length; k += 1) {
      const i = picked[k];
      const x = cloud.positions[i * 3];
      const y = cloud.positions[i * 3 + 1];
      const z = cloud.positions[i * 3 + 2];
      const dx = x * cosY - z * sinY;
      const dz = x * sinY + z * cosY;
      const dy = y * cosX - dz * sinX;
      const depth = y * sinX + dz * cosX;
      const scale = (520 / (520 + depth)) * fit;
      const size = cloud.misc[i * 4];
      const phase = cloud.misc[i * 4 + 1];
      const emit = cloud.misc[i * 4 + 2];
      const twinkle = cloud.misc[i * 4 + 3];

      // 与着色器一致的明暗与景深
      const nx = cloud.normals[i * 3] * cosY - cloud.normals[i * 3 + 2] * sinY;
      const nz = cloud.normals[i * 3] * sinY + cloud.normals[i * 3 + 2] * cosY;
      const ny = cloud.normals[i * 3 + 1] * cosX - nz * sinX;
      const nd = cloud.normals[i * 3 + 1] * sinX + nz * cosX;
      const lambert = Math.max(0, nx * LIGHT[0] + ny * LIGHT[1] + nd * LIGHT[2]);
      const shade = (0.3 + 0.95 * lambert) * (1 - emit) + emit;
      const fog = Math.min(1, Math.max(0.3, 1 - (depth + 190) / 540));
      const tw = 1 - twinkle * (0.5 - 0.5 * Math.sin(timeSeconds * 2.1 + phase));

      const sx = originX + dx * scale;
      const sy = originY - dy * scale;
      const radius = Math.max(0.55, size * scale * 0.58);
      screen[k * 3] = sx;
      screen[k * 3 + 1] = sy;
      screen[k * 3 + 2] = radius;
      sorted[k] = k;

      const r = Math.round(cloud.colors[i * 3] * shade * fog * tw * 255);
      const g = Math.round(cloud.colors[i * 3 + 1] * shade * fog * tw * 255);
      const b = Math.round(cloud.colors[i * 3 + 2] * shade * fog * tw * 255);
      const key = `${r >> 3},${g >> 3},${b >> 3}`;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = [];
        buckets.set(key, bucket);
      }
      bucket.push(k);
    }

    ctx.clearRect(0, 0, width, height);
    ctx.globalCompositeOperation = "lighter";
    for (const [key, bucket] of buckets) {
      const [r, g, b] = key.split(",").map((v) => Number(v) * 8 + 4);
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.beginPath();
      for (const k of bucket) {
        const radius = screen[k * 3 + 2];
        ctx.moveTo(screen[k * 3] + radius, screen[k * 3 + 1]);
        ctx.arc(screen[k * 3], screen[k * 3 + 1], radius, 0, Math.PI * 2);
      }
      ctx.fill();
    }

    // 装饰物用 source-over，才能压住蛋糕粒子
    if (decor.count > 0) {
      ctx.globalCompositeOperation = "source-over";
      for (let i = 0; i < decor.count; i += 2) {
        const shade = 0.55 + 0.45 * Math.max(0, decor.normals[i * 3 + 1]);
        ctx.fillStyle = `rgb(${Math.round(decor.colors[i * 3] * shade * 255)}, ${Math.round(decor.colors[i * 3 + 1] * shade * 255)}, ${Math.round(decor.colors[i * 3 + 2] * shade * 255)})`;
        ctx.beginPath();
        ctx.arc(screen[i * 3], screen[i * 3 + 1], Math.max(0.7, screen[i * 3 + 2]), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalCompositeOperation = "lighter";
    }

    // 火焰与烟：与着色器同一套运动公式的 CPU 版本，保证降级后功能不缺
    const project = (x: number, y: number, z: number) => {
      const dx = x * cosY - z * sinY;
      const dz = x * sinY + z * cosY;
      const dy = y * cosX - dz * sinX;
      const depth = y * sinX + dz * cosX;
      const scale = (520 / (520 + depth)) * fit;
      return { x: originX + dx * scale, y: originY - dy * scale, scale };
    };
    const fract = (v: number) => v - Math.floor(v);
    const smooth = (a: number, b: number, v: number) => {
      const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
      return t * t * (3 - 2 * t);
    };

    CANDLES.forEach(([cx, cz], index) => {
      for (let i = 0; i < 26; i += 1) {
        const seed = fract(Math.sin((index * 31 + i) * 12.9898) * 43758.5453);
        if (state.lit) {
          const life = fract(timeSeconds * (0.8 + seed * 0.4) + seed * 7);
          const spread = 7.4 * (1 - Math.pow(life, 0.65)) + 0.5;
          const swirl = Math.sin(timeSeconds * 6.5 + seed * 41 + life * 5) * spread * 0.5;
          const jitter = (fract(seed * 91.7) - 0.5) * spread * 0.9;
          const p = project(cx + swirl + jitter, 106 + life * 34, cz - jitter * 0.6);
          const alpha = smooth(0, 0.08, life) * (1 - smooth(0.45, 1, life)) * 0.9;
          if (alpha <= 0.01) continue;
          const radius = Math.max(0.8, (2.6 - 1.8 * life) * p.scale);
          ctx.fillStyle = `rgba(255, ${Math.round(255 * (0.72 - 0.52 * life))}, ${Math.round(255 * (0.26 - 0.24 * life))}, ${alpha})`;
          ctx.beginPath();
          ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
          ctx.fill();
        } else if (state.smoke > 0.01) {
          const life = fract(timeSeconds * 0.2 + seed);
          const drift = Math.sin(timeSeconds * 0.85 + seed * 20 + life * 4) * (3 + life * 15);
          const p = project(cx + drift, 106 + life * 82, cz + drift * 0.6);
          const alpha = smooth(0, 0.14, life) * (1 - life) * 0.2 * state.smoke;
          if (alpha <= 0.01) continue;
          const radius = Math.max(0.8, (1.3 + 2.3 * life) * p.scale);
          ctx.fillStyle = `rgba(178, 201, 214, ${alpha})`;
          ctx.beginPath();
          ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    });

  };

  resize();

  return {
    kind: "canvas2d",
    resize,
    render,
    dispose: () => undefined,
  };
}

export function createCakeRenderer(
  canvas: HTMLCanvasElement,
  cloud: StaticCloud,
  decor: StaticCloud,
  dynamic: DynamicCloud,
): CakeRenderer {
  // 降级路径必须先探测再决定：WebGL 失败后 canvas 已被绑定 2d 上下文就换不回来了，
  // 所以用一张临时 canvas 探测。
  let webgl: CakeRenderer | null = null;
  try {
    const probe = document.createElement("canvas");
    const gl = probe.getContext("webgl2");
    if (gl) {
      const lose = gl.getExtension("WEBGL_lose_context");
      lose?.loseContext();
      webgl = createWebGLRenderer(canvas, cloud, decor, dynamic);
    }
  } catch {
    webgl = null;
  }
  return webgl ?? createCanvas2DRenderer(canvas, cloud, decor);
}
