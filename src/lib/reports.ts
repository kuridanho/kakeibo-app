// 残高、集計、月末のまとめ(緩い締め)。

import type { Account, Env } from "../types";
import { addDays, addMonths, billingMonth, dayInMonth, diffDays, monthOf, monthsOfYear, nextBankDay, periodYear, todayJST } from "./dates";
import { pendingPayments, recordInstallments } from "./installments";
import { beforeFirstPayment, loanPayment, loanPaymentAhead } from "./interest";
import { balanceOf, createEntry } from "./ledger";
import type { Planned } from "./planned";
import { occurrence, recordRecurring, type Recurring } from "./recurring";

export async function getSetting(db: D1Database, key: string, fallback: string): Promise<string> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? fallback;
}

export async function yearStartMonth(db: D1Database): Promise<number> {
  const v = Number(await getSetting(db, "year_start_month", "1"));
  return v === 4 ? 4 : 1;
}

/** 引き落としの残高不足を知らせる、引き落とし日までの日数。銀行の振込が翌営業日になっても間に合うよう1週間前から出す */
export const SHORTFALL_DAYS = 7;

interface AccountBalance extends Account {
  balance: number;
  last_checked: string | null;
  check_overdue: boolean;
}

/** 口座ごとの残高と、手元資金 */
export async function balances(db: D1Database, today = todayJST()) {
  const { results } = await db
    .prepare(`SELECT a.*, COALESCE((SELECT SUM(l.amount) FROM lines l WHERE l.account_id = a.id), 0) AS raw,
        (SELECT MAX(date) FROM balance_checks b WHERE b.account_id = a.id) AS last_checked
      FROM accounts a WHERE a.type IN ('asset', 'liability') AND a.archived = 0 ORDER BY a.type, a.sort_order, a.id`)
    .all<Account & { raw: number; last_checked: string | null }>();
  const accounts: AccountBalance[] = results.map(({ raw, ...a }) => ({
    ...a,
    balance: a.type === "liability" ? -raw : raw,
    check_overdue: !!a.check_interval_days &&
      (!a.last_checked || diffDays(today, a.last_checked) > a.check_interval_days),
  }));

  // カードの未払いを請求月ごとに。引き落とし前のものはすべて保留として手元資金から差し引く
  const { results: unpaid } = await db
    .prepare(`SELECT l.account_id, e.billing_month, -SUM(l.amount) AS amount
      FROM lines l JOIN entries e ON e.id = l.entry_id JOIN accounts a ON a.id = l.account_id
      WHERE a.kind = 'card' GROUP BY l.account_id, e.billing_month`)
    .all<{ account_id: number; billing_month: string | null; amount: number }>();

  const liquid = accounts.filter((a) => a.type === "asset" && a.liquid);
  const liquidTotal = liquid.reduce((s, a) => s + a.balance, 0);
  const cards = accounts.filter((a) => a.kind === "card");
  // カードは、まだ記録していない分割の残りの回まで含めた全額を負債として差し引く
  const future = await pendingPayments(db);
  for (const p of future) {
    const u = unpaid.find((x) => x.account_id === p.plan.card_id && x.billing_month === p.month);
    if (u) u.amount += p.amount;
    else unpaid.push({ account_id: p.plan.card_id, billing_month: p.month, amount: p.amount });
  }
  const futureTotal = future.reduce((s, p) => s + p.amount, 0);
  const cardUnpaid = cards.reduce((s, a) => s + a.balance, 0) + futureTotal;
  // 借入も、次の返済額ではなく残高全体を差し引く
  const loans = accounts.filter((a) => a.kind === "loan");
  const loanDue = loans.reduce((s, a) => s + Math.max(a.balance, 0), 0);
  // 後払い(Paidy やカードの定額払い)は、買い物の代金の残り。計算は借入と同じで、表示と合計を分ける
  const bnpls = accounts.filter((a) => a.kind === "bnpl");
  const bnplDue = bnpls.reduce((s, a) => s + Math.max(a.balance, 0), 0);
  const nonLiquid = accounts.filter((a) => a.type === "asset" && !a.liquid);

  // ホームで内訳を開いたときに出す、カードの請求月ごとの未払いと、借入ごとの次回の返済
  const dueDate = (a: Account, m: string | null) => (m && a.payment_day ? nextBankDay(dayInMonth(m, a.payment_day)) : null);
  const cardDues = unpaid
    .filter((u) => u.amount !== 0)
    .map((u) => {
      const a = cards.find((c) => c.id === u.account_id);
      return a ? { account_id: a.id, name: a.name, billing_month: u.billing_month, date: dueDate(a, u.billing_month), amount: u.amount } : null;
    })
    .filter((x) => x !== null)
    .sort((x, y) => (x.date ?? "9999").localeCompare(y.date ?? "9999") || x.account_id - y.account_id);
  // 引き落とし日を過ぎたのに引き落としの記録がない請求月。使い始める前に引き落とされた分を記録したときなどに残る
  const { results: paidRows } = await db
    .prepare("SELECT auto_key FROM entries WHERE auto_key LIKE 'payment:%'").all<{ auto_key: string }>();
  const paid = new Set(paidRows.map((r) => r.auto_key));
  const pastDueBills = cardDues.filter((d) => d.date && d.date < today && d.amount > 0
    && !paid.has(`payment:${d.account_id}:${d.billing_month}`));
  // 借入ごとの残高と、次に返す日(返済日がなければ返済期限)
  const loanDues: { account_id: number; kind: string; name: string; date: string | null; amount: number }[] = [];
  for (const a of [...loans, ...bnpls]) {
    const amount = Math.max(a.balance, 0);
    if (amount <= 0) continue;
    let date: string | null = null;
    for (let m = addMonths(monthOf(today), -1), i = 0; a.payment_day && i < 24 && !date; m = addMonths(m, 1), i++) {
      const d = dueDate(a, m)!;
      if (d < today || beforeFirstPayment(a, m)) continue;
      if (await db.prepare("SELECT 1 FROM entries WHERE auto_key = ?").bind(`payment:${a.id}:${m}`).first()) continue;
      date = d;
    }
    loanDues.push({ account_id: a.id, kind: a.kind, name: a.name, date: date ?? a.due_date ?? null, amount });
  }

  // 引き落とし口座の残高が、近いうちに落ちる額に足りるか。先の請求まで含めると毎日警告が出るので、
  // 引き落とし日が SHORTFALL_DAYS 日以内に来るもので、まだ記録されていないものだけを見る
  const dueSoon: { bank: number; account_id: number; name: string; date: string; amount: number }[] = [];
  const until = addDays(today, SHORTFALL_DAYS);
  const month = monthOf(today);
  const soon: { x: AccountBalance; date: string; amount: number }[] = [];
  for (const x of accounts) {
    if ((x.kind !== "card" && x.kind !== "loan" && x.kind !== "bnpl") || !x.payment_day || !x.payment_account_id) continue;
    for (const m of [addMonths(month, -1), month, addMonths(month, 1)]) {
      const date = nextBankDay(dayInMonth(m, x.payment_day));
      if (date < today || date > until || beforeFirstPayment(x, m)) continue;
      if (await db.prepare("SELECT 1 FROM entries WHERE auto_key = ?").bind(`payment:${x.id}:${m}`).first()) continue;
      // 借入は自動の返済と同じ額にする
      const amount = x.kind === "card" ? await cardDue(db, x.id, m) : (await loanPaymentAhead(db, x, m, today)).amount;
      if (amount > 0) soon.push({ x, date, amount });
    }
  }
  // 先に引く口座の残高で足りる分は、引き落とし口座の不足に数えない。
  // 同じ口座を先に引く引き落としが複数あれば、日の早い順に残高を使い切る
  const prepayLeft = new Map<number, number>();
  for (const { x, date, amount } of soon.sort((p, q) => p.date.localeCompare(q.date) || p.x.id - q.x.id)) {
    let rest = amount;
    const p = x.prepay_account_id;
    if (p && p !== x.payment_account_id) {
      if (!prepayLeft.has(p)) prepayLeft.set(p, Math.max(await balanceOf(db, { id: p, type: "asset" }, today), 0));
      const used = Math.min(rest, prepayLeft.get(p)!);
      prepayLeft.set(p, prepayLeft.get(p)! - used);
      rest -= used;
    }
    if (rest > 0) dueSoon.push({ bank: x.payment_account_id!, account_id: x.id, name: x.name, date, amount: rest });
  }
  const shortfalls = accounts
    .filter((a) => a.type === "asset")
    .map((bank) => {
      const mine = dueSoon.filter((d) => d.bank === bank.id)
        .sort((x, y) => x.date.localeCompare(y.date) || x.account_id - y.account_id);
      const due = mine.reduce((s, d) => s + d.amount, 0);
      // date は最初に足りなくなる引き落としの日。items はどの引き落としがいくらかの内訳
      let left = bank.balance;
      const date = mine.find((d) => (left -= d.amount) < 0)?.date ?? mine[0]?.date ?? null;
      const items = mine.map(({ account_id, name, date, amount }) => ({ account_id, name, date, amount }));
      return { account_id: bank.id, name: bank.name, balance: bank.balance, due, short: due - bank.balance, date, items };
    })
    .filter((x) => x.due > 0 && x.due > x.balance);

  const assets = accounts.filter((a) => a.type === "asset").reduce((s, a) => s + a.balance, 0);
  const liabilities = accounts.filter((a) => a.type === "liability").reduce((s, a) => s + a.balance, 0);
  return {
    accounts,
    card_unpaid_by_month: unpaid.filter((u) => u.amount !== 0),
    liquid_total: liquidTotal,
    card_unpaid: cardUnpaid,
    loan_due: loanDue,
    bnpl_due: bnplDue,
    card_dues: cardDues,
    past_due_bills: pastDueBills,
    loan_dues: loanDues,
    available_cash: liquidTotal - cardUnpaid - bnplDue - loanDue,
    non_liquid_total: nonLiquid.reduce((s, a) => s + a.balance, 0),
    assets,
    liabilities,
    net_worth: assets - liabilities,
    // 画面に出す純資産。帳簿の net_worth に、まだ記録していない分割の残りの回も負債として足す
    net_assets: assets - cardUnpaid - bnplDue - loanDue,
    shortfalls,
    // 返済期限の1週間前から、借りている額が残る借入を知らせる
    loan_reminders: [...loans, ...bnpls].filter((a) => a.due_date && a.balance > 0 && diffDays(a.due_date, today) <= SHORTFALL_DAYS)
      .map((a) => ({ id: a.id, name: a.name, due_date: a.due_date!, balance: a.balance, days_left: diffDays(a.due_date!, today) })),
    overdue_checks: accounts.filter((a) => a.check_overdue).map((a) => ({ id: a.id, name: a.name, last_checked: a.last_checked })),
  };
}

