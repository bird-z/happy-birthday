/**
 * 蛋糕渲染用的 GLSL。
 *
 * 三套程序：
 * - STATIC：蛋糕点云。顶点里做旋转、透视、lambert 明暗、景深、闪烁；片元里画软光斑。
 * - DYNAMIC：火焰与烟。位置不存固定值，按 time 在顶点着色器里推算，CPU 每帧零更新。
 * - 后期：降采样、可分离高斯模糊、合成。
 */

/** 三维旋转与透视投影的公共部分 */
const PROJECTION = /* glsl */ `
uniform mat3 uRot;
uniform vec2 uView;
uniform float uDpr;
uniform float uBaseY;

vec4 project(vec3 local, float pointSize) {
  vec3 p = uRot * local;
  float perspective = 520.0 / (520.0 + p.z);
  float fit = min(uView.x / 430.0, uView.y / 370.0);
  float scale = perspective * fit;
  vec2 screen = vec2(uView.x * 0.5 + p.x * scale, uBaseY - p.y * scale);
  gl_Position = vec4(screen.x / uView.x * 2.0 - 1.0, 1.0 - screen.y / uView.y * 2.0, 0.0, 1.0);
  gl_PointSize = max(1.0, pointSize * scale * uDpr);
  return vec4(p, scale);
}
`;

export const STATIC_VS = /* glsl */ `#version 300 es
precision highp float;

layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec3 aColor;
layout(location = 3) in vec4 aMisc; // 尺寸、闪烁相位、自发光、闪烁幅度

uniform float uTime;
uniform vec3 uLight;
uniform vec3 uCandle[5];
uniform float uLit;
${PROJECTION}

out vec3 vColor;

void main() {
  float size = aMisc.x * 0.58;
  // 点精灵直径要留出光晕的余量，但不宜过大：点云密度是旧版的 8 倍，
  // 光晕半径每加一点，重叠叠加的亮度就成倍上涨。
  vec4 pr = project(aPos, size * 3.0);
  float depth = pr.z;

  // lambert 明暗：让蛋糕出现受光面与背光面，而不是整块均匀发光。
  // 浮尘的法线是零向量，normalize 会得到 NaN，写进 8 位目标后变成黑色团块，必须先判长度。
  vec3 n = uRot * aNormal;
  float nLen = length(n);
  float lambert = nLen > 0.001 ? max(dot(n / nLen, normalize(uLight)), 0.0) : 1.0;
  float shade = mix(0.28, 1.3, lambert);
  shade = mix(shade, 1.0, aMisc.z); // 自发光粒子不吃明暗

  // 景深：只压暗远处的粒子。蛋糕中心必须保持全亮，
  // 旧公式在 depth=0 时就只剩 0.65，会把蜡烛和顶面一起压灰。
  float fog = clamp(1.0 - max(depth - 70.0, 0.0) / 430.0, 0.35, 1.0);

  float twinkle = 1.0 - aMisc.w * (0.5 - 0.5 * sin(uTime * 2.1 + aMisc.y));

  // 烛光：点燃时五支蜡烛的暖光打在附近粒子上，吹灭后随 uLit 一起消失。
  // 用模型空间的法线与位置，所以明暗不随蛋糕旋转而跳变。
  vec3 nModel = nLen > 0.001 ? aNormal / length(aNormal) : vec3(0.0, 1.0, 0.0);
  vec3 warm = vec3(0.0);
  for (int i = 0; i < 5; i += 1) {
    vec3 d = uCandle[i] - aPos;
    float dist2 = dot(d, d);
    float att = 1.0 / (1.0 + dist2 * 0.006);
    float ndl = max(dot(nModel, normalize(d)), 0.0) * 0.65 + 0.35;
    warm += vec3(1.0, 0.64, 0.3) * att * ndl;
  }

  vColor = (aColor * shade * fog + aColor * warm * uLit * 0.55) * twinkle;
}
`;

