import { Hono } from "hono";
import type { Account, Entry, Env } from "./types";
import { classifyItems, classifyMerchants, classifyOne, learnItemRule, learnRule, merchantKey } from "./lib/classify";
import { addMonths, billingMonth, dayInMonth, monthOf, nextBankDay, todayJST } from "./lib/dates";
import {
  balanceOf, buildSimple, createEntry, deleteEntry, getAccount, getEntry, LedgerError, logChange,
  mergeEntries, resolveAccount, type SimpleInput, updateEntry,
} from "./lib/ledger";
import { dismissDuplicate, findDuplicates, mergeCandidates } from "./lib/duplicates";
import { calendarMonth } from "./lib/calendar";
import { loanOverview, payoffQuote } from "./lib/interest";
import { monthEndProjection, nextMonthBudget } from "./lib/budget";
import { balances, closeMonth, daily, monthSummary, yearSummary } from "./lib/reports";
import { evaluateReceipt, readReceipt } from "./lib/receipt-eval";
import {
  convertToInstallment, createInstallment, defaultPayments, installmentOf, deleteInstallment, getInstallment, type Installment,
  recordedPayments, resyncPlan, saveInstallment, schedule,
} from "./lib/installments";
import { openPlanned, type Planned, validatePlanned } from "./lib/planned";
import { type Recurring, recordRecurring, validate } from "./lib/recurring";
import { mcpResponse } from "./lib/mcp";
import { StatementParseError } from "./lib/smbc";
import { commitStatement, previewStatement } from "./lib/statement";

type App = { Bindings: Env; Variables: { user: string | null } };

const app = new Hono<App>();

app.use("/api/*", async (c, next) => {
  // Cloudflare Access を通ったリクエストには利用者のメールアドレスが付く。
  // Access の外から直接叩かれても全データを読み書きできないよう、ヘッダーが無ければ通さない。
  // 手元で動かすときだけ .dev.vars に ALLOW_LOCAL=1 を置いて外す。
  const user = c.req.header("cf-access-authenticated-user-email") ?? null;
  // エクスポートと MCP だけは、Worker の秘密 EXPORT_TOKEN を示せば通す(読み取り専用)。
  // MCP は Bearer を付けられない接続元もあるので、/api/mcp/<トークン> でも受ける
  const external = c.req.path === "/api/export" || c.req.path === "/api/mcp" || c.req.path.startsWith("/api/mcp/");
  const pathToken = c.req.path.startsWith("/api/mcp/") ? `Bearer ${decodeURIComponent(c.req.path.slice("/api/mcp/".length))}` : undefined;
  if (!user && external && await exportTokenOk(c.env, pathToken ?? c.req.header("authorization"))) {
    c.set("user", null);
    return next();
  }
  if (!user && external) {
    // 外部の接続元には、Access ではなくトークンの問題だと分かるように返す
    const sent = Boolean(pathToken ?? c.req.header("authorization"));
    if (!normalizeToken(c.env.EXPORT_TOKEN)) return c.json({ error: "サーバーに EXPORT_TOKEN が設定されていません" }, 401);
    return c.json({ error: sent ? "トークンが一致しません" : "Authorization: Bearer <トークン> がありません" }, 401);
  }
  if (!user && c.env.ALLOW_LOCAL !== "1" && c.req.path !== "/api/health") {
    return c.json({ error: "Cloudflare Access の認証がありません" }, 401);
  }
  c.set("user", user);
  await next();
});

/** Bearer のトークンを EXPORT_TOKEN と比べる。長さや中身の違いで時間が変わらないよう、ハッシュを定数時間で比べる */
/** 貼り付けで混じりやすい前後の空白、改行、引用符を落とす。32文字に満たなければ使わない */
function normalizeToken(v: string | undefined): string | null {
  const t = (v ?? "").trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  return t.length >= 32 ? t : null;
}

async function exportTokenOk(env: Env, header: string | undefined): Promise<boolean> {
  const secret = normalizeToken(env.EXPORT_TOKEN);
  const m = header?.match(/^Bearer\s+(.+)$/i);
  const sent = normalizeToken(m?.[1]);
  if (!secret || !sent) return false;
  const hash = async (v: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)));
  const [a, b] = await Promise.all([hash(sent), hash(secret)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

app.onError((err, c) => {
  if (err instanceof LedgerError) return c.json({ error: err.message }, err.status as 400);
  if (err instanceof StatementParseError) return c.json({ error: err.message }, 400);
  if (err instanceof SyntaxError) return c.json({ error: "送信データの形式が正しくありません" }, 400);
  console.error(err);
  return c.json({ error: "サーバーでエラーが発生しました" }, 500);
});

const int = (v: unknown, what: string): number => {
  const n = Number(v);
  if (!Number.isInteger(n)) throw new LedgerError(`${what}は整数で入力してください`);
  return n;
};

// ---- 口座とカテゴリ ----

const ACCOUNT_KINDS: Record<string, string[]> = {
  asset: ["cash", "bank", "emoney", "savings", "investment", "receivable"],
  liability: ["card", "loan", "bnpl"],
  income: ["category"],
  expense: ["category"],
};
async function checkPaymentAccount(db: D1Database, id: unknown) {
  if (id === undefined || id === null) return;
  const a = await getAccount(db, int(id, "引き落とし口座"));
  if (a.type !== "asset") throw new LedgerError("引き落とし口座には銀行口座などを選択してください");
}

const ACCOUNT_NUMBER_FIELDS: Record<string, { label: string; min: number; max: number }> = {
  closing_day: { label: "締め日", min: 1, max: 31 },
  payment_day: { label: "引き落とし日", min: 1, max: 31 },
  payment_account_id: { label: "引き落とし口座", min: 1, max: Number.MAX_SAFE_INTEGER },
  prepay_account_id: { label: "優先して引き落とす残高", min: 1, max: Number.MAX_SAFE_INTEGER },
  payment_amount: { label: "毎月の返済額", min: 0, max: Number.MAX_SAFE_INTEGER },
  check_interval_days: { label: "残高照合の間隔", min: 1, max: 3650 },
  sort_order: { label: "並び順", min: 0, max: Number.MAX_SAFE_INTEGER },
};
const ACCOUNT_FLAG_FIELDS = ["liquid", "pay_method", "statement_import", "archived"] as const;

/** 口座の数値とフラグの範囲を確かめ、数値に揃える。画面から来ない値もそのまま保存しない */
function checkAccountFields(body: Record<string, unknown>) {
  if ("name" in body && (typeof body.name !== "string" || !body.name.trim())) {
    throw new LedgerError("名前を入力してください");
  }
  for (const [k, f] of Object.entries(ACCOUNT_NUMBER_FIELDS)) {
    if (!(k in body) || body[k] === null) continue;
    const n = Number(body[k]);
    if (!Number.isInteger(n) || n < f.min || n > f.max) throw new LedgerError(`${f.label}の値が正しくありません`);
    body[k] = n;
  }
  if ("annual_rate" in body && body.annual_rate !== null) {
    const r = Number(body.annual_rate);
    if (!Number.isFinite(r) || r < 0 || r > 100) throw new LedgerError("年率の値が正しくありません");
    body.annual_rate = r;
  }
  if ("first_payment_date" in body && body.first_payment_date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(body.first_payment_date))) {
    throw new LedgerError("初回返済日が正しくありません");
  }
  if ("due_date" in body && body.due_date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(body.due_date))) {
    throw new LedgerError("返済期限が正しくありません");
  }
  for (const k of ACCOUNT_FLAG_FIELDS) {
    if (!(k in body) || body[k] === null) continue;
    const n = Number(body[k]);
    if (n !== 0 && n !== 1) throw new LedgerError("設定の値が正しくありません");
    body[k] = n;
  }
}

