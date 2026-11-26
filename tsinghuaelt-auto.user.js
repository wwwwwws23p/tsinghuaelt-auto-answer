// ==UserScript==
// @name         清华社英语在线（智慧版）自动答题助手
// @namespace    https://www.tsinghuaelt.com/
// @version      1.4.1
// @description  自动完成清华社英语在线（智慧版）课程练习：读出标准答案直接提交；可自定正确率与做题速度；口语录音题可直接补一份满分评分单，不用真的录音。
// @author       you
// @match        https://www.tsinghuaelt.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  "use strict";

  /* ============================ 配置 ============================ */
  const API = "https://zhjyapi.tsinghuaelt.com/elt-user";
  const VERSION = "1.4.1";

  // 口语类（要录音、会判分）
  // 平台的口语分是前端播完录音后由驰声云算出，再和答案一起提交的；
  // 所以这里可以"补一份评分单"，不用真的对着麦克风念。
  const ORAL_TYPES = new Set([
    "oral_simple_speak",
    "oral_follow_along",
    "oral_roleplay",
    "oral_vocabulary_learning",
  ]);

  const FILLS = new Set(["fill_base", "fill_dialog", "fill_image", "fill_word_selection", "fill_mchoosen"]);

  // 速度：以「每页基准秒数」为中心，页间隔 0.8–1.4 倍随机
  const SPEED_PRESETS = { slow: 15, normal: 6, fast: 2 };
  function gapOf() {
    const sec = Math.max(0.5, Number(S.pageSec) || 6);
    return {
      pageGap: [Math.round(sec * 800), Math.round(sec * 1400)],
      stepGap: [300, 900],
      burst: 20,
      burstPause: [15000, 32000],
    };
  }

  /* ============================ 工具 ============================ */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rnd = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
  const waitGap = (arr) => sleep(rnd(arr[0], arr[1]));

  function token() {
    return localStorage.getItem("eltUserToken") || "";
  }

  function guessCourseId() {
    const m = location.href.match(/(?:student_course|my_course|courses?)\/(\d{10,})/);
    if (m) return m[1];
    const saved = localStorage.getItem("eltAutoCourseId");
    return saved || "";
  }

  async function api(path, opt = {}, retry = 3) {
    const url = path.startsWith("http") ? path : API + path;
    for (let i = 0; i < retry; i++) {
      try {
        const r = await fetch(url, {
          ...opt,
          headers: {
            accept: "application/json, text/plain, */*",
            "accept-language": "zh-CN",
            "content-type": "application/json",
            "elt-user-token": token(),
            ...(opt.headers || {}),
          },
        });
        const text = await r.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = { _raw: text.slice(0, 300), _status: r.status };
        }
        if (r.status === 401 || json.code === 401) throw new Error("登录已失效，请重新登录后再运行");
        if (r.status >= 500) {
          await sleep(1500 * (i + 1));
          continue;
        }
        return json;
      } catch (e) {
        if (i === retry - 1) throw e;
        await sleep(1200 * (i + 1));
      }
    }
  }
  const GET = (p) => api(p);
  const POST = (p, body) => api(p, { method: "POST", body: JSON.stringify(body) });

  /* ====================== 答案构造（核心） ====================== */
  const NAMED_ENT = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
    mdash: "—", ndash: "–", hellip: "…", middot: "·", bull: "•",
    rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", deg: "°", times: "×",
  };

  function decodeEntities(s) {
    return String(s)
      .replace(/&#x([0-9a-fA-F]+);/g, (m, h) => {
        try { return String.fromCodePoint(parseInt(h, 16)); } catch { return m; }
      })
      .replace(/&#(\d+);/g, (m, d) => {
        try { return String.fromCodePoint(parseInt(d, 10)); } catch { return m; }
      })
      .replace(/&([a-zA-Z]+);/g, (m, k) => (NAMED_ENT[k.toLowerCase()] !== undefined ? NAMED_ENT[k.toLowerCase()] : m));
  }

  /**
   * 把平台塞在答案里的富文本弄成纯文本：
   * 去掉 <ul>/<li>/<p>/<span> 这类标签、解码 &amp; 这类实体、
   * 去掉行首的圆点/短横/星号，多行用 "; " 连成一行。
   * 例：`<ul><li>Boosted local economy</li><li>Biodiversity conservation</li></ul>`
   *   → `Boosted local economy; Biodiversity conservation`
   */
  function plain(s) {
    if (s == null) return "";
    if (typeof s !== "string") return s;
    let t = s.replace(/<\s*br\s*\/?\s*>/gi, "\n");
    t = t.replace(/<\s*\/\s*(p|div|li|tr|h[1-6])\s*>/gi, "\n");
    t = t.replace(/<[^>]*>/g, " ");
    t = decodeEntities(t);
    const lines = t
      .split("\n")
      .map((line) => line.replace(/^[\s\u2022\u00b7\u25cf\u25aa\u2023\u2043*\-–—]+/, "").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    // 整句（以 . ! ? 结尾）用空格接，短语/清单用 "; " 接
    const sep = lines.length && lines.every((l) => /[.!?]$/.test(l)) ? " " : "; ";
    return lines
      .join(sep)
      .replace(/\s+/g, " ")
      .replace(/\s+([,.;:!?])/g, "$1")
      .trim();
  }

  function parseMaybeJson(s) {
    if (typeof s !== "string") return s;
    const t = s.trim();
    if (!t) return null;
    if (t[0] === "[" || t[0] === "{") {
      try {
        return JSON.parse(t);
      } catch {
        return null;
      }
    }
    return null;
  }

  /**
   * 平台"教师版"接口 /question/content/{contentId} 直接带标准答案：
   *  choice_single      answer = 选项 idx 字符串
   *  choice_multiple    answer = ["idx1","idx2"]
   *  judge_advanced     answer = [{idx:题,answer:选项idx}]
   *  fill_base/fill_dialog/fill_image  answer = [{idx:空位id, standardAnswer, val}]
   *  matching_*         answer = [{idx:目标, answer:[拖入项]}] 或 [{idx,answer}]
   *  essay_*            answer = {annex:[], answer:"<p>…</p>"}
   */
  function buildUserAnswer(v) {
    const t = v.type || "";
    const raw = typeof v.answer === "string" ? v.answer.trim() : v.answer;
    const ext = parseMaybeJson(v.extension) || v.extension;

    if (t === "choice_single") {
      if (raw) return String(raw);
      const first = Array.isArray(ext) ? ext[0] : null;
      return first ? String(first.idx) : "";
    }
    if (t === "choice_multiple") {
      const arr = parseMaybeJson(raw) || (Array.isArray(raw) ? raw : null);
      if (arr) return JSON.stringify(arr.map(String));
      const opts = (Array.isArray(ext) ? ext : []).map((o) => o.idx);
      return JSON.stringify(opts.slice(0, 1));
    }
    if (t === "judge_advanced" || t === "judge_basic") {
      const arr = parseMaybeJson(raw);
      return arr ? JSON.stringify(arr) : "";
    }
    if (
      t === "fill_base" ||
      t === "fill_dialog" ||
      t === "fill_image" ||
      t === "fill_word_selection" ||
      t === "fill_mchoosen"
    ) {
      const arr = parseMaybeJson(raw);
      if (Array.isArray(arr)) {
        return JSON.stringify(arr.map((x) => ({ idx: x.idx, answer: plain(x.standardAnswer ?? x.val ?? "") })));
      }
      return "";
    }
    if (t.indexOf("matching_") === 0) {
      const arr = parseMaybeJson(raw);
      return arr ? JSON.stringify(arr) : "";
    }
    if (
      t === "essay_questions_answers" ||
      t === "essay_writing" ||
      t === "essay_translate" ||
      t === "correction_error"
    ) {
      const o = parseMaybeJson(raw);
      if (o && typeof o === "object" && !Array.isArray(o)) {
        return JSON.stringify({ annex: o.annex || [], answer: plain(o.answer || "") });
      }
      return JSON.stringify({ annex: [], answer: plain(String(v.answer || "")) });
    }
    return raw ? String(raw) : "";
  }

  /* ================= 口语题：直接补一份「满分评分单」，不用真录音 =================
   * 原理（从平台前端包里读出来的）：
   *   点录音 → 前端把音频流给驰声云（wss://cloud.chivox.com）→ 云端回一份评分单
   *   → 前端把评分单塞进 answer，随 userAnswer 一起 POST /question/submit/answer。
   *   服务端只落库、不重算，所以评分单可以自己拼。
   * 评分单字段（与平台内部一致）：
   *   逐句 ENG.EXAM  { score, pron, wavetime, fluency, pause, speed, words[], audio, ccode, result }
   *   单词 eng.wrd    { score, accuracy, fluency, pron, integrity, audio, ccode, result }
   *   自由说 en.asr   { score, pron, wavetime, fluency, pause, speed, rec, align[], audio, ccode, result }
   *   doRecord 形状：口头作文=对象、跟读/单词=数组、角色扮演={roleId, answer[]}
   * ========================================================================= */

  function oralScoreOf() {
    const m = String(S.oralMode || "full");
    if (m === "pass") {
      const v = Number(S.oralPassScore) || 82;
      return Math.max(60, Math.min(100, Math.round(v)));
    }
    return 100;
  }

  function stripTags(s) {
    return String(s == null ? "" : s)
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  // 切成 [单词(type 1), 标点(type 2)]，与平台 review 里给单词上色用的结构一致
  function splitWords(text) {
    const out = [];
    stripTags(text)
      .split(/\s+/)
      .filter(Boolean)
      .forEach((tk) => {
        const m = tk.match(/^([^A-Za-z0-9']*)([A-Za-z0-9'\-]*)([^A-Za-z0-9']*)$/);
        if (!m) {
          out.push({ word: tk, type: 2 });
          return;
        }
        if (m[1]) out.push({ word: m[1], type: 2 });
        if (m[2]) out.push({ word: m[2], type: 1 });
        if (m[3]) out.push({ word: m[3], type: 2 });
      });
    return out;
  }

  function oralWords(text, score) {
    return splitWords(text).map((w) => (w.type === 1 ? { word: w.word, score, type: 1 } : w));
  }

  // 逐句题（跟读 / 角色扮演）：ENG.EXAM 结构
  function oralExamAnswer(text, score, ms) {
    const t = stripTags(text);
    const n = Math.max(1, t.split(/\s+/).filter(Boolean).length);
    const wavetime = Number(ms) > 0 ? Number(ms) : Math.max(1200, Math.round(n * 380));
    const words = oralWords(t, score);
    return {
      score,
      pron: score,
      wavetime,
      fluency: score,
      pause: 0,
      speed: Math.round((wavetime / 1000) * 10) / 10,
      words,
      audio: "",
      ccode: {},
      result: JSON.stringify({
        overall: score,
        pron: score,
        accuracy: score,
        integrity: score,
        wavetime,
        fluency: { overall: score, pause: 0, speed: 5 },
        rhythm: { overall: score, sense: score, stress: score },
        details: [{ words: words.filter((w) => w.type === 1).map((w) => ({ score: w.score })) }],
        info: { tipId: 0 },
      }),
    };
  }

  // 单词题：eng.wrd 结构
  function oralWordAnswer(word, score) {
    return {
      score,
      accuracy: score,
      fluency: score,
      pron: score,
      integrity: score,
      audio: "",
      ccode: {},
      result: JSON.stringify({
        overall: score,
        accuracy: score,
        pron: score,
        integrity: score,
        fluency: { overall: score, pause: 0, speed: 5 },
        info: { tipId: 0 },
      }),
    };
  }

  // 口头作文（自由说）：en.asr 结构，doRecord 本身是对象、不是数组
  function oralFreeAnswer(score, ms) {
    const wavetime = Number(ms) > 0 ? Number(ms) : 8000;
    return {
      score,
      pron: score,
      wavetime,
      fluency: score,
      pause: 0,
      speed: Math.round((wavetime / 1000) * 10) / 10,
      rec: "",
      align: [],
      audio: "",
      ccode: {},
      result: JSON.stringify({
        overall: score,
        pron: score,
        wavetime,
        fluency: { overall: score, pause: 0, speed: 5 },
        rec: "",
        align: [],
        info: { tipId: 0 },
      }),
    };
  }

  function buildOralAnswer(v, score) {
    const t = v.type || "";
    const ext = parseMaybeJson(v.extension) || v.extension || {};
    const sc = typeof score === "number" ? score : oralScoreOf();
    try {
      if (t === "oral_simple_speak") return JSON.stringify(oralFreeAnswer(sc));

      if (t === "oral_vocabulary_learning") {
        const arr = Array.isArray(ext) ? ext : ext.items || ext.words || ext.sentItems || [];
        return JSON.stringify(
          arr.map((it) => ({ idx: it.idx, answer: oralWordAnswer(it.word || it.text || "", sc) }))
        );
      }

      if (t === "oral_follow_along") {
        const items = (ext && ext.sentItems) || (Array.isArray(ext) ? ext : []);
        return JSON.stringify(
          items.map((it) => ({
            idx: it.idx,
            answer: oralExamAnswer(it.text, sc, it.audioTime ? Math.round(Number(it.audioTime) * 1000) : 0),
          }))
        );
      }

      if (t === "oral_roleplay") {
        const roles = (ext && ext.roles) || [];
        const items = (ext && ext.sentItems) || [];
        // 挑台词最多的那个角色，覆盖最全
        let best = roles[0] ? roles[0].idx : "";
        let bestN = -1;
        roles.forEach((r) => {
          const n = items.filter((s) => String(s.roleIdx) === String(r.idx)).length;
          if (n > bestN) {
            bestN = n;
            best = r.idx;
          }
        });
        const mine = items.filter((s) => String(s.roleIdx) === String(best));
        return JSON.stringify({
          roleId: best,
          answer: mine.map((it) => ({
            idx: it.idx,
            answer: oralExamAnswer(it.text, sc, it.audioTime ? Math.round(Number(it.audioTime) * 1000) : 0),
          })),
        });
      }
    } catch (_) {}
    return "";
  }

  /**
   * 把「正确答案」改成「看起来很自然但确实错的答案」。
   * 只处理客观题；主观题（obSub=sub）本来就不判分，不改。
   */
  function makeWrongAnswer(v, correct) {
    const t = v.type || "";
    const ext = parseMaybeJson(v.extension) || v.extension;
    const optIds = () => {
      if (Array.isArray(ext)) return ext.map((o) => String(o.idx));
      if (ext && Array.isArray(ext.option)) return ext.option.map((o) => String(o.idx));
      return [];
    };
    try {
      if (t === "choice_single") {
        const cands = optIds().filter((x) => x !== String(correct));
        return cands.length ? cands[rnd(0, cands.length - 1)] : correct;
      }
      if (t === "choice_multiple") {
        const arr = (parseMaybeJson(correct) || []).map(String);
        if (!arr.length) return correct;
        if (arr.length > 1) {
          arr.splice(rnd(0, arr.length - 1), 1);
        } else {
          const extra = optIds().filter((x) => !arr.includes(x));
          if (extra.length) arr.push(extra[rnd(0, extra.length - 1)]);
        }
        return JSON.stringify(arr);
      }
      if (t === "judge_advanced" || t === "judge_basic") {
        const arr = parseMaybeJson(correct) || [];
        const opts = optIds();
        if (Array.isArray(arr) && arr.length && opts.length) {
          const i = rnd(0, arr.length - 1);
          const others = opts.filter((x) => x !== String(arr[i].answer));
          if (others.length) {
            const copy = arr.map((x) => ({ ...x }));
            copy[i].answer = others[rnd(0, others.length - 1)];
            return JSON.stringify(copy);
          }
        }
        return correct;
      }
      if (t === "matching_imagedropdown" || t === "matching_dragfillblank") {
        const arr = parseMaybeJson(correct) || [];
        const opts = optIds();
        if (Array.isArray(arr) && arr.length && opts.length) {
          const i = rnd(0, arr.length - 1);
          const others = opts.filter((x) => x !== String(arr[i].answer));
          if (others.length) {
            const copy = arr.map((x) => ({ ...x }));
            copy[i].answer = others[rnd(0, others.length - 1)];
            return JSON.stringify(copy);
          }
        }
        return correct;
      }
      if (t.indexOf("matching_") === 0) {
        // 拖拽类：交换两行的答案，整体错得自然
        const arr = parseMaybeJson(correct) || [];
        if (Array.isArray(arr) && arr.length >= 2) {
          const copy = arr.map((x) => ({ ...x }));
          const i = rnd(0, copy.length - 2);
          const tmp = copy[i].answer;
          copy[i].answer = copy[i + 1].answer;
          copy[i + 1].answer = tmp;
          return JSON.stringify(copy);
        }
        return correct;
      }
      if (FILLS.has(t)) {
        // 填空类：让其中一个空少一个字母 / 变成近似形，像手误
        const arr = parseMaybeJson(correct) || [];
        if (Array.isArray(arr) && arr.length) {
          const i = rnd(0, arr.length - 1);
          const copy = arr.map((x) => ({ ...x }));
          const a = String(copy[i].answer || "");
          copy[i].answer = a.length > 2 ? a.slice(0, -1) : a.length ? a + "s" : "x";
          return JSON.stringify(copy);
        }
        return correct;
      }
    } catch (_) {}
    return correct;
  }

  function leavesOf(vos) {
    const out = [];
    const walk = (v) => {
      if (v.children && v.children.length) {
        v.children.forEach(walk);
        return;
      }
      out.push(v);
    };
    (vos || []).forEach(walk);
    return out;
  }

  /* ============================ 引擎 ============================ */
  const S = {
    running: false,
    stop: false,
    courseId: "",
    pageSec: 6,        // 每页基准间隔（秒）
    accuracy: 100,     // 目标正确率 %
    maxWrongPerPage: 1,// 每页最多故意错几题
    oralMode: "full",  // 口语题：full=补满分评分单 / pass=只补到及格分 / skip=跳过
    oralPassScore: 82, // pass 模式下的目标分
    fromIndex: 1,      // 从第几个「未完成小节」开始（1 = 从头）
    fromId: "",        // 选定小节的 catalogId（比序号可靠，目录变了也不错位）
    follow: true,      // 跟随滚动：页面自动滚到正在做的那一页/那道题
    followNav: true,   // 跟着切换：必要时点左侧目录树切到该小节
    stats: { pages: 0, questions: 0, wrong: 0, skipped: 0, failed: 0, missed: 0 },
    logLines: [],
  };

  function log(msg, cls) {
    const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
    S.logLines.push({ line, cls });
    if (S.logLines.length > 300) S.logLines.shift();
    renderLog();
  }

  async function getCatalog(courseId) {
    const j = await GET(`/course/${courseId}/catalog/list/with/progress?user_id=0&type=1`);
    return j.data || [];
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }

  async function undoneLeaves(courseId) {
    const cat = await getCatalog(courseId);
    return flattenLeaves(cat).filter((n) => (n.progress ?? 0) < 100);
  }

  function flattenLeaves(nodes) {
    const out = [];
    const walk = (n, trail) => {
      const t = trail.concat(String(n.title || "").trim()).filter(Boolean);
      if (n.children && n.children.length) n.children.forEach((c) => walk(c, t));
      else out.push(Object.assign(n, { path: t.join(" / "), trail: t }));
    };
    (nodes || []).forEach((n) => walk(n, []));
    return out;
  }

  /* ================= 跟随滚动：让页面自己滚到正在做的那一页/那道题 ================= */
  let pillEl = null;
  let pillTimer = null;

  function pillBox() {
    if (pillEl && pillEl.isConnected) return pillEl;
    pillEl = document.createElement("div");
    pillEl.id = "elt-follow-pill";
    pillEl.style.cssText = [
      "position:fixed",
      "left:16px",
      "bottom:18px",
      "z-index:2147483646",
      "max-width:44vw",
      "padding:7px 12px",
      "border-radius:999px",
      "background:linear-gradient(135deg,#5b6cff,#8b5cf6)",
      "color:#fff",
      "font:12px/1.35 -apple-system,'Segoe UI','Microsoft YaHei',sans-serif",
      "box-shadow:0 8px 22px rgba(50,60,120,.28)",
      "pointer-events:none",
      "transition:opacity .25s",
      "opacity:0",
      "white-space:nowrap",
      "overflow:hidden",
      "text-overflow:ellipsis",
    ].join(";");
    document.body.appendChild(pillEl);
    return pillEl;
  }

  function setPill(text, sticky) {
    const p = pillBox();
    p.textContent = text;
    p.style.opacity = "1";
    if (pillTimer) clearTimeout(pillTimer);
    if (!sticky) pillTimer = setTimeout(() => (p.style.opacity = "0"), 6000);
  }

  function hidePill() {
    if (pillEl) pillEl.style.opacity = "0";
    if (pillTimer) clearTimeout(pillTimer);
  }

  // 滚动到某个元素并短暂描边，让人一眼看到「正在这里」
  function ringScroll(node, color) {
    if (!node || !node.scrollIntoView) return false;
    try {
      node.scrollIntoView({ block: "center", behavior: "smooth" });
    } catch (_) {
      try { node.scrollIntoView(); } catch (_) {}
    }
    const prev = node.style.outline;
    const prevOff = node.style.outlineOffset;
    node.style.outline = `3px solid ${color || "#5b6cff"}`;
    node.style.outlineOffset = "3px";
    node.style.borderRadius = node.style.borderRadius || "8px";
    setTimeout(() => {
      node.style.outline = prev || "";
      node.style.outlineOffset = prevOff || "";
    }, 1400);
    return true;
  }

  function findByCatalogId(cid) {
    const sels = [
      `[data-catalog-id="${cid}"]`,
      `[data-catalogid="${cid}"]`,
      `[data-id="${cid}"]`,
      `[data-key="${cid}"]`,
      `[id="${cid}"]`,
      `[id$="-${cid}"]`,
      `[href*="${cid}"]`,
    ];
    for (const s of sels) {
      try {
        const n = document.querySelector(s);
        if (n) return n;
      } catch (_) {}
    }
    return null;
  }

  function findByTitle(title) {
    const t = String(title || "").trim().replace(/\s+/g, " ");
    if (t.length < 2) return null;
    const scope = document.querySelectorAll("aside a, aside li, aside div, nav a, nav li, [class*='catalog'] a, [class*='catalog'] li, [class*='tree'] a, [class*='tree'] li, [class*='menu'] a");
    let hit = null;
    for (const n of scope) {
      if (n.children.length > 4) continue;
      const s = (n.textContent || "").trim().replace(/\s+/g, " ");
      if (s === t) hit = n; // 取最后一个（通常是更深、更精确的节点）
    }
    return hit;
  }

  function questionBlocks() {
    const sels = [
      "[class*='zty-exercise-item']",
      "[class*='zty-exercise']",
      "[class*='exercise-item']",
      "[class*='question-item']",
    ];
    for (const s of sels) {
      let arr = [];
      try {
        arr = Array.from(document.querySelectorAll(s));
      } catch (_) {
        continue;
      }
      arr = arr.filter((n) => {
        const r = n.getBoundingClientRect();
        return r.height > 40 && n.children.length > 0;
      });
      if (arr.length >= 2) return arr;
    }
    return [];
  }

  async function followCatalog(leaf, pageIdx, pageTotal) {
    if (!S.follow) return;
    const label = leaf.path || leaf.title || "";
    let node = findByCatalogId(leaf.id);
    if (!node && S.followNav) {
      const t = findByTitle(leaf.title);
      if (t) {
        node = t;
        try { t.click(); } catch (_) {}
        await sleep(700);
      }
    }
    if (node) {
      ringScroll(node, "#5b6cff");
      setPill(`第 ${pageIdx}/${pageTotal} 页 · ${label}`, true);
    } else {
      setPill(`第 ${pageIdx}/${pageTotal} 页 · ${label}`, true);
    }
  }

  function followQuestion(i, total, ok) {
    if (!S.follow) return;
    const blocks = questionBlocks();
    if (!blocks.length) return;
    const idx = Math.min(Math.max(0, i), blocks.length - 1);
    ringScroll(blocks[idx], ok === false ? "#ff6b6b" : "#22c55e");
  }

  async function doOnePage(courseId, leaf) {
    const gap = gapOf();
    await followCatalog(leaf, S.pageIdx || 1, S.pageTotal || 1);
    const list = await GET(`/textbook/course/${courseId}/content/${leaf.id}/list?content_type=2`);
    const qItems = (list.data || []).filter((i) => i.type === 14);
    let submitted = 0;

    if (!qItems.length) {
      await POST("/user/study/read/record", { bizId: courseId, contentType: 2, catalogId: leaf.id, contentId: 0 });
      log(`· ${leaf.title} 无题目，已打卡`);
      return { submitted: 0, empty: true };
    }

    let pageMissed = 0;
    const missRate = Math.max(0, Math.min(1, (100 - Number(S.accuracy)) / 100));

    for (const it of qItems) {
      const tc = await GET(`/question/content/${it.id}`);
      const leaves = leavesOf(tc.data || []);
      const known = leaves.filter((v) => !(S.oralMode === "skip" && ORAL_TYPES.has(v.type)));
      const oralN = known.filter((v) => ORAL_TYPES.has(v.type)).length;
      S.stats.skipped += leaves.length - known.length;
      if (!known.length) {
        log(`· ${leaf.title} 只有口语题，跳过`);
        continue;
      }

      // 跟随滚动：滚到这一组题的第一个题块
      followQuestion(submitted, qItems.length, true);

      let missedHere = 0;
      const items = known.map((v) => {
        const oral = ORAL_TYPES.has(v.type);
        let ua = oral ? buildOralAnswer(v) : buildUserAnswer(v);
        const sub = v.obSub === "sub";
        // 按目标正确率决定是否故意答错；每页最多错 maxWrongPerPage 题
        if (
          !sub &&
          missRate > 0 &&
          pageMissed + missedHere < S.maxWrongPerPage &&
          Math.random() < missRate
        ) {
          // 口语题没法"改答案"，就把分数压到不及格
          const w = oral ? buildOralAnswer(v, Math.max(30, Math.round(oralScoreOf() * 0.45))) : makeWrongAnswer(v, ua);
          if (w && w !== ua) {
            ua = w;
            missedHere++;
          }
        }
        return { questionId: Number(v.id), userAnswer: ua, _sub: sub, _type: v.type, _oral: oral };
      });
      pageMissed += missedHere;
      S.stats.missed += missedHere;
      S.stats.oral = (S.stats.oral || 0) + oralN;

      const res = await POST("/question/submit/answer", {
        bizId: courseId,
        contentType: 2,
        catalogId: leaf.id,
        contentId: it.id,
        questionItemList: items.map(({ questionId, userAnswer }) => ({ questionId, userAnswer })),
      });

      const ret = res && res.data ? res.data : [];
      const subIds = new Set(items.filter((i) => i._sub).map((i) => i.questionId));
      const wrong = ret.filter((x) => x.answerStatus !== 1 && !subIds.has(x.questionId));
      S.stats.questions += ret.length;
      S.stats.wrong += wrong.length;

      const tag = missedHere ? `（按设定故意错 ${missedHere} 题）` : "";
      const oralTag = oralN ? `（含 ${oralN} 道口语）` : "";
      if (wrong.length) {
        log(`! ${leaf.title} 有 ${wrong.length} 题未判对${tag}${oralTag}（${wrong.map((w) => w.questionId).join(",")}）`, "warn");
        S.stats.failed++;
        followQuestion(submitted, qItems.length, false);
      } else {
        log(`✓ ${leaf.title} ${ret.length} 题全部正确${oralTag}`);
        followQuestion(submitted, qItems.length, true);
      }
      submitted++;
      await waitGap(gap.stepGap);
    }

    await POST("/user/study/course/content/record", { catalogId: leaf.id, contentId: qItems[0].id });
    await sleep(rnd(150, 400));
    await POST("/user/study/read/record", { bizId: courseId, contentType: 2, catalogId: leaf.id, contentId: 0 });
    return { submitted };
  }

  /**
   * 自检：找一页还没做过的口语题，只提交这一页，把服务器返回的判分结果打到日志里。
   * 用来确认「补评分单」这条路平台认不认 —— 只动一页，出问题也不影响别的。
   */
  async function probeOral() {
    if (S.running) return;
    const courseId = (S.courseId || guessCourseId()).trim();
    if (!/^\d{10,}$/.test(courseId)) {
      log("× 先填课程 ID", "err");
      return;
    }
    if (!token()) {
      log("× 没登录（找不到 eltUserToken）", "err");
      return;
    }
    log("… 自检开始：找一页含口语题的未完成小节", "warn");
    try {
      const cat = await getCatalog(courseId);
      const undone = flattenLeaves(cat).filter((n) => (n.progress ?? 0) < 100);
      let tried = 0;
      for (const leaf of undone) {
        if (tried >= 30) break;
        const list = await GET(`/textbook/course/${courseId}/content/${leaf.id}/list?content_type=2`);
        const qItems = (list.data || []).filter((i) => i.type === 14);
        if (!qItems.length) continue;
        tried++;
        for (const it of qItems) {
          const tc = await GET(`/question/content/${it.id}`);
          const leaves = leavesOf(tc.data || []);
          const oral = leaves.filter((v) => ORAL_TYPES.has(v.type));
          if (!oral.length) continue;

          const items = oral.map((v) => ({ questionId: Number(v.id), userAnswer: buildOralAnswer(v) }));
          log(`… 提交自检：${leaf.path || leaf.title} · ${oral.map((v) => v.type).join(",")}`, "warn");
          const res = await POST("/question/submit/answer", {
            bizId: courseId,
            contentType: 2,
            catalogId: leaf.id,
            contentId: it.id,
            questionItemList: items,
          });
          const ret = (res && res.data) || [];
          const line = ret
            .map((x) => `${x.questionId}:status=${x.answerStatus},right=${x.rightRate ?? "-"}`)
            .join("  ");
          log(`自检结果 → ${line || "(空)"}`, ret.length && ret.every((x) => x.answerStatus === 1) ? "ok" : "warn");
          if (ret.length && ret.every((x) => x.answerStatus === 1)) {
            log("✓ 平台认这份评分单，口语题可以拿分");
          } else {
            log("× 平台没判对：可能要多带字段，或服务端会重算", "err");
          }
          return;
        }
      }
      log("没找到含口语题的未完成小节（都做完了？）", "warn");
    } catch (e) {
      log("× 自检出错：" + (e && e.message ? e.message : e), "err");
    }
  }

  async function run() {
    if (S.running) return;
    if (!token()) {
      log("× 没有找到登录凭证 eltUserToken，请先在网站登录", "err");
      return;
    }
    const courseId = (S.courseId || guessCourseId()).trim();
    if (!/^\d{10,}$/.test(courseId)) {
      log("× 课程 ID 不对，请填写（网址里 /student_course/ 后面那串数字）", "err");
      return;
    }
    S.courseId = courseId;
    localStorage.setItem("eltAutoCourseId", courseId);

    S.running = true;
    S.stop = false;
    S.stats = { pages: 0, questions: 0, wrong: 0, skipped: 0, failed: 0, missed: 0, oral: 0 };
    setButtons();
    log(
      `开始：课程 ${courseId}，每页约 ${S.pageSec} 秒，目标正确率 ${S.accuracy}%，口语题${
        S.oralMode === "skip" ? "跳过" : S.oralMode === "pass" ? `补到 ${S.oralPassScore} 分` : "补满分"
      }`
    );

    try {
      const cat = await getCatalog(courseId);
      const allLeaves = flattenLeaves(cat).filter((n) => (n.progress ?? 0) < 100);
      log(`目录共 ${flattenLeaves(cat).length} 个小节，未完成 ${allLeaves.length} 个`);
      const totalPages = allLeaves.length;
      if (!totalPages) {
        log("没有未完成的小节，收工。", "ok");
        return;
      }
      // 优先按选定的 catalogId 定位（最稳），否则按序号
      let from = -1;
      if (S.fromId) {
        const k = allLeaves.findIndex((l) => String(l.id) === String(S.fromId));
        if (k >= 0) from = k;
      }
      if (from < 0) from = Math.max(0, Math.min(Math.floor(Number(S.fromIndex) || 1) - 1, totalPages - 1));
      let leaves = allLeaves;
      if (from > 0) {
        log(`从第 ${from + 1} 节开始：${allLeaves[from].path || allLeaves[from].title}（跳过前 ${from} 节）`, "warn");
        leaves = allLeaves.slice(from);
      }

      const gap = gapOf();
      let n = from;
      for (const leaf of leaves) {
        if (S.stop) break;
        n++;
        S.pageIdx = n;
        S.pageTotal = totalPages;
        if (n > 1 && n % gap.burst === 0) {
          const p = rnd(gap.burstPause[0], gap.burstPause[1]);
          log(`… 休息 ${Math.round(p / 1000)} 秒`);
          await sleep(p);
        }
        try {
          const r = await doOnePage(courseId, leaf);
          S.stats.pages++;
          // 整页只有口语题 / 无题：没必要按正常节奏等，快速滑过
          if (!r || !r.submitted) {
            updateStats();
            await sleep(rnd(200, 600));
            continue;
          }
        } catch (e) {
          S.stats.failed++;
          log(`× ${leaf.title} 出错：${String(e.message || e).slice(0, 120)}`, "err");
          await sleep(2000);
        }
        updateStats();
        await waitGap(gap.pageGap);
      }
      log(S.stop ? "已停止。" : "全部完成 ✅", S.stop ? "warn" : "ok");
    } catch (e) {
      log(`× 运行失败：${String(e.message || e).slice(0, 200)}`, "err");
    } finally {
      S.running = false;
      setButtons();
      updateStats();
      hidePill();
    }
  }

  /* ============================ UI ============================ */
  let el = {};

  async function loadFromList() {
    const courseId = (S.courseId || guessCourseId()).trim();
    if (!/^\d{10,}$/.test(courseId)) {
      log("× 先填课程 ID（网址里 /student_course/ 后面那串数字）", "err");
      return;
    }
    if (!token()) {
      log("× 请先登录网站", "err");
      return;
    }
    el.fromload.disabled = true;
    log("正在读取目录…");
    try {
      const leaves = await undoneLeaves(courseId);
      if (!leaves.length) {
        log("目录里没有未完成的小节", "warn");
        return;
      }
      el.fromsel.innerHTML = leaves
        .map((l, i) => `<option value="${esc(l.id)}">${i + 1}. ${esc(l.path || l.title || "未命名")}</option>`)
        .join("");
      el.fromrow.style.display = "flex";
      el.jumprow.style.display = "flex";
      el.from.max = String(leaves.length);
      // 记住上次选的是哪一节（按 catalogId 记，目录变了也不会错位）
      let cur = 1;
      if (S.fromId) {
        const k = leaves.findIndex((l) => String(l.id) === String(S.fromId));
        if (k >= 0) cur = k + 1;
      } else {
        cur = Math.max(1, Math.min(S.fromIndex, leaves.length));
      }
      S.fromIndex = cur;
      S.fromId = String(leaves[cur - 1].id);
      el.fromsel.value = String(S.fromId);
      el.from.value = String(cur);
      // 让新出现的那一行滚动到可见处，别藏在折叠区下面
      try {
        el.fromrow.scrollIntoView({ block: "nearest" });
      } catch {}
      log(`未完成 ${leaves.length} 节，已在「选一个」里列出（带路径），点选即可`, "ok");
    } catch (e) {
      log(`× 读目录失败：${String(e.message || e).slice(0, 140)}`, "err");
    } finally {
      el.fromload.disabled = false;
    }
  }

  function buildUI() {
    const host = document.createElement("div");
    host.id = "elt-auto-host";
    host.style.cssText = "position:fixed;z-index:2147483647;right:16px;bottom:16px;";
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `
<style>
  .box{width:330px;max-height:calc(100vh - 24px);display:flex;flex-direction:column;
       font:13px/1.5 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#1f2430;
       background:#fff;border:1px solid #e3e6ee;border-radius:12px;box-shadow:0 12px 32px rgba(20,30,60,.18);overflow:hidden}
  .hd{display:flex;align-items:center;gap:8px;padding:10px 12px;background:linear-gradient(135deg,#5b6cff,#8b5cf6);color:#fff;cursor:move;flex:none}
  .hd b{font-size:12.5px;font-weight:600;flex:1;letter-spacing:.2px}
  .hd span{font-size:11px;opacity:.85}
  .hd button{background:transparent;border:0;color:#fff;font-size:14px;cursor:pointer;padding:0 2px}
  .bd{padding:9px 12px;display:grid;grid-template-columns:minmax(0,1fr);gap:6px;align-content:start;overflow-y:auto;overflow-x:hidden;min-height:0;flex:1 1 auto;overscroll-behavior:contain}
  .bd::-webkit-scrollbar{width:6px}
  .bd::-webkit-scrollbar-thumb{background:#d6dbe8;border-radius:3px}
  .row{display:flex;align-items:center;gap:6px;min-width:0}
  .row > *{min-width:0}
  .row label{font-size:12px;color:#5a6274;width:58px;flex:none}
  input[type=text]{flex:1;min-width:0;padding:5px 8px;border:1px solid #dbe0ea;border-radius:7px;font-size:12px;outline:none}
  input[type=text]:focus{border-color:#7a86ff}
  input[type=number]{width:64px;padding:5px 6px;border:1px solid #dbe0ea;border-radius:7px;font-size:12px;outline:none}
  input[type=range]{flex:1;min-width:0;accent-color:#5b6cff}
  select{flex:1;min-width:0;max-width:100%;padding:5px 6px;border:1px solid #dbe0ea;border-radius:7px;font-size:12px;background:#fff;text-overflow:ellipsis}
  .chip{padding:3px 8px;border:1px solid #dbe0ea;border-radius:999px;background:#fff;font-size:11px;color:#4a5266;cursor:pointer}
  .chip:hover{border-color:#7a86ff;color:#5b6cff}
  .val{font-size:11px;color:#5b6cff;font-weight:600;width:44px;text-align:right;flex:none}
  .btns{display:flex;gap:8px;margin-top:2px}
  .btn{flex:1;padding:7px 0;border:0;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;background:#5b6cff;color:#fff}
  .btn.gray{background:#eceef5;color:#4a5266}
  .btn:disabled{opacity:.45;cursor:not-allowed}
  .stat{display:flex;gap:10px;font-size:11px;color:#5a6274;background:#f6f7fb;border-radius:8px;padding:6px 8px;flex-wrap:wrap}
  .stat b{color:#2b3247;font-weight:600}
  .log{height:108px;min-height:80px;overflow:auto;background:#0f1420;color:#c8d3e6;border-radius:8px;padding:6px 8px;font:11px/1.55 ui-monospace,Consolas,monospace}
  .log div{white-space:pre-wrap;word-break:break-all}
  .log .ok{color:#5ce08b}.log .warn{color:#ffcc66}.log .err{color:#ff7b7b}
  .tip{font-size:11px;color:#8b93a7}
  .chk{display:flex;align-items:center;gap:4px;font-size:12px;color:#4a5266;cursor:pointer;user-select:none;white-space:nowrap}
  .chk input{accent-color:#5b6cff;margin:0}
  .brand{margin:2px 0 0;padding-top:7px;border-top:1px dashed #e3e6ee;display:flex;align-items:center;justify-content:space-between;font-size:10.5px;color:#9aa2b5;letter-spacing:.3px}
  .brand em{font-style:normal;color:#5b6cff;font-weight:600}
</style>
<div class="box">
  <div class="hd" id="hd"><b>清华社英语自动答题助手</b><span id="ver">v${VERSION}</span><button id="min" title="收起">—</button></div>
  <div class="bd" id="bd">
    <div class="row"><label>课程ID</label><input id="cid" type="text" placeholder="自动识别，或手动粘贴"></div>
    <div class="row"><label>每页间隔</label>
      <input id="sec" type="number" min="0.5" max="600" step="0.5" value="6"><span class="tip">秒</span>
      <span class="chip" data-sec="15">慢</span><span class="chip" data-sec="6">稳</span><span class="chip" data-sec="2">快</span>
    </div>
    <div class="row"><label>正确率</label>
      <input id="acc" type="range" min="60" max="100" step="1" value="100">
      <span class="val" id="accv">100%</span>
    </div>
    <div class="row"><label>每页错题</label>
      <input id="mw" type="number" min="0" max="5" step="1" value="1"><span class="tip">题（0=全对）</span>
    </div>
    <div class="row"><label>口语题</label>
      <select id="oral">
        <option value="full" selected>补满分（不用录音）</option>
        <option value="pass">只补到及格分</option>
        <option value="skip">跳过（不计分）</option>
      </select>
      <button class="chip" id="sond" title="只提交一页口语题，看看平台认不认这份评分单">试一页</button>
    </div>
    <div class="row" id="oralscore" style="display:none"><label>及格线</label>
      <input id="opass" type="number" min="60" max="100" step="1" value="82"><span class="tip">分（角色扮演/跟读的台词分）</span>
    </div>
    <div class="row"><label>起始小节</label>
      <input id="from" type="number" min="1" step="1" value="1">
      <button class="chip" id="fromload" title="读取目录，列出未完成的小节（带路径），可直接点选">列出未完成</button>
    </div>
    <div class="row" id="fromrow" style="display:none"><label>选一个</label>
      <select id="fromsel"></select>
    </div>
    <div class="row" id="jumprow" style="display:none"><label></label>
      <button class="chip" id="jump" title="按选中的小节，打开网站里对应的那一页，方便你确认是哪一节">跳到这一节看看</button>
    </div>
    <div class="row"><label>跟题</label>
      <label class="chk" title="页面自动滚到正在做的那一页，并描边"><input type="checkbox" id="fol" checked><span>跟着滚</span></label>
      <label class="chk" title="必要时点左侧目录，切到正在做的小节"><input type="checkbox" id="folnav" checked><span>自动切</span></label>
    </div>
    <div class="btns"><button class="btn" id="start">开始答题</button><button class="btn gray" id="stop" disabled>停止</button></div>
    <div class="stat">
      <span>页面 <b id="s-page">0</b></span><span>题目 <b id="s-q">0</b></span>
      <span>实际正确率 <b id="s-rate">—</b></span><span>口语 <b id="s-oral">0</b></span><span>跳过 <b id="s-s">0</b></span><span>异常 <b id="s-f">0</b></span>
    </div>
    <div class="log" id="log"></div>
    <div class="tip">正确率 100% 时全对；调到 95% 之类会让每页按概率错 1 题，看起来更像真人。数据直接走平台接口。</div>
    <div class="brand"><span>标准答案直连题库 · 仅供学习参考</span><span id="brand-tag">开源版</span></div>
  </div>
</div>`;
    document.documentElement.appendChild(host);

    el = {
      host,
      hd: root.getElementById("hd"),
      bd: root.getElementById("bd"),
      cid: root.getElementById("cid"),
      sec: root.getElementById("sec"),
      acc: root.getElementById("acc"),
      accv: root.getElementById("accv"),
      mw: root.getElementById("mw"),
      oral: root.getElementById("oral"),
      sond: root.getElementById("sond"),
      oralscore: root.getElementById("oralscore"),
      opass: root.getElementById("opass"),
      from: root.getElementById("from"),
      fromload: root.getElementById("fromload"),
      fromrow: root.getElementById("fromrow"),
      fromsel: root.getElementById("fromsel"),
      jumprow: root.getElementById("jumprow"),
      jump: root.getElementById("jump"),
      fol: root.getElementById("fol"),
      folnav: root.getElementById("folnav"),
      start: root.getElementById("start"),
      stop: root.getElementById("stop"),
      min: root.getElementById("min"),
      log: root.getElementById("log"),
      sPage: root.getElementById("s-page"),
      sQ: root.getElementById("s-q"),
      sRate: root.getElementById("s-rate"),
      sS: root.getElementById("s-s"),
      sOral: root.getElementById("s-oral"),
      sF: root.getElementById("s-f"),
      chips: Array.from(root.querySelectorAll(".chip")),
    };

    el.cid.value = guessCourseId();
    el.cid.oninput = () => (S.courseId = el.cid.value.trim());
    // 恢复上次选的小节
    try {
      const savedId = localStorage.getItem("eltAutoFrom");
      if (savedId) S.fromId = savedId;
    } catch {}
    el.sec.value = String(S.pageSec);
    el.sec.oninput = () => {
      const v = Number(el.sec.value);
      S.pageSec = isFinite(v) && v > 0 ? v : 6;
    };
    el.acc.value = String(S.accuracy);
    el.accv.textContent = S.accuracy + "%";
    el.acc.oninput = () => {
      S.accuracy = Number(el.acc.value) || 100;
      el.accv.textContent = S.accuracy + "%";
    };
    el.mw.value = String(S.maxWrongPerPage);
    el.mw.oninput = () => {
      const v = Number(el.mw.value);
      S.maxWrongPerPage = isFinite(v) && v >= 0 ? Math.min(5, v) : 1;
    };
    el.chips.forEach((c) => {
      c.onclick = () => {
        el.sec.value = c.dataset.sec;
        S.pageSec = Number(c.dataset.sec);
      };
    });
    el.oral.onchange = () => {
      S.oralMode = el.oral.value;
      if (el.oralscore) el.oralscore.style.display = S.oralMode === "pass" ? "flex" : "none";
    };
    if (el.opass) {
      el.opass.value = String(S.oralPassScore);
      el.opass.oninput = () => {
        const v = Number(el.opass.value);
        S.oralPassScore = isFinite(v) ? Math.max(60, Math.min(100, v)) : 82;
      };
    }
    el.sond.onclick = probeOral;
    el.from.value = String(S.fromIndex);
    el.from.oninput = () => {
      const v = Math.max(1, Math.floor(Number(el.from.value) || 1));
      S.fromIndex = v;
      const opts = el.fromsel.options;
      if (opts.length >= v) {
        el.fromsel.value = opts[v - 1].value;
        S.fromId = opts[v - 1].value;
      } else {
        // 没加载列表时按序号走，别让上次记住的 id 覆盖手填的数字
        S.fromId = "";
      }
      try {
        if (S.fromId) localStorage.setItem("eltAutoFrom", S.fromId);
        else localStorage.removeItem("eltAutoFrom");
      } catch {}
    };
    el.fromsel.onchange = () => {
      const opt = el.fromsel.options[el.fromsel.selectedIndex];
      S.fromId = opt ? opt.value : "";
      S.fromIndex = el.fromsel.selectedIndex + 1;
      el.from.value = String(S.fromIndex);
      localStorage.setItem("eltAutoFrom", S.fromId);
      log(`起始 → 第 ${S.fromIndex} 节：${opt ? opt.textContent.replace(/^\d+\.\s*/, "") : ""}`);
    };
    el.fromload.onclick = loadFromList;
    el.jump.onclick = () => {
      const courseId = (S.courseId || guessCourseId()).trim();
      if (!/^\d{10,}$/.test(courseId)) {
        log("× 先填课程 ID", "err");
        return;
      }
      if (!S.fromId) {
        log("× 先点「列出未完成」并选一节", "err");
        return;
      }
      const url = `https://www.tsinghuaelt.com/course_center/reader/student_course/${courseId}?catalogId=${encodeURIComponent(S.fromId)}`;
      log(`打开这一节看看：catalogId=${S.fromId}`, "warn");
      location.href = url;
    };
    el.fol.checked = S.follow;
    el.fol.onchange = () => {
      S.follow = el.fol.checked;
      if (!S.follow) hidePill();
    };
    el.folnav.checked = S.followNav;
    el.folnav.onchange = () => (S.followNav = el.folnav.checked);
    el.start.onclick = run;
    el.stop.onclick = () => {
      S.stop = true;
      log("收到停止指令，正在收尾…", "warn");
    };
    let collapsed = false;
    el.min.onclick = () => {
      collapsed = !collapsed;
      el.bd.style.display = collapsed ? "none" : "grid";
      el.min.textContent = collapsed ? "+" : "—";
    };
    // 拖动
    let drag = null;
    el.hd.addEventListener("mousedown", (e) => {
      if (e.target.tagName === "BUTTON") return;
      const r = host.getBoundingClientRect();
      drag = { x: e.clientX - r.left, y: e.clientY - r.top };
      e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => {
      if (!drag) return;
      host.style.left = e.clientX - drag.x + "px";
      host.style.top = e.clientY - drag.y + "px";
      host.style.right = "auto";
      host.style.bottom = "auto";
    });
    window.addEventListener("mouseup", () => (drag = null));
  }

  function setButtons() {
    if (!el.start) return;
    el.start.disabled = S.running;
    el.stop.disabled = !S.running;
    el.start.textContent = S.running ? "运行中…" : "开始答题";
  }

  function updateStats() {
    if (!el.sPage) return;
    el.sPage.textContent = S.stats.pages;
    el.sQ.textContent = S.stats.questions;
    const q = S.stats.questions;
    el.sRate.textContent = q ? Math.round(((q - S.stats.wrong) / q) * 1000) / 10 + "%" : "—";
    el.sS.textContent = S.stats.skipped;
    if (el.sOral) el.sOral.textContent = S.stats.oral || 0;
    el.sF.textContent = S.stats.failed;
  }

  function renderLog() {
    if (!el.log) return;
    el.log.innerHTML = S.logLines
      .map((l) => `<div class="${l.cls || ""}">${l.line.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]))}</div>`)
      .join("");
    el.log.scrollTop = el.log.scrollHeight;
  }

  /* ============================ 启动 ============================ */
  function boot() {
    if (document.getElementById("elt-auto-host")) return;
    buildUI();
    log("脚本就绪：登录后点「开始答题」");
    updateStats();
    setButtons();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();

  // 暴露给控制台调试
  window.__eltAuto = { S, run, api, buildUserAnswer, doOnePage, makeWrongAnswer, gapOf, followCatalog, followQuestion, setPill, plain, buildOralAnswer, oralScoreOf, ORAL_TYPES };
})();
