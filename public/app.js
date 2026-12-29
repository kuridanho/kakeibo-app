// 家計簿の画面。ビルドなしで動くよう、素のJavaScriptで書いている。

const page = document.getElementById("view");
const sheet = document.getElementById("sheet");
const sheetLayer = document.querySelector(".sheet-layer");
// いま描く先。タブの画面は page、記録や設定は page の上に重ねるシート
let view = page;

// ---- 小さな道具 ----

/** 中身を入れ替える。条件で出さない null や false は飛ばす */
function fill(el, ...children) {
  el.replaceChildren(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
}

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "class") el.className = v;
    else if (k === "value") el.value = v;
    else if (k === "checked") el.checked = !!v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

const yen = (n) => `${n < 0 ? "−" : ""}${Math.abs(n).toLocaleString("ja-JP")}円`;
const num = (n) => `${n < 0 ? "−" : ""}${Math.abs(n).toLocaleString("ja-JP")}`;
const today = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const thisMonth = () => today().slice(0, 7);
function addMonths(month, n) {
  const [y, m] = month.split("-").map(Number);
  const t = y * 12 + m - 1 + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
}
const monthLabel = (m) => `${Number(m.slice(0, 4))}年${Number(m.slice(5, 7))}月`;
// 画面の題の月。今年なら月だけ、ほかの年なら年も付ける。一覧と集計で揃える
const monthTitle = (m) => (m.slice(0, 4) === thisMonth().slice(0, 4) ? `${Number(m.slice(5, 7))}月` : monthLabel(m));
// 行の金額の表記。円は大きな額にだけ付け、行では付けない。収入と増えた差だけ + を付ける
const plus = (n) => `${n > 0 ? "+" : ""}${num(n)}`;
// 出ていく額。支出はすべて − を付けて出す
const minus = (n) => plus(-n);
const dayLabel = (d) => {
  const w = "日月火水木金土"[new Date(`${d}T00:00:00Z`).getUTCDay()];
  return `${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日(${w})`;
};

function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("show"), 2600);
}

// 読んだ値の控え。画面を開くときは控えで先に描き、後ろで読み直して違えば描き直す。アプリを開き直しても使えるよう端末にも残す
const READS_KEY = "reads";
const reads = new Map(Object.entries((() => { try { return JSON.parse(localStorage.getItem(READS_KEY)) ?? {}; } catch { return {}; } })()));
let readsTimer = null;
function keepReads() {
  clearTimeout(readsTimer);
  readsTimer = setTimeout(() => {
    // 新しく読んだものから60件まで残す
    const keep = Object.fromEntries([...reads].slice(-60));
    try { localStorage.setItem(READS_KEY, JSON.stringify(keep)); } catch { /* 残せなくても動く */ }
  }, 500);
}
// 描いている途中の画面が控えから読んだ道。null のときは控えを使わない
let fromReads = null;
// 後ろで送っている保存。読み直しは保存が終わってから行い、古い値で描き直さない
const writes = new Set();

// Cloudflare Access の認証が切れたら、Service Worker を通さずに開き直して Access のログイン画面へ進む。
// ログインしても通らないときに繰り返さないよう、1分に1回までにする
function reauth() {
  try {
    if (Date.now() - Number(sessionStorage.getItem("reauth-at") ?? 0) < 60_000) return;
    sessionStorage.setItem("reauth-at", String(Date.now()));
  } catch { /* 記録できなくても進む */ }
  location.replace(`/?reauth=${Date.now()}${location.hash}`);
}

async function api(method, path, body) {
  if (method === "GET") {
    if (fromReads && reads.has(path)) {
      fromReads.add(path);
      return JSON.parse(reads.get(path));
    }
    if (writes.size) await Promise.allSettled([...writes]);
  }
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { /* 空の返事 */ }
  if (res.status === 401 && data.reauth) reauth();
  if (!res.ok) throw new Error(data.error ?? `エラーが発生しました（${res.status}）`);
  if (method === "GET") {
    reads.delete(path);
    reads.set(path, text);
    keepReads();
  }
  return data;
}

// 保存は返事を待たずに前の画面へ戻し、通信は後ろで続ける。失敗したら入力したままのシートを出し直す
let restore = null;
function saveAhead(send, go, done) {
  const hash = location.hash || "#/";
  const nodes = [...view.childNodes];
  const p = send().then((r) => done?.(r), (e) => {
    restore = { hash, nodes };
    if ((location.hash || "#/") === hash) route();
    else location.hash = hash;
    toast(e.message);
  });
  writes.add(p);
  p.finally(() => writes.delete(p));
  go();
}

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 保存できなくても動く */ } },
};

let accountsCache = null;
async function accounts(refresh = false) {
  if (!accountsCache || refresh || writes.size) accountsCache = await api("GET", "/api/accounts");
  return accountsCache;
}
const live = (list) => list.filter((a) => !a.archived);
const byType = (list, ...types) => live(list).filter((a) => types.includes(a.type));
const KIND_LABEL = {
  cash: "現金", bank: "銀行口座", emoney: "電子マネー", savings: "定期預金・貯蓄", investment: "投資",
  receivable: "貸付金", card: "クレジットカード", bnpl: "後払い", loan: "借入",
};

function options(list, selected, blank) {
  return [
    blank ? h("option", { value: "" }, blank) : null,
    ...list.map((a) => h("option", { value: a.id, selected: Number(selected) === a.id }, a.name)),
  ];
}

// 資産、カード、借入は別のまとまりとして並べる。カードの未払いと借りているお金を一緒にしない
const SIDES = [["資産", (a) => a.type === "asset"], ["カード", (a) => a.kind === "card"], ["後払い", (a) => a.kind === "bnpl"], ["借入", (a) => a.kind === "loan"]];

/** 資産、カード、借入を見出し付きで分けた選択肢 */
function sideOptions(list, selected, blank) {
  return [
    blank ? h("option", { value: "" }, blank) : null,
    SIDES.map(([label, is]) => {
      const part = list.filter(is);
      return part.length ? h("optgroup", { label }, options(part, selected)) : null;
    }),
  ];
}

/** インセットのグループの1行。左に項目名、右に値の入力欄を置く */
function field(label, input) {
  return h("label", { class: "cell field" }, h("span", { class: "caption" }, label), input);
}

function toggle(label, input) {
  return h("label", { class: "cell toggle" }, h("span", { class: "grow" }, label), input);
}

const group = (...rows) => h("div", { class: "group" }, ...rows);

/** 金額の大きな入力欄。数字のあとに「円」を置き、右に添えるもの(レシートのカメラなど)を受ける */
function amountField(input, extra) {
  input.placeholder ||= "0";
  attachKeypad(input);
  return h("div", { class: "card amount-card" }, input, h("span", { class: "yen", "aria-hidden": "true" }, "円"), extra);
}

/** AIの読み取り・分類の進み具合。スピナーと文を出す */
function statusLine() {
  const text = h("span");
  const spinner = h("span", { class: "ai-spinner", "aria-hidden": "true" });
  const el = h("p", { class: "ai-status", role: "status", "aria-live": "polite", hidden: true }, spinner, text);
  return {
    el,
    show(message, spinning = true) {
      el.hidden = false;
      el.classList.toggle("busy", spinning);
      text.textContent = message;
    },
    clear() {
      el.hidden = true;
      el.classList.remove("busy");
      text.textContent = "";
    },
  };
}

/** 記録や設定のシートの上の帯。左で取り消し、右で保存する。中央は題かセグメント */
function sheetBar(center, { form, save = "保存", back }) {
  return h("div", { class: "sheetbar" },
    h("button", { type: "button", class: "text", onclick: () => goBack(back) }, "キャンセル"),
    typeof center === "string" ? h("h1", {}, center) : center,
    form ? h("button", { type: "submit", class: "text strong", form }, save) : h("span"));
}

/** サブ画面の上の帯。左に「‹ 戻る」、中央に題、右に任意の操作を置く */
function subBar(title, { back = "#/", right = null } = {}) {
  return h("div", { class: "subbar" },
    h("button", { type: "button", class: "back-btn", onclick: () => goBack(back) }, icon(GLYPH.back), "戻る"),
    h("h1", {}, title),
    h("div", { class: "subbar-right" }, right));
}

function cell(attrs, ...children) {
  return h(attrs?.href ? "a" : "div", { ...attrs, class: `cell${attrs?.class ? ` ${attrs.class}` : ""}` }, ...children);
}

const parseNum = (v) => Number(String(v).replaceAll(",", ""));
const fmtNum = (v) => (v === "" || v === null || v === undefined || Number.isNaN(parseNum(v)) ? (v ?? "") : parseNum(v).toLocaleString("ja-JP"));

/** 金額の入力欄。打つたびに3桁ごとのカンマを付ける */
function moneyInput(attrs) {
  const el = h("input", { inputmode: "numeric", autocomplete: "off", ...attrs, value: fmtNum(attrs.value) });
  el.addEventListener("input", () => {
    // カーソルより右の数字の数を保って、カンマを付け直す
    const right = el.value.slice(el.selectionEnd ?? el.value.length).replace(/[^0-9]/g, "").length;
    const neg = el.value.trim().startsWith("-") || el.value.trim().startsWith("−");
    const digits = el.value.replace(/[^0-9]/g, "").replace(/^0+(?=\d)/, "");
    el.value = digits ? `${neg ? "-" : ""}${Number(digits).toLocaleString("ja-JP")}` : neg ? "-" : "";
    let pos = el.value.length;
    for (let seen = 0; pos > 0 && seen < right; pos--) if (/\d/.test(el.value[pos - 1])) seen++;
    // テンキーで打つときは欄に触れていないことがある。触れていない欄の選択を動かすと iOS がフォーカスを外すので動かさない
    if (document.activeElement === el) el.setSelectionRange(pos, pos);
  });
  return el;
}

/** 式を左から読み、× と ÷ を先に計算する。末尾の演算子は無視し、円に丸める */
function calcExpr(expr) {
  const tokens = expr.replace(/[-+*/]+$/, "").match(/\d+|[-+*/]/g);
  if (!tokens) return null;
  let sum = 0, term = null, sign = 1, mul = null;
  for (const t of tokens) {
    if (/\d/.test(t)) { const n = Number(t); term = term === null ? n : mul === "/" ? term / n : term * n; mul = null; }
    else if (t === "*" || t === "/") mul = t;
    else { if (term !== null) sum += sign * term; term = null; sign = t === "-" ? -1 : 1; }
  }
  sum += sign * (term ?? 0);
  return Number.isFinite(sum) ? Math.round(sum) : null;
}

/** 電卓と同じ並びのテンキー。画面に1つだけ置き、大きな金額欄に触れると下から出す */
const keypad = (() => {
  let input = null, expr = "";
  // 最後にテンキーに触れた時刻。iOS では開いてすぐの自動フォーカスの欄が鍵を押した拍子に外れることがあるので、その直後の blur では閉じない
  let touched = 0;
  const exprEl = h("span", { class: "keypad-expr", "aria-live": "polite" });
  const ops = { "/": "÷", "*": "×", "-": "−", "+": "+" };
  const show = () => {
    const v = calcExpr(expr);
    input.value = v === null ? (expr === "-" ? "-" : "") : fmtNum(v);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    exprEl.textContent = /\d[-+*/]/.test(expr) ? expr.replace(/\d+/g, (d) => fmtNum(d)).replace(/[-+*/]/g, (o) => ` ${ops[o]} `) : "";
  };
  const press = (k) => {
    if (!input) return;
    touched = performance.now();
    const last = expr.at(-1) ?? "";
    const num = expr.match(/\d*$/)[0];
    if (k === "AC") expr = "";
    else if (k === "Del") expr = expr.slice(0, -1);
    else if (k in ops) {
      if (!expr || expr === "-") expr = k === "-" ? "-" : "";
      else expr = (/[-+*/]/.test(last) ? expr.slice(0, -1) : expr) + k;
    } else if (k === "8%" || k === "10%") {
      const v = calcExpr(expr);
      if (v !== null) expr = String(Math.floor((v * (k === "8%" ? 108 : 110)) / 100));
    } else {
      const d = num === "0" || (!num && k === "00") ? k.slice(-1) : k;
      if ((num + d).length > 10) return;
      expr = num === "0" ? expr.slice(0, -1) + d : expr + d;
    }
    show();
  };
  const key = (k, label = k, cls = "") => h("button", {
    type: "button", class: cls, "aria-label": { "/": "割る", "*": "掛ける", "-": "引く", "+": "足す", Del: "1文字消す", AC: "全部消す" }[k],
    onpointerdown: (ev) => ev.preventDefault(), onclick: () => press(k),
  }, label);
  const close = () => { const t = input; hide(); t?.blur(); };
  // 次に選ぶ項目がある画面では OK を「次へ」にし、閉じたあとにその項目を開く
  const ok = () => { const t = input; close(); t?.dispatchEvent(new Event("keypad-ok")); };
  const okKey = h("button", { type: "button", class: "op ok", onpointerdown: (ev) => ev.preventDefault(), onclick: ok }, "OK");
  const label = () => { okKey.textContent = input?.hasNext?.() ? "次へ" : "OK"; };
  const el = h("div", { class: "keypad", role: "group", "aria-label": "テンキー", onpointerdown: () => { touched = performance.now(); } },
    h("div", { class: "keypad-bar" },
      h("div", { class: "keypad-tax" }, exprEl,
        key("8%", "税込8%", "chip"), key("10%", "税込10%", "chip")),
      h("button", { type: "button", class: "keypad-done", "aria-label": "閉じる", onpointerdown: (ev) => ev.preventDefault(), onclick: close }, "✓")),
    h("div", { class: "keypad-keys" },
      key("7"), key("8"), key("9"), key("/", "÷", "op"), key("AC", "AC", "op"),
      key("4"), key("5"), key("6"), key("*", "×", "op"), key("Del", "Del", "op del"),
      key("1"), key("2"), key("3"), key("-", "−", "op"),
      okKey,
      key("0"), key("00", "00", "wide"), key("+", "+", "op")));
  const hide = () => {
    input = null;
    // 下の余白をすぐ詰めると、触れた行が指の下から動いて押せないことがあるので、少し待つ
    setTimeout(() => { if (!input) document.body.classList.remove("keypad-open"); }, 350);
    el.classList.remove("open");
  };
  addEventListener("hashchange", close);
  // 欄からフォーカスが外れたまま開いているときは、テンキーと欄の外に触れたら閉じる
  document.addEventListener("pointerdown", (ev) => {
    if (ev.target.closest?.("[data-keep-keypad]")) { touched = performance.now(); return; }
    if (input && !el.contains(ev.target) && ev.target !== input) close();
  }, true);
  return {
    label,
    attach(target) {
      target.setAttribute("inputmode", "none");
      target.addEventListener("focus", () => {
        if (!el.isConnected) document.body.append(el);
        input = target;
        expr = String(parseNum(target.value) || "");
        exprEl.textContent = "";
        label();
        document.body.classList.add("keypad-open");
        requestAnimationFrame(() => el.classList.add("open"));
      });
      target.addEventListener("blur", () => {
        if (input !== target || performance.now() - touched < 800) return;
        hide();
      });
      target.addEventListener("keydown", (ev) => {
        const k = { Backspace: "Del", Escape: "OK", Enter: "OK", "×": "*", "÷": "/" }[ev.key] ?? ev.key;
        if (k === "OK") { ev.preventDefault(); if (ev.key === "Enter") ok(); else close(); }
        else if (/^[0-9]$/.test(k) || k in ops || k === "Del") { ev.preventDefault(); press(k); }
      });
    },
  };
})();
const attachKeypad = (input) => { if (!input.disabled) keypad.attach(input); };

function formData(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === "checkbox") out[el.name] = el.checked;
    else if (el.value !== "") out[el.name] = el.dataset.num !== undefined ? parseNum(el.value) : el.value;
  }
  return out;
}

const icon = (d) => {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("aria-hidden", "true");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.setAttribute("d", d);
  s.append(p);
  return s;
};

// 行の頭の丸い印。色はカテゴリや種類ごとに決め、薄く敷いた色の上に同じ色の線の絵を描く。カテゴリは名前、資産は種類、設定は行ごとに決める
const GLYPH = {
  store: "M4 10h16M5 10v10h14V10M4 10l1.5-5h13L20 10M10 20v-5h4v5",
  cart: "M3 4h2l2.2 10.5h10.6L20 7H6.2M9 19.5h.01M17 19.5h.01",
  fork: "M7 3v7a2 2 0 0 0 4 0V3M9 10v11M16 21V3c-2 1.5-3 4-3 7h3",
  bag: "M5 8h14l-1 12H6zM9 8V6a3 3 0 0 1 6 0v2",
  train: "M7 3h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM5 11h14M8 21l2-4M16 21l-2-4M8.5 14h.01M15.5 14h.01",
  bolt: "M13 3 5 13h6l-1 8 8-10h-6z",
  phone: "M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM11 18h2",
  repeat: "M17 2l3 3-3 3M4 11V9a4 4 0 0 1 4-4h12M7 22l-3-3 3-3M20 13v2a4 4 0 0 1-4 4H4",
  music: "M9 18V5l11-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM20 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z",
  sparkle: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM18.5 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z",
  chart: "M3 17l6-6 4 4 8-8M15 7h6v6",
  dots: "M6 12h.01M12 12h.01M18 12h.01",
  question: "M9 9a3 3 0 1 1 4 2.8c-.6.3-1 .9-1 1.6V15M12 18.5h.01",
  percent: "M19 5 5 19M7 5a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM17 15a2 2 0 1 1 0 4 2 2 0 0 1 0-4z",
  yen: "M6 3l6 8 6-8M12 11v10M7 13h10M7 17h10",
  plus: "M12 6v12M6 12h12",
  arrows: "M4 8h15l-3-3M20 16H5l3 3",
  wallet: "M4 7h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM4 7l11-3v3M16 13.5h.01",
  bank: "M3 10l9-6 9 6M5 10v9M19 10v9M9.5 10v9M14.5 10v9M3 21h18",
  card: "M3 6h18v13H3zM3 10.5h18M7 15h4",
  doc: "M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6",
  hand: "M7 11V6a1.5 1.5 0 0 1 3 0v4M10 10V4.5a1.5 1.5 0 0 1 3 0V10M13 10V5.5a1.5 1.5 0 0 1 3 0V12M16 9.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1a6 6 0 0 1-5-2.7L4.5 14a1.5 1.5 0 0 1 2.5-1.6L7 13",
  flag: "M5 21V4h12l-2.5 4L17 12H5",
  tag: "M3 12V4h8l10 10-8 8zM7.5 7.5h.01",
  eye: "M3 3l18 18M10.6 6.1A9.7 9.7 0 0 1 12 6c5 0 9 6 9 6a15 15 0 0 1-2.6 3.1M6.6 6.6C4.4 8 3 12 3 12s4 6 9 6a8.6 8.6 0 0 0 4.4-1.2",
  split: "M4 6h16M4 12h10M4 18h6M16 14l4 4m0-4-4 4",
  back: "M15 5l-7 7 7 7",
};
const BADGE = {
  "コンビニ": ["store", "#FF9F0A"], "食料品": ["cart", "#30D158"], "外食": ["fork", "#FF6B3D"], "買い物": ["bag", "#AC8E68"],
  "交通": ["train", "#0A84FF"], "光熱費": ["bolt", "#F2B300"], "通信": ["phone", "#5E5CE6"], "サブスク": ["repeat", "#BF5AF2"],
  "趣味・娯楽": ["music", "#FF375F"], "美容": ["sparkle", "#FF6FAE"], "投資": ["chart", "#00C7BE"], "その他": ["dots", "#8E8E93"],
  "使途不明": ["question", "#636366"], "利息・手数料": ["percent", "#FF453A"], "給与": ["yen", "#1E9FDB"], "その他の収入": ["plus", "#1E9FDB"],
  cash: ["wallet", "#30D158"], bank: ["bank", "#0A84FF"], emoney: ["phone", "#FF9F0A"], card: ["card", "#5E5CE6"], bnpl: ["card", "#FF9F0A"], loan: ["percent", "#FF453A"],
  transfer: ["arrows", "#8E8E93"],
};
const BADGE_COLORS = ["#FF9F0A", "#30D158", "#0A84FF", "#BF5AF2", "#FF375F", "#00C7BE", "#5E5CE6", "#AC8E68"];
/** 名前か種類から印を作る。知らない名前は頭の1文字を、名前から決まる色の上に置く */
const badgeColor = (key) => BADGE[key]?.[1] ?? BADGE_COLORS[[...String(key)].reduce((n, ch) => n + ch.codePointAt(0), 0) % BADGE_COLORS.length];
function badge(key, glyph, color) {
  glyph ??= BADGE[key]?.[0];
  color ??= badgeColor(key);
  return h("span", { class: "badge", style: `--c:${color}`, "aria-hidden": "true" }, glyph ? icon(GLYPH[glyph]) : String(key).slice(0, 1));
}

/** 大きな額。円は数字より小さく添える */
const yenBig = (n) => [num(n), h("span", { class: "unit" }, "円")];

function monthNav(month, go, label = monthTitle(month)) {
  return h("div", { class: "navrow" },
    h("h1", {}, label),
    h("div", {},
      h("button", { class: "icon", "aria-label": "前へ", onclick: () => go(-1) }, icon("M15 5l-7 7 7 7")),
      h("button", { class: "icon", "aria-label": "次へ", onclick: () => go(1) }, icon("M9 5l7 7-7 7"))));
}

// ---- ホーム ----

// ホームで読んだ来月の予算。内訳を開いたときに読み直さずにすぐ出す
let budgetCache = null;