export const STATIC_FS = /* glsl */ `#version 300 es
precision highp float;

in vec3 vColor;
out vec4 outColor;

void main() {
  vec2 d = gl_PointCoord * 2.0 - 1.0;
  float r = length(d);
  if (r > 1.0) discard;
  // 亮核 + 衰减光晕：每个粒子自带柔光，不再依赖 shadowBlur。
  // 单粒子强度必须压低——加法混合下密集处会叠加，一个像素可能被几十颗粒子覆盖。
  float core = smoothstep(0.5, 0.0, r);
  float halo = pow(1.0 - r, 2.2);
  float a = core * 0.5 + halo * 0.24;
  outColor = vec4(vColor * a, a);
}
`;

export const DYNAMIC_VS = /* glsl */ `#version 300 es
precision highp float;

layout(location = 0) in vec4 aSeed; // 基点 x、基点 z、随机种子、类型

uniform float uTime;
uniform float uLit;        // 1 = 点燃
uniform float uSmoke;      // 吹灭后的烟强度 0..1
${PROJECTION}

out vec3 vColor;
out float vSoft;

void main() {
  float seed = aSeed.z;
  vec3 local;
  float size;
  vec3 col;
  float alpha;

  if (aSeed.w < 0.5) {
    // 火焰：底部最宽、中段略收、顶端收尖，带横向摆动
    float life = fract(uTime * (0.8 + seed * 0.4) + seed * 7.0);
    float spread = mix(7.4, 0.5, pow(life, 0.65));
    float swirlA = sin(uTime * 6.5 + seed * 41.0 + life * 5.0) * spread * 0.5;
    float swirlB = cos(uTime * 5.1 + seed * 29.0) * spread * 0.4;
    // 每个粒子再带一点固定偏移，避免排成一条线
    float jitter = (fract(seed * 91.7) - 0.5) * spread * 0.9;
    local = vec3(aSeed.x + swirlA + jitter, 106.0 + life * 34.0, aSeed.y + swirlB - jitter * 0.6);
    size = mix(2.6, 0.8, life);
    // 焰心暖黄 → 外焰橙红
    col = mix(vec3(1.0, 0.72, 0.26), vec3(1.0, 0.2, 0.02), smoothstep(0.0, 0.6, life));
    alpha = smoothstep(0.0, 0.08, life) * (1.0 - smoothstep(0.45, 1.0, life)) * uLit * 0.9;
    vSoft = 0.35;
  } else if (aSeed.w > 1.5) {
    // 糖粉：从上方缓缓飘落并横向漂移，循环复用同一批种子
    float life = fract(uTime * 0.055 + seed);
    float drift = sin(uTime * 0.6 + seed * 30.0 + life * 5.0) * 24.0;
    local = vec3(aSeed.x + drift, 130.0 - life * 300.0, aSeed.y + drift * 0.5);
    size = 0.8 + seed * 0.9;
    col = vec3(1.0, 0.97, 0.92);
    alpha = smoothstep(0.0, 0.08, life) * (1.0 - smoothstep(0.75, 1.0, life)) * 0.5;
    vSoft = 0.0;
  } else {
    // 烟：缓慢上升并横向漂移
    float life = fract(uTime * 0.2 + seed);
    float drift = sin(uTime * 0.85 + seed * 20.0 + life * 4.0) * (3.0 + life * 15.0);
    local = vec3(aSeed.x + drift, 106.0 + life * 82.0, aSeed.y + drift * 0.6);
    size = mix(1.3, 3.6, life);
    col = vec3(0.7, 0.79, 0.84);
    alpha = smoothstep(0.0, 0.14, life) * (1.0 - life) * 0.2 * uSmoke;
    vSoft = 0.0;
  }

  project(local, size * 3.2);
  vColor = col * alpha;
}
`;

