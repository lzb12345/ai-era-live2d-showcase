(() => {
  "use strict";

  const CHARACTERS = window.AI_CHARACTERS || [];
  const GROUPS = window.AI_GROUPS || [];
  const CHAR_BY_ID = new Map(CHARACTERS.map((c) => [c.id, c]));
  const FACTIONS = ["全部", ...new Set(CHARACTERS.map(c => c.faction))];
  const portrait = c => window.AI_RIGS?.[c.id]?.cutout || c.image;
  function artURL(c, full = false) {
    const src = full ? c.image : portrait(c);
    return src.startsWith("data:") ? src : encodeURI(src);
  }
  function setArt(img, c, onFailure) {
    const choices = [artURL(c), artURL(c, true)];
    img.onerror = () => {
      if (img.getAttribute("src") !== choices[1]) img.src = choices[1];
      else { img.onerror = null; onFailure?.(); }
    };
    img.src = choices[0];
  }
  const ids = GROUPS.flatMap(g => g.members);
  if (CHAR_BY_ID.size !== CHARACTERS.length || new Set(ids).size !== CHARACTERS.length ||
      ids.length !== CHARACTERS.length || GROUPS.some(g => g.members.some(id => CHAR_BY_ID.get(id)?.faction !== g.faction))) {
    document.body.textContent = "人物资料与海报站位不一致，请检查角色文件。";
    return;
  }

  // 损坏或不可写的键保留原值，其他键仍可正常保存。
  const store = (() => {
    const temporary = new Map();
    const keys = {
      cards: "ai_cyber_cards_v1", affinity: "ai_live2d_affinity_v1",
      heard: "ai_voice_heard_cast3", enabled: "ai_voice_enabled", volume: "ai_voice_volume", idle: "ai_voice_idle",
    };
    const defaults = { cards: "[]", affinity: "{}", heard: "", enabled: "1", volume: "0.92", idle: "1" };
    const field = key => Object.keys(keys).find(name => keys[name] === key);
    function decode(name, value) {
      if (name === "cards") {
        const arr = JSON.parse(value);
        if (Array.isArray(arr) && arr.every(Number.isSafeInteger)) return new Set(arr);
      } else if (name === "affinity") {
        const map = JSON.parse(value);
        if (map && typeof map === "object" && !Array.isArray(map) && Object.entries(map).every(([id,n]) =>
            /^\d+$/.test(id) && Number.isSafeInteger(n) && n >= 0)) return map;
      } else if (name === "heard") {
        const entries = value.split(",").filter(Boolean);
        if (entries.every(key => /^\d+_[a-z0-9]+$/.test(key))) return new Set(entries);
      } else if (name === "volume") {
        if (Number(value) >= .01 && Number(value) <= 1) return Number(value);
      } else if (value === "0" || value === "1") return value === "1";
      throw new Error("Invalid saved " + name);
    }
    function read(name) {
      if (temporary.has(name)) return temporary.get(name);
      try { return decode(name, localStorage.getItem(keys[name]) ?? defaults[name]); }
      catch {
        const fallback = decode(name, defaults[name]);
        temporary.set(name, fallback);
        return fallback;
      }
    }
    function write(name, value) {
      if (!temporary.has(name)) {
        const json = name === "cards" ? JSON.stringify([...value]) : name === "heard" ? [...value].join(",") :
          name === "affinity" ? JSON.stringify(value) : String(Number(value));
        try {
          const current = localStorage.getItem(keys[name]);
          if (current === json) return true;
          if (current != null) decode(name, current);
          localStorage.setItem(keys[name], json);
          return true;
        } catch {}
      }
      temporary.set(name, value);
      return false;
    }
    function updateCards(callback) {
      if (!temporary.has("cards") && navigator.locks) {
        return navigator.locks.request(keys.cards, callback);
      }
      callback();
    }
    return { read, write, field, updateCards, temporary: name => temporary.has(name) };
  })();


  const state = {
    currentIdx: 0,
    view: "stage",
    scene: document.body.dataset.scene,
    clean: false,
    cubismMode: false,
    preferCubism: true,
    voiceEnabled: store.read("enabled"),
    tourMode: false,
    flipAxis: "y",       // "y" 水平 | "x" 垂直 | "xy" 组合 3D
    autoSpin: false,
    faction: "全部",
    query: "",
    gallery: "all",
    mouseTarget: { x: 0, y: 0 },
    mouse: { x: 0, y: 0 },
    affinity: store.read("affinity"),
    customMoc3Files: new Map(),
    lineCursors: new Map(),
    loupeEnabled: true,
  };

  function hexToRgb(hex) {
    const h = (hex || "#6E7BF2").replace("#", "");
    const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  // ===== Real TTS Voice Pack + Web Audio Analyser Lip-Sync =====
  const VoiceEngine = (() => {
    const audio = new Audio();
    audio.preload = "auto";
    let actx = null;
    let analyser = null;
    let dataArr = null;
    let wired = false;
    let level = 0;

    function wireAnalyser() {
      if (wired) return;
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        actx = new AC();
        const src = actx.createMediaElementSource(audio);
        analyser = actx.createAnalyser();
        analyser.fftSize = 256;
        dataArr = new Uint8Array(analyser.frequencyBinCount);
        src.connect(analyser);
        analyser.connect(actx.destination);
        wired = true;
      } catch {}
    }

    const { text, url } = VoiceCatalog;
    let active = null, delay, timeout;
    const channel = VoiceCatalog.channel(() => { stopTourMode(); interrupt(); });
    function stop() {
      clearTimeout(delay);
      clearTimeout(timeout);
      delay = timeout = null;
      audio.onended = audio.onpause = audio.onplaying = audio.ontimeupdate = audio.onerror = null;
      audio.pause();
      const old = active;
      active = null;
      level = 0;
      if (old) {
        old.load?.abort();
        if (old.local) URL.revokeObjectURL(old.local);
        clearLine(old);
      }
    }
    function finish(line) {
      if (active !== line) return;
      stop();
      if (!line.silent) rememberLine(line);
      if (line.source === "book") {
        if (!line.hasReply && !ui.Auto.checked) return;
        ui.Stop.disabled = false;
      }
      if (line.next && !document.hidden) {
        delay = setTimeout(line.next, VoiceCatalog.pauseMs);
        /* 双人接话的空隙里 active 已清空，告知点播层「准备接话」并保持停止键可点。 */
        deskNow(deskSnapshot(null, false, true));
      }
    }
    function failed(line) {
      if (active !== line) return;
      stop();
      lineError(line);
    }
    function resume(line) {
      channel?.postMessage("play");
      if (actx?.state === "suspended") actx.resume().catch(() => {});
      audio.play().catch(error => {
        if (error.name !== "AbortError") failed(line);
      });
    }
    // 本地 HTTP 服务可能不支持 Range，档案用完整的短音频保证能拖动进度。
    async function start(line, src) {
      if (line.source === "book" && !src.startsWith("blob:")) {
        line.load = new AbortController();
        ui.Seek.disabled = true;
        ui.Play.textContent = "载入中";
        timeout = setTimeout(() => failed(line), 10000);
        try {
          const response = await fetch(src, { signal: line.load.signal });
          if (!response.ok) throw new Error(response.status);
          const blob = await response.blob();
          if (line !== active) return;
          src = line.local = URL.createObjectURL(blob);
          clearTimeout(timeout);
          line.load = null;
        } catch {
          failed(line);
          return;
        }
      }
      audio.src = src;
      audio.onended = () => { if (audio.ended) finish(line); };
      audio.onerror = () => { if (audio.error) failed(line); };
      audio.ontimeupdate = audio.onpause = audio.onplaying = () => {
        if (active === line) syncLine(line, audio.currentTime, audio.paused);
      };
      resume(line);
    }
    function play(char, kind, source = "stage", tag = "") {
      if (document.hidden || !char || !canHear(char,kind)) return;
      stop();
      const line = { char, kind, source, tag, text: text(char, kind),
        duration: window.AI_LINES[char.id].duration[kind], silent: !state.voiceEnabled };
      active = line;
      revealLine(line);
      if (line.silent) {
        timeout = setTimeout(() => finish(line), Math.max(2400, line.duration * 1000));
        return line;
      }
      wireAnalyser();
      audio.volume = voiceVolume;
      start(line, url(char.id,kind));
      return line;
    }
    return {
      play, stop,
      get current() { return active; },
      /* 供语音点播的暂停 / 继续幂等判断使用；不新增播放器，仅读同一个 audio。 */
      get paused() { return !!(active && audio.paused); },
      toggle() {
        if (!active || active.silent || active.load) return;
        if (audio.paused) resume(active);
        else audio.pause();
      },
      seek(fraction) {
        if (active && !active.load && Number.isFinite(audio.duration)) audio.currentTime = fraction * audio.duration;
      },
      setVolume(value) { audio.volume = voiceVolume = value; },
      getMouthOpen() {
        if (audio.paused || !analyser || !dataArr) {
          level *= 0.78;
          return level;
        }
        analyser.getByteTimeDomainData(dataArr);
        let sum = 0;
        for (let i = 0; i < dataArr.length; i++) {
          const v = (dataArr[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / dataArr.length);
        const target = Math.min(1.0, rms * 5.2);
        level += (target - level) * 0.45;
        return level;
      },
    };
  })();

  // ===== Real Live2D Cubism 4 (.moc3) Engine via PixiJS =====
  class CubismStage {
    constructor(canvas) {
      this.canvas = canvas;
      this.app = null;
      this.model = null;
      this.source = null;
      this.revision = 0;
      this.ready = Boolean(window.PIXI && window.PIXI.live2d && window.Live2DCubismCore);
    }

    ensureApp() {
      if (this.app || !this.ready) return;
      window.PIXI.live2d.Live2DModel.registerTicker(window.PIXI.Ticker);
      this.app = new window.PIXI.Application({
        view: this.canvas,
        backgroundAlpha: 0,
        autoStart: true,
        antialias: true,
        resizeTo: this.canvas.parentElement,
        preserveDrawingBuffer: true,
      });
      this.app.ticker.add(() => {
        if (!this.model || !state.cubismMode) return;
        const core = this.model.internalModel?.coreModel;
        if (core && typeof core.setParameterValueById === "function") {
          const mouth = VoiceEngine.getMouthOpen();
          if (mouth > 0.01) {
            core.setParameterValueById("ParamMouthOpenY", mouth);
          }
        }
      });
    }

    fitModel() {
      if (!this.model || !this.app) return;
      const w = this.canvas.parentElement.clientWidth;
      const h = this.canvas.parentElement.clientHeight;
      this.app.renderer.resize(w, h);
      const naturalH = this.model.internalModel?.height || 1800;
      const scale = (h * 0.92) / naturalH;
      this.model.scale.set(scale);
      this.model.anchor.set(0.5, 0.5);
      this.model.position.set(w * 0.5, h * 0.54);
    }

    async load(source, revision) {
      if (!this.ready) return false;
      try {
        this.ensureApp();
        if (this.source !== source) {
          const next = await window.PIXI.live2d.Live2DModel.from(source, { autoInteract: false });
          if (revision !== this.revision) {
            next.destroy();
            return false;
          }
          if (this.model) {
            this.app.stage.removeChild(this.model);
            this.model.destroy();
          }
          this.model = next;
          this.source = source;
          this.app.stage.addChild(next);
        }
        this.fitModel();
        this.app.render();
        return true;
      } catch (err) {
        console.error("Cubism .moc3 load failed:", err);
        return false;
      }
    }

    focus(clientX, clientY) {
      if (this.model && state.cubismMode) {
        const box = this.canvas.getBoundingClientRect();
        this.model.focus(clientX - box.left, clientY - box.top);
      }
    }

    triggerMotion(group = "TapBody") {
      if (!this.model || !state.cubismMode) return;
      try {
        this.model.motion(group);
      } catch {
        try {
          this.model.motion("Idle");
        } catch {}
      }
    }
  }

  // ===== Procedural Web Audio SFX =====
  const Sfx = (() => {
    let ctx = null, output;
    function ensure() {
      if (!ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) {
          ctx = new AC();
          output = ctx.createGain();
          output.connect(ctx.destination);
        }
      }
      if (ctx && ctx.state === "suspended") ctx.resume().catch(() => {});
      return ctx;
    }
    function tone(freq, dur, type = "sine", vol = 0.08, delay = 0) {
      if (!state.voiceEnabled) return;
      const c = ensure();
      if (!c) return;
      const t0 = c.currentTime + delay;
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t0);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(vol, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(gain);
      gain.connect(output);
      osc.start(t0);
      osc.stop(t0 + dur + 0.02);
    }
    return {
      mute(off) { if (output) output.gain.value = off ? 0 : 1; },
      headpat() {
        tone(587.3, 0.16, "sine", 0.08, 0);
        tone(784.0, 0.2, "sine", 0.08, 0.07);
        tone(1046.5, 0.28, "triangle", 0.06, 0.14);
      },
      talk() {
        tone(523.25, 0.14, "triangle", 0.06, 0);
        tone(659.25, 0.18, "sine", 0.06, 0.06);
      },
      switchChar() {
        tone(440, 0.12, "sine", 0.05, 0);
        tone(660, 0.18, "sine", 0.05, 0.05);
      },
      gift() {
        [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => tone(f, 0.26, "triangle", 0.07, i * 0.06));
      },
      ssr() {
        [523.25, 659.25, 783.99, 987.77, 1318.5, 1567.98].forEach((f, i) =>
          tone(f, 0.42, "triangle", 0.08, i * 0.055)
        );
      },
    };
  })();

  // ===== WebGL 2.5D Live 2D Mesh Renderer (with 2D Fallback) =====
  class Live2DStage {
    constructor(canvas) {
      this.canvas = canvas;
      this.gl = canvas.getContext("webgl", { alpha: true, premultipliedAlpha: false, antialias: true, preserveDrawingBuffer: true });
      this.ctx2d = this.gl ? null : canvas.getContext("2d");
      this.img = null;
      this.imgAspect = 936 / 1664;
      this.accent = [110 / 255, 123 / 255, 242 / 255];
      this.bounce = 0;
      this.bounceVel = 0;
      this.headpat = 0;
      this.blush = 0;
      this.skirtWave = 0;
      this.secretGlow = 0;
      this.pulse = 0;
      this.fade = 0;
      this.blink = 0;
      this.nextBlink = 2.6;
      this.mouthOpen = 0;
      // 360° 立体翻转状态 (弧度)
      this.spinYaw = 0;
      this.spinPitch = 0;
      this.flipAnim = null; // { axis, t, dur }
      this.dragging = false;
      this.dragVelX = 0;
      this.dragVelY = 0;
      this.rig = {
        head: [0.5, 0.21], neck: [0.5, 0.29],
        eyeL: [0.465, 0.215], eyeR: [0.535, 0.215], eyeRad: 0.022,
        mouth: [0.5, 0.252], mouthRad: 0.016,
        shoulderY: 0.30, waistY: 0.50, hemY: 0.72,
      };
      this.tex = null;
      this.texCache = new Map();
      if (this.gl) this.initGL();
    }

    initGL() {
      const gl = this.gl;
      const vsSrc = `
        precision mediump float;
        attribute vec2 aPos;
        attribute vec2 aUv;
        uniform float uTime;
        uniform vec2 uMouse;
        uniform float uBounce;
        uniform float uHeadpat;
        uniform float uSkirtWave;
        uniform float uIsMirror;
        uniform vec2 uScale;
        uniform vec2 uNeck;
        uniform vec3 uBodyY; // shoulderY, waistY, hemY
        uniform vec2 uSpin;  // yaw (Y轴), pitch (X轴) 弧度
        uniform float uFlipEnergy;
        varying vec2 vUv;
        varying float vFacing;
        varying float vDepth;
        void main() {
          vUv = aUv;
          vec2 uv = aUv;
          float fromCenterX = uv.x - uNeck.x;
          float breath = sin(uTime * 2.15) * 0.5 + 0.5;

          // 1) 独立头部骨骼权重 (以每个角色真实颈部 uNeck.y 为转轴)
          float headWeight = 1.0 - smoothstep(uNeck.y - 0.04, uNeck.y + 0.06, uv.y);
          float headAngle = uMouse.x * 0.095 + sin(uTime * 1.15) * 0.018;
          vec2 neckPos = vec2(uNeck.x * 2.0 - 1.0, 1.0 - uNeck.y * 2.0);
          vec2 p = aPos;
          vec2 rel = p - neckPos;
          float ca = cos(headAngle * headWeight);
          float sa = sin(headAngle * headWeight);
          vec2 rotRel = vec2(rel.x * ca - rel.y * sa, rel.x * sa + rel.y * ca);
          p = neckPos + rotRel;

          // 2) 独立胸腔呼吸骨骼
          float chestMid = (uBodyY.x + uBodyY.y) * 0.5;
          float dy = (uv.y - chestMid) / max(0.12, (uBodyY.y - uBodyY.x) * 0.9);
          float chestMask = exp(-(dy * dy));

          // 3) 独立发丝与裙摆物理摆动骨骼 (+ 轻触裙摆波浪反馈)
          float edgeMask = smoothstep(0.08, 0.42, abs(fromCenterX)) * (0.4 + 0.6 * uv.y);
          float hemMask = smoothstep(uBodyY.y, 0.94, uv.y);
          float sway = sin(uTime * 1.75 + uv.y * 5.4 + fromCenterX * 2.8) * (0.013 * edgeMask + 0.010 * hemMask);
          sway += sin(uTime * 14.0 + uv.y * 16.0) * 0.032 * hemMask * uSkirtWave;

          // 4) 3D 视差深度 + 摸头弹性压扁 + 点击弹跳
          float depthWeight = mix(1.0, 0.16, smoothstep(0.12, 0.90, uv.y));
          float patSquash = uHeadpat * headWeight * 0.062;

          p.x += sway;
          p.x *= 1.0 + breath * 0.016 * chestMask + uHeadpat * 0.036 * headWeight - uBounce * 0.025 + uSkirtWave * hemMask * 0.035;
          p.y += breath * 0.013 * (1.0 - uv.y * 0.68) - patSquash + uBounce * 0.048 * (1.0 - uv.y * 0.45);
          p.x += uMouse.x * 0.072 * depthWeight;
          p.y -= uMouse.y * 0.045 * depthWeight;
          float tilt = 1.0 + uMouse.x * fromCenterX * 0.15 - uMouse.y * (uv.y - 0.5) * 0.08;
          p *= tilt;

          // 5) 360° 真 3D 立体旋转 + 透视投影 (先转 Y 轴再转 X 轴)
          float cy = cos(uSpin.x);
          float sy = sin(uSpin.x);
          float cx = cos(uSpin.y);
          float sx = sin(uSpin.y);
          vec3 v3 = vec3(p * uScale, 0.0);
          v3.xy *= 1.0 + uFlipEnergy * 0.065;
          vec3 ry = vec3(v3.x * cy + v3.z * sy, v3.y, -v3.x * sy + v3.z * cy);
          vec3 rx = vec3(ry.x, ry.y * cx - ry.z * sx, ry.y * sx + ry.z * cx);
          float persp = 2.65 / max(1.15, 2.65 - rx.z);
          vFacing = cy * cx;
          vDepth = rx.z;
          vec2 proj = vec2(rx.x * persp, rx.y * persp);
          if (uIsMirror > 0.5) {
            // 围绕角色脚底基准线做真实镜面垂直倒影并叠加微弱水波纹
            float footBase = -uScale.y * 0.86;
            proj.y = footBase * 2.0 - proj.y - 0.02;
            proj.x += sin(uv.y * 34.0 - uTime * 3.8) * 0.005 * (1.0 - uv.y);
          }
          gl_Position = vec4(proj, 0.0, 1.0);
        }
      `;
      const fsSrc = `
        precision mediump float;
        uniform sampler2D uTex;
        uniform vec3 uAccent;
        uniform float uPulse;
        uniform float uFade;
        uniform vec2 uMouse;
        uniform vec2 uEyeL;
        uniform vec2 uEyeR;
        uniform vec2 uMouth;
        uniform vec2 uFaceRad;
        uniform float uBlink;
        uniform float uMouthOpen;
        uniform float uFlipEnergy;
        uniform float uBlush;
        uniform float uSecretGlow;
        uniform float uIsMirror;
        uniform float uMirrorAlpha;
        uniform float uTime;
        varying vec2 vUv;
        varying float vFacing;
        varying float vDepth;

        void main() {
          vec2 uv = vUv;
          float eyeRx = max(0.014, uFaceRad.x);
          float eyeRy = eyeRx * 0.55;

          if (uBlink > 0.01 && vFacing >= 0.0) {
            vec2 dL = (uv - uEyeL) / vec2(eyeRx * 1.35, eyeRy * 1.35);
            float mL = smoothstep(1.0, 0.15, length(dL));
            uv.y -= (uv.y - uEyeL.y) * mL * uBlink * 0.82;

            vec2 dR = (uv - uEyeR) / vec2(eyeRx * 1.35, eyeRy * 1.35);
            float mR = smoothstep(1.0, 0.15, length(dR));
            uv.y -= (uv.y - uEyeR.y) * mR * uBlink * 0.82;
          }

          float mouthShade = 0.0;
          if (uMouthOpen > 0.03 && vFacing >= 0.0) {
            float mRx = max(0.010, uFaceRad.y);
            float mRy = mRx * (0.42 + uMouthOpen * 0.52);
            vec2 dM = (uv - uMouth) / vec2(mRx * 1.4, mRy * 1.6);
            float mMask = smoothstep(1.0, 0.1, length(dM));
            uv.y -= (uv.y - uMouth.y) * mMask * uMouthOpen * 0.38;
            float innerM = smoothstep(0.68, 0.15, length((vUv - uMouth) / vec2(mRx * 0.85, mRy * 0.72)));
            mouthShade = innerM * uMouthOpen * 0.58;
          }

          vec4 c = texture2D(uTex, uv);
          if (uBlink > 0.35 && vFacing >= 0.0) {
            float yl = (vUv.y - uEyeL.y) / (eyeRy * 0.24);
            float yr = (vUv.y - uEyeR.y) / (eyeRy * 0.24);
            float lineL = exp(-(yl * yl)) * smoothstep(eyeRx * 1.05, eyeRx * 0.35, abs(vUv.x - uEyeL.x));
            float lineR = exp(-(yr * yr)) * smoothstep(eyeRx * 1.05, eyeRx * 0.35, abs(vUv.x - uEyeR.x));
            float lash = max(lineL, lineR) * smoothstep(0.35, 0.95, uBlink) * 0.42;
            c.rgb = mix(c.rgb, c.rgb * 0.28, lash);
          }
          if (mouthShade > 0.01) {
            c.rgb = mix(c.rgb, vec3(0.42, 0.14, 0.18), mouthShade);
          }

          // 戳脸害羞玫瑰红晕
          if (uBlush > 0.01 && vFacing >= 0.0) {
            vec2 bL = (vUv - vec2(uEyeL.x + eyeRx * 0.15, uEyeL.y + eyeRy * 1.9)) / vec2(eyeRx * 0.95, eyeRy * 0.62);
            vec2 bR = (vUv - vec2(uEyeR.x - eyeRx * 0.15, uEyeR.y + eyeRy * 1.9)) / vec2(eyeRx * 0.95, eyeRy * 0.62);
            float blushM = (smoothstep(1.0, 0.1, length(bL)) + smoothstep(1.0, 0.1, length(bR))) * uBlush * 0.48;
            c.rgb = mix(c.rgb, vec3(1.0, 0.42, 0.58), clamp(blushM, 0.0, 0.6));
          }

          float alpha = c.a * uFade;
          vec3 col = c.rgb;
          if (vFacing < 0.0) {
            float lum = dot(col, vec3(0.299, 0.587, 0.114));
            float holoWave = 0.5 + 0.5 * sin((vUv.x * 10.0 + vUv.y * 14.0) + vDepth * 6.0);
            vec3 holo = mix(uAccent, vec3(0.95, 0.85, 1.0), holoWave * 0.55);
            col = mix(col * 0.55, holo * (0.45 + lum * 0.85), 0.68);
          }
          float sd = (vUv.x + vUv.y * 0.45 - 0.72 + vDepth * 0.65) * 4.2;
          float sweep = exp(-(sd * sd)) * uFlipEnergy * 0.45;
          float distM = length((vUv - 0.5) - vec2(uMouse.x * 0.25, uMouse.y * 0.25));
          float sheen = exp(-distM * 3.8) * (0.04 + uPulse * 0.20) + sweep;
          col += uAccent * sheen * smoothstep(0.05, 0.35, alpha);

          // 满级羁绊专属流金极光光晕
          if (uSecretGlow > 0.01) {
            float aur = 0.5 + 0.5 * sin(vUv.y * 8.0 - uTime * 3.2);
            vec3 gold = mix(vec3(1.0, 0.82, 0.32), uAccent, aur * 0.5);
            col += gold * uSecretGlow * 0.26 * smoothstep(0.05, 0.4, alpha);
          }

          if (uIsMirror > 0.5) {
            // 倒影离脚底越远越淡，融入深色镜面地板
            float refFade = smoothstep(0.42, 0.94, vUv.y);
            col = mix(col, uAccent * 0.55, 0.22);
            alpha *= refFade * uMirrorAlpha;
          }
          gl_FragColor = vec4(col, alpha);
        }
      `;
      const compile = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
          console.error("Shader compile error:", gl.getShaderInfoLog(s));
          return null;
        }
        return s;
      };
      const vs = compile(gl.VERTEX_SHADER, vsSrc);
      const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
      if (!vs || !fs) {
        this.gl = null;
        this.ctx2d = this.canvas.getContext("2d");
        return;
      }
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        console.error("Program link error:", gl.getProgramInfoLog(prog));
        this.gl = null;
        this.ctx2d = this.canvas.getContext("2d");
        return;
      }
      gl.useProgram(prog);
      this.prog = prog;

      // 生成 44x68 高密细分网格用于真分层骨骼平滑变形
      const cols = 44;
      const rows = 68;
      const verts = [];
      const indices = [];
      for (let r = 0; r <= rows; r++) {
        const v = r / rows;
        const y = 1 - v * 2;
        for (let c = 0; c <= cols; c++) {
          const u = c / cols;
          const x = u * 2 - 1;
          verts.push(x, y, u, v);
        }
      }
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const i = r * (cols + 1) + c;
          indices.push(i, i + 1, i + cols + 1, i + 1, i + cols + 2, i + cols + 1);
        }
      }
      this.indexCount = indices.length;

      const vbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.STATIC_DRAW);

      const ibo = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);

      const aPos = gl.getAttribLocation(prog, "aPos");
      const aUv = gl.getAttribLocation(prog, "aUv");
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 16, 0);
      gl.enableVertexAttribArray(aUv);
      gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 16, 8);

      this.u = {
        tex: gl.getUniformLocation(prog, "uTex"),
        time: gl.getUniformLocation(prog, "uTime"),
        mouse: gl.getUniformLocation(prog, "uMouse"),
        bounce: gl.getUniformLocation(prog, "uBounce"),
        headpat: gl.getUniformLocation(prog, "uHeadpat"),
        scale: gl.getUniformLocation(prog, "uScale"),
        neck: gl.getUniformLocation(prog, "uNeck"),
        bodyY: gl.getUniformLocation(prog, "uBodyY"),
        accent: gl.getUniformLocation(prog, "uAccent"),
        pulse: gl.getUniformLocation(prog, "uPulse"),
        fade: gl.getUniformLocation(prog, "uFade"),
        eyeL: gl.getUniformLocation(prog, "uEyeL"),
        eyeR: gl.getUniformLocation(prog, "uEyeR"),
        mouth: gl.getUniformLocation(prog, "uMouth"),
        faceRad: gl.getUniformLocation(prog, "uFaceRad"),
        blink: gl.getUniformLocation(prog, "uBlink"),
        mouthOpen: gl.getUniformLocation(prog, "uMouthOpen"),
        spin: gl.getUniformLocation(prog, "uSpin"),
        flipEnergy: gl.getUniformLocation(prog, "uFlipEnergy"),
        skirtWave: gl.getUniformLocation(prog, "uSkirtWave"),
        blush: gl.getUniformLocation(prog, "uBlush"),
        secretGlow: gl.getUniformLocation(prog, "uSecretGlow"),
        isMirror: gl.getUniformLocation(prog, "uIsMirror"),
        mirrorAlpha: gl.getUniformLocation(prog, "uMirrorAlpha"),
      };

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    }

    setCharacter(char) {
      const rgb = hexToRgb(char.accent);
      this.accent = [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];
      this.fade = 0.08;
      this.triggerBounce(0.7);
      const rigData = (window.AI_RIGS && window.AI_RIGS[char.id]) || null;
      if (rigData) this.rig = rigData;
      const srcUrl = portrait(char);

      this.canvas.setAttribute("aria-label", char.product + " 动态立绘");
      this.img = this.tex = null;
      if (this.gl) this.gl.clear(this.gl.COLOR_BUFFER_BIT);
      else this.ctx2d?.clearRect(0, 0, this.canvas.width, this.canvas.height);
      const cached = this.texCache.get(srcUrl);
      if (cached) {
        this.tex = cached.tex;
        this.img = cached.img;
        this.imgAspect = cached.aspect;
        return;
      }

      const img = new Image();
      img.onload = () => {
        const aspect = img.naturalWidth / Math.max(1, img.naturalHeight);
        let tex = null;
        if (this.gl) {
          const gl = this.gl;
          tex = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        }
        this.texCache.set(srcUrl, { tex, img, aspect });
        if (stageChar() === char) {
          this.tex = tex;
          this.img = img;
          this.imgAspect = aspect;
        }
      };
      setArt(img, char, () => {
        if (stageChar() === char) showBubble(char.product, "立绘加载失败，请检查本地图片。");
      });
    }

    triggerHeadpat() {
      this.headpat = 1.0;
      this.pulse = 1.0;
      this.bounceVel = -0.35;
    }

    triggerPoke() {
      this.blush = 1.25;
      this.pulse = 0.85;
      this.bounceVel = 0.45;
    }

    triggerSkirt() {
      this.skirtWave = 1.25;
      this.bounceVel = 0.65;
      this.pulse = 0.9;
    }

    triggerSecret() {
      this.secretGlow = 2.0;
      this.pulse = 1.2;
      this.bounceVel = 1.1;
    }

    triggerBounce(strength = 1.0) {
      this.bounceVel = 0.9 * strength;
      this.pulse = Math.max(this.pulse, 0.85 * strength);
    }

    triggerFlip360(axis = "y") {
      this.flipAnim = {
        axis,
        t: 0,
        dur: axis === "xy" ? 1.15 : 0.98,
        startYaw: this.spinYaw,
        startPitch: this.spinPitch,
      };
      this.pulse = 1.0;
    }

    updateSpin(dt) {
      let energy = 0;
      if (this.flipAnim) {
        const a = this.flipAnim;
        a.t += dt;
        const p = Math.min(1, a.t / a.dur);
        // 平滑三次缓入缓出 (easeInOutCubic)
        const ease = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
        const full = Math.PI * 2;
        if (a.axis === "y") {
          this.spinYaw = a.startYaw + full * ease;
          this.spinPitch = a.startPitch * (1 - ease);
        } else if (a.axis === "x") {
          this.spinPitch = a.startPitch + full * ease;
          this.spinYaw = a.startYaw * (1 - ease);
        } else {
          this.spinYaw = a.startYaw + full * ease;
          this.spinPitch = a.startPitch + full * ease * 0.5 * Math.sin(p * Math.PI);
        }
        energy = Math.sin(p * Math.PI);
        if (p >= 1) {
          this.spinYaw = this.spinYaw % (Math.PI * 2);
          this.spinPitch = this.spinPitch % (Math.PI * 2);
          this.flipAnim = null;
        }
      } else if (this.dragging) {
        energy = Math.min(1, (Math.abs(this.spinYaw) + Math.abs(this.spinPitch)) * 0.35);
      } else if (state.autoSpin) {
        const spd = 1.35;
        if (state.flipAxis === "y") {
          this.spinYaw = (this.spinYaw + dt * spd) % (Math.PI * 2);
          this.spinPitch *= Math.max(0, 1 - dt * 6);
        } else if (state.flipAxis === "x") {
          this.spinPitch = (this.spinPitch + dt * spd) % (Math.PI * 2);
          this.spinYaw *= Math.max(0, 1 - dt * 6);
        } else {
          this.spinYaw = (this.spinYaw + dt * spd) % (Math.PI * 2);
          this.spinPitch = Math.sin(this.spinYaw) * 0.42;
        }
        energy = 0.55;
      } else {
        // 惯性滑行 + 平滑回正到正面 0°
        this.spinYaw += this.dragVelX * dt;
        this.spinPitch += this.dragVelY * dt;
        this.dragVelX *= Math.max(0, 1 - dt * 5.5);
        this.dragVelY *= Math.max(0, 1 - dt * 5.5);
        // 规范化到 [-PI, PI] 再平滑吸附回 0
        const wrap = (v) => ((v + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
        if (Math.abs(this.dragVelX) < 0.25 && Math.abs(this.dragVelY) < 0.25) {
          this.spinYaw = wrap(this.spinYaw) * Math.max(0, 1 - dt * 6.5);
          this.spinPitch = wrap(this.spinPitch) * Math.max(0, 1 - dt * 6.5);
        }
        energy = Math.min(1, (Math.abs(this.spinYaw) + Math.abs(this.spinPitch)) * 0.35);
      }
      return energy;
    }

    resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.floor(this.canvas.clientWidth * dpr));
      const h = Math.max(1, Math.floor(this.canvas.clientHeight * dpr));
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
      if (this.gl) this.gl.viewport(0, 0, w, h);
    }

    render(t, dt, mouth) {
      this.resize();
      // 弹簧物理衰减
      const k = 120;
      const damp = 11;
      const acc = -k * this.bounce - damp * this.bounceVel;
      this.bounceVel += acc * dt;
      this.bounce += this.bounceVel * dt;
      this.headpat = Math.max(0, this.headpat - dt * 2.8);
      this.blush = Math.max(0, this.blush - dt * 0.55);
      this.skirtWave = Math.max(0, this.skirtWave - dt * 1.15);
      this.secretGlow = Math.max(0, this.secretGlow - dt * 0.45);
      this.pulse = Math.max(0, this.pulse - dt * 1.9);
      this.fade = Math.min(1, this.fade + dt * 3.8);

      // 自动周期眨眼 + 摸头时开心眯眼
      this.nextBlink -= dt;
      if (this.nextBlink <= 0) {
        this.nextBlink = 3.2 + Math.random() * 2.2;
        this.blink = 1.0;
      }
      const autoBlink = this.blink > 0 ? Math.sin(this.blink * Math.PI) : 0;
      this.blink = Math.max(0, this.blink - dt * 5.2);
      const effectiveBlink = Math.min(1.0, Math.max(autoBlink, this.headpat * 0.92));
      this.mouthOpen = mouth;
      const flipEnergy = this.updateSpin(dt);

      const cw = this.canvas.width;
      const ch = this.canvas.height;
      const viewAspect = cw / Math.max(1, ch);
      const scaleY = Math.min(0.94, 0.86 * viewAspect / this.imgAspect);
      const scaleX = scaleY * this.imgAspect / viewAspect;
      if (this.zoneRig !== this.rig || this.scaleX !== scaleX || this.scaleY !== scaleY) {
        this.zoneRig = this.rig;
        this.scaleX = scaleX;
        this.scaleY = scaleY;
        alignHitZones(this.rig, scaleX, scaleY);
      }

      if (this.gl && this.tex) {
        const gl = this.gl;
        const rg = this.rig;
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.tex);
        gl.uniform1i(this.u.tex, 0);
        gl.uniform1f(this.u.time, t);
        gl.uniform2f(this.u.mouse, state.mouse.x, state.mouse.y);
        gl.uniform1f(this.u.bounce, this.bounce);
        gl.uniform1f(this.u.headpat, this.headpat);
        gl.uniform2f(this.u.scale, scaleX, scaleY);
        gl.uniform2f(this.u.neck, rg.neck[0], rg.neck[1]);
        gl.uniform3f(this.u.bodyY, rg.shoulderY, rg.waistY, rg.hemY);
        gl.uniform3fv(this.u.accent, this.accent);
        gl.uniform1f(this.u.pulse, this.pulse);
        gl.uniform1f(this.u.fade, this.fade);
        gl.uniform2f(this.u.eyeL, rg.eyeL[0], rg.eyeL[1]);
        gl.uniform2f(this.u.eyeR, rg.eyeR[0], rg.eyeR[1]);
        gl.uniform2f(this.u.mouth, rg.mouth[0], rg.mouth[1]);
        gl.uniform2f(this.u.faceRad, rg.eyeRad || 0.022, rg.mouthRad || 0.016);
        gl.uniform1f(this.u.blink, effectiveBlink);
        gl.uniform1f(this.u.mouthOpen, this.mouthOpen);
        gl.uniform2f(this.u.spin, this.spinYaw, this.spinPitch);
        gl.uniform1f(this.u.flipEnergy, flipEnergy);
        gl.uniform1f(this.u.skirtWave, this.skirtWave);
        gl.uniform1f(this.u.blush, Math.min(1, this.blush));
        gl.uniform1f(this.u.secretGlow, Math.min(1.5, this.secretGlow));

        const mirrorAmt = state.scene === "studio" ? 0.36 : state.scene === "cyber" ? 0.24 : 0.14;
        // Pass 1: 真实镜面地板倒影 (绘制在实体下方)
        gl.uniform1f(this.u.isMirror, 1.0);
        gl.uniform1f(this.u.mirrorAlpha, mirrorAmt);
        gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_SHORT, 0);

        // Pass 2: 角色本体
        gl.uniform1f(this.u.isMirror, 0.0);
        gl.uniform1f(this.u.mirrorAlpha, 1.0);
        gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_SHORT, 0);
      } else if (this.ctx2d && this.img) {
        const ctx = this.ctx2d;
        ctx.clearRect(0, 0, cw, ch);
        const drawH = ch * scaleY;
        const drawW = drawH * this.imgAspect;
        const breath = 1 + Math.sin(t * 2.15) * 0.012;
        ctx.save();
        ctx.globalAlpha = this.fade;
        ctx.translate(cw / 2 + state.mouse.x * 24, ch / 2 + state.mouse.y * 14 - this.bounce * 22);
        ctx.scale(breath, breath - this.headpat * 0.04);
        ctx.drawImage(this.img, -drawW / 2, -drawH / 2, drawW, drawH);
        ctx.restore();
      }
    }
  }

  // ===== Background 3-Scene Renderer =====
  class BgRenderer {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.stars = Array.from({ length: 110 }, () => ({
        x: Math.random(),
        y: Math.random() * 0.85,
        r: 0.7 + Math.random() * 1.8,
        p: Math.random() * Math.PI * 2,
      }));
      this.petals = Array.from({ length: 38 }, () => ({
        x: Math.random(),
        y: Math.random(),
        vx: -0.015 - Math.random() * 0.025,
        vy: 0.03 + Math.random() * 0.045,
        size: 5 + Math.random() * 7,
        rot: Math.random() * Math.PI * 2,
        vr: (Math.random() - 0.5) * 2.2,
      }));
    }

    render(t, dt, accentRgb) {
      const w = (this.canvas.width = window.innerWidth);
      const h = (this.canvas.height = window.innerHeight);
      const ctx = this.ctx;
      const [r, g, b] = accentRgb;

      if (state.scene === "studio") {
        ctx.fillStyle = "#050508";
        ctx.fillRect(0, 0, w, h);

        // 品牌色影棚背光晕
        const rad = ctx.createRadialGradient(w * 0.5, h * 0.44, 20, w * 0.5, h * 0.44, Math.max(w, h) * 0.46);
        rad.addColorStop(0, `rgba(${r},${g},${b},0.22)`);
        rad.addColorStop(0.55, `rgba(${r},${g},${b},0.05)`);
        rad.addColorStop(1, "rgba(5,5,8,0)");
        ctx.fillStyle = rad;
        ctx.fillRect(0, 0, w, h);

        // 旋转暗金/品牌色时空表盘环 (致敬 Over Quartzer)
        ctx.save();
        ctx.translate(w * 0.5 + state.mouse.x * -14, h * 0.45 + state.mouse.y * -10);
        const radius = Math.min(w, h) * 0.34;
        ctx.strokeStyle = `rgba(${r},${g},${b},0.16)`;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(0, 0, radius, 0, Math.PI * 2);
        ctx.stroke();

        ctx.rotate(t * 0.14);
        ctx.setLineDash([8, 12]);
        ctx.beginPath();
        ctx.arc(0, 0, radius * 1.12, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);

        for (let i = 0; i < 12; i++) {
          const a = (i / 12) * Math.PI * 2;
          ctx.beginPath();
          ctx.moveTo(Math.cos(a) * radius * 0.94, Math.sin(a) * radius * 0.94);
          ctx.lineTo(Math.cos(a) * radius * 1.03, Math.sin(a) * radius * 1.03);
          ctx.stroke();
        }
        ctx.restore();

        // 镜面地板地平线光带
        const floorY = h * 0.87;
        const flare = ctx.createLinearGradient(w * 0.12, floorY, w * 0.88, floorY);
        flare.addColorStop(0, "transparent");
        flare.addColorStop(0.5, `rgba(${r},${g},${b},0.48)`);
        flare.addColorStop(1, "transparent");
        ctx.fillStyle = flare;
        ctx.fillRect(w * 0.12, floorY, w * 0.76, 1.5);
      } else if (state.scene === "sakura") {
        const bg = ctx.createLinearGradient(0, 0, 0, h);
        bg.addColorStop(0, "#0b0c22");
        bg.addColorStop(0.55, "#191538");
        bg.addColorStop(1, "#090814");
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, w, h);

        // 极光柔雾
        const aurora = ctx.createRadialGradient(w * 0.5, h * 0.35, 30, w * 0.5, h * 0.38, w * 0.55);
        aurora.addColorStop(0, `rgba(${r},${g},${b},0.30)`);
        aurora.addColorStop(0.5, "rgba(255,130,195,0.12)");
        aurora.addColorStop(1, "transparent");
        ctx.fillStyle = aurora;
        ctx.fillRect(0, 0, w, h);

        // 闪烁星辰
        for (const s of this.stars) {
          const a = 0.25 + 0.7 * (0.5 + 0.5 * Math.sin(t * 2.2 + s.p));
          ctx.fillStyle = `rgba(235,242,255,${a.toFixed(2)})`;
          ctx.beginPath();
          ctx.arc(s.x * w, s.y * h, s.r, 0, Math.PI * 2);
          ctx.fill();
        }

        // 飘落发光樱花瓣
        for (const p of this.petals) {
          p.x += (p.vx + Math.sin(t + p.rot) * 0.008) * dt;
          p.y += p.vy * dt;
          p.rot += p.vr * dt;
          if (p.y > 1.05) {
            p.y = -0.05;
            p.x = Math.random() * 1.1;
          }
          if (p.x < -0.05) p.x = 1.05;
          ctx.save();
          ctx.translate(p.x * w, p.y * h);
          ctx.rotate(p.rot);
          ctx.fillStyle = "rgba(255,182,217,0.75)";
          ctx.beginPath();
          ctx.ellipse(0, 0, p.size, p.size * 0.52, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      } else {
        // cyber 赛博舞台
        const bg = ctx.createLinearGradient(0, 0, 0, h);
        bg.addColorStop(0, "#050712");
        bg.addColorStop(0.6, "#0c1026");
        bg.addColorStop(1, "#04050c");
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, w, h);

        const horizon = h * 0.72;
        const glow = ctx.createRadialGradient(w * 0.5, horizon, 10, w * 0.5, horizon, w * 0.55);
        glow.addColorStop(0, `rgba(${r},${g},${b},0.38)`);
        glow.addColorStop(1, "transparent");
        ctx.fillStyle = glow;
        ctx.fillRect(0, 0, w, h);

        // 透视霓虹网格
        ctx.strokeStyle = `rgba(${r},${g},${b},0.28)`;
        ctx.lineWidth = 1;
        for (let i = -10; i <= 10; i++) {
          ctx.beginPath();
          ctx.moveTo(w * 0.5 + i * 34, horizon);
          ctx.lineTo(w * 0.5 + i * 165, h);
          ctx.stroke();
        }
        const offset = (t * 0.55) % 1;
        for (let j = 0; j < 8; j++) {
          const frac = ((j + offset) / 8) ** 2;
          const y = horizon + frac * (h - horizon);
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(w, y);
          ctx.stroke();
        }

        // 音频脉冲柱状光墙
        const bars = 42;
        const bw = w / bars;
        for (let i = 0; i < bars; i++) {
          const mag = 0.25 + 0.75 * Math.abs(Math.sin(t * 3.1 + i * 0.45) * Math.cos(t * 1.4 - i * 0.2));
          const bh = mag * 75;
          ctx.fillStyle = `rgba(${r},${g},${b},0.24)`;
          ctx.fillRect(i * bw + 4, horizon - bh, bw - 8, bh);
        }
      }
    }
  }

  // ===== Foreground Particle FX Engine =====
  class FxRenderer {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.particles = [];
      this.rings = [];
    }

    burstHearts(x, y, count = 14) {
      for (let i = 0; i < count; i++) {
        const ang = -Math.PI / 2 + (Math.random() - 0.5) * 1.9;
        const spd = 70 + Math.random() * 140;
        this.particles.push({
          kind: "heart",
          x,
          y,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd - 35,
          size: 11 + Math.random() * 10,
          life: 1.0,
          decay: 0.7 + Math.random() * 0.5,
          color: Math.random() > 0.35 ? "#ff5ea8" : "#ffb3d6",
        });
      }
    }

    burstSparks(x, y, color, count = 24) {
      this.rings.push({ x, y, r: 12, maxR: 150, life: 1.0, color });
      for (let i = 0; i < count; i++) {
        const ang = (Math.PI * 2 * i) / count + Math.random() * 0.2;
        const spd = 90 + Math.random() * 190;
        this.particles.push({
          kind: "spark",
          x,
          y,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd,
          size: 2.5 + Math.random() * 4,
          life: 1.0,
          decay: 0.9 + Math.random() * 0.7,
          color: i % 3 === 0 ? "#ffffff" : color,
        });
      }
    }

    burstClock(x, y, color) {
      this.rings.push({ x, y, r: 16, maxR: 260, life: 1.0, color: "#ffd36e" });
      this.rings.push({ x, y, r: 8, maxR: 175, life: 1.0, color });
      this.burstSparks(x, y, "#ffd36e", 32);
    }

    burstTransition(x, y, color) {
      this.rings.push({ x, y, r: 14, maxR: 340, life: 1.0, color });
      this.rings.push({ x, y, r: 30, maxR: 240, life: 1.0, color: "#ffffff" });
      for (let i = 0; i < 36; i++) {
        const ang = (Math.PI * 2 * i) / 36 + Math.random() * 0.18;
        const spd = 140 + Math.random() * 240;
        this.particles.push({
          kind: "spark",
          x,
          y,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd - 40,
          size: 2.2 + Math.random() * 4.5,
          life: 1.0,
          decay: 1.15,
          color: i % 2 === 0 ? color : "#ffffff",
        });
      }
    }

    burstSupernova(x, y, color) {
      this.burstClock(x, y, color);
      this.burstHearts(x, y, 30);
      this.burstTransition(x, y, "#ffd866");
    }

    addTrail(x, y, color) {
      if (this.particles.length > 180) return;
      this.particles.push({
        kind: "spark",
        x,
        y,
        vx: (Math.random() - 0.5) * 20,
        vy: -15 - Math.random() * 25,
        size: 1.8 + Math.random() * 2.2,
        life: 0.65,
        decay: 1.4,
        color,
      });
    }

    render(dt) {
      const w = window.innerWidth, h = window.innerHeight;
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
      const ctx = this.ctx;
      ctx.clearRect(0, 0, w, h);

      for (let i = this.rings.length - 1; i >= 0; i--) {
        const rg = this.rings[i];
        rg.life -= dt * 1.45;
        rg.r += (rg.maxR - rg.r) * Math.min(1, dt * 6);
        if (rg.life <= 0) {
          this.rings.splice(i, 1);
          continue;
        }
        ctx.save();
        ctx.globalAlpha = rg.life * 0.8;
        ctx.strokeStyle = rg.color;
        ctx.lineWidth = 2.5 * rg.life;
        ctx.beginPath();
        ctx.arc(rg.x, rg.y, rg.r, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      for (let i = this.particles.length - 1; i >= 0; i--) {
        const p = this.particles[i];
        p.life -= p.decay * dt;
        if (p.life <= 0) {
          this.particles.splice(i, 1);
          continue;
        }
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.vy += (p.kind === "heart" ? 30 : 120) * dt;

        ctx.save();
        ctx.globalAlpha = Math.max(0, Math.min(1, p.life));
        if (p.kind === "heart") {
          ctx.font = `${Math.round(p.size)}px sans-serif`;
          ctx.fillStyle = p.color;
          ctx.fillText("♥", p.x, p.y);
        } else {
          ctx.fillStyle = p.color;
          ctx.shadowBlur = 10;
          ctx.shadowColor = p.color;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    }
  }

  // ===== DOM References =====
  const el = {
    bgCanvas: document.getElementById("bgCanvas"),
    live2dCanvas: document.getElementById("live2dCanvas"),
    cubismCanvas: document.getElementById("cubismCanvas"),
    fxCanvas: document.getElementById("fxCanvas"),
    danmakuLayer: document.getElementById("danmakuLayer"),
    hitHead: document.getElementById("hitHead"),
    hitFace: document.getElementById("hitFace"),
    hitBody: document.getElementById("hitBody"),
    hitSkirt: document.getElementById("hitSkirt"),
    hudLeft: document.getElementById("hudLeft"),
    hudRight: document.querySelector(".hud-right"),
    mobileDockBtn: document.getElementById("mobileDockBtn"),
    dockCloseBtn: document.getElementById("dockCloseBtn"),
    speechBubble: document.getElementById("speechBubble"),
    bubbleTag: document.getElementById("bubbleTag"),
    bubbleText: document.getElementById("bubbleText"),
    summonFlash: document.getElementById("summonFlash"),
    dockCount: document.getElementById("dockCount"),
    dockSearch: document.getElementById("dockSearch"),
    dockFactions: document.getElementById("dockFactions"),
    dockList: document.getElementById("dockList"),
    wallSearch: document.getElementById("wallSearch"),
    wallFactions: document.getElementById("wallFactions"),
    wallGrid: document.getElementById("wallGrid"),
    groupsGrid: document.getElementById("groupsGrid"),
    cardsGrid: document.getElementById("cardsGrid"),
    collectedCounter: document.getElementById("collectedCounter"),
    btnOpenCard: document.getElementById("btnOpenCard"),
    cardModal: document.getElementById("cardModal"),
    cardModalSlot: document.getElementById("cardModalSlot"),
    cmCharName: document.getElementById("cmCharName"),
    cmCompanySub: document.getElementById("cmCompanySub"),
    cardPrevBtn: document.getElementById("cardPrevBtn"),
    cardNextBtn: document.getElementById("cardNextBtn"),
    cmPlayBtn: document.getElementById("cmPlayBtn"),
    cmScrub: document.getElementById("cmScrub"),
    cmSpeedBtn: document.getElementById("cmSpeedBtn"),
    cmExportBtn: document.getElementById("cmExportBtn"),
    cmCopyBtn: document.getElementById("cmCopyBtn"),
    cmCollectBtn: document.getElementById("cmCollectBtn"),
    cmToast: document.getElementById("cmToast"),
    cardStageBtn: document.getElementById("cardStageBtn"),
    cardCloseBtn: document.getElementById("cardCloseBtn"),
    charFaction: document.getElementById("charFaction"),
    charRegion: document.getElementById("charRegion"),
    charCodeName: document.getElementById("charCodeName"),
    charTagline: document.getElementById("charTagline"),
    voiceLink: document.getElementById("voiceLink"),
    charTitle: document.getElementById("charTitle"),
    charFounder: document.getElementById("charFounder"),
    charTraits: document.getElementById("charTraits"),
    charQuote: document.getElementById("charQuote"),
    charProp: document.getElementById("charProp"),
    affinityLv: document.getElementById("affinityLv"),
    affinityVal: document.getElementById("affinityVal"),
    affinityFill: document.getElementById("affinityFill"),
    btnHeadpat: document.getElementById("btnHeadpat"),
    btnTalk: document.getElementById("btnTalk"),
    btnFlip360: document.getElementById("btnFlip360"),
    btnAutoSpin: document.getElementById("btnAutoSpin"),
    axisSelector: document.getElementById("axisSelector"),
    btnWallWaveFlip: document.getElementById("btnWallWaveFlip"),
    stageWrap: document.getElementById("stageWrap"),
    btnPrev: document.getElementById("btnPrev"),
    btnNext: document.getElementById("btnNext"),
    btnSummon: document.getElementById("btnSummon"),
    btnSecretEgg: document.getElementById("btnSecretEgg"),
    tourBtn: document.getElementById("tourBtn"),
    tourBadge: document.getElementById("tourBadge"),
    tourBadgeText: document.getElementById("tourBadgeText"),
    tourStopBtn: document.getElementById("tourStopBtn"),
    cubismBtn: document.getElementById("cubismBtn"),
    voiceBtn: document.getElementById("voiceBtn"),
    moc3FolderInput: document.getElementById("moc3FolderInput"),
    groupLightbox: document.getElementById("groupLightbox"),
    lightboxTitle: document.getElementById("lightboxTitle"),
    lightboxStage: document.getElementById("lightboxStage"),
    lightboxImg: document.getElementById("lightboxImg"),
    lightboxHotspots: document.getElementById("lightboxHotspots"),
    lightboxLoupe: document.getElementById("lightboxLoupe"),
    lightboxLoupeBtn: document.getElementById("lightboxLoupeBtn"),
    lightboxCloseBtn: document.getElementById("lightboxCloseBtn"),
    cleanBtn: document.getElementById("cleanBtn"),
    exitCleanBtn: document.getElementById("exitCleanBtn"),
  };

  const stage = new Live2DStage(el.live2dCanvas);
  const cubism = new CubismStage(el.cubismCanvas);
  const bg = new BgRenderer(el.bgCanvas);
  const fx = new FxRenderer(el.fxCanvas);

  function alignHitZones(rig,sx,sy) {
    const eyeY = (rig.eyeL[1] + rig.eyeR[1]) / 2;
    const split = eyeY - .027;
    const neck = Math.max(eyeY + .04, rig.neck[1]);
    const waist = Math.max(rig.waistY, neck + .08);
    function zone(btn, x, start, end, width) {
      btn.style.left = (50 + (x - .5) * sx * 100) + "%";
      btn.style.top = (50 + (start - .5) * sy * 100) + "%";
      btn.style.width = Math.min(94, width * sx * 100) + "%";
      btn.style.height = (end - start) * sy * 100 + "%";
    }
    zone(el.hitHead, rig.head[0], Math.max(0,split - .14), split, .46);
    zone(el.hitFace, rig.head[0], split, neck, .36);
    zone(el.hitBody, (rig.neck[0] + .5)/2, neck, waist, .62);
    zone(el.hitSkirt, .5, waist, Math.min(.94, Math.max(waist + .16, rig.hemY)), .76);
  }

  function showStageMode(char, active) {
    const bound = state.customMoc3Files.has(char.id) || char.cubismModel;
    state.cubismMode = active;
    $("modelState").textContent = char.product + " · " + (active ? "专属模型" : "动态立绘");
    $("modelHint").textContent = active ? "已加载该角色的专属模型。" : bound ? "可随时切换到专属模型。" : "暂未绑定专属模型，舞台显示本人的动态立绘。";
    $("modelBtn").title = $("modelState").textContent;
    el.cubismBtn.disabled = !bound;
    el.cubismBtn.textContent = active ? "切换到动态立绘" : "使用专属模型";
    el.stageWrap.classList.toggle("is-cubism",active);
    el.cubismBtn.classList.toggle("playing", active);
    el.cubismBtn.setAttribute("aria-pressed", String(active));
    el.live2dCanvas.classList.toggle("hidden-canvas", active);
    el.cubismCanvas.classList.toggle("hidden-canvas", !active);
  }

  async function syncStageModel(char, files) {
    // 先显示本人的立绘，忽略切人、重导或取消前发出的加载请求。
    const revision = ++cubism.revision;
    showStageMode(char, false);
    const source = files || state.customMoc3Files.get(char.id) || char.cubismModel;
    if (!state.preferCubism || !source) return;
    el.cubismBtn.textContent = "加载中…";
    el.cubismBtn.disabled = true;
    $("modelHint").textContent = "正在加载 " + char.product + " 的模型…";
    const ok = await cubism.load(source, revision);
    if (revision !== cubism.revision) return;
    if (ok && files) state.customMoc3Files.set(char.id, files);
    showStageMode(char, ok);
    if (!ok) {
      $("modelHint").textContent = "专属模型加载失败，请检查模型文件和贴图。已恢复本人立绘。";
      if (!modelPanel.open) notify($("modelHint").textContent);
      return;
    }
    el.cubismCanvas.setAttribute("aria-label", char.product + " 专属骨骼模型");
    cubism.triggerMotion("TapBody");
  }

  const $ = id => document.getElementById(id);
  const book = $("voiceBook"), compare = $("compare"), voiceDesk = $("voiceDesk");
  const demoPanel = $("demoPanel"), modelPanel = $("modelPanel");
  const ui = Object.fromEntries([...document.querySelectorAll('[id^="book"]')].map(node => [node.id.slice(4), node]));
  const { groups, titles, levels } = VoiceCatalog;
  const allLines = Object.values(groups).flat();
  let heard = store.read("heard");
  let voiceVolume = store.read("volume");
  let bubbleTimer, idleTimer, summonTimer;
  let greeting = null, idleReady = false;
  const lastAction = new Map();
  const visited = new Set();
  const stageChar = () => CHARACTERS[state.currentIdx];
  const partner = c => CHAR_BY_ID.get(window.AI_LINES[c.id].peer);
  const canHear = (c, key) => VoiceCatalog.canHear(state.affinity[c.id], key);
  const lineID = (c, key) => c.id + "_" + key;
  const heardLine = (c, key) => heard.has(lineID(c, key));
  const stamp = secs => Math.floor(secs / 60) + ":" + String(Math.floor(secs % 60)).padStart(2, "0");
  let statusTimer;
  function notify(message) {
    const box = document.getElementById("siteMessage");
    const host = compare.open ? compare : book.open ? book : el.cardModal.open ? el.cardModal : document.body;
    if (box.parentNode !== host) host.append(box);
    box.textContent = message;
    box.hidden = false;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => box.hidden = true, 3600);
  }
  function savePref(name, value) {
    if (!store.write(name, value)) notify("浏览器未能保存此设置，变更仅本次有效。");
  }
  function showBubble(tag, text, ms = 3200) {
    if (ms && VoiceEngine.current) return;
    clearTimeout(bubbleTimer);
    el.bubbleTag.textContent = tag;
    el.bubbleText.textContent = text;
    el.speechBubble.classList.remove("hidden");
    if (ms) bubbleTimer = setTimeout(() => el.speechBubble.classList.add("hidden"), ms);
  }
  /* 点播面板只接收播放状态快照；不轮询、不新增 audio，发言人与字幕取自唯一播放器。 */
  function deskSnapshot(line, paused, pending) {
    if (!line) return { active:false, pending:!!pending, speaker:"", text:"", paused:false, silent:false, muted:!state.voiceEnabled, source:"" };
    return {
      active: true,
      pending: false,
      speaker: line.source === "book" ? (ui.Speaker.textContent || line.char.product)
        : line.char.product + (line.tag ? " · " + line.tag : ""),
      text: line.text || "",
      paused: paused == null ? VoiceEngine.paused : !!paused,
      silent: !!line.silent,
      muted: !state.voiceEnabled,
      source: line.source
    };
  }
  /* 只在面板打开时推送；舞台等无关播放不刷新隐藏 dialog。 */
  function deskNow(snapshot) {
    if (!window.VoiceDesk || !window.VoiceDesk.isOpen || typeof window.VoiceDesk.syncNow !== "function") return;
    try { window.VoiceDesk.syncNow(snapshot); } catch {}
  }
  function clearLine(line) {
    deskNow(null);
    if (line.source === "compare") return comparison.reset();
    if (line.source === "book") {
      ui.Play.textContent = state.voiceEnabled ? "播放" : "开启声音并播放";
      ui.Time.textContent = stamp(Math.ceil(VoiceCatalog.sequence(bookChar(),selectedLine).duration));
      ui.Seek.value = 0;
      ui.Now.textContent = "0:00";
      ui.Seek.disabled = true;
      ui.Stop.disabled = true;
      ui.List.querySelector(".is-playing")?.classList.remove("is-playing");
    } else if (line.source === "wall") {
      const card = el.wallGrid.querySelector(".talking");
      card?.classList.remove("talking");
      if (card) {
        card.querySelector(".wall-preview").textContent = "试听";
        card.querySelector(".wall-preview").setAttribute("aria-pressed","false");
      }
    } else if (line.source === "card") {
      $("cardVoice").textContent = state.voiceEnabled ? "重听登场" : "开启声音并播放";
    } else {
      el.speechBubble.classList.add("hidden");
      el.speechBubble.classList.remove("voiced");
    }
  }
  function revealLine(line) {
    const { char, source, kind, tag, text, silent } = line;
    if (source === "compare") return;
    greeting = null;
    if (source !== "book") deskNow(deskSnapshot(line, false));
    if (source === "book") {
      if (selectedLine === "partner") {
        book.classList.toggle("partner-first", char !== bookChar());
        ui.Speaker.textContent = char.product + (char === bookChar() ? "　·　接话 2/2" : "　·　开场 1/2");
      } else ui.Speaker.textContent = char.product + "　·　" + titles[kind];
      ui.Text.textContent = text;
      ui.Time.textContent = stamp(Math.ceil(line.duration));
      ui.Play.textContent = "暂停";
      ui.Seek.disabled = ui.Stop.disabled = false;
      ui.List.querySelector('[aria-pressed="true"]')?.classList.add("is-playing");
      deskNow(deskSnapshot(line, false));
      return;
    }
    if (source === "wall") {
      const card = el.wallGrid.querySelector('[data-id="' + char.id + '"]');
      card?.classList.add("talking");
      if (card) {
        card.querySelector(".wall-preview").textContent = "停止";
        card.querySelector(".wall-preview").setAttribute("aria-pressed","true");
      }
      return;
    }
    if (source === "card") {
      $("cardVoice").textContent = silent ? "开启声音并播放" : "暂停语音";
      document.getElementById("cardLine").textContent = text;
      return;
    }
    el.speechBubble.classList.toggle("voiced", !silent);
    el.speechBubble.style.setProperty("--played","0%");
    document.getElementById("linePause").textContent = "暂停";
    showBubble(char.product + " · " + (tag || titles[kind]), text, 0);
  }
  function syncLine(line, seconds, paused) {
    const ratio = Math.min(1, seconds / line.duration);
    if (line.source === "compare") return comparison.sync(ratio,paused);
    deskNow(deskSnapshot(line, paused));
    if (line.source === "book") {
      ui.Seek.disabled = false;
      ui.Play.textContent = paused ? "继续" : "暂停";
      ui.List.querySelector('[aria-pressed="true"]')?.classList.toggle("is-playing", !paused);
      ui.Now.textContent = stamp(seconds);
      ui.Seek.value = Math.round(1000 * ratio);
    } else if (line.source === "card") {
      document.getElementById("cardVoice").textContent = paused ? "继续语音" : "暂停语音";
    } else if (line.source !== "wall") {
      el.speechBubble.style.setProperty("--played", (100 * ratio) + "%");
      document.getElementById("linePause").textContent = paused ? "继续" : "暂停";
    }
  }
  function lineError(line) {
    const msg = "这句语音未能播放，请重试。";
    if (line.source === "compare") return comparison.error(msg);
    deskNow({ active:false, error:msg, muted:!state.voiceEnabled, source:line.source });
    if (line.source === "book") { ui.Stop.disabled = true; ui.Hint.textContent = msg; }
    else if (line.source === "card") showCmToast(msg);
    else if (line.source === "wall") {
      const card = el.wallGrid.querySelector(`[data-id="${line.char.id}"]`);
      if (card) {
        const toast = card.querySelector(".wall-card-toast");
        toast.textContent = msg;
        card.classList.toggle("talking", true);
        setTimeout(() => {
          if (toast.textContent === msg) {
            card.classList.remove("talking");
            toast.textContent = line.text;
          }
        }, 2500);
      }
    } else showBubble(line.char.product, msg);
  }
  function rememberLine({ char, kind, source, hasReply }) {
    if (["wall","tour","card","compare"].includes(source) || hasReply || !allLines.includes(kind)) return;
    if (source === "intro" && kind === "quote") greeting = { id: char.id, until: performance.now() + 12000 };
    heard = store.read("heard");
    heard.add(lineID(char, kind));
    if (!store.write("heard", heard)) notify("已听记录仅在本页有效，原记录已保留。");
    if (book.open && char === bookChar()) updateBookLocks();
  }
  function interrupt() {
    VoiceEngine.stop();
    clearTimeout(bubbleTimer);
    clearTimeout(summonTimer);
    el.summonFlash.classList.remove("active");
    el.speechBubble.classList.add("hidden");
  }
  /* 音量为 0 视作静音：保留上一次非零音量，不把音量偏好写成 0；解除静音后原样恢复。 */
  function setVolume(value, persist = false) {
    const v = Math.min(1, Math.max(0, Number(value) || 0));
    if (v <= 0) { if (state.voiceEnabled) setVoice(false); return; }
    VoiceEngine.setVolume(v);
    ui.Volume.value = $("compareVolume").value = Math.round(v * 100);
    if (persist) savePref("volume", v);
  }
  function setVoice(on, persist = true) {
    state.voiceEnabled = on;
    Sfx.mute(!on);
    for (const btn of [el.voiceBtn, $("compareSound")]) {
      btn.classList.toggle("playing", on);
      btn.textContent = on ? "声音开" : "已静音";
      btn.setAttribute("aria-label",on ? "静音全部声音" : "开启声音");
      btn.title = on ? "静音全部声音" : "开启声音";
      btn.setAttribute("aria-pressed",String(on));
    }
    if (!on) { greeting = null; interrupt(); }
    if (book.open && !VoiceEngine.current) previewLine(selectedLine);
    if (el.cardModal.open) $("cardVoice").textContent = on ? "播放登场语音" : "开启声音并播放";
    if (compare.open) comparison.error();
    if (persist) savePref("enabled",on);
    deskNow(deskSnapshot(VoiceEngine.current));
    noteActivity();
  }
  function stageReady() {
    return !document.hidden && !document.querySelector("dialog[open]") && state.view === "stage" && !state.tourMode;
  }
  function noteActivity() {
    clearTimeout(idleTimer);
    if (!stageReady() || state.autoSpin || !state.voiceEnabled || state.clean || !ui.Idle.checked || !idleReady) return;
    idleTimer = setTimeout(() => {
      if (!stageReady() || state.autoSpin || state.clean || VoiceEngine.current || !state.voiceEnabled ||
          !ui.Idle.checked || document.activeElement === el.dockSearch || el.hudLeft.classList.contains("mobile-open")) return;
      VoiceEngine.play(stageChar(), "idle", "idle");
    }, 35000);
  }
  function takeTurn(key) {
    if (!stageReady()) return false;
    const time = performance.now(), target = stageChar().id + key;
    if (time - (lastAction.get(target) ?? -Infinity) < 650) return false;
    lastAction.set(target,time);
    interrupt();
    return true;
  }
  function enterStage(char, from) {
    const hour = new Date().getHours();
    const reply = greeting && greeting.id === from && partner(char)?.id === from && performance.now() <= greeting.until;
    const key = reply ? "partner" : !visited.has(char.id) ? "quote" : hour >= 6 && hour < 18 ? "day" : "night";
    visited.add(char.id);
    VoiceEngine.play(char, key, "intro", reply ? "回应 " + partner(char).product : titles[key]);
    noteActivity();
  }



  let category = "日常", selectedLine = "quote", bookIndex = 0;
  const bookChar = () => CHARACTERS[bookIndex];
  const lineHint = {
    quote: "本次打开舞台后，第一次选择这位角色时播放。",
    day: "再次选择角色时，按设备时间在 06:00 至 18:00 前问候。",
    night: "再次选择角色时，按设备时间在 18:00 至次日 06:00 前问候。",
    idle: "在舞台互动后静候 35 秒。每次停留只说一次，可关闭待机闲聊。",
    quote2: "在舞台轻触道具，或点「交谈」轮流听取。",
    quote3: "在舞台点「交谈」轮流听取。",
    headpat: "在舞台轻触头部，两句交替播放。",
    headpat2: "在舞台轻触头部，两句交替播放。",
    poke: "在舞台轻触角色的脸颊。",
    skirt: "在舞台轻触角色的裙摆。",
  };
  function labelFor(key) {
    return key === "partner" ? "与 " + partner(bookChar()).product + " 同台" : titles[key];
  }
  function updateBookCount() {
    const c = bookChar();
    const count = allLines.filter(k => canHear(c,k)).length;
    const listened = allLines.filter(k => canHear(c,k) && heardLine(c,k)).length;
    ui.Total.textContent = `已解锁 ${count}/${allLines.length}　已听 ${listened}`;
    ui.Level.textContent = "羁绊 Lv." + getAffinityLevel(c);
  }
  function updateBookLocks() {
    const c = bookChar();
    for (const row of ui.List.children) {
      const key = row.dataset.key, locked = !canHear(c,key);
      const listened = heardLine(c,key);
      row.classList.toggle("locked",locked);
      row.classList.toggle("heard",!locked && listened);
      row.title = locked ? "查看解锁条件" : listened ? "已听，点按回放" : "点按播放";
      row.querySelector("small:last-of-type").textContent = locked ? "Lv." + levels[key] :
        stamp(Math.ceil(VoiceCatalog.sequence(c,key).duration));
    }
    updateBookCount();
  }
  function previewLine(key) {
    const c = bookChar(), locked = !canHear(c,key);
    selectedLine = key;
    book.classList.toggle("duet", key === "partner");
    book.classList.remove("partner-first");
    ui.Partner.hidden = key !== "partner";
    if (!ui.Partner.hidden) {
      const other = partner(c);
      setArt(ui.Partner, other);
      ui.Partner.alt = other.product;
    }
    for (const row of ui.List.children) row.setAttribute("aria-pressed", String(row.dataset.key === key));
    ui.Speaker.textContent = labelFor(key);
    ui.Text.textContent = locked ? "这段心声还未解锁" : VoiceCatalog.text(c,key);
    ui.Hint.textContent = locked ? `在赛博舞台互动或送礼，羁绊达到 Lv.${levels[key]} 后解锁。` :
      key === "partner" ? `先听 ${partner(c).product} 的开场，再听 ${c.product} 接话。` :
      lineHint[key] || (category === "场景" ? "回听「" + titles[key] + "」的场景台词，舞台布景保持不变。" :
      category === "羁绊" ? `羁绊 Lv.${levels[key]} 解锁，可重复回听。` : "在舞台赠送这件礼物时播放。");
    ui.Time.textContent = locked ? "—" : stamp(Math.ceil(VoiceCatalog.sequence(c,key).duration));
    ui.Now.textContent = "0:00";
    ui.Seek.value = 0;
    ui.Seek.disabled = ui.Stop.disabled = true;
    ui.Play.disabled = locked;
    ui.Replay.disabled = locked || !state.voiceEnabled;
    ui.Play.textContent = locked ? "未解锁" : state.voiceEnabled ? "播放" : "开启声音并播放";
  }
  function playBook(key, index = 0) {
    const c = bookChar();
    if (!book.open || compare.open || document.hidden) return;
    VoiceEngine.stop();
    if (key !== selectedLine) ui.List.querySelector('[data-key="' + key + '"]')?.scrollIntoView({block:"nearest"});
    previewLine(key);
    if (!canHear(c,key) || !state.voiceEnabled) return;
    const {parts} = VoiceCatalog.sequence(c,key);
    const part = parts[index];
    const line = VoiceEngine.play(CHAR_BY_ID.get(part.id),part.key,"book");
    if (!line) return;
    line.hasReply = index + 1 < parts.length;
    line.next = () => {
      ui.Stop.disabled = true;
      if (!book.open || compare.open || bookChar() !== c || key !== selectedLine || !state.voiceEnabled) return;
      if (line.hasReply) return playBook(key,index + 1);
      if (!ui.Auto.checked) return;
      const tracks = groups[category];
      const next = tracks.slice(tracks.indexOf(key)+1).find(k => canHear(c,k));
      if (next) playBook(next);
      else ui.Hint.textContent = "本类已播完。";
    };
  }
  function renderBook() {
    const c = bookChar();
    const num = CHARACTERS.indexOf(c)+1;
    ui.Role.value = c.id;
    ui.Faction.textContent = String(num).padStart(2,"0") + "　/　" + c.faction;
    ui.Name.textContent = c.title;
    ui.Tone.textContent = window.AI_VOICES[c.id].tone;
    setArt(ui.Art, c);
    ui.Art.alt = c.product;
    ui.Compare.href = "voice.html?id=" + c.id;
    for (const tab of ui.Tabs.children) tab.setAttribute("aria-pressed", String(tab.textContent === category));
    ui.List.replaceChildren();
    groups[category].forEach((key,index) => {
      const row = document.createElement("button");
      row.dataset.key = key;
      row.className = "book-row";
      row.innerHTML = `<small>0${index+1}</small><span></span><small></small><i aria-hidden="true"></i>`;
      row.querySelector("span").textContent = labelFor(key);
      row.onclick = () => {
        if (!state.voiceEnabled || !canHear(c,key)) {
          VoiceEngine.stop();
          previewLine(key);
        } else if (selectedLine === key && VoiceEngine.current) VoiceEngine.toggle();
        else playBook(key);
      };
      ui.List.append(row);
    });
    updateBookLocks();
    ui.List.scrollTop = 0;
    previewLine(selectedLine);
  }
  function openBook() {
    if (!stageReady()) return;
    stopDemo();
    interrupt();
    bookIndex = state.currentIdx;
    greeting = null;
    category = "日常";
    selectedLine = "quote";
    renderBook();
    book.showModal();
    ui.List.querySelector('[aria-pressed="true"]').focus({preventScroll:true});
  }
  for (const c of CHARACTERS) ui.Role.add(new Option(c.product,c.id));
  for (const name of Object.keys(groups)) {
    const tab = document.createElement("button");
    tab.textContent = name;
    tab.onclick = () => {
      if (name === category) return;
      VoiceEngine.stop();
      category = name;
      selectedLine = groups[name][0];
      renderBook();
    };
    ui.Tabs.append(tab);
  }
  function changeBookRole(index) {
    VoiceEngine.stop();
    bookIndex = (index + CHARACTERS.length) % CHARACTERS.length;
    if (window.VoiceDesk && typeof window.VoiceDesk.syncRole === "function") window.VoiceDesk.syncRole(bookChar().id);
    renderBook();
  }
  ui.Role.onchange = () => changeBookRole(ui.Role.selectedIndex);
  ui.Prev.onclick = () => changeBookRole(bookIndex - 1);
  ui.Next.onclick = () => changeBookRole(bookIndex + 1);
  ui.Stage.onclick = () => goStage(bookChar().id);
  ui.Play.onclick = () => {
    if (!state.voiceEnabled) setVoice(true);
    if (VoiceEngine.current) VoiceEngine.toggle();
    else playBook(selectedLine);
  };
  ui.Replay.onclick = () => playBook(selectedLine);
  ui.Stop.onclick = () => { VoiceEngine.stop(); previewLine(selectedLine); };
  ui.Seek.oninput = () => VoiceEngine.seek(Number(ui.Seek.value) / 1000);
  for (const input of [ui.Volume, $("compareVolume")]) {
    input.oninput = () => setVolume(Number(input.value) / 100,true);
  }
  $("compareSound").onclick = () => setVoice(!state.voiceEnabled);
  ui.Idle.checked = store.read("idle");
  ui.Idle.onchange = () => savePref("idle",ui.Idle.checked);
  document.getElementById("voiceOpen").onclick = openBook;
  document.getElementById("linePause").onclick = () => VoiceEngine.toggle();
  document.getElementById("lineStop").onclick = interrupt;
  document.getElementById("cardVoice").onclick = () => {
    if (!activeModalChar) return;
    if (!state.voiceEnabled) { interrupt(); setVoice(true); }
    if (VoiceEngine.current?.source === "card") VoiceEngine.toggle();
    else VoiceEngine.play(activeModalChar.char, "quote", "card");
  };
  ui.Close.onclick = () => closePanel(book);

  /* ===== 语音点播最小适配层（第二阶段） =====
     只把 VoiceIntent 解析成功的结果接到档案已有的 renderBook / playBook /
     setVolume / setVoice / VoiceEngine 上。不新增播放器、不改舞台角色、
     不改快捷键、对比试听或分类连播。 */
  const voiceAdapter = (() => {

    function feedback(message, loud = false) {
      ui.Hint.textContent = message;
      if (loud) notify(message);
    }
    function blocked(message) {
      feedback(message, true);
      return { executed: false, message };
    }
    function categoryFor(key) {
      for (const name of Object.keys(groups)) if (groups[name].includes(key)) return name;
      return null;
    }
    function selectBookRole(id) {
      const c = CHAR_BY_ID.get(Number(id));
      if (!c) return false;
      const index = CHARACTERS.indexOf(c);
      if (index < 0) return false;
      if (index !== bookIndex) changeBookRole(index);
      return true;
    }
    /* 开播反馈只给一条短句：单句「正在播放 X 的Y」；双人「A 与 B 正在对话」。
       字幕与发言人由播放条单独跟随切换，不在反馈里重复角色/台词。 */
    function playNotice(char, key, duet) {
      if (duet) {
        const mate = partner(char);
        return `${mate ? mate.product : "搭档"} 与 ${char.product} 正在对话`;
      }
      return `正在播放 ${char.product} 的${titles[key] || "语音"}`;
    }

    function playCommand(result) {
      const c = CHAR_BY_ID.get(Number(result.id));
      if (!c) return blocked("没有找到这条口令里的角色。");
      if (!book.open || compare.open) return blocked("请先打开语音档案再点播。");
      if (!state.voiceEnabled) return blocked("当前已静音；请自行开启声音后再点播，此处没有替你开启。");
      const key = result.key;
      if (!key || !titles[key]) return blocked("没有识别到可播放的台词。");
      if (!canHear(c, key)) return blocked(`${c.product} 的「${titles[key]}」尚未解锁，需羁绊 Lv.${levels[key] || 1}。`);
      if (!selectBookRole(c.id)) return blocked("档案中没有这位角色。");

      const active = bookChar();
      const categoryNext = categoryFor(key);
      if (categoryNext && categoryNext !== category) category = categoryNext;
      selectedLine = key;
      renderBook();
      if (!canHear(active, key) || !state.voiceEnabled) return blocked("这段语音仍不满足播放条件。");

      playBook(key, 0);
      if (!VoiceEngine.current) return blocked("这句语音未能开始播放，请重试。");
      const msg = playNotice(active, key, result.type === "duet");
      feedback(msg);
      return { executed: true, roleId: active.id, message: msg, notice: true };
    }

    function stepLine(direction) {
      if (!state.voiceEnabled) return blocked("当前已静音；请自行开启声音后再切换，此处没有替你开启。");
      const c = bookChar();
      const tracks = groups[category] || [];
      if (!tracks.length) return blocked("当前分类没有可播放的语音。");
      const at = Math.max(0, tracks.indexOf(selectedLine));
      for (let i = 1; i <= tracks.length; i++) {
        const key = tracks[(at + direction * i + tracks.length * 2) % tracks.length];
        if (!canHear(c, key)) continue;
        selectedLine = key;
        playBook(key, 0);
        if (!VoiceEngine.current) return blocked("这句语音未能开始播放，请重试。");
        const msg = playNotice(c, key, false);
        feedback(msg);
        return { executed: true, roleId: c.id, message: msg, notice: true };
      }
      return blocked("本类没有其他已解锁的语音。");
    }

    function control(result) {
      const action = result.action;
      const line = VoiceEngine.current;

      if (action === "pause" || action === "resume") {
        if (!line) return blocked(action === "pause" ? "当前没有正在播放的语音。" : "当前没有可继续的语音。");
        if (line.silent) return blocked("当前是静音字幕播放，没有可暂停 / 继续的音频。");
        if (line.load) return blocked("语音仍在载入，请稍候再暂停 / 继续。");
        if (action === "pause" && VoiceEngine.paused) {
          const msg = "已经处于暂停状态，未重复切换。";
          feedback(msg, true);
          return { executed: true, message: msg };
        }
        if (action === "resume" && !VoiceEngine.paused) {
          const msg = "当前正在播放，无需继续。";
          feedback(msg, true);
          return { executed: true, message: msg };
        }
        VoiceEngine.toggle();
        const msg = action === "pause" ? "已暂停" : "已继续";
        feedback(msg, true);
        return { executed: true, message: msg };
      }

      if (action === "stop") {
        VoiceEngine.stop();
        previewLine(selectedLine);
        const msg = "已停止播放。";
        feedback(msg, true);
        return { executed: true, message: msg };
      }

      if (action === "repeat") {
        /* 再听只跟随当前档案与当前选中的台词，不保留跨角色、跨台词的旧目标。 */
        const c = bookChar();
        return playCommand({
          ok: true, type: "play", action: "play",
          id: c.id, key: selectedLine, title: titles[selectedLine]
        });
      }

      if (action === "next" || action === "prev") return stepLine(action === "next" ? 1 : -1);

      if (action === "volume_up" || action === "volume_down") {
        const delta = Number.isFinite(result.delta) ? result.delta : (action === "volume_up" ? 0.1 : -0.1);
        const value = Math.min(1, Math.max(0, Number(voiceVolume || 0) + delta));
        setVolume(value, true);
        const msg = state.voiceEnabled ? `音量 ${Math.round(value * 100)}%` : "已静音";
        feedback(msg, true);
        return { executed: true, message: msg };
      }

      if (action === "volume_set") {
        if (!Number.isFinite(result.value)) return blocked("没有解析出有效音量。");
        const value = Math.min(1, Math.max(0, result.value));
        setVolume(value, true);
        const msg = state.voiceEnabled ? `音量 ${Math.round(value * 100)}%` : "已静音";
        feedback(msg, true);
        return { executed: true, message: msg };
      }

      if (action === "mute" || action === "unmute") {
        const wantOn = action === "unmute";
        if (state.voiceEnabled === wantOn) {
          const msg = wantOn ? "声音已开启。" : "已静音。";
          feedback(msg, true);
          return { executed: true, message: msg };
        }
        setVoice(wantOn);
        const msg = wantOn ? "已开启声音。" : "已静音。";
        feedback(msg, true);
        return { executed: true, message: msg };
      }

      return blocked("暂不支持这个控制口令：" + action);
    }

    function apply(result) {
      if (!result || !result.ok) {
        return blocked("未执行：" + ((result && result.hint) || (result && result.reason) || "口令无法解析"));
      }
      try {
        return (result.type === "play" || result.type === "duet") ? playCommand(result) : control(result);
      } catch (error) {
        return blocked("执行语音口令时出错：" + String(error && error.message || error));
      }
    }

    /* 点播面板上的按钮都走这里：仍是用户明确点击，复用同一套控制口令逻辑。 */
    function deskControl(name) {
      const map = {
        pause:"pause", resume:"resume", repeat:"repeat", stop:"stop",
        unmute:"unmute", mute:"mute", next:"next", prev:"prev",
        volume_up:"volume_up", volume_down:"volume_down"
      };
      const action = map[name];
      if (!action) return blocked("暂不支持这个操作：" + name);
      return apply({ ok:true, type:"control", action });
    }
    /* 重复只跟随当前档案的 selectedLine，无跨会话目标。 */
    return { apply, deskControl };
  })();

  if (window.VoiceDesk && typeof window.VoiceDesk.configure === "function") {
    /* 已解锁台词标题：只从当前角色已可听的台词生成，绝不暴露锁定内容。 */
    function deskUnlocked(id) {
      const c = CHAR_BY_ID.get(Number(id));
      if (!c) return [];
      return allLines.filter(k => canHear(c, k)).map(k => titles[k]);
    }
    window.VoiceDesk.configure({
      getRoleId: () => bookChar().id,
      execute: result => voiceAdapter.apply(result),
      control: name => voiceAdapter.deskControl(name),
      getNow: () => deskSnapshot(VoiceEngine.current),
      describeRole: id => ({ unlocked: deskUnlocked(id) }),
      describeResult: result => {
        if (!result || !result.ok || (result.type !== "play" && result.type !== "duet")) return { locked: false };
        const c = CHAR_BY_ID.get(Number(result.id));
        return { locked: !c || !canHear(c, result.key), level: levels[result.key] || 1 };
      }
    });
  }

  for (const link of [ui.Compare, el.voiceLink]) {
    link.onclick = event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      link.focus({preventScroll:true});
      comparison.open(link === ui.Compare ? bookChar() : stageChar());
    };
  }
  for (const event of ["pointerdown","keydown"]) {
    document.addEventListener(event, () => { idleReady = true; noteActivity(); }, true);
  }
  function leavePage() {
    greeting = null;
    clearTimeout(idleTimer);
    stopDemo();
    interrupt();
    if (book.open) previewLine(selectedLine);
  }
  function refreshStorage(key = null) {
    const field = key && store.field(key);
    if (key && !field) return;
    const changed = name => !field || field === name;
    if (changed("cards")) syncCollection(store.read("cards"));
    if (changed("volume")) setVolume(store.read("volume"));
    if (changed("idle")) ui.Idle.checked = store.read("idle");
    if (changed("enabled")) {
      const enabled = store.read("enabled");
      if (state.voiceEnabled !== enabled) setVoice(enabled,false);
    }
    if (changed("heard")) heard = store.read("heard");
    if (changed("affinity")) {
      const before = getAffinityLevel(bookChar());
      state.affinity = store.read("affinity");
      updateAffinityUI(stageChar());
      if (book.open && before !== getAffinityLevel(bookChar())) {
        if (!canHear(bookChar(),selectedLine)) interrupt();
        if (!VoiceEngine.current) renderBook();
      }
      if (compare.open) comparison.refresh();
    }
    if (book.open && (changed("heard") || changed("affinity"))) updateBookLocks();
    if (!field || changed("idle") || changed("enabled")) noteActivity();
  }
  window.addEventListener("storage", event => refreshStorage(event.key));
  window.addEventListener("pageshow", event => { if (event.persisted) refreshStorage(); });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) leavePage();
    else refreshStorage();
  });
  window.addEventListener("pagehide", leavePage);

  const comparison = (() => {
    const all = CHARACTERS, chars = CHAR_BY_ID, voices = window.AI_VOICES, scenes = titles;
    const recommended = id => voices[id]?.contrastId ?? window.AI_LINES[id]?.peer;
    const allowed = (id,key) => canHear(chars.get(id),key);
    function error(message='') {
      $('error').textContent = message;
      $('error').hidden = !message;
    }
    const valid = chars.size >= 3 && all.every(c => voices[c.id] && chars.has(recommended(c.id)) && c.id !== recommended(c.id));
    $('count').textContent = chars.size + ' 位角色 · ' + chars.size * Object.keys(scenes).length + ' 段语音';
    let scene = 'test', blind = false, current = null;
    const pair = [];
    let directSelection = null;
    const cards = ['A','B'].map((letter,i) => {
      const node = $('panel').content.cloneNode(true);
      const card = node.querySelector('.voice');
      const info = node.querySelector('.analysis');
      const select = card.querySelector('select');
      card.setAttribute('aria-label','声音 ' + letter);
      select.setAttribute('aria-label','选择角色 ' + letter);
      let group;
      all.forEach(c => {
        if (group?.label !== c.faction) {
          group = document.createElement('optgroup');
          group.label = c.faction;
          select.append(group);
        }
        group.append(new Option(c.product,c.id));
      });
      select.onchange = () => {
        pair[i] = Number(select.value);
        if (i === 0) {
          pair[1] = recommended(pair[0]);
          if (directSelection !== null) directSelection = pair[0];
        }
        render();
      };
      card.querySelector('.listen').onclick = () => play(i);
      card.querySelector('.anon').textContent = '声音 ' + letter;
      card.querySelector('.blindmark').textContent = letter;
      const progress = card.querySelector('progress');
      progress.setAttribute('aria-label','声音 ' + letter + ' 播放进度');
      info.querySelector('.peer').onclick = () => {
        pair[1-i] = recommended(pair[i]);
        if (i === 1 && directSelection !== null) directSelection = pair[0];
        render();
      };
      $('players').append(card);
      $('analysis').append(info);
      return {card,info,letter,select,progress};
    });
    for (const id of ["test", ...allLines]) {
      const b = document.createElement('button');
      b.textContent = scenes[id];
      b.dataset.clip = id;
      b.onclick = () => { scene = id; render(); };
      $('scenes').append(b);
    }
    function sync(ratio=0,paused=false) {
      cards.forEach(({card,letter,progress},i) => {
        const active = i === current && !paused;
        card.classList.toggle('playing',active);
        const listen = card.querySelector('.listen');
        const text = (active ? '暂停 ' : i === current ? '继续 ' : '播放 ') + letter;
        if (listen.textContent !== text) listen.textContent = text;
        progress.value = i === current ? ratio : 0;
      });
    }
    function reset() { current = null; sync(); }
    function play(i) {
      if (!allowed(pair[i], scene)) return;
      if (!state.voiceEnabled) return error("当前已静音。请点击「已静音」开启声音，再试听。");
      if (i === current) return VoiceEngine.toggle();
      error();
      VoiceEngine.stop();
      current = i;
      if (!VoiceEngine.play(chars.get(pair[i]),scene,"compare")) reset();
    }
    function render() {
      VoiceEngine.stop();
      reset();
      error();
      $('scenes').hidden = $('analysis').hidden = blind;
      $('another').hidden = !blind;
      $('blind').textContent = blind ? '揭晓角色' : '盲听这组';
      $('tip').textContent = blind
        ? '已随机分配 A、B 并隐藏身份。轮流听同一句话，再揭晓角色。'
        : (scene === "test" ? "同句对比 · 两人朗读同一段文字，可盲听辨别声线。" :
           scene === "partner" ? "搭档接话 · 只对比两人的接话，完整对话请到语音档案收听。" :
           "同场景对照 · 两位角色有各自的台词。") + " 试听不计入已听。";
      for (const btn of $('scenes').children) btn.setAttribute('aria-pressed',String(btn.dataset.clip === scene));
      cards.forEach(({card,info,letter,select},i) => {
        const c = chars.get(pair[i]), v = voices[c.id];
        card.classList.toggle('anonymous',blind);
        card.style.setProperty('--ink',blind ? 'var(--side)' : c.accent);
        card.querySelector('.choose').hidden = card.querySelector('.profile').hidden = card.querySelector('.quote').hidden = blind;
        card.querySelector('.anon').hidden = card.querySelector('.blindmark').hidden = !blind;
        if (blind) { card.querySelector('.listen').disabled = false; return; }
        for (const opt of select.options) opt.disabled = i === 1 && Number(opt.value) === pair[0];
        select.value = c.id;
        const image = card.querySelector('img');
        if (image.dataset.id !== String(c.id)) {
          image.dataset.id = c.id;
          setArt(image,c);
        }
        card.querySelector('h2').textContent = c.title;
        card.querySelector('.traits').textContent = c.traits.join(' · ');
        card.querySelector('.tone').textContent = v.tone;
        const locked = !allowed(c.id, scene);
        card.querySelector('.listen').disabled = locked;
        card.querySelector('.quote').textContent = locked ? '赛博舞台羁绊达到 Lv.' + VoiceCatalog.levels[scene] + ' 后解锁' : '“' + VoiceCatalog.text(c,scene) + '”';
        info.querySelector('h3').textContent = letter + '　' + c.product;
        for (const key of ['reference','delivery','reason','contrast']) info.querySelector('.'+key).textContent = v[key];
        const peer = info.querySelector('.peer');
        peer.disabled = recommended(c.id) === pair[1-i];
        peer.textContent = (peer.disabled ? '与 ' : '切换对照至 ') + chars.get(recommended(c.id)).product + (peer.disabled ? ' 的区别' : ' ↗');
      });
    }
    $('blind').onclick = () => {
      blind = !blind;
      if (blind) {
        scene = 'test';
        if (Math.random() < 0.5) pair.reverse();
      }
      render();
    };
    $('another').onclick = () => {
      const pool = all.filter(c => !pair.includes(c.id));
      pair[0] = pool[Math.floor(Math.random()*pool.length)].id;
      pair[1] = recommended(pair[0]);
      if (Math.random() < 0.5) pair.reverse();
      render();
    };
    function open(c, direct = false) {
      directSelection = direct ? c.id : null;
      stopDemo();
      interrupt();
      if (book.open) previewLine(selectedLine);
      $("compareClose").textContent = book.open ? "返回语音档案" : "返回赛博舞台";
      compare.showModal();
      compare.scrollTop = 0;
      if (!valid) {
        $("blind").disabled = true;
        return error("角色或声线资料未加载完整，请检查本地项目文件。");
      }
      scene = "test";
      blind = false;
      pair[0] = c.id;
      pair[1] = recommended(c.id);
      render();
    }
    function restore() {
      if (directSelection !== null && directSelection !== stageChar().id) {
        selectCharacter(CHARACTERS.indexOf(chars.get(directSelection)),true);
      }
      directSelection = null;
    }
    return { open, sync, reset, error, restore, refresh() { if (valid && levels[scene]) render(); } };
  })();
  $("compareClose").onclick = () => closePanel(compare);

  function spawnDanmaku(text) {
    if (state.clean || document.querySelector("dialog[open]") || state.view !== "stage") return;
    const node = document.createElement("div");
    node.className = "danmaku-item";
    node.textContent = text;
    node.style.setProperty("--track", `${8 + Math.random() * 68}%`);
    el.danmakuLayer.appendChild(node);
    setTimeout(() => node.remove(), 7800);
  }

  function getAffinityLevel(char) {
    return VoiceCatalog.level(state.affinity[char.id]);
  }

  function updateAffinityUI(char) {
    const pts = Math.max(0,Number(state.affinity[char.id]) || 0);
    const lv = getAffinityLevel(char);
    document.getElementById("voiceCount").textContent = allLines.filter(key => canHear(char,key)).length + " / " + allLines.length;
    const rem = lv >= 10 ? 10 : pts % 10;
    el.affinityLv.textContent = `Lv.${lv}`;
    el.affinityVal.textContent = lv >= 10 ? "MAX 羁绊" : `${rem} / 10`;
    el.affinityFill.style.width = `${Math.max(8, (rem / 10) * 100)}%`;
    const isMax = lv >= 10;
    el.btnSecretEgg.classList.toggle("hidden", !isMax);
    if (el.hudRight) el.hudRight.classList.toggle("max-bond", isMax);
  }

  function triggerSecretEgg() {
    const char = stageChar();
    if (!stageReady() || !canHear(char, "secret") || !takeTurn("secret")) return;
    stage.triggerSecret();
    cubism.triggerMotion("TapBody");
    fx.burstSupernova(window.innerWidth * 0.5, window.innerHeight * 0.45, char.accent);
    Sfx.ssr();
    VoiceEngine.play(char, "secret", "unlock", "满级心声");
    spawnDanmaku(`👑 恭喜达成【${char.codeName}】Lv.10 满级羁绊！专属觉醒演出启动！`);
  }

  function addAffinity(char, delta) {
    state.affinity = store.read("affinity");
    const prevLv = getAffinityLevel(char);
    const before = state.affinity[char.id] || 0;
    state.affinity[char.id] = Math.min(Number.MAX_SAFE_INTEGER,before + delta);
    if (!store.write("affinity", state.affinity)) notify("好感度未能保存，仅本次有效。");
    updateAffinityUI(char);
    const unlocked = Object.keys(levels).find(key => prevLv < levels[key] && canHear(char,key));
    return { gain:state.affinity[char.id] - before, unlocked };
  }

  function selectCharacter(idx, silent = false) {
    if (!CHARACTERS.length) return;
    const from = stageChar().id;
    if (!silent && !state.tourMode && idx === state.currentIdx && VoiceEngine.current?.source === "intro") return;
    interrupt();
    state.currentIdx = (idx + CHARACTERS.length) % CHARACTERS.length;
    const char = CHARACTERS[state.currentIdx];
    const [r, g, b] = hexToRgb(char.accent);
    document.documentElement.style.setProperty("--accent", char.accent);
    document.documentElement.style.setProperty("--accent-rgb", `${r}, ${g}, ${b}`);

    el.charFaction.textContent = char.faction;
    el.charRegion.textContent = char.region;
    el.charCodeName.textContent = char.codeName;
    el.charCodeName.style.setProperty("--letters", char.codeName.length);
    el.charTagline.textContent = char.tagline;
    el.voiceLink.href = "voice.html?id=" + char.id;
    el.voiceLink.firstElementChild.textContent = window.AI_VOICES[char.id].tone;
    el.charTitle.textContent = char.title;
    el.charFounder.textContent = `× ${char.founder}`;
    el.charQuote.textContent = "“" + VoiceCatalog.text(char, "quote") + "”";
    el.charProp.textContent = char.prop;
    el.charTraits.innerHTML = char.traits.map((t) => `<span class="trait-pill">${t}</span>`).join("");

    updateAffinityUI(char);
    stage.setCharacter(char);
    setDrawer(false);
    syncStageModel(char);

    updateSelection();

    if (!silent) {
      Sfx.switchChar();
      fx.burstTransition(window.innerWidth * 0.5, window.innerHeight * 0.48, char.accent);
      if (state.tourMode) VoiceEngine.play(char, "quote", "tour");
      else enterStage(char,from);
    }
  }

  function pickVoiceLine(char, mode) {
    const pool = mode === "headpat" ? char.headpatQuotes : char.quotes;
    const key = char.id + "_" + mode;
    const idx = state.lineCursors.get(key) ?? (mode === "quote" ? 1 : 0);
    state.lineCursors.set(key, (idx + 1) % pool.length);
    return idx ? mode + (idx + 1) : mode;
  }

  const interactions = {
    headpat: { gain:2, effect:"hearts", count:18, y:.22, message:"摸摸头" },
    poke:    { gain:2, effect:"hearts", count:10, y:.28, message:"害羞地眨了眨眼" },
    quote:   { gain:2, effect:"sparks", count:22, y:.46 },
    skirt:   { gain:2, effect:"sparks", count:20, y:.68, message:"裙摆泛起微光" },
    heart:   { gain:3, effect:"hearts", count:28, gift:true, message:"收到了小心心" },
    wand:    { gain:5, effect:"sparks", count:38, gift:true, message:"用魔法棒点亮了舞台" },
    clock:   { gain:10, effect:"clock", gift:true, message:"启动了时空表盘" },
  };
  function interact(key, event) {
    const action = interactions[key];
    if (!action || !takeTurn(key)) return;
    const char = stageChar();
    const kind = key === "headpat" || key === "quote" ? pickVoiceLine(char,key) : key;
    const x = event?.detail ? event.clientX : innerWidth * .5;
    const y = event?.detail ? event.clientY : innerHeight * (action.y ?? .48);
    if (key === "headpat") stage.triggerHeadpat();
    else if (key === "poke") stage.triggerPoke();
    else if (key === "skirt") stage.triggerSkirt();
    else stage.triggerBounce(action.gift ? 1.1 : 1);
    if (!action.gift) cubism.triggerMotion("TapBody");
    if (action.effect === "hearts") fx.burstHearts(x,y,action.count);
    else if (action.effect === "sparks") fx.burstSparks(x,y,char.accent,action.count);
    else fx.burstClock(x,y,char.accent);
    if (action.gift) Sfx.gift();
    else if (action.effect === "hearts") Sfx.headpat();
    else Sfx.talk();
    const { gain, unlocked } = addAffinity(char,action.gain);
    const feedback = titles[kind] + " · 好感度 +" + gain + (unlocked ? " · 新语音已解锁" : "");
    const line = VoiceEngine.play(char,kind,action.gift ? "gift" : "stage",feedback);
    if (line && unlocked) line.next = () => {
      if (!stageReady() || stageChar() !== char) return;
      if (unlocked === "secret") triggerSecretEgg();
      else VoiceEngine.play(char,unlocked,"unlock","羁绊 Lv." + levels[unlocked] + " · " + titles[unlocked]);
    };
    if (action.message) spawnDanmaku(char.product + " · " + action.message);
  }

  function triggerSummon() {
    if (!takeTurn("summon")) return;
    stopDemo();
    const next = (state.currentIdx + 1 + Math.floor(Math.random() * (CHARACTERS.length - 1))) % CHARACTERS.length;
    el.summonFlash.classList.add("active");
    Sfx.ssr();
    summonTimer = setTimeout(() => {
      if (!stageReady()) return;
      selectCharacter(next, true);
      const char = CHARACTERS[state.currentIdx];
      visited.add(char.id);
      VoiceEngine.play(char, "quote", "intro", "随机登场");
      fx.burstClock(window.innerWidth * 0.5, window.innerHeight * 0.48, char.accent);
      spawnDanmaku("✨ 随机召唤 · " + char.product);
      if (!filtered.includes(char)) notify("已召唤 " + char.product + "。该角色在筛选范围外，原筛选已保留。");
      el.summonFlash.classList.remove("active");
    }, 180);
  }

  let filtered = CHARACTERS;
  function updateSelection() {
    const current = stageChar();
    el.dockList.querySelectorAll(".dock-item").forEach(item => {
      const selected = Number(item.dataset.id) === current.id;
      item.classList.toggle("active",selected);
      item.setAttribute("aria-pressed",String(selected));
    });
    const outside = !filtered.includes(current);
    el.dockCount.textContent = filtered.length + " / " + CHARACTERS.length;
    $("filterNote").hidden = !outside;
    $("filterNote").firstChild.textContent = filtered.length ? "当前角色在筛选结果外 " : "暂无匹配 · ";
    for (const btn of [el.btnPrev,el.btnNext]) {
      btn.disabled = filtered.length < 2;
      btn.title = btn.disabled ? "筛选结果少于两位，请直接选择角色" : "按当前筛选结果切换";
    }
  }
  function stepCharacter(direction) {
    if (el.btnNext.disabled || !stageReady()) return;
    const i = filtered.indexOf(stageChar());
    const start = i < 0 && direction < 0 ? 0 : i;
    const next = (start + direction + filtered.length) % filtered.length;
    goStage(filtered[next].id);
  }

  function matches(char, faction, query) {
    if (faction !== "全部" && char.faction !== faction) return false;
    if (!query) return true;
    const q = query.toLowerCase();
    return (
      char.product.toLowerCase().includes(q) ||
      char.codeName.toLowerCase().includes(q) ||
      char.brand.toLowerCase().includes(q) ||
      char.founder.toLowerCase().includes(q) ||
      char.title.toLowerCase().includes(q)
    );
  }

  function renderFilter() {
    filtered = CHARACTERS.filter(c => matches(c,state.faction,state.query.trim()));
    for (const input of [el.dockSearch,el.wallSearch]) {
      if (input.value !== state.query) input.value = state.query;
    }
    for (const b of document.querySelectorAll(".fac-chip")) {
      b.classList.toggle("active",b.dataset.f === state.faction);
      b.setAttribute("aria-pressed",String(b.dataset.f === state.faction));
    }
    el.dockList.innerHTML = filtered.map(c => `
      <button class="dock-item" data-id="${c.id}" title="让 ${c.product} 上台">
        <img class="dock-thumb" src="${artURL(c,true)}" alt="" loading="lazy" />
        <span class="dock-info">
          <span class="dock-name">${c.product}</span>
          <span class="dock-sub">${c.title} · ${c.founder}</span>
        </span>
        <span class="dock-dot" style="background:${c.accent};box-shadow:0 0 8px ${c.accent}"></span>
      </button>`).join("");
    el.dockList.scrollTop = 0;
    updateSelection();
    renderGallery();
  }
  function renderGallery() {
    if (VoiceEngine.current?.source === "wall") VoiceEngine.stop();
    const grouped = state.gallery === "groups";
    document.querySelectorAll("[data-gallery]").forEach(btn => {
      btn.setAttribute("aria-pressed",String(btn.dataset.gallery === state.gallery));
    });
    $("galleryCount").textContent = filtered.length + " / " + CHARACTERS.length;
    el.wallGrid.hidden = grouped || !filtered.length;
    el.groupsGrid.hidden = !grouped || !filtered.length;
    $("emptyGallery").hidden = filtered.length > 0;
    el.btnWallWaveFlip.hidden = grouped || !filtered.length;
    el.btnWallWaveFlip.textContent = filtered.length === CHARACTERS.length ? "全员波浪翻转" : "当前结果翻转";
    if (!filtered.length) {
      el.groupsGrid.replaceChildren();
      el.wallGrid.replaceChildren();
      return;
    }
    if (grouped) renderGroups();
    else renderWall();
  }
  function renderWall() {
    el.wallGrid.innerHTML = filtered
      .map(
        (c, i) => `
      <article class="wall-card" data-id="${c.id}" style="--card-accent:${c.accent}">
        <div class="wall-card-img-wrap">
          <img src="${artURL(c,true)}" alt="" loading="lazy" style="animation-delay:${(i % 7) * -0.55}s" />
        </div>
        <div class="wall-card-toast" aria-live="polite">${VoiceCatalog.text(c,"headpat")}</div>
        <div class="wall-card-info">
          <div class="wall-card-name">${c.product}</div>
          <div class="wall-card-sub">${c.codeName} · ${c.founder}</div>
        </div>
        <button class="wall-enter" data-id="${c.id}" aria-label="让 ${c.product} 上台" title="让 ${c.product} 上台"><span>上台 ›</span></button>
        <button class="wall-preview" aria-pressed="false" aria-label="试听 ${c.product} 的声音">试听</button>
      </article>`
      )
      .join("");

    el.wallGrid.querySelectorAll(".wall-card").forEach((card) => {
      const char = CHAR_BY_ID.get(Number(card.dataset.id));
      card.addEventListener("mousemove", (e) => {
        const rect = card.getBoundingClientRect();
        const rx = ((e.clientY - rect.top) / rect.height - 0.5) * -14;
        const ry = ((e.clientX - rect.left) / rect.width - 0.5) * 14;
        card.style.transform = `perspective(700px) rotateX(${rx.toFixed(1)}deg) rotateY(${ry.toFixed(1)}deg) translateY(-4px)`;
      });
      card.addEventListener("mouseleave", () => {
        card.style.transform = "";
      });
      card.querySelector(".wall-preview").onclick = event => {
        if (event.detail > 1) return;
        if (VoiceEngine.current?.source === "wall" && VoiceEngine.current.char === char) return VoiceEngine.stop();
        card.querySelector(".wall-card-toast").textContent = VoiceCatalog.text(char,"headpat");
        VoiceEngine.play(char,"headpat","wall");
        if (event.detail) fx.burstSparks(event.clientX,event.clientY,char.accent,14);
      };
    });
  }

  function buildPosterSlots(members) {
    return members
      .map((id) => CHAR_BY_ID.get(id))
      .filter(Boolean)
      .map((c) => {
        const [r, g, b] = hexToRgb(c.accent);
        const enabled = filtered.includes(c);
        return `<button class="poster-slot" data-id="${c.id}" style="--slot-rgb:${r},${g},${b}" ${enabled ? "" : "disabled"} aria-label="${enabled ? "让 " + c.product + " 上台" : c.product + " 未匹配"}">
          <span class="poster-slot-tip">${c.product} × ${c.founder}</span>
        </button>`;
      })
      .join("");
  }

  function openGroupLightbox(group) {
    el.lightboxTitle.textContent = `${group.title} · 4K 原画精览`;
    el.lightboxImg.src = encodeURI(group.image);
    el.lightboxHotspots.innerHTML = buildPosterSlots(group.members);
    el.lightboxImg.alt = group.title;
    el.lightboxLoupe.style.backgroundImage = `url("${encodeURI(group.image)}")`;
    el.groupLightbox.showModal();
  }

  function renderGroups() {
    el.groupsGrid.innerHTML = GROUPS.filter(g => g.members.some(id => filtered.includes(CHAR_BY_ID.get(id)))).map(g => {
      const chips = g.members
        .map((id) => CHAR_BY_ID.get(id))
        .filter(c => filtered.includes(c))
        .map(
          (c) => `
        <button class="member-chip" data-id="${c.id}">
          <img src="${artURL(c,true)}" alt="" width="936" height="1664" loading="lazy" />
          <span>${c.product}</span>
          <small>${c.founder}</small>
        </button>`
        )
        .join("");
      return `
      <article class="group-card">
        <div class="group-img-wrap">
          <img src="${encodeURI(g.image)}" alt="${g.title}" loading="lazy" />
          <div class="poster-hotspots">${buildPosterSlots(g.members)}</div>
        </div>
        <div class="group-body">
          <div class="group-title">
            <span>${g.title}</span>
            <button class="group-zoom-btn" data-gid="${g.id}">🔍 4K 放大镜</button>
          </div>
          <div class="group-members">${chips}</div>
        </div>
      </article>`;
    }).join("");

  }

  for (const target of [el.dockList,el.wallGrid,el.groupsGrid,el.lightboxHotspots]) {
    target.addEventListener("click", event => {
      const choice = event.target.closest("button[data-id]:enabled");
      if (choice) goStage(Number(choice.dataset.id));
      const zoom = event.target.closest(".group-zoom-btn");
      if (zoom) openGroupLightbox(GROUPS.find(group => group.id === zoom.dataset.gid));
    });
  }

  // 闪卡册与预览共用同一套卡面。
  let collectedIds = store.read("cards");
  let activeModalChar = null;
  let cmPlaying = true;
  let cmPhase = 0; // 0..1
  let cmSpeed = 1;
  let cmHovering = false, orientationUntil = 0;
  let cmToastTimer = null;

  function markCard(card) {
    const id = Number(card.dataset.id), has = collectedIds.has(id);
    const dot = card.querySelector(".hc-collected-dot");
    if (has && !dot) {
      const star = document.createElement("span");
      star.className = "hc-collected-dot";
      star.title = "已收藏";
      star.textContent = "★";
      card.querySelector(".hc-layer-emblem").append(star);
    }
    if (!has) dot?.remove();
    if (card.matches("button")) card.setAttribute("aria-label",CHAR_BY_ID.get(id).product + " 闪卡" + (has ? "，已收藏" : ""));
  }
  function syncCollection(ids) {
    const old = collectedIds;
    collectedIds = ids;
    const count = CHARACTERS.filter(c => ids.has(c.id)).length;
    el.collectedCounter.textContent = "★ 已收藏 " + count + " / " + CHARACTERS.length + (store.temporary("cards") ? " · 仅本页有效" : "");
    for (const c of CHARACTERS) {
      if (old.has(c.id) !== ids.has(c.id)) markCard(el.cardsGrid.querySelector('[data-id="' + c.id + '"]'));
    }
    if (activeModalChar) {
      markCard(el.cardModalSlot.firstElementChild);
      syncCollectBtn(activeModalChar.char);
    }
  }

  function showCmToast(msg) {
    el.cmToast.textContent = msg;
    el.cmToast.classList.remove("hidden");
    clearTimeout(cmToastTimer);
    cmToastTimer = setTimeout(() => el.cmToast.classList.add("hidden"), 2400);
  }

  // 同一张立绘在卡册、详情与导出中共用透明边界，保留发梢和道具。
  const portraitBounds = new Map();
  function visiblePortrait(img) {
    if (portraitBounds.has(img.src)) return portraitBounds.get(img.src);
    const w = img.naturalWidth, h = img.naturalHeight;
    const cv = document.createElement("canvas");
    cv.width = w;
    cv.height = h;
    const ctx = cv.getContext("2d");
    ctx.drawImage(img, 0, 0);
    let pixels;
    try {
      pixels = ctx.getImageData(0, 0, w, h).data;
    } catch {
      return { x: 0, y: 0, w, h };
    }
    let left = w, right = -1, top = h, bottom = -1;
    for (let y = 0; y < h; y++) {
      const row = y * w * 4 + 3;
      let x = 0;
      while (x < w && !pixels[row + 4 * x]) x++;
      if (x === w) continue;
      left = Math.min(left, x);
      top = Math.min(top, y);
      bottom = y;
      x = w - 1;
      while (!pixels[row + 4 * x]) x--;
      right = Math.max(right, x);
    }
    const box = right < left ? { x: 0, y: 0, w, h } :
      { x: left, y: top, w: right - left + 1, h: bottom - top + 1 };
    portraitBounds.set(img.src, box);
    return box;
  }

  function fitCardPortrait({ target: img }) {
    if (!img.classList.contains("hc-figure")) return;
    const { x, y, w, h } = visiblePortrait(img);
    img.style.width = "min(" + (100 * img.naturalWidth / w) + "cqw, " + (100 * img.naturalWidth / h) + "cqh)";
    img.style.setProperty("--cx", -100 * (x + w / 2) / img.naturalWidth + "%");
    img.style.setProperty("--cy", -100 * (y + h / 2) / img.naturalHeight + "%");
  }
  el.cardsGrid.addEventListener("load", fitCardPortrait, true);
  el.cardModalSlot.addEventListener("load", fitCardPortrait, true);

  function buildHoloCardHTML(c, detail = false) {
    const [r, g, b] = hexToRgb(c.accent);
    const tag = detail ? "div" : "button";
    return `
    <${tag} class="holo-card" data-id="${c.id}" style="--accent:${c.accent};--accent-rgb:${r},${g},${b}">
      <div class="hc-slab">
        <div class="hc-layer-bg"></div>
        <div class="hc-bg-watermark" style="--letters:${c.product.length}">${c.product}</div>
        <div class="hc-layer-emblem">
          <span class="hc-brand-tag">${c.brand}</span>
        </div>
        <div class="hc-art">
          <img class="hc-figure" alt="${c.codeName}" loading="${detail ? 'eager' : 'lazy'}" />
        </div>
        <div class="hc-foil"></div>
        <div class="hc-sparkle"></div>
        <div class="hc-bottom">
          <div class="hc-name" style="--letters:${c.codeName.length}">${c.codeName}</div>
          <div class="hc-sub">${c.title} × ${c.founder}</div>
        </div>
        <div class="hc-glare"></div>
        <div class="hc-hairline"></div>
      </div>
    </${tag}>`;
  }

  function prepareCard(card,detail = false) {
    const c = CHAR_BY_ID.get(Number(card.dataset.id));
    setArt(card.querySelector(".hc-figure"), c, () => {
      if (detail && card.isConnected) showCmToast("立绘无法加载，请检查本地图片。");
    });
    markCard(card);
    bindHoloTilt(card,detail);
  }

  function applyCardTilt(cardEl, px, py) {
    const rx = (0.5 - py) * 24;
    const ry = (px - 0.5) * 28;
    const hyp = Math.min(1, Math.hypot(px - 0.5, py - 0.5) * 1.75);
    cardEl.style.setProperty("--rx", `${rx.toFixed(1)}deg`);
    cardEl.style.setProperty("--ry", `${ry.toFixed(1)}deg`);
    cardEl.style.setProperty("--px", px.toFixed(3));
    cardEl.style.setProperty("--py", py.toFixed(3));
    cardEl.style.setProperty("--mx", `${(px * 100).toFixed(1)}%`);
    cardEl.style.setProperty("--my", `${(py * 100).toFixed(1)}%`);
    cardEl.style.setProperty("--pos", `${(50 + (px - 0.5) * 88).toFixed(1)}% ${(50 + (py - 0.5) * 88).toFixed(1)}%`);
    cardEl.style.setProperty("--hyp", hyp.toFixed(3));
  }

  function bindHoloTilt(cardEl, isModal = false) {
    cardEl.addEventListener("pointermove", (e) => {
      if (isModal) cmHovering = true;
      cardEl.classList.add("active");
      const rect = cardEl.getBoundingClientRect();
      const px = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      const py = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
      applyCardTilt(cardEl, px, py);
    });
    cardEl.addEventListener("pointerleave", () => {
      if (isModal) cmHovering = false;
      cardEl.classList.remove("active");
      if (!isModal) applyCardTilt(cardEl,.5,.5);
      else if (!cmPlaying) showCardPhase(cmPhase);
    });
  }

  function syncCollectBtn(char) {
    const has = collectedIds.has(char.id);
    el.cmCollectBtn.classList.toggle("collected", has);
    el.cmCollectBtn.setAttribute("aria-pressed",String(has));
    el.cmCollectBtn.textContent = has ? "★ 已收藏 · 点击移除" : "收藏闪卡 ＋";
    $("saveNote").textContent = store.temporary("cards") ? "收藏仅本页有效，原存档已保留" : "收藏保存在本浏览器";
  }

  function openCardModal(char, idx) {
    stopDemo();
    interrupt();
    clearTimeout(cmToastTimer);
    el.cmToast.classList.add("hidden");
    $("manualCopy").hidden = true;
    clearTimeout(idleTimer);
    activeModalChar = { char, idx };
    const [r, g, b] = hexToRgb(char.accent);
    el.cardModal.style.setProperty("--accent-rgb", `${r},${g},${b}`);
    el.cmCharName.textContent = char.product;
    el.cmCompanySub.textContent = `${char.codeName} · ${char.founder}`;
    el.cardModalSlot.innerHTML = buildHoloCardHTML(char,true);
    prepareCard(el.cardModalSlot.firstElementChild,true);
    syncCollectBtn(char);

    cmHovering = false;
    orientationUntil = 0;
    if (!el.cardModal.open) {
      el.cardModal.showModal();
      setRocking(true);
    }
    showCardPhase(0);
    Sfx.gift();
    VoiceEngine.play(char, "quote", "card");
  }

  function renderCards() {
    el.cardsGrid.innerHTML = CHARACTERS.map((c) => buildHoloCardHTML(c)).join("");
    el.cardsGrid.querySelectorAll(".holo-card").forEach((card, idx) => {
      prepareCard(card);
      card.addEventListener("click", () => openCardModal(CHARACTERS[idx], idx));
    });
    syncCollection(collectedIds);
  }

  function exportStaticCardPNG(char) {
    const W = 1000, H = 1400;
    const cv = document.createElement("canvas");
    cv.width = W; cv.height = H;
    const ctx = cv.getContext("2d");
    const [r, g, b] = hexToRgb(char.accent);

    // 黑金背景 + 暖金光晕
    const bgGrad = ctx.createRadialGradient(W * 0.5, H * 0.35, 40, W * 0.5, H * 0.5, W * 0.85);
    ctx.fillStyle = "#0d0c0b";
    ctx.fillRect(0, 0, W, H);
    bgGrad.addColorStop(0, `rgba(${r},${g},${b},0.34)`);
    bgGrad.addColorStop(0.55, "#15120e");
    bgGrad.addColorStop(1, "#0b0a09");
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, W, H);

    // 品牌水印
    ctx.fillStyle = "rgba(242,223,175,0.12)";
    ctx.font = "bold 92px Georgia, serif";
    ctx.textAlign = "center";
    ctx.fillText(char.product.toUpperCase(), W * 0.5, 220, W * 0.90);

    const img = new Image();
    img.onload = () => {
      const box = visiblePortrait(img);
      const top = 80, room = H - top - 210;
      const scale = Math.min(W * 0.90 / box.w, room / box.h);
      const dw = box.w * scale, dh = box.h * scale;
      ctx.drawImage(img, box.x, box.y, box.w, box.h, (W - dw) / 2, top + (room - dh) / 2, dw, dh);

      // 斜向彩虹镭射光带
      const holo = ctx.createLinearGradient(0, 0, W, H);
      holo.addColorStop(0.2, "rgba(64,245,220,0)");
      holo.addColorStop(0.45, "rgba(242,223,175,0.16)");
      holo.addColorStop(0.58, "rgba(182,118,255,0.16)");
      holo.addColorStop(0.8, "rgba(82,162,255,0)");
      ctx.fillStyle = holo;
      ctx.fillRect(0, 0, W, H);

      // 底部渐变与烫金字标
      const bot = ctx.createLinearGradient(0, H * 0.76, 0, H);
      bot.addColorStop(0, "rgba(11,10,9,0)");
      bot.addColorStop(0.6, "rgba(11,10,9,0.88)");
      bot.addColorStop(1, "rgba(11,10,9,0.98)");
      ctx.fillStyle = bot;
      ctx.fillRect(0, H * 0.76, W, H * 0.24);

      ctx.fillStyle = "#f2dfaf";
      ctx.font = "bold 54px Georgia, serif";
      ctx.fillText(char.codeName, W * 0.5, H - 108, W * 0.88);
      ctx.fillStyle = "rgba(245,240,230,0.8)";
      ctx.font = "28px 'Microsoft YaHei', sans-serif";
      ctx.fillText(`${char.brand} · ${char.title} × ${char.founder}`, W * 0.5, H - 56, W * 0.88);

      // 1.5px 香槟金细边框
      ctx.strokeStyle = "#e4c788";
      ctx.lineWidth = 4;
      ctx.strokeRect(12, 12, W - 24, H - 24);

      try {
        const link = document.createElement("a");
        link.download = char.codeName + "_闪卡.png";
        link.href = cv.toDataURL("image/png");
        if (!link.href.startsWith("data:image/png")) throw new Error("PNG");
        link.click();
        showCmToast("已发起下载 · " + link.download);
      } catch {
        showCmToast("无法生成图片，请检查浏览器的本地文件权限。");
      }
    };
    setArt(img, char, () => showCmToast("立绘加载失败，未导出图片。"));
  }

  el.btnOpenCard.addEventListener("click", () => {
    openCardModal(CHARACTERS[state.currentIdx], state.currentIdx);
  });
  el.cardPrevBtn.addEventListener("click", () => {
    if (!activeModalChar) return;
    const prevIdx = (activeModalChar.idx - 1 + CHARACTERS.length) % CHARACTERS.length;
    openCardModal(CHARACTERS[prevIdx], prevIdx);
  });
  el.cardNextBtn.addEventListener("click", () => {
    if (!activeModalChar) return;
    const nextIdx = (activeModalChar.idx + 1) % CHARACTERS.length;
    openCardModal(CHARACTERS[nextIdx], nextIdx);
  });
  function setRocking(on) {
    cmPlaying = on;
    el.cmPlayBtn.textContent = on ? "⏸" : "▶";
    el.cmPlayBtn.setAttribute("aria-label",on ? "暂停摇摆" : "继续摇摆");
  }
  function showCardPhase(phase) {
    cmPhase = phase;
    el.cmScrub.value = Math.round(phase * 1000);
    const angle = phase * Math.PI * 2;
    applyCardTilt(el.cardModalSlot.firstElementChild,.5 + Math.sin(angle) * .36,.5 + Math.sin(angle * 2) * .22);
  }
  el.cmPlayBtn.onclick = () => setRocking(!cmPlaying);
  el.cmSpeedBtn.addEventListener("click", () => {
    cmSpeed = cmSpeed === 1 ? 1.5 : cmSpeed === 1.5 ? 0.5 : 1;
    el.cmSpeedBtn.textContent = `${cmSpeed}x`;
  });
  el.cmScrub.oninput = () => {
    setRocking(false);
    showCardPhase(Number(el.cmScrub.value)/1000);
  };
  el.cmExportBtn.addEventListener("click", () => {
    if (activeModalChar) exportStaticCardPNG(activeModalChar.char);
  });
  el.cmCopyBtn.onclick = async () => {
    const target = activeModalChar;
    if (!target) return;
    const c = target.char;
    const code = "【AI纪元·闪卡】" + c.codeName + "（" + c.brand + " × " + c.founder + "）“" + VoiceCatalog.text(c,"quote") + "”";
    const manual = $("manualCopy");
    manual.hidden = true;
    try {
      await navigator.clipboard.writeText(code);
      if (target === activeModalChar) showCmToast("已复制闪卡口令");
    } catch {
      if (target !== activeModalChar) return;
      manual.hidden = false;
      manual.value = code;
      manual.focus();
      manual.select();
      showCmToast("浏览器未允许自动复制，请手动复制选中的口令。");
    }
  };
  el.cmCollectBtn.onclick = async () => {
    if (!activeModalChar) return;
    const {char:c} = activeModalChar;
    const add = !collectedIds.has(c.id);
    function commit() {
      const ids = new Set(store.read("cards"));
      if (add) ids.add(c.id);
      else ids.delete(c.id);
      const saved = store.write("cards",ids);
      syncCollection(ids);
      if (activeModalChar?.char !== c) return;
      if (add) Sfx.ssr();
      showCmToast((add ? "已收藏 " : "已移除 ") + c.product + (saved ? "" : " · 仅本页有效，原存档已保留"));
    }
    // 同源标签页同时点击时，按顺序读取最新集合并只改目标角色。
    await store.updateCards(commit);
  };
  el.cardStageBtn.onclick = () => { if (activeModalChar) goStage(activeModalChar.char.id); };
  el.cardCloseBtn.onclick = () => closePanel(el.cardModal);

  window.addEventListener("deviceorientation", (e) => {
    if (!el.cardModal.open || !cmPlaying || cmHovering) return;
    const big = el.cardModalSlot.querySelector(".holo-card");
    if (!big || !Number.isFinite(e.gamma) || !Number.isFinite(e.beta)) return;
    orientationUntil = performance.now() + 300;
    const px = Math.max(0, Math.min(1, 0.5 + e.gamma / 50));
    const py = Math.max(0, Math.min(1, 0.5 + (e.beta - 45) / 50));
    applyCardTilt(big, px, py);
  });

  const stageTab = document.querySelector('#viewTabs [data-view="stage"]');
  const narrow = matchMedia("(max-width:820px)");
  function setDrawer(open) {
    open = open && narrow.matches && !state.clean && state.view === "stage";
    const wasInside = el.hudLeft.contains(document.activeElement);
    el.hudLeft.classList.toggle("mobile-open",open);
    el.hudLeft.inert = state.clean || state.view !== "stage" || (narrow.matches && !open);
    el.mobileDockBtn.setAttribute("aria-expanded",String(open));
    if (open) el.dockSearch.focus({preventScroll:true});
    else if (wasInside && narrow.matches) el.mobileDockBtn.focus({preventScroll:true});
  }
  narrow.addEventListener("change",() => setDrawer(false));
  function setView(view) {
    if (view === state.view) return;
    stopDemo();
    interrupt();
    releaseDrag();
    greeting = null;
    clearTimeout(idleTimer);
    state.view = view;
    document.body.dataset.view = view;
    if (view === "stage") setScene(stageTab.dataset.scene);
    document.querySelectorAll("#viewTabs .tab-btn").forEach(b => {
      const active = b.dataset.view === view;
      b.classList.toggle("active",active);
      if (active) b.setAttribute("aria-current","page");
      else b.removeAttribute("aria-current");
      const layer = $(b.dataset.view + "View");
      layer.classList.toggle("active",active);
      layer.inert = !active;
    });
    setDrawer(false);
    noteActivity();
  }
  function goStage(id) {
    const index = CHARACTERS.indexOf(CHAR_BY_ID.get(id));
    if (index < 0) return;
    const active = document.querySelector("dialog[open]");
    const returning = state.view !== "stage" || active;
    if (active) closePanel(active);
    stopDemo();
    setView("stage");
    selectCharacter(index);
    setDrawer(false);
    if (returning) stageTab.focus({preventScroll:true});
  }

  function setScene(scene) {
    document.body.dataset.scene = state.scene = scene;
    document.querySelectorAll("#sceneSwitcher .pill-btn").forEach(btn => {
      btn.setAttribute("aria-pressed",String(btn.dataset.scene === scene));
    });
  }
  function respondToScene(scene) {
    if (el.summonFlash.classList.contains("active")) return;
    if (!VoiceEngine.current || ["idle","scene","intro"].includes(VoiceEngine.current.source)) {
      VoiceEngine.play(stageChar(),scene,"scene");
    }
  }

  function setCleanMode(on) {
    state.clean = on;
    document.body.classList.toggle("clean-mode",on);
    for (const item of document.querySelectorAll(".hud-element")) item.inert = on;
    setDrawer(false);
    cubism.fitModel();
    const returnFocus = !on && !state.tourMode && document.activeElement === el.exitCleanBtn;
    el.exitCleanBtn.classList.toggle("hidden",!on || state.tourMode);
    if (returnFocus) $("demoBtn").focus();
    if (on && !state.tourMode) el.exitCleanBtn.focus({preventScroll:true});
    noteActivity();
  }
  function closePanel(panel) {
    if (!panel.open) return;
    /* 语音点播是语音档案内的子 dialog：关档案时先收起子层，再按原规则打断。 */
    if (panel === book && voiceDesk && voiceDesk.open) voiceDesk.close();
    if (panel === book || panel === compare || panel === el.cardModal) interrupt();
    if (panel === el.cardModal) activeModalChar = null;
    if (panel === el.groupLightbox) el.lightboxLoupe.classList.add("hidden");
    panel.close();
    if (panel === compare) comparison.restore();
    if (panel === compare || panel === book) {
      const param = panel === compare ? "compare" : "voice";
      const url = new URL(location.href);
      if (url.searchParams.has(param)) {
        url.searchParams.delete(param);
        try { history.replaceState(null,"",url); } catch {}
      }
    }
    noteActivity();
  }
  for (const panel of document.querySelectorAll("dialog")) {
    panel.addEventListener("cancel",event => { event.preventDefault(); event.stopPropagation(); closePanel(panel); });
    panel.addEventListener("click", event => {
      if (event.target === panel || event.target.closest("[data-close]")) closePanel(panel);
    });
  }

  // ===== Event Bindings =====
  document.querySelectorAll("#viewTabs .tab-btn, #sceneSwitcher .pill-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const { view, scene } = btn.dataset;
      if (view) setView(view);
      if (!scene || !stageReady() || scene === state.scene) return;
      setScene(scene);
      respondToScene(scene);
    });
  });

  function triggerFlip360Action() {
    const char = CHARACTERS[state.currentIdx];
    stage.triggerFlip360(state.flipAxis);
    Sfx.gift();
    fx.burstClock(window.innerWidth * 0.5, window.innerHeight * 0.48, char.accent);
    const axisName = state.flipAxis === "y" ? "水平 Y 轴" : state.flipAxis === "x" ? "垂直 X 轴" : "组合 3D 轴";
    if (!VoiceEngine.current) showBubble("360° 立体翻转", axisName);
  }

  let dragStart = null;
  let dragged = false;
  el.stageWrap.addEventListener("pointerdown", (e) => {
    if (!stageReady() || e.button !== 0 || !e.isPrimary) return;
    dragStart = { x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY };
    dragged = false;
  });
  window.addEventListener("pointermove", (e) => {
    if (!dragStart || state.view !== "stage") return;
    const dx = e.clientX - dragStart.lastX;
    const dy = e.clientY - dragStart.lastY;
    if (!dragged && Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y) > 8) {
      if (state.autoSpin) setSpin(false);
      dragged = true;
      stage.dragging = true;
      stage.flipAnim = null;
    }
    if (dragged) {
      stage.spinYaw += dx * 0.012;
      stage.spinPitch = Math.max(-Math.PI, Math.min(Math.PI, stage.spinPitch - dy * 0.01));
      stage.dragVelX = dx * 0.45;
      stage.dragVelY = -dy * 0.35;
    }
    dragStart.lastX = e.clientX;
    dragStart.lastY = e.clientY;
  });
  function releaseDrag() {
    stage.dragging = false;
    dragStart = null;
  }
  window.addEventListener("pointerup",releaseDrag);
  window.addEventListener("pointercancel",releaseDrag);

  for (const [key,btn] of Object.entries({headpat:el.hitHead, poke:el.hitFace, quote:el.hitBody, skirt:el.hitSkirt})) {
    btn.onclick = e => {
      if (dragged && e.detail) { dragged = false; return; }
      interact(key,e);
    };
  }
  el.btnHeadpat.onclick = () => interact("headpat");
  el.btnTalk.onclick = () => interact("quote");
  document.querySelectorAll(".gift-btn").forEach(btn => btn.onclick = () => interact(btn.dataset.gift));
  el.btnSecretEgg.onclick = triggerSecretEgg;
  el.mobileDockBtn.onclick = () => setDrawer(!el.hudLeft.classList.contains("mobile-open"));
  el.dockCloseBtn.onclick = () => setDrawer(false);
  el.btnFlip360.onclick = triggerFlip360Action;
  el.axisSelector.querySelectorAll(".axis-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.flipAxis = btn.dataset.axis;
      for (const b of el.axisSelector.children) {
        b.classList.toggle("active",b === btn);
        b.setAttribute("aria-pressed",String(b === btn));
      }
    });
  });
  el.btnWallWaveFlip.onclick = () => {
    Sfx.ssr();
    el.wallGrid.querySelectorAll(".wall-card").forEach((card,i) => {
      card.classList.remove("flip-y");
      card.style.animationDelay = (i * 42) + "ms";
    });
    void el.wallGrid.offsetWidth;
    for (const card of el.wallGrid.children) card.classList.add("flip-y");
  };
  el.btnPrev.onclick = () => stepCharacter(-1);
  el.btnNext.onclick = () => stepCharacter(1);
  el.btnSummon.addEventListener("click", () => triggerSummon());


  let tourTimer, flipTimer, sparkTimer, cleanBeforeTour;
  function stopTourMode() {
    if (!state.tourMode) return;
    state.tourMode = false;
    clearTimeout(tourTimer);
    clearTimeout(flipTimer);
    clearTimeout(sparkTimer);
    stage.flipAnim = null;
    stage.spinYaw = stage.spinPitch = stage.dragVelX = stage.dragVelY = 0;
    interrupt();
    el.tourBtn.textContent = "全员巡演";
    el.tourBadge.classList.add("hidden");
    $("demoBtn").textContent = "演示";
    setCleanMode(cleanBeforeTour);
    if (!state.clean) $("demoBtn").focus({preventScroll:true});
  }
  function setSpin(on) {
    state.autoSpin = on;
    el.btnAutoSpin.setAttribute("aria-pressed",String(on));
    el.btnAutoSpin.textContent = on ? "停止单人自转" : "单人自转";
    $("demoBtn").textContent = on ? "自转中" : "演示";
    noteActivity();
  }
  function stopDemo() {
    if (state.autoSpin) setSpin(false);
    stopTourMode();
  }
  function runTourBeat() {
    const char = stageChar();
    el.tourBadgeText.textContent = "全员巡演 · " + char.product + " (" + (state.currentIdx + 1) + "/" + CHARACTERS.length + ")";
    flipTimer = setTimeout(() => {
      stage.triggerFlip360(state.flipAxis);
      fx.burstHearts(innerWidth * .5,innerHeight * .35,16);
    },1500);
    sparkTimer = setTimeout(() => fx.burstSparks(innerWidth * .5,innerHeight * .48,char.accent,26),3000);
    tourTimer = setTimeout(advanceTour,5200);
  }
  function advanceTour() {
    if (!state.tourMode) return;
    if (VoiceEngine.current) { tourTimer = setTimeout(advanceTour,180); return; }
    selectCharacter(state.currentIdx + 1);
    runTourBeat();
  }
  function startTourMode() {
    stopDemo();
    interrupt();
    clearTimeout(idleTimer);
    cleanBeforeTour = state.clean;
    state.tourMode = true;
    el.tourBtn.textContent = "停止全员巡演";
    el.tourBadge.classList.remove("hidden");
    setCleanMode(true);
    el.tourStopBtn.focus({preventScroll:true});
    VoiceEngine.play(stageChar(),"quote","tour");
    runTourBeat();
  }
  $("demoBtn").onclick = () => {
    if (state.tourMode) return stopTourMode();
    interrupt();
    demoPanel.showModal();
  };
  el.btnAutoSpin.onclick = () => {
    closePanel(demoPanel);
    stopTourMode();
    setSpin(!state.autoSpin);
  };
  el.tourBtn.onclick = () => {
    closePanel(demoPanel);
    if (state.tourMode) stopTourMode();
    else startTourMode();
  };
  el.tourStopBtn.onclick = stopTourMode;

  // ===== 4K 群像放大镜逻辑 =====
  el.lightboxCloseBtn.onclick = () => closePanel(el.groupLightbox);
  el.lightboxLoupeBtn.addEventListener("click", () => {
    state.loupeEnabled = !state.loupeEnabled;
    el.lightboxLoupeBtn.classList.toggle("active", state.loupeEnabled);
    el.lightboxLoupeBtn.textContent = state.loupeEnabled ? "放大镜开" : "放大镜关";
    el.lightboxLoupeBtn.setAttribute("aria-pressed",String(state.loupeEnabled));
    if (!state.loupeEnabled) el.lightboxLoupe.classList.add("hidden");
  });
  function moveLoupe(clientX, clientY) {
    if (!state.loupeEnabled || !el.groupLightbox.open) return;
    const rect = el.lightboxStage.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || y < 0 || x > rect.width || y > rect.height) {
      el.lightboxLoupe.classList.add("hidden");
      return;
    }
    const zoom = 2.6;
    const lw = rect.width * zoom;
    const lh = rect.height * zoom;
    const bx = -(x * zoom - 105);
    const by = -(y * zoom - 105);
    el.lightboxLoupe.style.left = `${x}px`;
    el.lightboxLoupe.style.top = `${y}px`;
    el.lightboxLoupe.style.backgroundSize = `${lw}px ${lh}px`;
    el.lightboxLoupe.style.backgroundPosition = `${bx}px ${by}px`;
    el.lightboxLoupe.classList.remove("hidden");
  }
  el.lightboxStage.addEventListener("mousemove", (e) => moveLoupe(e.clientX, e.clientY));
  el.lightboxStage.addEventListener("touchmove", (e) => {
    if (e.touches[0]) moveLoupe(e.touches[0].clientX, e.touches[0].clientY);
  }, { passive: true });
  el.lightboxStage.addEventListener("mouseleave", () => el.lightboxLoupe.classList.add("hidden"));

  $("modelBtn").onclick = () => { interrupt(); modelPanel.showModal(); };
  $("modelImport").onclick = () => el.moc3FolderInput.click();
  el.cubismBtn.onclick = () => {
    state.preferCubism = !state.cubismMode;
    syncStageModel(stageChar());
  };
  el.voiceBtn.onclick = () => setVoice(!state.voiceEnabled);
  let importTarget;
  el.moc3FolderInput.addEventListener("click", () => {
    importTarget = CHARACTERS[state.currentIdx];
  });
  el.moc3FolderInput.addEventListener("change", (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    const char = CHARACTERS[state.currentIdx];
    if (!files.length || (importTarget && importTarget !== char)) return;
    if (!files.some(f => f.name.endsWith(".moc3")) || !files.some(f => f.name.endsWith(".model3.json"))) {
      $("modelHint").textContent = "导入失败。请选择含有 .model3.json、.moc3 和贴图的完整文件夹。";
      return;
    }
    state.preferCubism = true;
    syncStageModel(char, files);
  });

  el.cleanBtn.onclick = () => { closePanel(demoPanel); setCleanMode(true); };
  el.exitCleanBtn.onclick = () => setCleanMode(false);

  for (const container of [el.dockFactions,el.wallFactions]) {
    for (const faction of FACTIONS) {
      const b = document.createElement("button");
      b.className = "fac-chip";
      b.textContent = b.dataset.f = faction;
      b.onclick = () => { state.faction = faction; renderFilter(); };
      container.append(b);
    }
  }
  for (const input of [el.dockSearch,el.wallSearch]) {
    input.oninput = () => { state.query = input.value; renderFilter(); };
  }
  for (const b of document.querySelectorAll("[data-clear]")) {
    b.onclick = () => { state.faction = "全部"; state.query = ""; renderFilter();
      (state.view === "stage" ? el.dockSearch : el.wallSearch).focus();
    };
  }
  for (const b of document.querySelectorAll("[data-gallery]")) {
    b.onclick = () => { state.gallery = b.dataset.gallery; renderGallery(); };
  }

  let lastTrail = 0;
  window.addEventListener("mousemove", (e) => {
    state.mouseTarget.x = (e.clientX / window.innerWidth) * 2 - 1;
    state.mouseTarget.y = (e.clientY / window.innerHeight) * 2 - 1;
    cubism.focus(e.clientX, e.clientY);
    const now = performance.now();
    if (stageReady() && now - lastTrail > 45) {
      lastTrail = now;
      fx.addTrail(e.clientX, e.clientY, CHARACTERS[state.currentIdx]?.accent || "#6E7BF2");
    }
  });
  window.addEventListener("resize", () => cubism.fitModel());

  window.addEventListener("keydown", e => {
    if (document.querySelector("dialog[open]") || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    if (e.key === "Escape") {
      if (el.hudLeft.classList.contains("mobile-open")) return setDrawer(false);
      if (state.tourMode || state.autoSpin) return stopDemo();
      if (state.clean) return setCleanMode(false);
      return interrupt();
    }
    if (state.view !== "stage" || ["INPUT","SELECT","TEXTAREA"].includes(e.target.tagName)) return;
    const key = e.key.toLowerCase();
    if (key === "h" && !e.repeat) return setCleanMode(!state.clean);
    if (state.tourMode) return;
    if (key === "v") openBook();
    else if (key === "r") triggerFlip360Action();
    else if (key === "arrowleft" || key === "arrowright") {
      e.preventDefault();
      stepCharacter(key === "arrowleft" ? -1 : 1);
    }
  });

  $("castSize").textContent = CHARACTERS.length + " 位角色";
  setVolume(voiceVolume);
  setVoice(state.voiceEnabled,false);
  renderFilter();
  renderCards();
  const params = new URLSearchParams(location.search);
  const initial = Number(params.get("compare") ?? params.get("voice"));
  selectCharacter(Math.max(0,CHARACTERS.findIndex(c => c.id === initial)),true);
  if (params.has("compare")) comparison.open(stageChar(),true);
  else if (params.has("voice") && CHAR_BY_ID.has(initial)) openBook();
  if (["cards","affinity","heard","enabled","volume","idle"].some(store.temporary)) {
    notify("部分浏览器记录无法读取。已保留原值，受影响的更改仅本页有效。");
  }

  let prev = performance.now();
  function loop(now) {
    const dt = Math.min(0.05, (now - prev) / 1000);
    prev = now;
    const t = now / 1000;

    state.mouse.x += (state.mouseTarget.x - state.mouse.x) * Math.min(1, dt * 7);
    state.mouse.y += (state.mouseTarget.y - state.mouse.y) * Math.min(1, dt * 7);

    const accentRgb = hexToRgb(CHARACTERS[state.currentIdx]?.accent);
    bg.render(t, dt, accentRgb);
    if (state.view === "stage") {
      if (!state.cubismMode) {
        const mouth = VoiceEngine.getMouthOpen();
        if (mouth > 0.05) stage.pulse = Math.max(stage.pulse, mouth * 0.55);
        stage.render(t, dt, mouth);
      } else {
        // 真实 .moc3 骨骼模式下同步应用 360° 3D 透视翻转
        stage.updateSpin(dt);
        const degY = (stage.spinYaw * 180) / Math.PI;
        const degX = (stage.spinPitch * 180) / Math.PI;
        el.cubismCanvas.style.transform = `perspective(1100px) rotateY(${degY.toFixed(1)}deg) rotateX(${degX.toFixed(1)}deg)`;
      }
    }
    if (el.cardModal.open && cmPlaying && !cmHovering && now > orientationUntil) {
      showCardPhase((cmPhase + dt * .14 * cmSpeed) % 1);
    }
    fx.render(dt);
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
})();