async function home() {
  const [b, m, next, counts, duePlans] = await Promise.all([
    api("GET", "/api/balances"),
    api("GET", "/api/month-end"),
    api("GET", "/api/budget"),
    api("GET", "/api/counts"),
    api("GET", "/api/planned?due=1"),
  ]);

  if (b.accounts.length === 0) {
    return [
      h("h1", {}, "はじめに"),
      h("div", { class: "card" },
        h("p", { style: "margin:0" }, "財布や銀行口座、電子マネー、カードを登録し、分かっている残高だけ入力すると使い始められます。残高が分からない口座は空欄のままで構いません。"),
        h("a", { class: "button", href: "#/accounts/new" }, "口座・カードを登録する")),
    ];
  }

  // 確認すること。[行き先, 文, 件数や額, 急ぐものは neg]
  const todos = [
    // 引き落とし日を過ぎたのに引き落としの記録がない請求。使い始める前に払った分を記録したときなどに残る
    ...(b.past_due_bills ?? []).map((x) => [`#/account/${x.account_id}`, `${x.name}（${Number(x.billing_month.slice(5))}月請求分）の引き落としが未記録です`, minus(x.amount), "neg"]),
    ...b.loan_reminders.map((x) => [`#/account/${x.id}`, `${x.name}の返済期限：${dayLabel(x.due_date)}${x.days_left < 0 ? "（期限超過）" : x.days_left === 0 ? "（本日）" : `（あと${x.days_left}日）`}`,
      num(x.balance), x.days_left < 0 ? "neg" : ""]),
    // その日が来た予定。開くと中身が入った記録の画面になり、確かめて記録する
    ...duePlans.map((p) => [`#/new?planned=${p.id}`, `${dayLabel(p.date)}の予定${p.payee ? `「${p.payee}」` : ""}`, num(p.amount)]),
    // 繰り返しが自動で記録した回。開くと記録の画面になり、保存すると確認済みになる
    ...(counts.unconfirmed ?? []).map((e) => [`#/entry/${e.id}`, `${dayLabel(e.date)}の繰り返し${e.payee ? `「${e.payee}」` : ""}`, num(e.amount)]),
    counts.provisional && ["#/list?provisional=1", "未照合のカード払い", `${counts.provisional}件`],
    counts.unsure && ["#/list?unsure=1", "自動分類されたカテゴリの確認", `${counts.unsure}件`],
    counts.advances && ["#/advances", "回収待ちの立て替え", `${counts.advances}件`],
    counts.duplicates && ["#/duplicates", "重複の可能性がある取引", `${counts.duplicates}件`],
    ...b.overdue_checks.map((a) => {
      const days = a.last_checked ? Math.round((Date.parse(`${today()}T00:00:00Z`) - Date.parse(`${a.last_checked}T00:00:00Z`)) / 86400e3) : null;
      return [`#/check/${a.id}`, `${a.name}の残高照合`, days !== null ? `${days}日経過` : "未照合"];
    }),
  ].filter(Boolean);

  const weekday = "日月火水木金土"[new Date(`${today()}T00:00:00Z`).getUTCDay()];
  const dueRow = (name, date, note, amount, href) => cell({ class: "sub", href },
    h("span", { class: "grow" }, h("span", {}, name), date || note ? h("span", { class: "detail" }, date ? dayLabel(date) : note) : null),
    h("span", { class: "amount" }, minus(amount)));

  const { rows: flow, low } = cashFlow(m, next);
  const nextMonth = Number(next.month.slice(5));
  const stat = (label, value, href) => h(href ? "a" : "div", { class: "stat", href },
    h("span", { class: "stat-label" }, label), h("span", { class: `stat-value${value < 0 ? " neg" : ""}` }, num(value)));

  // 実質残高は、手元資金からカードの未払い、後払い、借入をすべて引いた額。純資産はそこにその他の資産を足す
  const owed = b.card_unpaid + (b.bnpl_due ?? 0) + b.loan_due;
  const liquid = b.liquid_total ?? b.available_cash + owed;
  const net = b.available_cash;
  const foldRows = (label, amount, rows) => rows?.length
    ? h("details", { class: "fold" },
      h("summary", { class: "cell" }, h("span", { class: "grow" }, label), h("span", { class: "amount" }, amount)),
      rows)
    : h("div", { class: "cell" }, h("span", { class: "grow" }, label), h("span", { class: "amount" }, amount));
  const loanRows = (bnpl) => b.loan_dues.filter((x) => (x.kind === "bnpl") === bnpl)
    .map((x) => dueRow(x.name, x.date, null, x.amount, `#/account/${x.account_id}`));
  const accountRows = (as) => h("div", { class: "fold-inner" }, as.map(assetCell));
  const assetsOf = (isLiquid) => b.accounts.filter((a) => a.type === "asset" && !!a.liquid === isLiquid);

  return [
    // 資産と設定はタブに出さず、右上の歯車から開く
    h("div", { class: "home-top" },
      h("span", { class: "home-date" }, `${Number(today().slice(5, 7))}月${Number(today().slice(8))}日(${weekday})`,
        location.hostname.startsWith("kakeibo-preview.") ? h("span", { class: "pill", style: "margin-left:8px" }, "プレビュー") : null),
      h("a", { class: "gear", href: "#/accounts", "aria-label": "資産と設定" }, icon(GEAR))),
    // 引き落としに足りない口座は、ほかの何よりも先に出す
    b.shortfalls.map((x) => h("a", { class: "alert", href: `#/account/${x.account_id}` },
      icon(GLYPH.bolt),
      h("span", { class: "grow" }, h("b", {}, phrase(`${x.name}が`), h("span", { class: "ph" }, `${num(x.short)}円不足`)),
        h("span", {}, x.items.length === 1
          ? `${dayLabel(x.date)} ${x.items[0].name}の引き落とし ${num(x.due)}`
          : `${dayLabel(x.items.at(-1).date)}までの引き落とし${x.items.length}件 ${num(x.due)}`)))),
    // 主役は今月末の手元資金の見込み。今の手元に入る予定を足し、出る予定を引いた額
    h("section", { class: "hero-block" },
      h("span", { class: "hero-label" }, `${Number(m.month.slice(5))}月末残高見込み`),
      h("span", { class: `hero${m.projected_liquid < 0 ? " neg" : ""}` }, yenBig(m.projected_liquid)),
      h("div", { class: "stats" },
        stat("手元資金", m.current_liquid),
        stat(low.date ? `最少 ${Number(low.date.slice(5, 7))}月${Number(low.date.slice(8))}日` : "最少 今日", low.balance),
        stat(`${nextMonth}月末見込み`, next.projected_liquid, "#/plan"))),
    flow.length ? h("section", { class: "block" },
      h("h2", { class: "block-head" }, h("span", {}, "入出金の予定"), h("span", { class: "count" }, "予定額と残高")),
      h("div", { class: "group" }, flowRows(flow, low))) : null,
    todos.length ? h("section", { class: "block" },
      h("h2", { class: "block-head" }, h("span", {}, "確認すること"), h("span", { class: "count" }, `${todos.length}件`)),
      h("div", { class: "group" }, todos.map(([href, label, n, cls]) =>
        cell({ href }, h("span", { class: "grow" }, phrase(label)), h("span", { class: `amount${cls ? ` ${cls}` : ""}` }, n))))) : null,
    // 手元資金から負債を引いて実質残高になる順に並べる。行を押すと中の口座や請求が開く
    h("section", { class: "block" },
      h("h2", { class: "block-head" }, h("span", {}, "資産と負債"), h("a", { class: "head-link", href: "#/accounts" }, "すべて見る")),
      h("div", { class: "group ledger-rows" },
        foldRows("手元資金", num(liquid), [accountRows(assetsOf(true))]),
        foldRows("カードの未払い", minus(b.card_unpaid), cardDueRows(b.card_dues, dueRow)),
        b.bnpl_due ? foldRows("後払いの残高", minus(b.bnpl_due), loanRows(true)) : null,
        b.loan_due ? foldRows("借入の残高", minus(b.loan_due), loanRows(false)) : null,
        h("div", { class: "cell" }, h("span", { class: "grow" }, h("b", {}, "実質残高")),
          h("b", { class: `amount lg${net < 0 ? " neg" : ""}` }, num(net))),
        // その他の資産がなければ純資産は実質残高と同額になるので、重ねて出さない
        b.non_liquid_total ? foldRows("その他の資産", num(b.non_liquid_total), [accountRows(assetsOf(false))]) : null,
        b.non_liquid_total ? h("div", { class: "cell" }, h("span", { class: "grow" }, h("b", {}, "純資産")),
          h("b", { class: `amount${b.net_assets < 0 ? " neg" : ""}` }, num(b.net_assets))) : null)),
  ];
}

/**
 * 今月と来月の入出金の予定を日付順に並べ、その都度の手元資金を付ける。
 * 同じ日は入る額を先に数える。low は残高が最も少なくなる日で、今より減らなければ date は null。
 */
function cashFlow(m, next) {
  let balance = m.current_liquid;
  const low = { date: null, balance, row: null };
  const items = [...m.income, ...m.expenses, ...next.income, ...next.expenses]
    .sort((x, y) => x.date.localeCompare(y.date) || y.cash_delta - x.cash_delta);
  const rows = items.map((item) => ({ item, balance: (balance += item.cash_delta) }));
  rows.forEach((row, i) => {
    if (rows[i + 1]?.item.date === row.item.date || row.balance >= low.balance) return;
    Object.assign(low, { date: row.item.date < today() ? today() : row.item.date, balance: row.balance, row });
  });
  return { rows, low };
}

/** 入出金の予定の行。月ごとに小見出しを付ける */
function flowRows(rows, low) {
  return [...Map.groupBy(rows, (r) => r.item.date.slice(0, 7))].flatMap(([month, rs]) => [
    h("div", { class: "flow-month" }, `${Number(month.slice(5))}月`),
    rs.map((r) => {
      const { item } = r, note = pendingNote(item);
      return cell({ class: `flow${r === low.row ? " low" : ""}`, href: planHref(item) },
        h("span", { class: "flow-date" }, h("b", {}, Number(item.date.slice(8))), h("span", {}, "日月火水木金土"[new Date(`${item.date}T00:00:00Z`).getUTCDay()])),
        h("span", { class: "grow" }, h("span", {}, phrase(item.label)), note ? h("span", { class: "detail" }, note) : null),
        h("span", { class: "flow-amount" },
          h("b", { class: item.cash_delta > 0 ? "inc" : null }, plus(item.cash_delta)),
          h("span", { class: r.balance < 0 ? "neg" : null }, r === low.row ? "最少 " : "", num(r.balance))));
    }),
  ]);
}

/** ホームのカードの未払いの内訳。カードごとに直近2回を出し、分割払いの回だけが続く3回目以降は1行に合算する */
function cardDueRows(dues, dueRow) {
  const near = [], later = [];
  for (const xs of Map.groupBy(dues, (x) => x.account_id).values()) {
    // 3回目以降が1回だけなら、合算せずにそのまま出す
    const cut = xs.length > 3 ? 2 : xs.length;
    near.push(...xs.slice(0, cut));
    if (cut < xs.length) later.push(xs.slice(cut));
  }
  return [
    ...near.sort((x, y) => (x.date ?? "9").localeCompare(y.date ?? "9"))
      .map((x) => dueRow(x.name, x.date, x.date ? null : x.billing_month ? `${Number(x.billing_month.slice(5))}月請求` : "請求月未定", x.amount, `#/account/${x.account_id}`)),
    ...later.map((xs) => dueRow(xs[0].name, null, `${xs[0].billing_month ? `${monthTitle(xs[0].billing_month)}請求` : "その後"}以降（${xs.length}回）`,
      xs.reduce((s, x) => s + x.amount, 0), `#/account/${xs[0].account_id}`)),
  ];
}

// ---- 来月の予算 ----

