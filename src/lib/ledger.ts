// 仕訳の読み書き。取引を書き込むときは必ずここを通し、変更の記録も同時に残す。

import type { Account, Entry, Line } from "../types";
import { billingMonth, monthOf } from "./dates";

export class LedgerError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export type EntryFields = Partial<Omit<Entry, "id" | "created_at" | "updated_at">> & {
  date: string;
  kind: string;
};

const entryColumns = [
  "date", "report_date", "kind", "payee", "memo", "source", "provisional", "billing_month",
  "statement_import_id", "statement_key", "category_source", "advance", "settled",
  "related_entry_id", "counterparty", "auto_key", "user_id", "unconfirmed",
] as const;

export async function getAccount(db: D1Database, id: number): Promise<Account> {
  const a = await db.prepare("SELECT * FROM accounts WHERE id = ?").bind(id).first<Account>();
  if (!a) throw new LedgerError("指定された項目が見つかりません", 404);
  return a;
}

/** 統合されたカテゴリをたどって、今使われているカテゴリを返す */
export async function resolveAccount(db: D1Database, id: number): Promise<Account> {
  let a = await getAccount(db, id);
  for (let i = 0; a.merged_into_id && i < 10; i++) a = await getAccount(db, a.merged_into_id);
  return a;
}

export async function getEntry(db: D1Database, id: number): Promise<{ entry: Entry; lines: Line[] }> {
  const entry = await db.prepare("SELECT * FROM entries WHERE id = ?").bind(id).first<Entry>();
  if (!entry) throw new LedgerError("指定された取引が見つかりません", 404);
  const { results } = await db
    .prepare("SELECT account_id, amount FROM lines WHERE entry_id = ? ORDER BY id")
    .bind(id)
    .all<Line>();
  return { entry, lines: results };
}

function validateLines(lines: Line[]) {
  if (lines.length < 2) throw new LedgerError("仕訳には2行以上が必要です");
  for (const l of lines) {
    if (!Number.isInteger(l.amount)) throw new LedgerError("金額は円単位の整数にしてください");
  }
  const sum = lines.reduce((s, l) => s + l.amount, 0);
  if (sum !== 0) throw new LedgerError(`借方と貸方の合計が一致しません（差額：${sum}円）`);
}

type Delta = Record<string, Record<string, number>>;

/** カテゴリ(収入と支出)ごとの増減を、集計月ごとに求める */
async function categoryDelta(db: D1Database, before: { month: string; lines: Line[] } | null,
  after: { month: string; lines: Line[] } | null): Promise<Delta> {
  const ids = new Set([...(before?.lines ?? []), ...(after?.lines ?? [])].map((l) => l.account_id));
  if (ids.size === 0) return {};
  const { results } = await db
    .prepare(`SELECT id FROM accounts WHERE type IN ('income', 'expense') AND id IN (${[...ids].map(() => "?").join(",")})`)
    .bind(...ids)
    .all<{ id: number }>();
  const categories = new Set(results.map((r) => r.id));
  const delta: Delta = {};
  const add = (month: string, lines: Line[], sign: number) => {
    for (const l of lines) {
      if (!categories.has(l.account_id)) continue;
      const m = (delta[month] ??= {});
      m[l.account_id] = (m[l.account_id] ?? 0) + sign * l.amount;
      if (m[l.account_id] === 0) delete m[l.account_id];
    }
  };
  if (before) add(before.month, before.lines, -1);
  if (after) add(after.month, after.lines, 1);
  for (const k of Object.keys(delta)) if (Object.keys(delta[k]).length === 0) delete delta[k];
  return delta;
}

function changeStatement(db: D1Database, entryId: number | null, action: string, delta: Delta, summary: string) {
  const months = Object.keys(delta);
  return db
    .prepare("INSERT INTO entry_changes (entry_id, action, months, delta, summary) VALUES (?, ?, ?, ?, ?)")
    .bind(entryId, action, JSON.stringify(months), JSON.stringify(delta), summary);
}

const KIND_LABELS: Record<string, string> = {
  expense: "支出",
  income: "収入",
  transfer: "振替",
  opening: "開始残高",
  adjustment: "残高調整",
  recovery: "回収",
  card_payment: "カード引き落とし",
};