const EDITABLE = ["name", "liquid", "pay_method", "closing_day", "payment_day", "payment_account_id", "prepay_account_id",
  "payment_amount", "annual_rate", "first_payment_date", "due_date", "check_interval_days", "statement_card_name", "statement_import", "sort_order", "archived"] as const;

// カードで払ったり、カードから電子マネーにチャージしたりした日に対する、銀行からの引き落とし日
app.get("/api/accounts/:id/due", async (c) => {
  const a = await getAccount(c.env.DB, int(c.req.param("id"), "id"));
  const date = c.req.query("date") ?? todayJST();
  // 請求月が決まっている取引(分割払いの回など)は、利用日ではなく請求月から引き落とし日を出す
  const given = c.req.query("month");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new LedgerError("日付が正しくありません");
  if (given && !/^\d{4}-\d{2}$/.test(given)) throw new LedgerError("請求月が正しくありません");
  if (a.kind !== "card" || !a.closing_day || !a.payment_day) return c.json({ billing_month: null, date: null, payment_account_id: null });
  const month = given ?? billingMonth(date, a.closing_day, a.payment_day);
  return c.json({ billing_month: month, date: nextBankDay(dayInMonth(month, a.payment_day)), payment_account_id: a.payment_account_id });
});

// 日 date の終わりの帳簿の残高。残高照合で、入力した日の残高と比べるときに使う
app.get("/api/accounts/:id/balance", async (c) => {
  const a = await getAccount(c.env.DB, int(c.req.param("id"), "id"));
  const date = c.req.query("date") ?? todayJST();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new LedgerError("日付が正しくありません");
  return c.json({ date, balance: await balanceOf(c.env.DB, a, date) });
});

app.get("/api/accounts/:id/interest", async (c) => {
  const a = await getAccount(c.env.DB, int(c.req.param("id"), "id"));
  if (a.kind !== "loan" && a.kind !== "bnpl") throw new LedgerError("借入ではありません");
  return c.json(await loanOverview(c.env.DB, a));
});

// 返済日を決めない借入を、その日に返すときの利息と全額
app.get("/api/accounts/:id/payoff", async (c) => {
  const a = await getAccount(c.env.DB, int(c.req.param("id"), "id"));
  if (a.kind !== "loan" && a.kind !== "bnpl") throw new LedgerError("借入ではありません");
  const date = c.req.query("date") ?? todayJST();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new LedgerError("日付が正しくありません");
  return c.json(await payoffQuote(c.env.DB, a, date));
});

app.get("/api/accounts", async (c) => {
  const { results } = await c.env.DB
    .prepare("SELECT * FROM accounts ORDER BY CASE type WHEN 'asset' THEN 0 WHEN 'liability' THEN 1 WHEN 'expense' THEN 2 WHEN 'income' THEN 3 ELSE 4 END, sort_order, id")
    .all<Account>();
  return c.json(results);
});

app.post("/api/accounts", async (c) => {
  const body = await c.req.json<Partial<Account>>();
  const type = body.type ?? "asset";
  const kind = type === "income" || type === "expense" ? "category" : body.kind ?? "";
  if (!ACCOUNT_KINDS[type]?.includes(kind)) throw new LedgerError("種類が正しくありません");
  checkAccountFields(body as Record<string, unknown>);
  await checkPaymentAccount(c.env.DB, body.payment_account_id);
  await checkPaymentAccount(c.env.DB, body.prepay_account_id);
  // 財布、普通預金、電子マネーは手元資金に数える。定期預金や投資は別枠
  const liquid = body.liquid ?? (["cash", "bank", "emoney"].includes(kind) ? 1 : 0);
  const payMethod = body.pay_method ?? (["cash", "bank", "emoney", "card"].includes(kind) ? 1 : 0);
  const row = await c.env.DB
    .prepare(`INSERT INTO accounts (name, type, kind, liquid, pay_method, closing_day, payment_day, payment_account_id, prepay_account_id,
        payment_amount, annual_rate, first_payment_date, due_date, check_interval_days, statement_card_name, statement_import, sort_order, user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, (SELECT COALESCE(MAX(sort_order), 0) + 10 FROM accounts WHERE type = ?)), ?)
      RETURNING *`)
    .bind(body.name!.trim(), type, kind, liquid, payMethod, body.closing_day ?? null, body.payment_day ?? null,
      body.payment_account_id ?? null, body.prepay_account_id ?? null, body.payment_amount ?? null, body.annual_rate ?? null, body.first_payment_date ?? null, body.due_date ?? null, body.check_interval_days ?? null,
      body.statement_card_name ?? null, body.statement_import ?? 1, body.sort_order ?? null, type, c.get("user"))
    .first<Account>();
  return c.json(row, 201);
});

app.patch("/api/accounts/:id", async (c) => {
  const id = int(c.req.param("id"), "id");
  await getAccount(c.env.DB, id);
  const body = await c.req.json<Record<string, unknown>>();
  checkAccountFields(body);
  const cols = EDITABLE.filter((k) => k in body);
  if (cols.length === 0) throw new LedgerError("変更する項目がありません");
  if ("payment_account_id" in body) await checkPaymentAccount(c.env.DB, body.payment_account_id);
  if ("prepay_account_id" in body) await checkPaymentAccount(c.env.DB, body.prepay_account_id);
  const row = await c.env.DB
    .prepare(`UPDATE accounts SET ${cols.map((k) => `${k} = ?`).join(", ")} WHERE id = ? RETURNING *`)
    .bind(...cols.map((k) => body[k] ?? null), id)
    .first<Account>();
  // 締め日と引き落とし日をあとから入れたカードは、請求月のないまま残った利用に請求月を付ける
  if (row?.kind === "card" && row.closing_day && row.payment_day) {
    const { results } = await c.env.DB
      .prepare(`SELECT DISTINCT e.id, e.date FROM entries e JOIN lines l ON l.entry_id = e.id
        WHERE l.account_id = ? AND l.amount < 0 AND e.billing_month IS NULL AND e.kind NOT IN ('card_payment', 'opening', 'income')`)
      .bind(id).all<{ id: number; date: string }>();
    if (results.length) await c.env.DB.batch(results.map((e) => c.env.DB.prepare("UPDATE entries SET billing_month = ? WHERE id = ?")
      .bind(billingMonth(e.date, row.closing_day!, row.payment_day!), e.id)));
  }
  return c.json(row);
});

/** 並び順を、渡したidの順に付け直す */
app.post("/api/accounts/order", async (c) => {
  const { ids } = await c.req.json<{ ids: number[] }>();
  if (!Array.isArray(ids) || ids.length === 0) throw new LedgerError("並び替える項目を指定してください");
  const db = c.env.DB;
  await db.batch(ids.map((id, i) => db.prepare("UPDATE accounts SET sort_order = ? WHERE id = ?").bind((i + 1) * 10, int(id, "id"))));
  return c.json({ ok: true });
});