/** カードの引き落とし見込みのうち、明細でまだ確定していない額の添え書き */
/** 予定の行の行き先。日が来た一度きりの予定は、確かめて記録する画面で開く */
const planHref = (p) => {
  const id = p.href?.match(/^#\/planned\/(\d+)$/)?.[1];
  return id && p.date <= today() ? `#/new?planned=${id}` : p.href;
};
const pendingNote = (p) => !p.pending ? "" : p.pending >= p.amount ? "未確定" : `うち未確定 ${num(p.pending)}`;

async function budgetView() {
  const b = budgetCache ?? await api("GET", "/api/budget");
  budgetCache = null;
  const sum = (items) => items.reduce((t, x) => t + x.amount, 0);
  const hero = h("span", { class: `hero${b.budget < 0 ? " neg" : ""}` }, yenBig(b.budget));
  // 予定の行は左に日付を縦に組み、日の順に読めるようにする
  const item = (label, date, amount, note, href) => cell({ class: "sub dated", href },
    date ? h("span", { class: "date-chip" }, h("b", {}, Number(date.slice(8, 10))), h("span", {}, `${Number(date.slice(5, 7))}月`)) : h("span", { class: "date-chip" }),
    h("span", { class: "grow" }, h("span", {}, label), note ? h("span", { class: "detail" }, note) : null),
    h("span", { class: "amount" }, amount));
  // 内訳を持つ行は押すと開く。残高見込みまでを上から順に足し引きする式として並べる
  const part = (label, total, rows) => rows.length === 0
    ? h("div", { class: "cell" }, h("span", { class: "grow" }, label), h("span", { class: "amount" }, total))
    : h("details", { class: "fold" }, h("summary", { class: "cell" }, h("span", { class: "grow" }, label), h("span", { class: "amount" }, total)), rows);

  // 貯金に回す額は、その場で書き換えると保存して残高見込みを出し直す
  const buffer = moneyInput({ "aria-label": "貯金に回す金額", value: b.buffer, placeholder: "0" });
  // 幅を数字の長さに合わせ、− の符号のすぐ右に数字が来るようにする
  const fit = () => {
    const digits = Math.max(1, buffer.value.replace(/[^0-9]/g, "").length);
    buffer.style.width = `${digits + (buffer.value.split(",").length - 1) * 0.45 + 0.2}ch`;
  };
  fit();
  buffer.addEventListener("input", fit);
  buffer.addEventListener("change", async () => {
    const v = Math.max(0, parseNum(buffer.value) || 0);
    try {
      await api("PUT", "/api/settings", { budget_buffer: String(v) });
      const budget = b.projected_liquid - v;
      const was = hero.textContent;
      hero.replaceChildren(...yenBig(budget));
      countUp(hero, was);
      hero.classList.toggle("neg", budget < 0);
    } catch (e) { toast(e.message); }
  });

  return [
    h("section", { class: "hero-block" },
      h("span", { class: "hero-label" }, `${Number(b.month.slice(5))}月に使える額`), hero),
    h("div", { class: "group ledger-rows" },
      h("div", { class: "cell" }, h("span", { class: "grow" }, "月初残高"), h("span", { class: "amount" }, num(b.opening_liquid))),
      part("収入予定", plus(sum(b.income)), b.income.map((x) => item(phrase(x.label), x.date, h("span", { class: "inc" }, plus(x.amount)), null, planHref(x)))),
      part("支払予定", minus(sum(b.expenses)), b.expenses.map((x) => item(phrase(x.label), x.date, minus(x.amount), pendingNote(x), planHref(x)))),
      h("div", { class: "cell divider-top" },
        h("span", { class: "grow" }, h("b", {}, `${Number(b.month.slice(5))}月末残高見込み`)),
        h("b", { class: `amount${b.projected_liquid < 0 ? " neg" : ""}` }, num(b.projected_liquid))),
      h("label", { class: "cell field" }, h("span", { class: "grow" }, "貯金に回す金額"), h("span", { class: "minus" }, "−"), buffer)),
  ];
}

// ---- 予定 ----

/** 先の予定を1か所に集める。来月に使える額の式の下に、繰り返し、一度きりの予定、分割払いを並べる */
async function planView() {
  const [budget, plans] = await Promise.all([budgetView(), recurringView()]);
  const [heroBlock, card] = budget;
  const [, ...rest] = plans;
  const popover = h("div", { class: "popover", hidden: true, role: "menu" },
    h("a", { href: "#/recurring/new", role: "menuitem", onclick: () => { popover.hidden = true; } },
      badge(null, "repeat", "#0071B2"), "繰り返しを追加"),
    h("a", { href: "#/new?plan=1", role: "menuitem", onclick: () => { popover.hidden = true; } },
      badge(null, "flag", "#FF9500"), "一度きりの予定を追加"));
  const addBtn = h("button", {
    type: "button", class: "round-icon", "aria-label": "予定を追加", "aria-expanded": "false",
    onclick: (ev) => {
      ev.stopPropagation();
      const open = popover.hidden;
      popover.hidden = !open;
      addBtn.setAttribute("aria-expanded", String(open));
    },
  }, icon("M12 5v14M5 12h14"));
  document.addEventListener("click", (ev) => {
    if (!popover.isConnected || popover.hidden) return;
    if (!popover.contains(ev.target) && ev.target !== addBtn) {
      popover.hidden = true;
      addBtn.setAttribute("aria-expanded", "false");
    }
  });
  return [
    h("div", { class: "navrow" }, h("h1", {}, "予定"), h("div", {}, addBtn)),
    popover,
    heroBlock,
    card,
    rest,
  ];
}

// ---- 記録 ----

const NEW_CATEGORY = "__new__";
const GEAR = "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z";
const CAMERA = "M4 8.5A1.5 1.5 0 0 1 5.5 7h2.2l1.6-2h5.4l1.6 2h2.2A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5zM12 16.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4z";

/** カテゴリの選択肢。最後の「新しいカテゴリ」を選ぶと、その場で名前を聞いて作る */
function categorySelect(attrs, list, type, selected, blank) {
  const sel = h("select", { "data-num": "", ...attrs },
    options(list, selected, blank), h("option", { value: NEW_CATEGORY }, "＋ 新しいカテゴリを追加"));
  let last = sel.value;
  sel.addEventListener("change", async () => {
    if (sel.value !== NEW_CATEGORY) { last = sel.value; return; }
    const name = prompt("新しいカテゴリ名を入力してください")?.trim();
    if (!name) { sel.value = last; sel.dispatchEvent(new Event("change")); return; }
    try {
      const a = await api("POST", "/api/accounts", { name, type });
      accountsCache = null;
      list.push(a);
      sel.insertBefore(h("option", { value: a.id }, a.name), sel.lastElementChild);
      sel.value = String(a.id);
      last = sel.value;
      sel.dispatchEvent(new Event("change"));
    } catch (e) { toast(e.message); sel.value = last; sel.dispatchEvent(new Event("change")); }
  });
  return sel;
}

/** 画面の下から出る選択の板。テンキーと同じ場所に出し、選んだら閉じる */
const picker = (() => {
  let row = null;
  const el = h("div", { class: "keypad picker", role: "group" });
  const close = () => {
    if (!row) return;
    row.button.setAttribute("aria-expanded", "false");
    if (el.contains(document.activeElement)) row.button.focus({ preventScroll: true });
    row = null;
    el.classList.remove("open");
    setTimeout(() => { if (!row) document.body.classList.remove("picker-open"); }, 350);
  };
  const open = (next) => {
    if (row === next) { close(); return; }
    row?.button.setAttribute("aria-expanded", "false");
    row = next;
    if (!el.isConnected) document.body.append(el);
    document.activeElement?.blur?.();
    el.setAttribute("aria-label", next.title);
    fill(el, h("div", { class: "picker-head" }, h("span", {}, next.title),
      h("button", { type: "button", class: "text", onclick: close }, "閉じる")), next.panel());
    el.scrollTop = 0;
    next.button.setAttribute("aria-expanded", "true");
    document.body.classList.add("picker-open");
    requestAnimationFrame(() => {
      el.classList.add("open");
      next.button.scrollIntoView({ block: "nearest" });
    });
  };
  addEventListener("hashchange", close);
  document.addEventListener("keydown", (ev) => { if (row && ev.key === "Escape") { ev.preventDefault(); close(); } });
  document.addEventListener("pointerdown", (ev) => {
    if (row && !el.contains(ev.target) && !ev.target.closest?.(".prow")) close();
  }, true);
  return { open, close };
})();

/** 押すと下に選択の板が出る行。value() は右に出す中身、panel() は板の中身を返す */
function pickRow(title, control, { value, panel, disabled }) {
  const shown = h("span", { class: "prow-value" });
  const note = h("span", { class: "prow-note", hidden: true });
  const row = { title, control, note, panel };
  row.button = h("button", { type: "button", class: "prow-button", "aria-expanded": "false", disabled, onclick: () => picker.open(row) },
    h("span", { class: "caption" }, title), h("span", { class: "prow-right" }, shown, note));
  row.el = h("div", { class: "cell prow" }, control, row.button);
  row.paint = () => {
    const v = value();
    shown.classList.toggle("unset", !v);
    fill(shown, v ?? "未選択");
  };
  control.addEventListener("change", row.paint);
  row.paint();
  return row;
}

/** select の選択肢をタイルで選ぶ行。値は隠した select が持つ。mark はタイルの印を返す */
function selectRow(title, select, { grid = false, mark, tag, disabled, onpick }) {
  select.classList.add("store");
  select.disabled = !!disabled;
  const choose = (value) => {
    picker.close();
    select.value = value;
    select.dispatchEvent(new Event("change"));
    if (value !== NEW_CATEGORY) onpick?.();
  };
  const tile = (o) => h("button", { type: "button", class: "tile", "aria-pressed": String(o.value === select.value), onclick: () => choose(o.value) },
    o.value === NEW_CATEGORY ? badge("+", "plus", "#8E8E93") : mark(o), h("span", { class: "tile-name" }, o.value === NEW_CATEGORY ? "追加" : o.textContent));
  const tiles = (opts) => h("div", { class: `tiles${grid ? " grid" : ""}` }, opts.filter((o) => o.value).map(tile));
  return pickRow(title, select, {
    disabled,
    value: () => {
      const o = select.selectedOptions[0];
      return o?.value && o.value !== NEW_CATEGORY ? [tag?.() ? h("span", { class: "auto-tag" }, tag()) : null, mark(o), h("span", {}, o.textContent)] : null;
    },
    panel: () => {
      const parts = [...select.querySelectorAll("optgroup")];
      return h("div", { class: "picker-body" }, parts.length > 1
        ? parts.map((g) => [h("span", { class: "picker-section" }, g.label), tiles([...g.children])])
        : tiles([...select.options]));
    },
  });
}

/** 日付を月のカレンダーから選ぶ行 */
function dateRow(input, disabled) {
  input.classList.add("store");
  input.disabled = !!disabled;
  const shift = (n) => new Date(Date.parse(`${today()}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);
  const near = () => ({ [today()]: "今日", [shift(-1)]: "昨日", [shift(1)]: "明日" })[input.value];
  const choose = (d) => { picker.close(); input.value = d; input.dispatchEvent(new Event("change")); };
  const calendar = (host, month) => {
    const first = new Date(`${month}-01T00:00:00Z`);
    const days = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
    fill(host,
      h("div", { class: "pcal-head" },
        h("button", { type: "button", class: "icon", "aria-label": "前の月", onclick: () => calendar(host, addMonths(month, -1)) }, icon("M15 5l-7 7 7 7")),
        h("span", {}, monthLabel(month)),
        h("button", { type: "button", class: "icon", "aria-label": "次の月", onclick: () => calendar(host, addMonths(month, 1)) }, icon("M9 5l7 7-7 7"))),
      h("div", { class: "pcal" },
        [..."日月火水木金土"].map((w) => h("span", { class: "pcal-week", "aria-hidden": "true" }, w)),
        Array.from({ length: first.getUTCDay() }, () => h("span")),
        Array.from({ length: days }, (_, i) => {
          const d = `${month}-${String(i + 1).padStart(2, "0")}`;
          return h("button", { type: "button", class: `pcal-day${d === today() ? " today" : ""}`, "aria-label": dayLabel(d), "aria-pressed": String(d === input.value), onclick: () => choose(d) }, i + 1);
        })));
    return host;
  };
  return pickRow("日付", input, {
    disabled,
    value: () => (input.value ? [near() ? h("span", { class: "prow-near" }, near()) : null, h("span", {}, input.value.slice(0, 4) === today().slice(0, 4) ? dayLabel(input.value) : `${input.value.slice(0, 4)}年${dayLabel(input.value)}`)] : null),
    panel: () => calendar(h("div", { class: "picker-body" }), (input.value || today()).slice(0, 7)),
  });
}

// 店名の候補に使う最近の記録。手で登録したものだけを使う
let recentCache = null;
async function recentPayees() {
  if (!recentCache || Date.now() - recentCache.at > 5 * 60e3) {
    const entries = await api("GET", "/api/entries?limit=150");
    recentCache = { at: Date.now(), entries: entries.filter((e) => e.source === "manual" && e.payee && !e.installment) };
  }
  return recentCache.entries;
}

/** 店名ごとに直近のカテゴリと口座をまとめ、登録の多い順に並べる */
function payeeHistory(entries, kind) {
  const found = new Map();
  for (const e of entries) {
    if (e.kind !== kind) continue;
    const seen = found.get(e.payee);
    if (seen) { seen.count++; continue; }
    const cats = e.lines.filter((l) => l.type === kind);
    const side = e.lines.find((l) => (l.type === "asset" || l.type === "liability") && (kind === "income" ? l.amount > 0 : l.amount < 0));
    // 品目で分けた支出は、カテゴリを1つに決められない
    found.set(e.payee, { payee: e.payee, category_id: cats.length === 1 ? cats[0].account_id : null, account_id: side?.account_id ?? null, count: 1 });
  }
  return [...found.values()].sort((a, b) => b.count - a.count);
}

/** 写真を長い辺 1600px までに縮め、JPEG にする。送る量とAIの読み込みを減らすため */
async function shrinkImage(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
}

/**
 * 記録の画面。existing は直す取引。opts.plan は直す予定、opts.confirm はその日が来て記録する予定。
 * 新しく入れるときに日付を先にすると、予定として入れられる。
 */
async function entryForm(existing, opts = {}) {
  const list = await accounts();
  const src = opts.plan ?? opts.confirm;
  const keep = (a, id) => a.id === Number(id);
  const expense = byType(list, "expense").filter((a) => a.origin !== "system" || a.seed_key === "unknown");
  const income = byType(list, "income");
  const isStatement = existing?.source === "statement";
  // 分割払いの回。金額と日付、支払方法は分割払いのほうで決まる
  const inst = existing?.installment ?? null;
  const locked = isStatement || !!inst;

  let kind = existing?.kind ?? src?.kind ?? opts.kind ?? "expense";
  const lines = existing?.lines ?? [];
  // 全額利息の返済では借入の行が0円なので、0円の行も振替先として拾う
  const pos = lines.find((l) => l.amount >= 0 && l.type !== "expense" && l.type !== "income") ?? lines.find((l) => l.amount > 0);
  const neg = lines.find((l) => l.amount < 0);
  // 品目ごとに分けた支出や、利息を分けた返済もあるので、金額は払った側の額にする
  const expenseLines = lines.filter((l) => l.type === "expense");
  // 分割払いの回はカードの請求に載る支払額、購入は利用額の全額。支払方法とカテゴリは分割払いのもの
  const paid = inst && inst.number > 0 ? -lines.filter((l) => l.amount < 0).reduce((s, l) => s + l.amount, 0)
    : kind === "expense" ? expenseLines.reduce((s, l) => s + l.amount, 0)
    : -lines.filter((l) => l.amount < 0).reduce((s, l) => s + l.amount, 0);
  const init = existing ? {
    amount: kind === "income" ? pos?.amount : paid,
    interest: kind === "transfer" ? expenseLines.reduce((s, l) => s + l.amount, 0) || undefined : undefined,
    date: existing.date,
    payee: existing.payee,
    memo: existing.memo,
    advance: !!existing.advance,
    from_account_id: inst ? inst.card_id : kind === "income" ? undefined : neg?.account_id,
    to_account_id: kind === "income" || kind === "transfer" ? pos?.account_id : undefined,
    category_id: inst ? inst.category_id : kind === "expense" ? expenseLines[0]?.account_id : kind === "income" ? neg?.account_id : undefined,
  } : src ? {
    amount: src.amount, date: src.date, payee: src.payee, memo: src.memo,
    from_account_id: src.from_account_id ?? undefined, to_account_id: src.to_account_id ?? undefined, category_id: src.category_id ?? undefined,
  } : { date: opts.date ?? today(), from_account_id: opts.from ?? (opts.to ? list.find((a) => a.id === opts.to)?.payment_account_id : null) ?? store.get("lastPay", null), to_account_id: opts.to };
  // 支払方法は選べるようにしたものだけ。編集中の取引で使っているものは残す
  const payWith = live(list).filter((a) => (a.type === "asset" || a.type === "liability") && (a.pay_method || keep(a, init.from_account_id)));
  // カードに入った収入(明細のキャッシュバック)を開いたときだけ、そのカードを受け取り先に残す
  const receiveTo = [...byType(list, "asset"), ...list.filter((a) => a.kind === "card" && a.id === init.to_account_id)];
  const movable = byType(list, "asset", "liability");
  // カテゴリが複数に分かれた支出は、カテゴリごとの品目として開く。名前は覚えさせない
  let items = kind === "expense" && expenseLines.length > 1 && !inst
    ? expenseLines.map((l) => ({ name: l.name, amount: l.amount, category_id: l.account_id, unclear: false, fromLines: true })) : [];

  const box = h("div", { class: "stack" });
  const render = () => {
    const seg = h("div", { class: "seg", role: "group", "aria-label": "種類" },
      [["expense", "支出"], ["income", "収入"], ["transfer", "振替"]].map(([k, label]) =>
        h("button", { type: "button", "aria-pressed": String(kind === k), onclick: () => {
          // 種類を変えても、入れた内容は残す
          init.amount = amount.value;
          for (const name of ["date", "payee", "memo"]) if (form.elements[name]) init[name] = form.elements[name].value;
          kind = k;
          items = [];
          picker.close();
          render();
        } }, label)));
    const camera = h("input", { type: "file", accept: "image/*", capture: "environment", hidden: true });
    const itemsBox = h("div", { class: "stack", hidden: true });
    const amount = moneyInput({ name: "amount", class: "amount", "data-num": "", required: true, value: init.amount, disabled: locked, "aria-label": "金額" });
    const status = statusLine();
    let busy = false;
    // AIが出したカテゴリ。保存の前に変えたら、店とカテゴリの組を覚えさせる
    let aiGuess = null;
    // カードで払う、またはカードからチャージするときは、銀行から落ちる日を添える
    let quote = null;
    let interestTouched = false;
    const payoffRow = h("button", { type: "button", class: "cell", hidden: true, onclick: () => {
      if (!quote) return;
      form.elements.amount.value = fmtNum(quote.total);
      interestTouched = false;
      fitInterest();
    } }, h("span", { class: "grow" }, "全額返済"), h("span", { class: "value" }));
    const showDue = async () => {
      const card = list.find((a) => a.id === Number(form.elements.from_account_id?.value) && a.kind === "card");
      const date = form.elements.date.value;
      if (!payRow) return;
      payRow.note.hidden = true;
      // 分割払いの購入は一度に引き落とされないので、引き落とし予定は回ごとに分割払いの画面で出す
      if (!card || !date || inst?.number === 0) return;
      // 保存してある取引は請求月が決まっているので、利用日ではなく請求月から出す(分割払いの回など)
      const saved = existing?.billing_month && card.id === init.from_account_id && date === init.date;
      try {
        const d = await api("GET", `/api/accounts/${card.id}/due?date=${date}${saved ? `&month=${existing.billing_month}` : ""}`);
        if (!d.date || form.elements.from_account_id.value !== String(card.id) || form.elements.date.value !== date) return;
        const bank = list.find((a) => a.id === d.payment_account_id);
        payRow.note.textContent = `${dayLabel(d.date)}に${bank ? `${bank.name}から` : ""}引き落とし`;
        payRow.note.hidden = false;
      } catch { /* 出せなくても記録はできる */ }
    };
    // 先の日付で新しく入れるときは、予定にしてその日に確かめられる
    const planToggle = !existing && !src
      ? toggle("予定として登録する（当日に確認）", h("input", { type: "checkbox", name: "as_plan", checked: true })) : null;
    const showPlan = () => {
      if (planToggle) planToggle.hidden = !(form.elements.date.value > today()) || installmentCount() > 1;
    };
    // カードで払う新しい支出は、支払回数を選んで分割払いにできる
    const COUNTS = Array.from({ length: 35 }, (_, i) => i + 2);
    const countRow = kind === "expense" && !existing && !src
      ? field("支払回数", h("select", { name: "installment_count", onchange: () => { showCount(); showPlan(); } },
        h("option", { value: "1" }, "1回払い"), COUNTS.map((n) => h("option", { value: n }, `${n}回`)))) : null;
    const feeRow = countRow ? field("分割手数料", moneyInput({ name: "installment_fee", "data-num": "", placeholder: "0" })) : null;
    const installmentCount = () => (countRow && !countRow.hidden ? Number(form.elements.installment_count.value) : 1);
    const showCount = () => {
      if (!countRow) return;
      const card = list.find((a) => a.id === Number(form.elements.from_account_id.value) && a.kind === "card");
      countRow.hidden = !card;
      feeRow.hidden = installmentCount() <= 1;
    };
    // 支払方法がカードで、カテゴリが1つの支出は、あとから分割にできる
    const canSplit = existing && kind === "expense" && !inst && !existing.advance && expenseLines.length === 1
      && list.find((a) => a.id === init.from_account_id)?.kind === "card";
    // 二重に記録した取引は、あとから1件にまとめられる。分割払いの回はまとめない
    const canMerge = existing && !inst && ["expense", "income", "transfer"].includes(existing.kind);
    // 選択の行。店名からカテゴリを推定したときは印を付け、手で選んだあとは上書きしない
    const fresh = !existing && !src;
    let autoTag = "";
    let guessing = null;
    const accountMark = (o) => badge(list.find((a) => a.id === Number(o.value))?.kind ?? "bank");
    const advance = () => { const row = nextRow(); if (row) picker.open(row); };
    const catRow = kind === "transfer" ? null : selectRow("カテゴリ",
      categorySelect({ name: "category_id" }, kind === "expense" ? expense : income, kind, init.category_id, "未選択"),
      { grid: true, mark: (o) => badge(o.textContent), tag: () => autoTag, disabled: !!inst, onpick: () => { autoTag = ""; catRow.paint(); if (fresh) advance(); } });
    const sideRow = (title, name, opts, disabled) => selectRow(title, h("select", { name, "data-num": "" }, opts), { mark: accountMark, disabled, onpick: () => { if (fresh) advance(); } });
    const payRow = kind === "expense" ? sideRow("支払方法", "from_account_id", sideOptions(payWith, init.from_account_id, "未選択"), locked)
      : kind === "transfer" ? sideRow("振替元", "from_account_id", sideOptions(movable, init.from_account_id, "未選択")) : null;
    const toRow = kind === "income" ? sideRow("入金先", "to_account_id", options(receiveTo, init.to_account_id, "未選択"))
      : kind === "transfer" ? sideRow("振替先", "to_account_id", sideOptions(movable, init.to_account_id, "未選択")) : null;
    toRow?.control.addEventListener("change", () => showInterest());
    const required = [catRow, payRow, toRow].filter(Boolean);
    const nextRow = () => required.find((r) => !r.el.hidden && !r.button.disabled && !r.control.value && !(r === catRow && guessing));
    if (fresh) {
      amount.hasNext = () => !!nextRow();
      amount.addEventListener("keypad-ok", advance);
    }

    const payeeLabel = kind === "income" ? "収入元・内容" : "店名・内容";
    const payee = kind === "transfer" ? null : h("input", { name: "payee", value: init.payee, autocomplete: "off", enterkeyhint: "done" });
    let history = [];
    const setAuto = (id, tag) => {
      const select = catRow.control;
      if (![...select.options].some((o) => o.value === String(id))) return false;
      select.value = String(id);
      autoTag = tag;
      catRow.paint();
      keypad.label();
      return true;
    };
    const canGuess = () => fresh && catRow && !items.length && (!catRow.control.value || autoTag);
    // 店名を入れ終えたら、前回の記録かAIからカテゴリを選んでおく
    const guessCategory = () => {
      const name = payee?.value.trim();
      if (!name || !canGuess()) return guessing;
      const known = history.find((p) => p.payee === name && p.category_id);
      if (known && setAuto(known.category_id, "前回")) return null;
      if (kind !== "expense") return null;
      const run = (async () => {
        catRow.el.classList.add("guessing");
        try {
          const guess = await api("POST", "/api/classify/one", { payee: name });
          if (guessing !== run || payee.value.trim() !== name || !guess.category_id || !canGuess()) return;
          const select = catRow.control;
          if (![...select.options].some((o) => o.value === String(guess.category_id))) {
            select.insertBefore(h("option", { value: guess.category_id }, guess.category_name), select.lastElementChild);
          }
          setAuto(guess.category_id, "AI");
          aiGuess = guess.category_id;
        } catch { /* 推定できなければ手で選ぶ */ } finally {
          if (guessing === run) { guessing = null; catRow.el.classList.remove("guessing"); }
        }
      })();
      guessing = run;
      return run;
    };
    // 候補を押すと、店名と一緒に前回のカテゴリと口座も入る
    const chips = h("div", { class: "payee-chips", hidden: true, "data-keep-keypad": "" });
    const usePayee = (p) => {
      payee.value = p.payee;
      if (p.category_id && canGuess()) setAuto(p.category_id, "前回"); else guessCategory();
      const row = payRow ?? toRow;
      if (p.account_id && [...row.control.options].some((o) => o.value === String(p.account_id))) {
        row.control.value = String(p.account_id);
        row.control.dispatchEvent(new Event("change"));
      }
      keypad.label();
      showChips();
    };
    const showChips = () => {
      const q = payee.value.trim();
      const exact = history.some((p) => p.payee === q);
      const hits = history.filter((p) => !q || exact || p.payee.includes(q)).slice(0, 12);
      fill(chips, hits.map((p) => h("button", { type: "button", "aria-pressed": String(p.payee === q), onpointerdown: (ev) => ev.preventDefault(), onclick: () => usePayee(p) }, p.payee)));
      chips.hidden = !hits.length;
    };
    if (payee && fresh) {
      payee.addEventListener("input", showChips);
      payee.addEventListener("change", guessCategory);
      payee.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && !ev.isComposing) { ev.preventDefault(); payee.blur(); } });
      const useHistory = () => { history = payeeHistory(recentCache.entries, kind); showChips(); };
      if (recentCache) useHistory();
      recentPayees().then(useHistory).catch(() => { /* 候補がなくても登録できる */ });
    }

    const day = dateRow(h("input", { name: "date", type: "date", value: init.date }), locked);
    const form = h("form", { id: "entry-form" },
      amountField(amount, kind === "expense" && !existing
        ? h("button", { type: "button", class: "icon", "aria-label": "レシートを読み取る", onclick: () => camera.click() }, icon(CAMERA)) : null),
      status.el,
      group(
        payee ? field(payeeLabel, payee) : null,
        payee ? chips : null,
        catRow?.el,
        payRow?.el,
        toRow?.el,
        kind === "transfer" ? field("うち利息・手数料", moneyInput({ name: "interest", "data-num": "", value: init.interest, oninput: () => { interestTouched = true; } })) : null,
        kind === "transfer" ? payoffRow : null,
        day.el,
        planToggle,
        countRow,
        feeRow),
      group(
        inst ? cell({ href: `#/installment/${inst.id}` }, h("span", { class: "grow" }, "分割払い"), h("span", { class: "value" }, inst.number ? `${inst.number}/${inst.count}回` : `${inst.count}回払いで購入`)) : null,
        field("メモ", h("input", { name: "memo", value: init.memo }))),
      kind === "expense" ? itemsBox : null,
      kind === "expense" ? h("details", { class: "more", open: init.advance || undefined },
        h("summary", {}, "その他"),
        group(
          inst ? null : toggle("立て替え払い", h("input", { type: "checkbox", name: "advance", checked: init.advance })),
          !existing && !src ? toggle("来月から毎月繰り返す", h("input", { type: "checkbox", name: "repeat" })) : null,
          canSplit ? cell({ href: `#/entry/${existing.id}/split` }, h("span", { class: "grow" }, "あとから分割")) : null,
          canMerge ? cell({ href: `#/entry/${existing.id}/merge` }, h("span", { class: "grow" }, "他の取引と統合")) : null)) : null,
      kind !== "expense" && canMerge ? group(cell({ href: `#/entry/${existing.id}/merge` }, h("span", { class: "grow" }, "他の取引と統合"))) : null,
      kind !== "expense" && !existing && !src ? h("details", { class: "more" },
        h("summary", {}, "その他"),
        group(toggle("来月から毎月繰り返す", h("input", { type: "checkbox", name: "repeat" })))) : null,
      existing ? group(h("button", { type: "button", class: "cell danger", onclick: remove }, inst ? "分割払いを解除する" : "削除")) : null,
      src ? group(h("button", { type: "button", class: "cell danger", onclick: dropPlan }, "予定を削除")) : null);

    const setBusy = (value) => {
      busy = value;
      form.setAttribute("aria-busy", value ? "true" : "false");
      const button = box.querySelector('button[form="entry-form"]');
      if (button) button.disabled = value;
    };

    // 借入への返済のときだけ、利息を分けて入れられる
    const showInterest = () => {
      const input = form.elements.interest;
      if (!input) return;
      const to = list.find((a) => a.id === Number(form.elements.to_account_id.value));
      const loan = to?.kind === "loan" || to?.kind === "bnpl";
      input.closest("label").hidden = !loan;
      if (!loan) input.value = "";
      showPayoff();
    };
    // 返済日のない借入は、その日までの利息を入れ、全額で返すときの額を添える
    const showPayoff = async () => {
      payoffRow.hidden = true;
      quote = null;
      const to = list.find((a) => a.id === Number(form.elements.to_account_id?.value));
      const date = form.elements.date.value;
      if ((to?.kind !== "loan" && to?.kind !== "bnpl") || to.payment_day || !date) return;
      try {
        const q = await api("GET", `/api/accounts/${to.id}/payoff?date=${date}`);
        if (form.elements.to_account_id.value !== String(to.id) || form.elements.date.value !== date) return;
        quote = q;
        payoffRow.querySelector(".value").textContent = q.interest ? `${yen(q.total)}（利息 ${yen(q.interest)}）` : yen(q.total);
        payoffRow.hidden = q.total <= 0;
        fitInterest();
      } catch { /* 出せなくても記録はできる */ }
    };
    // 利息は返す額から先に充てる。手で直したら触らない
    const fitInterest = () => {
      if (!quote || interestTouched || existing) return;
      const paying = parseNum(form.elements.amount.value || 0);
      const v = paying ? Math.min(quote.interest, paying) : quote.interest;
      form.elements.interest.value = v ? fmtNum(v) : "";
    };

    const showItems = () => {
      catRow.el.hidden = items.length > 0;
      itemsBox.hidden = items.length === 0;
      if (items.length === 0) { fill(itemsBox); return; }
      const sum = items.reduce((s, i) => s + i.amount, 0);
      const total = parseNum(form.elements.amount.value || 0);
      fill(itemsBox,
        h("span", { class: "section-head", style: "padding:6px 4px 0" }, "品目"),
        h("div", { class: "group" }, items.map((it, n) => h("div", { class: "item" },
          it.unclear ? h("span", { class: "question" }, `「${it.name}」のカテゴリを選択してください`) : null,
          h("div", { class: "row" },
            h("input", { class: "item-name grow", value: it.name, placeholder: "品目", "aria-label": "品目名", enterkeyhint: "done", onchange: (ev) => {
              it.name = ev.target.value.trim();
            } }),
            moneyInput({ class: "item-amount", value: it.amount, "aria-label": `${it.name}の金額`, onchange: (ev) => {
              it.amount = parseNum(ev.target.value) || 0;
              showItems();
            } }),
            h("button", { type: "button", class: "icon", "aria-label": `${it.name}を削除`, onclick: () => {
              items.splice(n, 1);
              showItems();
            } }, icon("M6 6l12 12M18 6 6 18"))),
          categorySelect({ "aria-label": `${it.name}のカテゴリ`, required: true, onchange: (ev) => {
            if (ev.target.value && ev.target.value !== NEW_CATEGORY) { it.category_id = Number(ev.target.value); it.unclear = false; }
          } }, expense, "expense", it.category_id, it.category_id ? null : "選択してください"))),
          h("button", { type: "button", class: "item-add", onclick: () => {
            const left = total - items.reduce((s, i) => s + i.amount, 0);
            items.push({ name: "", amount: left > 0 ? left : 0, category_id: null, unclear: false });
            showItems();
            itemsBox.querySelectorAll(".item-name")[items.length - 1]?.focus();
          } }, "品目を追加")),
        ...(sum !== total ? [h("p", { class: "footnote neg", style: "margin:0;padding:0 4px" }, `品目の合計（${yen(sum)}）が入力金額と${yen(Math.abs(total - sum))}合いません`)] : []));
    };

    camera.addEventListener("change", async () => {
      const file = camera.files[0];
      if (!file) return;
      setBusy(true);
      status.show("レシートを読み取り、カテゴリを判定しています…");
      try {
        const body = new FormData();
        body.append("image", await shrinkImage(file), "receipt.jpg");
        const res = await fetch("/api/receipts/read", { method: "POST", body });
        const r = await res.json();
        if (!res.ok) throw new Error(r.error ?? `エラーが発生しました（${res.status}）`);
        items = r.items.map((i) => ({ name: i.name, amount: i.amount, category_id: i.category_id, unclear: i.unclear }));
        const sum = items.reduce((s, i) => s + i.amount, 0);
        const total = r.total ?? sum;
        // 値引きや端数で合計と合わない分は、いちばん大きい品目のカテゴリに寄せた行にする
        if (items.length && sum !== total) {
          const big = items.reduce((a, b) => (b.amount > a.amount ? b : a));
          items.push({ name: "差額調整（値引き・端数など）", amount: total - sum, category_id: big.category_id, unclear: false });
        }
        form.elements.amount.value = total ? fmtNum(total) : "";
        if (r.date) { form.elements.date.value = r.date; form.elements.date.dispatchEvent(new Event("change")); }
        if (r.store) form.elements.payee.value = r.store;
        showItems();
        const unclear = items.filter((i) => i.unclear).length;
        setBusy(false);
        status.show(unclear
          ? `読み取りました。確認が必要な品目が${unclear}件あります。カテゴリを確認してください。`
          : "読み取りました。品目のカテゴリを確認してください。", false);
      } catch (e) {
        setBusy(false);
        status.clear();
        toast(e.message);
      }
      camera.value = "";
    });
    form.elements.amount.addEventListener("input", () => { if (items.length) showItems(); fitInterest(); });

    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (busy) return;
      const data = { kind, ...formData(form) };
      if (data.category_id === NEW_CATEGORY) delete data.category_id;
      const repeat = data.repeat;
      delete data.repeat;
      const count = installmentCount();
      delete data.installment_count;
      delete data.installment_fee;
      if (count > 1) {
        data.installment_count = count;
        const fee = parseNum(form.elements.installment_fee.value || 0);
        if (fee) data.installment_fee = fee;
      }
      const asPlan = !!opts.plan || (!planToggle?.hidden && data.as_plan && count <= 1);
      delete data.as_plan;
      if (items.length) {
        data.items = items.map(({ name, amount, category_id, fromLines }) => ({ name: fromLines ? undefined : name, amount, category_id }));
        delete data.category_id;
      }
      // カテゴリの推定が終わる前に保存を押したときは、終わるのを待ってそのまま保存する
      let guessed = false;
      if (fresh && kind === "expense" && !items.length && !data.category_id && data.payee) {
        setBusy(true);
        status.show("カテゴリを判定しています…");
        await (guessing ?? guessCategory());
        setBusy(false);
        status.clear();
        if (catRow.control.value) { data.category_id = Number(catRow.control.value); guessed = true; }
      }
      const missing = required.find((r) => !r.el.hidden && !r.control.value);
      if (missing) {
        if (missing.button.getAttribute("aria-expanded") !== "true") picker.open(missing);
        return;
      }
      try {
        if (asPlan) {
          // 予定は品目に分けず、カテゴリ1つで持つ
          if (data.items) { data.category_id = data.items[0]?.category_id; delete data.items; }
          toast(opts.plan ? "保存しました" : "予定に登録しました");
          saveAhead(() => api(opts.plan ? "PUT" : "POST", opts.plan ? `/api/planned/${opts.plan.id}` : "/api/planned", data),
            () => goBack(opts.plan ? "#/plan" : "#/"));
        } else if (existing) {
          toast("保存しました");
          saveAhead(() => api("PUT", `/api/entries/${existing.id}`, data), () => goBack("#/list"));
        } else {
          if (opts.confirm) data.planned_id = opts.confirm.id;
          if (aiGuess && data.category_id && data.category_id !== aiGuess) data.learn = true;
          if (data.from_account_id) store.set("lastPay", data.from_account_id);
          const told = (r) => {
            recentCache = null;
            const cat = list.find((a) => a.id === r.category_id);
            toast(r.installment_id ? `${count}回の分割払いにしました` : cat && guessed ? `「${cat.name}」として記録しました` : "記録しました");
          };
          // 繰り返しも作るときは2つ目の送信で失敗すると記録が重なるので、待ってから戻る
          if (!repeat) { saveAhead(() => api("POST", "/api/entries", data), () => goBack("#/"), told); return; }
          setBusy(true);
          status.show("保存しています…");
          const r = await api("POST", "/api/entries", data);
          {
            // 今回の分は記録したので、繰り返しは翌月の同じ日から始める
            const day = Number(data.date.slice(8, 10));
            const next = addMonths(data.date.slice(0, 7), 1);
            const last = new Date(Date.UTC(Number(next.slice(0, 4)), Number(next.slice(5, 7)), 0)).getUTCDate();
            await api("POST", "/api/recurring", {
              kind, amount: data.amount, every: "month", day, first_date: `${next}-${String(Math.min(day, last)).padStart(2, "0")}`,
              from_account_id: data.from_account_id, to_account_id: data.to_account_id,
              category_id: data.category_id ?? r.category_id, payee: data.payee ?? "", memo: data.memo ?? "",
            });
          }
          told(r);
          goBack("#/");
        }
      } catch (e) {
        setBusy(false);
        status.clear();
        toast(e.message);
      }
    });
    const titles = { expense: "支出", income: "収入", transfer: "振替" };
    fill(box,
      sheetBar(existing || src ? (src ? `${titles[kind]}の予定` : inst ? (inst.number > 0 ? "分割払いの回" : "分割払いで購入") : titles[kind]) : seg,
        { form: "entry-form", back: existing ? "#/list" : opts.plan ? "#/plan" : "#/", save: opts.confirm ? "記録" : undefined }),
      camera,
      isStatement && !inst ? h("p", { class: "footnote", style: "margin:0;padding:0 4px" }, "カード明細から取り込んだ取引のため、日付・金額・支払方法は変更できません。") : null,
      form);
    showInterest();
    form.elements.from_account_id?.addEventListener("change", showDue);
    form.elements.from_account_id?.addEventListener("change", () => { showCount(); showPlan(); });
    showCount();
    form.elements.date.addEventListener("change", showDue);
    form.elements.date.addEventListener("change", showPlan);
    form.elements.date.addEventListener("change", showPayoff);
    showDue();
    showPlan();
    if (items.length) showItems();
    if (!existing) setTimeout(() => amount.focus({ preventScroll: true }), 0);
  };
  async function remove() {
    // 分割払いの回だけを消すと毎日の記録で作り直すので、分割払いごとやめる
    if (inst) {
      if (!confirm("この分割払いを解除しますか？明細と未照合の回の記録も削除されます。")) return;
      toast("分割払いを解除しました");
      saveAhead(() => api("DELETE", `/api/installments/${inst.id}`), () => { location.hash = "#/list"; });
      return;
    }
    if (!confirm("この取引を削除しますか？")) return;
    toast("削除しました");
    saveAhead(() => api("DELETE", `/api/entries/${existing.id}`), () => { location.hash = "#/list"; });
  }
  async function dropPlan() {
    if (!confirm("この予定を削除しますか？")) return;
    toast("予定を削除しました");
    saveAhead(() => api("DELETE", `/api/planned/${src.id}`), () => goBack(opts.plan ? "#/plan" : "#/"));
  }
  render();
  return box;
}