export function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? kind;
}

function describe(e: Pick<Entry, "date" | "payee" | "kind">) {
  return `${e.date} ${e.payee || kindLabel(e.kind)}`;
}

/** 仕訳を新しく作る。作った取引のidを返す */
export async function createEntry(db: D1Database, fields: EntryFields, lines: Line[]): Promise<number> {
  validateLines(lines);
  const values = { report_date: fields.date, ...fields };
  const cols = entryColumns.filter((c) => values[c] !== undefined);
  const inserted = await db
    .prepare(`INSERT INTO entries (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")}) RETURNING id`)
    .bind(...cols.map((c) => values[c] ?? null))
    .first<{ id: number }>();
  const id = inserted!.id;
  const delta = await categoryDelta(db, null, { month: monthOf(values.report_date!), lines });
  await db.batch([
    ...lines.map((l) =>
      db.prepare("INSERT INTO lines (entry_id, account_id, amount) VALUES (?, ?, ?)").bind(id, l.account_id, l.amount)),
    changeStatement(db, id, "create", delta, `追加 ${describe(values as Entry)}`),
  ]);
  return id;
}

/** 仕訳を書き換える。lines を渡したときは明細行を入れ替える */
export async function updateEntry(db: D1Database, id: number, fields: Partial<EntryFields>, lines?: Line[],
  reason = "変更"): Promise<void> {
  const before = await getEntry(db, id);
  if (lines) validateLines(lines);
  const merged = { ...before.entry, ...fields } as Entry;
  if (fields.date && fields.report_date === undefined && before.entry.report_date === before.entry.date) {
    merged.report_date = fields.date;
  }
  const cols = entryColumns.filter((c) => c in fields || c === "report_date");
  const stmts: D1PreparedStatement[] = [
    db.prepare(`UPDATE entries SET ${cols.map((c) => `${c} = ?`).join(", ")}, updated_at = datetime('now') WHERE id = ?`)
      .bind(...cols.map((c) => merged[c] ?? null), id),
  ];
  const newLines = lines ?? before.lines;
  if (lines) {
    stmts.push(db.prepare("DELETE FROM lines WHERE entry_id = ?").bind(id));
    for (const l of lines) {
      stmts.push(db.prepare("INSERT INTO lines (entry_id, account_id, amount) VALUES (?, ?, ?)").bind(id, l.account_id, l.amount));
    }
  }
  // 回収は元の取引の日で集計するので、元の取引の日が変わったら回収の集計日も動かす
  if (merged.report_date !== before.entry.report_date) {
    stmts.push(db.prepare("UPDATE entries SET report_date = ? WHERE related_entry_id = ? AND kind = 'recovery'")
      .bind(merged.report_date, id));
  }
  const delta = await categoryDelta(db,
    { month: monthOf(before.entry.report_date), lines: before.lines },
    { month: monthOf(merged.report_date), lines: newLines });
  stmts.push(changeStatement(db, id, "update", delta, `${reason} ${describe(merged)}`));
  await db.batch(stmts);
}

export async function deleteEntry(db: D1Database, id: number): Promise<void> {
  const before = await getEntry(db, id);
  const { results: recoveries } = await db
    .prepare("SELECT id FROM entries WHERE related_entry_id = ?").bind(id).all<{ id: number }>();
  for (const r of recoveries) await deleteEntry(db, r.id);
  const delta = await categoryDelta(db, { month: monthOf(before.entry.report_date), lines: before.lines }, null);
  await db.batch([
    db.prepare("DELETE FROM lines WHERE entry_id = ?").bind(id),
    db.prepare("UPDATE balance_checks SET adjustment_entry_id = NULL WHERE adjustment_entry_id = ?").bind(id),
    db.prepare("DELETE FROM entries WHERE id = ?").bind(id),
    changeStatement(db, id, "delete", delta, `削除 ${describe(before.entry)}`),
  ]);
}

export async function logChange(db: D1Database, action: string, delta: Delta, summary: string) {
  await changeStatement(db, null, action, delta, summary).run();
}