/** 月のカテゴリごとの合計。支出は正、収入も正で返す */
export async function categoryTotals(db: D1Database, months: string[]): Promise<Record<string, Record<number, number>>> {
  const out: Record<string, Record<number, number>> = {};
  if (months.length === 0) return out;
  const from = `${months[0]}-01`;
  const to = `${months[months.length - 1]}-31`;
  const { results } = await db
    .prepare(`SELECT substr(e.report_date, 1, 7) AS month, l.account_id, a.type, SUM(l.amount) AS amount
      FROM lines l JOIN entries e ON e.id = l.entry_id JOIN accounts a ON a.id = l.account_id
      WHERE a.type IN ('income', 'expense') AND e.report_date BETWEEN ? AND ?
      GROUP BY month, l.account_id`)
    .bind(from, to)
    .all<{ month: string; account_id: number; type: string; amount: number }>();
  for (const r of results) {
    (out[r.month] ??= {})[r.account_id] = r.type === "income" ? -r.amount : r.amount;
  }
  return out;
}

async function categoryList(db: D1Database) {
  const { results } = await db
    .prepare("SELECT id, name, type, archived, merged_into_id FROM accounts WHERE type IN ('income', 'expense') ORDER BY type, sort_order, id")
    .all<Pick<Account, "id" | "name" | "type" | "archived" | "merged_into_id">>();
  return results;
}