/** カテゴリの統合。過去の取引と学んだ対応を統合先に移し、統合元は隠す */
app.post("/api/categories/:id/merge", async (c) => {
  const db = c.env.DB;
  const from = await getAccount(db, int(c.req.param("id"), "id"));
  const { into } = await c.req.json<{ into: number }>();
  const to = await resolveAccount(db, int(into, "統合先"));
  if (from.id === to.id) throw new LedgerError("同じカテゴリには統合できません");
  if (from.type !== to.type || (from.type !== "expense" && from.type !== "income")) {
    throw new LedgerError("同じ種類のカテゴリどうしだけ統合できます");
  }
  if (from.origin === "system") throw new LedgerError("このカテゴリは統合できません");
  const { results } = await db
    .prepare(`SELECT substr(e.report_date, 1, 7) AS month, SUM(l.amount) AS amount FROM lines l
      JOIN entries e ON e.id = l.entry_id WHERE l.account_id = ? GROUP BY month`)
    .bind(from.id)
    .all<{ month: string; amount: number }>();
  const sign = from.type === "income" ? -1 : 1;
  const delta: Record<string, Record<string, number>> = {};
  for (const r of results) delta[r.month] = { [from.id]: -sign * r.amount, [to.id]: sign * r.amount };
  await db.batch([
    db.prepare("UPDATE lines SET account_id = ? WHERE account_id = ?").bind(to.id, from.id),
    db.prepare("UPDATE category_rules SET account_id = ? WHERE account_id = ?").bind(to.id, from.id),
    db.prepare("UPDATE accounts SET merged_into_id = ? WHERE merged_into_id = ?").bind(to.id, from.id),
    db.prepare("UPDATE accounts SET archived = 1, merged_into_id = ? WHERE id = ?").bind(to.id, from.id),
  ]);
  // 予算の表ができたら、ここで予算も統合先に移す
  await logChange(db, "merge_category", delta, `カテゴリ統合：「${from.name}」→「${to.name}」`);
  return c.json({ merged: from.id, into: to.id, moved_months: results.length });
});

app.get("/api/rules", async (c) => {
  const { results } = await c.env.DB
    .prepare(`SELECT r.*, a.name AS account_name FROM category_rules r JOIN accounts a ON a.id = r.account_id
      ORDER BY r.origin DESC, r.pattern`)
    .all();
  return c.json(results);
});

app.post("/api/rules", async (c) => {
  const { pattern, match, account_id } = await c.req.json<{ pattern: string; match?: string; account_id: number }>();
  const key = merchantKey(pattern ?? "");
  if (!key) throw new LedgerError("利用先名を入力してください");
  await resolveAccount(c.env.DB, int(account_id, "カテゴリ"));
  await c.env.DB
    .prepare(`INSERT INTO category_rules (pattern, match, account_id, origin, user_id) VALUES (?, ?, ?, 'user', ?)
      ON CONFLICT (pattern, match) DO UPDATE SET account_id = excluded.account_id, origin = 'user'`)
    .bind(key, match === "contains" ? "contains" : "exact", account_id, c.get("user"))
    .run();
  return c.json({ ok: true }, 201);
});

app.delete("/api/rules/:id", async (c) => {
  await c.env.DB.prepare("DELETE FROM category_rules WHERE id = ?").bind(int(c.req.param("id"), "id")).run();
  return c.json({ ok: true });
});

app.post("/api/classify", async (c) => {
  const { merchants } = await c.req.json<{ merchants: string[] }>();
  const map = await classifyMerchants(c.env, (merchants ?? []).slice(0, 200));
  return c.json(Object.fromEntries(map));
});

/** 1件だけ先に分類して、保存前に画面で確かめられるようにする */
app.post("/api/classify/one", async (c) => {
  const { payee } = await c.req.json<{ payee?: string }>();
  const text = String(payee ?? "").trim().slice(0, 200);
  if (!text) return c.json({ category_id: null, category_name: null, category_source: null });
  const guess = await classifyOne(c.env, text);
  if (!guess) return c.json({ category_id: null, category_name: null, category_source: null });
  const account = await getAccount(c.env.DB, guess.account_id);
  return c.json({ category_id: account.id, category_name: account.name, category_source: guess.source });
});

// ---- 開始残高 ----

/**
 * 使い始めに、分かっている口座の残高だけを入れる。口座ごとに1件の開始残高の仕訳にし、入れ直すと置き換える。
 * カードの未払いと借入は、借りている額を正の数で入れる。
 */
app.post("/api/opening", async (c) => {
  const db = c.env.DB;
  const { date, balances: list } = await c.req.json<{ date?: string; balances: { account_id: number; amount: number }[] }>();
  const day = date ?? todayJST();
  const equity = await db.prepare("SELECT * FROM accounts WHERE kind = 'opening'").first<Account>();
  const ids: number[] = [];
  for (const b of list ?? []) {
    const a = await getAccount(db, int(b.account_id, "口座"));
    const amount = int(b.amount, "残高");
    if (a.type !== "asset" && a.type !== "liability") throw new LedgerError(`${a.name} には残高がありません`);
    const signed = a.type === "asset" ? amount : -amount;
    const autoKey = `opening:${a.id}`;
    const existing = await db.prepare("SELECT id FROM entries WHERE auto_key = ?").bind(autoKey).first<{ id: number }>();
    const lines = [{ account_id: a.id, amount: signed }, { account_id: equity!.id, amount: -signed }];
    if (amount === 0) {
      if (existing) await deleteEntry(db, existing.id);
      continue;
    }
    if (existing) {
      await updateEntry(db, existing.id, { date: day, report_date: day }, lines, "開始残高の変更");
      ids.push(existing.id);
    } else {
      ids.push(await createEntry(db, {
        date: day, kind: "opening", payee: `${a.name} 開始残高`, source: "opening", auto_key: autoKey, user_id: c.get("user"),
      }, lines));
    }
  }
  return c.json({ entries: ids });
});

// ---- 取引 ----

async function withLines(db: D1Database, entries: Entry[]) {
  if (entries.length === 0) return [];
  const out = [];
  for (let i = 0; i < entries.length; i += 90) {
    const chunk = entries.slice(i, i + 90);
    const { results } = await db
      .prepare(`SELECT l.entry_id, l.account_id, l.amount, a.name, a.type, a.kind FROM lines l
        JOIN accounts a ON a.id = l.account_id WHERE l.entry_id IN (${chunk.map(() => "?").join(",")}) ORDER BY l.id`)
      .bind(...chunk.map((e) => e.id))
      .all<{ entry_id: number; account_id: number; amount: number; name: string; type: string; kind: string }>();
    for (const e of chunk) out.push({ ...e, lines: results.filter((l) => l.entry_id === e.id) });
  }
  return out;
}

app.get("/api/entries", async (c) => {
  const q = c.req.query();
  const where: string[] = [];
  const args: unknown[] = [];
  if (q.month) {
    where.push("e.report_date BETWEEN ? AND ?");
    args.push(`${q.month}-01`, `${q.month}-31`);
  }
  if (q.q) {
    where.push("(e.payee LIKE ? OR e.memo LIKE ?)");
    args.push(`%${q.q}%`, `%${q.q}%`);
  }
  if (q.account_id) {
    where.push("EXISTS (SELECT 1 FROM lines l WHERE l.entry_id = e.id AND l.account_id = ?)");
    args.push(Number(q.account_id));
  }
  if (q.provisional) where.push("e.provisional = 1");
  if (q.kind) {
    where.push("e.kind = ?");
    args.push(String(q.kind));
  }

  // 一覧は cursor で続きを読む。cursor は最後に返した行の「日付|id」
  const paged = q.paged === "1" || q.cursor !== undefined;
  if (q.cursor) {
    const [date, id] = String(q.cursor).split("|");
    if (!date || !id || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isInteger(Number(id))) {
      throw new LedgerError("読み込み位置の指定が正しくありません");
    }
    where.push("(e.date < ? OR (e.date = ? AND e.id < ?))");
    args.push(date, date, Number(id));
  }
  let limit = paged ? 50 : 500;
  if (q.limit !== undefined) {
    const n = int(q.limit, "limit");
    if (n < 1) throw new LedgerError("取得件数は1以上で指定してください");
    limit = Math.min(n, paged ? 200 : 1000);
  }

  // 次があるかを知るために、1件多く取る
  const fetchLimit = paged ? limit + 1 : limit;
  const { results } = await c.env.DB
    .prepare(`SELECT e.* FROM entries e ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY e.date DESC, e.id DESC LIMIT ${fetchLimit}`)
    .bind(...args)
    .all<Entry>();
  if (!paged) return c.json(await withLines(c.env.DB, results));

  const page = results.slice(0, limit);
  const last = page[page.length - 1];
  return c.json({
    entries: await withLines(c.env.DB, page),
    next_cursor: results.length > limit && last ? `${last.date}|${last.id}` : null,
  });
});