async function newEntry(params) {
  // ホームの「確かめる」から来たときは、予定の中身を入れた状態で開く
  const id = params?.get("planned");
  if (id) return entryForm(null, { confirm: await api("GET", `/api/planned/${id}`) });
  // カレンダーで日をダブルタップしたときは、その日付で開く
  const date = params?.get("date");
  let opts = /^\d{4}-\d{2}-\d{2}$/.test(date ?? "") ? { date } : {};
  // 予定タブの「一度きりの予定を追加」から来たときは、翌日の予定として開く
  if (params?.get("plan") === "1" && !opts.date) {
    const next = new Date(Date.parse(`${today()}T00:00:00Z`) + 86400e3).toISOString().slice(0, 10);
    opts = { date: next };
  }
  // 借入の画面の「借りる」「返す」からは、振替で借入を入れた状態で開く
  if (params?.get("kind") === "transfer") Object.assign(opts, { kind: "transfer", from: Number(params.get("from")) || undefined, to: Number(params.get("to")) || undefined });
  return entryForm(null, opts);
}

async function editPlanned(id) {
  return entryForm(null, { plan: await api("GET", `/api/planned/${id}`) });
}

async function editEntry(id) {
  const e = await api("GET", `/api/entries/${id}`);
  const out = [];
  if (["expense", "income", "transfer"].includes(e.kind)) out.push(await entryForm(e));
  else {
    out.push(sheetBar("取引", { back: "#/list" }),
      h("span", { class: "section-head" }, `${dayLabel(e.date)}　${e.payee}`),
      group(e.lines.map((l) => cell({}, h("span", { class: "grow" }, l.name), h("span", { class: "value" }, num(l.amount))))),
      group(h("button", { type: "button", class: "cell danger", onclick: async () => {
        if (!confirm("この取引を削除しますか？")) return;
        await api("DELETE", `/api/entries/${id}`);
        location.hash = "#/list";
      } }, "削除")));
  }
  if (e.advance) out.push(await recoveryCard(e));
  return out;
}

// ---- 分割払い ----

// 明細から取り込んだ37回以上の分割も、その回数のまま選べるようにする
const COUNT_OPTIONS = (selected) => Array.from({ length: Math.max(36, selected ?? 0) - 1 }, (_, i) => i + 2)
  .map((n) => h("option", { value: n, selected: n === selected }, `${n}回`));

/** 二重に記録した取引を1件にまとめる。明細から取り込んだほうを残す */
async function mergeView(id) {
  const [e, candidates] = await Promise.all([api("GET", `/api/entries/${id}`), api("GET", `/api/entries/${id}/merge-candidates`)]);
  const pick = async (other) => {
    const keepOther = other.from_statement && !e.statement_key;
    if (!confirm(`${keepOther ? "明細から取り込んだ取引を残し、この取引を" : "この取引を残し、選択した取引を"}削除しますか？メモや立て替えの回収記録は残す取引に引き継がれます。`)) return;
    try {
      const { id: kept } = await api("POST", `/api/entries/${id}/merge`, { with: other.id });
      toast("統合しました");
      location.hash = `#/entry/${kept}`;
    } catch (err) { toast(err.message); }
  };
  return [
    sheetBar("他の取引と統合", { back: `#/entry/${id}` }),
    h("span", { class: "section-head" }, `${dayLabel(e.date)}　${e.payee || "（内容なし）"}　${num(entryAmount(e))}円`),
    candidates.length === 0 ? h("p", { class: "empty" }, `前後${45}日に同じ金額の取引はありません`)
      : h("div", { class: "group" }, candidates.map((x) => cell({ class: "tall", role: "button", tabindex: "0", onclick: () => pick(x) },
        h("div", { class: "grow" }, h("span", {}, x.payee || "（内容なし）"),
          h("span", { class: "detail" }, [dayLabel(x.date), x.paid_with, x.from_statement ? "明細" : x.provisional ? "仮" : "手入力"].filter(Boolean).join("　"))),
        h("span", { class: "value" }, num(x.amount))))),
  ];
}

/** 明細の取引と同じカード、同じ金額の手入力が近い日にある組。統合するか、別の取引として残す */
async function duplicatesView() {
  const pairs = await api("GET", "/api/duplicates");
  const merge = async (p) => {
    if (!confirm(`明細の「${p.statement.payee}」を残し、手入力の「${p.manual.payee}」を削除しますか？`)) return;
    try {
      await api("POST", `/api/entries/${p.manual.id}/merge`, { with: p.statement.id });
      toast("統合しました");
      route();
    } catch (err) { toast(err.message); }
  };
  const keepBoth = async (p) => {
    try {
      await api("POST", "/api/duplicates/dismiss", { a: p.statement.id, b: p.manual.id });
      toast("別の取引として残しました");
      route();
    } catch (err) { toast(err.message); }
  };
  return [
    subBar("重複の確認", { back: "#/" }),
    pairs.length === 0 ? h("p", { class: "empty" }, "重複の可能性がある取引はありません") : pairs.map((p) => h("div", { class: "group" },
      cell({ href: `#/entry/${p.statement.id}`, class: "tall" },
        h("div", { class: "grow" }, h("span", {}, p.statement.payee || "（内容なし）"), h("span", { class: "detail" }, `${dayLabel(p.statement.date)}　${p.account_name}　明細`)),
        h("span", { class: "amount" }, num(p.amount))),
      cell({ href: `#/entry/${p.manual.id}`, class: "tall" },
        h("div", { class: "grow" }, h("span", {}, p.manual.payee || "（内容なし）"), h("span", { class: "detail" }, `${dayLabel(p.manual.date)}　${p.account_name}　${p.manual.provisional ? "仮" : "手入力"}`)),
        h("span", { class: "amount" }, num(p.amount))),
      h("button", { type: "button", class: "cell", onclick: () => merge(p) }, "統合する"),
      h("button", { type: "button", class: "cell", onclick: () => keepBoth(p) }, "別の取引として残す"))),
  ];
}

/** あとから分割。カードで払った支出を分割払いにする */
async function splitForm(id) {
  const e = await api("GET", `/api/entries/${id}`);
  const form = h("form", { id: "split-form" },
    h("span", { class: "section-head" }, `${dayLabel(e.date)}　${e.payee}　${num(entryAmount(e))}円`),
    group(
      field("支払回数", h("select", { name: "count", required: true }, COUNT_OPTIONS(3))),
      field("分割手数料", moneyInput({ name: "fee", "data-num": "", placeholder: "0" })),
      field("1回目の請求月", h("input", { name: "first_month", type: "month", value: e.billing_month ?? "", required: true }))));
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const d = formData(form);
    try {
      await api("POST", `/api/entries/${id}/installment`, { count: Number(d.count), fee: d.fee ?? 0, first_month: d.first_month });
      toast(`${d.count}回の分割払いにしました`);
      goBack(`#/entry/${id}`);
    } catch (err) { toast(err.message); }
  });
  return [sheetBar("あとから分割", { form: "split-form", back: `#/entry/${id}` }), form];
}

async function installmentView(id) {
  const [p, list] = await Promise.all([api("GET", `/api/installments/${id}`), accounts()]);
  const expense = byType(list, "expense").filter((a) => a.origin !== "system" || a.seed_key === "unknown" || a.id === p.category_id);
  const fee = Math.max(0, p.first_payment + p.payment * (p.count - 1) - p.principal);
  const form = h("form", { id: "installment-form" },
    group(
      field("店名・内容", h("input", { name: "payee", value: p.payee, autocomplete: "off" })),
      field("カテゴリ", categorySelect({ name: "category_id", required: true }, expense, "expense", p.category_id)),
      field("支払回数", h("select", { name: "count", required: true }, COUNT_OPTIONS(p.count))),
      field("分割手数料", moneyInput({ name: "fee", "data-num": "", value: fee, placeholder: "0" })),
      cell({}, h("span", { class: "grow" }, "利用額"), h("span", { class: "value" }, num(p.principal))),
      cell({}, h("span", { class: "grow" }, "利用日"), h("span", { class: "value" }, dayLabel(p.purchase_date))),
      cell({}, h("span", { class: "grow" }, "カード"), h("span", { class: "value" }, list.find((a) => a.id === p.card_id)?.name ?? ""))),
    h("span", { class: "section-head" }, "支払い予定・履歴"),
    group(p.payments.map((x) => cell({ href: x.entry_id ? `#/entry/${x.entry_id}` : undefined, class: "tall" },
      h("div", { class: "grow" },
        h("span", {}, `${monthTitle(x.month)}の請求　${x.number}/${p.count}回`),
        h("span", { class: "detail" }, x.confirmed ? "明細で確認" : x.entry_id ? "記録済み" : "")),
      h("span", { class: "amount" }, minus(x.amount))))),
    group(h("button", { type: "button", class: "cell danger", onclick: async () => {
      if (!confirm("この分割払いを解除しますか？明細と未照合の回の記録も削除されます。")) return;
      try {
        await api("DELETE", `/api/installments/${p.id}`);
        toast("分割払いを解除しました");
        goBack("#/plan");
      } catch (err) { toast(err.message); }
    } }, "分割払いを解除する")));
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const d = formData(form);
    if (d.category_id === NEW_CATEGORY) delete d.category_id;
    const body = { payee: d.payee ?? "", category_id: d.category_id };
    const newFee = d.fee ?? 0;
    // 回数か手数料を変えたときだけ支払額を割り直す。明細に合わせた額はそのままにする
    if (Number(d.count) !== p.count || newFee !== fee) Object.assign(body, { count: Number(d.count), fee: newFee });
    toast("保存しました");
    saveAhead(() => api("PUT", `/api/installments/${p.id}`, body), () => goBack("#/plan"));
  });
  return [sheetBar("分割払い", { form: "installment-form", back: "#/plan" }), form];
}

async function recoveryCard(e) {
  const list = await accounts();
  const total = e.lines.filter((l) => l.type === "expense").reduce((s, l) => s + l.amount, 0);
  const got = e.recoveries.reduce((s, r) => s + r.lines.filter((l) => l.type === "asset").reduce((x, l) => x + l.amount, 0), 0);
  const form = h("form", {},
    group(
      field("回収金額", moneyInput({ name: "amount", "data-num": "", required: true, placeholder: "0" })),
      field("入金先", h("select", { name: "account_id", "data-num": "", required: true }, options(byType(list, "asset"), store.get("lastRecv", null), "選択してください"))),
      field("日付", h("input", { name: "date", type: "date", value: today() })),
      field("相手", h("input", { name: "counterparty", placeholder: "任意" }))),
    h("div", { class: "buttons" },
      h("button", { type: "submit" }, "回収を記録"),
      h("button", { type: "button", class: "plain", onclick: async () => {
        await api("POST", `/api/entries/${e.id}/settle`, { settled: !e.settled });
        toast(e.settled ? "未精算に戻しました" : "精算済みにしました");
        route();
      } }, e.settled ? "未精算に戻す" : "精算済みにする")));
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const data = formData(form);
    store.set("lastRecv", data.account_id);
    toast("回収を記録しました");
    saveAhead(() => api("POST", `/api/entries/${e.id}/recoveries`, data), () => goBack("#/list"));
  });
  return [
    h("span", { class: "section-head" }, "立て替え"),
    group(
      cell({}, h("span", { class: "grow" }, "総額"), h("span", { class: "value" }, num(total))),
      e.recoveries.map((r) => cell({}, h("span", { class: "grow sub" }, `${dayLabel(r.date)} ${r.counterparty ?? ""}`),
        h("span", { class: "value" }, num(r.lines.filter((l) => l.type === "asset").reduce((s, l) => s + l.amount, 0))))),
      cell({}, h("b", { class: "grow" }, "未回収"), h("b", {}, num(total - got)))),
    form,
  ];
}

// ---- 一覧 ----

/** 明細の店名は全角英数や半角カナのまま届くので、表示のときだけ揃える(記録は変えない) */
const shownName = (s) => (s ? s.normalize("NFKC") : s);
/** 口座名や「三井住友ゴールド 引き落とし」のような題を、語の切れ目でだけ折り返す。
 *  Safari は word-break: auto-phrase に対応していないので、Intl.Segmenter で語に分ける。1字の語は次の語につなげる */
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("ja", { granularity: "word" }) : null;
const phrase = (s) => {
  if (!s || !segmenter) return s;
  // 1つの span にまとめる。親が縦並びの flex でも、語ごとの行に分かれないようにする
  return h("span", {}, s.split(" ").flatMap((t, i) => {
    const words = [];
    let carry = "";
    for (const { segment } of segmenter.segment(t)) {
      carry += segment;
      if ([...carry].length > 1) { words.push(carry); carry = ""; }
    }
    if (carry) words.length ? (words[words.length - 1] += carry) : words.push(carry);
    return [i ? " " : "", ...words.flatMap((w, j) => [j ? h("wbr") : "", h("span", { class: "ph" }, w)])];
  }));
};

function describeEntry(e) {
  const pos = e.lines.filter((l) => l.amount > 0);
  const neg = e.lines.filter((l) => l.amount < 0);
  const cats = e.lines.filter((l) => l.type === "expense" || l.type === "income");
  if (e.kind === "expense") return `${pos.filter((l) => l.type === "expense").map((l) => l.name).join("・")}　${neg.map((l) => l.name).join("・")}`;
  if (e.kind === "income") return `${neg.map((l) => l.name).join("・")}　${pos.map((l) => l.name).join("・")}`;
  if (e.kind === "recovery") return `回収　${pos.map((l) => l.name).join("・")}`;
  if (cats.length) return cats.map((l) => l.name).join("・");
  return `${neg.map((l) => l.name).join("・")} → ${pos.map((l) => l.name).join("・")}`;
}

function entryAmount(e) {
  const cat = e.lines.filter((l) => l.type === "expense" || l.type === "income");
  // 利息を分けた返済は、元金と利息を合わせた払った額を出す
  if (cat.length && e.kind !== "transfer") return Math.abs(cat.reduce((s, l) => s + l.amount, 0));
  return e.lines.filter((l) => l.amount > 0).reduce((s, l) => s + l.amount, 0);
}

async function list(params) {
  if (params.get("unsure")) return reviewCategories();
  // 一覧のタブはカレンダーで開く。検索や確かめる項目から来たときはリストにする
  const asList = params.get("view") === "list" || params.get("q") || params.get("provisional") || params.get("unsure") || params.get("category");
  if (!asList) return calendarView(params);
  const month = params.get("month") ?? thisMonth();
  const scope = params.get("scope") === "all" ? "all" : "month";
  const qs = new URLSearchParams();
  if (params.get("provisional")) qs.set("provisional", "1");
  else if (scope !== "all") qs.set("month", month);
  if (params.get("q")) qs.set("q", params.get("q"));
  // 集計から来たときは、その月のそのカテゴリの取引だけを出す
  if (params.get("category")) qs.set("account_id", params.get("category"));
  qs.set("paged", "1");
  qs.set("limit", "50");
  const first = await api("GET", `/api/entries?${qs}`);
  // 開始残高は資産の開始残高の画面で扱い、一覧には出さない
  const accept = (e) => e.kind !== "opening"
    && (!params.get("unsure") || (e.kind === "expense" && ["ai", "keyword", "none"].includes(e.category_source)));
  let entries = first.entries.filter(accept);
  let cursor = first.next_cursor;
  let loading = false;

  const listUrl = (nextScope, qVal) => {
    const u = new URLSearchParams({ view: "list", month });
    if (nextScope === "all") u.set("scope", "all");
    if (params.get("provisional")) u.set("provisional", "1");
    if (qVal) u.set("q", qVal);
    return `#/list?${u}`;
  };
  const search = h("form", { role: "search" }, h("input", { name: "q", type: "search", placeholder: "店名・メモで検索", value: params.get("q") ?? "" }));
  search.addEventListener("submit", (ev) => {
    ev.preventDefault();
    location.hash = listUrl(scope, search.elements.q.value.trim());
  });
  const scopeChips = !params.get("provisional") && !params.get("category") ? h("div", { class: "scope-chips", role: "group", "aria-label": "検索対象" },
    h("button", { type: "button", class: "chip", "aria-pressed": String(scope === "month"), onclick: () => { location.hash = listUrl("month", search.elements.q.value.trim()); } }, `この月（${Number(month.slice(5))}月）`),
    h("button", { type: "button", class: "chip", "aria-pressed": String(scope === "all"), onclick: () => { location.hash = listUrl("all", search.elements.q.value.trim()); } }, "全期間")) : null;

  const body = h("div", { class: "stack" });
  const draw = () => {
    const groups = Map.groupBy(entries, (e) => e.date);
    const rows = entries.length === 0 ? [h("p", { class: "empty" }, "取引はありません")] : [...groups].map(([d, es]) => [
      dayHead(d),
      // 画面の外にある大きなグループは、ブラウザに描画を省かせる
      h("div", { class: "group list-group" }, es.map(entryCell)),
    ]);
    fill(body, ...rows, cursor ? h("button", { type: "button", class: "plain wide", onclick: loadMore }, "もっと見る") : null);
  };
  async function loadMore(ev) {
    if (!cursor || loading) return;
    loading = true;
    const button = ev?.currentTarget;
    if (button) { button.disabled = true; button.textContent = "読み込み中…"; }
    try {
      const next = await api("GET", `/api/entries?${qs}&cursor=${encodeURIComponent(cursor)}`);
      const seen = new Set(entries.map((e) => e.id));
      for (const e of next.entries) if (accept(e) && !seen.has(e.id)) { seen.add(e.id); entries.push(e); }
      cursor = next.next_cursor;
      draw();
    } catch (e) {
      if (button) { button.disabled = false; button.textContent = "もっと見る"; }
      toast(e.message);
    } finally {
      loading = false;
    }
  }
  draw();

  if (params.get("provisional")) {
    return [subBar("未照合のカード払い", { back: "#/" }),
      h("a", { class: "button", href: "#/import" }, "カード明細を取り込む"), search, body];
  }
  if (params.get("category")) {
    return [subBar(params.get("name") ?? "カテゴリ別", { back: `#/summary?month=${month}` }),
      h("section", { class: "hero-block" },
        h("span", { class: "hero-label" }, `${monthTitle(month)}の${params.get("name") ?? ""}`),
        params.get("amount") ? h("span", { class: "title1" }, params.get("amount")) : null), body];
  }
  const title = params.get("unsure") ? subBar("自動分類されたカテゴリ", { back: "#/" })
    : listHead("list", month);
  return [title, search, scopeChips, body];
}

/** AIやキーワード表が決めたカテゴリを、店ごとにまとめて確かめる。直したい店だけカテゴリを変え、残りはそのまま確定する */
async function reviewCategories() {
  const [entries, list] = await Promise.all([api("GET", `/api/entries?month=${thisMonth()}`), accounts()]);
  const expense = byType(list, "expense").filter((a) => a.origin !== "system" || a.seed_key === "unknown");
  const unsure = entries.filter((e) => e.kind === "expense" && ["ai", "keyword", "none"].includes(e.category_source));
  const title = subBar("自動分類されたカテゴリ", { back: "#/" });
  if (unsure.length === 0) return [title, h("p", { class: "empty" }, "確認が必要な取引はありません")];

  const categoryOf = (e) => e.lines.find((l) => l.type === "expense")?.account_id;
  const stores = [...Map.groupBy(unsure, (e) => e.payee || "（内容なし）")].map(([payee, es]) => {
    const counts = Map.groupBy(es, categoryOf);
    const main = [...counts].sort((a, b) => b[1].length - a[1].length)[0][0];
    return { payee, es, category: main, total: es.reduce((s, e) => s + entryAmount(e), 0) };
  }).sort((a, b) => b.es.length - a.es.length || b.total - a.total);

  const button = h("button", { type: "button", class: "wide", onclick: async () => {
    button.disabled = true;
    try {
      const items = stores.flatMap((s) => s.es.map((e) => ({ id: e.id, category_id: s.category })));
      const r = await api("POST", "/api/entries/confirm-categories", { items });
      toast(r.changed ? `${r.confirmed}件を確定しました（うち${r.changed}件のカテゴリを変更）` : `${r.confirmed}件を確定しました`);
      location.hash = "#/";
    } catch (e) { toast(e.message); button.disabled = false; }
  } }, `${unsure.length}件をこの内容で確定`);

  return [
    title,
    h("div", { class: "group" }, stores.map((s) => cell({ class: "tall" },
      h("div", { class: "grow" }, h("span", {}, s.payee),
        h("span", { class: "detail" }, `${s.es.length}件　${num(s.total)}円　${s.es.map((e) => e.date.slice(5).replace("-", "/")).join("・")}`)),
      categorySelect({ "aria-label": `${s.payee}のカテゴリ`, style: "flex:none;max-width:45%", onchange: (ev) => { const v = Number(ev.target.value); if (Number.isInteger(v) && v > 0) s.category = v; } },
        expense, "expense", s.category)))),
    button,
  ];
}

// ---- カレンダー ----

/** 左右のスワイプで前後へ移る。指に付いて動かし、離したときに半分近く動いたか速く払ったら、その向きへ滑らせて移る。
    縦のスクロールと見分けるため、動き始めに横の方が大きいときだけ受ける */
function swipe(el, go) {
  let x0 = null, y0 = 0, t0 = 0, dir = null, dx = 0;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const slide = (x, ms) => { el.style.transition = ms ? `transform ${ms}ms cubic-bezier(.2,.8,.2,1)` : "none"; el.style.transform = x ? `translateX(${x}px)` : ""; };
  el.addEventListener("touchstart", (ev) => {
    if (ev.touches.length !== 1) return;
    [x0, y0, t0, dir, dx] = [ev.touches[0].clientX, ev.touches[0].clientY, ev.timeStamp, null, 0];
  }, { passive: true });
  el.addEventListener("touchmove", (ev) => {
    if (x0 === null) return;
    const mx = ev.touches[0].clientX - x0, my = ev.touches[0].clientY - y0;
    if (!dir && Math.hypot(mx, my) > 8) dir = Math.abs(mx) > Math.abs(my) ? "x" : "y";
    if (dir !== "x") return;
    ev.preventDefault();
    dx = mx;
    slide(dx, 0);
  }, { passive: false });
  const end = (ev) => {
    if (x0 === null || dir !== "x") { x0 = null; return; }
    x0 = null;
    const w = el.offsetWidth;
    const fast = Math.abs(dx) / Math.max(1, ev.timeStamp - t0) > 0.5;
    if (Math.abs(dx) > w * 0.35 || (fast && Math.abs(dx) > 30)) {
      const n = dx < 0 ? 1 : -1;
      swipe.from = n;
      if (reduce) { go(n); return; }
      slide(-n * w, 180);
      setTimeout(() => go(n), 170);
    } else slide(0, 220);
  };
  el.addEventListener("touchend", end, { passive: true });
  el.addEventListener("touchcancel", end, { passive: true });
}