/** 口座の残高。資産は借方残(正)、負債は貸方残を正にして返す */
export async function balanceOf(db: D1Database, account: Pick<Account, "id" | "type">, asOf?: string): Promise<number> {
  const row = await db
    .prepare(`SELECT COALESCE(SUM(l.amount), 0) AS s FROM lines l JOIN entries e ON e.id = l.entry_id
      WHERE l.account_id = ? ${asOf ? "AND e.date <= ?" : ""}`)
    .bind(...(asOf ? [account.id, asOf] : [account.id]))
    .first<{ s: number }>();
  const s = row?.s ?? 0;
  return account.type === "liability" || account.type === "equity" || account.type === "income" ? -s : s;
}

/** 画面の入力(支出、収入、振替)から仕訳の行を組み立てる */
export interface SimpleInput {
  kind: "expense" | "income" | "transfer";
  date: string;
  amount: number;
  /** 支出: 支払方法、振替: 移す元 */
  from_account_id?: number;
  /** 収入: 受け取った口座、振替: 移す先 */
  to_account_id?: number;
  category_id?: number;
  /** 借入への振替(返済)のうち利息と手数料の額。元金は振替、利息は支出にする */
  interest?: number;
  payee?: string;
  memo?: string;
  advance?: boolean;
  /** 支出をレシートの品目ごとにカテゴリへ分けるとき。金額の合計は amount と同じにする */
  items?: { category_id: number; amount: number }[];
}

/** cardIncome: カードに入る収入(明細のキャッシュバック)を受け付ける。新しい記録では選ばせない */
export async function buildSimple(db: D1Database, input: SimpleInput, opts: { cardIncome?: boolean } = {}): Promise<{ fields: EntryFields; lines: Line[] }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new LedgerError("日付は「YYYY-MM-DD」形式で入力してください");
  if (!Number.isInteger(input.amount) || input.amount === 0) throw new LedgerError("金額は円単位の整数で入力してください");
  const fields: EntryFields = {
    date: input.date,
    kind: input.kind,
    payee: input.payee ?? "",
    memo: input.memo ?? "",
    advance: input.advance ? 1 : 0,
  };
  const need = (id: number | undefined, what: string) => {
    if (!id) throw new LedgerError(`${what}を選択してください`);
    return resolveAccount(db, id);
  };
  let lines: Line[];
  let paidWith: Account;
  if (input.kind === "expense") {
    paidWith = await need(input.from_account_id, "支払方法");
    if (input.items?.length) {
      const byCat = new Map<number, number>();
      for (const item of input.items) {
        if (!Number.isInteger(item.amount)) throw new LedgerError("品目の金額は円単位で入力してください");
        const cat = await need(item.category_id, "品目のカテゴリ");
        if (cat.type !== "expense") throw new LedgerError("品目には支出のカテゴリを選択してください");
        byCat.set(cat.id, (byCat.get(cat.id) ?? 0) + item.amount);
      }
      const sum = [...byCat.values()].reduce((s, v) => s + v, 0);
      if (sum !== input.amount) throw new LedgerError(`品目の合計（${sum.toLocaleString("ja-JP")}円）が入力金額（${input.amount.toLocaleString("ja-JP")}円）と一致しません`);
      lines = [...byCat].filter(([, v]) => v !== 0).map(([id, v]) => ({ account_id: id, amount: v }));
      lines.push({ account_id: paidWith.id, amount: -input.amount });
    } else {
      const cat = await need(input.category_id, "カテゴリ");
      if (cat.type !== "expense") throw new LedgerError("支出には支出のカテゴリを選択してください");
      lines = [{ account_id: cat.id, amount: input.amount }, { account_id: paidWith.id, amount: -input.amount }];
    }
  } else if (input.kind === "income") {
    const to = await need(input.to_account_id, "入金先");
    // カードに入る収入はキャッシュバック。新しい記録では選ばせないが、明細から作った取引はカードのまま保つ
    if (to.type !== "asset" && !(opts.cardIncome && to.kind === "card")) throw new LedgerError("入金先には財布や銀行口座などを選択してください");
    const cat = await need(input.category_id, "カテゴリ");
    if (cat.type !== "income") throw new LedgerError("収入には収入のカテゴリを選択してください");
    lines = [{ account_id: to.id, amount: input.amount }, { account_id: cat.id, amount: -input.amount }];
    paidWith = to;
  } else if (input.kind === "transfer") {
    paidWith = await need(input.from_account_id, "振替元");
    const to = await need(input.to_account_id, "振替先");
    if (paidWith.id === to.id) throw new LedgerError("振替元と振替先が同じです");
    const interest = input.interest ?? 0;
    if (!Number.isInteger(interest) || interest < 0) throw new LedgerError("利息は円単位で入力してください");
    if (interest > 0 && to.kind !== "loan" && to.kind !== "bnpl") throw new LedgerError("利息を分けられるのは借入の返済だけです");
    if (interest >= input.amount && interest > 0) throw new LedgerError("利息は返済額より少なくしてください");
    lines = [{ account_id: to.id, amount: input.amount - interest }, { account_id: paidWith.id, amount: -input.amount }];
    if (interest > 0) {
      const row = await db.prepare("SELECT id FROM accounts WHERE seed_key = 'interest'").first<{ id: number }>();
      if (!row) throw new LedgerError("利息・手数料のカテゴリがありません");
      lines.splice(1, 0, { account_id: (await resolveAccount(db, row.id)).id, amount: interest });
    }
  } else {
    throw new LedgerError("種類は支出、収入、振替のどれかです");
  }
  // カードで払った分は請求月を決めておき、明細を取り込むカードなら照合するまで仮にする。
  // カードに入る収入(キャッシュバック)も請求から差し引かれるので請求月を持つ
  if (paidWith.kind === "card") {
    fields.provisional = paidWith.statement_import && input.kind !== "income" ? 1 : 0;
    if (paidWith.closing_day && paidWith.payment_day) {
      fields.billing_month = billingMonth(input.date, paidWith.closing_day, paidWith.payment_day);
    }
  } else {
    fields.provisional = 0;
    fields.billing_month = null;
  }
  return { fields, lines };
}