app.get("/api/entries/:id", async (c) => {
  const { entry } = await getEntry(c.env.DB, int(c.req.param("id"), "id"));
  const [full] = await withLines(c.env.DB, [entry]);
  const { results: recoveries } = await c.env.DB
    .prepare("SELECT * FROM entries WHERE related_entry_id = ? ORDER BY date").bind(entry.id).all<Entry>();
  const key = installmentOf(entry.auto_key);
  const plan = key ? await c.env.DB.prepare("SELECT * FROM installments WHERE id = ?").bind(key.id).first<Installment>() : null;
  return c.json({
    ...full, recoveries: await withLines(c.env.DB, recoveries),
    installment: plan ? { id: plan.id, number: key!.number, count: plan.count, card_id: plan.card_id, category_id: plan.category_id } : null,
  });
});

type EntryInput = Omit<SimpleInput, "items"> & {
  learn?: boolean;
  items?: { name?: string; category_id: number; amount: number }[];
  /** 予定を確かめて記録するときの、その予定の id */
  planned_id?: number;
  /** カードの分割払いにするときの支払回数と、手数料の合計 */
  installment_count?: number;
  installment_fee?: number;
};

app.post("/api/entries", async (c) => {
  const env = c.env;
  const input = await c.req.json<EntryInput>();
  let categorySource = "user";
  if (input.kind === "expense" && input.items?.length) {
    // 品目ごとに選んだカテゴリを覚え、次のレシートから使う
    for (const item of input.items) if (item.name) await learnItemRule(env.DB, item.name, item.category_id);
  } else if (input.kind === "expense" && !input.category_id) {
    // カテゴリが空ならAIに決めさせる
    const guess = input.payee ? await classifyOne(env, input.payee) : null;
    const fallback = await env.DB.prepare("SELECT id FROM accounts WHERE seed_key = 'other'").first<{ id: number }>();
    input.category_id = guess?.account_id ?? (await resolveAccount(env.DB, fallback!.id)).id;
    categorySource = guess?.source ?? "none";
  }
  if (input.kind === "expense" && input.learn === true && !input.items?.length && input.category_id && input.payee) {
    // 保存の前に見せたAIの判断を直したときは、次から同じ店をそのカテゴリにする
    await learnRule(env.DB, input.payee, input.category_id);
  }
  let planned: Planned | null = null;
  if (input.planned_id !== undefined) {
    planned = await env.DB.prepare("SELECT * FROM planned WHERE id = ?").bind(int(input.planned_id, "予定")).first<Planned>();
    if (!planned) throw new LedgerError("予定が見つかりません", 404);
    if (planned.entry_id) throw new LedgerError("この予定はすでに記録済みです");
  }
  if (input.installment_count !== undefined && Number(input.installment_count) > 1) {
    if (input.kind !== "expense" || input.items?.length || input.advance || planned) {
      throw new LedgerError("分割払いにできるのは、カテゴリが1つで立て替えのない支出だけです");
    }
    const p = await createInstallment(env.DB, {
      card_id: int(input.from_account_id, "支払方法"), category_id: input.category_id!, payee: input.payee, memo: input.memo,
      date: input.date, amount: int(input.amount, "金額"), count: int(input.installment_count, "支払回数"),
      fee: input.installment_fee === undefined ? 0 : int(input.installment_fee, "手数料"), user_id: c.get("user"),
    });
    const [first] = await recordedPayments(env.DB, p.id);
    return c.json({ id: first?.entry.id ?? null, installment_id: p.id, category_id: input.category_id, category_source: categorySource }, 201);
  }
  const { fields, lines } = await buildSimple(env.DB, input);
  const id = await createEntry(env.DB, {
    ...fields, source: planned ? "planned" : "manual", category_source: categorySource, user_id: c.get("user"),
    auto_key: planned ? `planned:${planned.id}` : null,
  }, lines);
  if (planned) await env.DB.prepare("UPDATE planned SET entry_id = ? WHERE id = ?").bind(id, planned.id).run();
  return c.json({ id, category_id: input.category_id, category_source: categorySource }, 201);
});

app.put("/api/entries/:id", async (c) => {
  const db = c.env.DB;
  const id = int(c.req.param("id"), "id");
  const { entry, lines: oldLines } = await getEntry(db, id);
  const input = await c.req.json<EntryInput>();
  const key = installmentOf(entry.auto_key);
  const plan = key ? await db.prepare("SELECT * FROM installments WHERE id = ?").bind(key.id).first<Installment>() : null;
  if (plan) {
    // 分割払いの購入と回は、店とカテゴリを分割払い全体で直す。メモだけはその回のもの
    const category = input.category_id ?? plan.category_id;
    const next = { ...plan, payee: input.payee ?? plan.payee, category_id: (await resolveAccount(db, category)).id };
    await saveInstallment(db, next);
    await resyncPlan(db, next);
    if (input.memo !== undefined) await updateEntry(db, id, { memo: input.memo });
    if (category !== plan.category_id && input.learn !== false && next.payee) await learnRule(db, next.payee, next.category_id);
    return c.json({ id });
  }
  if (!["expense", "income", "transfer"].includes(entry.kind)) {
    // 開始残高、引き落とし、回収、調整は、メモだけ直せる
    await updateEntry(db, id, { memo: input.memo ?? entry.memo });
    return c.json({ id });
  }
  if (entry.source === "statement") {
    // 明細から作った取引は、日付、金額、カードを明細のまま保つ
    input.date = entry.date;
    if (entry.kind === "income") {
      // キャッシュバックはカードに入る収入。カードと額は明細のまま
      const card = oldLines.find((l) => l.amount > 0)!;
      input.amount = card.amount;
      input.to_account_id = card.account_id;
    } else {
      const card = oldLines.find((l) => l.amount < 0)!;
      input.amount = -card.amount;
      input.from_account_id = card.account_id;
    }
  }
  const { fields, lines } = await buildSimple(db, input, { cardIncome: entry.source === "statement" && entry.kind === "income" });
  if (entry.source === "statement") {
    fields.provisional = 0;
    fields.billing_month = entry.billing_month;
  }
  const oldCategory = oldLines.find((l) => l.amount > 0 && l.account_id !== input.to_account_id)?.account_id;
  const categoryChanged = input.category_id !== undefined && input.category_id !== oldCategory;
  await updateEntry(db, id, { ...fields, category_source: categoryChanged ? "user" : entry.category_source, unconfirmed: 0 }, lines);
  if (categoryChanged && input.kind === "expense" && input.learn !== false && (input.payee ?? entry.payee)) {
    await learnRule(db, input.payee ?? entry.payee, input.category_id!);
  }
  return c.json({ id });
});