/** 月の集計。月末のまとめがあれば、その後に変わった額と理由も返す */
export async function monthSummary(db: D1Database, month: string) {
  const totals = (await categoryTotals(db, [month]))[month] ?? {};
  const cats = await categoryList(db);
  const report = await db.prepare("SELECT * FROM month_reports WHERE month = ?").bind(month)
    .first<{ month: string; totals: string; created_at: string }>();
  const snapshot: Record<string, number> | null = report ? JSON.parse(report.totals) : null;

  const rows = cats
    .map((c) => {
      const amount = totals[c.id] ?? 0;
      const at_report = snapshot ? (snapshot[c.id] ?? 0) : null;
      return { id: c.id, name: c.name, type: c.type, amount, at_report, changed: at_report === null ? 0 : amount - at_report };
    })
    .filter((r) => r.amount !== 0 || (r.at_report ?? 0) !== 0);

  let changes: { at: string; summary: string; delta: Record<string, number> }[] = [];
  if (report) {
    const { results } = await db
      .prepare(`SELECT at, summary, delta FROM entry_changes WHERE at > ? AND EXISTS
        (SELECT 1 FROM json_each(entry_changes.months) WHERE value = ?) ORDER BY at`)
      .bind(report.created_at.replace("T", " "), month)
      .all<{ at: string; summary: string; delta: string }>();
    changes = results.map((r) => ({ at: r.at, summary: r.summary, delta: JSON.parse(r.delta)[month] ?? {} }));
  }
  const sum = (t: string, key: "amount" | "at_report") => rows.filter((r) => r.type === t).reduce((s, r) => s + (r[key] ?? 0), 0);
  return {
    month,
    expense: sum("expense", "amount"),
    income: sum("income", "amount"),
    categories: rows,
    report: report ? { created_at: report.created_at, expense: sum("expense", "at_report"), income: sum("income", "at_report") } : null,
    changes,
  };
}

