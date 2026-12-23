// 2026-12-23 の点検で見つけた計算の食い違いの再発防止。
// 借入の返済予定額をどこでも自動の返済と同じにする、カレンダーの月またぎ、全額利息の返済、先に引く残高の共有、残高照合の日付

import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../src/index";
import { nextMonthBudget } from "../src/lib/budget";
import { calendarMonth } from "../src/lib/calendar";
import { loanOverview } from "../src/lib/interest";
import { balances } from "../src/lib/reports";
import type { Env } from "../src/types";

const testEnv = env as unknown as Env;
const db = testEnv.DB;

async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", "cf-access-authenticated-user-email": "me@example.com" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, testEnv);
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path} ${res.status} ${JSON.stringify(json)}`);
  return json as T;
}

let bank: number, other: number;

beforeAll(async () => {
  bank = (await api("POST", "/api/accounts", { name: "点検銀行", type: "asset", kind: "bank" })).id;
  await api("POST", "/api/opening", { date: "2031-01-01", balances: [{ account_id: bank, amount: 100000 }] });
  const all = await api<any[]>("GET", "/api/accounts");
  other = all.find((a) => a.name === "その他" && a.type === "expense").id;
});

describe("借入の返済予定額", () => {
  it("返し終えた借入は、カレンダーに返済を出さない", async () => {
    const loan = (await api("POST", "/api/accounts", {
      name: "完済借入", type: "liability", kind: "loan", payment_day: 27, payment_amount: 5000, payment_account_id: bank,
    })).id;
    const cal = await calendarMonth(db, "2031-03", "2031-03-01");
    expect(cal.planned.filter((p) => p.label === "完済借入 返済")).toHaveLength(0);
    await api("POST", "/api/opening", { date: "2031-01-01", balances: [{ account_id: loan, amount: 3000 }] });
    const owed = await calendarMonth(db, "2031-03", "2031-03-01");
    // 残高が返済額より少なければ、残高だけを返す
    expect(owed.planned.find((p) => p.label === "完済借入 返済")?.amount).toBe(3000);
  });

  it("年率のある借入を借りた月は、残高不足の見込みに返済を入れない", async () => {
    const poor = (await api("POST", "/api/accounts", { name: "点検銀行2", type: "asset", kind: "bank" })).id;
    const loan = (await api("POST", "/api/accounts", {
      name: "年率借入", type: "liability", kind: "loan", payment_day: 5, payment_amount: 5000, annual_rate: 18, payment_account_id: poor,
    })).id;
    // 2031-04-02 に借りる。年率があれば4月に借りた分は5月から返す
    await api("POST", "/api/entries", { kind: "transfer", date: "2031-04-02", amount: 20000, from_account_id: loan, to_account_id: bank });
    const april = (await balances(db, "2031-04-02")).shortfalls.filter((x: any) => x.account_id === poor);
    expect(april).toHaveLength(0);
    const may = (await balances(db, "2031-05-01")).shortfalls.find((x: any) => x.account_id === poor);
    // 5月の返済は5000円で、利息はその中に含む
    expect(may?.due).toBe(5000);
  });

  it("今月の返済で返し終える借入は、来月の予算とカレンダーに返済を見込まない", async () => {
    const loan = (await api("POST", "/api/accounts", {
      name: "完済間近", type: "liability", kind: "loan", payment_day: 28, payment_amount: 624, payment_account_id: bank,
    })).id;
    await api("POST", "/api/opening", { date: "2031-01-01", balances: [{ account_id: loan, amount: 591 }] });
    const b = await nextMonthBudget(db, "2032-12-20");
    expect(b.expenses.filter((x) => x.label === "完済間近 返済")).toHaveLength(0);
    const dec = await calendarMonth(db, "2032-12", "2032-12-20");
    const jan = await calendarMonth(db, "2033-01", "2032-12-20");
    expect(dec.planned.find((p) => p.label === "完済間近 返済")?.amount).toBe(591);
    expect(jan.planned.filter((p) => p.label === "完済間近 返済")).toHaveLength(0);
  });

  it("返済日を過ぎて記録がない月は、次回返済に過ぎた日を出さない", async () => {
    const loan = await api("POST", "/api/accounts", {
      name: "日付借入", type: "liability", kind: "loan", payment_day: 5, payment_amount: 5000, payment_account_id: bank,
    });
    const o = await loanOverview(db, loan, "2031-06-20");
    expect(o.next!.date >= "2031-06-20").toBe(true);
  });
});

describe("カレンダーの月またぎ", () => {
  it("月末の回が休日で翌月にずれたら、翌月のカレンダーに出す", async () => {
    // 2031-05-31 は土曜。翌営業日は 6月2日
    await api("POST", "/api/recurring", {
      kind: "expense", amount: 1234, every: "month", day: 31, first_date: "2031-01-31", shift_holiday: 1,
      from_account_id: bank, category_id: other, payee: "月末の繰り返し",
    });
    const may = await calendarMonth(db, "2031-05", "2031-05-01");
    const june = await calendarMonth(db, "2031-06", "2031-05-01");
    expect(may.planned.filter((p) => p.label === "月末の繰り返し").map((p) => p.date)).toEqual([]);
    expect(june.planned.filter((p) => p.label === "月末の繰り返し").map((p) => p.date)).toEqual(["2031-06-02", "2031-06-30"]);
  });
});

describe("全額利息の返済", () => {
  it("返済額と同じ利息で保存でき、累計支払利息に入る", async () => {
    const loan = (await api("POST", "/api/accounts", { name: "利息借入", type: "liability", kind: "loan", annual_rate: 15 })).id;
    await api("POST", "/api/opening", { date: "2031-01-01", balances: [{ account_id: loan, amount: 100000 }] });
    await api("POST", "/api/entries", { kind: "transfer", date: "2031-02-01", amount: 1200, interest: 1200, from_account_id: bank, to_account_id: loan });
    const r = await api("GET", `/api/accounts/${loan}/interest`);
    expect(r.paid_total).toBe(1200);
    await expect(api("POST", "/api/entries", { kind: "transfer", date: "2031-02-02", amount: 100, interest: 101, from_account_id: bank, to_account_id: loan })).rejects.toThrow();
    // 返済日のない借入の利息は、全額利息の返済の翌日から数え直す
    const q = await api("GET", `/api/accounts/${loan}/payoff?date=2031-03-01`);
    expect(q.from).toBe("2031-02-02");
  });
});

describe("先に引く残高を共有する引き落とし", () => {
  it("同じ電子マネーを先に引くカードが2枚あれば、残高は1回分しか使えない", async () => {
    const empty = (await api("POST", "/api/accounts", { name: "空の銀行", type: "asset", kind: "bank" })).id;
    const wallet = (await api("POST", "/api/accounts", { name: "共有残高", type: "asset", kind: "emoney" })).id;
    await api("POST", "/api/opening", { date: "2031-01-01", balances: [{ account_id: wallet, amount: 3000 }] });
    for (const name of ["共有カードA", "共有カードB"]) {
      const card = (await api("POST", "/api/accounts", {
        name, type: "liability", kind: "card", closing_day: 31, payment_day: 26, payment_account_id: empty, prepay_account_id: wallet,
      })).id;
      await api("POST", "/api/entries", { kind: "expense", date: "2031-07-05", amount: 2000, from_account_id: card, category_id: other });
    }
    const s = (await balances(db, "2031-08-20")).shortfalls.find((x: any) => x.account_id === empty);
    expect(s?.due).toBe(1000);
  });
});

describe("残高照合の日付", () => {
  it("帳簿の残高は、入力した日の終わりの額を返す", async () => {
    const acc = (await api("POST", "/api/accounts", { name: "照合銀行", type: "asset", kind: "bank" })).id;
    await api("POST", "/api/opening", { date: "2031-01-01", balances: [{ account_id: acc, amount: 5000 }] });
    await api("POST", "/api/entries", { kind: "expense", date: "2031-09-10", amount: 1000, from_account_id: acc, category_id: other });
    expect((await api("GET", `/api/accounts/${acc}/balance?date=2031-09-09`)).balance).toBe(5000);
    expect((await api("GET", `/api/accounts/${acc}/balance?date=2031-09-10`)).balance).toBe(4000);
  });
});