/**
 * AIやキーワード表が決めたカテゴリを、まとめて確かめる。
 * 各行の category_id がいまのカテゴリと違えば付け替え、同じならそのまま確定する。
 * どちらも利用先とカテゴリの対応を覚えるので、次から同じ店は確かめる一覧に出ない。
 */
app.post("/api/entries/confirm-categories", async (c) => {
  const db = c.env.DB;
  const { items } = await c.req.json<{ items?: { id: number; category_id: number }[] }>();
  if (!Array.isArray(items) || items.length === 0) throw new LedgerError("確認対象の取引がありません");
  if (items.length > 500) throw new LedgerError("一度に確定できるのは500件までです");
  const categories = new Map<number, Account>();
  let changed = 0;
  let confirmed = 0;
  const learned = new Map<string, number>();
  for (const item of items) {
    const { entry, lines } = await getEntry(db, int(item.id, "id"));
    if (entry.kind !== "expense" || !["ai", "keyword", "none"].includes(entry.category_source ?? "")) continue;
    const cid = int(item.category_id, "カテゴリ");
    if (!categories.has(cid)) {
      const a = await resolveAccount(db, cid);
      if (a.type !== "expense") throw new LedgerError("支出のカテゴリを選択してください");
      categories.set(cid, a);
    }
    const category = categories.get(cid)!;
    const { results: types } = await db
      .prepare(`SELECT id FROM accounts WHERE type = 'expense' AND id IN (${lines.map(() => "?").join(",")})`)
      .bind(...lines.map((l) => l.account_id))
      .all<{ id: number }>();
    const expenseIds = new Set(types.map((t) => t.id));
    const expenseLines = lines.filter((l) => expenseIds.has(l.account_id));
    // 品目ごとに分けた取引は、1つのカテゴリに付け替えると内訳が消えるので、カテゴリはそのままにする
    const swap = expenseLines.length === 1 && expenseLines[0].account_id !== category.id;
    const newLines = swap ? lines.map((l) => (l === expenseLines[0] ? { ...l, account_id: category.id } : l)) : undefined;
    await updateEntry(db, entry.id, { category_source: "user" }, newLines, "カテゴリを確認");
    if (swap) changed++;
    confirmed++;
    if (entry.payee && expenseLines.length === 1) learned.set(entry.payee, swap ? category.id : expenseLines[0].account_id);
  }
  for (const [payee, accountId] of learned) await learnRule(db, payee, accountId);
  return c.json({ confirmed, changed });
});

// 二重に記録した取引を1件にまとめる。明細から取り込んだほうを残す
app.get("/api/entries/:id/merge-candidates", async (c) => {
  const id = int(c.req.param("id"), "id");
  await getEntry(c.env.DB, id);
  return c.json(await mergeCandidates(c.env.DB, id));
});

app.post("/api/entries/:id/merge", async (c) => {
  const id = int(c.req.param("id"), "id");
  const { with: other } = await c.req.json<{ with: number }>();
  const kept = await mergeEntries(c.env.DB, id, int(other, "統合する取引"));
  return c.json({ id: kept });
});

app.get("/api/duplicates", async (c) => c.json(await findDuplicates(c.env.DB)));

app.post("/api/duplicates/dismiss", async (c) => {
  const { a, b } = await c.req.json<{ a: number; b: number }>();
  await dismissDuplicate(c.env.DB, int(a, "取引"), int(b, "取引"));
  return c.json({ ok: true });
});

app.delete("/api/entries/:id", async (c) => {
  const id = int(c.req.param("id"), "id");
  // 分割払いの回だけを消すと、毎日の記録で作り直してしまう。分割払いの画面でやめてもらう
  const { entry } = await getEntry(c.env.DB, id);
  if (installmentOf(entry.auto_key)) throw new LedgerError("分割払いの購入と各回は個別に削除できません。分割払いの画面から分割を解除してください");
  // 予定から記録した取引を消したときは、予定もいっしょに消す
  await c.env.DB.prepare("DELETE FROM planned WHERE entry_id = ?").bind(id).run();
  await deleteEntry(c.env.DB, id);
  return c.json({ ok: true });
});

// ---- 分割払い ----

/** 分割払いの一覧。記録した回数と、まだ払っていない額 */
app.get("/api/installments", async (c) => {
  const db = c.env.DB;
  const { results } = await db.prepare("SELECT * FROM installments ORDER BY purchase_date DESC, id DESC").all<Installment>();
  const { results: cards } = await db.prepare("SELECT * FROM accounts WHERE kind = 'card'").all<Account>();
  const today = todayJST();
  return c.json(await Promise.all(results.map(async (p) => {
    const card = cards.find((a) => a.id === p.card_id)!;
    const recorded = new Set((await recordedPayments(db, p.id)).map((r) => r.number));
    const rest = schedule(p, card).filter((x) => x.number >= p.start_number && !recorded.has(x.number));
    return { ...p, recorded: recorded.size, left: rest.length, remaining: rest.reduce((s, x) => s + x.amount, 0), next: rest[0] ?? null, done: rest.length === 0, today };
  })));
});

/** 分割払いと、回ごとの請求月、支払額、記録した取引 */
app.get("/api/installments/:id", async (c) => {
  const db = c.env.DB;
  const p = await getInstallment(db, int(c.req.param("id"), "id"));
  const card = await getAccount(db, p.card_id);
  const recorded = await recordedPayments(db, p.id);
  const payments = schedule(p, card).filter((x) => x.number >= p.start_number).map((x) => {
    const r = recorded.find((e) => e.number === x.number);
    return { ...x, entry_id: r?.entry.id ?? null, confirmed: !!r && r.entry.statement_import_id !== null && r.entry.provisional === 0 };
  });
  return c.json({ ...p, payments });
});

/**
 * 分割の中身を直す。回数か手数料を変えると支払額を割り直す。
 * 支払額を直接渡したときはそれを使う(明細や利用明細の通知に載った額に合わせるとき)。
 */
app.put("/api/installments/:id", async (c) => {
  const db = c.env.DB;
  const p = await getInstallment(db, int(c.req.param("id"), "id"));
  const body = await c.req.json<Partial<Installment> & { fee?: number }>();
  const next: Installment = { ...p };
  const labels = { category_id: "カテゴリ", count: "支払回数", principal: "利用額", first_payment: "1回目の支払額", payment: "2回目以降の支払額" } as const;
  for (const k of ["category_id", "count", "principal", "first_payment", "payment"] as const) {
    if (body[k] !== undefined) next[k] = int(body[k], labels[k]);
  }
  if (body.payee !== undefined) next.payee = String(body.payee);
  if (body.memo !== undefined) next.memo = String(body.memo);
  if (body.first_month !== undefined) next.first_month = String(body.first_month);
  if (body.fee !== undefined || ((body.count !== undefined || body.principal !== undefined) && body.payment === undefined)) {
    const fee = body.fee !== undefined ? int(body.fee, "手数料") : p.first_payment + p.payment * (p.count - 1) - p.principal;
    if (fee < 0) throw new LedgerError("手数料は円単位で入力してください");
    Object.assign(next, defaultPayments(next.principal, next.count, fee));
  }
  next.category_id = (await resolveAccount(db, next.category_id)).id;
  await saveInstallment(db, next);
  await resyncPlan(db, next);
  return c.json(next);
});

/** 分割をやめる。明細で確かめた回の記録は残す */
app.delete("/api/installments/:id", async (c) => {
  await deleteInstallment(c.env.DB, int(c.req.param("id"), "id"));
  return c.json({ ok: true });
});

