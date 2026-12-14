/*
 * voice-desk.js · 《AI纪元》语音档案内的语音点播面板
 *
 * 边界：只在 #voiceBook 内工作；不采集音频、不读剪贴板、不联网、不新增播放器。
 * 导入与粘贴只生成预览；只有用户点按「执行」或示例旁的播放键才调用 app.js 的适配器。
 * 脚本位于文档末尾，DOM 已存在：init 立即执行；configure 只绑定，不渲染。
 */
(function (global) {
  "use strict";

  var VERSION = "3.1.0";
  var MAX_BYTES = 64 * 1024;
  var MAX_LINES = 100;

  var TS_RE = /^\[\s*(\d+:\d+(?:\.\d+)?)\s*,\s*(\d+:\d+(?:\.\d+)?)\s*,\s*(\d+)\s*\]\s*(.*)$/;
  /* 控制例句简化为直控：上下句、音量、静音。暂停/继续/停止/再听只在播放条出现。 */
  var CONTROL_CHIPS = [
    { label: "上一句", action: "prev" },
    { label: "下一句", action: "next" },
    { label: "声音大一点", action: "volume_up" },
    { label: "声音小一点", action: "volume_down" },
    { label: "静音", action: "mute" },
    { label: "取消静音", action: "unmute" }
  ];
  var ACTION_LABELS = {
    play: "点播台词", duet: "双人接话", repeat: "重播", pause: "暂停", resume: "继续",
    stop: "停止", volume_up: "调高音量", volume_down: "调低音量", volume_set: "设定音量",
    mute: "静音", unmute: "开启声音", next: "下一句", prev: "上一句"
  };

  function $(id) { return document.getElementById(id); }
  function setText(node, value) { if (node) node.textContent = value == null ? "" : String(value); }

  var ui = {};
  var bridge = null;
  /* 文件读取的代次：改字 / 清空 / 换文件时递增，迟到的 onload 不得覆盖新输入。 */
  var readSeq = 0;
  var lastMuted = null;
  var playNotice = false; /* 底部当前是否为开播反馈，播放结束时据此清除。 */
  var state = {
    roleId: null,
    queue: [],
    now: { active: false, pending: false, speaker: "", text: "", paused: false, silent: false, muted: false, error: "", source: "" }
  };
  var chars = global.AI_CHARACTERS || [];
  var byId = Object.create(null);
  for (var ci = 0; ci < chars.length; ci++) byId[chars[ci].id] = chars[ci];

  function byteLength(text) {
    var s = String(text == null ? "" : text);
    try { return new TextEncoder().encode(s).length; }
    catch (e) { return new Blob([s]).size; }
  }

  function artURL(c, full) {
    var rig = global.AI_RIGS && global.AI_RIGS[c.id];
    var src = (full ? c.image : (rig && rig.cutout) || c.image) || "";
    return src.indexOf("data:") === 0 ? src : encodeURI(src);
  }

  function setArt(img, c) {
    if (!img || !c) return;
    var choices = [artURL(c), artURL(c, true)];
    img.onerror = function () {
      if (img.getAttribute("src") !== choices[1]) img.src = choices[1];
      else img.onerror = null;
    };
    img.src = choices[0];
  }

  function nameOf(id) {
    var c = byId[Number(id)];
    return c ? c.product : String(id);
  }

  function setStatus(message, kind, isPlayNotice) {
    setText(ui.Status, message);
    if (ui.Status) ui.Status.setAttribute("data-kind", kind || "");
    playNotice = !!isPlayNotice;
  }

  function personaOf(id) { return (global.AI_PERSONAS && global.AI_PERSONAS[id]) || {}; }
  function voiceOf(id) { return (global.AI_VOICES && global.AI_VOICES[id]) || {}; }

  function renderNow() {
    var n = state.now;
    var live = !!(n.active && !n.silent);
    if (ui.NowBox) ui.NowBox.setAttribute("data-active", live && !n.paused ? "true" : "false");
    /* 暂停只在状态标签标一次，字幕保持原句。 */
    var label = live ? (n.paused ? "已暂停" : "正在说话") : (n.pending ? "准备接话" : "待播");
    setText(ui.NowLabel, label);
    if (live) {
      setText(ui.NowRole, n.speaker || "—");
      setText(ui.NowText, n.text);
    } else if (n.pending) {
      setText(ui.NowRole, nameOf(state.roleId));
      setText(ui.NowText, "搭档即将接话…");
    } else {
      setText(ui.NowRole, nameOf(state.roleId));
      setText(ui.NowText, n.error || unlockedHint());
    }
    if (ui.NowText) ui.NowText.setAttribute("data-empty", live || n.error ? "false" : "true");
    /* 待播时只留「播放」；播放中或暂停时才显示「再听」。 */
    setText(ui.NowPlay, !n.active ? "播放" : (n.paused ? "继续" : "暂停"));
    if (ui.NowReplay) ui.NowReplay.hidden = !n.active;
    /* 接话空隙 pending 时停止键也必须可点，才能打断 460ms 等候。 */
    if (ui.NowStop) ui.NowStop.disabled = !n.active && !n.pending;
    if (ui.NowSound) ui.NowSound.hidden = !n.muted;
    /* 静音状态变化时才重建控制区，避免每次字幕同步都刷 DOM。 */
    if (n.muted !== lastMuted) {
      lastMuted = n.muted;
      if (ui.Controls) renderControls(ui.Controls, CONTROL_CHIPS);
    }
  }

  /* 未播 / 静默时只报已解锁条数，不罗列标题、不显示任何锁定内容。 */
  function unlockedHint() {
    if (!bridge || typeof bridge.describeRole !== "function") return "点播放试听当前选句。";
    try {
      var d = bridge.describeRole(state.roleId);
      var count = d && d.unlocked ? d.unlocked.length : 0;
      return count ? "已解锁 " + count + " 条 · 点播放试听当前选句" : "当前没有已解锁台词。";
    } catch (e) { return "点播放试听当前选句。"; }
  }

  function syncNow(snapshot) {
    var s = snapshot || {};
    var next = {
      active: !!s.active,
      pending: !!s.pending,
      speaker: s.speaker || "",
      text: s.text || "",
      paused: !!s.paused,
      silent: !!s.silent,
      muted: !!s.muted,
      error: s.error || "",
      source: s.source || ""
    };
    /* 字幕逐帧同步时内容大多不变；无变化直接返回，避免反复改 aria-live 与 DOM。 */
    var old = state.now, k, changed = false;
    for (k in next) if (next[k] !== old[k]) { changed = true; break; }
    if (!changed) return;
    /* 播放真正结束（非待播、非接话间隙）时清掉过时的开播反馈。 */
    var wasLive = old.active;
    state.now = next;
    if (playNotice && wasLive && !next.active && !next.pending) setStatus("", "");
    renderNow();
  }

  function resultMessage(result, reply) {
    if (reply && reply.message) return reply.message;
    if (result.type === "control") return ACTION_LABELS[result.action] || "已执行";
    return "已点播";
  }

  function nowAction(name) {
    var action = name;
    if (name === "play") action = !state.now.active ? "repeat" : (state.now.paused ? "resume" : "pause");
    else if (name === "replay") action = "repeat";
    runControl(action);
  }

  function runControl(action) {
    if (!bridge || typeof bridge.control !== "function") {
      setStatus("语音尚未就绪，未执行。", "error");
      return;
    }
    var reply;
    try { reply = bridge.control(action); }
    catch (e) { setStatus("操作失败：" + String(e && e.message || e), "error"); return; }
    if (reply && reply.executed === false) setStatus(reply.message || "当前条件下未执行。", "error");
    else setStatus(resultMessage({ type: "control", action: action }, reply), "ok");
  }

  function renderRole() {
    var c = byId[Number(state.roleId)] || chars[0];
    if (!c) return;
    var p = personaOf(c.id), v = voiceOf(c.id);
    setText(ui.RoleName, c.product);
    setText(ui.Subtitle, p.title || c.title || "");
    setText(ui.Name, c.product);
    setText(ui.Opening, p.opening || (c.quotes && c.quotes[0]) || "");
    setText(ui.Tone, p.tone || v.tone || "—");
    setText(ui.Rhythm, p.rhythm || "—");
    setArt(ui.Portrait, c);
    if (ui.Portrait) ui.Portrait.alt = c.product;
    renderExamples(ui.Examples, p.commands || []);
    /* 控制区由 renderNow 按静音状态渲染，避免此处重复构建。 */
    renderNow();
  }

  /* 示例：点文字填输入框并预览（含锁定等级提示），点 ▶ 立即点播。 */
  function renderExamples(host, list) {
    if (!host) return;
    host.replaceChildren();
    for (var i = 0; i < list.length; i++) {
      (function (text) {
        var wrap = document.createElement("span");
        wrap.className = "vd-example";
        var fill = document.createElement("button");
        fill.type = "button";
        fill.className = "vd-example-fill";
        setText(fill, text);
        fill.setAttribute("aria-label", "预览：" + text);
        fill.addEventListener("click", function () {
          readSeq++; /* 取消可能仍在进行的迟到文件读取。 */
          if (ui.Input) ui.Input.value = text;
          makePreview();
          var first = state.queue[0];
          var msg = "已填入预览。";
          if (first && first.result && first.result.ok && bridge && typeof bridge.describeResult === "function") {
            try {
              var d = bridge.describeResult(first.result);
              if (d && d.locked) msg = "已填入预览 · 需羁绊 Lv." + d.level + " 才能点播。";
            } catch (e) {}
          }
          setStatus(msg, "ok");
        });
        var play = document.createElement("button");
        play.type = "button";
        play.className = "vd-example-play";
        setText(play, "▶");
        play.setAttribute("aria-label", "直接点播：" + text);
        play.addEventListener("click", function () { executeText(text); });
        wrap.append(fill, play);
        host.append(wrap);
      })(list[i]);
    }
  }

  function renderControls(host, list) {
    if (!host) return;
    host.replaceChildren();
    /* 声音开关只在顶部保留一个：静音时展示「开启声音」，故快捷控制里不再重复。 */
    var shown = list.filter(function (chip) {
      if (chip.action === "mute" || chip.action === "unmute") return !state.now.muted && chip.action === "mute";
      return true;
    });
    for (var i = 0; i < shown.length; i++) {
      (function (chip) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "vd-chip";
        setText(btn, chip.label);
        btn.setAttribute("aria-label", chip.label);
        btn.addEventListener("click", function () { runControl(chip.action); });
        host.append(btn);
      })(shown[i]);
    }
  }

  function parseLines(raw) {
    var source = String(raw == null ? "" : raw).replace(/^\uFEFF/, "");
    var parts = source.split(/\r\n|\r|\n/);
    var lines = [], i, text, m;
    for (i = 0; i < parts.length; i++) {
      text = parts[i].trim();
      if (!text) continue;
      m = text.match(TS_RE);
      lines.push({
        raw: text,
        stamp: m ? m[1] + " → " + m[2] : "",
        text: m ? String(m[4] || "").trim() : text
      });
    }
    return {
      raw: source,
      bytes: byteLength(source),
      lines: lines,
      tooLarge: byteLength(source) > MAX_BYTES,
      tooMany: lines.length > MAX_LINES
    };
  }

  function intent(text) {
    if (!global.VoiceIntent) {
      return { ok: false, type: "none", action: "none", reason: "解析器未加载", hint: "请确认 voice-intent.js 已加载。" };
    }
    try { return global.VoiceIntent.resolve(text, state.roleId); }
    catch (e) {
      return { ok: false, type: "none", action: "none", reason: "解析时出错", hint: String(e && e.message || e) };
    }
  }

  function rejectReason(result) {
    return (result && (result.reason || result.hint)) || "不满足执行条件";
  }

  function previewLabel(result) {
    if (!result.ok) return "未识别 · " + rejectReason(result);
    if (result.type === "play" || result.type === "duet") {
      return (nameOf(result.id) || "角色") + " · " + (result.title || ACTION_LABELS[result.action] || result.action);
    }
    return ACTION_LABELS[result.action] || result.action || "可执行";
  }

  function markItem(item, stateName, message) {
    item.state = stateName;
    if (!item.node) return;
    item.node.setAttribute("data-state", stateName);
    var result = item.node.querySelector(".vd-result");
    if (result) setText(result, message || previewLabel(item.result || intent(item.text)));
  }

  function lockHint(result) {
    if (!bridge || typeof bridge.describeResult !== "function") return "";
    try {
      var d = bridge.describeResult(result);
      return d && d.locked ? " · 需羁绊 Lv." + d.level : "";
    } catch (e) { return ""; }
  }

  function runResult(result, text, item) {
    if (!result.ok) {
      if (item) markItem(item, "reject", "未执行 · " + (result.hint || result.reason || "口令不满足执行条件"));
      setStatus("未执行：" + (result.hint || result.reason || "口令不满足执行条件"), "error");
      return false;
    }
    if (!bridge || typeof bridge.execute !== "function") {
      if (item) markItem(item, "reject", "未执行 · 语音尚未就绪");
      setStatus("语音尚未就绪，未执行。", "error");
      return false;
    }
    var reply;
    try { reply = bridge.execute(result); }
    catch (e) {
      if (item) markItem(item, "reject", "未执行 · " + String(e && e.message || e));
      setStatus("执行时出错：" + String(e && e.message || e), "error");
      return false;
    }
    /* 失败（含锁定、静音、条件不足）一律不标记「已执行」。 */
    if (!reply || !reply.executed) {
      var why = reply && reply.message ? reply.message : "当前条件下未执行";
      if (item) markItem(item, "reject", "未执行 · " + why);
      setStatus("未执行：" + why, "error");
      return false;
    }
    var okMsg = resultMessage(result, reply);
    var label = result.type === "play" || result.type === "duet"
      ? (nameOf(result.id) + " · " + (result.title || "台词") + lockHint(result)) : okMsg;
    if (item) markItem(item, "done", "已执行 · " + label);
    /* 开播提示只显示一次；播放条另显示真实发言人与字幕，不在此重复拼接。 */
    setStatus(okMsg, "ok", result.type === "play" || result.type === "duet");
    if (reply.roleId && Number(reply.roleId) !== Number(state.roleId)) syncRole(reply.roleId);
    return true;
  }

  function executeText(text) {
    var result = intent(text);
    var ok = runResult(result, text, null);
    if (!ok) return;
    for (var i = 0; i < state.queue.length; i++) {
      if (state.queue[i].text === text) {
        state.queue[i].result = result;
        markItem(state.queue[i], "done", "已执行 · " + previewLabel(result) + lockHint(result));
      }
    }
  }

  function executeItem(index) {
    var item = state.queue[index];
    if (!item || !item.result) return;
    /* 直接用预览时固定的解析结果（含选定的发言角色 id），不按切换后的当前人重解析。
       锁定 / 静音等仍由 bridge.execute 在执行时复核；预览阶段只认预览那一刻的角色。 */
    runResult(item.result, item.text, item);
  }

  function renderQueue() {
    if (!ui.Queue) return;
    ui.Queue.replaceChildren();
    if (!state.queue.length) {
      var empty = document.createElement("li");
      empty.className = "vd-empty";
      setText(empty, "输入文字、选择 TXT，或点角色口令旁的播放键。");
      ui.Queue.append(empty);
      setText(ui.PreviewHint, "尚未生成预览");
      return;
    }
    setText(ui.PreviewHint, "共 " + state.queue.length + " 条，逐条点按执行");
    for (var i = 0; i < state.queue.length; i++) {
      (function (item, index) {
        var li = document.createElement("li");
        li.className = "vd-item";
        li.setAttribute("data-state", "idle");

        var no = document.createElement("span");
        no.className = "vd-idx";
        setText(no, String(item.no).padStart(2, "0"));

        var line = document.createElement("div");
        line.className = "vd-line";
        var time = document.createElement("span");
        time.className = "vd-time";
        setText(time, item.stamp || "无时间戳");
        var command = document.createElement("span");
        command.className = "vd-command";
        setText(command, item.text);
        var outcome = document.createElement("span");
        outcome.className = "vd-result";
        item.result = intent(item.text);
        setText(outcome, previewLabel(item.result) + (item.result.ok ? lockHint(item.result) : ""));
        line.append(time, command, outcome);

        var run = document.createElement("button");
        run.type = "button";
        run.className = "vd-run";
        if (!item.result.ok) {
          /* 拒绝行明确标为不可执行：按钮禁用、原因写进行内提示与可读名称，避免误导。 */
          li.setAttribute("data-state", "reject");
          setText(run, "未识别");
          run.setAttribute("aria-label", "未识别：" + item.text + "，" + rejectReason(item.result));
          run.disabled = true;
        } else {
          setText(run, item.result.type === "control" ? "执行" : "播放");
          run.setAttribute("aria-label", (item.result.type === "control" ? "执行：" : "播放：") + item.text);
          run.addEventListener("click", function () { executeItem(index); });
        }

        li.append(no, line, run);
        item.node = li;
        ui.Queue.append(li);
      })(state.queue[i], i);
    }
  }

  function clearPreview(message) {
    state.queue = [];
    setText(ui.Count, "0 行 · 0 B");
    renderQueue();
    if (message) setStatus(message, "");
  }

  function makePreview() {
    var parsed = parseLines(ui.Input ? ui.Input.value : "");
    state.queue = [];
    setText(ui.Count, parsed.lines.length + " 行 · " + parsed.bytes + " B");
    /* 无论成功失败都先清掉旧队列：超大 / 超行时不留可执行预览。 */
    if (!parsed.raw.trim()) {
      renderQueue();
      setStatus("请先输入文字、选择 TXT，或点一条角色口令。", "error");
      return false;
    }
    if (parsed.tooLarge) {
      renderQueue();
      setStatus("内容超过 64 KB，请精简后再预览。", "error");
      return false;
    }
    if (parsed.tooMany) {
      renderQueue();
      setStatus("内容超过 100 行，请分批预览。", "error");
      return false;
    }
    state.queue = parsed.lines.map(function (line, i) {
      return { no: i + 1, stamp: line.stamp, text: line.text, raw: line.raw, state: "idle", node: null, result: null };
    });
    renderQueue();
    setStatus("已生成 " + state.queue.length + " 条预览，尚未播放。", "ok");
    return true;
  }

  function clearAll() {
    readSeq++;
    if (ui.Input) ui.Input.value = "";
    state.queue = [];
    setText(ui.Count, "0 行 · 0 B");
    renderQueue();
    setStatus("已清空。", "");
  }

  function open(options) {
    if (!ui.Dialog) return;
    var id = options && options.roleId != null ? Number(options.roleId) : (bridge && typeof bridge.getRoleId === "function" ? bridge.getRoleId() : null);
    if (id != null) state.roleId = Number(id);
    renderRole();
    if (bridge && typeof bridge.getNow === "function") {
      try { syncNow(bridge.getNow()); } catch (e) { renderNow(); }
    } else renderNow();
    if (!ui.Dialog.open) ui.Dialog.showModal();
    setStatus(bridge ? "粘贴 WorkBuddy 转写或导入 TXT，逐条试听。网页不录音。" : "语音尚未就绪，可先查看内容。", "");
    /* 窄屏不自动聚焦输入框，避免软键盘弹出遮挡面板。 */
    if (ui.Input && window.innerWidth > 720) ui.Input.focus({ preventScroll: true });
  }

  function close() {
    if (ui.Dialog && ui.Dialog.open) ui.Dialog.close();
  }

  function syncRole(roleId) {
    var id = Number(roleId);
    if (!isFinite(id) || !byId[id]) return;
    state.roleId = id;
    if (ui.Dialog && ui.Dialog.open) renderRole();
  }

  function configure(api) {
    bridge = api || null;
    var roleId = bridge && typeof bridge.getRoleId === "function" ? bridge.getRoleId() : null;
    if (roleId != null) state.roleId = Number(roleId);
    /* 此处只绑定：不调用 renderRole，避免早于 init 时访问未接上的节点。 */
    if (ui.Dialog && ui.Dialog.open) {
      renderRole();
      if (bridge && typeof bridge.getNow === "function") {
        try { syncNow(bridge.getNow()); } catch (e) { renderNow(); }
      }
    }
  }

  function init() {
    ui.Dialog = $("voiceDesk");
    if (!ui.Dialog) return;
    ui.Open = $("bookVoiceDesk");
    ui.Close = $("vdClose");
    ui.NowBox = document.querySelector("#voiceDesk .vd-now");
    ui.NowLabel = $("vdNowLabel");
    ui.NowRole = $("vdNowRole");
    ui.NowText = $("vdNowText");
    ui.NowPlay = $("vdNowPlay");
    ui.NowReplay = $("vdNowReplay");
    ui.NowStop = $("vdNowStop");
    ui.NowSound = $("vdNowSound");
    ui.RoleName = $("vdRoleName");
    ui.Subtitle = $("vdSubtitle");
    ui.Name = $("vdName");
    ui.Opening = $("vdOpening");
    ui.Tone = $("vdTone");
    ui.Rhythm = $("vdRhythm");
    ui.Portrait = $("vdPortrait");
    ui.Examples = $("vdExamples");
    ui.Controls = $("vdControls");
    ui.Input = $("vdInput");
    ui.File = $("vdFile");
    ui.Preview = $("vdPreview");
    ui.Clear = $("vdClear");
    ui.Count = $("vdCount");
    ui.Queue = $("vdQueue");
    ui.PreviewHint = $("vdPreviewHint");
    ui.Status = $("vdStatus");

    if (ui.Open) ui.Open.addEventListener("click", open);
    if (ui.Close) ui.Close.addEventListener("click", close);
    if (ui.NowPlay) ui.NowPlay.addEventListener("click", function () { nowAction("play"); });
    if (ui.NowReplay) ui.NowReplay.addEventListener("click", function () { nowAction("replay"); });
    if (ui.NowStop) ui.NowStop.addEventListener("click", function () { nowAction("stop"); });
    if (ui.NowSound) ui.NowSound.addEventListener("click", function () { nowAction("unmute"); });
    if (ui.Preview) ui.Preview.addEventListener("click", makePreview);
    if (ui.Clear) ui.Clear.addEventListener("click", clearAll);
    if (ui.Input) ui.Input.addEventListener("input", function () {
      readSeq++;
      clearPreview();
      if (ui.Input && byteLength(ui.Input.value) > MAX_BYTES) {
        setStatus("输入内容超过 64 KB，未生成预览；请精简后再试。", "error");
      }
    });
    if (ui.File) {
      ui.File.addEventListener("change", function (event) {
        var file = event.target.files && event.target.files[0];
        event.target.value = "";
        if (!file) return;
        var seq = ++readSeq;
        if (file.size > MAX_BYTES) {
          if (ui.Input) ui.Input.value = "";
          clearPreview();
          setStatus("本地 TXT 超过 64 KB，未读取；旧预览已清空。", "error");
          return;
        }
        clearPreview();
        var reader = new FileReader();
        reader.onload = function () {
          if (seq !== readSeq) return; /* 读取期间输入已变化：丢弃迟到结果。 */
          if (ui.Input) ui.Input.value = String(reader.result || "");
          if (makePreview()) setStatus("已读取 TXT，仅生成预览，未自动播放。", "ok");
        };
        reader.onerror = function () {
          if (seq !== readSeq) return;
          setStatus("本地 TXT 读取失败，请重试。", "error");
        };
        reader.readAsText(file, "UTF-8");
      });
    }
    renderQueue();
    renderNow();
  }

  global.VoiceDesk = {
    version: VERSION,
    configure: configure,
    syncRole: syncRole,
    syncNow: syncNow,
    get isOpen() { return !!(ui.Dialog && ui.Dialog.open); }
  };

  /* 文档末尾的脚本：DOM 已存在，立即初始化；任何缺失都不阻断主网站。 */
  try { init(); } catch (e) { /* 面板不可用时保持静默，主站继续运行。 */ }
})(typeof window !== "undefined" ? window : this);