// 前後の期間を先に読んでおき、スワイプで移ったときに待たせない。スワイプ以外で開いたときは読み直す
const ahead = new Map();
let aheadTimer = null;
let aheadRun = 0;
function cancelAhead() {
  aheadRun++;
  if (aheadTimer) { clearTimeout(aheadTimer); aheadTimer = null; }
  ahead.clear();
}
function loadAhead(key, load, swiped) {
  const p = swiped && ahead.get(key);
  if (swiped) cancelAhead();
  else ahead.clear();
  return p ? p.catch(() => load()) : load();
}
// 最初の表示と競合しないよう、少し待ってから前後を読む。スワイプしたら待たずに読む
function readAhead(keys, load) {
  cancelAhead();
  const run = aheadRun;
  aheadTimer = setTimeout(() => {
    if (run !== aheadRun) return;
    aheadTimer = null;
    for (const k of keys) {
      const p = load(k);
      p.catch(() => {});
      ahead.set(k, p);
    }
  }, 1200);
}

/** スワイプで動かす中身。スワイプで来たときは、払った向きの反対から滑り込ませる */
function swipePane(from, go, ...children) {
  const pane = h("div", { class: "stack swipe-pane" }, ...children);
  swipe(pane, go);
  if (from && !matchMedia("(prefers-reduced-motion: reduce)").matches) pane.classList.add(from > 0 ? "in-right" : "in-left");
  return pane;
}

const loadCalendar = (month) => Promise.all([api("GET", `/api/calendar?month=${month}`), api("GET", `/api/entries?month=${month}`)]);

// 一覧と集計の上端。題と月送り、表示の切り替えを1行にまとめ、中身を上に詰める
function compactHead(nav, seg) {
  nav.classList.add("compact");
  nav.append(seg);
  return nav;
}

function listHead(current, month) {
  const go = (n) => { location.hash = `#/list?view=${current}&month=${addMonths(month, n)}`; };
  return compactHead(monthNav(month, go), listTabs(current, month));
}

function listTabs(current, month) {
  return h("div", { class: "seg", role: "group", "aria-label": "表示" },
    h("button", { "aria-pressed": String(current === "cal"), onclick: () => { location.hash = `#/list?view=cal&month=${month}`; } }, "カレンダー"),
    h("button", { "aria-pressed": String(current === "list"), onclick: () => { location.hash = `#/list?view=list&month=${month}`; } }, "リスト"));
}

/** 分割払いの回。利用額は購入の日に支出にしたので、カードの請求へ移すだけ(手数料があればその分は支出) */
const isInstallmentPayment = (e) => e.lines.some((l) => l.kind === "deferred" && l.amount > 0);

function entryCell(e) {
  if (isInstallmentPayment(e)) return installmentPaymentCell(e);
  if (e.kind === "transfer" && e.lines.some((l) => l.type === "expense")) return repaymentCell(e);
  const transfer = !["expense", "income"].includes(e.kind) && !e.lines.some((l) => l.type === "expense" || l.type === "income");
  const cat = e.lines.find((l) => l.type === "expense" || l.type === "income");
  return cell({ href: `#/entry/${e.id}`, class: "tall plain" },
    cat ? badge(cat.name) : badge(transfer ? "transfer" : e.lines.find((l) => l.amount > 0)?.kind ?? "transfer"),
    h("div", { class: "grow" }, h("span", {}, shownName(e.payee) || (transfer ? "振替" : "（内容なし）")), h("span", { class: "detail" }, describeEntry(e))),
    e.provisional ? h("span", { class: "pill" }, "仮") : null,
    e.advance && !e.settled ? h("span", { class: "pill" }, "立替") : null,
    ["ai", "keyword", "none"].includes(e.category_source) ? h("span", { class: "pill" }, "AI") : null,
    // カテゴリの行が貸方に残る取引(収入、回収、残高が増えた棚卸しの差額)は手元に入るお金なので + で出す
    e.kind === "income" || (!transfer && e.lines.filter((l) => l.type === "expense" || l.type === "income").reduce((s, l) => s + l.amount, 0) < 0)
      ? h("span", { class: "amount inc" }, plus(entryAmount(e)))
      : h("span", { class: `amount${transfer ? " muted" : ""}` }, transfer ? num(entryAmount(e)) : minus(entryAmount(e))));
}

/** 利息を分けた返済。払った全額を振替として出し、元金と利息の内訳を添える */
function repaymentCell(e) {
  const from = e.lines.filter((l) => l.amount < 0);
  const principal = e.lines.filter((l) => l.amount > 0 && l.type !== "expense").reduce((s, l) => s + l.amount, 0);
  const interest = e.lines.filter((l) => l.type === "expense").reduce((s, l) => s + l.amount, 0);
  return cell({ href: `#/entry/${e.id}`, class: "tall plain" },
    badge("transfer"),
    h("div", { class: "grow" }, h("span", {}, shownName(e.payee) || "返済"),
      h("span", { class: "detail" }, `元金 ${num(principal)}・利息 ${num(interest)}　${from.map((l) => l.name).join("・")}`)),
    h("span", { class: "amount muted" }, num(-from.reduce((s, l) => s + l.amount, 0))));
}

function installmentPaymentCell(e) {
  const card = e.lines.find((l) => l.amount < 0);
  const fee = e.lines.filter((l) => l.type === "expense").reduce((s, l) => s + l.amount, 0);
  return cell({ href: `#/entry/${e.id}`, class: "tall plain" },
    badge("card"),
    h("div", { class: "grow" }, h("span", {}, shownName(e.payee) || "分割払い"),
      h("span", { class: "detail" }, [`分割払い　${card?.name ?? ""}`, fee ? `うち手数料 ${num(fee)}円` : ""].filter(Boolean).join("　"))),
    e.provisional ? h("span", { class: "pill" }, "仮") : null,
    h("span", { class: "amount muted" }, num(-(card?.amount ?? 0))));
}

/** 一覧の日の見出し。「11月30日」を太く、曜日を小さく添え、右にその日の合計を出す */
function dayHead(d, right, id) {
  const w = "日月火水木金土"[new Date(`${d}T00:00:00Z`).getUTCDay()];
  return h("div", { class: "section-head day-head", id },
    h("span", { class: "day-title" }, h("b", {}, `${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日`),
      h("span", {}, d === today() ? `(${w}) 今日` : `(${w})`)),
    right ?? h("span"));
}

// 予定のうち手元資金が減るもの。支出の繰り返しと、カードの引き落としと借入の返済。口座間の振替は数えない
const flowsOut = (p) => p.kind === "expense" || p.kind === "payment";
/** 予定の入る額と出る額。差し引かずに別々に出す */
const planIn = (ps) => ps.filter((p) => p.kind === "income").reduce((s, p) => s + p.amount, 0);
const planOut = (ps) => ps.filter(flowsOut).reduce((s, p) => s + p.amount, 0);

// 分割払いを開いている画面。履歴の項目ごとに覚え、タブや月を移ったら折りたたみに戻す
const openInstallments = new Set();

async function calendarView(params) {
  const month = params.get("month") ?? thisMonth();
  const from = swipe.from;
  swipe.from = 0;
  const [cal, all] = await loadAhead(`cal:${month}`, () => loadCalendar(month), from);
  readAhead([-1, 1].map((n) => `cal:${addMonths(month, n)}`), (k) => loadCalendar(k.slice(4)));
  // 分割払いの回は締め日に記録するだけで、その日に使ったものではない。日からは外し、月の分割払いとしてまとめる。月の支出には含める
  // 明細と照合した回は source が statement になるので、分割払いの回の印 auto_key でも見分ける
  const isInstallment = (e) => e.source === "installment" || e.auto_key?.startsWith("installment:");
  const installments = all.filter(isInstallment);
  const entries = all.filter((e) => e.kind !== "opening" && !isInstallment(e));
  const selected = params.get("day");
  // 日ごとの合計と同じく集計の日でまとめる。立て替えの回収は元の取引の日に並ぶ
  const byDay = Map.groupBy(entries, (e) => e.report_date);
  const instOut = new Map();
  for (const e of installments) instOut.set(e.report_date, (instOut.get(e.report_date) ?? 0) + entryAmount(e));
  const daily = Object.fromEntries(Object.entries(cal.days).map(([d, t]) => [d, { ...t, expense: t.expense - (instOut.get(d) ?? 0) }]));
  const plannedBy = Map.groupBy(cal.planned, (p) => p.date);
  const [y, m] = month.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const cells = Math.ceil((first + last) / 7) * 7;

  // 日を押すと、下の一覧のその日へ移る。同じ日を続けて押すと、その日付で記録を開く。
  // iOS の Safari はボタンの dblclick を出さないので、2回の押下の間隔で見分ける
  let lastTap = { d: "", t: 0 };
  const tap = (d) => {
    const now = Date.now();
    if (lastTap.d === d && now - lastTap.t < 350) {
      lastTap = { d: "", t: 0 };
      location.hash = `#/new?date=${d}`;
      return;
    }
    lastTap = { d, t: now };
    jump(d);
  };
  const jump = (d) => {
    history.replaceState(history.state, "", `#/list?view=cal&month=${month}&day=${d}`);
    for (const el of document.querySelectorAll(".cal-d.on")) el.classList.remove("on");
    document.querySelector(`.cal-d[data-day="${d}"]`)?.classList.add("on");
    toDay(d, "smooth");
  };
  // カレンダーは上に固定してあるので、その下端に日の見出しが来るよう一覧だけを送る
  const toDay = (d, behavior) => {
    const el = document.getElementById(`day-${d}`);
    const top = document.querySelector(".cal-top");
    if (!el || !top) return;
    el.closest(".cal-scroll")?.scrollBy({ top: el.getBoundingClientRect().top - el.closest(".cal-scroll").getBoundingClientRect().top - 4, behavior });
  };

  const head = h("div", { class: "cal" },
    "日月火水木金土".split("").map((w, i) => h("span", { class: `cal-w${i === 0 ? " sun" : i === 6 ? " sat" : ""}` }, w)));
  // 100万円以上はマスの幅に入らないので、字を小さくして末尾の桁まで出す
  const amount = (cls, text) => h("span", { class: `${cls}${text.length > 8 ? " long" : ""}` }, text);
  const grid = h("div", { class: "cal" },
    Array.from({ length: cells }, (_, k) => {
      const i = k - first + 1;
      const w = k % 7;
      const tone = w === 0 ? " sun" : w === 6 ? " sat" : "";
      // 前後の月の日は数字を出さず、空いたマスにする
      if (i < 1 || i > last) return h("span", { class: "cal-d out" });
      const d = `${month}-${String(i).padStart(2, "0")}`;
      const t = daily[d];
      const ps = plannedBy.get(d) ?? [];
      const [pin, pout] = [planIn(ps), planOut(ps)];
      return h("button", {
        type: "button", "data-day": d,
        class: `cal-d${d === selected ? " on" : ""}${d === cal.today ? " today" : ""}${tone}`,
        "aria-label": `${dayLabel(d)}${t?.income ? ` 収入 ${t.income}円` : ""}${t?.expense ? ` 支出 ${t.expense}円` : ""}${pin ? ` 入金予定 ${pin}円` : ""}${pout ? ` 出金予定 ${pout}円` : ""}`,
        onclick: () => tap(d),
      },
        h("span", { class: "n" }, i),
        // 入る額と出る額を差し引かずに1行ずつ出す。記録がなければ予定を灰色に寄せて出す。入るほうは水色
        t?.income ? amount("i", plus(t.income)) : pin ? amount("p inc", plus(pin)) : null,
        t?.expense ? amount("e", minus(t.expense)) : pout ? amount("p", minus(pout)) : null);
    }));

  const income = Object.values(cal.days).reduce((s, d) => s + d.income, 0);
  const spent = Object.values(cal.days).reduce((s, d) => s + d.expense, 0);
  const comingIn = cal.planned.filter((p) => p.kind === "income").reduce((s, p) => s + p.amount, 0);
  const comingOut = cal.planned.filter((p) => flowsOut(p)).reduce((s, p) => s + p.amount, 0);
  // 月の合計はカレンダーの下端に1行で出す
  const totals = h("div", { class: "cal-sum" },
    h("div", {}, h("span", {}, "収入"), h("b", { class: "inc" }, plus(income))),
    h("div", {}, h("span", {}, "支出"), h("b", {}, minus(spent))),
    h("div", {}, h("span", {}, "収支"), h("b", { class: income - spent < 0 ? "neg" : "" }, `${income - spent > 0 ? "+" : ""}${num(income - spent)}`)));

  // 月の取引と予定を日ごとに、新しい日から並べる
  const days = [...new Set([...byDay.keys(), ...plannedBy.keys()])].sort().reverse();
  const dayIn = (d) => daily[d]?.income ?? 0;
  const dayOut = (d) => daily[d]?.expense ?? 0;
  const instTotal = installments.reduce((s, e) => s + entryAmount(e), 0);
  // 分割払いは折りたたんで出す。開いた回から戻ったときと描き直したときは、開いたままにする
  const entry = currentEntry();
  const instBody = installments.length ? [
    h("div", { class: "group" }, h("details", {
      class: "fold",
      open: openInstallments.has(entry) || undefined,
      ontoggle: (ev) => (ev.target.open ? openInstallments.add(entry) : openInstallments.delete(entry)),
    },
      h("summary", { class: "cell" }, h("span", { class: "grow" }, "分割払い"),
        h("span", { class: "value" }, `${installments.length}件`), h("span", { class: "amount" }, minus(instTotal))),
      installments.map(entryCell))),
  ] : [];
  const listBody = days.length === 0 && !installments.length ? [h("p", { class: "empty" }, "取引はありません")] : [...instBody, ...days.map((d) => [
    // 受け取った額と使った額を差し引かずに並べる
    dayHead(d, dayIn(d) || dayOut(d) ? h("span", {}, dayIn(d) ? h("span", { class: "inc" }, plus(dayIn(d))) : null,
      dayIn(d) && dayOut(d) ? "　" : null, dayOut(d) ? minus(dayOut(d)) : null) : null, `day-${d}`),
    h("div", { class: "group" },
      (byDay.get(d) ?? []).map(entryCell),
      (plannedBy.get(d) ?? []).map((p) => cell({ href: planHref(p) },
        h("div", { class: "grow" }, h("span", {}, phrase(p.label)), h("span", { class: "detail" }, p.kind === "card" ? `${p.via}の引き落とし分` : ["予定", pendingNote(p)].filter(Boolean).join("・"))),
        h("span", { class: "amount muted" }, p.kind === "income" ? plus(p.amount) : p.kind === "transfer" ? num(p.amount) : minus(p.amount))))),
  ])];

  // 日を選んでいなければ、今月は当日(なければその前で一番近い日)の位置で開く
  const start = selected ?? (month === cal.today.slice(0, 7) ? days.find((d) => d <= cal.today) : null);
  // 戻るや描き直しで位置を戻したときは、当日へは送らない
  if (start) setTimeout(() => { if (selected || !document.querySelector(".cal-scroll")?.scrollTop) toDay(start, "instant"); }, 0);
  const go = (n) => { location.hash = `#/list?view=cal&month=${addMonths(month, n)}`; };
  const card = h("div", { class: "cal-card" }, head, grid, totals);
  // これからの予定は固定した表に入れず、一覧の頭に出す
  const coming = comingIn || comingOut ? h("div", { class: "cal-plan" }, h("span", {}, "今後の予定"),
    h("span", {}, [comingIn ? `入金 ${plus(comingIn)}` : "", comingOut ? `出金 ${minus(comingOut)}` : ""].filter(Boolean).join("　"))) : null;
  swipe(card, go);
  if (from && !matchMedia("(prefers-reduced-motion: reduce)").matches) card.classList.add(from > 0 ? "in-right" : "in-left");
  // カレンダーは動かさず、下の一覧だけをその中でスクロールさせる。スクロールバーも一覧の横にだけ出る
  return [h("div", { class: "cal-top" }, listHead("cal", month), card), h("div", { class: "cal-scroll" }, coming, listBody)];
}

// ---- 集計 ----

async function summary(params) {
  const month = params.get("month") ?? thisMonth();
  const mode = params.get("view") ?? "month";
  const toggle = h("div", { class: "seg", role: "group", "aria-label": "期間" },
    h("button", { "aria-pressed": String(mode === "month"), onclick: () => { location.hash = `#/summary?month=${month}`; } }, "月"),
    h("button", { "aria-pressed": String(mode === "year"), onclick: () => { location.hash = `#/summary?view=year&year=${month.slice(0, 4)}&month=${month}`; } }, "年"));
  toggle.style.width = "120px";
  const from = swipe.from;
  swipe.from = 0;
  if (mode === "year") {
    const [nav, go, ...rest] = await yearView(params, from);
    return [compactHead(nav, toggle), swipePane(from, go, rest)];
  }

  const loadMonth = (m) => api("GET", `/api/summary/month?month=${m}`);
  const s = await loadAhead(`sum:${month}`, () => loadMonth(month), from);
  readAhead([-1, 1].map((n) => `sum:${addMonths(month, n)}`), (k) => loadMonth(k.slice(4)));
  const go = (n) => { location.hash = `#/summary?month=${addMonths(month, n)}`; };
  const expenses = s.categories.filter((c) => c.type === "expense").sort((a, b) => b.amount - a.amount);
  const incomes = s.categories.filter((c) => c.type === "income");
  const max = Math.max(1, ...expenses.map((c) => c.amount));
  // 下の行と同じく収支への影響で出す。支出が増えれば −、収入が増えれば +
  const changedTotal = s.report ? (s.income - s.expense) - (s.report.income - s.report.expense) : 0;
  const positive = expenses.reduce((t, c) => t + Math.max(0, c.amount), 0) || 1;
  const share = (n) => Math.round(Math.max(0, n) / positive * 100);
  // 行を押すと、その月のそのカテゴリの取引の一覧へ進む
  const catHref = (c, amount) => `#/summary/category?month=${month}&category=${c.id}&name=${encodeURIComponent(c.name)}&amount=${encodeURIComponent(amount)}`;

  // まとめは月初に自動で作る。作り直しは変わった額の知らせの中に、作られていない過ぎた月だけ下にボタンを出す
  const makeReport = async () => {
    await api("POST", `/api/reports/${month}`);
    toast(s.report ? "まとめを更新しました" : "まとめを作成しました");
    route();
  };
  return [
    compactHead(monthNav(month, go), toggle),
    swipePane(from, go,
    // 主役は月の支出。収入と収支は下に並べる
    h("section", { class: "hero-block" },
      h("span", { class: "hero-label" }, `${Number(month.slice(5))}月の支出`),
      h("span", { class: "hero" }, yenBig(-s.expense)),
      h("div", { class: "stats two" },
        h("div", { class: "stat" }, h("span", { class: "stat-label" }, "収入"), h("span", { class: "stat-value inc" }, plus(s.income))),
        h("div", { class: "stat" }, h("span", { class: "stat-label" }, "収支"), h("span", { class: `stat-value${s.income - s.expense < 0 ? " neg" : ""}` }, plus(s.income - s.expense))))),
    s.report && (s.changes.length || changedTotal) ? h("details", { class: "banner" },
      h("summary", {}, changedTotal ? `まとめ作成後に収支が${plus(changedTotal)}円変動しました` : "まとめ作成後に取引の変更があります"),
      h("table", { class: "table" }, s.changes.map((c) => h("tr", {}, h("td", {}, c.summary),
        // 収支への影響として出す。支出が増えれば −、収入が増えれば +
        h("td", {}, plus(-Object.values(c.delta).reduce((x, y) => x + y, 0)))))),
      h("button", { class: "plain wide", style: "margin:8px 0 12px", onclick: makeReport }, "まとめを更新する")) : null,
    h("h2", { class: "block-head" }, "カテゴリ別"),
    // 上の1本の帯で支出の割合を、下の行で額と割合を出す
    expenses.length === 0 ? h("p", { class: "empty" }, "支出はありません") : h("div", { class: "card cat-card" },
      h("div", { class: "cat-band", role: "img", "aria-label": expenses.map((c) => `${c.name} ${share(c.amount)}%`).join("、") },
        expenses.filter((c) => c.amount > 0).map((c) => h("span", { style: `flex:${c.amount};background:${badgeColor(c.name)}` }))),
      h("div", { class: "cat-rows" }, expenses.map((c) => h("a", { class: "cat-row", href: catHref(c, minus(c.amount)) },
        badge(c.name),
        h("div", { class: "cat-main" },
          h("div", { class: "cat-line" }, h("span", { class: "cat-name" }, c.name),
            h("span", { class: "cat-amount" }, minus(c.amount),
              c.changed ? h("span", { class: "footnote" }, ` ${c.changed > 0 ? "+" : ""}${num(c.changed)}`) : null)),
          h("div", { class: "cat-line" },
            h("div", { class: "bar" }, h("div", { style: `width:${Math.max(0, (c.amount / max) * 100)}%;background:${badgeColor(c.name)}` })),
            h("span", { class: "cat-share" }, `${share(c.amount)}%`))))))),
    incomes.length ? [h("h2", { class: "block-head" }, "収入"), h("div", { class: "group" },
      incomes.map((c) => cell({ href: catHref(c, plus(c.amount)) }, badge(c.name), h("span", { class: "grow" }, c.name), h("span", { class: "amount inc" }, plus(c.amount)))))] : null,
    !s.report && month < thisMonth() ? h("button", { class: "plain", onclick: makeReport }, "この月のまとめを作成する") : null),
  ];
}

async function yearView(params, from) {
  const settings = await api("GET", "/api/settings");
  const year = params.get("year");
  const loadYear = (n) => api("GET", `/api/summary/year${n ? `?year=${n}` : ""}`);
  const y = await loadAhead(`year:${year}`, () => loadYear(year), from);
  readAhead([y.year - 1, y.year + 1].map((n) => `year:${n}`), (k) => loadYear(k.slice(5)));
  const start = Number(settings.year_start_month);
  const go = (n) => { location.hash = `#/summary?view=year&year=${n}`; };
  const max = Math.max(1, ...y.months.map((m) => Math.max(m.expense, m.income)));
  const cats = y.categories.filter((c) => c.type === "expense").sort((a, b) => b.amount - a.amount);
  return [
    monthNav(String(y.year), (n) => go(y.year + n), start === 4 ? `${y.year}年度` : `${y.year}年`),
    (n) => go(y.year + n),
    h("section", { class: "hero-block" },
      h("span", { class: "hero-label" }, "支出"),
      h("span", { class: "hero" }, yenBig(-y.months.reduce((s, m) => s + m.expense, 0))),
      h("div", { class: "stats two" },
        h("div", { class: "stat" }, h("span", { class: "stat-label" }, "収入"), h("span", { class: "stat-value inc" }, plus(y.months.reduce((s, m) => s + m.income, 0)))),
        h("div", { class: "stat" }, h("span", { class: "stat-label" }, "収支"), h("span", { class: `stat-value${y.months.reduce((s, m) => s + m.income - m.expense, 0) < 0 ? " neg" : ""}` }, plus(y.months.reduce((s, m) => s + m.income - m.expense, 0)))))),
    h("h2", { class: "block-head" }, "月別の支出"),
    h("div", { class: "card" }, h("div", { class: "bars" }, y.months.map((m) => [
      h("a", { href: `#/summary?month=${m.month}` }, `${Number(m.month.slice(5))}月`),
      h("div", { class: "bar" }, h("div", { style: `width:${Math.max(0, m.expense / max) * 100}%` })),
      h("span", { style: "text-align:right" }, minus(m.expense)),
    ]))),
    cats.length ? [h("h2", { class: "block-head" }, "カテゴリ別"), h("div", { class: "group" },
      cats.map((c) => cell({}, badge(c.name), h("span", { class: "grow" }, c.name), h("span", { class: "amount" }, minus(c.amount)))))] : null,
    // 年の始まりは一度決めれば変えないので、その他にしまう
    h("details", { class: "more" },
      h("summary", {}, "集計期間の設定"),
      h("div", { class: "seg", role: "group", "aria-label": "年の始まり" },
        [[1, "1月始まり"], [4, "4月始まり"]].map(([v, label]) => h("button", { "aria-pressed": String(start === v), onclick: async () => {
          await api("PUT", "/api/settings", { year_start_month: v });
          location.hash = "#/summary?view=year";
          route();
        } }, label)))),
  ];
}