/** あとから分割。カードで払った支出を分割払いにする */
app.post("/api/entries/:id/installment", async (c) => {
  const body = await c.req.json<{ count: number; fee?: number; first_month?: string }>();
  const p = await convertToInstallment(c.env.DB, int(c.req.param("id"), "id"), {
    count: int(body.count, "支払回数"), fee: body.fee === undefined ? 0 : int(body.fee, "手数料"),
    first_month: body.first_month || undefined,
  });
  return c.json(p, 201);
});

// ---- 繰り返し ----

const RECURRING_COLS = ["kind", "amount", "every", "day", "shift_holiday", "first_date", "end_date",
  "from_account_id", "to_account_id", "category_id", "payee", "memo", "active"] as const;

function recurringFrom(body: Partial<Recurring>, base?: Recurring): Recurring {
  const r = { ...(base ?? { active: 1, shift_holiday: 1, every: "month", payee: "", memo: "", end_date: null }), ...body } as Recurring;
  r.amount = int(r.amount, "金額");
  r.day = int(r.day ?? Number(String(r.first_date ?? "").slice(8, 10)), "日");
  if (r.every !== "year") r.every = "month";
  r.shift_holiday = r.shift_holiday ? 1 : 0;
  r.active = r.active ? 1 : 0;
  return r;
}

app.get("/api/recurring", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM recurring ORDER BY active DESC, day, id").all<Recurring>();
  return c.json(results);
});

app.post("/api/recurring", async (c) => {
  const db = c.env.DB;
  const r = recurringFrom(await c.req.json<Partial<Recurring>>());
  await validate(db, r);
  const row = await db
    .prepare(`INSERT INTO recurring (${RECURRING_COLS.join(", ")}, user_id) VALUES (${RECURRING_COLS.map(() => "?").join(", ")}, ?) RETURNING *`)
    .bind(...RECURRING_COLS.map((k) => r[k] ?? null), c.get("user"))
    .first<Recurring>();
  // 始める日が今日までなら、その回をすぐ記録する
  await recordRecurring(db);
  return c.json(row, 201);
});

app.put("/api/recurring/:id", async (c) => {
  const db = c.env.DB;
  const id = int(c.req.param("id"), "id");
  const old = await db.prepare("SELECT * FROM recurring WHERE id = ?").bind(id).first<Recurring>();
  if (!old) throw new LedgerError("繰り返し取引が見つかりません", 404);
  const r = recurringFrom(await c.req.json<Partial<Recurring>>(), old);
  await validate(db, r);
  const row = await db
    .prepare(`UPDATE recurring SET ${RECURRING_COLS.map((k) => `${k} = ?`).join(", ")} WHERE id = ? RETURNING *`)
    .bind(...RECURRING_COLS.map((k) => r[k] ?? null), id)
    .first<Recurring>();
  await recordRecurring(db);
  return c.json(row);
});

/** 繰り返しを消す。これまでに記録した取引は残す */
app.delete("/api/recurring/:id", async (c) => {
  await c.env.DB.prepare("DELETE FROM recurring WHERE id = ?").bind(int(c.req.param("id"), "id")).run();
  return c.json({ ok: true });
});

// ---- 一度きりの予定 ----

const PLANNED_COLS = ["kind", "amount", "date", "from_account_id", "to_account_id", "category_id", "payee", "memo"] as const;

function plannedFrom(body: Partial<Planned>, base?: Planned): Planned {
  const p = { ...(base ?? { payee: "", memo: "" }), ...body } as Planned;
  p.amount = int(p.amount, "金額");
  if (p.amount <= 0) throw new LedgerError("金額を入力してください");
  return p;
}

/** まだ記録していない予定。due=1 なら今日までに来たものだけ */
app.get("/api/planned", async (c) => c.json(await openPlanned(c.env.DB, c.req.query("due") ? todayJST() : undefined)));

app.get("/api/planned/:id", async (c) => {
  const p = await c.env.DB.prepare("SELECT * FROM planned WHERE id = ?").bind(int(c.req.param("id"), "id")).first<Planned>();
  if (!p) throw new LedgerError("予定が見つかりません", 404);
  return c.json(p);
});

app.post("/api/planned", async (c) => {
  const db = c.env.DB;
  const p = plannedFrom(await c.req.json<Partial<Planned>>());
  await validatePlanned(db, p);
  const row = await db
    .prepare(`INSERT INTO planned (${PLANNED_COLS.join(", ")}, user_id) VALUES (${PLANNED_COLS.map(() => "?").join(", ")}, ?) RETURNING *`)
    .bind(...PLANNED_COLS.map((k) => p[k] ?? null), c.get("user"))
    .first<Planned>();
  return c.json(row, 201);
});

app.put("/api/planned/:id", async (c) => {
  const db = c.env.DB;
  const id = int(c.req.param("id"), "id");
  const old = await db.prepare("SELECT * FROM planned WHERE id = ?").bind(id).first<Planned>();
  if (!old) throw new LedgerError("予定が見つかりません", 404);
  if (old.entry_id) throw new LedgerError("記録済みの予定は、該当する取引の画面から編集してください");
  const p = plannedFrom(await c.req.json<Partial<Planned>>(), old);
  await validatePlanned(db, p);
  const row = await db
    .prepare(`UPDATE planned SET ${PLANNED_COLS.map((k) => `${k} = ?`).join(", ")} WHERE id = ? RETURNING *`)
    .bind(...PLANNED_COLS.map((k) => p[k] ?? null), id)
    .first<Planned>();
  return c.json(row);
});

/** 予定をやめる。記録した後の予定は、取引を消すといっしょに消える */
app.delete("/api/planned/:id", async (c) => {
  await c.env.DB.prepare("DELETE FROM planned WHERE id = ? AND entry_id IS NULL").bind(int(c.req.param("id"), "id")).run();
  return c.json({ ok: true });
});

// ---- 立て替えと回収 ----

app.get("/api/advances", async (c) => {
  const open = c.req.query("all") ? "" : "AND e.settled = 0";
  const { results } = await c.env.DB
    .prepare(`SELECT e.*,
        (SELECT SUM(l.amount) FROM lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = e.id AND a.type = 'expense') AS total,
        COALESCE((SELECT SUM(l.amount) FROM entries r JOIN lines l ON l.entry_id = r.id JOIN accounts a ON a.id = l.account_id
          WHERE r.related_entry_id = e.id AND r.kind = 'recovery' AND a.type = 'asset'), 0) AS recovered
      FROM entries e WHERE e.advance = 1 ${open} ORDER BY e.date DESC`)
    .all<Entry & { total: number; recovered: number }>();
  return c.json(results.map((r) => ({ ...r, remaining: r.total - r.recovered })));
});