/** 集計の年(1月始まりか4月始まり)の月ごとの推移とカテゴリごとの合計 */
export async function yearSummary(db: D1Database, year?: number) {
  const start = await yearStartMonth(db);
  const y = year ?? periodYear(monthOf(todayJST()), start);
  const months = monthsOfYear(y, start);
  const totals = await categoryTotals(db, months);
  const cats = await categoryList(db);
  const type = new Map(cats.map((c) => [c.id, c.type]));
  const byMonth = months.map((m) => {
    const t = totals[m] ?? {};
    let expense = 0, income = 0;
    for (const [id, v] of Object.entries(t)) {
      if (type.get(Number(id)) === "income") income += v;
      else expense += v;
    }
    return { month: m, expense, income };
  });
  const byCategory = cats
    .map((c) => ({ id: c.id, name: c.name, type: c.type, amount: months.reduce((s, m) => s + (totals[m]?.[c.id] ?? 0), 0) }))
    .filter((c) => c.amount !== 0);
  return { year: y, year_start_month: start, months: byMonth, categories: byCategory };
}

/** 月末のまとめを作る。作り直すと、その時点の合計で置き換える */
export async function closeMonth(db: D1Database, month: string) {
  const totals = (await categoryTotals(db, [month]))[month] ?? {};
  await db
    .prepare(`INSERT INTO month_reports (month, totals, created_at) VALUES (?, ?, strftime('%Y-%m-%d %H:%M:%f', 'now'))
      ON CONFLICT (month) DO UPDATE SET totals = excluded.totals, created_at = excluded.created_at`)
    .bind(month, JSON.stringify(totals))
    .run();
  return monthSummary(db, month);
}

/**
 * カードの請求月に引き落とされる額。
 * 明細を取り込んだ月は明細の支払額の合計が実際に落ちる額なので、それを使う。照合できずに残った仮の取引は
 * カードの未払いに残り、照合し直すまで目に見えるようにする。明細がまだない月は、その請求月の利用の合計に、
 * まだ記録していない分割払いの回を足す。
 */
export async function cardDue(db: D1Database, cardId: number, month: string): Promise<number> {
  const imported = await db
    .prepare("SELECT imported_total FROM statement_imports WHERE account_id = ? AND billing_month = ? ORDER BY id DESC LIMIT 1")
    .bind(cardId, month)
    .first<{ imported_total: number }>();
  if (imported) return imported.imported_total;
  const row = await db
    .prepare(`SELECT -COALESCE(SUM(l.amount), 0) AS s FROM lines l JOIN entries e ON e.id = l.entry_id
      WHERE l.account_id = ? AND e.billing_month = ? AND e.kind != 'card_payment'`)
    .bind(cardId, month)
    .first<{ s: number }>();
  const pending = await pendingPayments(db, { cardId, month });
  return (row?.s ?? 0) + pending.reduce((s, p) => s + p.amount, 0);
}

/** カードの請求に載る、まだ記録していない利用。繰り返し、一度きりの予定、分割払いの回 */
export interface CardUsage { date: string; label: string; amount: number; planned_id?: number; href?: string }