// ---- 資産と設定 ----

// 棚卸しで実際の残高と照らし合わせるもの
const CHECKABLE = ["cash", "bank", "emoney"];

/** 並べ替えの画面。右の取っ手をドラッグして動かし、完了で今の並びの id を返す */
function reorderGroup(items, label) {
  const group = h("div", { class: "group reorder" }, items.map((a) => cell({ "data-id": a.id },
    h("span", { class: "grow" }, label(a)),
    h("span", { class: "grip", "aria-hidden": "true" }, icon("M5 9h14M5 15h14")))));
  group.addEventListener("pointerdown", (ev) => {
    const grip = ev.target.closest(".grip");
    if (!grip) return;
    ev.preventDefault();
    const row = grip.closest(".cell");
    grip.setPointerCapture(ev.pointerId);
    row.classList.add("dragging");
    // 行を指に付いて動かし、隣の行の半分を越えたら入れ替える。入れ替えた分だけ起点をずらす
    let base = ev.clientY;
    const move = (e) => {
      const dy = e.clientY - base;
      const next = row.nextElementSibling, prev = row.previousElementSibling;
      if (next && dy > next.offsetHeight / 2) { next.after(row); base += next.offsetHeight; }
      else if (prev && dy < -prev.offsetHeight / 2) { prev.before(row); base -= prev.offsetHeight; }
      row.style.transform = `translateY(${e.clientY - base}px)`;
    };
    const up = () => {
      row.classList.remove("dragging");
      row.style.transform = "";
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
  });
  return { group, save: () => [...group.children].map((r) => Number(r.dataset.id)) };
}

/** カードの未払い。請求に載った分に、まだ記録していない分割払いの残りの回を合算した額。
 *  ホームの内訳、カードの一覧、カードの画面で同じ額を出す */
const cardOwed = (b, a) => {
  const rows = (b.card_unpaid_by_month ?? []).filter((u) => u.account_id === a.id);
  return rows.length ? rows.reduce((s, u) => s + u.amount, 0) : a.balance;
};

/** 資産の見出しごとのまとまり。ホームと設定で同じ並びにする */
const assetGroups = (b) => [
  ["手元資金", b.accounts.filter((a) => a.type === "asset" && a.liquid)],
  ["その他の資産", b.accounts.filter((a) => a.type === "asset" && !a.liquid)],
  ["カード", b.accounts.filter((a) => a.kind === "card").map((a) => ({ ...a, balance: cardOwed(b, a) }))],
  ["後払い", b.accounts.filter((a) => a.kind === "bnpl")],
  ["借入", b.accounts.filter((a) => a.kind === "loan")],
].filter(([, as]) => as.length);

const assetCell = (a) => cell({ href: `#/account/${a.id}` },
  badge(a.kind),
  h("span", { class: "grow" }, phrase(a.name)),
  a.check_overdue ? h("span", { class: "pill" }, "残高照合") : null,
  h("span", { class: "amount" }, num(a.balance)));

async function accountsView(params) {
  const [b, list] = await Promise.all([api("GET", "/api/balances"), accounts(true)]);
  const hidden = list.filter((a) => (a.type === "asset" || a.type === "liability") && a.archived && !a.merged_into_id);
  if (params?.get("hidden")) {
    return [subBar("非表示の口座・カード", { back: "#/accounts" }),
      hidden.length ? h("div", { class: "group" }, hidden.map((a) => cell({ href: `#/account/${a.id}` }, h("span", { class: "grow" }, a.name), h("span", { class: "value" }, KIND_LABEL[a.kind]))))
        : h("p", { class: "empty" }, "非表示の項目はありません")];
  }
  const sum = (as) => as.reduce((s, a) => s + a.balance, 0);
  const groups = assetGroups(b);

  if (params?.get("reorder")) {
    const parts = groups.map(([title, as]) => [title, reorderGroup(as, (a) => a.name)]);
    return [
      subBar("並べ替え", {
        back: "#/accounts",
        right: h("button", { class: "text", onclick: async () => {
          const ids = parts.flatMap(([, p]) => p.save());
          try {
            await api("POST", "/api/accounts/order", { ids });
            accountsCache = null;
            location.hash = "#/accounts";
          } catch (e) { toast(e.message); }
        } }, "完了"),
      }),
      parts.map(([title, p]) => [h("span", { class: "section-head" }, title), p.group]),
    ];
  }

  return [
    subBar("資産と設定", {
      back: "#/",
      right: [
        h("a", { class: "text", href: "#/accounts?reorder=1" }, "並べ替え"),
        h("a", { class: "icon", href: "#/accounts/new", "aria-label": "追加" }, icon("M12 5v14M5 12h14")),
      ],
    }),
    ...groups.map(([title, as]) => [
      h("h2", { class: "block-head" }, h("span", {}, title), h("span", { class: "sum" }, num(sum(as)))),
      h("div", { class: "group" }, as.map(assetCell)),
    ]),
    h("h2", { class: "block-head" }, h("span", {}, "合計")),
    h("div", { class: "group ledger-rows" },
      cell({}, h("span", { class: "grow" }, "資産"), h("span", { class: "amount" }, num(b.assets))),
      cell({}, h("span", { class: "grow" }, "カードの未払い"), h("span", { class: "amount" }, minus(b.card_unpaid))),
      b.bnpl_due ? cell({}, h("span", { class: "grow" }, "後払い"), h("span", { class: "amount" }, minus(b.bnpl_due))) : null,
      // 純資産と同じく、返しすぎた借入は 0 として計上する
      cell({}, h("span", { class: "grow" }, "借入"), h("span", { class: "amount" }, minus(b.loan_due))),
      cell({ class: "divider-top" }, h("b", { class: "grow" }, "純資産"), h("b", { class: `amount${b.net_assets < 0 ? " neg" : ""}` }, num(b.net_assets)))),
    h("h2", { class: "block-head" }, h("span", {}, "記録と設定")),
    h("div", { class: "group" },
      cell({ href: "#/import" }, badge(null, "doc", "#0071B2"), h("span", { class: "grow" }, "カード明細の取り込み")),
      cell({ href: "#/advances" }, badge(null, "hand", "#FF9500"), h("span", { class: "grow" }, "立て替え・回収")),
      cell({ href: "#/opening" }, badge(null, "flag", "#8E8E93"), h("span", { class: "grow" }, "開始残高")),
      cell({ href: "#/categories" }, badge(null, "tag", "#34C759"), h("span", { class: "grow" }, "カテゴリ・自動分類ルール")),
      hidden.length ? cell({ href: "#/accounts?hidden=1" }, badge(null, "eye", "#636366"), h("span", { class: "grow" }, "非表示の口座・カード"), h("span", { class: "value" }, hidden.length)) : null),
  ];
}

/** 種類ごとに要る入力欄。追加と設定の両方で使う */
function kindFields(kind, a, banks, wallets = []) {
  // カードは締め日と引き落とし日がないと、どの月に落ちるか決まらない
  const n = (name, label, value, placeholder) => field(label, h("input", { name, inputmode: "numeric", "data-num": "", value, placeholder, required: kind === "card" }));
  const payFrom = field("引き落とし口座", h("select", { name: "payment_account_id", "data-num": "" }, options(banks, a?.payment_account_id, "選択してください")));
  // メルペイ残高のように、先にその残高から引き、足りない分を引き落とし口座から引く
  const prepay = wallets.length || a?.prepay_account_id
    ? field("優先して引き落とす残高", h("select", { name: "prepay_account_id", "data-num": "" }, options(wallets, a?.prepay_account_id, "なし")))
    : null;
  if (kind === "card") return [
    n("closing_day", "締め日", a?.closing_day, "月末は31"),
    n("payment_day", "引き落とし日", a?.payment_day),
    payFrom, prepay,
    toggle("明細CSVを取り込む", h("input", { type: "checkbox", name: "statement_import", checked: a ? !!a.statement_import : true })),
  ];
  // 年率があれば、前の締め日(なければ前月末)までの日割りの利息を返済額に含めて記録する
  // 後払いは借入と同じ項目で、呼び方だけを支払いにする
  const pay = kind === "bnpl" ? "支払" : "返済";
  if (kind === "loan" || kind === "bnpl") return [n("payment_day", `${pay}日`, a?.payment_day), payFrom, prepay,
    field(`毎月の${pay}額`, moneyInput({ name: "payment_amount", "data-num": "", value: a?.payment_amount, placeholder: "0" })),
    field("年率（%）", h("input", { name: "annual_rate", inputmode: "decimal", value: a?.annual_rate ?? "", placeholder: "なし" })),
    n("closing_day", "利息の締め日", a?.closing_day, "月末"),
    field(`初回${pay}日`, h("input", { name: "first_payment_date", type: "date", value: a?.first_payment_date ?? "" })),
    field(`${pay}期限`, h("input", { name: "due_date", type: "date", value: a?.due_date ?? "" }))];
  if (CHECKABLE.includes(kind)) return [n("check_interval_days", "残高照合の間隔", a?.check_interval_days, "日数")];
  return [];
}

function toggles(kind, a) {
  const isAsset = !["card", "loan", "bnpl"].includes(kind);
  const defPay = ["cash", "bank", "emoney", "card"].includes(kind);
  return [
    isAsset ? toggle("手元資金に含める", h("input", { type: "checkbox", name: "liquid", checked: a ? !!a.liquid : ["cash", "bank", "emoney"].includes(kind) })) : null,
    toggle("支払方法に表示する", h("input", { type: "checkbox", name: "pay_method", checked: a ? !!a.pay_method : defPay })),
  ];
}

// 空欄にしたら消す項目。formData は空欄を送らないので、画面にある欄だけ null にする
const CLEARABLE = ["closing_day", "payment_day", "payment_account_id", "prepay_account_id", "payment_amount", "check_interval_days", "statement_card_name"];

function normalize(d, kind, form) {
  if (form) for (const k of CLEARABLE) if (form.elements[k] && !(k in d)) d[k] = null;
  for (const k of ["liquid", "pay_method", "statement_import"]) if (k in d) d[k] = d[k] ? 1 : 0;
  if (kind === "card" || kind === "loan" || kind === "bnpl") d.prepay_account_id ??= null;
  // 借入の年率と締め日は空にしたら消す
  if (kind === "loan" || kind === "bnpl") {
    d.annual_rate = d.annual_rate ? Number(String(d.annual_rate).replace("%", "")) : null;
    d.closing_day ??= null;
    d.first_payment_date ||= null;
    d.due_date ||= null;
  }
  return d;
}

async function newAccountView() {
  const list = await accounts(true);
  const banks = byType(list, "asset").filter((a) => a.kind === "bank");
  const wallets = byType(list, "asset").filter((a) => a.kind === "emoney");
  let kind = "cash";
  const extra = h("div", { class: "group" });
  const kindSel = h("select", { name: "kind" }, Object.entries(KIND_LABEL).map(([k, v]) => h("option", { value: k }, v)));
  // 今の残高は開始残高として今日の日付で入れる。借入なら借りている額
  const balanceLabel = () => kind === "loan" ? "借入残高" : kind === "bnpl" ? "支払いの残り" : kind === "card" ? "現在の未払い額" : "現在の残高";
  const balance = moneyInput({ name: "opening", "data-num": "", placeholder: "0" });
  // 新しく借りたなら、借りた日に入れた先へ振替で入れる。なしなら前からの借入として開始残高にする
  const intoSel = h("select", { name: "into", "data-num": "" }, options(byType(list, "asset").filter((a) => a.liquid), null, "なし（既存の借入）"));
  const borrowedOn = h("input", { name: "borrowed_on", type: "date", value: today() });
  const draw = () => fill(extra, field(balanceLabel(), balance),
    ...(kind === "loan" ? [field("入金先", intoSel), field("借入日", borrowedOn)] : []),
    ...[kindFields(kind, null, banks, wallets), toggles(kind, null)].flat().filter(Boolean),
    kind === "loan" ? h("p", { class: "footnote", style: "margin:0;padding:6px 16px" }, "返済日を空欄にすると、任意のタイミングで返済する借入として登録されます。返済期限を設定すると、1週間前からホーム画面でお知らせします。") : null);
  kindSel.addEventListener("change", () => { kind = kindSel.value; draw(); });
  draw();
  const form = h("form", { id: "account-form" },
    group(field("名前", h("input", { name: "name", required: true })), field("種類", kindSel)),
    extra);
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const { opening, into, borrowed_on: on, ...d } = normalize(formData(form), kind);
    d.type = ["card", "loan", "bnpl"].includes(kind) ? "liability" : "asset";
    try {
      const a = await api("POST", "/api/accounts", d);
      if (opening && kind === "loan" && into) {
        await api("POST", "/api/entries", { kind: "transfer", date: on || today(), amount: opening, from_account_id: a.id, to_account_id: into, payee: `${d.name} 借入` });
      } else if (opening) await api("POST", "/api/opening", { date: today(), balances: [{ account_id: a.id, amount: opening }] });
      toast("追加しました");
      accountsCache = null;
      goBack("#/accounts");
    } catch (e) { toast(e.message); }
  });
  return [sheetBar("口座・カードを追加", { form: "account-form", save: "追加", back: "#/accounts" }), form];
}

async function accountView(id) {
  const list = await accounts(true);
  const a = list.find((x) => x.id === Number(id));
  if (!a) throw new Error("見つかりません");
  const [b, history, entries, interest, installments] = await Promise.all([api("GET", "/api/balances"), api("GET", `/api/balance-checks?account_id=${id}`),
    api("GET", `/api/entries?account_id=${id}&limit=30`), a.kind === "loan" || a.kind === "bnpl" ? api("GET", `/api/accounts/${id}/interest`) : null,
    a.kind === "card" ? api("GET", "/api/installments") : []]);
  const raw = b.accounts.find((x) => x.id === a.id);
  const bal = a.kind === "card" && raw ? cardOwed(b, raw) : raw?.balance ?? 0;
  // カードの未払いを引き落としの日ごとに。分割払いの残りの回も、請求される月の行に含める
  const dues = a.kind === "card" ? b.card_dues.filter((x) => x.account_id === a.id) : [];
  // 未払いには請求に載った回までしか入らないので、まだ載っていない分割の回を別に足して見せる
  const paying = installments.filter((x) => x.card_id === a.id && !x.done);
  const name = (cid) => list.find((x) => x.id === cid)?.name ?? "";
  const row = (label, value) => cell({}, h("span", { class: "grow" }, label), h("span", { class: "value" }, value));
  // 締め日に計上する分割払いの回など、今日より先の日付の記録は履歴と分けて出す
  const recent = entries.filter((e) => e.kind !== "opening" && e.date <= today());
  const upcoming = entries.filter((e) => e.kind !== "opening" && e.date > today()).sort((x, y) => x.date.localeCompare(y.date));
  const short = b.shortfalls.find((x) => x.account_id === a.id);
  // 設定は編集から開く別の画面に分け、ここには残高、棚卸し、取引だけを置く
  return [
    subBar(a.name, { back: "#/accounts", right: h("a", { class: "text", href: `#/account/${a.id}/edit` }, "編集") }),
    h("section", { class: "hero-block" },
      h("span", { class: "hero-label" }, a.kind === "card" ? "未払い額" : a.kind === "loan" ? "借入残高" : a.kind === "bnpl" ? "支払いの残り" : "残高"),
      h("span", { class: "hero" }, yenBig(bal))),
    dues.length ? [h("span", { class: "section-head" }, "引き落とし"), group(
      dues.slice(0, 2).map((x) => row(x.date ? dayLabel(x.date) : x.billing_month ? `${monthTitle(x.billing_month)}請求` : "請求月未定", num(x.amount))),
      // 3回目以降は分割払いの回が月ごとに続くだけなので、1行に合算する
      dues.length > 2 ? row(`${dues[2].billing_month ? `${monthTitle(dues[2].billing_month)}請求` : "その後"}以降（${dues.length - 2}回）`, num(dues.slice(2).reduce((s, x) => s + x.amount, 0))) : null)] : null,
    short ? shortfallDetail(short) : null,
    interest ? loanInterest(interest, a.kind === "bnpl" ? "支払い" : "返済") : null,
    a.kind === "loan" ? group(
      a.due_date ? row("返済期限", dayLabel(a.due_date)) : null,
      cell({ href: `#/new?kind=transfer&from=${a.id}` }, h("span", { class: "grow" }, "借入を記録")),
      cell({ href: `#/new?kind=transfer&to=${a.id}` }, h("span", { class: "grow" }, "返済を記録"))) : null,
    a.kind === "bnpl" ? group(
      a.due_date ? row("支払期限", dayLabel(a.due_date)) : null,
      cell({ href: `#/new?kind=transfer&to=${a.id}` }, h("span", { class: "grow" }, "支払いを記録"))) : null,
    paying.length ? [h("span", { class: "section-head" }, "分割払い"), group(paying.map((x) => installmentCell(x, name, false)))] : null,
    CHECKABLE.includes(a.kind) || a.kind === "investment" ? checkForm(a, bal, history) : null,
    a.kind === "investment" ? h("p", { class: "footnote", style: "margin:0;padding:0 4px" }, "売買は「振替」で、銀行口座との資金移動として記録してください。") : null,
    upcoming.length ? [...Map.groupBy(upcoming, (e) => e.date)].map(([d, es]) => [
      h("span", { class: "section-head" }, `${dayLabel(d)}に計上予定`), group(es.map(entryCell))]) : null,
    recent.length ? [...Map.groupBy(recent, (e) => e.date)].map(([d, es]) => [
      h("span", { class: "section-head" }, dayLabel(d)), group(es.map(entryCell))]) : null,
  ];
}

// 近いうちの引き落としに残高が足りない口座で、どの引き落としでいくら足りなくなるか
function shortfallDetail(x) {
  let left = x.balance;
  return [h("span", { class: "section-head" }, "引き落としの不足"), group(
    cell({}, h("span", { class: "grow" }, "今の残高"), h("span", { class: "value" }, num(x.balance))),
    x.items.map((d) => {
      left -= d.amount;
      return cell({ class: "sub", href: `#/account/${d.account_id}` },
        h("span", { class: "grow" }, h("span", {}, d.name), h("span", { class: "detail wrap" }, `${dayLabel(d.date)}・`, h("span", { class: "ph" }, `引き落とし後 ${num(left)}`))),
        h("span", { class: "amount" }, num(-d.amount)));
    }),
    cell({}, h("span", { class: "grow" }, h("b", {}, "不足額")), h("b", { class: "neg" }, num(x.short))))];
}

// 借入の次の返済と、その内訳、たまっている利息
function loanInterest(r, pay = "返済") {
  const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
  const row = (label, value) => cell({}, h("span", { class: "grow" }, label), h("span", { class: "value" }, value));
  return [
    r.next ? group(
      row(`次回${pay}（${md(r.next.date)}）`, num(r.next.amount)),
      row("元金", num(r.next.amount - r.next.interest)),
      row("利息", num(r.next.interest))) : null,
    r.annual_rate || r.paid_total ? group(
      r.annual_rate ? row("年率", `${r.annual_rate}%`) : null,
      r.annual_rate ? row(`発生中の利息（${md(r.accrued.from)}〜）`, num(r.accrued.amount)) : null,
      row("累計支払利息", num(r.paid_total))) : null,
  ];
}

async function accountEditView(id) {
  const list = await accounts(true);
  const a = list.find((x) => x.id === Number(id));
  if (!a) throw new Error("見つかりません");
  return [sheetBar(a.name, { form: "account-form", back: `#/account/${a.id}` }), accountSettings(a, list)];
}

function checkForm(a, bal, history) {
  const investment = a.kind === "investment";
  const result = h("div", { class: "stack" });
  const form = h("form", {},
    amountField(moneyInput({ name: "actual", class: "amount", "data-num": "", required: true, "aria-label": investment ? "現在の評価額" : "実際の残高" })),
    group(field("日付", h("input", { name: "date", type: "date", value: today() }))),
    h("button", { type: "submit" }, investment ? "評価額を更新" : "差額を確認する"));
  const save = async (d, adjust) => {
    try {
      await api("POST", "/api/balance-checks", { account_id: a.id, ...d, adjust });
      return true;
    } catch (e) { toast(e.message); return false; }
  };
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const d = formData(form);
    // 帳簿の残高は、入力した日の終わりの額と比べる。先の日付の記録は含めない
    let book = bal;
    try { book = (await api("GET", `/api/accounts/${a.id}/balance?date=${d.date ?? today()}`)).balance; } catch (e) { toast(e.message); return; }
    const diff = d.actual - book;
    // 差がなければ、そのまま確かめた日だけ残す
    if (diff === 0 || investment) {
      if (await save(d, true)) { toast(diff === 0 ? "差額はありませんでした" : "評価額を更新しました"); goBack("#/accounts"); }
      return;
    }
    fill(result, h("div", { class: "card" },
      h("div", { class: "row" }, h("span", {}, "差額"), h("b", {}, plus(diff))),
      h("div", { class: "buttons" },
        h("button", { onclick: async () => { if (await save(d, true)) { toast("差額を使途不明として記録しました"); goBack("#/accounts"); } } }, "差額を使途不明として記録"),
        h("a", { class: "button plain", href: "#/new" }, "記録漏れを追加する"))));
  });
  return [
    h("span", { class: "section-head" }, investment ? "評価額" : "残高照合"),
    form, result,
    history.length ? h("div", { class: "group" }, history.slice(0, 5).map((c) => cell({},
      h("span", { class: "grow" }, dayLabel(c.date)), h("span", { class: "value" }, c.actual === c.book ? num(c.actual) : `${num(c.actual)}（差額 ${plus(c.actual - c.book)}）`)))) : null,
  ];
}

function accountSettings(a, list) {
  const banks = byType(list, "asset").filter((x) => x.kind === "bank" || x.id === a.payment_account_id);
  const wallets = byType(list, "asset").filter((x) => x.kind === "emoney" || x.id === a.prepay_account_id);
  // 借入は借りた額をここで直せる。開始残高として入れ、日付は前に入れた日のまま
  const loan = a.kind === "loan" || a.kind === "bnpl";
  const borrowed = loan ? moneyInput({ name: "borrowed", "data-num": "", placeholder: "0" }) : null;
  let openedOn = null;
  // 借入額を読み込めたときだけ保存する。読み込む前や失敗したときに保存して、開始残高を消さないように
  let openingReady = false;
  if (loan) Promise.all([api("GET", `/api/entries?account_id=${a.id}&kind=opening&limit=1`), api("GET", `/api/entries?account_id=${a.id}&limit=1`)]).then(([[o], es]) => {
    // 振替で借りた借入は、借りた額を記録のほうで直す
    if (!o) { if (es.length) borrowed.closest("label").hidden = true; else openingReady = true; return; }
    openingReady = true;
    openedOn = o.date;
    borrowed.value = num(Math.abs(o.lines.find((l) => l.account_id === a.id).amount));
  }).catch(() => {});
  const form = h("form", { id: "account-form" },
    group(field("名前", h("input", { name: "name", value: a.name })), loan ? field(a.kind === "bnpl" ? "利用額" : "借入額", borrowed) : null,
      kindFields(a.kind, a, banks, wallets), toggles(a.kind, a)),
    group(h("button", { type: "button", class: "cell danger", onclick: async () => {
      const hide = !a.archived;
      if (hide && !confirm(`「${a.name}」を非表示にしますか？過去の記録は残り、あとから再表示できます。`)) return;
      await api("PATCH", `/api/accounts/${a.id}`, { archived: hide ? 1 : 0 });
      accountsCache = null;
      toast(hide ? "非表示にしました" : "表示に戻しました");
      location.hash = "#/accounts";
    } }, a.archived ? "表示に戻す" : "非表示にする")));
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const { borrowed: amount, ...d } = normalize(formData(form), a.kind, form);
    accountsCache = null;
    toast("保存しました");
    saveAhead(async () => {
      await api("PATCH", `/api/accounts/${a.id}`, d);
      if (loan && openingReady) await api("POST", "/api/opening", { date: openedOn ?? today(), balances: [{ account_id: a.id, amount: amount ?? 0 }] });
    }, () => goBack("#/accounts"));
  });
  return form;
}

