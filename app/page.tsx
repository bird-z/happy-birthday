"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { Fireworks } from "./cake/fireworks";
import { createFireworksRenderer } from "./cake/fireworks-renderer";
import { buildCake, buildDecor, buildDynamic } from "./cake/particles";
import { createCakeRenderer } from "./cake/renderer";
import { SITE, withName } from "./site";

/**
 * 音乐高潮起点（秒）。1:22 = 82s。
 *
 * 能量分析参考：82s 处是 79s 高峰后的短暂回落，83s 起重新走高（87~92）；
 * 82s 起的 40 秒窗口平均能量 77。另一处更响的段落是 139s 起（平均 82，147s 达到峰值 97），
 * 想换的话把这里改成 139 即可。
 */
const MUSIC_HIGHLIGHT = 82;
const MUSIC_VOLUME_IDLE = 0.42;
const MUSIC_VOLUME_HIGHLIGHT = 0.85;

/**
 * 烟花密度的视口基准：390×844，手机竖屏的逻辑分辨率。
 *
 * 礼花是按 CSS 像素模拟的：一朵牡丹炸开直径约 330px，在手机上几乎占满屏宽，
 * 到 1440px 桌面只剩 23%，单位面积密度掉到约 1/4，看上去就「稀」。
 * 所以按视口面积开方算一个密度系数，发数与单发规模随之放大。
 * 手机端 density = 1，观感与原来完全一致。
 */
const REFERENCE_VIEWPORT_AREA = 390 * 844;

function viewportDensity(): number {
  if (typeof window === "undefined") return 1;
  const area = window.innerWidth * window.innerHeight;
  // 上限 2.6：1440×900 需 1.98、1920×1080 需 2.51，上限压在 1.8 会把这个差额吃掉
  return Math.max(1, Math.min(2.6, Math.sqrt(area / REFERENCE_VIEWPORT_AREA)));
}

// 点云只构建一次：渲染器与页脚共用，模块级求值在服务端也只跑一遍
const CLOUD = buildCake(SITE.particleSeed);
const DECOR = buildDecor(SITE.particleSeed);
const DYNAMIC = buildDynamic();
const PARTICLE_COUNT_LABEL = CLOUD.count.toLocaleString("en-US");

type MicState = "idle" | "requesting" | "calibrating" | "listening" | "denied" | "unsupported";

// 标题按字母上色：柔和的糖果色，不用渐变和发光——渐变文字是「AI 生成感」最典型的特征
const TITLE_COLORS = ["#ff9d8a", "#ffb86b", "#ffd76a", "#8fe0a4", "#6fc4f2", "#b59bf0", "#ff9ecb"];

function Colored({ text }: { text: string }) {
  return (
    <>
      {[...text].map((ch, i) => (
        <span key={`${ch}-${i}`} style={{ color: TITLE_COLORS[i % TITLE_COLORS.length] }}>
          {ch}
        </span>
      ))}
    </>
  );
}