/** 回収を記録する。受け取った口座の残高が増え、同じ額だけ元の取引の支出が減る */
app.post("/api/entries/:id/recoveries", async (c) => {
  const db = c.env.DB;
  const { entry, lines } = await getEntry(db, int(c.req.param("id"), "id"));
  if (!entry.advance) throw new LedgerError("立て替え払いの取引ではありません");
  const body = await c.req.json<{ date?: string; account_id: number; amount: number; counterparty?: string }>();
  const amount = int(body.amount, "金額");
  if (amount <= 0) throw new LedgerError("回収金額を入力してください");
  const to = await resolveAccount(db, int(body.account_id, "入金先"));
  if (to.type !== "asset") throw new LedgerError("入金先を選択してください");
  const ids = lines.map((l) => l.account_id);
  const { results: cats } = await db
    .prepare(`SELECT id FROM accounts WHERE type = 'expense' AND id IN (${ids.map(() => "?").join(",")})`)
    .bind(...ids).all<{ id: number }>();
  // 品目ごとに分けた支出も、元の割合のまま回収分を減らす
  const byCategory = new Map<number, number>();
  for (const l of lines) if (cats.some((x) => x.id === l.account_id)) byCategory.set(l.account_id, (byCategory.get(l.account_id) ?? 0) + l.amount);
  const total = [...byCategory.values()].reduce((s, v) => s + v, 0);
  if (total <= 0) throw new LedgerError("元の取引に支出のカテゴリがありません");
  const recovered = (await db
    .prepare(`SELECT COALESCE(SUM(l.amount), 0) AS s FROM entries r JOIN lines l ON l.entry_id = r.id
      JOIN accounts a ON a.id = l.account_id WHERE r.related_entry_id = ? AND r.kind = 'recovery' AND a.type = 'asset'`)
    .bind(entry.id).first<{ s: number }>())?.s ?? 0;
  if (amount > total - recovered) {
    throw new LedgerError(`回収金額が未回収額（${(total - recovered).toLocaleString("ja-JP")}円）を超えています`);
  }
  const shares = [...byCategory].map(([account_id, v]) => {
    const exact = (amount * v) / total;
    const base = Math.floor(exact);
    return { account_id, base, fraction: exact - base };
  });
  // 円未満の端数は、割合の大きいところから1円ずつ足す
  const rest = amount - shares.reduce((s, x) => s + x.base, 0);
  shares.sort((a, b) => b.fraction - a.fraction || b.base - a.base);
  for (let i = 0; i < rest; i++) shares[i].base++;
  const id = await createEntry(db, {
    date: body.date ?? todayJST(),
    report_date: entry.report_date,
    kind: "recovery",
    payee: entry.payee ? `${entry.payee}の回収` : "立て替えの回収",
    counterparty: body.counterparty ?? null,
    related_entry_id: entry.id,
    user_id: c.get("user"),
  }, [{ account_id: to.id, amount },
    ...shares.filter((s) => s.base !== 0).map((s) => ({ account_id: s.account_id, amount: -s.base }))]);
  return c.json({ id }, 201);
});

app.post("/api/entries/:id/settle", async (c) => {
  const id = int(c.req.param("id"), "id");
  const { settled } = await c.req.json<{ settled?: boolean }>().catch(() => ({ settled: true }));
  await c.env.DB.prepare("UPDATE entries SET settled = ? WHERE id = ?").bind(settled === false ? 0 : 1, id).run();
  return c.json({ ok: true });
});

// ---- カード明細 ----

app.post("/api/statements/preview", async (c) => {
  const body = await c.req.json<{ account_id: number; billing_month: string; text: string }>();
  return c.json(await previewStatement(c.env, int(body.account_id, "カード"), body.billing_month, body.text ?? ""));
});

app.post("/api/statements/commit", async (c) => {
  const body = await c.req.json<{
    account_id: number; billing_month: string; text: string; file_name?: string;
    choices?: Record<string, { link?: number | "new" | "skip"; category_id?: number }>;
  }>();
  let r2Key: string | undefined;
  if (c.env.BUCKET) {
    r2Key = `statements/${body.account_id}/${body.billing_month}-${Date.now()}.csv`;
    await c.env.BUCKET.put(r2Key, body.text, { httpMetadata: { contentType: "text/csv; charset=utf-8" } });
  }
  return c.json(await commitStatement(c.env, int(body.account_id, "カード"), body.billing_month, body.text ?? "",
    body.choices ?? {}, { file_name: body.file_name, r2_key: r2Key, user_id: c.get("user") }));
});

// 明細の行に結びつけられる取引。明細とまだ結びついていない支出を、利用日に近い順に返す。支払方法は問わない
app.get("/api/statements/linkable", async (c) => {
  const date = c.req.query("date");
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return c.json({ error: "日付は「YYYY-MM-DD」形式で入力してください" }, 400);
  const q = (c.req.query("q") ?? "").trim();
  const like = `%${q}%`;
  const { results } = await c.env.DB
    .prepare(`SELECT e.id AS entry_id, e.date, e.payee, e.provisional,
        (SELECT SUM(l.amount) FROM lines l WHERE l.entry_id = e.id AND l.amount > 0) AS amount,
        (SELECT GROUP_CONCAT(a.name, '、') FROM lines l JOIN accounts a ON a.id = l.account_id
          WHERE l.entry_id = e.id AND l.amount < 0) AS paid_with
      FROM entries e
      WHERE e.kind = 'expense' AND e.statement_key IS NULL
        AND (e.auto_key IS NULL OR e.auto_key NOT LIKE 'installment:%') AND (? = '' OR e.payee LIKE ? OR e.memo LIKE ?)
      ORDER BY ABS(julianday(e.date) - julianday(?)), e.id DESC LIMIT 50`)
    .bind(q, like, like, date)
    .all();
  return c.json(results);
});

app.get("/api/statements", async (c) => {
  const { results } = await c.env.DB
    .prepare(`SELECT s.*, a.name AS account_name FROM statement_imports s JOIN accounts a ON a.id = s.account_id
      ORDER BY s.billing_month DESC, s.id DESC`)
    .all();
  return c.json(results);
});

// ---- 棚卸し ----

/**
 * 実際の残高を入れて、家計簿上の残高との差を出す。adjust が true なら差額を調整の仕訳にする。
 * 調整の相手は、投資の口座なら評価損益、借入なら利息・手数料、それ以外は使途不明。
 */
app.post("/api/balance-checks", async (c) => {
  const db = c.env.DB;
  const body = await c.req.json<{ account_id: number; date?: string; actual: number; adjust?: boolean }>();
  const a = await getAccount(db, int(body.account_id, "口座"));
  if (a.type !== "asset" && a.type !== "liability") throw new LedgerError("残高を管理する口座を選択してください");
  const date = body.date ?? todayJST();
  const actual = int(body.actual, "残高");
  const book = await balanceOf(db, a, date);
  const diff = actual - book;
  let adjustmentId: number | null = null;
  if (body.adjust && diff !== 0) {
    const counterKey = a.kind === "investment" ? null : a.kind === "loan" || a.kind === "bnpl" ? "interest" : "unknown";
    const counter = counterKey
      ? await db.prepare("SELECT * FROM accounts WHERE seed_key = ?").bind(counterKey).first<Account>()
      : await db.prepare("SELECT * FROM accounts WHERE kind = 'valuation'").first<Account>();
    const signed = a.type === "asset" ? diff : -diff;
    adjustmentId = await createEntry(db, {
      date, kind: "adjustment", payee: `${a.name} 残高調整`, source: "balance_check", user_id: c.get("user"),
    }, [{ account_id: a.id, amount: signed }, { account_id: (await resolveAccount(db, counter!.id)).id, amount: -signed }]);
  }
  const row = await db
    .prepare(`INSERT INTO balance_checks (account_id, date, actual, book, adjustment_entry_id, user_id)
      VALUES (?, ?, ?, ?, ?, ?) RETURNING *`)
    .bind(a.id, date, actual, book, adjustmentId, c.get("user"))
    .first();
  return c.json({ ...row, diff }, 201);
});

app.get("/api/balance-checks", async (c) => {
  const accountId = c.req.query("account_id");
  const { results } = await c.env.DB
    .prepare(`SELECT b.*, a.name AS account_name FROM balance_checks b JOIN accounts a ON a.id = b.account_id
      ${accountId ? "WHERE b.account_id = ?" : ""} ORDER BY b.date DESC, b.id DESC LIMIT 200`)
    .bind(...(accountId ? [Number(accountId)] : []))
    .all();
  return c.json(results);
});

