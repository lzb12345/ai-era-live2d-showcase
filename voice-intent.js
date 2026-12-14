/*
 * voice-intent.js · 《AI纪元》语音口令解析（独立模块）
 * 文本 → 角色 id / 台词键 / 播放控制，纯函数、无副作用、兼容 file://。
 * 不采集音频、不读 DOM、不发网络请求；非语音操作一律返回 ok:false。
 * 入口：VoiceIntent.resolve(text, currentId)。
 */
(function (global) {
  "use strict";

  var VERSION = "1.0.0";
  var MAX_TEXT_LENGTH = 48;

  /* ======================================================================
   * 1. 原台词键（与 voice-catalog.js 的 titles / levels 对齐）
   *    36 位 × 20 键 = 720 段音频；19 条正式语音 + 1 条同句对比样本。
   * ==================================================================== */
  var BASE_KEYS = {
    quote:    { title: "初次见面", level: 1 },
    day:      { title: "日间问候", level: 1 },
    night:    { title: "夜间问候", level: 1 },
    idle:     { title: "闲聊", level: 1 },
    quote2:   { title: "关于道具", level: 1 },
    quote3:   { title: "同行的约定", level: 1 },
    studio:   { title: "镜面影棚", level: 1 },
    sakura:   { title: "星夜樱花", level: 1 },
    cyber:    { title: "赛博舞台", level: 1 },
    partner:  { title: "搭档接话", level: 1 },
    headpat:  { title: "摸头 · 其一", level: 1 },
    headpat2: { title: "摸头 · 其二", level: 1 },
    poke:     { title: "轻触脸颊", level: 1 },
    skirt:    { title: "轻触裙摆", level: 1 },
    heart:    { title: "收到小心心", level: 1 },
    wand:     { title: "星光魔法棒", level: 1 },
    clock:    { title: "时空表盘", level: 1 },
    bond:     { title: "想告诉你", level: 4 },
    secret:   { title: "满级心声", level: 10 },
    test:     { title: "同句对比", level: 1 }
  };
  var KEY_ORDER = Object.keys(BASE_KEYS);

  /* 这些键同时对应一个「肢体互动」动作：没有播放动词时一律拒绝，避免误触互动。 */
  var INTERACTION_KEYS = { headpat: 1, headpat2: 1, poke: 1, skirt: 1, heart: 1, wand: 1, clock: 1 };

  /* AI_LINES 缺失时的兜底搭档表（与 data/voice-lines.js 的 peer 完全一致）。 */
  var FALLBACK_PEER = {
    129: 128, 128: 129, 127: 133, 133: 127, 147: 141, 141: 147,
    135: 136, 136: 135, 131: 130, 130: 131, 132: 144, 144: 132,
    134: 137, 137: 134, 162: 138, 138: 162, 139: 148, 148: 139,
    140: 149, 149: 140, 146: 150, 150: 146, 151: 158, 158: 151,
    142: 145, 145: 142, 143: 161, 161: 143, 157: 160, 160: 157,
    152: 153, 153: 152, 154: 155, 155: 154, 156: 159, 159: 156
  };

  /* AI_PERSONAS 缺失时的兜底别名（只保留最关键的中文读法）。 */
  var FALLBACK_ALIASES = {
    129: ["Gemini", "小双星", "双星观测员", "杰米奈", "杰米尼", "谷歌双子", "双子座"],
    128: ["ChatGPT", "GPT", "白龙", "白龙执典者", "查特吉皮替"],
    127: ["Claude", "克劳德", "书页慢读者", "小书页"],
    133: ["Grok", "格洛克", "日蚀诘问者", "大斧"],
    147: ["Llama", "拉玛", "羊驼", "小光环", "光环迎客人"],
    141: ["Mistral", "米斯特拉", "领航员", "迎风领航员"],
    135: ["DeepSeek", "深度求索", "小鲸鱼", "小蓝鲸", "鲸鱼", "小金鱼", "小京鱼", "深海寻迹员"],
    136: ["GLM", "智谱", "浑天观测员", "观测员"],
    131: ["Qwen", "千问", "通义千问", "云扇译语人", "小扇子"],
    130: ["Kimi", "基米", "小月亮", "月下清笛师", "清笛师"],
    132: ["阶跃星辰", "点灯人", "阶梯点灯人", "小提灯"],
    144: ["Seed", "豆包", "节拍试验员", "小拍子"],
    134: ["混元", "腾讯混元", "玄墨算师", "算师", "小黑珠"],
    137: ["文心", "文心一言", "青花释读师", "小青花"],
    162: ["昇腾", "华为昇腾", "山芯校验师", "校验师"],
    138: ["MiMo", "小米", "橙光试作员", "米兔", "小橙光"],
    139: ["百灵", "紫纱秘钥仙", "小钥匙", "大钥匙"],
    148: ["星火", "讯飞星火", "蓝焰优等生", "小星火"],
    140: ["MiniMax", "声场调度员", "海螺", "小海螺"],
    146: ["LongCat", "美团", "猫耳向导", "街巷猫耳向导", "小橘猫"],
    150: ["点点", "小红书", "小红帽", "街角童话取景人"],
    149: ["U2", "云知声", "音叉", "小音叉", "声波回声祭司"],
    151: ["RWKV", "紫翼", "紫翼女武神", "女武神"],
    158: ["MOSS", "莫斯", "山光观景法师", "观景法师"],
    142: ["Nemotron", "英伟达", "晶圆校准师", "小晶圆"],
    145: ["Perplexity", "罗盘", "小罗盘", "星象检索祭司"],
    143: ["Cohere", "科希尔", "引文编目学者", "小索引"],
    161: ["HuggingFace", "抱抱脸", "抱枕", "小抱枕", "工坊迎新员"],
    157: ["StableDiffusion", "扩散", "光狐调色师", "小狐狸"],
    160: ["Suno", "苏诺", "即兴作曲歌姬", "小歌姬"],
    152: ["Cursor", "光标", "方格寻路法师", "小方块"],
    153: ["Copilot", "GitHub", "副驾", "小副驾", "蓝图王牌副驾"],
    154: ["OpenCode", "拆解师", "双角终端拆解师", "小拆解"],
    155: ["Kiro", "小幽灵", "领路人", "幽灵云图领路人"],
    156: ["LobeHub", "拼布潮流装配师", "装配师", "小奶油"],
    159: ["ComfyUI", "接线员", "恶魔节点接线员", "小电工"]
  };

  /* ======================================================================
   * 2. 文本工具
   * ==================================================================== */
  function toHalf(s) {
    var out = "", i, c;
    for (i = 0; i < s.length; i++) {
      c = s.charCodeAt(i);
      if (c === 0x3000) out += " ";
      else if (c > 0xFF00 && c < 0xFF5F) out += String.fromCharCode(c - 0xFEE0);
      else out += s.charAt(i);
    }
    return out;
  }

  /* 统一归一化：全角转半角、小写、只保留 字母数字 % . 与中日文，其余变空格。 */
  var KEEP_RE = /[^a-z0-9%.\u3400-\u9fff\u3040-\u30ff ]+/g;
  function normalize(raw) {
    var s = toHalf(String(raw == null ? "" : raw)).toLowerCase();
    s = s.replace(KEEP_RE, " ");
    return s.replace(/\s+/g, " ").trim();
  }

  /* 明显标记 / 脚本 / URL 不是口令：归一化前先拒绝，
     避免「<img src=x>让白龙说晚安」这类注入文本命中别名与台词。 */
  var MARKUP_RE = /<[a-z!/][^>]*>|https?:\/\/|www\.|javascript\s*:|\bon[a-z]+\s*=/i;
  function looksLikeMarkup(raw) {
    return MARKUP_RE.test(String(raw == null ? "" : raw));
  }

  /* 语气词与礼貌用语。刻意不删「一下」，否则会破坏「停一下」这类口令。 */
  var FILLERS = ["麻烦你", "请你", "麻烦", "帮我", "能不能", "可以吗", "好吗", "那个", "嗯", "啊", "呃", "呢", "吧", "啦", "哦", "先"];
  function stripFillers(s) {
    var out = s, i;
    for (i = 0; i < FILLERS.length; i++) out = out.split(FILLERS[i]).join(" ");
    return out.replace(/\s+/g, " ").trim();
  }

  /* 同音 / 近音折叠：把识别易混字映射到统一写法。文本、别名、规则表三边同时折叠，
     因此只有「折叠后完全相等」才会命中，不会凭空扩大匹配面。 */
  var HOMOPHONES = {
    "京": "鲸", "精": "鲸", "晶": "鲸", "津": "鲸", "惊": "鲸", "今": "鲸", "金": "鲸",
    "当": "档", "挡": "档", "达": "搭", "答": "搭",
    "记": "继", "寄": "继", "计": "继", "季": "继",
    "序": "续", "蓄": "续", "叙": "续",
    "亭": "停", "廷": "停",
    "站": "暂", "赞": "暂", "战": "暂",
    "净": "静", "竞": "静", "境": "静",
    "销": "消", "宵": "消",
    "因": "音", "阴": "音", "荫": "音",
    "亮": "量", "谅": "量",
    "魔": "摸", "模": "摸", "摩": "摸",
    "夹": "颊", "检": "颊",
    "群": "裙", "拜": "摆", "邦": "棒", "帮": "棒", "盼": "盘",
    "塞": "赛", "瑟": "赛", "勃": "博", "泥": "霓", "红": "虹", "英": "樱"
  };
  function fold(s) {
    var out = "", i, ch;
    for (i = 0; i < s.length; i++) {
      ch = s.charAt(i);
      out += HOMOPHONES[ch] || ch;
    }
    return out;
  }

  var ASCII_RE = /^[a-z0-9%. ]+$/;
  var WORD_RE = /[a-z0-9]/;
  function isAscii(s) { return ASCII_RE.test(s); }
  function isWordChar(ch) { return !!ch && WORD_RE.test(ch); }

  /* ======================================================================
   * 3. 规则表
   * ==================================================================== */
  var KEY_PHRASE_SOURCE = [
    { key: "quote",    phrases: ["初次见面", "登场词", "登场", "自我介绍", "第一句", "初次", "见面", "打招呼"] },
    { key: "day",      phrases: ["日间问候", "日间", "早上好", "早安", "早晨", "上午", "白天", "早呀"] },
    { key: "night",    phrases: ["夜间问候", "夜间", "晚上好", "晚安语", "晚安", "夜晚", "夜里", "睡前"] },
    { key: "idle",     phrases: ["待机闲聊", "随便聊聊", "没事聊聊", "闲聊", "闲谈", "发呆", "无聊", "待机"] },
    { key: "quote2",   phrases: ["关于道具", "介绍一下道具", "你的道具", "道具那句", "道具"] },
    { key: "quote3",   phrases: ["同行的约定", "约定", "同行", "下次", "承诺"] },
    { key: "studio",   phrases: ["镜面影棚", "摄影棚", "影棚", "镜面", "镜子"] },
    { key: "sakura",   phrases: ["星夜樱花", "樱花", "花瓣"] },
    { key: "cyber",    phrases: ["赛博舞台", "赛博朋克", "舞台灯光", "赛博", "霓虹"] },
    { key: "partner",  phrases: ["搭档接话", "接话", "搭档"] },
    { key: "headpat2", phrases: ["摸头其二", "其二摸头", "摸头二"] },
    { key: "headpat",  phrases: ["摸头其一", "摸头一", "摸头"] },
    { key: "poke",     phrases: ["轻触脸颊", "脸颊", "戳脸", "脸蛋", "捏脸"] },
    { key: "skirt",    phrases: ["轻触裙摆", "裙摆", "裙边", "裙子"] },
    { key: "heart",    phrases: ["收到小心心", "小心心", "爱心", "比心", "心意"] },
    { key: "wand",     phrases: ["星光魔法棒", "魔法棒", "魔法杖", "魔杖"] },
    { key: "clock",    phrases: ["时空表盘", "表盘", "时钟", "怀表", "钟表"] },
    { key: "bond",     phrases: ["想告诉你", "羁绊", "心里话", "真心话"] },
    { key: "secret",   phrases: ["满级心声", "心声", "秘密"] },
    { key: "test",     phrases: ["同句对比", "对比样本", "测试句", "盲听", "测试"] }
  ];

  /* 控制口令。顺序无关：匹配时按折叠后长度从长到短取第一条，
     所以「不要停一下」会先于「停一下」命中。 */
  var CONTROL_SOURCE = [
    { action: "unmute", phrases: ["取消静音", "解除静音", "关闭静音", "取消禁音", "解除禁音", "不要静音", "别静音", "不用静音",
                                  "不要关声音", "别关声音", "恢复声音", "打开声音", "开启声音", "把声音打开", "把声音开开", "声音打开", "开声音"] },
    { action: "mute",   phrases: ["把声音关掉", "把声音关了", "关掉声音", "关闭声音", "关声音", "把声音静音", "不要声音", "不要出声", "别出声", "静音", "禁音", "闭麦"] },
    { action: "resume", phrases: ["不要暂停一下", "别暂停一下", "不要停一下", "别停一下", "不要暂停", "别暂停", "不用暂停",
                                  "不要停下", "别停下", "不要停", "别停", "恢复播放", "继续播放", "继续说", "继续讲", "继续念",
                                  "接着播放", "接着说", "接着播", "接着来", "往下说", "继续"] },
    { action: "pause",  phrases: ["暂停播放", "暂停一下", "先停一停", "先停一下", "暂停", "停一下", "停一停"] },
    { action: "stop",   phrases: ["停止播放", "不要播放了", "别播放了", "不要说了", "不用说了", "别说了", "别念了", "别讲了",
                                  "不要唱了", "别唱了", "结束播放", "不听了", "安静一下", "停止", "停下", "闭嘴", "安静", "停播", "关掉"] },
    { action: "repeat", phrases: ["再放给我听一次", "再说一次", "再说一遍", "再来一次", "再来一遍", "再听一次", "再听一遍",
                                  "再放一次", "再放一遍", "再讲一遍", "再念一遍", "重复一遍", "没听清楚", "没听清", "重听", "重复", "重播上一句", "重播上一句台词"] },
    { action: "volume_down", phrases: ["声音小一点", "声音小一些", "声音小点", "声音调小点", "音量调低", "调低音量", "音量小一点", "音量调小", "调小音量",
                                       "小声一点", "小声点", "小点声", "轻一点", "声音太吵", "太吵了"] },
    { action: "volume_up",   phrases: ["声音大一点", "声音大一些", "声音大点", "音量调高", "调高音量", "音量大一点", "音量调大", "调大音量",
                                       "大声一点", "大声点", "大点声", "响一点"] },
    /* 绝对音量：必须能解析出数值，否则按歧义处理，不猜。 */
    { action: "volume_set",  phrases: ["把音量调到", "把声音调到", "音量调到", "声音调到", "音量调成", "声音调成", "音量设为", "音量设置为",
                                       "音量改成", "调到最大", "调到最小", "音量最大", "音量最小", "最大声", "最小声"] },
    { action: "next",   phrases: ["下一句", "下一条", "下一段", "换一句"] },
    { action: "prev",   phrases: ["上一句", "上一条", "上一段"] }
  ];

  /* 播放动词：必须出现其中之一，才可能执行 play / duet。 */
  var PLAY_VERBS = ["放给我听", "说给我听", "让我听", "听一下", "听一听", "听听", "放来听听", "播放", "放一下", "试听", "回放",
                    "来一句", "说一句", "来一段", "说说话", "讲讲", "念念", "唱一段", "重听", "再听", "听", "放", "说", "讲", "读", "念", "唱"];

  /* 非语音操作词：出现且没有播放动词时直接拒绝，绝不触发。 */
  var NON_VOICE_VERBS = ["摸", "戳", "碰", "捏", "送礼", "送礼物", "送给", "递", "抱", "牵", "点击", "打开", "关闭", "切换", "换",
                         "搜索", "筛选", "收藏", "分享", "下载", "截图", "登录", "保存", "删除", "导入", "翻转", "翻面", "旋转", "自转",
                         "巡演", "演示", "隐藏", "显示", "购买", "付费", "上传", "转一圈", "下一位", "上一位", "换人", "选人", "点选",
                         "图鉴", "闪卡", "卡片", "群像", "阵营", "模型", "骨骼"];

  var DUET_MARKERS = ["搭档接话", "搭档", "搭当", "搭挡", "接话", "对话", "对白", "双人", "两个人", "二人"];

  /* 语义本身就有歧义的说法：永不执行，只回 candidates 让界面追问。 */
  var AMBIGUOUS_PHRASES = ["再来一句", "再换一句", "随便来一句", "来一句", "说句话", "说点什么", "等一下", "等一等", "停", "随便"];

  /* ======================================================================
   * 3.1 执行前拒绝：否定、疑问、未识别人名
   *     这些说法即使字面含播放动词或控制词，也不能被当成口令执行。
   * ==================================================================== */
  var NEGATION_RE = /(?:不要|不用|别|勿|不必|不需|不想)/;
  /* 自检认可的否定式惯用语：精确放过，其余含否定一律拒绝，绝不触发被否定的动作。 */
  var NEGATION_ALLOW = { "别停": 1, "不要静音": 1, "不用说了": 1 };
  var QUESTION_RE = /[?？]|(?:吗|呢|嘛|么)$|(?:是不是|有没有|是否|为什么|为何)/;
  var ADDRESSEE_VERB = "(?:说给我听|放给我听|让我听|听一下|听一听|来一句|来一段|说一句|播放|放|说|讲|念|唱|读|听)";

  var ADDRESSEE_PATTERNS = [
    new RegExp("(?:让|叫|请|给|替)([^ ]{1,10}?)" + ADDRESSEE_VERB),
    new RegExp("^([^ ]{2,10}?)" + ADDRESSEE_VERB),
    /* 「听火星人的晚安」：播放动词 + 未知名 + 的，捕获名字做陌生人判定。 */
    new RegExp("(?:听一下|听一听|播放|听|放|说|讲|念|读|唱)([^ ]{1,10}?)的")
  ];
  var ADDRESSEE_PARTICLE_RE = /^(?:让|叫|请|给|替)/;
  var VOLITION_PREFIX_RE = /^(?:我想|我要|我想让|我想请|我想叫|我想听|我想说|想让|想请|想听|想说|要听|要说|想|要|帮我|请你|麻烦|先|现在)/;
  var NON_NAME_PREFIX_RE = /(?:不要|不用|别|勿|停止|暂停|继续|静音|禁音|音量|声音|重复|重听|下一|上一|关掉|结束|恢复|闭嘴|安静)/;
  var PRONOUNS = { "我": 1, "你": 1, "您": 1, "他": 1, "她": 1, "它": 1, "我们": 1, "咱们": 1, "你们": 1, "自己": 1 };

  function allMatches(re, s) {
    var out = [], m, g = new RegExp(re.source, "g");
    while ((m = g.exec(s)) !== null) {
      out.push(m);
      if (m.index === g.lastIndex) g.lastIndex++;
    }
    return out;
  }

  /* 只在「让/叫/请…说」或「名字+说」这类明确点名结构里检查陌生人。
     关键修复：优先使用 matchCharacters 已识别的别名区间，命中整名即跳过；
     第二条模式不再对「让小鲸鱼」二次匹配，也不把「我想」猜成人名。 */
  function unknownAddressee(folded) {
    var chars = matchCharacters(folded), spans = chars.spans || [];
    var i, j, ms, m, name, at, end, covered, s;
    for (i = 0; i < ADDRESSEE_PATTERNS.length; i++) {
      ms = allMatches(ADDRESSEE_PATTERNS[i], folded);
      for (j = 0; j < ms.length; j++) {
        m = ms[j];
        name = m[1];
        if (!name) continue;
        /* 以「让/叫/请…」开头的捕获是第一条模式的重复，直接放行。 */
        if (ADDRESSEE_PARTICLE_RE.test(name)) continue;
        if (VOLITION_PREFIX_RE.test(name) || PRONOUNS[name] || NON_NAME_PREFIX_RE.test(name)) continue;
        at = m.index + m[0].indexOf(name);
        end = at + name.length;
        /* 捕获片段只要含有任一已知别名（如「白龙和搭档」中的白龙）即视为已识别；
           整段没有任何别名（如「火星人」）才判为陌生人，不回退当前角色。 */
        covered = false;
        for (s = 0; s < spans.length; s++) {
          if (spans[s].start < end && at < spans[s].end) { covered = true; break; }
        }
        if (covered) continue;
        return name;
      }
    }
    return null;
  }

  function rejectByShape(folded, norm, keyHit) {
    /* 含否定一律拒绝；仅精确放过自检认可的惯用语（别停 / 不要静音 / 不用说了），
       这些是整体固定说法，不触发句中被否定的那个动作。 */
    if (NEGATION_RE.test(folded) && !NEGATION_ALLOW[folded]) {
      return { reason: "否定口令不执行", hint: "这句话带否定，不会触发被否定的动作。请改用明确的播放或控制指令。" };
    }
    if (QUESTION_RE.test(norm)) {
      return { reason: "疑问句不执行", hint: "提问不是点播口令，请改用明确的播放或控制指令。" };
    }
    var name = unknownAddressee(folded);
    if (name) {
      return { reason: "未识别的角色名，不回退当前角色", hint: "“" + name + "”不是本档案中的角色，请说出 36 位角色之一的名字。" };
    }
    return null;
  }

  /* ======================================================================
   * 4. 索引（惰性构建，兼容 AI_PERSONAS / AI_CHARACTERS / AI_LINES 缺席）
   * ==================================================================== */
  var cache = null;

  function catalogInfo() {
    var cat = null;
    try { cat = (typeof VoiceCatalog !== "undefined" && VoiceCatalog) ? VoiceCatalog : null; } catch (e) { cat = null; }
    var info = {}, k;
    for (k in BASE_KEYS) {
      info[k] = {
        title: (cat && cat.titles && cat.titles[k]) || BASE_KEYS[k].title,
        level: (cat && cat.levels && cat.levels[k]) || BASE_KEYS[k].level
      };
    }
    return info;
  }

  function build() {
    var personas = global.AI_PERSONAS || {};
    var chars = global.AI_CHARACTERS || [];
    var lines = global.AI_LINES || {};
    var map = Object.create(null);      // 折叠别名 -> { ids, alias, weight, source }
    var ids = Object.create(null);      // 已知角色 id
    var i, j, id, entry, list, alias, folded;

    function add(rawAlias, ownerId, weight, source) {
      alias = fold(normalize(rawAlias));
      if (!alias || alias.length < 2) return;         // 单字别名太危险，直接丢弃
      entry = map[alias];
      if (!entry) {
        entry = map[alias] = { ids: [], alias: String(rawAlias), weight: weight, source: source };
      }
      if (entry.ids.indexOf(ownerId) === -1) entry.ids.push(ownerId);
      if (weight > entry.weight) { entry.weight = weight; entry.source = source; }
    }

    for (i = 0; i < chars.length; i++) {
      id = Number(chars[i].id);
      if (!isFinite(id)) continue;
      ids[id] = chars[i];
      if (chars[i].product) add(chars[i].product, id, 0.9, "product");
      if (chars[i].brand) add(chars[i].brand, id, 0.85, "brand");
      if (chars[i].codeName) add(chars[i].codeName, id, 0.8, "codeName");
      add(String(id), id, 0.6, "id");
    }
    for (id in personas) {
      if (!Object.prototype.hasOwnProperty.call(personas, id)) continue;
      var p = personas[id];
      var pid = Number(p.id != null ? p.id : id);
      if (!isFinite(pid)) continue;
      if (!ids[pid]) ids[pid] = { id: pid, product: p.product, title: p.title, prop: p.prop };
      list = p.aliases || [];
      for (j = 0; j < list.length; j++) add(list[j], pid, 0.95, "persona");
    }
    for (id in FALLBACK_ALIASES) {
      if (!Object.prototype.hasOwnProperty.call(FALLBACK_ALIASES, id)) continue;
      var fid = Number(id);
      if (!ids[fid]) ids[fid] = { id: fid };
      list = FALLBACK_ALIASES[id];
      for (j = 0; j < list.length; j++) add(list[j], fid, 0.88, "fallback");
    }

    var ambiguousAliases = [];
    for (folded in map) {
      if (map[folded].ids.length > 1) {
        map[folded].ambiguous = true;
        ambiguousAliases.push({ alias: map[folded].alias, ids: map[folded].ids.slice() });
      }
    }

    function flat(source, field) {
      var out = [], a, b, item;
      for (a = 0; a < source.length; a++) {
        for (b = 0; b < source[a].phrases.length; b++) {
          /* 关键修复：控制表用 action，台词表用 key。
             旧代码把两者都写成 key，导致 matchControl 读到的 .action 永远是 undefined。 */
          item = { phrase: source[a].phrases[b] };
          item[field] = source[a][field];
          item.folded = fold(normalize(item.phrase));
          if (item.folded) out.push(item);
        }
      }
      out.sort(function (x, y) { return y.folded.length - x.folded.length; });
      return out;
    }

    return {
      map: map,
      ids: ids,
      ambiguousAliases: ambiguousAliases,
      keyPhrases: flat(KEY_PHRASE_SOURCE, "key"),
      controlPhrases: flat(CONTROL_SOURCE, "action"),
      keyInfo: catalogInfo(),
      lines: lines,
      sources: {
        personas: Object.keys(personas).length,
        characters: chars.length,
        lines: Object.keys(lines).length,
        catalog: (function () { try { return typeof VoiceCatalog !== "undefined" && VoiceCatalog ? "voice-catalog.js" : "内置默认值"; } catch (e) { return "内置默认值"; } })()
      }
    };
  }

  function idx() { return cache || (cache = build()); }
  function refresh() { cache = null; return idx(); }

  function validId(id) {
    var n = Number(id);
    return isFinite(n) && !!idx().ids[n] ? n : null;
  }
  function peerOf(id) {
    var lines = idx().lines;
    var p = lines && lines[id] && lines[id].peer != null ? Number(lines[id].peer) : null;
    if (p == null || !isFinite(p)) p = FALLBACK_PEER[id] || null;
    return p;
  }
  function nameOf(id) {
    var c = idx().ids[id];
    if (!c) return String(id);
    return c.product || c.title || String(id);
  }

  /* ======================================================================
   * 5. 匹配
   * ==================================================================== */
  function firstPhrase(list, folded) {
    for (var i = 0; i < list.length; i++) {
      if (folded.indexOf(list[i].folded) !== -1) return { item: list[i], index: folded.indexOf(list[i].folded) };
    }
    return null;
  }

  function matchControl(folded) {
    var hit = firstPhrase(idx().controlPhrases, folded);
    if (!hit) return null;
    var rest = folded.split(hit.item.folded).join(" ");
    var other = null;
    for (var i = 0; i < idx().controlPhrases.length; i++) {
      var p = idx().controlPhrases[i];
      if (p.action !== hit.item.action && rest.indexOf(p.folded) !== -1) { other = p; break; }
    }
    return { action: hit.item.action, phrase: hit.item.phrase, folded: hit.item.folded, rest: rest, conflict: other };
  }

  function matchLineKey(folded) {
    var all = idx().keyPhrases, hits = [], i;
    for (i = 0; i < all.length; i++) if (folded.indexOf(all[i].folded) !== -1) hits.push(all[i]);
    if (!hits.length) return null;
    var top = hits[0], conflicts = [];
    for (i = 1; i < hits.length; i++) {
      if (hits[i].key !== top.key && top.folded.indexOf(hits[i].folded) === -1) conflicts.push(hits[i]);
    }
    return { key: top.key, phrase: top.phrase, folded: top.folded, conflicts: conflicts };
  }

  function matchCharacters(folded) {
    var map = idx().map, hits = [], alias, entry, from, at, b, a;
    for (alias in map) {
      entry = map[alias];
      from = 0;
      while ((at = folded.indexOf(alias, from)) !== -1) {
        if (isAscii(alias)) {
          b = folded.charAt(at - 1);
          a = folded.charAt(at + alias.length);
          if (isWordChar(b) || isWordChar(a)) { from = at + 1; continue; }
        }
        hits.push({ ids: entry.ids, alias: entry.alias, index: at, end: at + alias.length,
                    weight: entry.weight, source: entry.source, ambiguous: !!entry.ambiguous });
        from = at + alias.length;
      }
    }
    /* 最长别名优先：短别名若被更长的别名区间完全包含，丢弃它。
       「让双星观测员说晚安」只认 129 的「双星观测员」，不再被 136 的「观测员」子串拆成两人。 */
    var kept = [], x, y, g, covered;
    for (x = 0; x < hits.length; x++) {
      covered = false;
      for (y = 0; y < hits.length; y++) {
        if (x === y) continue;
        g = hits[y];
        if (g.index <= hits[x].index && hits[x].end <= g.end &&
            (g.end - g.index) > (hits[x].end - hits[x].index)) { covered = true; break; }
      }
      if (!covered) kept.push(hits[x]);
    }
    hits = kept;

    var byId = Object.create(null), order = [], ambiguous = [], spans = [], i, h, id;
    for (i = 0; i < hits.length; i++) spans.push({ start: hits[i].index, end: hits[i].end });
    for (i = 0; i < hits.length; i++) {
      h = hits[i];
      if (h.ambiguous) { ambiguous.push({ alias: h.alias, ids: h.ids.slice() }); continue; }
      id = h.ids[0];
      if (!byId[id]) {
        byId[id] = { id: id, index: h.index, alias: h.alias, weight: h.weight, source: h.source, count: 1 };
        order.push(id);
      } else {
        byId[id].count++;
        if (h.index < byId[id].index) { byId[id].index = h.index; byId[id].alias = h.alias; }
        if (h.weight > byId[id].weight) { byId[id].weight = h.weight; byId[id].source = h.source; }
      }
    }
    order.sort(function (x, y) { return byId[x].index - byId[y].index; });
    var list = [];
    for (i = 0; i < order.length; i++) list.push(byId[order[i]]);
    return { list: list, ambiguous: ambiguous, spans: spans };
  }

  function levenshtein(a, b) {
    var i, j, prev = [], cur = [];
    for (j = 0; j <= b.length; j++) prev[j] = j;
    for (i = 1; i <= a.length; i++) {
      cur[0] = i;
      for (j = 1; j <= b.length; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1));
      }
      prev = cur.slice();
    }
    return prev[b.length];
  }

  /* 模糊匹配只在「有播放动词但没精确命中」时启用，且要求：别名长度 ≥ 5、编辑距离恰好为 1、
     只有一个角色入围、且领先第二名 ≥ 0.15。否则一律按歧义处理，绝不硬猜。 */
  function fuzzyCharacters(folded) {
    var map = idx().map, best = Object.create(null), alias, entry, L, start, win, d, score, id;
    for (alias in map) {
      entry = map[alias];
      if (entry.ambiguous || alias.length < 5) continue;
      L = alias.length;
      for (start = 0; start + L <= folded.length; start++) {
        win = folded.substr(start, L);
        d = levenshtein(win, alias);
        if (d !== 1) continue;
        score = 1 - d / L;
        id = entry.ids[0];
        if (!best[id] || score > best[id].score) {
          best[id] = { id: id, score: score, alias: entry.alias, index: start, weight: 0.6, source: "fuzzy", count: 1 };
        }
      }
    }
    var list = [], k;
    for (k in best) list.push(best[k]);
    list.sort(function (x, y) { return y.score - x.score; });
    if (!list.length) return null;
    if (list.length > 1 && list[0].score - list[1].score < 0.15) return { list: list, ok: false };
    return { list: list, ok: true };
  }

  function matchPhrase(list, folded) {
    for (var i = 0; i < list.length; i++) if (folded.indexOf(fold(normalize(list[i]))) !== -1) return list[i];
    return null;
  }

  /* 中文数字（0–100 足够覆盖音量场景）。 */
  var CN_DIGITS = { "零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9 };
  function cnNumber(str) {
    if (!str) return null;
    var section = 0, num = 0, seen = false, i, ch;
    for (i = 0; i < str.length; i++) {
      ch = str.charAt(i);
      if (Object.prototype.hasOwnProperty.call(CN_DIGITS, ch)) { num = CN_DIGITS[ch]; seen = true; }
      else if (ch === "十") { section += (num || 1) * 10; num = 0; seen = true; }
      else if (ch === "百") { section += (num || 1) * 100; num = 0; seen = true; }
      else return null;
    }
    return seen ? section + num : null;
  }
  function ratio(n, base) {
    return isFinite(n) && n >= 0 && n <= base ? n / base : null;
  }

  function parseVolume(folded) {
    var m, n;
    m = folded.match(/百分之\s*([0-9]{1,3})/);
    if (m) { n = ratio(Number(m[1]), 100); if (n != null) return n; }
    m = folded.match(/百分之\s*([零〇一二两三四五六七八九十百]+)/);
    if (m) { n = ratio(cnNumber(m[1]), 100); if (n != null) return n; }
    m = folded.match(/([0-9]{1,3})\s*%/);
    if (m) { n = ratio(Number(m[1]), 100); if (n != null) return n; }
    m = folded.match(/([0-9]{1,3})\s*成/);
    if (m) { n = ratio(Number(m[1]), 10); if (n != null) return n; }
    m = folded.match(/([零〇一二两三四五六七八九十百]+)\s*成/);
    if (m) { n = ratio(cnNumber(m[1]), 10); if (n != null) return n; }
    if (folded.indexOf("一半") !== -1) return 0.5;
    if (/(最大|最响|满音量)/.test(folded)) return 1;
    if (/(最小|最轻)/.test(folded)) return 0.1;
    return null;
  }

  /* ======================================================================
   * 6. resolve：唯一主入口
   * ==================================================================== */
  function blank(raw, options) {
    return {
      ok: false,
      type: "none",            // play | duet | control | ambiguous | rejected | none
      action: "none",          // play | duet | repeat | pause | resume | stop | volume_down | volume_up | volume_set | mute | unmute | next | prev | none
      id: null,                // 主角色 id
      key: null,               // 原台词键
      peerId: null,            // duet 时的搭档 id
      parts: null,             // duet 的播放顺序，与 VoiceCatalog.sequence(c,"partner") 一致
      minLevel: null,          // 好感门槛，调用方仍需用 VoiceCatalog.canHear 复核
      title: null,             // 台词中文标题
      delta: null,             // 音量步进（±0.1）
      value: null,             // 音量绝对值 0..1
      needsLastLine: false,    // repeat / next / prev 需要调用方提供上一句
      confidence: 0,
      matched: { aliases: [], keyPhrase: null, verb: null, control: null, nonVoice: null },
      candidates: [],
      reason: "",
      hint: "",
      text: raw,
      normalized: "",
      source: (options && options.source) || "text",
      version: VERSION
    };
  }

  function finish(out, type, reason, hint) {
    out.type = type;
    out.reason = reason;
    out.hint = hint || reason;
    return out;
  }

  function buildControl(out, hit, folded, currentId) {
    if (hit.conflict) {
      out.candidates.push({ kind: "control", action: hit.action, phrase: hit.phrase });
      out.candidates.push({ kind: "control", action: hit.conflict.action, phrase: hit.conflict.phrase });
      out.confidence = 0.35;
      return finish(out, "ambiguous", "同时出现两个互相冲突的控制口令", "同时听到「" + hit.phrase + "」和「" + hit.conflict.phrase + "」，请只说一个。");
    }
    var verb = matchPhrase(PLAY_VERBS, hit.rest);
    var nonVoice = matchPhrase(NON_VOICE_VERBS, hit.rest);
    if (verb || nonVoice) {
      out.matched.control = hit.phrase;
      out.matched.verb = verb;
      out.matched.nonVoice = nonVoice;
      out.candidates.push({ kind: "control", action: hit.action, phrase: hit.phrase });
      out.confidence = 0.35;
      return finish(out, "ambiguous", "控制口令与其他操作混在同一句里", "这句里既有控制口令又有别的操作，请分开说。");
    }

    out.ok = true;
    out.type = "control";
    out.action = hit.action;
    out.matched.control = hit.phrase;
    out.confidence = 0.92;

    if (hit.action === "repeat" || hit.action === "next" || hit.action === "prev") {
      out.id = validId(currentId);
      out.needsLastLine = true;
      if (out.id == null) {
        out.ok = false;
        out.confidence = 0.3;
        return finish(out, "ambiguous", "需要先知道当前角色", "现在还不确定要对谁说，请先选一位角色。");
      }
    }
    if (hit.action === "volume_down") out.delta = -0.1;
    if (hit.action === "volume_up") out.delta = 0.1;
    if (hit.action === "volume_down" || hit.action === "volume_up" || hit.action === "volume_set") {
      var v = parseVolume(folded);
      if (v != null) { out.action = "volume_set"; out.value = v; out.delta = null; }
      else if (hit.action === "volume_set") {
        out.ok = false;
        out.action = "none";
        out.confidence = 0.3;
        out.candidates.push({ kind: "volume", value: 0.5, phrase: "百分之五十" });
        return finish(out, "ambiguous", "没有解析出音量数值", "请说出具体音量，例如「音量调到百分之五十」。");
      }
    }
    out.hint = "";
    return out;
  }

  function resolve(text, currentId, options) {
    var raw = text == null ? "" : String(text);
    var out = blank(raw, options);
    /* 归一化前拦截注入文本；带时间戳的纯口令不含标记，不受影响。 */
    if (looksLikeMarkup(raw)) {
      out.confidence = 0.1;
      return finish(out, "rejected", "含标记 / 脚本 / 网址的文本不执行", "这句话里带有标记、脚本或网址，不会当成语音口令。");
    }
    var norm = normalize(raw);
    out.normalized = norm;

    if (!norm) return finish(out, "none", "空文本", "没有听到内容。");
    if (norm.length > MAX_TEXT_LENGTH) {
      return finish(out, "none", "文本过长，不像口令", "这句太长了，请只说一条口令。");
    }
    var core = stripFillers(norm);
    if (!core) return finish(out, "none", "只有语气词", "没有听到有效内容。");
    var folded = fold(core);
    var earlyKeyHit = matchLineKey(folded);

    /* ---- 6.0 执行前拒绝：否定式播放 / 否定式继续 / 疑问句 / 未识别人名。
           必须早于控制口令，否则「正在静音吗」会先命中「静音」。 */
    var rejection = rejectByShape(folded, norm, earlyKeyHit);
    if (rejection) {
      out.confidence = 0.12;
      return finish(out, "rejected", rejection.reason, rejection.hint);
    }

    /* ---- 6.1 控制口令优先 ---- */
    var control = matchControl(folded);
    if (control) return buildControl(out, control, folded, currentId);

    /* ---- 6.2 非语音操作拦截 ---- */
    var playVerb = matchPhrase(PLAY_VERBS, folded);
    var nonVoice = matchPhrase(NON_VOICE_VERBS, folded);
    var keyHit = earlyKeyHit;
    var duetMarker = matchPhrase(DUET_MARKERS, folded);
    var duet = !!duetMarker || !!(keyHit && keyHit.key === "partner");

    if (!playVerb) {
      if (nonVoice) {
        out.matched.nonVoice = nonVoice;
        out.confidence = 0.2;
        return finish(out, "rejected", "这是非语音操作，语音模块不执行", "「" + nonVoice + "」属于界面操作，语音口令不会触发它。");
      }
      /* 「小鲸鱼，晚安」：句首准确称呼 + 问候语视为点播。
         单独「晚安」（无称呼）、互动类台词仍保持原歧义，不放宽。 */
      var namedHit = matchCharacters(folded), implicitPlay = false, spanIx;
      if (keyHit && !INTERACTION_KEYS[keyHit.key] && namedHit.list.length === 1 && !namedHit.ambiguous.length) {
        for (spanIx = 0; spanIx < namedHit.spans.length; spanIx++) {
          if (namedHit.spans[spanIx].start === 0 || folded.charAt(namedHit.spans[spanIx].start - 1) === " ") {
            implicitPlay = true; break;
          }
        }
      }
      if (implicitPlay) {
        playVerb = "(称呼+问候)";
      } else {
        out.confidence = 0.15;
        return finish(out, "ambiguous", "缺少播放动词", "没听出要「听」还是「说」，请加上「听一下」「说一句」之类的动词。");
      }
    }
    out.matched.verb = playVerb;

    if (nonVoice && !keyHit && !duet) {
      out.matched.nonVoice = nonVoice;
      out.confidence = 0.25;
      return finish(out, "ambiguous", "播放动词与非语音操作混在一起", "这句里混着界面操作，请只说语音口令。");
    }

    /* ---- 6.3 台词键 ---- */
    if (keyHit && keyHit.conflicts.length) {
      out.matched.keyPhrase = keyHit.phrase;
      out.candidates.push({ kind: "key", key: keyHit.key, phrase: keyHit.phrase });
      for (var c = 0; c < keyHit.conflicts.length; c++) {
        out.candidates.push({ kind: "key", key: keyHit.conflicts[c].key, phrase: keyHit.conflicts[c].phrase });
      }
      out.confidence = 0.35;
      return finish(out, "ambiguous", "同一句里出现多个台词主题", "听到了不止一个主题，请只说一个。");
    }
    if (duet && keyHit && keyHit.key !== "partner") {
      out.matched.keyPhrase = keyHit.phrase;
      out.candidates.push({ kind: "duet", key: "partner", phrase: duetMarker || "搭档" });
      out.candidates.push({ kind: "key", key: keyHit.key, phrase: keyHit.phrase });
      out.confidence = 0.35;
      return finish(out, "ambiguous", "搭档对话与单句台词混在一起", "要听双人对白，还是单句台词？请只说一个。");
    }

    var key = duet ? "partner" : (keyHit ? keyHit.key : null);
    if (!key) {
      var amb = matchPhrase(AMBIGUOUS_PHRASES, folded);
      if (amb) {
        out.candidates.push({ kind: "key", key: "quote", phrase: "初次见面" });
        out.candidates.push({ kind: "key", key: "idle", phrase: "闲聊" });
        out.confidence = 0.3;
        return finish(out, "ambiguous", "「" + amb + "」无法确定是哪一句", "请说明要听哪一句，例如「说一句闲聊」。");
      }
      out.candidates.push({ kind: "key", key: "quote", phrase: "初次见面" });
      out.candidates.push({ kind: "key", key: "idle", phrase: "闲聊" });
      out.confidence = 0.3;
      return finish(out, "ambiguous", "没有识别到台词主题", "没听出要听哪一句，请说「晚安」「闲聊」「关于道具」这类主题。");
    }
    if (keyHit) out.matched.keyPhrase = keyHit.phrase;

    /* ---- 6.4 角色 ---- */
    var chars = matchCharacters(folded);
    var picked = null;
    if (chars.ambiguous.length) {
      out.candidates.push({ kind: "alias", alias: chars.ambiguous[0].alias, ids: chars.ambiguous[0].ids });
      out.confidence = 0.3;
      return finish(out, "ambiguous", "这个称呼同时指向多位角色", "「" + chars.ambiguous[0].alias + "」指向不止一位角色，请换一种叫法。");
    }
    if (chars.list.length === 1) {
      picked = chars.list[0];
    } else if (chars.list.length === 2) {
      var a = chars.list[0], b = chars.list[1];
      if (duet && peerOf(a.id) === b.id) {
        picked = a;
      } else {
        out.candidates.push({ kind: "alias", id: a.id, alias: a.alias });
        out.candidates.push({ kind: "alias", id: b.id, alias: b.alias });
        out.confidence = 0.35;
        return finish(out, "ambiguous", "同一句里出现多位角色", "要听「" + nameOf(a.id) + "」还是「" + nameOf(b.id) + "」？请只说一位。");
      }
    } else if (chars.list.length > 2) {
      for (var n = 0; n < chars.list.length; n++) out.candidates.push({ kind: "alias", id: chars.list[n].id, alias: chars.list[n].alias });
      out.confidence = 0.3;
      return finish(out, "ambiguous", "同一句里出现多位角色", "这句里提到了好几位角色，请只说一位。");
    } else {
      var fuzzy = fuzzyCharacters(folded);
      if (fuzzy && fuzzy.ok) {
        picked = fuzzy.list[0];
      } else if (fuzzy && fuzzy.list.length > 1) {
        for (var f = 0; f < fuzzy.list.length; f++) out.candidates.push({ kind: "alias", id: fuzzy.list[f].id, alias: fuzzy.list[f].alias, score: fuzzy.list[f].score });
        out.confidence = 0.3;
        return finish(out, "ambiguous", "称呼接近多位角色", "听起来像好几位角色，请说完整一点的名字。");
      }
    }

    if (!picked) {
      var cur = validId(currentId);
      if (cur != null) {
        picked = { id: cur, alias: "(当前角色)", index: 9999, weight: 0.5, source: "current", count: 1 };
      } else {
        out.confidence = 0.25;
        return finish(out, "ambiguous", "没有识别到角色，也没有当前角色", "请先选一位角色，或者直接说出她的名字。");
      }
    }
    out.matched.aliases.push({ id: picked.id, alias: picked.alias, source: picked.source });

    /* ---- 6.5 组装结果 ---- */
    var info = idx().keyInfo[key] || BASE_KEYS[key];
    out.ok = true;
    out.type = duet ? "duet" : "play";
    out.action = duet ? "duet" : "play";
    out.id = picked.id;
    out.key = key;
    out.title = info.title;
    out.minLevel = info.level;
    out.confidence = Math.min(0.99, 0.55 + (picked.weight || 0.5) * 0.4 + (keyHit ? 0.05 : 0) + (duet ? 0.02 : 0));

    if (duet) {
      var peer = peerOf(picked.id);
      out.peerId = peer;
      if (peer != null) {
        out.parts = [{ id: peer, key: "quote" }, { id: picked.id, key: "partner" }];
      } else {
        out.parts = null;
        out.hint = "缺少搭档数据，请由调用方用 VoiceCatalog.sequence() 生成播放顺序。";
      }
    }
    if (INTERACTION_KEYS[key]) {
      out.hint = "这是互动类台词，调用方需确认是「听台词」而不是「做互动」。";
    }
    return out;
  }

  /* ======================================================================
   * 7. 自检 / 说明 / 诊断
   * ==================================================================== */
  function selfTest() {
    var cases = [
      { text: "让小鲸鱼说晚安", cur: 129, expect: { ok: true, action: "play", id: 135, key: "night" } },
      { text: "听一下 Gemini 和搭档的对话", cur: 135, expect: { ok: true, action: "duet", id: 129, key: "partner" } },
      { text: "再说一次", cur: 135, expect: { ok: true, action: "repeat", id: 135 } },
      { text: "暂停", cur: 135, expect: { ok: true, action: "pause" } },
      { text: "继续", cur: 135, expect: { ok: true, action: "resume" } },
      { text: "停一下", cur: 135, expect: { ok: true, action: "pause" } },
      { text: "声音小一点", cur: 135, expect: { ok: true, action: "volume_down" } },
      { text: "静音", cur: 135, expect: { ok: true, action: "mute" } },
      { text: "取消静音", cur: 135, expect: { ok: true, action: "unmute" } },
      { text: "不要静音", cur: 135, expect: { ok: true, action: "unmute" } },
      { text: "别停", cur: 135, expect: { ok: true, action: "resume" } },
      { text: "不用说了", cur: 135, expect: { ok: true, action: "stop" } },
      { text: "小京鱼说晚安", cur: 129, expect: { ok: true, action: "play", id: 135, key: "night" } },
      { text: "听 Gemini 和 ChatGPT 的对话", cur: 135, expect: { ok: true, action: "duet", id: 129, key: "partner" } },
      { text: "听一下小鲸鱼和搭档的对话", cur: 129, expect: { ok: true, action: "duet", id: 135, key: "partner" } },
      { text: "音量调到百分之五十", cur: 135, expect: { ok: true, action: "volume_set", value: 0.5 } },
      { text: "换一句", cur: 135, expect: { ok: true, action: "next", id: 135 } },
      { text: "听一下摸头那句", cur: 135, expect: { ok: true, action: "play", id: 135, key: "headpat" } },
      { text: "听一下摸头其二", cur: 135, expect: { ok: true, action: "play", id: 135, key: "headpat2" } },
      { text: "摸一下小鲸鱼的头", cur: 135, expect: { ok: false, type: "rejected" } },
      { text: "打开图鉴", cur: 135, expect: { ok: false, type: "rejected" } },
      { text: "切换到樱花场景", cur: 135, expect: { ok: false, type: "rejected" } },
      { text: "小鲸鱼", cur: 135, expect: { ok: false, type: "ambiguous" } },
      { text: "晚安", cur: 135, expect: { ok: false, type: "ambiguous" } },
      { text: "听一下 Gemini 和 Grok 的对话", cur: 135, expect: { ok: false, type: "ambiguous" } },
      { text: "让小鲸鱼说晚安和早安", cur: 135, expect: { ok: false, type: "ambiguous" } },
      { text: "再来一句", cur: 135, expect: { ok: false, type: "ambiguous" } },
      { text: "等一下", cur: 135, expect: { ok: false, type: "ambiguous" } },
      { text: "停", cur: 135, expect: { ok: false, type: "ambiguous" } },
      { text: "听一下", cur: 135, expect: { ok: false, type: "ambiguous" } },
      /* 第二阶段新增断言：完整停止播放、否定 / 疑问 / 未识别人名一律拒绝。 */
      { text: "停止播放", cur: 135, expect: { ok: true, action: "stop", type: "control" } },
      { text: "不要播放早安", cur: 135, expect: { ok: false, type: "rejected" } },
      { text: "不要继续", cur: 135, expect: { ok: false, type: "rejected" } },
      { text: "正在静音吗", cur: 135, expect: { ok: false, type: "rejected" } },
      { text: "让火星人说晚安", cur: 135, expect: { ok: false, type: "rejected" } },
      /* 第三阶段回归：真实转写前两句 + 否定控制不得执行。 */
      { text: "让小鲸鱼说晚安。", cur: 135, expect: { ok: true, action: "play", id: 135, key: "night" } },
      { text: "我想听白龙和搭档的对话。", cur: 135, expect: { ok: true, action: "duet", id: 128, key: "partner" } },
      { text: "不要让白龙说晚安", cur: 135, expect: { ok: false, type: "rejected" } },
      { text: "不要暂停", cur: 135, expect: { ok: false, type: "rejected" } },
      { text: "别静音", cur: 135, expect: { ok: false, type: "rejected" } },
      /* 第四阶段回归：否定控制、未知点名、别名子串、隐含称呼、控制变体。 */
      { text: "听火星人的晚安", cur: 135, expect: { ok: false, type: "rejected" } },
      { text: "不要取消静音", cur: 135, expect: { ok: false, type: "rejected" } },
      { text: "不要调低音量", cur: 135, expect: { ok: false, type: "rejected" } },
      { text: "别调大音量", cur: 135, expect: { ok: false, type: "rejected" } },
      { text: "请别暂停", cur: 135, expect: { ok: false, type: "rejected" } },
      { text: "不要停止播放", cur: 135, expect: { ok: false, type: "rejected" } },
      { text: "先别静音", cur: 135, expect: { ok: false, type: "rejected" } },
      { text: "暂停并静音", cur: 135, expect: { ok: false, type: "ambiguous" } },
      { text: "重播上一句", cur: 135, expect: { ok: true, action: "repeat", id: 135 } },
      { text: "声音调小点", cur: 135, expect: { ok: true, action: "volume_down" } },
      { text: "让双星观测员说晚安", cur: 135, expect: { ok: true, action: "play", id: 129, key: "night" } },
      { text: "小鲸鱼，晚安", cur: 135, expect: { ok: true, action: "play", id: 135, key: "night" } },
      /* 第五阶段回归：标记 / 脚本 / 网址不是口令，归一化前拒绝。 */
      { text: "<img src=x>让白龙说晚安", cur: 135, expect: { ok: false, type: "rejected" } },
      { text: "[0:0.000,0:1.650,0]  让小鲸鱼说晚安。", cur: 135, expect: { ok: true, action: "play", id: 135, key: "night" } }
    ];
    var failures = [], i, k, r, e, got, pass;
    for (i = 0; i < cases.length; i++) {
      r = resolve(cases[i].text, cases[i].cur);
      e = cases[i].expect;
      pass = true;
      for (k in e) {
        got = r[k];
        if (got !== e[k]) { pass = false; break; }
      }
      if (!pass) failures.push({ text: cases[i].text, expect: e, got: { ok: r.ok, type: r.type, action: r.action, id: r.id, key: r.key, value: r.value } });
    }
    return { total: cases.length, pass: cases.length - failures.length, failures: failures };
  }

  /* 36 位角色 × 4 条个性化口令 = 144 例，直接取自 data/voice-personas.js。
     不复制、不改写，只做可执行性自检；调用方也可用它做点播面板的示例来源。 */
  function personaExamples() {
    var personas = global.AI_PERSONAS || {}, out = [], id, list, i;
    for (id in personas) {
      if (!Object.prototype.hasOwnProperty.call(personas, id)) continue;
      list = personas[id].commands || [];
      for (i = 0; i < list.length; i++) {
        out.push({ id: Number(id), product: personas[id].product, text: list[i] });
      }
    }
    return out;
  }

  function selfTestPersonas() {
    var cases = personaExamples(), failures = [], i, r, c;
    for (i = 0; i < cases.length; i++) {
      c = cases[i];
      r = resolve(c.text, null);
      if (!r.ok || r.id !== c.id) {
        failures.push({ text: c.text, expectId: c.id, got: { ok: r.ok, id: r.id, action: r.action, reason: r.reason } });
      }
    }
    return { total: cases.length, pass: cases.length - failures.length, failures: failures };
  }

  function describe() {
    return {
      version: VERSION,
      entry: "window.VoiceIntent.resolve(text, currentId)",
      resultFields: {
        ok: "是否可以直接执行；false 时一律不得触发任何动作",
        type: "play | duet | control | ambiguous | rejected | none",
        action: "play | duet | repeat | pause | resume | stop | volume_down | volume_up | volume_set | mute | unmute | next | prev | none",
        id: "主角色 id（真实角色 id，可直接喂给 VoiceEngine.play）",
        key: "原台词键，取自 voice-catalog.js 的 titles / groups",
        peerId: "duet 时的搭档 id",
        parts: "duet 的播放顺序 [{id,key}, ...]，与 VoiceCatalog.sequence(c,'partner') 一致",
        minLevel: "好感门槛（1 / 4 / 10），调用方仍需 VoiceCatalog.canHear 复核",
        title: "台词中文标题，可直接用于字幕或提示",
        delta: "音量步进，volume_up / volume_down 时为 ±0.1",
        value: "音量绝对值 0..1，volume_set 时有效",
        needsLastLine: "repeat / next / prev 需要调用方提供上一句",
        confidence: "0..1，仅用于界面提示，不参与判定",
        matched: "命中依据：别名、台词短语、动词、控制口令、非语音词",
        candidates: "歧义时的候选，供界面追问",
        reason: "未执行原因（机器可读）",
        hint: "给用户看的中文提示",
        text: "原始输入文本",
        normalized: "归一化后的文本"
      },
      usage: {
        play: "VoiceEngine.play(CHAR_BY_ID.get(r.id), r.key, 'voice', r.title)",
        duet: "按 r.parts 依次播放：先搭档 quote，停顿 VoiceCatalog.pauseMs，再本人 partner",
        control: "repeat→重播上一句；pause/resume→VoiceEngine.toggle()；stop→VoiceEngine.stop()；mute/unmute→setVoice()；volume_*→setVolume()",
        gate: "执行前务必用 VoiceCatalog.canHear(state.affinity[r.id], r.key) 复核好感门槛"
      },
      limits: [
        "只解析已转写好的文本，不识别语音、不调用麦克风",
        "不发起网络请求，file:// 可直接运行",
        "不读写 DOM，不改变任何非语音功能",
        "含否定、疑问句、未命中、歧义、非语音操作一律返回 ok:false"
      ]
    };
  }

  function diagnostics() {
    var i = idx();
    return {
      version: VERSION,
      sources: i.sources,
      aliasCount: Object.keys(i.map).length,
      ambiguousAliases: i.ambiguousAliases,
      keyCount: KEY_ORDER.length,
      keys: KEY_ORDER.slice(),
      keyInfo: i.keyInfo,
      knownIds: Object.keys(i.ids).map(Number).sort(function (a, b) { return a - b; }),
      homophoneRules: Object.keys(HOMOPHONES).length
    };
  }

  /* ======================================================================
   * 9. 导出
   * ==================================================================== */
  global.VoiceIntent = {
    version: VERSION,
    resolve: resolve,
    normalize: normalize,
    selfTest: selfTest,
    personaExamples: personaExamples,
    selfTestPersonas: selfTestPersonas,
    describe: describe,
    diagnostics: diagnostics,
    refresh: refresh,
    KEYS: KEY_ORDER.slice(),
    get KEY_INFO() { return catalogInfo(); },
    INTERACTION_KEYS: INTERACTION_KEYS
  };
})(typeof window !== "undefined" ? window : this);