async function openingView() {
  const list = await accounts(true);
  const targets = byType(list, "asset", "liability");
  const existing = await api("GET", "/api/entries?kind=opening&limit=1000");
  // 負の開始残高(残高がマイナスの口座、過払いの借入など)は符号のまま出す
  const opening = new Map(existing.map((e) => {
    const l = e.lines.find((x) => x.type !== "equity");
    return [l.account_id, l.type === "asset" ? l.amount : -l.amount];
  }));
  // 基準日は入れてある開始残高の日。変えなければ、額を変えた口座だけを送り、ほかの口座の日付を動かさない
  const firstDate = existing.map((e) => e.date).sort()[0] ?? today();
  const form = h("form", { id: "opening-form" },
    group(field("基準日", h("input", { name: "date", type: "date", value: firstDate }))),
    SIDES.map(([label, is]) => {
      const part = targets.filter(is);
      return part.length ? [h("span", { class: "section-head" }, label === "カード" ? "カードの未払い" : label === "借入" ? "借入残高" : label),
        group(part.map((a) => field(a.name, moneyInput({ name: `a${a.id}`, value: opening.get(a.id), placeholder: "空欄可" }))))] : null;
    }));
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const balances = [];
    const moved = form.elements.date.value !== firstDate;
    for (const a of targets) {
      const v = form.elements[`a${a.id}`].value.trim().replace("−", "-");
      const amount = v === "" ? 0 : parseNum(v);
      if (v === "" && !opening.has(a.id)) continue;
      if (!moved && opening.has(a.id) && opening.get(a.id) === amount) continue;
      balances.push({ account_id: a.id, amount });
    }
    try {
      await api("POST", "/api/opening", { date: form.elements.date.value, balances });
      toast("開始残高を保存しました");
      goBack("#/");
    } catch (e) { toast(e.message); }
  });
  return [sheetBar("開始残高", { form: "opening-form", back: "#/accounts" }),
    h("p", { class: "sub", style: "margin:0;padding:0 4px" }, "分かっている口座だけ入力してください。未入力の口座も、あとから残高照合や明細の取り込みで反映できます。"), form];
}

async function categoriesView(params) {
  const [list, rules] = await Promise.all([accounts(true), api("GET", "/api/rules")]);
  const cats = byType(list, "expense", "income").filter((c) => c.origin !== "system");
  if (params?.get("reorder")) {
    const parts = [["支出", cats.filter((c) => c.type === "expense")], ["収入", cats.filter((c) => c.type === "income")]]
      .map(([title, cs]) => [title, reorderGroup(cs, (c) => c.name)]);
    return [
      subBar("並べ替え", {
        back: "#/categories",
        right: h("button", { class: "text", onclick: async () => {
          try {
            await api("POST", "/api/accounts/order", { ids: parts.flatMap(([, p]) => p.save()) });
            accountsCache = null;
            location.hash = "#/categories";
          } catch (e) { toast(e.message); }
        } }, "完了"),
      }),
      parts.map(([title, p]) => [h("span", { class: "section-head" }, title), p.group]),
    ];
  }
  const add = h("form", {},
    h("div", { class: "row" },
      h("input", { name: "name", placeholder: "新しいカテゴリ名", required: true }),
      h("select", { name: "type", style: "width:auto" }, h("option", { value: "expense" }, "支出"), h("option", { value: "income" }, "収入")),
      h("button", { type: "submit" }, "追加")));
  add.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    try {
      await api("POST", "/api/accounts", formData(add));
      accountsCache = null;
      route();
    } catch (e) { toast(e.message); }
  });
  const rows = cats.map((c) => {
    const same = cats.filter((x) => x.type === c.type && x.id !== c.id);
    const merge = h("select", { "aria-label": `${c.name}の統合先` }, options(same, null, "統合先を選択"));
    return h("details", {},
      h("summary", {}, h("span", {}, c.name, c.origin === "ai" ? h("span", { class: "pill", style: "margin-left:8px" }, "AI作成") : null)),
      h("div", { class: "stack" },
        h("div", { class: "row" },
          h("input", { value: c.name, "aria-label": "名前", onchange: async (ev) => {
            await api("PATCH", `/api/accounts/${c.id}`, { name: ev.target.value });
            accountsCache = null;
            toast("カテゴリ名を変更しました");
          } })),
        h("div", { class: "row" }, merge, h("button", { class: "plain", onclick: async () => {
          if (!merge.value) return;
          const to = same.find((x) => x.id === Number(merge.value));
          if (!confirm(`「${c.name}」を「${to.name}」に統合しますか？過去の取引も「${to.name}」に移動します。`)) return;
          try {
            await api("POST", `/api/categories/${c.id}/merge`, { into: to.id });
            accountsCache = null;
            toast("統合しました");
            route();
          } catch (e) { toast(e.message); }
        } }, "統合"))));
  });
  return [
    subBar("カテゴリ", { back: "#/accounts", right: h("a", { class: "text", href: "#/categories?reorder=1" }, "並べ替え") }),
    h("div", { class: "card" }, add, rows),
    h("details", { class: "card" },
      h("summary", {}, h("h2", {}, `自動分類ルール（${rules.length}件）`)),
      h("table", { class: "table" }, rules.map((r) => h("tr", {},
        h("td", {}, r.pattern.replace(/^ITEM:/, "品目："), h("span", { class: "sub" }, r.origin === "ai" ? " AI" : "")),
        h("td", {}, r.account_name, " ", h("button", { class: "icon", "aria-label": "ルールを削除", onclick: async () => {
          await api("DELETE", `/api/rules/${r.id}`);
          route();
        } }, icon("M6 6l12 12M18 6 6 18"))))))),
  ];
}

async function advancesView() {
  const list = await api("GET", "/api/advances");
  return [
    subBar("回収待ちの立て替え", { back: "#/accounts" }),
    list.length === 0 ? h("p", { class: "empty" }, "回収待ちの立て替えはありません") : h("div", { class: "group" }, list.map((a) => cell({ href: `#/entry/${a.id}`, class: "tall" },
      h("div", { class: "grow" }, h("span", {}, a.payee || "（内容なし）"), h("span", { class: "detail" }, `${dayLabel(a.date)}　総額 ${num(a.total)}`)),
      h("span", { class: "amount" }, `未回収 ${num(a.remaining)}`)))),
  ];
}

// ---- 繰り返し ----

const everyLabel = (r) => `${r.every === "year" ? `毎年${Number(r.first_date.slice(5, 7))}月` : "毎月"}${r.day >= 31 ? "末日" : `${r.day}日`}`;

// 繰り返しの月あたりの入る額と出る額。止めているものと毎年のものは数えない
const monthlyIn = (rs) => rs.filter((r) => r.active && r.every !== "year" && r.kind === "income").reduce((t, r) => t + r.amount, 0);
const monthlyOut = (rs) => rs.filter((r) => r.active && r.every !== "year" && r.kind === "expense").reduce((t, r) => t + r.amount, 0);

async function recurringView() {
  const [rs, list, plans, installments] = await Promise.all([
    api("GET", "/api/recurring"), accounts(), api("GET", "/api/planned"), api("GET", "/api/installments")]);
  const paying = installments.filter((x) => !x.done);
  const name = (id) => list.find((a) => a.id === id)?.name ?? "";
  return [
    h("div", { class: "navrow" }, h("h1", {}, "繰り返し取引"),
      h("div", {}, h("a", { class: "icon", href: "#/recurring/new", "aria-label": "追加" }, icon("M12 5v14M5 12h14")))),
    h("h2", { class: "block-head" }, h("span", {}, "繰り返し取引"),
      rs.length ? h("span", { class: "sum" }, `毎月 ${[monthlyIn(rs) ? plus(monthlyIn(rs)) : "", monthlyOut(rs) ? minus(monthlyOut(rs)) : ""].filter(Boolean).join("　")}`) : null),
    rs.length === 0 ? h("p", { class: "empty" }, "家賃・給与・サブスクなどを登録しておくと、指定日に自動で記録されます。")
      : h("div", { class: "group" }, rs.map((r) => cell({ href: `#/recurring/${r.id}`, class: "tall" },
        // 行の頭に、毎月の何日かを丸の中に出す
        h("span", { class: `day-badge${r.kind === "income" ? " inc" : ""}`, "aria-hidden": "true" }, r.every === "year" ? `${Number(r.first_date.slice(5, 7))}月` : r.day >= 31 ? "末" : r.day),
        h("div", { class: "grow" },
          h("span", {}, r.payee || name(r.category_id) || "振替"),
          h("span", { class: "detail" }, [everyLabel(r), name(r.kind === "income" ? r.to_account_id : r.from_account_id), r.active ? "" : "停止中"].filter(Boolean).join("　"))),
        h("span", { class: `amount${r.active ? "" : " muted"}${r.kind === "income" && r.active ? " inc" : ""}` }, r.kind === "income" ? plus(r.amount) : r.kind === "expense" ? minus(r.amount) : num(r.amount))))),
    // 一度きりの予定。記録の画面で先の日付を選ぶと入る
    plans.length ? [
      h("h2", { class: "block-head" }, "一度きりの予定"),
      h("div", { class: "group" }, plans.map((p) => cell({ href: p.date <= today() ? `#/new?planned=${p.id}` : `#/planned/${p.id}`, class: "tall" },
        badge(null, "flag", "#FF9500"),
        h("div", { class: "grow" },
          h("span", {}, p.payee || name(p.category_id) || "振替"),
          h("span", { class: "detail" }, [dayLabel(p.date), name(p.kind === "income" ? p.to_account_id : p.from_account_id)].filter(Boolean).join("　"))),
        h("span", { class: `amount${p.kind === "income" ? " inc" : p.kind === "transfer" ? " muted" : ""}` }, p.kind === "income" ? plus(p.amount) : p.kind === "expense" ? minus(p.amount) : num(p.amount))))),
    ] : null,
    // 分割払い。記録の画面で支払回数を選ぶか、取引からあとから分割にすると入る
    paying.length ? [
      h("h2", { class: "block-head" }, h("span", {}, "分割払い"), h("span", { class: "sum" }, `残り ${num(paying.reduce((t, x) => t + x.remaining, 0))}`)),
      h("div", { class: "group" }, paying.map((x) => installmentCell(x, name))),
    ] : null,
  ];
}

// 分割払いの行。まだ請求に載っていない回の数と額を出す
function installmentCell(x, name, withCard = true) {
  const left = x.left ?? x.count - x.start_number + 1 - x.recorded;
  // 払い終えた回の割合を細い棒で出す
  const paid = Math.min(1, Math.max(0, (x.count - left) / x.count));
  return cell({ href: `#/installment/${x.id}`, class: "tall inst" },
    badge(null, "split", "#5E5CE6"),
    h("div", { class: "grow" },
      h("span", {}, shownName(x.payee) || name(x.category_id)),
      // 次回の請求月が省略されないよう、項目の区切りで折り返す
      h("span", { class: "detail wrap" }, [withCard ? name(x.card_id) : "", `残り${left}回`,
        x.next ? `次回：${monthTitle(x.next.month)}請求` : ""].filter(Boolean).map((t, i) => [i ? "　" : "", h("span", { class: "ph" }, t)])),
      h("div", { class: "bar inst-bar", role: "img", "aria-label": `${x.count}回のうち${x.count - left}回払い済み` }, h("div", { style: `width:${paid * 100}%` }))),
    h("span", { class: "amount" }, minus(x.remaining)));
}

async function recurringForm(id) {
  const list = await accounts();
  const r = id ? (await api("GET", "/api/recurring")).find((x) => x.id === Number(id)) : null;
  if (id && !r) throw new Error("見つかりません");
  // 繰り返しの支払いは、支払方法に出す設定に関わらずすべての資産とカードから選べる。借入は除く
  const payWith = live(list).filter((a) => a.type === "asset" || a.kind === "card" || a.id === r?.from_account_id);
  const expense = byType(list, "expense").filter((a) => a.origin !== "system" || a.seed_key === "unknown");
  let kind = r?.kind ?? "expense";
  let every = r?.every ?? "month";
  // 種類や繰り返しを切り替えても、入力した金額は残す
  let amt = r?.amount;
  const box = h("div", { class: "stack" });
  const draw = () => {
    const seg = (pairs, cur, set, label) => h("div", { class: "seg", role: "group", "aria-label": label },
      pairs.map(([k, l]) => h("button", { type: "button", "aria-pressed": String(cur === k), onclick: () => { amt = form.elements.amount.value; set(k); draw(); } }, l)));
    const form = h("form", { id: "recurring-form" },
      amountField(moneyInput({ name: "amount", class: "amount", "data-num": "", required: true, value: amt, "aria-label": "金額" })),
      seg([["month", "毎月"], ["year", "毎年"]], every, (v) => { every = v; }, "繰り返し"),
      group(
        field("開始日", h("input", { name: "first_date", type: "date", required: true, value: r?.first_date ?? today() })),
        kind !== "transfer" ? field(kind === "income" ? "収入元・内容" : "店名・内容", h("input", { name: "payee", value: r?.payee })) : null,
        kind === "expense" ? field("支払方法", h("select", { name: "from_account_id", "data-num": "", required: true }, sideOptions(payWith, r?.from_account_id, "選択してください"))) : null,
        kind === "expense" ? field("カテゴリ", categorySelect({ name: "category_id", required: true }, expense, "expense", r?.category_id, r ? null : "選択してください")) : null,
        kind === "income" ? field("入金先", h("select", { name: "to_account_id", "data-num": "", required: true }, options(byType(list, "asset"), r?.to_account_id, "選択してください"))) : null,
        kind === "income" ? field("カテゴリ", categorySelect({ name: "category_id", required: true }, byType(list, "income"), "income", r?.category_id, r ? null : "選択してください")) : null,
        kind === "transfer" ? field("振替元", h("select", { name: "from_account_id", "data-num": "", required: true }, sideOptions(byType(list, "asset", "liability"), r?.from_account_id, "選択してください"))) : null,
        kind === "transfer" ? field("振替先", h("select", { name: "to_account_id", "data-num": "", required: true }, sideOptions(byType(list, "asset", "liability"), r?.to_account_id, "選択してください"))) : null,
        field("メモ", h("input", { name: "memo", value: r?.memo }))),
      h("p", { class: "footnote", style: "margin:0;padding:0 4px" }, every === "year" ? "開始日と同じ月日に毎年自動で記録されます。" : "開始日と同じ日に毎月自動で記録されます（31日を指定すると毎月末日になります）。"),
      h("details", { class: "more", open: (r && (!r.shift_holiday || r.end_date || !r.active)) || undefined },
        h("summary", {}, "その他"),
        group(
          toggle("土日祝は翌営業日にずらす", h("input", { type: "checkbox", name: "shift_holiday", checked: r ? !!r.shift_holiday : true })),
          field("終了日", h("input", { name: "end_date", type: "date", value: r?.end_date })),
          r ? toggle("一時停止", h("input", { type: "checkbox", name: "paused", checked: !r.active })) : null)),
      r ? group(h("button", { type: "button", class: "cell danger", onclick: async () => {
        if (!confirm("この繰り返し設定を削除しますか？これまでに記録された取引は残ります。")) return;
        await api("DELETE", `/api/recurring/${r.id}`);
        toast("削除しました");
        goBack("#/plan");
      } }, "削除")) : null);
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const d = formData(form);
      if (d.category_id === NEW_CATEGORY) delete d.category_id;
      // 毎月末日(31日)の繰り返しを31日のない月の開始日で保存しても、末日のままにする
      const picked = Number(d.first_date.slice(8, 10));
      const monthEnd = new Date(Date.UTC(Number(d.first_date.slice(0, 4)), Number(d.first_date.slice(5, 7)), 0)).getUTCDate();
      const body = { kind, every, ...d, day: r && picked === Math.min(r.day, monthEnd) ? r.day : picked, shift_holiday: d.shift_holiday ? 1 : 0,
        end_date: d.end_date ?? null, active: d.paused ? 0 : 1 };
      delete body.paused;
      toast(r ? "保存しました" : "追加しました");
      saveAhead(() => (r ? api("PUT", `/api/recurring/${r.id}`, body) : api("POST", "/api/recurring", body)), () => goBack("#/plan"));
    });
    fill(box,
      sheetBar(seg([["expense", "支出"], ["income", "収入"], ["transfer", "振替"]], kind, (v) => { kind = v; }, "種類"),
        { form: "recurring-form", save: r ? "保存" : "追加", back: "#/plan" }),
      form);
  };
  draw();
  return box;
}

// ---- 明細の取り込み ----

// 照合の途中で別の画面へ移っても選んだものを失わないよう、取り込みが終わるまで覚えておく
let importState = null;