export default function Home() {
  const cakeRef = useRef<HTMLCanvasElement>(null);
  const fireworksCanvasRef = useRef<HTMLCanvasElement>(null);
  const fireworksRef = useRef<Fireworks | null>(null);
  // 初始视角略微俯视：平视时顶面被压成一条窄带，看不出蛋糕的体积
  const rotation = useRef({ x: -0.3, y: -0.35 });
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const candlesLit = useRef(true);
  const celebrated = useRef(false);
  const blowAt = useRef(0);
  const extinguish = useRef<() => void>(() => undefined);
  const musicRef = useRef<{ audio: HTMLAudioElement; ctx: AudioContext; analyser: AnalyserNode } | null>(null);
  const beatRef = useRef({ avg: 0.3, last: 0, bins: new Uint8Array(512) });
  const micStream = useRef<MediaStream | null>(null);
  const audioContext = useRef<AudioContext | null>(null);
  const micFrame = useRef(0);
  // 视口烟花密度：1 = 手机基准，桌面按面积放大。resize 时更新，draw 与齐射实时读取
  const densityRef = useRef(1);

  const [celebrating, setCelebrating] = useState(false);
  const [micState, setMicState] = useState<MicState>("idle");
  const [level, setLevel] = useState(0);

  const releaseMic = useCallback(() => {
    window.cancelAnimationFrame(micFrame.current);
    micStream.current?.getTracks().forEach((track) => track.stop());
    micStream.current = null;
    if (audioContext.current && audioContext.current.state !== "closed") {
      audioContext.current.close();
    }
    audioContext.current = null;
  }, []);

  // 音乐常驻：页面打开就尝试播放。浏览器自动播放策略会拦截，
  // 被拦截时等第一次任意交互（点击 / 按键 / 触摸）再启动。
  useEffect(() => {
    // 分享链接必须带 sharecode 才能访问，否则 /api/music 返回 403「链接不完整」；
    // 所以音频 URL 要继承页面的查询参数。本地没有这个限制，测不出来。
    const audio = new Audio(`/api/music${window.location.search}`);
    audio.volume = MUSIC_VOLUME_IDLE;
    audio.loop = true;
    audio.preload = "auto";
    const ctx = new AudioContext();
    const source = ctx.createMediaElementSource(audio);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.55;
    source.connect(analyser);
    analyser.connect(ctx.destination);
    musicRef.current = { audio, ctx, analyser };

    const start = () => {
      void ctx.resume();
      return audio.play();
    };
    start().catch(() => {
      const unlock = () => {
        void start();
        window.removeEventListener("pointerdown", unlock);
        window.removeEventListener("keydown", unlock);
        window.removeEventListener("touchstart", unlock);
      };
      window.addEventListener("pointerdown", unlock);
      window.addEventListener("keydown", unlock);
      window.addEventListener("touchstart", unlock);
    });

    return () => {
      audio.pause();
      void ctx.close();
      musicRef.current = null;
    };
  }, []);

  const blowOut = useCallback(() => {
    if (celebrated.current) return;
    celebrated.current = true;
    candlesLit.current = false;
    blowAt.current = performance.now();
    setCelebrating(true);
    setMicState("idle");
    setLevel(0);
    releaseMic();
    // 吹灭即高潮：音乐跳到能量峰值段并加大音量，烟花交给跟拍
    const music = musicRef.current;
    if (music) {
      music.audio.currentTime = MUSIC_HIGHLIGHT;
      music.audio.volume = MUSIC_VOLUME_HIGHLIGHT;
      void music.ctx.resume();
      void music.audio.play();
    }
    // 开场齐射：吹灭这一下就是高潮的视觉起点。
    // 发数按视口密度放大——宽屏上 7 发铺不满，桌面约 11~12 发
    const volleyCount = Math.round(7 * Math.max(1, densityRef.current * 0.85));
    fireworksRef.current?.launchVolley(volleyCount, 1.25);
  }, [releaseMic]);

  extinguish.current = blowOut;

  const relight = useCallback(() => {
    releaseMic();
    // 音乐回到开头、音量降回背景档；取消还没发射的礼花，已在空中的自然落完
    const music = musicRef.current;
    if (music) {
      music.audio.currentTime = 0;
      music.audio.volume = MUSIC_VOLUME_IDLE;
    }
    fireworksRef.current?.cancel();
    celebrated.current = false;
    candlesLit.current = true;
    blowAt.current = 0;
    setCelebrating(false);
    setMicState("idle");
    setLevel(0);
  }, [releaseMic]);

  const startBreathDetection = useCallback(async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setMicState("unsupported");
      return;
    }
    releaseMic();
    setMicState("requesting");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { autoGainControl: false, echoCancellation: false, noiseSuppression: false },
      });
      const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) {
        stream.getTracks().forEach((track) => track.stop());
        setMicState("unsupported");
        return;
      }
      const ctx = new Ctx();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.2;
      source.connect(analyser);
      micStream.current = stream;
      audioContext.current = ctx;
      setMicState("calibrating");

      const buffer = new Uint8Array(analyser.fftSize);
      const samples: number[] = [];
      const startedAt = performance.now();
      let threshold = 0.075;
      let streak = 0;
      let calibrated = false;

      const tick = () => {
        analyser.getByteTimeDomainData(buffer);
        let energy = 0;
        let crossings = 0;
        for (let i = 0; i < buffer.length; i += 1) {
          const v = (buffer[i] - 128) / 128;
          energy += v * v;
          if (i > 0 && (buffer[i] - 128) * (buffer[i - 1] - 128) < 0) crossings += 1;
        }
        const rms = Math.sqrt(energy / buffer.length);
        const elapsed = performance.now() - startedAt;

        if (elapsed < 850) {
          samples.push(rms);
          setLevel(Math.min(0.35, elapsed / 2400));
        } else {
          if (!calibrated) {
            const noise = samples.reduce((sum, v) => sum + v, 0) / Math.max(1, samples.length);
            threshold = Math.max(0.055, noise * 3.4);
            calibrated = true;
            setMicState("listening");
          }
          const turbulent = crossings > 80;
          const ratio = rms / threshold;
          setLevel(Math.min(1, ratio));
          if (rms > threshold && turbulent) streak += 1;
          else streak = Math.max(0, streak - 2);
          if (streak >= 6) {
            extinguish.current();
            return;
          }
        }
        micFrame.current = window.requestAnimationFrame(tick);
      };
      tick();
    } catch {
      setMicState("denied");
      releaseMic();
    }
  }, [releaseMic]);

  useEffect(() => () => releaseMic(), [releaseMic]);

  // ---- 蛋糕：WebGL 点精灵渲染，拖拽与自转逻辑不变 ----
  useEffect(() => {
    const canvas = cakeRef.current;
    if (!canvas) return;

    const renderer = createCakeRenderer(canvas, CLOUD, DECOR, DYNAMIC);
    densityRef.current = viewportDensity();
    const fireworks = new Fireworks();
    fireworks.resize(window.innerWidth, window.innerHeight);
    fireworksRef.current = fireworks;
    // 烟花铺满整个视口，必须用独立的全屏画布：蛋糕画布只占页面中间一格
    const fireworksCanvas = fireworksCanvasRef.current;
    const fireworksRenderer = fireworksCanvas ? createFireworksRenderer(fireworksCanvas) : null;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    let last = performance.now();
    let paused = false;

    const draw = (time: number) => {
      const delta = Math.min(32, time - last);
      last = time;
      if (!paused && !reducedMotion.matches) {
        rotation.current.y += delta * 0.00017;
      }
      const smoke = blowAt.current ? Math.max(0, 1 - (time - blowAt.current) / 5200) : 0;
      // 传真实时间步长，物理与帧率解耦
      // 跟拍：取低频能量（鼓点），在上升沿触发单发礼花
      const music = musicRef.current;
      if (celebrated.current && music && !music.audio.paused && !music.audio.ended) {
        const beat = beatRef.current;
        music.analyser.getByteFrequencyData(beat.bins);
        // 取 43Hz ~ 1.7kHz：只看低频鼓点的话，人声和旋律段落能量平稳、永远不触发，
        // 烟花会在间奏处整段消失。
        let energy = 0;
        for (let i = 1; i < 40; i += 1) energy += beat.bins[i];
        energy /= 39 * 255;
        // 用「当前能量 / 近期滑动平均」判定节拍：绝对上升沿在能量平稳时几乎不触发，
        // 比值法能自适应不同配器和响度。
        beat.avg = beat.avg * 0.9 + energy * 0.1;
        const ratio = energy / Math.max(0.05, beat.avg);
        // 吹灭后头 3 秒是齐射余波，最密最大；之后一直保持这个密度，
        // 不再随时间降档——音乐是循环播放的，烟花也应该一直跟下去。
        const since = time - blowAt.current;
        // 视口密度：宽屏按比例缩短冷却，同屏发数才跟得上屏幕面积
        const density = densityRef.current;
        // 冷却下限 165ms：再密就会叠成一团糊光，背景光雨也会压住蛋糕
        const cooldown = Math.max(165, (since < 3000 ? 230 : 340) / density);
        const scale = (since < 3000 ? 1.2 : 1.0) * (1 + (density - 1) * 0.14);
        if (ratio > 1.1 && energy > 0.16 && time - beat.last > cooldown) {
          beat.last = time;
          fireworks.launchOne(Math.min(1, energy), scale);
        } else if (time - beat.last > 1500 / density) {
          // 保底：能量平稳的段落按密度缩短补发间隔，保证烟花不中断
          beat.last = time;
          fireworks.launchOne(0.45, 0.8 * (1 + (density - 1) * 0.12));
        }
      }

      fireworks.update(delta / 1000, time / 1000);
      renderer.render(time / 1000, {
        rotX: rotation.current.x,
        rotY: rotation.current.y,
        lit: candlesLit.current,
        smoke,
      });
      fireworksRenderer?.render(fireworks);
      frame = window.requestAnimationFrame(draw);
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        window.cancelAnimationFrame(frame);
        frame = 0;
      } else if (frame === 0) {
        last = performance.now();
        frame = window.requestAnimationFrame(draw);
      }
    };

    const onPointerDown = (event: PointerEvent) => {
      paused = true;
      drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
      canvas.setPointerCapture(event.pointerId);
      canvas.classList.add("is-dragging");
    };

    const onPointerMove = (event: PointerEvent) => {
      const state = drag.current;
      if (!state || state.id !== event.pointerId) return;
      rotation.current.y += (event.clientX - state.x) * 0.009;
      rotation.current.x = Math.max(-0.48, Math.min(0.34, rotation.current.x + (event.clientY - state.y) * 0.006));
      state.x = event.clientX;
      state.y = event.clientY;
    };

    const onPointerUp = (event: PointerEvent) => {
      if (drag.current?.id !== event.pointerId) return;
      paused = false;
      drag.current = null;
      canvas.classList.remove("is-dragging");
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    };

    const onResize = () => {
      renderer.resize();
      densityRef.current = viewportDensity();
      fireworks.resize(window.innerWidth, window.innerHeight);
      fireworksRenderer?.resize();
    };

    window.addEventListener("resize", onResize);
    document.addEventListener("visibilitychange", onVisibilityChange);
    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointercancel", onPointerUp);

    renderer.resize();
    frame = window.requestAnimationFrame(draw);

    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerUp);
      fireworksRef.current = null;
      fireworks.dispose();
      fireworksRenderer?.dispose();
      renderer.dispose();
    };
  }, []);

  const STATUS_TEXT: Record<MicState, string> = {
    idle: "点亮蜡烛 · 等你许愿",
    requesting: "正在请求麦克风权限…",
    calibrating: "正在听一听周围的声音…",
    listening: "现在，对着麦克风轻轻吹气",
    denied: "没有获得麦克风权限，可以点击吹灭",
    unsupported: "当前浏览器不支持吹气识别，可以点击吹灭",
  };
  const statusText = STATUS_TEXT[micState];

  return (
    <main className={`birthday-experience ${celebrating ? "is-celebrated" : ""}`}>
      <canvas ref={fireworksCanvasRef} className="fireworks-layer" aria-hidden="true" />
      <div className="star-noise" aria-hidden="true" />
      <div className="blue-halo" aria-hidden="true" />

      <header className="site-header">
        <div className="tiny-mark">
          <i /> {SITE.imprint}
        </div>
        <div className="edition">{SITE.edition}</div>
      </header>

      <section className="birthday-hero" aria-live="polite">
        <div className="title-lockup">
          <p className="micro-kicker">A SMALL UNIVERSE MADE FOR YOU</p>
          <h1>
            <span>
              <Colored text={celebrating ? "Wish Came" : "Happy"} />
            </span>
            <span>
              <Colored text={celebrating ? "True!" : "Birthday!"} />
            </span>
          </h1>
          <p className="for-name">
            FOR <strong>{SITE.name}</strong>
          </p>
        </div>

        <div className="cake-stage">
          <div className="cake-orbit cake-orbit-one" aria-hidden="true" />
          <div className="cake-orbit cake-orbit-two" aria-hidden="true" />
          <canvas
            ref={cakeRef}
            className="cake-canvas"
            role="img"
            aria-label="可以拖动旋转的冰蓝色三维粒子蛋糕，顶部点亮了五支蜡烛"
          />
          <div className="rotation-hint">
            <span>↔</span> 拖动蛋糕 · 360° 旋转
          </div>
        </div>

        <div className="wish-panel">
          {celebrating ? (
            <div className="celebration-message">
              <p>HAPPY BIRTHDAY, {SITE.name}</p>
              <h2>
                {SITE.wishLines[0]}
                <br />
                {SITE.wishLines[1]}
              </h2>
              <button type="button" className="primary-action" onClick={relight}>
                重新点亮蜡烛
              </button>
            </div>
          ) : (
            <>
              <p className="wish-line">闭上眼睛，许一个愿。</p>
              <div className="mic-status" data-state={micState}>
                <span className="status-dot" />
                <span>{statusText}</span>
                {(micState === "listening" || micState === "calibrating") && (
                  <span className="level-track" aria-hidden="true">
                    <i style={{ transform: `scaleX(${Math.max(0.04, level)})` }} />
                  </span>
                )}
              </div>
              <div className="action-row">
                <button
                  type="button"
                  className="primary-action"
                  onClick={startBreathDetection}
                  disabled={micState === "requesting" || micState === "calibrating" || micState === "listening"}
                >
                  {micState === "listening" ? "正在听你吹气" : "开启吹气感应"}
                </button>
                <button type="button" className="text-action" onClick={blowOut}>
                  直接吹灭
                </button>
              </div>
            </>
          )}
        </div>
      </section>

      <footer className="site-footer">
        <span>{PARTICLE_COUNT_LABEL} 粒微光</span>
        <span>{withName(SITE.footerNote)}</span>
      </footer>
    </main>
  );
}
