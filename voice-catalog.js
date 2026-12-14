// 舞台、语音档案和 A/B 试听共用同一份台词与解锁条件。
const VoiceCatalog = (() => {
  const groups = {
    日常: ["quote", "day", "night", "idle", "quote2", "quote3"],
    场景: ["studio", "sakura", "cyber", "partner"],
    互动: ["headpat", "headpat2", "poke", "skirt", "heart", "wand", "clock"],
    羁绊: ["bond", "secret"],
  };
  const titles = {
    quote: "初次见面", day: "日间问候", night: "夜间问候", idle: "闲聊", quote2: "关于道具", quote3: "同行的约定",
    studio: "镜面影棚", sakura: "星夜樱花", cyber: "赛博舞台", partner: "搭档接话",
    headpat: "摸头 · 其一", headpat2: "摸头 · 其二", poke: "轻触脸颊", skirt: "轻触裙摆",
    heart: "收到小心心", wand: "星光魔法棒", clock: "时空表盘", bond: "想告诉你", secret: "满级心声", test: "同句对比",
  };
  const levels = { bond: 4, secret: 10 };
  function text(c, key) {
    const original = {
      quote: c.quotes[0], quote2: c.quotes[1], quote3: c.quotes[2], headpat: c.headpatQuotes[0],
      headpat2: c.headpatQuotes[1], poke: c.pokeQuote, skirt: c.skirtQuote, secret: c.secretQuote,
      test: "等一下，你听见了吗？那边的灯，刚刚又亮了一次。",
    };
    return original[key] || window.AI_LINES[c.id][key];
  }
  const pauseMs = 460;
  function sequence(c, key) {
    const lines = window.AI_LINES;
    const last = { id: c.id, key };
    const parts = key === "partner" ? [{ id: lines[c.id].peer, key: "quote" }, last] : [last];
    const duration = parts.reduce((sum, p) => sum + lines[p.id].duration[p.key], (parts.length - 1) * pauseMs / 1000);
    return { parts, duration };
  }
  function canHear(points, key) {
    return Object.hasOwn(titles, key) && level(points) >= (levels[key] || 1);
  }
  function level(pts) {
    return Math.min(10, Math.floor(Math.max(0, Number(pts) || 0) / 10) + 1);
  }
  function url(id, key) {
    return typeof clipURL === "function" ? clipURL(id, key) : "assets/voices/" + id + "_" + key + ".mp3?v=voice-7";
  }
  function channel(stop) {
    try {
      const lane = new BroadcastChannel("ai-era-voice");
      lane.onmessage = event => { if (event.data === "play") stop(); };
      return lane;
    } catch { return null; }
  }
  return { groups, titles, levels, text, canHear, level, sequence, pauseMs, url, channel };
})();