async function importView() {
  const list = await accounts(true);
  const cards = byType(list, "liability").filter((a) => a.kind === "card" && a.statement_import);
  const expense = byType(list, "expense");
  const out = h("div", { class: "stack" });
  const status = statusLine();
  const saved = importState;
  const form = h("form", {},
    group(
      field("カード", h("select", { name: "account_id", "data-num": "", required: true }, options(cards, saved?.accountId ?? cards[0]?.id))),
      field("明細CSV", h("input", { name: "file", type: "file", accept: ".csv,text/csv", required: !saved })),
      field("請求月", h("input", { name: "billing_month", type: "month", required: true, value: saved?.billingMonth ?? thisMonth() }))),
    h("button", { type: "submit" }, "照合する"),
    status.el);
  form.elements.file.addEventListener("change", () => {
    const m = /(\d{4})(\d{2})\.csv$/i.exec(form.elements.file.files[0]?.name ?? "");
    if (m) form.elements.billing_month.value = `${m[1]}-${m[2]}`;
  });

  async function preview(state) {
    status.show("明細を読み取り、カテゴリを判定しています…");
    try {
      const p = await api("POST", "/api/statements/preview", {
        account_id: state.accountId, billing_month: state.billingMonth, text: state.text,
      });
      importState = state;
      showPreview(p, state);
    } finally {
      status.clear();
    }
  }

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const file = form.elements.file.files[0];
    const accountId = Number(form.elements.account_id.value);
    const billingMonth = form.elements.billing_month.value;
    let state;
    if (file) {
      const buf = await file.arrayBuffer();
      // Vpass のCSVはShift_JIS。UTF-8で保存し直したものも読めるようにする
      let text = new TextDecoder("shift_jis").decode(buf);
      if (text.includes("�")) text = new TextDecoder("utf-8").decode(buf);
      state = { accountId, billingMonth, text, fileName: file.name, choices: {}, picked: {} };
    } else if (importState) {
      const same = importState.accountId === accountId && importState.billingMonth === billingMonth;
      state = { ...importState, accountId, billingMonth, choices: same ? importState.choices : {}, picked: same ? importState.picked : {} };
    } else return;
    const submit = form.querySelector('button[type="submit"]');
    submit.disabled = true;
    try { await preview(state); } catch (e) { toast(e.message); } finally { submit.disabled = false; }
  });

  function showPreview(p, state) {
    const { choices, picked } = state;
    const label = { matched: "自動照合された明細", choose: "確認が必要な明細", new: "新規登録される明細", duplicate: "取り込み済みの明細" };
    const open = p.rows.filter((r) => r.status !== "duplicate");
    const entryLabel = (c) => `${c.date.slice(5)} ${c.payee || "（内容なし）"} ${num(c.amount)}${c.paid_with ? `（${c.paid_with}）` : ""}`;
    const rowLabel = (r) => `${r.usageDate.slice(5)} ${r.merchant} ${num(r.paymentAmount)}`;
    const defaultLink = (r) => (r.status === "matched" ? r.match_entry_id : r.status === "new" ? "new" : "");
    const linkOf = (r) => choices[r.index]?.link ?? defaultLink(r);
    const findEntry = (id) => [...p.provisional, ...Object.values(picked)].find((c) => c.entry_id === id);
    const rows = new Map();
    const leftoverBox = h("div");

    function setLink(r, link, entry) {
      if (typeof link === "number" && entry) picked[link] = entry;
      // 同じ取引をほかの行に選んでいたら、その行は元に戻す
      if (typeof link === "number") {
        for (const other of open) {
          if (other !== r && linkOf(other) === link) choices[other.index] = { ...choices[other.index], link: other.status === "choose" ? undefined : "new" };
        }
      }
      choices[r.index] = { ...choices[r.index], link };
      refresh();
    }

    // すべての取引から、利用日に近い順に探す。支払方法の違う取引も選べる
    function openSearch(r, select) {
      const holder = select.parentElement.querySelector(".search-panel");
      if (holder) { holder.remove(); return; }
      const results = h("div");
      const input = h("input", { type: "search", placeholder: "店名・内容で検索", "aria-label": "取引を探す" });
      const panel = h("div", { class: "search-panel stack" }, input, results,
        h("button", { type: "button", class: "plain", onclick: () => panel.remove() }, "閉じる"));
      let timer;
      const load = async () => {
        try {
          const found = await api("GET", `/api/statements/linkable?date=${r.usageDate}&q=${encodeURIComponent(input.value)}`);
          fill(results, found.length === 0 ? h("p", { class: "sub" }, "一致する取引が見つかりません") : found.map((c) => h("button", {
            type: "button", class: "pick", onclick: () => { panel.remove(); setLink(r, c.entry_id, c); },
          }, h("span", {}, `${c.date.slice(5)} ${c.payee || "（内容なし）"}${c.paid_with ? `（${c.paid_with}）` : ""}`), h("span", {}, num(c.amount)))));
        } catch (e) { toast(e.message); }
      };
      input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(load, 250); });
      select.after(panel);
      load();
    }

    // 店名はその場で直せる。直した店名だけを送り、明細の利用先名からの置き換えとして覚える
    function importRow(r) {
      const choice = () => (choices[r.index] ??= {});
      const candidateIds = new Set(r.candidates.map((c) => c.entry_id));
      // 直していなければ、結びつけた取引の店名を出す
      const shown = () => {
        const link = linkOf(r);
        return choice().payee ?? (typeof link === "number" ? findEntry(link)?.payee || r.merchant : r.merchant);
      };
      const payee = h("input", { class: "import-payee", value: shown(), "aria-label": `${r.merchant}の店名`, onchange: () => {
        const v = payee.value.trim();
        delete choice().payee;
        if (v && v !== shown()) choice().payee = v;
        payee.value = shown();
        update();
      } });
      const statementName = h("span", { class: "footnote" }, `明細表記：${r.merchant}`);
      // 前に直した店名は勝手に当てず、行ごとに尋ねる
      const suggest = r.suggested_payee ? h("div", { class: "row import-ask" },
        h("span", { class: "question" }, `店名を「${r.suggested_payee}」に変更しますか？`),
        h("button", { type: "button", class: "plain small", onclick: () => {
          payee.value = r.suggested_payee;
          payee.dispatchEvent(new Event("change"));
        } }, "変更する")) : null;

      const select = h("select", { "aria-label": "照合する取引", onchange: () => {
        const v = select.value;
        if (v === "search") {
          select.value = String(linkOf(r));
          openSearch(r, select);
          return;
        }
        setLink(r, v === "new" || v === "skip" ? v : v === "" ? undefined : Number(v));
      } });
      // 登録した分割払いの回にあたる行は、その回にするか取り込まないかだけを選ぶ
      const planSelect = r.installment_id ? h("select", { "aria-label": "分割払いの回", onchange: (ev) => {
        choice().link = ev.target.value === "skip" ? "skip" : undefined;
      } }, h("option", { value: "" }, `分割払い（${r.installmentNumber}回目）として照合`), h("option", { value: "skip" }, "取り込まない")) : null;
      const installmentNote = r.installmentCount > 1 ? h("span", { class: "footnote" }, `分割 ${r.installmentNumber}/${r.installmentCount}回`) : null;
      const buildSelect = () => {
        const used = new Set(open.filter((o) => o !== r).map(linkOf).filter((v) => typeof v === "number"));
        const others = p.provisional.filter((c) => !candidateIds.has(c.entry_id));
        const extra = Object.values(picked).filter((c) => !candidateIds.has(c.entry_id) && !others.some((o) => o.entry_id === c.entry_id));
        const opt = (c) => h("option", { value: c.entry_id }, `${used.has(c.entry_id) ? "（他の行で選択中）" : ""}${entryLabel(c)}`);
        fill(select,
          r.status === "choose" ? h("option", { value: "" }, "選択してください") : null,
          r.candidates.map(opt),
          h("option", { value: "new" }, "新規取引として登録"),
          h("option", { value: "skip" }, "取り込まない"),
          others.length ? h("optgroup", { label: "このカードの仮の取引" }, others.map(opt)) : null,
          extra.length ? h("optgroup", { label: "選んだ取引" }, extra.map(opt)) : null,
          h("option", { value: "search" }, "他の取引から検索…"));
        select.value = String(linkOf(r) ?? "");
      };

      const ask = r.unclear && !r.charge_account_id;
      const question = ask ? h("span", { class: "question" }, `「${r.merchant}」は何のお店・サービスですか？`) : null;
      const note = ask ? h("input", { placeholder: "お店やサービスの内容（例：スーパー）", "aria-label": `${r.merchant}は何の店か`, value: choices[r.index]?.note, onchange: (ev) => {
        const v = ev.target.value.trim();
        if (v) choice().note = v;
        else delete choice().note;
      } }) : null;
      const category = r.charge_account_id ? null : h("select", { "aria-label": "カテゴリ", onchange: (ev) => {
        if (ev.target.value) choice().category_id = Number(ev.target.value);
        else delete choice().category_id;
      } }, options(r.paymentAmount < 0 ? [...expense, ...byType(list, "income")] : expense, choices[r.index]?.category_id ?? (ask ? null : r.category_id), ask ? "入力内容から自動分類" : null));
      const charge = r.charge_account_id ? h("span", { class: "sub" }, `${list.find((a) => a.id === r.charge_account_id)?.name}へのチャージ（振替）`) : null;

      function update() {
        buildSelect();
        if (choice().payee === undefined) payee.value = shown();
        statementName.hidden = payee.value === r.merchant;
        if (suggest) suggest.hidden = payee.value === r.suggested_payee;
        // カテゴリと、何の店かの問いは、新しい取引にするときだけ出す
        const isNew = linkOf(r) === "new";
        for (const el of [question, note, category, charge]) if (el) el.hidden = !isNew;
        // カテゴリの決まっていない行で新しい取引を選んだら、見えている選択肢をそのまま使う
        if (isNew && category && !ask && !r.category_id && !choice().category_id) choice().category_id = Number(category.value);
      }
      rows.set(r.index, update);
      return h("div", { class: "stack import-row" },
        h("div", { class: "row" },
          h("span", { class: "import-date" }, r.usageDate.slice(5)),
          payee,
          h("span", {}, num(r.paymentAmount))),
        statementName, installmentNote, suggest, planSelect ?? select, question, note, category, charge);
    }

    function refresh() {
      for (const update of rows.values()) update();
      const chosen = new Set(open.map(linkOf).filter((v) => typeof v === "number"));
      const left = p.provisional.filter((c) => !chosen.has(c.entry_id));
      // 前に取り込んだ行と分割の行は選べない。選べる行がなければ、選ぶ欄は出さずに理由を書く
      const linkable = open.filter((r) => !r.installment_id);
      fill(leftoverBox, left.length ? h("div", { class: "card" }, h("h2", {}, `照合されなかった仮の取引（${left.length}件）`),
        h("p", { class: "sub", style: "margin:0" }, linkable.length
          ? "対象の明細を選ぶと照合されます。翌月以降の請求分はそのままにしてください。"
          : "この明細には照合できる新しい明細行がありません。翌月以降の明細に記載されてから取り込んでください。"),
        left.map((c) => {
          const head = h("div", { class: "row" }, h("span", {}, `${c.date.slice(5)} ${c.payee}`), h("span", {}, num(c.amount)));
          if (!linkable.length) return h("div", { class: "import-row" }, head);
          const select = h("select", { "aria-label": `「${c.payee}」と照合する明細`, onchange: () => {
            const r = open.find((o) => o.index === Number(select.value));
            if (r) setLink(r, c.entry_id, c);
          } }, h("option", { value: "" }, "照合する明細を選択"), linkable.map((r) => h("option", { value: r.index }, rowLabel(r))));
          return h("div", { class: "stack import-row" }, head, select);
        })) : null);
    }

    const rowsBy = Map.groupBy(p.rows, (r) => r.status);
    const diff = p.declared_total === null ? null : p.declared_total - p.payment_total;
    const sections = ["choose", "new", "matched", "duplicate"].filter((s) => rowsBy.has(s)).map((status) => h("div", { class: "card" },
      h("h2", {}, `${label[status]}（${rowsBy.get(status).length}件）`),
      rowsBy.get(status).map((r) => status === "duplicate"
        ? h("div", { class: "row import-row" }, h("span", {}, `${r.usageDate.slice(5)} ${r.merchant}`), h("span", {}, num(r.paymentAmount)))
        : importRow(r))));
    fill(out,
      h("div", { class: "card" },
        h("div", { class: "row" }, h("span", {}, "明細の合計"), h("span", {}, p.declared_total === null ? "なし" : num(p.declared_total))),
        h("div", { class: "row" }, h("span", {}, "読み取り明細の合計"), h("span", {}, num(p.payment_total))),
        diff ? h("b", { class: "neg" }, `明細の合計と${yen(Math.abs(diff))}の差があります`) : null,
        open.length ? null : h("b", {}, "すべての明細が取り込み済みのため、新しく取り込む行はありません")),
      ...sections,
      leftoverBox,
      h("div", { class: "buttons" },
        h("button", { type: "button", class: "plain", onclick: () => { importState = null; route(); } }, "キャンセル"),
        h("button", { type: "button", onclick: async (ev) => {
          const button = ev.currentTarget;
          button.disabled = true;
          status.show("取り込んでいます…");
          try {
            const r = await api("POST", "/api/statements/commit", {
              account_id: state.accountId, billing_month: p.billing_month, text: state.text, file_name: state.fileName, choices,
            });
            importState = null;
            toast(`明細を取り込みました（照合：${r.linked}件、新規：${r.created}件）`);
            location.hash = `#/list?month=${p.billing_month}`;
          } catch (e) { toast(e.message); }
          finally {
            button.disabled = false;
            status.clear();
          }
        } }, "取り込む")));
    refresh();
  }

  if (saved) preview(saved).catch((e) => toast(e.message));
  return [subBar("カード明細の取り込み", { back: "#/accounts" }), cards.length ? form : h("p", { class: "sub" }, "明細取り込み対象のカードがありません。「資産と設定」画面からカードを登録してください。"), out];
}

// ---- 画面の切り替え ----

// 4つ目が true の画面は下から上がるシートとして出し、タブバーと記録ボタンを隠す
const routes = [
  [/^\/$/, home, "home"],
  [/^\/budget$/, planView, "plan"],
  [/^\/plan$/, planView, "plan"],
  [/^\/new$/, newEntry, null, true],
  [/^\/list$/, list, "list"],
  [/^\/entry\/(\d+)$/, editEntry, "list", true],
  [/^\/entry\/(\d+)\/split$/, splitForm, "list", true],
  [/^\/entry\/(\d+)\/merge$/, mergeView, "list", true],
  [/^\/duplicates$/, duplicatesView, "home"],
  [/^\/installment\/(\d+)$/, installmentView, "plan", true],
  [/^\/summary$/, summary, "summary"],
  [/^\/summary\/category$/, list, "summary"],
  [/^\/accounts$/, accountsView, "home"],
  [/^\/accounts\/new$/, newAccountView, "home", true],
  [/^\/account\/(\d+)\/edit$/, accountEditView, "home", true],
  [/^\/(?:account|check)\/(\d+)$/, accountView, "home"],
  [/^\/opening$/, openingView, "home", true],
  [/^\/categories$/, categoriesView, "home"],
  [/^\/advances$/, advancesView, "home"],
  [/^\/import$/, importView, "home"],
  [/^\/recurring$/, planView, "plan"],
  [/^\/recurring\/new$/, () => recurringForm(null), "plan", true],
  [/^\/recurring\/(\d+)$/, recurringForm, "plan", true],
  [/^\/planned\/(\d+)$/, editPlanned, "plan", true],
];

// 選ばれたタブの下のガラスを、指についてすべらせる
const tabbar = document.querySelector(".tabbar");
const tabGlider = tabbar?.querySelector(".tab-glider");
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
let gliderX = 0;
let gliderShown = false;

function placeTabGlider(animate = true) {
  if (!tabbar || !tabGlider) return;
  const active = tabbar.querySelector('a[data-tab][aria-current="page"]');
  if (!active) return;
  const bar = tabbar.getBoundingClientRect();
  const tab = active.getBoundingClientRect();
  const x = tab.left - bar.left - tabbar.clientLeft;
  const y = tab.top - bar.top - tabbar.clientTop;
  // 動いている途中に切り替えられたら、いま見えている位置からつなぐ
  let from = gliderX;
  const running = typeof tabGlider.getAnimations === "function" ? tabGlider.getAnimations() : [];
  if (running.length > 0) {
    try {
      const transform = getComputedStyle(tabGlider).transform;
      from = transform === "none" ? gliderX : new DOMMatrixReadOnly(transform).m41;
    } catch {
      from = gliderX;
    }
    for (const anim of running) anim.cancel();
  }
  tabGlider.style.setProperty("--x", `${x}px`);
  tabGlider.style.setProperty("--y", `${y}px`);
  tabGlider.style.setProperty("--w", `${tab.width}px`);
  tabGlider.style.setProperty("--h", `${tab.height}px`);
  tabGlider.style.transform = `translate3d(${x}px, 0, 0)`;
  if (!gliderShown) {
    gliderShown = true;
    gliderX = x;
    tabbar.classList.add("ready");
    return;
  }
  if (!animate || reducedMotion.matches || Math.abs(x - from) < 1 || typeof tabGlider.animate !== "function") {
    gliderX = x;
    return;
  }
  tabGlider.animate([
    { transform: `translate3d(${from}px, 0, 0)` },
    { transform: `translate3d(${x}px, 0, 0)` },
  ], { duration: 420, easing: "cubic-bezier(.22, 1.12, .36, 1)" });
  gliderX = x;
}

// ---- 動き ----

const SPRING = "cubic-bezier(.32, .72, 0, 1)";
const moving = () => !reducedMotion.matches && typeof document.body.animate === "function";

// iOS の Safari は、触ったときに何か聞いていないと :active を付けない
document.addEventListener("touchstart", () => {}, { passive: true });

// 内訳を押したら、高さをなめらかに開け閉めする
function foldDetails(d, open) {
  const from = d.getBoundingClientRect().height;
  for (const a of d.getAnimations()) a.cancel();
  d.open = open;
  const to = d.getBoundingClientRect().height;
  d.open = true;
  d.classList.toggle("closing", !open);
  d.style.overflow = "hidden";
  const anim = d.animate({ height: [`${from}px`, `${to}px`] }, { duration: open ? 380 : 300, easing: SPRING });
  if (open) {
    for (const c of d.children) {
      if (c.tagName !== "SUMMARY") c.animate({ opacity: [0, 1] }, { duration: 260, delay: 60, easing: "ease-out", fill: "backwards" });
    }
  }
  anim.onfinish = () => {
    d.open = open;
    d.classList.remove("closing");
    d.style.overflow = "";
  };
}
document.addEventListener("click", (e) => {
  const summary = e.target.closest?.("summary");
  const d = summary?.parentElement;
  if (!(d instanceof HTMLDetailsElement) || d.firstElementChild !== summary || !moving()) return;
  if (e.target.closest("input, select, textarea, button, a") && summary.contains(e.target.closest("input, select, textarea, button, a"))) return;
  e.preventDefault();
  foldDetails(d, d.classList.contains("closing") || !d.open);
});

// 数字が変わったら、前の額から数えて変える
function countUp(el, fromText) {
  const parse = (t) => {
    const m = t.replace(/,/g, "").match(/([−-]?)(\d+)/);
    return m ? (m[1] ? -1 : 1) * Number(m[2]) : null;
  };
  const from = parse(fromText);
  const to = parse(el.textContent);
  const node = [...el.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && /\d/.test(n.textContent));
  if (from === null || to === null || from === to || !node || !moving()) return;
  const end = node.textContent;
  const start = performance.now();
  const step = (now) => {
    if (!node.isConnected) return;
    const t = Math.min(1, (now - start) / 700);
    if (t >= 1) { node.textContent = end; return; }
    node.textContent = num(Math.round(from + (to - from) * (1 - (1 - t) ** 3)));
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
const heroText = new Map();
function keepHero(hash) {
  const hero = page.querySelector(".hero");
  if (!hero) return;
  const before = heroText.get(hash);
  heroText.set(hash, hero.textContent);
  if (before && before !== hero.textContent) countUp(hero, before);
}

// 画面の出入り。奥へ進むと右から、戻ると左から、タブを替えるとその場で浮かび上がる
const depth = (path) => (/^\/(list|plan|budget|summary|recurring)?$/.test(path) ? 0 : 1);
let shownPath = null;
let shownTab = null;
function enterPage(path, tab) {
  const before = shownPath;
  const beforeTab = shownTab;
  shownPath = path;
  shownTab = tab;
  page.classList.remove("entering");
  void page.offsetWidth;
  page.classList.add("entering");
  clearTimeout(enterPage.timer);
  enterPage.timer = setTimeout(() => page.classList.remove("entering"), 800);
  if (!before || before === path || !moving()) return;
  const dir = tab !== beforeTab ? 0 : Math.sign(depth(path) - depth(before));
  const frames = dir
    ? { transform: [`translate3d(${dir * 28}%, 0, 0)`, "none"], opacity: [0.4, 1] }
    : { transform: ["translate3d(0, 10px, 0)", "none"], opacity: [0, 1] };
  page.animate(frames, { duration: dir ? 420 : 280, easing: SPRING });
}

// 押したタブの絵を軽く弾ませる
function bounceTab() {
  const svg = tabbar?.querySelector('a[aria-current="page"] svg');
  if (svg && moving()) svg.animate({ transform: ["scale(1)", "scale(.82)", "scale(1.12)", "scale(1)"] }, { duration: 420, easing: "ease-out" });
}

// セグメントの選ばれた板を、押す前の位置から新しい位置へすべらせる。押したあとに描き直されても続けて動かす
let segTap = null;
document.addEventListener("pointerdown", (e) => {
  const seg = e.target.closest?.(".seg");
  const on = seg?.querySelector('button[aria-pressed="true"]');
  if (on) segTap = { key: seg.getAttribute("aria-label"), x: on.offsetLeft, w: on.offsetWidth, t: performance.now() };
}, true);
function syncSegs() {
  for (const seg of document.querySelectorAll(".seg")) {
    const on = seg.querySelector('button[aria-pressed="true"]');
    let thumb = seg.querySelector(":scope > .seg-thumb");
    if (!on || !on.offsetWidth) continue;
    if (!thumb) {
      thumb = h("span", { class: "seg-thumb", "aria-hidden": "true" });
      seg.prepend(thumb);
      seg.classList.add("thumbed");
    }
    const x = on.offsetLeft;
    const w = on.offsetWidth;
    if (thumb.dataset.x === String(x) && thumb.dataset.w === String(w)) continue;
    thumb.dataset.x = x;
    thumb.dataset.w = w;
    thumb.style.width = `${w}px`;
    thumb.style.transform = `translate3d(${x}px, 0, 0)`;
    const tap = segTap;
    if (tap && tap.key === seg.getAttribute("aria-label") && tap.x !== x && performance.now() - tap.t < 1500 && moving()) {
      segTap = null;
      thumb.animate({ transform: [`translate3d(${tap.x}px, 0, 0)`, `translate3d(${x}px, 0, 0)`], width: [`${tap.w}px`, `${w}px`] },
        { duration: 380, easing: "cubic-bezier(.22, 1.12, .36, 1)" });
    }
  }
}
let segFrame = 0;
const segWatch = new MutationObserver(() => {
  cancelAnimationFrame(segFrame);
  segFrame = requestAnimationFrame(syncSegs);
});
segWatch.observe(page, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-pressed"] });
segWatch.observe(sheet, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-pressed"] });
window.addEventListener("resize", () => { for (const t of document.querySelectorAll(".seg-thumb")) delete t.dataset.x; syncSegs(); });

// 入力中なら描き直さない
const typing = () => view.contains(document.activeElement) && /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName);

let routeRun = 0;
// page に描いてある画面。シートを閉じて同じ画面に戻ったら、スクロールの位置を保つ
let pageHash = null;
// シートを開いたときの page の位置。iOS ではシートを出している間に page の位置が先頭に戻ることがあるので、開く前に控える
let pageTop = 0;
// 履歴の項目ごとの page の位置。左端のスワイプや戻るで前の画面へ戻ったら、離れたときの位置に戻す
const entryTops = new Map();
let pageEntry = null;
let entrySeq = 0;
function currentEntry() {
  const k = history.state?.k;
  if (k) return k;
  const id = `${Date.now().toString(36)}-${++entrySeq}`;
  history.replaceState({ ...history.state, k: id }, "", location.href);
  return id;
}
const tabRoots = { home: "/", list: "/list", summary: "/summary", accounts: "/accounts" };
let sheetTimer = 0;

function showSheet(on) {
  clearTimeout(sheetTimer);
  document.body.classList.toggle("sheet", on);
  sheetLayer.setAttribute("aria-hidden", on ? "false" : "true");
  page.inert = on;
  document.querySelector(".dock").inert = on;
  // 閉じる動きが終わってから中身を消す
  if (!on) sheetTimer = setTimeout(() => sheet.replaceChildren(), 400);
}

async function render(found, path, params, fresh, served, run) {
  const match = path.match(found[0]) ?? [];
  fromReads = found[3] || fresh ? null : served;
  try {
    return await (match[1] ? found[1](match[1], params) : found[1](params));
  } catch (e) {
    return [h("h1", {}, "データを読み込めませんでした"), h("p", { class: "sub" }, e.message),
      h("button", { onclick: () => route({ fresh: true }) }, "再読み込み")];
  } finally {
    if (run === routeRun) fromReads = null;
  }
}

async function route(opts) {
  const { quiet = false, fresh = false } = opts instanceof Event ? {} : opts ?? {};
  const run = ++routeRun;
  if (!quiet) cancelAhead();
  const hash = location.hash || "#/";
  const [path, query] = (location.hash.slice(1) || "/").split("?");
  const params = new URLSearchParams(query ?? "");
  const found = routes.find(([re]) => re.test(path)) ?? routes[0];
  const isSheet = !!found[3];
  const wasSheet = document.body.classList.contains("sheet");
  if (pageEntry) entryTops.set(pageEntry, wasSheet ? pageTop : page.scrollTop);
  const entry = currentEntry();
  // 前に開いていた画面へ履歴をたどって戻ったときの位置
  const saved = !isSheet && !quiet && entry !== pageEntry ? entryTops.get(entry) : undefined;
  view = isSheet ? sheet : page;
  for (const a of document.querySelectorAll(".tabbar a[data-tab]")) {
    if (a.dataset.tab === found[2]) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  const tabChanged = !isSheet && found[2] !== document.body.dataset.tab;
  if (!quiet) placeTabGlider();
  if (tabChanged && document.body.dataset.tab) bounceTab();
  if (!isSheet) document.body.dataset.tab = found[2];
  const isMainTab = !isSheet && (
    path === "/" || path === "/summary" || path === "/plan" || path === "/budget" || path === "/recurring"
    || (path === "/list" && !params.get("provisional") && !params.get("unsure") && !params.get("category"))
  );
  if (!isSheet) {
    document.body.classList.toggle("subpage", !isMainTab);
    // 4つのメインタブでは一貫して右下に記録ボタンを出す
    document.body.classList.toggle("can-add", isMainTab);
  }
  if (isSheet && !wasSheet) pageTop = page.scrollTop;
  if (isSheet !== wasSheet) showSheet(isSheet);
  // 閉じる動きの間も、元の位置の画面が見えるようにする
  if (!isSheet && wasSheet && pageHash === hash) page.scrollTop = pageTop;
  // 保存に失敗したシートは、入力したままの中身で出し直す
  if (restore && restore.hash === hash) {
    view.replaceChildren(...restore.nodes);
    restore = null;
    return;
  }
  // シートを閉じて元の画面に戻るときは、同じ位置のまま描き直す
  const keep = quiet || (!isSheet && wasSheet && pageHash === hash) || saved !== undefined;
  const served = new Set();
  const back = (!isSheet && wasSheet) || saved !== undefined;
  const top = saved ?? (back ? pageTop : view.scrollTop);
  const content = await render(found, path, params, fresh && !quiet, served, run);
  if (run !== routeRun) return;
  view.replaceChildren(...[content].flat(Infinity).filter(Boolean));
  view.scrollTo(0, keep ? top : 0);
  // 描き直した直後は高さが決まりきらず位置が詰められることがあるので、次の描画でもう一度合わせる
  if (keep && back) requestAnimationFrame(() => { if (run === routeRun) page.scrollTo(0, top); });
  if (!isSheet) {
    if (!keep || saved !== undefined) enterPage(path, found[2]);
    pageEntry = entry;
    keepHero(hash);
    pageHash = hash;
  }
  // 記録や設定を直接開いたときは、下に置くタブの画面がまだないので描いておく
  if (isSheet && !page.childNodes.length) {
    const root = `#${tabRoots[found[2]] ?? "/"}`;
    const under = routes.find(([re]) => re.test(root.slice(1)));
    const below = await render(under, root.slice(1), new URLSearchParams(), true, null, run);
    if (run === routeRun && !page.childNodes.length) {
      page.replaceChildren(...[below].flat(Infinity).filter(Boolean));
      pageHash = root;
    }
  }
  if (quiet || !served.size) return;
  // 控えで描いた画面は後ろで読み直し、変わっていれば同じ位置のまま描き直す
  const before = [...served].map((p) => reads.get(p));
  await Promise.allSettled([...served].map((p) => api("GET", p)));
  if (run !== routeRun || [...served].every((p, i) => reads.get(p) === before[i])) return;
  if (typing()) return;
  route({ quiet: true });
}

window.addEventListener("resize", () => placeTabGlider(false));
if (document.fonts) document.fonts.ready.then(() => placeTabGlider(false));

// 保存したら前の画面に戻る。アプリを開いてすぐの画面なら、戻る先がないので決まった画面へ移る
let navigated = false;
function goBack(fallback) {
  if (navigated) history.back();
  else location.hash = fallback;
}

window.addEventListener("hashchange", () => { navigated = true; route(); });
// 今いるタブをもう一度押したときも、中身をサーバーから取り直す。ホーム画面のアプリには再読み込みがないため
for (const a of document.querySelectorAll(".tabbar a")) {
  a.addEventListener("click", () => { if (a.getAttribute("href") === (location.hash || "#/")) route({ fresh: true }); });
}
route();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
  // 画面のファイルは端末の控えから開く。新しい版は Service Worker が控えを差し替え、次にアプリを起動したときから使う。
  // 使っている途中で読み直すと、戻ったときに空の画面が挟まるので読み直さない
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.data?.type === "reauth") reauth();
  });
}
// ログインし直したあとの印を、アドレスから外す
if (new URLSearchParams(location.search).has("reauth")) history.replaceState(null, "", `/${location.hash}`);