/**
 * 同じ支払いを二重に記録した2件を1件にまとめる。明細から取り込んだほうを残し、どちらも明細でなければ keepId を残す。
 * 消すほうにしかないメモ、立て替えの印、回収、予定の結びつきは残すほうへ移してから消す
 */
export async function mergeEntries(db: D1Database, keepId: number, dropId: number): Promise<number> {
  if (keepId === dropId) throw new LedgerError("同じ取引同士は統合できません");
  let [keep, drop] = await Promise.all([getEntry(db, keepId), getEntry(db, dropId)]);
  if (!keep.entry.statement_key && drop.entry.statement_key) [keep, drop] = [drop, keep];
  if (keep.entry.statement_key && drop.entry.statement_key) throw new LedgerError("カード明細から取り込んだ取引同士は統合できません");
  for (const e of [keep.entry, drop.entry]) {
    if (!["expense", "income", "transfer"].includes(e.kind)) throw new LedgerError("支出・収入・振替のみ統合できます");
    if (/^installment:/.test(e.auto_key ?? "")) throw new LedgerError("分割払いの取引は統合できません");
  }
  if (keep.entry.kind !== drop.entry.kind) throw new LedgerError("種類が異なる取引は統合できません");
  const k = keep.entry, d = drop.entry;
  const fields: Partial<EntryFields> = {};
  if (d.memo && !k.memo.includes(d.memo)) fields.memo = [k.memo, d.memo].filter(Boolean).join(" / ");
  if (d.advance && !k.advance) Object.assign(fields, { advance: 1, settled: d.settled });
  if (!k.payee && d.payee) fields.payee = d.payee;
  // 回収は消すほうに付いていると一緒に消えるので、先に残すほうへ付け替える。集計日も残すほうの日にそろえる
  const { results: recoveries } = await db
    .prepare("SELECT id FROM entries WHERE related_entry_id = ? AND kind = 'recovery'").bind(d.id).all<{ id: number }>();
  for (const r of recoveries) await updateEntry(db, r.id, { related_entry_id: k.id, report_date: k.report_date }, undefined, "統合");
  await db.prepare("UPDATE planned SET entry_id = ? WHERE entry_id = ?").bind(k.id, d.id).run();
  if (Object.keys(fields).length > 0) await updateEntry(db, k.id, fields, undefined, "統合");
  await deleteEntry(db, d.id);
  return k.id;
}