/**
 * 請求月 month に引き落とされる額の見込みと、その中のまだ記録していない利用。
 * 繰り返しや予定でカード払いにしたものは、締め日と引き落とし日から請求月を決め、その月の引き落としに足す。
 * 明細を取り込んだ月は明細の額がそのまま落ちるので、何も足さない。
 */
export async function cardDueAhead(db: D1Database, card: Account, month: string): Promise<{ amount: number; usage: CardUsage[]; pending: number }> {
  const imported = await db
    .prepare("SELECT created_at FROM statement_imports WHERE account_id = ? AND billing_month = ? ORDER BY id DESC LIMIT 1")
    .bind(card.id, month).first<{ created_at: string }>();
  const due = await cardDue(db, card.id, month);
  // 明細とまだ照合していない仮の取引。明細のない月は cardDue に含まれている
  const pendingRow = await db
    .prepare(`SELECT -COALESCE(SUM(l.amount), 0) AS s FROM lines l JOIN entries e ON e.id = l.entry_id
      WHERE l.account_id = ? AND e.billing_month = ? AND e.provisional = 1`)
    .bind(card.id, month).first<{ s: number }>();
  const pending = pendingRow?.s ?? 0;
  if (imported) {
    // 締める前に取り込んだ明細はまだ途中なので、そのあとの仮の取引も請求に載る見込みとして足す。
    // 締めたあとの明細に載らなかった仮の取引は、照合し直すまでカードの未払いに残す
    const at = todayJST(new Date(`${imported.created_at.replace(" ", "T")}Z`));
    const open = !!card.closing_day && !!card.payment_day && billingMonth(at, card.closing_day, card.payment_day) === month;
    return open ? { amount: due + pending, usage: [], pending } : { amount: due, usage: [], pending: 0 };
  }
  if (!card.closing_day || !card.payment_day) return { amount: due, usage: [], pending };
  const billed = (date: string) => billingMonth(date, card.closing_day!, card.payment_day!) === month;

  const [{ results: rs }, { results: ps }, installments] = await Promise.all([
    db.prepare("SELECT * FROM recurring WHERE active = 1 AND kind = 'expense' AND from_account_id = ?").bind(card.id).all<Recurring>(),
    db.prepare("SELECT * FROM planned WHERE entry_id IS NULL AND kind = 'expense' AND from_account_id = ?").bind(card.id).all<Planned>(),
    pendingPayments(db, { cardId: card.id, month }),
  ]);
  // 利用から引き落としまでは長くて2か月ほどなので、その間の回を見る
  const occurrences = rs.flatMap((r) => [-2, -1, 0].map((n) => addMonths(month, n)).flatMap((m) => {
    const date = occurrence(r, m);
    if (!date || date < r.first_date || (r.end_date && date > r.end_date) || !billed(date)) return [];
    return [{ r, date, key: `recurring:${r.id}:${m}` }];
  }));
  const done = new Set<string>();
  for (const { key } of occurrences) {
    if (await db.prepare("SELECT 1 FROM entries WHERE auto_key = ?").bind(key).first()) done.add(key);
  }
  const usage: CardUsage[] = [
    ...occurrences.filter((x) => !done.has(x.key)).map(({ r, date }) => ({ date, label: r.payee || "繰り返し", amount: r.amount, href: `#/recurring/${r.id}` })),
    ...ps.filter((p) => billed(p.date)).map((p) => ({ date: p.date, label: p.payee || "予定", amount: p.amount, planned_id: p.id, href: `#/planned/${p.id}` })),
  ];
  const extra = usage.reduce((s, u) => s + u.amount, 0);
  // 分割払いの回は cardDue がもう足しているので、内訳にだけ並べる
  usage.push(...installments.map((p) => ({ date: p.date, label: `${p.plan.payee || "分割払い"} ${p.number}/${p.plan.count}回`, amount: p.amount, href: `#/installment/${p.plan.id}` })));
  usage.sort((x, y) => x.date.localeCompare(y.date));
  return { amount: due + extra, usage, pending };
}

/**
 * 引き落としの額を、先に引く口座(メルペイ残高など)とその残りを引く引き落とし口座に分ける。
 * 先に引く口座からは、その日の残高の分まで引く
 */
export async function splitPayment(db: D1Database, a: Pick<Account, "payment_account_id" | "prepay_account_id">, amount: number, date: string) {
  if (!a.prepay_account_id || a.prepay_account_id === a.payment_account_id) return { prepay: 0, rest: amount };
  const prepay = Math.min(amount, Math.max(await balanceOf(db, { id: a.prepay_account_id, type: "asset" }, date), 0));
  return { prepay, rest: amount - prepay };
}

