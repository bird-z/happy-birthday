/**
 * 烟花渲染器：独立的全屏 WebGL 画布。
 *
 * 为什么不和蛋糕共用画布：烟花是窗口坐标、要铺满整个视口，而蛋糕画布只占页面中间一格，
 * 混用会把烟花压缩进蛋糕那一小格里。所以这里单独开一个 context 和一套 bloom。
 *
 * 画布透明，粒子用加法混合，辉光走 FBO 降采样 + 高斯模糊；不再有任何 shadowBlur。
 */

import { type Fireworks, MAX_POINTS } from "./fireworks";
import {
  BLUR_FS,
  COMPOSITE_FS,
  DOWN_FS,
  FIREWORK_FS,
  FIREWORK_VS,
  FULLSCREEN_VS,
} from "./shaders";

export type FireworksRenderer = {
  kind: "webgl" | "canvas2d";
  resize: () => void;
  render: (fireworks: Fireworks) => void;
  dispose: () => void;
};

type Target = { fbo: WebGLFramebuffer; tex: WebGLTexture; width: number; height: number };

function createWebGL(canvas: HTMLCanvasElement): FireworksRenderer | null {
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
      console.warn("[fireworks] shader compile failed:", gl.getShaderInfoLog(shader));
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
      console.warn("[fireworks] program link failed:", gl.getProgramInfoLog(program));
      gl.deleteProgram(program);
      return null;
    }
    return program;
  };

  const programPoints = link(FIREWORK_VS, FIREWORK_FS);
  const programDown = link(FULLSCREEN_VS, DOWN_FS);
  const programBlur = link(FULLSCREEN_VS, BLUR_FS);
  const programComposite = link(FULLSCREEN_VS, COMPOSITE_FS);
  if (!programPoints || !programDown || !programBlur || !programComposite) return null;

  const uniformsOf = (program: WebGLProgram, names: string[]) => {
    const map: Record<string, WebGLUniformLocation | null> = {};
    for (const name of names) map[name] = gl.getUniformLocation(program, name);
    return map;
  };
  const uPoints = uniformsOf(programPoints, ["uView", "uDpr"]);
  const uDown = uniformsOf(programDown, ["uTex", "uTexel"]);
  const uBlur = uniformsOf(programBlur, ["uTex", "uDir"]);
  const uComposite = uniformsOf(programComposite, ["uScene", "uBloom", "uIntensity"]);

  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const bufPos = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, bufPos);
  gl.bufferData(gl.ARRAY_BUFFER, MAX_POINTS * 16, gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
  const bufColor = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, bufColor);
  gl.bufferData(gl.ARRAY_BUFFER, MAX_POINTS * 12, gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
  const vaoFullscreen = gl.createVertexArray();
  gl.bindVertexArray(null);

  const makeTarget = (width: number, height: number): Target | null => {
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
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
    scene = makeTarget(deviceWidth, deviceHeight);
    half = makeTarget(Math.max(1, deviceWidth >> 1), Math.max(1, deviceHeight >> 1));
    quarterA = makeTarget(Math.max(1, deviceWidth >> 2), Math.max(1, deviceHeight >> 2));
    quarterB = makeTarget(Math.max(1, deviceWidth >> 2), Math.max(1, deviceHeight >> 2));
    if (!scene || !half || !quarterA || !quarterB) {
      freeTarget(scene);
      freeTarget(half);
      freeTarget(quarterA);
      freeTarget(quarterB);
      scene = half = quarterA = quarterB = null;
    }
  };

  const resize = () => {
    width = window.innerWidth;
    height = window.innerHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const deviceWidth = Math.max(1, Math.round(width * dpr));
    const deviceHeight = Math.max(1, Math.round(height * dpr));
    if (canvas.width !== deviceWidth || canvas.height !== deviceHeight) {
      canvas.width = deviceWidth;
      canvas.height = deviceHeight;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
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

  const bindTarget = (target: Target | null) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
    gl.viewport(0, 0, target ? target.width : canvas.width, target ? target.height : canvas.height);
  };
  const drawFullscreen = () => {
    gl.bindVertexArray(vaoFullscreen);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  const render = (fireworks: Fireworks) => {
    if (lost || !scene || !half || !quarterA || !quarterB) return;
    const count = fireworks.outCount;

    bindTarget(scene);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    if (count > 0) {
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(programPoints);
      gl.uniform2f(uPoints.uView, width, height);
      gl.uniform1f(uPoints.uDpr, dpr);
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, bufPos);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, fireworks.outPosSize, 0, count * 4);
      gl.bindBuffer(gl.ARRAY_BUFFER, bufColor);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, fireworks.outColor, 0, count * 3);
      gl.drawArrays(gl.POINTS, 0, count);
      gl.disable(gl.BLEND);
    }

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
    gl.uniform1f(uComposite.uIntensity, 1.5);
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
      gl.deleteVertexArray(vao);
      gl.deleteVertexArray(vaoFullscreen);
      gl.deleteBuffer(bufPos);
      gl.deleteBuffer(bufColor);
      gl.deleteProgram(programPoints);
      gl.deleteProgram(programDown);
      gl.deleteProgram(programBlur);
      gl.deleteProgram(programComposite);
    },
  };
}

function createCanvas2D(canvas: HTMLCanvasElement): FireworksRenderer {
  const ctx = canvas.getContext("2d");
  let width = 1;
  let height = 1;

  const resize = () => {
    width = window.innerWidth;
    height = window.innerHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  const render = (fireworks: Fireworks) => {
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);
    if (fireworks.outCount === 0) return;
    ctx.globalCompositeOperation = "lighter";
    const posSize = fireworks.outPosSize;
    const color = fireworks.outColor;
    // 降级路径逐点绘制，按 1/3 抽样控制开销
    for (let i = 0; i < fireworks.outCount; i += 3) {
      const o = i * 4;
      const alpha = posSize[o + 3];
      if (alpha < 0.03) continue;
      const c = i * 3;
      ctx.fillStyle = `rgba(${Math.round(color[c] * 255)}, ${Math.round(color[c + 1] * 255)}, ${Math.round(color[c + 2] * 255)}, ${alpha})`;
      ctx.beginPath();
      ctx.arc(posSize[o], posSize[o + 1], Math.max(0.6, posSize[o + 2]), 0, Math.PI * 2);
      ctx.fill();
    }
  };

  resize();

  return { kind: "canvas2d", resize, render, dispose: () => undefined };
}

export function createFireworksRenderer(canvas: HTMLCanvasElement): FireworksRenderer {
  let webgl: FireworksRenderer | null = null;
  try {
    const probe = document.createElement("canvas");
    const gl = probe.getContext("webgl2");
    if (gl) {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
      webgl = createWebGL(canvas);
    }
  } catch {
    webgl = null;
  }
  return webgl ?? createCanvas2D(canvas);
}