// ---- 集計 ----

app.get("/api/calendar", async (c) => {
  const month = c.req.query("month") ?? monthOf(todayJST());
  if (!/^\d{4}-\d{2}$/.test(month)) throw new LedgerError("月は「YYYY-MM」形式で入力してください");
  return c.json(await calendarMonth(c.env.DB, month));
});

app.get("/api/balances", async (c) => c.json(await balances(c.env.DB)));

/** ホームの「確かめること」の件数だけを返す。明細行や一覧は取らない */
app.get("/api/counts", async (c) => {
  const month = monthOf(todayJST());
  const results = await c.env.DB.batch([
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM entries WHERE provisional = 1"),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM entries WHERE advance = 1 AND settled = 0"),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM entries WHERE kind = 'expense'
      AND report_date BETWEEN ? AND ? AND category_source IN ('ai', 'keyword', 'none')`).bind(`${month}-01`, `${month}-31`),
    // 繰り返しが自動で記録し、まだ確かめていない回
    c.env.DB.prepare(`SELECT e.id, e.date, e.kind, e.payee,
      (SELECT SUM(amount) FROM lines WHERE entry_id = e.id AND amount > 0) AS amount
      FROM entries e WHERE e.unconfirmed = 1 ORDER BY e.date, e.id`),
  ]);
  const count = (r: D1Result) => Number((r.results?.[0] as { n?: number } | undefined)?.n ?? 0);
  return c.json({ provisional: count(results[0]), advances: count(results[1]), unsure: count(results[2]),
    unconfirmed: results[3].results ?? [], duplicates: (await findDuplicates(c.env.DB)).length });
});

app.get("/api/budget", async (c) => c.json(await nextMonthBudget(c.env.DB)));
app.get("/api/month-end", async (c) => c.json(await monthEndProjection(c.env.DB)));

app.get("/api/summary/month", async (c) => {
  const month = c.req.query("month") ?? monthOf(todayJST());
  return c.json(await monthSummary(c.env.DB, month));
});

app.get("/api/summary/year", async (c) => {
  const year = c.req.query("year");
  return c.json(await yearSummary(c.env.DB, year ? int(year, "年") : undefined));
});

/** 月末のまとめを作る(作り直す) */
app.post("/api/reports/:month", async (c) => {
  const month = c.req.param("month");
  if (!/^\d{4}-\d{2}$/.test(month)) throw new LedgerError("月は「YYYY-MM」形式で入力してください");
  return c.json(await closeMonth(c.env.DB, month));
});

app.get("/api/settings", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT key, value FROM settings").all<{ key: string; value: string }>();
  return c.json(Object.fromEntries(results.map((r) => [r.key, r.value])));
});

app.put("/api/settings", async (c) => {
  const body = await c.req.json<Record<string, string | number>>();
  const allowed: Record<string, (v: string) => boolean> = {
    year_start_month: (v) => v === "1" || v === "4",
    budget_buffer: (v) => /^\d{1,9}$/.test(v),
  };
  const stmts = [];
  for (const [k, v] of Object.entries(body)) {
    const value = String(v);
    if (!allowed[k]?.(value)) throw new LedgerError("設定の値が正しくありません");
    stmts.push(c.env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(k, value));
  }
  if (stmts.length) await c.env.DB.batch(stmts);
  return c.json({ ok: true });
});

// ---- レシート読み取りの比較検証 ----

/** レシートの写真を読み、店、日付、合計と、品目ごとのカテゴリの候補を返す。写真は保存しない */
app.post("/api/receipts/read", async (c) => {
  const form = await c.req.formData();
  const file = form.get("image");
  if (!(file instanceof File)) throw new LedgerError("レシートの画像を選択してください");
  if (file.size > 8_000_000) throw new LedgerError("画像のサイズが大きすぎます（8MB以下にしてください）");
  const receipt = await readReceipt(c.env, new Uint8Array(await file.arrayBuffer()), file.type || "image/jpeg");
  const items = receipt.items.filter((i) => i.name && Number.isInteger(i.amount));
  const cats = await classifyItems(c.env, items.map((i) => i.name));
  return c.json({ ...receipt, items: items.map((i, n) => ({ ...i, ...cats[n] })) });
});

app.post("/api/dev/receipt-eval", async (c) => {
  if (c.env.ENABLE_RECEIPT_EVAL !== "1") return c.json({ error: "比較検証は無効です" }, 404);
  const form = await c.req.formData();
  const file = form.get("image");
  if (!(file instanceof File)) throw new LedgerError("画像ファイルを選択してください");
  if (file.size > 8_000_000) throw new LedgerError("画像のサイズが大きすぎます（8MB以下にしてください）");
  const models = String(form.get("models") ?? "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 4);
  return c.json(await evaluateReceipt(c.env, new Uint8Array(await file.arrayBuffer()), file.type || "image/jpeg", models));
});

// ---- エクスポート ----

/** 外に出す表。entry_changes は変更の履歴 */
const EXPORT_TABLES = [
  "accounts", "entries", "lines", "category_rules", "merchant_names", "recurring", "planned", "installments",
  "statement_imports", "statement_links", "balance_checks", "month_reports", "entry_changes", "settings",
] as const;

/**
 * すべてのデータを JSON で返す。tables は D1 の行そのまま、computed は画面と同じ計算の結果。
 * ?tables=entries,lines で表を絞る。?computed=0 で計算を省く
 */
app.get("/api/export", async (c) => {
  const want = c.req.query("tables")?.split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = want?.filter((t) => !(EXPORT_TABLES as readonly string[]).includes(t));
  if (unknown?.length) throw new LedgerError(`指定されたテーブル名が見つかりません：${unknown.join(", ")}`);
  const names = want?.length ? want : [...EXPORT_TABLES];
  const rows = await c.env.DB.batch(names.map((t) => c.env.DB.prepare(`SELECT * FROM ${t} ORDER BY 1`)));
  const tables = Object.fromEntries(names.map((t, i) => [t, rows[i].results]));
  const today = todayJST();
  const out: Record<string, unknown> = { exported_at: new Date().toISOString(), today, tables };
  if (c.req.query("computed") !== "0") {
    const month = monthOf(today);
    const [bal, summary, year, monthEnd, budget] = await Promise.all([
      balances(c.env.DB), monthSummary(c.env.DB, month), yearSummary(c.env.DB), monthEndProjection(c.env.DB), nextMonthBudget(c.env.DB),
    ]);
    out.computed = { balances: bal, month_summary: summary, year_summary: year, month_end: monthEnd, next_month_budget: budget };
  }
  c.header("cache-control", "no-store");
  return c.json(out);
});

// ---- MCP ----

const mcp = (c: { req: { raw: Request }; env: Env }) => mcpResponse(c.req.raw, (path) =>
  // 道具は既存の GET の API を中で呼ぶ。外から来た認証はここで済んでいる
  Promise.resolve(app.fetch(new Request(new URL(path, c.req.raw.url), {
    headers: { "cf-access-authenticated-user-email": "mcp@internal" },
  }), c.env)));
app.all("/api/mcp", (c) => mcp(c));
app.all("/api/mcp/:token", (c) => mcp(c));

app.get("/api/health", (c) => c.json({ ok: true, today: todayJST(), next_month: addMonths(monthOf(todayJST()), 1) }));

app.all("/api/*", (c) => c.json({ error: "見つかりません" }, 404));

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(daily(env));
  },
} satisfies ExportedHandler<Env>;

export { app };