/**
 * 引き落とし日が来たカードと借入の引き落としを記録する。
 * カードは請求月の利用の合計を、引き落とし口座からカードへの振替にする。
 * 借入は返済額を元金として扱う。年率があれば前の締めまでの日割りの利息を返済額に含め、利息・手数料に分ける。
 * 先に引く口座があれば、その残高から引き、足りない分を引き落とし口座から引く。
 */
export async function recordDuePayments(db: D1Database, today = todayJST()) {
  const month = monthOf(today);
  const { results } = await db
    .prepare(`SELECT * FROM accounts WHERE kind IN ('card', 'loan', 'bnpl') AND archived = 0
      AND payment_day IS NOT NULL AND payment_account_id IS NOT NULL`)
    .all<Account>();
  const created: number[] = [];
  // 引き落とし日が休みなら翌営業日に落ちる。月末の休みで翌月にずれた前月分も拾う
  const targets = results.flatMap((a) => [addMonths(month, -1), month].map((m) => ({ a, month: m, due: nextBankDay(dayInMonth(m, a.payment_day!)) })))
    .filter((t) => t.due <= today && (t.month === month || monthOf(t.due) === month) && !beforeFirstPayment(t.a, t.month));
  for (const { a, month, due } of targets) {
    const autoKey = `payment:${a.id}:${month}`;
    const exists = await db.prepare("SELECT id FROM entries WHERE auto_key = ?").bind(autoKey).first();
    if (exists) continue;
    let amount: number;
    let interest = 0;
    if (a.kind === "card") {
      amount = await cardDue(db, a.id, month);
    } else {
      ({ amount, interest } = await loanPayment(db, a, month));
    }
    if (amount <= 0) continue;
    const { prepay, rest } = await splitPayment(db, a, amount, due);
    const interestId = interest > 0
      ? (await db.prepare("SELECT id FROM accounts WHERE seed_key = 'interest'").first<{ id: number }>())?.id
      : undefined;
    created.push(await createEntry(db, {
      date: due,
      kind: a.kind === "card" ? "card_payment" : "transfer",
      payee: `${a.name} ${a.kind === "card" ? "引き落とし" : a.kind === "bnpl" ? "支払い" : "返済"}`,
      source: "auto",
      billing_month: a.kind === "card" ? month : null,
      auto_key: autoKey,
    }, [
      { account_id: a.id, amount: interestId ? amount - interest : amount },
      ...(interestId ? [{ account_id: interestId, amount: interest }] : []),
      ...(prepay ? [{ account_id: a.prepay_account_id!, amount: -prepay }] : []),
      { account_id: a.payment_account_id!, amount: -rest },
      // 返済が全額利息のときも借入の行を残し、どの借入の利息かを分かるようにする
    ].filter((l) => l.amount !== 0 || l.account_id === a.id)));
  }
  return created;
}

/** 全テーブルをJSONにしてR2へ控える */
export async function backupToR2(env: Env, today = todayJST()) {
  if (!env.BUCKET) return null;
  const tables = ["accounts", "entries", "lines", "category_rules", "merchant_names", "statement_imports", "statement_links",
    "balance_checks", "month_reports", "entry_changes", "settings", "recurring", "planned", "installments"];
  const dump: Record<string, unknown[]> = {};
  for (const t of tables) dump[t] = (await env.DB.prepare(`SELECT * FROM ${t}`).all()).results;
  const key = `backups/${today}.json`;
  await env.BUCKET.put(key, JSON.stringify({ created_at: new Date().toISOString(), tables: dump }), {
    httpMetadata: { contentType: "application/json" },
  });
  return key;
}

/** 毎日1回の処理。繰り返しと引き落としの記録、月初の前月のまとめ、控え */
export async function daily(env: Env, now = new Date()) {
  const today = todayJST(now);
  await recordRecurring(env.DB, today);
  await recordInstallments(env.DB, today);
  await recordDuePayments(env.DB, today);
  if (today.endsWith("-01")) {
    const prev = addMonths(monthOf(today), -1);
    const exists = await env.DB.prepare("SELECT 1 FROM month_reports WHERE month = ?").bind(prev).first();
    if (!exists) await closeMonth(env.DB, prev);
  }
  await backupToR2(env, today);
}