export const DYNAMIC_FS = /* glsl */ `#version 300 es
precision highp float;

in vec3 vColor;
in float vSoft;
out vec4 outColor;

void main() {
  vec2 d = gl_PointCoord * 2.0 - 1.0;
  float r = length(d);
  if (r > 1.0) discard;
  // 未点亮时的火焰、吹灭前的烟，rgb 为 0 但形状 alpha 仍在：
  // 不丢弃的话会输出 (0,0,0,a)，在 over 混合下变成一团遮挡背景的黑。
  if (vColor.r + vColor.g + vColor.b < 0.002) discard;
  // 火焰偏实、烟偏虚
  float a = mix(pow(1.0 - r, 1.6), smoothstep(0.5, 0.0, r) * 0.85 + pow(1.0 - r, 2.0) * 0.3, vSoft);
  outColor = vec4(vColor * a, a);
}
`;

export const FULLSCREEN_VS = /* glsl */ `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  // 用 gl_VertexID 生成覆盖全屏的三角形，不需要任何顶点缓冲
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

/**
 * 烟花：已经在屏幕空间，不需要三维投影与明暗。
 * 画进蛋糕的同一个 scene 目标，所以能和蛋糕一起吃 bloom。
 */
export const FIREWORK_VS = /* glsl */ `#version 300 es
precision highp float;

layout(location = 0) in vec4 aPosSize; // 屏幕 x、y、尺寸、不透明度
layout(location = 1) in vec3 aColor;

uniform vec2 uView;
uniform float uDpr;

out vec3 vColor;

void main() {
  gl_Position = vec4(aPosSize.x / uView.x * 2.0 - 1.0, 1.0 - aPosSize.y / uView.y * 2.0, 0.0, 1.0);
  gl_PointSize = max(1.0, aPosSize.z * uDpr * 3.4);
  vColor = aColor * aPosSize.w;
}
`;

export const FIREWORK_FS = /* glsl */ `#version 300 es
precision highp float;

in vec3 vColor;
out vec4 outColor;

void main() {
  vec2 d = gl_PointCoord * 2.0 - 1.0;
  float r = length(d);
  if (r > 1.0) discard;
  // 完全透明的拖尾点要丢掉，否则会输出 (0,0,0,a) 变成黑点
  if (vColor.r + vColor.g + vColor.b < 0.002) discard;
  float core = smoothstep(0.5, 0.0, r);
  float halo = pow(1.0 - r, 2.2);
  float a = core * 0.6 + halo * 0.28;
  outColor = vec4(vColor * a, a);
}
`;

export const DOWN_FS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uTexel;
out vec4 outColor;
void main() {
  // 4 个采样点做盒式降采样，同时压掉闪烁噪点
  vec4 s = texture(uTex, vUv + uTexel * vec2(-1.0, -1.0))
         + texture(uTex, vUv + uTexel * vec2(1.0, -1.0))
         + texture(uTex, vUv + uTexel * vec2(-1.0, 1.0))
         + texture(uTex, vUv + uTexel * vec2(1.0, 1.0));
  outColor = s * 0.25;
}
`;

export const BLUR_FS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uDir;
out vec4 outColor;
void main() {
  // 9-tap 可分离高斯
  vec4 sum = texture(uTex, vUv) * 0.2270270270;
  sum += (texture(uTex, vUv + uDir * 1.3846153846) + texture(uTex, vUv - uDir * 1.3846153846)) * 0.3162162162;
  sum += (texture(uTex, vUv + uDir * 3.2307692308) + texture(uTex, vUv - uDir * 3.2307692308)) * 0.0702702703;
  outColor = sum;
}
`;

export const COMPOSITE_FS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uScene;
uniform sampler2D uBloom;
uniform float uIntensity;
out vec4 outColor;
void main() {
  vec4 scene = texture(uScene, vUv);
  vec4 bloom = texture(uBloom, vUv);
  // alpha 跟着场景与辉光一起累积，保证 premultiplied 约束成立；
  // 辉光对 alpha 的贡献取一半，避免蛋糕周围的页面星点被整片盖掉。
  float a = clamp(scene.a + bloom.a * uIntensity * 0.5, 0.0, 1.0);
  outColor = vec4(scene.rgb + bloom.rgb * uIntensity, a);
}
`;
